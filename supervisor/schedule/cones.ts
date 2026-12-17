// v0.2 E5.4 (#49) · failure cones (design §3.7, ADR-0004 / decision D1, audit F10). A task that ends
// QUARANTINED or NEEDS_USER stops only its cone: its transitive dependents, plus the unfinished tasks
// whose footprint overlaps its own. Every other task keeps running and keeps starting.
// `failure_scope: milestone` keeps v0.1.17's fail-fast instead: the cone is every other task, and the
// milestone ends.
//
// Two ways a cone member stops, by its status (shared/status.ts predicates):
// - started and unfinished (it holds its footprint): it is cancelled, `CANCEL { reason: CONE_OF <root> }`.
//   With the DAG ready-set's discipline this happens only under `milestone` scope: a dependent cannot
//   start before the root merges, and no task overlapping the root can start while the root holds its
//   footprint, which it does until it fails. CANCELLED is final in the #39 table.
//   So under `milestone` scope a cone-cancelled task, and every task depending on it, cannot run again
//   after the root's redrive; re-queueing them is #181.
// - not started (QUEUED, READY): it is parked. Parking is derived, never written: a not-started task
//   is parked while some failed task's cone covers it, so `readyOutsideCones` holds it back. The
//   root's redrive (`/milestone redrive`, QUARANTINED -> QUEUED; an answer, NEEDS_USER -> QUEUED) is
//   therefore all it takes to re-queue its cone: `redriveReleases` names what it frees.
//
// Overlap is the DAG's: two tasks overlap when they share a footprint key (dag.ts `DagTask.footprint`,
// built by footprint.ts `footprintKeys`, which encodes `footprintsConflict` as shared keys).
//
// Pure: no fs, no git, no clock, no randomness, and no input is changed. Every list follows the order
// the graph was built in, so the same input always gives the same output.

import { holdsTaskFootprint, isActive, isResumable, isTaskAwaitingStart } from '../../shared/status'
import type { TaskStatus } from '../../shared/status'
import { readySet } from './dag'
import type { ReadyProjection, TaskDag } from './dag'

/** The milestone policy set at approval (design §3.5). `cone` is the default (ADR-0004). */
export type FailureScope = 'cone' | 'milestone'
export const DEFAULT_FAILURE_SCOPE: FailureScope = 'cone'

/** The reason a cone member is cancelled or parked with. */
export const coneReason = (root: string): string => `CONE_OF ${root}`

/** A cone asked for a task the graph does not have. */
export class ConeError extends Error {
  readonly code = 'UNKNOWN_TASK' as const
  constructor(readonly task_id: string) {
    super(`task ${task_id} is not in the task graph`)
    this.name = 'ConeError'
  }
}

function statusIn(projection: ReadyProjection, taskId: string): TaskStatus | undefined {
  const states = projection.task_states as Readonly<Record<string, { status: TaskStatus } | undefined>>
  return Object.prototype.hasOwnProperty.call(states, taskId) ? states[taskId]?.status : undefined
}

/**
 * A failed task that opens a cone: QUARANTINED or NEEDS_USER, the terminal task statuses a person's
 * action (a redrive, an answer) moves on. CANCELLED and MERGED are final and open none.
 */
function opensCone(status: TaskStatus | undefined): boolean {
  return status !== undefined && isResumable('task', status)
}

/** Each task's direct dependents, in graph order. O(V + E). */
function dependentsOf(dag: TaskDag): Map<string, string[]> {
  const out = new Map<string, string[]>(dag.order.map(id => [id, []]))
  for (const id of dag.order) for (const dep of dag.nodes.get(id)?.deps ?? []) out.get(dep)?.push(id)
  return out
}

function coneSet(dag: TaskDag, dependents: ReadonlyMap<string, readonly string[]>, root: string, scope: FailureScope): Set<string> {
  const node = dag.nodes.get(root)
  if (node === undefined) throw new ConeError(root)
  const cone = new Set<string>()
  if (scope === 'milestone') {
    for (const id of dag.order) if (id !== root) cone.add(id)
    return cone
  }
  const stack = [...(dependents.get(root) ?? [])]
  while (stack.length > 0) {
    const id = stack.pop() as string
    if (cone.has(id)) continue
    cone.add(id)
    stack.push(...(dependents.get(id) ?? []))
  }
  const keys = new Set(node.footprint)
  if (keys.size > 0) {
    for (const id of dag.order) {
      if (id !== root && (dag.nodes.get(id)?.footprint ?? []).some(key => keys.has(key))) cone.add(id)
    }
  }
  return cone
}

