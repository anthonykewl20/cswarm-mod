// The one table of statuses (v0.2, #4): every status list, every "is it finished / running / a
// stop the person must act on" question and every legal status move lives here, for the legacy
// board, the UI phase, and the v0.2 milestone, batch, ticket and task. Other modules import these
// predicates instead of keeping their own lists (`npm run review:check` fails a literal list of
// statuses anywhere else).
//
// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
import type { BoardStatus, TaskProgressStatus } from './schemas'
import type { SwarmPhase } from '../types'
import { ERROR_CLASSES } from './errors'
import type { ErrorClass } from './errors'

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
// - NEEDS_USER -> APPROVED: #232, rerunFailed plans again from the PLAN_RECEIPT checkpoint when
//   initial planning wrote no plan in K attempts (PLAN_NEEDS_USER; the engine checks the reason).
// - DONE, ABORTED: final; NEEDS_USER otherwise. BLOCKED and NEEDS_USER never become ABORTED: aborting a run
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
  NEEDS_USER: ['APPROVED'],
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
  /**
   * Final for every status question (isTerminal, isResumable, canTransition). The one way out is not
   * a status move but a reason-gated one, outside this table: a task cancelled `CONE_OF <root>` is
   * requeued (REQUEUED, same reason) when its root is redriven (#181, `planTaskTransition`).
   */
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

/**
 * A terminal status a person's action can move on (re-run, redrive, answer): it has a way out.
 * #232: a NEEDS_USER board's one way out (APPROVED) is conditional on its reason (only a
 * PLAN_NEEDS_USER planning stop re-runs; the engine checks), so the status alone is not resumable.
 */
