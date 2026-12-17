// v0.2 E13.1 (#99) · `supervisor-cli trace <ticket|task>` (design §3.12): every recorded event of a
// task's or a ticket's life, from the kernel logs, the logged board and telemetry, each with the file it
// came from. Read-only. No model, no network, no wall-clock assertion: the 100-ticket soak's "under a
// second" is proven by the work being linear (each log read once, each event visited once).
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import { openTaskMachine } from '../supervisor/exec/task-machine'
import { openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { EventLog, ReadStats } from '../supervisor/kernel/log'
import { BOARD_WRITE_KIND, boardWriteParts } from '../supervisor/kernel/project'
import type { JsonObject } from '../supervisor/kernel/project'
import { formatTrace, NODE_TRACE_IO, parseTraceTarget, traceRepo } from '../supervisor/obs/trace'
import type { TraceIo } from '../supervisor/obs/trace'
import { CLI } from './engine-fixtures'
import { expectCliFailure, expectFailure, forbidNetwork, runCli, tempDir, tempRepo } from './helpers'

beforeAll(forbidNetwork)

type Fixture = { root: string; tasks: string[] }

/** A shared clock: one second per event across every log, so the trace's time order is fixed. */
function clock(): () => Date {
  let tick = 0
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++))
}

/** A `.swarm/` as a mission of `tickets` tickets leaves it: one task per ticket, T1 retried once. */
function buildSwarm(tickets: number, options: { rotateBytes?: number; root?: string } = {}): Fixture {
  const root = options.root ?? tempDir()
  const swarm = join(root, '.swarm')
  const now = clock()
  const rotate = options.rotateBytes === undefined ? {} : { rotateBytes: options.rotateBytes }
  const boardLog = openEventLog(join(swarm, 'milestones', '_board'), { runId: 'run-1', now, ...rotate })
  const log = openEventLog(join(swarm, 'milestones', 'm1'), { runId: 'run-1', now, ...rotate })
  const machine = openTaskMachine(log)
  const tasks = Array.from({ length: tickets }, (_, i) => `T${i + 1}`)

  let board: JsonObject | null = null
  const writeBoard = (next: JsonObject): void => {
    const parts = boardWriteParts(board, next)
    const write = boardLog.nextSeq
    parts.forEach((ops, part) => boardLog.append({ kind: BOARD_WRITE_KIND, key: `board:${write}:${part}`, data: { write, part, parts: parts.length, ops } }))
    board = JSON.parse(JSON.stringify(next)) as JsonObject
  }
  const state: JsonObject = {
    schema_version: 1,
    mission: { mission_id: 'm1' },
    status: 'RUNNING',
    tasks: Object.fromEntries(tasks.map(id => [id, { task_id: id, status: 'QUEUED', wave: 1, worker_id: `w-${id}`, tier: 'haiku', turn: 0 }])),
    waves: [{ wave_number: 1, task_ids: tasks, review_cycles: 0 }],
    agent_ledger: [],
  }
  const setTask = (id: string, fields: JsonObject): void => {
    Object.assign((state.tasks as Record<string, JsonObject>)[id] as JsonObject, fields)
    writeBoard(state)
  }
  writeBoard(state)

  for (const [i, id] of tasks.entries()) {
    const n = i + 1
    log.append({ kind: 'TICKET_BATCHED', key: `ticket:${n}:batch`, data: { ticket: n, task_ids: [id] } })
    machine.apply(id, { type: 'PLANNED' })
    machine.apply(id, { type: 'DEPS_MERGED' })
    machine.apply(id, { type: 'STARTED', worker_id: `w-${id}` })
    ;(state.agent_ledger as JsonObject[]).push({ agent_run_id: `w-${id}`, role: 'worker', task_id: id, tier: 'haiku', lifecycle_status: 'ACTIVE' })
    setTask(id, { status: 'RUNNING', turn: 3 })
    log.append({ kind: 'ACTIVITY_INTENT', key: `task:${id}:attempt:1:verify`, data: { activity: 'verify' } })
    if (id === 'T1') {
      log.append({ kind: 'ACTIVITY_FAILED', key: 'task:T1:attempt:1:verify', data: { activity: 'verify', class: 'TASK_FAULT', code: 'VERIFY_FAILED', message: 'exit 1' } })
      machine.apply(id, { type: 'WORKER_FINISHED' })
      log.append({
        kind: 'GATE_RESULT',
        key: 'task:T1:attempt:1:gate:verify',
        data: { gate: 'verify', task_id: 'T1', position: 0, outcome: 'fail', failure: { gate: 'verify', class: 'TASK_FAULT', code: 'VERIFY_FAILED', files: ['src/a.ts'], files_omitted: 0, digest: 'EXIT 1' } },
      })
      machine.apply(id, { type: 'RETRY_SAME_WORKTREE', failure: { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'EXIT 1' } })
      log.append({ kind: 'BLOCKED', key: 'task:T1:blocked', data: { reason: 'verify failed', code: 'VERIFY_FAILED', task_id: 'T1', log_path: '.swarm/logs/w-T1-gate-verify.log' } })
      machine.apply(id, { type: 'RETRY_READY' })
      machine.apply(id, { type: 'STARTED', worker_id: `w-${id}` })
    } else {
      log.append({ kind: 'ACTIVITY_DONE', key: `task:${id}:attempt:1:verify`, data: { activity: 'verify', result: { exit: 0 } } })
    }
    machine.apply(id, { type: 'WORKER_FINISHED' })
    machine.apply(id, { type: 'GATES_PASSED' })
    machine.apply(id, { type: 'MERGED', commit: `c0ffee${n}` })
    ;((state.agent_ledger as JsonObject[]).at(-1) as JsonObject).lifecycle_status = 'DONE'
    setTask(id, { status: 'DONE', turn: 9 })
  }
  ;((state.waves as JsonObject[])[0] as JsonObject).review_verdict = 'PASS'
  writeBoard(state)
  close(log, boardLog)

  const telemetry = join(swarm, 'telemetry')
  mkdirSync(telemetry, { recursive: true })
  const row = (mission: string, id: string, attempt: number, status: string, ts: string) =>
    JSON.stringify({ record_id: `${mission}:w1:${id}:a${attempt}`, mission_id: mission, wave: 1, task_id: id, attempt, role: 'worker', ts, actual: { status, verify_exit: status === 'DONE' ? 0 : 1 }, review: { opus_verdict: 'PASS', failure_category: 'NONE' }, artifact_dir: `.swarm/telemetry/artifacts/${mission}/${id}` })
  writeFileSync(
    join(telemetry, 'outcomes.jsonl'),
    [row('m1', 'T1', 0, 'FAILED', '2026-01-01T00:00:30Z'), row('m1', 'T1', 0, 'DONE', '2026-01-01T00:00:30Z'), row('old-mission', 'T1', 0, 'FAILED', '2025-12-01T00:00:00Z'), '{torn', ''].join('\n'),
  )
  writeFileSync(join(telemetry, 'advisories.jsonl'), `${JSON.stringify({ mission_id: 'm1', run_seq: 1, task_id: 'T1', rule_id: 'ADV_LARGE_DIFF', at: '2026-01-01T00:00:31Z' })}\n`)
  mkdirSync(join(swarm, 'logs'), { recursive: true })
  for (const name of ['w-T1-gate-verify.log', 'T1.partial.diff', 'w-T2-gate-verify.log', 'T10-gate-verify.log', 'verify-w-T1-1.log', 'verify-w-T2-1.log']) writeFileSync(join(swarm, 'logs', name), 'log\n')
  mkdirSync(join(swarm, 'milestones', 'm1', 'tickets'), { recursive: true })
  writeFileSync(join(swarm, 'milestones', 'm1', 'tickets', '1.md'), '# ticket 1\n')
  return { root, tasks }
}

