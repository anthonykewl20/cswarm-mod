// v0.2 E3.1 (#17) · the runtime's Activity abstraction (design §3.3). One unit of side-effecting work
// (an agent query, a git call, a verify run) with a hard wall-clock deadline, an optional heartbeat
// idle window, and a retry policy keyed on the failure class from `shared/errors` (`classify`), never
// on reason text. The runner never throws: it returns a typed result and records each attempt through
// an injected journal. Time and jitter are injected (`clock`, `random`), so a run is reproducible.

import { setTimeout as sleepFor } from 'node:timers/promises'
import { classify, ErrorClass } from '../../shared/errors'
import type { ErrorClassification } from '../../shared/errors'
import { thrownText } from '../../shared/safe-json'
import { CswarmError } from '../support'

export type RetryPolicy = {
  /** The backoff cap before the first retry, in ms. */
  initialMs: number
  /** The cap grows by this factor per attempt (exponential backoff). */
  factor: number
  /** The cap never exceeds this, in ms. */
  maxMs: number
  /** Attempts in all, the first one included (at least 1). */
  maxAttempts: number
  /** Classes returned at once, never retried. INVARIANT and USAGE_WINDOW are always final. */
  nonRetryable: readonly ErrorClass[]
}

/** One attempt's view. `signal` is advisory: a run() that ignores it keeps running after an abort and may overlap the next attempt. */
export type ActivityContext = {
  readonly key: string
  /** 1-based attempt number. */
  readonly attempt: number
  /** Aborted when the attempt passes its deadline or idle window, or the caller cancels. */
  readonly signal: AbortSignal
  /** Proof of life: resets the idle window. `details` is passed to the activity's heartbeat observer. */
  heartbeat(details?: unknown): void
}

export type Activity<T> = {
  /** Stable idempotency key (the journal's key). */
  key: string
  run(ctx: ActivityContext): Promise<T>
  /** Hard wall-clock deadline of one attempt, in ms. Past it the attempt is aborted as TRANSIENT. */
  timeoutMs: number
  /** With no heartbeat for this long, the attempt is aborted as TRANSIENT. Omitted: no idle check. */
  idleMs?: number
  /** Observer of each `ctx.heartbeat(details)`. */
  heartbeat?: (details: unknown, attempt: number) => void
  retry: RetryPolicy
}

/** Only TRANSIENT is retried: the policy most activities want. */
export const DEFAULT_NON_RETRYABLE: readonly ErrorClass[] = [ErrorClass.USAGE_WINDOW, ErrorClass.TASK_FAULT, ErrorClass.PREREQUISITE, ErrorClass.SYSTEMIC, ErrorClass.INVARIANT]

/** Classes this runner never retries whatever the policy says: a tamper stops, a usage window is waited out by admission (§3.3). */
const ALWAYS_FINAL: ReadonlySet<ErrorClass> = new Set([ErrorClass.INVARIANT, ErrorClass.USAGE_WINDOW])

