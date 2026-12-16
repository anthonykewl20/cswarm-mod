// v0.2 E2.2 (#10) · lastEventSeq: the newest readable seq, read from the log's tail (supervisor/kernel/log.ts).
//
// The board read path compares it with milestone.json's seq on every read, so it must agree with a
// full replay (readEventLog) whatever the tail holds: a torn or garbage last line, a line longer than
// one 64 KiB read window, an empty active segment after a rotation, or only the snapshot left.

import { appendFileSync, readdirSync, rmSync, truncateSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ACTIVE_SEGMENT, lastEventSeq, openEventLog, readEventLog, readLogSnapshot, SNAPSHOT_FILE } from '../supervisor/kernel/log'
import { cleanupTemp, tempDir } from './helpers'

afterEach(() => cleanupTemp())

type Entry = { kind: string; key: string; data: Record<string, unknown> }

const decision = (n: number): Entry => ({ kind: 'DECISION', key: `decision:${n}`, data: { topic: `topic-${n}`, choice: `choice-${n}` } })
/** An event of an unknown kind (kept by the log) whose line is about `bytes` long. */
const large = (n: number, bytes: number): Entry => ({ kind: 'NOTE', key: `note:${n}`, data: { pad: 'x'.repeat(bytes) } })

function logOf(entries: Entry[], rotateBytes?: number): string {
  const dir = join(tempDir(), 'log')
  const log = openEventLog(dir, { runId: 'run-1', ...(rotateBytes === undefined ? {} : { rotateBytes }) })
  for (const entry of entries) log.append(entry)
  log.close()
  return dir
}

/** The seq a full replay ends at: what lastEventSeq must agree with. */
const replayedLast = (dir: string): number => [...readEventLog(dir)].at(-1)?.seq ?? 0

/** A complete event line for `seq`, as the writer would have written it. */
function lineFor(seq: number): string {
  const event = { seq, at: '2026-12-17T10:00:00.000Z', run_id: 'run-1', kind: 'DECISION', key: `decision:${seq}`, data: { topic: 't', choice: 'c' }, v: 2 }
  return JSON.stringify(event)
}

describe('lastEventSeq', () => {
  it('is 0 for a missing log and for an empty one', () => {
    expect(lastEventSeq(join(tempDir(), 'never-created'))).toBe(0)
    expect(lastEventSeq(logOf([]))).toBe(0)
  })

  it('skips a torn last line, even one that is a whole event missing only its newline', () => {
    const dir = logOf([decision(1), decision(2), decision(3)])
    appendFileSync(join(dir, ACTIVE_SEGMENT), lineFor(4))
    expect(lastEventSeq(dir)).toBe(3)
    expect(replayedLast(dir)).toBe(3)
  })

  it('scans back past a garbage last line', () => {
    const dir = logOf([decision(1), decision(2), decision(3)])
    appendFileSync(join(dir, ACTIVE_SEGMENT), 'not an event\n')
    expect(lastEventSeq(dir)).toBe(3)
  })

  it('reads a last line longer than one 64 KiB window', () => {
    const dir = logOf([decision(1), decision(2), large(3, 150_000)])
    expect(lastEventSeq(dir)).toBe(3)
  })

  it('reads past a torn line that follows a line longer than the window', () => {
    const dir = logOf([decision(1), large(2, 100_000)])
    appendFileSync(join(dir, ACTIVE_SEGMENT), lineFor(3).slice(0, 40))
    expect(lastEventSeq(dir)).toBe(2)
    expect(replayedLast(dir)).toBe(2)
  })

  it('reads the newest sealed segment when the active one holds no event', () => {
    const dir = logOf(Array.from({ length: 8 }, (_, i) => decision(i + 1)), 400)
    expect(readdirSync(dir).filter(name => /^events-\d+\.jsonl$/.test(name)).length).toBeGreaterThan(1)
    truncateSync(join(dir, ACTIVE_SEGMENT), 0)
    // No snapshot either: the sealed segment alone must answer.
    rmSync(join(dir, SNAPSHOT_FILE))
    const expected = replayedLast(dir)
    expect(expected).toBeGreaterThan(0)
    expect(expected).toBeLessThan(8)
    expect(lastEventSeq(dir)).toBe(expected)
  })

  it('falls back to the snapshot seq when no segment holds a readable event', () => {
    const dir = logOf(Array.from({ length: 8 }, (_, i) => decision(i + 1)), 400)
    truncateSync(join(dir, ACTIVE_SEGMENT), 0)
    for (const name of readdirSync(dir).filter(name => /^events-\d+\.jsonl$/.test(name))) rmSync(join(dir, name))
    const snapshot = readLogSnapshot(dir)?.seq
    expect(snapshot).toBeGreaterThan(0)
    expect(lastEventSeq(dir)).toBe(snapshot)
  })
})
