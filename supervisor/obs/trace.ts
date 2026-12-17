// v0.2 E13.1 (#99) · `supervisor-cli trace <ticket|task>` (design §3.12): every recorded event of one
// task's (or one ticket's) life, in time order, each with the file it came from.
//
// Read-only: nothing here writes, locks or creates anything under `.swarm/`. Sources:
//   - every kernel event log under `.swarm/milestones/<dir>/` (supervisor/kernel/log.ts), read once,
//     lock-free: TASK_TRANSITION moves (#39), journaled activities (`task:<id>:attempt:<n>:<step>`),
//     GATE_RESULT digests, terminal events, and any other event naming the task or ticket;
//   - the legacy board as logged by BOARD_WRITE groups (supervisor/kernel/project.ts): the task's
//     status / wave / worker changes, its agent runs (the token ledger) and its wave's review;
//   - `.swarm/telemetry/outcomes.jsonl` (one row per attempt) and `advisories.jsonl`;
//   - the run logs in `.swarm/logs/` named after the task or one of its agent runs, the telemetry
//     artifact dirs, and the ticket body in `.swarm/milestones/<id>/tickets/<n>.md`.
//
// A ticket is traced through the events that name it (`data.ticket`, `data.tickets`, `data.ticket_refs`
// or a `ticket:<n>` key part); every task such an event names is traced with it. `#12` is always a
// ticket; a bare `12` is the task `12` when some source names such a task, else ticket #12.
//
// Cost: each file is read once and each event visited once, so a trace is linear in the size of the
// logs (the 100-ticket soak's trace is well under a second). The reads go through `TraceIo`, so a
// spec can count them.

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import type { CswarmEvent } from '../../shared/events'
import { SAFE_TASK_ID } from '../../shared/schemas'
import { TASK_LADDER_STEPS } from '../../shared/status'
import { readEventLog } from '../kernel/log'
import type { ReadOptions } from '../kernel/log'
import { BOARD_WRITE_KIND, TASK_TRANSITION_KIND } from '../kernel/project'
import { CswarmError, errnoOf, messageOf } from '../support'

export type TraceTarget = { kind: 'task'; id: string } | { kind: 'ticket'; n: number }
/** What the command line names: a target, or a bare number that is a task id or a ticket (resolved by traceRepo). */
export type TraceQuery = TraceTarget | { kind: 'number'; id: string; n: number }

/** One line of a trace. `path` is the repo-relative file it came from (`#seq=N` for a log event). */
export type TraceEntry = {
  at: string
  /** The event kind, or BOARD / TELEMETRY / ADVISORY for the other sources. */
  kind: string
  text: string
  path: string
  seq?: number
  /** The tasks the entry concerns. */
  tasks: string[]
  /** Repo-relative logs the entry points to (a failing step's log, a partial diff, an artifact dir). */
  logs: string[]
}

export type Trace = {
  target: TraceTarget
  /** The traced tasks (for a ticket: every task its events name). */
  tasks: string[]
  entries: TraceEntry[]
  /** Repo-relative run logs, artifact dirs and ticket bodies of the traced tasks. */
  logs: string[]
  /** Repo-relative files and log dirs read (only those that exist). */
  sources: string[]
  /** Unreadable log lines the reader skipped. */
  skipped: number
}

/** The reads a trace makes; injectable so a spec can count them. */
export type TraceIo = {
  /** Every event of the log in `dir`, in seq order (readEventLog: fills `stats`, calls `onSegment`). */
  readLog(dir: string, options: ReadOptions): Iterable<CswarmEvent>
  /** The file's text, or undefined when it does not exist. */
  readText(path: string): string | undefined
  /** The names in `dir`, or [] when it does not exist. */
  listDir(dir: string): string[]
}

export const NODE_TRACE_IO: TraceIo = {
  readLog: (dir, options) => readEventLog(dir, options),
  readText: path => {
    try {
      return readFileSync(path, 'utf8')
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return undefined
      throw new CswarmError('IO_ERROR', `cannot read ${path}: ${messageOf(error)}`)
    }
  },
  listDir: dir => {
    try {
      return readdirSync(dir)
    } catch (error) {
      if (errnoOf(error) === 'ENOENT' || errnoOf(error) === 'ENOTDIR') return []
      throw new CswarmError('IO_ERROR', `cannot list ${dir}: ${messageOf(error)}`)
    }
  },
}

