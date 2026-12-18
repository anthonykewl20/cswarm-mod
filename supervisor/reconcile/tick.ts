// v0.2 E5.7 (#52) · the level-triggered reconciler (design §3.4, audit F12). One tick:
//   load the projection (the milestone log) and the git refs it needs, compute the actions that are
//   missing, start them through activities, and sleep until the next event or timer.
// The tick is idempotent and keeps no state outside the log: two ticks with no new event between
// them start nothing new and write nothing, and a restart is just the next tick of a new process.
//
// What a tick reconciles, in order, until nothing changes (a fixpoint):
//   1. adopt: an activity intent the log leaves open with no effect running here (a dead process's)
//      is settled. A merge is settled as start-up recovery settles it (kernel/recover.ts
//      `mergeAdoption` over `git.mergeCommitsOf`; with no git port it is left stuck); a question was asked, so it is DONE
//      `{ adopted: true }` and never asked again; a plan or run is FAILED ACTIVITY_NOT_APPLIED;
//   2. results: a finished run or merge has its recorded outcomes applied to the task machine. A
//      failure is routed by the class the journal recorded (design §3.3: a failure costs one task's retry, not the run):
//      ACTIVITY_NOT_APPLIED is a restart, not a failure (INTERRUPTED: the ladder step is kept and
//      the task runs again as a new attempt; a merge or plan runs its key again); USAGE_WINDOW
//      pauses the milestone (runtime/pause.ts) and runs again once the pause ends, without a climb;
//      TRANSIENT (runActivity's own retries are spent) and TASK_FAULT climb the ladder (RETRY_FRESH,
//      then QUARANTINE); PREREQUISITE and SYSTEMIC ask the person (a run: ASK_USER; a merge: the
//      task stays IN_QUEUE, the queue holds and the question is asked once under `ask-merge`; once
//      it is answered the merge runs its key again, once);
//      INVARIANT quarantines the task and fails the milestone. Retries and backoff inside one
//      activity are runActivity's (runtime/activity.ts), never the reconciler's;
//   3. control: the milestone starts (APPROVED -> RUNNING) and pauses or resumes with the usage
//      window (PAUSED_UNTIL, runtime/pause.ts); unbatched READY tickets are batched (milestone/
//      batcher.ts over milestone/hints.ts `ledgerHints`); planned batches become tasks (PLANNED);
//      a QUARANTINED or NEEDS_USER task stops its failure cone (schedule/cones.ts); tasks whose
//      dependencies merged become READY, due retries READY again; tickets follow their tasks;
//   4. launch: unplanned batches are planned (below), ready tasks start within the slot window
//      (schedule/slots.ts `fillSlots`, ranked by schedule/priority.ts with `trackReadySince`, over the
//      DAG ready-set of schedule/dag.ts and schedule/footprint.ts keys, parked cones held back), the
//      merge queue's head merges (one at a time), and pending questions are asked.
//
// Planning (#233, design §3.6): the batches ready to plan in one round go through the planner's
// `planBatches` (planner/activity.ts), each batch one `runPlannerActivity` under its `plan` key, so a
// refused or exhausted attempt is retried with its reasons, up to K. The planner's end is recorded on
// that key and routed by class like any failure: PLANNED is DONE with the tasks; NEEDS_USER is FAILED
// PLAN_NEEDS_USER (PREREQUISITE) with the reasons, so its tickets go NEEDS_USER with them and the
// question is asked once under `ask-plan`, while the other batches plan and run; PAUSED is FAILED
// USAGE_WINDOW (the milestone pauses, the batches after it are left unstarted, and all plan again
// once the pause ends); INVARIANT fails the milestone; the caller's cancel is a restart.
// Each attempt is journaled under `task:<batch>:attempt:<n>:plan-try`, so the attempt count and the
// reasons survive a restart (a process that dies mid-attempt spends that attempt). The NEEDS_USER
// record keeps the newest reasons first and the last attempt's own class as `cause_class`.
// Planning is serial across one launch: batches made ready in the same tick queue behind each other
// (each up to K attempts × the attempt deadline), and their tickets show PLANNING while they wait.
// Planning never blocks running: tasks of planned batches start meanwhile.
//
// Activities are ports (`ReconcileActivities`): the executor (#41), the merge queue (E6) and the
// planner (#64) plug in there. Every one runs journaled (kernel/journal.ts) under
// `task:<id>:attempt:<n>:<step>` (`journalKey`; a batch plans under its batch id), and returns what
// happened; it never writes task or milestone events itself: the reconciler is the log's only writer
// of those. A run result is a list of task outcomes, checked against the task table before it is
// recorded, so a recorded result always applies; a merge result is `{ mergedCommit }`, the shape
// start-up recovery records. What runs in this process (an in-flight map of promises and slot
// signals) is execution, not state: on a restart it is gone, and step 1 settles it. A key whose
// effect ended with nothing recorded (the journal could not write its outcome) is stuck: it is
// reported and never adopted or launched again by this process.
//
// Re-decomposition (#253, design §3.8 rung 3, audit F22): with a `redecompose` port, a run failure past
// RETRY_FRESH (or a MUST_SPLIT failure, which no fresh retry can shrink) takes rung 3, REDECOMPOSE,
// instead of quarantine. The task's split runs as one activity under `task:<id>:attempt:<n>:redecompose`:
// planner/redecompose.ts asks the port's planner to split that task only, measures each child at the
// port's head, and fingerprints every attempt into the log (a repeat is a MUST_SPLIT loop). A split is
// recorded with `recordRedecomposition` (the parent ends SPLIT, its children are planned in its batch
// and its dependents wait on them); a loop or K attempts that do not split park that task NEEDS_USER
// (its cone waits, the rest runs). A split that fails is routed by class; TASK_FAULT takes rung 4.
// Without the port, rung 3 is skipped as before.
//
// Policy (#76, milestone/policy.ts): the milestone's policy is folded from the log like the rest.
// `approval` per-batch (or per-epic) leaves a planned batch's tasks unplanned in the task table until a
// BATCH_APPROVED event names the batch (or its epic); the question is asked once under `ask-approve`,
// and the other batches go on meanwhile. A batch whose tasks already started is never held back. A
// `token_budget` the milestone has spent, or a `deadline` that has passed, holds it: NEEDS_USER, one
// question under `ask-policy` (one per hold), nothing new starts (what runs finishes, and finished
// work in the merge queue still merges). Raising the
// budget or moving the deadline (a MILESTONE_POLICY event) releases the hold at the next tick. Tokens
// spent are the `tokens` the run and planning-attempt results record (a failed attempt records none).
// `failure_scope` and `max_slots` are the policy's unless the caller passes its own (`failureScope`,
// `maxSlots`). `tolerated_failure_pct` is not enforced here yet.
//
// Derived from the log on every tick, never stored: the slot window (+1 per MERGED, halved per
// failure outcome or PAUSED_UNTIL), the priority clock (the number of start decisions so far) and
// each task's `ready_since` on it (when it last became eligible: entered QUEUED/READY or its last
// dependency merged), the merge queue's order (the seq a task entered IN_QUEUE), the batch ids in
// use and the pause in force.

import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { classify, classifyCode, ERROR_CLASSES, ErrorClass } from '../../shared/errors'
import type { ErrorClassification } from '../../shared/errors'
import type { CswarmEvent } from '../../shared/events'
import { SAFE_TASK_ID } from '../../shared/schemas'
import { applyTaskTransition, isTaskAwaitingStart, nextStatuses, planTaskTransition, taskOutcomeProblem } from '../../shared/status'
import type { MilestoneStatus, TaskFailure, TaskOutcome, TaskState, TaskStatus, TicketStatus } from '../../shared/status'
import { openTaskMachine } from '../exec/task-machine'
import { journalKey, openJournal, parseJournalKey } from '../kernel/journal'
import type { JournalEntry } from '../kernel/journal'
import { openEventLog, readEventLog, WRITER_LOCK_FILE } from '../kernel/log'
import type { EventLog } from '../kernel/log'
import { TASK_TRANSITION_KIND, TICKET_BATCHED_KIND } from '../kernel/project'
import { mergeAdoption, mergedCommitOf } from '../kernel/recover'
import type { MergeRecord } from '../kernel/recover'
import { planBatches } from '../milestone/batcher'
import { ledgerHints } from '../milestone/hints'
import { loadMilestone, openMilestoneModel } from '../milestone/model'
import type { TicketRecord } from '../milestone/model'
import { planBatches as planEachBatch, PLANNER_MAX_ATTEMPTS, PLANNER_REASON_MAX_CHARS, PLANNER_REASONS_MAX, runPlannerActivity } from '../planner/activity'
import type { PlannerResult } from '../planner/activity'
import { acceptanceRefIssues, batchCoverageIssues, tasksForTicket } from '../planner/coverage'
import type { CoverageIssue } from '../planner/coverage'
import type { NormalizeMeasure } from '../planner/normalize'
import { recordRedecomposition, redecompose } from '../planner/redecompose'
import type { RedecomposeResult, SplitContext } from '../planner/redecompose'
import { systemClock } from '../runtime/activity'
import type { ActivityClock, RetryPolicy } from '../runtime/activity'
import { openPauseGate, PAUSE_EVENT_KIND, pauseStateOf } from '../runtime/pause'
import type { PauseState } from '../runtime/pause'
import { approvalsOf, applyPolicyEvent, approvalSubject, AWAITING_APPROVAL_CODE, DEFAULT_POLICY, HOLD_EVENT_KIND, policyHold, recordHold } from '../milestone/policy'
import type { MilestonePolicy } from '../milestone/policy'
import { parkedTasks, planFailureCone } from '../schedule/cones'
import type { FailureScope } from '../schedule/cones'
import { buildDag, eligibleSet, readySet } from '../schedule/dag'
import type { ReadyProjection, TaskDag } from '../schedule/dag'
import { footprintKeys } from '../schedule/footprint'
import type { FootprintLedgerRow } from '../schedule/footprint'
import { rankReady, trackReadySince } from '../schedule/priority'
import type { PriorityInput, TaskPriority } from '../schedule/priority'
import { fillSlots, SlotWindow } from '../schedule/slots'
import { CswarmError, messageOf } from '../support'
import { attemptWorkerId } from '../worktree-manager'

