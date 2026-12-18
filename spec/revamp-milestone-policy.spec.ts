// v0.2 E8.5 (#76) · the milestone policy (design §3.5, D2): one approval with explicit policy. A policy
// matrix on the reconciler: approval auto / per-batch / per-epic, the token budget and the deadline
// holds, max_slots and failure_scope from the policy, and the CLI that changes it with an event.
// Activities are scripted fakes; no model, no network, no real git. Clocks are injected.
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { lastEventSeq, openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { EventLog } from '../supervisor/kernel/log'
import { project } from '../supervisor/kernel/project'
import { loadMilestone, openMilestoneModel } from '../supervisor/milestone/model'
import { approve, checkPolicyPatch, DEFAULT_POLICY, policyOf, setPolicy } from '../supervisor/milestone/policy'
import { milestoneRank, openReconciler } from '../supervisor/reconcile/tick'
import type { BatchPlanResult, PlannedTask, ReconcileActivities, ReconcilerOptions, TaskResult } from '../supervisor/reconcile/tick'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { main } from '../supervisor/cli'
import { ErrorClass } from '../shared/errors'
import { expectFailure, forbidNetwork, tempRepo } from './helpers'

beforeAll(forbidNetwork)

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function logDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cswarm-policy-'))
  dirs.push(dir)
  return dir
}

const T0 = Date.UTC(2026, 11, 17, 9, 0, 0)

function fakeClock(): ActivityClock & { advance(ms: number): void } {
  let now = T0
  return {
    now: () => now,
    sleep: async ms => {
      now += ms
    },
    advance: ms => {
      now += ms
    },
  }
}

const openLog = (dir: string, clock: ActivityClock): EventLog => openEventLog(dir, { runId: 'run-76', now: () => new Date(clock.now()) })

type SeedTicket = { number: number; epic: number; deps: number[] }
/** #1 #2 (epic 10) and #3 #4 (epic 20) batch at once (B1, B2); #5 (epic 10) waits on #1 and is batched later (B3). */
const FIVE: readonly SeedTicket[] = [
  { number: 1, epic: 10, deps: [] },
  { number: 2, epic: 10, deps: [] },
  { number: 3, epic: 20, deps: [] },
  { number: 4, epic: 20, deps: [] },
  { number: 5, epic: 10, deps: [1] },
]

/** READY tickets in an APPROVED milestone `m1`, with `patch` as its policy (set at approval). */
function seedMilestone(log: EventLog, patch?: Record<string, unknown>, tickets: readonly SeedTicket[] = FIVE): void {
  const model = openMilestoneModel(log)
  model.create('m1', 'Milestone')
  for (const { number, epic, deps } of tickets) {
    model.importTicket({ number, title: `t${number}`, url: `https://example.invalid/${number}`, body_path: `tickets/${number}.md`, deps, epic, hints: { files: [`src/f${number}.ts`], size: 1 } })
    model.moveTicket(number, 'READY')
  }
  if (patch !== undefined) setPolicy(log, patch)
  model.setStatus('APPROVED')
}

function planOf(tickets: readonly number[], tokens?: number): BatchPlanResult {
  return {
    tasks: tickets.map((number): PlannedTask => ({ task_id: `t${number}`, ticket: number, edit_targets: [`src/f${number}.ts`], read_only_refs: [], ...(number === 5 ? { deps: ['t1'] } : {}) })),
    ...(tokens === undefined ? {} : { tokens }),
  }
}

const sha = (text: string): string => createHash('sha1').update(text).digest('hex')
const never = <T>(): Promise<T> => new Promise<T>(() => undefined)

type Asked = { subject: string; kind: string; code?: string }
type Script = { calls: { plan: string[]; run: string[]; ask: Asked[] }; running: Set<string>; maxRunning: number; activities: ReconcileActivities }

/** Plans as `planOf` (plan `tokens` each), runs pass (`runTokens` each, or hang), merges land, questions answer. */
function script(options: { planTokens?: number; runTokens?: number; hangRuns?: boolean } = {}): Script {
  const s: Script = {
    calls: { plan: [], run: [], ask: [] },
    running: new Set(),
    maxRunning: 0,
    activities: {
      planBatch: async ({ batch, tickets }) => {
        s.calls.plan.push(batch)
        return planOf(
          tickets.map(ticket => ticket.number),
          options.planTokens,
        )
      },
      runTask: async ({ task_id }) => {
        s.calls.run.push(task_id)
        s.running.add(task_id)
        s.maxRunning = Math.max(s.maxRunning, s.running.size)
        if (options.hangRuns === true) return never()
        await Promise.resolve()
        s.running.delete(task_id)
        const result: TaskResult = { outcomes: [{ type: 'WORKER_FINISHED' }, { type: 'GATES_PASSED' }] }
        return options.runTokens === undefined ? result : { ...result, tokens: options.runTokens }
      },
      mergeHead: async ({ task_id }) => ({ mergedCommit: sha(task_id) }),
      ask: async ({ subject, kind, failure }) => {
        s.calls.ask.push({ subject, kind, ...(failure === undefined ? {} : { code: failure.code }) })
        return { asked: subject }
      },
    },
  }
  return s
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
}

