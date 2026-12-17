// v0.2 E2.3 (#11) · journaled activities (design §3.2): every side effect runs between an intent and
// a done record in the event log (log.ts), under an idempotency key `task:<id>:attempt:<n>:<step>`.
//
// `withIntent(key, effect)`:
//   - key already DONE   -> returns the recorded result; the effect never runs again (replay);
//   - key with an open INTENT (no DONE or FAILED after it: a crash or a lost write between the two)
//                        -> refused with ACTIVITY_INTENT_UNRESOLVED and listed by `unresolved()`. Whether
//                           the effect happened is unknown, so it is never re-run blindly: the
//                           reconciler (E2.4, kernel/recover.ts) inspects git, then `settle`s it:
//                           DONE (adopted) or FAILED (it did not happen; the key may run again);
//   - otherwise (new, or FAILED before) -> appends ACTIVITY_INTENT, runs the effect, appends
//                           ACTIVITY_DONE with its result. An effect that throws appends ACTIVITY_FAILED
//                           (its class and code from shared/errors) and rethrows; the key may run again.
//
// The result is recorded as JSON. The journal keeps it as JSON text, and every return path (the
// first run, an in-process replay, a caller sharing a run in flight, `entry()`) gets its own fresh
// parse of it: a caller that mutates its copy cannot change what a later replay returns, so a replay
// in this process and one after a reopen always agree. `decode` turns the recorded JSON back into
// the caller's type (and may reject it) on every path. A result that is not JSON (a BigInt, a cycle)
// is refused with INVALID_EVENT (SYSTEMIC) after the effect ran, leaving its intent open on purpose.
//
// The journal indexes the whole log once when it is created, then its own appends. It must be the
// only code that appends ACTIVITY_* records to its log while it is open.

import { classify, ERROR_CLASSES } from '../../shared/errors'
import { thrownText } from '../../shared/safe-json'
import { SAFE_TASK_ID } from '../../shared/schemas'
import { CswarmError } from '../support'
import { readEventLog } from './log'
import type { EventLog } from './log'

const STEP = /^[a-z][a-z0-9_-]{0,63}$/
const KEY = /^task:([^:]+):attempt:([1-9]\d{0,8}):([^:]+)$/
const FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/
const MESSAGE_MAX = 2_000

export type JournalKey = { taskId: string; attempt: number; step: string }

/** `task:<id>:attempt:<n>:<step>`; throws INVALID_JOURNAL_KEY for a part outside the format. */
export function journalKey(taskId: string, attempt: number, step: string): string {
  const key = `task:${taskId}:attempt:${attempt}:${step}`
  if (parseJournalKey(key) === undefined) throw new CswarmError('INVALID_JOURNAL_KEY', `${JSON.stringify(key)} is not a journal key (task:<id>:attempt:<n>:<step>)`)
  return key
}

/** The parts of a journal key, or undefined when `key` does not follow the format. */
export function parseJournalKey(key: string): JournalKey | undefined {
  const match = KEY.exec(key)
  if (match === null) return undefined
  const [, taskId, attempt, step] = match as unknown as [string, string, string, string]
  if (!SAFE_TASK_ID.test(taskId) || !STEP.test(step)) return undefined
  return { taskId, attempt: Number(attempt), step }
}

export type JournalEntryState = 'INTENT' | 'DONE' | 'FAILED'

export type JournalEntry = {
  key: string
  /** The `activity` the intent named (the key's step). */
  activity: string
  state: JournalEntryState
  /** Seq of the latest ACTIVITY_INTENT for the key. */
  intentSeq: number
  /** Seq of the DONE or FAILED record that settled it. */
  settledSeq?: number
  /** The recorded result (DONE only). */
  result?: unknown
  /** The recorded failure (FAILED only). */
  failure?: JournalFailure
}

/** A recorded failure. `cause_class` (optional) keeps the class of an underlying failure a wrapper code replaced. */
export type JournalFailure = { class: string; code: string; message: string; cause_class?: string }

export type WithIntentOptions<T> = {
  /** Turns the recorded JSON result into T (on the first run and on replay); may throw to reject it. */
  decode?: (recorded: unknown) => T
}

