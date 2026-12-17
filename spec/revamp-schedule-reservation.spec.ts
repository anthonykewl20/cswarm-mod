// v0.2 E5.8 (#178) · admission reservation (design §3.7): with several slots, an overdue task that a
// footprint blocks reserves its keys, so overlapping newcomers stop taking the free slots, the
// holders drain and it starts within `reservationBound`; tasks that share no reserved key still fill
// the free slots. Seeded multi-slot simulations on a tick clock; no model, no network, no wall clock.
import { beforeAll, describe, expect, it } from 'vitest'

import type { TaskStatus } from '../shared/status'
import { buildDag, eligibleSet } from '../supervisor/schedule/dag'
import type { DagTask, ReadyProjection } from '../supervisor/schedule/dag'
import { trackReadySince } from '../supervisor/schedule/priority'
import { SlotWindow, admitNext, fillSlots, nextToStart, reservationBound } from '../supervisor/schedule/slots'
import { forbidNetwork } from './helpers'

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

const task = (task_id: string, deps: string[] = [], footprint = [`src/${task_id}.ts`]): DagTask => ({ task_id, deps, footprint })

type Run = { task_id: string; eligibleAt: number; eligibleCount: number; startedAt: number }

/**
 * An N-slot scheduler run as the caller drives it, tick by tick: release the tasks whose run ended,
 * then fill the free slots with `fillSlots` and the priority callback (`now` +1 per pick, ready_since
 * re-tracked). Each task holds its slot for `runTicks(id)` ticks, then stays GATED (its footprint held,
 * its slot free) for `gateTicks(id)` more before it merges. Returns one Run per task, in start order.
 */
function simulate(tasks: DagTask[], maxSlots: number, maxWait: number, runTicks: (id: string) => number, gateTicks: (id: string) => number = () => 0): Run[] {
  const dag = buildDag(tasks)
  const slots = new SlotWindow({ maxSlots })
  let states: Record<string, { status: TaskStatus }> = Object.fromEntries(dag.order.map(id => [id, { status: 'QUEUED' as TaskStatus }]))
  const endsAt = new Map<string, number>()
  const mergesAt = new Map<string, number>()
  const entry = new Map<string, { at: number; count: number }>()
  const runs: Run[] = []
  let readySince = new Map<string, number>()
  let now = 0
  for (let tick = 0; runs.length < dag.order.length; tick++) {
    if (tick > 10_000) throw new Error('the simulation did not finish')
    for (const [id, end] of [...endsAt]) {
      if (end > tick) continue
      endsAt.delete(id)
      slots.release(id)
      mergesAt.set(id, tick + gateTicks(id))
      states = { ...states, [id]: { status: 'GATED' } }
    }
    for (const [id, end] of [...mergesAt]) {
      if (end > tick) continue
      mergesAt.delete(id)
      slots.record('merged')
      states = { ...states, [id]: { status: 'MERGED' } }
    }
    now += 1
    readySince = trackReadySince(readySince, dag, { task_states: states }, now)
    const eligible = eligibleSet(dag, { task_states: states })
    for (const id of eligible) if (!entry.has(id)) entry.set(id, { at: tick, count: eligible.length })
    const priority = (current: ReadyProjection) => {
      now += 1
      readySince = trackReadySince(readySince, dag, current, now)
      return { now, ready_since: readySince, max_wait: maxWait }
    }
    const start = (id: string): ReadyProjection => {
      slots.acquire(id)
      states = { ...states, [id]: { status: 'RUNNING' } }
      endsAt.set(id, tick + runTicks(id))
      return { task_states: states }
    }
    for (const id of fillSlots(dag, { task_states: states }, slots, start, priority)) {
      const at = entry.get(id) as { at: number; count: number }
      runs.push({ task_id: id, eligibleAt: at.at, eligibleCount: at.count, startedAt: tick })
    }
  }
  return runs
}

