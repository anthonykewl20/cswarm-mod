// v0.2 E7.15 (#253) · the reconciler's retry ladder takes rung 3, REDECOMPOSE (design §3.8, audit F22):
// a task past RETRY_FRESH, or one that fails MUST_SPLIT, is split by planner/redecompose.ts (that task
// only) and the split is recorded on the task machine; two identical split results park that task
// NEEDS_USER MUST_SPLIT_LOOP while independent tasks keep running. Activities are scripted fakes; no
// model, no network. Clocks are injected.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { openTaskMachine } from '../supervisor/exec/task-machine'
import { openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { EventLog } from '../supervisor/kernel/log'
import { project } from '../supervisor/kernel/project'
import { loadMilestone, openMilestoneModel } from '../supervisor/milestone/model'
import { REDECOMPOSE_ATTEMPT_KIND } from '../supervisor/planner/redecompose'
import type { SplitContext } from '../supervisor/planner/redecompose'
import { openReconciler } from '../supervisor/reconcile/tick'
import type { BatchPlanResult, ReconcileActivities, ReconcileRedecompose, TaskResult } from '../supervisor/reconcile/tick'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { CswarmError } from '../supervisor/support'
import { forbidNetwork } from './helpers'

beforeAll(forbidNetwork)

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const T0 = Date.UTC(2026, 11, 19, 9, 0, 0)

function fakeClock(): ActivityClock {
  let now = T0
  return {
    now: () => now,
    sleep: async ms => {
      now += ms
    },
  }
}

function openLog(clock: ActivityClock, dir = mkdtempSync(join(tmpdir(), 'cswarm-redecompose-ladder-'))): EventLog {
  if (!dirs.includes(dir)) dirs.push(dir)
  return openEventLog(dir, { runId: 'run-253', now: () => new Date(clock.now()) })
}

/** Three READY tickets of one epic: one batch (B1). `extra` tickets of epic 20 make a second batch (B2). */
function seed(log: EventLog, extra: readonly number[] = []): void {
  const model = openMilestoneModel(log)
  model.create('m1', 'Milestone')
  for (const number of [1, 2, 3, ...extra]) {
    model.importTicket({ number, title: `t${number}`, url: `https://example.invalid/${number}`, body_path: `tickets/${number}.md`, deps: [], epic: number <= 3 ? 10 : 20, hints: { files: [`src/f${number}.ts`], size: 1 } })
    model.moveTicket(number, 'READY')
  }
  model.setStatus('APPROVED')
}

/** t1 edits two files; t2 waits on t1; t3 is independent of both. */
const PLAN: BatchPlanResult = {
  tasks: [
    { task_id: 't1', ticket: 1, edit_targets: ['src/a.ts', 'src/b.ts'] },
    { task_id: 't2', ticket: 2, edit_targets: ['src/c.ts'], deps: ['t1'] },
    { task_id: 't3', ticket: 3, edit_targets: ['src/d.ts'] },
  ],
}

const TWO_CHILDREN = [
  { task_id: 't1-a', edit_targets: ['src/a.ts'] },
  { task_id: 't1-b', edit_targets: ['src/b.ts'] },
]

type Calls = { run: string[]; merge: string[]; ask: string[]; propose: SplitContext[] }

type Drafts = readonly Record<string, unknown>[]

/** Scripted activities: `run` decides each attempt (undefined passes); the split port proposes `drafts`; `plan` plans a batch (default PLAN). */
function activities(
  run: (id: string, attempt: number) => TaskResult | Error | 'hang' | undefined,
  drafts: (ctx: SplitContext) => Drafts | 'hang' | Promise<Drafts>,
  plan: (batch: string) => BatchPlanResult | Promise<BatchPlanResult> = () => PLAN,
): { calls: Calls; acts: ReconcileActivities } {
  const calls: Calls = { run: [], merge: [], ask: [], propose: [] }
  const port: ReconcileRedecompose = {
    propose: async ctx => {
      calls.propose.push(ctx)
      const out = drafts(ctx)
      return out === 'hang' ? new Promise(() => undefined) : out
    },
    measure: async candidate => ({ verdict: 'ADMIT', receipt_hash: `r-${String(candidate.task_id)}`, measured_initial: 1, max_initial_allowed: 10 }),
    head: () => 'a'.repeat(40),
  }
  const acts: ReconcileActivities = {
    planBatch: async ({ batch }) => plan(batch),
    runTask: async ({ task_id, attempt, worker_id }) => {
      calls.run.push(worker_id)
      const out = run(task_id, attempt)
      if (out === 'hang') return new Promise(() => undefined)
      if (out instanceof Error) throw out
      return out ?? { outcomes: [{ type: 'WORKER_FINISHED' }, { type: 'GATES_PASSED' }] }
    },
    mergeHead: async ({ task_id }) => {
      calls.merge.push(task_id)
      return { mergedCommit: Buffer.from(task_id).toString('hex').padEnd(40, '0') }
    },
    ask: async ({ subject }) => {
      calls.ask.push(subject)
      return { asked: subject }
    },
    redecompose: port,
  }
  return { calls, acts }
}

const mustSplit = (): CswarmError => new CswarmError('MUST_SPLIT', 'measures 900 of 500 tokens at the head')

/** Lets settled activities record their results. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
}

async function tickN(r: { tick(): unknown }, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    r.tick()
    await flush()
  }
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

function ticketsOf(dir: string): Record<number, string> {
  return Object.fromEntries(Object.values(loadMilestone(dir)?.tickets ?? {}).map(ticket => [ticket.number, ticket.status]))
}

function tasks(dir: string): Record<string, [string, number, number]> {
  return Object.fromEntries(Object.entries(project(readEventLog(dir)).task_states).map(([id, task]) => [id, [task.status, task.attempt, task.ladder_step]]))
}

function outcomesOf(dir: string, id: string): string[] {
  return [...readEventLog(dir)].filter(event => event.kind === 'TASK_TRANSITION' && event.data.task_id === id).map(event => String((event.data.outcome as { type: string }).type))
}

describe('#253 retry ladder rung 3: REDECOMPOSE', () => {
  it('a MUST_SPLIT task reaches rung 3: only it is split, its dependent waits on the children, and every ticket ends DONE', async () => {
    const clock = fakeClock()
    const log = openLog(clock)
    seed(log)
    const { calls, acts } = activities(id => (id === 't1' ? mustSplit() : undefined), () => TWO_CHILDREN)
    await openReconciler({ log, activities: acts, clock, maxSlots: 1 }).run()
    log.close()

    expect(outcomesOf(log.dir, 't1')).toEqual(['PLANNED', 'DEPS_MERGED', 'STARTED', 'REDECOMPOSE', 'SPLIT'])
    expect(tasks(log.dir)).toEqual({
      t1: ['CANCELLED', 1, 3],
      't1-a': ['MERGED', 1, 0],
      't1-b': ['MERGED', 1, 0],
      t2: ['MERGED', 1, 0],
      t3: ['MERGED', 1, 0],
    })
    // One split asked for, of t1 alone, with the failure that took the rung.
    expect(calls.propose.map(ctx => [ctx.task.task_id, ctx.reason.kind, ctx.reason.kind === 'RETRIES_EXHAUSTED' ? ctx.reason.failure.code : ''])).toEqual([['t1', 'RETRIES_EXHAUSTED', 'MUST_SPLIT']])
    // t1 never ran again; t2 merged only after both children (its edge was rewired to them).
    expect(calls.run.filter(worker => worker.startsWith('t1.'))).toEqual(['t1.a1'])
    expect(calls.merge.indexOf('t2')).toBeGreaterThan(Math.max(calls.merge.indexOf('t1-a'), calls.merge.indexOf('t1-b')))
    const ledger = loadMilestone(log.dir)
    expect(Object.values(ledger?.tickets ?? {}).map(ticket => [ticket.number, ticket.status])).toEqual([
      [1, 'DONE'],
      [2, 'DONE'],
      [3, 'DONE'],
    ])
  })

  it('a task that fails again after RETRY_FRESH takes rung 3 instead of quarantine', async () => {
    const clock = fakeClock()
    const log = openLog(clock)
    seed(log)
    const red = (): CswarmError => new CswarmError('VERIFY_FAILED', 'the verify command is red')
    const { acts } = activities(id => (id === 't1' ? red() : undefined), () => TWO_CHILDREN)
    await openReconciler({ log, activities: acts, clock }).run()
    log.close()
    expect(outcomesOf(log.dir, 't1')).toEqual(['PLANNED', 'DEPS_MERGED', 'STARTED', 'RETRY_FRESH', 'RETRY_READY', 'STARTED', 'REDECOMPOSE', 'SPLIT'])
    expect(tasks(log.dir).t2).toEqual(['MERGED', 1, 0])
  })

  it('two identical split results park only that task NEEDS_USER MUST_SPLIT_LOOP; the independent task keeps running', async () => {
    const clock = fakeClock()
    const log = openLog(clock)
    seed(log)
    // One child each time: the same refused result twice.
    const { calls, acts } = activities(id => (id === 't1' ? mustSplit() : undefined), () => [{ task_id: 't1-a', edit_targets: ['src/a.ts', 'src/b.ts'] }])
    // One slot: t3 can only run once t1 has been parked.
    await openReconciler({ log, activities: acts, clock, maxSlots: 1 }).run()
    log.close()

    const state = project(readEventLog(log.dir)).task_states
    expect([state.t1?.status, state.t1?.ladder_step, state.t1?.failure?.code]).toEqual(['NEEDS_USER', 3, 'MUST_SPLIT_LOOP'])
    expect(calls.propose).toHaveLength(2)
    expect([...readEventLog(log.dir)].filter(event => event.kind === REDECOMPOSE_ATTEMPT_KIND).map(event => event.data.task_id)).toEqual(['t1', 't1'])
    // t3 is outside t1's cone and merged; t2 waits on t1 and never ran; t1's question is asked once.
    expect([state.t3?.status, state.t2?.status, calls.run.some(worker => worker.startsWith('t2.'))]).toEqual(['MERGED', 'QUEUED', false])
    expect(calls.ask).toEqual(['t1'])
    expect(loadMilestone(log.dir)?.status).toBe('RUNNING')
  })

  it('a split a stopped process left open runs again on restart, and the task is split once', async () => {
    const clock = fakeClock()
    const log = openLog(clock)
    seed(log)
    const first = activities(id => (id === 't1' ? mustSplit() : 'hang'), () => 'hang')
    const r = openReconciler({ log, activities: first.acts, clock })
    for (let i = 0; i < 6; i++) {
      r.tick()
      for (let j = 0; j < 20; j++) await new Promise(resolve => setImmediate(resolve))
    }
    expect(r.inFlight()).toContain('task:t1:attempt:1:redecompose')
    log.close()

    const again = openLog(clock, log.dir)
    const second = activities(() => undefined, () => TWO_CHILDREN)
    await openReconciler({ log: again, activities: second.acts, clock }).run()
    again.close()
    expect(outcomesOf(log.dir, 't1')).toEqual(['PLANNED', 'DEPS_MERGED', 'STARTED', 'REDECOMPOSE', 'SPLIT'])
    expect(second.calls.propose.map(ctx => ctx.task.task_id)).toEqual(['t1'])
    expect([tasks(log.dir)['t1-a']?.[0], tasks(log.dir)['t1-b']?.[0], tasks(log.dir).t2?.[0]]).toEqual(['MERGED', 'MERGED', 'MERGED'])
  })

  it("a child takes its parent's ticket, never the one its draft names: the parent's ticket waits on every child", async () => {
    const clock = fakeClock()
    const log = openLog(clock)
    seed(log)
    const drafts = [TWO_CHILDREN[0] as Record<string, unknown>, { ...TWO_CHILDREN[1], ticket: 3 }]
    const { acts } = activities((id, attempt) => (id === 't1' ? mustSplit() : id === 't1-b' && attempt === 1 ? 'hang' : undefined), () => drafts)
    const r = openReconciler({ log, activities: acts, clock })
    await tickN(r, 20)
    log.close()
    const state = tasks(log.dir)
    expect([state['t1-a']?.[0], state['t1-b']?.[0], state.t3?.[0]]).toEqual(['MERGED', 'RUNNING', 'MERGED'])
    // Ticket 1 is t1's: not DONE while t1-b runs. Ticket 3 is t3's alone, and DONE.
    expect([ticketsOf(log.dir)[1], ticketsOf(log.dir)[3]]).toEqual(['RUNNING', 'DONE'])
  })

  it('a child id another batch plans first quarantines the split parent INVARIANT; ticks never throw and the rest runs', async () => {
    const clock = fakeClock()
    const log = openLog(clock)
    seed(log, [4])
    const b2 = deferred<BatchPlanResult>()
    const split = deferred<Drafts>()
    const { acts } = activities(id => (id === 't1' ? mustSplit() : undefined), () => split.promise, batch => (batch === 'B2' ? b2.promise : PLAN))
    const r = openReconciler({ log, activities: acts, clock })
    for (let i = 0; i < 20 && !r.inFlight().includes('task:t1:attempt:1:redecompose'); i++) {
      r.tick()
      await flush()
    }
    expect(r.inFlight()).toContain('task:t1:attempt:1:redecompose')
    // B2 plans t1-a after the split's snapshot, then the split comes back naming t1-a too.
    b2.resolve({ tasks: [{ task_id: 't1-a', ticket: 4, edit_targets: ['src/e.ts'] }] })
    await tickN(r, 3)
    split.resolve(TWO_CHILDREN)
    await tickN(r, 20)
    log.close()

    const state = project(readEventLog(log.dir)).task_states
    expect([state.t1?.status, state.t1?.failure?.class, state.t1?.failure?.code]).toEqual(['QUARANTINED', 'INVARIANT', 'REDECOMPOSE_CHILD_ID_TAKEN'])
    expect([state['t1-a']?.status, state['t1-b'], state.t3?.status]).toEqual(['MERGED', undefined, 'MERGED'])
    expect(ticketsOf(log.dir)[4]).toBe('DONE')
  })

  it("a split cut short after the parent's move plans each missing child once on restart, and every ticket ends DONE", async () => {
    const clock = fakeClock()
    const log = openLog(clock)
    seed(log)
    const first = activities(id => (id === 't1' ? mustSplit() : undefined), () => TWO_CHILDREN)
    const r = openReconciler({ log, activities: first.acts, clock, maxSlots: 1 })
    const recorded = (): boolean => [...readEventLog(log.dir)].some(event => event.kind === 'ACTIVITY_DONE' && event.key === 'task:t1:attempt:1:redecompose')
    for (let i = 0; i < 20 && !recorded(); i++) {
      r.tick()
      await flush()
    }
    expect(recorded()).toBe(true)
    log.close()

    // The stopped process wrote the parent's SPLIT and nothing after it.
    const cut = openLog(clock, log.dir)
    openTaskMachine(cut, readEventLog(log.dir)).apply('t1', { type: 'SPLIT', children: ['t1-a', 't1-b'] })
    const second = activities(() => undefined, () => TWO_CHILDREN)
    await openReconciler({ log: cut, activities: second.acts, clock }).run()
    cut.close()

    expect([outcomesOf(log.dir, 't1-a').filter(type => type === 'PLANNED'), outcomesOf(log.dir, 't1-b').filter(type => type === 'PLANNED')]).toEqual([['PLANNED'], ['PLANNED']])
    expect(second.calls.propose).toEqual([])
    expect(ticketsOf(log.dir)).toEqual({ 1: 'DONE', 2: 'DONE', 3: 'DONE' })
  })

  it("counts a split's failure once in the slot window: a parked split halves it once", async () => {
    const clock = fakeClock()
    const log = openLog(clock)
    const machine = openTaskMachine(log)
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) {
      machine.apply(id, { type: 'PLANNED' })
      machine.apply(id, { type: 'DEPS_MERGED' })
      machine.apply(id, { type: 'STARTED', worker_id: `${id}.a1` })
      machine.apply(id, { type: 'WORKER_FINISHED' })
      machine.apply(id, { type: 'GATES_PASSED' })
      machine.apply(id, { type: 'MERGED', commit: Buffer.from(id).toString('hex').padEnd(40, '0') })
    }
    const big = { class: 'TASK_FAULT', code: 'MUST_SPLIT', digest: 'too big' } as const
    machine.apply('x', { type: 'PLANNED' })
    machine.apply('x', { type: 'DEPS_MERGED' })
    machine.apply('x', { type: 'STARTED', worker_id: 'x.a1' })
    machine.apply('x', { type: 'REDECOMPOSE', failure: big })
    machine.apply('x', { type: 'ASK_USER', failure: { class: 'PREREQUISITE', code: 'MUST_SPLIT_LOOP', digest: 'loop' } })
    // 3, five merges to 8 (the cap), one failure to 4.
    expect(openReconciler({ log, activities: activities(() => undefined, () => []).acts, clock, maxSlots: 8 }).tick().window).toBe(4)
    log.close()
  })
})
