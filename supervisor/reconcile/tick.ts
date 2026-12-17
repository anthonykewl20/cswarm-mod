// v0.2 E5.7 (#52) · the level-triggered reconciler (design §3.4, audit F12). One tick:
//   load the projection (the milestone log) and the git refs it needs, compute the actions that are
//   missing, start them through activities, and sleep until the next event or timer.
// The tick is idempotent and keeps no state outside the log: two ticks with no new event between
// them start nothing new and write nothing, and a restart is just the next tick of a new process.
//
// What a tick reconciles, in order, until nothing changes (a fixpoint):
//   1. adopt: an activity intent the log leaves open with no effect running here (a dead process's)
//      is settled. A merge is adopted when git has its commit (`git.mergeCommitOf`), else it and every
//      other step is settled FAILED ACTIVITY_NOT_APPLIED (TRANSIENT) and runs again;
//   2. results: a finished run or merge has its recorded outcomes applied to the task machine; a
//      failed one climbs the retry ladder (RETRY_FRESH, then QUARANTINE);
//   3. control: the milestone starts (APPROVED -> RUNNING) and pauses or resumes with the usage
//      window (PAUSED_UNTIL, runtime/pause.ts); unbatched READY tickets are batched (milestone/
//      batcher.ts over milestone/hints.ts `ledgerHints`); planned batches become tasks (PLANNED);
//      a QUARANTINED or NEEDS_USER task stops its failure cone (schedule/cones.ts); tasks whose
//      dependencies merged become READY, due retries READY again; tickets follow their tasks;
//   4. launch: unplanned batches are planned, ready tasks start within the slot window
//      (schedule/slots.ts `fillSlots`, ranked by schedule/priority.ts with `trackReadySince`, over the
//      DAG ready-set of schedule/dag.ts and schedule/footprint.ts keys, parked cones held back), the
//      merge queue's head merges (one at a time), and pending questions are asked.
//
// Activities are ports (`ReconcileActivities`): the executor (#41), the merge queue (E6) and the
// planner (#64) plug in there. Every one runs journaled (kernel/journal.ts) under
// `task:<id>:attempt:<n>:<step>` (a batch plans under its batch id), and returns what happened; it
// never writes task or milestone events itself: the reconciler is the log's only writer of those.
// A run or merge result is a list of task outcomes, checked against the task table before it is
// recorded, so a recorded result always applies. What runs in this process (an in-flight map of
// promises and slot signals) is execution, not state: on a restart it is gone, and step 1 settles it.
//
// Derived from the log on every tick, never stored: the slot window (+1 per MERGED, halved per
// failure outcome or PAUSED_UNTIL), each task's `ready_since` (the seq it last became eligible:
// entered QUEUED/READY or its last dependency merged), the merge queue's order (the seq a task
// entered IN_QUEUE), the batch ids in use and the pause in force.

import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ErrorClass } from '../../shared/errors'
import type { CswarmEvent } from '../../shared/events'
import { SAFE_TASK_ID } from '../../shared/schemas'
import { applyTaskTransition, isTaskAwaitingStart, nextStatuses, planTaskTransition, taskOutcomeProblem } from '../../shared/status'
import type { MilestoneStatus, TaskFailure, TaskOutcome, TaskState, TaskStatus, TicketStatus } from '../../shared/status'
import { openTaskMachine } from '../exec/task-machine'
import { openJournal, parseJournalKey } from '../kernel/journal'
import type { JournalEntry } from '../kernel/journal'
import { openEventLog, readEventLog, WRITER_LOCK_FILE } from '../kernel/log'
import type { EventLog } from '../kernel/log'
import { TASK_TRANSITION_KIND, TICKET_BATCHED_KIND } from '../kernel/project'
import { planBatches } from '../milestone/batcher'
import { ledgerHints } from '../milestone/hints'
import { openMilestoneModel } from '../milestone/model'
import type { TicketRecord } from '../milestone/model'
import { systemClock } from '../runtime/activity'
import type { ActivityClock } from '../runtime/activity'
import { PAUSE_EVENT_KIND, pauseStateOf } from '../runtime/pause'
import type { PauseState } from '../runtime/pause'
import { DEFAULT_FAILURE_SCOPE, parkedTasks, planFailureCone } from '../schedule/cones'
import type { FailureScope } from '../schedule/cones'
import { buildDag, eligibleSet } from '../schedule/dag'
import type { ReadyProjection, TaskDag } from '../schedule/dag'
import { footprintKeys } from '../schedule/footprint'
import type { FootprintLedgerRow } from '../schedule/footprint'
import { trackReadySince } from '../schedule/priority'
import type { PriorityInput } from '../schedule/priority'
import { fillSlots, SlotWindow } from '../schedule/slots'
import { CswarmError, messageOf } from '../support'
import { attemptWorkerId } from '../worktree-manager'

