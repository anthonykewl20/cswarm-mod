// v0.2 E6.1 (#54) · the merge queue's model and speculative integration branches (design §3.9, D3).
//
// An entry is a gated task branch, as the executor hands it over (exec/executor.ts QueueEntry). The
// head group is the first k waiting entries, 1 <= k <= G, where G adapts: it starts at
// MERGEQ_GROUP_START, grows by one per passed group up to MERGEQ_GROUP_MAX and halves per failed one.
// The group is stacked on the milestone head (`swarm/<milestone>`) as an integration branch
// (`integrationBranchName`): one merge commit per entry, in queue order. A failed group's entries go
// back to the head of the queue, so the next, smaller group narrows the failure down; a passed
// group's entries leave it. Either way the integration branch is removed afterwards.
//
// The queue is nothing but its MERGEQ_* events (kernel/project.ts `reduceMergeQueue`, folded into the
// projection's `mergeq_state`): each change is planned with that reducer before it is appended, so a
// change the queue refuses throws (INVALID_EVENT) before anything is written, and a restart rebuilds
// the queue by replaying the log.
//
// Building and removing a branch are journaled activities (kernel/journal.ts) under
// `task:mergeq-<n>:attempt:1:<step>`. The build uses plumbing only (merge-tree, commit-tree,
// update-ref): no worktree, no index, no checkout. Its commits are dated at the group's formation, so
// a rebuild makes the very same commits and moves the branch to the commit it already names. That
// makes both activities safe to run again: an intent a crash left open is settled FAILED
// (MERGEQ_ACTIVITY_INTERRUPTED) and the activity is run again, converging on the same branch.
//
// Out of scope here (#55-#57): the integration gate and review that decide pass or fail, bisecting a
// failed group, and fast-forwarding `swarm/<milestone>`.

import type { CswarmEvent } from '../../shared/events'
import type { QueueEntry } from '../exec/executor'
import { journalKey } from '../kernel/journal'
import type { Journal } from '../kernel/journal'
import type { AppendInput } from '../kernel/log'
import {
  emptyMergeQueue,
  integrationBranchName,
  isMergeQueueKind,
  MERGEQ_DEQUEUED_KIND,
  MERGEQ_ENQUEUED_KIND,
  MERGEQ_GROUP_BUILT_KIND,
  MERGEQ_GROUP_CLEANED_KIND,
  MERGEQ_GROUP_FORMED_KIND,
  MERGEQ_GROUP_SETTLED_KIND,
  reduceMergeQueue,
} from '../kernel/project'
import type { MergeGroup, MergeGroupOutcome, MergeQueueState } from '../kernel/project'
import { gitStep, runGitOp } from '../runtime/git'
import type { GitOp, GitOptions } from '../runtime/git'
import { CswarmError } from '../support'
import { stagingBranchName, SUPERVISOR_COMMIT_CONFIG, SUPERVISOR_GIT_EMAIL, SUPERVISOR_GIT_NAME } from '../worktree-manager'

export { integrationBranchName, MERGEQ_GROUP_MAX, MERGEQ_GROUP_START } from '../kernel/project'
export type { MergeCleanup, MergeGroup, MergeGroupOutcome, MergeQueueEntry, MergeQueueState } from '../kernel/project'

/** The journal steps of building and removing a group's integration branch. */
export const MERGEQ_BUILD_STEP = 'mergeq-build'
export const MERGEQ_CLEAN_STEP = 'mergeq-clean'

/** Where queue events are written: the kernel event log implements it. */
export type MergeQueueSink = { append(input: AppendInput): CswarmEvent }

export type MergeQueue = {
  readonly milestone: string
  /** The queue (a copy: changing it changes nothing). */
  state(): MergeQueueState
  enqueue(entry: QueueEntry): MergeQueueState
  /** Takes a waiting entry out of the queue (never one in the active group). */
  dequeue(taskId: string, reason: string): MergeQueueState
  /** Forms the head group on `base` (the milestone head commit): up to G entries; null when none waits. */
  formGroup(base: string): MergeGroup | null
  recordBuilt(n: number, head: string, tips: Record<string, string>): MergeQueueState
  /**
   * The group passed (only once built) or failed: its entries leave the queue (pass) or go back to its
   * head (fail). `culprit`, on a fail only, names the entry known to have failed it.
   */
  settle(n: number, outcome: MergeGroupOutcome, reason?: string, culprit?: string): MergeQueueState
  recordCleaned(n: number): MergeQueueState
}

