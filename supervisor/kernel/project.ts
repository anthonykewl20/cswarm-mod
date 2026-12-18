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
// views are derived from the legacy board for now. A kind this module does not know only advances `seq`.
//
// Milestone model (#72, design §3.1, §3.5): the MILESTONE_* / TICKET_* events fold into
// `milestone_state`, the durable ticket ledger: the milestone's status and every ticket's
// {number, title, url, body_path, acceptance[], deps[], parent, epic, hints?, status, attempts,
// evidence[], batch}. `hints` (#190) is the batcher's predicted files and size, recorded at
// import. It lives only in the log, so a restart, a lost session or a deleted cache rebuilds it by
// replay. Ticket and milestone moves are checked against the one table in shared/status.ts: an
// illegal move throws INVARIANT, a malformed record ProjectionError (INVALID_EVENT). The writer side
// (supervisor/milestone/model.ts) plans each event with this same reducer before it appends it.
//
// Task machine (#39): each TASK_TRANSITION event is one v0.2 task move (shared/status.ts
// TaskTransition). `task_states` holds every task's status, attempt and retry-ladder step, folded by
// the same `applyTaskTransition` the machine (supervisor/exec/task-machine.ts) planned the move with,
// so a replayed log never holds a move the table refuses: an illegal one throws INVARIANT, a
// malformed one ProjectionError.
//
// Executor facts (#15, audit F34): what the engine used to hold only in memory, logged so a resume
// reads back what the uninterrupted run saw. TASK_SIGNALS is a worker's accepted result packet
// signals (its files, its assumptions and its friction signals: the seam check's input and the
// reviewer's `worker_assumptions`); the latest per task wins. OUTCOME_MATRIX is reviewed (or
// partially merged) outcome-matrix rows; each replaces its id's row. They fold into
// `executor_facts` through `reduceExecutorFacts`, the same reducer the engine folds its own appends
// with, so a replayed log and a live run never disagree.
//
// Review facts (#220): the $0 STALLED triage of a review fix cycle, logged beside the executor facts
// so a restart between a review FAIL and the next review keeps it. TRIAGE `OPEN` is the snapshot a
// failed review takes before its fix cycle (the staging tree, the findings, the failed PR-* proofs,
// the files a DISPUTED citation may name); FIX_DISPOSITION is what one fix task of that cycle was
// handed (`findings`, when it is made) and what its fixer answered (`dispositions`, the latest
// wins); TRIAGE `FIXED` marks the fix cycle as run to its end; TRIAGE `CLEARED` drops it (a new
// wave, or a post-merge gate fix cycle, which is not triaged). One triage at a time: OPEN replaces
// the last one whole, with its dispositions, so the triage and the dispositions are never out of
// step. PROOF_FAILURE is the failed PR-* proofs of the latest proof run (`failures` replaces the
// set). They fold into `review_facts` through `reduceReviewFacts`.

import type { CswarmEvent } from '../../shared/events'
import { MATRIX_STATUSES } from '../../shared/schemas'
import type { FixDisposition, MatrixEntry, MatrixStatus } from '../../shared/schemas'
import { applyTaskTransition, isStatus, TaskOutcomeError, transition } from '../../shared/status'
import type { MilestoneStatus, TaskState, TicketStatus } from '../../shared/status'

