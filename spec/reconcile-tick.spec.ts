// v0.2 E5.7 (#52) · the level-triggered reconciler tick (design §3.4, audit F12): idempotent, no state
// outside the log, and a restart is the next tick. Activities are scripted fakes; no model, no
// network, no real git (the git port is a map). Clocks are injected.
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { lastEventSeq, openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { EventLog } from '../supervisor/kernel/log'
import { loadMilestone, openMilestoneModel } from '../supervisor/milestone/model'
import { project } from '../supervisor/kernel/project'
import { dryRunTick, openReconciler } from '../supervisor/reconcile/tick'
import { openTaskMachine } from '../supervisor/exec/task-machine'
import { CswarmError } from '../supervisor/support'
import type { BatchPlanResult, PlannedTask, ReconcileActivities, ReconcilerOptions, TaskResult } from '../supervisor/reconcile/tick'
import type { MergeRecord } from '../supervisor/kernel/recover'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { PLANNER_MAX_ATTEMPTS, PLANNER_TRANSIENT_RETRY } from '../supervisor/planner/activity'
import { main } from '../supervisor/cli'
import { expectNames, forbidNetwork, tempRepo } from './helpers'

beforeAll(forbidNetwork)

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function logDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cswarm-reconcile-'))
  dirs.push(dir)
  return dir
}

const T0 = Date.UTC(2026, 11, 17, 9, 0, 0)

/** A fake clock: `sleep` advances `now` and resolves at once. */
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

function openLog(dir: string, clock: ActivityClock): EventLog {
  return openEventLog(dir, { runId: 'run-52', now: () => new Date(clock.now()) })
}

type SeedTicket = { number: number; epic: number; deps: number[]; files?: string[] }
const FIVE: readonly SeedTicket[] = [
  { number: 1, epic: 10, deps: [] },
  { number: 2, epic: 10, deps: [] },
  { number: 3, epic: 20, deps: [] },
  { number: 4, epic: 20, deps: [] },
  { number: 5, epic: 30, deps: [1] },
]

/**
 * READY tickets in an APPROVED milestone; by default five: #1 #2 (epic 10), #3 #4 (epic 20) and #5 (epic 30),
 * which waits on #1 and so is batched only once #1 is DONE: three batches.
 */
function seedMilestone(log: EventLog, tickets: readonly SeedTicket[] = FIVE): void {
  const model = openMilestoneModel(log)
  model.create('m1', 'Milestone')
  for (const { number, epic, deps, files } of tickets) {
    model.importTicket({ number, title: `t${number}`, url: `https://example.invalid/${number}`, body_path: `tickets/${number}.md`, deps, epic, hints: { files: files ?? [`src/f${number}.ts`], size: 1 } })
    model.moveTicket(number, 'READY')
  }
  model.setStatus('APPROVED')
}

/** One task per ticket. t3 and t4 write one shared file; t5 depends on t1 (an earlier batch). */
function planOf(tickets: readonly number[]): BatchPlanResult {
  return {
    tasks: tickets.map(
      (number): PlannedTask => ({
        task_id: `t${number}`,
        ticket: number,
        edit_targets: number === 3 || number === 4 ? [`src/f${number}.ts`, 'src/shared.ts'] : [`src/f${number}.ts`],
        read_only_refs: [],
        ...(number === 5 ? { deps: ['t1'] } : {}),
      }),
    ),
  }
}

const sha = (text: string): string => createHash('sha1').update(text).digest('hex')
const passed: TaskResult = { outcomes: [{ type: 'WORKER_FINISHED' }, { type: 'GATES_PASSED' }] }
const never = <T>(): Promise<T> => new Promise<T>(() => undefined)

type Script = {
  calls: { plan: string[]; run: string[]; merge: string[]; ask: string[] }
  running: Set<string>
  /** Pairs of tasks that ran at the same time. */
  overlaps: Set<string>
  maxRunning: number
  activities: ReconcileActivities
}

/** What a hook makes a call do: hang, throw, return this, or (undefined) the default. */
type Hook<T> = 'hang' | Error | T | Promise<T> | undefined

/**
 * Scripted fakes: plans as `planOf`, runs pass, merges land `sha(task)`, questions answer. A hook
 * decides one call (its 1-based number for that subject is given).
 */
function script(hooks: { plan?: (batch: string, n: number) => Hook<BatchPlanResult>; run?: (id: string, attempt: number) => Hook<TaskResult>; merge?: (id: string, n: number) => Hook<MergeRecord>; ask?: (subject: string) => Hook<unknown> } = {}): Script {
  const count = new Map<string, number>()
  const nth = (key: string): number => {
    const n = (count.get(key) ?? 0) + 1
    count.set(key, n)
    return n
  }
  const settle = async <T>(hook: Hook<T>, fallback: () => T): Promise<T> => {
    if (hook === 'hang') return never()
    if (hook instanceof Error) throw hook
    return hook === undefined ? fallback() : await hook
  }
  const s: Script = {
    calls: { plan: [], run: [], merge: [], ask: [] },
    running: new Set(),
    overlaps: new Set(),
    maxRunning: 0,
    activities: {
      planBatch: async ({ batch, tickets }) => {
        s.calls.plan.push(batch)
        return settle(hooks.plan?.(batch, nth(`plan:${batch}`)), () => planOf(tickets.map(ticket => ticket.number)))
      },
      runTask: async ({ task_id, attempt, worker_id }) => {
        s.calls.run.push(worker_id)
        for (const other of s.running) s.overlaps.add([other, task_id].sort().join('+'))
        s.running.add(task_id)
        s.maxRunning = Math.max(s.maxRunning, s.running.size)
        const hook = hooks.run?.(task_id, attempt)
        await Promise.resolve()
        try {
          return await settle(hook, () => passed)
        } finally {
          if (hook !== 'hang') s.running.delete(task_id)
        }
      },
      mergeHead: async ({ task_id }) => {
        s.calls.merge.push(task_id)
        return settle(hooks.merge?.(task_id, nth(`merge:${task_id}`)), () => ({ mergedCommit: sha(task_id) }))
      },
      ask: async ({ subject }) => {
        s.calls.ask.push(subject)
        return settle(hooks.ask?.(subject), () => ({ asked: subject }))
      },
    },
  }
  return s
}

