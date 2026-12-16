// v0.2 E3.1 (#17) · the runtime Activity (design §3.3): deadline, heartbeat idle window, retry by
// failure class with exponential backoff and full jitter. Every timer runs on a fake clock and the
// jitter on a fixed RNG, so nothing here depends on real time or machine load.

import { describe, expect, it } from 'vitest'
import { ErrorClass } from '../shared/errors'
import { backoffCapMs, backoffDelayMs, DEFAULT_NON_RETRYABLE, runActivity } from '../supervisor/runtime/activity'
import type { Activity, ActivityClock, ActivityContext, ActivityEvent, RetryPolicy } from '../supervisor/runtime/activity'

type Timer = { at: number; seq: number; resolve: () => void }

/** A manual clock: sleeps resolve only when `advance` moves time past them, in time order. */
class FakeClock implements ActivityClock {
  private t: number
  private seq = 0
  private timers: Timer[] = []

  constructor(start = 0) {
    this.t = start
  }

  now(): number {
    return this.t
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      const timer: Timer = { at: this.t + ms, seq: this.seq++, resolve }
      this.timers.push(timer)
      signal?.addEventListener('abort', () => {
        this.timers = this.timers.filter(t => t !== timer)
        reject(signal.reason)
      }, { once: true })
    })
  }

  pending(): number {
    return this.timers.length
  }

  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    for (;;) {
      await settle()
      const due = this.timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
      if (due === undefined) break
      this.timers = this.timers.filter(t => t !== due)
      this.t = due.at
      due.resolve()
    }
    this.t = end
    await settle()
  }
}

/** Drains every pending microtask (a macrotask runs only once the microtask queue is empty). */
const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

const POLICY: RetryPolicy = { initialMs: 100, factor: 2, maxMs: 1000, maxAttempts: 5, nonRetryable: DEFAULT_NON_RETRYABLE }

function overloaded(): Error {
  return Object.assign(new Error('API Error: 529 overloaded'), { status: 529 })
}

function harness(start = 0) {
  const clock = new FakeClock(start)
  const events: ActivityEvent[] = []
  const journal = { record: (event: ActivityEvent) => void events.push(event) }
  const starts = (): number[] => events.flatMap(e => (e.type === 'ACTIVITY_ATTEMPT' ? [e.at] : []))
  const retries = (): number[] => events.flatMap(e => (e.type === 'ACTIVITY_ATTEMPT_FAILED' && e.retryInMs !== undefined ? [e.retryInMs] : []))
  return { clock, events, journal, starts, retries }
}

describe('E3.1 backoff schedule and jitter bounds', () => {
  it('the cap grows by factor from initialMs and stops at maxMs', () => {
    expect([1, 2, 3, 4, 5, 6].map(n => backoffCapMs(POLICY, n))).toEqual([100, 200, 400, 800, 1000, 1000])
  })

  it('full jitter draws a delay in [0, cap) from the injected RNG', () => {
    expect(backoffDelayMs(POLICY, 3, () => 0)).toBe(0)
    expect(backoffDelayMs(POLICY, 3, () => 0.25)).toBe(100)
    expect(backoffDelayMs(POLICY, 3, () => 0.999999)).toBe(399)
    expect(backoffDelayMs(POLICY, 9, () => 0.5)).toBe(500)
    for (let i = 0; i < 200; i++) {
      const r = ((i * 7919) % 1000) / 1000
      const d = backoffDelayMs(POLICY, 4, () => r)
      expect(d).toBeGreaterThanOrEqual(0)
      expect(d).toBeLessThan(800)
    }
  })
})

