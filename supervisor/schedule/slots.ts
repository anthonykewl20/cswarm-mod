// v0.2 E5.3 (#48) · worker slots with a Zuul-style adaptive window (design §3.7). `max_slots`
// (default 3, configurable) caps the window; the window starts at min(3, max_slots), grows by 1 per
// clean merge (up to max_slots) and halves on a failure or a rate limit, with a floor of 1. A
// shrink never stops a running task: it only holds new starts until enough slots are released.
//
// Each held slot owns one AbortController; aborting signals the task, and the slot stays held until
// the task releases it.
//
// The ready-set contract (#46): ready tasks may share footprint keys, so the caller starts ONE task,
// marks it started and recomputes the ready-set. `nextToStart` returns at most one task for that
// reason, and `fillSlots` loops over it, never over a whole ready-set.
//
// Admission reservation (#178). Given a priority input (#50), the pick walks the eligible set in
// rank order instead of taking the ready-set in graph order. An overdue task that cannot start (a
// running task holds one of its footprint keys, or a higher-ranked overdue task reserved one)
// reserves its footprint: no task ranked below it starts if it shares a reserved key. The tasks
// that hold its keys drain and it starts next; tasks that share no reserved key still take the free
// slots meanwhile. A task that is not overdue reserves nothing.
//
// Starvation bound (N slots, `reservationBound`). Count scheduler ticks: each tick releases the
// slots of the tasks that finished, then fills the free slots, and `now` advances by at least 1 per
// tick and per start. Let D bound how many ticks a task holds its footprint, from its start until it
// stops holding it: the slot (freed no later than the footprint) plus any GATED, IN_QUEUE or
// RETRYING time after it. Let no failure or rate limit shrink the window, and a task Z become
// eligible at tick t with E tasks eligible then (Z included). Z starts by tick
// `t + max_wait + (E + 1) * D`, whatever N:
//   - Z is overdue by tick t + max_wait (its age grows by at least 1 a tick);
//   - from then on only the K <= E - 1 overdue tasks ranked above Z (eligible at t already) may
//     start holding a key of Z or take a slot ahead of it; every other task ranks below Z;
//   - the tasks holding Z's keys when it went overdue release them within D ticks, and each of the
//     K tasks above delays Z by at most D more (it holds Z's keys, or took the slot Z was due);
//   - a footprint can outlive its slot, so tasks that share no reserved key may fill every slot
//     before Z's keys free up: Z then waits at most one more D for a slot. (With slot and
//     footprint always released on one tick this term vanishes, but the bound keeps it.)
//
// Deterministic: no clock, no randomness; the same event sequence always gives the same windows.

import { CswarmError } from '../support'
import { eligibleSet, readySet } from './dag'
import type { ReadyProjection, TaskDag } from './dag'
import { rankReady } from './priority'
import type { PriorityInput } from './priority'

export const DEFAULT_MAX_SLOTS = 3
/** The window a run starts at, before any merge or failure (capped at max_slots). */
export const INITIAL_WINDOW = 3

/** What moves the window: a clean merge grows it, a failure or a rate limit halves it. */
export type SlotEvent = 'merged' | 'failed' | 'rate_limited'

/** The window after `event`: +1 per clean merge up to `maxSlots`, halved (floor 1) on a failure or rate limit. */
export function nextWindow(window: number, event: SlotEvent, maxSlots: number): number {
  if (event === 'merged') return Math.min(maxSlots, window + 1)
  return Math.max(1, Math.floor(window / 2))
}

export type Slot = {
  readonly taskId: string
  /** Aborted by `SlotWindow.abort` / `abortAll`; the task stops and then releases its slot. */
  readonly signal: AbortSignal
}

export type SlotWindowOptions = { maxSlots?: number }

export class SlotWindow {
  private max: number
  private current: number
  /** task_id -> its slot's controller, for every held slot. */
  private readonly held = new Map<string, AbortController>()

  constructor(options: SlotWindowOptions = {}) {
    const max = options.maxSlots ?? DEFAULT_MAX_SLOTS
    if (!Number.isSafeInteger(max) || max < 1) throw new CswarmError('USAGE', `max_slots must be a positive integer, got ${max}`)
    this.max = max
    this.current = Math.min(INITIAL_WINDOW, max)
  }

  get maxSlots(): number {
    return this.max
  }

  /**
   * A new cap (#76, the milestone policy's max_slots): a lower one shrinks the window to it at once
   * (held slots are never revoked), a higher one lets the window grow on merges up to it.
   */
  setMaxSlots(max: number): void {
    if (!Number.isSafeInteger(max) || max < 1) throw new CswarmError('USAGE', `max_slots must be a positive integer, got ${max}`)
    this.max = max
    this.current = Math.min(this.current, max)
  }

  /** How many tasks may hold a slot right now. */
  get window(): number {
    return this.current
  }

  get activeCount(): number {
    return this.held.size
  }

  /** Slots a new task may take now: 0 while a shrunk window is still below the running count. */
  get free(): number {
    return Math.max(0, this.current - this.held.size)
  }

  activeTaskIds(): string[] {
    return [...this.held.keys()].sort()
  }

  has(taskId: string): boolean {
    return this.held.has(taskId)
  }

  /** Applies one event and returns the new window. Held slots are never revoked by a shrink. */
  record(event: SlotEvent): number {
    this.current = nextWindow(this.current, event, this.maxSlots)
    return this.current
  }

