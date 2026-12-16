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
  | { type: 'ACTIVITY_ATTEMPT_FAILED'; key: string; attempt: number; at: number; failure: ErrorClassification; message: string; retryInMs?: number }
  | { type: 'ACTIVITY_DONE'; key: string; attempts: number; at: number; ok: boolean }

/** Where attempts are recorded (the kernel journal, E2.3, implements it). */
export type ActivityJournal = { record(event: ActivityEvent): void }

export type RunOptions = {
  clock?: ActivityClock
  /** Uniform in [0, 1): the full-jitter source. */
  random?: () => number
  journal?: ActivityJournal
  /** Cancels the whole run: the attempt in flight is aborted and nothing is retried. */
  signal?: AbortSignal
}

export type ActivityResult<T> =
  | { ok: true; key: string; value: T; attempts: number }
  | (ErrorClassification & {
      ok: false
      key: string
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

const never = new Promise<never>(() => {})

/** Settles when `sleep` resolves; stays pending once `stop` aborts it. */
function after(clock: ActivityClock, ms: number, stop: AbortSignal): Promise<void> {
  return clock.sleep(Math.max(0, ms), stop).catch(() => never)
}

async function attemptOnce<T>(activity: Activity<T>, attempt: number, clock: ActivityClock, parent: AbortSignal | undefined): Promise<Outcome<T>> {
  const controller = new AbortController()
  const stop = new AbortController()
  let lastBeat = clock.now()
  const ctx: ActivityContext = {
    key: activity.key,
    attempt,
    signal: controller.signal,
    heartbeat(details?: unknown) {
      lastBeat = clock.now()
      activity.heartbeat?.(details, attempt)
    },
  }
  const failWith = (error: CswarmError): Outcome<T> => ({ ok: false, error })
  const deadline = after(clock, activity.timeoutMs, stop.signal).then(() =>
    failWith(new CswarmError('ACTIVITY_TIMEOUT', `activity ${activity.key} attempt ${attempt} passed its ${activity.timeoutMs}ms deadline`)))
  const idleMs = activity.idleMs
  const idle = idleMs === undefined ? never : (async (): Promise<Outcome<T>> => {
    for (;;) {
      const due = lastBeat + idleMs - clock.now()
      if (due <= 0) return failWith(new CswarmError('ACTIVITY_IDLE', `activity ${activity.key} attempt ${attempt} sent no heartbeat for ${idleMs}ms`))
      await after(clock, due, stop.signal)
    }
  })()
  const cancelled = parent === undefined ? never : new Promise<Outcome<T>>(resolve => {
    const onAbort = (): void => resolve(failWith(new CswarmError('ABORTED', `activity ${activity.key} was cancelled`)))
    if (parent.aborted) onAbort()
    else {
      parent.addEventListener('abort', onAbort, { once: true })
      stop.signal.addEventListener('abort', () => parent.removeEventListener('abort', onAbort), { once: true })
    }
  })
  const work = Promise.resolve()
    .then(() => activity.run(ctx))
    .then((value): Outcome<T> => ({ ok: true, value }), (error: unknown): Outcome<T> => ({ ok: false, error }))
  const outcome = await Promise.race([work, deadline, idle, cancelled])
  stop.abort()
  if (!outcome.ok && !controller.signal.aborted) controller.abort(outcome.error)
  return outcome
}

/** Runs an activity to a typed result: retries retryable classes with exponential backoff and full jitter, up to maxAttempts. */
export async function runActivity<T>(activity: Activity<T>, options: RunOptions = {}): Promise<ActivityResult<T>> {
  const clock = options.clock ?? systemClock
  const random = options.random ?? Math.random
  const journal = options.journal
  const parent = options.signal
  const maxAttempts = Math.max(1, Math.floor(activity.retry.maxAttempts))
  for (let attempt = 1; ; attempt++) {
    journal?.record({ type: 'ACTIVITY_ATTEMPT', key: activity.key, attempt, at: clock.now() })
    const outcome = await attemptOnce(activity, attempt, clock, parent)
    if (outcome.ok) {
      journal?.record({ type: 'ACTIVITY_DONE', key: activity.key, attempts: attempt, at: clock.now(), ok: true })
      return { ok: true, key: activity.key, value: outcome.value, attempts: attempt }
    }
    const failure = classify(outcome.error, { now: new Date(clock.now()) })
    const message = thrownText(outcome.error)
    const retryable = isRetryable(failure.class, activity.retry)
    const retryInMs = retryable && parent?.aborted !== true && attempt < maxAttempts ? backoffDelayMs(activity.retry, attempt, random) : undefined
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
    const last = error === outcome.error ? failure : classify(error)
    return { ok: false, key: activity.key, ...last, attempts: attempt, message: thrownText(error), exhausted: retryable && attempt >= maxAttempts, error }
  }
}