function close(...logs: EventLog[]): void {
  for (const log of logs) log.close()
}

/** Every file and directory under `dir`: a file's content hash and mtime, a directory's mtime. */
function fileStates(dir: string): Record<string, string> {
  const out: Record<string, string> = { '.': `dir ${statSync(dir).mtimeMs}` }
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name)
    const stat = statSync(path)
    out[name] = stat.isFile() ? `${createHash('sha256').update(readFileSync(path)).digest('hex')} ${stat.mtimeMs}` : `dir ${stat.mtimeMs}`
  }
  return out
}

/** The real reads, counted. */
function countingIo(): { io: TraceIo; logReads: string[]; textReads: string[]; stats: ReadStats; visited: { count: number } } {
  const logReads: string[] = []
  const textReads: string[] = []
  const stats: ReadStats = { filesOpened: 0, bytesRead: 0, skipped: 0 }
  const visited = { count: 0 }
  const io: TraceIo = {
    *readLog(dir, options) {
      logReads.push(dir)
      for (const event of readEventLog(dir, { ...options, stats })) {
        visited.count += 1
        yield event
      }
    },
    readText(path) {
      textReads.push(path)
      return NODE_TRACE_IO.readText(path)
    },
    listDir: NODE_TRACE_IO.listDir,
  }
  return { io, logReads, textReads, stats, visited }
}

