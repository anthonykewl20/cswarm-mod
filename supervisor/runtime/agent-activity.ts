// v0.2 E3.2 (#18) · the agent activity (design §3.3): one SDK `query()` run inside runActivity, with a
// hard wall-clock deadline per role and a stream idle timeout. Every stream message is a heartbeat; an
// in-process tool call keeps the run alive while it works and pauses the deadline (W3-D1: the deadline
// budgets the model's wall-clock, not supervisor-run verify time). Past the deadline or the idle window the
// run's AbortController is aborted, the stream is abandoned even if it never yields again, and the run
// settles with what it streamed so far (its partial-result record). The stop is classed TRANSIENT.

import { classOfCode } from '../../shared/errors'
import type { ErrorClass } from '../../shared/errors'
import type { AgentRole } from '../prompts'
import { CswarmError } from '../support'
import { runActivity, systemClock } from './activity'
import type { ActivityClock, ActivityContext } from './activity'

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

export type AgentActivityLimits = { deadlineMs: number; idleMs: number }

export function agentActivityLimits(role: AgentRole): AgentActivityLimits {
  return { deadlineMs: AGENT_CLOCK_BUDGET_SEC[role] * 1000, idleMs: AGENT_STREAM_IDLE_SEC[role] * 1000 }
}

export const SCOUT_ACTIVITY_LIMITS: AgentActivityLimits = { deadlineMs: SCOUT_CLOCK_BUDGET_SEC * 1000, idleMs: SCOUT_STREAM_IDLE_SEC * 1000 }

/** Why the activity stopped a run: its deadline or its idle window. */
export type AgentActivityStop = { code: 'ACTIVITY_TIMEOUT' | 'ACTIVITY_IDLE'; class: ErrorClass; message: string }

export type AgentActivityContext = {
  /** Aborted (with the stop's CswarmError as reason) when the run passes its deadline or idle window. */
  readonly signal: AbortSignal
  /** Proof of life: call it on every stream message. */
  heartbeat(): void
  /** Runs `work` (an in-process tool call) as proof of life: the idle window cannot lapse while it runs. */
  keepAlive<T>(work: () => Promise<T>): Promise<T>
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
  let expired: CswarmError | undefined
  const deadline = modelDeadline(clock, spec.deadlineMs, () => {
    expired = new CswarmError('ACTIVITY_TIMEOUT', `activity ${spec.key} passed its ${spec.deadlineMs}ms deadline of model time`)
    stop.abort(expired)
  })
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
          inner = body({ signal: stop.signal, heartbeat: () => ctx.heartbeat(), keepAlive })
          return inner
        },
      },
      { clock },
    )
  } finally {
    deadline.end()
  }
  if (result.ok) return expired === undefined ? { value: result.value } : { value: result.value, stopped: { code: 'ACTIVITY_TIMEOUT', class: classOfCode('ACTIVITY_TIMEOUT'), message: expired.message } }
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
