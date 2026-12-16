// The one table of statuses (v0.2, #4): every status list, every "is it finished / running / a
// stop the person must act on" question and every legal status move lives here, for the legacy
// board, the UI phase, and the v0.2 milestone, batch, ticket and task. Other modules import these
// predicates instead of keeping their own lists (`npm run review:check` fails a literal list of
// statuses anywhere else).
//
// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
import type { BoardStatus, TaskProgressStatus } from './schemas'
import type { SwarmPhase } from '../types'

// ---------------------------------------------------------------------------------------------
// Status sets

/** Legacy `.swarm/board.json` statuses (validated by `validateBoardState`). */
export const BOARD_STATUSES = [
  'PROPOSED',
  'APPROVED',
  'RUNNING',
  'REVIEWING',
  'WAVE_ROLLOVER',
  'BLOCKED',
  'NEEDS_USER',
  'ABORTING',
  'ABORTED',
  'DONE',
  'FAILED',
] as const satisfies readonly BoardStatus[]

/** The UI's swarm phase (`SwarmUiState.phase`). */
export const SWARM_PHASES = [
  'IDLE',
  'SCOUTING',
  'MISSION_PROPOSED',
  'STARTING',
  'RUNNING',
  'REVIEWING',
  'WAVE_ROLLOVER',
  'BLOCKED',
  'NEEDS_USER',
  'ABORTING',
  'ABORTED',
  'DONE',
  'ORPHAN_RECOVERY',
] as const satisfies readonly SwarmPhase[]

/** A legacy board task's progress (`TaskProgressRecord.status`). */
export const TASK_PROGRESS_STATUSES = [
  'QUEUED',
  'ACTIVE',
  'VERIFYING',
  'DONE',
  'FIXING',
  'SOFT_CAPPED',
  'HARD_CAPPED',
  'NEED_CONTEXT',
  'FAILED',
  'ABORTED',
] as const satisfies readonly TaskProgressStatus[]

/** v0.2 milestone (design §3.5). Provisional: the milestone epics may extend it, here only. */
export const MILESTONE_STATUSES = ['PROPOSED', 'APPROVED', 'RUNNING', 'PAUSED', 'NEEDS_USER', 'DONE', 'FAILED', 'ABORTED'] as const
/** v0.2 batch of 1-5 tickets (design §3.5). Provisional: the batcher epic may extend it, here only. */
export const BATCH_STATUSES = ['PENDING', 'PLANNING', 'AWAITING_APPROVAL', 'RUNNING', 'NEEDS_USER', 'DONE', 'CANCELLED'] as const
/** v0.2 ticket (design §3.1). */
export const TICKET_STATUSES = ['PENDING', 'READY', 'PLANNING', 'RUNNING', 'IN_QUEUE', 'DONE', 'QUARANTINED', 'NEEDS_USER', 'SKIPPED'] as const
/** v0.2 task (design §3.1). */
export const TASK_STATUSES = ['QUEUED', 'READY', 'RUNNING', 'GATED', 'IN_QUEUE', 'MERGED', 'RETRYING', 'REDECOMPOSING', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED'] as const

export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number]
export type BatchStatus = (typeof BATCH_STATUSES)[number]
export type TicketStatus = (typeof TICKET_STATUSES)[number]
export type TaskStatus = (typeof TASK_STATUSES)[number]

export type StatusDomain = 'board' | 'milestone' | 'batch' | 'ticket' | 'task'
export type StatusOf<D extends StatusDomain> = {
  board: BoardStatus
  milestone: MilestoneStatus
  batch: BatchStatus
  ticket: TicketStatus
  task: TaskStatus
}[D]