function logBytes(dir: string): number {
  return readdirSync(dir)
    .filter(name => /^events(-\d{12})?\.jsonl$/.test(name))
    .reduce((sum, name) => sum + statSync(join(dir, name)).size, 0)
}

function eventCount(dir: string): number {
  let count = 0
  for (const _event of readEventLog(dir)) count += 1
  return count
}

describe('trace target', () => {
  it('reads a task id or a ticket number, and refuses anything else with USAGE', async () => {
    expect(parseTraceTarget('T1')).toEqual({ kind: 'task', id: 'T1' })
    expect(parseTraceTarget('#7')).toEqual({ kind: 'ticket', n: 7 })
    expect(parseTraceTarget('7')).toEqual({ kind: 'number', id: '7', n: 7 })
    await expectFailure(() => parseTraceTarget('../etc'), 'USAGE', 'PREREQUISITE')
  })
})

describe('trace of a task', () => {
  const fixture = buildSwarm(3)

  it('renders every event of the task, in time order, each with its log path (output fixture)', () => {
    const lines = formatTrace(traceRepo(fixture.root, parseTraceTarget('T1')))
    expect(lines).toEqual(TRACE_T1_FIXTURE)
  })

  it('keeps only the task: no event, run log or telemetry row of another task or another mission', () => {
    const trace = traceRepo(fixture.root, { kind: 'task', id: 'T1' })
    expect(trace.entries.length).toBeGreaterThan(0)
    for (const entry of trace.entries) expect(entry.tasks).toContain('T1')
    expect(trace.logs).not.toContain('.swarm/logs/w-T2-gate-verify.log')
    expect(trace.logs).not.toContain('.swarm/logs/T10-gate-verify.log')
    expect(trace.entries.filter(entry => entry.kind === 'TELEMETRY').map(entry => entry.logs)).toEqual([['.swarm/telemetry/artifacts/m1/T1']])
  })

  it("shows the task's board changes (status, agent runs, its wave's review) and not its turn counters", () => {
    const board = traceRepo(fixture.root, { kind: 'task', id: 'T2' }).entries.filter(entry => entry.kind === 'BOARD')
    expect(board.map(entry => entry.text)).toEqual([
      'task status=QUEUED wave=1 worker_id=w-T2 tier=haiku',
      'task status=RUNNING',
      'agent run=worker w-T2 (haiku) lifecycle=ACTIVE',
      'task status=DONE',
      'agent lifecycle=DONE',
      'wave review_verdict=PASS',
    ])
  })

  it("lists the task's own worker verify logs (verify-<agent run>-<seq>.log), not another task's", () => {
    expect(traceRepo(fixture.root, { kind: 'task', id: 'T1' }).logs).toContain('.swarm/logs/verify-w-T1-1.log')
    expect(traceRepo(fixture.root, { kind: 'task', id: 'T2' }).logs).toEqual(expect.arrayContaining(['.swarm/logs/verify-w-T2-1.log']))
    expect(traceRepo(fixture.root, { kind: 'task', id: 'T2' }).logs).not.toContain('.swarm/logs/verify-w-T1-1.log')
  })

  it('never writes, creates or locks anything under .swarm/, even while the writers hold their logs', async () => {
    const live = buildSwarm(2)
    const swarm = join(live.root, '.swarm')
    const dirs = ['_board', 'm1'].map(name => join(swarm, 'milestones', name))
    const writers = dirs.map(dir => openEventLog(dir, { runId: 'run-2' }))
    try {
      const before = fileStates(swarm)
      expect(Object.keys(before)).toEqual(expect.arrayContaining(['milestones/_board/writer.lock', 'milestones/m1/writer.lock', 'logs']))
      expect(traceRepo(live.root, { kind: 'task', id: 'T1' }).entries.length).toBeGreaterThan(0)
      expect(traceRepo(live.root, { kind: 'ticket', n: 1 }).tasks).toEqual(['T1'])
      expect(fileStates(swarm)).toEqual(before)
      // The writers still hold their logs: a second writer is refused, and each still appends.
      for (const dir of dirs) await expectFailure(() => openEventLog(dir, { runId: 'run-3' }), 'ALREADY_RUNNING', 'TRANSIENT')
      for (const writer of writers) writer.append({ kind: 'NOTED', key: 'after-trace', data: {} })
    } finally {
      close(...writers)
    }
  })

  it('creates no .swarm/ in a repo that has none', () => {
    const root = tempDir()
    const trace = traceRepo(root, { kind: 'task', id: 'T1' })
    expect(trace.entries).toEqual([])
    expect(trace.sources).toEqual([])
    expect(existsSync(join(root, '.swarm'))).toBe(false)
  })

  it('counts the log lines it could not read, and names only the sources it read', () => {
    const damaged = buildSwarm(1)
    appendFileSync(join(damaged.root, '.swarm', 'milestones', 'm1', 'events.jsonl'), 'not an event\n')
    rmSync(join(damaged.root, '.swarm', 'telemetry'), { recursive: true })
    const trace = traceRepo(damaged.root, { kind: 'task', id: 'T1' })
    expect(trace.skipped).toBe(1)
    expect(formatTrace(trace).filter(line => /^skipped: 1 /.test(line))).toHaveLength(1)
    expect(trace.sources).toEqual(['.swarm/milestones/_board/', '.swarm/milestones/m1/'])
    expect(traceRepo(fixture.root, { kind: 'task', id: 'T1' }).skipped).toBe(0)
  })
})