describe('#178 multi-slot starvation: a stream of tasks overlapping Z', () => {
  // Two chains A0 -> A1 -> ... and B0 -> B1 -> ... keep arriving (each link is eligible only once
  // the one before merges) and always outrank Z on critical path. A links run 2 ticks, B links too
  // after a 1-tick B0, so one chain always holds a slot. Z needs every chain key, so it is never
  // ready while either chain runs. w0 and w1 (eligible once B00 merges) share no key with anything.
  const chain = (name: string) => Array.from({ length: 30 }, (_, i) => task(`${name}${String(i).padStart(2, '0')}`, i === 0 ? [] : [`${name}${String(i - 1).padStart(2, '0')}`]))
  const as = chain('A')
  const bs = chain('B')
  const z = task('Z', [], [...as, ...bs].map(t => t.footprint[0] as string))
  const ws = [task('w0'), task('w1', ['B00'])]
  const tasks = [...as, ...bs, z, ...ws]
  const runTicks = (id: string) => (id === 'B00' ? 1 : 2)
  const runs = simulate(tasks, 3, 2, runTicks)
  const at = (id: string) => runs.find(run => run.task_id === id) as Run

  it('Z starts within the stated N-slot bound, while 50+ overlapping chain tasks are still to come', () => {
    expect(at('Z').startedAt - at('Z').eligibleAt).toBeLessThanOrEqual(reservationBound(2, at('Z').eligibleCount, 2))
    expect(at('Z').startedAt).toBe(2)
    expect(runs.filter(run => run.task_id !== 'Z' && !run.task_id.startsWith('w') && run.startedAt > at('Z').startedAt).length).toBeGreaterThan(50)
  })

  it('non-overlapping tasks still fill the free slots while Z holds its reservation', () => {
    // Tick 1: B00 ends and Z (overdue, blocked by A00) holds newcomer B01 back, though B01 has the
    // longer critical path; w1 takes the free slot instead. Tick 2: A00 drains and Z starts.
    expect(runs.filter(run => run.startedAt <= 2).map(run => [run.startedAt, run.task_id])).toEqual([
      [0, 'A00'],
      [0, 'B00'],
      [0, 'w0'],
      [1, 'w1'],
      [2, 'Z'],
    ])
  })

  it('admitNext names Z as the reservation and skips the overlapping newcomer for a non-overlapping task', () => {
    const dag = buildDag(tasks)
    const states: Record<string, { status: TaskStatus }> = Object.fromEntries(dag.order.map(id => [id, { status: 'QUEUED' as TaskStatus }]))
    states.A00 = { status: 'MERGED' }
    states.B00 = { status: 'RUNNING' }
    states.w1 = { status: 'MERGED' }
    const projection = { task_states: states }
    const readySince = new Map([...trackReadySince(new Map([['Z', 0]]), dag, projection, 5)])
    // Z eligible since 0: overdue at now 6 with max_wait 2 and blocked by B00, so newcomer A01 must wait.
    expect(admitNext(dag, projection, { now: 6, ready_since: readySince, max_wait: 2 })).toEqual({ task_id: 'w0', reserved: ['Z'] })
    // With max_wait 8 Z is not overdue: it reserves nothing and A01 (longest critical path) starts.
    expect(admitNext(dag, projection, { now: 6, ready_since: readySince, max_wait: 8 })).toEqual({ task_id: 'A01', reserved: [] })
  })
})

describe('#178 the admission walk', () => {
  const queuedAll = (dag: { order: readonly string[] }): Record<string, { status: TaskStatus }> => Object.fromEntries(dag.order.map(id => [id, { status: 'QUEUED' as TaskStatus }]))

  it('every blocked overdue task reserves, not only the first: a newcomer sharing a key with the second waits', () => {
    // HX holds kx (blocks X), HZ holds kz (blocks Z). N shares kn with Z only; P shares nothing.
    const dag = buildDag([task('HX', [], ['kx']), task('HZ', [], ['kz']), task('X', [], ['kx']), task('Z', [], ['kz', 'kn']), task('N', [], ['kn']), task('P', [], ['kp'])])
    const states = { ...queuedAll(dag), HX: { status: 'RUNNING' as TaskStatus }, HZ: { status: 'RUNNING' as TaskStatus } }
    const readySince = new Map([['X', 0], ['Z', 1], ['N', 5], ['P', 5]])
    expect(admitNext(dag, { task_states: states }, { now: 6, ready_since: readySince, max_wait: 2 })).toEqual({ task_id: 'P', reserved: ['X', 'Z'] })
  })

  it('nextToStart with a priority input never picks a READY task that already holds a slot', () => {
    const dag = buildDag([task('A'), task('B')])
    const states = { A: { status: 'READY' as TaskStatus }, B: { status: 'QUEUED' as TaskStatus } }
    const slots = new SlotWindow()
    slots.acquire('A')
    expect(nextToStart(dag, { task_states: states }, slots, { now: 0, ready_since: new Map([['A', 0], ['B', 0]]) })).toBe('B')
  })
})