/** Journal steps the reconciler owns; any other open intent (a worker's worktree, a git step) is left to its owner. */
export const RECONCILE_STEPS = {
  plan: 'plan',
  planTry: 'plan-try',
  run: 'run',
  merge: 'merge',
  ask: 'ask',
  askPlan: 'ask-plan',
  askMerge: 'ask-merge',
  askApprove: 'ask-approve',
  askPolicy: 'ask-policy',
  redecompose: 'redecompose',
} as const

const ASK_STEPS: ReadonlySet<string> = new Set([RECONCILE_STEPS.ask, RECONCILE_STEPS.askPlan, RECONCILE_STEPS.askMerge, RECONCILE_STEPS.askApprove, RECONCILE_STEPS.askPolicy])

/** The journal subject a milestone-wide question (a policy hold) is asked under. */
const MILESTONE_SUBJECT = 'milestone'

/** A recorded token count: a non-negative safe integer. */
const isTokens = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** Fixpoint guard: a tick that keeps changing past this many rounds is a reconciler bug. */
const MAX_ROUNDS = 1_000

const DIGEST_MAX = 500

/** A PLAN_NEEDS_USER message's size: under the journal's recorded-message cap, so nothing is clipped there. */
const PLAN_MESSAGE_MAX = 1_900

function clipReason(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= PLANNER_REASON_MAX_CHARS ? line : `${line.slice(0, PLANNER_REASON_MAX_CHARS - 1)}…`
}

/**
 * A batch's NEEDS_USER message: its reasons newest first, as many as fit PLAN_MESSAGE_MAX (the oldest
 * are dropped), so the ticket, the journal record and the question's digest (its head) all keep the newest.
 */
function needsUserMessage(batch: string, attempts: number, reasons: readonly string[]): string {
  const head = `batch ${batch} did not plan in ${attempts} attempt(s), newest reason first: `
  const kept: string[] = []
  let size = head.length
  for (const reason of [...reasons].reverse()) {
    if (kept.length > 0 && size + 3 + reason.length > PLAN_MESSAGE_MAX) break
    kept.push(reason)
    size += 3 + reason.length
  }
  return `${head}${kept.join(' | ')}`
}

/** A task as the planner returns it. `deps` are task ids of this or an earlier planned batch. */
export type PlannedTask = {
  task_id: string
  deps?: string[]
  edit_targets: string[]
  read_only_refs?: string[]
  exclusive_resources?: string[]
  generated_files?: string[]
  /** The ticket it implements; only in a one-ticket batch may a task name none (#66: planner/coverage.ts). */
  ticket?: number
  /** #66: the 1-based acceptance items of its ticket that its check proves; every item needs one task. */
  acceptance?: number[]
  /** Today's architectural risk score (priority tie-break). */
  risk?: number
}

/** A batch plan; `tokens` is what the attempt spent (the milestone's token budget counts it). */
export type BatchPlanResult = { tasks: PlannedTask[]; tokens?: number }

/** A run result: the task outcomes, in order, that take the task out of RUNNING and GATED; `tokens` as above. */
export type TaskResult = { outcomes: TaskOutcome[]; tokens?: number }

export type ReconcileContext = { signal: AbortSignal }

export type ReconcileActivities = {
  /**
   * Plans a batch into tasks (the planner, #64): one planning attempt (1-based `attempt`), told why
   * the earlier attempts did not plan. A throw or a plan `checkPlan` refuses is an attempt that did not plan.
   */
  // `resumes` and `admitted` (the TURNS/TOKENS checkpoint resume) are wired when the real planner is plugged in (#232/#64 follow-up).
  planBatch(input: { batch: string; tickets: TicketRecord[]; attempt: number; reasons: readonly string[] }, ctx: ReconcileContext): Promise<BatchPlanResult>
  /** Runs one worker attempt and its gates (the executor, #41); `ctx.signal` is the task's slot signal. */
  runTask(input: { task_id: string; batch: string; attempt: number; worker_id: string }, ctx: ReconcileContext): Promise<TaskResult>
  /** Merges the merge queue's head (E6); a merge it cannot land throws, classed (shared/errors.ts). */
  mergeHead(input: { task_id: string; attempt: number }, ctx: ReconcileContext): Promise<MergeRecord>
  /**
   * Asks the person a pending question: a task, a held merge, a batch plan that needs them, a planned
   * batch waiting for approval (`subject` batch:<id> or epic:<n>), or a policy hold on the milestone.
   */
  ask(input: { subject: string; kind: 'task' | 'merge' | 'batch' | 'approval' | 'milestone'; attempt: number; failure?: TaskFailure }, ctx: ReconcileContext): Promise<unknown>
  /** Rung 3 (#253): the planner's split of one task. Without it a failure past RETRY_FRESH is quarantined. */
  redecompose?: ReconcileRedecompose
}

/** The ladder's rung 3 port (#253): planner/redecompose.ts's planner and measure, and the head children are measured at. */
export type ReconcileRedecompose = {
  /** One split attempt: the children the planner proposes for `ctx.task` (drafts; deps are inherited). */
  propose(ctx: SplitContext & { batch: string }): Promise<readonly Record<string, unknown>[]>
  /** The deterministic measure_task (never a model turn). */
  measure: NormalizeMeasure
  /** The commit each child is measured at (the staging head). */
  head(): string
}

/** The git refs a tick reads: the merge commits the staging branch holds for a task, any attempt. */
export type ReconcileGit = { mergeCommitsOf(taskId: string): readonly string[] }

export type ReconcilerOptions = {
  /** The milestone log, opened by the caller (its single writer). */
  log: EventLog
  activities: ReconcileActivities
  /** Without it an open merge intent cannot be adopted: it is left stuck, never merged again blind. */
  git?: ReconcileGit
  /** verify/ledger.tsv rows for the footprints (default none). */
  ledgerRows?: readonly FootprintLedgerRow[]
  /** The slot window's cap; overrides the milestone policy's max_slots (default 3). */
  maxSlots?: number
  /** Overrides the milestone policy's failure_scope (default cone). */
  failureScope?: FailureScope
  /** Priority's aging threshold (schedule/priority.ts default). */
  maxWait?: number
  clock?: ActivityClock
  /** Settle open intents a dead process left (default true); a dry run over a copy leaves them. */
  adopt?: boolean
  /**
   * The planner activity's knobs (planner/activity.ts defaults). Its clock times each attempt's
   * deadline and backoff, and defaults to the system clock, not `clock`.
   */
  planner?: { maxAttempts?: number; retry?: RetryPolicy; timeoutMs?: number; clock?: ActivityClock }
}

export type TickReport = {
  /** The journal keys this tick started. */
  started: string[]
  /** Events this tick wrote. */
  appended: number
  milestone: MilestoneStatus | null
  paused: boolean
  /** Epoch ms of the next timer (the pause's end), when one is set. */
  wake_at?: number
  in_flight: string[]
  /** Keys whose effect ended with nothing recorded: never adopted or launched again here. */
  stuck: string[]
  /** Question keys whose ask activity failed for good (not a restart or a usage pause): nobody was asked. */
  asks_failed: string[]
  window: number
}

export type RunReport = { ticks: number; aborted: boolean; last: TickReport }

export type Reconciler = {
  tick(): TickReport
  /** Ticks, then sleeps until an activity settles or the timer fires, until nothing is left to wait for or `signal` aborts. */
  run(signal?: AbortSignal): Promise<RunReport>
  inFlight(): string[]
  /** Each eligible task's rank as the scheduler orders it now (the admission walk's order; the first ready, unreserved task starts next); writes nothing. */
  ranked(): ReadyRank[]
}

/** A task the scheduler ranks (`rankReady`) and whether it may start now (no footprint held by a started task). */
export type ReadyRank = TaskPriority & { ready: boolean }

/** `status --milestone`: the milestone's status and its ranked ready set. */
export type MilestoneRankReport = { milestone: MilestoneStatus | null; ready: ReadyRank[] }

/** `split_of`: a child of a re-decomposed task (#253), planned by recordRedecomposition, not by its batch's plan. */
type Planned = PlannedTask & { batch: string; split_of?: string }

/** A split as its `redecompose` activity records it (DONE): the children as planned tasks and the rewired dependents. */
type RecordedSplit =
  | { status: 'SPLIT'; attempts: number; parent: string; children: PlannedTask[]; rewired: { task_id: string; deps: string[] }[] }
  | { status: 'NEEDS_USER'; attempts: number; code: 'MUST_SPLIT_LOOP' | 'PLAN_NEEDS_USER'; reasons: string[]; failure: TaskFailure }

const listOf = (value: unknown): string[] | undefined => (isStrings(value) ? [...value] : undefined)

/** A planned task as planner/redecompose.ts reads a plan (`depends_on`, not `deps`). */
function splitRecordOf(task: Planned): Record<string, unknown> {
  const { batch: _batch, split_of: _of, deps, ...rest } = task
  return { ...rest, depends_on: deps ?? [] }
}

