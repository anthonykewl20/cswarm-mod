// v0.2 E3.2 (#18) · the agent activity (design §3.3): one SDK `query()` run inside runActivity, with a
// hard wall-clock deadline per role and a stream idle timeout. Every stream message is a heartbeat; an
// in-process tool call keeps the run alive while it works and pauses the deadline (W3-D1: the deadline
// budgets the model's wall-clock, not supervisor-run verify time). Past the deadline or the idle window the
// run's AbortController is aborted, the stream is abandoned even if it never yields again, and the run
// settles with what it streamed so far (its partial-result record). The stop is classed TRANSIENT.
// v0.2 E11.1 (#34): a worker run also has a token budget (policy maxTokens): once the tokens it reports
// (`ctx.tokens`) reach it, the run is stopped the same way (ACTIVITY_TOKEN_BUDGET, classed TASK_FAULT), and
// a worker tier's deadline is its policy maxWallSec. The turn cap is only a high backstop.

import { ErrorClass, classOfCode, classify } from '../../shared/errors'
import type { ErrorClassification } from '../../shared/errors'
import { thrownText } from '../../shared/safe-json'
import type { AgentRole } from '../prompts'
import type { BudgetPolicy } from '../../shared/schemas'
import { CswarmError } from '../support'
import { DEFAULT_NON_RETRYABLE, runActivity, systemClock } from './activity'
import type { ActivityClock, ActivityContext, RetryPolicy } from './activity'

/**
 * The wall-clock budget of each role, in seconds: shown to the model in the `[clock: ...]` tool
 * footer, and enforced as the run's hard deadline (one constant, so the two never disagree).
 * Decision W3-D1: the deadline budgets the model's wall-clock only. While a cswarm tool call is in
 * flight (`keepAlive`: run_verify and the like, which have their own timeouts) the deadline clock is
 * paused as well as the idle timer, so supervisor-run verify time never spends it.
 */
export const AGENT_CLOCK_BUDGET_SEC: Readonly<Record<AgentRole, number>> = { haiku_grunt: 300, sonnet_coder: 900, opus_orchestrator: 900, opus_reviewer: 600 }

/** With no stream message (and no tool call in flight) for this long, a run is aborted, in seconds. */
export const AGENT_STREAM_IDLE_SEC: Readonly<Record<AgentRole, number>> = { haiku_grunt: 120, sonnet_coder: 180, opus_orchestrator: 300, opus_reviewer: 300 }

/** The scout's deadline and idle window, in seconds (it has no clock footer). */
export const SCOUT_CLOCK_BUDGET_SEC = 300
export const SCOUT_STREAM_IDLE_SEC = 120

export type AgentActivityLimits = { deadlineMs: number; idleMs: number; maxTokens?: number }

/** v0.2 (#34): the budget-policy tier whose maxWallSec and maxTokens budget a worker role. */
const WORKER_TIER_OF: Partial<Record<AgentRole, 'haiku' | 'sonnet'>> = { haiku_grunt: 'haiku', sonnet_coder: 'sonnet' }

/**
 * A role's limits. v0.2 (#34): with the budget policy, a worker role (haiku_grunt, sonnet_coder) is
 * budgeted by its tier's maxWallSec (its deadline) and maxTokens; the other roles keep their constants.
 */
export function agentActivityLimits(role: AgentRole, policy?: Pick<BudgetPolicy, 'haiku' | 'sonnet'>): AgentActivityLimits {
  const tier = WORKER_TIER_OF[role]
  const t = tier === undefined ? undefined : policy?.[tier]
  const idleMs = AGENT_STREAM_IDLE_SEC[role] * 1000
  if (t === undefined) return { deadlineMs: AGENT_CLOCK_BUDGET_SEC[role] * 1000, idleMs }
  return { deadlineMs: t.maxWallSec * 1000, idleMs, maxTokens: t.maxTokens }
}

export const SCOUT_ACTIVITY_LIMITS: AgentActivityLimits = { deadlineMs: SCOUT_CLOCK_BUDGET_SEC * 1000, idleMs: SCOUT_STREAM_IDLE_SEC * 1000 }

