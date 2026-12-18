// v0.2 E9.2 (#82, design §3.10, audit F8 / M7 / L4) · the detached supervisor's run stream.
//
// The supervisor used to be the Mod's child on a stdout pipe: a session exit or reload killed it
// (or left it to a SIGHUP), and a pipe nobody read froze it once full. Now `run --detach` starts
// the run in its own session (setsid: no controlling terminal, so no SIGHUP), with its stdout and
// stderr in a log file, and answers at once. The run's events go to an event log the Mod follows
// with `events --since <seq>`, so stdout is no longer the protocol.
//
// `.swarm/run-stream/` holds one run at a time (it is emptied at each launch, so seqs start at 1):
//   events.jsonl, writer.lock   the kernel event log (kernel/log.ts); the supervisor holds its writer
//                               lock for the whole run, so the lock names the live supervisor
//   supervisor.json             the detached child's pid and start ticks, written by the launcher,
//                               so the run reads as alive before the child has opened the log
//   supervisor.log              the child's stdout and stderr (a file: a write never blocks)
//
// #83 (audit F6 / F8): the run also writes a HEARTBEAT record every SUPERVISOR_HEARTBEAT_MS. It is
// no run-stream event (the Mod reduces none); an `events` page counts the heartbeats it read, and
// the Mod reads a run whose heartbeats stopped as gone unless its pid and start ticks still live.

import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { SWARM_EVENT_TYPES } from '../shared/schemas'
import type { SwarmEvent } from '../shared/schemas'
import { SUPERVISOR_HEARTBEAT_MS } from '../shared/ui-state'
import { isProcessAlive, processStartTicks } from './board-store'
import { lastEventSeq, openEventLog, readEventLog, WRITER_LOCK_FILE } from './kernel/log'
import type { EventLog, ReadStats } from './kernel/log'
import { readWriterLock } from './kernel/lock'
import { CswarmError, ensureSwarmRoot, messageOf, writeFileAtomic } from './support'

export const RUN_STREAM_DIR = 'run-stream'
export const SUPERVISOR_RECORD_FILE = 'supervisor.json'
export const SUPERVISOR_LOG_FILE = 'supervisor.log'
/** The most events one `events` answer carries; `more` says another page waits. */
export const EVENTS_PAGE_MAX = 200
/** The most bytes of event JSON one answer carries (the Mod reads at most 4 MiB of a CLI's stdout). */
export const EVENTS_PAGE_MAX_BYTES = 2 * 1024 * 1024
/** #83: the kernel-log kind of a supervisor's heartbeat (no v1 run-stream event: `events` counts it). */
export const HEARTBEAT_KIND = 'HEARTBEAT'
const LOG_TAIL_BYTES = 4096
const LOG_TAIL_LINES = 3

export function runStreamDir(repoRoot: string): string {
  return join(repoRoot, '.swarm', RUN_STREAM_DIR)
}

type SupervisorRecord = { pid: number; start_ticks?: number }

function readSupervisorRecord(dir: string): SupervisorRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(join(dir, SUPERVISOR_RECORD_FILE), 'utf8')) as Record<string, unknown>
    if (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return undefined
    return { pid: value.pid as number, ...(Number.isSafeInteger(value.start_ticks) ? { start_ticks: value.start_ticks as number } : {}) }
  } catch {
    return undefined
  }
}

/** The live supervisor of the run stream: the log's writer, else the detached child not yet writing; null when neither lives. */
export function runStreamSupervisor(repoRoot: string): number | null {
  const dir = runStreamDir(repoRoot)
  const writer = readWriterLock(join(dir, WRITER_LOCK_FILE))
  if (writer !== undefined && isProcessAlive(writer.pid, writer.start_ticks)) return writer.pid
  const launched = readSupervisorRecord(dir)
  if (launched !== undefined && isProcessAlive(launched.pid, launched.start_ticks)) return launched.pid
  return null
}