describe('E3.1 runActivity retries by failure class', () => {
  it('a TRANSIENT failure is retried after a jittered exponential backoff, on the fake clock', async () => {
    const h = harness()
    let calls = 0
    const activity: Activity<string> = {
      key: 'k1', timeoutMs: 60_000, retry: POLICY,
      run: async () => {
        calls++
        if (calls < 3) throw overloaded()
        return 'done'
      },
    }
    const pending = runActivity(activity, { clock: h.clock, random: () => 0.5, journal: h.journal })
    await h.clock.advance(49)
    expect(calls).toBe(1)
    await h.clock.advance(1)
    expect(calls).toBe(2)
    await h.clock.advance(99)
    expect(calls).toBe(2)
    await h.clock.advance(1)
    const result = await pending
    expect(result).toEqual({ ok: true, key: 'k1', value: 'done', attempts: 3 })
    expect(h.starts()).toEqual([0, 50, 150])
    expect(h.retries()).toEqual([50, 100])
    expect(h.events.map(e => e.type)).toEqual(['ACTIVITY_ATTEMPT', 'ACTIVITY_ATTEMPT_FAILED', 'ACTIVITY_ATTEMPT', 'ACTIVITY_ATTEMPT_FAILED', 'ACTIVITY_ATTEMPT', 'ACTIVITY_DONE'])
    expect(h.clock.pending()).toBe(0)
  })

  it('stops at maxAttempts and reports the class, exhausted', async () => {
    const h = harness()
    let calls = 0
    const activity: Activity<never> = {
      key: 'k2', timeoutMs: 60_000, retry: { ...POLICY, maxAttempts: 3 },
      run: async () => {
        calls++
        throw overloaded()
      },
    }
    const pending = runActivity(activity, { clock: h.clock, random: () => 0.999, journal: h.journal })
    await h.clock.advance(10_000)
    const result = await pending
    expect(calls).toBe(3)
    expect(result).toMatchObject({ ok: false, key: 'k2', class: ErrorClass.TRANSIENT, attempts: 3, exhausted: true })
    expect(h.retries()).toEqual([99, 199])
    expect(h.starts()).toEqual([0, 99, 298])
  })

  it('a non-retryable class returns at once, with no backoff sleep', async () => {
    const h = harness()
    let calls = 0
    const activity: Activity<never> = {
      key: 'k3', timeoutMs: 60_000, retry: POLICY,
      run: async () => {
        calls++
        throw new Error('verify red: 2 failing tests')
      },
    }
    const result = await runActivity(activity, { clock: h.clock, random: () => 0.5, journal: h.journal })
    expect(calls).toBe(1)
    expect(result).toMatchObject({ ok: false, class: ErrorClass.TASK_FAULT, attempts: 1, exhausted: false, message: 'verify red: 2 failing tests' })
    expect(h.retries()).toEqual([])
    expect(h.clock.now()).toBe(0)
  })

  it('retry follows the policy class list, but INVARIANT is never retried', async () => {
    const h = harness()
    let systemic = 0
    const retried = runActivity<never>({
      key: 'k4', timeoutMs: 60_000, retry: { ...POLICY, maxAttempts: 2, nonRetryable: [] },
      run: async () => {
        systemic++
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      },
    }, { clock: h.clock, random: () => 0, journal: h.journal })
    await h.clock.advance(1)
    expect(await retried).toMatchObject({ class: ErrorClass.SYSTEMIC, attempts: 2, exhausted: true })
    expect(systemic).toBe(2)

    let tamper = 0
    const stopped = await runActivity<never>({
      key: 'k5', timeoutMs: 60_000, retry: { ...POLICY, nonRetryable: [] },
      run: async () => {
        tamper++
        throw Object.assign(new Error('receipt forged'), { code: 'ANCHOR_HASH_TAMPERED' })
      },
    }, { clock: h.clock, random: () => 0 })
    expect(tamper).toBe(1)
    expect(stopped).toMatchObject({ class: ErrorClass.INVARIANT, attempts: 1, exhausted: false })
  })
})