/** A child of an admitted split, back as a planned task. Its ticket is never the draft's: the fold gives it the parent's. */
function plannedOfSplit(task: Record<string, unknown>): PlannedTask {
  const out: PlannedTask = { task_id: String(task.task_id), deps: listOf(task.depends_on) ?? [], edit_targets: listOf(task.edit_targets) ?? [] }
  for (const field of ['read_only_refs', 'exclusive_resources', 'generated_files'] as const) {
    const list = listOf(task[field])
    if (list !== undefined) out[field] = list
  }
  if (typeof task.risk === 'number' && Number.isFinite(task.risk)) out.risk = task.risk
  // #66: a child keeps the acceptance items its check proves (its ticket is the parent's, set by the fold).
  if (Array.isArray(task.acceptance) && task.acceptance.every(item => Number.isSafeInteger(item) && (item as number) > 0)) out.acceptance = [...(task.acceptance as number[])]
  return out
}

/** A decided split, as its activity records it. */
function recordOfSplit(result: Extract<RedecomposeResult, { status: 'SPLIT' | 'NEEDS_USER' }>): RecordedSplit {
  if (result.status === 'NEEDS_USER') return { status: 'NEEDS_USER', attempts: result.attempts, code: result.code, reasons: result.reasons, failure: result.failure }
  const rewired = new Set(result.plan.rewired)
  return {
    status: 'SPLIT',
    attempts: result.attempts,
    parent: result.plan.parent,
    children: result.plan.children.map(plannedOfSplit),
    rewired: result.plan.tasks.filter(task => rewired.has(String(task.task_id))).map(task => ({ task_id: String(task.task_id), deps: listOf(task.depends_on) ?? [] })),
  }
}

/** A recorded split, back as the result recordRedecomposition takes (it reads the children's ids, or the failure). */
function resultOfRecord(record: RecordedSplit): Extract<RedecomposeResult, { status: 'SPLIT' | 'NEEDS_USER' }> {
  if (record.status === 'NEEDS_USER') return { ...record, fingerprints: [] }
  const children = record.children.map(child => ({ ...child, depends_on: child.deps ?? [] }))
  return { status: 'SPLIT', attempts: record.attempts, fingerprints: [], plan: { parent: record.parent, superseded: { task_id: record.parent, superseded_by: children.map(child => child.task_id) }, children, tasks: [], rewired: record.rewired.map(item => item.task_id) } }
}

function isRecordedSplit(value: unknown): value is RecordedSplit {
  if (!isRecord(value)) return false
  if (value.status === 'SPLIT') return typeof value.parent === 'string' && Array.isArray(value.children) && Array.isArray(value.rewired)
  return value.status === 'NEEDS_USER' && isRecord(value.failure)
}
type Flight = { promise: Promise<void>; controller?: AbortController }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function interrupted(key: string): CswarmError {
  return new CswarmError('ACTIVITY_NOT_APPLIED', `${key} was left open by a process that stopped; its effect did not land, so it runs again`)
}

/** A planning attempt a stopped process left open: unlike other activities it never runs again. */
function triedAndStopped(key: string, attempt: number): CswarmError {
  return new CswarmError('ACTIVITY_NOT_APPLIED', `${key}: attempt ${attempt} was interrupted by a stop and counts as spent`)
}

/** What a failure asks of the reconciler (design §3.3), by its code and class. */
type Route = 'interrupted' | 'pause' | 'climb' | 'ask' | 'invariant'

function routeOf(failure: TaskFailure): Route {
  if (failure.code === 'ACTIVITY_NOT_APPLIED') return 'interrupted'
  switch (failure.class) {
    case ErrorClass.USAGE_WINDOW:
      return 'pause'
    case ErrorClass.PREREQUISITE:
    case ErrorClass.SYSTEMIC:
      return 'ask'
    case ErrorClass.INVARIANT:
      return 'invariant'
    default:
      return 'climb'
  }
}

/** A plan result checked against the tasks already planned: ids new and safe, paths strings, the joint graph acyclic. */
function checkPlan(batch: string, value: unknown, planned: ReadonlyMap<string, Planned>, tickets: readonly TicketRecord[]): BatchPlanResult {
  const fail = (why: string): never => {
    throw new CswarmError('INVALID_BATCH_PLAN', `batch ${batch}: ${why}`)
  }
  if (!isRecord(value) || !Array.isArray(value.tasks) || value.tasks.length === 0) return fail('expected { tasks: [...] } with one task or more')
  const tasks: PlannedTask[] = []
  for (const raw of value.tasks as unknown[]) {
    if (!isRecord(raw) || typeof raw.task_id !== 'string' || !SAFE_TASK_ID.test(raw.task_id)) return fail(`task ${JSON.stringify(isRecord(raw) ? raw.task_id : raw)} has no safe task id`)
    if (planned.has(raw.task_id)) return fail(`task ${raw.task_id} is already planned`)
    if (!isStrings(raw.edit_targets)) return fail(`task ${raw.task_id}: edit_targets must be paths`)
    for (const field of ['deps', 'read_only_refs', 'exclusive_resources', 'generated_files'] as const) {
      if (raw[field] !== undefined && !isStrings(raw[field])) return fail(`task ${raw.task_id}: ${field} must be strings`)
    }
    if (raw.ticket !== undefined && !Number.isSafeInteger(raw.ticket)) return fail(`task ${raw.task_id}: ticket must be a ticket number`)
    if (raw.risk !== undefined && !(typeof raw.risk === 'number' && Number.isFinite(raw.risk))) return fail(`task ${raw.task_id}: risk must be a finite number`)
    if (raw.acceptance !== undefined && !(Array.isArray(raw.acceptance) && raw.acceptance.every(item => Number.isSafeInteger(item) && (item as number) > 0))) return fail(`task ${raw.task_id}: acceptance must be 1-based acceptance item numbers`)
    tasks.push(raw as unknown as PlannedTask)
  }
  if (value.tokens !== undefined && !isTokens(value.tokens)) return fail('tokens must be a non-negative integer')
  try {
    buildDag([...planned.values(), ...tasks].map(task => ({ task_id: task.task_id, deps: task.deps ?? [], footprint: [] })))
  } catch (error) {
    return fail(messageOf(error))
  }
  // #66: acceptance numbers must name items of a ticket of this batch.
  const dangling = acceptanceRefIssues(tickets, tasks)
  if (dangling.length > 0) return fail(dangling.join('; '))
  // #66: every ticket of the batch has a task and every acceptance item a check, or the plan is refused.
  const uncovered = batchCoverageIssues(tickets, tasks)
  if (uncovered.length > 0) {
    throw new CswarmError((uncovered[0] as CoverageIssue).code, `batch ${batch}: ${uncovered.map(issue => issue.message).join('; ')}`, { issues: uncovered })
  }
  return { tasks, ...(value.tokens === undefined ? {} : { tokens: value.tokens as number }) }
}

/** A result's outcomes, checked by moving a copy of `from` through them: legal, and leaving `active`. */
function checkResult(taskId: string, from: TaskState, active: readonly TaskStatus[], value: unknown): TaskResult {
  const fail = (why: string): never => {
    throw new CswarmError('INVALID_ACTIVITY_RESULT', `task ${taskId}: ${why}`)
  }
  if (!isRecord(value) || !Array.isArray(value.outcomes)) return fail('expected { outcomes: [...] }')
  let state = from
  for (const outcome of value.outcomes as unknown[]) {
    const problem = taskOutcomeProblem(outcome)
    if (problem !== undefined) return fail(problem)
    try {
      state = applyTaskTransition(state, planTaskTransition(state, taskId, outcome as TaskOutcome))
    } catch (error) {
      return fail(messageOf(error))
    }
  }
  if (active.includes(state.status)) return fail(`the outcomes leave the task ${state.status}`)
  if (value.tokens !== undefined && !isTokens(value.tokens)) return fail('tokens must be a non-negative integer')
  return { outcomes: value.outcomes as TaskOutcome[], ...(value.tokens === undefined ? {} : { tokens: value.tokens as number }) }
}

const isErrorClass = (value: unknown): value is ErrorClass => typeof value === 'string' && (ERROR_CLASSES as readonly string[]).includes(value)

/**
 * A FAILED entry's failure. Its class is the one the journal recorded (`classify` of the thrown
 * error: a carried class, or one read from the text, survives a generic code such as ERROR); only a
 * record with no valid class falls back to the error table (`classifyCode`).
 */
function failureOfEntry(entry: JournalEntry): TaskFailure {
  const code = entry.failure?.code ?? 'ERROR'
  const message = entry.failure?.message ?? `${entry.key} failed`
  const recorded = entry.failure?.class
  return { class: isErrorClass(recorded) ? recorded : classifyCode(code, message).class, code, digest: message.slice(0, DIGEST_MAX) }
}

/** The classification a pause is opened with: the recorded class, code and message, so a reset time the message names is kept. */
function classificationOfEntry(entry: JournalEntry): ErrorClassification {
  const failure = failureOfEntry(entry)
  return classify({ class: failure.class, code: failure.code, message: entry.failure?.message ?? failure.digest })
}

/** A merge result checked: the commit the merge landed. */
function checkMerge(taskId: string, value: unknown): MergeRecord {
  const commit = mergedCommitOf(value)
  if (commit === undefined || taskOutcomeProblem({ type: 'MERGED', commit }) !== undefined) throw new CswarmError('INVALID_ACTIVITY_RESULT', `task ${taskId}: expected { mergedCommit: <commit sha> }`)
  return { mergedCommit: commit }
}