/** Lets settled activities record their results. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
}

function finalStates(dir: string): { tickets: Record<string, string>; tasks: Record<string, string>; batches: Record<string, string | null> } {
  const state = project(readEventLog(dir))
  const ledger = state.milestone_state
  return {
    tickets: Object.fromEntries(Object.values(ledger?.tickets ?? {}).map(ticket => [ticket.number, ticket.status])),
    tasks: Object.fromEntries(Object.entries(state.task_states).map(([id, task]) => [id, task.status])),
    batches: Object.fromEntries(Object.values(ledger?.tickets ?? {}).map(ticket => [ticket.number, ticket.batch])),
  }
}

/** A task's [status, attempt, ladder_step] as the log has it. */
function taskOf(dir: string, id: string): [string, number, number] | undefined {
  const task = project(readEventLog(dir)).task_states[id]
  return task === undefined ? undefined : [task.status, task.attempt, task.ladder_step]
}

/** The outcome types a task went through, in order. */
function outcomesOf(dir: string, id: string): string[] {
  return [...readEventLog(dir)].filter(event => event.kind === 'TASK_TRANSITION' && event.data.task_id === id).map(event => String((event.data.outcome as { type: string }).type))
}

function reconciler(log: EventLog, s: Script, clock: ActivityClock, extra: Partial<ReconcilerOptions> = {}) {
  return openReconciler({ log, activities: s.activities, clock, ...extra })
}

/** Ticks with a flush between, `n` times. */
async function tickN(r: { tick(): unknown }, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    r.tick()
    await flush()
  }
}

/** A promise the test settles. */
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

const failure = (code: string, message: string): CswarmError => new CswarmError(code, message)

describe('#52 reconciler tick: idempotence', () => {
  it('two ticks back-to-back with no new event start nothing new and write nothing', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const s = script({ run: () => 'hang' })
    const r = reconciler(log, s, clock, { maxSlots: 2 })

    const first = r.tick()
    expect(first.started).toEqual(['task:B1:attempt:1:plan', 'task:B2:attempt:1:plan'])
    await flush()
    const second = r.tick()
    // The plans landed: their tasks start within the window (2), t3 and t4 never together.
    expect(second.started).toEqual(['task:t1:attempt:1:run', 'task:t2:attempt:1:run'])

    const seq = lastEventSeq(dir)
    const third = r.tick()
    const fourth = r.tick()
    expect([third.started, third.appended, fourth.started, fourth.appended]).toEqual([[], 0, [], 0])
    expect(lastEventSeq(dir)).toBe(seq)
    expect(s.calls.run).toEqual(['t1.a1', 't2.a1'])
    expect(s.calls.plan).toEqual(['B1', 'B2'])
    log.close()
  })

  it('stays idempotent with a run, a merge and a question in flight', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const asked = { class: 'PREREQUISITE', code: 'MISSING_SECRET', digest: 'token' } as const
    const s = script({ run: id => (id === 't2' ? 'hang' : id === 't3' ? { outcomes: [{ type: 'ASK_USER', failure: asked }] } : undefined), merge: () => 'hang', ask: () => 'hang' })
    const r = reconciler(log, s, clock, { maxSlots: 3 })
    await tickN(r, 8)
    expect(r.inFlight()).toEqual(['task:t1:attempt:1:merge', 'task:t2:attempt:1:run', 'task:t3:attempt:1:ask'])

    const seq = lastEventSeq(dir)
    const third = r.tick()
    const fourth = r.tick()
    expect([third.started, third.appended, fourth.started, fourth.appended]).toEqual([[], 0, [], 0])
    expect(lastEventSeq(dir)).toBe(seq)
    expect([s.calls.merge, s.calls.ask]).toEqual([['t1'], ['t3']])
    log.close()
  })
})

describe('#52 reconciler tick: scripted end-to-end, three batches', () => {
  it('batches, plans, runs within the window and merges until every ticket is DONE', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const s = script()
    const report = await reconciler(log, s, clock, { maxSlots: 2 }).run()
    log.close()

    expect(report.aborted).toBe(false)
    const final = finalStates(dir)
    expect(final.tickets).toEqual({ 1: 'DONE', 2: 'DONE', 3: 'DONE', 4: 'DONE', 5: 'DONE' })
    expect(final.tasks).toEqual({ t1: 'MERGED', t2: 'MERGED', t3: 'MERGED', t4: 'MERGED', t5: 'MERGED' })
    // #5 waited on #1: its batch is the third, made after #1 was DONE.
    expect(final.batches).toEqual({ 1: 'B1', 2: 'B1', 3: 'B2', 4: 'B2', 5: 'B3' })
    expect(s.calls.plan).toEqual(['B1', 'B2', 'B3'])
    expect(s.maxRunning).toBeLessThanOrEqual(2)
    expect(s.overlaps.has('t3+t4')).toBe(false)
    expect(s.calls.merge.sort()).toEqual(['t1', 't2', 't3', 't4', 't5'])
    expect(loadMilestone(dir)?.status).toBe('RUNNING')
  })

  it('reaches a fixpoint in one tick: the tick that merges #1 also plans the batch #1 unblocked', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const r = reconciler(log, script(), clock, { maxSlots: 3 })
    let before = 0
    let started: string[] = []
    for (let i = 0; i < 30 && !started.includes('task:B3:attempt:1:plan'); i++) {
      await flush()
      before = lastEventSeq(dir)
      started = r.tick().started
    }
    log.close()
    const merged = [...readEventLog(dir)].find(event => event.kind === 'TASK_TRANSITION' && event.data.task_id === 't1' && event.data.to === 'MERGED')
    expect(started).toContain('task:B3:attempt:1:plan')
    expect(merged?.seq).toBeGreaterThan(before)
  })

  it('splits tickets by their ledger hints: two 7-file tickets of one epic pass the 12-file cap', () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    const seven = (n: number): string[] => Array.from({ length: 7 }, (_, i) => `src/t${n}/f${i}.ts`)
    seedMilestone(log, [
      { number: 1, epic: 10, deps: [], files: seven(1) },
      { number: 2, epic: 10, deps: [], files: seven(2) },
    ])
    const report = reconciler(log, script({ plan: () => 'hang' }), clock).tick()
    log.close()
    expect(report.started).toEqual(['task:B1:attempt:1:plan', 'task:B2:attempt:1:plan'])
    expect(finalStates(dir).batches).toEqual({ 1: 'B1', 2: 'B2' })
  })
})