export function isResumable<D extends StatusDomain>(domain: D, status: StatusOf<D>): boolean {
  if (domain === 'board' && status === 'NEEDS_USER') return false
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

/** A v0.2 task that has not started (QUEUED, or READY and waiting for a slot): the scheduler may start it (#46). */
export function isTaskAwaitingStart(status: TaskStatus): boolean {
  return status === 'QUEUED' || status === 'READY'
}

/**
 * A v0.2 task that started and has not finished (RUNNING, GATED, IN_QUEUE, RETRYING,
 * REDECOMPOSING): its footprint is taken, so no overlapping task may start (#46, design §3.7).
 */
export function holdsTaskFootprint(status: TaskStatus): boolean {
  return isActive('task', status) && !isTaskAwaitingStart(status)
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

// ---------------------------------------------------------------------------------------------
// Task outcomes and the retry ladder (#39, design §3.8)
//
// A v0.2 task moves only by a typed outcome, and each outcome names the one status it moves the
// task to; TASK_TRANSITIONS above says from where. `planTaskTransition` and `applyTaskTransition`
// are the one fold of task moves: the executor's machine (supervisor/exec/task-machine.ts) plans a
// move before it appends its TASK_TRANSITION event, and the projection (supervisor/kernel/
// project.ts) applies the same move again on replay. A move the table refuses never reaches the log
// and never reaches a projected state: it throws INVARIANT.

/**
 * The retry ladder (design §3.8). `ladder_step` indexes this list: 0 is the first try, 1-4 the rungs
 * a failure takes. The step never goes down, except that a requeue (redrive, an answer) starts over.
 */
export const TASK_LADDER_STEPS = ['FIRST_TRY', 'RETRY_SAME_WORKTREE', 'RETRY_FRESH', 'REDECOMPOSE', 'QUARANTINE'] as const
export type TaskLadderStep = (typeof TASK_LADDER_STEPS)[number]

/** Each outcome and the status it moves a task to. */
const TASK_OUTCOME_TARGETS = {
  /** The planner admitted the task (a new task: no earlier state). */
  PLANNED: 'QUEUED',
  /** `/milestone redrive` or an answered question. */
  REQUEUED: 'QUEUED',
  DEPS_MERGED: 'READY',
  /** A retry rung's worker may start. */
  RETRY_READY: 'READY',
  /** A worker attempt started: the attempt count goes up by one. */
  STARTED: 'RUNNING',
  WORKER_FINISHED: 'GATED',
  GATES_PASSED: 'IN_QUEUE',
  MERGED: 'MERGED',
  /**
   * #52: the process running the attempt (or its merge) stopped and the attempt's effect did not land.
   * Not a failure: the ladder step and the attempt stay; RETRY_READY then STARTED runs attempt n+1,
   * so worker ids stay attempt-scoped and a restart never climbs the ladder.
   */
  INTERRUPTED: 'RETRYING',
  RETRY_SAME_WORKTREE: 'RETRYING',
  RETRY_FRESH: 'RETRYING',
  REDECOMPOSE: 'REDECOMPOSING',
  QUARANTINE: 'QUARANTINED',
  ASK_USER: 'NEEDS_USER',
  /** The re-decomposed parent ends once its children are planned. */
  SPLIT: 'CANCELLED',
  CANCEL: 'CANCELLED',
} as const satisfies Record<string, TaskStatus>

export type TaskOutcomeType = keyof typeof TASK_OUTCOME_TARGETS
export const TASK_OUTCOME_TYPES = Object.keys(TASK_OUTCOME_TARGETS) as TaskOutcomeType[]

/** Outcomes that may leave only some of the statuses the table allows into their target. */
const TASK_OUTCOME_SOURCES: { readonly [O in TaskOutcomeType]?: readonly TaskStatus[] } = {
  DEPS_MERGED: ['QUEUED'],
  RETRY_READY: ['RETRYING'],
  INTERRUPTED: ['RUNNING', 'GATED', 'IN_QUEUE'],
  SPLIT: ['REDECOMPOSING'],
}

/** A failure a ladder rung (or a question) answers: its class (shared/errors.ts), code and digest. */
export type TaskFailure = { class: ErrorClass; code: string; digest: string }
type TaskFailureOutcomeType = 'RETRY_SAME_WORKTREE' | 'RETRY_FRESH' | 'REDECOMPOSE' | 'QUARANTINE' | 'ASK_USER'

/**
 * The CANCEL reason of a cone member a failed root stopped (#49, supervisor/schedule/cones.ts):
 * `CONE_OF <root>`. Only a task cancelled with it may leave CANCELLED, by `REQUEUED` with the same
 * reason (#181).
 */
export const CONE_CANCEL_PREFIX = 'CONE_OF '
export const coneCancelReason = (root: string): string => `${CONE_CANCEL_PREFIX}${root}`

/**
 * A CANCELLED task its root's redrive requeues: cancelled `CONE_OF <root>` (by `reason`'s root when
 * given). Any other cancelled task (an operator's CANCEL, a SPLIT parent) is final.
 */
export function isConeRequeueable(state: Pick<TaskState, 'status' | 'cancel_reason'>, reason?: string): boolean {
  const cancelled = state.cancel_reason
  return state.status === 'CANCELLED' && cancelled !== undefined && cancelled.startsWith(CONE_CANCEL_PREFIX) && cancelled.length > CONE_CANCEL_PREFIX.length && (reason === undefined || reason === cancelled)
}

/** Why a task moved. Every move carries one; the fields each type needs are checked on plan and on replay. */
export type TaskOutcome =
  | { type: 'PLANNED' | 'DEPS_MERGED' | 'RETRY_READY' | 'WORKER_FINISHED' | 'GATES_PASSED' }
  | { type: 'STARTED'; worker_id: string }
  | { type: 'MERGED'; commit: string }
  | { type: TaskFailureOutcomeType; failure: TaskFailure }
  | { type: 'SPLIT'; children: string[] }
  | { type: 'CANCEL' | 'REQUEUED' | 'INTERRUPTED'; reason: string }

/** One task move, as a TASK_TRANSITION event's `data`. `from` is null only for PLANNED. */
export type TaskTransition = {
  task_id: string
  from: TaskStatus | null
  to: TaskStatus
  outcome: TaskOutcome
  /** The task's attempt and ladder step after the move. */
  attempt: number
  ladder_step: number
}

/** A task as the transitions leave it. */
export type TaskState = {
  task_id: string
  status: TaskStatus
  /** Worker attempts started (READY -> RUNNING); 0 before the first. Never reset, so attempt-scoped ids never repeat. */
  attempt: number
  /** Index into TASK_LADDER_STEPS, and its name. */
  ladder_step: number
  ladder: TaskLadderStep
  /** The outcome of the last move. */
  outcome: TaskOutcomeType
  /** The last failure a rung or a question answered; kept until the task is requeued. */
  failure?: TaskFailure
  /** The reason of the CANCEL that ended the task (CANCELLED by CANCEL only; not a SPLIT). */
  cancel_reason?: string
  /** Moves so far (PLANNED is the first). */
  transitions: number
}

/** A malformed outcome or transition record (a supervisor bug or a damaged log): not a status move. */
export class TaskOutcomeError extends Error {
  readonly code = 'INVALID_EVENT' as const
  constructor(message: string) {
    super(message)
    this.name = 'TaskOutcomeError'
  }
}

/** A failure that would move the task down the retry ladder. Same INVARIANT class as any illegal move. */
export class TaskLadderError extends StatusTransitionError {
  constructor(from: TaskLadderStep, to: TaskLadderStep) {
    super('task', from, to)
    this.message = `illegal task ladder move ${from} -> ${to}: the ladder only climbs until a requeue`
    this.name = 'TaskLadderError'
  }
}

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const OUTCOME_CODE = /^[A-Z][A-Z0-9_]{1,63}$/
const COMMIT = /^[0-9a-f]{7,64}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown, max = 2_000): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

function isOutcomeType(value: unknown): value is TaskOutcomeType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TASK_OUTCOME_TARGETS, value)
}

