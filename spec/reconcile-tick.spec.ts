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
import { openReconciler } from '../supervisor/reconcile/tick'
import type { BatchPlanResult, PlannedTask, ReconcileActivities, ReconcilerOptions, TaskResult } from '../supervisor/reconcile/tick'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { main } from '../supervisor/cli'
import { forbidNetwork, tempRepo } from './helpers'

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

/**
 * Five READY tickets in an APPROVED milestone: #1 #2 (epic 10), #3 #4 (epic 20) and #5 (epic 30),
 * which waits on #1 and so is batched only once #1 is DONE: three batches.
 */
function seedMilestone(log: EventLog): void {
  const model = openMilestoneModel(log)
  model.create('m1', 'Milestone')
  const tickets: { number: number; epic: number; deps: number[] }[] = [
    { number: 1, epic: 10, deps: [] },
    { number: 2, epic: 10, deps: [] },
    { number: 3, epic: 20, deps: [] },
    { number: 4, epic: 20, deps: [] },
    { number: 5, epic: 30, deps: [1] },
  ]
  for (const { number, epic, deps } of tickets) {
    model.importTicket({ number, title: `t${number}`, url: `https://example.invalid/${number}`, body_path: `tickets/${number}.md`, deps, epic, hints: { files: [`src/f${number}.ts`], size: 1 } })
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

/** Scripted fakes: plans as `planOf`, runs pass, merges land; `hang` names calls that never settle. */
function script(hang: { plan?: boolean; run?: (id: string) => boolean; merge?: (id: string) => boolean; result?: (id: string) => TaskResult | undefined } = {}): Script {
  const s: Script = {
    calls: { plan: [], run: [], merge: [], ask: [] },
    running: new Set(),
    overlaps: new Set(),
    maxRunning: 0,
    activities: {
      planBatch: async ({ batch, tickets }) => {
        s.calls.plan.push(batch)
        if (hang.plan === true) return never()
        return planOf(tickets.map(ticket => ticket.number))
      },
      runTask: async ({ task_id, worker_id }) => {
        s.calls.run.push(worker_id)
        for (const other of s.running) s.overlaps.add([other, task_id].sort().join('+'))
        s.running.add(task_id)
        s.maxRunning = Math.max(s.maxRunning, s.running.size)
        if (hang.run?.(task_id) === true) return never()
        await Promise.resolve()
        s.running.delete(task_id)
        return hang.result?.(task_id) ?? passed
      },
      mergeHead: async ({ task_id }) => {
        s.calls.merge.push(task_id)
        if (hang.merge?.(task_id) === true) return never()
        return { outcomes: [{ type: 'MERGED', commit: sha(task_id) }] }
      },
      ask: async ({ subject }) => {
        s.calls.ask.push(subject)
        return { asked: subject }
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

function reconciler(log: EventLog, s: Script, clock: ActivityClock, extra: Partial<ReconcilerOptions> = {}) {
  return openReconciler({ log, activities: s.activities, clock, ...extra })
}

describe('#52 reconciler tick: idempotence', () => {
  it('two ticks back-to-back with no new event start nothing new and write nothing', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const s = script({ run: () => true })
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
})

describe('#52 reconciler tick: restart is the next tick', () => {
  it('a new process adopts a merge git already holds, re-runs an interrupted worker and ends where an uninterrupted run ends', async () => {
    const dir = logDir()
    const clock = fakeClock()
    let log = openLog(dir, clock)
    seedMilestone(log)
    // Process A: t2's worker and t1's merge never finish before it dies.
    const a = script({ run: id => id === 't2', merge: id => id === 't1' })
    const first = reconciler(log, a, clock, { maxSlots: 3 })
    for (let i = 0; i < 6; i++) {
      first.tick()
      await flush()
    }
    expect(first.inFlight()).toEqual(expect.arrayContaining(['task:t1:attempt:1:merge', 'task:t2:attempt:1:run']))
    log.close()

    // Process B: the same log, git has t1's merge commit.
    log = openLog(dir, clock)
    const b = script()
    const report = await reconciler(log, b, clock, { maxSlots: 3, git: { mergeCommitOf: (task, attempt) => (task === 't1' && attempt === 1 ? sha('t1') : undefined) } }).run()
    log.close()

    expect(report.aborted).toBe(false)
    expect(b.calls.merge).not.toContain('t1')
    expect(b.calls.run).toContain('t2.a2')
    expect(b.calls.run).not.toContain('t1.a2')
    const events = [...readEventLog(dir)]
    expect(events.find(event => event.kind === 'ACTIVITY_FAILED' && event.key === 'task:t2:attempt:1:run')?.data).toMatchObject({ code: 'ACTIVITY_NOT_APPLIED', class: 'TRANSIENT' })
    expect(events.find(event => event.kind === 'ACTIVITY_DONE' && event.key === 'task:t1:attempt:1:merge')?.data).toMatchObject({ result: { outcomes: [{ type: 'MERGED', commit: sha('t1') }] } })

    // The same end as a run nobody interrupted.
    const plain = logDir()
    const plainClock = fakeClock()
    const plainLog = openLog(plain, plainClock)
    seedMilestone(plainLog)
    await reconciler(plainLog, script(), plainClock, { maxSlots: 3 }).run()
    plainLog.close()
    expect(finalStates(dir)).toEqual(finalStates(plain))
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
    const s = script({ plan: true })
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
    const failure = { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'red' } as const
    const s = script({ result: id => (id === 't1' ? { outcomes: [{ type: 'QUARANTINE', failure }] } : undefined) })
    await reconciler(log, s, clock).run()
    log.close()

    const final = finalStates(dir)
    // #5 waits on #1, which never gets DONE: it is never batched, so its task is never planned.
    expect(final.tickets).toEqual({ 1: 'QUARANTINED', 2: 'DONE', 3: 'DONE', 4: 'DONE', 5: 'READY' })
    expect(final.tasks).toEqual({ t1: 'QUARANTINED', t2: 'MERGED', t3: 'MERGED', t4: 'MERGED' })
  })

  it('a task that needs the user gets its question asked once, however many ticks run', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    const failure = { class: 'PREREQUISITE', code: 'MISSING_SECRET', digest: 'token' } as const
    const s = script({ result: id => (id === 't3' ? { outcomes: [{ type: 'ASK_USER', failure }] } : undefined) })
    const r = reconciler(log, s, clock)
    await r.run()
    r.tick()
    await flush()
    r.tick()
    log.close()
    expect(s.calls.ask).toEqual(['t3'])
    // t4 shares t3's footprint: it is in t3's cone, parked not started, while the rest merges.
    expect(finalStates(dir).tasks).toEqual({ t1: 'MERGED', t2: 'MERGED', t3: 'NEEDS_USER', t4: 'READY', t5: 'MERGED' })
    expect(s.calls.run.filter(id => id.startsWith('t4.'))).toEqual([])
  })

  it('a run result the task table refuses climbs the ladder instead of being applied', async () => {
    const dir = logDir()
    const clock = fakeClock()
    const log = openLog(dir, clock)
    seedMilestone(log)
    let bad = true
    const s = script({
      result: id => {
        if (id !== 't1' || !bad) return undefined
        bad = false
        return { outcomes: [{ type: 'MERGED', commit: sha('t1') }] }
      },
    })
    await reconciler(log, s, clock).run()
    log.close()
    const events = [...readEventLog(dir)]
    expect(events.find(event => event.kind === 'ACTIVITY_FAILED' && event.key === 'task:t1:attempt:1:run')?.data).toMatchObject({ code: 'INVALID_ACTIVITY_RESULT', class: 'TASK_FAULT' })
    expect(s.calls.run.filter(id => id.startsWith('t1.'))).toEqual(['t1.a1', 't1.a2'])
    expect(finalStates(dir).tasks.t1).toBe('MERGED')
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
})