export const BOARD_WRITE_KIND = 'BOARD_WRITE'
export const TASK_TRANSITION_KIND = 'TASK_TRANSITION'
/** A milestone ledger began: `{ id, title }`. The first milestone event of a log, and only once. */
export const MILESTONE_CREATED_KIND = 'MILESTONE_CREATED'
/** The milestone moved: `{ from, to, reason? }` (shared/status.ts milestone table). */
export const MILESTONE_STATUS_KIND = 'MILESTONE_STATUS'
/** A ticket was imported, or re-imported with fresh metadata: its status, attempts, evidence and batch are kept. */
export const TICKET_IMPORTED_KIND = 'TICKET_IMPORTED'
/** A ticket moved: `{ number, from, to, reason? }` (shared/status.ts ticket table). PLANNING -> RUNNING starts an attempt. */
export const TICKET_STATUS_KIND = 'TICKET_STATUS'
/** Evidence was recorded on a ticket: `{ number, kind, ref, note? }`. */
export const TICKET_EVIDENCE_KIND = 'TICKET_EVIDENCE'
/** Tickets were put in a batch, or taken out of one (`batch: null`): `{ numbers, batch }`. */
export const TICKET_BATCHED_KIND = 'TICKET_BATCHED'
/** A worker's accepted result packet signals (#15): `{ task_id, files_changed, assumptions?, friction_signals? }`. */
export const TASK_SIGNALS_KIND = 'TASK_SIGNALS'
/** Outcome-matrix rows the engine recorded (#15): `{ entries: [{ id, status, evidence }] }`. */
export const OUTCOME_MATRIX_KIND = 'OUTCOME_MATRIX'
/** A review fix cycle's triage (#220): `{ action: 'OPEN', wave, cycle, pre_fix_tree, findings, failed_proofs, wave_files, citable }`, `{ action: 'FIXED', wave, cycle }` or `{ action: 'CLEARED' }`. */
export const TRIAGE_KIND = 'TRIAGE'
/** One fix task of the open triage (#220): `{ wave, cycle, task_id, findings? , dispositions? }`. */
export const FIX_DISPOSITION_KIND = 'FIX_DISPOSITION'
/** The failed PR-* proofs of the latest proof run (#220): `{ wave, failures: [{ id, exit, digest }] }`. */
export const PROOF_FAILURE_KIND = 'PROOF_FAILURE'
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

/** One piece of evidence on a ticket (a commit, a verify ledger row, a quarantine reason), and when it was logged. */
export type TicketEvidence = { kind: string; ref: string; note?: string; at: string }

/** The batcher's input for a ticket (#190): predicted repo-relative files (sorted) and estimated size. */
export type TicketHints = { files: string[]; size: number }

/** A ticket as the log leaves it (design §3.1). */
export type TicketRecord = {
  number: number
  title: string
  url: string
  /** The untruncated body, written at import (`.swarm/milestones/<id>/tickets/<n>.md`). */
  body_path: string
  acceptance: string[]
  /** Tickets this one waits on. */
  deps: number[]
  parent: number | null
  epic: number | null
  /** Recorded by the import (#190); absent on a ticket imported before hints were recorded. */
  hints?: TicketHints
  status: TicketStatus
  /** Runs started (PLANNING -> RUNNING); never reset, so a redrive counts on. */
  attempts: number
  evidence: TicketEvidence[]
  batch: string | null
}

/** The milestone ledger: rebuilt only from the log's MILESTONE_* / TICKET_* events. */
export type MilestoneState = {
  id: string
  title: string
  status: MilestoneStatus
  /** Tickets by number (as a string key, so they serialize in number order). */
  tickets: Record<string, TicketRecord>
  created_at: string
  updated_at: string
  /** Milestone events folded so far (MILESTONE_CREATED is 1): the writer keys its next event by it. */
  revision: number
}

/** A worker's accepted result packet signals, as the seam check and the reviewer read them (#15). */
export type TaskSignals = { task_id: string; files_changed: string[]; assumptions?: string[]; friction_signals?: string[] }

/** The executor facts the log holds (#15): rebuilt only from TASK_SIGNALS / OUTCOME_MATRIX events. */
export type ExecutorFacts = {
  /** Each task's latest accepted result packet signals, by task id. */
  signals: Record<string, TaskSignals>
  /** The latest recorded outcome-matrix row of each anchor id. */
  matrix: Record<string, MatrixEntry>
}

/** A failed PR-* proof: its exit code (null: killed) and its normalized failure digest. */
export type ProofFailure = { exit: number | null; digest: string }

/** One fix task of a triaged fix cycle: the finding ids it was handed, and its fixer's latest dispositions. */
export type TriageFix = { findings: string[]; dispositions: FixDisposition[] }

