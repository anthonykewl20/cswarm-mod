// v0.2 E4.2 (#40) · one worker attempt as an attempt-scoped activity (design §3.8, audit engine M3, L1).
//
// A task's n-th attempt works as `<task>.a<n>`: its own `.swarm/wt/<task>.a<n>` worktree on its own
// `swarm-wt/<id>/<task>.a<n>` branch. Attempts are never reused (the task machine only counts up), so a
// re-run never collides with what an earlier attempt left (WORKER_BRANCH_EXISTS / WORKER_WORKTREE_EXISTS).
//
// The attempt is one activity (runtime/activity): the worktree is opened, then `run` works in it,
// under the attempt's deadline, idle window and cancel signal. Opening and removing the worktree are
// journaled git activities (`task:<id>:attempt:<n>:worktree` and `...:worktree-remove`), so a
// supervisor killed at any point leaves an intent or a worker that start-up recovery (kernel/recover)
// settles and removes. In-process, removal is the attempt's finally: unless `keep` hands the worktree
// on (a gated branch for the merge queue), it is removed whatever happened, an abort or a throw
// included, after its partial diff is saved (`.swarm/logs/<task>.a<n>.partial.diff`, one per attempt).
// An opening refused because the worker already exists (WORKER_BRANCH_EXISTS / WORKER_WORKTREE_EXISTS)
// removes nothing: that worktree and branch are not this attempt's.
//
// The attempt's signal kills the opening's git in flight, and the opening is awaited before removal.
// `run` is only signalled: one that ignores `ctx.signal` may still be running when its worktree goes.

import { journalKey } from '../kernel/journal'
import type { Journal } from '../kernel/journal'
import { WORKTREE_REMOVE_STEP, WORKTREE_STEP } from '../kernel/recover'
import { DEFAULT_NON_RETRYABLE, runActivity } from '../runtime/activity'
import type { ActivityClock, ActivityContext, ActivityResult, RetryPolicy } from '../runtime/activity'
import type { GitOptions } from '../runtime/git'
import { CswarmError } from '../support'
import { abortAndCleanupWorker, attemptWorkerId, createWorkerWorktree, partialDiffPath, removeWorkerWorktree, workerForkPoint } from '../worktree-manager'
import type { WorkerCleanup, WorkerWorktree } from '../worktree-manager'

/** One attempt, never retried here: the retry ladder (a new attempt, a new worker id) retries. */
const ONE_ATTEMPT: RetryPolicy = { initialMs: 0, factor: 1, maxMs: 0, maxAttempts: 1, nonRetryable: DEFAULT_NON_RETRYABLE }

/** No deadline of its own unless the caller gives one (the longest delay a Node timer takes). */
const NO_DEADLINE_MS = 2_147_483_647

/** An opening refused because the worker was already there: none of it is this attempt's to remove. */
const NOT_OURS = new Set(['WORKER_BRANCH_EXISTS', 'WORKER_WORKTREE_EXISTS'])

export type WorkerAttemptWorktree = WorkerWorktree & { workerId: string; attempt: number }

export type WorkerAttemptInput<T> = {
  repoRoot: string
  missionId: string
  taskId: string
  /** 1-based, from the task machine (TaskState.attempt after STARTED). Never reused. */
  attempt: number
  /** The task's edit targets: a gitignored one's change is kept in the partial diff. */
  editTargets?: readonly string[]
  /** With one, opening and removing the worktree are journaled. */
  journal?: Journal
  /** Cancels the attempt: the opening's git is killed and `run` is signalled. */
  signal?: AbortSignal
  /** The attempt's hard deadline, in ms (default: none). */
  timeoutMs?: number
  /** With no heartbeat for this long, the attempt is aborted (default: no idle check). */
  idleMs?: number
  clock?: ActivityClock
  /** Options of the git calls (the abort signal is the attempt's own). */
  git?: Omit<GitOptions, 'signal'>
  /** The worker's work, in its worktree. */
  run(worktree: WorkerAttemptWorktree, ctx: ActivityContext): Promise<T>
  /** Whether the worktree outlives a successful attempt (handed on). Default: it never does. */
  keep?: (value: T) => boolean
}

