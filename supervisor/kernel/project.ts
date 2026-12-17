// v0.2 E2.2 (#10) · projections (design §3.1, §3.2): pure reducers from the event log to the views
// the supervisor and the Mod read. A view is never the truth: delete every cache and replaying the
// log rebuilds it byte for byte.
//
// Pure: this module imports only pure `shared/` code. No fs, no git, no clock, no randomness; a
// reducer never mutates the state or the event it is given (it copies the containers it changes).
//
// The legacy board (`.swarm/board.json`) is logged as BOARD_WRITE events. One board write is one
// group of 1..n events (`part` 0..parts-1, all naming the `write` = the seq of part 0): each carries
// a list of JSON ops (`set`, `del`, `trunc`) against the board of the last complete group. A group
// is applied only once its last part is read, so a crash mid-group leaves the previous board. A
// group whose first op sets the root (`[]`) replaces the board whole (the first write, or a board
// that was edited outside the store). Ops keep key order, so the projected board serializes to the
// very bytes board-store writes.
//
// Views: a single-mission run is a one-batch milestone (§3.1), so the milestone, batch and task
// views are derived from the legacy board for now. MILESTONE_*/TICKET_* (#72) events add their own
// reducers here; a kind this module does not know only advances `seq`.
//
// Task machine (#39): each TASK_TRANSITION event is one v0.2 task move (shared/status.ts
// TaskTransition). `task_states` holds every task's status, attempt and retry-ladder step, folded by
// the same `applyTaskTransition` the machine (supervisor/exec/task-machine.ts) planned the move with,
// so a replayed log never holds a move the table refuses: an illegal one throws INVARIANT, a
// malformed one ProjectionError.

import type { CswarmEvent } from '../../shared/events'
import { applyTaskTransition, TaskOutcomeError } from '../../shared/status'
import type { TaskState } from '../../shared/status'

export const BOARD_WRITE_KIND = 'BOARD_WRITE'
export const TASK_TRANSITION_KIND = 'TASK_TRANSITION'
export const PROJECTION_CACHE_SCHEMA = 'cswarm-projection/1'
/** The most UTF-8 bytes of ops one BOARD_WRITE event carries (the event cap is 256 KiB with its envelope). */
export const BOARD_WRITE_OPS_BUDGET = 192 * 1024

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type JsonObject = { [key: string]: Json }
export type OpPath = (string | number)[]
/** `set` a value (the root when the path is empty), `del` an object key, `trunc` an array to a length. */
export type BoardOp = ['set', OpPath, Json] | ['del', OpPath] | ['trunc', OpPath, number]
export type BoardWriteData = { write: number; part: number; parts: number; ops: BoardOp[] }

export type MilestoneView = { id: string; batches: string[]; updated_at: string }
export type BatchView = {
  id: string
  run_id?: string
  board_status: string
  wave_number: number
  total_waves: number
  base_commit: string
  staging_branch: string
  task_ids: string[]
}
export type TaskView = { task_id: string; batch: string; wave: number; status: string; worker_id: string; depends_on: string[] }
export type Views = { milestone: MilestoneView | null; batch: BatchView | null; tasks: Record<string, TaskView> }

type PendingWrite = { write: number; parts: number; ops: BoardOp[][] }

export type ProjectionState = {
  /** The seq of the last event reduced (0: none). */
  seq: number
  /** The legacy board as of the last complete BOARD_WRITE group; null before the first. */
  board: JsonObject | null
  /** A BOARD_WRITE group still missing parts. */
  pending: PendingWrite | null
  /** v0.2 task machine states by task id, from TASK_TRANSITION events. */
  task_states: Record<string, TaskState>
} & Views

/** The refusal a malformed projection input raises; board-store maps it to a CswarmError. */
export class ProjectionError extends Error {
  readonly code = 'INVALID_EVENT'
  constructor(message: string) {
    super(message)
    this.name = 'ProjectionError'
  }
}

export function emptyProjection(): ProjectionState {
  return { seq: 0, board: null, pending: null, task_states: {}, milestone: null, batch: null, tasks: {} }
}

// ---------------------------------------------------------------------------------------------
// JSON ops

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/** Defines an own data property, so a `__proto__` key stays a key, as JSON.parse makes it. */
function put(container: JsonObject | Json[], key: string | number, value: Json): void {
  Object.defineProperty(container, key, { value, writable: true, enumerable: true, configurable: true })
}

