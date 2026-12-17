// v0.2 E2.5 (#13) · resume from any phase (design §3.2, §3.4, audit F12).
//
// `run --from-board`, `run --rerun-failed` and `resume` share one replay path: the engine opens the
// store (the board is rebuilt from the log, #10), claims it, reconciles git with it (#12), then asks
// this module where the run stands and goes on from there. There is no phase whitelist: a run killed
// while planning, coding, in its gates, in the merge queue, in review or in its final gates resumes.
// What a killed supervisor had in flight is re-run from its last recorded step:
//   - PLAN: no wave was planned: planning runs again;
//   - WAVES: between waves, or every wave merged: the next wave runs, or the final gates;
//   - WAVE: a wave stopped while its tasks were coding, in their gates or in the merge queue: the
//     merged tasks (DONE, or adopted by start-up recovery) are kept and the others queued again;
//   - MERGE: the wave was merging after its review passed: only its merge runs again;
//   - REVIEW: every task of the wave merged: its review resumes at the next cycle. A reviewer the
//     killed run had started counts as a cycle spent, so the resumed reviewer has its own ledger row
//     (ids never repeat) and the killed one's tokens stay accounted for.
// A wave stopped while a review fix task was in flight is not resumed yet (BOARD_NOT_RESUMABLE):
// that fix task's partial work has no checkpoint to resume from.
//
// Pure: reads a board value, never the disk.

import type { BoardState } from '../../shared/schemas'
import { isTerminal } from '../../shared/status'
import { CswarmError } from '../support'

/** The board decision that marks each resume of an interrupted run (not an error code). */
export const RESUME_DECISION = 'RESUME'

export type ResumePoint =
  | { kind: 'PLAN' }
  | { kind: 'WAVES' }
  | { kind: 'WAVE'; wave: number; requeue: string[] }
  | { kind: 'REVIEW'; wave: number; cycle: number }
  | { kind: 'MERGE'; wave: number; cycle: number }

/** Wave N's tasks are all merged (DONE): its coding is over, only its review (or merge) is left. */
export function waveTasksMerged(board: BoardState, wave: number): boolean {
  const entry = board.waves[wave - 1]
  return entry !== undefined && entry.task_ids.length > 0 && entry.task_ids.every(id => board.tasks[id]?.status === 'DONE')
}

/** #131: the review cycle a resumed wave starts at: after its last review and its last fix cycle (fix ids never repeat). */
export function reviewResumeCycle(board: BoardState, wave: number): number {
  const entry = board.waves[wave - 1]
  let last = entry?.review_cycles ?? 0
  for (const id of entry?.task_ids ?? []) {
    const match = /^fix-w(\d+)-c(\d+)-\d+$/.exec(id)
    if (match !== null && Number(match[1]) === wave) last = Math.max(last, Number(match[2]))
  }
  return last + 1
}

/**
 * A board a supervisor stopped owning while work was under way (killed): its status is still one
 * the engine moves and it is not just waiting between waves, or an agent of it never finished (a
 * wave re-plan or seam re-plan killed while the board read APPROVED or WAVE_ROLLOVER).
 */
export function isInterrupted(board: BoardState): boolean {
  if (board.status === 'RUNNING' || board.status === 'REVIEWING') return true
  if (board.agent_ledger.some(row => row.lifecycle_status === 'ACTIVE')) return true
  return board.status === 'APPROVED' && board.total_waves < 1
}

/**
 * Where a run on this board goes on. Throws BOARD_NOT_PLANNED or BOARD_NOT_RESUMABLE for a board
 * that cannot run: a finished or stopped one (a FAILED or rate-limited one is re-run instead), one
 * being aborted, or a wave with a review fix in flight.
 */
export function resumePointOf(board: BoardState): ResumePoint {
  const stopped = isTerminal('board', board.status)
  if (board.total_waves < 1) {
    if (stopped || board.status !== 'APPROVED') throw new CswarmError('BOARD_NOT_PLANNED', 'the board has no waves; plan it first (or run --mission)')
    return { kind: 'PLAN' }
  }
  if (stopped || board.status === 'ABORTING' || board.status === 'PROPOSED') {
    throw new CswarmError('BOARD_NOT_RESUMABLE', `the board is ${board.status} at wave ${board.wave_number}; a finished, stopped or aborting run is not resumed (a FAILED one is re-run)`)
  }
  const wave = board.wave_number
  const entry = board.waves[wave - 1]
  if (wave === 0 || entry === undefined || entry.phase === 'MERGED') return { kind: 'WAVES' }
  if (entry.phase === 'BLOCKED') throw new CswarmError('BOARD_NOT_RESUMABLE', `wave ${wave} is BLOCKED`)
  if (entry.phase === 'QUEUED' || entry.phase === 'CODING') {
    return { kind: 'WAVE', wave, requeue: entry.task_ids.filter(id => board.tasks[id]?.status !== 'DONE') }
  }
  // VERIFYING, REVIEWING, FIXING or MERGING: the wave's own tasks merged before its review began.
  if (!waveTasksMerged(board, wave)) {
    const open = entry.task_ids.filter(id => board.tasks[id]?.status !== 'DONE')
    throw new CswarmError('BOARD_NOT_RESUMABLE', `wave ${wave} stopped in ${entry.phase} with ${open.join(', ')} unmerged (a review fix in flight is not resumed yet)`)
  }
  if (entry.phase === 'MERGING' && entry.review_verdict === 'PASS') return { kind: 'MERGE', wave, cycle: Math.max(1, entry.review_cycles) }
  return { kind: 'REVIEW', wave, cycle: Math.max(reviewResumeCycle(board, wave), startedReviewCycle(board, wave) + 1) }
}

/** The last review cycle of wave N whose reviewer started (a ledger row `reviewer_id` or `reviewer_id-cN`), 0 for none. */
function startedReviewCycle(board: BoardState, wave: number): number {
  const reviewer = board.waves[wave - 1]?.reviewer_id
  if (reviewer === undefined || reviewer === '') return 0
  let last = 0
  for (const row of board.agent_ledger) {
    if (row.agent_run_id === reviewer) last = Math.max(last, 1)
    else if (row.agent_run_id.startsWith(`${reviewer}-c`)) {
      const cycle = Number(row.agent_run_id.slice(reviewer.length + 2))
      if (Number.isInteger(cycle)) last = Math.max(last, cycle)
    }
  }
  return last
}