/** Journal steps the reconciler owns; any other open intent (a worker's worktree, a git step) is left to its owner. */
export const RECONCILE_STEPS = { plan: 'plan', run: 'run', merge: 'merge', ask: 'ask', askPlan: 'ask-plan' } as const

/** A TRANSIENT failure runs again at most this many times before it is handled as the task's own. */
export const MAX_TRANSIENT_RERUNS = 3

/** Fixpoint guard: a tick that keeps changing past this many rounds is a reconciler bug. */
const MAX_ROUNDS = 1_000

const DIGEST_MAX = 500

/** A task as the planner returns it. `deps` are task ids of this or an earlier planned batch. */
export type PlannedTask = {
  task_id: string
  deps?: string[]
  edit_targets: string[]
  read_only_refs?: string[]
  exclusive_resources?: string[]
  generated_files?: string[]
  /** The ticket it implements; a batch whose tasks name none counts every task for every ticket. */
  ticket?: number
  /** Today's architectural risk score (priority tie-break). */
  risk?: number
}

export type BatchPlanResult = { tasks: PlannedTask[] }

/** A run or merge result: the task outcomes, in order, that take the task out of the activity's statuses. */
export type TaskResult = { outcomes: TaskOutcome[] }

export type ReconcileContext = { signal: AbortSignal }

export type ReconcileActivities = {
  /** Plans a batch into tasks (the planner, #64). */
  planBatch(input: { batch: string; tickets: TicketRecord[] }, ctx: ReconcileContext): Promise<BatchPlanResult>
  /** Runs one worker attempt and its gates (the executor, #41); `ctx.signal` is the task's slot signal. */
  runTask(input: { task_id: string; batch: string; attempt: number; worker_id: string }, ctx: ReconcileContext): Promise<TaskResult>
  /** Merges the merge queue's head (E6). */
  mergeHead(input: { task_id: string; attempt: number }, ctx: ReconcileContext): Promise<TaskResult>
  /** Asks the person a pending question (a task or a batch plan that needs them). */
  ask(input: { subject: string; kind: 'task' | 'batch'; attempt: number; failure?: TaskFailure }, ctx: ReconcileContext): Promise<unknown>
}

/** The git refs a tick reads: the merge commit an attempt landed, if any. */
export type ReconcileGit = { mergeCommitOf(taskId: string, attempt: number): string | undefined }

export type ReconcilerOptions = {
  /** The milestone log, opened by the caller (its single writer). */
  log: EventLog
  activities: ReconcileActivities
  git?: ReconcileGit
  /** verify/ledger.tsv rows for the footprints (default none). */
  ledgerRows?: readonly FootprintLedgerRow[]
  /** The slot window's cap (schedule/slots.ts default 3). */
  maxSlots?: number
  failureScope?: FailureScope
  /** Priority's aging threshold (schedule/priority.ts default). */
  maxWait?: number
  clock?: ActivityClock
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
  window: number
}

export type RunReport = { ticks: number; aborted: boolean; last: TickReport }

export type Reconciler = {
  tick(): TickReport
  /** Ticks, then sleeps until an activity settles or the timer fires, until nothing is left to wait for or `signal` aborts. */
  run(signal?: AbortSignal): Promise<RunReport>
  inFlight(): string[]
}

type Planned = PlannedTask & { batch: string }
type Flight = { promise: Promise<void>; controller?: AbortController }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function interrupted(key: string): CswarmError {
  return new CswarmError('ACTIVITY_NOT_APPLIED', `${key} was left open by a process that stopped; its effect did not land, so it runs again`)
}

/** A plan result checked against the tasks already planned: ids new and safe, paths strings, the joint graph acyclic. */
function checkPlan(batch: string, value: unknown, planned: ReadonlyMap<string, Planned>): BatchPlanResult {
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
    tasks.push(raw as unknown as PlannedTask)
  }
  try {
    buildDag([...planned.values(), ...tasks].map(task => ({ task_id: task.task_id, deps: task.deps ?? [], footprint: [] })))
  } catch (error) {
    return fail(messageOf(error))
  }
  return { tasks }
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
  return { outcomes: value.outcomes as TaskOutcome[] }
}