/** The idempotency key of the queue's n-th event. */
export function mergeQueueEventKey(milestone: string, revision: number): string {
  return `mergeq:${milestone}:rev:${revision}`
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** The queue the log's MERGEQ_* events fold to; any other kind is skipped. Throws as `reduceMergeQueue` does. */
export function replayMergeQueue(events: Iterable<CswarmEvent>): MergeQueueState {
  let state = emptyMergeQueue()
  for (const event of events) if (isMergeQueueKind(event.kind)) state = reduceMergeQueue(state, event)
  return state
}

/**
 * Opens the queue of `milestone` over a sink. `history` is the log's events so far (e.g.
 * `readEventLog(dir)`): its MERGEQ_* events are replayed first.
 */
export function openMergeQueue(sink: MergeQueueSink, history: Iterable<CswarmEvent>, milestone: string): MergeQueue {
  let current = replayMergeQueue(history)

  const write = (kind: string, data: Record<string, unknown>): MergeQueueState => {
    const plain = copy(data)
    const key = mergeQueueEventKey(milestone, current.revision + 1)
    // Planned with the projection's own reducer: a change the queue refuses throws before it is written.
    reduceMergeQueue(current, { seq: 1, at: new Date(0).toISOString(), run_id: 'plan', kind, key, data: plain, v: 2 } as CswarmEvent)
    current = reduceMergeQueue(current, sink.append({ kind, key, data: plain }))
    return copy(current)
  }

  return {
    milestone,
    state: () => copy(current),
    enqueue: entry => write(MERGEQ_ENQUEUED_KIND, { task_id: entry.task_id, attempt: entry.attempt, worker_id: entry.worker_id, branch: entry.branch, worktree_path: entry.worktree_path, base_commit: entry.base_commit }),
    dequeue: (taskId, reason) => write(MERGEQ_DEQUEUED_KIND, { task_id: taskId, reason }),
    formGroup(base) {
      const taken = current.waiting.slice(0, current.group_size)
      if (taken.length === 0) return null
      return write(MERGEQ_GROUP_FORMED_KIND, { n: current.next_group, milestone, base, task_ids: taken.map(entry => entry.task_id) }).group
    },
    recordBuilt: (n, head, tips) => write(MERGEQ_GROUP_BUILT_KIND, { n, head, tips }),
    settle: (n, outcome, reason, culprit) => write(MERGEQ_GROUP_SETTLED_KIND, { n, outcome, ...(reason === undefined ? {} : { reason }), ...(culprit === undefined ? {} : { culprit }) }),
    recordCleaned: n => write(MERGEQ_GROUP_CLEANED_KIND, { n }),
  }
}

// ---------------------------------------------------------------------------------------------
// Integration branches

export type BuildResult =
  | { ok: true; n: number; branch: string; head: string; tips: Record<string, string> }
  /** An entry does not merge onto the stack below it, or its branch is gone: the group is settled failed, naming it the culprit. */
  | { ok: false; n: number; code: 'MERGEQ_BUILD_CONFLICT' | 'MERGEQ_ENTRY_MISSING'; task_id: string; detail: string }

export type IntegrationInput = {
  repoRoot: string
  queue: MergeQueue
  journal: Journal
  git?: GitOptions
}

/** The journal key of a group's activity: `task:mergeq-<n>:attempt:1:<step>`. */
export function mergeQueueActivityKey(n: number, step: typeof MERGEQ_BUILD_STEP | typeof MERGEQ_CLEAN_STEP): string {
  return journalKey(`mergeq-${n}`, 1, step)
}

/**
 * Runs a queue activity journaled. Both are safe to run again (see the header), so an intent an
 * earlier process left open is settled FAILED first and the activity runs again.
 */
async function journaled<T>(journal: Journal, key: string, effect: () => Promise<T>): Promise<T> {
  if (journal.entry(key)?.state === 'INTENT') {
    try {
      journal.settle(key, { state: 'FAILED', error: new CswarmError('MERGEQ_ACTIVITY_INTERRUPTED', `${key} was left open by an earlier run; it is run again`) })
    } catch {
      // Running in this process: withIntent shares that run.
    }
  }
  return journal.withIntent(key, effect)
}

function* mustGit(cwd: string, args: readonly string[], what: string, env?: Record<string, string>): GitOp<string> {
  const run = yield* gitStep(cwd, args, env)
  if (run.status !== 0) throw new CswarmError('GIT_FAILED', `${what}: git ${args.join(' ')} exited ${run.status}: ${run.stderr}`)
  return run.stdout.trim()
}

/** The commit a ref names, or undefined when it names none. */
function* commitOf(cwd: string, ref: string): GitOp<string | undefined> {
  const run = yield* gitStep(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])
  return run.status === 0 ? run.stdout.trim() : undefined
}