  /**
   * Takes a slot for `taskId` synchronously. Throws DUPLICATE_ACTIVE_TASK when the task already
   * holds one, MAX_CONCURRENCY_EXCEEDED when the window is full.
   */
  acquire(taskId: string): Slot {
    if (this.held.has(taskId)) throw new CswarmError('DUPLICATE_ACTIVE_TASK', `task ${taskId} already holds a worker slot`)
    if (this.held.size >= this.current) {
      throw new CswarmError('MAX_CONCURRENCY_EXCEEDED', `${this.held.size} of ${this.current} worker slots are in use (window ${this.current} of max ${this.maxSlots}: ${this.activeTaskIds().join(', ')})`)
    }
    const controller = new AbortController()
    this.held.set(taskId, controller)
    return { taskId, signal: controller.signal }
  }

  /** Frees the task's slot (no abort). Returns false when it held none. */
  release(taskId: string): boolean {
    return this.held.delete(taskId)
  }

  /** Signals the task's slot to abort; the slot stays held until released. Returns false when it held none. */
  abort(taskId: string, reason?: unknown): boolean {
    const controller = this.held.get(taskId)
    if (controller === undefined) return false
    controller.abort(reason)
    return true
  }

  /** Signals every held slot to abort (in task-id order). */
  abortAll(reason?: unknown): void {
    for (const id of this.activeTaskIds()) this.abort(id, reason)
  }
}

/** What the admission walk decided: the task to start (if any) and the overdue tasks reserving their footprint ahead of it. */
export type Admission = {
  task_id: string | undefined
  /** Overdue tasks ranked above the pick that cannot start, in rank order; their footprint keys are reserved. */
  reserved: string[]
}

/**
 * The admission walk (header): ranks the eligible set with `rankReady` and returns the first task
 * that is ready, holds no slot and shares no key reserved by an overdue task ranked above it. Every
 * eligible task needs a `ready_since` (`trackReadySince`); else PriorityError
 * (INVALID_PRIORITY_INPUT). Pure.
 */
export function admitNext(dag: TaskDag, projection: ReadyProjection, priority: PriorityInput, holding: (taskId: string) => boolean = () => false): Admission {
  const ready = new Set(readySet(dag, projection))
  const reservedKeys = new Set<string>()
  const reserved: string[] = []
  for (const entry of rankReady(dag, eligibleSet(dag, projection), priority)) {
    const footprint = dag.nodes.get(entry.task_id)?.footprint ?? []
    if (ready.has(entry.task_id) && !holding(entry.task_id) && !footprint.some(key => reservedKeys.has(key))) return { task_id: entry.task_id, reserved }
    if (!entry.overdue) continue
    reserved.push(entry.task_id)
    for (const key of footprint) reservedKeys.add(key)
  }
  return { task_id: undefined, reserved }
}

/**
 * The one task to start next when a slot is free, else undefined. Without `priority`, the first of
 * the ready-set; with it, the admission walk's pick (`admitNext`), which honours reservations.
 * Never more than one, because ready tasks may share footprint keys (#46): start it, mark it
 * started in the projection, and ask again.
 */
export function nextToStart(dag: TaskDag, projection: ReadyProjection, slots: SlotWindow, priority?: PriorityInput): string | undefined {
  if (slots.free === 0) return undefined
  if (priority !== undefined) return admitNext(dag, projection, priority, id => slots.has(id)).task_id
  return readySet(dag, projection).find(id => !slots.has(id))
}

/**
 * With N slots, the latest tick a task starts at, counted from the tick it became eligible:
 * `max_wait + (E + 1) * D`, given `max_wait`, E tasks (itself included) eligible then, and D the
 * most ticks a task holds its footprint from its start (its slot, freed no later, plus any GATED,
 * IN_QUEUE or RETRYING time). Assumptions and argument in the header; independent of N.
 */
export function reservationBound(maxWait: number, eligibleAtEntry: number, maxRunTicks: number): number {
  return Math.max(0, maxWait) + (Math.max(1, eligibleAtEntry) + 1) * Math.max(0, maxRunTicks)
}

/**
 * Starts ready tasks one at a time until the window is full or nothing may start. `start` must take
 * the task's slot (as SpawnGate.admit does, synchronously) and return the projection with the task
 * started; the ready-set is recomputed against it before the next pick. `priority`, when given, is
 * asked before every pick for that projection's input (advance `now`, re-track `ready_since`), and
 * the picks honour reservations. Returns the started ids. Throws USAGE when `start` takes no slot or
 * leaves the task waiting to start.
 */
export function fillSlots(dag: TaskDag, projection: ReadyProjection, slots: SlotWindow, start: (taskId: string) => ReadyProjection, priority?: (current: ReadyProjection) => PriorityInput): string[] {
  const started: string[] = []
  let current = projection
  const pick = (): string | undefined => nextToStart(dag, current, slots, priority?.(current))
  for (let id = pick(); id !== undefined; id = pick()) {
    current = start(id)
    if (!slots.has(id)) throw new CswarmError('USAGE', `start(${id}) took no slot`)
    if (readySet(dag, current).includes(id)) throw new CswarmError('USAGE', `start(${id}) left the task waiting to start`)
    started.push(id)
  }
  return started
}