/** One event per way an event can name a ticket, each linking a different task to ticket #5. */
function ticketRoutes(): string {
  const root = tempDir()
  const log = openEventLog(join(root, '.swarm', 'milestones', 'm1'), { runId: 'run-1', now: clock() })
  log.append({ kind: 'LINKED', key: 'link:a', data: { ticket: 5, task_id: 'A' } })
  log.append({ kind: 'LINKED', key: 'link:b', data: { tickets: [4, 5], task_id: 'B' } })
  log.append({ kind: 'LINKED', key: 'link:c', data: { ticket_refs: ['#5'], task_id: 'C' } })
  log.append({ kind: 'LINKED', key: 'ticket:5:d', data: { task_id: 'D' } })
  log.append({ kind: 'LINKED', key: 'link:e', data: { ticket: 6, task_id: 'E' } })
  for (const id of ['A', 'B', 'C', 'D', 'E', '6']) log.append({ kind: 'NOTED', key: `task:${id}:note`, data: {} })
  log.close()
  return root
}

describe('ticket links', () => {
  const root = ticketRoutes()

  it.each([
    ['a ticket field', 'A'],
    ['a tickets array', 'B'],
    ['a ticket_refs array', 'C'],
    ['a ticket:<n> key part', 'D'],
  ])('traces the task an event links to the ticket through %s', (_route, task) => {
    const trace = traceRepo(root, { kind: 'ticket', n: 5 })
    expect(trace.tasks).toContain(task)
    expect(trace.tasks).not.toContain('E')
  })

  it('reads a bare number as the task of that id when one exists, else as the ticket; #n is always the ticket', () => {
    const asTask = traceRepo(root, parseTraceTarget('6'))
    expect(asTask.target).toEqual({ kind: 'task', id: '6' })
    expect(asTask.entries.map(entry => entry.path)).toEqual(['.swarm/milestones/m1/events.jsonl'])
    expect(traceRepo(root, parseTraceTarget('#6')).tasks).toEqual(['E'])
    const asTicket = traceRepo(root, parseTraceTarget('5'))
    expect(asTicket.target).toEqual({ kind: 'ticket', n: 5 })
    expect(asTicket.tasks).toEqual(['A', 'B', 'C', 'D'])
  })
})