/** Why a value is not a well-formed TaskOutcome, or undefined when it is one. */
export function taskOutcomeProblem(value: unknown): string | undefined {
  if (!isPlainRecord(value)) return 'outcome: expected an object'
  const type = value.type
  if (!isOutcomeType(type)) return `outcome.type: ${JSON.stringify(type) ?? typeof type} is not a task outcome`
  switch (type) {
    case 'STARTED':
      return isText(value.worker_id, 200) ? undefined : 'outcome.worker_id: expected a non-empty string'
    case 'MERGED':
      return typeof value.commit === 'string' && COMMIT.test(value.commit) ? undefined : 'outcome.commit: expected a commit sha'
    case 'SPLIT':
      return Array.isArray(value.children) && value.children.length > 0 && value.children.every(child => typeof child === 'string' && TASK_ID.test(child))
        ? undefined
        : 'outcome.children: expected one or more task ids'
    case 'CANCEL':
    case 'REQUEUED':
    case 'INTERRUPTED':
      return isText(value.reason) ? undefined : 'outcome.reason: expected a non-empty string'
    case 'RETRY_SAME_WORKTREE':
    case 'RETRY_FRESH':
    case 'REDECOMPOSE':
    case 'QUARANTINE':
    case 'ASK_USER': {
      const failure = value.failure
      if (!isPlainRecord(failure)) return 'outcome.failure: expected { class, code, digest }'
      if (!(ERROR_CLASSES as readonly unknown[]).includes(failure.class)) return `outcome.failure.class: expected one of ${ERROR_CLASSES.join(' | ')}`
      if (!(typeof failure.code === 'string' && OUTCOME_CODE.test(failure.code))) return 'outcome.failure.code: expected a failure code (A-Z, digits, _)'
      return typeof failure.digest === 'string' ? undefined : 'outcome.failure.digest: expected a string'
    }
    default:
      return undefined
  }
}

/** The ladder rung a failure outcome takes, or undefined for an outcome that is not a rung. */
function rungOf(type: TaskOutcomeType): number | undefined {
  const step = (TASK_LADDER_STEPS as readonly string[]).indexOf(type)
  return step > 0 ? step : undefined
}

/**
 * The move `outcome` makes from `current` (undefined: a task with no state yet). Throws
 * TaskOutcomeError for a malformed outcome or task id, StatusTransitionError (INVARIANT) for a move
 * the table refuses (staying in place included) and TaskLadderError for a step down the ladder.
 */