/** Why the activity stopped a run: its deadline, its idle window or (#34) its token budget. */
export type AgentActivityStop = { code: 'ACTIVITY_TIMEOUT' | 'ACTIVITY_IDLE' | 'ACTIVITY_TOKEN_BUDGET'; class: ErrorClass; message: string }

export type AgentActivityContext = {
  /** Aborted (with the stop's CswarmError as reason) when the run passes its deadline or idle window. */
  readonly signal: AbortSignal
  /** Proof of life: call it on every stream message. */
  heartbeat(): void
  /** Runs `work` (an in-process tool call) as proof of life: the idle window cannot lapse while it runs. */
  keepAlive<T>(work: () => Promise<T>): Promise<T>
  /** v0.2 (#34): the tokens the run has spent so far (every request summed); at the spec's maxTokens it is stopped. */
  tokens(total: number): void
}

export type AgentActivitySpec = AgentActivityLimits & { key: string; clock?: ActivityClock }

const STOP_CODES: ReadonlySet<string> = new Set(['ACTIVITY_TIMEOUT', 'ACTIVITY_IDLE'])

/** The longest delay a Node timer takes: runActivity's own deadline is unused (the model-time one below rules). */
const MAX_TIMER_MS = 2_147_483_647

/**
 * The model-time deadline: wall-clock that runs only while no tool call is in flight. `pause()` and
 * `resume()` bracket each tool call (they nest); past `deadlineMs` of model time `onExpire` fires once.
 */
function modelDeadline(clock: ActivityClock, deadlineMs: number, onExpire: () => void) {
  const stop = new AbortController()
  const start = clock.now()
  let inFlight = 0
  let pausedAt = 0
  let paused = 0
  let parked = false
  const spent = (): number => clock.now() - start - paused
  const watch = (): void => {
    if (stop.signal.aborted) return
    if (inFlight > 0) {
      parked = true
      return
    }
    const due = deadlineMs - spent()
    if (due <= 0) {
      stop.abort()
      return onExpire()
    }
    clock.sleep(due, stop.signal).then(watch, () => {})
  }
  return {
    start: watch,
    pause(): void {
      if (inFlight++ === 0) pausedAt = clock.now()
    },
    resume(): void {
      if (--inFlight > 0) return
      paused += clock.now() - pausedAt
      if (parked) {
        parked = false
        watch()
      }
    },
    end: (): void => stop.abort(),
  }
}

/** Beats every half idle window while `work` runs, then once more when it ends. */
async function keepAliveWhile<T>(ctx: ActivityContext, clock: ActivityClock, idleMs: number, work: () => Promise<T>): Promise<T> {
  const stop = new AbortController()
  const every = Math.max(1, Math.floor(idleMs / 2))
  const beat = (): void => {
    ctx.heartbeat()
    clock.sleep(every, stop.signal).then(beat, () => {})
  }
  beat()
  try {
    return await work()
  } finally {
    stop.abort()
    ctx.heartbeat()
  }
}

/**
 * Runs `body` as one attempt with the given deadline and idle window. `body` must wire `ctx.signal`
 * to its own abort and settle once it fires (iterate the stream with `untilAborted`): its value is
 * then the partial-result record, returned with `stopped`. A throw from `body` itself is rethrown.
 */