export type Journal = {
  /** Runs `effect` once per key, journaled; a DONE key returns its recorded result without running it. */
  withIntent<T>(key: string, effect: () => T | Promise<T>, options?: WithIntentOptions<T>): Promise<T>
  /** The key's latest state, or undefined when the log has no intent for it. */
  entry(key: string): JournalEntry | undefined
  /** Intents with no DONE or FAILED record, in seq order: the reconciler's work list. */
  unresolved(): JournalEntry[]
  /**
   * E2.4 (#12): the reconciler settles an open intent once it has inspected git: DONE with the
   * result the effect produced (adopted), or FAILED with the error that says why it did not happen
   * (the key may then run again). A key that is not open is returned unchanged, and nothing is
   * written: settling twice changes nothing. A key whose effect is running in this process is refused.
   */
  settle(key: string, outcome: SettleOutcome): JournalEntry | undefined
}

export type SettleOutcome = { state: 'DONE'; result?: unknown } | { state: 'FAILED'; error: unknown }

const isErrorClass = (value: unknown): value is string => typeof value === 'string' && (ERROR_CLASSES as readonly string[]).includes(value)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The key's state as the journal keeps it: the result as JSON text, parsed afresh for each reader. */
type Indexed = Omit<JournalEntry, 'result'> & { resultText?: string }

/** The result's JSON text, as the log records it; undefined for an undefined result. */
function recordedText(key: string, value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch (error) {
    throw new CswarmError('INVALID_EVENT', `the result of ${key} is not JSON, so it cannot be recorded (its intent stays open): ${thrownText(error)}`)
  }
}

function parseText(text: string | undefined): unknown {
  return text === undefined ? undefined : JSON.parse(text)
}

/** A caller's own copy of an entry: nothing it changes reaches the index. */
function publicEntry(indexed: Indexed): JournalEntry {
  const { resultText, failure, ...rest } = indexed
  return { ...rest, ...(resultText === undefined ? {} : { result: parseText(resultText) }), ...(failure === undefined ? {} : { failure: { ...failure } }) }
}