export function planTaskTransition(current: TaskState | undefined, taskId: string, outcome: TaskOutcome): TaskTransition {
  if (!(typeof taskId === 'string' && TASK_ID.test(taskId))) throw new TaskOutcomeError(`${JSON.stringify(taskId)} is not a task id`)
  const problem = taskOutcomeProblem(outcome)
  if (problem !== undefined) throw new TaskOutcomeError(`task ${taskId}: ${problem}`)
  if (current !== undefined && current.task_id !== taskId) throw new TaskOutcomeError(`task ${taskId}: the state given is task ${current.task_id}'s`)
  const to: TaskStatus = TASK_OUTCOME_TARGETS[outcome.type]
  const from = current?.status ?? null
  if (from === null) {
    if (outcome.type !== 'PLANNED') throw new StatusTransitionError('task', 'none', to)
    return { task_id: taskId, from, to, outcome, attempt: 0, ladder_step: 0 }
  }
  const sources = TASK_OUTCOME_SOURCES[outcome.type]
  // #181: the one move out of CANCELLED. A cone member cancelled `CONE_OF <root>` is requeued by its
  // root's redrive, with the reason it was cancelled with; any other CANCELLED stays final.
  const coneRequeue = from === 'CANCELLED' && outcome.type === 'REQUEUED' && isConeRequeueable(current!, outcome.reason)
  if (coneRequeue) return { task_id: taskId, from, to, outcome, attempt: current!.attempt, ladder_step: 0 }
  if (outcome.type === 'PLANNED' || !nextStatuses('task', from).includes(to) || (sources !== undefined && !sources.includes(from))) {
    throw new StatusTransitionError('task', from, to)
  }
  let ladderStep = current!.ladder_step
  const rung = rungOf(outcome.type)
  if (rung !== undefined) {
    if (rung < ladderStep) throw new TaskLadderError(TASK_LADDER_STEPS[ladderStep] as TaskLadderStep, TASK_LADDER_STEPS[rung] as TaskLadderStep)
    ladderStep = rung
  }
  if (outcome.type === 'REQUEUED') ladderStep = 0
  const attempt = current!.attempt + (outcome.type === 'STARTED' ? 1 : 0)
  return { task_id: taskId, from, to, outcome, attempt, ladder_step: ladderStep }
}

/**
 * The state a recorded move leaves (`current` undefined: the task had none). The record is checked
 * as it was planned: its `from` must be the task's status, and its `to`, attempt and ladder step
 * those the plan gives. Throws as planTaskTransition does; a record that disagrees with the plan is
 * a TaskOutcomeError. Pure: neither argument is changed.
 */
export function applyTaskTransition(current: TaskState | undefined, record: unknown): TaskState {
  if (!isPlainRecord(record)) throw new TaskOutcomeError('task transition: expected an object')
  const taskId = record.task_id as string
  const from = current?.status ?? null
  if (record.from !== from) {
    if (record.from !== null && !isStatus('task', record.from)) throw new TaskOutcomeError(`task ${String(taskId)}: from ${JSON.stringify(record.from)} is not a task status`)
    throw new StatusTransitionError('task', String(record.from ?? 'none'), `${String(record.to)} (the task is ${from ?? 'none'})`)
  }
  const planned = planTaskTransition(current, taskId, record.outcome as TaskOutcome)
  if (record.to !== planned.to || record.attempt !== planned.attempt || record.ladder_step !== planned.ladder_step) {
    throw new TaskOutcomeError(`task ${taskId}: the record says ${String(record.to)}, attempt ${String(record.attempt)}, ladder step ${String(record.ladder_step)}; the move gives ${planned.to}, ${planned.attempt}, ${planned.ladder_step}`)
  }
  const outcome = planned.outcome
  const failure = 'failure' in outcome ? { ...outcome.failure } : outcome.type === 'REQUEUED' ? undefined : current?.failure
  const cancelReason = outcome.type === 'CANCEL' ? outcome.reason : undefined
  return {
    task_id: taskId,
    status: planned.to,
    attempt: planned.attempt,
    ladder_step: planned.ladder_step,
    ladder: TASK_LADDER_STEPS[planned.ladder_step] as TaskLadderStep,
    outcome: outcome.type,
    ...(failure === undefined ? {} : { failure: { ...failure } }),
    ...(cancelReason === undefined ? {} : { cancel_reason: cancelReason }),
    transitions: (current?.transitions ?? 0) + 1,
  }
}