/** Empties the run stream for a new run; ALREADY_RUNNING while a supervisor still owns it. */
export function prepareRunStream(repoRoot: string): void {
  const pid = runStreamSupervisor(repoRoot)
  if (pid !== null) throw new CswarmError('ALREADY_RUNNING', `a supervisor (pid ${pid}) still owns ${runStreamDir(repoRoot)}; /swarm-abort it first`)
  ensureSwarmRoot(repoRoot)
  try {
    rmSync(runStreamDir(repoRoot), { recursive: true, force: true })
  } catch (error) {
    throw new CswarmError('IO_ERROR', `cannot empty ${runStreamDir(repoRoot)}: ${messageOf(error)}`)
  }
}

/** The sink a run writes its events to, holding the log's writer lock until `close`. */
export type RunStreamSink = { append(event: SwarmEvent): void; close(): void }

/**
 * Opens the run stream for this process's run. Each event is one kernel-log record: its kind is the
 * event type, its run id the mission id (as a v1 event upgraded without a run id), its data the
 * remaining fields. A failed append is said on stderr and never breaks the run.
 *
 * #83: until `close`, a HEARTBEAT record (this pid and its start ticks) every `heartbeatMs`, on an
 * unref'd timer: it never keeps the process alive, and a beat that cannot be written is skipped.
 */
export function openRunStream(repoRoot: string, options: { heartbeatMs?: number } = {}): RunStreamSink {
  const log: EventLog = openEventLog(runStreamDir(repoRoot), { runId: 'supervisor' })
  const ticks = processStartTicks(process.pid)
  const beat = setInterval(() => {
    try {
      log.append({ kind: HEARTBEAT_KIND, key: `supervisor:${HEARTBEAT_KIND}:${log.nextSeq}`, data: { pid: process.pid, ...(ticks === undefined ? {} : { start_ticks: ticks }) } })
    } catch {
      // A missed beat reads as a late one: the Mod then checks the pid and start ticks.
    }
  }, options.heartbeatMs ?? SUPERVISOR_HEARTBEAT_MS)
  beat.unref()
  return {
    append(event) {
      const { type, at, mission_id, ...data } = event as SwarmEvent & Record<string, unknown>
      try {
        log.append({ kind: type, key: `${mission_id}:${type}:${log.nextSeq}`, run_id: mission_id, at, data })
      } catch (error) {
        try {
          process.stderr.write(`cswarm: the ${type} event was not written to the run stream: ${messageOf(error)}\n`)
        } catch {
          // Logging never breaks the run.
        }
      }
    },
    close: () => {
      clearInterval(beat)
      log.close()
    },
  }
}

export type RunStreamPage = {
  /** Events with seq > since, oldest first, as the v1 run-stream events the Mod reduces. */
  events: { seq: number; event: Record<string, unknown> }[]
  /** The cursor for the next call: the last seq answered, or `since` when none was. */
  last_seq: number
  /** True when the page was cut short: ask again at once from `last_seq`. */
  more: boolean
  /** Records in the range the reader could not read (skipped, counted). */
  skipped: number
  /** #83: HEARTBEAT records in the range read: more than 0 says the supervisor's event loop still runs. */
  heartbeats: number
  /** Whether a supervisor still owns the run stream, judged before the read: false means every event it wrote is in. */
  alive: boolean
  pid: number | null
  /** When the supervisor is gone: the last lines of its own log (why it ended). */
  log_tail?: string
}