/** What a failed review snapshots before its fix cycle, to triage it at $0 before the next review (#220). */
export type ReviewTriage = {
  wave: number
  cycle: number
  /** `git -C _staging rev-parse HEAD^{tree}` before the fix cycle. */
  pre_fix_tree: string
  /** Every finding id (OC-*, INV-*, PR-*, STD-<n>) the fix cycle was handed, sorted. */
  findings: string[]
  /** PR-* proofs that failed before the fix cycle. */
  failed_proofs: Record<string, ProofFailure>
  /** The wave's own files (edit targets and read-only refs), citable for every finding; held once. */
  wave_files: string[]
  /** Each finding's own fix files: with `wave_files`, what a DISPUTED citation for it may name. */
  citable: Record<string, string[]>
  /** The fix cycle's tasks by id: a disposition counts only from the fixer it was handed to. */
  fixes: Record<string, TriageFix>
  /** The fix cycle ran to its end (TRIAGE FIXED). */
  fixed: boolean
}

/** The review facts the log holds (#220): rebuilt only from TRIAGE / FIX_DISPOSITION / PROOF_FAILURE events. */
export type ReviewFacts = {
  /** The pending triage of the last review fix cycle; null when none is pending. */
  triage: ReviewTriage | null
  /** The failed PR-* proofs of the latest proof run, by id. */
  proof_failures: Record<string, ProofFailure>
}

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
  /** The milestone ledger from MILESTONE_* / TICKET_* events; null before MILESTONE_CREATED. */
  milestone_state: MilestoneState | null
  /** Executor facts from TASK_SIGNALS / OUTCOME_MATRIX events (#15). */
  executor_facts: ExecutorFacts
  /** Review triage, fix dispositions and proof failures from TRIAGE / FIX_DISPOSITION / PROOF_FAILURE events (#220). */
  review_facts: ReviewFacts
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
  return { seq: 0, board: null, pending: null, task_states: {}, milestone_state: null, executor_facts: emptyExecutorFacts(), review_facts: emptyReviewFacts(), milestone: null, batch: null, tasks: {} }
}

export function emptyExecutorFacts(): ExecutorFacts {
  return { signals: {}, matrix: {} }
}

export function emptyReviewFacts(): ReviewFacts {
  return { triage: null, proof_failures: {} }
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
  return {
    seq: event.seq,
    board,
    pending: null,
    task_states: state.task_states ?? {},
    milestone_state: state.milestone_state ?? null,
    executor_facts: state.executor_facts ?? emptyExecutorFacts(),
    review_facts: state.review_facts ?? emptyReviewFacts(),
    ...viewsOfBoard(board),
  }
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

// ---------------------------------------------------------------------------------------------
// Milestone model (#72)

const MILESTONE_KINDS: ReadonlySet<string> = new Set([
  MILESTONE_CREATED_KIND,
  MILESTONE_STATUS_KIND,
  TICKET_IMPORTED_KIND,
  TICKET_STATUS_KIND,
  TICKET_EVIDENCE_KIND,
  TICKET_BATCHED_KIND,
])

/** Is this one of the milestone model's event kinds? */
export function isMilestoneKind(kind: string): boolean {
  return MILESTONE_KINDS.has(kind)
}

const MILESTONE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function refuse(event: CswarmEvent, problem: string): never {
  throw new ProjectionError(`event ${event.seq} ${event.kind}: ${problem}`)
}

function textField(event: CswarmEvent, data: Record<string, unknown>, field: string, max = 2_000): string {
  const value = data[field]
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) refuse(event, `${field}: expected a non-empty string of at most ${max} chars`)
  return value
}

function ticketNumber(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1
}

function numberField(event: CswarmEvent, data: Record<string, unknown>, field: string): number {
  const value = data[field]
  if (!ticketNumber(value)) refuse(event, `${field}: expected a ticket number (integer >= 1)`)
  return value
}

function optionalNumberField(event: CswarmEvent, data: Record<string, unknown>, field: string): number | null {
  return data[field] === undefined || data[field] === null ? null : numberField(event, data, field)
}

function batchField(event: CswarmEvent, data: Record<string, unknown>): string | null {
  const value = data.batch
  if (value === null) return null
  if (typeof value !== 'string' || !MILESTONE_ID.test(value)) refuse(event, 'batch: expected a batch id or null')
  return value
}