function sameJson(a: Json, b: Json): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i] as Json))
  if (isObject(a)) {
    if (!isObject(b)) return false
    const keys = Object.keys(a)
    const other = Object.keys(b)
    return keys.length === other.length && keys.every((key, i) => other[i] === key && sameJson(a[key] as Json, b[key] as Json))
  }
  return false
}

/** Would deleting the gone keys and appending the new ones leave `after`'s key order? (JS orders integer keys itself.) */
function keyOrderSurvives(before: JsonObject, after: JsonObject): boolean {
  const probe: JsonObject = {}
  for (const key of Object.keys(before)) if (hasOwn(after, key)) put(probe, key, null)
  for (const key of Object.keys(after)) if (!hasOwn(before, key)) put(probe, key, null)
  const got = Object.keys(probe)
  const want = Object.keys(after)
  return got.length === want.length && got.every((key, i) => key === want[i])
}

/** The ops that turn `before` into `after` (both plain JSON), keeping `after`'s key order. */
export function diffJson(before: Json, after: Json, path: OpPath = [], ops: BoardOp[] = []): BoardOp[] {
  if (isObject(before) && isObject(after)) {
    if (!keyOrderSurvives(before, after)) {
      ops.push(['set', path, after])
      return ops
    }
    for (const key of Object.keys(before)) if (!hasOwn(after, key)) ops.push(['del', [...path, key]])
    for (const key of Object.keys(after)) {
      if (hasOwn(before, key)) diffJson(before[key] as Json, after[key] as Json, [...path, key], ops)
      else ops.push(['set', [...path, key], after[key] as Json])
    }
    return ops
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const common = Math.min(before.length, after.length)
    for (let i = 0; i < common; i++) diffJson(before[i] as Json, after[i] as Json, [...path, i], ops)
    for (let i = common; i < after.length; i++) ops.push(['set', [...path, i], after[i] as Json])
    if (after.length < before.length) ops.push(['trunc', path, after.length])
    return ops
  }
  if (!sameJson(before, after)) ops.push(['set', path, after])
  return ops
}

function describePath(path: OpPath): string {
  return `[${path.map(segment => JSON.stringify(segment)).join(', ')}]`
}

function checkOp(op: unknown): BoardOp {
  if (!Array.isArray(op) || typeof op[0] !== 'string' || !Array.isArray(op[1]) || !op[1].every(segment => typeof segment === 'string' || (Number.isSafeInteger(segment) && segment >= 0))) {
    throw new ProjectionError(`malformed board op ${JSON.stringify(op)}`)
  }
  const [name, path] = op as [string, OpPath, unknown]
  if (name === 'set' && op.length === 3) return op as BoardOp
  if (name === 'del' && op.length === 2 && path.length > 0 && typeof path.at(-1) === 'string') return op as BoardOp
  if (name === 'trunc' && op.length === 3 && Number.isSafeInteger(op[2]) && (op[2] as number) >= 0) return op as BoardOp
  throw new ProjectionError(`malformed board op ${JSON.stringify(op)}`)
}

/**
 * Applies ops to `root` without mutating it, or any value an op carries: each container on an op's
 * path is copied once (shallow, key order kept) before it changes. Throws ProjectionError when an
 * op does not fit the document.
 */