describe('trace of a ticket', () => {
  const fixture = buildSwarm(3)

  it('traces every task the ticket names, plus the ticket body', () => {
    const trace = traceRepo(fixture.root, { kind: 'ticket', n: 2 })
    expect(trace.tasks).toEqual(['T2'])
    expect(new Set(trace.entries.flatMap(entry => entry.tasks))).toEqual(new Set(['T2']))
    expect(trace.entries.map(entry => entry.kind)).toContain('BOARD')
    expect(trace.entries.map(entry => entry.kind)).toContain('TICKET_BATCHED')
    expect(trace.entries.filter(entry => entry.kind === 'TASK_TRANSITION')).toHaveLength(6)
    expect(traceRepo(fixture.root, { kind: 'ticket', n: 1 }).logs).toContain('.swarm/milestones/m1/tickets/1.md')
  })

  it('finds nothing for a ticket no event names', () => {
    const trace = traceRepo(fixture.root, { kind: 'ticket', n: 99 })
    expect(trace.entries).toEqual([])
    expect(trace.tasks).toEqual([])
  })
})

describe('trace of a 100-ticket soak scales linearly', () => {
  // Small segments, so the logs rotate and the trace reads sealed segments too.
  const sizes = [100, 200].map(tickets => ({ tickets, fixture: buildSwarm(tickets, { rotateBytes: 64 * 1024 }) }))

  it('reads each log once, byte for byte, visits each event once and each telemetry file once', () => {
    for (const { tickets, fixture } of sizes) {
      const dirs = ['_board', 'm1'].map(name => join(fixture.root, '.swarm', 'milestones', name))
      expect(readdirSync(dirs[0] as string).some(name => /^events-\d{12}\.jsonl$/.test(name)), `${tickets}: the board log rotated`).toBe(true)
      for (const target of [`T${tickets}`, `#${tickets}`]) {
        const counted = countingIo()
        const trace = traceRepo(fixture.root, parseTraceTarget(target), counted.io)
        expect(trace.tasks).toEqual([`T${tickets}`])
        expect(counted.logReads.sort()).toEqual(dirs)
        expect(counted.stats.bytesRead).toBe(dirs.reduce((sum, dir) => sum + logBytes(dir), 0))
        expect(counted.visited.count).toBe(dirs.reduce((sum, dir) => sum + eventCount(dir), 0))
        expect(counted.textReads).toHaveLength(2)
      }
    }
  })

  it('names the sealed segment an event was read from', () => {
    const { fixture } = sizes[0] as { fixture: Fixture }
    const first = traceRepo(fixture.root, { kind: 'task', id: 'T1' }).entries.find(entry => entry.kind === 'BOARD')
    const sealed = readdirSync(join(fixture.root, '.swarm', 'milestones', '_board')).filter(name => /^events-\d{12}\.jsonl$/.test(name)).sort()
    expect(first?.path).toBe(`.swarm/milestones/_board/${sealed[0]}`)
    const event = [...readEventLog(join(fixture.root, '.swarm', 'milestones', '_board'))].find((e: CswarmEvent) => e.seq === first?.seq)
    expect(event?.kind).toBe(BOARD_WRITE_KIND)
  })

  it('names, for every event, the segment file that holds it, sealed or active', () => {
    const { fixture } = sizes[0] as { fixture: Fixture }
    const seqsIn = new Map<string, Set<number>>()
    const held = (path: string): Set<number> => {
      if (!seqsIn.has(path)) seqsIn.set(path, new Set(readFileSync(join(fixture.root, path), 'utf8').split('\n').filter(Boolean).map(line => (JSON.parse(line) as CswarmEvent).seq)))
      return seqsIn.get(path) as Set<number>
    }
    const entries = ['T1', 'T50', 'T100'].flatMap(id => traceRepo(fixture.root, { kind: 'task', id }).entries).filter(entry => entry.seq !== undefined)
    expect(new Set(entries.map(entry => entry.path.endsWith('/events.jsonl')))).toEqual(new Set([true, false]))
    for (const entry of entries) expect(held(entry.path).has(entry.seq as number), `${entry.path}#seq=${entry.seq}`).toBe(true)
  })
})

