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
import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { processStartTicks } from '../supervisor/board-store'
import { ACTIVE_SEGMENT, openEventLog, readEventLog, readLogSnapshot, SNAPSHOT_FILE, WRITER_LOCK_FILE } from '../supervisor/kernel/log'
import type { LogIo, ReadStats } from '../supervisor/kernel/log'
import { acquireWriterLock, breakStaleWriterLock, MAX_BREAK_PAUSE_MS, MAX_BREAK_ROUNDS, readWriterLock } from '../supervisor/kernel/lock'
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

// Every test here does real disk I/O, whose latency under machine load is unbounded; no assertion is on time.
vi.setConfig({ testTimeout: 30_000 })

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
    await expectFailure(() => log.append({ kind: 'DECISION', key: 'decision:bad', data: { topic: 'no choice' } }), 'INVALID_EVENT', ErrorClass.SYSTEMIC)
    expect(log.append(decision(1)).seq).toBe(1)
    log.close()
    expect(seqs(dir)).toEqual([1])
  })

  it('writes then fsyncs every record before append returns', () => {
    const dir = tempDir()
    const ops: string[] = []
    const io: Partial<LogIo> = {
      writeSync: (fd, buffer, offset, length) => {
        ops.push('write')
        return writeSync(fd, buffer, offset, length)
      },
      fsyncSync: fd => {
        fsyncSync(fd)
        ops.push('fsync')
      },
    }
    const log = openEventLog(dir, { runId: RUN, io })
    for (let n = 1; n <= 5; n++) {
      log.append(decision(n))
      expect(ops).toEqual(Array.from({ length: n }, () => ['write', 'fsync']).flat())
    }
    log.close()
  })

  it('fsyncs the directory entries the first open creates, and only those', () => {
    const parent = tempDir()
    const dir = join(parent, 'milestones', 'm-1')
    const synced: string[] = []
    const io: Partial<LogIo> = { fsyncDir: path => synced.push(path) }
    openEventLog(dir, { runId: RUN, io }).close()
    expect(synced).toEqual([parent, dir])
    synced.length = 0
    openEventLog(dir, { runId: RUN, io }).close()
    expect(synced).toEqual([])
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
    // Durability is proven by the fsync tests; a no-op flush keeps a loaded disk from timing these out.
    const io: Partial<LogIo> = { fsyncSync: () => undefined, fsyncDir: () => undefined }
    const log = openEventLog(dir, { runId: RUN, rotateBytes: ROTATE, snapshot: () => ({ appended }), io })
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

  it('keeps read({ since }) exact across segments', () => {
    const { dir } = rotatedLog()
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

describe('failures', () => {
  it('poisons the writer when an fsync fails: later appends are refused, a reopen resumes the seq', async () => {
    const dir = tempDir()
    let fsyncs = 0
    const log = openEventLog(dir, {
      runId: RUN,
      io: {
        fsyncSync: fd => {
          if (++fsyncs === 3) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
          fsyncSync(fd)
        },
      },
    })
    log.append(decision(1))
    log.append(decision(2))
    await expectFailure(() => log.append(decision(3)), 'IO_ERROR', ErrorClass.SYSTEMIC)
    await expectFailure(() => log.append(decision(4)), 'EVENT_LOG_CLOSED', ErrorClass.SYSTEMIC)
    // The lock was released, and the failed record was cut: the reopened log goes on at seq 3.
    const reopened = openEventLog(dir, { runId: RUN })
    expect(reopened.nextSeq).toBe(3)
    reopened.append(decision(3))
    reopened.close()
    expect(seqs(dir)).toEqual([1, 2, 3])
  })

  it('gives up after 3 zero-byte writes and truncates the part of the line that landed', async () => {
    const dir = tempDir()
    const active = join(dir, ACTIVE_SEGMENT)
    let failing = false
    let zeros = 0
    const log = openEventLog(dir, {
      runId: RUN,
      io: {
        writeSync: (fd, buffer, offset, length) => {
          if (!failing) return writeSync(fd, buffer, offset, length)
          // Half the line lands, then the disk takes nothing.
          if (offset === 0) return writeSync(fd, buffer, 0, Math.floor(length / 2))
          zeros++
          return 0
        },
      },
    })
    log.append(decision(1))
    const whole = statSync(active).size
    failing = true
    await expectFailure(() => log.append(decision(2)), 'IO_ERROR', ErrorClass.SYSTEMIC)
    expect(zeros).toBe(3)
    expect(statSync(active).size).toBe(whole)
    await expectFailure(() => log.append(decision(2)), 'EVENT_LOG_CLOSED', ErrorClass.SYSTEMIC)
    const reopened = openEventLog(dir, { runId: RUN })
    expect(reopened.truncatedBytes).toBe(0)
    expect(reopened.nextSeq).toBe(2)
    reopened.close()
  })

  it('survives a snapshot that throws: the rotation completes, append and close work, no unrelated fd is closed', () => {
    const dir = tempDir()
    const warnings: string[] = []
    const bystander = openSync(join(tempDir(), 'bystander'), 'w')
    try {
      const log = openEventLog(dir, {
        runId: RUN,
        rotateBytes: 400,
        snapshot: () => {
          throw new Error('projection failed')
        },
        onWarning: warning => warnings.push(warning.code),
      })
      for (let n = 1; n <= 12; n++) log.append(decision(n))
      log.close()
      expect(warnings.length).toBeGreaterThan(0)
      expect(new Set(warnings)).toEqual(new Set(['IO_ERROR']))
      expect(existsSync(join(dir, SNAPSHOT_FILE))).toBe(false)
      expect(seqs(dir)).toEqual(range(1, 12))
      expect(existsSync(join(dir, WRITER_LOCK_FILE))).toBe(false)
      expect(fstatSync(bystander).isFile()).toBe(true)
    } finally {
      closeSync(bystander)
    }
  })

  it('refuses to overwrite an existing sealed segment', async () => {
    const dir = tempDir()
    const squatter = join(dir, 'events-000000000001.jsonl')
    writeFileSync(squatter, '')
    const log = openEventLog(dir, { runId: RUN, rotateBytes: 400 })
    await expectFailure(() => {
      for (let n = 1; n <= 12; n++) log.append(decision(n))
    }, 'IO_ERROR', ErrorClass.SYSTEMIC)
    expect(readFileSync(squatter, 'utf8')).toBe('')
    expect(existsSync(join(dir, WRITER_LOCK_FILE))).toBe(false)
  })

  it('seals a segment only once it holds a readable record, under that seq', () => {
    const dir = tempDir()
    writeFileSync(join(dir, ACTIVE_SEGMENT), 'not an event\n'.repeat(100))
    const log = openEventLog(dir, { runId: RUN, rotateBytes: 400 })
    log.append(decision(1))
    expect(readdirSync(dir).sort()).toEqual([ACTIVE_SEGMENT, WRITER_LOCK_FILE])
    // Once it holds seq 1, it is sealed under that seq.
    log.append(decision(2))
    expect(readdirSync(dir).filter(name => name.startsWith('events-'))).toEqual(['events-000000000001.jsonl'])
    log.close()
    expect(seqs(dir)).toEqual([1, 2])
  })
})

describe('stale lock breaking', () => {
  const RECORD_A = `${JSON.stringify({ pid: 999_999_999, token: 'a'.repeat(32), acquired_at: '2026-12-16T00:00:00.000Z' })}\n`
  const RECORD_B = `${JSON.stringify({ pid: process.pid, token: 'b'.repeat(32), acquired_at: '2026-12-16T00:00:01.000Z' })}\n`

  it('deletes the lock only while it still holds the bytes judged stale', () => {
    const path = join(tempDir(), WRITER_LOCK_FILE)
    // Breaker 1 judged A stale; meanwhile breaker 2 broke A and took the lock (B).
    writeFileSync(path, RECORD_B)
    expect(breakStaleWriterLock(path, RECORD_A)).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(RECORD_B)
    writeFileSync(path, RECORD_A)
    expect(breakStaleWriterLock(path, RECORD_A)).toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  it('backs off between lost break rounds, bounded, then refuses', async () => {
    const path = join(tempDir(), WRITER_LOCK_FILE)
    writeFileSync(path, RECORD_A)
    // Another breaker holds the break mutex the whole time.
    writeFileSync(`${path}.break`, '1\n')
    const pauses: number[] = []
    await expectFailure(() => acquireWriterLock(path, { pause: ms => pauses.push(ms) }), 'ALREADY_RUNNING', ErrorClass.TRANSIENT)
    expect(pauses).toHaveLength(MAX_BREAK_ROUNDS)
    expect(pauses[0]).toBe(2)
    expect(Math.max(...pauses)).toBe(MAX_BREAK_PAUSE_MS)
    expect(readFileSync(path, 'utf8')).toBe(RECORD_A)
  })

  it('treats an unreadable lock as held for 30 s, then breaks it', async () => {
    const path = join(tempDir(), WRITER_LOCK_FILE)
    writeFileSync(path, 'not json')
    const written = statSync(path).mtimeMs
    utimesSync(path, new Date(written), new Date(written))
    await expectFailure(() => acquireWriterLock(path, { now: () => written + 29_000 }), 'ALREADY_RUNNING', ErrorClass.TRANSIENT)
    const lock = acquireWriterLock(path, { now: () => written + 31_000 })
    expect(readWriterLock(path)).toMatchObject({ pid: process.pid, token: lock.record.token })
    lock.release()
  })
})

describe('a reader during rotation', () => {
  // The reader's generator is driven one event at a time; between two steps the writer appends
  // enough to rotate several times. Every pause point is tried. Each event must come out once, in order.
  it('yields 1..N exactly once whatever point the writer rotates at', () => {
    const BEFORE = 10
    const AFTER = 30
    // Durability is not under test here (the fsync tests above prove it): skipping the disk flush keeps
    // the 11-pass sweep from timing out on a loaded machine. Write, rename and read are the real ones.
    const io: Partial<LogIo> = { fsyncSync: () => undefined, fsyncDir: () => undefined }
    for (let pause = 0; pause <= BEFORE; pause++) {
      const dir = tempDir()
      const log = openEventLog(dir, { runId: RUN, rotateBytes: 400, io })
      for (let n = 1; n <= BEFORE; n++) log.append(decision(n))
      const reader = readEventLog(dir)
      const got: number[] = []
      for (let step = 0; step < pause; step++) got.push((reader.next().value as { seq: number }).seq)
      for (let n = BEFORE + 1; n <= BEFORE + AFTER; n++) log.append(decision(n))
      for (const event of reader) got.push(event.seq)
      log.close()
      expect({ pause, got }).toEqual({ pause, got: range(1, BEFORE + AFTER) })
    }
  })

  it('reads on past one rotation into the fresh active segment', () => {
    const dir = tempDir()
    const log = openEventLog(dir, { runId: RUN, rotateBytes: 400 })
    for (let n = 1; n <= 10; n++) log.append(decision(n))
    const reader = readEventLog(dir)
    const got = [(reader.next().value as { seq: number }).seq]
    // Rotate exactly once, then keep appending to the fresh active segment.
    const before = readdirSync(dir).length
    let n = 11
    while (readdirSync(dir).length === before) log.append(decision(n++))
    for (let extra = 0; extra < 2; extra++) log.append(decision(n++))
    for (const event of reader) got.push(event.seq)
    log.close()
    expect(got).toEqual(range(1, n - 1))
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
