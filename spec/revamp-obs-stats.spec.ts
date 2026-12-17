// v0.2 E13.2 (#100) · `supervisor-cli stats [--milestone]` (design §3.12): failure codes by class,
// ladder rung outcomes, advisory precision, tokens and time by role, per-batch success, all computed
// from recorded events and telemetry. No model, no network, no wall-clock assertion.
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { advisoriesPath } from '../supervisor/advisory-stats'
import { main } from '../supervisor/cli'
import { openTaskMachine } from '../supervisor/exec/task-machine'
import { openEventLog } from '../supervisor/kernel/log'
import { BOARD_WRITE_KIND, boardWriteParts } from '../supervisor/kernel/project'
import type { JsonObject } from '../supervisor/kernel/project'
import { openMilestoneModel } from '../supervisor/milestone/model'
import { repoStats } from '../supervisor/obs/stats'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(() => cleanupTemp())

function clock(): () => Date {
  let tick = 0
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++))
}

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString()

/**
 * Batch b1 (board DONE; tickets 1, 2 in milestone m1, ticket 1 DONE): T1 merged after one
 * RETRY_SAME_WORKTREE, T2 merged first try, T3 quarantined after RETRY_FRESH. Batch b2 (board
 * FAILED, its own run, no tickets). Milestone m2 holds one unrelated failure.
 */
function buildRepo(): string {
  const root = tempRepo().root
  const swarm = join(root, '.swarm', 'milestones')
  const now = clock()
  const boardLog = openEventLog(join(swarm, '_board'), { runId: 'run-1', now })
  let board: JsonObject | null = null
  const writeBoard = (next: JsonObject): void => {
    const parts = boardWriteParts(board, next)
    const write = boardLog.nextSeq
    parts.forEach((ops, part) => boardLog.append({ kind: BOARD_WRITE_KIND, key: `board:${write}:${part}`, data: { write, part, parts: parts.length, ops } }))
    board = JSON.parse(JSON.stringify(next)) as JsonObject
  }
  const ledgerRow = (run: string, role: string, total: number, output: number, start: number, end?: number) => ({
    agent_run_id: run,
    role,
    total_tokens: total,
    output_tokens: output,
    started_at: at(start),
    ...(end === undefined ? {} : { finished_at: at(end) }),
  })
  const b1: JsonObject = {
    mission: { mission_id: 'b1' },
    status: 'RUNNING',
    tasks: { T1: { status: 'ACTIVE' }, T2: { status: 'ACTIVE' }, T3: { status: 'ACTIVE' } },
    agent_ledger: [ledgerRow('w1', 'worker', 1_000, 100, 0)],
  }
  writeBoard(b1)
  // w1 grows and finishes: counted once, in its last state.
  b1.agent_ledger = [ledgerRow('w1', 'worker', 1_500, 150, 0, 10), ledgerRow('w2', 'worker', 3_000, 300, 0, 30), ledgerRow('r1', 'reviewer', 500, 50, 40)]
  writeBoard(b1)
  b1.status = 'DONE'
  b1.tasks = { T1: { status: 'DONE' }, T2: { status: 'DONE' }, T3: { status: 'FAILED' } }
  writeBoard(b1)
  writeBoard({ mission: { mission_id: 'b2' }, status: 'FAILED', tasks: { T9: { status: 'FAILED' } }, agent_ledger: [ledgerRow('o1', 'orchestrator', 200, 20, 100, 104)] })
  boardLog.append({ kind: 'BLOCKED', key: 'b2:blocked', data: { reason: 'usage window', code: 'RATE_LIMITED' } })
  boardLog.close()

  const log = openEventLog(join(swarm, 'm1'), { runId: 'run-1', now })
  const model = openMilestoneModel(log)
  model.create('m1', 'milestone one')
  for (const n of [1, 2]) model.importTicket({ number: n, title: `ticket ${n}`, url: `https://example.invalid/${n}`, body_path: `.swarm/milestones/m1/tickets/${n}.md` })
  model.assignBatch([1, 2], 'b1')
  for (const to of ['READY', 'PLANNING', 'RUNNING', 'IN_QUEUE', 'DONE'] as const) model.moveTicket(1, to)
  const machine = openTaskMachine(log)
  const fault = (code: string) => ({ class: 'TASK_FAULT' as const, code, digest: 'd' })
  for (const id of ['T1', 'T2', 'T3']) {
    machine.apply(id, { type: 'PLANNED' })
    machine.apply(id, { type: 'DEPS_MERGED' })
    machine.apply(id, { type: 'STARTED', worker_id: `w-${id}` })
    machine.apply(id, { type: 'WORKER_FINISHED' })
  }
  log.append({ kind: 'GATE_RESULT', key: 'task:T1:attempt:1:gate:verify', data: { gate: 'verify', task_id: 'T1', position: 0, outcome: 'fail', failure: { gate: 'verify', class: 'TASK_FAULT', code: 'VERIFY_FAILED', files: [], files_omitted: 0, digest: 'exit 1' } } })
  log.append({ kind: 'GATE_RESULT', key: 'task:T2:attempt:1:gate:verify', data: { gate: 'verify', task_id: 'T2', position: 0, outcome: 'pass' } })
  machine.apply('T1', { type: 'RETRY_SAME_WORKTREE', failure: fault('VERIFY_FAILED') })
  machine.apply('T3', { type: 'RETRY_FRESH', failure: fault('MODEL_RETRIES_EXHAUSTED') })
  log.append({ kind: 'ACTIVITY_FAILED', key: 'task:T3:attempt:1:verify', data: { activity: 'verify', class: 'TRANSIENT', code: 'ACTIVITY_TIMEOUT', message: 'deadline' } })
  for (const id of ['T1', 'T3']) {
    machine.apply(id, { type: 'RETRY_READY' })
    machine.apply(id, { type: 'STARTED', worker_id: `w-${id}` })
    machine.apply(id, { type: 'WORKER_FINISHED' })
  }
  machine.apply('T3', { type: 'QUARANTINE', failure: fault('VERIFY_FAILED') })
  for (const id of ['T1', 'T2']) {
    machine.apply(id, { type: 'GATES_PASSED' })
    machine.apply(id, { type: 'MERGED', commit: `c0ffee${id.slice(1)}` })
  }
  log.close()

  const other = openEventLog(join(swarm, 'm2'), { runId: 'run-2', now })
  other.append({ kind: 'ACTIVITY_FAILED', key: 'task:X1:attempt:1:merge', data: { activity: 'merge', class: 'SYSTEMIC', code: 'GIT_FAILED', message: 'broken' } })
  other.close()

  mkdirSync(join(root, '.swarm', 'telemetry'), { recursive: true })
  const advisory = (mission: string, task: string) => JSON.stringify({ mission_id: mission, run_seq: 1, task_id: task, rule_id: 'PLAN_CHECK_DROPPED_HEURISTIC_LITERAL', at: at(0) })
  writeFileSync(advisoriesPath(root), `${[advisory('b1', 'T1'), advisory('b1', 'T3'), advisory('elsewhere', 'Z1')].join('\n')}\n`)
  return root
}