async function tickN(r: { tick(): unknown }, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    r.tick()
    await flush()
  }
}

const reconciler = (log: EventLog, s: Script, clock: ActivityClock, extra: Partial<ReconcilerOptions> = {}) => openReconciler({ log, activities: s.activities, clock, ...extra })

function taskStatuses(dir: string): Record<string, string> {
  return Object.fromEntries(Object.entries(project(readEventLog(dir)).task_states).map(([id, task]) => [id, task.status]))
}

const kinds = (dir: string, kind: string): number => [...readEventLog(dir)].filter(event => event.kind === kind).length

describe('#76 policy matrix: approval', () => {
  it('auto does not wait: switching held batches back to auto starts them with no approval', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, { approval: 'per-batch' })
    const s = script({ hangRuns: true })
    const r = reconciler(log, s, clock, { maxSlots: 4 })
    await tickN(r, 3)
    expect(s.calls.run).toEqual([])
    setPolicy(log, { approval: 'auto' })
    await tickN(r, 3)
    log.close()
    // The window starts at 3 (schedule/slots.ts): three of the four planned tasks run; no BATCH_APPROVED was written.
    expect(s.calls.run).toEqual(['t1', 't2', 't3'])
    expect(kinds(dir, 'BATCH_APPROVED')).toBe(0)
  })

  it('per-batch plans every batch but starts none until its plan is approved, asking once per batch', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, { approval: 'per-batch' })
    const s = script({ hangRuns: true })
    const r = reconciler(log, s, clock, { maxSlots: 4 })
    await tickN(r, 4)
    expect(s.calls.plan).toEqual(['B1', 'B2'])
    expect(s.calls.run).toEqual([])
    expect(taskStatuses(dir)).toEqual({})
    expect(s.calls.ask).toEqual([
      { subject: 'batch:B1', kind: 'approval', code: 'BATCH_AWAITING_APPROVAL' },
      { subject: 'batch:B2', kind: 'approval', code: 'BATCH_AWAITING_APPROVAL' },
    ])

    // Approving one batch starts its tasks; the other still waits, and nothing is asked again.
    approve(log, 'batch:B2')
    await tickN(r, 3)
    log.close()
    expect([...s.calls.run].sort()).toEqual(['t3', 't4'])
    expect(s.calls.ask).toHaveLength(2)
    expect(loadMilestone(dir)?.tickets['1']?.status).toBe('PLANNING')
    expect(loadMilestone(dir)?.tickets['3']?.status).toBe('RUNNING')
  })

  it('per-epic asks once per epic: an approved epic starts its later batches with no new question', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, { approval: 'per-epic' })
    const s = script()
    const r = reconciler(log, s, clock, { maxSlots: 4 })
    await tickN(r, 4)
    expect(s.calls.run).toEqual([])
    expect(s.calls.ask.map(ask => ask.subject)).toEqual(['epic:10', 'epic:20'])

    approve(log, 'epic:10')
    await tickN(r, 12)
    log.close()
    // B1 (#1 #2) ran; #5 (epic 10) was batched once #1 merged, planned and ran with no question; epic 20 waits.
    expect(s.calls.plan).toEqual(['B1', 'B2', 'B3'])
    expect([...s.calls.run].sort()).toEqual(['t1', 't2', 't5'])
    expect(s.calls.ask).toHaveLength(2)
    expect(taskStatuses(dir)).toEqual({ t1: 'MERGED', t2: 'MERGED', t5: 'MERGED' })
  })

  it('a batch whose tasks already started is never held back when per-batch is set later', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const s = script({ hangRuns: true })
    // B2's plan lands only after the change: B1's tasks started under auto.
    let landB2!: () => void
    const b2 = new Promise<void>(resolve => {
      landB2 = resolve
    })
    const plan = s.activities.planBatch
    s.activities.planBatch = async (input, ctx) => {
      if (input.batch === 'B2') await b2
      return plan(input, ctx)
    }
    const r = reconciler(log, s, clock, { maxSlots: 4 })
    await tickN(r, 3)
    expect(s.calls.run).toEqual(['t1', 't2'])
    setPolicy(log, { approval: 'per-batch' })
    landB2()
    await tickN(r, 3)
    log.close()
    // B1 started before the change: no question for it. B2, planned after it, waits for approval.
    expect(s.calls.ask.map(ask => ask.subject)).toEqual(['batch:B2'])
    expect(taskStatuses(dir)).toEqual({ t1: 'RUNNING', t2: 'RUNNING' })
  })
})

