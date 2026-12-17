// v0.2 E13.2 (#100) · `supervisor-cli stats [--milestone <id>]` (design §3.12): what the recorded
// runs say, computed from recorded data only ($0: no model call, no network, never a write).
//
//   - failures: a histogram of distinct failures by code and class (shared/errors.ts), from the
//     kernel events that carry one: a TASK_TRANSITION ladder rung's `outcome.failure`, a GATE_RESULT
//     fail, an ACTIVITY_FAILED and a BLOCKED stop. One failure is counted once, keyed by (log dir,
//     task, failed attempt, code): a gate fail, the activity that failed with it and the ladder move
//     it causes are one failure. The attempt of a gate or activity event is the `attempt:<n>` part of
//     its key; a ladder move's is the task's attempt before the move. A BLOCKED stop, and a failure
//     with no task or attempt, counts once per event. `by_source` counts every event per source.
//   - ladder: per retry-ladder rung (shared/status.ts TASK_LADDER_STEPS), how many tasks reached it
//     and the status each task ended in at it (its last TASK_TRANSITION).
//   - advisories: each advisory rule's precision (supervisor/advisory-stats.ts), its recorded rows
//     against outcomes.jsonl; with --milestone, only the advisories of the milestone's batches.
//   - roles: agent runs, tokens and wall time by ledger role, from the logged board's agent ledger
//     (BOARD_WRITE groups), each run counted once in its last recorded state.
//   - batches: per batch, the logged board's final status and task count, and the milestone
//     ledger's tickets in the batch (TICKET_* events).
//
// Sources: the kernel event logs under `.swarm/milestones/<dir>/` (every dir, or the one --milestone
// names plus the boards and ledger runs of its batches from `_board/`), read once and lock-free
// through the trace's TraceIo, and `.swarm/telemetry/advisories.jsonl` with `outcomes.jsonl`. A
// record these readers cannot use (a malformed event, a board part with no open group, a board group
// whose ops do not apply, a milestone move the table refuses) is skipped and counted, never fatal.

import { join } from 'node:path'

import type { CswarmEvent } from '../../shared/events'
import { classOfCode, ERROR_CLASSES } from '../../shared/errors'
import type { ErrorClass } from '../../shared/errors'
import { TASK_LADDER_STEPS } from '../../shared/status'
import { advisoriesPath, advisoryPrecision, readAdvisories } from '../advisory-stats'
import type { AdvisoryStats } from '../advisory-stats'
import { nearestRank } from '../analyze-telemetry'
import { applyOps, BOARD_WRITE_KIND, isMilestoneKind, reduceMilestone, TASK_TRANSITION_KIND } from '../kernel/project'
import type { BoardOp, Json, JsonObject, MilestoneState } from '../kernel/project'
import { CswarmError } from '../support'
import { outcomesPath, readTelemetryOutcomes } from '../telemetry'
import { NODE_TRACE_IO } from './trace'
import type { TraceIo } from './trace'

export type FailureSource = 'ladder' | 'gate' | 'activity' | 'blocked'

export type FailureRow = {
  class: ErrorClass
  code: string
  /** Distinct failures. */
  count: number
  /** Events per source (a failure seen by a gate and by the ladder is one in each). */
  by_source: Partial<Record<FailureSource, number>>
}
export type FailureClassRow = { class: ErrorClass; count: number; codes: FailureRow[] }

export type LadderRungRow = {
  rung: string
  /** Tasks whose ladder step was this rung at some point (a rung a failure skipped is not reached). */
  reached: number
  /** Tasks whose last transition left them at this rung, by the status they ended in. */
  ended: Record<string, number>
}

export type RoleRow = {
  role: string
  runs: number
  total_tokens: number
  output_tokens: number
  /** Runs with both a start and a finish time. */
  timed_runs: number
  total_ms: number
  /** Median wall time of a timed run (nearest rank); null when none is timed. */
  p50_ms: number | null
}

export type BatchRow = {
  batch: string
  /** The logged board's final status; null when no board named the batch. */
  board_status: string | null
  tasks: number
  tasks_done: number
  tickets: number
  tickets_done: number
  /** The board ended DONE, or (no board) every ticket of the batch is DONE. */
  succeeded: boolean
}

