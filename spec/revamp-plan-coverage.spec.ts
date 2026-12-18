// v0.2 E7.6 (#66) · a batch plan must cover every ticket with a task and every acceptance item with a
// check (design §3.6, audit F20). The reconciler refuses an uncovered plan as an attempt that did not
// plan (TASK_FAULT), naming what is missing. Activities are scripted fakes; clocks are injected.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { EventLog } from '../supervisor/kernel/log'
import { project } from '../supervisor/kernel/project'
import { openMilestoneModel } from '../supervisor/milestone/model'
import { batchCoverageIssues } from '../supervisor/planner/coverage'
import { openReconciler } from '../supervisor/reconcile/tick'
import type { BatchPlanResult, PlannedTask, ReconcileActivities } from '../supervisor/reconcile/tick'
import type { ActivityClock } from '../supervisor/runtime/activity'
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