describe('#52 reconciler tick: restart is the next tick', () => {
  it('a restart never climbs the ladder: a merge git holds is adopted, an interrupted worker runs again as a new attempt', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const git = { mergeCommitsOf: (task: string) => (task === 't1' ? [sha('t1')] : []) }
    let log = openLog(dir, clock)
    seedMilestone(log)
    // Process A: t2's worker and t1's merge never finish before it dies.
    const a = script({ run: id => (id === 't2' ? 'hang' : undefined), merge: id => (id === 't1' ? 'hang' : undefined) })
    const first = reconciler(log, a, clock, { maxSlots: 3 })
    await tickN(first, 6)
    expect(first.inFlight()).toEqual(expect.arrayContaining(['task:t1:attempt:1:merge', 'task:t2:attempt:1:run']))
    log.close()

    // Process B: git has t1's merge commit; t2's second attempt dies too.
    log = openLog(dir, clock)
    const b = script({ run: id => (id === 't2' ? 'hang' : undefined) })
    await tickN(reconciler(log, b, clock, { maxSlots: 3, git }), 6)
    log.close()
    expect(b.calls.merge).not.toContain('t1')
    expect(b.calls.run.filter(id => id.startsWith('t2.'))).toEqual(['t2.a2'])
    expect(taskOf(dir, 't2')).toEqual(['RUNNING', 2, 0])

    // Process C: two restarts later, t2 is on its third attempt and still on the first rung.
    log = openLog(dir, clock)
    const c = script()
    const report = await reconciler(log, c, clock, { maxSlots: 3, git }).run()
    log.close()
    expect(report.aborted).toBe(false)
    expect(c.calls.run.filter(id => id.startsWith('t2.'))).toEqual(['t2.a3'])
    expect(taskOf(dir, 't2')).toEqual(['MERGED', 3, 0])
    expect(outcomesOf(dir, 't2')).toEqual(['PLANNED', 'DEPS_MERGED', 'STARTED', 'INTERRUPTED', 'RETRY_READY', 'STARTED', 'INTERRUPTED', 'RETRY_READY', 'STARTED', 'WORKER_FINISHED', 'GATES_PASSED', 'MERGED'])
    const events = [...readEventLog(dir)]
    expect(events.find(event => event.kind === 'ACTIVITY_FAILED' && event.key === 'task:t2:attempt:1:run')?.data).toMatchObject({ code: 'ACTIVITY_NOT_APPLIED', class: 'TRANSIENT' })
    // The shape start-up recovery records (kernel/recover.ts).
    expect(events.find(event => event.kind === 'ACTIVITY_DONE' && event.key === 'task:t1:attempt:1:merge')?.data.result).toEqual({ mergedCommit: sha('t1') })

    // The same end as a run nobody interrupted.
    const plain = logDir()
    const plainClock = fakeClock()
    const plainLog = openLog(plain, plainClock)
    seedMilestone(plainLog)
    await reconciler(plainLog, script(), plainClock, { maxSlots: 3 }).run()
    plainLog.close()
    expect(finalStates(dir)).toEqual(finalStates(plain))
  })

  it('a merge git shows two candidate commits for is left for a person, not adopted or merged again', async () => {
    const dir = logDir()
    const clock = fakeClock()
    let log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    await tickN(reconciler(log, script({ merge: () => 'hang' }), clock), 4)
    log.close()

    log = openLog(dir, clock)
    const b = script()
    const report = await reconciler(log, b, clock, { git: { mergeCommitsOf: () => [sha('t1'), sha('t1-again')] } }).run()
    log.close()
    expect(report.last.stuck).toEqual(['task:t1:attempt:1:merge'])
    expect(b.calls.merge).toEqual([])
    expect(taskOf(dir, 't1')).toEqual(['IN_QUEUE', 1, 0])
  })

  it('with no git port an open merge intent is left stuck, never settled FAILED and merged again', async () => {
    const dir = logDir()
    const clock = fakeClock()
    let log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    await tickN(reconciler(log, script({ merge: () => 'hang' }), clock), 4)
    log.close()

    log = openLog(dir, clock)
    const b = script()
    const report = await reconciler(log, b, clock).run()
    log.close()
    expect([report.last.stuck, b.calls.merge, taskOf(dir, 't1')]).toEqual([['task:t1:attempt:1:merge'], [], ['IN_QUEUE', 1, 0]])
    expect([...readEventLog(dir)].filter(event => event.key === 'task:t1:attempt:1:merge').map(event => event.kind)).toEqual(['ACTIVITY_INTENT'])
  })

  it('a question left open by a dead process was asked: three restarts never ask it again', async () => {
    const dir = logDir()
    const clock = fakeClock()
    let log = openLog(dir, clock)
    seedMilestone(log)
    const asked = { class: 'PREREQUISITE', code: 'MISSING_SECRET', digest: 'token' } as const
    const run = (id: string): Hook<TaskResult> => (id === 't3' ? { outcomes: [{ type: 'ASK_USER', failure: asked }] } : undefined)
    const a = script({ run, ask: () => 'hang' })
    await tickN(reconciler(log, a, clock), 8)
    log.close()
    const later: string[] = []
    for (let restart = 0; restart < 3; restart++) {
      log = openLog(dir, clock)
      const next = script({ run, ask: () => 'hang' })
      await tickN(reconciler(log, next, clock), 3)
      later.push(...next.calls.ask)
      log.close()
    }
    expect([a.calls.ask, later]).toEqual([['t3'], []])
    expect([...readEventLog(dir)].filter(event => event.key === 'task:t3:attempt:1:ask').map(event => [event.kind, event.data.result])).toEqual([
      ['ACTIVITY_INTENT', undefined],
      ['ACTIVITY_DONE', { adopted: true }],
    ])
  })

  it('a task RUNNING with no run intent (the process died between the two writes) starts again as a new attempt on the same rung', async () => {
    const dir = logDir()
    const clock = fakeClock()
    let log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const a = reconciler(log, script(), clock)
    a.tick()
    await flush()
    // A pause holds t1 READY once its plan lands; then STARTED is written and nothing else.
    log.append({ kind: 'PAUSED_UNTIL', key: 'pause:1', data: { until: new Date(T0 + 60_000).toISOString(), reason: 'usage window' } })
    a.tick()
    expect(taskOf(dir, 't1')).toEqual(['READY', 0, 0])
    openTaskMachine(log, readEventLog(dir)).apply('t1', { type: 'STARTED', worker_id: 't1.a1' })
    log.close()

    clock.advance(60_001)
    log = openLog(dir, clock)
    const b = script()
    await reconciler(log, b, clock).run()
    log.close()
    expect(b.calls.run).toEqual(['t1.a2'])
    expect(taskOf(dir, 't1')).toEqual(['MERGED', 2, 0])
  })

  it('a recorded run result whose outcomes are already applied in part applies only the rest', async () => {
    const dir = logDir()
    const clock = fakeClock()
    let log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    await tickN(reconciler(log, script({ run: () => 'hang' }), clock), 4)
    log.close()
    // The dead process applied WORKER_FINISHED and recorded the run's result before GATES_PASSED.
    log = openLog(dir, clock)
    openTaskMachine(log, readEventLog(dir)).apply('t1', { type: 'WORKER_FINISHED' })
    log.append({ kind: 'ACTIVITY_DONE', key: 'task:t1:attempt:1:run', data: { activity: 'run', result: passed } })
    const b = script()
    await reconciler(log, b, clock).run()
    log.close()
    expect(b.calls.run).toEqual([])
    expect(outcomesOf(dir, 't1')).toEqual(['PLANNED', 'DEPS_MERGED', 'STARTED', 'WORKER_FINISHED', 'GATES_PASSED', 'MERGED'])
  })

  it('a recorded run result with nothing left to apply is a lost result: the task climbs', async () => {
    const dir = logDir()
    const clock = fakeClock()
    let log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    await tickN(reconciler(log, script({ run: () => 'hang' }), clock), 4)
    log.close()
    log = openLog(dir, clock)
    log.append({ kind: 'ACTIVITY_DONE', key: 'task:t1:attempt:1:run', data: { activity: 'run', result: { outcomes: [] } } })
    const b = script()
    await reconciler(log, b, clock).run()
    log.close()
    expect(b.calls.run).toEqual(['t1.a2'])
    expect(taskOf(dir, 't1')).toEqual(['MERGED', 2, 2])
  })

  it('an outcome the journal could not record leaves the key stuck: reported, never adopted or run again here', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    let thrown = false
    const failing = new Proxy(log, {
      get(target, property) {
        if (property === 'append') {
          return (input: Parameters<EventLog['append']>[0]) => {
            if (!thrown && input.kind === 'ACTIVITY_DONE' && input.key === 'task:t1:attempt:1:run') {
              thrown = true
              throw failure('LOG_WRITE_FAILED', 'disk full')
            }
            return target.append(input)
          }
        }
        const value = Reflect.get(target, property, target) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      },
    })
    const s = script()
    const report = await reconciler(failing, s, clock).run()
    log.close()
    expect(report.last.stuck).toEqual(['task:t1:attempt:1:run'])
    expect(s.calls.run).toEqual(['t1.a1'])
  })
})

