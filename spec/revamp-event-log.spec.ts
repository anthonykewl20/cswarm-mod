// v0.2 E2.1 (#9) · the append-only event log and its single-writer lock (design §3.1, §3.2).
//
// Benchmark budget (documented here, asserted below): 100,000 appends then reads. The budget is
// counted in I/O, not wall-clock time, so a loaded machine cannot flake it:
//   - append: exactly one write call and one fsync per record (no short writes);
//   - read({ since: 0 }): every record once, in seq order, no line skipped;
//   - read({ since }) near the tail: opens at most 2 files (the last sealed segment and the active
//     one) and reads at most 2 x rotateBytes, however long the log is.
// The benchmark's fsync is a counting no-op (100k real fsyncs would time the disk, not the code);
// a separate test counts real fsyncs.

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, fsyncSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { processStartTicks } from '../supervisor/board-store'
import { ACTIVE_SEGMENT, openEventLog, readEventLog, readLogSnapshot, SNAPSHOT_FILE, WRITER_LOCK_FILE } from '../supervisor/kernel/log'
import type { LogIo, ReadStats } from '../supervisor/kernel/log'
import { readWriterLock } from '../supervisor/kernel/lock'
import { cleanupTemp, expectFailure, tempDir } from './helpers'

const RUN = 'run-1'

afterEach(() => cleanupTemp())

function decision(n: number) {
  return { kind: 'DECISION', key: `decision:${n}`, data: { topic: `topic-${n}`, choice: `choice-${n}` } }
}

function seqs(dir: string, since?: number, stats?: ReadStats): number[] {
  return [...readEventLog(dir, { since, stats })].map(event => event.seq)
}

function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i)
}

function newStats(): ReadStats {
  return { filesOpened: 0, bytesRead: 0, skipped: 0 }
}

describe('append and read', () => {
  it('stamps a monotonic seq from 1, the run id and v2, and reads every event back in order', () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    const written = [1, 2, 3].map(n => log.append(decision(n)))
    log.close()
    expect(written.map(event => event.seq)).toEqual([1, 2, 3])
    const read = [...readEventLog(dir)]
    expect(read).toEqual(written)
    expect(read[1]).toMatchObject({ seq: 2, run_id: RUN, kind: 'DECISION', key: 'decision:2', v: 2, data: { topic: 'topic-2' } })
  })

  it('refuses an event that fails its schema with INVALID_EVENT and consumes no seq', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    await expectFailure(() => log.append({ kind: 'DECISION', key: 'decision:bad', data: { topic: 'no choice' } }), 'INVALID_EVENT', ErrorClass.TASK_FAULT)
    expect(log.append(decision(1)).seq).toBe(1)
    log.close()
    expect(seqs(dir)).toEqual([1])
  })

  it('fsyncs every record before append returns', () => {
    const dir = tempDir()
    const synced: number[] = []
    const log = openEventLog(dir, { runId: RUN, io: { fsyncSync: fd => { fsyncSync(fd); synced.push(fd) } } })
    for (let n = 1; n <= 5; n++) {
      log.append(decision(n))
      expect(synced).toHaveLength(n)
    }
    log.close()
  })

  it('loops writeSync to completion on short writes', () => {
    const dir = tempDir()
    let calls = 0
    // The disk takes at most 7 bytes per call, and every third call takes nothing.
    const io: Partial<LogIo> = {
      writeSync: (fd, buffer, offset, length) => {
        calls++
        return calls % 3 === 0 ? 0 : writeSync(fd, buffer, offset, Math.min(7, length))
      },
    }
    const log = openEventLog(dir, { runId: RUN, io })
    const written = [1, 2].map(n => log.append(decision(n)))
    log.close()
    expect(calls).toBeGreaterThan(20)
    expect([...readEventLog(dir)]).toEqual(written)
  })
})