describe('supervisor-cli trace', () => {
  const fixture = buildSwarm(2, { root: tempRepo().root })

  it('answers the trace as JSON, exit 0; an unknown task exits 1; a bad target is USAGE', { timeout: 30_000 }, async () => {
    const found = await runCli(CLI, ['trace', 'T2', '--repo', fixture.root, '--json'], fixture.root)
    expect(found.code, found.stderr).toBe(0)
    expect(found.json).toMatchObject({ ok: true, tasks: ['T2'] })
    expect((found.json.entries as unknown[]).length).toBe(traceRepo(fixture.root, { kind: 'task', id: 'T2' }).entries.length)
    const missing = await runCli(CLI, ['trace', 'T9', '--repo', fixture.root, '--json'], fixture.root)
    expect(missing.code).toBe(1)
    expect(missing.json).toMatchObject({ ok: false, entries: [] })
    expectCliFailure(await runCli(CLI, ['trace', '--repo', fixture.root], fixture.root), 'USAGE')
  })
})

/** The trace of T1 in buildSwarm(3): its life from plan to merge, with one failed verify and a retry. */
const TRACE_T1_FIXTURE: string[] = [
  'trace task T1: 23 entries',
  '2026-01-01T00:00:00.000Z  BOARD  task status=QUEUED wave=1 worker_id=w-T1 tier=haiku',
  '    at .swarm/milestones/_board/events.jsonl#seq=1',
  '2026-01-01T00:00:01.000Z  TICKET_BATCHED  ticket:1:batch',
  '    at .swarm/milestones/m1/events.jsonl#seq=1',
  '2026-01-01T00:00:02.000Z  TASK_TRANSITION  - -> QUEUED (PLANNED) attempt 0 FIRST_TRY',
  '    at .swarm/milestones/m1/events.jsonl#seq=2',
  '2026-01-01T00:00:03.000Z  TASK_TRANSITION  QUEUED -> READY (DEPS_MERGED) attempt 0 FIRST_TRY',
  '    at .swarm/milestones/m1/events.jsonl#seq=3',
  '2026-01-01T00:00:04.000Z  TASK_TRANSITION  READY -> RUNNING (STARTED w-T1) attempt 1 FIRST_TRY',
  '    at .swarm/milestones/m1/events.jsonl#seq=4',
  '2026-01-01T00:00:05.000Z  BOARD  task status=RUNNING',
  '    at .swarm/milestones/_board/events.jsonl#seq=2',
  '2026-01-01T00:00:05.000Z  BOARD  agent run=worker w-T1 (haiku) lifecycle=ACTIVE',
  '    at .swarm/milestones/_board/events.jsonl#seq=2',
  '2026-01-01T00:00:06.000Z  ACTIVITY_INTENT  verify attempt 1 intent',
  '    at .swarm/milestones/m1/events.jsonl#seq=5',
  '2026-01-01T00:00:07.000Z  ACTIVITY_FAILED  verify attempt 1 failed TASK_FAULT VERIFY_FAILED: exit 1',
  '    at .swarm/milestones/m1/events.jsonl#seq=6',
  '2026-01-01T00:00:08.000Z  TASK_TRANSITION  RUNNING -> GATED (WORKER_FINISHED) attempt 1 FIRST_TRY',
  '    at .swarm/milestones/m1/events.jsonl#seq=7',
  '2026-01-01T00:00:09.000Z  GATE_RESULT  gate verify fail VERIFY_FAILED [src/a.ts]: EXIT 1',
  '    at .swarm/milestones/m1/events.jsonl#seq=8',
  '2026-01-01T00:00:10.000Z  TASK_TRANSITION  GATED -> RETRYING (RETRY_SAME_WORKTREE) attempt 1 RETRY_SAME_WORKTREE VERIFY_FAILED: EXIT 1',
  '    at .swarm/milestones/m1/events.jsonl#seq=9',
  '2026-01-01T00:00:11.000Z  BLOCKED  VERIFY_FAILED: verify failed',
  '    at .swarm/milestones/m1/events.jsonl#seq=10',
  '    log .swarm/logs/w-T1-gate-verify.log',
  '2026-01-01T00:00:12.000Z  TASK_TRANSITION  RETRYING -> READY (RETRY_READY) attempt 1 RETRY_SAME_WORKTREE',
  '    at .swarm/milestones/m1/events.jsonl#seq=11',
  '2026-01-01T00:00:13.000Z  TASK_TRANSITION  READY -> RUNNING (STARTED w-T1) attempt 2 RETRY_SAME_WORKTREE',
  '    at .swarm/milestones/m1/events.jsonl#seq=12',
  '2026-01-01T00:00:14.000Z  TASK_TRANSITION  RUNNING -> GATED (WORKER_FINISHED) attempt 2 RETRY_SAME_WORKTREE',
  '    at .swarm/milestones/m1/events.jsonl#seq=13',
  '2026-01-01T00:00:15.000Z  TASK_TRANSITION  GATED -> IN_QUEUE (GATES_PASSED) attempt 2 RETRY_SAME_WORKTREE',
  '    at .swarm/milestones/m1/events.jsonl#seq=14',
  '2026-01-01T00:00:16.000Z  TASK_TRANSITION  IN_QUEUE -> MERGED (MERGED c0ffee1) attempt 2 RETRY_SAME_WORKTREE',
  '    at .swarm/milestones/m1/events.jsonl#seq=15',
  '2026-01-01T00:00:17.000Z  BOARD  task status=DONE',
  '    at .swarm/milestones/_board/events.jsonl#seq=3',
  '2026-01-01T00:00:17.000Z  BOARD  agent lifecycle=DONE',
  '    at .swarm/milestones/_board/events.jsonl#seq=3',
  '2026-01-01T00:00:30Z  TELEMETRY  worker attempt 0 wave 1: DONE, verify exit 0, review PASS (NONE) [m1]',
  '    at .swarm/telemetry/outcomes.jsonl',
  '    log .swarm/telemetry/artifacts/m1/T1',
  '2026-01-01T00:00:31Z  ADVISORY  ADV_LARGE_DIFF (run 1) [m1]',
  '    at .swarm/telemetry/advisories.jsonl',
  '2026-01-01T00:00:40.000Z  BOARD  wave review_verdict=PASS',
  '    at .swarm/milestones/_board/events.jsonl#seq=8',
  'logs:',
  '  .swarm/logs/T1.partial.diff',
  '  .swarm/logs/verify-w-T1-1.log',
  '  .swarm/logs/w-T1-gate-verify.log',
  '  .swarm/telemetry/artifacts/m1/T1',
  'read: .swarm/milestones/_board/, .swarm/milestones/m1/, .swarm/telemetry/outcomes.jsonl, .swarm/telemetry/advisories.jsonl',
]
