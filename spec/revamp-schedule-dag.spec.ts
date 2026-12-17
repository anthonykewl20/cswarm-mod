// v0.2 E5.1 (#46) · the task DAG and its ready-set (design §3.7). Seeded property tests over random
// DAGs: a task is never ready before its dependencies merge, nor while a started task holds a
// footprint key it shares; cycles are refused with their path. No model, no network, no clock.
import { beforeAll, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import { TASK_STATUSES } from '../shared/status'
import type { TaskStatus } from '../shared/status'
import { openTaskMachine } from '../supervisor/exec/task-machine'
import type { TaskEventSink } from '../supervisor/exec/task-machine'
import { project } from '../supervisor/kernel/project'
import { buildDag, findDagCycle, readySet } from '../supervisor/schedule/dag'
import type { DagTask, ReadyProjection } from '../supervisor/schedule/dag'
import { expectFailure, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)

/** mulberry32: a seeded generator, so every failing case is reproducible from its seed. */
function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T

function shuffled<T>(rand: () => number, items: readonly T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[out[i], out[j]] = [out[j] as T, out[i] as T]
  }
  return out
}

const FILES = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'verify/models/m.model.mjs', 'ledger:row-1']

/** A random acyclic graph: a task depends only on tasks of lower rank; the list is then shuffled, so its order is not topological. */
function randomDag(rand: () => number, maxTasks = 24): DagTask[] {
  const n = 2 + Math.floor(rand() * (maxTasks - 1))
  const density = rand() * 0.4
  const tasks: DagTask[] = []
  for (let i = 0; i < n; i++) {
    const deps = tasks.filter(() => rand() < density).map(task => task.task_id)
    const footprint = FILES.filter(() => rand() < 0.2)
    tasks.push({ task_id: `T${i}`, batch: `B${i % 3}`, deps, footprint })
  }
  return shuffled(rand, tasks)
}

/** The design's definitions (§3.1, §3.7), written out here independently of shared/status.ts. */
const NOT_STARTED = new Set<string>(['QUEUED', 'READY'])
const HOLDS_FOOTPRINT = new Set<string>(['RUNNING', 'GATED', 'IN_QUEUE', 'RETRYING', 'REDECOMPOSING'])

/** A brute-force ready-set: every pair checked, no shared code with the module. */
function oracleReady(tasks: readonly DagTask[], states: Record<string, { status: string }>): string[] {
  const statusOf = (id: string) => (Object.prototype.hasOwnProperty.call(states, id) ? states[id]?.status : undefined)
  return tasks
    .filter(task => {
      const status = statusOf(task.task_id)
      if (status === undefined || !NOT_STARTED.has(status)) return false
      if (task.deps.some(dep => statusOf(dep) !== 'MERGED')) return false
      return !tasks.some(other => HOLDS_FOOTPRINT.has(statusOf(other.task_id) ?? '') && other.footprint.some(key => task.footprint.includes(key)))
    })
    .map(task => task.task_id)
}

function memorySink(): TaskEventSink & { events: CswarmEvent[] } {
  const events: CswarmEvent[] = []
  return {
    events,
    append(input) {
      const event = { seq: events.length + 1, at: '2026-12-17T00:00:00Z', run_id: 'run-1', v: 2, data: {}, ...input } as CswarmEvent
      events.push(event)
      return event
    },
  }
}

