// v0.2 E5.3 (#48) · slots with a Zuul-style adaptive window (design §3.7): event sequences give the
// expected window sizes, a shrink holds new starts without revoking a running slot, each slot owns
// an AbortController, and ready tasks start one at a time (the #46 ready-set contract). No clock.
import { beforeAll, describe, expect, it } from 'vitest'

import type { TaskStatus } from '../shared/status'
import { buildDag, readySet } from '../supervisor/schedule/dag'
import type { ReadyProjection } from '../supervisor/schedule/dag'
import { SlotWindow, fillSlots, nextToStart, nextWindow } from '../supervisor/schedule/slots'
import type { SlotEvent } from '../supervisor/schedule/slots'
import { CswarmError } from '../supervisor/support'
import { forbidNetwork } from './helpers'

beforeAll(forbidNetwork)

function codeThrown(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return error instanceof CswarmError ? error.code : 'NOT_A_CSWARM_ERROR'
  }
  return undefined
}

function windowsOf(maxSlots: number, events: readonly SlotEvent[]): number[] {
  const slots = new SlotWindow({ maxSlots })
  return [slots.window, ...events.map(event => slots.record(event))]
}

describe('SlotWindow: event sequence -> window sizes', () => {
  it('starts at min(3, max_slots), grows by 1 per clean merge up to max_slots, halves on a failure or rate limit, floor 1', () => {
    expect(windowsOf(6, ['merged', 'merged', 'merged', 'merged', 'failed', 'merged', 'rate_limited', 'failed', 'failed', 'merged'])).toEqual([3, 4, 5, 6, 6, 3, 4, 2, 1, 1, 2])
    expect(windowsOf(2, ['merged', 'failed', 'rate_limited', 'merged', 'merged'])).toEqual([2, 2, 1, 1, 2, 2])
    expect(windowsOf(1, ['merged', 'failed'])).toEqual([1, 1, 1])
    expect(windowsOf(10, ['rate_limited', 'merged', 'merged', 'merged', 'merged', 'merged', 'merged', 'merged', 'merged', 'merged', 'failed'])).toEqual([3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 5])
  })

  it('defaults max_slots to 3 and refuses a non-positive max', () => {
    const slots = new SlotWindow()
    expect([slots.maxSlots, slots.window]).toEqual([3, 3])
    expect(codeThrown(() => new SlotWindow({ maxSlots: 0 }))).toBe('USAGE')
    expect(codeThrown(() => new SlotWindow({ maxSlots: 2.5 }))).toBe('USAGE')
  })

  it('nextWindow is a pure function of (window, event, max)', () => {
    expect([nextWindow(7, 'failed', 9), nextWindow(7, 'rate_limited', 9), nextWindow(9, 'merged', 9), nextWindow(1, 'failed', 9)]).toEqual([3, 3, 9, 1])
  })
})

describe('SlotWindow: held slots', () => {
  it('admits up to the window; a shrink holds new starts but never revokes a held slot', () => {
    const slots = new SlotWindow({ maxSlots: 4 })
    for (const id of ['A', 'B', 'C']) slots.acquire(id)
    expect(codeThrown(() => slots.acquire('D'))).toBe('MAX_CONCURRENCY_EXCEEDED')
    expect(codeThrown(() => slots.acquire('A'))).toBe('DUPLICATE_ACTIVE_TASK')
    slots.record('merged')
    slots.acquire('D')
    expect(slots.activeTaskIds()).toEqual(['A', 'B', 'C', 'D'])

    slots.record('failed') // 4 -> 2: four still run, none may start
    expect([slots.window, slots.activeCount, slots.free]).toEqual([2, 4, 0])
    slots.release('A')
    slots.release('B')
    expect(codeThrown(() => slots.acquire('E'))).toBe('MAX_CONCURRENCY_EXCEEDED')
    slots.release('C')
    slots.acquire('E')
    expect(slots.activeTaskIds()).toEqual(['D', 'E'])
    expect([slots.release('D'), slots.release('D')]).toEqual([true, false])
  })

  it('owns one AbortController per slot: abort signals only that task, abortAll signals every held slot', () => {
    const slots = new SlotWindow()
    const a = slots.acquire('A')
    const b = slots.acquire('B')
    expect(slots.abort('A', 'stop A')).toBe(true)
    expect([a.signal.aborted, a.signal.reason, b.signal.aborted]).toEqual([true, 'stop A', false])
    expect(slots.has('A')).toBe(true) // the slot is held until the task releases it
    expect(slots.abort('Z')).toBe(false)
    const c = slots.acquire('C')
    slots.abortAll('pause')
    expect([b.signal.reason, c.signal.reason]).toEqual(['pause', 'pause'])
    slots.release('A')
    expect(slots.acquire('A').signal.aborted).toBe(false) // a fresh slot gets a fresh controller
  })
})

