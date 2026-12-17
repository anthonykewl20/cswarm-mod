// v0.2 E2.1 (#9) · the append-only event log (design §3.1, §3.2): the kernel's source of truth.
//
// A log is a directory (`.swarm/milestones/<id>/` in use):
//   events.jsonl                 the active segment, one `cswarm-event/2` record per line
//   events-<first seq>.jsonl     sealed segments, named by their first seq (12 digits)
//   snapshot.json                written at each rotation: the last sealed seq, the segment index,
//                                and the caller's state at that seq (a cache: deletable, never read
//                                back as truth)
//   writer.lock                  the single-writer lock (lock.ts)
//
// Writer: `openEventLog(dir)` takes the lock (a second writer gets ALREADY_RUNNING), truncates a torn
// final line, and recovers the next seq. `append` stamps `seq` (monotonic, from 1) and `at`, checks
// the event as a reader would (shared/events.ts), writes the line with `writeSync` looped to
// completion and fsyncs it before returning. A segment past `rotateBytes` is sealed (renamed) and a
// snapshot written before the next record goes to a fresh active segment.
//
// A failed write or fsync poisons the writer: it closes, releases the lock, and refuses every later
// append (EVENT_LOG_CLOSED), so the next open runs recovery instead of appending past an unknown
// state. A failed snapshot is not fatal: the snapshot is only a cache.
//
// Reader: `readEventLog(dir, { since })` streams every event with seq > since, in order, across
// sealed segments and the active one. It needs no lock: a torn last line (a write in progress or a
// crash) is skipped, an unreadable line is skipped and counted, and sealed segments wholly at or
// before `since` are never opened.

import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { parseEventLine, serializeEvent, stampEvent } from '../../shared/events'
import type { CswarmEvent } from '../../shared/events'
import { thrownText } from '../../shared/safe-json'
import { CswarmError, errnoOf, messageOf, writeFileAtomic } from '../support'
import { acquireWriterLock } from './lock'
import type { WriterLock } from './lock'

export const ACTIVE_SEGMENT = 'events.jsonl'
export const SNAPSHOT_FILE = 'snapshot.json'
export const WRITER_LOCK_FILE = 'writer.lock'
export const SNAPSHOT_SCHEMA = 'cswarm-log-snapshot/1'
/** A segment is sealed once the next record would take it past this many bytes. */
export const DEFAULT_ROTATE_BYTES = 8 * 1024 * 1024
const SEALED_SEGMENT = /^events-(\d{12})\.jsonl$/
const READ_CHUNK = 64 * 1024
const NEWLINE = 0x0a
/** Consecutive zero-byte writes tolerated before the disk is judged stuck. */
const MAX_ZERO_WRITES = 3

/** The fs calls the writer makes for durability; injectable so a spec can count them or force failures. */
export type LogIo = {
  writeSync: (fd: number, buffer: Uint8Array, offset: number, length: number) => number
  fsyncSync: (fd: number) => void
  /** Makes a directory entry (a created or renamed file) durable. Best effort. */
  fsyncDir: (dir: string) => void
}

const NODE_IO: LogIo = {
  writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
  fsyncSync: fd => fsyncSync(fd),
  fsyncDir: dir => fsyncDir(dir),
}

export type EventLogOptions = {
  /** The run id stamped on events that name none. */
  runId: string
  /** Seal the active segment once a record would take it past this many bytes. */
  rotateBytes?: number
  /** The caller's state at the last appended seq, stored in snapshot.json at each rotation (JSON). */
  snapshot?: () => unknown
  /** ISO time of each event; default the wall clock. */
  now?: () => Date
  io?: Partial<LogIo>
  /** A non-fatal problem (a snapshot that could not be written). Default: one line on stderr. */
  onWarning?: (warning: CswarmError) => void
}

/** What `append` takes: the writer stamps `seq`, `at` (unless given) and `v`. */
export type AppendInput = {
  kind: string
  key: string
  data?: Record<string, unknown>
  run_id?: string
  at?: string
  [field: string]: unknown
}

export type SegmentInfo = { file: string; first_seq: number; last_seq: number; bytes: number }

export type LogSnapshot = {
  schema: typeof SNAPSHOT_SCHEMA
  /** The last seq in a sealed segment when the snapshot was written. */
  seq: number
  at: string
  segments: SegmentInfo[]
  state?: unknown
}