describe('stats: computed from the recorded events', () => {
  it('fixture events give the failure-code histogram by class, each code with its sources', { timeout: 30_000 }, () => {
    const stats = repoStats(buildRepo())
    expect(stats.failures).toEqual({
      // T1's attempt-1 VERIFY_FAILED is recorded twice (gate, ladder retry): one distinct failure.
      total: 6,
      classes: [
        {
          class: 'TASK_FAULT',
          count: 3,
          codes: [
            { class: 'TASK_FAULT', code: 'VERIFY_FAILED', count: 2, by_source: { gate: 1, ladder: 2 } },
            { class: 'TASK_FAULT', code: 'MODEL_RETRIES_EXHAUSTED', count: 1, by_source: { ladder: 1 } },
          ],
        },
        { class: 'SYSTEMIC', count: 1, codes: [{ class: 'SYSTEMIC', code: 'GIT_FAILED', count: 1, by_source: { activity: 1 } }] },
        { class: 'TRANSIENT', count: 1, codes: [{ class: 'TRANSIENT', code: 'ACTIVITY_TIMEOUT', count: 1, by_source: { activity: 1 } }] },
        // BLOCKED carries no class: the code's class comes from the shared/errors.ts table.
        { class: 'USAGE_WINDOW', count: 1, codes: [{ class: 'USAGE_WINDOW', code: 'RATE_LIMITED', count: 1, by_source: { blocked: 1 } }] },
      ],
    })
  })

  it('ladder rungs: the tasks that reached each rung and the status each ended in', { timeout: 30_000 }, () => {
    const { ladder } = repoStats(buildRepo())
    expect(ladder).toEqual({
      tasks: 3,
      rungs: [
        { rung: 'FIRST_TRY', reached: 3, ended: { MERGED: 1 } },
        { rung: 'RETRY_SAME_WORKTREE', reached: 1, ended: { MERGED: 1 } },
        { rung: 'RETRY_FRESH', reached: 1, ended: {} },
        { rung: 'REDECOMPOSE', reached: 0, ended: {} },
        { rung: 'QUARANTINE', reached: 1, ended: { QUARANTINED: 1 } },
      ],
    })
  })

  it('tokens and time by role count each ledger run once, in its last state', { timeout: 30_000 }, () => {
    const { roles } = repoStats(buildRepo())
    expect(roles).toEqual([
      { role: 'orchestrator', runs: 1, total_tokens: 200, output_tokens: 20, timed_runs: 1, total_ms: 4_000, p50_ms: 4_000 },
      { role: 'reviewer', runs: 1, total_tokens: 500, output_tokens: 50, timed_runs: 0, total_ms: 0, p50_ms: null },
      { role: 'worker', runs: 2, total_tokens: 4_500, output_tokens: 450, timed_runs: 2, total_ms: 40_000, p50_ms: 10_000 },
    ])
  })

  it('per-batch success joins the logged board with the milestone ledger tickets', () => {
    const { batches } = repoStats(buildRepo())
    expect(batches).toEqual([
      { batch: 'b1', board_status: 'DONE', tasks: 3, tasks_done: 2, tickets: 2, tickets_done: 1, succeeded: true },
      { batch: 'b2', board_status: 'FAILED', tasks: 1, tasks_done: 0, tickets: 0, tickets_done: 0, succeeded: false },
    ])
  })

  it('--milestone keeps that log, the boards and ledger runs of its batches, and their advisories', () => {
    const root = buildRepo()
    const all = repoStats(root)
    expect(all.advisories.advisories).toBe(3)
    const m1 = repoStats(root, { milestone: 'm1' })
    expect(m1.failures.classes.map(entry => [entry.class, entry.count])).toEqual([
      ['TASK_FAULT', 3],
      ['TRANSIENT', 1],
    ])
    // b2's board, its orchestrator run and the _board BLOCKED are outside m1's batches.
    expect(m1.roles.map(role => [role.role, role.runs, role.total_tokens])).toEqual([
      ['reviewer', 1, 500],
      ['worker', 2, 4_500],
    ])
    expect(m1.batches).toEqual([{ batch: 'b1', board_status: 'DONE', tasks: 3, tasks_done: 2, tickets: 2, tickets_done: 1, succeeded: true }])
    expect(m1.advisories.advisories).toBe(2)
    expect(m1.sources).toEqual(['.swarm/milestones/m1/', '.swarm/milestones/_board/', '.swarm/telemetry/advisories.jsonl'])
  })

  it('one failure recorded by its gate, activity and ladder move counts once; the next attempt counts again', () => {
    const root = tempRepo().root
    const log = openEventLog(join(root, '.swarm', 'milestones', 'm3'), { runId: 'run-3', now: clock() })
    const fail = { class: 'TASK_FAULT', code: 'VERIFY_FAILED', files: [], files_omitted: 0, digest: 'exit 1' }
    const machine = openTaskMachine(log)
    for (const type of ['PLANNED', 'DEPS_MERGED'] as const) machine.apply('D1', { type })
    machine.apply('D1', { type: 'STARTED', worker_id: 'w-D1' })
    machine.apply('D1', { type: 'WORKER_FINISHED' })
    log.append({ kind: 'GATE_RESULT', key: 'task:D1:attempt:1:gate:verify', data: { gate: 'verify', task_id: 'D1', position: 0, outcome: 'fail', failure: { gate: 'verify', ...fail } } })
    log.append({ kind: 'ACTIVITY_FAILED', key: 'task:D1:attempt:1:verify', data: { activity: 'verify', class: 'TASK_FAULT', code: 'VERIFY_FAILED', message: 'exit 1' } })
    machine.apply('D1', { type: 'RETRY_SAME_WORKTREE', failure: { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'exit 1' } })
    machine.apply('D1', { type: 'RETRY_READY' })
    machine.apply('D1', { type: 'STARTED', worker_id: 'w-D1' })
    machine.apply('D1', { type: 'WORKER_FINISHED' })
    log.append({ kind: 'GATE_RESULT', key: 'task:D1:attempt:2:gate:verify', data: { gate: 'verify', task_id: 'D1', position: 0, outcome: 'fail', failure: { gate: 'verify', ...fail } } })
    log.close()
    const { failures } = repoStats(root)
    expect(failures.total).toBe(2)
    expect(failures.classes[0]?.codes).toEqual([{ class: 'TASK_FAULT', code: 'VERIFY_FAILED', count: 2, by_source: { gate: 2, activity: 1, ladder: 1 } }])
  })

  it('a valid recorded class is kept over the code table', () => {
    const root = tempRepo().root
    const log = openEventLog(join(root, '.swarm', 'milestones', 'm4'), { runId: 'run-4', now: clock() })
    log.append({ kind: 'ACTIVITY_FAILED', key: 'task:G1:attempt:1:merge', data: { activity: 'merge', class: 'TRANSIENT', code: 'GIT_FAILED', message: 'lock held' } })
    log.close()
    expect(repoStats(root).failures.classes.map(entry => [entry.class, entry.codes.map(row => row.code)])).toEqual([['TRANSIENT', ['GIT_FAILED']]])
  })

  it('a board-write part with no open write is skipped and counted', () => {
    const root = tempRepo().root
    const log = openEventLog(join(root, '.swarm', 'milestones', '_board'), { runId: 'run-5', now: clock() })
    log.append({ kind: BOARD_WRITE_KIND, key: 'board:9:1', data: { write: 9, part: 1, parts: 2, ops: [] } })
    log.close()
    const stats = repoStats(root)
    expect(stats.skipped).toBe(1)
    expect(stats.batches).toEqual([])
  })

  it('never writes: the .swarm tree is unchanged after a stats read', () => {
    const root = buildRepo()
    const snapshot = () =>
      (readdirSync(join(root, '.swarm'), { recursive: true }) as string[])
        .sort()
        .map(name => `${name} ${statSync(join(root, '.swarm', name)).size} ${statSync(join(root, '.swarm', name)).mtimeMs}`)
    const before = snapshot()
    repoStats(root)
    repoStats(root, { milestone: 'm1' })
    expect(snapshot()).toEqual(before)
  })
})

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  let out = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
  try {
    return { code: await main(args), out }
  } finally {
    vi.restoreAllMocks()
  }
}

