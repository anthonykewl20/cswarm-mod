// v0.2 E2.3 (#11) · journaled activities: intent / done records under idempotency keys.
// A crash between intent and done is simulated through the event log's LogIo seam (a write that
// fails, or lands half a line, on the ACTIVITY_DONE record); no process is killed.

import { appendFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { journalKey, openJournal, parseJournalKey } from '../supervisor/kernel/journal'
import { ACTIVE_SEGMENT, openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { LogIo } from '../supervisor/kernel/log'
import { CswarmError } from '../supervisor/support'
import { cleanupTemp, expectFailure, failureOf, tempDir } from './helpers'

const RUN = 'run-1'
const KEY = 'task:T-12:attempt:2:merge'

afterEach(() => cleanupTemp())

// Real disk I/O (fsync per record): latency under load is unbounded; no assertion is on time.
vi.setConfig({ testTimeout: 30_000 })

function counter<T>(value: T) {
  const effect = vi.fn(async () => value)
  return effect
}

function activityRecords(dir: string) {
  return [...readEventLog(dir)].filter(event => event.kind.startsWith('ACTIVITY_')).map(event => ({ kind: event.kind, key: event.key, data: event.data }))
}

/** A LogIo whose write of an ACTIVITY_DONE record fails before any byte lands. */
function crashOnDone(): Partial<LogIo> {
  return {
    writeSync: (fd, buffer, offset, length) => {
      const text = Buffer.from(buffer.subarray(offset, offset + length)).toString('utf8')
      if (!text.includes('"kind":"ACTIVITY_DONE"')) return writeSync(fd, buffer, offset, length)
      throw Object.assign(new Error('simulated crash'), { code: 'EIO' })
    },
  }
}

/** The start of an ACTIVITY_DONE line with no newline: what a kill in the middle of its write leaves. */
const TORN_DONE = `{"seq":2,"at":"2026-12-17T10:00:00.000Z","run_id":"${RUN}","kind":"ACTIVITY_DONE","key":"${KEY}","data":{"activity":"mer`

describe('journal keys', () => {
  it('builds and parses task:<id>:attempt:<n>:<step>', () => {
    expect(journalKey('T-12', 2, 'merge')).toBe(KEY)
    expect(parseJournalKey(KEY)).toEqual({ taskId: 'T-12', attempt: 2, step: 'merge' })
  })

  it.each([
    ['task:T-12:attempt:0:merge'],
    ['task:T-12:merge'],
    ['task:T 12:attempt:1:merge'],
    ['task:T.12:attempt:1:merge'],
    [`task:T${'1'.repeat(48)}:attempt:1:merge`],
    ['task:T-12:attempt:1:Merge'],
    ['run:T-12:attempt:1:merge'],
  ])('refuses %s with INVALID_JOURNAL_KEY and never runs the effect', async key => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const effect = counter(1)
    await expectFailure(openJournal(log).withIntent(key, effect), 'INVALID_JOURNAL_KEY', ErrorClass.SYSTEMIC)
    log.close()
    expect(effect).not.toHaveBeenCalled()
    expect(activityRecords(dir)).toEqual([])
  })

  it('refuses to build a key from a part outside the format', async () => {
    await expectFailure(() => journalKey('T-12', 0, 'merge'), 'INVALID_JOURNAL_KEY', ErrorClass.SYSTEMIC)
    await expectFailure(() => journalKey('T:12', 1, 'merge'), 'INVALID_JOURNAL_KEY', ErrorClass.SYSTEMIC)
  })
})

describe('withIntent: a DONE key is never re-run', () => {
  it('writes INTENT then DONE with the result, and replays it without running the effect again', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const journal = openJournal(log)
    const effect = counter({ commit: 'c'.repeat(40), files: 3 })
    const first = await journal.withIntent(KEY, effect)
    const replays = await Promise.all([journal.withIntent(KEY, effect), journal.withIntent(KEY, effect)])
    log.close()
    expect(effect).toHaveBeenCalledTimes(1)
    expect(first).toEqual({ commit: 'c'.repeat(40), files: 3 })
    expect(replays).toEqual([first, first])
    expect(activityRecords(dir)).toEqual([
      { kind: 'ACTIVITY_INTENT', key: KEY, data: { activity: 'merge', attempt: 2 } },
      { kind: 'ACTIVITY_DONE', key: KEY, data: { activity: 'merge', result: first } },
    ])
  })

  it('replays the recorded result across reopens (a new process) and never runs the effect again', async () => {
    const dir = tempDir()
    const effect = counter({ branch: 'swarm/T-12', n: 1 })
    const results: unknown[] = []
    for (let run = 0; run < 3; run += 1) {
      const log = openEventLog(dir, { runId: RUN })
      results.push(await openJournal(log).withIntent(KEY, effect))
      log.close()
    }
    expect(effect).toHaveBeenCalledTimes(1)
    expect(results).toEqual([{ branch: 'swarm/T-12', n: 1 }, { branch: 'swarm/T-12', n: 1 }, { branch: 'swarm/T-12', n: 1 }])
    expect(activityRecords(dir).map(record => record.kind)).toEqual(['ACTIVITY_INTENT', 'ACTIVITY_DONE'])
  })

  it('runs the effect once when the same key is called again while it runs', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const journal = openJournal(log)
    let release: (value: number) => void = () => undefined
    const effect = vi.fn(() => new Promise<number>(resolve => (release = resolve)))
    const first = journal.withIntent(KEY, effect)
    const second = journal.withIntent(KEY, effect)
    release(7)
    expect(await Promise.all([first, second])).toEqual([7, 7])
    log.close()
    expect(effect).toHaveBeenCalledTimes(1)
  })

  it('returns the recorded JSON on the first run too, decoded the same way as a replay', async () => {
    const dir = tempDir()
    const at = new Date('2026-12-17T10:00:00.000Z')
    const effect = counter({ at, skipped: undefined })
    const decode = vi.fn((recorded: unknown) => ({ at: new Date((recorded as { at: string }).at) }))
    let log = openEventLog(dir, { runId: RUN })
    const first = await openJournal(log).withIntent(KEY, effect, { decode })
    log.close()
    log = openEventLog(dir, { runId: RUN })
    const replay = await openJournal(log).withIntent(KEY, effect, { decode })
    log.close()
    expect(decode.mock.calls).toEqual([[{ at: at.toISOString() }], [{ at: at.toISOString() }]])
    expect(first).toEqual({ at })
    expect(replay).toEqual(first)
    expect(effect).toHaveBeenCalledTimes(1)
  })

  it('records a thrown effect as ACTIVITY_FAILED with its class and code, rethrows it, and lets the key run again', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const journal = openJournal(log)
    const effect = vi.fn(async () => {
      if (effect.mock.calls.length === 1) throw new CswarmError('GIT_FAILED', 'fatal: index.lock exists')
      return 'merged'
    })
    await expectFailure(journal.withIntent(KEY, effect), 'GIT_FAILED', ErrorClass.TRANSIENT)
    expect(journal.entry(KEY)).toMatchObject({ state: 'FAILED', failure: { class: ErrorClass.TRANSIENT, code: 'GIT_FAILED' } })
    expect(journal.unresolved()).toEqual([])
    expect(await journal.withIntent(KEY, effect)).toBe('merged')
    log.close()
    expect(effect).toHaveBeenCalledTimes(2)
    expect(activityRecords(dir).map(record => record.kind)).toEqual(['ACTIVITY_INTENT', 'ACTIVITY_FAILED', 'ACTIVITY_INTENT', 'ACTIVITY_DONE'])
  })
})