export function applyOps(root: Json | null, ops: readonly BoardOp[]): Json | null {
  const fresh = new WeakSet<object>()
  const own = (value: Json | undefined, path: OpPath): JsonObject | Json[] => {
    if (Array.isArray(value)) {
      if (fresh.has(value)) return value
      const copy = value.slice()
      fresh.add(copy)
      return copy
    }
    if (isObject(value)) {
      if (fresh.has(value)) return value
      const copy: JsonObject = {}
      for (const key of Object.keys(value)) put(copy, key, value[key] as Json)
      fresh.add(copy)
      return copy
    }
    throw new ProjectionError(`board op path ${describePath(path)} runs through a ${value === null ? 'null' : typeof value}`)
  }
  const child = (container: JsonObject | Json[], segment: string | number, path: OpPath): Json | undefined => {
    if (Array.isArray(container)) {
      if (typeof segment !== 'number') throw new ProjectionError(`board op path ${describePath(path)} names key ${JSON.stringify(segment)} of an array`)
      return container[segment]
    }
    if (typeof segment !== 'string') throw new ProjectionError(`board op path ${describePath(path)} names index ${segment} of an object`)
    return hasOwn(container, segment) ? container[segment] : undefined
  }
  let doc: Json | null = root
  for (const raw of ops) {
    const op = checkOp(raw)
    const path = op[1]
    if (path.length === 0 && op[0] !== 'trunc') {
      if (op[0] !== 'set') throw new ProjectionError(`board op ${op[0]} needs a path`)
      doc = op[2]
      continue
    }
    const target = op[0] === 'trunc' ? path : path.slice(0, -1)
    doc = own(doc ?? undefined, [])
    let container = doc as JsonObject | Json[]
    for (let i = 0; i < target.length; i++) {
      const segment = target[i] as string | number
      const next = own(child(container, segment, path), path.slice(0, i + 1))
      put(container, segment, next)
      container = next
    }
    if (op[0] === 'trunc') {
      if (!Array.isArray(container) || op[2] > container.length) throw new ProjectionError(`board op trunc ${describePath(path)} to ${op[2]} does not fit`)
      container.length = op[2]
      continue
    }
    const last = path.at(-1) as string | number
    if (Array.isArray(container)) {
      if (typeof last !== 'number' || last > container.length || op[0] !== 'set') throw new ProjectionError(`board op ${op[0]} ${describePath(path)} does not fit an array of ${container.length}`)
      put(container, last, op[2])
    } else if (typeof last !== 'string') {
      throw new ProjectionError(`board op ${op[0]} ${describePath(path)} names index ${last} of an object`)
    } else if (op[0] === 'del') {
      delete container[last]
    } else {
      put(container, last, op[2])
    }
  }
  return doc
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

/** A `set` too big for one event becomes an empty container plus its children, recursively. */
function explode(op: BoardOp, budget: number, out: BoardOp[]): void {
  if (utf8Bytes(JSON.stringify(op)) <= budget) {
    out.push(op)
    return
  }
  if (op[0] === 'set') {
    const [, path, value] = op
    if (Array.isArray(value)) {
      out.push(['set', path, []])
      value.forEach((item, i) => explode(['set', [...path, i], item], budget, out))
      return
    }
    if (isObject(value)) {
      out.push(['set', path, {}])
      for (const key of Object.keys(value)) explode(['set', [...path, key], value[key] as Json], budget, out)
      return
    }
  }
  throw new ProjectionError(`board op ${op[0]} ${describePath(op[1])} is over the ${budget}-byte event budget`)
}

/**
 * The parts of one board write: the ops from `base` (null: none, the board is set whole) to
 * `next`, packed into parts of at most `budget` bytes of ops. Empty when nothing changed.
 */
export function boardWriteParts(base: JsonObject | null, next: JsonObject, budget = BOARD_WRITE_OPS_BUDGET): BoardOp[][] {
  const ops = base === null ? [['set', [], next] as BoardOp] : diffJson(base, next)
  const exploded: BoardOp[] = []
  for (const op of ops) explode(op, budget, exploded)
  const parts: BoardOp[][] = []
  let size = 0
  for (const op of exploded) {
    const bytes = utf8Bytes(JSON.stringify(op)) + 1
    const current = parts.at(-1)
    if (current === undefined || size + bytes > budget) {
      parts.push([op])
      size = bytes
    } else {
      current.push(op)
      size += bytes
    }
  }
  return parts
}

// ---------------------------------------------------------------------------------------------
// Views (pure functions of the legacy board)

function text(value: Json | undefined, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function int(value: Json | undefined): number {
  return typeof value === 'number' ? value : 0
}

/** The milestone, batch and task views of a legacy board: a one-batch milestone. */
export function viewsOfBoard(board: JsonObject | null): Views {
  if (board === null) return { milestone: null, batch: null, tasks: {} }
  const mission = isObject(board.mission) ? board.mission : {}
  const id = text(mission.mission_id)
  const tasks: Record<string, TaskView> = {}
  const records = isObject(board.tasks) ? board.tasks : {}
  for (const key of Object.keys(records)) {
    const record = records[key]
    if (!isObject(record)) continue
    tasks[key] = {
      task_id: text(record.task_id, key),
      batch: id,
      wave: int(record.wave),
      status: text(record.status),
      worker_id: text(record.worker_id),
      depends_on: Array.isArray(record.depends_on) ? record.depends_on.filter((dep): dep is string => typeof dep === 'string') : [],
    }
  }
  const batch: BatchView = {
    id,
    ...(typeof board.run_id === 'string' ? { run_id: board.run_id } : {}),
    board_status: text(board.status),
    wave_number: int(board.wave_number),
    total_waves: int(board.total_waves),
    base_commit: text(board.base_commit),
    staging_branch: text(board.staging_branch),
    task_ids: Object.keys(tasks),
  }
  return { milestone: { id, batches: [id], updated_at: text(board.updated_at) }, batch, tasks }
}

// ---------------------------------------------------------------------------------------------
// Reducer

function readBoardWrite(event: CswarmEvent): BoardWriteData {
  const data = event.data as Record<string, unknown>
  const { write, part, parts, ops } = data
  const count = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min
  if (!count(write, 1) || !count(part, 0) || !count(parts, 1) || part >= parts || !Array.isArray(ops)) {
    throw new ProjectionError(`event ${event.seq} ${BOARD_WRITE_KIND}: expected write >= 1, 0 <= part < parts and an ops list`)
  }
  return { write, part, parts, ops: ops.map(checkOp) }
}

function reduceBoardWrite(state: ProjectionState, event: CswarmEvent): ProjectionState {
  const write = readBoardWrite(event)
  let pending: PendingWrite | null
  if (write.part === 0) pending = { write: write.write, parts: write.parts, ops: [write.ops] }
  else if (state.pending !== null && state.pending.write === write.write && state.pending.parts === write.parts && state.pending.ops.length === write.part) {
    pending = { ...state.pending, ops: [...state.pending.ops, write.ops] }
  } else {
    // A part with no open group (its earlier parts were cut by a crash): the group never committed.
    return { ...state, seq: event.seq, pending: null }
  }
  if (pending.ops.length < pending.parts) return { ...state, seq: event.seq, pending }
  const board = applyOps(state.board, pending.ops.flat())
  if (!isObject(board)) throw new ProjectionError(`event ${event.seq} ${BOARD_WRITE_KIND}: the board is not an object`)
  return { seq: event.seq, board, pending: null, task_states: state.task_states ?? {}, ...viewsOfBoard(board) }
}

function reduceTaskTransition(state: ProjectionState, event: CswarmEvent): ProjectionState {
  const data = event.data as Record<string, unknown>
  const taskId = data.task_id
  if (typeof taskId !== 'string') throw new ProjectionError(`event ${event.seq} ${TASK_TRANSITION_KIND}: expected a task_id`)
  // A state saved before #39 has no task_states.
  const known = state.task_states ?? {}
  const current = Object.prototype.hasOwnProperty.call(known, taskId) ? known[taskId] : undefined
  let next: TaskState
  try {
    next = applyTaskTransition(current, data)
  } catch (error) {
    if (error instanceof TaskOutcomeError) throw new ProjectionError(`event ${event.seq} ${TASK_TRANSITION_KIND}: ${error.message}`)
    throw error
  }
  const taskStates: Record<string, TaskState> = { ...known }
  Object.defineProperty(taskStates, taskId, { value: next, writable: true, enumerable: true, configurable: true })
  return { ...state, seq: event.seq, task_states: taskStates }
}

/** One event applied to a state: pure, never mutates either argument. */
export function reduce(state: ProjectionState, event: CswarmEvent): ProjectionState {
  if (event.seq <= state.seq) return state
  if (event.kind === BOARD_WRITE_KIND) return reduceBoardWrite(state, event)
  if (event.kind === TASK_TRANSITION_KIND) return reduceTaskTransition(state, event)
  return { ...state, seq: event.seq, task_states: state.task_states ?? {} }
}

/** Every event reduced in order from `from` (default: the empty projection). */
export function project(events: Iterable<CswarmEvent>, from: ProjectionState = emptyProjection()): ProjectionState {
  let state = from
  for (const event of events) state = reduce(state, event)
  return state
}

/** The legacy board's file bytes, exactly as board-store writes `.swarm/board.json`. */
export function boardFileText(board: Json): string {
  return `${JSON.stringify(board, null, 2)}\n`
}

/** The projection cache file (`milestone.json`): the views and the seq they were built at, plus the board's hash. */
export function projectionCacheText(seq: number, boardSha256: string, views: Views): string {
  return `${JSON.stringify({ schema: PROJECTION_CACHE_SCHEMA, seq, board_sha256: boardSha256, milestone: views.milestone, batch: views.batch, tasks: views.tasks })}\n`
}
