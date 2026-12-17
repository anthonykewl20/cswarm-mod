// v0.2 E2.4 (#12) · start-up reconciliation of git reality with the log (design §3.2, audit F33).
//
// A supervisor killed between a git side effect and its board write leaves git ahead of the log. On
// start (resume, re-run) this module brings them back together, before any agent runs:
//   - a `cswarm(<id>): merge <task> (<worker>)` commit on swarm/<id> that the board never recorded is
//     ADOPTED when git proves it is that task's own merge (worktree-manager proveStagingMerge): the
//     task is marked DONE and the merge recorded in completed_commits. Any unrecorded merge that is
//     not proven is still refused (STAGING_UNRECORDED_MERGE), before anything is changed;
//   - orphan workers are removed: `.swarm/wt/<worker>` worktrees and `swarm-wt/<id>/<worker>` branches
//     (the worker namespace; `swarm/<id>/x` cannot exist beside the `swarm/<id>` branch). With the
//     owner dead nothing references them: the next run starts each unfinished task afresh, and
//     createWorkerWorktree refuses an existing one. Each one's work (its worktree's changes, or the
//     commits of a branch left without a worktree) is saved first, under a name of its own;
//   - a dirty `.swarm/wt/_staging` (a half-made merge, a verify probe's leftovers) is put back at its
//     own HEAD, after its changes are saved to a patch under .swarm/logs/;
//   - with a journal, the open intents are settled from what git shows (journal.settle).
// A finished board (DONE) is not resumed, so recoverAtStart never runs on it; releaseFinishedStaging
// (#228) removes the `.swarm/wt/_staging` worktree a supervisor killed between its DONE board write and
// its own teardown left, as that teardown would have: swarm/<id> and the board stay as they are.
// Nothing outside `.swarm/wt/*`, `swarm-wt/<id>/*` and the staging worktree is touched; the user's
// branches and checkout never are. With a live owner nothing is adopted, restored or removed.
//
// The caller runs recoverAtStart only once the board is claimed for this process and found
// resumable (v0.1.18: the board is claimed under the lock before _staging is touched).
// judgeStagingMerges is the read-only part: a refusal before any setup.
// Recovery is idempotent: a second run finds nothing to do and writes nothing.

import { existsSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'

import type { BoardState, TaskPacket } from '../../shared/schemas'
import { isSupervisorAlive, readBoard, updateBoard, withBoardLock } from '../board-store'
import { git } from '../runtime/git'
import { CswarmError } from '../support'
import {
  abortAndCleanupWorker,
  attemptWorkerId,
  listWorkerBranchIds,
  listWorkerWorktreeIds,
  proveStagingMerge,
  restoreDirtyStaging,
  saveWorkerBranchDiff,
  parseAttemptWorkerId,
  stagingBranchName,
  stagingMerges,
  stagingWorktreePath,
  teardownStagingWorktree,
  workerBranchName,
  workerForkPoint,
  workerWorktreePath,
} from '../worktree-manager'
import type { StagingMerge, StagingRestore } from '../worktree-manager'
import { journalKey, parseJournalKey } from './journal'
import type { Journal, JournalEntry, SettleOutcome } from './journal'

/** The journal step of a worker's merge into swarm/<id>, of opening its worktree, and of removing it (E4.2). */
export const MERGE_STEP = 'merge'
export const WORKTREE_STEP = 'worktree'
export const WORKTREE_REMOVE_STEP = 'worktree-remove'

/** What a merge step records when its merge landed (start-up recovery and the reconciler alike). */
export type MergeRecord = { mergedCommit: string }

/** The commit a merge step's recorded result names, or undefined when it names none. */
export function mergedCommitOf(result: unknown): string | undefined {
  const commit = typeof result === 'object' && result !== null ? (result as { mergedCommit?: unknown }).mergedCommit : undefined
  return typeof commit === 'string' && commit !== '' ? commit : undefined
}

/**
 * How an open merge intent (`task:<id>:attempt:<n>:merge`) is settled from the merge commits git
 * shows for its task (`landed`), for start-up recovery and the reconciler (#52) alike. A commit an
 * earlier attempt's DONE already recorded is not this attempt's. One candidate and no other open
 * merge intent of the task: DONE `{ mergedCommit }`. None: FAILED ACTIVITY_NOT_APPLIED (it may run
 * again). Otherwise undefined: ambiguous, left open for a person.
 */
export function mergeAdoption(journal: Journal, entry: JournalEntry, open: readonly JournalEntry[], landed: readonly string[], where: string): SettleOutcome | undefined {
  const parts = parseJournalKey(entry.key)
  if (parts === undefined || parts.step !== MERGE_STEP) return undefined
  const earlier = new Set<string>()
  for (let attempt = 1; attempt < parts.attempt; attempt++) {
    const done = journal.entry(journalKey(parts.taskId, attempt, MERGE_STEP))
    const commit = done?.state === 'DONE' ? mergedCommitOf(done.result) : undefined
    if (commit !== undefined) earlier.add(commit)
  }
  const candidates = [...new Set(landed)].filter(sha => !earlier.has(sha))
  const rivals = open.filter(other => other.key !== entry.key && parseJournalKey(other.key)?.taskId === parts.taskId && parseJournalKey(other.key)?.step === MERGE_STEP)
  const only = candidates.length === 1 && rivals.length === 0 ? candidates[0] : undefined
  if (only !== undefined) return { state: 'DONE', result: { mergedCommit: only } satisfies MergeRecord }
  if (candidates.length === 0) return { state: 'FAILED', error: new CswarmError('ACTIVITY_NOT_APPLIED', `${entry.key}: ${where} holds no merge of ${parts.taskId} for this attempt; it may run again`) }
  return undefined
}

/** The decisions a board records for an adopted merge and for what recovery removed (not error codes). */
export const ADOPTED_MERGE_DECISION = 'ADOPTED_MERGE'
export const START_RECOVERY_DECISION = 'START_RECOVERY'

export type JudgeInput = {
  repoRoot: string
  board: BoardState
  /** The mission's verified task packets; a merge whose task has none is not proven. */
  packets: readonly TaskPacket[]
  /** The mission's verification mode lets verify outputs beside edit targets (as on merge). */
  verifyOutputs?: boolean
}

export type RecoverInput = JudgeInput & {
  journal?: Journal
  now?: () => Date
  /** This process: a board owned by it has no other live owner. */
  pid?: number
}

export type RecoveryReport = {
  /** True when another live supervisor owns the board: nothing was changed. */
  deferred: boolean
  adopted: { taskId: string; commit: string }[]
  /** Repo-relative worktree paths removed (`.swarm/wt/<worker>`). */
  removedWorktrees: string[]
  /** Branches deleted (`swarm-wt/<id>/<worker>`). */
  removedBranches: string[]
  /** Repo-relative diffs saved from removed workers (worktree changes, or a branch's own commits). */
  partialDiffs: string[]
  /** The staging worktree put back at its HEAD, when it was dirty. */
  staging?: StagingRestore
  /** Journal intents settled, with their new state. */
  settled: { key: string; state: 'DONE' | 'FAILED' }[]
  /** Journal intents left open: git cannot tell whether their effect happened. */
  unresolved: string[]
  /** The board after recovery. */
  board: BoardState
}

/** Whether recovery changed anything (a report to show). */
export function recoveryChanged(report: RecoveryReport): boolean {
  return report.adopted.length + report.removedWorktrees.length + report.removedBranches.length + report.settled.length > 0 || report.staging !== undefined
}

/** One line for the person: everything recovery changed or left open; '' when nothing. */
export function recoverySummary(report: RecoveryReport): string {
  const parts = [
    ...report.adopted.map(item => `adopted the unrecorded merge of ${item.taskId} at ${item.commit.slice(0, 12)}`),
    ...removalSummary(report),
    ...report.settled.map(item => `settled ${item.key} as ${item.state}`),
    ...(report.unresolved.length > 0 ? [`left open: ${report.unresolved.join(', ')}`] : []),
  ]
  return parts.join('; ')
}

function removalSummary(report: Pick<RecoveryReport, 'removedWorktrees' | 'removedBranches' | 'partialDiffs' | 'staging'>): string[] {
  return [
    ...(report.removedWorktrees.length > 0 ? [`removed orphan worktree(s) ${report.removedWorktrees.join(', ')}`] : []),
    ...(report.removedBranches.length > 0 ? [`deleted orphan branch(es) ${report.removedBranches.join(', ')}`] : []),
    ...(report.partialDiffs.length > 0 ? [`their work is saved in ${report.partialDiffs.join(', ')}`] : []),
    ...(report.staging === undefined ? [] : [`put the staging worktree back at its HEAD (${report.staging.paths.length} path(s)${report.staging.patch === undefined ? '' : `, saved in ${report.staging.patch}`})`]),
  ]
}

/** Every `.swarm/wt/<worker>` directory and `swarm-wt/<id>/<worker>` branch; none when they cannot be listed. */
function orphanWorkers(repoRoot: string, missionId: string): string[] {
  const list = (read: () => string[]): string[] => {
    try {
      return read()
    } catch {
      return []
    }
  }
  return [...new Set([...list(() => listWorkerWorktreeIds(repoRoot)), ...list(() => listWorkerBranchIds(repoRoot, missionId))])].sort()
}

export type MergeJudgement = { merges: StagingMerge[]; adoptable: StagingMerge[] }

/**
 * Read-only: the supervisor merges on swarm/<id>, and the unrecorded ones git proves are their task's.
 * Throws STAGING_UNRECORDED_MERGE when any unrecorded merge is not proven; nothing is changed.
 */
export async function judgeStagingMerges(input: JudgeInput): Promise<MergeJudgement> {
  const { repoRoot, board } = input
  const missionId = board.mission.mission_id
  const merges = await stagingMerges(repoRoot, missionId, board.base_commit, board.completed_commits)
  const adoptable: StagingMerge[] = []
  const unproven: { merge: StagingMerge; why: string }[] = []
  const claimed = new Set<string>()
  for (const merge of merges.filter(item => !item.recorded)) {
    const packet = input.packets.find(item => item.task_id === merge.taskId)
    const progress = board.tasks[merge.taskId]
    let why: string | undefined
    if (packet === undefined || progress === undefined) why = 'it names no task of this mission'
    else if (progress.status === 'DONE') why = 'its task is already DONE'
    else if (claimed.has(merge.taskId)) why = 'its task has another unrecorded merge'
    else {
      const proof = await proveStagingMerge(repoRoot, missionId, board.base_commit, merge, packet, { verifyOutputs: input.verifyOutputs === true })
      if (!proof.ok) why = proof.why
    }
    claimed.add(merge.taskId)
    if (why === undefined) adoptable.push(merge)
    else unproven.push({ merge, why })
  }
  if (unproven.length > 0) {
    const found = unproven.map(item => `${item.merge.taskId || '?'} at ${item.merge.sha.slice(0, 12)}: ${item.why}`)
    throw new CswarmError(
      'STAGING_UNRECORDED_MERGE',
      `${board.staging_branch} holds merge(s) the board never recorded that cannot be proven to be their task's (${found.join('; ')}): a supervisor stopped between a merge and its board write; /swarm-reset and stage the mission again`,
    )
  }
  return { merges, adoptable }
}

/**
 * #228: the staging worktree of a finished (DONE) board, removed as the run's own release does
 * (`teardownStagingWorktree`, which keeps swarm/<id>). `board` is what the caller saw; it is read
 * again under the board lock (a concurrent run archives a board and writes its own under that lock),
 * and only the same mission, still DONE, with no other live owner, whose `_staging` has its own
 * `swarm/<id>` checked out, is released. Nothing else is touched and the board is not written.
 * Returns the repo-relative path removed, or undefined when there was nothing of this board's to remove.
 */
export async function releaseFinishedStaging(input: { repoRoot: string; board: BoardState }): Promise<string | undefined> {
  const { repoRoot } = input
  const missionId = input.board.mission.mission_id
  const path = stagingWorktreePath(repoRoot)
  if (input.board.status !== 'DONE' || !existsSync(path)) return undefined
  return withBoardLock(repoRoot, async () => {
    const board = readBoard(repoRoot)
    if (board.status !== 'DONE' || board.mission.mission_id !== missionId) return undefined
    if (board.supervisor_pid !== undefined && board.supervisor_pid !== process.pid && isSupervisorAlive(board)) return undefined
    if ((await checkedOutBranchOf(repoRoot, path)) !== `refs/heads/${stagingBranchName(missionId)}`) return undefined
    const { removedWorktree } = await teardownStagingWorktree(repoRoot, missionId)
    return removedWorktree ? relative(repoRoot, path) : undefined
  })
}

/** The branch git lists as checked out in the worktree at `path` (`refs/heads/...`); undefined for none or a detached one. */
async function checkedOutBranchOf(repoRoot: string, path: string): Promise<string | undefined> {
  const out = await git({ cwd: repoRoot, args: ['worktree', 'list', '--porcelain'] })
  if (out.status !== 0) return undefined
  const real = (at: string): string => (existsSync(at) ? realpathSync(at) : at)
  const want = real(path)
  for (const block of out.stdout.split('\n\n')) {
    const lines = block.split('\n')
    const at = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length)
    if (at !== undefined && real(at) === want) return lines.find(line => line.startsWith('branch '))?.slice('branch '.length)
  }
  return undefined
}