/** One page of the run stream after `since`. Lock-free; never writes. */
export function readRunStream(repoRoot: string, since: number): RunStreamPage {
  // Liveness first: a supervisor judged gone has written its last event before this read starts.
  const pid = runStreamSupervisor(repoRoot)
  const dir = runStreamDir(repoRoot)
  const stats: ReadStats = { filesOpened: 0, bytesRead: 0, skipped: 0 }
  const events: RunStreamPage['events'] = []
  let lastSeq = since
  let bytes = 0
  let more = false
  let heartbeats = 0
  for (const record of readEventLog(dir, { since, stats })) {
    if (!(SWARM_EVENT_TYPES as readonly string[]).includes(record.kind)) {
      if (record.kind === HEARTBEAT_KIND) heartbeats += 1
      lastSeq = record.seq
      continue
    }
    const event = { ...record.data, type: record.kind, at: record.at, mission_id: record.run_id }
    const size = JSON.stringify(event).length
    if (events.length >= EVENTS_PAGE_MAX || (events.length > 0 && bytes + size > EVENTS_PAGE_MAX_BYTES)) {
      more = true
      break
    }
    events.push({ seq: record.seq, event })
    bytes += size
    lastSeq = record.seq
  }
  const tail = pid === null ? logTail(join(dir, SUPERVISOR_LOG_FILE)) : undefined
  return { events, last_seq: lastSeq, more, skipped: stats.skipped, heartbeats, alive: pid !== null, pid, ...(tail === undefined ? {} : { log_tail: tail }) }
}

/** The run stream's last seq and whether a supervisor owns it (`status --json` reports it for a reattach). */
export function runStreamState(repoRoot: string): { last_seq: number; alive: boolean } {
  return { last_seq: lastEventSeq(runStreamDir(repoRoot)), alive: runStreamSupervisor(repoRoot) !== null }
}

function logTail(path: string): string | undefined {
  let fd: number | undefined
  try {
    if (!existsSync(path)) return undefined
    const size = statSync(path).size
    const length = Math.min(size, LOG_TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    fd = openSync(path, 'r')
    readSync(fd, buffer, 0, length, size - length)
    const lines = buffer.toString('utf8').split('\n').map(line => line.trim()).filter(line => line !== '')
    const tail = lines.slice(-LOG_TAIL_LINES).join(' | ')
    return tail === '' ? undefined : tail
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** How a detached child is started: injectable so a spec never runs a real supervisor. */
export type DetachedSpawn = (argv: readonly string[], options: { cwd: string; logFd: number }) => number

const nodeSpawn: DetachedSpawn = (argv, options) => {
  const [command, ...args] = argv as [string, ...string[]]
  // detached: its own session and process group (setsid), so a hangup of the session that launched
  // it never reaches it; stdin closed, stdout and stderr to the log file, never a pipe.
  const child = spawn(command, args, { cwd: options.cwd, detached: true, stdio: ['ignore', options.logFd, options.logFd], env: process.env })
  child.unref()
  if (child.pid === undefined) throw new CswarmError('SUPERVISOR_START_FAILED', `could not start ${command}`)
  return child.pid
}

/**
 * Starts `argv` as the detached supervisor of a fresh run stream and records its pid; answers the
 * pid and the seq to follow from. ALREADY_RUNNING while another supervisor owns the stream.
 */
export function launchDetached(repoRoot: string, argv: readonly string[], spawnChild: DetachedSpawn = nodeSpawn): { pid: number; since: number } {
  prepareRunStream(repoRoot)
  const dir = runStreamDir(repoRoot)
  let logFd: number
  try {
    // 0700 as the event log makes it; made here first for the log file.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    logFd = openSync(join(dir, SUPERVISOR_LOG_FILE), 'a', 0o600)
  } catch (error) {
    throw new CswarmError('IO_ERROR', `cannot open ${join(dir, SUPERVISOR_LOG_FILE)}: ${messageOf(error)}`)
  }
  let pid: number
  try {
    // The launcher's own cwd: a relative --repo or --mission in argv means what it meant here.
    pid = spawnChild(argv, { cwd: process.cwd(), logFd })
  } catch (error) {
    throw error instanceof CswarmError ? error : new CswarmError('SUPERVISOR_START_FAILED', `could not start the supervisor: ${messageOf(error)}`)
  } finally {
    closeSync(logFd)
  }
  const ticks = processStartTicks(pid)
  writeFileAtomic(join(dir, SUPERVISOR_RECORD_FILE), `${JSON.stringify({ pid, ...(ticks === undefined ? {} : { start_ticks: ticks }) })}\n`)
  return { pid, since: lastEventSeq(dir) }
}