describe('slots honour the #46 ready-set contract: one task at a time', () => {
  // A and B share src/x.ts; C is disjoint; D depends on A.
  const dag = buildDag([
    { task_id: 'A', deps: [], footprint: ['src/x.ts'] },
    { task_id: 'B', deps: [], footprint: ['src/x.ts', 'src/y.ts'] },
    { task_id: 'C', deps: [], footprint: ['src/z.ts'] },
    { task_id: 'D', deps: ['A'], footprint: ['src/w.ts'] },
  ])
  const queued = (): Record<string, { status: TaskStatus }> => ({ A: { status: 'QUEUED' }, B: { status: 'QUEUED' }, C: { status: 'QUEUED' }, D: { status: 'QUEUED' } })

  /**
   * A start callback that takes the slot and returns a NEW projection with the task RUNNING; the
   * projection fillSlots was given is never changed, so only a recompute against the returned one
   * can see the started task's footprint.
   */
  function starter(initial: ReadyProjection, slots: SlotWindow): (id: string) => ReadyProjection {
    let latest = initial
    return id => {
      slots.acquire(id)
      latest = { task_states: Object.freeze({ ...latest.task_states, [id]: { status: 'RUNNING' as TaskStatus } }) }
      return latest
    }
  }

  it('never starts two ready tasks that share a footprint key, though both are in one ready-set', () => {
    const initial: ReadyProjection = { task_states: Object.freeze(queued()) }
    expect(readySet(dag, initial)).toEqual(['A', 'B', 'C'])
    const slots = new SlotWindow()
    const started = fillSlots(dag, initial, slots, starter(initial, slots))
    expect(started).toEqual(['A', 'C'])
    expect(slots.activeTaskIds()).toEqual(['A', 'C'])
    expect(slots.free).toBe(1)
  })

  it('stops at the window, and nextToStart yields at most one task', () => {
    const states = queued()
    const slots = new SlotWindow()
    slots.record('failed') // window 1
    const projection: ReadyProjection = { task_states: states }
    expect(nextToStart(dag, projection, slots)).toBe('A')
    const started = fillSlots(dag, projection, slots, id => {
      slots.acquire(id)
      states[id] = { status: 'RUNNING' }
      return { task_states: { ...states } }
    })
    expect(started).toEqual(['A'])
    expect(nextToStart(dag, { task_states: states }, slots)).toBeUndefined()
  })

  it('refuses a start callback that takes no slot or leaves the task waiting', () => {
    const states = queued()
    // Marks the task RUNNING but takes no slot: only the slot check can refuse it.
    let latest: Record<string, { status: TaskStatus }> = states
    const noSlot = (id: string): ReadyProjection => ({ task_states: (latest = { ...latest, [id]: { status: 'RUNNING' } }) })
    expect(codeThrown(() => fillSlots(dag, { task_states: states }, new SlotWindow(), noSlot))).toBe('USAGE')
    // Takes a slot but leaves the task QUEUED: only the waiting check can refuse it.
    const slots = new SlotWindow()
    expect(
      codeThrown(() =>
        fillSlots(dag, { task_states: states }, slots, id => {
          slots.acquire(id)
          return { task_states: states }
        }),
      ),
    ).toBe('USAGE')
  })
})
