// v0.2 E5.4 (#49) · failure cones (design §3.7, ADR-0004). Seeded property tests over random DAGs and
// task states: a failed task's cone is exactly its transitive dependents plus the tasks sharing a
// footprint key with it, and nothing outside the cone is cancelled or parked. Driven through the real
// task machine: independent tasks keep running, a redrive re-queues the cone, `milestone` scope is
// fail-fast. No model, no network, no clock.
import { beforeAll, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import { TASK_STATUSES } from '../shared/status'
import type { TaskStatus } from '../shared/status'
import { openTaskMachine } from '../supervisor/exec/task-machine'
import type { TaskEventSink, TaskMachine } from '../supervisor/exec/task-machine'
import { project } from '../supervisor/kernel/project'
import { failureCone, parkedTasks, planFailureCone, readyOutsideCones, redriveReleases } from '../supervisor/schedule/cones'
import type { FailureScope } from '../supervisor/schedule/cones'
import { buildDag, readySet } from '../supervisor/schedule/dag'
import type { DagTask } from '../supervisor/schedule/dag'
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

const KEYS = ['k:a', 'k:b', 'k:c', 'k:d', 'k:e', 'k:f', 'k:g']

/** A random acyclic graph (deps only on lower ranks), shuffled so its order is not topological. */
function randomDag(rand: () => number, maxTasks = 24): DagTask[] {
  const n = 2 + Math.floor(rand() * (maxTasks - 1))
  const density = rand() * 0.3
  const tasks: DagTask[] = []
  for (let i = 0; i < n; i++) {
    const deps = tasks.filter(() => rand() < density).map(task => task.task_id)
    const footprint = KEYS.filter(() => rand() < 0.12)
    tasks.push({ task_id: `T${i}`, deps, footprint })
  }
  return shuffled(rand, tasks)
}

/** The design's definitions (§3.1, §3.7), written out here independently of shared/status.ts. */
const NOT_STARTED = new Set<string>(['QUEUED', 'READY'])
const HOLDS_FOOTPRINT = new Set<string>(['RUNNING', 'GATED', 'IN_QUEUE', 'RETRYING', 'REDECOMPOSING'])
const FAILED = new Set<string>(['QUARANTINED', 'NEEDS_USER'])

/** Brute force: `id` depends on `root`, directly or through other tasks. */
function dependsOn(tasks: readonly DagTask[], id: string, root: string): boolean {
  const byId = new Map(tasks.map(task => [task.task_id, task]))
  const seen = new Set<string>()
  const stack = [...(byId.get(id)?.deps ?? [])]
  while (stack.length > 0) {
    const dep = stack.pop() as string
    if (dep === root) return true
    if (seen.has(dep)) continue
    seen.add(dep)
    stack.push(...(byId.get(dep)?.deps ?? []))
  }
  return false
}

/** The oracle cone in the given task order: descendants(root) ∪ overlap(root), or every other task under milestone scope. */
function oracleCone(tasks: readonly DagTask[], root: string, scope: FailureScope): string[] {
  const rootTask = tasks.find(task => task.task_id === root) as DagTask
  return tasks
    .filter(task => task.task_id !== root)
    .filter(task => scope === 'milestone' || dependsOn(tasks, task.task_id, root) || task.footprint.some(key => rootTask.footprint.includes(key)))
    .map(task => task.task_id)
}

function randomStates(rand: () => number, tasks: readonly DagTask[]): Record<string, { status: TaskStatus }> {
  const states: Record<string, { status: TaskStatus }> = {}
  for (const task of tasks) {
    if (rand() < 0.08) continue
    states[task.task_id] = { status: rand() < 0.3 ? pick(rand, ['QUEUED', 'READY'] as const) : pick(rand, TASK_STATUSES) }
  }
  return states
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

const FAILURE = { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'red' } as const

function start(machine: TaskMachine, id: string): void {
  machine.apply(id, { type: 'DEPS_MERGED' })
  machine.apply(id, { type: 'STARTED', worker_id: `w-${id}` })
}

function merge(machine: TaskMachine, id: string): void {
  machine.apply(id, { type: 'WORKER_FINISHED' })
  machine.apply(id, { type: 'GATES_PASSED' })
  machine.apply(id, { type: 'MERGED', commit: 'c'.repeat(40) })
}

describe('#49 failure cones: property', () => {
  it('property: cone(t) = descendants(t) ∪ overlap(t); only unfinished cone members are cancelled (started) or parked (not started)', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rand = prng(seed)
      const tasks = randomDag(rand)
      const dag = buildDag(tasks)
      const states = randomStates(rand, tasks)
      const root = pick(rand, tasks).task_id
      const scope: FailureScope = rand() < 0.2 ? 'milestone' : 'cone'
      const cone = oracleCone(dag.order.map(id => tasks.find(task => task.task_id === id) as DagTask), root, scope)
      expect(failureCone(dag, root, scope), `seed ${seed}`).toEqual(cone)

      const plan = planFailureCone(dag, { task_states: states }, root, scope)
      const statusOf = (id: string) => states[id]?.status ?? ''
      expect(plan.cancel, `seed ${seed}: cancel`).toEqual(cone.filter(id => HOLDS_FOOTPRINT.has(statusOf(id))))
      expect(plan.park, `seed ${seed}: park`).toEqual(cone.filter(id => NOT_STARTED.has(statusOf(id))))
      expect(plan.ends_milestone, `seed ${seed}`).toBe(scope === 'milestone')
      for (const id of [...plan.cancel, ...plan.park]) expect(cone, `seed ${seed}: ${id} outside the cone of ${root}`).toContain(id)
    }
  })

  it('property: parked = not-started tasks in some failed cone; the scheduler starts exactly the ready tasks outside every cone', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed)
      const tasks = randomDag(rand)
      const dag = buildDag(tasks)
      const states = randomStates(rand, tasks)
      const scope: FailureScope = rand() < 0.2 ? 'milestone' : 'cone'
      const ordered = dag.order.map(id => tasks.find(task => task.task_id === id) as DagTask)
      const roots = dag.order.filter(id => FAILED.has(states[id]?.status ?? ''))
      const covered = new Map<string, string>()
      for (const root of roots) for (const id of oracleCone(ordered, root, scope)) if (!covered.has(id) && NOT_STARTED.has(states[id]?.status ?? '')) covered.set(id, `CONE_OF ${root}`)
      const parked = parkedTasks(dag, { task_states: states }, scope)
      expect(Object.fromEntries(parked), `seed ${seed}`).toEqual(Object.fromEntries(covered))
      expect([...parked.keys()], `seed ${seed}: graph order`).toEqual(dag.order.filter(id => covered.has(id)))
      const ready = readyOutsideCones(dag, { task_states: states }, scope)
      expect(ready, `seed ${seed}`).toEqual(readySet(dag, { task_states: states }).filter(id => !covered.has(id)))
    }
  })

  it('refuses a root the graph does not have', async () => {
    const dag = buildDag([{ task_id: 'A', deps: [], footprint: [] }])
    await expectFailure(() => failureCone(dag, 'ghost'), 'UNKNOWN_TASK', 'TASK_FAULT')
    await expectFailure(() => redriveReleases(dag, { task_states: {} }, 'ghost'), 'UNKNOWN_TASK', 'TASK_FAULT')
  })
})