export type RepoStats = {
  milestone: string | null
  failures: { total: number; classes: FailureClassRow[] }
  ladder: { tasks: number; rungs: LadderRungRow[] }
  advisories: AdvisoryStats
  roles: RoleRow[]
  batches: BatchRow[]
  /** Records skipped as unusable (unreadable log lines included). */
  skipped: number
  /** Repo-relative log dirs and files read. */
  sources: string[]
}

const SEGMENT = /^events(-\d{12})?\.jsonl$/
const BOARD_DIR = '_board'
const ATTEMPT_KEY = /^task:([^:]+):attempt:(\d+):/
const MILESTONE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function classOf(klass: unknown, code: string): ErrorClass {
  return (ERROR_CLASSES as readonly unknown[]).includes(klass) ? (klass as ErrorClass) : classOfCode(code)
}

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** The failure an event records, with where it came from; undefined for an event that records none. */
function failureOf(event: CswarmEvent): { source: FailureSource; class: ErrorClass; code: string } | undefined {
  const data = event.data
  switch (event.kind) {
    case TASK_TRANSITION_KIND: {
      const failure = isObject(data.outcome) && isObject(data.outcome.failure) ? data.outcome.failure : undefined
      const code = str(failure?.code)
      return code === undefined ? undefined : { source: 'ladder', class: classOf(failure?.class, code), code }
    }
    case 'GATE_RESULT': {
      const failure = data.outcome === 'fail' && isObject(data.failure) ? data.failure : undefined
      const code = str(failure?.code)
      return code === undefined ? undefined : { source: 'gate', class: classOf(failure?.class, code), code }
    }
    case 'ACTIVITY_FAILED': {
      const code = str(data.code)
      return code === undefined ? undefined : { source: 'activity', class: classOf(data.class, code), code }
    }
    case 'BLOCKED': {
      const code = str(data.code)
      return code === undefined ? undefined : { source: 'blocked', class: classOf(undefined, code), code }
    }
    default:
      return undefined
  }
}

type LedgerRun = { mission: string; role: string; total_tokens: number; output_tokens: number; ms: number | undefined }
type TaskLadder = { status: string; step: number; attempt: number; visited: Set<number> }

/** One log dir's board replay: complete BOARD_WRITE groups applied in order, the touched ledger rows kept. */
class BoardReplay {
  private board: Json | null = null
  private pending: { write: number; parts: number; ops: BoardOp[][] } | null = null
  skipped = 0

  constructor(
    private readonly runs: Map<string, LedgerRun>,
    private readonly boards: Map<string, JsonObject>,
  ) {}

  take(event: CswarmEvent): void {
    const { write, part, parts, ops } = event.data
    if (!(typeof write === 'number' && typeof part === 'number' && typeof parts === 'number' && Array.isArray(ops))) {
      this.skipped++
      return
    }
    if (part === 0) this.pending = { write, parts, ops: [ops as BoardOp[]] }
    else if (this.pending !== null && this.pending.write === write && this.pending.ops.length === part) this.pending.ops.push(ops as BoardOp[])
    else {
      // A part with no open group: the group never committed.
      this.pending = null
      this.skipped++
      return
    }
    if (this.pending.ops.length < this.pending.parts) return
    const group = this.pending.ops.flat()
    this.pending = null
    let next: Json | null
    try {
      next = applyOps(this.board, group)
    } catch {
      this.skipped++
      return
    }
    if (!isObject(next)) return
    this.board = next
    const board = next as JsonObject
    const mission = isObject(board.mission) ? str(board.mission.mission_id) : undefined
    if (mission !== undefined) this.boards.set(mission, board)
    // The ledger rows this group touched (all of them when it set the ledger or the root whole).
    const ledger = Array.isArray(board.agent_ledger) ? board.agent_ledger : []
    const touched = new Set<number>()
    for (const op of group) {
      const path = Array.isArray(op) && Array.isArray(op[1]) ? op[1] : []
      if (path.length === 0 || (path[0] === 'agent_ledger' && path.length === 1)) ledger.forEach((_, i) => touched.add(i))
      else if (path[0] === 'agent_ledger' && typeof path[1] === 'number') touched.add(path[1])
    }
    for (const index of touched) {
      const row = ledger[index]
      if (!isObject(row)) continue
      const run = str(row.agent_run_id)
      if (run === undefined) continue
      const started = typeof row.started_at === 'string' ? Date.parse(row.started_at) : Number.NaN
      const finished = typeof row.finished_at === 'string' ? Date.parse(row.finished_at) : Number.NaN
      const ms = Number.isFinite(started) && Number.isFinite(finished) && finished >= started ? finished - started : undefined
      this.runs.set(`${mission ?? ''}\u0000${run}`, {
        mission: mission ?? '',
        role: str(row.role) ?? '?',
        total_tokens: typeof row.total_tokens === 'number' ? row.total_tokens : 0,
        output_tokens: typeof row.output_tokens === 'number' ? row.output_tokens : 0,
        ms,
      })
    }
  }
}