function ticketOf(event: CswarmEvent, state: MilestoneState, number: number): TicketRecord {
  const key = String(number)
  if (!hasOwn(state.tickets, key)) refuse(event, `ticket #${number} was never imported`)
  return state.tickets[key] as TicketRecord
}

function withTicket(state: MilestoneState, event: CswarmEvent, ticket: TicketRecord): MilestoneState {
  const tickets: Record<string, TicketRecord> = { ...state.tickets }
  Object.defineProperty(tickets, String(ticket.number), { value: ticket, writable: true, enumerable: true, configurable: true })
  return { ...state, tickets, updated_at: event.at, revision: state.revision + 1 }
}

function readImport(event: CswarmEvent, data: Record<string, unknown>) {
  const number = numberField(event, data, 'number')
  const list = (field: string): unknown[] => {
    const value = data[field]
    if (value === undefined) return []
    if (!Array.isArray(value)) refuse(event, `${field}: expected a list`)
    return value
  }
  const acceptance = list('acceptance').map(item => {
    if (typeof item !== 'string' || item.trim() === '') refuse(event, 'acceptance: expected non-empty strings')
    return item
  })
  const deps = list('deps').map(dep => {
    if (!ticketNumber(dep) || dep === number) refuse(event, 'deps: expected ticket numbers other than the ticket itself')
    return dep
  })
  let hints: TicketHints | undefined
  if (data.hints !== undefined) {
    const raw = data.hints as Record<string, unknown> | null
    const files = typeof raw === 'object' && raw !== null ? raw.files : undefined
    const size = typeof raw === 'object' && raw !== null ? raw.size : undefined
    if (!Array.isArray(files) || !files.every(file => typeof file === 'string' && file.trim() !== '' && file.length <= 2_000)) refuse(event, 'hints.files: expected a list of non-empty paths')
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) refuse(event, 'hints.size: expected a finite number >= 0')
    hints = { files: [...new Set(files as string[])].sort(), size }
  }
  return {
    number,
    title: textField(event, data, 'title'),
    url: textField(event, data, 'url'),
    body_path: textField(event, data, 'body_path'),
    acceptance,
    deps: [...new Set(deps)],
    parent: optionalNumberField(event, data, 'parent'),
    epic: optionalNumberField(event, data, 'epic'),
    ...(hints === undefined ? {} : { hints }),
  }
}

/**
 * One MILESTONE_* / TICKET_* event folded into the ledger (null: none yet). Pure: neither argument
 * changes. Throws ProjectionError (INVALID_EVENT) for a malformed record or one out of order, and
 * StatusTransitionError (INVARIANT) for a move the shared/status.ts table refuses.
 */
