// v0.2 E3.4 (#20) · the usage-window pause (design §3.3). When an activity fails as USAGE_WINDOW the
// gate records `PAUSED_UNTIL <t>` in the event log and stops admitting new activities until t; the
// activities already running are never aborted, they finish (or checkpoint) on their own. At t
// admission resumes by itself: nobody resets or re-approves anything.
//
// - t is the reset time the error names (`resetAt` from `classify`). With none (or one already past),
//   the gate probes: 5 min first, then twice as long after each probe that hits the window again, up
//   to PROBE_MAX_MS. Work that runs after a pause (any outcome but another usage window) ends the ladder.
// - A reset time more than MAX_RESET_AHEAD_MS ahead is not believed (a misread or hostile message would
//   otherwise pause for years): the gate probes instead, and a logged pause that far past its own event
//   time is not restored.
// - Recording is best effort for the gate: the pause holds in memory even when the log refuses the
//   append, and `pause` hands that error back instead of throwing it.
// - A pause only ever moves later: several activities hitting one window at once record one pause, and
//   a probe step is climbed only by a usage window met after the previous pause ended.
// - The pause is an event, so it survives a restart: `openPauseGate` rebuilds it from the log
//   (`pauseStateOf`), and admission stays shut until the logged time.
// - Time is injected (`clock`): a spec drives the whole window on a fake clock.

import type { CswarmEvent } from '../../types'
import type { ErrorClassification } from '../../shared/errors'
import { readEventLog } from '../kernel/log'
import type { EventLog } from '../kernel/log'
import { systemClock } from './activity'
import type { ActivityAdmission, ActivityClock, AdmissionPause } from './activity'

/** The first probe when the usage window names no reset time. */
export const PROBE_INITIAL_MS = 5 * 60_000
/** Probes stop growing at this interval. */
export const PROBE_MAX_MS = 60 * 60_000
/** A parsed reset time further ahead than this (8 days: past a weekly window) is ignored; the gate probes instead. */
export const MAX_RESET_AHEAD_MS = 8 * 24 * 60 * 60_000
/** The event a pause is recorded as (registered in shared/events.ts). */
export const PAUSE_EVENT_KIND = 'PAUSED_UNTIL'

const REASON_MAX = 500

export type PauseState = {
  /** Epoch ms at which admission resumes. */
  until: number
  reason: string
  /** The probe interval that set `until`, in ms; undefined when `until` is a parsed reset time. */
  probeMs?: number
}

export type PauseGate = ActivityAdmission & {
  /** The pause in force at the clock's now, or undefined when admission is open. */
  current(): PauseState | undefined
}

export type PauseGateOptions = {
  clock?: ActivityClock
  /** Where pauses are recorded, and rebuilt from when the gate opens. Omitted: in memory only. */
  log?: EventLog
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The latest pause the events record (PAUSED_UNTIL with a readable `until` at most MAX_RESET_AHEAD_MS
 * after its own event time), whether or not it has ended.
 */
export function pauseStateOf(events: Iterable<CswarmEvent>): PauseState | undefined {
  let state: PauseState | undefined
  for (const event of events) {
    if (event.kind !== PAUSE_EVENT_KIND || !isRecord(event.data)) continue
    const until = typeof event.data.until === 'string' ? Date.parse(event.data.until) : NaN
    if (!Number.isFinite(until)) continue
    const at = Date.parse(String(event.at))
    if (!Number.isFinite(at) || until - at > MAX_RESET_AHEAD_MS) continue
    const probe = event.data.probe_ms
    state = { until, reason: String(event.data.reason), ...(typeof probe === 'number' && probe > 0 ? { probeMs: probe } : {}) }
  }
  return state
}

function reasonOf(failure: ErrorClassification, message: string): string {
  const text = message.replace(/\s+/g, ' ').trim() || `usage window (${failure.rule})`
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 3)}...` : text
}

/** Opens the admission gate; with a log, the latest recorded pause is restored first. */
export function openPauseGate(options: PauseGateOptions = {}): PauseGate {
  const clock = options.clock ?? systemClock
  const log = options.log
  let state = log === undefined ? undefined : pauseStateOf(readEventLog(log.dir))
  /** Work ran after the last pause ended (or it had ended before this restart): the next unknown-reset window starts the ladder again. */
  let probeEnded = state !== undefined && clock.now() >= state.until

  const current = (): PauseState | undefined => (state !== undefined && clock.now() < state.until ? { ...state } : undefined)

  return {
    current,

    async admit(signal?: AbortSignal): Promise<void> {
      // Re-read after each sleep: the pause can have been extended meanwhile.
      for (let wait = current(); wait !== undefined; wait = current()) {
        await clock.sleep(wait.until - clock.now(), signal)
      }
      if (signal?.aborted) throw signal.reason
    },

    pause(failure: ErrorClassification, message: string): AdmissionPause {
      const now = clock.now()
      const active = current()
      const resetAt = failure.resetAt === undefined ? NaN : Date.parse(failure.resetAt)
      let next: PauseState
      if (Number.isFinite(resetAt) && resetAt > now && resetAt - now <= MAX_RESET_AHEAD_MS) {
        next = { until: resetAt, reason: reasonOf(failure, message) }
      } else if (active !== undefined) {
        // Another activity met the same window: the pause in force already covers it.
        return { until: active.until }
      } else {
        const last = probeEnded ? undefined : state?.probeMs
        const probeMs = last === undefined ? PROBE_INITIAL_MS : Math.min(PROBE_MAX_MS, last * 2)
        next = { until: now + probeMs, reason: reasonOf(failure, message), probeMs }
      }
      if (active !== undefined && next.until <= active.until) return { until: active.until }
      state = next
      probeEnded = false
      try {
        log?.append({ kind: PAUSE_EVENT_KIND, key: `pause:${new Date(next.until).toISOString()}`, data: { until: new Date(next.until).toISOString(), reason: next.reason, ...(next.probeMs === undefined ? {} : { probe_ms: next.probeMs }) } })
      } catch (error) {
        return { until: next.until, error }
      }
      return { until: next.until }
    },

    resumed(): void {
      if (current() === undefined) probeEnded = true
    },
  }
}