describe('supervisor-cli stats', () => {
  it('--json carries the histogram, ladder, roles and batches beside the advisory rules', async () => {
    const root = buildRepo()
    const { code, out } = await cli(['stats', '--repo', root, '--milestone', 'm1', '--json'])
    expect(code).toBe(0)
    const report = JSON.parse(out) as Record<string, unknown>
    expect(report).toMatchObject({ ok: true, milestone: 'm1', advisories: 2, failures: { total: 4 }, ladder: { tasks: 3 } })
    expect((report.roles as { role: string }[]).map(row => row.role)).toEqual(['reviewer', 'worker'])
    expect((report.rules as { rule_id: string; pending: number }[]).map(rule => [rule.rule_id, rule.pending])).toEqual([['PLAN_CHECK_DROPPED_HEURISTIC_LITERAL', 2]])
  })

  it('the text report lists each code under its class with its count', { timeout: 30_000 }, async () => {
    const { code, out } = await cli(['stats', '--repo', buildRepo()])
    expect(code).toBe(0)
    const codes = out
      .split('\n')
      .map(line => /^ {4}([A-Z_]+) (\d+) \(/.exec(line)?.slice(1))
      .filter(row => row !== undefined)
    expect(codes).toEqual([
      ['VERIFY_FAILED', '2'],
      ['MODEL_RETRIES_EXHAUSTED', '1'],
      ['GIT_FAILED', '1'],
      ['ACTIVITY_TIMEOUT', '1'],
      ['RATE_LIMITED', '1'],
    ])
  })

  it('--milestone takes a milestone with a log; an unknown or unsafe one is a usage error', { timeout: 30_000 }, async () => {
    const root = buildRepo()
    expect((await cli(['stats', '--repo', root, '--milestone', 'm2'])).code).toBe(0)
    for (const name of ['nope', '../m1', '../milestones/m1', '/tmp']) {
      const { code, out } = await cli(['stats', '--repo', root, '--milestone', name])
      expect(code).toBe(2)
      expect(JSON.parse(out)).toMatchObject({ ok: false, error: { code: 'USAGE' } })
    }
  })
})
