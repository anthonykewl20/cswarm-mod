// v0.2 E7.6 (#66) · a batch plan must cover every ticket with a task and every acceptance item with a
// check (design §3.6, audit F20). The reconciler refuses an uncovered plan as an attempt that did not
// plan (TASK_FAULT), naming what is missing. Activities are scripted fakes; clocks are injected.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { journalKey, openJournal } from '../supervisor/kernel/journal'
import { openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { EventLog } from '../supervisor/kernel/log'
import { project } from '../supervisor/kernel/project'
import { openMilestoneModel } from '../supervisor/milestone/model'
import { batchCoverageIssues } from '../supervisor/planner/coverage'
import { splitTask } from '../supervisor/planner/redecompose'
import { openReconciler } from '../supervisor/reconcile/tick'
import type { BatchPlanResult, PlannedTask, ReconcileActivities } from '../supervisor/reconcile/tick'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { CswarmError } from '../supervisor/support'
import { expectNames, forbidNetwork } from './helpers'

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

type Seed = { number: number; acceptance?: string[] }

/** READY tickets of one epic, one file each: a single batch (B1). */
function seeded(tickets: readonly Seed[], clock: ActivityClock): { dir: string; log: EventLog } {
  const dir = mkdtempSync(join(tmpdir(), 'cswarm-plan-coverage-'))
  dirs.push(dir)
  const log = openEventLog(dir, { runId: 'run-66', now: () => new Date(clock.now()) })
  const model = openMilestoneModel(log)
  model.create('m1', 'Milestone')
  for (const { number, acceptance } of tickets) {
    model.importTicket({ number, title: `t${number}`, url: `https://example.invalid/${number}`, body_path: `tickets/${number}.md`, deps: [], epic: 10, ...(acceptance === undefined ? {} : { acceptance }), hints: { files: [`src/f${number}.ts`], size: 1 } })
    model.moveTicket(number, 'READY')
  }
  model.setStatus('APPROVED')
  return { dir, log }
}

const task = (number: number, acceptance?: number[]): PlannedTask => ({ task_id: `t${number}`, ticket: number, edit_targets: [`src/f${number}.ts`], ...(acceptance === undefined ? {} : { acceptance }) })

/** Plans with `plan(attempt)`; runs pass, merges land, questions answer. */
function activities(plan: (attempt: number) => BatchPlanResult, seen: { attempt: number; reasons: string[] }[]): ReconcileActivities {
  return {
    planBatch: async ({ attempt, reasons }) => {
      seen.push({ attempt, reasons: [...reasons] })
      return plan(attempt)
    },
    runTask: async () => ({ outcomes: [{ type: 'WORKER_FINISHED' }, { type: 'GATES_PASSED' }] }),
    mergeHead: async ({ task_id }) => ({ mergedCommit: task_id.padEnd(40, '0').replace(/[^0-9a-f]/g, 'a') }),
    ask: async ({ subject }) => ({ asked: subject }),
  }
}

/** The codes the batch's plan attempts failed with, in order. */
const planTryCodes = (dir: string): unknown[] =>
  [...readEventLog(dir)].filter(event => event.kind === 'ACTIVITY_FAILED' && String(event.key).endsWith(':plan-try')).map(event => event.data.code)

describe('#66 batch plan coverage per ticket and acceptance item', () => {
  it('a plan covering 4 of 5 tickets is refused naming the missing ticket; nothing runs', async () => {
    const clock = fakeClock()
    const { dir, log } = seeded([1, 2, 3, 4, 5].map(number => ({ number })), clock)
    const seen: { attempt: number; reasons: string[] }[] = []
    let ran = 0
    const acts = activities(() => ({ tasks: [1, 2, 4, 5].map(number => task(number)) }), seen)
    const run = acts.runTask
    acts.runTask = async (input, ctx) => {
      ran++
      return run(input, ctx)
    }
    await openReconciler({ log, activities: acts, clock, planner: { maxAttempts: 2 } }).run()
    log.close()

    expect(planTryCodes(dir)).toEqual(['UNCOVERED_TICKET', 'UNCOVERED_TICKET'])
    // Attempt 2 is told why attempt 1 was refused: ticket #3, and no other.
    expectNames(seen[1]?.reasons.join(' ') ?? '', 'UNCOVERED_TICKET', '#3')
    for (const other of ['#1', '#2', '#4', '#5']) expect(seen[1]?.reasons.join(' ')).not.toContain(other)
    expect(ran).toBe(0)
    expect(Object.keys(project(readEventLog(dir)).task_states)).toEqual([])
  })

  it('an acceptance item with no check is refused; the plan that checks every item is accepted and runs', async () => {
    const clock = fakeClock()
    const { dir, log } = seeded([{ number: 7, acceptance: ['first item', 'second item'] }, { number: 8 }], clock)
    const seen: { attempt: number; reasons: string[] }[] = []
    // Attempt 1 checks only item 1 of #7; attempt 2 checks both.
    const acts = activities(attempt => ({ tasks: [task(7, attempt === 1 ? [1] : [1, 2]), task(8)] }), seen)
    await openReconciler({ log, activities: acts, clock }).run()
    log.close()

    expect(planTryCodes(dir)).toEqual(['UNCOVERED_ACCEPTANCE'])
    expect(seen.map(call => call.attempt)).toEqual([1, 2])
    expectNames(seen[1]?.reasons.join(' ') ?? '', 'UNCOVERED_ACCEPTANCE', '#7')
    const tasks = project(readEventLog(dir)).task_states
    expect(Object.keys(tasks).sort()).toEqual(['t7', 't8'])
  })

  it('in a batch of several tickets a task that names no ticket covers none of them', () => {
    const tickets = [
      { number: 1, acceptance: [] },
      { number: 2, acceptance: ['an item'] },
    ]
    const issues = batchCoverageIssues(tickets, [{ task_id: 'a' }, { task_id: 'b', acceptance: [1] }])
    expect(issues.map(issue => [issue.code, issue.ticket])).toEqual([
      ['UNCOVERED_TICKET', 1],
      ['UNCOVERED_TICKET', 2],
      ['UNCOVERED_ACCEPTANCE', 2],
    ])
  })
})

/** Lets settled activities record their results. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
}

const ticketStatus = (dir: string, number: number): unknown => project(readEventLog(dir)).milestone_state?.tickets[number]?.status

describe('#66 review fixes', () => {
  it('ticket completion uses the coverage rule: in a one-ticket batch an untagged task still holds the ticket open', async () => {
    const clock = fakeClock()
    const { dir, log } = seeded([{ number: 5, acceptance: ['first item', 'second item'] }], clock)
    const acts = activities(() => ({ tasks: [{ ...task(5, [1]), task_id: 'A' }, { task_id: 'B', edit_targets: ['src/b.ts'], acceptance: [2] }] }), [])
    const run = acts.runTask
    acts.runTask = async (input, ctx) => (input.task_id === 'B' ? new Promise(() => undefined) : run(input, ctx))
    const r = openReconciler({ log, activities: acts, clock })
    for (let i = 0; i < 20; i++) {
      r.tick()
      await flush()
    }
    log.close()
    const tasks = project(readEventLog(dir)).task_states
    expect([tasks.A?.status, tasks.B?.status]).toEqual(['MERGED', 'RUNNING'])
    expect(ticketStatus(dir, 5)).toBe('RUNNING')
  })

  it('a split whose children drop an acceptance item of the parent is refused SPLIT_DROPS_COVERAGE', () => {
    const parent = { task_id: 'T1', depends_on: [], edit_targets: ['src/a.ts', 'src/b.ts'], ticket: 1, acceptance: [1, 2] }
    const child = (id: string, file: string, acceptance: number[]) => ({ task_id: id, edit_targets: [file], acceptance })
    const codes = (drafts: Record<string, unknown>[]): string[] => {
      const split = splitTask([parent], 'T1', drafts)
      return split.ok ? [] : split.refusals.map(item => item.code)
    }
    expect(codes([child('T1a', 'src/a.ts', [1]), child('T1b', 'src/b.ts', [])])).toEqual(['SPLIT_DROPS_COVERAGE'])
    expect(codes([child('T1a', 'src/a.ts', [1]), child('T1b', 'src/b.ts', [2])])).toEqual([])
  })

  it("a split's children keep the acceptance items their drafts carry", async () => {
    const clock = fakeClock()
    const { dir, log } = seeded([{ number: 1, acceptance: ['first item', 'second item'] }], clock)
    const acts = activities(() => ({ tasks: [{ task_id: 't1', ticket: 1, edit_targets: ['src/a.ts', 'src/b.ts'], acceptance: [1, 2] }] }), [])
    const run = acts.runTask
    acts.runTask = async (input, ctx) => {
      if (input.task_id === 't1') throw new CswarmError('MUST_SPLIT', 'measures 900 of 500 tokens at the head')
      return run(input, ctx)
    }
    acts.redecompose = {
      propose: async () => [
        { task_id: 't1-a', edit_targets: ['src/a.ts'], acceptance: [1] },
        { task_id: 't1-b', edit_targets: ['src/b.ts'], acceptance: [2] },
      ],
      measure: async candidate => ({ verdict: 'ADMIT', receipt_hash: `r-${String(candidate.task_id)}`, measured_initial: 1, max_initial_allowed: 10 }),
      head: () => 'a'.repeat(40),
    }
    await openReconciler({ log, activities: acts, clock, maxSlots: 1 }).run()
    log.close()
    const splits = [...readEventLog(dir)]
      .map(event => (event.data as { result?: { status?: string; children?: PlannedTask[] } }).result)
      .filter(result => result?.status === 'SPLIT')
    expect(splits.map(result => result?.children?.map(child => [child.task_id, child.acceptance]))).toEqual([
      [
        ['t1-a', [1]],
        ['t1-b', [2]],
      ],
    ])
    expect(ticketStatus(dir, 1)).toBe('DONE')
  })

  /** The codes a plan's two attempts failed with, and the reasons attempt 2 was told. */
  async function refused(tickets: readonly Seed[], plan: BatchPlanResult): Promise<{ codes: unknown[]; reasons: string }> {
    const clock = fakeClock()
    const { dir, log } = seeded(tickets, clock)
    const seen: { attempt: number; reasons: string[] }[] = []
    await openReconciler({ log, activities: activities(() => plan, seen), clock, planner: { maxAttempts: 2 } }).run()
    log.close()
    return { codes: planTryCodes(dir), reasons: seen[1]?.reasons.join(' ') ?? '' }
  }

  it('an acceptance number beyond its ticket, on a ticket outside the batch, on no ticket among several, or not a positive integer is INVALID_BATCH_PLAN', async () => {
    const both: Seed[] = [{ number: 7, acceptance: ['first item', 'second item'] }, { number: 8 }]
    const beyond = await refused(both, { tasks: [task(7, [1, 2, 3]), task(8)] })
    expect(beyond.codes).toEqual(['INVALID_BATCH_PLAN', 'INVALID_BATCH_PLAN'])
    expectNames(beyond.reasons, 't7', '#7')
    const outside = await refused(both, { tasks: [task(7, [1, 2]), task(8), task(9, [1])] })
    expect(outside.codes).toEqual(['INVALID_BATCH_PLAN', 'INVALID_BATCH_PLAN'])
    expectNames(outside.reasons, 't9', '#9')
    const untagged = await refused(both, { tasks: [task(7, [1, 2]), task(8), { task_id: 'x', edit_targets: ['src/x.ts'], acceptance: [1] }] })
    expect(untagged.codes).toEqual(['INVALID_BATCH_PLAN', 'INVALID_BATCH_PLAN'])
    expectNames(untagged.reasons, 'x:', 'acceptance')
    const shape = await refused([{ number: 7, acceptance: ['first item'] }], { tasks: [{ ...task(7), acceptance: [0, 1] as number[] }] })
    expect(shape.codes).toEqual(['INVALID_BATCH_PLAN', 'INVALID_BATCH_PLAN'])
    expectNames(shape.reasons, 't7', 'acceptance')
  })
})

