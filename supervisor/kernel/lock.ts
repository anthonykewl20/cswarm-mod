// v0.2 E2.1 (#9) · the event log's single-writer lock (design §3.2). One writer process per
// milestone: the lock is held for the writer's lifetime (not per write, unlike the 5 s board lock),
// and a second writer is refused at once with ALREADY_RUNNING. The holder is named by its pid and,
// on Linux, its start ticks (/proc/<pid>/stat field 22), so a dead holder whose pid was reused by
// another process reads as gone and its lock is broken.
//
// The lock file is published whole (written to a private temp file, then hard-linked into place),
// so a reader never sees a half-written record. A stale lock is broken under a `.break` mutex and
// only while it still holds the bytes that were judged stale (the board lock's compare-and-delete).

import { randomBytes } from 'node:crypto'
import { linkSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { isProcessAlive, ownProcessStartTicks } from '../board-store'
import { CswarmError, errnoOf, messageOf } from '../support'

/** A lock file nobody can parse is broken only once it is this old. */
export const CORRUPT_WRITER_LOCK_STALE_MS = 30_000
/** A breaker's mutex older than this was left by a crashed breaker. */
const BREAK_MUTEX_STALE_MS = 30_000
/** Stale-lock breaks tried before the contender gives up (each one lost to another contender). */
export const MAX_BREAK_ROUNDS = 8
/** The pause after a lost break round grows 2, 4, 8 ... ms up to this cap. */
export const MAX_BREAK_PAUSE_MS = 50

export type WriterLockRecord = {
  pid: number
  /** Linux: when `pid` started, in clock ticks since boot. Absent elsewhere. */
  start_ticks?: number
  token: string
  acquired_at: string
}

export type WriterLock = {
  readonly path: string
  readonly record: WriterLockRecord
  /** Removes the lock only while it is still this holder's. False when it was not. */
  release(): boolean
}

export type WriterLockOptions = {
  /** Epoch ms; default Date.now. */
  now?: () => number
  /** Blocks for `ms` between break rounds; default a synchronous sleep. */
  pause?: (ms: number) => void
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function parseWriterLock(text: string): WriterLockRecord | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (!(typeof record.pid === 'number' && Number.isSafeInteger(record.pid) && record.pid >= 1)) return undefined
  if (record.start_ticks !== undefined && !(typeof record.start_ticks === 'number' && Number.isSafeInteger(record.start_ticks) && record.start_ticks >= 0)) return undefined
  if (typeof record.token !== 'string' || !/^[0-9a-f]{32}$/.test(record.token)) return undefined
  if (typeof record.acquired_at !== 'string') return undefined
  return {
    pid: record.pid,
    ...(record.start_ticks === undefined ? {} : { start_ticks: record.start_ticks as number }),
    token: record.token,
    acquired_at: record.acquired_at,
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined
    throw new CswarmError('IO_ERROR', `cannot read ${path}: ${messageOf(error)}`)
  }
}

function tryUnlink(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // Already gone.
  }
}

/** `held` by a live process (this one included), or `stale`: its holder is gone or its pid was reused. */
function judge(path: string, text: string, now: number): 'held' | 'stale' {
  const record = parseWriterLock(text)
  if (record === undefined) {
    try {
      return now - statSync(path).mtimeMs > CORRUPT_WRITER_LOCK_STALE_MS ? 'stale' : 'held'
    } catch {
      return 'stale'
    }
  }
  return isProcessAlive(record.pid, record.start_ticks) ? 'held' : 'stale'
}

/**
 * Deletes the lock only if it still holds `judged` (the bytes judged stale), one breaker at a time.
 * A lock another contender has meanwhile broken and re-taken is left alone. False: not broken now.
 */
export function breakStaleWriterLock(path: string, judged: string, now: number = Date.now()): boolean {
  const mutex = `${path}.break`
  try {
    writeFileSync(mutex, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (errnoOf(error) !== 'EEXIST') throw new CswarmError('IO_ERROR', `cannot break stale lock ${path}: ${messageOf(error)}`)
    try {
      if (now - statSync(mutex).mtimeMs > BREAK_MUTEX_STALE_MS) tryUnlink(mutex)
    } catch {
      // Gone already.
    }
    return false
  }
  try {
    if (readText(path) !== judged) return false
    tryUnlink(path)
    return true
  } finally {
    tryUnlink(mutex)
  }
}

/** Publishes `text` at `path` only if nothing is there: false when a lock already exists. */
function publish(path: string, text: string): boolean {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
  try {
    linkSync(temp, path)
    return true
  } catch (error) {
    if (errnoOf(error) === 'EEXIST') return false
    throw new CswarmError('IO_ERROR', `cannot create ${path}: ${messageOf(error)}`)
  } finally {
    tryUnlink(temp)
  }
}

function alreadyRunning(path: string, text: string | undefined): CswarmError {
  const holder = text === undefined ? undefined : parseWriterLock(text)
  return new CswarmError(
    'ALREADY_RUNNING',
    `${path} is held${holder === undefined ? '' : ` by live writer pid ${holder.pid}`}; one writer per event log`,
    holder === undefined ? undefined : { pid: holder.pid, start_ticks: holder.start_ticks },
  )
}

/**
 * Takes the single-writer lock at `path`, or throws ALREADY_RUNNING when a live process holds it
 * (this process too: a second writer in the same process is refused as well). A lock whose holder
 * is gone, or whose pid now names a different process (other start ticks), is broken and taken.
 */
export function acquireWriterLock(path: string, options: WriterLockOptions = {}): WriterLock {
  const now = options.now ?? Date.now
  const startTicks = ownProcessStartTicks()
  const record: WriterLockRecord = {
    pid: process.pid,
    ...(startTicks === undefined ? {} : { start_ticks: startTicks }),
    token: randomBytes(16).toString('hex'),
    acquired_at: new Date(now()).toISOString(),
  }
  const text = `${JSON.stringify(record)}\n`
  const pause = options.pause ?? sleepSync
  for (let round = 0; round < MAX_BREAK_ROUNDS; round++) {
    if (publish(path, text)) {
      return { path, record, release: () => releaseWriterLock(path, record.token) }
    }
    const existing = readText(path)
    if (existing === undefined) continue
    if (judge(path, existing, now()) === 'held') throw alreadyRunning(path, existing)
    if (!breakStaleWriterLock(path, existing, now())) pause(Math.min(2 ** (round + 1), MAX_BREAK_PAUSE_MS))
  }
  throw alreadyRunning(path, readText(path))
}

function releaseWriterLock(path: string, token: string): boolean {
  const text = readText(path)
  if (text === undefined || parseWriterLock(text)?.token !== token) return false
  tryUnlink(path)
  return true
}

/** The current holder's record, or undefined when the lock is free or unreadable. */
export function readWriterLock(path: string): WriterLockRecord | undefined {
  const text = readText(path)
  return text === undefined ? undefined : parseWriterLock(text)
}