// ---------------------------------------------------------------------------------------------
// Transition tables
//
// `TRANSITIONS[domain][from]` lists every status `from` may move to. Writing the same status
// again is always legal (a write that changes other fields). Anything else is an INVARIANT.
//
// Legacy board, derived from the writers as of v0.1.18 (supervisor/swarm-engine.ts unless named):
// - PROPOSED -> APPROVED: plan-waves writes the planned board PROPOSED, then APPROVED.
// - APPROVED -> RUNNING: runWave starts wave 1. WAVE_ROLLOVER -> RUNNING: a later wave starts.
// - RUNNING -> REVIEWING: the wave's review. REVIEWING -> RUNNING: a fix cycle or its re-verify.
// - RUNNING | REVIEWING -> WAVE_ROLLOVER: a wave merged and more waves follow.
// - RUNNING | REVIEWING | WAVE_ROLLOVER -> DONE | NEEDS_USER: finish (NEEDS_USER: manual checks).
// - any active status -> ABORTING (requestAbort, live supervisor), ABORTED (requestAbort or
//   board-store archiveTerminalBoard on an orphan), FAILED | BLOCKED | NEEDS_USER (finishStopped;
//   APPROVED -> BLOCKED is also guardSetup's setup stop).
// - ABORTING -> ABORTED | FAILED | BLOCKED | NEEDS_USER: finishStopped may end an aborting run.
// - FAILED | BLOCKED -> APPROVED | WAVE_ROLLOVER: rerunFailed rewinds the stopped wave (FAILED, or
//   BLOCKED by a rate limit; the engine checks the reason).
// - DONE, NEEDS_USER, ABORTED: final. BLOCKED and NEEDS_USER never become ABORTED: aborting a run
//   that already stopped would erase its blocker, its question and its re-run eligibility
//   (audit F17). /swarm-reset archives them as they are.
//
// Milestone, batch, ticket and task tables are the v0.2 design's (§3.1, §3.5); later epics change
// them here, with this test table, not at their call sites.

type TransitionTable<D extends StatusDomain> = { readonly [S in StatusOf<D>]: readonly StatusOf<D>[] }