describe('a torn final line', () => {
  it('is skipped by the reader, and truncated on the next open so later records stay readable', () => {
    const dir = tempDir()
    const active = join(dir, ACTIVE_SEGMENT)
    const first = openEventLog(dir, { runId: RUN })
    for (let n = 1; n <= 3; n++) first.append(decision(n))
    first.close()
    const whole = statSync(active).size
    // A crash mid-write: half a record, no newline.
    const torn = '{"seq":4,"at":"2026-12-16T00:00:00.000Z","run_id":"run-1","kind":"DEC'
    appendFileSync(active, torn)

    const stats = newStats()
    expect(seqs(dir, 0, stats)).toEqual([1, 2, 3])
    expect(stats.skipped).toBe(0)

    const second = openEventLog(dir, { runId: RUN })
    expect(second.truncatedBytes).toBe(Buffer.byteLength(torn))
    expect(statSync(active).size).toBe(whole)
    expect(second.nextSeq).toBe(4)
    second.append(decision(4))
    second.close()

    const after = newStats()
    expect(seqs(dir, 0, after)).toEqual([1, 2, 3, 4])
    expect(after.skipped).toBe(0)
  })
})

describe('single writer', () => {
  it('refuses a second writer in the same process with ALREADY_RUNNING, and admits one after close', async () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN })
    log.append(decision(1))
    const refused = await expectFailure(() => openEventLog(dir, { runId: RUN }), 'ALREADY_RUNNING', ErrorClass.TRANSIENT)
    expect(refused).toMatchObject({ details: { pid: process.pid } })
    log.append(decision(2))
    log.close()
    expect(existsSync(join(dir, WRITER_LOCK_FILE))).toBe(false)

    const next = openEventLog(dir, { runId: RUN })
    expect(next.append(decision(3)).seq).toBe(3)
    next.close()
  })

  describe.runIf(process.platform === 'linux')('another process holding the lock', () => {
    async function withLiveProcess<T>(run: (pid: number, ticks: number) => Promise<T> | T): Promise<T> {
      const child = spawn('sleep', ['60'], { stdio: 'ignore' })
      const pid = child.pid as number
      try {
        return await run(pid, processStartTicks(pid) as number)
      } finally {
        child.kill('SIGKILL')
      }
    }

    function holdLock(dir: string, pid: number, ticks: number): void {
      writeFileSync(join(dir, WRITER_LOCK_FILE), `${JSON.stringify({ pid, start_ticks: ticks, token: 'a'.repeat(32), acquired_at: '2026-12-16T00:00:00.000Z' })}\n`)
    }

    it('is refused while that live process holds it', async () => {
      await withLiveProcess(async (pid, ticks) => {
        const dir = tempDir()
        holdLock(dir, pid, ticks)
        const refused = await expectFailure(() => openEventLog(dir, { runId: RUN }), 'ALREADY_RUNNING', ErrorClass.TRANSIENT)
        expect(refused).toMatchObject({ details: { pid, start_ticks: ticks } })
        expect(readWriterLock(join(dir, WRITER_LOCK_FILE))).toMatchObject({ pid, start_ticks: ticks })
      })
    })

    it('tells a reused pid apart by its start ticks: the dead holder lock is broken and taken', async () => {
      await withLiveProcess(async (pid, ticks) => {
        const dir = tempDir()
        // The same pid, but recorded by a process that started at another time.
        holdLock(dir, pid, ticks + 1)
        const log = openEventLog(dir, { runId: RUN })
        expect(readWriterLock(join(dir, WRITER_LOCK_FILE))).toMatchObject({ pid: process.pid })
        log.close()
      })
    })
  })
})

