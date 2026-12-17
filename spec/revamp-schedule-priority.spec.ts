// v0.2 E5.5 (#50) · ready-task priority (design §3.7): critical path, then risk score, then age, and
// no starvation. Ordering fixtures, plus seeded property tests that drive readySet + rankReady as the
// scheduler does (start rank 1, recompute) and check every task starts within the starvation bound.
// No model, no network, no wall clock: age runs on a decision counter.
import { beforeAll, describe, expect, it } from 'vitest'

import { buildDag, eligibleSet, readySet } from '../supervisor/schedule/dag'
import type { DagTask } from '../supervisor/schedule/dag'
import { criticalPaths, rankReady, starvationBound, trackReadySince } from '../supervisor/schedule/priority'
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

function shuffled<T>(rand: () => number, items: readonly T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[out[i], out[j]] = [out[j] as T, out[i] as T]
  }
  return out
}

const task = (task_id: string, deps: string[] = [], footprint = [`src/${task_id}.ts`]): DagTask => ({ task_id, deps, footprint })
const since = (entries: Record<string, number>) => new Map(Object.entries(entries))
const ids = (ranked: { task_id: string }[]) => ranked.map(entry => entry.task_id)

describe('#50 criticalPaths', () => {
  it('counts the longest chain of dependents, the task itself included', () => {
    // a -> b -> d, a -> c, d -> e; x alone.
    const dag = buildDag([task('e', ['d']), task('d', ['b']), task('c', ['a']), task('b', ['a']), task('a'), task('x')])
    expect(Object.fromEntries(criticalPaths(dag))).toEqual({ a: 4, b: 3, c: 1, d: 2, e: 1, x: 1 })
  })

  it('property: matches a brute-force longest path on seeded random DAGs', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed)
      const n = 1 + Math.floor(rand() * 20)
      const tasks: DagTask[] = []
      for (let i = 0; i < n; i++) tasks.push(task(`T${i}`, tasks.filter(() => rand() < 0.3).map(t => t.task_id)))
      const dependents = (id: string) => tasks.filter(t => t.deps.includes(id)).map(t => t.task_id)
      const longest = (id: string): number => 1 + Math.max(0, ...dependents(id).map(longest))
      const paths = criticalPaths(buildDag(shuffled(rand, tasks)))
      for (const t of tasks) expect(paths.get(t.task_id), `seed ${seed} ${t.task_id}`).toBe(longest(t.task_id))
    }
  })
})

describe('#50 rankReady ordering', () => {
  // long -> l2 (critical path 2); every other task is a leaf (critical path 1).
  const dag = buildDag([task('long'), task('l2', ['long']), task('risky'), task('safe'), task('old'), task('young'), task('b'), task('a')])
  const allNow = (list: string[], now = 0) => since(Object.fromEntries(list.map(id => [id, now])))

  it('puts the longer critical path first, even against a higher risk score', () => {
    const ready = ['risky', 'long']
    const ranked = rankReady(dag, ready, { now: 0, ready_since: allNow(ready), risk: new Map([['risky', 9]]) })
    expect(ids(ranked)).toEqual(['long', 'risky'])
    expect(ranked.map(entry => [entry.rank, entry.critical_path, entry.risk])).toEqual([
      [1, 2, 0],
      [2, 1, 9],
    ])
  })

  it('breaks a critical-path tie by risk, then by age, then by task id', () => {
    const byRisk = rankReady(dag, ['safe', 'risky'], { now: 0, ready_since: allNow(['safe', 'risky']), risk: new Map([['risky', 3], ['safe', 1]]) })
    expect(ids(byRisk)).toEqual(['risky', 'safe'])
    const byAge = rankReady(dag, ['young', 'old'], { now: 3, ready_since: since({ young: 2, old: 1 }) })
    expect(ids(byAge)).toEqual(['old', 'young'])
    expect(byAge.map(entry => entry.age)).toEqual([2, 1])
    expect(ids(rankReady(dag, ['b', 'a'], { now: 0, ready_since: allNow(['a', 'b']) }))).toEqual(['a', 'b'])
  })

  it('lets an overdue task overtake a longer critical path, oldest overdue first', () => {
    const ready = ['long', 'young', 'old']
    const input = { now: 10, ready_since: since({ long: 10, young: 6, old: 2 }), max_wait: 4 }
    const ranked = rankReady(dag, ready, input)
    expect(ids(ranked)).toEqual(['old', 'young', 'long'])
    expect(ranked.map(entry => entry.overdue)).toEqual([true, true, false])
    // One decision earlier `young` (age 3) is not overdue yet, so the critical path wins over it.
    expect(ids(rankReady(dag, ready, { ...input, now: 9, ready_since: since({ long: 9, young: 6, old: 2 }) }))).toEqual(['old', 'long', 'young'])
  })

  it('property: the ranking ignores the order the ready set is given in and changes no input', () => {
    const ready = ['long', 'risky', 'safe', 'old', 'young', 'a', 'b']
    for (let seed = 1; seed <= 100; seed++) {
      const rand = prng(seed)
      const readySince = since(Object.fromEntries(ready.map(id => [id, Math.floor(rand() * 6)])))
      const risk = new Map(ready.map(id => [id, Math.floor(rand() * 3)]))
      const input = { now: 6, ready_since: readySince, risk, max_wait: 3 }
      const first = rankReady(dag, ready, input)
      const order = shuffled(rand, ready)
      const copy = [...order]
      expect(rankReady(dag, order, input), `seed ${seed}`).toEqual(first)
      expect(order).toEqual(copy)
      expect(first.map(entry => entry.rank)).toEqual(ready.map((_, index) => index + 1))
    }
  })

  it('refuses a task outside the graph or a given paths map, a task given twice and a task with no ready_since', async () => {
    await expectFailure(() => rankReady(dag, ['ghost'], { now: 0, ready_since: since({ ghost: 0 }) }), 'INVALID_PRIORITY_INPUT', 'TASK_FAULT')
    await expectFailure(() => rankReady(dag, ['a', 'a'], { now: 0, ready_since: since({ a: 0 }) }), 'INVALID_PRIORITY_INPUT', 'TASK_FAULT')
    await expectFailure(() => rankReady(dag, ['a'], { now: 0, ready_since: since({}) }), 'INVALID_PRIORITY_INPUT', 'TASK_FAULT')
    await expectFailure(() => rankReady(dag, ['a'], { now: 0, ready_since: since({ a: 1 }) }), 'INVALID_PRIORITY_INPUT', 'TASK_FAULT')
    await expectFailure(() => rankReady(dag, ['a', 'b'], { now: 0, ready_since: since({ a: 0, b: 0 }) }, new Map([['a', 1]])), 'INVALID_PRIORITY_INPUT', 'TASK_FAULT')
  })
})