describe('an INTENT without DONE is surfaced to the reconciler, never re-run', () => {
  it.each([
    ['a write that fails before any byte lands', ''],
    ['a kill that leaves a torn ACTIVITY_DONE line', TORN_DONE],
  ])('crash between intent and done (%s) leaves a reconcilable record', async (_case, torn) => {
    const dir = tempDir()
    const other = 'task:T-13:attempt:1:worktree'
    const crashing = openEventLog(dir, { runId: RUN, io: crashOnDone() })
    const effect = counter({ commit: 'd'.repeat(40) })
    await expectFailure(openJournal(crashing).withIntent(KEY, effect), 'IO_ERROR', ErrorClass.SYSTEMIC)
    expect(effect).toHaveBeenCalledTimes(1)
    if (torn !== '') appendFileSync(join(dir, ACTIVE_SEGMENT), torn)

    // The next process: recovery cuts a torn line; the intent is open.
    const log = openEventLog(dir, { runId: RUN })
    expect(log.truncatedBytes).toBe(Buffer.byteLength(torn))
    const journal = openJournal(log)
    const [intent] = [...readEventLog(dir)].filter(event => event.kind === 'ACTIVITY_INTENT')
    expect(journal.unresolved()).toEqual([{ key: KEY, activity: 'merge', state: 'INTENT', intentSeq: intent?.seq }])
    const refused = await expectFailure(journal.withIntent(KEY, effect), 'ACTIVITY_INTENT_UNRESOLVED', ErrorClass.SYSTEMIC)
    expect(refused).toMatchObject({ details: { key: KEY, intentSeq: intent?.seq } })
    expect(effect).toHaveBeenCalledTimes(1)

    // Other keys still run; the open intent stays listed until the reconciler settles it.
    expect(await journal.withIntent(other, counter('ok'))).toBe('ok')
    expect(journal.unresolved().map(entry => entry.key)).toEqual([KEY])
    log.close()
    expect(activityRecords(dir).filter(record => record.key === KEY).map(record => record.kind)).toEqual(['ACTIVITY_INTENT'])
  })

  it('treats a DONE the reconciler recorded as settled: the key replays its result', async () => {
    const dir = tempDir()
    const crashing = openEventLog(dir, { runId: RUN, io: crashOnDone() })
    await expectFailure(openJournal(crashing).withIntent(KEY, counter(1)), 'IO_ERROR', ErrorClass.SYSTEMIC)
    const log = openEventLog(dir, { runId: RUN })
    // The reconciler found the merge in git and adopted it.
    log.append({ kind: 'ACTIVITY_DONE', key: KEY, data: { activity: 'merge', result: { commit: 'e'.repeat(40) }, reconciled: true } })
    const effect = counter({ commit: 'f'.repeat(40) })
    const journal = openJournal(log)
    expect(journal.unresolved()).toEqual([])
    expect(await journal.withIntent(KEY, effect)).toEqual({ commit: 'e'.repeat(40) })
    log.close()
    expect(effect).not.toHaveBeenCalled()
  })
})