function failureOfEntry(entry: JournalEntry | undefined, fallback: string): TaskFailure {
  const failure = entry?.failure
  const errorClass = failure !== undefined && (Object.values(ErrorClass) as string[]).includes(failure.class) ? (failure.class as ErrorClass) : ErrorClass.SYSTEMIC
  const code = failure?.code ?? fallback
  const digest = (failure?.message ?? fallback).slice(0, DIGEST_MAX)
  return { class: errorClass, code, digest }
}

/** Opens the reconciler over an open milestone log; everything it knows is read from that log. */
export function openReconciler(options: ReconcilerOptions): Reconciler {
  const { log, activities } = options
  const clock = options.clock ?? systemClock
  const scope = options.failureScope ?? DEFAULT_FAILURE_SCOPE
  const rows = options.ledgerRows ?? []
  const history = [...readEventLog(log.dir)]
  const machine = openTaskMachine(log, history)
  const model = openMilestoneModel(log, history)
  const journal = openJournal(log)
  const slots = new SlotWindow(options.maxSlots === undefined ? {} : { maxSlots: options.maxSlots })
  const flights = new Map<string, Flight>()

  // ---- the log, folded (derived facts; rebuilt from the log by every new reconciler) ----
  let seen = 0
  const transitions = new Map<string, number>()
  /** Task -> status -> the task's transition count when it last entered that status. */
  const entered = new Map<string, Map<TaskStatus, number>>()
  const awaitSince = new Map<string, number>()
  const mergedAt = new Map<string, number>()
  const queuedAt = new Map<string, number>()
  const usedBatchIds = new Set<string>()
  const failures = new Map<string, number>()
  const planned = new Map<string, Planned>()
  const plannedBatches = new Set<string>()
  let pause: PauseState | undefined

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
      if (isTaskAwaitingStart(to) && (from === null || !isTaskAwaitingStart(from))) awaitSince.set(id, event.seq)
      if (to === 'MERGED') {
        mergedAt.set(id, event.seq)
        slots.record('merged')
      } else if (isRecord(data.outcome) && 'failure' in data.outcome) {
        slots.record('failed')
      }
      if (to === 'IN_QUEUE') queuedAt.set(id, event.seq)
    } else if (event.kind === TICKET_BATCHED_KIND && typeof data.batch === 'string') {
      usedBatchIds.add(data.batch)
    } else if (event.kind === PAUSE_EVENT_KIND) {
      const next = pauseStateOf([event])
      if (next !== undefined) pause = next
      slots.record('rate_limited')
    } else if (event.kind === 'ACTIVITY_FAILED') {
      failures.set(event.key, (failures.get(event.key) ?? 0) + 1)
    } else if (event.kind === 'ACTIVITY_DONE') {
      const parts = parseJournalKey(event.key)
      if (parts?.step === RECONCILE_STEPS.plan && isRecord(data.result) && Array.isArray(data.result.tasks)) {
        plannedBatches.add(parts.taskId)
        for (const task of data.result.tasks as PlannedTask[]) planned.set(task.task_id, { ...task, batch: parts.taskId })
      }
    }
  }
  for (const event of history) fold(event)
  const catchUp = (): void => {
    for (const event of readEventLog(log.dir, { since: seen })) fold(event)
  }

  // ---- views ----
  const states = (): Record<string, TaskState> => machine.states()
  const isPaused = (): boolean => pause !== undefined && pause.until > clock.now()
  const keyOf = (id: string, attempt: number, step: string): string => `task:${id}:attempt:${attempt}:${step}`
  const retryable = (key: string, entry: JournalEntry | undefined): boolean => entry?.state === 'FAILED' && entry.failure?.class === ErrorClass.TRANSIENT && (failures.get(key) ?? 0) <= MAX_TRANSIENT_RERUNS

  let dagCache: { size: number; dag: TaskDag } | undefined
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
      () => undefined,
    )
    const promise = settled.finally(() => {
      flights.delete(key)
      onSettle?.()
    })
    flights.set(key, { promise, ...(controller === undefined ? {} : { controller }) })
  }

  /** A failed run climbs the ladder: RETRY_FRESH while it may, then QUARANTINE. */
  function climb(id: string, state: TaskState, failure: TaskFailure): void {
    if (state.ladder_step < 2) {
      machine.apply(id, { type: 'RETRY_FRESH', failure })
      return
    }
    // The ladder is spent. IN_QUEUE has no move to QUARANTINED: it goes through RETRYING.
    if (state.status === 'IN_QUEUE') machine.apply(id, { type: 'RETRY_FRESH', failure })
    machine.apply(id, { type: 'QUARANTINE', failure })
  }

  function applyRecorded(id: string, state: TaskState, anchor: TaskStatus, entry: JournalEntry): void {
    const outcomes = isRecord(entry.result) && Array.isArray(entry.result.outcomes) ? (entry.result.outcomes as TaskOutcome[]) : []
    const base = entered.get(id)?.get(anchor) ?? state.transitions
    for (const outcome of outcomes.slice(Math.max(0, state.transitions - base))) machine.apply(id, outcome)
    const after = machine.state(id) as TaskState
    if (after.status === state.status && after.transitions === state.transitions) {
      // A DONE record with no outcome left to apply and the task still where it was: the result is lost.
      climb(id, after, { class: ErrorClass.TASK_FAULT, code: 'INVALID_ACTIVITY_RESULT', digest: `${entry.key} is done but left the task ${after.status}` })
    }
  }

  function adopt(): void {
    for (const entry of journal.unresolved()) {
      if (flights.has(entry.key)) continue
      const parts = parseJournalKey(entry.key)
      if (parts === undefined || !(Object.values(RECONCILE_STEPS) as string[]).includes(parts.step)) continue
      const commit = parts.step === RECONCILE_STEPS.merge ? options.git?.mergeCommitOf(parts.taskId, parts.attempt) : undefined
      if (commit !== undefined) journal.settle(entry.key, { state: 'DONE', result: { outcomes: [{ type: 'MERGED', commit }] } })
      else journal.settle(entry.key, { state: 'FAILED', error: interrupted(entry.key) })
    }
  }

  function results(): void {
    for (const [id, state] of Object.entries(states())) {
      if (state.status === 'RUNNING' || state.status === 'GATED') {
        const key = keyOf(id, state.attempt, RECONCILE_STEPS.run)
        if (flights.has(key)) continue
        const entry = journal.entry(key)
        if (entry?.state === 'DONE') applyRecorded(id, state, 'RUNNING', entry)
        else if (entry?.state === 'FAILED') climb(id, state, failureOfEntry(entry, 'ACTIVITY_FAILED'))
        else if (entry === undefined) climb(id, state, failureOfEntry(undefined, 'ACTIVITY_NOT_APPLIED'))
      } else if (state.status === 'IN_QUEUE') {
        const key = keyOf(id, state.attempt, RECONCILE_STEPS.merge)
        if (flights.has(key)) continue
        const entry = journal.entry(key)
        if (entry?.state === 'DONE') applyRecorded(id, state, 'IN_QUEUE', entry)
        else if (entry?.state === 'FAILED' && !retryable(key, entry)) climb(id, state, failureOfEntry(entry, 'ACTIVITY_FAILED'))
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
    const batchTasks = [...planned.values()].filter(task => task.batch === ticket.batch)
    const tagged = batchTasks.some(task => task.ticket !== undefined)
    return tagged ? batchTasks.filter(task => task.ticket === ticket.number) : batchTasks
  }

  function control(): { launch: boolean; parked: Map<string, string> } {
    const milestone = model.state()
    if (milestone === null) return { launch: false, parked: new Map() }
    if (milestone.status === 'APPROVED') setMilestone('RUNNING', 'reconciler started')
    if (isPaused()) setMilestone('PAUSED', pause?.reason)
    else if (model.state()?.status === 'PAUSED') setMilestone('RUNNING', 'pause ended')
    const running = model.state()?.status === 'RUNNING'

    // Batches for unbatched READY tickets (only while running: approval gates the work).
    if (running) {
      const ledger = model.state() as NonNullable<ReturnType<typeof model.state>>
      for (const batch of planBatches(Object.values(ledger.tickets), ledgerHints(ledger), usedBatchIds).batches) model.assignBatch(batch.tickets, batch.id)
    }

    // Planned batches become tasks; their tickets start running.
    const tickets = Object.values((model.state() as NonNullable<ReturnType<typeof model.state>>).tickets)
    for (const [batch, members] of batchesOf(tickets)) {
      const key = keyOf(batch, 1, RECONCILE_STEPS.plan)
      if (plannedBatches.has(batch)) {
        for (const task of planned.values()) if (task.batch === batch && machine.state(task.task_id) === undefined) machine.apply(task.task_id, { type: 'PLANNED' })
        for (const ticket of members) {
          if (ticket.status !== 'READY' && ticket.status !== 'PLANNING') continue
          moveTicket(ticket.number, 'PLANNING')
          moveTicket(ticket.number, 'RUNNING', `batch ${batch} planned`)
        }
      } else if (!flights.has(key)) {
        const entry = journal.entry(key)
        if (entry?.state === 'FAILED' && !retryable(key, entry)) for (const ticket of members) moveTicket(ticket.number, 'NEEDS_USER', `batch ${batch} plan failed: ${entry.failure?.code ?? 'ERROR'}`)
      }
    }

    // Failure cones, readiness and due retries.
    const graph = dag()
    let current = states()
    let ends = false
    for (const id of graph.order) {
      const status = current[id]?.status
      if (status !== 'QUARANTINED' && status !== 'NEEDS_USER') continue
      const cone = planFailureCone(graph, { task_states: current }, id, scope)
      for (const member of cone.cancel) {
        machine.apply(member, { type: 'CANCEL', reason: cone.reason })
        slots.abort(member, cone.reason)
        for (const [key, flight] of flights) if (parseJournalKey(key)?.taskId === member) flight.controller?.abort(cone.reason)
      }
      ends ||= cone.ends_milestone
      current = states()
    }
    if (ends) setMilestone('FAILED', 'a task failed under failure_scope milestone')
    const parked = parkedTasks(graph, { task_states: current }, scope)
    for (const id of eligibleSet(graph, { task_states: current })) if (current[id]?.status === 'QUEUED' && !parked.has(id)) machine.apply(id, { type: 'DEPS_MERGED' })
    for (const [id, state] of Object.entries(current)) if (state.status === 'RETRYING' && !parked.has(id)) machine.apply(id, { type: 'RETRY_READY' })

    // Tickets follow their tasks.
    current = states()
    for (const ticket of Object.values((model.state() as NonNullable<ReturnType<typeof model.state>>).tickets)) {
      if ((ticket.status !== 'RUNNING' && ticket.status !== 'IN_QUEUE') || ticket.batch === null || !plannedBatches.has(ticket.batch)) continue
      const statuses = tasksOfTicket(ticket).map(task => current[task.task_id]?.status)
      if (statuses.includes('QUARANTINED')) moveTicket(ticket.number, 'QUARANTINED', 'a task was quarantined')
      else if (statuses.includes('NEEDS_USER')) moveTicket(ticket.number, 'NEEDS_USER', 'a task needs the user')
      else if (statuses.every(status => status === 'MERGED')) {
        moveTicket(ticket.number, 'IN_QUEUE')
        moveTicket(ticket.number, 'DONE', 'every task merged')
      } else if (statuses.every(status => status === 'MERGED' || status === 'IN_QUEUE')) moveTicket(ticket.number, 'IN_QUEUE')
    }
    return { launch: model.state()?.status === 'RUNNING' && !isPaused(), parked }
  }

  function launchPlans(): void {
    const tickets = Object.values((model.state() as NonNullable<ReturnType<typeof model.state>>).tickets)
    for (const [batch, members] of batchesOf(tickets)) {
      const key = keyOf(batch, 1, RECONCILE_STEPS.plan)
      if (plannedBatches.has(batch) || flights.has(key) || launchedThisTick.has(key)) continue
      if (!members.every(ticket => ticket.status === 'READY' || ticket.status === 'PLANNING')) continue
      const entry = journal.entry(key)
      if (entry !== undefined && !retryable(key, entry)) continue
      for (const ticket of members) moveTicket(ticket.number, 'PLANNING', `batch ${batch} planning`)
      const input = { batch, tickets: members.map(ticket => model.ticket(ticket.number) as TicketRecord) }
      launch(key, async signal => checkPlan(batch, await activities.planBatch(input, { signal }), planned))
    }
  }

  function launchRuns(parked: ReadonlyMap<string, string>): void {
    const graph = dag()
    const view = (): ReadyProjection => {
      const out: Record<string, TaskState> = {}
      for (const [id, state] of Object.entries(states())) if (!parked.has(id)) out[id] = state
      return { task_states: out }
    }
    const since = (projection: ReadyProjection): Map<string, number> => {
      const derived = new Map<string, number>()
      for (const id of eligibleSet(graph, projection)) {
        const deps = graph.nodes.get(id)?.deps ?? []
        derived.set(id, Math.max(awaitSince.get(id) ?? 0, ...deps.map(dep => mergedAt.get(dep) ?? 0)))
      }
      return derived
    }
    const priority = (projection: ReadyProjection): PriorityInput => {
      const now = log.nextSeq
      const risk = new Map([...planned.values()].filter(task => task.risk !== undefined).map(task => [task.task_id, task.risk as number]))
      return { now, ready_since: trackReadySince(since(projection), graph, projection, now), risk, ...(options.maxWait === undefined ? {} : { max_wait: options.maxWait }) }
    }
    fillSlots(
      graph,
      view(),
      slots,
      id => {
        const slot = slots.acquire(id)
        const attempt = (machine.state(id)?.attempt ?? 0) + 1
        const state = machine.apply(id, { type: 'STARTED', worker_id: attemptWorkerId(id, attempt) })
        const input = { task_id: id, batch: (planned.get(id) as Planned).batch, attempt, worker_id: attemptWorkerId(id, attempt) }
        launch(
          keyOf(id, attempt, RECONCILE_STEPS.run),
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
    const key = keyOf(head.task_id, head.attempt, RECONCILE_STEPS.merge)
    if (flights.has(key) || launchedThisTick.has(key)) return
    const entry = journal.entry(key)
    if (entry !== undefined && !retryable(key, entry)) return
    launch(key, async signal => checkResult(head.task_id, head, ['IN_QUEUE'], await activities.mergeHead({ task_id: head.task_id, attempt: head.attempt }, { signal })))
  }

  function launchAsks(): void {
    const ask = (key: string, input: Parameters<ReconcileActivities['ask']>[0]): void => {
      if (flights.has(key) || launchedThisTick.has(key)) return
      const entry = journal.entry(key)
      if (entry !== undefined && !retryable(key, entry)) return
      launch(key, signal => activities.ask(input, { signal }))
    }
    for (const [id, state] of Object.entries(states())) {
      if (state.status !== 'NEEDS_USER') continue
      ask(keyOf(id, Math.max(1, state.attempt), RECONCILE_STEPS.ask), { subject: id, kind: 'task', attempt: state.attempt, ...(state.failure === undefined ? {} : { failure: state.failure }) })
    }
    const tickets = Object.values((model.state() as NonNullable<ReturnType<typeof model.state>>).tickets)
    for (const [batch, members] of batchesOf(tickets)) {
      if (plannedBatches.has(batch) || !members.some(ticket => ticket.status === 'NEEDS_USER')) continue
      const plan = journal.entry(keyOf(batch, 1, RECONCILE_STEPS.plan))
      if (plan?.state !== 'FAILED') continue
      ask(keyOf(batch, 1, RECONCILE_STEPS.askPlan), { subject: batch, kind: 'batch', attempt: 1, failure: failureOfEntry(plan, 'ACTIVITY_FAILED') })
    }
  }

  function round(): void {
    catchUp()
    adopt()
    results()
    const { launch: mayLaunch, parked } = control()
    if (model.state() === null) return
    if (mayLaunch) {
      launchPlans()
      launchRuns(parked)
      launchMerge()
    }
    launchAsks()
  }

  function tick(): TickReport {
    const before = log.nextSeq
    launchedThisTick = new Set()
    startedThisTick = []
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

  return { tick, run, inFlight: () => [...flights.keys()].sort() }
}

/** Activities that record what they are asked and never settle: a dry run starts nothing real. */
function recordingActivities(): ReconcileActivities {
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined)
  return { planBatch: () => never(), runTask: () => never(), mergeHead: () => never(), ask: () => never() }
}

/**
 * `milestone tick --dry-run`: one tick over a copy of the milestone log (its writer lock left
 * behind), with activities that never run. Reports what a tick would start; the milestone's own log
 * is never written.
 */
export function dryRunTick(milestoneDir: string, options: { maxSlots?: number; failureScope?: FailureScope } = {}): TickReport {
  const copy = mkdtempSync(join(tmpdir(), 'cswarm-tick-'))
  try {
    cpSync(milestoneDir, copy, { recursive: true, filter: source => !source.endsWith(`/${WRITER_LOCK_FILE}`) })
    const log = openEventLog(copy, { runId: 'dry-run-tick' })
    try {
      return openReconciler({ log, activities: recordingActivities(), ...options }).tick()
    } finally {
      log.close()
    }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}