type Status = 'QUEUED' | 'RUNNING' | 'MERGED'
const queued = (list: readonly string[]): Record<string, { status: Status }> => Object.fromEntries(list.map(id => [id, { status: 'QUEUED' as Status }]))

describe('#50 eligibleSet and trackReadySince', () => {
  it('property: eligible is not started with every dependency merged, whatever the footprint, and contains the ready-set', () => {
    const statuses: Status[] = ['QUEUED', 'RUNNING', 'MERGED']
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed)
      const tasks: DagTask[] = []
      for (let i = 0; i < 2 + Math.floor(rand() * 15); i++) {
        tasks.push(task(`T${i}`, tasks.filter(() => rand() < 0.3).map(t => t.task_id), ['k1', 'k2', 'k3'].filter(() => rand() < 0.4)))
      }
      const dag = buildDag(shuffled(rand, tasks))
      const states = Object.fromEntries(tasks.map(t => [t.task_id, { status: statuses[Math.floor(rand() * 3)] as Status }]))
      const eligible = eligibleSet(dag, { task_states: states })
      const oracle = dag.order.filter(id => states[id]?.status === 'QUEUED' && tasks.find(t => t.task_id === id)?.deps.every(dep => states[dep]?.status === 'MERGED'))
      expect(eligible, `seed ${seed}`).toEqual(oracle)
      for (const id of readySet(dag, { task_states: states })) expect(eligible, `seed ${seed}`).toContain(id)
    }
  })

  it('keeps the entry of a task still eligible, even footprint-blocked, stamps a new one with now and drops a started one', () => {
    // b is blocked by running r (shared key k); c is newly eligible; a has started.
    const dag = buildDag([task('a'), task('b', [], ['k']), task('c'), task('r', [], ['k'])])
    const states = { a: { status: 'RUNNING' as Status }, b: { status: 'QUEUED' as Status }, c: { status: 'QUEUED' as Status }, r: { status: 'RUNNING' as Status } }
    expect(readySet(dag, { task_states: states })).toEqual(['c'])
    expect(Object.fromEntries(trackReadySince(since({ a: 1, b: 2 }), dag, { task_states: states }, 5))).toEqual({ b: 2, c: 5 })
  })
})

/**
 * A one-slot scheduler run as the caller drives it: every tick, the running task may merge
 * (seeded) and `ready_since` is updated; when the slot is free, the ready-set's rank-1 task starts and
 * `now` (the decision counter) advances. Footprints come from a small shared pool, so tasks block one
 * another while one runs. Returns, per task, the decisions it waited after the first decision it was
 * eligible at, and its bound for the eligible-set size at that decision.
 */