describe('#52 reconciler tick: failures are routed by class', () => {
  it('a plan that fails TRANSIENT on every planner attempt (its activity retries spent) is not run again: its tickets ask the person once', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [
      { number: 1, epic: 10, deps: [] },
      { number: 3, epic: 20, deps: [] },
    ])
    const s = script({ plan: batch => (batch === 'B1' ? failure('GH_TIMEOUT', 'gh timed out') : undefined) })
    // #233: planning runs through the planner activity: K attempts, each with its TRANSIENT retries (no backoff here).
    await reconciler(log, s, clock, { planner: { retry: { ...PLANNER_TRANSIENT_RETRY, initialMs: 0, maxMs: 0 } } }).run()
    log.close()
    const b1 = Array<string>(PLANNER_MAX_ATTEMPTS * PLANNER_TRANSIENT_RETRY.maxAttempts).fill('B1')
    expect([s.calls.plan, s.calls.ask]).toEqual([[...b1, 'B2'], ['B1']])
    expect(finalStates(dir).tickets).toEqual({ 1: 'NEEDS_USER', 3: 'DONE' })
  })

  it('a run that fails TRANSIENT past its activity retries climbs one rung', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const s = script({ run: (_, attempt) => (attempt === 1 ? failure('GH_TIMEOUT', 'gh timed out') : undefined) })
    await reconciler(log, s, clock).run()
    log.close()
    expect(s.calls.run).toEqual(['t1.a1', 't1.a2'])
    expect(taskOf(dir, 't1')).toEqual(['MERGED', 2, 2])
  })

  it('a run that meets the usage window pauses the milestone and runs again after it, on the same rung', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const s = script({ run: (_, attempt) => (attempt === 1 ? failure('RATE_LIMITED', 'usage limit reached') : undefined) })
    await reconciler(log, s, clock).run()
    log.close()
    expect(s.calls.run).toEqual(['t1.a1', 't1.a2'])
    expect(taskOf(dir, 't1')).toEqual(['MERGED', 2, 0])
    const events = [...readEventLog(dir)]
    const pauses = events.filter(event => event.kind === 'PAUSED_UNTIL')
    const second = events.find(event => event.kind === 'TASK_TRANSITION' && event.data.task_id === 't1' && (event.data.outcome as { worker_id?: string }).worker_id === 't1.a2')
    expect(pauses).toHaveLength(1)
    expect(Date.parse(String(second?.at))).toBeGreaterThanOrEqual(Date.parse(String(pauses[0]?.data.until)))
  })

  it('a merge that meets the usage window runs its key again after the pause, without a new attempt', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const s = script({ merge: (_, n) => (n === 1 ? failure('RATE_LIMITED', 'usage limit reached') : undefined) })
    await reconciler(log, s, clock).run()
    log.close()
    expect([s.calls.run, s.calls.merge]).toEqual([['t1.a1'], ['t1', 't1']])
    expect(taskOf(dir, 't1')).toEqual(['MERGED', 1, 0])
    expect([...readEventLog(dir)].filter(event => event.kind === 'PAUSED_UNTIL')).toHaveLength(1)
  })

  it('an INVARIANT failure quarantines the task and fails the milestone', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const s = script({ run: () => failure('LEDGER_ENTRY_DELETED', 'a ledger row went missing') })
    await reconciler(log, s, clock).run()
    log.close()
    expect(s.calls.run).toEqual(['t1.a1'])
    expect([finalStates(dir).tasks, loadMilestone(dir)?.status]).toEqual([{ t1: 'QUARANTINED' }, 'FAILED'])
  })

  it('a merge that fails PREREQUISITE holds the queue IN_QUEUE until its ask-merge is answered, then runs its key again and the queue proceeds', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [
      { number: 1, epic: 10, deps: [] },
      { number: 2, epic: 10, deps: [] },
    ])
    const answer = deferred<unknown>()
    const s = script({ merge: (id, n) => (id === 't1' && n === 1 ? failure('MISSING_TICKET_SPEC', 'no spec') : undefined), ask: () => answer.promise })
    const r = reconciler(log, s, clock)
    await tickN(r, 8)
    expect([s.calls.merge, s.calls.ask, r.inFlight()]).toEqual([['t1'], ['t1'], ['task:t1:attempt:1:ask-merge']])
    expect(finalStates(dir).tasks).toEqual({ t1: 'IN_QUEUE', t2: 'IN_QUEUE' })

    answer.resolve({ answered: true })
    await r.run()
    log.close()
    expect([s.calls.merge, s.calls.ask]).toEqual([['t1', 't1', 't2'], ['t1']])
    expect([taskOf(dir, 't1'), taskOf(dir, 't2')]).toEqual([
      ['MERGED', 1, 0],
      ['MERGED', 1, 0],
    ])
  })

  it('a held merge runs again only once per answer: failing the same way again it stays held, and restarts neither ask nor merge again', async () => {
    const dir = logDir()
    const clock = fakeClock()
    let log = openLog(dir, clock)
    seedMilestone(log, [
      { number: 1, epic: 10, deps: [] },
      { number: 2, epic: 10, deps: [] },
    ])
    const s = script({ merge: id => (id === 't1' ? failure('MISSING_TICKET_SPEC', 'no spec') : undefined) })
    await reconciler(log, s, clock).run()
    log.close()
    log = openLog(dir, clock)
    const again = script()
    await tickN(reconciler(log, again, clock), 3)
    log.close()
    expect([s.calls.merge, s.calls.ask, again.calls.merge, again.calls.ask]).toEqual([['t1', 't1'], ['t1'], [], []])
    expect(finalStates(dir).tasks).toEqual({ t1: 'IN_QUEUE', t2: 'IN_QUEUE' })
  })

  it('a usage limit a plain Error reports (code ERROR, class USAGE_WINDOW recorded) pauses until the reset it names, without a climb', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const s = script({ run: (_, attempt) => (attempt === 1 ? new Error('You have hit your usage limit, resets at 2026-12-17T11:00:00Z') : undefined) })
    await reconciler(log, s, clock).run()
    log.close()
    const events = [...readEventLog(dir)]
    expect(events.find(event => event.kind === 'ACTIVITY_FAILED')?.data).toMatchObject({ class: 'USAGE_WINDOW', code: 'ERROR' })
    expect(events.filter(event => event.kind === 'PAUSED_UNTIL').map(event => event.data.until)).toEqual(['2026-12-17T11:00:00.000Z'])
    expect([s.calls.run, taskOf(dir, 't1')]).toEqual([
      ['t1.a1', 't1.a2'],
      ['MERGED', 2, 0],
    ])
  })

  it('a carried SYSTEMIC class on a code the table does not list asks the person instead of climbing', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const s = script({ run: () => Object.assign(new Error('the base is red'), { class: 'SYSTEMIC', code: 'BASE_RED_ELSEWHERE' }) })
    await reconciler(log, s, clock).run()
    log.close()
    expect([s.calls.run, s.calls.ask, taskOf(dir, 't1')]).toEqual([['t1.a1'], ['t1'], ['NEEDS_USER', 1, 0]])
  })

  it('a question whose ask activity fails for good is reported in asks_failed, not asked again', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const asked = { class: 'PREREQUISITE', code: 'MISSING_SECRET', digest: 'token' } as const
    const s = script({ run: () => ({ outcomes: [{ type: 'ASK_USER', failure: asked }] }), ask: () => failure('GH_TIMEOUT', 'gh timed out') })
    const r = reconciler(log, s, clock)
    const report = await r.run()
    expect([report.last.asks_failed, r.tick().asks_failed, s.calls.ask]).toEqual([['task:t1:attempt:1:ask'], ['task:t1:attempt:1:ask'], ['t1']])
    log.close()
  })
})