/** A LogIo whose write of an ACTIVITY_FAILED record fails. */
function crashOnFailed(): Partial<LogIo> {
  return {
    writeSync: (fd, buffer, offset, length) => {
      const text = Buffer.from(buffer.subarray(offset, offset + length)).toString('utf8')
      if (!text.includes('"kind":"ACTIVITY_FAILED"')) return writeSync(fd, buffer, offset, length)
      throw Object.assign(new Error('simulated crash'), { code: 'EIO' })
    },
  }
}

describe('replays are indistinguishable from the first run', () => {
  it('a caller mutating its result changes neither an in-process replay, a sharer nor entry(): they equal a replay after reopen', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const journal = openJournal(log)
    let release: (value: { files: string[] }) => void = () => undefined
    const effect = vi.fn(() => new Promise<{ files: string[] }>(resolve => (release = resolve)))
    const pending = [journal.withIntent(KEY, effect), journal.withIntent(KEY, effect)]
    release({ files: ['a.ts'] })
    const [first, sharer] = await Promise.all(pending)
    first?.files.push('mutated.ts')
    const inProcess = await journal.withIntent(KEY, effect)
    inProcess.files.push('again.ts')
    const fromEntry = journal.entry(KEY)?.result
    log.close()
    const reopened = openEventLog(dir, { runId: RUN })
    const afterReopen = await openJournal(reopened).withIntent(KEY, effect)
    reopened.close()
    expect(afterReopen).toEqual({ files: ['a.ts'] })
    expect(sharer).toEqual(afterReopen)
    expect(await openJournalReplay(dir)).toEqual(afterReopen)
    expect(fromEntry).toEqual(afterReopen)
    expect(effect).toHaveBeenCalledTimes(1)
  })

  it('entry() returns a copy: changing it changes neither the index nor a replay', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const journal = openJournal(log)
    const effect = counter({ files: ['a.ts'] })
    await journal.withIntent(KEY, effect)
    const copy = journal.entry(KEY)
    if (copy === undefined) return expect.fail('no entry')
    copy.state = 'INTENT'
    ;(copy.result as { files: string[] }).files.push('mutated.ts')
    expect(journal.entry(KEY)).toMatchObject({ state: 'DONE', result: { files: ['a.ts'] } })
    expect(journal.unresolved()).toEqual([])
    expect(await journal.withIntent(KEY, effect)).toEqual({ files: ['a.ts'] })
    log.close()
    expect(effect).toHaveBeenCalledTimes(1)
  })
})