/**
 * The cone of `root` whatever the statuses, in graph order, without the root: under `cone` scope its
 * transitive dependents and every task sharing a footprint key with it; under `milestone` scope every
 * other task. Throws ConeError (UNKNOWN_TASK) for a root the graph does not have. O(V + E + footprints).
 */
export function failureCone(dag: TaskDag, root: string, scope: FailureScope = DEFAULT_FAILURE_SCOPE): string[] {
  const cone = coneSet(dag, dependentsOf(dag), root, scope)
  return dag.order.filter(id => cone.has(id))
}

/** What a root's failure does now. Lists are in graph order. */
export type ConePlan = {
  root: string
  scope: FailureScope
  /** `CONE_OF <root>`: the CANCEL reason of every task in `cancel`, and why `park` is held back. */
  reason: string
  /** Started, unfinished cone members: each gets `CANCEL { reason }`. */
  cancel: string[]
  /** Not-started cone members: held out of the ready-set until the root is redriven. */
  park: string[]
  /** `milestone` scope: the run ends (v0.1.17 fail-fast). */
  ends_milestone: boolean
}

/**
 * The plan for `root` reaching QUARANTINED or NEEDS_USER: its cone's unfinished members, split into
 * those to cancel and those parked. Finished members (merged, cancelled, failed) and tasks with no
 * state yet are left alone, and nothing outside the cone is named. Throws ConeError for an unknown root.
 */
export function planFailureCone(dag: TaskDag, projection: ReadyProjection, root: string, scope: FailureScope = DEFAULT_FAILURE_SCOPE): ConePlan {
  const cancel: string[] = []
  const park: string[] = []
  for (const id of failureCone(dag, root, scope)) {
    const status = statusIn(projection, id)
    if (status === undefined || !isActive('task', status)) continue
    if (holdsTaskFootprint(status)) cancel.push(id)
    else if (isTaskAwaitingStart(status)) park.push(id)
  }
  return { root, scope, reason: coneReason(root), cancel, park, ends_milestone: scope === 'milestone' }
}

/**
 * Every parked task now, with its reason: a not-started task covered by the cone of a task that is
 * QUARANTINED or NEEDS_USER. A task covered by several cones names the first failed root in graph
 * order. In graph order. O(F x (V + E + footprints)) for F failed tasks.
 */
export function parkedTasks(dag: TaskDag, projection: ReadyProjection, scope: FailureScope = DEFAULT_FAILURE_SCOPE): Map<string, string> {
  const dependents = dependentsOf(dag)
  const parkedBy = new Map<string, string>()
  for (const root of dag.order) {
    if (!opensCone(statusIn(projection, root))) continue
    for (const id of coneSet(dag, dependents, root, scope)) {
      const status = statusIn(projection, id)
      if (!parkedBy.has(id) && status !== undefined && isTaskAwaitingStart(status)) parkedBy.set(id, root)
    }
  }
  return new Map(dag.order.filter(id => parkedBy.has(id)).map(id => [id, coneReason(parkedBy.get(id) as string)]))
}

/** The DAG ready-set (dag.ts `readySet`) without the parked tasks: what the scheduler may start now. */
export function readyOutsideCones(dag: TaskDag, projection: ReadyProjection, scope: FailureScope = DEFAULT_FAILURE_SCOPE): string[] {
  const parked = parkedTasks(dag, projection, scope)
  return readySet(dag, projection).filter(id => !parked.has(id))
}

/**
 * The parked tasks that redriving (or answering) `root` frees, in graph order: parked now, and not
 * parked once the root is QUEUED again. A task another failed task's cone also covers stays parked.
 * Empty when the root is not QUARANTINED or NEEDS_USER. Throws ConeError for an unknown root.
 */
export function redriveReleases(dag: TaskDag, projection: ReadyProjection, root: string, scope: FailureScope = DEFAULT_FAILURE_SCOPE): string[] {
  if (!dag.nodes.has(root)) throw new ConeError(root)
  if (!opensCone(statusIn(projection, root))) return []
  const before = parkedTasks(dag, projection, scope)
  const after = parkedTasks(dag, { task_states: { ...projection.task_states, [root]: { status: 'QUEUED' } } }, scope)
  return [...before.keys()].filter(id => !after.has(id))
}