describe('#52 reconciler tick: scheduling', () => {
  it('ages ready tasks on start decisions: a task passed over max_wait decisions starts next', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [
      { number: 1, epic: 10, deps: [] },
      { number: 3, epic: 20, deps: [] },
    ])
    const later = deferred<BatchPlanResult>()
    const task = (id: string, ticket: number, risk: number): PlannedTask => ({ task_id: id, ticket, risk, edit_targets: [`src/${id}.ts`], read_only_refs: [] })
    const s = script({
      // B1 lands first; B2 (higher risks) lands while y runs, one start decision later than z.
      plan: batch => (batch === 'B1' ? { tasks: [task('y', 1, 5), task('z', 1, 0)] } : later.promise),
      run: id => {
        if (id !== 'y') return undefined
        later.resolve({ tasks: [9, 8, 7, 6, 5].map((risk, i) => task(`p${i + 1}`, 3, risk)) })
        // y finishes only once B2's plan is recorded (#233: the plan settles through the planner activity).
        return flush().then(() => passed)
      },
    })
    await reconciler(log, s, clock, { maxSlots: 1, maxWait: 3 }).run()
    log.close()
    expect(s.calls.run).toEqual(['y.a1', 'p1.a1', 'p2.a1', 'z.a1', 'p3.a1', 'p4.a1', 'p5.a1'])
  })

  it('merges the queue in the order tasks entered it, one at a time', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [
      { number: 1, epic: 10, deps: [] },
      { number: 2, epic: 10, deps: [] },
    ])
    const runs = { t1: deferred<TaskResult>(), t2: deferred<TaskResult>() }
    const r = reconciler(log, script({ run: id => runs[id as 't1' | 't2'].promise }), clock)
    await tickN(r, 2)
    // While a pause holds the merge queue, t2 finishes first, then t1.
    log.append({ kind: 'PAUSED_UNTIL', key: 'pause:1', data: { until: new Date(T0 + 60_000).toISOString(), reason: 'usage window' } })
    runs.t2.resolve(passed)
    await flush()
    r.tick()
    runs.t1.resolve(passed)
    await flush()
    r.tick()
    expect([taskOf(dir, 't1')?.[0], taskOf(dir, 't2')?.[0]]).toEqual(['IN_QUEUE', 'IN_QUEUE'])
    clock.advance(60_001)
    expect(r.tick().started).toEqual(['task:t2:attempt:1:merge'])
    log.close()
  })

  it('derives the slot window from the log: +1 per merge, halved once per failure (a spent ladder counts once)', () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    const machine = openTaskMachine(log)
    const through = (id: string): void => {
      machine.apply(id, { type: 'PLANNED' })
      machine.apply(id, { type: 'DEPS_MERGED' })
      machine.apply(id, { type: 'STARTED', worker_id: `${id}.a1` })
      machine.apply(id, { type: 'WORKER_FINISHED' })
      machine.apply(id, { type: 'GATES_PASSED' })
    }
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) {
      through(id)
      machine.apply(id, { type: 'MERGED', commit: sha(id) })
    }
    const red = { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'red' } as const
    through('x')
    machine.apply('x', { type: 'RETRY_FRESH', failure: red })
    machine.apply('x', { type: 'QUARANTINE', failure: red })
    // 3, five merges to 8 (the cap), one failure to 4.
    expect(reconciler(log, script(), clock, { maxSlots: 8 }).tick().window).toBe(4)
    log.close()
  })
})