export function reduceMilestone(state: MilestoneState | null, event: CswarmEvent): MilestoneState {
  const data = event.data as Record<string, unknown>
  if (event.kind === MILESTONE_CREATED_KIND) {
    if (state !== null) refuse(event, `milestone ${state.id} already exists in this log`)
    const id = data.id
    if (typeof id !== 'string' || !MILESTONE_ID.test(id)) refuse(event, 'id: expected a milestone id')
    return { id, title: textField(event, data, 'title'), status: 'PROPOSED', tickets: {}, created_at: event.at, updated_at: event.at, revision: 1 }
  }
  if (state === null) refuse(event, `no ${MILESTONE_CREATED_KIND} before it`)
  switch (event.kind) {
    case MILESTONE_STATUS_KIND: {
      if (data.from !== state.status) refuse(event, `from ${JSON.stringify(data.from)}: the milestone is ${state.status}`)
      if (!isStatus('milestone', data.to)) refuse(event, `to ${JSON.stringify(data.to)} is not a milestone status`)
      return { ...state, status: transition('milestone', state.status, data.to), updated_at: event.at, revision: state.revision + 1 }
    }
    case TICKET_IMPORTED_KIND: {
      const fields = readImport(event, data)
      const key = String(fields.number)
      const known = hasOwn(state.tickets, key) ? (state.tickets[key] as TicketRecord) : undefined
      return withTicket(state, event, { ...fields, status: known?.status ?? 'PENDING', attempts: known?.attempts ?? 0, evidence: known?.evidence ?? [], batch: known?.batch ?? null })
    }
    case TICKET_STATUS_KIND: {
      const ticket = ticketOf(event, state, numberField(event, data, 'number'))
      if (data.from !== ticket.status) refuse(event, `from ${JSON.stringify(data.from)}: ticket #${ticket.number} is ${ticket.status}`)
      if (!isStatus('ticket', data.to)) refuse(event, `to ${JSON.stringify(data.to)} is not a ticket status`)
      const to = transition('ticket', ticket.status, data.to)
      const attempts = ticket.attempts + (ticket.status === 'PLANNING' && to === 'RUNNING' ? 1 : 0)
      return withTicket(state, event, { ...ticket, status: to, attempts })
    }
    case TICKET_EVIDENCE_KIND: {
      const ticket = ticketOf(event, state, numberField(event, data, 'number'))
      const note = data.note === undefined ? undefined : textField(event, data, 'note')
      const evidence: TicketEvidence = { kind: textField(event, data, 'kind', 200), ref: textField(event, data, 'ref'), ...(note === undefined ? {} : { note }), at: event.at }
      return withTicket(state, event, { ...ticket, evidence: [...ticket.evidence, evidence] })
    }
    case TICKET_BATCHED_KIND: {
      const numbers = data.numbers
      if (!Array.isArray(numbers) || numbers.length === 0 || !numbers.every(ticketNumber)) refuse(event, 'numbers: expected one or more ticket numbers')
      const batch = batchField(event, data)
      let next: MilestoneState = state
      for (const number of new Set(numbers as number[])) next = withTicket(next, event, { ...ticketOf(event, next, number), batch })
      return { ...next, revision: state.revision + 1 }
    }
    default:
      return refuse(event, 'not a milestone event')
  }
}

function reduceMilestoneEvent(state: ProjectionState, event: CswarmEvent): ProjectionState {
  return { ...state, seq: event.seq, task_states: state.task_states ?? {}, milestone_state: reduceMilestone(state.milestone_state ?? null, event) }
}

// ---------------------------------------------------------------------------------------------
// Executor facts (#15)

/** Is this one of the executor-fact kinds (TASK_SIGNALS, OUTCOME_MATRIX)? */
export function isExecutorFactKind(kind: string): boolean {
  return kind === TASK_SIGNALS_KIND || kind === OUTCOME_MATRIX_KIND
}

/** What an executor-fact reducer reads of an event: a planned append has no seq or time yet. */
export type ExecutorFactEvent = { kind: string; data: Record<string, unknown>; seq?: number }

function refuseFact(event: ExecutorFactEvent, problem: string): never {
  throw new ProjectionError(`event ${event.seq ?? '(planned)'} ${event.kind}: ${problem}`)
}

function textList(event: ExecutorFactEvent, data: Record<string, unknown>, field: string, required: boolean): string[] | undefined {
  const value = data[field]
  if (value === undefined && !required) return undefined
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) refuseFact(event, `${field}: expected a list of strings`)
  return [...(value as string[])]
}

function withKey<T>(record: Record<string, T>, key: string, value: T): Record<string, T> {
  const next: Record<string, T> = { ...record }
  Object.defineProperty(next, key, { value, writable: true, enumerable: true, configurable: true })
  return next
}

/**
 * One TASK_SIGNALS / OUTCOME_MATRIX event folded into the executor facts. Pure: neither argument
 * changes. Throws ProjectionError (INVALID_EVENT) for a malformed record or another kind.
 */