describe('#178 the N-slot bound', () => {
  it('a footprint that outlives its slot costs one more D: E = 1, yet Z waits past max_wait + E * D', () => {
    // 3 slots. H frees its slot at tick 1 but stays GATED on kz until tick 4 (D = 4). Z becomes
    // eligible at tick 1, alone. W0..W2 arrive at tick 2, share nothing with Z and take every slot
    // until tick 6, so Z, footprint-free at tick 4, finds no slot until then.
    const tasks = [task('H', [], ['kz']), task('P'), task('Q'), task('Z', ['P'], ['kz']), task('W0', ['Q']), task('W1', ['Q']), task('W2', ['Q'])]
    const run = { H: 1, P: 1, Q: 2, Z: 1, W0: 4, W1: 4, W2: 4 } as Record<string, number>
    const runs = simulate(tasks, 3, 0, id => run[id] as number, id => (id === 'H' ? 3 : 0))
    const z = runs.find(r => r.task_id === 'Z') as Run
    expect([z.eligibleAt, z.eligibleCount, z.startedAt]).toEqual([1, 1, 6])
    expect(z.startedAt - z.eligibleAt).toBeLessThanOrEqual(reservationBound(0, 1, 4))
  })

  it('property: with 2-5 slots, shared footprints, chains streaming over Z and footprints outliving slots, every task starts within max_wait + (E + 1) * D ticks of becoming eligible', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed)
      const n = 5 + Math.floor(rand() * 40)
      const keys = ['k0', 'k1', 'k2', 'k3', 'k4', 'k5']
      const tasks: DagTask[] = []
      for (let i = 0; i < n; i++) {
        const deps = i > 0 && rand() < 0.4 ? [`T${Math.floor(rand() * i)}`] : []
        tasks.push(task(`T${i}`, deps, keys.filter(() => rand() < 0.3)))
      }
      // Chains whose links arrive one by one and overlap Z: without a reservation they keep Z blocked
      // past the bound (25 links; at 15 the looser (E + 1) * D bound lets the starvation through).
      const chains = 2 + Math.floor(rand() * 3)
      for (let c = 0; c < chains; c++) for (let j = 0; j < 25; j++) tasks.push(task(`C${c}_${j}`, j === 0 ? [] : [`C${c}_${j - 1}`], [`ck${c}`]))
      tasks.push(task('Z', [], [...keys, ...Array.from({ length: chains }, (_, c) => `ck${c}`)]))
      const maxSlots = 2 + Math.floor(rand() * 4)
      const maxWait = Math.floor(rand() * 4)
      const maxRun = 1 + Math.floor(rand() * 4)
      const runTicks = new Map(tasks.map(t => [t.task_id, 1 + Math.floor(rand() * maxRun)]))
      // Seeds 1-150 release slot and footprint on one tick; 151-300 keep the footprint GATED after the slot is freed.
      const maxGate = seed > 150 ? Math.floor(rand() * 3) : 0
      const gateTicks = new Map(tasks.map(t => [t.task_id, Math.floor(rand() * (maxGate + 1))]))
      const maxHold = maxRun + maxGate // D: the most ticks a task holds its footprint
      for (const run of simulate(tasks, maxSlots, maxWait, id => runTicks.get(id) as number, id => gateTicks.get(id) as number)) {
        expect(run.startedAt - run.eligibleAt, `seed ${seed} ${run.task_id}`).toBeLessThanOrEqual(reservationBound(maxWait, run.eligibleCount, maxHold))
      }
    }
  }, 60_000)
})