export async function runAgentActivity<T>(spec: AgentActivitySpec, body: (ctx: AgentActivityContext) => Promise<T>): Promise<{ value: T; stopped?: AgentActivityStop }> {
  const clock = spec.clock ?? systemClock
  let inner: Promise<T> | undefined
  // The body's signal: the idle stop (runActivity's) or the model-time deadline (ours).
  const stop = new AbortController()
  // Our own stops (the model-time deadline, the token budget): the first one wins.
  let expired: CswarmError | undefined
  const deadline = modelDeadline(clock, spec.deadlineMs, () => {
    if (expired !== undefined) return
    expired = new CswarmError('ACTIVITY_TIMEOUT', `activity ${spec.key} passed its ${spec.deadlineMs}ms deadline of model time`)
    stop.abort(expired)
  })
  const tokens = (total: number): void => {
    if (spec.maxTokens === undefined || expired !== undefined || stop.signal.aborted || !(total >= spec.maxTokens)) return
    expired = new CswarmError('ACTIVITY_TOKEN_BUDGET', `activity ${spec.key} spent ${total} tokens, its ${spec.maxTokens}-token budget`)
    stop.abort(expired)
  }
  let result: Awaited<ReturnType<typeof runActivity<T>>>
  try {
    result = await runActivity<T>(
      {
        key: spec.key,
        timeoutMs: MAX_TIMER_MS,
        idleMs: spec.idleMs,
        retry: { initialMs: 0, factor: 1, maxMs: 0, maxAttempts: 1, nonRetryable: [] },
        run: ctx => {
          ctx.signal.addEventListener('abort', () => stop.abort(ctx.signal.reason), { once: true })
          deadline.start()
          const keepAlive = async <R>(work: () => Promise<R>): Promise<R> => {
            deadline.pause()
            try {
              return await keepAliveWhile(ctx, clock, spec.idleMs, work)
            } finally {
              deadline.resume()
            }
          }
          inner = body({ signal: stop.signal, heartbeat: () => ctx.heartbeat(), keepAlive, tokens })
          return inner
        },
      },
      { clock },
    )
  } finally {
    deadline.end()
  }
  if (result.ok) {
    if (expired === undefined) return { value: result.value }
    const code = expired.code as AgentActivityStop['code']
    return { value: result.value, stopped: { code, class: classOfCode(code), message: expired.message } }
  }
  if (inner === undefined || result.code === undefined || !STOP_CODES.has(result.code)) throw result.error
  const value = await inner
  const message = result.error instanceof Error ? result.error.message : result.message
  return { value, stopped: { code: result.code as AgentActivityStop['code'], class: result.class, message } }
}

/**
 * Iterates `stream` until it ends or `signal` aborts. On abort it stops at once, even when the stream
 * never yields again (a stalled SDK stream), and asks the iterator to close without waiting for it.
 */
export async function* untilAborted<T>(stream: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T, void, undefined> {
  const iterator = stream[Symbol.asyncIterator]()
  let aborted: Promise<'aborted'> | undefined
  let release: (() => void) | undefined
  if (!signal.aborted) {
    aborted = new Promise(resolve => {
      const onAbort = (): void => resolve('aborted')
      signal.addEventListener('abort', onAbort, { once: true })
      release = () => signal.removeEventListener('abort', onAbort)
    })
  }
  let done = false
  try {
    while (!signal.aborted) {
      const step = await Promise.race([iterator.next(), aborted as Promise<'aborted'>])
      if (step === 'aborted') break
      if (step.done === true) {
        done = true
        return
      }
      yield step.value
    }
  } finally {
    release?.()
    if (!done && signal.aborted) {
      // Never awaited: a stalled iterator may not settle its return() either.
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => {})
    } else if (!done) {
      // A consumer that stops early closes the stream as `for await` would.
      await iterator.return?.()
    }
  }
}

/** The stop as a result's `error` text: `<code>: <message>`. */
export function stopText(stop: AgentActivityStop): string {
  return `${stop.code}: ${stop.message}`
}

// ---------------------------------------------------------------------------------------------
// v0.2 E3.3 (#19): transient model errors are retried, never terminal

/**
 * The retry policy of a model run that failed TRANSIENT (429, 529, overloaded, a network error):
 * up to 4 attempts in all, full-jitter backoff capped at 5 s, 10 s, 20 s. A usage window is never
 * retried here (runActivity returns it at once); every other class stands as it is.
 */
export const MODEL_TRANSIENT_RETRY: RetryPolicy = { initialMs: 5_000, factor: 2, maxMs: 60_000, maxAttempts: 4, nonRetryable: DEFAULT_NON_RETRYABLE }

/** A failed attempt about to be retried: its value (undefined when it threw), class and error text. */
export type TransientAttempt<R> = { attempt: number; value?: R; failure: ErrorClassification; message: string }