export type EventLog = {
  readonly dir: string
  /** The seq the next append gets. */
  readonly nextSeq: number
  /** Bytes the open-time recovery cut from a torn final line (0 when the log was whole). */
  readonly truncatedBytes: number
  append(input: AppendInput): CswarmEvent
  /** Flushes, closes the segment and releases the writer lock. */
  close(): void
}

function segmentName(firstSeq: number): string {
  return `events-${String(firstSeq).padStart(12, '0')}.jsonl`
}

function ioError(action: string, path: string, error: unknown): CswarmError {
  return new CswarmError('IO_ERROR', `cannot ${action} ${path}: ${messageOf(error)}`)
}

function fsyncDir(dir: string): void {
  let fd: number | undefined
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch {
    // Not every platform lets a directory be fsynced.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Sealed segments in seq order. */
function sealedSegments(dir: string): { file: string; firstSeq: number }[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return []
    throw ioError('list', dir, error)
  }
  const out: { file: string; firstSeq: number }[] = []
  for (const name of names) {
    const match = SEALED_SEGMENT.exec(name)
    if (match) out.push({ file: name, firstSeq: Number(match[1]) })
  }
  return out.sort((a, b) => a.firstSeq - b.firstSeq)
}

type Line = { text: string; end: number }

/**
 * Streams the newline-terminated lines of `path` from byte 0 in READ_CHUNK reads. Bytes after the
 * last newline (a torn line) are never yielded. Returns the file's byte size at EOF, or undefined
 * when the file does not exist.
 */
function* fileLines(path: string, stats?: ReadStats): Generator<Line, number | undefined> {
  const fd = openForRead(path, stats)
  if (fd === undefined) return undefined
  return yield* fdLines(fd, stats)
}

function openForRead(path: string, stats?: ReadStats): number | undefined {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined
    throw ioError('open', path, error)
  }
  if (stats) stats.filesOpened += 1
  return fd
}

/** fileLines over an open fd, which it closes. */
function* fdLines(fd: number, stats?: ReadStats): Generator<Line, number> {
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK)
    let pending: Buffer = Buffer.alloc(0)
    let offset = 0
    for (;;) {
      const read = readSync(fd, chunk, 0, READ_CHUNK, offset)
      if (read === 0) break
      if (stats) stats.bytesRead += read
      const lineStart = offset - pending.length
      offset += read
      const data = pending.length === 0 ? chunk.subarray(0, read) : Buffer.concat([pending, chunk.subarray(0, read)])
      let start = 0
      for (let nl = data.indexOf(NEWLINE, start); nl !== -1; nl = data.indexOf(NEWLINE, start)) {
        yield { text: data.toString('utf8', start, nl), end: lineStart + nl + 1 }
        start = nl + 1
      }
      pending = Buffer.from(data.subarray(start))
    }
    return offset
  } finally {
    closeSync(fd)
  }
}

export type ReadStats = {
  filesOpened: number
  bytesRead: number
  /** Complete lines that were not a readable event (they are skipped). */
  skipped: number
}

export type ReadOptions = {
  /** Only events with seq > since. Default 0: every event. */
  since?: number
  /** Filled in as the read goes. */
  stats?: ReadStats
  /** Called with a segment's file name as the read starts it: the events yielded next were read from it. */
  onSegment?: (file: string) => void
}

function inodeOf(path: string): number | undefined {
  try {
    return statSync(path).ino
  } catch {
    return undefined
  }
}

/**
 * Every readable event with seq > `since`, in seq order. A sealed segment whose successor starts at
 * or before `since + 1` holds nothing newer and is skipped unopened.
 *
 * Each pass opens the active segment first and lists the sealed segments after: whatever the writer
 * seals in between is then in the listing, and the open fd still reads the file it opened even once
 * that file is renamed, so no seq is skipped. A pass is repeated, from the last seq yielded, while
 * the writer has rotated since it began (the listing or the active file changed).
 */