describe('#46 buildDag refuses a bad graph', () => {
  it('rejects a cycle with its closed path, rotated to the smallest id', async () => {
    const tasks: DagTask[] = [
      { task_id: 'c', deps: ['a'], footprint: [] },
      { task_id: 'x', deps: [], footprint: [] },
      { task_id: 'a', deps: ['x', 'b'], footprint: [] },
      { task_id: 'b', deps: ['c'], footprint: [] },
    ]
    const error = await expectFailure(() => buildDag(tasks), 'DEPENDENCY_CYCLE', 'TASK_FAULT')
    expect((error as unknown as { ids: string[] }).ids).toEqual(['a', 'b', 'c', 'a'])
  })

  it('rejects a self-dependency as the cycle [a, a]', async () => {
    const error = await expectFailure(() => buildDag([{ task_id: 'a', deps: ['a'], footprint: [] }]), 'DEPENDENCY_CYCLE', 'TASK_FAULT')
    expect((error as unknown as { ids: string[] }).ids).toEqual(['a', 'a'])
  })

  it('rejects an unknown dependency and a duplicate task id', async () => {
    const unknown = await expectFailure(() => buildDag([{ task_id: 'a', deps: ['ghost'], footprint: [] }]), 'UNKNOWN_DEPENDENCY_ID', 'TASK_FAULT')
    expect((unknown as unknown as { ids: string[] }).ids).toEqual(['ghost'])
    await expectFailure(() => buildDag([{ task_id: 'a', deps: [], footprint: [] }, { task_id: 'a', deps: [], footprint: [] }]), 'DUPLICATE_TASK_ID', 'TASK_FAULT')
  })

  it('property: a cycle is found exactly when the graph has one, and the path it gives is a real cycle', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed)
      const tasks = randomDag(rand, 16)
      const deps = new Map(tasks.map(task => [task.task_id, [...task.deps]]))
      // Half the graphs get one back edge: from a task to one of its transitive dependents.
      let cyclic = false
      if (rand() < 0.5) {
        const from = pick(rand, tasks).task_id
        const dependents = tasks.filter(task => reaches(deps, task.task_id, from)).map(task => task.task_id)
        if (dependents.length > 0) {
          ;(deps.get(from) as string[]).push(pick(rand, dependents))
          cyclic = true
        }
      }
      const cycle = findDagCycle(deps)
      expect(cycle !== undefined, `seed ${seed}`).toBe(cyclic)
      if (cycle === undefined) continue
      expect(cycle[0], `seed ${seed}: closed`).toBe(cycle[cycle.length - 1])
      expect(new Set(cycle.slice(0, -1)).size, `seed ${seed}: simple`).toBe(cycle.length - 1)
      for (let i = 0; i + 1 < cycle.length; i++) expect(deps.get(cycle[i] as string), `seed ${seed}: edge ${cycle[i]} -> ${cycle[i + 1]}`).toContain(cycle[i + 1])
      // The same input gives the same path.
      expect(findDagCycle(new Map(deps)), `seed ${seed}`).toEqual(cycle)
    }
  })
})

/** Whether `from` reaches `to` along deps edges (from depends, transitively, on to). */
function reaches(deps: ReadonlyMap<string, readonly string[]>, from: string, to: string): boolean {
  const seen = new Set<string>()
  const stack = [from]
  while (stack.length > 0) {
    const id = stack.pop() as string
    if (id === to) return true
    if (seen.has(id)) continue
    seen.add(id)
    stack.push(...(deps.get(id) ?? []))
  }
  return false
}