describe('#52 reconciler tick: pause, cones and questions', () => {
  it('holds every start while a usage pause is in force, shrinks the window, and resumes when it ends', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const until = T0 + 60_000
    log.append({ kind: 'PAUSED_UNTIL', key: 'pause:1', data: { until: new Date(until).toISOString(), reason: 'usage window' } })
    const s = script({ plan: () => 'hang' })
    const r = reconciler(log, s, clock)

    const paused = r.tick()
    expect(paused).toMatchObject({ started: [], paused: true, wake_at: until, milestone: 'PAUSED', window: 1 })
    clock.advance(60_001)
    const resumed = r.tick()
    expect(resumed).toMatchObject({ paused: false, milestone: 'RUNNING' })
    expect(resumed.started).toEqual(['task:B1:attempt:1:plan', 'task:B2:attempt:1:plan'])
    log.close()
  })

  it('a quarantined task parks only its cone and its ticket; the rest of the milestone merges', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const red = { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'red' } as const
    const s = script({ run: id => (id === 't1' ? { outcomes: [{ type: 'QUARANTINE', failure: red }] } : undefined) })
    await reconciler(log, s, clock).run()
    log.close()

    const final = finalStates(dir)
    // #5 waits on #1, which never gets DONE: it is never batched, so its task is never planned.
    expect(final.tickets).toEqual({ 1: 'QUARANTINED', 2: 'DONE', 3: 'DONE', 4: 'DONE', 5: 'READY' })
    expect(final.tasks).toEqual({ t1: 'QUARANTINED', t2: 'MERGED', t3: 'MERGED', t4: 'MERGED' })
  })

  it('under failure_scope milestone a quarantine cancels the running tasks and fails the milestone, but never cuts a merge in flight', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const t1 = deferred<TaskResult>()
    const s = script({ run: id => (id === 't1' ? t1.promise : id === 't3' ? 'hang' : undefined), merge: () => 'hang' })
    const r = reconciler(log, s, clock, { maxSlots: 3, failureScope: 'milestone' })
    await tickN(r, 4)
    expect(r.inFlight()).toEqual(['task:t1:attempt:1:run', 'task:t2:attempt:1:merge', 'task:t3:attempt:1:run'])
    t1.resolve({ outcomes: [{ type: 'QUARANTINE', failure: { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'red' } }] })
    await tickN(r, 2)
    log.close()
    expect(finalStates(dir).tasks).toEqual({ t1: 'QUARANTINED', t2: 'IN_QUEUE', t3: 'CANCELLED', t4: 'READY' })
    expect(loadMilestone(dir)?.status).toBe('FAILED')
  })

  it('a task that needs the user gets its question asked once, however many ticks run, and its ticket follows', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const asked = { class: 'PREREQUISITE', code: 'MISSING_SECRET', digest: 'token' } as const
    const s = script({ run: id => (id === 't3' ? { outcomes: [{ type: 'ASK_USER', failure: asked }] } : undefined) })
    const r = reconciler(log, s, clock)
    await r.run()
    r.tick()
    await flush()
    r.tick()
    log.close()
    expect(s.calls.ask).toEqual(['t3'])
    // t4 shares t3's footprint: it is in t3's cone, parked not started, while the rest merges.
    const final = finalStates(dir)
    expect(final.tasks).toEqual({ t1: 'MERGED', t2: 'MERGED', t3: 'NEEDS_USER', t4: 'READY', t5: 'MERGED' })
    expect(final.tickets).toEqual({ 1: 'DONE', 2: 'DONE', 3: 'NEEDS_USER', 4: 'RUNNING', 5: 'DONE' })
    expect(s.calls.run.filter(id => id.startsWith('t4.'))).toEqual([])
  })

  it('a run result the task table refuses climbs the ladder instead of being applied', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const s = script({ run: (id, attempt) => (id === 't1' && attempt === 1 ? { outcomes: [{ type: 'MERGED', commit: sha('t1') }] } : undefined) })
    await reconciler(log, s, clock).run()
    log.close()
    const events = [...readEventLog(dir)]
    expect(events.find(event => event.kind === 'ACTIVITY_FAILED' && event.key === 'task:t1:attempt:1:run')?.data).toMatchObject({ code: 'INVALID_ACTIVITY_RESULT', class: 'TASK_FAULT' })
    expect(s.calls.run.filter(id => id.startsWith('t1.'))).toEqual(['t1.a1', 't1.a2'])
    expect(finalStates(dir).tasks.t1).toBe('MERGED')
  })
})

