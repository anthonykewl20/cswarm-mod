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
//     createWorkerWorktree refuses an existing one. Each one's work is saved as a partial diff first;
//   - a dirty `.swarm/wt/_staging` (a half-made merge, a verify probe's leftovers) is put back at its
//     own HEAD, after its changes are saved to a patch under .swarm/logs/;
//   - with a journal, the open intents are settled from what git shows (journal.settle).
// Nothing outside `.swarm/wt/*`, `swarm-wt/<id>/*` and the staging worktree is touched; the user's
// branches and checkout never are. With a live owner nothing is adopted, restored or removed.
// Recovery is idempotent: a second run finds nothing to do and writes nothing.

import { join, relative } from 'node:path'

import type { BoardState, TaskPacket } from '../../shared/schemas'
import { isSupervisorAlive, updateBoard } from '../board-store'
import { CswarmError } from '../support'
import {
  abortAndCleanupWorker,
  listWorkerBranchIds,
  listWorkerWorktreeIds,
  partialDiffPath,
  proveStagingMerge,
  restoreDirtyStaging,
  stagingMerges,
  workerBranchName,
  workerForkPoint,
} from '../worktree-manager'
import type { StagingMerge, StagingRestore } from '../worktree-manager'
import { parseJournalKey } from './journal'
import type { Journal } from './journal'

/** The journal step of a worker's merge into swarm/<id>, and of opening its worktree. */
export const MERGE_STEP = 'merge'
export const WORKTREE_STEP = 'worktree'

/** The decision a board records for an adopted merge (not an error code: it never stops a run). */
export const ADOPTED_MERGE_DECISION = 'ADOPTED_MERGE'

export type RecoverInput = {
  repoRoot: string
  board: BoardState
  /** The mission's verified task packets; a merge whose task has none is not proven. */
  packets: readonly TaskPacket[]
  /** The mission's verification mode lets verify outputs beside edit targets (as on merge). */
  verifyOutputs?: boolean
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
  /** Repo-relative partial diffs saved from removed workers. */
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
    ...(report.removedWorktrees.length > 0 ? [`removed orphan worktree(s) ${report.removedWorktrees.join(', ')}`] : []),
    ...(report.removedBranches.length > 0 ? [`deleted orphan branch(es) ${report.removedBranches.join(', ')}`] : []),
    ...(report.partialDiffs.length > 0 ? [`their work is saved in ${report.partialDiffs.join(', ')}`] : []),
    ...(report.staging === undefined ? [] : [`put the staging worktree back at its HEAD (${report.staging.paths.length} path(s)${report.staging.patch === undefined ? '' : `, saved in ${report.staging.patch}`})`]),
    ...report.settled.map(item => `settled ${item.key} as ${item.state}`),
    ...(report.unresolved.length > 0 ? [`left open: ${report.unresolved.join(', ')}`] : []),
  ]
  return parts.join('; ')
}

type Unproven = { merge: StagingMerge; why: string }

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

/** Reconciles git with the board (and the journal, when given); see the header. */
export async function recoverAtStart(input: RecoverInput): Promise<RecoveryReport> {
  const { repoRoot, board } = input
  const now = input.now ?? (() => new Date())
  const missionId = board.mission.mission_id
  const report: RecoveryReport = { deferred: false, adopted: [], removedWorktrees: [], removedBranches: [], partialDiffs: [], settled: [], unresolved: [], board }
  const owner = board.supervisor_pid
  if (owner !== undefined && owner !== (input.pid ?? process.pid) && isSupervisorAlive(board)) {
    // A live supervisor may be between a merge and its board write right now: nothing is ours to judge.
    return { ...report, deferred: true, unresolved: (input.journal?.unresolved() ?? []).map(entry => entry.key) }
  }

  // 1. Merges: judged (read-only) before any change, so a refusal leaves everything as it was.
  const merges = await stagingMerges(repoRoot, missionId, board.base_commit, board.completed_commits)
  const adoptable: StagingMerge[] = []
  const unproven: Unproven[] = []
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

  // 2. The staging worktree: only what cswarm left there (a half-made merge, a probe's files), saved first.
  const patch = join(repoRoot, '.swarm', 'logs', `staging.${now().getTime()}.discarded.diff`)
  // A staging worktree that cannot be put back stays dirty: the run's setup stops on it (STAGING_WORKTREE_DIRTY).
  const staging = await restoreDirtyStaging(repoRoot, missionId, patch).catch(() => undefined)
  if (staging?.restored === true) report.staging = { ...staging, ...(staging.patch === undefined ? {} : { patch: relative(repoRoot, staging.patch) }) }

  // 3. Orphan workers: every `.swarm/wt/<worker>` and `swarm-wt/<id>/<worker>`; the owner is dead.
  // Best effort, as the orphan abort's own cleanup: one that cannot be removed stays, and the run's
  // setup then stops on it (WORKER_WORKTREE_EXISTS) with its BLOCKED event, as before recovery.
  const byWorker = new Map(Object.values(board.tasks).map(task => [task.worker_id, task] as const))
  for (const workerId of orphanWorkers(repoRoot, missionId)) {
    const taskId = byWorker.get(workerId)?.task_id ?? workerId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
    try {
      const fork = workerForkPoint(repoRoot, missionId, workerId) ?? board.base_commit
      const cleanup = await abortAndCleanupWorker(repoRoot, missionId, taskId, workerId, fork)
      if (cleanup.removedWorktree) report.removedWorktrees.push(`.swarm/wt/${workerId}`)
      if (cleanup.deletedBranch) report.removedBranches.push(workerBranchName(missionId, workerId))
      if (cleanup.partialDiff !== undefined) report.partialDiffs.push(relative(repoRoot, partialDiffPath(repoRoot, taskId)))
    } catch {
      // Kept; see above.
    }
  }

  // 4. The board records each adopted merge as its board write would have.
  if (adoptable.length > 0) {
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
      },
      { now: now() },
    )
  }

  // 5. The journal's open intents, from what git now shows.
  if (input.journal !== undefined) {
    const mergedBy = new Map(merges.map(merge => [merge.taskId, merge.sha] as const))
    for (const entry of input.journal.unresolved()) {
      const parts = parseJournalKey(entry.key)
      const step = parts?.step
      if (parts !== undefined && step === MERGE_STEP) {
        const sha = mergedBy.get(parts.taskId)
        const settled =
          sha === undefined
            ? input.journal.settle(entry.key, { state: 'FAILED', error: new CswarmError('ACTIVITY_NOT_APPLIED', `${entry.key}: ${board.staging_branch} holds no merge of ${parts.taskId}; it may run again`) })
            : input.journal.settle(entry.key, { state: 'DONE', result: { mergedCommit: sha } })
        if (settled !== undefined && settled.state !== 'INTENT') report.settled.push({ key: entry.key, state: settled.state })
      } else if (step === WORKTREE_STEP) {
        // Whatever the worktree step made was removed above with every orphan worker.
        const settled = input.journal.settle(entry.key, { state: 'FAILED', error: new CswarmError('ACTIVITY_NOT_APPLIED', `${entry.key}: its worktree was removed as an orphan; it may run again`) })
        if (settled !== undefined && settled.state !== 'INTENT') report.settled.push({ key: entry.key, state: settled.state })
      } else {
        report.unresolved.push(entry.key)
      }
    }
  }
  return report
}