/** Opens the reconciler over an open milestone log; everything it knows is read from that log. */
export function openReconciler(options: ReconcilerOptions): Reconciler {
  const { log, activities } = options
  const clock = options.clock ?? systemClock
  const rows = options.ledgerRows ?? []
  const history = [...readEventLog(log.dir)]
  const machine = openTaskMachine(log, history)
  const model = openMilestoneModel(log, history)
  const journal = openJournal(log)
  const slots = new SlotWindow(options.maxSlots === undefined ? {} : { maxSlots: options.maxSlots })
  const flights = new Map<string, Flight>()
  const stuck = new Set<string>()
  // `plan-try` keys whose planner call has not settled in this process. The runtime can abandon an
  // attempt at its deadline while the call still runs; its intent is this process's, never closed under it.
  // Counted: a retry under the same number shares the key with the call it follows.
  const liveTries = new Map<string, number>()

  // ---- the log, folded (derived facts; rebuilt from the log by every new reconciler) ----
  let seen = 0
  /** The priority clock: start decisions so far (STARTED transitions). */
  let starts = 0
  /** Task -> status -> the task's transition count when it last entered that status. */
  const entered = new Map<string, Map<TaskStatus, number>>()
  const transitions = new Map<string, number>()
  const awaitSince = new Map<string, number>()
  const mergedAt = new Map<string, number>()
  const queuedAt = new Map<string, number>()
  const usedBatchIds = new Set<string>()
  /** Key -> when its last FAILED record was written (epoch ms). */
  const failedAt = new Map<string, number>()
  const planned = new Map<string, Planned>()
  const plannedBatches = new Set<string>()
  /** Tasks a recorded split replaced (#253): their tickets are their children's. */
  const superseded = new Set<string>()
  /** Splits whose child ids another plan took first (#253), by parent: never folded, the parent is quarantined. */
  const splitCollisions = new Map<string, string[]>()
  /** The DAG over `planned`, rebuilt when a plan or a split changes it. */
  let dagCache: { size: number; dag: TaskDag } | undefined
  let pause: PauseState | undefined
  let pauseSeq = 0
  let policy: MilestonePolicy = { ...DEFAULT_POLICY }
  const approvals = new Set<string>()
  /** Tokens the recorded run and planning-attempt results spent. */
  let tokensSpent = 0
  /** The policy hold in force (MILESTONE_HOLD), and how many holds were put on so far (one question each). */
  let held: { code: string; message: string } | null = null
  let holds = 0

  function fold(event: CswarmEvent): void {
    seen = event.seq
    const data = isRecord(event.data) ? event.data : {}
    if (event.kind === TASK_TRANSITION_KIND) {
      const id = String(data.task_id)
      const count = (transitions.get(id) ?? 0) + 1
      transitions.set(id, count)
      const to = data.to as TaskStatus
      const from = data.from as TaskStatus | null
      const byStatus = entered.get(id) ?? new Map<TaskStatus, number>()
      byStatus.set(to, count)
      entered.set(id, byStatus)
      if (to === 'RUNNING' && from === 'READY') starts += 1
      if (isTaskAwaitingStart(to) && (from === null || !isTaskAwaitingStart(from))) awaitSince.set(id, starts)
      if (to === 'MERGED') {
        mergedAt.set(id, starts)
        slots.record('merged')
      } else if (isRecord(data.outcome) && 'failure' in data.outcome && from !== 'RETRYING' && from !== 'REDECOMPOSING') {
        // A spent ladder moves RETRYING -> QUARANTINED with the failure that already counted; a split's
        // end (REDECOMPOSING -> QUARANTINED | NEEDS_USER) is the failure that took rung 3, counted once too.
        slots.record('failed')
      }
      if (to === 'IN_QUEUE') queuedAt.set(id, event.seq)
    } else if (event.kind === TICKET_BATCHED_KIND && typeof data.batch === 'string') {
      usedBatchIds.add(data.batch)
    } else if (event.kind === PAUSE_EVENT_KIND) {
      const next = pauseStateOf([event])
      if (next !== undefined) pause = next
      pauseSeq = event.seq
      slots.record('rate_limited')
    } else if (event.kind === 'ACTIVITY_FAILED') {
      failedAt.set(event.key, Date.parse(event.at))
    } else if (event.kind === 'ACTIVITY_DONE') {
      const parts = parseJournalKey(event.key)
      if (parts?.step === RECONCILE_STEPS.plan && isRecord(data.result) && Array.isArray(data.result.tasks)) {
        plannedBatches.add(parts.taskId)
        for (const task of data.result.tasks as PlannedTask[]) planned.set(task.task_id, { ...task, batch: parts.taskId })
      }
      if (parts?.step === RECONCILE_STEPS.redecompose && isRecordedSplit(data.result) && data.result.status === 'SPLIT') foldSplit(data.result)
      // A plan's tokens are its planning attempts' (plan-try): the batch's plan record repeats the last one.
      if ((parts?.step === RECONCILE_STEPS.run || parts?.step === RECONCILE_STEPS.planTry) && isRecord(data.result) && isTokens(data.result.tokens)) tokensSpent += data.result.tokens
    } else if (event.kind === HOLD_EVENT_KIND) {
      if (typeof data.code === 'string') {
        held = { code: data.code, message: typeof data.message === 'string' ? data.message : data.code }
        holds += 1
      } else held = null
    } else {
      policy = applyPolicyEvent(policy, event)
      if (options.maxSlots === undefined && slots.maxSlots !== policy.max_slots) slots.setMaxSlots(policy.max_slots)
      for (const subject of approvalsOf([event])) approvals.add(subject)
    }
  }
  /**
   * A recorded split (#253): its children join the parent's batch and ticket (a draft's own ticket is
   * overwritten), and its dependents wait on them. A child id another plan took after the split's
   * snapshot folds nothing: the split is a collision, and the parent is quarantined (settleSplit).
   */
  function foldSplit(split: Extract<RecordedSplit, { status: 'SPLIT' }>): void {
    const parent = planned.get(split.parent)
    if (parent === undefined) return
    const taken = split.children.filter(child => planned.has(child.task_id) && planned.get(child.task_id)?.split_of !== split.parent)
    if (taken.length > 0) {
      splitCollisions.set(split.parent, taken.map(child => child.task_id))
      return
    }
    for (const child of split.children) {
      const { ticket: _draft, ...rest } = child
      planned.set(child.task_id, { ...rest, ...(parent.ticket === undefined ? {} : { ticket: parent.ticket }), batch: parent.batch, split_of: split.parent })
    }
    for (const { task_id, deps } of split.rewired) {
      const task = planned.get(task_id)
      if (task !== undefined) planned.set(task_id, { ...task, deps })
    }
    superseded.add(split.parent)
    dagCache = undefined
  }
  for (const event of history) fold(event)
  const catchUp = (): void => {
    for (const event of readEventLog(log.dir, { since: seen })) fold(event)
  }

  // ---- views ----
  const scope = (): FailureScope => options.failureScope ?? policy.failure_scope
  const states = (): Record<string, TaskState> => machine.states()
  const isPaused = (): boolean => pause !== undefined && pause.until > clock.now()
  const ledgerOf = (): NonNullable<ReturnType<typeof model.state>> => model.state() as NonNullable<ReturnType<typeof model.state>>
  /** A usage-window failure some pause covers: one written after it, or one that outlasted it. */
  const pauseCovers = (entry: JournalEntry): boolean => pause !== undefined && (pauseSeq > (entry.settledSeq ?? 0) || pause.until > (failedAt.get(entry.key) ?? Infinity))
  /** A merge held for a question: its `ask-merge` was answered (DONE) after the merge last failed. Once only: a merge that fails again after the answer stays held. */
  const answered = (entry: JournalEntry): boolean => {
    const parts = parseJournalKey(entry.key)
    if (parts?.step !== RECONCILE_STEPS.merge) return false
    const ask = journal.entry(journalKey(parts.taskId, parts.attempt, RECONCILE_STEPS.askMerge))
    return ask?.state === 'DONE' && (ask.settledSeq ?? 0) > (entry.settledSeq ?? 0)
  }
  /** A FAILED plan, merge or question runs its key again: after a restart, once the pause its usage window opened has ended, or (a held merge) once its question is answered. */
  const mayRerun = (entry: JournalEntry): boolean => {
    if (entry.state !== 'FAILED') return false
    const route = routeOf(failureOfEntry(entry))
    return route === 'interrupted' || (route === 'pause' && pauseCovers(entry) && !isPaused()) || (route === 'ask' && answered(entry))
  }
  /**
   * May `key` start now: never started, or failed in a way that runs it again; never while running.
   * A stuck key needs no check here: its intent stays open, so its entry is never FAILED.
   */
  const mayLaunch = (key: string): boolean => {
    if (flights.has(key) || launchedThisTick.has(key)) return false
    const entry = journal.entry(key)
    return entry === undefined || mayRerun(entry)
  }

  function dag(): TaskDag {
    if (dagCache?.size === planned.size) return dagCache.dag
    const tasks = [...planned.values()]
    const keys = footprintKeys(
      tasks.map(task => ({
        task_id: task.task_id,
        edit_targets: task.edit_targets,
        read_only_refs: task.read_only_refs ?? [],
        ...(task.exclusive_resources === undefined ? {} : { exclusive_resources: task.exclusive_resources }),
        ...(task.generated_files === undefined ? {} : { generated_files: task.generated_files }),
      })),
      rows,
    )
    const built = buildDag(tasks.map(task => ({ task_id: task.task_id, batch: task.batch, deps: task.deps ?? [], footprint: keys.get(task.task_id) ?? [] })))
    dagCache = { size: planned.size, dag: built }
    return built
  }

  // ---- one round's writes ----
  let launchedThisTick = new Set<string>()
  let startedThisTick: string[] = []
  let asksFailed = new Set<string>()

  function moveTicket(number: number, to: TicketStatus, reason?: string): boolean {
    const ticket = model.ticket(number)
    if (ticket === undefined || ticket.status === to || !nextStatuses('ticket', ticket.status).includes(to)) return false
    model.moveTicket(number, to, reason)
    return true
  }

  function setMilestone(to: MilestoneStatus, reason?: string): void {
    const status = model.state()?.status
    if (status !== undefined && status !== to && nextStatuses('milestone', status).includes(to)) model.setStatus(to, reason)
  }

  function launch(key: string, effect: (signal: AbortSignal) => Promise<unknown>, signal?: AbortSignal, onSettle?: () => void): void {
    const controller = signal === undefined ? new AbortController() : undefined
    const effectSignal = signal ?? (controller as AbortController).signal
    launchedThisTick.add(key)
    startedThisTick.push(key)
    const settled = journal.withIntent(key, () => effect(effectSignal)).then(
      () => undefined,
      () => {
        // A rejection the journal recorded is the activity's failure: the next tick routes it. One
        // it could not record leaves the intent open with an effect that may have happened: stuck.
        if (journal.entry(key)?.state !== 'FAILED') stuck.add(key)
      },
    )
    const promise = settled.finally(() => {
      flights.delete(key)
      onSettle?.()
    })
    flights.set(key, { promise, ...(controller === undefined ? {} : { controller }) })
  }

  /** The ladder is spent or the failure is final: QUARANTINE (IN_QUEUE has no move there; it goes through RETRYING). */
  function quarantine(id: string, state: TaskState, failure: TaskFailure): void {
    // Synthetic rung: the task table has no IN_QUEUE -> QUARANTINED move, so a merge that must stop is
    // written RETRY_FRESH first (to RETRYING, same failure) and quarantined from there in the same
    // round; RETRY_READY never runs between the two, so the task never starts again.
    if (state.status === 'IN_QUEUE') machine.apply(id, { type: 'RETRY_FRESH', failure })
    machine.apply(id, { type: 'QUARANTINE', failure })
  }

  /**
   * A failed run or merge climbs the ladder: RETRY_FRESH while it may, then REDECOMPOSE, then
   * QUARANTINE. Rung 1 (RETRY_SAME_WORKTREE) is the executor's answer to a gate Fail (#41): a new
   * attempt in a fresh worktree (#40 refuses reuse) given the digest and the failed attempt's partial
   * diff path. Rung 3 (#253) needs the `redecompose` port and a task the table lets split (a run, not
   * a merge); a MUST_SPLIT failure takes it at once, since a fresh retry of the same task is as big.
   */
  function climb(id: string, state: TaskState, failure: TaskFailure): void {
    const splittable = activities.redecompose !== undefined && state.ladder_step < 3 && nextStatuses('task', state.status).includes('REDECOMPOSING')
    // MUST_SPLIT skips RETRY_FRESH: a fresh worker gets the same task, which is just as big.
    if (state.ladder_step < 2 && !(splittable && failure.code === 'MUST_SPLIT')) machine.apply(id, { type: 'RETRY_FRESH', failure })
    else if (splittable) machine.apply(id, { type: 'REDECOMPOSE', failure })
    else quarantine(id, state, failure)
  }

  /** The journal key of a task's split (#253): one per attempt that reached rung 3. */
  const splitKey = (state: TaskState): string => journalKey(state.task_id, Math.max(1, state.attempt), RECONCILE_STEPS.redecompose)

  /** A split's recorded end, on the task machine; children a cut-short record left unplanned are planned. */
  function settleSplit(id: string, entry: JournalEntry): void {
    if (!isRecordedSplit(entry.result)) {
      quarantine(id, machine.state(id) as TaskState, { class: ErrorClass.TASK_FAULT, code: 'INVALID_ACTIVITY_RESULT', digest: `${entry.key} is done but records no split` })
      return
    }
    const state = machine.state(id) as TaskState
    const taken = splitCollisions.get(id)
    const collide = (digest: string): void => {
      // Only a parent still waiting on its split can be stopped; never a throw out of the tick.
      if (state.status === 'REDECOMPOSING') quarantine(id, state, { class: ErrorClass.INVARIANT, code: 'REDECOMPOSE_CHILD_ID_TAKEN', digest: digest.slice(0, DIGEST_MAX) })
    }
    if (taken !== undefined) {
      collide(`${entry.key}: child id(s) ${taken.join(', ')} were taken by another plan first`)
      return
    }
    try {
      recordRedecomposition(machine, id, resultOfRecord(entry.result), readEventLog(log.dir))
    } catch (error) {
      collide(`${entry.key}: ${messageOf(error)}`)
    }
  }

  /** A task in REDECOMPOSING: its split's end applied, or its failure routed by class (a TASK_FAULT takes rung 4). */
  function splitResults(id: string, state: TaskState): void {
    const key = splitKey(state)
    if (flights.has(key)) return
    const entry = journal.entry(key)
    if (entry?.state === 'DONE') settleSplit(id, entry)
    if (entry?.state !== 'FAILED' || mayRerun(entry)) return
    const failure = failureOfEntry(entry)
    switch (routeOf(failure)) {
      case 'pause':
        pauseFor(entry)
        return
      case 'ask':
        machine.apply(id, { type: 'ASK_USER', failure })
        return
      case 'invariant':
        quarantine(id, state, failure)
        setMilestone('FAILED', `task ${id}: ${failure.code}`)
        return
      case 'climb':
        quarantine(id, state, failure)
        return
      default:
    }
  }

  /** Opens (or finds) the pause a usage-window failure asks for. */
  function pauseFor(entry: JournalEntry): void {
    if (pauseCovers(entry)) return
    openPauseGate({ clock, log }).pause(classificationOfEntry(entry), entry.failure?.message ?? failureOfEntry(entry).digest)
    catchUp()
  }

  /** Routes a failed run or merge (see the header). `entry` is FAILED, or undefined for a run with no intent at all. */
  function routeFailure(id: string, state: TaskState, entry: JournalEntry | undefined): void {
    if (entry === undefined) {
      machine.apply(id, { type: 'INTERRUPTED', reason: `task:${id}:attempt:${state.attempt}:run never started: the process stopped first` })
      return
    }
    const failure = failureOfEntry(entry)
    const merging = state.status === 'IN_QUEUE'
    switch (routeOf(failure)) {
      case 'interrupted':
        // A merge runs its key again (launchMerge); a run starts again as a new attempt.
        if (!merging) machine.apply(id, { type: 'INTERRUPTED', reason: failure.digest })
        return
      case 'pause':
        pauseFor(entry)
        if (!merging) machine.apply(id, { type: 'INTERRUPTED', reason: failure.digest })
        return
      case 'ask':
        // A held merge waits IN_QUEUE: its question is asked under `ask-merge` (launchAsks).
        if (!merging) machine.apply(id, { type: 'ASK_USER', failure })
        return
      case 'invariant':
        quarantine(id, state, failure)
        setMilestone('FAILED', `task ${id}: ${failure.code}`)
        return
      case 'climb':
        climb(id, state, failure)
    }
  }

  function applyRecorded(id: string, state: TaskState, entry: JournalEntry): void {
    const outcomes = isRecord(entry.result) && Array.isArray(entry.result.outcomes) ? (entry.result.outcomes as TaskOutcome[]) : []
    const base = entered.get(id)?.get('RUNNING') ?? state.transitions
    for (const outcome of outcomes.slice(Math.max(0, state.transitions - base))) machine.apply(id, outcome)
    const after = machine.state(id) as TaskState
    if (after.status === state.status && after.transitions === state.transitions) {
      // A DONE record with no outcome left to apply and the task still where it was: the result is lost.
      climb(id, after, { class: ErrorClass.TASK_FAULT, code: 'INVALID_ACTIVITY_RESULT', digest: `${entry.key} is done but left the task ${after.status}` })
    }
  }

  function adopt(): void {
    const open = journal.unresolved()
    for (const entry of open) {
      if (flights.has(entry.key) || stuck.has(entry.key)) continue
      const parts = parseJournalKey(entry.key)
      if (parts === undefined || !(Object.values(RECONCILE_STEPS) as string[]).includes(parts.step)) continue
      if (parts.step === RECONCILE_STEPS.planTry) {
        // Still running here (even past its deadline): left alone. Otherwise a stop left it open: spent.
        if (!liveTries.has(entry.key)) journal.settle(entry.key, { state: 'FAILED', error: triedAndStopped(entry.key, parts.attempt) })
        continue
      }
      if (parts.step === RECONCILE_STEPS.merge) {
        // Without the git port there is nothing to tell a merge that landed from one that did not:
        // left for a person, never settled FAILED and merged again (a double merge).
        if (options.git === undefined) {
          stuck.add(entry.key)
          continue
        }
        const outcome = mergeAdoption(journal, entry, open, options.git?.mergeCommitsOf(parts.taskId) ?? [], 'the staging branch')
        // Ambiguous (two candidate commits, or two open merges of the task): a person decides.
        if (outcome === undefined) stuck.add(entry.key)
        else journal.settle(entry.key, outcome)
      } else if (ASK_STEPS.has(parts.step)) {
        // The question went out when its intent was written: it is never asked twice.
        journal.settle(entry.key, { state: 'DONE', result: { adopted: true } })
      } else {
        journal.settle(entry.key, { state: 'FAILED', error: interrupted(entry.key) })
      }
    }
  }

  function results(): void {
    for (const [id, state] of Object.entries(states())) {
      if (state.status === 'RUNNING' || state.status === 'GATED') {
        const key = journalKey(id, state.attempt, RECONCILE_STEPS.run)
        if (flights.has(key)) continue
        const entry = journal.entry(key)
        if (entry?.state === 'DONE') applyRecorded(id, state, entry)
        else if (entry === undefined || entry.state === 'FAILED') routeFailure(id, state, entry)
      } else if (state.status === 'IN_QUEUE') {
        const key = journalKey(id, state.attempt, RECONCILE_STEPS.merge)
        if (flights.has(key)) continue
        const entry = journal.entry(key)
        if (entry?.state === 'DONE') {
          const commit = mergedCommitOf(entry.result)
          if (commit !== undefined && taskOutcomeProblem({ type: 'MERGED', commit }) === undefined) machine.apply(id, { type: 'MERGED', commit })
          else climb(id, state, { class: ErrorClass.TASK_FAULT, code: 'INVALID_ACTIVITY_RESULT', digest: `${key} is done but names no merged commit` })
        } else if (entry?.state === 'FAILED' && !mayRerun(entry)) {
          const route = routeOf(failureOfEntry(entry))
          if (route === 'pause') pauseFor(entry)
          else if (route !== 'ask' && route !== 'interrupted') routeFailure(id, state, entry)
        }
      } else if (state.status === 'REDECOMPOSING') {
        splitResults(id, state)
      } else if (state.status === 'CANCELLED' && state.outcome === 'SPLIT') {
        // A split whose record was cut short after the parent's move: its missing children are planned.
        const missing = [...planned.values()].some(task => task.split_of === id && machine.state(task.task_id) === undefined)
        const entry = missing ? journal.entry(splitKey(state)) : undefined
        if (entry?.state === 'DONE') settleSplit(id, entry)
      }
    }
  }

  /** The batches of the ledger, by id, with their tickets in number order. */
  function batchesOf(tickets: readonly TicketRecord[]): Map<string, TicketRecord[]> {
    const out = new Map<string, TicketRecord[]>()
    for (const ticket of tickets) {
      if (ticket.batch === null) continue
      const list = out.get(ticket.batch) ?? []
      list.push(ticket)
      out.set(ticket.batch, list)
    }
    return out
  }

  function tasksOfTicket(ticket: TicketRecord): Planned[] {
    const batchTasks = [...planned.values()].filter(task => task.batch === ticket.batch && !superseded.has(task.task_id))
    // #66: the rule batch coverage checked the plan with.
    const members = Object.values(ledgerOf().tickets).filter(item => item.batch === ticket.batch).map(item => item.number)
    return tasksForTicket(ticket.number, members, batchTasks)
  }

  /** A batch's tasks are in the task table: it started (approved, or planned before approval was asked for). */
  const batchStarted = (batch: string): boolean => [...planned.values()].some(task => task.batch === batch && machine.state(task.task_id) !== undefined)

  /** The approval subject a planned batch still waits for, or undefined when it may start. */
  function awaitingApproval(batch: string, members: readonly TicketRecord[]): string | undefined {
    const subject = approvalSubject(policy, batch, members.map(ticket => ticket.epic))
    return subject === undefined || approvals.has(subject) || batchStarted(batch) ? undefined : subject
  }

  /**
   * The policy's hold: a spent token budget or a passed deadline holds a running milestone NEEDS_USER
   * (recorded as MILESTONE_HOLD, so its question is asked once); a hold the policy no longer asks for
   * is taken off and the milestone runs again.
   */
  function holdOrRelease(): void {
    const hold = policyHold(policy, tokensSpent, clock.now())
    const status = model.state()?.status
    if (hold !== undefined && (status === 'RUNNING' || (status === 'NEEDS_USER' && held !== null))) {
      if (held?.code !== hold.code) {
        recordHold(log, log.nextSeq, hold)
        catchUp()
      }
      setMilestone('NEEDS_USER', `${hold.code}: ${hold.message}`)
    } else if (hold === undefined && held !== null) {
      recordHold(log, log.nextSeq, undefined)
      catchUp()
      if (status === 'NEEDS_USER') setMilestone('RUNNING', 'policy hold released')
    }
  }

  /**
   * `launch`: plans, runs and merges may start. `merge`: the merge queue may move; under a policy hold
   * (NEEDS_USER from holdOrRelease) finished work still merges, while PAUSED, FAILED or any other hold stops it.
   */
  function control(): { launch: boolean; merge: boolean; parked: Map<string, string> } {
    const milestone = model.state()
    if (milestone === null) return { launch: false, merge: false, parked: new Map() }
    if (milestone.status === 'APPROVED') setMilestone('RUNNING', 'reconciler started')
    if (isPaused()) setMilestone('PAUSED', pause?.reason)
    else if (model.state()?.status === 'PAUSED') setMilestone('RUNNING', 'pause ended')
    holdOrRelease()
    const running = model.state()?.status === 'RUNNING'

    // Batches for unbatched READY tickets (only while running: approval gates the work).
    if (running) {
      const ledger = ledgerOf()
      for (const batch of planBatches(Object.values(ledger.tickets), ledgerHints(ledger), usedBatchIds).batches) model.assignBatch(batch.tickets, batch.id)
    }

    // Planned batches become tasks; their tickets start running.
    for (const [batch, members] of batchesOf(Object.values(ledgerOf().tickets))) {
      if (plannedBatches.has(batch)) {
        if (awaitingApproval(batch, members) !== undefined) continue
        // A split's children are planned by recordRedecomposition (results), with their parent's move.
        for (const task of planned.values()) if (task.batch === batch && task.split_of === undefined && machine.state(task.task_id) === undefined) machine.apply(task.task_id, { type: 'PLANNED' })
        for (const ticket of members) {
          if (ticket.status !== 'READY' && ticket.status !== 'PLANNING') continue
          moveTicket(ticket.number, 'PLANNING')
          moveTicket(ticket.number, 'RUNNING', `batch ${batch} planned`)
        }
        continue
      }
      const key = journalKey(batch, 1, RECONCILE_STEPS.plan)
      if (flights.has(key)) continue
      const entry = journal.entry(key)
      if (entry?.state !== 'FAILED') continue
      const route = routeOf(failureOfEntry(entry))
      if (route === 'pause') pauseFor(entry)
      else if (route !== 'interrupted') {
        // The tickets carry the planner's reasons (the recorded message names them, #233).
        for (const ticket of members) moveTicket(ticket.number, 'NEEDS_USER', `batch ${batch} plan failed: ${entry.failure?.code ?? 'ERROR'}: ${entry.failure?.message ?? ''}`)
        if (route === 'invariant') setMilestone('FAILED', `batch ${batch}: ${entry.failure?.code ?? 'ERROR'}`)
      }
    }

    // Failure cones, readiness and due retries.
    const graph = dag()
    let current = states()
    let ends = false
    for (const id of graph.order) {
      const status = current[id]?.status
      if (status !== 'QUARANTINED' && status !== 'NEEDS_USER') continue
      const cone = planFailureCone(graph, { task_states: current }, id, scope())
      for (const member of cone.cancel) {
        // A merge in flight is not stopped half-way: the member is cancelled, if still due, once it settles.
        const merging = [...flights.keys()].some(key => parseJournalKey(key)?.taskId === member && parseJournalKey(key)?.step === RECONCILE_STEPS.merge)
        if (merging) continue
        machine.apply(member, { type: 'CANCEL', reason: cone.reason })
        slots.abort(member, cone.reason)
        for (const [key, flight] of flights) if (parseJournalKey(key)?.taskId === member) flight.controller?.abort(cone.reason)
      }
      ends ||= cone.ends_milestone
      current = states()
    }
    if (ends) setMilestone('FAILED', 'a task failed under failure_scope milestone')
    const parked = parkedTasks(graph, { task_states: current }, scope())
    for (const id of eligibleSet(graph, { task_states: current })) if (current[id]?.status === 'QUEUED' && !parked.has(id)) machine.apply(id, { type: 'DEPS_MERGED' })
    for (const [id, state] of Object.entries(current)) if (state.status === 'RETRYING' && !parked.has(id)) machine.apply(id, { type: 'RETRY_READY' })

    // Tickets follow their tasks.
    current = states()
    for (const ticket of Object.values(ledgerOf().tickets)) {
      if ((ticket.status !== 'RUNNING' && ticket.status !== 'IN_QUEUE') || ticket.batch === null || !plannedBatches.has(ticket.batch)) continue
      const statuses = tasksOfTicket(ticket).map(task => current[task.task_id]?.status)
      // #66: a ticket no task counts for (a batch planned before coverage, its tasks all untagged) is never complete: it stays as it is.
      if (statuses.length === 0) continue
      if (statuses.includes('QUARANTINED')) moveTicket(ticket.number, 'QUARANTINED', 'a task was quarantined')
      else if (statuses.includes('NEEDS_USER')) moveTicket(ticket.number, 'NEEDS_USER', 'a task needs the user')
      else if (statuses.every(status => status === 'MERGED')) {
        moveTicket(ticket.number, 'IN_QUEUE')
        moveTicket(ticket.number, 'DONE', 'every task merged')
      } else if (statuses.every(status => status === 'MERGED' || status === 'IN_QUEUE')) moveTicket(ticket.number, 'IN_QUEUE')
    }
    const launch = model.state()?.status === 'RUNNING' && !isPaused()
    const policyHeld = model.state()?.status === 'NEEDS_USER' && held !== null && !isPaused()
    return { launch, merge: launch || policyHeld, parked }
  }

  /**
   * A batch's spent planning attempts, rebuilt from the log (`task:<batch>:attempt:<n>:plan-try`),
   * never from memory: attempts 1..`below`-1 whose record is FAILED (an intent a stopped process left
   * open is settled FAILED ACTIVITY_NOT_APPLIED first: that attempt was spent; one still running in
   * this process past its deadline is spent too, left open). A usage-window failure did not spend its
   * attempt: it runs again under the same number. A DONE attempt with a later one after it planned
   * only once the runtime had abandoned it: spent, and the scan goes on to the later reasons. A DONE
   * attempt that is the last one (a stop between it and the batch's plan record) ends the scan: the
   * next attempt is that number, and the journal replays its plan. Reasons are oldest first.
   */
  function spentPlanAttempts(batch: string, below = Infinity): { spent: number; reasons: string[]; causeClass?: string } {
    const reasons: string[] = []
    let causeClass: string | undefined
    for (let n = 1; n < below; n++) {
      const key = journalKey(batch, n, RECONCILE_STEPS.planTry)
      let entry = journal.entry(key)
      if (entry?.state === 'INTENT') {
        if (liveTries.has(key)) {
          reasons.push(clipReason(`attempt ${n}: ACTIVITY_TIMEOUT: still running past its deadline`))
          continue
        }
        entry = journal.settle(key, { state: 'FAILED', error: triedAndStopped(key, n) })
      }
      if (entry?.state === 'DONE' && journal.entry(journalKey(batch, n + 1, RECONCILE_STEPS.planTry)) !== undefined) {
        reasons.push(clipReason(`attempt ${n}: ACTIVITY_TIMEOUT: planned only after its deadline`))
        continue
      }
      if (entry?.state !== 'FAILED' || entry.failure === undefined || entry.failure.class === ErrorClass.USAGE_WINDOW) return { spent: n - 1, reasons, ...(causeClass === undefined ? {} : { causeClass }) }
      reasons.push(clipReason(`attempt ${n}: ${entry.failure.code}: ${entry.failure.message}`))
      causeClass = entry.failure.class
    }
    return { spent: below - 1, reasons, ...(causeClass === undefined ? {} : { causeClass }) }
  }

  /**
   * One batch planned by the planner activity (`signal` is its flight's). Each planning attempt runs
   * journaled under its own `plan-try` key, numbered on from the attempts the log already holds, so a
   * restart resumes the count (and the reasons) instead of starting again at 1. PLANNED returns the
   * checked plan, which the journal records; any other end is thrown, classed, so the journal records
   * it as the failure the next tick routes. `ended` receives the planner's end either way.
   */
  async function planOne(batch: string, tickets: TicketRecord[], signal: AbortSignal, ended: (result: PlannerResult<never>) => void): Promise<BatchPlanResult> {
    let plan: BatchPlanResult | undefined
    const knobs = options.planner ?? {}
    const k = Math.max(1, Math.floor(knobs.maxAttempts ?? PLANNER_MAX_ATTEMPTS))
    const { spent } = spentPlanAttempts(batch)
    const result: PlannerResult<never> =
      spent >= k
        ? { status: 'NEEDS_USER', attempts: spent, code: 'PLAN_NEEDS_USER', reasons: [] }
        : await runPlannerActivity<never>({
            key: `batch:${batch}:plan`,
            // The reconciler keeps no receipt log of its own: each attempt starts with no admitted receipts.
            checkpoint: () => [],
            attempt: async ctx => {
              const n = spent + ctx.attempt
              const { reasons } = spentPlanAttempts(batch, n)
              const key = journalKey(batch, n, RECONCILE_STEPS.planTry)
              // Registered before its intent is written and dropped only once the call settles, not at its deadline.
              liveTries.set(key, (liveTries.get(key) ?? 0) + 1)
              try {
                plan = await journal.withIntent(key, async () =>
                  checkPlan(batch, await activities.planBatch({ batch, tickets, attempt: n, reasons }, { signal: ctx.signal }), planned, tickets),
                )
              } finally {
                const left = (liveTries.get(key) ?? 1) - 1
                if (left > 0) liveTries.set(key, left)
                else liveTries.delete(key)
              }
              return { kind: 'PLANNED' }
            },
            maxAttempts: k - spent,
            ...(knobs.retry === undefined ? {} : { retry: knobs.retry }),
            ...(knobs.timeoutMs === undefined ? {} : { timeoutMs: knobs.timeoutMs }),
            run: { signal, ...(knobs.clock === undefined ? {} : { clock: knobs.clock }) },
          })
    ended(result)
    switch (result.status) {
      case 'PLANNED':
        return plan as BatchPlanResult
      case 'NEEDS_USER': {
        // The reasons and the attempt count are the log's (every attempt, across restarts), not this run's.
        const tried = spentPlanAttempts(batch)
        const reasons = tried.reasons.length === 0 ? result.reasons : tried.reasons.slice(-PLANNER_REASONS_MAX)
        throw Object.assign(new CswarmError(result.code, needsUserMessage(batch, Math.max(tried.spent, result.attempts), reasons)), tried.causeClass === undefined ? {} : { cause_class: tried.causeClass })
      }
      case 'PAUSED':
        throw Object.assign(new CswarmError(result.code, result.message), { class: ErrorClass.USAGE_WINDOW })
      case 'FAILED':
        // The caller's cancel did not plan: the key runs again, as after a restart.
        if (signal.aborted) throw interrupted(journalKey(batch, 1, RECONCILE_STEPS.plan))
        throw Object.assign(new CswarmError(result.failure.code ?? 'ERROR', result.failure.message), { class: result.failure.class })
      case 'STOPPED':
        throw new CswarmError('INVALID_ACTIVITY_RESULT', `batch ${batch}: the planner stopped with no stop of the reconciler's`)
    }
  }

  /**
   * The batches ready to plan go through the planner's `planBatches` (#233), in turn: one that ends
   * NEEDS_USER never stops the others; one that ends PAUSED or FAILED leaves the later ones unstarted.
   * Every batch's intent is written at launch, as any activity's: a batch waits for its turn inside
   * its own effect, and one never started ends ACTIVITY_NOT_APPLIED, so a later tick plans it again.
   */
  function launchPlans(): void {
    const turns = new Map<string, { go(start: boolean): void; result?: PlannerResult<never> }>()
    for (const [batch, members] of batchesOf(Object.values(ledgerOf().tickets))) {
      const key = journalKey(batch, 1, RECONCILE_STEPS.plan)
      if (plannedBatches.has(batch) || !mayLaunch(key)) continue
      if (!members.every(ticket => ticket.status === 'READY' || ticket.status === 'PLANNING')) continue
      for (const ticket of members) moveTicket(ticket.number, 'PLANNING', `batch ${batch} planning`)
      const tickets = members.map(ticket => model.ticket(ticket.number) as TicketRecord)
      let go!: (start: boolean) => void
      const turn = new Promise<boolean>(resolve => {
        go = resolve
      })
      const slot: { go(start: boolean): void; result?: PlannerResult<never> } = { go }
      turns.set(batch, slot)
      launch(key, async signal => {
        if (!(await turn)) throw interrupted(key)
        return planOne(batch, tickets, signal, result => {
          slot.result = result
        })
      })
    }
    if (turns.size === 0) return
    void planEachBatch<string>([...turns.keys()], async batch => {
      const slot = turns.get(batch) as { go(start: boolean): void; result?: PlannerResult<never> }
      const flight = flights.get(journalKey(batch, 1, RECONCILE_STEPS.plan))
      slot.go(true)
      await flight?.promise
      // No planner end (the effect never ran or was not recorded): later batches wait for a later tick.
      return slot.result ?? { status: 'STOPPED', attempts: 0, stop: `batch ${batch} has no planner end` }
    }).finally(() => {
      for (const slot of turns.values()) slot.go(false)
    })
  }

  /** The task states without the parked ones: what the scheduler may consider. */
  function viewOutside(parked: ReadonlyMap<string, string>): ReadyProjection {
    const out: Record<string, TaskState> = {}
    for (const [id, state] of Object.entries(states())) if (!parked.has(id)) out[id] = state
    return { task_states: out }
  }

  /** Priority's input for `projection`: the start-decision clock, each eligible task's `ready_since`, planned risks. */
  function priorityOf(graph: TaskDag, projection: ReadyProjection): PriorityInput {
    const derived = new Map<string, number>()
    for (const id of eligibleSet(graph, projection)) {
      const deps = graph.nodes.get(id)?.deps ?? []
      derived.set(id, Math.max(awaitSince.get(id) ?? 0, ...deps.map(dep => mergedAt.get(dep) ?? 0)))
    }
    // The clock is the start decisions so far: every start is folded before the next pick.
    const now = starts
    const risk = new Map([...planned.values()].filter(task => task.risk !== undefined).map(task => [task.task_id, task.risk as number]))
    return { now, ready_since: trackReadySince(derived, graph, projection, now), risk, ...(options.maxWait === undefined ? {} : { max_wait: options.maxWait }) }
  }

  /** The admission walk's ranking (slots.ts `admitNext`) over the log as it stands; writes nothing. */
  function ranked(): ReadyRank[] {
    catchUp()
    const graph = dag()
    const projection = viewOutside(parkedTasks(graph, { task_states: states() }, scope()))
    const ready = new Set(readySet(graph, projection))
    return rankReady(graph, eligibleSet(graph, projection), priorityOf(graph, projection)).map(entry => ({ ...entry, ready: ready.has(entry.task_id) }))
  }

  function launchRuns(parked: ReadonlyMap<string, string>): void {
    catchUp()
    const graph = dag()
    const view = (): ReadyProjection => viewOutside(parked)
    const priority = (projection: ReadyProjection): PriorityInput => priorityOf(graph, projection)
    fillSlots(
      graph,
      view(),
      slots,
      id => {
        const slot = slots.acquire(id)
        const attempt = (machine.state(id)?.attempt ?? 0) + 1
        const state = machine.apply(id, { type: 'STARTED', worker_id: attemptWorkerId(id, attempt) })
        catchUp()
        const input = { task_id: id, batch: (planned.get(id) as Planned).batch, attempt, worker_id: attemptWorkerId(id, attempt) }
        launch(
          journalKey(id, attempt, RECONCILE_STEPS.run),
          async signal => checkResult(id, state, ['RUNNING', 'GATED'], await activities.runTask(input, { signal })),
          slot.signal,
          () => slots.release(id),
        )
        return view()
      },
      priority,
    )
  }

  function launchMerge(): void {
    const queue = Object.values(states())
      .filter(state => state.status === 'IN_QUEUE')
      .sort((a, b) => (queuedAt.get(a.task_id) ?? 0) - (queuedAt.get(b.task_id) ?? 0) || (a.task_id < b.task_id ? -1 : 1))
    const head = queue[0]
    if (head === undefined) return
    // One merge at a time, in queue order: a head that waits (in flight, held for a question) holds the queue.
    const key = journalKey(head.task_id, head.attempt, RECONCILE_STEPS.merge)
    if (!mayLaunch(key)) return
    launch(key, async signal => checkMerge(head.task_id, await activities.mergeHead({ task_id: head.task_id, attempt: head.attempt }, { signal })))
  }

  /**
   * Rung 3 (#253): each REDECOMPOSING task's split runs as one activity. It splits that task only (the
   * plan is every planned task); its attempts' fingerprints go to the log, so a repeat is a MUST_SPLIT
   * loop across restarts too. A decided split is recorded (results); one not decided is thrown, classed.
   */
  function launchSplits(): void {
    const port = activities.redecompose
    if (port === undefined) return
    for (const [id, state] of Object.entries(states())) {
      if (state.status !== 'REDECOMPOSING') continue
      const key = splitKey(state)
      if (!mayLaunch(key)) continue
      const batch = planned.get(id)?.batch ?? ''
      // Every move into REDECOMPOSING carries the failure that took the rung.
      const failure = state.failure as TaskFailure
      const knobs = options.planner ?? {}
      launch(key, async signal => {
        const result = await redecompose({
          tasks: [...planned.values()].map(splitRecordOf),
          task_id: id,
          reason: { kind: 'RETRIES_EXHAUSTED', failure },
          head: port.head(),
          propose: ctx => port.propose({ ...ctx, batch }),
          measure: port.measure,
          history: readEventLog(log.dir),
          sink: log,
          ...(knobs.maxAttempts === undefined ? {} : { maxAttempts: knobs.maxAttempts }),
          run: { signal, ...(knobs.clock === undefined ? {} : { clock: knobs.clock }) },
        })
        if (result.status !== 'NOT_DECIDED') return recordOfSplit(result)
        const planner = result.planner
        if (planner.status === 'PAUSED') throw Object.assign(new CswarmError(planner.code, planner.message), { class: ErrorClass.USAGE_WINDOW })
        if (signal.aborted) throw interrupted(key)
        throw Object.assign(new CswarmError(planner.failure.code ?? 'ERROR', planner.failure.message), { class: planner.failure.class })
      })
    }
  }

  function launchAsks(): void {
    const ask = (key: string, input: Parameters<ReconcileActivities['ask']>[0]): void => {
      if (mayLaunch(key)) launch(key, signal => activities.ask(input, { signal }))
      else if (!flights.has(key) && journal.entry(key)?.state === 'FAILED') asksFailed.add(key)
    }
    for (const [id, state] of Object.entries(states())) {
      if (state.status === 'NEEDS_USER') {
        ask(journalKey(id, Math.max(1, state.attempt), RECONCILE_STEPS.ask), { subject: id, kind: 'task', attempt: state.attempt, ...(state.failure === undefined ? {} : { failure: state.failure }) })
      } else if (state.status === 'IN_QUEUE') {
        const merge = journal.entry(journalKey(id, state.attempt, RECONCILE_STEPS.merge))
        if (merge?.state !== 'FAILED' || routeOf(failureOfEntry(merge)) !== 'ask') continue
        ask(journalKey(id, state.attempt, RECONCILE_STEPS.askMerge), { subject: id, kind: 'merge', attempt: state.attempt, failure: failureOfEntry(merge) })
      }
    }
    for (const [batch, members] of batchesOf(Object.values(ledgerOf().tickets))) {
      const subject = plannedBatches.has(batch) ? awaitingApproval(batch, members) : undefined
      if (subject !== undefined) {
        // One question per subject: the batch, or (per-epic) its epic.
        const [kind, id] = subject.split(':') as [string, string]
        const failure: TaskFailure = { class: ErrorClass.PREREQUISITE, code: AWAITING_APPROVAL_CODE, digest: `batch ${batch} is planned and waits for approval of ${subject}` }
        ask(journalKey(kind === 'epic' ? `epic-${id}` : id, 1, RECONCILE_STEPS.askApprove), { subject, kind: 'approval', attempt: 1, failure })
        continue
      }
      if (plannedBatches.has(batch) || !members.some(ticket => ticket.status === 'NEEDS_USER')) continue
      const plan = journal.entry(journalKey(batch, 1, RECONCILE_STEPS.plan))
      if (plan?.state !== 'FAILED') continue
      ask(journalKey(batch, 1, RECONCILE_STEPS.askPlan), { subject: batch, kind: 'batch', attempt: 1, failure: failureOfEntry(plan) })
    }
    const milestone = model.state()
    if (held !== null && milestone?.status === 'NEEDS_USER') {
      const failure: TaskFailure = { class: ErrorClass.PREREQUISITE, code: held.code, digest: held.message.slice(0, DIGEST_MAX) }
      ask(journalKey(MILESTONE_SUBJECT, holds, RECONCILE_STEPS.askPolicy), { subject: milestone.id, kind: 'milestone', attempt: holds, failure })
    }
  }

  function round(): void {
    catchUp()
    if (options.adopt !== false) adopt()
    results()
    const { launch: mayStart, merge: mayMerge, parked } = control()
    if (model.state() === null) return
    if (mayStart) {
      launchPlans()
      launchSplits()
      launchRuns(parked)
    }
    if (mayMerge) launchMerge()
    launchAsks()
  }

  function tick(): TickReport {
    const before = log.nextSeq
    launchedThisTick = new Set()
    startedThisTick = []
    asksFailed = new Set()
    for (let rounds = 0; ; rounds++) {
      if (rounds >= MAX_ROUNDS) throw new CswarmError('RECONCILE_NO_FIXPOINT', `the reconciler tick kept changing after ${MAX_ROUNDS} rounds`)
      const seq = log.nextSeq
      const launched = startedThisTick.length
      round()
      if (log.nextSeq === seq && startedThisTick.length === launched) break
    }
    catchUp()
    const paused = isPaused()
    return {
      started: [...startedThisTick],
      appended: log.nextSeq - before,
      milestone: model.state()?.status ?? null,
      paused,
      ...(paused ? { wake_at: (pause as PauseState).until } : {}),
      in_flight: [...flights.keys()].sort(),
      stuck: [...stuck].sort(),
      asks_failed: [...asksFailed].sort(),
      window: slots.window,
    }
  }

  async function run(signal?: AbortSignal): Promise<RunReport> {
    let ticks = 0
    let last = tick()
    ticks += 1
    for (;;) {
      if (signal?.aborted) break
      const waits: Promise<unknown>[] = [...flights.values()].map(flight => flight.promise)
      const timer = new AbortController()
      if (last.wake_at !== undefined) waits.push(clock.sleep(Math.max(0, last.wake_at - clock.now()), timer.signal).catch(() => undefined))
      if (waits.length === 0) return { ticks, aborted: false, last }
      if (signal !== undefined) waits.push(new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })))
      await Promise.race(waits)
      timer.abort()
      if (signal?.aborted) break
      last = tick()
      ticks += 1
    }
    slots.abortAll(signal?.reason)
    for (const flight of flights.values()) flight.controller?.abort(signal?.reason)
    await Promise.allSettled([...flights.values()].map(flight => flight.promise))
    return { ticks, aborted: true, last }
  }

  return { tick, run, inFlight: () => [...flights.keys()].sort(), ranked }
}