export type WorkerAttempt<T> = {
  workerId: string
  attempt: number
  /** The attempt's typed result: a failed opening, a throw, a timeout or an abort is `ok: false`. */
  result: ActivityResult<T>
  /** The worktree, once it was opened. */
  worktree?: WorkerAttemptWorktree
  /** The worktree was kept (`keep`); otherwise it was removed or its removal is in `cleanupError`. */
  kept: boolean
  cleanup?: WorkerCleanup
  /** The removal failed: the worker is left for start-up recovery. */
  cleanupError?: unknown
}

/** The journal keys of an attempt's worktree opening and removal. */
export function workerAttemptKeys(taskId: string, attempt: number): { open: string; remove: string } {
  return { open: journalKey(taskId, attempt, WORKTREE_STEP), remove: journalKey(taskId, attempt, WORKTREE_REMOVE_STEP) }
}

/**
 * Runs one worker attempt in its own `<task>.a<attempt>` worktree (see the header). Resolves to the
 * attempt's typed result; throws only for a call that is wrong before anything runs: an id outside the
 * format (INVALID_WORKER_ID, INVALID_JOURNAL_KEY), an attempt the journal already opened
 * (WORKER_ATTEMPT_REUSED) or one whose opening is still unsettled (ACTIVITY_INTENT_UNRESOLVED).
 */
export async function runWorkerAttempt<T>(input: WorkerAttemptInput<T>): Promise<WorkerAttempt<T>> {
  const { repoRoot, missionId, taskId, attempt, journal } = input
  const workerId = attemptWorkerId(taskId, attempt)
  const keys = workerAttemptKeys(taskId, attempt)
  const recorded = journal?.entry(keys.open)
  if (recorded?.state === 'DONE') {
    throw new CswarmError('WORKER_ATTEMPT_REUSED', `${keys.open} is already recorded: attempt ${attempt} of ${taskId} ran before; a new attempt takes a new number`)
  }
  // A dead supervisor's opening: start-up recovery settles it (and removes its worker) first.
  if (recorded?.state === 'INTENT') throw new CswarmError('ACTIVITY_INTENT_UNRESOLVED', `${keys.open} has an intent (seq ${recorded.intentSeq}) with no done record; reconcile it before running it again`)

  let opening: Promise<WorkerWorktree> | undefined
  let notOurs = false
  let worktree: WorkerAttemptWorktree | undefined
  const result = await runActivity<T>(
    {
      key: `worker ${workerId}`,
      timeoutMs: input.timeoutMs ?? NO_DEADLINE_MS,
      ...(input.idleMs === undefined ? {} : { idleMs: input.idleMs }),
      retry: ONE_ATTEMPT,
      run: async ctx => {
        const open = (): Promise<WorkerWorktree> => createWorkerWorktree(repoRoot, missionId, workerId, { ...input.git, signal: ctx.signal })
        opening = journal === undefined ? open() : journal.withIntent(keys.open, open)
        try {
          worktree = { ...(await opening), workerId, attempt }
        } catch (error) {
          notOurs = NOT_OURS.has((error as { code?: unknown }).code as string)
          throw error
        }
        // An abort that landed as the opening finished: `run` never starts.
        ctx.signal.throwIfAborted()
        return input.run(worktree, ctx)
      },
    },
    { ...(input.clock === undefined ? {} : { clock: input.clock }), ...(input.signal === undefined ? {} : { signal: input.signal }) },
  )
  // The opening settles (its git is killed by the attempt's signal): nothing is removed under it.
  if (opening !== undefined) await (opening as Promise<unknown>).catch(() => undefined)

  const kept = result.ok && worktree !== undefined && input.keep?.(result.value) === true
  const done: WorkerAttempt<T> = { workerId, attempt, result, kept, ...(worktree === undefined ? {} : { worktree }) }
  if (kept || opening === undefined || notOurs) return done
  const opened = worktree
  const remove = async (): Promise<WorkerCleanup> => {
    const base = opened?.baseCommit ?? workerForkPoint(repoRoot, missionId, workerId) ?? 'HEAD'
    try {
      // Saved per attempt: a later attempt of the task never overwrites this one's work.
      return await abortAndCleanupWorker(repoRoot, missionId, taskId, workerId, base, input.editTargets, partialDiffPath(repoRoot, workerId))
    } catch {
      // The worktree cannot be read (a setup killed half way): removed without its partial diff.
      return removeWorkerWorktree(repoRoot, missionId, workerId, input.git)
    }
  }
  try {
    done.cleanup = journal === undefined ? await remove() : await journal.withIntent(keys.remove, remove)
  } catch (error) {
    done.cleanupError = error
  }
  return done
}