describe('#49 failure cones on the task machine', () => {
  // A fails. B depends on A, C depends on B; S shares A's footprint; I runs and J waits, both independent;
  // K depends on the independent I.
  const graph: DagTask[] = [
    { task_id: 'A', deps: [], footprint: ['k:shared'] },
    { task_id: 'B', deps: ['A'], footprint: ['k:b'] },
    { task_id: 'C', deps: ['B'], footprint: ['k:c'] },
    { task_id: 'S', deps: [], footprint: ['k:shared', 'k:s'] },
    { task_id: 'I', deps: [], footprint: ['k:i'] },
    { task_id: 'J', deps: [], footprint: ['k:j'] },
    { task_id: 'K', deps: ['I'], footprint: ['k:k'] },
  ]

  function quarantinedA(): { machine: TaskMachine; sink: ReturnType<typeof memorySink> } {
    const sink = memorySink()
    const machine = openTaskMachine(sink)
    for (const task of graph) machine.apply(task.task_id, { type: 'PLANNED' })
    start(machine, 'A')
    start(machine, 'I')
    machine.apply('A', { type: 'QUARANTINE', failure: FAILURE })
    return { machine, sink }
  }

  it('independent tasks keep running and starting after a quarantine; only the cone is parked', () => {
    const dag = buildDag(graph)
    const { machine, sink } = quarantinedA()
    const projection = project(sink.events)
    const plan = planFailureCone(dag, projection, 'A')
    expect(plan).toEqual({ root: 'A', scope: 'cone', reason: 'CONE_OF A', cancel: [], park: ['B', 'C', 'S'], ends_milestone: false })
    expect(Object.fromEntries(parkedTasks(dag, projection))).toEqual({ B: 'CONE_OF A', C: 'CONE_OF A', S: 'CONE_OF A' })
    // S is ready by the DAG alone (A no longer holds its footprint); the cone holds it back. J is not held.
    expect(readySet(dag, projection)).toEqual(['S', 'J'])
    expect(readyOutsideCones(dag, projection)).toEqual(['J'])
    // I keeps running to its merge, and its dependent K then starts.
    merge(machine, 'I')
    expect(readyOutsideCones(dag, { task_states: machine.states() })).toEqual(['J', 'K'])
  })

  it('redriving the root re-queues its cone', () => {
    const dag = buildDag(graph)
    const { machine } = quarantinedA()
    expect(redriveReleases(dag, { task_states: machine.states() }, 'A')).toEqual(['B', 'C', 'S'])
    machine.apply('A', { type: 'REQUEUED', reason: 'redrive' })
    expect(parkedTasks(dag, { task_states: machine.states() }).size).toBe(0)
    expect(readyOutsideCones(dag, { task_states: machine.states() })).toEqual(['A', 'S', 'J'])
    start(machine, 'A')
    merge(machine, 'A')
    expect(readyOutsideCones(dag, { task_states: machine.states() })).toEqual(['B', 'S', 'J'])
  })

  it('a task in two failed cones stays parked until both roots are redriven', () => {
    const dag = buildDag([...graph, { task_id: 'X', deps: [], footprint: ['k:x'] }, { task_id: 'Y', deps: ['A', 'X'], footprint: [] }])
    const sink = memorySink()
    const machine = openTaskMachine(sink)
    for (const id of dag.order) machine.apply(id, { type: 'PLANNED' })
    start(machine, 'A')
    start(machine, 'X')
    machine.apply('A', { type: 'QUARANTINE', failure: FAILURE })
    machine.apply('X', { type: 'ASK_USER', failure: { ...FAILURE, class: 'PREREQUISITE' } })
    expect(parkedTasks(dag, { task_states: machine.states() }).get('Y')).toBe('CONE_OF A')
    expect(redriveReleases(dag, { task_states: machine.states() }, 'A')).toEqual(['B', 'C', 'S'])
    machine.apply('A', { type: 'REQUEUED', reason: 'redrive' })
    expect(parkedTasks(dag, { task_states: machine.states() }).get('Y')).toBe('CONE_OF X')
    expect(redriveReleases(dag, { task_states: machine.states() }, 'X')).toEqual(['Y'])
  })

  it('failure_scope=milestone is fail-fast: every running sibling is cancelled, nothing starts, the milestone ends', () => {
    const dag = buildDag(graph)
    const { machine, sink } = quarantinedA()
    const projection = project(sink.events)
    const plan = planFailureCone(dag, projection, 'A', 'milestone')
    expect(plan).toEqual({ root: 'A', scope: 'milestone', reason: 'CONE_OF A', cancel: ['I'], park: ['B', 'C', 'S', 'J', 'K'], ends_milestone: true })
    for (const id of plan.cancel) machine.apply(id, { type: 'CANCEL', reason: plan.reason })
    expect(machine.state('I')?.status).toBe('CANCELLED')
    expect(readyOutsideCones(dag, { task_states: machine.states() }, 'milestone')).toEqual([])
    // The default scope leaves I running.
    expect(planFailureCone(dag, projection, 'A').cancel).toEqual([])
  })
})