export type TransientRetryOptions<R> = {
  /** The activity key (the agent run id). */
  key: string
  policy?: RetryPolicy
  clock?: ActivityClock
  random?: () => number
  /** The run's own cancel: no new attempt starts once it aborts; the attempt in flight settles on its own. */
  signal?: AbortSignal
  /** Why a returned value failed (with its error text), or undefined when it stands. Only TRANSIENT is retried. */
  failureOf(value: R): (ErrorClassification & { message: string }) | undefined
  /** Called before each retry starts, with the attempt it replaces. Best effort: a throw is ignored. */
  onRetry?(previous: TransientAttempt<R>): void | Promise<void>
}

export type TransientRetryResult<R> = {
  value: R
  /** Attempts started, the first included. */
  attempts: number
  /** Every attempt failed TRANSIENT: `value` is the last one's. */
  exhausted: boolean
}

/** A returned value that failed TRANSIENT, thrown so runActivity retries it (classed by its carried class). */
class TransientValue<R> extends Error {
  readonly class: ErrorClass
  readonly code: string | undefined
  constructor(
    readonly value: R,
    failure: ErrorClassification & { message: string },
  ) {
    super(failure.message === '' ? `a ${failure.rule} failure` : failure.message)
    this.class = failure.class
    this.code = failure.code
  }
}

/**
 * Runs `attempt` under runActivity with the TRANSIENT retry policy. A value `failureOf` classes
 * TRANSIENT, or a TRANSIENT throw, is retried with backoff; any other value is returned as is and
 * any other throw rethrown. Once every attempt failed TRANSIENT, the last value is returned with
 * `exhausted`, or, when the last attempt threw, CswarmError MODEL_RETRIES_EXHAUSTED (a TASK_FAULT).
 * A cancel never loses a value: the attempt in flight is awaited, and during a backoff the last
 * value is returned.
 */
export async function runWithTransientRetry<R>(attempt: (n: number) => Promise<R>, options: TransientRetryOptions<R>): Promise<TransientRetryResult<R>> {
  let pending: TransientAttempt<R> | undefined
  let last: { value: R } | undefined
  let inflight: { promise: Promise<R>; settled: boolean } | undefined
  const result = await runActivity<R>(
    {
      key: options.key,
      // Each attempt keeps its own agent deadline and idle window; this activity adds none.
      timeoutMs: MAX_TIMER_MS,
      retry: options.policy ?? MODEL_TRANSIENT_RETRY,
      run: async ctx => {
        if (pending !== undefined) {
          const previous = pending
          pending = undefined
          try {
            await options.onRetry?.(previous)
          } catch {
            // Recording a retry never stops it.
          }
        }
        last = undefined
        const current = { promise: attempt(ctx.attempt), settled: false }
        inflight = current
        let value: R
        try {
          value = await current.promise
        } catch (error) {
          current.settled = true
          pending = { attempt: ctx.attempt, failure: classify(error), message: thrownText(error) }
          throw error
        }
        current.settled = true
        const failure = options.failureOf(value)
        if (failure === undefined || failure.class !== ErrorClass.TRANSIENT) return value
        last = { value }
        pending = { attempt: ctx.attempt, value, failure, message: failure.message }
        throw new TransientValue(value, failure)
      },
    },
    { ...(options.clock === undefined ? {} : { clock: options.clock }), ...(options.random === undefined ? {} : { random: options.random }), ...(options.signal === undefined ? {} : { signal: options.signal }) },
  )
  if (result.ok) return { value: result.value, attempts: result.attempts, exhausted: false }
  // Cancelled before the first attempt: the run still starts and sees its own aborted signal.
  if (result.attempts === 0) return { value: await attempt(1), attempts: 1, exhausted: false }
  // Cancelled mid-attempt: the attempt settles on its own signal; its value is the run's.
  if (inflight !== undefined && !inflight.settled) return { value: await inflight.promise, attempts: result.attempts, exhausted: false }
  if (result.error instanceof TransientValue) return { value: result.error.value as R, attempts: result.attempts, exhausted: result.exhausted }
  // Cancelled during a backoff: the attempt before it stands.
  if (last !== undefined) return { value: last.value, attempts: result.attempts, exhausted: false }
  if (result.exhausted) throw new CswarmError('MODEL_RETRIES_EXHAUSTED', `${options.key}: ${result.attempts} attempts failed ${result.class} (${result.rule}); the last: ${result.message}`)
  throw result.error
}