const TICKET = /^#?([1-9]\d{0,8})$/
const HASH_TICKET = /^#([1-9]\d{0,8})$/
const SEGMENT = /^events(-\d{12})?\.jsonl$/
const TASK_KEY = /^task:([^:]+):/
const JOURNAL_KEY = /^task:[^:]+:attempt:(\d+):([^:]+)$/
const TICKET_KEY = /(?:^|:)ticket:#?(\d+)(?::|$)/
const TEXT_MAX = 160
/** The board task fields a trace shows (turn counters and gauges change every turn: left out). */
const TASK_FIELDS = ['status', 'wave', 'worker_id', 'tier'] as const
const WAVE_FIELDS = ['review_verdict', 'verify_passed', 'merged_commit'] as const

/** `T1` -> a task; `#12` -> a ticket; `12` -> task 12 if one exists, else ticket 12. Throws USAGE for anything else. */
export function parseTraceTarget(text: string): TraceQuery {
  const ticket = HASH_TICKET.exec(text)
  if (ticket) return { kind: 'ticket', n: Number(ticket[1]) }
  const bare = TICKET.exec(text)
  if (bare && SAFE_TASK_ID.test(text)) return { kind: 'number', id: text, n: Number(bare[1]) }
  if (SAFE_TASK_ID.test(text)) return { kind: 'task', id: text }
  throw new CswarmError('USAGE', `${JSON.stringify(text)} is neither a task id nor a ticket number (#n)`)
}

type Obs = Omit<TraceEntry, 'tasks'> & { tasks: string[]; tickets: number[]; order: number }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clip(text: string, max = TEXT_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function ticketOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  const match = typeof value === 'string' ? TICKET.exec(value) : null
  return match ? Number(match[1]) : undefined
}

function rel(root: string, path: string): string {
  const out = relative(root, path)
  return out.split(sep).join('/')
}

// ---------------------------------------------------------------------------------------------
// Kernel events

function subjectsOf(event: CswarmEvent): { tasks: string[]; tickets: number[] } {
  const data = event.data
  const tasks = new Set<string>()
  const tickets = new Set<number>()
  const id = str(data.task_id)
  if (id !== undefined) tasks.add(id)
  if (Array.isArray(data.task_ids)) for (const item of data.task_ids) if (str(item) !== undefined) tasks.add(item as string)
  const keyTask = TASK_KEY.exec(event.key)
  if (keyTask) tasks.add(keyTask[1] as string)
  for (const field of ['ticket', 'tickets', 'ticket_refs']) {
    const value = data[field]
    for (const item of Array.isArray(value) ? value : [value]) {
      const n = ticketOf(item)
      if (n !== undefined) tickets.add(n)
    }
  }
  const keyTicket = TICKET_KEY.exec(event.key)
  if (keyTicket) tickets.add(Number(keyTicket[1]))
  return { tasks: [...tasks], tickets: [...tickets] }
}

function failureText(value: unknown): string {
  if (!isObject(value)) return ''
  const files = Array.isArray(value.files) && value.files.length > 0 ? ` [${value.files.slice(0, 4).join(', ')}${value.files.length > 4 ? ', …' : ''}]` : ''
  const detail = str(value.digest) ?? str(value.detail) ?? str(value.message)
  return ` ${String(value.code ?? '?')}${files}${detail === undefined ? '' : `: ${detail}`}`
}