function failureOf(error: unknown): JournalFailure {
  const classified = classify(error)
  const code = classified.code !== undefined && FAILURE_CODE.test(classified.code) ? classified.code : 'ERROR'
  const text = thrownText(error).trim() || 'the effect failed'
  const cause = isRecord(error) || error instanceof Error ? (error as { cause_class?: unknown }).cause_class : undefined
  return { class: classified.class, code, message: text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX - 3)}...` : text, ...(isErrorClass(cause) ? { cause_class: cause } : {}) }
}

/** Opens a journal over an open event log, indexing every ACTIVITY_* record already in it. */
export function openJournal(log: EventLog): Journal {
  const entries = new Map<string, Indexed>()
  /** The recorded result text of effects still running, by key. */
  const inFlight = new Map<string, Promise<string | undefined>>()

  for (const event of readEventLog(log.dir)) {
    const data = isRecord(event.data) ? event.data : {}
    if (event.kind === 'ACTIVITY_INTENT') {
      entries.set(event.key, { key: event.key, activity: String(data.activity), state: 'INTENT', intentSeq: event.seq })
      continue
    }
    const entry = entries.get(event.key)
    if (entry === undefined || entry.state !== 'INTENT') continue
    if (event.kind === 'ACTIVITY_DONE') {
      entries.set(event.key, { ...entry, state: 'DONE', settledSeq: event.seq, ...('result' in data ? { resultText: JSON.stringify(data.result) } : {}) })
    } else if (event.kind === 'ACTIVITY_FAILED') {
      entries.set(event.key, { ...entry, state: 'FAILED', settledSeq: event.seq, failure: { class: String(data.class), code: String(data.code), message: String(data.message), ...(isErrorClass(data.cause_class) ? { cause_class: data.cause_class } : {}) } })
    }
  }

  /** Runs the effect between its records; resolves to the recorded result's JSON text. */
  async function run(key: string, step: string, attempt: number, effect: () => unknown): Promise<string | undefined> {
    const intent = log.append({ kind: 'ACTIVITY_INTENT', key, data: { activity: step, attempt } })
    entries.set(key, { key, activity: step, state: 'INTENT', intentSeq: intent.seq })
    let value: unknown
    try {
      value = await effect()
    } catch (error) {
      const failure = failureOf(error)
      let failed
      try {
        failed = log.append({ kind: 'ACTIVITY_FAILED', key, data: { activity: step, ...failure } })
      } catch (appendError) {
        // A FAILED record that cannot be written leaves the intent open: the reconciler decides. The
        // effect's own error is kept as the cause.
        if (appendError instanceof Error) appendError.cause = error
        throw appendError
      }
      entries.set(key, { key, activity: step, state: 'FAILED', intentSeq: intent.seq, settledSeq: failed.seq, failure })
      throw error
    }
    const text = recordedText(key, value)
    const done = log.append({ kind: 'ACTIVITY_DONE', key, data: { activity: step, ...(text === undefined ? {} : { result: parseText(text) }) } })
    entries.set(key, { key, activity: step, state: 'DONE', intentSeq: intent.seq, settledSeq: done.seq, ...(text === undefined ? {} : { resultText: text }) })
    return text
  }

  return {
    withIntent<T>(key: string, effect: () => T | Promise<T>, options: WithIntentOptions<T> = {}): Promise<T> {
      const decode = options.decode ?? ((recorded: unknown) => recorded as T)
      const parts = parseJournalKey(key)
      if (parts === undefined) return Promise.reject(new CswarmError('INVALID_JOURNAL_KEY', `${JSON.stringify(key)} is not a journal key (task:<id>:attempt:<n>:<step>)`))
      // The same key called again while its effect runs shares that run instead of seeing an open intent.
      const running = inFlight.get(key)
      if (running !== undefined) return running.then(text => decode(parseText(text)))
      const entry = entries.get(key)
      if (entry?.state === 'DONE') return Promise.resolve().then(() => decode(parseText(entry.resultText)))
      if (entry?.state === 'INTENT') {
        return Promise.reject(
          new CswarmError('ACTIVITY_INTENT_UNRESOLVED', `${key} has an intent (seq ${entry.intentSeq}) with no done record; reconcile it before running it again`, { key, intentSeq: entry.intentSeq }),
        )
      }
      const started = run(key, parts.step, parts.attempt, effect)
      inFlight.set(key, started)
      const clear = (): void => {
        inFlight.delete(key)
      }
      started.then(clear, clear)
      return started.then(text => decode(parseText(text)))
    },
    entry(key: string): JournalEntry | undefined {
      const entry = entries.get(key)
      return entry === undefined ? undefined : publicEntry(entry)
    },
    unresolved(): JournalEntry[] {
      return [...entries.values()].filter(entry => entry.state === 'INTENT').sort((a, b) => a.intentSeq - b.intentSeq).map(publicEntry)
    },
    settle(key: string, outcome: SettleOutcome): JournalEntry | undefined {
      const entry = entries.get(key)
      if (entry === undefined || entry.state !== 'INTENT') return entry === undefined ? undefined : publicEntry(entry)
      if (inFlight.has(key)) throw new CswarmError('ACTIVITY_INTENT_UNRESOLVED', `${key} is running in this process; only an intent left open by an earlier one is settled`, { key, intentSeq: entry.intentSeq })
      const { activity, intentSeq } = entry
      if (outcome.state === 'DONE') {
        const text = recordedText(key, outcome.result)
        const done = log.append({ kind: 'ACTIVITY_DONE', key, data: { activity, ...(text === undefined ? {} : { result: parseText(text) }) } })
        entries.set(key, { key, activity, state: 'DONE', intentSeq, settledSeq: done.seq, ...(text === undefined ? {} : { resultText: text }) })
      } else {
        const failure = failureOf(outcome.error)
        const failed = log.append({ kind: 'ACTIVITY_FAILED', key, data: { activity, ...failure } })
        entries.set(key, { key, activity, state: 'FAILED', intentSeq, settledSeq: failed.seq, failure })
      }
      return publicEntry(entries.get(key) as Indexed)
    },
  }
}