function* buildOp(repoRoot: string, group: MergeGroup): GitOp<BuildResult> {
  const base = yield* commitOf(repoRoot, group.base)
  if (base === undefined) throw new CswarmError('GIT_FAILED', `group ${group.n}: its base ${group.base} is not a commit of ${repoRoot}`)
  // Identity and dates pinned in the environment, which outranks config: an inherited GIT_AUTHOR_* or
  // GIT_COMMITTER_* cannot change the commits a rebuild must reproduce.
  const env = {
    GIT_AUTHOR_NAME: SUPERVISOR_GIT_NAME,
    GIT_AUTHOR_EMAIL: SUPERVISOR_GIT_EMAIL,
    GIT_AUTHOR_DATE: group.formed_at,
    GIT_COMMITTER_NAME: SUPERVISOR_GIT_NAME,
    GIT_COMMITTER_EMAIL: SUPERVISOR_GIT_EMAIL,
    GIT_COMMITTER_DATE: group.formed_at,
  }
  const tips: Record<string, string> = {}
  let stack = base
  for (const entry of group.entries) {
    const tip = yield* commitOf(repoRoot, `refs/heads/${entry.branch}`)
    if (tip === undefined) return { ok: false, n: group.n, code: 'MERGEQ_ENTRY_MISSING', task_id: entry.task_id, detail: `branch ${entry.branch} is gone` }
    const merged = yield* gitStep(repoRoot, ['merge-tree', '--write-tree', '--end-of-options', stack, tip])
    if (merged.status === 1) {
      return { ok: false, n: group.n, code: 'MERGEQ_BUILD_CONFLICT', task_id: entry.task_id, detail: merged.stdout.split('\n').slice(1).join('\n').trim().slice(0, 2_000) }
    }
    if (merged.status !== 0) throw new CswarmError('GIT_FAILED', `group ${group.n}: git merge-tree exited ${merged.status}: ${merged.stderr}`)
    const tree = merged.stdout.split('\n')[0] as string
    const message = `cswarm(${group.milestone}): queue ${group.n} merge ${entry.task_id} (${entry.worker_id})`
    stack = yield* mustGit(repoRoot, [...SUPERVISOR_COMMIT_CONFIG, 'commit-tree', tree, '-p', stack, '-p', tip, '-m', message], `group ${group.n}`, env)
    tips[entry.task_id] = tip
  }
  // Written only where nothing is, or where this very build already put it (a rerun): never over another commit.
  const ref = `refs/heads/${group.branch}`
  const existing = yield* commitOf(repoRoot, ref)
  if (existing !== undefined && existing !== stack) throw new CswarmError('MERGEQ_BRANCH_DIVERGED', `group ${group.n}: ${group.branch} already names ${existing}, not the build ${stack}; it is left as it is`)
  if (existing === undefined) yield* mustGit(repoRoot, ['update-ref', '-m', `cswarm: queue ${group.n}`, ref, stack, ''], `group ${group.n}`)
  return { ok: true, n: group.n, branch: group.branch, head: stack, tips }
}

/** The milestone head commit (`swarm/<milestone>`) a group is stacked on. Throws STAGING_BRANCH_MISSING without one. */
export async function milestoneHead(repoRoot: string, milestone: string, git: GitOptions = {}): Promise<string> {
  const branch = stagingBranchName(milestone)
  const head = await runGitOp(commitOf(repoRoot, `refs/heads/${branch}`), git)
  if (head === undefined) throw new CswarmError('STAGING_BRANCH_MISSING', `${branch} does not exist in ${repoRoot}`)
  return head
}

/**
 * Builds the active group's integration branch: the milestone head it was formed on plus one merge
 * commit per entry, in queue order, then records MERGEQ_GROUP_BUILT. An entry that conflicts with
 * the stack below it, or whose branch is gone, fails the group (MERGEQ_GROUP_SETTLED fail, with that
 * entry as `culprit`): no branch is written. A branch already naming another commit is refused
 * (MERGEQ_BRANCH_DIVERGED) and left alone. A built
 * group returns what was recorded. Throws MERGEQ_NO_GROUP without an active group.
 */
export async function buildIntegrationBranch(input: IntegrationInput): Promise<BuildResult> {
  const group = input.queue.state().group
  if (group === null) throw new CswarmError('MERGEQ_NO_GROUP', `the merge queue of ${input.queue.milestone} has no active group to build`)
  if (group.head !== null) return { ok: true, n: group.n, branch: group.branch, head: group.head, tips: group.tips }
  const result = await journaled(input.journal, mergeQueueActivityKey(group.n, MERGEQ_BUILD_STEP), () => runGitOp(buildOp(input.repoRoot, group), input.git))
  if (result.ok) input.queue.recordBuilt(group.n, result.head, result.tips)
  else input.queue.settle(group.n, 'fail', `${result.code}: task ${result.task_id}`, result.task_id)
  return result
}

function* removeBranchOp(repoRoot: string, branch: string): GitOp<boolean> {
  const head = yield* commitOf(repoRoot, `refs/heads/${branch}`)
  if (head === undefined) return false
  yield* mustGit(repoRoot, ['update-ref', '-d', `refs/heads/${branch}`, head], `removing ${branch}`)
  return true
}

/**
 * Removes the integration branch of every settled group (pass or fail) and records each removal
 * (MERGEQ_GROUP_CLEANED). A branch already gone is recorded as removed. Returns the groups cleaned.
 */
export async function cleanupIntegrationBranches(input: IntegrationInput): Promise<number[]> {
  const cleaned: number[] = []
  for (const pending of Object.values(input.queue.state().cleanup).sort((a, b) => a.n - b.n)) {
    await journaled(input.journal, mergeQueueActivityKey(pending.n, MERGEQ_CLEAN_STEP), () => runGitOp(removeBranchOp(input.repoRoot, pending.branch), input.git))
    input.queue.recordCleaned(pending.n)
    cleaned.push(pending.n)
  }
  return cleaned
}