/** The repo's stats from its recorded events and telemetry. `milestone` limits them to one log dir and its batches. */
export function repoStats(repoRoot: string, options: { milestone?: string } = {}, io: TraceIo = NODE_TRACE_IO): RepoStats {
  const milestones = join(repoRoot, '.swarm', 'milestones')
  const milestone = options.milestone
  if (milestone !== undefined && !MILESTONE_NAME.test(milestone)) throw new CswarmError('USAGE', `--milestone ${JSON.stringify(milestone)} is not a milestone id`)
  // With --milestone: its log, then `_board/` for the boards and ledger runs of its batches only.
  const names = milestone === undefined ? io.listDir(milestones).sort() : milestone === BOARD_DIR ? [milestone] : [milestone, BOARD_DIR]
  const sources: string[] = []
  const counts = new Map<string, FailureRow>()
  const tasks = new Map<string, TaskLadder>()
  const runs = new Map<string, LedgerRun>()
  const boards = new Map<string, JsonObject>()
  const ledgers: MilestoneState[] = []
  const batchIds = new Set<string>()
  const stats = { filesOpened: 0, bytesRead: 0, skipped: 0 }
  const seenFailures = new Set<string>()
  let skipped = 0
  let anonymous = 0

  for (const name of names) {
    const dir = join(milestones, name)
    if (!io.listDir(dir).some(file => SEGMENT.test(file))) {
      if (name === milestone) throw new CswarmError('USAGE', `no milestone log .swarm/milestones/${milestone}/`)
      continue
    }
    sources.push(`.swarm/milestones/${name}/`)
    const replay = new BoardReplay(runs, boards)
    let ledger: MilestoneState | null = null
    const boardOnly = milestone !== undefined && name !== milestone
    for (const event of io.readLog(dir, { stats })) {
      if (event.kind === BOARD_WRITE_KIND) {
        replay.take(event)
        continue
      }
      if (boardOnly) continue
      if (isMilestoneKind(event.kind)) {
        try {
          ledger = reduceMilestone(ledger, event)
        } catch {
          skipped++
        }
        continue
      }
      const failure = failureOf(event)
      if (failure !== undefined) {
        const key = `${failure.class}\u0000${failure.code}`
        const row = counts.get(key) ?? { class: failure.class, code: failure.code, count: 0, by_source: {} }
        row.by_source[failure.source] = (row.by_source[failure.source] ?? 0) + 1
        counts.set(key, row)
        // The failed attempt: a ladder move's is the task's attempt before the move; a gate's or an activity's is in its key.
        const keyed = ATTEMPT_KEY.exec(event.key)
        let task: string | undefined
        let attempt: number | undefined
        if (failure.source === 'ladder') {
          task = str(event.data.task_id)
          const before = task === undefined ? undefined : tasks.get(`${name}\u0000${task}`)?.attempt
          attempt = before ?? (typeof event.data.attempt === 'number' ? event.data.attempt : undefined)
        } else if (failure.source !== 'blocked' && keyed !== null) {
          task = str(event.data.task_id) ?? keyed[1]
          attempt = Number(keyed[2])
        }
        const identity = task === undefined || attempt === undefined ? `#${anonymous++}` : `${name}\u0000${task}\u0000${attempt}\u0000${failure.code}`
        if (!seenFailures.has(identity)) {
          seenFailures.add(identity)
          row.count++
        }
      }
      if (event.kind === TASK_TRANSITION_KIND) {
        const id = str(event.data.task_id)
        const to = str(event.data.to)
        const step = event.data.ladder_step
        if (id === undefined || to === undefined || !(typeof step === 'number' && Number.isSafeInteger(step) && step >= 0 && step < TASK_LADDER_STEPS.length)) {
          skipped++
          continue
        }
        const key = `${name}\u0000${id}`
        const visited = tasks.get(key)?.visited ?? new Set<number>()
        visited.add(step)
        const attempt = typeof event.data.attempt === 'number' ? event.data.attempt : (tasks.get(key)?.attempt ?? 0)
        tasks.set(key, { status: to, step, attempt, visited })
      }
    }
    skipped += replay.skipped
    if (ledger !== null) ledgers.push(ledger)
  }
  skipped += stats.skipped

  // A scoped run keeps only the boards and ledger runs of the milestone's batches.
  if (milestone !== undefined && milestone !== BOARD_DIR) {
    const scoped = new Set<string>()
    for (const ledger of ledgers) for (const ticket of Object.values(ledger.tickets)) if (ticket.batch !== null) scoped.add(ticket.batch)
    for (const id of [...boards.keys()]) if (!scoped.has(id)) boards.delete(id)
    for (const [key, run] of [...runs]) if (!scoped.has(run.mission)) runs.delete(key)
  }

  // Failures: classes by count, codes within a class by count (ties by name).
  const classes = new Map<ErrorClass, FailureClassRow>()
  for (const row of counts.values()) {
    const entry = classes.get(row.class) ?? { class: row.class, count: 0, codes: [] }
    entry.count += row.count
    entry.codes.push(row)
    classes.set(row.class, entry)
  }
  const classRows = [...classes.values()].sort((a, b) => b.count - a.count || byName(a.class, b.class))
  for (const entry of classRows) entry.codes.sort((a, b) => b.count - a.count || byName(a.code, b.code))
  // A code seen only as a duplicate of a failure counted under another class keeps its sources, at count 0.

  // The ladder: tasks that reached each rung, and where each task ended.
  const rungs: LadderRungRow[] = TASK_LADDER_STEPS.map(rung => ({ rung, reached: 0, ended: {} }))
  for (const task of tasks.values()) {
    for (const step of task.visited) (rungs[step] as LadderRungRow).reached++
    const ended = (rungs[task.step] as LadderRungRow).ended
    ended[task.status] = (ended[task.status] ?? 0) + 1
  }

  // Roles: every ledger run once, in its last recorded state.
  const roles = new Map<string, { row: RoleRow; times: number[] }>()
  for (const run of runs.values()) {
    const entry = roles.get(run.role) ?? { row: { role: run.role, runs: 0, total_tokens: 0, output_tokens: 0, timed_runs: 0, total_ms: 0, p50_ms: null }, times: [] }
    entry.row.runs++
    entry.row.total_tokens += run.total_tokens
    entry.row.output_tokens += run.output_tokens
    if (run.ms !== undefined) {
      entry.row.timed_runs++
      entry.row.total_ms += run.ms
      entry.times.push(run.ms)
    }
    roles.set(run.role, entry)
  }
  const roleRows = [...roles.values()]
    .map(({ row, times }) => ({ ...row, p50_ms: times.length === 0 ? null : nearestRank(times, 50) }))
    .sort((a, b) => byName(a.role, b.role))

  // Batches: each logged board's mission, and each batch the milestone ledgers put tickets in.
  const batches = new Map<string, BatchRow>()
  const batchOf = (id: string): BatchRow => {
    const found = batches.get(id)
    if (found !== undefined) return found
    const row: BatchRow = { batch: id, board_status: null, tasks: 0, tasks_done: 0, tickets: 0, tickets_done: 0, succeeded: false }
    batches.set(id, row)
    return row
  }
  for (const [id, board] of boards) {
    const row = batchOf(id)
    row.board_status = str(board.status) ?? null
    const records = isObject(board.tasks) ? Object.values(board.tasks) : []
    row.tasks = records.length
    row.tasks_done = records.filter(record => isObject(record) && record.status === 'DONE').length
  }
  for (const ledger of ledgers) {
    for (const ticket of Object.values(ledger.tickets)) {
      if (ticket.batch === null) continue
      const row = batchOf(ticket.batch)
      row.tickets++
      if (ticket.status === 'DONE') row.tickets_done++
    }
  }
  for (const row of batches.values()) {
    row.succeeded = row.board_status === null ? row.tickets > 0 && row.tickets_done === row.tickets : row.board_status === 'DONE'
    batchIds.add(row.batch)
  }
  const batchRows = [...batches.values()].sort((a, b) => byName(a.batch, b.batch))

  // Advisory precision: the recorded advisories (with --milestone, the milestone's batches') against outcomes.jsonl.
  const read = readAdvisories(advisoriesPath(repoRoot))
  if (!read.missing) sources.push('.swarm/telemetry/advisories.jsonl')
  const rows = milestone === undefined ? read.rows : read.rows.filter(row => row.mission_id === milestone || batchIds.has(row.mission_id))
  const outcomes = readTelemetryOutcomes(outcomesPath(repoRoot))
  const advisories = { ...advisoryPrecision(rows, outcomes), malformed_lines: read.malformed_lines }

  const total = classRows.reduce((sum, entry) => sum + entry.count, 0)
  return {
    milestone: milestone ?? null,
    failures: { total, classes: classRows },
    ladder: { tasks: tasks.size, rungs },
    advisories,
    roles: roleRows,
    batches: batchRows,
    skipped,
    sources,
  }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

/** The stats as text: failures by class, ladder rungs, advisory precision, cost by role, batches. */
export function formatRepoStats(stats: RepoStats, advisoryLines: readonly string[]): string[] {
  const lines: string[] = [`stats${stats.milestone === null ? '' : ` for milestone ${stats.milestone}`}`]
  lines.push(`failures: ${stats.failures.total} distinct`)
  for (const entry of stats.failures.classes) {
    lines.push(`  ${entry.class} ${entry.count}`)
    for (const row of entry.codes) {
      const sources = Object.entries(row.by_source)
        .map(([source, n]) => `${source} ${n}`)
        .join(', ')
      lines.push(`    ${row.code} ${row.count} (${sources})`)
    }
  }
  lines.push(`ladder: ${stats.ladder.tasks} task(s)`)
  for (const rung of stats.ladder.rungs) {
    const ended = Object.entries(rung.ended)
      .sort(([a], [b]) => byName(a, b))
      .map(([status, n]) => `${status} ${n}`)
      .join(', ')
    lines.push(`  ${rung.rung} reached ${rung.reached}${ended === '' ? '' : `, ended ${ended}`}`)
  }
  lines.push(...advisoryLines)
  lines.push(stats.roles.length === 0 ? 'roles: none recorded' : 'roles:')
  for (const role of stats.roles) {
    lines.push(`  ${role.role} runs ${role.runs} tokens ${role.total_tokens} (output ${role.output_tokens}) time ${seconds(role.total_ms)} over ${role.timed_runs} timed, p50 ${role.p50_ms === null ? 'n/a' : seconds(role.p50_ms)}`)
  }
  const succeeded = stats.batches.filter(batch => batch.succeeded).length
  lines.push(stats.batches.length === 0 ? 'batches: none recorded' : `batches: ${succeeded}/${stats.batches.length} succeeded`)
  for (const batch of stats.batches) {
    lines.push(`  ${batch.batch} ${batch.succeeded ? 'ok' : 'not ok'} board ${batch.board_status ?? '-'} tasks ${batch.tasks_done}/${batch.tasks} tickets ${batch.tickets_done}/${batch.tickets}`)
  }
  if (stats.skipped > 0) lines.push(`skipped: ${stats.skipped} unusable record(s)`)
  lines.push(`read: ${stats.sources.length === 0 ? 'nothing' : stats.sources.join(', ')}`)
  return lines
}