export function* readEventLog(dir: string, options: ReadOptions = {}): Generator<CswarmEvent> {
  let cursor = options.since ?? 0
  const stats = options.stats
  const activePath = join(dir, ACTIVE_SEGMENT)
  for (;;) {
    const activeFd = openForRead(activePath, stats)
    const activeIno = activeFd === undefined ? undefined : fstatSync(activeFd).ino
    const sealed = sealedSegments(dir)
    const listing = sealed.map(segment => segment.file).join(',')
    const files = sealed.filter((segment, i) => {
      const next = sealed[i + 1]
      return next === undefined || next.firstSeq > cursor + 1
    })
    const sources: { file: string; lines: () => Generator<Line, unknown> }[] = [
      ...files.map(segment => ({ file: segment.file, lines: () => fileLines(join(dir, segment.file), stats) })),
      ...(activeFd === undefined ? [] : [{ file: ACTIVE_SEGMENT, lines: () => fdLines(activeFd, stats) }]),
    ]
    let activeRead = activeFd === undefined
    try {
      for (const [index, source] of sources.entries()) {
        if (index === sources.length - 1 && activeFd !== undefined) activeRead = true
        options.onSegment?.(source.file)
        for (const line of source.lines()) {
          const read = parseEventLine(line.text)
          if (!read.ok) {
            if (stats) stats.skipped += 1
            continue
          }
          if (read.event.seq <= cursor) continue
          cursor = read.event.seq
          yield read.event
        }
      }
    } finally {
      // An early return from the caller leaves the active fd unread: close it here.
      if (!activeRead && activeFd !== undefined) closeSync(activeFd)
    }
    const relisted = sealedSegments(dir).map(segment => segment.file).join(',')
    if (relisted === listing && inodeOf(activePath) === activeIno) return
  }
}