function simulate(seed: number): { task_id: string; waited: number; bound: number }[] {
  const rand = prng(seed)
  const n = 5 + Math.floor(rand() * 40)
  const keys = ['k0', 'k1', 'k2', 'k3', 'k4']
  const tasks: DagTask[] = []
  for (let i = 0; i < n; i++) {
    // Mostly chains and fans, so long critical paths keep arriving while leaves sit eligible.
    const deps = i > 0 && rand() < 0.7 ? [`T${Math.floor(rand() * i)}`] : []
    tasks.push(task(`T${i}`, deps, keys.filter(() => rand() < 0.3)))
  }
  const dag = buildDag(shuffled(rand, tasks))
  const risk = new Map(tasks.map(t => [t.task_id, Math.floor(rand() * 7)]))
  const maxWait = Math.floor(rand() * 4)
  const mergeChance = 0.2 + rand() * 0.6
  const states = queued(dag.order)
  const entry = new Map<string, { at: number; bound: number }>()
  const out: { task_id: string; waited: number; bound: number }[] = []
  let readySince = new Map<string, number>()
  let now = 0
  let running: string | undefined
  while (out.length < n) {
    if (running !== undefined && rand() < mergeChance) {
      states[running] = { status: 'MERGED' }
      running = undefined
    }
    readySince = trackReadySince(readySince, dag, { task_states: states }, now)
    if (running !== undefined) continue
    const eligible = eligibleSet(dag, { task_states: states })
    for (const id of eligible) if (!entry.has(id)) entry.set(id, { at: now, bound: starvationBound(maxWait, eligible.length) })
    const ready = readySet(dag, { task_states: states })
    const id = (rankReady(dag, ready, { now, ready_since: readySince, risk, max_wait: maxWait })[0] as { task_id: string }).task_id
    const { at, bound } = entry.get(id) as { at: number; bound: number }
    out.push({ task_id: id, waited: now - at, bound })
    states[id] = { status: 'RUNNING' }
    running = id
    now += 1
  }
  return out
}

/** One slot, every task running for `ticks` ticks; returns the start order. */
function runOneSlot(tasks: DagTask[], maxWait: number, ticks = 1): string[] {
  const dag = buildDag(tasks)
  const states = queued(dag.order)
  let readySince = new Map<string, number>()
  const started: string[] = []
  for (let now = 0; started.length < dag.order.length; now++) {
    readySince = trackReadySince(readySince, dag, { task_states: states }, now)
    const ready = readySet(dag, { task_states: states })
    const id = (rankReady(dag, ready, { now, ready_since: readySince, max_wait: maxWait })[0] as { task_id: string }).task_id
    started.push(id)
    states[id] = { status: 'RUNNING' }
    // The slot is busy: every tick re-tracks, and the blocked tasks must not lose their age.
    for (let tick = 0; tick < ticks; tick++) readySince = trackReadySince(readySince, dag, { task_states: states }, now + 1)
    states[id] = { status: 'MERGED' }
  }
  return started
}

/** spine0 -> spine1 -> ... : a stream of tasks whose critical path is always longer than a leaf's. */
const spine = (length: number, footprint?: (i: number) => string[]): DagTask[] =>
  Array.from({ length }, (_, i) => task(`spine${i}`, i === 0 ? [] : [`spine${i - 1}`], footprint?.(i)))

describe('#50 starvation (one slot)', () => {
  it('property: with shared footprints, every task starts within (eligible at its first decision) - 1 + max(0, max_wait - 1) decisions', () => {
    let tasksThatWaited = 0
    for (let seed = 1; seed <= 300; seed++) {
      for (const run of simulate(seed)) {
        expect(run.waited, `seed ${seed} ${run.task_id}`).toBeLessThanOrEqual(run.bound)
        if (run.waited > 0) tasksThatWaited += 1
      }
    }
    // The runs do make tasks wait, so the bound is exercised, not met by an empty schedule.
    expect(tasksThatWaited).toBeGreaterThan(100)
  })

  it('a task footprint-blocked by every task of a stream keeps aging and starts once overdue', () => {
    // Z shares a key with each of Y0..Y29 (a chain, each one longer-pathed than Z); while a Y runs, Z is not ready.
    const ys = spine(30, i => [`src/Y${i}.ts`])
    const z = task('Z', [], ys.map((_, i) => `src/Y${i}.ts`))
    const started = runOneSlot([z, ...ys], 2, 3)
    // Eligible at decision 0 beside spine0: spine0 and spine1 start, then Z is overdue (age 2).
    expect(started.indexOf('Z')).toBe(2)
  })

  it('the bound is reached: a leaf waits exactly (eligible at decision 0) - 1 + max_wait - 1 decisions', () => {
    for (let maxWait = 1; maxWait <= 4; maxWait++) {
      for (let others = 0; others <= 3; others++) {
        // Leaves a0.. sort before z; with spine0, E = others + 2 tasks are eligible at decision 0.
        const leaves = Array.from({ length: others }, (_, i) => task(`a${i}`))
        const started = runOneSlot([task('z'), ...leaves, ...spine(maxWait + others + 2)], maxWait)
        const eligibleAtZero = others + 2
        expect(started.indexOf('z'), `max_wait ${maxWait}, ${others} other leaves`).toBe(eligibleAtZero - 1 + maxWait - 1)
        expect(starvationBound(maxWait, eligibleAtZero)).toBe(eligibleAtZero - 1 + maxWait - 1)
      }
    }
  })
})
