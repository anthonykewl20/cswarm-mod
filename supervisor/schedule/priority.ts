// v0.2 E5.5 (#50) · which ready task starts first (design §3.7): critical-path length, then today's
// risk score, then age, with an aging override against starvation.
//
// `readySet` (dag.ts) gives the tasks that may start now; the caller starts one, then recomputes.
// `rankReady` orders that set:
//   1. overdue first: a task eligible for `max_wait` or more (age, below) goes ahead of every task
//      that is not, oldest first (ready_since ASC, then the order below);
//   2. critical-path length DESC: the longest chain of tasks this one unlocks, itself included;
//   3. risk score DESC: `architectural_risk_score` from today's formula (plan-waves `taskRisks`);
//   4. age DESC;
//   5. task_id ASC (code units): the stable tie-break, independent of the order the set was given in.
//
// Age is counted on an injected clock, never wall-clock time: `now` is the scheduler's decision
// counter or a journal event seq, and it MUST increase by at least 1 between two start decisions
// (several ready-set recomputes between two starts may share one `now`). `ready_since` records when
// each task became eligible (`eligibleSet` in dag.ts: not started, every dependency merged, whatever
// the footprint), kept by `trackReadySince` over the eligible set, so a task blocked by a footprint
// that a running task holds keeps aging. Only the ready-set is ranked; an overdue task that was
// footprint-blocked outranks every newcomer as soon as its footprint is free.
//
// Starvation bound (one slot): with one task running at a time, nothing holds a footprint when a
// start decision is made, so the ready-set is the eligible set. Let a task become eligible before
// decision `s`, with E tasks eligible at decision `s` (itself included). It starts within
// `starvationBound(max_wait, E)` = `E - 1 + max(0, max_wait - 1)` decisions after `s`, and that
// bound is reached: decision `s` starts one task of those E; at most `max_wait - 1` newcomers start
// before it is overdue; then only overdue tasks eligible at `s` already can rank above it.
//
// Not handled here (follow-up): with several slots, a task blocked while an overlapping task holds a
// slot is guaranteed nothing, however overdue, until admission reserves a slot or its footprint for
// it; newcomers with free footprints keep starting meanwhile.
//
// Pure: no fs, no git, no clock, no randomness, and no input is changed. O(V + E) for the critical
// paths, O(R log R) for the ranking.

import { compareCodeUnits } from '../../shared/schemas'
import { eligibleSet } from './dag'
import type { ReadyProjection, TaskDag } from './dag'

/** The age at which a ready task overtakes every task that is not overdue. */
export const DEFAULT_MAX_WAIT = 8

export type PriorityInput = {
  /** The current decision number on the injected clock; at least 1 more than at the previous start decision. */
  readonly now: number
  /** When each task became eligible (`trackReadySince` over `eligibleSet`); every ranked task needs one. */
  readonly ready_since: ReadonlyMap<string, number>
  /** Today's `architectural_risk_score` per task; a task with none scores 0. */
  readonly risk?: ReadonlyMap<string, number>
  /** A non-negative integer; defaults to DEFAULT_MAX_WAIT. */
  readonly max_wait?: number
}

/** A ready task's place and the facts that put it there (the rank status shows). */
export type TaskPriority = {
  task_id: string
  /** 1 starts next. */
  rank: number
  critical_path: number
  risk: number
  age: number
  ready_since: number
  overdue: boolean
}

/** The scheduler handed priority an input it cannot rank (a supervisor fault). */
export class PriorityError extends Error {
  readonly code = 'INVALID_PRIORITY_INPUT'
  constructor(
    message: string,
    readonly ids: readonly string[] = [],
  ) {
    super(message)
    this.name = 'PriorityError'
  }
}

/**
 * Each task's critical-path length: the number of tasks on the longest dependency chain that starts
 * at it and runs through its dependents (a task nothing depends on scores 1). O(V + E).
 */
