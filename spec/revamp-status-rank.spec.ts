// v0.2 E5.9 (#179) · status shows each ready task's rank, critical path and overdue flag, from the same
// `rankReady` the scheduler admits by (design §3.7). The fixture is a milestone log the reconciler
// itself wrote with scripted activities: no model, no network, no real git. Clocks are injected.
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { lastEventSeq, openEventLog, readEventLog } from '../supervisor/kernel/log'
import { project } from '../supervisor/kernel/project'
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
 * One ticket planned as nine tasks: a -> c -> e -> h (critical path 4 from a); b, d and f alone, f on
 * b's file; g (risk 9) and p on one file. One slot: a, c and g start in turn (a and c pass and merge, g
 * asks the user, so it is NEEDS_USER and p, the sibling in its cone, is parked), then b starts and
 * hangs. e (critical path 2, eligible once c merged), d and f (eligible from the start) wait; f shares
 * b's file, so it is eligible but not ready, and p is ranked nowhere.
 */
const PLAN: BatchPlanResult = {
  tasks: [
    { task_id: 'a', edit_targets: ['src/a.ts'] },
    { task_id: 'b', edit_targets: ['src/b.ts'] },
    { task_id: 'c', deps: ['a'], edit_targets: ['src/c.ts'] },
    { task_id: 'd', edit_targets: ['src/d.ts'] },
    { task_id: 'e', deps: ['c'], edit_targets: ['src/e.ts'] },
    { task_id: 'f', edit_targets: ['src/b.ts'] },
    { task_id: 'g', edit_targets: ['src/g.ts'], risk: 9 },
    { task_id: 'p', edit_targets: ['src/g.ts'] },
    { task_id: 'h', deps: ['e'], edit_targets: ['src/h.ts'] },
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
    runTask: async ({ task_id }) => {
      if (task_id === 'b') return never()
      if (task_id === 'g') return { outcomes: [{ type: 'ASK_USER', failure: { class: 'PREREQUISITE', code: 'MISSING_SECRET', digest: 'token' } }] }
      return { outcomes: [{ type: 'WORKER_FINISHED' }, { type: 'GATES_PASSED' }] }
    },
    mergeHead: async ({ task_id }) => ({ mergedCommit: createHash('sha1').update(task_id).digest('hex') }),
    ask: () => never(),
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
    const tasks = project(readEventLog(dir)).task_states
    // p is waiting to start and its dependencies are met: only g's cone keeps it out of the ranking.
    expect([tasks.g?.status, tasks.p?.status, tasks.b?.status]).toEqual(['NEEDS_USER', 'READY', 'RUNNING'])
    expect(facts(milestoneRank(dir).ready)).toEqual([
      ['e', 1, 2, false, true],
      ['d', 2, 1, false, true],
      ['f', 3, 1, false, false],
    ])
    // d and f have waited four start decisions, e none: at max_wait 2 they are overdue and outrank the longer path.
    expect(facts(milestoneRank(dir, { maxWait: 2 }).ready)).toEqual([
      ['d', 1, 1, true, true],
      ['f', 2, 1, true, false],
      ['e', 3, 2, false, true],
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
    let wide: number
    let refused: number
    try {
      code = await main(['status', '--repo', root, '--milestone', 'm1'])
      wide = await main(['status', '--repo', root, '--milestone', 'm1', '--failure-scope', 'milestone'])
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      refused = await main(['status', '--repo', root, '--milestone', 'm1', '--failure-scope', 'batch'])
    } finally {
      vi.restoreAllMocks()
    }
    // Under failure_scope milestone, g's NEEDS_USER parks every task waiting to start: nothing is ranked.
    expect([wide, JSON.parse(out[1] as string).ready, refused, JSON.parse(out[2] as string).error.code]).toEqual([0, [], 2, 'USAGE'])
    const report = JSON.parse(out[0] as string)
    expect([code, report.milestone_id, report.milestone]).toEqual([0, 'm1', 'RUNNING'])
    expect(facts(report.ready)).toEqual([
      ['e', 1, 2, false, true],
      ['d', 2, 1, false, true],
      ['f', 3, 1, false, false],
    ])
    expect(lastEventSeq(dir)).toBe(seq)
  })
})