describe('#66 a ticket with no tasks is never complete', () => {
  it('a log from before #66 with a two-ticket batch of untagged tasks marks no ticket DONE while its work runs', async () => {
    const clock = fakeClock()
    const { dir, log } = seeded([{ number: 1 }, { number: 2 }], clock)
    // The plan as a pre-#66 reconciler recorded it: no task names a ticket (checkPlan refuses this today).
    openMilestoneModel(log, readEventLog(dir)).assignBatch([1, 2], 'B1')
    const legacy: BatchPlanResult = { tasks: [{ task_id: 'u1', edit_targets: ['src/f1.ts'] }, { task_id: 'u2', edit_targets: ['src/f2.ts'] }] }
    await openJournal(log).withIntent(journalKey('B1', 1, 'plan'), () => legacy)
    const acts = activities(() => legacy, [])
    const run = acts.runTask
    acts.runTask = async (input, ctx) => (input.task_id === 'u2' ? new Promise(() => undefined) : run(input, ctx))
    const r = openReconciler({ log, activities: acts, clock })
    for (let i = 0; i < 20; i++) {
      r.tick()
      await flush()
    }
    log.close()
    const tasks = project(readEventLog(dir)).task_states
    expect([tasks.u1?.status, tasks.u2?.status]).toEqual(['MERGED', 'RUNNING'])
    expect([ticketStatus(dir, 1), ticketStatus(dir, 2)]).toEqual(['RUNNING', 'RUNNING'])
  })
})