describe('#233 reconciler plans batches through planBatches', () => {
  const TWO: readonly SeedTicket[] = [
    { number: 1, epic: 10, deps: [] },
    { number: 3, epic: 20, deps: [] },
  ]
  /** Records each planBatch call's attempt and reasons. */
  function recordPlans(s: Script): { batch: string; attempt: number; reasons: readonly string[] }[] {
    const seen: { batch: string; attempt: number; reasons: readonly string[] }[] = []
    const plan = s.activities.planBatch
    s.activities.planBatch = (input, ctx) => {
      seen.push({ batch: input.batch, attempt: input.attempt, reasons: [...input.reasons] })
      return plan(input, ctx)
    }
    return seen
  }
  const ticketReasons = (dir: string, number: number, to: string): string[] =>
    [...readEventLog(dir)].filter(event => event.kind === 'TICKET_STATUS' && event.data.number === number && event.data.to === to).map(event => String(event.data.reason))

  it('a batch whose planner fails K times is NEEDS_USER with the reasons; the other batch plans and runs', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, TWO)
    const s = script({ plan: (batch, n) => (batch === 'B1' ? failure('INVALID_BATCH_PLAN', `refusal${n}`) : undefined) })
    const seen = recordPlans(s)
    await reconciler(log, s, clock).run()
    log.close()

    const k = PLANNER_MAX_ATTEMPTS
    expect(s.calls.plan).toEqual([...Array<string>(k).fill('B1'), 'B2'])
    // Each attempt is told why the earlier ones did not plan.
    expect(seen.filter(call => call.batch === 'B1').map(call => [call.attempt, call.reasons.length])).toEqual(Array.from({ length: k }, (_, i) => [i + 1, i]))
    expect(finalStates(dir)).toMatchObject({ tickets: { 1: 'NEEDS_USER', 3: 'DONE' }, tasks: { t3: 'MERGED' } })
    const failedOf = (key: string) => [...readEventLog(dir)].filter(event => event.kind === 'ACTIVITY_FAILED' && event.key === key).map(event => [event.data.code, event.data.class, event.data.cause_class])
    // Routed as a question (PREREQUISITE); the attempts' own class is kept beside it.
    expect(failedOf('task:B1:attempt:1:plan')).toEqual([['PLAN_NEEDS_USER', 'PREREQUISITE', 'TASK_FAULT']])
    // B1 needing the user never stopped B2: its one plan ran through, nothing interrupted it.
    expect(failedOf('task:B2:attempt:1:plan')).toEqual([])
    const reasons = ticketReasons(dir, 1, 'NEEDS_USER')
    expect(reasons).toHaveLength(1)
    expectNames(reasons[0] as string, 'PLAN_NEEDS_USER', ...Array.from({ length: k }, (_, i) => `refusal${i + 1}`))
    expect(s.calls.ask).toEqual(['B1'])
  })

  it('a restart resumes the attempt count and the reasons from the log: NEEDS_USER after K attempts in all', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    // Attempt 1 does not plan; attempt 2 is running when the process stops.
    const s1 = script({ plan: (_, n) => (n === 1 ? failure('INVALID_BATCH_PLAN', 'refusal1') : 'hang') })
    reconciler(log, s1, clock).tick()
    await flush()
    expect(s1.calls.plan).toEqual(['B1', 'B1'])
    log.close()

    const reopened = openLog(dir, clock)
    const s2 = script({ plan: (_, n) => failure('INVALID_BATCH_PLAN', `again${n}`) })
    const seen = recordPlans(s2)
    await reconciler(reopened, s2, clock).run()
    reopened.close()

    const k = PLANNER_MAX_ATTEMPTS
    // Numbered on from the log, told why attempts 1 and 2 did not plan; K attempts in all, not K more.
    expect(seen.map(call => [call.attempt, call.reasons.length])).toEqual([[k, k - 1]])
    expectNames(seen[0]?.reasons.join(' ') ?? '', 'refusal1', 'ACTIVITY_NOT_APPLIED', 'spent')
    const tries = [...readEventLog(dir)].filter(event => event.kind === 'ACTIVITY_FAILED' && String(event.key).endsWith(':plan-try')).map(event => event.key)
    expect(tries).toEqual(Array.from({ length: k }, (_, i) => `task:B1:attempt:${i + 1}:plan-try`))
    expect([finalStates(dir).tickets, s2.calls.ask]).toEqual([{ 1: 'NEEDS_USER' }, ['B1']])
    expectNames(ticketReasons(dir, 1, 'NEEDS_USER').join(' '), 'refusal1', 'again1')
  })

  it('an attempt abandoned at its deadline and still running is never closed under it: the batch still reaches its question', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    // The planner never answers and ignores its abort; the fake clock ends each deadline at once.
    const s = script({ plan: () => 'hang' })
    const r = reconciler(log, s, clock, { planner: { maxAttempts: 2, timeoutMs: 1, clock, retry: { ...PLANNER_TRANSIENT_RETRY, maxAttempts: 2, initialMs: 0, maxMs: 0 } } })
    await expect(r.run()).resolves.toBeDefined()
    const again = [r.tick(), r.tick()].map(report => report.started)
    log.close()
    expect([finalStates(dir).tickets, s.calls.ask, again]).toEqual([{ 1: 'NEEDS_USER' }, ['B1'], [[], []]])
    const tries = [...readEventLog(dir)].filter(event => event.kind === 'ACTIVITY_INTENT' && String(event.key).endsWith(':plan-try')).map(event => event.key)
    expect(tries).toEqual(['task:B1:attempt:1:plan-try', 'task:B1:attempt:2:plan-try'])
  })

  it('a restart after K spent attempts asks without planning again, and once only', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const one: readonly SeedTicket[] = [{ number: 1, epic: 10, deps: [] }]
    const k = PLANNER_MAX_ATTEMPTS
    const log = openLog(dir, clock)
    seedMilestone(log, one)
    // Attempts 1..K-1 do not plan; attempt K is running (and the batch's plan open) when the process stops.
    const s1 = script({ plan: (_, n) => (n < k ? failure('INVALID_BATCH_PLAN', `refusal${n}`) : 'hang') })
    reconciler(log, s1, clock).tick()
    await flush()
    expect(s1.calls.plan).toHaveLength(k)
    log.close()

    const s2 = script()
    const second = openLog(dir, clock)
    await reconciler(second, s2, clock).run()
    second.close()
    expect([s2.calls.plan, s2.calls.ask, finalStates(dir).tickets]).toEqual([[], ['B1'], { 1: 'NEEDS_USER' }])
    const end = lastEventSeq(dir)

    const s3 = script()
    const third = openLog(dir, clock)
    const r3 = reconciler(third, s3, clock)
    const again = [r3.tick(), r3.tick()].map(report => [report.started, report.appended])
    third.close()
    expect([again, s3.calls.plan, s3.calls.ask, lastEventSeq(dir)]).toEqual([[[[], 0], [[], 0]], [], [], end])
  })

  it('an attempt that met the usage window is not spent: after the pause and a restart it runs again under its number', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const s1 = script({ plan: (_, n) => (n === 1 ? failure('INVALID_BATCH_PLAN', 'refusal1') : failure('RATE_LIMITED', 'usage limit')) })
    reconciler(log, s1, clock).tick()
    await flush()
    expect(s1.calls.plan).toEqual(['B1', 'B1'])
    log.close()

    const reopened = openLog(dir, clock)
    const s2 = script({ plan: (_, n) => failure('INVALID_BATCH_PLAN', `again${n}`) })
    const seen = recordPlans(s2)
    await reconciler(reopened, s2, clock).run()
    reopened.close()
    expect(seen.map(call => call.attempt)).toEqual([2, 3])
    expect([finalStates(dir).tickets, s2.calls.ask]).toEqual([{ 1: 'NEEDS_USER' }, ['B1']])
  })

  it('an abandoned attempt that plans late is passed over: the reasons after it are kept', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    // A planner clock whose deadlines end only when the test says; a stopped one rejects (no timer left).
    const deadlines: (() => void)[] = []
    const gate: ActivityClock = {
      now: () => clock.now(),
      sleep: (_ms, signal) =>
        new Promise<void>((resolve, reject) => {
          deadlines.push(resolve)
          signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
        }),
    }
    let late!: (plan: BatchPlanResult) => void
    const first = new Promise<BatchPlanResult>(resolve => {
      late = resolve
    })
    const s = script({
      plan: (_, n) =>
        n === 1
          ? first
          : n === 2
            ? (async () => {
                // Attempt 1, abandoned at its deadline, plans now: its record is DONE, before attempt 2's.
                late(planOf([1]))
                await flush()
                throw failure('INVALID_BATCH_PLAN', 'refusal2')
              })()
            : failure('INVALID_BATCH_PLAN', `refusal${n}`),
    })
    const seen = recordPlans(s)
    const r = reconciler(log, s, clock, { planner: { maxAttempts: 3, timeoutMs: 1, clock: gate, retry: { ...PLANNER_TRANSIENT_RETRY, maxAttempts: 1 } } })
    r.tick()
    await flush()
    deadlines[0]?.()
    await r.run()
    log.close()
    const done = [...readEventLog(dir)].filter(event => event.kind === 'ACTIVITY_DONE' && String(event.key).endsWith(':plan-try')).map(event => event.key)
    expect(done).toEqual(['task:B1:attempt:1:plan-try'])
    expect(seen.map(call => [call.attempt, call.reasons.length])).toEqual([[1, 0], [2, 1], [3, 2]])
    expectNames(seen[2]?.reasons.join(' ') ?? '', 'refusal2')
    expect(finalStates(dir).tickets).toEqual({ 1: 'NEEDS_USER' })
  })

  it('keeps the newest reasons when they do not all fit: the record and the question both show the last attempt', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, [{ number: 1, epic: 10, deps: [] }])
    const s = script({ plan: (_, n) => failure('INVALID_BATCH_PLAN', `refusal${n} ${'x'.repeat(380)}`) })
    const digests: string[] = []
    const ask = s.activities.ask
    s.activities.ask = (input, ctx) => {
      digests.push(input.failure?.digest ?? '')
      return ask(input, ctx)
    }
    await reconciler(log, s, clock, { planner: { maxAttempts: 6 } }).run()
    log.close()

    expect(s.calls.plan).toHaveLength(6)
    const recorded = [...readEventLog(dir)].filter(event => event.kind === 'ACTIVITY_FAILED' && event.key === 'task:B1:attempt:1:plan').map(event => String(event.data.message))
    expect(recorded).toHaveLength(1)
    expect(digests).toHaveLength(1)
    expectNames(recorded[0] as string, 'refusal6', 'refusal5')
    expectNames(digests[0] as string, 'refusal6')
  })

  it('is idempotent: ticks while a batch is between attempts, and after it is NEEDS_USER, neither re-plan nor re-ask', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, TWO)
    let fail2!: (error: Error) => void
    const second = new Promise<BatchPlanResult>((_, reject) => {
      fail2 = reject
    })
    const s = script({ plan: (batch, n) => (batch !== 'B1' ? undefined : n === 2 ? second : failure('INVALID_BATCH_PLAN', `refusal${n}`)) })
    const r = reconciler(log, s, clock)
    expect(r.tick().started).toEqual(['task:B1:attempt:1:plan', 'task:B2:attempt:1:plan'])
    await flush()
    // B1's first attempt did not plan; its second is running; B2 waits its turn.
    expect(s.calls.plan).toEqual(['B1', 'B1'])
    const seq = lastEventSeq(dir)
    const mid = [r.tick(), r.tick()].map(report => [report.started, report.appended])
    expect([mid, s.calls.plan, lastEventSeq(dir)]).toEqual([[[[], 0], [[], 0]], ['B1', 'B1'], seq])

    fail2(failure('INVALID_BATCH_PLAN', 'refusal2'))
    await r.run()
    expect([s.calls.plan, s.calls.ask]).toEqual([['B1', 'B1', 'B1', 'B2'], ['B1']])
    const end = lastEventSeq(dir)
    const again = [r.tick(), r.tick()].map(report => [report.started, report.appended])
    log.close()
    // A restart is the next tick: it neither plans B1 again nor asks again.
    const restarted = openLog(dir, clock)
    const fresh = reconciler(restarted, s, clock).tick()
    restarted.close()
    expect([again, [fresh.started, fresh.appended], lastEventSeq(dir)]).toEqual([[[[], 0], [[], 0]], [[], 0], end])
    expect([s.calls.plan, s.calls.ask, finalStates(dir).tickets]).toEqual([['B1', 'B1', 'B1', 'B2'], ['B1'], { 1: 'NEEDS_USER', 3: 'DONE' }])
  })

  it('a batch whose planning meets the usage window pauses the milestone and leaves the later batch unstarted until the pause ends', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, TWO)
    const s = script({ plan: (batch, n) => (batch === 'B1' && n === 1 ? failure('RATE_LIMITED', 'usage limit') : undefined) })
    await reconciler(log, s, clock).run()
    log.close()
    expect(s.calls.plan).toEqual(['B1', 'B1', 'B2'])
    const milestone = [...readEventLog(dir)].filter(event => event.kind === 'MILESTONE_STATUS').map(event => event.data.to)
    expect(milestone).toEqual(['APPROVED', 'RUNNING', 'PAUSED', 'RUNNING'])
    expect(finalStates(dir).tickets).toEqual({ 1: 'DONE', 3: 'DONE' })
  })

  it('an INVARIANT planning failure fails the milestone and plans no later batch', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log, TWO)
    const s = script({ plan: batch => (batch === 'B1' ? failure('MANIFEST_RECEIPT_MISMATCH', 'forged') : undefined) })
    await reconciler(log, s, clock).run()
    log.close()
    expect([s.calls.plan, loadMilestone(dir)?.status]).toEqual([['B1'], 'FAILED'])
  })
})