function eventText(event: CswarmEvent): string {
  const data = event.data
  switch (event.kind) {
    case TASK_TRANSITION_KIND: {
      const outcome = isObject(data.outcome) ? data.outcome : {}
      const ladder = typeof data.ladder_step === 'number' ? TASK_LADDER_STEPS[data.ladder_step] ?? String(data.ladder_step) : '?'
      const extra = outcome.worker_id ?? outcome.commit ?? outcome.reason ?? (Array.isArray(outcome.children) ? outcome.children.join(', ') : undefined)
      return `${String(data.from ?? '-')} -> ${String(data.to)} (${String(outcome.type)}${extra === undefined ? '' : ` ${String(extra)}`}) attempt ${String(data.attempt)} ${ladder}${failureText(outcome.failure)}`
    }
    case 'ACTIVITY_INTENT':
    case 'ACTIVITY_DONE':
    case 'ACTIVITY_FAILED': {
      const journal = JOURNAL_KEY.exec(event.key)
      const step = journal ? `${journal[2]} attempt ${journal[1]}` : String(data.activity)
      const state = event.kind.slice('ACTIVITY_'.length).toLowerCase()
      return `${step} ${state}${event.kind === 'ACTIVITY_FAILED' ? ` ${String(data.class)}${failureText(data)}` : ''}`
    }
    case 'GATE_RESULT':
      return `gate ${String(data.gate)} ${String(data.outcome)}${failureText(data.failure)}${str(data.reason) === undefined ? '' : `: ${String(data.reason)}`}`
    case 'BLOCKED':
      return `${str(data.code) ?? 'BLOCKED'}: ${String(data.reason)}`
    case 'NEEDS_USER':
      return String(data.question)
    case 'PROGRESS':
      return String(data.message)
    default:
      return event.key
  }
}

