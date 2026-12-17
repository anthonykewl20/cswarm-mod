// v0.2 E5.9 (#179) · status shows each ready task's rank, critical path and overdue flag, from the same
// `rankReady` the scheduler admits by (design §3.7). The fixture is a milestone log the reconciler
// itself wrote with scripted activities: no model, no network, no real git. Clocks are injected.
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { lastEventSeq, openEventLog } from '../supervisor/kernel/log'
import { openMilestoneModel } from '../supervisor/milestone/model'
import { milestoneRank, openReconciler } from '../supervisor/reconcile/tick'
import type { BatchPlanResult, ReconcileActivities } from '../supervisor/reconcile/tick'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { main } from '../supervisor/cli'
import { forbidNetwork, tempRepo } from './helpers'

beforeAll(forbidNetwork)

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0)
const clock: ActivityClock = { now: () => T0, sleep: async () => undefined }
const never = <T>(): Promise<T> => new Promise<T>(() => undefined)

/**
 * One ticket planned as five tasks: a -> c -> e (critical path 3 from a), b and d alone. One slot:
 * a starts and merges, then b starts and hangs, so c (critical path 2, eligible once a merged) and d
 * (critical path 1, eligible from the start) wait, d the longer.
 */
const PLAN: BatchPlanResult = {
  tasks: [
    { task_id: 'a', edit_targets: ['src/a.ts'] },
    { task_id: 'b', edit_targets: ['src/b.ts'] },
    { task_id: 'c', deps: ['a'], edit_targets: ['src/c.ts'] },
    { task_id: 'd', edit_targets: ['src/d.ts'] },
    { task_id: 'e', deps: ['c'], edit_targets: ['src/e.ts'] },
  ],
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
}

/** A repo whose milestone `m1` holds the ranked ready set above; returns the milestone directory. */
async function rankedMilestone(): Promise<{ root: string; dir: string }> {
  const repo = tempRepo()
  const dir = join(repo.root, '.swarm', 'milestones', 'm1')
  mkdirSync(dir, { recursive: true })
  const log = openEventLog(dir, { runId: 'run-179', now: () => new Date(clock.now()) })
  const model = openMilestoneModel(log)
  model.create('m1', 'Milestone')
  model.importTicket({ number: 1, title: 't1', url: 'https://example.invalid/1', body_path: 'tickets/1.md', deps: [], epic: 10, hints: { files: ['src/a.ts'], size: 1 } })
  model.moveTicket(1, 'READY')
  model.setStatus('APPROVED')
  const activities: ReconcileActivities = {
    planBatch: async () => PLAN,
    runTask: async ({ task_id }) => (task_id === 'b' ? never() : { outcomes: [{ type: 'WORKER_FINISHED' }, { type: 'GATES_PASSED' }] }),
    mergeHead: async ({ task_id }) => ({ mergedCommit: createHash('sha1').update(task_id).digest('hex') }),
    ask: async () => ({}),
  }
  const reconciler = openReconciler({ log, activities, clock, maxSlots: 1 })
  for (let i = 0; i < 8; i++) {
    reconciler.tick()
    await flush()
  }
  log.close()
  return { root: repo.root, dir }
}

const facts = (ready: readonly { task_id: string; rank: number; critical_path: number; overdue: boolean; ready: boolean }[]) =>
  ready.map(entry => [entry.task_id, entry.rank, entry.critical_path, entry.overdue, entry.ready])

describe('#179 status shows the scheduler rank of the ready set', () => {
  it('ranks by critical path until a task is overdue, which then goes first', async () => {
    const { dir } = await rankedMilestone()
    // b holds the one slot; c and d are eligible and free of any held footprint.
    expect(facts(milestoneRank(dir).ready)).toEqual([
      ['c', 1, 2, false, true],
      ['d', 2, 1, false, true],
    ])
    // d has waited two start decisions, c none: at max_wait 2 d is overdue and outranks the longer path.
    expect(facts(milestoneRank(dir, { maxWait: 2 }).ready)).toEqual([
      ['d', 1, 1, true, true],
      ['c', 2, 2, false, true],
    ])
  })

  it('supervisor-cli status --milestone prints the ranked ready set and writes nothing', async () => {
    const { root, dir } = await rankedMilestone()
    const seq = lastEventSeq(dir)
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      out.push(String(chunk))
      return true
    })
    let code: number
    try {
      code = await main(['status', '--repo', root, '--milestone', 'm1'])
    } finally {
      vi.restoreAllMocks()
    }
    const report = JSON.parse(out[0] as string)
    expect([code, report.milestone_id, report.milestone]).toEqual([0, 'm1', 'RUNNING'])
    expect(facts(report.ready)).toEqual([
      ['c', 1, 2, false, true],
      ['d', 2, 1, false, true],
    ])
    expect(lastEventSeq(dir)).toBe(seq)
  })
})