/** Reconciles git with the board (and the journal, when given); see the header. */
export async function recoverAtStart(input: RecoverInput): Promise<RecoveryReport> {
  const { repoRoot, board } = input
  const now = input.now ?? (() => new Date())
  const stamp = now().getTime()
  const missionId = board.mission.mission_id
  const report: RecoveryReport = { deferred: false, adopted: [], removedWorktrees: [], removedBranches: [], partialDiffs: [], settled: [], unresolved: [], board }
  const owner = board.supervisor_pid
  if (owner !== undefined && owner !== (input.pid ?? process.pid) && isSupervisorAlive(board)) {
    // A live supervisor may be between a merge and its board write right now: nothing is ours to judge.
    return { ...report, deferred: true, unresolved: (input.journal?.unresolved() ?? []).map(entry => entry.key) }
  }

  // 1. Merges: judged (read-only) before any change, so a refusal leaves everything as it was.
  const { merges, adoptable } = await judgeStagingMerges(input)

  // 2. The staging worktree: only what cswarm left there (a half-made merge, a probe's files), saved first.
  // A staging worktree that cannot be put back stays dirty: the run's setup stops on it (STAGING_WORKTREE_DIRTY).
  const patch = join(repoRoot, '.swarm', 'logs', `staging.${stamp}.discarded.diff`)
  const staging = await restoreDirtyStaging(repoRoot, missionId, patch).catch(() => undefined)
  if (staging?.restored === true) report.staging = { ...staging, ...(staging.patch === undefined ? {} : { patch: relative(repoRoot, staging.patch) }) }

  // 3. Orphan workers: every `.swarm/wt/<worker>` and `swarm-wt/<id>/<worker>`; the owner is dead.
  // Best effort, as the orphan abort's own cleanup: one that cannot be removed stays, and the run's
  // setup then stops on it (WORKER_WORKTREE_EXISTS) with its BLOCKED event, as before recovery.
  const byWorker = new Map(Object.values(board.tasks).map(task => [task.worker_id, task] as const))
  for (const workerId of orphanWorkers(repoRoot, missionId)) {
    // E4.2 (#40): an attempt-scoped worker `<task>.a<n>` names its task.
    const attemptOf = parseAttemptWorkerId(workerId)
    const taskId = byWorker.get(workerId)?.task_id ?? attemptOf?.taskId ?? workerId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
    try {
      const fork = workerForkPoint(repoRoot, missionId, workerId) ?? board.base_commit
      // A branch left without its worktree: its own commits are saved before `branch -D`.
      const branchDiff = existsSync(workerWorktreePath(repoRoot, workerId))
        ? undefined
        : await saveWorkerBranchDiff(repoRoot, missionId, workerId, fork, join(repoRoot, '.swarm', 'logs', `${taskId}.recovered.${stamp}.branch.diff`))
      // Saved under a name of its own: the fixed `<task>.partial.diff` a failed run already named (in its
      // BLOCKED event) is never touched, and a later abort cannot overwrite this one. With the task's
      // edit targets, as the run's own abort: a gitignored edit target's change is kept too.
      const editTargets = input.packets.find(packet => packet.worker_id === workerId || packet.task_id === attemptOf?.taskId)?.edit_targets
      const saved = join(repoRoot, '.swarm', 'logs', `${taskId}.recovered.${stamp}.partial.diff`)
      const cleanup = await abortAndCleanupWorker(repoRoot, missionId, taskId, workerId, fork, editTargets, saved)
      if (cleanup.removedWorktree) report.removedWorktrees.push(`.swarm/wt/${workerId}`)
      if (cleanup.deletedBranch) report.removedBranches.push(workerBranchName(missionId, workerId))
      if (branchDiff !== undefined) report.partialDiffs.push(relative(repoRoot, branchDiff))
      if (cleanup.partialDiff !== undefined) report.partialDiffs.push(relative(repoRoot, cleanup.partialDiff.diffPath))
    } catch {
      // Kept; see above.
    }
  }

  // 4. The board records each adopted merge as its board write would have, and what was removed.
  const removed = removalSummary(report)
  if (adoptable.length > 0 || removed.length > 0) {
    report.board = await updateBoard(
      repoRoot,
      draft => {
        for (const merge of adoptable) {
          const task = draft.tasks[merge.taskId]
          if (task === undefined || task.status === 'DONE' || draft.completed_commits.includes(merge.sha)) continue
          task.status = 'DONE'
          task.current_action = ''
          draft.completed_commits.push(merge.sha)
          draft.decisions.push({ at: now().toISOString(), by: 'supervisor', decision: `${ADOPTED_MERGE_DECISION} ${merge.taskId} at ${merge.sha.slice(0, 12)}: merged on ${draft.staging_branch} by a supervisor that stopped before its board write` })
          report.adopted.push({ taskId: merge.taskId, commit: merge.sha })
        }
        if (removed.length > 0) {
          const text = `${START_RECOVERY_DECISION}: ${removed.join('; ')}`
          draft.decisions.push({ at: now().toISOString(), by: 'supervisor', decision: text.length > 600 ? `${text.slice(0, 597)}...` : text })
        }
      },
      { now: now() },
    )
  }

  // 5. The journal's open intents, from what git now shows.
  if (input.journal !== undefined) settleJournal(input.journal, repoRoot, board, merges, report)
  return report
}