describe('E3.1 deadline and heartbeat idle window', () => {
  /** Heartbeats at the given offsets from the attempt start, then hangs until aborted. */
  function beatsThenHang(offsets: number[], clock: FakeClock, seen: { signal?: AbortSignal; beats: unknown[] }) {
    return async (ctx: ActivityContext): Promise<string> => {
      seen.signal = ctx.signal
      let at = 0
      for (const offset of offsets) {
        await clock.sleep(offset - at)
        at = offset
        ctx.heartbeat({ at })
      }
      return new Promise<string>(() => {})
    }
  }

  it('a missed heartbeat past idleMs aborts the attempt as TRANSIENT', async () => {
    const h = harness()
    const seen: { signal?: AbortSignal; beats: unknown[] } = { beats: [] }
    const activity: Activity<string> = {
      key: 'idle', timeoutMs: 60_000, idleMs: 100, retry: { ...POLICY, maxAttempts: 1 },
      heartbeat: details => void seen.beats.push(details),
      run: beatsThenHang([50, 120], h.clock, seen),
    }
    let settled = false
    const pending = runActivity(activity, { clock: h.clock, random: () => 0, journal: h.journal }).finally(() => { settled = true })
    await h.clock.advance(219)
    expect(settled).toBe(false)
    expect(seen.signal?.aborted).toBe(false)
    await h.clock.advance(1)
    const result = await pending
    expect(result).toMatchObject({ ok: false, key: 'idle', class: ErrorClass.TRANSIENT, code: 'ACTIVITY_IDLE', attempts: 1 })
    expect(seen.signal?.aborted).toBe(true)
    expect(seen.beats).toEqual([{ at: 50 }, { at: 120 }])
    expect(h.clock.pending()).toBe(0)
  })

  it('an idle-aborted attempt is retried like any TRANSIENT failure', async () => {
    const h = harness()
    let calls = 0
    const activity: Activity<string> = {
      key: 'idle-retry', timeoutMs: 60_000, idleMs: 100, retry: { ...POLICY, maxAttempts: 2 },
      run: async () => {
        calls++
        if (calls === 1) return new Promise<string>(() => {})
        return 'second'
      },
    }
    const pending = runActivity(activity, { clock: h.clock, random: () => 0.5, journal: h.journal })
    await h.clock.advance(150)
    expect(await pending).toEqual({ ok: true, key: 'idle-retry', value: 'second', attempts: 2 })
    expect(h.starts()).toEqual([0, 150])
  })

  it('without idleMs only the wall-clock deadline aborts, as TRANSIENT', async () => {
    const h = harness()
    const seen: { signal?: AbortSignal; beats: unknown[] } = { beats: [] }
    const activity: Activity<string> = {
      key: 'deadline', timeoutMs: 500, retry: { ...POLICY, maxAttempts: 1 },
      run: beatsThenHang([], h.clock, seen),
    }
    let settled = false
    const pending = runActivity(activity, { clock: h.clock, random: () => 0 }).finally(() => { settled = true })
    await h.clock.advance(499)
    expect(settled).toBe(false)
    await h.clock.advance(1)
    expect(await pending).toMatchObject({ ok: false, class: ErrorClass.TRANSIENT, code: 'ACTIVITY_TIMEOUT', attempts: 1 })
    expect(seen.signal?.aborted).toBe(true)
  })

  it('cancelling the run during backoff stops it, with no further attempt', async () => {
    const h = harness()
    const parent = new AbortController()
    let calls = 0
    const pending = runActivity<never>({
      key: 'cancel', timeoutMs: 60_000, retry: POLICY,
      run: async () => {
        calls++
        throw overloaded()
      },
    }, { clock: h.clock, random: () => 0.5, journal: h.journal, signal: parent.signal })
    await h.clock.advance(10)
    parent.abort()
    const result = await pending
    await h.clock.advance(10_000)
    expect(calls).toBe(1)
    expect(result).toMatchObject({ ok: false, code: 'ABORTED', class: ErrorClass.TRANSIENT, attempts: 1, exhausted: false })
    expect(h.events.at(-1)).toMatchObject({ type: 'ACTIVITY_DONE', ok: false, attempts: 1 })
  })

  it('a caller signal already aborted never starts run()', async () => {
    const h = harness()
    const parent = new AbortController()
    parent.abort()
    let calls = 0
    const result = await runActivity<string>({
      key: 'pre-aborted', timeoutMs: 60_000, retry: POLICY,
      run: async () => {
        calls++
        return 'ran'
      },
    }, { clock: h.clock, random: () => 0, journal: h.journal, signal: parent.signal })
    expect(calls).toBe(0)
    expect(result).toMatchObject({ ok: false, code: 'ABORTED', class: ErrorClass.TRANSIENT, attempts: 0, exhausted: false })
    expect(h.starts()).toEqual([])
    expect(h.clock.pending()).toBe(0)
  })

  it('cancelling mid-attempt aborts ctx.signal, makes one call and leaves no listener on the caller signal', async () => {
    const h = harness()
    const parent = new AbortController()
    let listeners = 0
    const add = parent.signal.addEventListener.bind(parent.signal)
    const remove = parent.signal.removeEventListener.bind(parent.signal)
    parent.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => { listeners++; add(...args) }) as AbortSignal['addEventListener']
    parent.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => { listeners--; remove(...args) }) as AbortSignal['removeEventListener']
    let calls = 0
    let signal: AbortSignal | undefined
    const pending = runActivity<string>({
      key: 'mid-cancel', timeoutMs: 60_000, retry: POLICY,
      run: ctx => {
        calls++
        signal = ctx.signal
        return new Promise<string>(() => {})
      },
    }, { clock: h.clock, random: () => 0.5, journal: h.journal, signal: parent.signal })
    await h.clock.advance(10)
    expect(listeners).toBe(1)
    parent.abort()
    const result = await pending
    await h.clock.advance(10_000)
    expect(calls).toBe(1)
    expect(signal?.aborted).toBe(true)
    expect(result).toMatchObject({ ok: false, code: 'ABORTED', class: ErrorClass.TRANSIENT, attempts: 1, exhausted: false })
    expect(listeners).toBe(0)
    expect(h.clock.pending()).toBe(0)
  })

  it('a heartbeat after the attempt ended is ignored', async () => {
    const h = harness()
    const beats: unknown[] = []
    let late: ActivityContext | undefined
    const pending = runActivity<string>({
      key: 'late-beat', timeoutMs: 60_000, idleMs: 100, retry: { ...POLICY, maxAttempts: 1 },
      heartbeat: details => void beats.push(details),
      run: ctx => {
        late = ctx
        return new Promise<string>(() => {})
      },
    }, { clock: h.clock, random: () => 0 })
    await h.clock.advance(100)
    expect(await pending).toMatchObject({ code: 'ACTIVITY_IDLE' })
    late?.heartbeat('after')
    expect(late).toBeDefined()
    expect(beats).toEqual([])
  })
})