describe('#76 policy matrix: token budget and deadline', () => {
  it('a spent token budget holds the milestone NEEDS_USER, asks once, and a raised budget releases it', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, { token_budget: 100 })
    const s = script({ runTokens: 50 })
    const r = reconciler(log, s, clock, { maxSlots: 1 })
    await tickN(r, 10)
    // t1 and t2 spent 100 of 100: nothing new starts (t1 and t2 settle), one question.
    expect(loadMilestone(dir)?.status).toBe('NEEDS_USER')
    expect(s.calls.run).toEqual(['t1', 't2'])
    // t2 finished as the hold went on: it still merges and its ticket is DONE while the milestone is held.
    expect(taskStatuses(dir).t2).toBe('MERGED')
    expect(loadMilestone(dir)?.tickets['2']?.status).toBe('DONE')
    expect(s.calls.ask).toEqual([{ subject: 'm1', kind: 'milestone', code: 'MILESTONE_TOKEN_BUDGET_SPENT' }])
    const seq = lastEventSeq(dir)
    await tickN(r, 3)
    expect(lastEventSeq(dir)).toBe(seq)

    // A restart rebuilds the hold from the log: no second question.
    const again = reconciler(log, s, clock, { maxSlots: 1 })
    await tickN(again, 2)
    expect(s.calls.ask).toHaveLength(1)

    setPolicy(log, { token_budget: 1_000 })
    await tickN(again, 20)
    log.close()
    expect(s.calls.run).toEqual(['t1', 't2', 't3', 't4', 't5'])
    expect(loadMilestone(dir)?.status).toBe('RUNNING')
    expect(Object.values(taskStatuses(dir))).toEqual(['MERGED', 'MERGED', 'MERGED', 'MERGED', 'MERGED'])
  })

  it('planning tokens count: a plan that spends the budget holds the milestone before any task runs', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, { token_budget: 100 })
    const s = script({ planTokens: 60 })
    const r = reconciler(log, s, clock, { maxSlots: 4 })
    await tickN(r, 5)
    log.close()
    expect(s.calls.plan).toEqual(['B1', 'B2'])
    expect(s.calls.run).toEqual([])
    expect(loadMilestone(dir)?.status).toBe('NEEDS_USER')
    expect(s.calls.ask.map(ask => ask.code)).toEqual(['MILESTONE_TOKEN_BUDGET_SPENT'])
  })

  it('a passed deadline holds the milestone until the deadline moves', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, { deadline: new Date(T0 + 60_000).toISOString() })
    const s = script()
    const r = reconciler(log, s, clock, { maxSlots: 1 })
    await tickN(r, 2)
    expect(s.calls.run).toEqual(['t1'])
    clock.advance(60_000)
    await tickN(r, 6)
    expect(loadMilestone(dir)?.status).toBe('NEEDS_USER')
    expect(s.calls.run).toEqual(['t1'])
    expect(s.calls.ask.map(ask => ask.code)).toEqual(['MILESTONE_DEADLINE_PASSED'])

    setPolicy(log, { deadline: null })
    await tickN(r, 20)
    log.close()
    expect(loadMilestone(dir)?.status).toBe('RUNNING')
    expect(s.calls.run).toEqual(['t1', 't2', 't3', 't4', 't5'])
    // One hold put on, one taken off.
    expect(kinds(dir, 'MILESTONE_HOLD')).toBe(2)
  })
})