export type ActivityClock = {
  /** Epoch ms. */
  now(): number
  /** Resolves after `ms`; rejects once `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export const systemClock: ActivityClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => sleepFor(ms, undefined, signal === undefined ? {} : { signal }),
}

export type ActivityEvent =
  | { type: 'ACTIVITY_ATTEMPT'; key: string; attempt: number; at: number }
  | { type: 'ACTIVITY_ATTEMPT_FAILED'; key: string; attempt: number; at: number; failure: ErrorClassification; message: string; retryInMs?: number; pausedUntil?: number }
  | { type: 'ACTIVITY_DONE'; key: string; attempts: number; at: number; ok: boolean }

/** Where attempts are recorded (the kernel journal, E2.3, implements it). */
export type ActivityJournal = { record(event: ActivityEvent): void }

/**
 * The usage-window admission gate (E3.4, `supervisor/runtime/pause.ts`). With one, an attempt starts
 * only once `admit` resolves, and a USAGE_WINDOW failure pauses the gate and runs the same attempt
 * again after the pause: a usage window never uses up an attempt.
 */
/** A pause in force: admission resumes at `until` (epoch ms). `error`: the pause holds in memory but was not recorded. */
export type AdmissionPause = { until: number; error?: unknown }

/** Consecutive usage-window pauses one runActivity call waits out before it returns the window as its result. */
export const DEFAULT_MAX_PAUSES = 6

export type ActivityAdmission = {
  /** Resolves once admission is open; rejects when `signal` aborts first. */
  admit(signal?: AbortSignal): Promise<void>
  /** Pauses admission for a usage-window failure. Never throws: a pause it could not record comes back as `error`. */
  pause(failure: ErrorClassification, message: string): AdmissionPause
  /** An admitted attempt ended in anything but a usage window. */
  resumed(): void
}

export type RunOptions = {
  clock?: ActivityClock
  /** Uniform in [0, 1): the full-jitter source. */
  random?: () => number
  journal?: ActivityJournal
  /** Cancels the whole run: the attempt in flight is aborted and nothing is retried. */
  signal?: AbortSignal
  /** Waits out usage windows instead of returning them (see ActivityAdmission). */
  admission?: ActivityAdmission
  /**
   * With `admission`: consecutive usage-window pauses waited out before the window is returned as the
   * result (a task fault quoting limit wording is classed USAGE_WINDOW). Default DEFAULT_MAX_PAUSES.
   */
  maxPauses?: number
}

export type ActivityResult<T> =
  | { ok: true; key: string; value: T; attempts: number }
  | (ErrorClassification & {
      ok: false
      key: string
      /** Attempts started: 0 when the caller signal was already aborted. */
      attempts: number
      message: string
      /** The class was retryable but every attempt was spent. */
      exhausted: boolean
      error: unknown
    })

/** The backoff cap before retry `attempt + 1`: initialMs · factor^(attempt-1), at most maxMs. */
export function backoffCapMs(policy: RetryPolicy, attempt: number): number {
  return Math.min(policy.maxMs, policy.initialMs * policy.factor ** (attempt - 1))
}

/** Full jitter: a uniform delay in [0, cap). */
export function backoffDelayMs(policy: RetryPolicy, attempt: number, random: () => number): number {
  return Math.floor(random() * backoffCapMs(policy, attempt))
}

export function isRetryable(errorClass: ErrorClass, policy: RetryPolicy): boolean {
  return !ALWAYS_FINAL.has(errorClass) && !policy.nonRetryable.includes(errorClass)
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown }

/**
 * One attempt. Its deadline, idle watchdog, caller cancel and run() all report to a single `finish`,
 * and every timer and listener is released when the attempt ends: no promise outlives the attempt
 * waiting forever (a shared never-settling promise in a race kept every attempt's callbacks alive).
 * run() is only signalled: one that ignores `ctx.signal` keeps running and may overlap the next attempt.
 */
function attemptOnce<T>(activity: Activity<T>, attempt: number, clock: ActivityClock, parent: AbortSignal | undefined): Promise<Outcome<T>> {
  return new Promise<Outcome<T>>(resolve => {
    const controller = new AbortController()
    const stop = new AbortController()
    let ended = false
    let lastBeat = clock.now()
    const onCancel = (): void => finish({ ok: false, error: new CswarmError('ABORTED', `activity ${activity.key} was cancelled`) })
    const finish = (outcome: Outcome<T>): void => {
      if (ended) return
      ended = true
      stop.abort()
      parent?.removeEventListener('abort', onCancel)
      if (!outcome.ok && !controller.signal.aborted) controller.abort(outcome.error)
      resolve(outcome)
    }
    const ctx: ActivityContext = {
      key: activity.key,
      attempt,
      signal: controller.signal,
      heartbeat(details?: unknown) {
        if (ended) return
        lastBeat = clock.now()
        activity.heartbeat?.(details, attempt)
      },
    }
    // A stopped sleep rejects (ActivityClock contract), so each timer chain settles when the attempt ends.
    clock.sleep(Math.max(0, activity.timeoutMs), stop.signal).then(
      () => finish({ ok: false, error: new CswarmError('ACTIVITY_TIMEOUT', `activity ${activity.key} attempt ${attempt} passed its ${activity.timeoutMs}ms deadline`) }),
      () => {},
    )
    const idleMs = activity.idleMs
    if (idleMs !== undefined) {
      const watch = (): void => {
        if (ended) return
        const due = lastBeat + idleMs - clock.now()
        if (due <= 0) return finish({ ok: false, error: new CswarmError('ACTIVITY_IDLE', `activity ${activity.key} attempt ${attempt} sent no heartbeat for ${idleMs}ms`) })
        clock.sleep(due, stop.signal).then(watch, () => {})
      }
      watch()
    }
    if (parent !== undefined) {
      if (parent.aborted) return onCancel()
      parent.addEventListener('abort', onCancel, { once: true })
    }
    Promise.resolve()
      .then(() => activity.run(ctx))
      .then(value => finish({ ok: true, value }), (error: unknown) => finish({ ok: false, error }))
  })
}

/** Runs an activity to a typed result: retries retryable classes with exponential backoff and full jitter, up to maxAttempts. */
export async function runActivity<T>(activity: Activity<T>, options: RunOptions = {}): Promise<ActivityResult<T>> {
  const clock = options.clock ?? systemClock
  const random = options.random ?? Math.random
  const journal = options.journal
  const parent = options.signal
  const admission = options.admission
  const maxPauses = Math.max(0, Math.floor(options.maxPauses ?? DEFAULT_MAX_PAUSES))
  let pauses = 0
  const maxAttempts = Math.max(1, Math.floor(activity.retry.maxAttempts))
  // A function, not a narrowed property read: the signal can abort while an attempt is awaited.
  const cancelled = (): boolean => parent?.aborted === true
  const cancelledBefore = (attempt: number): ActivityResult<T> => {
    const error = new CswarmError('ABORTED', `activity ${activity.key} was cancelled before attempt ${attempt}`)
    journal?.record({ type: 'ACTIVITY_DONE', key: activity.key, attempts: attempt - 1, at: clock.now(), ok: false })
    return { ok: false, key: activity.key, ...classify(error, { now: new Date(clock.now()) }), attempts: attempt - 1, message: thrownText(error), exhausted: false, error }
  }
  for (let attempt = 1; ; attempt++) {
    if (cancelled()) return cancelledBefore(attempt)
    if (admission !== undefined) {
      try {
        await admission.admit(parent)
      } catch {
        return cancelledBefore(attempt)
      }
      if (cancelled()) return cancelledBefore(attempt)
    }
    journal?.record({ type: 'ACTIVITY_ATTEMPT', key: activity.key, attempt, at: clock.now() })
    const outcome = await attemptOnce(activity, attempt, clock, parent)
    const usageWindow = !outcome.ok && admission !== undefined && !cancelled() ? classify(outcome.error, { now: new Date(clock.now()) }) : undefined
    if (usageWindow?.class === ErrorClass.USAGE_WINDOW && admission !== undefined && !outcome.ok) {
      // Paused, not failed: the same attempt runs again once admission reopens (up to maxPauses in a row).
      const message = thrownText(outcome.error)
      const paused = admission.pause(usageWindow, message)
      journal?.record({ type: 'ACTIVITY_ATTEMPT_FAILED', key: activity.key, attempt, at: clock.now(), failure: usageWindow, message, pausedUntil: paused.until })
      // Ends without spending the attempt: `attempts` counts it once, and nothing is exhausted.
      const end = (error: unknown, failure: ErrorClassification): ActivityResult<T> => {
        journal?.record({ type: 'ACTIVITY_DONE', key: activity.key, attempts: attempt, at: clock.now(), ok: false })
        return { ok: false, key: activity.key, ...failure, attempts: attempt, message: thrownText(error), exhausted: false, error }
      }
      // The pause holds in memory, but the log refused it: a broken log stops the run with its own code.
      if (paused.error !== undefined) return end(paused.error, classify(paused.error, { now: new Date(clock.now()) }))
      if (pauses >= maxPauses) return end(outcome.error, usageWindow)
      pauses++
      attempt--
      continue
    }
    if (!cancelled()) {
      pauses = 0
      admission?.resumed()
    }
    if (outcome.ok) {
      journal?.record({ type: 'ACTIVITY_DONE', key: activity.key, attempts: attempt, at: clock.now(), ok: true })
      return { ok: true, key: activity.key, value: outcome.value, attempts: attempt }
    }
    const failure = classify(outcome.error, { now: new Date(clock.now()) })
    const message = thrownText(outcome.error)
    const retryable = isRetryable(failure.class, activity.retry)
    const retryInMs = retryable && !cancelled() && attempt < maxAttempts ? backoffDelayMs(activity.retry, attempt, random) : undefined
    journal?.record({ type: 'ACTIVITY_ATTEMPT_FAILED', key: activity.key, attempt, at: clock.now(), failure, message, ...(retryInMs === undefined ? {} : { retryInMs }) })
    let error = outcome.error
    if (retryInMs !== undefined) {
      try {
        await clock.sleep(retryInMs, parent)
        continue
      } catch {
        error = new CswarmError('ABORTED', `activity ${activity.key} was cancelled during backoff`)
      }
    }
    journal?.record({ type: 'ACTIVITY_DONE', key: activity.key, attempts: attempt, at: clock.now(), ok: false })
    const last = error === outcome.error ? failure : classify(error, { now: new Date(clock.now()) })
    const exhausted = retryable && attempt >= maxAttempts && !cancelled()
    return { ok: false, key: activity.key, ...last, attempts: attempt, message: thrownText(error), exhausted, error }
  }
}