const BOARD_TRANSITIONS: TransitionTable<'board'> = {
  PROPOSED: ['APPROVED', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
  APPROVED: ['RUNNING', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
  RUNNING: ['REVIEWING', 'WAVE_ROLLOVER', 'DONE', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
  REVIEWING: ['RUNNING', 'WAVE_ROLLOVER', 'DONE', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
  WAVE_ROLLOVER: ['RUNNING', 'DONE', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
  ABORTING: ['ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
  FAILED: ['APPROVED', 'WAVE_ROLLOVER'],
  BLOCKED: ['APPROVED', 'WAVE_ROLLOVER'],
  NEEDS_USER: [],
  ABORTED: [],
  DONE: [],
}

const MILESTONE_TRANSITIONS: TransitionTable<'milestone'> = {
  PROPOSED: ['APPROVED', 'ABORTED'],
  APPROVED: ['RUNNING', 'ABORTED'],
  RUNNING: ['PAUSED', 'NEEDS_USER', 'DONE', 'FAILED', 'ABORTED'],
  /** A usage window: work resumes on its own. */
  PAUSED: ['RUNNING', 'ABORTED'],
  NEEDS_USER: ['RUNNING'],
  FAILED: ['RUNNING'],
  DONE: [],
  ABORTED: [],
}

const BATCH_TRANSITIONS: TransitionTable<'batch'> = {
  PENDING: ['PLANNING', 'CANCELLED'],
  PLANNING: ['AWAITING_APPROVAL', 'NEEDS_USER', 'CANCELLED'],
  AWAITING_APPROVAL: ['RUNNING', 'PLANNING', 'CANCELLED'],
  RUNNING: ['DONE', 'NEEDS_USER', 'CANCELLED'],
  NEEDS_USER: ['PLANNING', 'CANCELLED'],
  DONE: [],
  CANCELLED: [],
}

const TICKET_TRANSITIONS: TransitionTable<'ticket'> = {
  PENDING: ['READY', 'SKIPPED'],
  READY: ['PLANNING', 'SKIPPED'],
  PLANNING: ['RUNNING', 'READY', 'NEEDS_USER'],
  RUNNING: ['IN_QUEUE', 'READY', 'QUARANTINED', 'NEEDS_USER'],
  IN_QUEUE: ['DONE', 'RUNNING', 'QUARANTINED'],
  /** `/milestone redrive` and an answered question requeue the ticket. */
  QUARANTINED: ['READY'],
  NEEDS_USER: ['READY'],
  DONE: [],
  SKIPPED: [],
}

const TASK_TRANSITIONS: TransitionTable<'task'> = {
  QUEUED: ['READY', 'CANCELLED'],
  READY: ['RUNNING', 'CANCELLED'],
  RUNNING: ['GATED', 'RETRYING', 'REDECOMPOSING', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED'],
  GATED: ['IN_QUEUE', 'RETRYING', 'REDECOMPOSING', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED'],
  IN_QUEUE: ['MERGED', 'RETRYING', 'CANCELLED'],
  RETRYING: ['READY', 'QUARANTINED', 'CANCELLED'],
  /** The parent ends once its children are planned (CANCELLED), or the split fails. */
  REDECOMPOSING: ['CANCELLED', 'QUARANTINED', 'NEEDS_USER'],
  QUARANTINED: ['QUEUED'],
  NEEDS_USER: ['QUEUED'],
  MERGED: [],
  CANCELLED: [],
}

const TRANSITIONS: { readonly [D in StatusDomain]: TransitionTable<D> } = {
  board: BOARD_TRANSITIONS,
  milestone: MILESTONE_TRANSITIONS,
  batch: BATCH_TRANSITIONS,
  ticket: TICKET_TRANSITIONS,
  task: TASK_TRANSITIONS,
}

/** Every status of a domain, in table order. */
export function statusesOf<D extends StatusDomain>(domain: D): readonly StatusOf<D>[] {
  return Object.keys(TRANSITIONS[domain]) as StatusOf<D>[]
}

/** The statuses `from` may move to (not counting itself). */
export function nextStatuses<D extends StatusDomain>(domain: D, from: StatusOf<D>): readonly StatusOf<D>[] {
  return (TRANSITIONS[domain] as Record<string, readonly StatusOf<D>[] | undefined>)[from] ?? []
}

export function isStatus<D extends StatusDomain>(domain: D, value: unknown): value is StatusOf<D> {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TRANSITIONS[domain], value)
}

export function canTransition<D extends StatusDomain>(domain: D, from: StatusOf<D>, to: StatusOf<D>): boolean {
  if (!isStatus(domain, from) || !isStatus(domain, to)) return false
  return from === to || nextStatuses(domain, from).includes(to)
}

/** An illegal status move. Its code is the design's INVARIANT class (§3.3): it stops the run. */
export class StatusTransitionError extends Error {
  readonly code = 'INVARIANT' as const
  constructor(
    readonly domain: StatusDomain,
    readonly from: string,
    readonly to: string,
  ) {
    super(`illegal ${domain} status transition ${from} -> ${to}`)
    this.name = 'StatusTransitionError'
  }
}

/** Returns `to` when `from -> to` is in the table; throws StatusTransitionError (INVARIANT) otherwise. */
export function transition<D extends StatusDomain>(domain: D, from: StatusOf<D>, to: StatusOf<D>): StatusOf<D> {
  if (!canTransition(domain, from, to)) throw new StatusTransitionError(domain, String(from), String(to))
  return to
}

// ---------------------------------------------------------------------------------------------
// Predicates

/** The legacy board statuses that the engine no longer moves (below), each a finished mission run (one outcomes.jsonl mission row each). */
export const TERMINAL_BOARD_STATUSES = ['DONE', 'FAILED', 'BLOCKED', 'NEEDS_USER', 'ABORTED'] as const satisfies readonly BoardStatus[]

/**
 * Statuses the engine no longer moves on its own: the run (or item) ended, and only a person's
 * action (a re-run, a redrive, an answer, a reset) changes it. The rest are active.
 */
const TERMINAL: { readonly [D in StatusDomain]: ReadonlySet<StatusOf<D>> } = {
  board: new Set<BoardStatus>(TERMINAL_BOARD_STATUSES),
  milestone: new Set<MilestoneStatus>(['DONE', 'FAILED', 'NEEDS_USER', 'ABORTED']),
  batch: new Set<BatchStatus>(['DONE', 'NEEDS_USER', 'CANCELLED']),
  ticket: new Set<TicketStatus>(['DONE', 'QUARANTINED', 'NEEDS_USER', 'SKIPPED']),
  task: new Set<TaskStatus>(['MERGED', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED']),
}

export function isTerminal<D extends StatusDomain>(domain: D, status: StatusOf<D>): boolean {
  return (TERMINAL[domain] as ReadonlySet<string>).has(status)
}

/** Not terminal: a supervisor is (or should be) moving it. An active board with no live supervisor is an orphan. */
export function isActive<D extends StatusDomain>(domain: D, status: StatusOf<D>): boolean {
  return isStatus(domain, status) && !isTerminal(domain, status)
}

/** A terminal status a person's action can move on (re-run, redrive, answer): it has a way out. */
export function isResumable<D extends StatusDomain>(domain: D, status: StatusOf<D>): boolean {
  return isTerminal(domain, status) && nextStatuses(domain, status).length > 0
}

/** Terminal: the run's files may move into history before the next mission starts. */
export function isArchivable<D extends StatusDomain>(domain: D, status: StatusOf<D>): boolean {
  return isTerminal(domain, status)
}

/** The engine stopped to ask the person something. */
export function needsUser<D extends StatusDomain>(_domain: D, status: StatusOf<D>): boolean {
  return status === 'NEEDS_USER'
}

/** A board that ended without DONE and was not archived yet (FAILED, BLOCKED, NEEDS_USER, ABORTED). */
export function isStoppedBoard(status: BoardStatus): boolean {
  return isTerminal('board', status) && status !== 'DONE'
}

/**
 * A board that stopped on a blocker or a question for the person. /swarm-abort refuses it: the
 * board keeps its reason, and re-run eligibility, until /approve re-runs it or /swarm-reset
 * archives it.
 */
export function isHeldForUser(status: BoardStatus): status is 'BLOCKED' | 'NEEDS_USER' {
  return status === 'BLOCKED' || status === 'NEEDS_USER'
}

/** A board on which workers may still start or waves be re-planned (active and not aborting). */
export function acceptsWork(status: BoardStatus): boolean {
  return isActive('board', status) && status !== 'ABORTING'
}

/** A legacy board task that has not finished (still queued or under way). */
export function isUnfinishedTaskProgress(status: TaskProgressStatus): boolean {
  return status === 'QUEUED' || status === 'ACTIVE' || status === 'VERIFYING' || status === 'FIXING'
}

// ---------------------------------------------------------------------------------------------
// UI phases

/** Phases with something an abort can stop (or answer: a held run gets the reason it is refused). */
export function isAbortablePhase(phase: SwarmPhase): boolean {
  return phase !== 'IDLE' && phase !== 'ABORTING' && phase !== 'ABORTED' && phase !== 'DONE'
}

/** Phases in which a swarm is under way: no new proposal and no second dispatch. */
export function isRunActivePhase(phase: SwarmPhase): boolean {
  return phase === 'STARTING' || phase === 'RUNNING' || phase === 'REVIEWING' || phase === 'WAVE_ROLLOVER' || phase === 'ABORTING'
}

/** A stopped run on screen: blocked, aborted, a question, or an orphan to clean up. */
export function isStoppedPhase(phase: SwarmPhase): boolean {
  return phase === 'BLOCKED' || phase === 'ABORTED' || phase === 'NEEDS_USER' || phase === 'ORPHAN_RECOVERY'
}

/**
 * The board status a stopped run on screen is held at, or null when it is not held. A NEEDS_USER
 * phase always ended a NEEDS_USER board. A BLOCKED phase is held only when its event says the
 * board is BLOCKED or NEEDS_USER: one whose board FAILED or ABORTED, or a setup stop with no
 * board, is not.
 */
export function heldBoardOfPhase(phase: SwarmPhase, boardStatus: string | null | undefined): 'BLOCKED' | 'NEEDS_USER' | null {
  if (phase === 'NEEDS_USER') return 'NEEDS_USER'
  return phase === 'BLOCKED' && isStatus('board', boardStatus) && isHeldForUser(boardStatus) ? boardStatus : null
}

/** What /swarm-abort answers for a run held for the person (the CLI's ABORT_REFUSED says the same). */
export function heldAbortHint(status: 'BLOCKED' | 'NEEDS_USER', missionId?: string): string {
  const what = missionId === undefined ? 'this run' : `mission ${missionId}`
  const next =
    status === 'NEEDS_USER'
      ? 'answer its question in Main Chat, then /swarm-reset archives it'
      : '/approve re-runs it when it FAILED or hit a rate limit; /swarm-reset archives it'
  return `Not aborted: ${what} already stopped ${status}. Aborting would erase its reason and re-run eligibility; ${next}`
}
