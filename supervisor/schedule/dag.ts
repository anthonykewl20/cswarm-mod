// v0.2 E5.1 (#46) · the task DAG and its ready-set (design §3.7): one graph over the tasks of every
// active batch, so a task starts as soon as its own dependencies merge, not when its wave's slowest
// task does (the wave barrier).
//
// A task is ready when it has not started (QUEUED, or READY waiting for a slot), every task it
// depends on is MERGED, and its footprint shares no key with a task that holds one (started and not
// finished). Statuses and their predicates come from shared/status.ts; the states are the kernel
// projection's `task_states` (supervisor/kernel/project.ts), folded by the task machine (#39).
//
// Pure: no fs, no git, no clock, no randomness, and no input is changed. Building the graph and the
// ready-set are O(V + E) (plus the total footprint size); both follow the order the tasks were given
// in, so the same input always gives the same output.

import { compareCodeUnits } from '../../shared/schemas'
import { holdsTaskFootprint, isTaskAwaitingStart } from '../../shared/status'
import type { TaskState, TaskStatus } from '../../shared/status'

/** A task as the graph needs it. `deps` are task ids (any active batch); `footprint` keys are compared exactly. */
export type DagTask = {
  task_id: string
  batch?: string
  deps: readonly string[]
  footprint: readonly string[]
}

type DagNode = { task_id: string; batch?: string; deps: readonly string[]; footprint: readonly string[] }

/** A checked, acyclic task graph. `order` is the order the tasks were given in. */
export type TaskDag = {
  readonly order: readonly string[]
  readonly nodes: ReadonlyMap<string, DagNode>
}

/** What `readySet` reads: the kernel projection (`ProjectionState`) or any view with its task states. A task with none is not planned yet. */
export type ReadyProjection = { readonly task_states: Readonly<Record<string, Pick<TaskState, 'status'>>> }

export type DagErrorCode = 'DEPENDENCY_CYCLE' | 'UNKNOWN_DEPENDENCY_ID' | 'DUPLICATE_TASK_ID'

/** A graph the scheduler refuses (a planner fault). `ids` names the tasks; for a cycle, the closed path. */
export class DagError extends Error {
  constructor(
    readonly code: DagErrorCode,
    message: string,
    readonly ids: readonly string[],
  ) {
    super(message)
    this.name = 'DagError'
  }
}

/**
 * A dependency cycle as a closed path along `deps` edges (`[a, b, a]`: a depends on b, b on a),
 * rotated to start at its smallest id; undefined when the graph is acyclic. Ids that are not
 * tasks are skipped. Iterative DFS in the order given: O(V + E), no recursion depth limit.
 */
export function findDagCycle(tasks: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  // 0 unvisited, 1 on the current path, 2 done.
  const mark = new Map<string, 0 | 1 | 2>()
  for (const root of tasks.keys()) {
    if ((mark.get(root) ?? 0) !== 0) continue
    const path: string[] = [root]
    const next: number[] = [0]
    mark.set(root, 1)
    while (path.length > 0) {
      const top = path.length - 1
      const id = path[top] as string
      const deps = tasks.get(id) as readonly string[]
      const index = next[top] as number
      if (index >= deps.length) {
        mark.set(id, 2)
        path.pop()
        next.pop()
        continue
      }
      next[top] = index + 1
      const dep = deps[index] as string
      if (!tasks.has(dep)) continue
      const state = mark.get(dep) ?? 0
      if (state === 1) return closedRotated(path.slice(path.lastIndexOf(dep)))
      if (state === 0) {
        mark.set(dep, 1)
        path.push(dep)
        next.push(0)
      }
    }
  }
  return undefined
}

function closedRotated(cycle: string[]): string[] {
  let start = 0
  cycle.forEach((id, index) => {
    if (compareCodeUnits(id, cycle[start] as string) < 0) start = index
  })
  const rotated = [...cycle.slice(start), ...cycle.slice(0, start)]
  return [...rotated, rotated[0] as string]
}

/**
 * Checks and builds the graph. Throws DagError: DUPLICATE_TASK_ID for an id given twice,
 * UNKNOWN_DEPENDENCY_ID for a dependency that is not a task, DEPENDENCY_CYCLE with the cycle path
 * (a self-dependency is the cycle `[a, a]`). Copies its input.
 */
export function buildDag(tasks: Iterable<DagTask>): TaskDag {
  const nodes = new Map<string, DagNode>()
  const order: string[] = []
  for (const task of tasks) {
    if (nodes.has(task.task_id)) throw new DagError('DUPLICATE_TASK_ID', `task ${task.task_id} is given twice`, [task.task_id])
    order.push(task.task_id)
    nodes.set(task.task_id, {
      task_id: task.task_id,
      ...(task.batch === undefined ? {} : { batch: task.batch }),
      deps: [...new Set(task.deps)],
      footprint: [...new Set(task.footprint)],
    })
  }
  for (const id of order) {
    const unknown = (nodes.get(id) as DagNode).deps.filter(dep => !nodes.has(dep))
    if (unknown.length > 0) throw new DagError('UNKNOWN_DEPENDENCY_ID', `task ${id} depends on unknown task(s) ${unknown.join(', ')}`, unknown)
  }
  const cycle = findDagCycle(new Map(order.map(id => [id, (nodes.get(id) as DagNode).deps])))
  if (cycle !== undefined) throw new DagError('DEPENDENCY_CYCLE', `the task graph has a cycle: ${cycle.join(' -> ')}`, cycle)
  return { order, nodes }
}

function statusIn(projection: ReadyProjection, taskId: string): TaskStatus | undefined {
  const states = projection.task_states as Readonly<Record<string, Pick<TaskState, 'status'> | undefined>>
  return Object.prototype.hasOwnProperty.call(states, taskId) ? states[taskId]?.status : undefined
}

/**
 * The tasks waiting only on a slot or a footprint, in graph order: not started (QUEUED or READY) and
 * every dependency MERGED, whatever the footprint. The ready-set is its subset with a free
 * footprint; priority ages tasks over this set (#50). Pure, O(V + E).
 */
export function eligibleSet(dag: TaskDag, projection: ReadyProjection): string[] {
  return dag.order.filter(id => {
    const status = statusIn(projection, id)
    return status !== undefined && isTaskAwaitingStart(status) && (dag.nodes.get(id) as DagNode).deps.every(dep => statusIn(projection, dep) === 'MERGED')
  })
}

/**
 * The tasks that may start now, in graph order: not started (QUEUED or READY), every dependency
 * MERGED, and no footprint key held by a started, unfinished task. A cancelled, quarantined or
 * unplanned dependency keeps its dependents waiting. Ready tasks may overlap one another: starting
 * one takes its footprint, so the caller starts them one at a time against a fresh ready-set.
 * Pure, O(V + E + total footprint size).
 */
export function readySet(dag: TaskDag, projection: ReadyProjection): string[] {
  const held = new Set<string>()
  for (const id of dag.order) {
    const status = statusIn(projection, id)
    if (status !== undefined && holdsTaskFootprint(status)) for (const key of (dag.nodes.get(id) as DagNode).footprint) held.add(key)
  }
  const ready: string[] = []
  for (const id of dag.order) {
    const status = statusIn(projection, id)
    if (status === undefined || !isTaskAwaitingStart(status)) continue
    const node = dag.nodes.get(id) as DagNode
    if (!node.deps.every(dep => statusIn(projection, dep) === 'MERGED')) continue
    if (node.footprint.some(key => held.has(key))) continue
    ready.push(id)
  }
  return ready
}