function logsOf(data: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const field of ['log_path', 'partial_diff_path', 'artifact_dir']) {
    const value = str(data[field])
    if (value !== undefined) out.push(value)
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// The legacy board (BOARD_WRITE groups)

type Change = { tasks: string[]; parts: string[]; kind: 'task' | 'agent' | 'wave' }

/** Follows the board's task, ledger and wave records through BOARD_WRITE ops; one change per subject per write. */
class BoardTracker {
  private readonly fields = new Map<string, unknown>()
  private readonly ledger = new Map<number, { run: string; task?: string; role: string }>()
  private readonly waves = new Map<number, { number: number; tasks: string[] }>()
  private pending: { write: number; parts: number; ops: unknown[][] } | null = null
  /** Every agent run id and the tasks that ran under it. */
  readonly runs = new Map<string, Set<string>>()
  /** Mission ids the board named. */
  readonly missions = new Set<string>()

  /** Takes one BOARD_WRITE event; returns the group's changes once its last part is read. */
  take(event: CswarmEvent): Change[] {
    const { write, part, parts, ops } = event.data
    if (!(typeof write === 'number' && typeof part === 'number' && typeof parts === 'number' && Array.isArray(ops))) return []
    if (part === 0) this.pending = { write, parts, ops: [ops] }
    else if (this.pending !== null && this.pending.write === write && this.pending.ops.length === part) this.pending.ops.push(ops)
    else {
      this.pending = null
      return []
    }
    if (this.pending.ops.length < this.pending.parts) return []
    const group = this.pending.ops.flat()
    this.pending = null
    const changes = new Map<string, Change>()
    for (const op of group) {
      if (Array.isArray(op) && op[0] === 'set' && Array.isArray(op[1])) this.set(op[1] as (string | number)[], op[2], changes)
    }
    return [...changes.values()]
  }

  private change(changes: Map<string, Change>, key: string, kind: Change['kind'], tasks: string[], part: string): void {
    const found = changes.get(key)
    if (found) found.parts.push(part)
    else changes.set(key, { tasks, parts: [part], kind })
  }

  private field(changes: Map<string, Change>, subject: string, kind: Change['kind'], tasks: string[], name: string, value: unknown): void {
    const key = `${subject}\u0000${name}`
    const text = JSON.stringify(value)
    if (this.fields.get(key) === text) return
    this.fields.set(key, text)
    if (tasks.length > 0) this.change(changes, subject, kind, tasks, `${name}=${typeof value === 'string' ? value : text}`)
  }

  private set(path: (string | number)[], value: unknown, changes: Map<string, Change>): void {
    const [head, index, name] = path
    if (path.length === 0) {
      if (!isObject(value)) return
      if (isObject(value.mission) && str(value.mission.mission_id) !== undefined) this.missions.add(value.mission.mission_id as string)
      for (const key of ['tasks', 'agent_ledger', 'waves']) if (value[key] !== undefined) this.set([key], value[key], changes)
      return
    }
    if (head === 'mission' && path.length === 1 && isObject(value) && str(value.mission_id) !== undefined) this.missions.add(value.mission_id as string)
    if (head === 'tasks') {
      if (path.length === 1) {
        if (isObject(value)) for (const id of Object.keys(value)) this.set(['tasks', id], value[id], changes)
      } else if (path.length === 2 && typeof index === 'string') {
        if (isObject(value)) for (const field of TASK_FIELDS) if (value[field] !== undefined) this.field(changes, `task:${index}`, 'task', [index], field, value[field])
      } else if (path.length === 3 && typeof index === 'string' && (TASK_FIELDS as readonly unknown[]).includes(name)) {
        this.field(changes, `task:${index}`, 'task', [index], name as string, value)
      }
      return
    }
    if (head === 'agent_ledger') {
      if (path.length === 1) {
        if (Array.isArray(value)) value.forEach((item, i) => this.set(['agent_ledger', i], item, changes))
      } else if (path.length === 2 && typeof index === 'number' && isObject(value)) {
        const run = str(value.agent_run_id) ?? `#${index}`
        const task = str(value.task_id)
        const known = this.ledger.get(index)
        this.ledger.set(index, { run, role: String(value.role), ...(task === undefined ? {} : { task }) })
        if (task !== undefined) {
          const tasks = this.runs.get(run) ?? new Set<string>()
          tasks.add(task)
          this.runs.set(run, tasks)
        }
        const tasks = task === undefined ? [] : [task]
        if (known?.run !== run) this.field(changes, `agent:${run}`, 'agent', tasks, 'run', `${String(value.role)} ${run} (${String(value.tier)})`)
        if (value.lifecycle_status !== undefined) this.field(changes, `agent:${run}`, 'agent', tasks, 'lifecycle', value.lifecycle_status)
      } else if (path.length === 3 && typeof index === 'number' && name === 'lifecycle_status') {
        const entry = this.ledger.get(index)
        if (entry !== undefined) this.field(changes, `agent:${entry.run}`, 'agent', entry.task === undefined ? [] : [entry.task], 'lifecycle', value)
      }
      return
    }
    if (head === 'waves') {
      if (path.length === 1) {
        if (Array.isArray(value)) value.forEach((item, i) => this.set(['waves', i], item, changes))
      } else if (path.length === 2 && typeof index === 'number' && isObject(value)) {
        const tasks = Array.isArray(value.task_ids) ? value.task_ids.filter((id): id is string => typeof id === 'string') : []
        const wave = { number: typeof value.wave_number === 'number' ? value.wave_number : index + 1, tasks }
        this.waves.set(index, wave)
        for (const field of WAVE_FIELDS) if (value[field] !== undefined) this.field(changes, `wave:${wave.number}`, 'wave', tasks, field, value[field])
      } else if (path.length === 3 && typeof index === 'number') {
        const wave = this.waves.get(index)
        if (wave === undefined) return
        if (name === 'task_ids' && Array.isArray(value)) wave.tasks = value.filter((id): id is string => typeof id === 'string')
        else if ((WAVE_FIELDS as readonly unknown[]).includes(name)) this.field(changes, `wave:${wave.number}`, 'wave', wave.tasks, name as string, value)
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The trace

/** Epoch ms of an ISO time; an unreadable one sorts last. */
function timeOf(at: string): number {
  const ms = Date.parse(at)
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY
}

function jsonLines(text: string | undefined): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  if (text === undefined) return out
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const value: unknown = JSON.parse(line)
      if (isObject(value)) out.push(value)
    } catch {
      // A torn or corrupt line: the trace shows what it can read.
    }
  }
  return out
}

/** Builds the trace of `target` from the repo's `.swarm/` files. Never writes. */
export function traceRepo(repoRoot: string, query: TraceQuery, io: TraceIo = NODE_TRACE_IO): Trace {
  const swarm = join(repoRoot, '.swarm')
  const observations: Obs[] = []
  const sources: string[] = []
  const missions = new Set<string>()
  const runs = new Map<string, Set<string>>()
  const workers = new Map<string, Set<string>>()
  const stats = { filesOpened: 0, bytesRead: 0, skipped: 0 }
  let order = 0
  let taskSeen = false
  const keep = (obs: Omit<Obs, 'order'>): void => {
    // A task trace keeps only its task's entries; a ticket trace (and a bare number, until it is
    // resolved) keeps every task's until the links are known.
    if (query.kind !== 'ticket' && obs.tasks.includes(query.id)) taskSeen = true
    if (query.kind === 'task' && !obs.tasks.includes(query.id)) return
    if (query.kind !== 'task' && obs.tasks.length === 0 && !obs.tickets.includes(query.n)) return
    observations.push({ ...obs, order: order++ })
  }

  const milestones = join(swarm, 'milestones')
  const milestoneNames = io.listDir(milestones).sort()
  for (const name of milestoneNames) {
    const dir = join(milestones, name)
    if (!io.listDir(dir).some(file => SEGMENT.test(file))) continue
    if (name !== '_board') missions.add(name)
    const dirRel = rel(repoRoot, dir)
    sources.push(`${dirRel}/`)
    const board = new BoardTracker()
    // The segment each event was read from, as the reader moves forward through the files.
    let segment = ''
    for (const event of io.readLog(dir, { stats, onSegment: file => (segment = file) })) {
      const path = `${dirRel}/${segment}`
      if (event.kind === BOARD_WRITE_KIND) {
        for (const change of board.take(event)) {
          keep({ at: event.at, kind: 'BOARD', text: `${change.kind} ${change.parts.join(' ')}`, path, seq: event.seq, tasks: change.tasks, tickets: [], logs: [] })
        }
        continue
      }
      const subjects = subjectsOf(event)
      if (subjects.tasks.length === 0 && subjects.tickets.length === 0) continue
      const outcome = event.kind === TASK_TRANSITION_KIND && isObject(event.data.outcome) ? event.data.outcome : undefined
      const worker = str(outcome?.worker_id)
      if (worker !== undefined) for (const task of subjects.tasks) workers.set(worker, (workers.get(worker) ?? new Set()).add(task))
      keep({ at: event.at, kind: event.kind, text: clip(eventText(event)), path, seq: event.seq, tasks: subjects.tasks, tickets: subjects.tickets, logs: logsOf(event.data) })
    }
    for (const mission of board.missions) missions.add(mission)
    for (const [run, tasks] of board.runs) runs.set(run, new Set([...(runs.get(run) ?? []), ...tasks]))
  }

  // Telemetry: the current missions' rows when the logs name any, else every row.
  const telemetry = join(swarm, 'telemetry')
  const inScope = (row: Record<string, unknown>): boolean => missions.size === 0 || missions.has(String(row.mission_id))
  const outcomesFile = join(telemetry, 'outcomes.jsonl')
  const outcomeRows = new Map<string, Record<string, unknown>>()
  const outcomesText = io.readText(outcomesFile)
  if (outcomesText !== undefined) sources.push(rel(repoRoot, outcomesFile))
  for (const row of jsonLines(outcomesText)) {
    if (str(row.task_id) === undefined || !inScope(row)) continue
    const id = str(row.record_id) ?? `${String(row.mission_id)}:${String(row.task_id)}:${String(row.attempt)}`
    outcomeRows.delete(id)
    outcomeRows.set(id, row)
  }
  for (const row of outcomeRows.values()) {
    const actual = isObject(row.actual) ? row.actual : {}
    const review = isObject(row.review) ? row.review : {}
    const text = `${String(row.role)} attempt ${String(row.attempt)} wave ${String(row.wave)}: ${String(actual.status)}, verify exit ${String(actual.verify_exit ?? 'none')}, review ${String(review.opus_verdict)} (${String(review.failure_category)}) [${String(row.mission_id)}]`
    keep({ at: String(row.ts), kind: 'TELEMETRY', text, path: rel(repoRoot, outcomesFile), tasks: [row.task_id as string], tickets: [], logs: str(row.artifact_dir) === undefined ? [] : [row.artifact_dir as string] })
  }
  const advisoriesFile = join(telemetry, 'advisories.jsonl')
  const advisoriesText = io.readText(advisoriesFile)
  if (advisoriesText !== undefined) sources.push(rel(repoRoot, advisoriesFile))
  for (const row of jsonLines(advisoriesText)) {
    if (str(row.task_id) === undefined || !inScope(row)) continue
    keep({ at: String(row.at), kind: 'ADVISORY', text: `${String(row.rule_id)} (run ${String(row.run_seq)}) [${String(row.mission_id)}]`, path: rel(repoRoot, advisoriesFile), tasks: [row.task_id as string], tickets: [], logs: [] })
  }

  // A bare number is the task of that id when any source names one, else a ticket.
  const target: TraceTarget = query.kind === 'number' ? (taskSeen ? { kind: 'task', id: query.id } : { kind: 'ticket', n: query.n }) : query

  // The traced tasks: the task, or every task an event of the ticket names.
  const traced = new Set<string>()
  if (target.kind === 'task') traced.add(target.id)
  else for (const obs of observations) if (obs.tickets.includes(target.n)) for (const task of obs.tasks) traced.add(task)
  const entries = observations
    .filter(obs => (target.kind === 'task' ? obs.tasks.includes(target.id) : obs.tasks.some(task => traced.has(task)) || obs.tickets.includes(target.n)))
    .map(obs => ({ obs, time: timeOf(obs.at) }))
    .sort((a, b) => a.time - b.time || a.obs.order - b.obs.order)
    .map(({ obs: { order: _order, tickets: _tickets, ...entry } }) => ({ ...entry, tasks: entry.tasks.filter(task => traced.has(task)) }))

  // Logs: run logs named after a traced task or after an agent run only traced tasks ran under
  // (`<run>-gate-verify.log`, and the worker's own `verify-<run>-<seq>.log`).
  const starts = new Set([...traced].flatMap(task => [`${task}-`, `${task}.`]))
  for (const owners of [runs, workers]) {
    for (const [run, tasks] of owners) if ([...tasks].every(task => traced.has(task))) for (const start of [`${run}-`, `${run}.`, `verify-${run}-`]) starts.add(start)
  }
  const logsDir = join(swarm, 'logs')
  const logs = new Set<string>()
  for (const name of io.listDir(logsDir).sort()) {
    for (const start of starts) {
      if (name.startsWith(start)) {
        logs.add(rel(repoRoot, join(logsDir, name)))
        break
      }
    }
  }
  for (const entry of entries) for (const log of entry.logs) logs.add(log)
  if (target.kind === 'ticket') {
    for (const name of milestoneNames) {
      const store = join(milestones, name, 'tickets')
      if (io.listDir(store).includes(`${target.n}.md`)) logs.add(rel(repoRoot, join(store, `${target.n}.md`)))
    }
  }
  return { target, tasks: [...traced].sort(), entries, logs: [...logs], sources, skipped: stats.skipped }
}

function targetName(target: TraceTarget): string {
  return target.kind === 'task' ? `task ${target.id}` : `ticket #${target.n}`
}

/** The trace as text: one line per entry (time, kind, what happened, where it was read), then its logs. */
export function formatTrace(trace: Trace): string[] {
  const lines = [`trace ${targetName(trace.target)}: ${trace.entries.length} entr${trace.entries.length === 1 ? 'y' : 'ies'}${trace.target.kind === 'ticket' ? `, tasks ${trace.tasks.length === 0 ? 'none' : trace.tasks.join(', ')}` : ''}`]
  for (const entry of trace.entries) {
    const tasks = trace.target.kind === 'ticket' && entry.tasks.length > 0 ? ` [${entry.tasks.join(', ')}]` : ''
    lines.push(`${entry.at}  ${entry.kind}${tasks}  ${entry.text}`)
    lines.push(`    at ${entry.path}${entry.seq === undefined ? '' : `#seq=${entry.seq}`}`)
    for (const log of entry.logs) lines.push(`    log ${log}`)
  }
  lines.push(trace.logs.length === 0 ? 'logs: none' : 'logs:')
  for (const log of trace.logs) lines.push(`  ${log}`)
  if (trace.skipped > 0) lines.push(`skipped: ${trace.skipped} unreadable log line${trace.skipped === 1 ? '' : 's'}`)
  lines.push(`read: ${trace.sources.length === 0 ? 'nothing' : trace.sources.join(', ')}`)
  return lines
}