describe('#52 milestone tick --dry-run', () => {
  it('reports what a tick would start and leaves the milestone log as it was', async () => {
    const repo = tempRepo()
    const dir = join(repo.root, '.swarm', 'milestones', 'm1')
    mkdirSync(dir, { recursive: true })
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    log.close()
    const seq = lastEventSeq(dir)

    const out: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      out.push(String(chunk))
      return true
    })
    let code: number
    let refused: number
    try {
      code = await main(['milestone', 'tick', '--repo', repo.root, '--id', 'm1', '--dry-run'])
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      refused = await main(['milestone', 'tick', '--repo', repo.root, '--id', 'm1'])
    } finally {
      vi.restoreAllMocks()
    }
    expect([code, refused]).toEqual([0, 2])
    expect(JSON.parse(out[0] as string)).toMatchObject({ ok: true, dry_run: true, milestone: 'RUNNING', started: ['task:B1:attempt:1:plan', 'task:B2:attempt:1:plan'] })
    expect(lastEventSeq(dir)).toBe(seq)
    expect(loadMilestone(dir)?.status).toBe('APPROVED')
  })

  it('leaves the intents a live process holds open: nothing is adopted or started again', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    await tickN(reconciler(log, script({ plan: () => 'hang' }), clock), 2)
    log.close()
    expect(dryRunTick(dir)).toMatchObject({ started: [], appended: 0, stuck: [] })
  })
})
