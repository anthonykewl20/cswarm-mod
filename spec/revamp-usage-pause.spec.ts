// v0.2 E3.4 (#20) · the usage-window pause (design §3.3): a USAGE_WINDOW failure records PAUSED_UNTIL,
// shuts admission until then, lets running activities finish, re-runs the paused attempt without
// spending it, and survives a restart through the event log. Every timer runs on a fake clock.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErrorClass } from '../shared/errors'
import { openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { EventLog } from '../supervisor/kernel/log'
import { DEFAULT_MAX_PAUSES, DEFAULT_NON_RETRYABLE, runActivity } from '../supervisor/runtime/activity'
import type { Activity, ActivityClock, ActivityEvent, RetryPolicy } from '../supervisor/runtime/activity'
import { MAX_RESET_AHEAD_MS, openPauseGate, PROBE_INITIAL_MS } from '../supervisor/runtime/pause'
import { cleanupTemp, tempDir } from './helpers'

afterEach(() => cleanupTemp())

// The event log fsyncs each record on real disk: latency under load is unbounded; no assertion is on time.
vi.setConfig({ testTimeout: 30_000 })

type Timer = { at: number; seq: number; resolve: () => void }

/** A manual clock: sleeps resolve only when `advance` moves time past them, in time order. */
class FakeClock implements ActivityClock {
  private t: number
  private seq = 0
  private timers: Timer[] = []

  constructor(start: number) {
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

const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

const T0 = Date.parse('2026-12-17T12:00:00.000Z')
const MIN = 60_000
const HOUR = 60 * MIN
const RUN = 'run-1'
/** One attempt only: a usage window that spent it would end the activity. */
const ONE_ATTEMPT: RetryPolicy = { initialMs: 100, factor: 2, maxMs: 1000, maxAttempts: 1, nonRetryable: DEFAULT_NON_RETRYABLE }

function usageLimit(resetAt?: number): Error {
  return new Error(resetAt === undefined ? 'Claude usage limit reached' : `Claude usage limit reached; resets at ${new Date(resetAt).toISOString()}`)
}

/** An activity that fails with the given usage windows, in order, then returns its key. */
function scripted(key: string, windows: (number | undefined)[], runs: number[], clock: FakeClock): Activity<string> {
  let call = 0
  return {
    key,
    timeoutMs: 3 * HOUR,
    retry: ONE_ATTEMPT,
    run: async () => {
      runs.push(clock.now())
      if (call < windows.length) throw usageLimit(windows[call++])
      return key
    },
  }
}

function openLog(dir: string, clock: FakeClock): EventLog {
  return openEventLog(dir, { runId: RUN, now: () => new Date(clock.now()) })
}

function pauses(dir: string) {
  return [...readEventLog(dir)].filter(event => event.kind === 'PAUSED_UNTIL').map(event => ({ until: Date.parse(String(event.data.until)), probe: event.data.probe_ms }))
}

describe('E3.4 usage-window pause', () => {
  it('a window at t0 resetting at t0+2h admits nothing until t0+2h, lets running work finish, then work continues without spending an attempt', async () => {
    const dir = tempDir()
    const clock = new FakeClock(T0)
    const log = openLog(dir, clock)
    const gate = openPauseGate({ clock, log })
    const events: ActivityEvent[] = []
    const journal = { record: (event: ActivityEvent) => void events.push(event) }

    // Already running when the window hits: it is not aborted and finishes during the pause.
    const runningRuns: number[] = []
    const running = runActivity<string>(
      { key: 'running', timeoutMs: 3 * HOUR, retry: ONE_ATTEMPT, run: async ctx => (runningRuns.push(clock.now()), await clock.sleep(30 * MIN, ctx.signal), 'running') },
      { clock, admission: gate },
    )
    await settle()

    const hitRuns: number[] = []
    const hit = runActivity(scripted('hit', [T0 + 2 * HOUR], hitRuns, clock), { clock, admission: gate, journal })
    await clock.advance(MIN)
    const laterRuns: number[] = []
    const later = runActivity(scripted('later', [], laterRuns, clock), { clock, admission: gate })

    await clock.advance(2 * HOUR - MIN - 1)
    expect(clock.now()).toBe(T0 + 2 * HOUR - 1)
    expect(hitRuns).toEqual([T0])
    expect(laterRuns).toEqual([])
    expect(gate.current()?.until).toBe(T0 + 2 * HOUR)
    expect(await running).toMatchObject({ ok: true, value: 'running', attempts: 1 })
    expect(runningRuns).toEqual([T0])

    await clock.advance(1)
    expect(await hit).toMatchObject({ ok: true, value: 'hit', attempts: 1 })
    expect(await later).toMatchObject({ ok: true, value: 'later', attempts: 1 })
    expect(hitRuns).toEqual([T0, T0 + 2 * HOUR])
    expect(laterRuns).toEqual([T0 + 2 * HOUR])
    expect(gate.current()).toBeUndefined()

    const failed = events.filter(event => event.type === 'ACTIVITY_ATTEMPT_FAILED')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ attempt: 1, pausedUntil: T0 + 2 * HOUR, failure: { class: ErrorClass.USAGE_WINDOW } })
    expect(events.flatMap(event => (event.type === 'ACTIVITY_ATTEMPT' ? [event.attempt] : []))).toEqual([1, 1])
    expect(pauses(dir)).toEqual([{ until: T0 + 2 * HOUR, probe: undefined }])
    log.close()
  })

  it('with no reset time it probes from 5 minutes, doubling per probe that hits the window again, and starts over once work runs', async () => {
    const dir = tempDir()
    const clock = new FakeClock(T0)
    const log = openLog(dir, clock)
    const gate = openPauseGate({ clock, log })

    const runs: number[] = []
    const probing = runActivity(scripted('probe', [undefined, undefined, undefined], runs, clock), { clock, admission: gate })
    await clock.advance(5 * MIN - 1)
    expect(runs).toEqual([T0])
    await clock.advance(1 + 10 * MIN + 20 * MIN)
    expect(await probing).toMatchObject({ ok: true, value: 'probe', attempts: 1 })
    expect(runs).toEqual([T0, T0 + 5 * MIN, T0 + 15 * MIN, T0 + 35 * MIN])
    expect(pauses(dir)).toEqual([
      { until: T0 + 5 * MIN, probe: PROBE_INITIAL_MS },
      { until: T0 + 15 * MIN, probe: 2 * PROBE_INITIAL_MS },
      { until: T0 + 35 * MIN, probe: 4 * PROBE_INITIAL_MS },
    ])

    // The probe succeeded: the next unknown window starts the ladder at 5 minutes again.
    const again: number[] = []
    const next = runActivity(scripted('again', [undefined], again, clock), { clock, admission: gate })
    await clock.advance(PROBE_INITIAL_MS)
    expect(await next).toMatchObject({ ok: true, attempts: 1 })
    expect(again).toEqual([T0 + 35 * MIN, T0 + 40 * MIN])
    log.close()
  })

  it('the probe stops growing at PROBE_MAX_MS, and windows met while paused add no pause', async () => {
    const clock = new FakeClock(T0)
    const gate = openPauseGate({ clock })
    const window = { class: ErrorClass.USAGE_WINDOW, rule: 'usage_limit' }
    const steps: number[] = []
    for (let i = 0; i < 6; i++) {
      const start = clock.now()
      const { until } = gate.pause(window, 'limit')
      expect(gate.pause(window, 'limit').until).toBe(until)
      steps.push(until - start)
      await clock.advance(until - start)
    }
    expect(steps).toEqual([5, 10, 20, 40, 60, 60].map(m => m * MIN))
  })

  it('the pause survives a supervisor restart: a gate rebuilt from the log keeps admission shut until the logged time', async () => {
    const dir = tempDir()
    const clock = new FakeClock(T0)
    const log = openLog(dir, clock)
    const before = openPauseGate({ clock, log })
    const stop = new AbortController()
    const runs: number[] = []
    const first = runActivity(scripted('first', [T0 + 2 * HOUR], runs, clock), { clock, admission: before, signal: stop.signal })
    await clock.advance(MIN)
    // The supervisor dies while the activity waits out the window.
    stop.abort()
    expect(await first).toMatchObject({ ok: false, code: 'ABORTED' })
    log.close()

    const reopened = openLog(dir, clock)
    const after = openPauseGate({ clock, log: reopened })
    expect(after.current()?.until).toBe(T0 + 2 * HOUR)
    const resumedRuns: number[] = []
    const resumed = runActivity(scripted('resumed', [], resumedRuns, clock), { clock, admission: after })
    await clock.advance(2 * HOUR - MIN - 1)
    expect(resumedRuns).toEqual([])
    await clock.advance(1)
    expect(await resumed).toMatchObject({ ok: true, value: 'resumed', attempts: 1 })
    expect(resumedRuns).toEqual([T0 + 2 * HOUR])
    reopened.close()
  })
})

const DAY = 24 * HOUR
const WINDOW = { class: ErrorClass.USAGE_WINDOW, rule: 'usage_limit' }
const resetAt = (at: number) => ({ ...WINDOW, resetAt: new Date(at).toISOString() })

describe('E3.4 usage-window pause: bounds and edge cases', () => {
  it('a pause the closed log refuses still holds in memory, and runActivity resolves with the coded error', async () => {
    const dir = tempDir()
    const clock = new FakeClock(T0)
    const log = openLog(dir, clock)
    const gate = openPauseGate({ clock, log })
    log.close()
    const events: ActivityEvent[] = []
    const runs: number[] = []
    const result = await runActivity(scripted('unlogged', [T0 + 2 * HOUR], runs, clock), { clock, admission: gate, journal: { record: event => void events.push(event) } })
    expect(result).toMatchObject({ ok: false, code: 'EVENT_LOG_CLOSED', class: ErrorClass.SYSTEMIC, attempts: 1, exhausted: false })
    expect(gate.current()?.until).toBe(T0 + 2 * HOUR)
    expect(events.map(event => event.type)).toEqual(['ACTIVITY_ATTEMPT', 'ACTIVITY_ATTEMPT_FAILED', 'ACTIVITY_DONE'])
    expect(events[1]).toMatchObject({ pausedUntil: T0 + 2 * HOUR })
  })

  it('a reset time more than MAX_RESET_AHEAD_MS ahead falls back to the 5-minute probe; one at the bound is kept', () => {
    const clock = new FakeClock(T0)
    const gate = openPauseGate({ clock })
    expect(gate.pause(resetAt(T0 + MAX_RESET_AHEAD_MS + 1), 'limit').until).toBe(T0 + PROBE_INITIAL_MS)
    expect(gate.current()).toMatchObject({ probeMs: PROBE_INITIAL_MS })
    expect(gate.pause(resetAt(T0 + MAX_RESET_AHEAD_MS), 'limit').until).toBe(T0 + MAX_RESET_AHEAD_MS)
  })

  it('a logged pause further than MAX_RESET_AHEAD_MS past its own event time is not restored', () => {
    const dir = tempDir()
    const clock = new FakeClock(T0)
    const log = openLog(dir, clock)
    log.append({ kind: 'PAUSED_UNTIL', key: 'pause:near', data: { until: new Date(T0 + HOUR).toISOString(), reason: 'limit' } })
    log.append({ kind: 'PAUSED_UNTIL', key: 'pause:far', data: { until: '2099-01-01T00:00:00.000Z', reason: 'limit' } })
    log.close()
    const reopened = openLog(dir, clock)
    expect(openPauseGate({ clock, log: reopened }).current()?.until).toBe(T0 + HOUR)
    reopened.close()
  })

  it('a reset time already past probes from now instead of pausing in the past', () => {
    const clock = new FakeClock(T0)
    const gate = openPauseGate({ clock })
    expect(gate.pause(resetAt(T0 - HOUR), 'limit').until).toBe(T0 + PROBE_INITIAL_MS)
    expect(gate.current()).toMatchObject({ until: T0 + PROBE_INITIAL_MS, probeMs: PROBE_INITIAL_MS })
  })

  it('a pause only moves later: a reset at +60 min then one at +30 min keeps +60, recorded once', () => {
    const dir = tempDir()
    const clock = new FakeClock(T0)
    const log = openLog(dir, clock)
    const gate = openPauseGate({ clock, log })
    expect(gate.pause(resetAt(T0 + 60 * MIN), 'limit').until).toBe(T0 + 60 * MIN)
    expect(gate.pause(resetAt(T0 + 30 * MIN), 'limit').until).toBe(T0 + 60 * MIN)
    expect(gate.current()?.until).toBe(T0 + 60 * MIN)
    expect(pauses(dir)).toEqual([{ until: T0 + 60 * MIN, probe: undefined }])
    log.close()
  })

  it('a waiter re-checks after the pause is extended: waking at the old until it keeps waiting', async () => {
    const clock = new FakeClock(T0)
    const gate = openPauseGate({ clock })
    gate.pause(WINDOW, 'limit')
    let admittedAt: number | undefined
    void gate.admit().then(() => (admittedAt = clock.now()))
    await clock.advance(4 * MIN)
    gate.pause(resetAt(T0 + 60 * MIN), 'limit')
    await clock.advance(MIN)
    expect(admittedAt).toBeUndefined()
    await clock.advance(55 * MIN)
    expect(admittedAt).toBe(T0 + 60 * MIN)
  })

  it('a restart restores the latest of several logged pauses with its probe_ms, so the next probe doubles it', async () => {
    const dir = tempDir()
    const clock = new FakeClock(T0)
    const log = openLog(dir, clock)
    const before = openPauseGate({ clock, log })
    before.pause(WINDOW, 'limit')
    await clock.advance(PROBE_INITIAL_MS)
    expect(before.pause(WINDOW, 'limit').until).toBe(T0 + 15 * MIN)
    log.close()

    await clock.advance(MIN)
    const reopened = openLog(dir, clock)
    const after = openPauseGate({ clock, log: reopened })
    expect(after.current()).toMatchObject({ until: T0 + 15 * MIN, probeMs: 2 * PROBE_INITIAL_MS })
    await clock.advance(9 * MIN)
    expect(after.pause(WINDOW, 'limit').until).toBe(T0 + 35 * MIN)
    reopened.close()
  })

  it('a restart after the logged pause ended starts the probe ladder over at 5 minutes', async () => {
    const dir = tempDir()
    const clock = new FakeClock(T0)
    const log = openLog(dir, clock)
    const before = openPauseGate({ clock, log })
    for (let i = 0; i < 4; i++) await clock.advance(before.pause(WINDOW, 'limit').until - clock.now())
    expect(pauses(dir).at(-1)?.probe).toBe(8 * PROBE_INITIAL_MS)
    log.close()

    await clock.advance(3 * DAY)
    const reopened = openLog(dir, clock)
    const after = openPauseGate({ clock, log: reopened })
    expect(after.pause(WINDOW, 'limit').until - clock.now()).toBe(PROBE_INITIAL_MS)
    reopened.close()
  })

  it('stops at DEFAULT_MAX_PAUSES consecutive pauses and returns the window, without spending the attempt', async () => {
    const clock = new FakeClock(T0)
    const gate = openPauseGate({ clock })
    const runs: number[] = []
    let result: unknown
    void runActivity(scripted('daily', Array<undefined>(100).fill(undefined), runs, clock), { clock, admission: gate }).then(value => (result = value))
    await clock.advance(2 * DAY)
    expect(runs).toHaveLength(DEFAULT_MAX_PAUSES + 1)
    expect(result).toMatchObject({ ok: false, class: ErrorClass.USAGE_WINDOW, attempts: 1, exhausted: false })

    const capped: number[] = []
    let short: unknown
    void runActivity(scripted('capped', Array<undefined>(100).fill(undefined), capped, clock), { clock, admission: gate, maxPauses: 1 }).then(value => (short = value))
    await clock.advance(2 * DAY)
    expect(capped).toHaveLength(2)
    expect(short).toMatchObject({ ok: false, class: ErrorClass.USAGE_WINDOW, attempts: 1 })
  })
})