export function reduceExecutorFacts(facts: ExecutorFacts, event: ExecutorFactEvent): ExecutorFacts {
  const data = event.data
  if (event.kind === TASK_SIGNALS_KIND) {
    const taskId = data.task_id
    if (typeof taskId !== 'string' || taskId.trim() === '') refuseFact(event, 'task_id: expected a task id')
    const assumptions = textList(event, data, 'assumptions', false)
    const friction = textList(event, data, 'friction_signals', false)
    const signals: TaskSignals = {
      task_id: taskId,
      files_changed: textList(event, data, 'files_changed', true) as string[],
      ...(assumptions === undefined ? {} : { assumptions }),
      ...(friction === undefined ? {} : { friction_signals: friction }),
    }
    return { ...facts, signals: withKey(facts.signals, taskId, signals) }
  }
  if (event.kind === OUTCOME_MATRIX_KIND) {
    const entries = data.entries
    if (!Array.isArray(entries)) refuseFact(event, 'entries: expected a list of matrix rows')
    let matrix = facts.matrix
    for (const raw of entries as unknown[]) {
      const row = isObject(raw as Json) ? (raw as Record<string, unknown>) : undefined
      if (row === undefined || typeof row.id !== 'string' || row.id.trim() === '' || typeof row.evidence !== 'string' || !(MATRIX_STATUSES as readonly unknown[]).includes(row.status)) {
        refuseFact(event, `entries: expected { id, status: ${MATRIX_STATUSES.join(' | ')}, evidence } rows`)
      }
      matrix = withKey(matrix, row.id as string, { id: row.id as string, status: row.status as MatrixStatus, evidence: row.evidence as string })
    }
    return { ...facts, matrix }
  }
  return refuseFact(event, 'not an executor-fact event')
}

// ---------------------------------------------------------------------------------------------
// Review facts (#220)

/** Is this one of the review-fact kinds (TRIAGE, FIX_DISPOSITION, PROOF_FAILURE)? */
export function isReviewFactKind(kind: string): boolean {
  return kind === TRIAGE_KIND || kind === FIX_DISPOSITION_KIND || kind === PROOF_FAILURE_KIND
}

const FIX_ACTIONS: readonly string[] = ['FIXED', 'DISPUTED']

function positiveInt(event: ExecutorFactEvent, data: Record<string, unknown>, field: string): number {
  const value = data[field]
  if (!(typeof value === 'number' && Number.isSafeInteger(value) && value >= 1)) refuseFact(event, `${field}: expected an integer >= 1`)
  return value as number
}

function factText(event: ExecutorFactEvent, data: Record<string, unknown>, field: string): string {
  const value = data[field]
  if (typeof value !== 'string' || value.trim() === '') refuseFact(event, `${field}: expected a non-empty string`)
  return value as string
}

function proofFailureOf(event: ExecutorFactEvent, raw: unknown, field: string): ProofFailure {
  const row = isObject(raw as Json) ? (raw as Record<string, unknown>) : undefined
  const exit = row?.exit
  if (row === undefined || !(exit === null || (typeof exit === 'number' && Number.isSafeInteger(exit))) || typeof row.digest !== 'string') refuseFact(event, `${field}: expected { exit: integer | null, digest }`)
  return { exit: exit as number | null, digest: row.digest as string }
}

function dispositionsOf(event: ExecutorFactEvent, raw: unknown): FixDisposition[] {
  if (!Array.isArray(raw)) refuseFact(event, 'dispositions: expected a list')
  return (raw as unknown[]).map(item => {
    const row = isObject(item as Json) ? (item as Record<string, unknown>) : undefined
    if (row === undefined || typeof row.finding_id !== 'string' || !FIX_ACTIONS.includes(row.action as string) || typeof row.ref !== 'string' || typeof row.summary !== 'string') {
      refuseFact(event, 'dispositions: expected { finding_id, action: FIXED | DISPUTED, ref, summary } rows')
    }
    return { finding_id: row.finding_id as string, action: row.action as FixDisposition['action'], ref: row.ref as string, summary: row.summary as string }
  })
}

/** Is this event about the pending triage (same wave and cycle)? Another cycle's record is ignored. */
function ofTriage(triage: ReviewTriage | null, event: ExecutorFactEvent): triage is ReviewTriage {
  const wave = positiveInt(event, event.data, 'wave')
  const cycle = positiveInt(event, event.data, 'cycle')
  return triage !== null && triage.wave === wave && triage.cycle === cycle
}

/**
 * One TRIAGE / FIX_DISPOSITION / PROOF_FAILURE event folded into the review facts. Pure: neither
 * argument changes. Throws ProjectionError (INVALID_EVENT) for a malformed record or another kind.
 * A FIXED or FIX_DISPOSITION record of a cycle other than the pending triage's changes nothing.
 */