function settleJournal(journal: Journal, repoRoot: string, board: BoardState, merges: readonly StagingMerge[], report: RecoveryReport): void {
  const missionId = board.mission.mission_id
  const open = journal.unresolved()
  const settle = (key: string, outcome: Parameters<Journal['settle']>[1]): void => {
    const settled = journal.settle(key, outcome)
    if (settled !== undefined && settled.state !== 'INTENT') report.settled.push({ key, state: settled.state })
  }
  for (const entry of open) {
    const parts = parseJournalKey(entry.key)
    if (parts !== undefined && parts.step === MERGE_STEP) {
      // A merge carries no attempt: one already recorded by an earlier attempt's DONE is not this one's.
      const landed = merges.filter(merge => merge.taskId === parts.taskId).map(merge => merge.sha)
      const outcome = mergeAdoption(journal, entry, open, landed, board.staging_branch)
      if (outcome !== undefined) settle(entry.key, outcome)
      else report.unresolved.push(entry.key)
    } else if (parts !== undefined && (parts.step === WORKTREE_STEP || parts.step === WORKTREE_REMOVE_STEP)) {
      // Only once nothing of the worker is left: a worktree or branch recovery could not remove keeps it open.
      // The worker is the attempt's own `<task>.a<n>` (E4.2) and, for a plan-scoped run, the board's.
      const workers = [attemptIdOf(parts.taskId, parts.attempt), board.tasks[parts.taskId]?.worker_id].filter((id): id is string => id !== undefined)
      const branches = listWorkerBranchIds(repoRoot, missionId)
      const gone = workers.length > 0 && workers.every(id => !existsSync(workerWorktreePath(repoRoot, id)) && !branches.includes(id))
      const names = workers.join(', ')
      if (!gone) report.unresolved.push(entry.key)
      // A removal whose worker is gone happened; an opening whose worker is gone may run again.
      else if (parts.step === WORKTREE_REMOVE_STEP) settle(entry.key, { state: 'DONE', result: { removedWorktree: false, deletedBranch: false, recovered: true } })
      else settle(entry.key, { state: 'FAILED', error: new CswarmError('ACTIVITY_NOT_APPLIED', `${entry.key}: no worktree or branch of ${names} is left; it may run again`) })
    } else {
      report.unresolved.push(entry.key)
    }
  }
}

/** The attempt-scoped worker id of a journal key's task and attempt; undefined when it is not one. */
function attemptIdOf(taskId: string, attempt: number): string | undefined {
  try {
    return attemptWorkerId(taskId, attempt)
  } catch {
    return undefined
  }
}
