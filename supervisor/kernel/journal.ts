// v0.2 E2.3 (#11) · journaled activities (design §3.2): every side effect runs between an intent and
// a done record in the event log (log.ts), under an idempotency key `task:<id>:attempt:<n>:<step>`.
//
// `withIntent(key, effect)`:
//   - key already DONE   -> returns the recorded result; the effect never runs again (replay);
//   - key with an open INTENT (no DONE or FAILED after it: a crash or a lost write between the two)
//                        -> refused with ACTIVITY_INTENT_UNRESOLVED and listed by `unresolved()`. Whether
//                           the effect happened is unknown, so it is never re-run blindly: the
//                           reconciler (E2.4) inspects git, then records a DONE (adopt) or moves on
//                           under the next attempt's key;
//   - otherwise (new, or FAILED before) -> appends ACTIVITY_INTENT, runs the effect, appends
//                           ACTIVITY_DONE with its result. An effect that throws appends ACTIVITY_FAILED
//                           (its class and code from shared/errors) and rethrows; the key may run again.
//
// The result is recorded as JSON, and the first run returns the same JSON round-trip a replay
// returns, so a caller cannot behave differently on replay. `decode` turns the recorded JSON back
// into the caller's type (and may reject it) on both paths.
//
// The journal indexes the whole log once when it is created, then its own appends. It must be the
// only code that appends ACTIVITY_* records to its log while it is open.

import { classify } from '../../shared/errors'
import { thrownText } from '../../shared/safe-json'
import { CswarmError } from '../support'
import { readEventLog } from './log'
import type { EventLog } from './log'

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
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
  if (!TASK_ID.test(taskId) || !STEP.test(step)) return undefined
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
  failure?: { class: string; code: string; message: string }
}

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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The value as a reader of the log sees it: a JSON round trip (undefined stays undefined). */
function asRecorded(value: unknown): unknown {
  const text = JSON.stringify(value)
  return text === undefined ? undefined : JSON.parse(text)
}

function failureOf(error: unknown): { class: string; code: string; message: string } {
  const classified = classify(error)
  const code = classified.code !== undefined && FAILURE_CODE.test(classified.code) ? classified.code : 'ERROR'
  const text = thrownText(error).trim() || 'the effect failed'
  return { class: classified.class, code, message: text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX - 3)}...` : text }
}

/** Opens a journal over an open event log, indexing every ACTIVITY_* record already in it. */
export function openJournal(log: EventLog): Journal {
  const entries = new Map<string, JournalEntry>()
  /** Recorded results of effects still running, by key. */
  const inFlight = new Map<string, Promise<unknown>>()

  for (const event of readEventLog(log.dir)) {
    const data = isRecord(event.data) ? event.data : {}
    if (event.kind === 'ACTIVITY_INTENT') {
      entries.set(event.key, { key: event.key, activity: String(data.activity), state: 'INTENT', intentSeq: event.seq })
      continue
    }
    const entry = entries.get(event.key)
    if (entry === undefined || entry.state !== 'INTENT') continue
    if (event.kind === 'ACTIVITY_DONE') {
      entries.set(event.key, { ...entry, state: 'DONE', settledSeq: event.seq, ...('result' in data ? { result: data.result } : {}) })
    } else if (event.kind === 'ACTIVITY_FAILED') {
      entries.set(event.key, { ...entry, state: 'FAILED', settledSeq: event.seq, failure: { class: String(data.class), code: String(data.code), message: String(data.message) } })
    }
  }

  /** Runs the effect between its records; resolves to the recorded (JSON round-trip) result. */
  async function run(key: string, step: string, attempt: number, effect: () => unknown): Promise<unknown> {
    const intent = log.append({ kind: 'ACTIVITY_INTENT', key, data: { activity: step, attempt } })
    entries.set(key, { key, activity: step, state: 'INTENT', intentSeq: intent.seq })
    let value: unknown
    try {
      value = await effect()
    } catch (error) {
      const failure = failureOf(error)
      // A FAILED record that cannot be written leaves the intent open: the reconciler decides.
      const failed = log.append({ kind: 'ACTIVITY_FAILED', key, data: { activity: step, ...failure } })
      entries.set(key, { key, activity: step, state: 'FAILED', intentSeq: intent.seq, settledSeq: failed.seq, failure })
      throw error
    }
    const recorded = asRecorded(value)
    const done = log.append({ kind: 'ACTIVITY_DONE', key, data: { activity: step, ...(recorded === undefined ? {} : { result: recorded }) } })
    entries.set(key, { key, activity: step, state: 'DONE', intentSeq: intent.seq, settledSeq: done.seq, ...(recorded === undefined ? {} : { result: recorded }) })
    return recorded
  }

  return {
    withIntent<T>(key: string, effect: () => T | Promise<T>, options: WithIntentOptions<T> = {}): Promise<T> {
      const decode = options.decode ?? ((recorded: unknown) => recorded as T)
      const parts = parseJournalKey(key)
      if (parts === undefined) return Promise.reject(new CswarmError('INVALID_JOURNAL_KEY', `${JSON.stringify(key)} is not a journal key (task:<id>:attempt:<n>:<step>)`))
      // The same key called again while its effect runs shares that run instead of seeing an open intent.
      const running = inFlight.get(key)
      if (running !== undefined) return running.then(decode)
      const entry = entries.get(key)
      if (entry?.state === 'DONE') return Promise.resolve().then(() => decode(entry.result))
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
      return started.then(decode)
    },
    entry(key: string): JournalEntry | undefined {
      const entry = entries.get(key)
      return entry === undefined ? undefined : { ...entry }
    },
    unresolved(): JournalEntry[] {
      return [...entries.values()].filter(entry => entry.state === 'INTENT').sort((a, b) => a.intentSeq - b.intentSeq).map(entry => ({ ...entry }))
    },
  }
}