export function reduceReviewFacts(facts: ReviewFacts, event: ExecutorFactEvent): ReviewFacts {
  const data = event.data
  if (event.kind === TRIAGE_KIND) {
    if (data.action === 'CLEARED') return { ...facts, triage: null }
    if (data.action === 'FIXED') return ofTriage(facts.triage, event) ? { ...facts, triage: { ...facts.triage, fixed: true } } : facts
    if (data.action !== 'OPEN') return refuseFact(event, 'action: expected OPEN | FIXED | CLEARED')
    const failed = data.failed_proofs
    const citable = data.citable
    if (!isObject(failed as Json)) refuseFact(event, 'failed_proofs: expected an object of { exit, digest } by proof id')
    if (!isObject(citable as Json)) refuseFact(event, 'citable: expected an object of file lists by finding id')
    let failedProofs: Record<string, ProofFailure> = {}
    for (const [id, raw] of Object.entries(failed as Record<string, unknown>)) failedProofs = withKey(failedProofs, id, proofFailureOf(event, raw, `failed_proofs.${id}`))
    let files: Record<string, string[]> = {}
    for (const id of Object.keys(citable as Record<string, unknown>)) files = withKey(files, id, textList(event, citable as Record<string, unknown>, id, true) as string[])
    return {
      ...facts,
      triage: {
        wave: positiveInt(event, data, 'wave'),
        cycle: positiveInt(event, data, 'cycle'),
        pre_fix_tree: factText(event, data, 'pre_fix_tree'),
        findings: textList(event, data, 'findings', true) as string[],
        failed_proofs: failedProofs,
        wave_files: textList(event, data, 'wave_files', true) as string[],
        citable: files,
        fixes: {},
        fixed: false,
      },
    }
  }
  if (event.kind === FIX_DISPOSITION_KIND) {
    const taskId = factText(event, data, 'task_id')
    const findings = textList(event, data, 'findings', false)
    const dispositions = data.dispositions === undefined ? undefined : dispositionsOf(event, data.dispositions)
    if (!ofTriage(facts.triage, event)) return facts
    const before = Object.prototype.hasOwnProperty.call(facts.triage.fixes, taskId) ? facts.triage.fixes[taskId] : undefined
    const fix: TriageFix = { findings: findings ?? before?.findings ?? [], dispositions: dispositions ?? before?.dispositions ?? [] }
    return { ...facts, triage: { ...facts.triage, fixes: withKey(facts.triage.fixes, taskId, fix) } }
  }
  if (event.kind === PROOF_FAILURE_KIND) {
    positiveInt(event, data, 'wave')
    const failures = data.failures
    if (!Array.isArray(failures)) refuseFact(event, 'failures: expected a list of { id, exit, digest }')
    let next: Record<string, ProofFailure> = {}
    for (const raw of failures as unknown[]) {
      const id = isObject(raw as Json) ? (raw as Record<string, unknown>).id : undefined
      if (typeof id !== 'string' || id.trim() === '') refuseFact(event, 'failures: expected { id, exit, digest } rows')
      next = withKey(next, id as string, proofFailureOf(event, raw, `failures.${id as string}`))
    }
    return { ...facts, proof_failures: next }
  }
  return refuseFact(event, 'not a review-fact event')
}

/** One event applied to a state: pure, never mutates either argument. */
export function reduce(state: ProjectionState, event: CswarmEvent): ProjectionState {
  if (event.seq <= state.seq) return state
  if (event.kind === BOARD_WRITE_KIND) return reduceBoardWrite(state, event)
  if (event.kind === TASK_TRANSITION_KIND) return reduceTaskTransition(state, event)
  if (isMilestoneKind(event.kind)) return reduceMilestoneEvent(state, event)
  if (isReviewFactKind(event.kind)) {
    return { ...state, seq: event.seq, task_states: state.task_states ?? {}, review_facts: reduceReviewFacts(state.review_facts ?? emptyReviewFacts(), event) }
  }
  if (isExecutorFactKind(event.kind)) {
    return { ...state, seq: event.seq, task_states: state.task_states ?? {}, executor_facts: reduceExecutorFacts(state.executor_facts ?? emptyExecutorFacts(), event) }
  }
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