/** The seq of the last readable complete line of a segment, read from its tail; undefined when it has none. */
function tailSeq(path: string): number | undefined {
  const fd = openForRead(path)
  if (fd === undefined) return undefined
  try {
    const size = fstatSync(fd).size
    for (let window = Math.min(size, READ_CHUNK); ; window = Math.min(size, window * 2)) {
      const buffer = Buffer.allocUnsafe(window)
      let got = 0
      while (got < window) {
        const read = readSync(fd, buffer, got, window - got, size - window + got)
        if (read === 0) break
        got += read
      }
      const data = buffer.subarray(0, got)
      // Bytes after the last newline are a torn line; before the first one, a line cut by the window.
      let end = data.lastIndexOf(NEWLINE)
      while (end !== -1) {
        const start = data.lastIndexOf(NEWLINE, end - 1)
        if (start === -1 && window < size) break
        const read = parseEventLine(data.toString('utf8', start + 1, end))
        if (read.ok) return read.event.seq
        end = start
      }
      if (window >= size) return undefined
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * The seq of the newest readable event without reading the whole log: the active segment's tail,
 * else the newest sealed segment's, else the snapshot's; 0 for an empty or missing log. Lock-free.
 */
export function lastEventSeq(dir: string): number {
  const active = tailSeq(join(dir, ACTIVE_SEGMENT))
  if (active !== undefined) return active
  const last = sealedSegments(dir).at(-1)
  const sealed = last === undefined ? undefined : tailSeq(join(dir, last.file))
  return sealed ?? readLogSnapshot(dir)?.seq ?? 0
}

/** The snapshot written at the last rotation, or undefined when there is none or it is unreadable. */
export function readLogSnapshot(dir: string): LogSnapshot | undefined {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(join(dir, SNAPSHOT_FILE), 'utf8'))
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const snapshot = value as Record<string, unknown>
  if (snapshot.schema !== SNAPSHOT_SCHEMA || !(typeof snapshot.seq === 'number' && Number.isSafeInteger(snapshot.seq)) || !Array.isArray(snapshot.segments)) return undefined
  return snapshot as LogSnapshot
}

type Tail = { validEnd: number; size: number; firstSeq?: number; lastSeq?: number }

/** Scans a segment: where its last complete line ends, its size, its first and last readable seq. */
function scanSegment(path: string): Tail {
  let validEnd = 0
  let firstSeq: number | undefined
  let lastSeq: number | undefined
  const lines = fileLines(path)
  for (;;) {
    const next = lines.next()
    if (next.done) return { validEnd, size: next.value ?? 0, ...(firstSeq === undefined ? {} : { firstSeq }), ...(lastSeq === undefined ? {} : { lastSeq }) }
    validEnd = next.value.end
    const read = parseEventLine(next.value.text)
    if (read.ok) {
      firstSeq ??= read.event.seq
      lastSeq = read.event.seq
    }
  }
}

/** Writes all of `buffer`: `writeSync` may write less than asked (a short write), so it is looped. */
function writeAll(io: LogIo, fd: number, buffer: Uint8Array, path: string): void {
  let offset = 0
  let zeros = 0
  while (offset < buffer.length) {
    const written = io.writeSync(fd, buffer, offset, buffer.length - offset)
    if (written > 0) {
      offset += written
      zeros = 0
    } else if (++zeros >= MAX_ZERO_WRITES) {
      throw new CswarmError('IO_ERROR', `cannot write ${path}: ${MAX_ZERO_WRITES} writes in a row wrote nothing`)
    }
  }
}

/**
 * Opens the log in `dir` for writing (creating it), as its only writer. Throws ALREADY_RUNNING when
 * another live writer holds it. A torn final line in the active segment is truncated away.
 */
export function openEventLog(dir: string, options: EventLogOptions): EventLog {
  const rotateBytes = options.rotateBytes ?? DEFAULT_ROTATE_BYTES
  if (!(Number.isSafeInteger(rotateBytes) && rotateBytes > 0)) throw new CswarmError('INVALID_EVENT_LOG_OPTIONS', `rotateBytes must be a positive integer, got ${rotateBytes}`)
  const io: LogIo = { ...NODE_IO, ...options.io }
  const now = options.now ?? (() => new Date())
  let created: string | undefined
  try {
    created = mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw ioError('create', dir, error)
  }
  if (created !== undefined) io.fsyncDir(dirname(created))
  const lock: WriterLock = acquireWriterLock(join(dir, WRITER_LOCK_FILE))
  const activePath = join(dir, ACTIVE_SEGMENT)
  let fd: number | undefined
  try {
    const tail = scanSegment(activePath)
    const existed = existsSync(activePath)
    fd = openSync(activePath, 'a', 0o600)
    if (!existed) io.fsyncDir(dir)
    if (tail.size > tail.validEnd) {
      ftruncateSync(fd, tail.validEnd)
      io.fsyncSync(fd)
    }
    let lastSeq = tail.lastSeq
    if (lastSeq === undefined) {
      const last = sealedSegments(dir).at(-1)
      if (last !== undefined) lastSeq = scanSegment(join(dir, last.file)).lastSeq
      lastSeq = Math.max(lastSeq ?? 0, readLogSnapshot(dir)?.seq ?? 0)
    }
    return new Writer(dir, fd, lock, io, now, options, rotateBytes, {
      lastSeq,
      firstSeq: tail.firstSeq,
      bytes: tail.validEnd,
      truncated: tail.size - tail.validEnd,
    })
  } catch (error) {
    try {
      if (fd !== undefined) closeSync(fd)
    } finally {
      lock.release()
    }
    throw error instanceof CswarmError ? error : ioError('open', activePath, error)
  }
}

function asIoError(action: string, path: string, error: unknown): CswarmError {
  return error instanceof CswarmError ? error : ioError(action, path, error)
}

class Writer implements EventLog {
  private lastSeq: number
  private firstSeq: number | undefined
  private bytes: number
  private open = true
  readonly truncatedBytes: number

  constructor(
    readonly dir: string,
    private fd: number,
    private readonly lock: WriterLock,
    private readonly io: LogIo,
    private readonly now: () => Date,
    private readonly options: EventLogOptions,
    private readonly rotateBytes: number,
    recovered: { lastSeq: number; firstSeq: number | undefined; bytes: number; truncated: number },
  ) {
    this.lastSeq = recovered.lastSeq
    this.firstSeq = recovered.firstSeq
    this.bytes = recovered.bytes
    this.truncatedBytes = recovered.truncated
  }

  get nextSeq(): number {
    return this.lastSeq + 1
  }

  private get activePath(): string {
    return join(this.dir, ACTIVE_SEGMENT)
  }

  append(input: AppendInput): CswarmEvent {
    if (!this.open) throw new CswarmError('EVENT_LOG_CLOSED', `the event log in ${this.dir} is closed`)
    const seq = this.lastSeq + 1
    const { data, run_id, at, ...rest } = input
    const stamped = stampEvent({ ...rest, seq, at: at ?? this.now().toISOString(), run_id: run_id ?? this.options.runId, kind: input.kind, key: input.key, data: data ?? {} })
    if (!stamped.ok) throw new CswarmError('INVALID_EVENT', `event ${input.kind} ${input.key} refused: ${stamped.errors.join('; ')}`, { errors: stamped.errors })
    const serialized = serializeEvent(stamped.value)
    if (!serialized.ok) throw new CswarmError('INVALID_EVENT', `event ${input.kind} ${input.key} refused: ${serialized.errors.join('; ')}`, { errors: serialized.errors })
    const line = Buffer.from(`${serialized.line}\n`, 'utf8')
    // A segment holding no readable record yet has no first seq to be named by: it grows until it does.
    if (this.firstSeq !== undefined && this.bytes + line.length > this.rotateBytes) this.rotate(this.firstSeq)
    try {
      writeAll(this.io, this.fd, line, this.activePath)
      this.io.fsyncSync(this.fd)
    } catch (error) {
      // Cut any part of the line that landed, then stop: after a failed write or fsync the file's
      // state is unknown, so only the next open (its recovery) may append again.
      try {
        ftruncateSync(this.fd, this.bytes)
      } catch {
        // The open-time recovery truncates a torn line instead.
      }
      this.poison()
      throw asIoError('append to', this.activePath, error)
    }
    this.bytes += line.length
    this.lastSeq = seq
    this.firstSeq ??= seq
    return stamped.value
  }

  /** Closes the fd (ignoring errors) and releases the lock: every later append is refused. */
  private poison(): void {
    this.open = false
    try {
      if (this.fd >= 0) closeSync(this.fd)
    } catch {
      // Already unusable.
    } finally {
      this.fd = -1
      this.lock.release()
    }
  }

  /** Seals the active segment under its first seq, starts a fresh segment, then writes snapshot.json. */
  private rotate(firstSeq: number): void {
    const sealedPath = join(this.dir, segmentName(firstSeq))
    try {
      if (existsSync(sealedPath)) throw new CswarmError('IO_ERROR', `cannot seal ${this.activePath}: ${sealedPath} already exists`)
      this.io.fsyncSync(this.fd)
      closeSync(this.fd)
      this.fd = -1
      renameSync(this.activePath, sealedPath)
      this.fd = openSync(this.activePath, 'a', 0o600)
      this.io.fsyncDir(this.dir)
    } catch (error) {
      this.poison()
      throw asIoError('seal', this.activePath, error)
    }
    this.firstSeq = undefined
    this.bytes = 0
    try {
      this.writeSnapshot()
    } catch (error) {
      const warning = new CswarmError('IO_ERROR', `snapshot not written in ${this.dir} (a cache; the log is intact): ${thrownText(error)}`)
      ;(this.options.onWarning ?? (w => process.stderr.write(`cswarm event log: ${w.message}\n`)))(warning)
    }
  }

  private writeSnapshot(): void {
    const sealed = sealedSegments(this.dir)
    const segments: SegmentInfo[] = sealed.map((segment, i) => ({
      file: segment.file,
      first_seq: segment.firstSeq,
      last_seq: (sealed[i + 1]?.firstSeq ?? this.lastSeq + 1) - 1,
      bytes: statSync(join(this.dir, segment.file)).size,
    }))
    const snapshot: LogSnapshot = {
      schema: SNAPSHOT_SCHEMA,
      seq: this.lastSeq,
      at: this.now().toISOString(),
      segments,
      ...(this.options.snapshot ? { state: this.options.snapshot() } : {}),
    }
    writeFileAtomic(join(this.dir, SNAPSHOT_FILE), `${JSON.stringify(snapshot)}\n`)
    this.io.fsyncDir(this.dir)
  }

  close(): void {
    if (!this.open) return
    this.open = false
    const fd = this.fd
    this.fd = -1
    try {
      try {
        this.io.fsyncSync(fd)
      } finally {
        // Closed once whatever the fsync did: a second close could hit a reused fd number.
        closeSync(fd)
      }
    } catch (error) {
      throw asIoError('close', this.activePath, error)
    } finally {
      this.lock.release()
    }
  }
}
