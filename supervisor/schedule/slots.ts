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
// Deterministic: no clock, no randomness; the same event sequence always gives the same windows.

import { CswarmError } from '../support'
import { readySet } from './dag'
import type { ReadyProjection, TaskDag } from './dag'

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
  readonly maxSlots: number
  private current: number
  /** task_id -> its slot's controller, for every held slot. */
  private readonly held = new Map<string, AbortController>()

  constructor(options: SlotWindowOptions = {}) {
    const max = options.maxSlots ?? DEFAULT_MAX_SLOTS
    if (!Number.isSafeInteger(max) || max < 1) throw new CswarmError('USAGE', `max_slots must be a positive integer, got ${max}`)
    this.maxSlots = max
    this.current = Math.min(INITIAL_WINDOW, max)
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

/**
 * The one task to start next: the first of the ready-set when a slot is free, else undefined.
 * Never more than one, because ready tasks may share footprint keys (#46): start it, mark it
 * started in the projection, and ask again.
 */
export function nextToStart(dag: TaskDag, projection: ReadyProjection, slots: SlotWindow): string | undefined {
  if (slots.free === 0) return undefined
  return readySet(dag, projection).find(id => !slots.has(id))
}

/**
 * Starts ready tasks one at a time until the window is full or nothing is ready. `start` must take
 * the task's slot (as SpawnGate.admit does, synchronously) and return the projection with the task
 * started; the ready-set is recomputed against it before the next pick. Returns the started ids.
 * Throws USAGE when `start` takes no slot or leaves the task waiting to start.
 */
export function fillSlots(dag: TaskDag, projection: ReadyProjection, slots: SlotWindow, start: (taskId: string) => ReadyProjection): string[] {
  const started: string[] = []
  let current = projection
  for (let id = nextToStart(dag, current, slots); id !== undefined; id = nextToStart(dag, current, slots)) {
    current = start(id)
    if (!slots.has(id)) throw new CswarmError('USAGE', `start(${id}) took no slot`)
    if (readySet(dag, current).includes(id)) throw new CswarmError('USAGE', `start(${id}) left the task waiting to start`)
    started.push(id)
  }
  return started
}