/** Activities that record what they are asked and never settle: a dry run starts nothing real. */
function recordingActivities(): ReconcileActivities {
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined)
  return { planBatch: () => never(), runTask: () => never(), mergeHead: () => never(), ask: () => never() }
}

/** Runs `use` on a reconciler over a copy of the milestone log (its writer lock left behind), with activities that never run. */
function overCopy<T>(milestoneDir: string, options: Omit<ReconcilerOptions, 'log' | 'activities' | 'adopt' | 'planner'>, use: (reconciler: Reconciler, copy: string) => T): T {
  const copy = mkdtempSync(join(tmpdir(), 'cswarm-tick-'))
  try {
    cpSync(milestoneDir, copy, { recursive: true, filter: source => !source.endsWith(`/${WRITER_LOCK_FILE}`) })
    const log = openEventLog(copy, { runId: 'dry-run-tick' })
    try {
      // Intents a live process holds open are its own: a dry run neither settles nor re-runs them.
      // A planning attempt's deadline never fires either: no timer outlives the dry run.
      const idle: ActivityClock = { now: () => Date.now(), sleep: () => new Promise<void>(() => undefined) }
      return use(openReconciler({ log, activities: recordingActivities(), adopt: false, planner: { clock: idle }, ...options }), copy)
    } finally {
      log.close()
    }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

/**
 * `milestone tick --dry-run`: one tick over a copy of the milestone log (its writer lock left
 * behind), with activities that never run. Reports what a tick would start; the milestone's own log
 * is never written.
 */
export function dryRunTick(milestoneDir: string, options: { maxSlots?: number; failureScope?: FailureScope } = {}): TickReport {
  return overCopy(milestoneDir, options, reconciler => reconciler.tick())
}

/**
 * `status --milestone`: the ready set ranked as the scheduler ranks it (rank, critical path,
 * overdue), read over a copy of the milestone log without a tick; the milestone's own log is never written.
 */
export function milestoneRank(milestoneDir: string, options: { failureScope?: FailureScope; maxWait?: number } = {}): MilestoneRankReport {
  return overCopy(milestoneDir, options, (reconciler, copy) => ({ milestone: loadMilestone(copy)?.status ?? null, ready: reconciler.ranked() }))
}