export function criticalPaths(dag: TaskDag): Map<string, number> {
  const dependents = new Map<string, string[]>(dag.order.map(id => [id, []]))
  const pending = new Map<string, number>()
  for (const id of dag.order) {
    const deps = dag.nodes.get(id)?.deps ?? []
    pending.set(id, deps.length)
    for (const dep of deps) dependents.get(dep)?.push(id)
  }
  // Kahn's order (dependencies first); walked backwards, every dependent is scored before its task.
  const topo = dag.order.filter(id => pending.get(id) === 0)
  for (let i = 0; i < topo.length; i++) {
    for (const next of dependents.get(topo[i] as string) as string[]) {
      const left = (pending.get(next) as number) - 1
      pending.set(next, left)
      if (left === 0) topo.push(next)
    }
  }
  const length = new Map<string, number>()
  for (let i = topo.length - 1; i >= 0; i--) {
    const id = topo[i] as string
    let longest = 0
    for (const next of dependents.get(id) as string[]) longest = Math.max(longest, length.get(next) as number)
    length.set(id, longest + 1)
  }
  return length
}

/**
 * The next `ready_since` map, kept over the eligible set (`eligibleSet`, not `readySet`): a task
 * still eligible keeps its entry, a newly eligible task gets `now`, and a task no longer eligible (it
 * started or was cancelled) is dropped. A footprint-blocked task stays eligible and keeps aging.
 */
export function trackReadySince(previous: ReadonlyMap<string, number>, dag: TaskDag, projection: ReadyProjection, now: number): Map<string, number> {
  return new Map(eligibleSet(dag, projection).map(id => [id, previous.get(id) ?? now]))
}

/**
 * With one slot, the most start decisions a task waits after the first decision it is eligible at,
 * given how many tasks (itself included) were eligible at that decision. Tight; see the header.
 */
export function starvationBound(maxWait: number, eligibleAtEntry: number): number {
  return Math.max(0, eligibleAtEntry - 1) + Math.max(0, maxWait - 1)
}

const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

/**
 * Ranks the ready set, rank 1 first (order in the header). Throws PriorityError
 * (INVALID_PRIORITY_INPUT) for a task not in the graph, not in a given `paths` or given twice, a
 * task with no `ready_since` or one after `now`, a `now` or `max_wait` that is not a non-negative
 * integer, or a risk that is not finite.
 */
export function rankReady(dag: TaskDag, ready: readonly string[], input: PriorityInput, paths: ReadonlyMap<string, number> = criticalPaths(dag)): TaskPriority[] {
  const maxWait = input.max_wait ?? DEFAULT_MAX_WAIT
  if (!isCount(input.now)) throw new PriorityError(`now must be a non-negative integer, got ${input.now}`)
  if (!isCount(maxWait)) throw new PriorityError(`max_wait must be a non-negative integer, got ${maxWait}`)
  const seen = new Set<string>()
  const entries = ready.map(id => {
    if (!dag.nodes.has(id)) throw new PriorityError(`ready task ${id} is not in the graph`, [id])
    if (seen.has(id)) throw new PriorityError(`ready task ${id} is given twice`, [id])
    seen.add(id)
    const since = input.ready_since.get(id)
    if (since === undefined || !isCount(since) || since > input.now) throw new PriorityError(`ready task ${id} has no ready_since at or before now`, [id])
    const risk = input.risk?.get(id) ?? 0
    if (!Number.isFinite(risk)) throw new PriorityError(`ready task ${id} has a risk that is not finite`, [id])
    const criticalPath = paths.get(id)
    if (criticalPath === undefined) throw new PriorityError(`ready task ${id} has no critical path`, [id])
    const age = input.now - since
    return { task_id: id, rank: 0, critical_path: criticalPath, risk, age, ready_since: since, overdue: age >= maxWait }
  })
  entries.sort(
    (a, b) =>
      Number(b.overdue) - Number(a.overdue) ||
      (a.overdue ? a.ready_since - b.ready_since : 0) ||
      b.critical_path - a.critical_path ||
      b.risk - a.risk ||
      b.age - a.age ||
      compareCodeUnits(a.task_id, b.task_id),
  )
  entries.forEach((entry, index) => {
    entry.rank = index + 1
  })
  return entries
}