describe('rotation and snapshot', () => {
  const ROTATE = 600
  const TOTAL = 40

  function rotatedLog(): { dir: string; sealed: string[] } {
    const dir = tempDir()
    let appended = 0
    const log = openEventLog(dir, { runId: RUN, rotateBytes: ROTATE, snapshot: () => ({ appended }) })
    for (let n = 1; n <= TOTAL; n++) {
      log.append(decision(n))
      appended = n
    }
    log.close()
    const sealed = readdirSync(dir).filter(name => name !== ACTIVE_SEGMENT && /^events-\d+\.jsonl$/.test(name)).sort()
    return { dir, sealed }
  }

  it('seals segments under the size cap and writes a snapshot of the last sealed seq', () => {
    const { dir, sealed } = rotatedLog()
    expect(sealed.length).toBeGreaterThan(3)
    for (const name of sealed) expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(ROTATE)
    const snapshot = readLogSnapshot(dir)
    const lastSealed = snapshot?.segments.at(-1)
    expect(snapshot?.segments.map(segment => segment.file)).toEqual(sealed)
    expect(snapshot?.seq).toBe(lastSealed?.last_seq)
    // The caller's state was taken at that same seq.
    expect(snapshot?.state).toEqual({ appended: snapshot?.seq })
    // The index is contiguous: each segment starts right after the one before.
    const segments = snapshot?.segments ?? []
    expect(segments[0]?.first_seq).toBe(1)
    for (let i = 1; i < segments.length; i++) expect(segments[i]?.first_seq).toBe((segments[i - 1]?.last_seq as number) + 1)
  })

  it('keeps read({ since }) exact across segments, with or without the snapshot', () => {
    const { dir } = rotatedLog()
    for (let since = 0; since <= TOTAL; since++) expect(seqs(dir, since)).toEqual(range(since + 1, TOTAL))
    rmSync(join(dir, SNAPSHOT_FILE))
    for (let since = 0; since <= TOTAL; since++) expect(seqs(dir, since)).toEqual(range(since + 1, TOTAL))
  })

  it('opens only the segments that can hold seq > since', () => {
    const { dir, sealed } = rotatedLog()
    const all = newStats()
    seqs(dir, 0, all)
    expect(all.filesOpened).toBe(sealed.length + 1)
    const tail = newStats()
    expect(seqs(dir, TOTAL - 1, tail)).toEqual([TOTAL])
    expect(tail.filesOpened).toBeLessThanOrEqual(2)
  })

  it('resumes the seq after a crash between sealing a segment and starting the next', () => {
    const { dir } = rotatedLog()
    const active = join(dir, ACTIVE_SEGMENT)
    const firstActive = JSON.parse(readFileSync(active, 'utf8').split('\n')[0] as string) as { seq: number }
    renameSync(active, join(dir, `events-${String(firstActive.seq).padStart(12, '0')}.jsonl`))
    const log = openEventLog(dir, { runId: RUN })
    expect(log.nextSeq).toBe(TOTAL + 1)
    log.append(decision(TOTAL + 1))
    log.close()
    expect(seqs(dir)).toEqual(range(1, TOTAL + 1))
  })
})

describe('100k-event benchmark', () => {
  it('appends and reads 100,000 events within the documented I/O budget', () => {
    const N = 100_000
    const ROTATE = 1024 * 1024
    const dir = tempDir()
    let writes = 0
    let fsyncs = 0
    const io: Partial<LogIo> = {
      writeSync: (fd, buffer, offset, length) => {
        writes++
        return writeSync(fd, buffer, offset, length)
      },
      fsyncSync: () => {
        fsyncs++
      },
    }
    const started = performance.now()
    const log = openEventLog(dir, { runId: RUN, rotateBytes: ROTATE, io })
    for (let n = 1; n <= N; n++) log.append({ kind: 'TASK_PROGRESS', key: `task:T-${n % 97}:attempt:1:step:${n}`, data: { n } })
    log.close()
    const appendMs = performance.now() - started
    // One write per record; one fsync per record, plus one per rotation and one at close.
    expect(writes).toBe(N)
    const sealed = readdirSync(dir).filter(name => /^events-\d+\.jsonl$/.test(name)).length
    expect(sealed).toBeGreaterThan(5)
    expect(fsyncs).toBe(N + sealed + 1)

    const full = newStats()
    let count = 0
    let outOfOrder = 0
    for (const event of readEventLog(dir, { stats: full })) {
      count++
      outOfOrder += event.seq === count ? 0 : 1
    }
    expect(count).toBe(N)
    expect(outOfOrder).toBe(0)
    expect(full.skipped).toBe(0)

    const tail = newStats()
    expect(seqs(dir, N - 10, tail)).toEqual(range(N - 9, N))
    expect(tail.filesOpened).toBeLessThanOrEqual(2)
    expect(tail.bytesRead).toBeLessThanOrEqual(2 * ROTATE)
    console.info(`event log benchmark: ${N} appends in ${Math.round(appendMs)} ms, ${sealed} sealed segments`)
  }, 120_000)
})