describe('E3.1 final classes and exhaustion', () => {
  it('a usage window is never retried, even when the policy lists nothing as non-retryable, and keeps its reset time', async () => {
    const h = harness(Date.parse('2026-01-15T12:00:00Z'))
    let calls = 0
    const result = await runActivity<never>({
      key: 'usage', timeoutMs: 60_000, retry: { ...POLICY, nonRetryable: [] },
      run: async () => {
        calls++
        throw new Error('5-hour limit reached ∙ resets 3pm (America/New_York)')
      },
    }, { clock: h.clock, random: () => 0, journal: h.journal })
    expect(calls).toBe(1)
    expect(result).toMatchObject({ ok: false, class: ErrorClass.USAGE_WINDOW, resetAt: '2026-01-15T20:00:00.000Z', attempts: 1, exhausted: false })
    expect(h.retries()).toEqual([])
  })

  it('exhausted is set only for a retryable class whose attempts are spent', async () => {
    const h = harness()
    const once = { ...POLICY, maxAttempts: 1 }
    const fault = await runActivity<never>({
      key: 'fault', timeoutMs: 60_000, retry: once,
      run: async () => { throw new Error('verify red') },
    }, { clock: h.clock, random: () => 0 })
    const transient = await runActivity<never>({
      key: 'transient', timeoutMs: 60_000, retry: once,
      run: async () => { throw overloaded() },
    }, { clock: h.clock, random: () => 0 })
    expect(fault).toMatchObject({ class: ErrorClass.TASK_FAULT, attempts: 1, exhausted: false })
    expect(transient).toMatchObject({ class: ErrorClass.TRANSIENT, attempts: 1, exhausted: true })
  })
})