/** A replay in a fresh journal over a reopened log. */
async function openJournalReplay(dir: string): Promise<unknown> {
  const log = openEventLog(dir, { runId: RUN })
  try {
    return await openJournal(log).withIntent(KEY, () => expect.fail('a DONE key re-ran its effect'))
  } finally {
    log.close()
  }
}

describe('records that cannot be written', () => {
  it('a result that is not JSON is refused as INVALID_EVENT (SYSTEMIC) and leaves its intent open', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const journal = openJournal(log)
    const effect = counter({ size: 1n })
    await expectFailure(journal.withIntent(KEY, effect), 'INVALID_EVENT', ErrorClass.SYSTEMIC)
    expect(journal.unresolved().map(entry => entry.key)).toEqual([KEY])
    await expectFailure(journal.withIntent(KEY, effect), 'ACTIVITY_INTENT_UNRESOLVED', ErrorClass.SYSTEMIC)
    log.close()
    expect(effect).toHaveBeenCalledTimes(1)
  })

  it('a FAILED record that cannot be written keeps the effect error as the cause and leaves the intent open', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN, io: crashOnFailed() })
    const journal = openJournal(log)
    const original = new CswarmError('GIT_FAILED', 'merge conflict')
    const refused = await expectFailure(
      journal.withIntent(KEY, () => Promise.reject(original)),
      'IO_ERROR',
      ErrorClass.SYSTEMIC,
    )
    expect(refused.cause).toBe(original)
    expect(journal.unresolved().map(entry => entry.key)).toEqual([KEY])
  })

  it('caps the FAILED message at 2000 characters, so an oversize error message is still recorded', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const journal = openJournal(log)
    const original = new CswarmError('GIT_FAILED', 'x'.repeat(5_000))
    expect(await failureOf(journal.withIntent(KEY, () => Promise.reject(original)))).toBe(original)
    log.close()
    const reopened = openEventLog(dir, { runId: RUN })
    const entry = openJournal(reopened).entry(KEY)
    reopened.close()
    expect(entry).toMatchObject({ state: 'FAILED', failure: { code: 'GIT_FAILED' } })
    expect(entry?.failure?.message.length).toBe(2_000)
  })
})

describe('reopen rebuilds each key from its records', () => {
  it('INTENT, FAILED, INTENT, DONE: a FAILED key may run again, and the later DONE replays after reopen', async () => {
    const dir = tempDir()
    const effect = vi.fn(async () => {
      if (effect.mock.calls.length === 1) throw new CswarmError('GIT_FAILED', 'fatal: index.lock exists')
      return { commit: 'a'.repeat(40) }
    })
    let log = openEventLog(dir, { runId: RUN })
    await expectFailure(openJournal(log).withIntent(KEY, effect), 'GIT_FAILED', ErrorClass.TRANSIENT)
    log.close()

    log = openEventLog(dir, { runId: RUN })
    let journal = openJournal(log)
    expect(journal.unresolved()).toEqual([])
    expect(journal.entry(KEY)).toMatchObject({ state: 'FAILED', failure: { code: 'GIT_FAILED' } })
    expect(await journal.withIntent(KEY, effect)).toEqual({ commit: 'a'.repeat(40) })
    log.close()

    log = openEventLog(dir, { runId: RUN })
    journal = openJournal(log)
    const [, , secondIntent] = [...readEventLog(dir)]
    expect(journal.entry(KEY)).toMatchObject({ state: 'DONE', intentSeq: secondIntent?.seq })
    expect(await journal.withIntent(KEY, effect)).toEqual({ commit: 'a'.repeat(40) })
    log.close()
    expect(effect).toHaveBeenCalledTimes(2)
    expect(activityRecords(dir).map(record => record.kind)).toEqual(['ACTIVITY_INTENT', 'ACTIVITY_FAILED', 'ACTIVITY_INTENT', 'ACTIVITY_DONE'])
  })

  it('ignores a DONE with no intent before it: the key still runs its effect', async () => {
    const dir = tempDir()
    let log = openEventLog(dir, { runId: RUN })
    log.append({ kind: 'ACTIVITY_DONE', key: KEY, data: { activity: 'merge', result: 'stray' } })
    log.close()
    log = openEventLog(dir, { runId: RUN })
    const effect = counter('fresh')
    expect(await openJournal(log).withIntent(KEY, effect)).toBe('fresh')
    log.close()
    expect(effect).toHaveBeenCalledTimes(1)
  })
})
