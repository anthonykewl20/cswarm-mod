// v0.2 E6.1 (#54) · the merge queue's model and speculative integration branches (design §3.9, D3).
// The queue is a projection of its MERGEQ_* events; the head group (up to an adaptive G) is built as
// an integration branch on the milestone head with journaled plumbing git, and the branch is removed
// once the group passes or fails. Branches are real, in throwaway repos. No model, no network.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { CswarmEvent } from '../shared/events'
import type { QueueEntry } from '../supervisor/exec/executor'
import { openJournal } from '../supervisor/kernel/journal'
import { openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { EventLog } from '../supervisor/kernel/log'
import { emptyMergeQueue, project, reduceMergeQueue } from '../supervisor/kernel/project'
import {
  buildIntegrationBranch,
  cleanupIntegrationBranches,
  integrationBranchName,
  mergeQueueActivityKey,
  MERGEQ_BUILD_STEP,
  MERGEQ_GROUP_MAX,
  MERGEQ_GROUP_START,
  milestoneHead,
  openMergeQueue,
  replayMergeQueue,
} from '../supervisor/mergeq/queue'
import type { MergeQueueSink } from '../supervisor/mergeq/queue'
import { cleanupTemp, expectFailure, forbidNetwork, tempRepo } from './helpers'
import type { TempRepo } from './helpers'
import { SUPERVISOR_GIT_EMAIL, SUPERVISOR_GIT_NAME } from '../supervisor/worktree-manager'

beforeAll(forbidNetwork)

const dirs: string[] = []
afterAll(() => {
  cleanupTemp()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const M = 'm1'
const SHA = 'a'.repeat(40)

function logDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cswarm-mergeq-'))
  dirs.push(dir)
  return dir
}

/** A fake clock: each event one second after the last. */
function clock(): () => Date {
  let tick = 0
  return () => new Date(Date.UTC(2026, 11, 19, 0, 0, ++tick))
}

function memorySink(): MergeQueueSink & { events: CswarmEvent[] } {
  const events: CswarmEvent[] = []
  return {
    events,
    append(input) {
      const event = { seq: events.length + 1, at: new Date(Date.UTC(2026, 11, 19, 0, 0, events.length + 1)).toISOString(), run_id: 'run-54', v: 2, ...input, data: input.data ?? {} } as CswarmEvent
      events.push(event)
      return event
    },
  }
}

function entry(taskId: string, branch = `swarm-wt/${M}/${taskId}.a1`, base = SHA): QueueEntry {
  return { task_id: taskId, attempt: 1, worker_id: `${taskId}.a1`, branch, worktree_path: `/repo/.swarm/wt/${taskId}.a1`, base_commit: base }
}

const ids = (list: readonly { task_id: string }[]): string[] => list.map(item => item.task_id)

/** Records the active group as built (every tip at SHA), then passes it: only a built group passes. */
function buildAndPass(queue: ReturnType<typeof openMergeQueue>, n: number): void {
  queue.recordBuilt(n, SHA, Object.fromEntries((queue.state().group?.entries ?? []).map(item => [item.task_id, SHA])))
  queue.settle(n, 'pass')
}

describe('queue state is a projection of MERGEQ_* events', () => {
  it('enqueues and dequeues, and the kernel projection of the events is the queue', () => {
    const sink = memorySink()
    const queue = openMergeQueue(sink, [], M)
    for (const id of ['T-1', 'T-2', 'T-3']) queue.enqueue(entry(id))
    queue.dequeue('T-2', 'cancelled by its cone')

    expect(ids(queue.state().waiting)).toEqual(['T-1', 'T-3'])
    expect(sink.events.map(event => event.kind)).toEqual(['MERGEQ_ENQUEUED', 'MERGEQ_ENQUEUED', 'MERGEQ_ENQUEUED', 'MERGEQ_DEQUEUED'])
    expect(project(sink.events).mergeq_state).toEqual(queue.state())
    expect(replayMergeQueue(sink.events)).toEqual(queue.state())
    // A queue reopened over the same events starts where the first one stood.
    expect(openMergeQueue(memorySink(), sink.events, M).state()).toEqual(queue.state())
  })

  it('refuses an entry queued twice or a dequeue of what is not waiting, writing nothing', async () => {
    const sink = memorySink()
    const queue = openMergeQueue(sink, [], M)
    queue.enqueue(entry('T-1'))
    await expectFailure(() => queue.enqueue(entry('T-1')), 'INVALID_EVENT', ErrorClass.SYSTEMIC)
    await expectFailure(() => queue.dequeue('T-9', 'gone'), 'INVALID_EVENT', ErrorClass.SYSTEMIC)
    queue.formGroup(SHA)
    // An entry in the active group is the group's: it is not dequeued from under it.
    await expectFailure(() => queue.dequeue('T-1', 'gone'), 'INVALID_EVENT', ErrorClass.SYSTEMIC)
    expect(sink.events.map(event => event.kind)).toEqual(['MERGEQ_ENQUEUED', 'MERGEQ_GROUP_FORMED'])
  })

  it('takes the head of the queue as the group, adapting G: halved per fail, +1 per pass', () => {
    const sink = memorySink()
    const queue = openMergeQueue(sink, [], M)
    const tasks = Array.from({ length: 12 }, (_, i) => `T-${i + 1}`)
    for (const id of tasks) queue.enqueue(entry(id))

    const first = queue.formGroup(SHA)
    expect(ids(first?.entries ?? [])).toEqual(tasks.slice(0, MERGEQ_GROUP_START))
    expect(first?.branch).toBe(integrationBranchName(M, 1))
    queue.settle(1, 'fail', 'integration gate red')
    // A failed group goes back to the head of the queue; the next group is half the size.
    expect(ids(queue.state().waiting)).toEqual(tasks)
    expect(ids(queue.formGroup(SHA)?.entries ?? [])).toEqual(tasks.slice(0, MERGEQ_GROUP_START / 2))
    buildAndPass(queue, 2)
    expect(ids(queue.state().waiting)).toEqual(tasks.slice(MERGEQ_GROUP_START / 2))
    expect(queue.formGroup(SHA)?.entries.length).toBe(MERGEQ_GROUP_START / 2 + 1)
    buildAndPass(queue, 3)
    for (let n = 4; queue.state().waiting.length > 0; n++) {
      queue.formGroup(SHA)
      buildAndPass(queue, n)
    }
    expect(queue.formGroup(SHA)).toBeNull()
    expect(Object.keys(queue.state().cleanup).map(Number)).toEqual([1, 2, 3, 4, 5])
    expect(project(sink.events).mergeq_state).toEqual(queue.state())

    // G never passes its cap, nor drops below one.
    let state = emptyMergeQueue()
    let seq = 0
    const fold = (kind: string, data: Record<string, unknown>): void => {
      seq += 1
      state = reduceMergeQueue(state, { seq, at: new Date(Date.UTC(2026, 11, 19, 0, 0, seq)).toISOString(), run_id: 'run-54', kind, key: `k${seq}`, data, v: 2 } as CswarmEvent)
    }
    fold('MERGEQ_ENQUEUED', { ...entry('T-1') })
    for (let n = 1; n <= MERGEQ_GROUP_MAX + 2; n++) {
      fold('MERGEQ_GROUP_FORMED', { n, milestone: M, base: SHA, task_ids: ['T-1'] })
      fold('MERGEQ_GROUP_SETTLED', { n, outcome: 'fail' })
    }
    expect(state.group_size).toBe(1)
    fold('MERGEQ_DEQUEUED', { task_id: 'T-1', reason: 'ejected' })
    for (let n = MERGEQ_GROUP_MAX + 3; n <= 2 * MERGEQ_GROUP_MAX + 4; n++) {
      fold('MERGEQ_ENQUEUED', { ...entry(`P-${n}`) })
      fold('MERGEQ_GROUP_FORMED', { n, milestone: M, base: SHA, task_ids: [`P-${n}`] })
      fold('MERGEQ_GROUP_BUILT', { n, head: SHA, tips: { [`P-${n}`]: SHA } })
      fold('MERGEQ_GROUP_SETTLED', { n, outcome: 'pass' })
    }
    expect(state.group_size).toBe(MERGEQ_GROUP_MAX)
  })

  it('refuses a recorded group that is not the head of the queue, is larger than G, or overlaps an active one', () => {
    const sink = memorySink()
    const queue = openMergeQueue(sink, [], M)
    for (const id of ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6']) queue.enqueue(entry(id))
    const at = (seq: number, kind: string, data: Record<string, unknown>) => ({ seq, at: '2026-12-19T01:00:00.000Z', run_id: 'run-54', kind, key: `x${seq}`, data, v: 2 }) as CswarmEvent
    const state = queue.state()
    expect(() => reduceMergeQueue(state, at(7, 'MERGEQ_GROUP_FORMED', { n: 1, milestone: M, base: SHA, task_ids: ['T-2'] }))).toThrow(expect.objectContaining({ code: 'INVALID_EVENT' }))
    expect(() => reduceMergeQueue(state, at(7, 'MERGEQ_GROUP_FORMED', { n: 1, milestone: M, base: SHA, task_ids: ['T-1', 'T-2', 'T-3', 'T-4', 'T-5'] }))).toThrow(expect.objectContaining({ code: 'INVALID_EVENT' }))
    const formed = reduceMergeQueue(state, at(7, 'MERGEQ_GROUP_FORMED', { n: 1, milestone: M, base: SHA, task_ids: ['T-1'] }))
    expect(() => reduceMergeQueue(formed, at(8, 'MERGEQ_GROUP_FORMED', { n: 2, milestone: M, base: SHA, task_ids: ['T-2'] }))).toThrow(expect.objectContaining({ code: 'INVALID_EVENT' }))
    // The projection refuses the same record when it is in the log.
    expect(() => project([...sink.events, at(7, 'MERGEQ_GROUP_FORMED', { n: 1, milestone: M, base: SHA, task_ids: ['T-3'] })])).toThrow(expect.objectContaining({ code: 'INVALID_EVENT' }))
  })
})

describe('settling a group', () => {
  it('refuses a pass for a group never built, and a culprit on a pass or outside the group; a fail before the build stays legal', async () => {
    const sink = memorySink()
    const queue = openMergeQueue(sink, [], M)
    for (const id of ['T-1', 'T-2', 'T-3']) queue.enqueue(entry(id))
    queue.formGroup(SHA)
    await expectFailure(() => queue.settle(1, 'pass'), 'INVALID_EVENT', ErrorClass.SYSTEMIC)
    await expectFailure(() => queue.settle(1, 'fail', 'conflict', 'T-9'), 'INVALID_EVENT', ErrorClass.SYSTEMIC)
    queue.recordBuilt(1, SHA, { 'T-1': SHA, 'T-2': SHA, 'T-3': SHA })
    await expectFailure(() => queue.settle(1, 'pass', 'green', 'T-1'), 'INVALID_EVENT', ErrorClass.SYSTEMIC)
    expect(sink.events.map(event => event.kind).filter(kind => kind === 'MERGEQ_GROUP_SETTLED')).toEqual([])
    queue.settle(1, 'pass')
    queue.enqueue(entry('T-4'))
    queue.formGroup(SHA)
    queue.settle(2, 'fail', 'conflict', 'T-4')
    expect(queue.state().cleanup).toEqual({ 1: { n: 1, branch: integrationBranchName(M, 1), outcome: 'pass' }, 2: { n: 2, branch: integrationBranchName(M, 2), outcome: 'fail', culprit: 'T-4' } })
    expect(project(sink.events).mergeq_state).toEqual(queue.state())
  })
})

/** A repo whose `swarm/m1` is the milestone head, with one gated task branch per (task, file, content). */
function repoWithTasks(tasks: readonly [string, string, string][]): { repo: TempRepo; base: string; entries: QueueEntry[] } {
  const repo = tempRepo()
  repo.git('branch', `swarm/${M}`)
  const base = repo.git('rev-parse', `swarm/${M}`)
  const entries = tasks.map(([taskId, file, content]) => {
    const branch = `swarm-wt/${M}/${taskId}.a1`
    repo.git('checkout', '-q', '-b', branch, base)
    repo.write(file, content)
    repo.commit(`cswarm(${M}): ${taskId} work`)
    repo.git('checkout', '-q', 'main')
    return entry(taskId, branch, base)
  })
  return { repo, base, entries }
}

function openAll(dir: string, now: () => Date): { log: EventLog; journal: ReturnType<typeof openJournal>; queue: ReturnType<typeof openMergeQueue> } {
  const log = openEventLog(dir, { runId: 'run-54', now })
  return { log, journal: openJournal(log), queue: openMergeQueue(log, readEventLog(dir), M) }
}

const branchExists = (repo: TempRepo, branch: string): boolean => repo.git('for-each-ref', '--format=%(refname)', `refs/heads/${branch}`) !== ''

describe('integration branches (real git)', () => {
  it('builds swarm-q/<milestone>/<n> as the milestone head plus the group, then removes it after a pass', async () => {
    const { repo, base, entries } = repoWithTasks([
      ['T-1', 'a.txt', 'a\n'],
      ['T-2', 'b.txt', 'b\n'],
      ['T-3', 'c.txt', 'c\n'],
    ])
    const dir = logDir()
    const { log, journal, queue } = openAll(dir, clock())
    for (const item of entries) queue.enqueue(item)
    const group = queue.formGroup(await milestoneHead(repo.root, M))
    expect(group?.base).toBe(base)

    const built = await buildIntegrationBranch({ repoRoot: repo.root, queue, journal })
    expect(built.ok).toBe(true)
    const branch = integrationBranchName(M, 1)
    const head = repo.git('rev-parse', `refs/heads/${branch}`)
    expect(built).toMatchObject({ ok: true, head, branch })
    // One merge commit per entry on the milestone head, in queue order; the tree holds every change.
    expect(repo.git('rev-list', '--first-parent', '--reverse', `${base}..${head}`).split('\n').map(sha => repo.git('rev-parse', `${sha}^2`))).toEqual(entries.map(item => repo.git('rev-parse', item.branch)))
    expect(repo.git('ls-tree', '--name-only', head).split('\n')).toEqual(['README.md', 'a.txt', 'b.txt', 'c.txt'])
    // The milestone head and the user's checkout are untouched.
    expect(repo.git('rev-parse', `swarm/${M}`)).toBe(base)
    expect(repo.git('status', '--porcelain')).toBe('')
    expect(journal.entry(mergeQueueActivityKey(1, MERGEQ_BUILD_STEP))?.state).toBe('DONE')
    expect(queue.state().group).toMatchObject({ n: 1, head, tips: Object.fromEntries(entries.map(item => [item.task_id, repo.git('rev-parse', item.branch)])) })

    queue.settle(1, 'pass')
    expect(await cleanupIntegrationBranches({ repoRoot: repo.root, queue, journal })).toEqual([1])
    expect(branchExists(repo, branch)).toBe(false)
    log.close()
    const replayed = project(readEventLog(dir)).mergeq_state
    expect(replayed).toEqual(queue.state())
    expect(replayed).toMatchObject({ waiting: [], group: null, cleanup: {}, group_size: MERGEQ_GROUP_START + 1 })
  })

  it('removes the branch after a fail too, and the failed entries wait at the head again', async () => {
    const { repo, entries } = repoWithTasks([
      ['T-1', 'a.txt', 'a\n'],
      ['T-2', 'b.txt', 'b\n'],
    ])
    const dir = logDir()
    const { log, journal, queue } = openAll(dir, clock())
    for (const item of entries) queue.enqueue(item)
    queue.formGroup(await milestoneHead(repo.root, M))
    await buildIntegrationBranch({ repoRoot: repo.root, queue, journal })
    expect(branchExists(repo, integrationBranchName(M, 1))).toBe(true)

    queue.settle(1, 'fail', 'PR-1 red on the stack')
    expect(await cleanupIntegrationBranches({ repoRoot: repo.root, queue, journal })).toEqual([1])
    expect(branchExists(repo, integrationBranchName(M, 1))).toBe(false)
    expect(ids(queue.state().waiting)).toEqual(['T-1', 'T-2'])
    log.close()
    expect(project(readEventLog(dir)).mergeq_state).toEqual(queue.state())
  })

  it('fails a group whose entry conflicts with the stack, writing no branch', async () => {
    const { repo, entries } = repoWithTasks([
      ['T-1', 'same.txt', 'one\n'],
      ['T-2', 'same.txt', 'two\n'],
    ])
    const dir = logDir()
    const { log, journal, queue } = openAll(dir, clock())
    for (const item of entries) queue.enqueue(item)
    queue.formGroup(await milestoneHead(repo.root, M))

    const built = await buildIntegrationBranch({ repoRoot: repo.root, queue, journal })
    expect(built).toMatchObject({ ok: false, code: 'MERGEQ_BUILD_CONFLICT', task_id: 'T-2' })
    expect(branchExists(repo, integrationBranchName(M, 1))).toBe(false)
    expect(queue.state()).toMatchObject({ group: null, cleanup: { 1: { outcome: 'fail', culprit: 'T-2' } }, group_size: MERGEQ_GROUP_START / 2 })
    log.close()
    // The culprit is a field of the logged SETTLED record, for the ejection (#58) to read.
    expect([...readEventLog(dir)].find(event => event.kind === 'MERGEQ_GROUP_SETTLED')?.data).toMatchObject({ n: 1, outcome: 'fail', culprit: 'T-2' })
    const reopened = openAll(dir, clock())
    expect(await cleanupIntegrationBranches({ repoRoot: repo.root, queue: reopened.queue, journal: reopened.journal })).toEqual([1])
    expect(reopened.queue.state().cleanup).toEqual({})
    reopened.log.close()
  })

  it('refuses to build with no group; an entry whose branch is gone fails its group, named as the culprit', async () => {
    const { repo, entries } = repoWithTasks([['T-1', 'a.txt', 'a\n']])
    const { log, journal, queue } = openAll(logDir(), clock())
    await expectFailure(buildIntegrationBranch({ repoRoot: repo.root, queue, journal }), 'MERGEQ_NO_GROUP', ErrorClass.SYSTEMIC)
    queue.enqueue(entries[0] as QueueEntry)
    queue.formGroup(await milestoneHead(repo.root, M))
    repo.git('branch', '-D', (entries[0] as QueueEntry).branch)
    const built = await buildIntegrationBranch({ repoRoot: repo.root, queue, journal })
    expect(built).toMatchObject({ ok: false, code: 'MERGEQ_ENTRY_MISSING', task_id: 'T-1' })
    // Not left active with no way out: the group is failed, its entry back at the head, named the culprit.
    expect(queue.state()).toMatchObject({ group: null, cleanup: { 1: { outcome: 'fail', culprit: 'T-1' } } })
    expect(ids(queue.state().waiting)).toEqual(['T-1'])
    expect(branchExists(repo, integrationBranchName(M, 1))).toBe(false)
    log.close()
  })

  it('never writes the integration branch over another commit, and pins the commit identity against the environment', async () => {
    const { repo, base, entries } = repoWithTasks([['T-1', 'a.txt', 'a\n']])
    const branch = integrationBranchName(M, 1)
    repo.git('branch', branch, base)
    const first = openAll(logDir(), clock())
    first.queue.enqueue(entries[0] as QueueEntry)
    first.queue.formGroup(base)
    await expectFailure(buildIntegrationBranch({ repoRoot: repo.root, queue: first.queue, journal: first.journal }), 'MERGEQ_BRANCH_DIVERGED', ErrorClass.SYSTEMIC)
    expect(repo.git('rev-parse', `refs/heads/${branch}`)).toBe(base)
    expect(first.queue.state().group?.head).toBeNull()
    first.log.close()

    repo.git('branch', '-D', branch)
    const pinned = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const
    const saved = pinned.map(name => process.env[name])
    for (const name of pinned) process.env[name] = name.endsWith('EMAIL') ? 'intruder@example.invalid' : 'intruder'
    const second = openAll(logDir(), clock())
    try {
      second.queue.enqueue(entries[0] as QueueEntry)
      second.queue.formGroup(base)
      const built = await buildIntegrationBranch({ repoRoot: repo.root, queue: second.queue, journal: second.journal })
      expect(built.ok).toBe(true)
    } finally {
      pinned.forEach((name, i) => {
        if (saved[i] === undefined) delete process.env[name]
        else process.env[name] = saved[i]
      })
      second.log.close()
    }
    expect(repo.git('log', '-1', '--format=%an %ae %cn %ce', `refs/heads/${branch}`)).toBe(`${SUPERVISOR_GIT_NAME} ${SUPERVISOR_GIT_EMAIL} ${SUPERVISOR_GIT_NAME} ${SUPERVISOR_GIT_EMAIL}`)
  })

  it('resumes a build a crash left open: it runs again and lands on the very same commit', async () => {
    const { repo, entries } = repoWithTasks([
      ['T-1', 'a.txt', 'a\n'],
      ['T-2', 'b.txt', 'b\n'],
    ])
    const base = await milestoneHead(repo.root, M)
    // The run that completed: its branch head is what a crashed run's rebuild must land on.
    const done = openAll(logDir(), clock())
    for (const item of entries) done.queue.enqueue(item)
    done.queue.formGroup(base)
    const first = await buildIntegrationBranch({ repoRoot: repo.root, queue: done.queue, journal: done.journal })
    done.log.close()
    expect(first.ok).toBe(true)
    const head = repo.git('rev-parse', `refs/heads/${integrationBranchName(M, 1)}`)
    // Dated at the group's formation, never at the wall clock: what makes a rebuild the same commit.
    const formedAt = Date.parse(done.queue.state().group?.formed_at ?? '') / 1000
    expect(repo.git('log', '--first-parent', '--format=%at %ct', `${base}..${head}`).split('\n')).toEqual([`${formedAt} ${formedAt}`, `${formedAt} ${formedAt}`])

    // The same history in a log cut short after the build's intent: the branch exists, no DONE.
    const dir = logDir()
    const now = clock()
    const crashed = openAll(dir, now)
    for (const item of entries) crashed.queue.enqueue(item)
    crashed.queue.formGroup(base)
    const key = mergeQueueActivityKey(1, MERGEQ_BUILD_STEP)
    crashed.log.append({ kind: 'ACTIVITY_INTENT', key, data: { activity: MERGEQ_BUILD_STEP, attempt: 1 } })
    crashed.log.close()

    const resumed = openAll(dir, now)
    expect(resumed.journal.unresolved().map(item => item.key)).toEqual([key])
    const rebuilt = await buildIntegrationBranch({ repoRoot: repo.root, queue: resumed.queue, journal: resumed.journal })
    expect(rebuilt).toMatchObject({ ok: true, head })
    expect(repo.git('rev-parse', `refs/heads/${integrationBranchName(M, 1)}`)).toBe(head)
    expect(resumed.journal.entry(key)?.state).toBe('DONE')
    resumed.log.close()
    const events = [...readEventLog(dir)]
    expect(events.filter(event => event.kind === 'ACTIVITY_FAILED').map(event => (event.data as { code: string }).code)).toEqual(['MERGEQ_ACTIVITY_INTERRUPTED'])
    expect(project(events).mergeq_state.group?.head).toBe(head)
  })
})