describe('#76 policy matrix: slots and failure scope', () => {
  it("the policy's max_slots caps the window; the caller's maxSlots overrides it", async () => {
    for (const [extra, expected] of [
      [{}, 1],
      [{ maxSlots: 3 }, 3],
    ] as const) {
      const dir = logDir()
      const clock = fakeClock()
      const log = openLog(dir, clock)
      seedMilestone(log, { max_slots: 1 })
      const s = script({ hangRuns: true })
      const r = reconciler(log, s, clock, extra)
      await tickN(r, 3)
      log.close()
      expect(s.maxRunning).toBe(expected)
    }
  })

  it("the policy's failure_scope milestone fails the milestone on a quarantine; the caller's scope overrides it", async () => {
    for (const [extra, expected] of [
      [{}, 'FAILED'],
      [{ failureScope: 'cone' }, 'RUNNING'],
    ] as const) {
      const dir = logDir()
      const clock = fakeClock()
      const log = openLog(dir, clock)
      seedMilestone(log, { failure_scope: 'milestone' })
      const s = script()
      s.activities.runTask = async ({ task_id }) =>
        task_id === 't1' ? { outcomes: [{ type: 'QUARANTINE', failure: { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'red' } }] } : never()
      const r = reconciler(log, s, clock, { maxSlots: 1, ...extra })
      await tickN(r, 4)
      log.close()
      expect(loadMilestone(dir)?.status).toBe(expected)
    }
  })

  it('status --milestone ranks under the policy failure_scope (milestone parks the rest after a quarantine)', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, { failure_scope: 'milestone' })
    const s = script()
    s.activities.runTask = async ({ task_id }) =>
      task_id === 't1' ? { outcomes: [{ type: 'QUARANTINE', failure: { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'red' } }] } : never()
    await tickN(reconciler(log, s, clock, { maxSlots: 1 }), 4)
    log.close()
    expect(milestoneRank(dir).ready).toEqual([])
    expect(milestoneRank(dir, { failureScope: 'cone' }).ready.map(entry => entry.task_id).sort()).toEqual(['t2', 't3', 't4'])
  })
})

describe('#76 policy: the record and the command', () => {
  it('defaults are the behaviour before #76; a patch is checked field by field', async () => {
    expect(DEFAULT_POLICY).toEqual({ approval: 'auto', failure_scope: 'cone', tolerated_failure_pct: 5, max_slots: 3, token_budget: null, deadline: null })
    for (const bad of [{}, { approval: 'sometimes' }, { failure_scope: 'all' }, { tolerated_failure_pct: 101 }, { max_slots: 0 }, { max_slots: 1.5 }, { token_budget: -1 }, { deadline: 'soon' }, { colour: 'red' }, null, []]) {
      await expectFailure(() => checkPolicyPatch(bad), 'INVALID_POLICY', ErrorClass.PREREQUISITE)
    }
    expect(checkPolicyPatch({ token_budget: null, deadline: '2026-12-31T00:00:00Z' })).toEqual({ token_budget: null, deadline: '2026-12-31T00:00:00.000Z' })
  })

  it('a hand-edited invalid MILESTONE_POLICY event is skipped whole', () => {
    const dir = logDir()
    const log = openLog(dir, fakeClock())
    setPolicy(log, { max_slots: 2 })
    log.append({ kind: 'MILESTONE_POLICY', key: 'milestone-policy:hand', data: { patch: { max_slots: 5, approval: 'never' } } })
    log.close()
    expect(policyOf(readEventLog(dir)).max_slots).toBe(2)
  })

  it('milestone policy / approve change the policy with one event each; an invalid change writes nothing', async () => {
    const repo = tempRepo().root
    const dir = join(repo, '.swarm', 'milestones', 'm1')
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    log.close()
    const out: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      out.push(String(chunk))
      return true
    })
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const before = lastEventSeq(dir)
      expect(await main(['milestone', 'policy', '--repo', repo, '--id', 'm1', '--approval', 'per-batch', '--token-budget', '5000', '--reason', 'one approval'])).toBe(0)
      expect(await main(['milestone', 'approve', '--repo', repo, '--id', 'm1', '--subject', 'batch:B1'])).toBe(0)
      expect(lastEventSeq(dir)).toBe(before + 2)
      expect(await main(['milestone', 'policy', '--repo', repo, '--id', 'm1', '--max-slots', 'many'])).toBe(1)
      expect(await main(['milestone', 'approve', '--repo', repo, '--id', 'm1', '--subject', 'ticket:1'])).toBe(1)
      expect(lastEventSeq(dir)).toBe(before + 2)
      expect(await main(['milestone', 'policy', '--repo', repo, '--id', 'm1', '--token-budget', 'none'])).toBe(0)
      expect(await main(['milestone', 'policy', '--repo', repo, '--id', 'm1'])).toBe(0)
    } finally {
      spy.mockRestore()
      err.mockRestore()
    }
    const answers = out.map(line => JSON.parse(line) as { ok: boolean; error?: { code: string }; policy?: { approval: string; token_budget: number | null } })
    expect(answers.map(answer => answer.error?.code ?? answer.ok)).toEqual([true, true, 'INVALID_POLICY', 'INVALID_POLICY', true, true])
    expect(answers[0]?.policy).toMatchObject({ approval: 'per-batch', token_budget: 5000 })
    expect(answers[5]?.policy).toMatchObject({ approval: 'per-batch', token_budget: null })
    expect(kinds(dir, 'BATCH_APPROVED')).toBe(1)
  })
})