describe('#46 readySet', () => {
  it('property: over random DAGs and any task states, the ready-set is exactly the brute-force one, in graph order', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rand = prng(seed)
      const tasks = randomDag(rand)
      const dag = buildDag(tasks)
      // Merged dependencies are common, so readiness is often decided by the footprint.
      const states: Record<string, { status: TaskStatus }> = {}
      for (const task of shuffled(rand, tasks)) {
        if (rand() < 0.1) continue
        states[task.task_id] = { status: rand() < 0.4 ? 'MERGED' : pick(rand, TASK_STATUSES) }
      }
      const frozen = Object.freeze(Object.fromEntries(Object.entries(states).map(([id, state]) => [id, Object.freeze({ ...state })])))
      const ready = readySet(dag, { task_states: frozen })
      expect(ready, `seed ${seed}`).toEqual(oracleReady(tasks, states))
      for (const id of ready) {
        const task = tasks.find(t => t.task_id === id) as DagTask
        for (const dep of task.deps) expect(states[dep]?.status, `seed ${seed}: ${id} ready before ${dep} merged`).toBe('MERGED')
      }
      // Key order of the states does not matter; the graph's order does.
      const reordered: ReadyProjection = { task_states: Object.fromEntries(shuffled(rand, Object.entries(states))) }
      expect(readySet(dag, reordered), `seed ${seed}`).toEqual(ready)
    }
  })

  it('reads the kernel projection: a dependency IN_QUEUE is not merged, MERGED is', () => {
    const dag = buildDag([
      { task_id: 'A', deps: [], footprint: ['src/a.ts'] },
      { task_id: 'B', deps: ['A'], footprint: ['src/b.ts'] },
      { task_id: 'C', deps: [], footprint: ['src/a.ts'] },
    ])
    const sink = memorySink()
    const machine = openTaskMachine(sink)
    for (const id of ['A', 'B', 'C']) machine.apply(id, { type: 'PLANNED' })
    machine.apply('A', { type: 'DEPS_MERGED' })
    machine.apply('A', { type: 'STARTED', worker_id: 'w-A' })
    machine.apply('A', { type: 'WORKER_FINISHED' })
    machine.apply('A', { type: 'GATES_PASSED' })
    // A is IN_QUEUE: B waits on it, C shares its footprint.
    expect(readySet(dag, project(sink.events))).toEqual([])
    machine.apply('A', { type: 'MERGED', commit: 'a'.repeat(40) })
    expect(readySet(dag, project(sink.events))).toEqual(['B', 'C'])
  })

  it('property: driving the real task machine, no task starts before its dependencies merge or beside a footprint holder, and every task merges', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rand = prng(seed)
      const tasks = randomDag(rand)
      const byId = new Map(tasks.map(task => [task.task_id, task]))
      const dag = buildDag(tasks)
      const sink = memorySink()
      const machine = openTaskMachine(sink)
      for (const task of tasks) machine.apply(task.task_id, { type: 'PLANNED' })
      const merged: string[] = []
      const inFlight = new Set<string>()
      for (let step = 0; merged.length < tasks.length; step++) {
        expect(step, `seed ${seed}: no progress`).toBeLessThan(tasks.length * 20)
        const ready = readySet(dag, { task_states: machine.states() })
        // Replaying the whole log each step is quadratic; sample it so the spec stays fast under load.
        if (step % 8 === 0) expect(readySet(dag, project(sink.events)), `seed ${seed} step ${step}`).toEqual(ready)
        // Liveness: with nothing running, an acyclic graph always has a ready task.
        if (inFlight.size === 0) expect(ready.length, `seed ${seed} step ${step}: stalled`).toBeGreaterThan(0)
        if (ready.length > 0 && (inFlight.size === 0 || rand() < 0.5)) {
          const id = pick(rand, ready)
          const task = byId.get(id) as DagTask
          for (const dep of task.deps) expect(merged, `seed ${seed}: ${id} started before ${dep} merged`).toContain(dep)
          for (const other of inFlight) {
            const shared = (byId.get(other) as DagTask).footprint.filter(key => task.footprint.includes(key))
            expect(shared, `seed ${seed}: ${id} started beside ${other}`).toEqual([])
          }
          if (machine.state(id)?.status === 'QUEUED') machine.apply(id, { type: 'DEPS_MERGED' })
          // Sometimes a task only becomes READY and waits for a slot.
          if (rand() < 0.2) continue
          machine.apply(id, { type: 'STARTED', worker_id: `w-${id}` })
          inFlight.add(id)
          continue
        }
        const id = pick(rand, [...inFlight])
        const status = machine.state(id)?.status
        if (status === 'RUNNING') machine.apply(id, { type: 'WORKER_FINISHED' })
        else if (status === 'GATED') machine.apply(id, { type: 'GATES_PASSED' })
        else {
          machine.apply(id, { type: 'MERGED', commit: 'f'.repeat(40) })
          inFlight.delete(id)
          merged.push(id)
        }
      }
      expect(project(sink.events).task_states, `seed ${seed}: projection`).toEqual(machine.states())
      for (const task of tasks) for (const dep of task.deps) expect(merged.indexOf(dep), `seed ${seed}: ${dep} before ${task.task_id}`).toBeLessThan(merged.indexOf(task.task_id))
    }
  })

  it('a cancelled or quarantined dependency keeps its dependents waiting', () => {
    const dag = buildDag([
      { task_id: 'A', deps: [], footprint: [] },
      { task_id: 'B', deps: [], footprint: [] },
      { task_id: 'C', deps: ['A'], footprint: [] },
      { task_id: 'D', deps: ['B'], footprint: [] },
    ])
    expect(readySet(dag, { task_states: { A: { status: 'CANCELLED' }, B: { status: 'QUARANTINED' }, C: { status: 'QUEUED' }, D: { status: 'READY' } } })).toEqual([])
  })

  it('stays linear on a wide, deep graph (no recursion limit, no quadratic scan)', () => {
    // 60k tasks in a chain plus a 60k-wide fan-in: a recursive DFS overflows the stack and a
    // quadratic scan does ~10^9 steps; the linear pass does ~10^5.
    const n = 60_000
    const tasks: DagTask[] = []
    for (let i = 0; i < n; i++) tasks.push({ task_id: `c${i}`, deps: i === 0 ? [] : [`c${i - 1}`], footprint: [`f${i}`] })
    tasks.push({ task_id: 'sink', deps: tasks.map(task => task.task_id), footprint: ['f0'] })
    const dag = buildDag(tasks)
    const task_states: Record<string, { status: TaskStatus }> = {}
    for (let i = 0; i < n; i++) task_states[`c${i}`] = { status: i < n - 1 ? 'MERGED' : 'RUNNING' }
    task_states.sink = { status: 'QUEUED' }
    expect(readySet(dag, { task_states })).toEqual([])
    task_states[`c${n - 1}`] = { status: 'MERGED' }
    expect(readySet(dag, { task_states })).toEqual(['sink'])
  })
})
