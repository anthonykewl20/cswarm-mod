// Atomic `.swarm/board.json` store: an exclusive lockfile with dead-owner recovery, validated
// temp-file + fsync + rename writes, and mechanical guards on the fields that must never change
// after init (mission id, base, staging branch, outcome anchor) and on the append-only ledger.
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { UNREADABLE_STORE_CODES } from '../shared/errors'
import { canTransition, isArchivable, isStatus, StatusTransitionError } from '../shared/status'
import {
  anchorHashPreimage,
  clampCurrentAction,
  validateAgentTokenLedgerEntry,
  validateBoardState,
  validateMissionPacket,
} from '../shared/schemas'
import type {
  AgentTokenLedgerEntry,
  BoardState,
  MeasurementMode,
  LedgerLifecycleStatus,
  BoardStatus,
  BoardWave,
  MissionPacket,
  OutcomeAnchor,
  TaskProgressRecord,
  WaveProofGate,
} from '../shared/schemas'
import { CswarmError, ensureSwarmRoot, errnoOf, git, messageOf, resolveCommit, resolveRepoRoot, sha256Hex, writeFileAtomic } from './support'
import { abortAndCleanupWorker, deleteZeroAheadStagingBranch, listSwarmLeftovers, listWorkerBranchIds, listWorkerWorktreeIds, partialDiffPath, removeSwarmLeftovers, sweepRedCheckWorktrees, teardownStagingWorktree, workerForkPoint } from './worktree-manager'
import type { SwarmLeftoverRemoval, SwarmLeftovers } from './worktree-manager'
import { git as gitActivity } from './runtime/git'
import type { GitOptions } from './runtime/git'
import { lastEventSeq, openEventLog, readEventLog } from './kernel/log'
import type { AppendInput } from './kernel/log'
import type { CswarmEvent } from '../shared/events'
import { boardLogSeed, droppedFieldsOf, migrateBoard, V1_BOARD_ARCHIVE_FILE } from './kernel/migrate'
import { applyOps, BOARD_WRITE_KIND, boardFileText, boardWriteParts, emptyProjection, PROJECTION_CACHE_SCHEMA, project, ProjectionError, projectionCacheText, viewsOfBoard } from './kernel/project'
import type { JsonObject, ProjectionState } from './kernel/project'

export const DEFAULT_LOCK_TIMEOUT_MS = 5_000
/** A lockfile nobody can parse is broken only once it is this old (its writer may still be mid-write). */
export const CORRUPT_LOCK_STALE_MS = 30_000
/** `base_branch` when the primary checkout's HEAD is detached. */
export const DETACHED_HEAD_BRANCH = 'DETACHED_HEAD'

export function boardPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'board.json')
}

export function boardLockPath(repoRoot: string): string {
  return `${boardPath(repoRoot)}.lock`
}


// ---------------------------------------------------------------------------------------------
// Lockfile

/** v0.1.18: start_ticks (Linux) names the holder process, so a reused pid never keeps a dead lock held. */
type LockRecord = { pid: number; token: string; acquired_at_ms: number; start_ticks?: number }

export type LockOptions = { lockTimeoutMs?: number }

export type BoardLock = { token: string; path: string; release(): boolean }

/** A board.json.lock record, or undefined when it is not one (doctor reads it the same way). */
export function parseLock(text: string): LockRecord | undefined {
  try {
    const value = JSON.parse(text) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    if (
      typeof record.pid !== 'number' ||
      !Number.isSafeInteger(record.pid) ||
      record.pid < 1 ||
      typeof record.token !== 'string' ||
      !/^[0-9a-f]{32}$/.test(record.token) ||
      typeof record.acquired_at_ms !== 'number' ||
      !Number.isFinite(record.acquired_at_ms) ||
      (record.start_ticks !== undefined && (typeof record.start_ticks !== 'number' || !Number.isSafeInteger(record.start_ticks)))
    ) {
      return undefined
    }
    return { pid: record.pid, token: record.token, acquired_at_ms: record.acquired_at_ms, ...(record.start_ticks === undefined ? {} : { start_ticks: record.start_ticks as number }) }
  } catch {
    return undefined
  }
}

/** `kill(pid, 0)`: EPERM means the process exists under another user, ESRCH that it is gone. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errnoOf(error) === 'EPERM'
  }
}

/**
 * v0.1.18: when the process `pid` started, in clock ticks since boot (/proc/<pid>/stat field 22).
 * With the pid it names one process even after the pid is reused. Undefined off Linux or when gone.
 */
export function processStartTicks(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // Field 2 (comm) may hold spaces and parens: fields 3.. follow its last ')'.
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : undefined
  } catch {
    return undefined
  }
}

/** isPidAlive, and with `startTicks` the very process that recorded them: a reused pid reads as gone. Elsewhere than Linux: isPidAlive. */
export function isProcessAlive(pid: number, startTicks?: number): boolean {
  if (!isPidAlive(pid)) return false
  if (startTicks === undefined) return true
  const now = processStartTicks(pid)
  return now === undefined || now === startTicks
}

/** The board's supervisor_start_ticks for `pid`: known only for this very process. */
export function supervisorStartOf(pid: number): { supervisor_start_ticks?: number } {
  const ticks = pid === process.pid ? ownProcessStartTicks() : undefined
  return ticks === undefined ? {} : { supervisor_start_ticks: ticks }
}

/** v0.1.18: the board's supervisor is this very process (pid and start time), not a reused pid. */
export function isSupervisorAlive(board: Pick<BoardState, 'supervisor_pid' | 'supervisor_start_ticks'>): boolean {
  return board.supervisor_pid !== undefined && isProcessAlive(board.supervisor_pid, board.supervisor_start_ticks)
}

let ownStartTicks: number | undefined | null = null
/** This process's start ticks, read once. */
export function ownProcessStartTicks(): number | undefined {
  if (ownStartTicks === null) ownStartTicks = processStartTicks(process.pid)
  return ownStartTicks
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

/** A breaker's mutex older than this was left by a crashed breaker (breaking takes microseconds). */
const BREAK_MUTEX_STALE_MS = 30_000

/**
 * Breaks a stale lock without clobbering a fresh one. v0.1.18: one breaker at a time (a `.break`
 * mutex created exclusively), which deletes the lock only if it still holds what was judged stale.
 * The lock is never renamed aside: while it was, a third contender could create a fresh lock and
 * the link-back then failed, deleting the live lock that had been renamed. False: not broken now.
 */
function breakStaleLock(path: string, judged: string): boolean {
  const mutex = `${path}.break`
  try {
    writeFileSync(mutex, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (errnoOf(error) !== 'EEXIST') throw new CswarmError('IO_ERROR', `cannot break stale lock ${path}: ${messageOf(error)}`)
    try {
      if (Date.now() - statSync(mutex).mtimeMs > BREAK_MUTEX_STALE_MS) tryUnlink(mutex)
    } catch {
      // Gone already.
    }
    return false
  }
  try {
    // Only the dead holder could change these bytes, and the other breakers wait on the mutex.
    if (readText(path) !== judged) return false
    tryUnlink(path)
    return true
  } finally {
    tryUnlink(mutex)
  }
}

/** Judges an existing lock: `stale` (safe to break), or `held`. */
function judgeLock(path: string, text: string): 'stale' | 'held' {
  const record = parseLock(text)
  if (record === undefined) {
    let ageMs = 0
    try {
      ageMs = Date.now() - statSync(path).mtimeMs
    } catch {
      return 'stale'
    }
    return ageMs > CORRUPT_LOCK_STALE_MS ? 'stale' : 'held'
  }
  return isProcessAlive(record.pid, record.start_ticks) ? 'held' : 'stale'
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export async function acquireBoardLock(repoRoot: string, options: LockOptions = {}): Promise<BoardLock> {
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const path = boardLockPath(repoRoot)
  const token = randomBytes(16).toString('hex')
  const deadline = Date.now() + timeoutMs
  let attempt = 0
  for (;;) {
    const ticks = ownProcessStartTicks()
    const record: LockRecord = { pid: process.pid, token, acquired_at_ms: Date.now(), ...(ticks === undefined ? {} : { start_ticks: ticks }) }
    try {
      writeFileSync(path, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 })
      return { token, path, release: () => releaseBoardLock(path, token) }
    } catch (error) {
      if (errnoOf(error) !== 'EEXIST') throw new CswarmError('IO_ERROR', `cannot create ${path}: ${messageOf(error)}`)
    }
    const text = readText(path)
    if (text === undefined) continue
    if (judgeLock(path, text) === 'stale' && breakStaleLock(path, text)) continue
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      const holder = parseLock(text)
      throw new CswarmError(
        'BOARD_LOCK_TIMEOUT',
        `${path} is held${holder === undefined ? '' : ` by live pid ${holder.pid}`}; gave up after ${timeoutMs}ms`,
      )
    }
    attempt++
    const backoff = Math.min(5 * 2 ** Math.min(attempt, 5), 100) + Math.floor(Math.random() * 5)
    await sleep(Math.min(backoff, remaining))
  }
}

/** Removes the lock only if it is still ours. */
function releaseBoardLock(path: string, token: string): boolean {
  const text = readText(path)
  if (text === undefined) return false
  if (parseLock(text)?.token !== token) return false
  tryUnlink(path)
  return true
}

/** One try for the board lock, without waiting or breaking a stale lock: undefined when it is held. */
function tryBoardLockSync(repoRoot: string): BoardLock | undefined {
  const path = boardLockPath(repoRoot)
  const token = randomBytes(16).toString('hex')
  const ticks = ownProcessStartTicks()
  const record: LockRecord = { pid: process.pid, token, acquired_at_ms: Date.now(), ...(ticks === undefined ? {} : { start_ticks: ticks }) }
  try {
    writeFileSync(path, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 })
  } catch {
    return undefined
  }
  return { token, path, release: () => releaseBoardLock(path, token) }
}

export async function withBoardLock<T>(repoRoot: string, fn: () => Promise<T> | T, options: LockOptions = {}): Promise<T> {
  ensureSwarmRoot(repoRoot)
  const lock = await acquireBoardLock(repoRoot, options)
  try {
    return await fn()
  } finally {
    lock.release()
  }
}

// ---------------------------------------------------------------------------------------------
// Atomic write and validated read

let writeSeq = 0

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

/**
 * Validates, then writes `<board>.tmp.<pid>.<seq>`, fsyncs it and renames it over the board.
 * The caller must hold the board lock (`withBoardLock`).
 */
export function assertBoardValid(board: BoardState): void {
  // A display string never blocks a run: every task's current_action is clamped before validation.
  for (const task of Object.values(board.tasks ?? {})) {
    if (typeof task?.current_action === 'string') task.current_action = clampCurrentAction(task.current_action)
  }
  const verdict = validateBoardState(board)
  if (!verdict.ok) throw new CswarmError('INVALID_BOARD_STATE', 'refusing to write an invalid board', verdict.errors)
}

/**
 * v0.2 #10: logs the write to the board's event log (fsynced) first, then writes board.json and the
 * projection cache from the same bytes. The caller must hold the board lock (`withBoardLock`).
 */
export function writeBoardAtomic(repoRoot: string, board: BoardState): void {
  assertBoardValid(board)
  // #205: a pre-log board.json is archived and seeded into the log before any write replaces it.
  migratePreLogStore(repoRoot)
  const data = boardFileText(board as unknown as JsonObject)
  const seq = logBoardWrite(repoRoot, board, data)
  writeBoardFile(repoRoot, data)
  writeProjectionCache(repoRoot, seq, data)
}

/** board.json (the legacy view's cache): temp file, fsync, rename. */
function writeBoardFile(repoRoot: string, data: string): void {
  writeFileDurable(boardPath(repoRoot), data)
}

/** `target`: temp file, fsync, rename, then its directory fsynced. */
function writeFileDurable(target: string, data: string): void {
  const temp = `${target}.tmp.${process.pid}.${++writeSeq}`
  let fd: number | undefined
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, target)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    tryUnlink(temp)
    throw new CswarmError('IO_ERROR', `cannot write ${target}: ${messageOf(error)}`)
  }
  fsyncDir(dirname(target))
}

/** Recomputes the anchor's hash, and checks the mission carries the very same anchor. */
export function checkAnchorIntegrity(board: BoardState): void {
  const expected = sha256Hex(anchorHashPreimage(board.outcome_anchor))
  if (board.outcome_anchor.anchor_hash !== expected) {
    throw new CswarmError(
      'ANCHOR_HASH_TAMPERED',
      `outcome_anchor.anchor_hash ${board.outcome_anchor.anchor_hash} != sha256(canonical anchor) ${expected}: the anchor was edited after it was hashed`,
    )
  }
  if (canonicalJson(board.mission.outcome_anchor) !== canonicalJson(board.outcome_anchor)) {
    throw new CswarmError('ANCHOR_HASH_TAMPERED', 'mission.outcome_anchor differs from outcome_anchor')
  }
}

// ---------------------------------------------------------------------------------------------
// v0.2 #10: the board's event log and its projection caches
//
// Every board write is a BOARD_WRITE group in `.swarm/milestones/_board/` (supervisor/kernel/log.ts).
// board.json and milestone.json (the views and the seq they were built at) are caches: when
// milestone.json names the log's last seq, board.json is read as it always was (a hand edit is
// still judged by the same validation); otherwise the board is replayed from the log. With no log
// (a board from before v0.2, or a fixture), board.json alone is the board.

/** The log of the one live legacy board (a single-mission run is a one-batch milestone). */
export const BOARD_LOG_NAME = '_board'
export const PROJECTION_CACHE_FILE = 'milestone.json'
const BOARD_LOG_ROTATE_BYTES = 1024 * 1024

export function boardLogDir(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'milestones', BOARD_LOG_NAME)
}

export function projectionCachePath(repoRoot: string): string {
  return join(boardLogDir(repoRoot), PROJECTION_CACHE_FILE)
}

type CacheRecord = { seq: number; board_sha256: string }

function readCacheRecord(repoRoot: string): CacheRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(projectionCachePath(repoRoot), 'utf8')) as Record<string, unknown>
    if (value?.schema !== PROJECTION_CACHE_SCHEMA || !Number.isSafeInteger(value.seq) || typeof value.board_sha256 !== 'string') return undefined
    return { seq: value.seq as number, board_sha256: value.board_sha256 }
  } catch {
    return undefined
  }
}

/** Replays the whole board log. A malformed BOARD_WRITE or an illegal TASK_TRANSITION fails closed as INVALID_BOARD. */
export function projectBoardLog(repoRoot: string): ProjectionState {
  const dir = boardLogDir(repoRoot)
  if (!existsSync(dir)) return emptyProjection()
  try {
    return project(readEventLog(dir))
  } catch (error) {
    if (error instanceof ProjectionError || error instanceof StatusTransitionError) throw new CswarmError('INVALID_BOARD', `the board log ${dir} cannot be replayed: ${error.message}`)
    throw error
  }
}

/**
 * The board's text: board.json while its cache is current and it is not torn (#208) (or there is
 * no log), else the log's projection. With `heal`, a stale pair of cache files (or a torn
 * board.json) is rewritten from that projection when the board lock is free right now; otherwise
 * the next locked write rewrites them.
 */
function currentBoardText(repoRoot: string, heal = false): string | undefined {
  const fileText = readText(boardPath(repoRoot))
  const dir = boardLogDir(repoRoot)
  if (!existsSync(dir)) return fileText
  const cache = readCacheRecord(repoRoot)
  // #208: a torn board.json under a current cache is served (and, with `heal`, rewritten) from the log.
  const current = fileText !== undefined && cache?.seq === lastEventSeq(dir)
  const torn = current && boardFileTorn(fileText, cache)
  if (current && !torn) return fileText
  const state = projectBoardLog(repoRoot)
  if (state.board === null) return fileText
  const data = boardFileText(state.board)
  if (torn) noteTornBoard(repoRoot, state.seq)
  if (heal) healCacheFromRead(repoRoot, state.seq, data, fileText)
  return data
}

/**
 * #208: board.json under a current cache is torn when its bytes are not the ones the log last wrote
 * and they are not JSON at all (a cut or garbled write). The log is the board then, so the board is
 * rebuilt from the log rather than the store quarantined. JSON that fails validation (a hand edit,
 * a planner's draft) or whose anchor was edited is still judged as it stands.
 */
function boardFileTorn(fileText: string, cache: CacheRecord): boolean {
  if (sha256Hex(fileText) === cache.board_sha256) return false
  try {
    JSON.parse(fileText)
    return false
  } catch {
    return true
  }
}

const notedTornBoards = new Set<string>()

/** #208: a torn board.json served from the log is said once per path and seq on stderr. */
function noteTornBoard(repoRoot: string, seq: number): void {
  const key = `${boardPath(repoRoot)}\u0000${seq}`
  if (notedTornBoards.has(key)) return
  notedTornBoards.add(key)
  process.stderr.write(`cswarm board: ${boardPath(repoRoot)} is torn (it is not JSON); the board is rebuilt from the board log at seq ${seq}\n`)
}

/**
 * Rewrites board.json and milestone.json from a read's replay (`data` at `seq`) when the lock is
 * free. `read` is the board.json the read saw (undefined: none). Exported for tests only.
 */
export function healCacheFromRead(repoRoot: string, seq: number, data: string, read: string | undefined): void {
  const lock = tryBoardLockSync(repoRoot)
  if (lock === undefined) return
  try {
    // A write between the replay and the lock makes this replay stale: that write's files stand.
    if (lastEventSeq(boardLogDir(repoRoot)) !== seq) return
    // #208: so does a board.json changed since the read (a hand edit over a torn file): it is judged on the next read.
    if (readText(boardPath(repoRoot)) !== read) return
    writeBoardFile(repoRoot, data)
    writeProjectionCache(repoRoot, seq, data)
  } catch (error) {
    warnBoardCache(boardPath(repoRoot), error)
  } finally {
    lock.release()
  }
}

const warnedCachePaths = new Set<string>()

/** A cache file that cannot be written is said once per path on stderr (stdout stays the command's). */
function warnBoardCache(path: string, error: unknown): void {
  if (warnedCachePaths.has(path)) return
  warnedCachePaths.add(path)
  process.stderr.write(`cswarm board: cannot write ${path} (a cache; the board log is intact, so reads replay it): ${messageOf(error)}\n`)
}

/**
 * Makes board.json and milestone.json the log's current pair again (after a crash between a logged
 * write and its files, a deleted cache, or a torn board.json, #208). A valid hand edit of board.json
 * under a current cache is logged whole, so the log and board.json agree. The caller must hold the board lock.
 */
function syncBoardFiles(repoRoot: string): void {
  const dir = boardLogDir(repoRoot)
  if (!existsSync(dir)) return
  const fileText = readText(boardPath(repoRoot))
  const cache = readCacheRecord(repoRoot)
  // #208: a torn board.json is rewritten from the log below, not logged as a hand edit.
  if (fileText !== undefined && cache?.seq === lastEventSeq(dir) && !boardFileTorn(fileText, cache)) {
    if (sha256Hex(fileText) !== cache.board_sha256) writeBoardAtomic(repoRoot, parseBoard(repoRoot, fileText))
    return
  }
  const state = projectBoardLog(repoRoot)
  if (state.board === null) return
  const data = boardFileText(state.board)
  writeBoardFile(repoRoot, data)
  writeProjectionCache(repoRoot, state.seq, data)
}

/** The board the next write is diffed against: board.json when the cache says it is the log's board at `seq`. */
function syncedBase(repoRoot: string, seq: number): JsonObject | null {
  const cache = readCacheRecord(repoRoot)
  if (cache?.seq !== seq) return null
  const text = readText(boardPath(repoRoot))
  if (text === undefined || sha256Hex(text) !== cache.board_sha256) return null
  try {
    const parsed = JSON.parse(text) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as JsonObject) : null
  } catch {
    return null
  }
}

/** Appends the write's BOARD_WRITE group; returns the log's last seq after it. */
function logBoardWrite(repoRoot: string, board: BoardState, data: string): number {
  const next = JSON.parse(data) as JsonObject
  const log = openEventLog(boardLogDir(repoRoot), { runId: board.run_id ?? board.mission.mission_id, rotateBytes: BOARD_LOG_ROTATE_BYTES })
  try {
    const base = syncedBase(repoRoot, log.nextSeq - 1)
    let parts = boardWriteParts(base, next)
    // The ops must rebuild these very bytes; if they ever do not, the board is logged whole.
    if (base !== null && parts.length > 0 && boardFileText(applyOps(base, parts.flat())) !== data) parts = boardWriteParts(null, next)
    const write = log.nextSeq
    parts.forEach((ops, part) => log.append({ kind: BOARD_WRITE_KIND, key: `board:${write}:${part}`, data: { write, part, parts: parts.length, ops } }))
    return log.nextSeq - 1
  } catch (error) {
    if (error instanceof ProjectionError) throw new CswarmError('INVALID_EVENT', `the board write cannot be logged: ${error.message}`)
    throw error
  } finally {
    log.close()
  }
}

/**
 * #15: appends executor-fact events (kernel/project.ts TASK_SIGNALS, OUTCOME_MATRIX) to the board's
 * log and returns them as written. The board does not change, so a projection cache that named the
 * log's last seq before is moved on to the new last seq (board.json stays the cache's board). The
 * caller must hold the board lock (`withBoardLock`).
 */
export function appendBoardFacts(repoRoot: string, runId: string, inputs: readonly AppendInput[]): CswarmEvent[] {
  if (inputs.length === 0) return []
  const log = openEventLog(boardLogDir(repoRoot), { runId, rotateBytes: BOARD_LOG_ROTATE_BYTES })
  let events: CswarmEvent[]
  let current: string | undefined
  try {
    const cache = readCacheRecord(repoRoot)
    const text = readText(boardPath(repoRoot))
    if (text !== undefined && cache?.seq === log.nextSeq - 1 && sha256Hex(text) === cache.board_sha256) current = text
    events = inputs.map(input => log.append(input))
  } finally {
    log.close()
  }
  if (current !== undefined) writeProjectionCache(repoRoot, events.at(-1)?.seq as number, current)
  return events
}

/** milestone.json: best effort, since a missing or stale cache only makes reads replay the log; a failure is warned. */
function writeProjectionCache(repoRoot: string, seq: number, data: string): void {
  const path = projectionCachePath(repoRoot)
  try {
    writeFileAtomic(path, projectionCacheText(seq, sha256Hex(data), viewsOfBoard(JSON.parse(data) as JsonObject)))
  } catch (error) {
    warnBoardCache(path, error)
  }
}

/**
 * Under the board lock, rewrites board.json and milestone.json from the log when they are not its
 * current pair (after they were deleted, or after a crash between a logged write and its files).
 * A pre-log store (board.json alone) is first migrated into a board log (#205). The supervisor
 * calls it when it starts or resumes a run. Returns the board, or undefined when there is no board.
 */
export async function rebuildBoardCache(repoRoot: string, options: LockOptions = {}): Promise<BoardState | undefined> {
  if (!existsSync(boardLogDir(repoRoot)) && !existsSync(boardPath(repoRoot))) return undefined
  return withBoardLock(
    repoRoot,
    () => {
      migratePreLogStore(repoRoot)
      syncBoardFiles(repoRoot)
      const text = currentBoardText(repoRoot)
      return text === undefined ? undefined : parseBoard(repoRoot, text)
    },
    options,
  )
}

// ---------------------------------------------------------------------------------------------
// #205: a pre-log (v0.1) store, board.json alone, becomes a log-backed store (kernel/migrate.ts step 2)

/** Where the seeded log is built before it is renamed into place (outside `.swarm/milestones/`, so no reader takes it for a log). */
export function boardLogMigrationDir(repoRoot: string): string {
  return join(repoRoot, '.swarm', '.board-log-migration')
}

/**
 * #205: when the store is board.json alone (no board log), seeds the board log from it so the
 * legacy projection rebuilds the same board, and keeps the file's original bytes as
 * `<board log>/v1-board.json`. Returns whether it migrated. The caller must hold the board lock.
 *
 * Crash-safe: the log (archive, seeded events, projection cache) is built and fsynced in a staging
 * directory, then renamed into place in one step; until that rename board.json is untouched and
 * still the whole store (a leftover staging directory is rebuilt from it next time). After the
 * rename, board.json is rewritten from the log; a crash before that leaves the v1 bytes in
 * board.json, which the next call (`finishPreLogMigration`) replaces from the log. A second run is
 * a no-op. A board.json that cannot be read is left as it is (reads report it; `reset --force`
 * quarantines it).
 */
function migratePreLogStore(repoRoot: string): boolean {
  const dir = boardLogDir(repoRoot)
  if (existsSync(dir)) {
    // A staging directory left beside a log already in place is a crashed rebuild's: the log stands.
    rmSync(boardLogMigrationDir(repoRoot), { recursive: true, force: true })
    finishPreLogMigration(repoRoot)
    return false
  }
  const text = readText(boardPath(repoRoot))
  if (text === undefined) return false
  let board: BoardState
  try {
    board = parseBoard(repoRoot, text)
  } catch (error) {
    if (error instanceof CswarmError && UNREADABLE_STORE_CODES.has(error.code)) return false
    throw error
  }
  const seed = boardLogSeed(board)
  const staging = boardLogMigrationDir(repoRoot)
  try {
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    writeFileDurable(join(staging, V1_BOARD_ARCHIVE_FILE), text)
    const log = openEventLog(staging, { runId: board.run_id ?? board.mission.mission_id, rotateBytes: BOARD_LOG_ROTATE_BYTES })
    let seq: number
    try {
      for (const event of seed.events) log.append(event)
      seq = log.nextSeq - 1
    } finally {
      log.close()
    }
    writeFileDurable(join(staging, PROJECTION_CACHE_FILE), projectionCacheText(seq, sha256Hex(seed.data), viewsOfBoard(JSON.parse(seed.data) as JsonObject)))
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 })
    renameSync(staging, dir)
    fsyncDir(dirname(dir))
  } catch (error) {
    if (error instanceof CswarmError) throw error
    throw new CswarmError('IO_ERROR', `cannot seed the board log ${dir} from ${boardPath(repoRoot)}: ${messageOf(error)}`)
  }
  writeBoardFile(repoRoot, seed.data)
  return true
}

/**
 * A crash after the seeded log was renamed into place, before board.json was rewritten, leaves
 * board.json holding exactly the archived v1 bytes while the log holds only the seed: board.json is
 * rewritten from the log (not logged again as a hand edit).
 */
function finishPreLogMigration(repoRoot: string): void {
  const dir = boardLogDir(repoRoot)
  // Fast path for every write on a migrated store: board.json no longer holds the v1 bytes when its size differs.
  const archivePath = join(dir, V1_BOARD_ARCHIVE_FILE)
  let sizes: [number, number]
  try {
    sizes = [statSync(archivePath).size, statSync(boardPath(repoRoot)).size]
  } catch {
    return
  }
  if (sizes[0] !== sizes[1]) return
  const archived = readText(archivePath)
  if (archived === undefined || readText(boardPath(repoRoot)) !== archived) return
  const cache = readCacheRecord(repoRoot)
  if (cache === undefined || cache.board_sha256 === sha256Hex(archived)) return
  const state = projectBoardLog(repoRoot)
  if (state.board === null || cache.seq !== state.seq || sha256Hex(boardFileText(state.board)) !== cache.board_sha256) return
  // Only the seed is in the log: its events are the whole log.
  if (boardLogSeed(state.board as unknown as BoardState).events.length !== state.seq) return
  writeBoardFile(repoRoot, boardFileText(state.board))
}

/** #14: the board and the fields its tolerant read dropped (`$.a.b`; empty when it was stored valid). */
function parseBoardRead(repoRoot: string, text: string): { board: BoardState; dropped: string[] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new CswarmError('INVALID_BOARD', `${boardPath(repoRoot)} is not valid JSON: ${messageOf(error)}`)
  }
  // #14 (audit F32): an unknown field is dropped (kernel/migrate.ts), never a reason to refuse the board.
  const migrated = migrateBoard(parsed)
  if (!migrated.ok) throw new CswarmError('INVALID_BOARD', `${boardPath(repoRoot)} fails validation`, migrated.errors)
  checkAnchorIntegrity(migrated.board)
  return { board: migrated.board, dropped: droppedFieldsOf(migrated.applied) }
}

const notedDroppedFields = new Set<string>()

/**
 * #14: a field the tolerant read dropped is said once per board and path on stderr, since the next
 * write stores the board without it (doctor's read lists them instead, and never writes).
 */
function noteDroppedFields(repoRoot: string, dropped: readonly string[]): void {
  const path = boardPath(repoRoot)
  for (const field of dropped) {
    const key = `${path}\u0000${field}`
    if (notedDroppedFields.has(key)) continue
    notedDroppedFields.add(key)
    process.stderr.write(`cswarm board: ${path} has ${field}, a field this version does not know; it is dropped, and the next write stores the board without it\n`)
  }
}

/** The board as the supervisor reads it (and writes after): dropped fields are noted on stderr. */
function parseBoard(repoRoot: string, text: string): BoardState {
  const read = parseBoardRead(repoRoot, text)
  noteDroppedFields(repoRoot, read.dropped)
  return read.board
}

/**
 * #14: doctor's read of the board: validated as readBoard does, but it never writes (no cache heal
 * and no lock). Undefined when there is no board; throws what readBoard throws for an unreadable one.
 */
export function inspectBoard(repoRoot: string): { board: BoardState; dropped: string[] } | undefined {
  const text = currentBoardText(repoRoot)
  return text === undefined ? undefined : parseBoardRead(repoRoot, text)
}

export function boardExists(repoRoot: string): boolean {
  return currentBoardText(repoRoot) !== undefined
}

/**
 * The validated board, its anchor hash recomputed. Fails closed (BOARD_MISSING / INVALID_BOARD / ANCHOR_HASH_TAMPERED).
 * v0.2 #10: served by the log's projection whenever board.json is not its current cache.
 */
export function readBoard(repoRoot: string): BoardState {
  const text = currentBoardText(repoRoot, true)
  if (text === undefined) throw new CswarmError('BOARD_MISSING', `${boardPath(repoRoot)} does not exist`)
  return parseBoard(repoRoot, text)
}

// ---------------------------------------------------------------------------------------------
// Init

/** The primary checkout's branch, or DETACHED_HEAD; never fails on a detached HEAD. */
export function resolveBaseBranch(repoRoot: string): string {
  // Sync is safe: one read-only `symbolic-ref` when a board is initialised (startup); it takes no lock.
  const out = git(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const name = out.stdout.toString('utf8').trim()
  return out.status === 0 && name !== '' ? name : DETACHED_HEAD_BRANCH
}

export function stagingBranchOf(missionId: string): string {
  return `swarm/${missionId}`
}

export type InitBoardOptions = {
  repoRoot: string
  mission: MissionPacket
  status?: BoardStatus
  waves?: BoardWave[]
  tasks?: Record<string, TaskProgressRecord>
  wave_proof_gates?: WaveProofGate[]
  supervisor_pid?: number
  /** v0.1.17 audit: the supervisor run that creates the board (stamped on its ledger entries). */
  run_id?: string
  /** v0.2 #36: the measurement mode the mission is pinned to. */
  measurement_mode?: MeasurementMode
  now?: Date
  lockTimeoutMs?: number
}

/** v0.1.17 audit: a fresh supervisor run id: `r<compact UTC stamp>-<6 hex>` (a TOKEN_ID). */
export function newRunId(now: Date = new Date()): string {
  return `r${compactUtcStamp(now)}-${randomBytes(3).toString('hex')}`
}

/**
 * Creates `.swarm/board.json` for an approved mission: base commit and branch from git (a
 * detached HEAD is recorded as DETACHED_HEAD), staging branch `swarm/<mission_id>`, the anchor's
 * hash recomputed. Refuses to overwrite an existing board (BOARD_EXISTS).
 */
export async function initBoard(options: InitBoardOptions): Promise<BoardState> {
  // Sync is safe: one read-only `rev-parse --show-toplevel` at entry; it takes no lock.
  const root = resolveRepoRoot(options.repoRoot)
  const missionCheck = validateMissionPacket(options.mission)
  if (!missionCheck.ok) throw new CswarmError('INVALID_MISSION', 'the mission packet is invalid', missionCheck.errors)
  const mission = missionCheck.value
  // Sync is safe: one read-only `rev-parse --verify HEAD` when the board is initialised (startup); no lock.
  const baseCommit = resolveCommit(root, 'HEAD')
  const baseBranch = resolveBaseBranch(root)
  const now = (options.now ?? new Date()).toISOString()
  const waves = options.waves ?? []
  const board: BoardState = {
    schema_version: 1,
    mission,
    base_branch: baseBranch,
    base_commit: baseCommit,
    staging_branch: stagingBranchOf(mission.mission_id),
    ...(options.supervisor_pid === undefined ? {} : { supervisor_pid: options.supervisor_pid, ...supervisorStartOf(options.supervisor_pid) }),
    ...(options.run_id === undefined ? {} : { run_id: options.run_id }),
    ...(options.measurement_mode === undefined ? {} : { measurement_mode: options.measurement_mode }),
    started_at: now,
    updated_at: now,
    outcome_anchor: mission.outcome_anchor,
    wave_number: 0,
    total_waves: waves.length,
    status: options.status ?? 'APPROVED',
    waves,
    tasks: options.tasks ?? {},
    agent_ledger: [],
    deterministic_zero_token_steps: 0,
    completed_commits: [],
    decisions: [],
    review_cycles: 0,
    ...(options.wave_proof_gates === undefined ? {} : { wave_proof_gates: options.wave_proof_gates }),
  }
  checkAnchorIntegrity(board)
  return withBoardLock(
    root,
    () => {
      if (boardExists(root)) throw new CswarmError('BOARD_EXISTS', `${boardPath(root)} already exists; a mission's board is created once`)
      writeBoardAtomic(root, board)
      return board
    },
    options,
  )
}

// ---------------------------------------------------------------------------------------------
// Transactional update

export type BoardMutator = (draft: BoardState) => BoardState | void | Promise<BoardState | void>

export type UpdateOptions = LockOptions & { now?: Date }

const IMMUTABLE_FIELDS: readonly { name: string; get: (board: BoardState) => unknown }[] = [
  { name: 'mission.mission_id', get: board => board.mission.mission_id },
  { name: 'base_commit', get: board => board.base_commit },
  { name: 'base_branch', get: board => board.base_branch },
  { name: 'staging_branch', get: board => board.staging_branch },
  { name: 'started_at', get: board => board.started_at },
]

/** Throws if `next` changed a field that is fixed at init, the anchor, dropped a ledger entry, or made an illegal status move. */
export function assertBoardTransition(previous: BoardState, next: BoardState): void {
  for (const field of IMMUTABLE_FIELDS) {
    const before = field.get(previous)
    const after = field.get(next)
    if (canonicalJson(before ?? null) !== canonicalJson(after ?? null)) {
      throw new CswarmError(
        'IMMUTABLE_BOARD_FIELD_MUTATION',
        `${field.name} is fixed once the board exists: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
      )
    }
  }
  // Any change to the anchor changes its stored or its recomputed hash: both are fixed.
  const anchorBefore = previous.outcome_anchor as OutcomeAnchor | undefined
  const anchorAfter = next.outcome_anchor as OutcomeAnchor | undefined
  if (anchorAfter === undefined || anchorBefore === undefined || canonicalJson(anchorBefore) !== canonicalJson(anchorAfter)) {
    const stored = anchorAfter?.anchor_hash !== anchorBefore?.anchor_hash
    throw new CswarmError(
      'ANCHOR_HASH_TAMPERED',
      stored
        ? 'outcome_anchor.anchor_hash is fixed once the board exists'
        : 'outcome_anchor was edited: its recomputed anchor_hash no longer matches the one fixed at init',
    )
  }
  if (canonicalJson(next.mission?.outcome_anchor ?? null) !== canonicalJson(anchorBefore)) {
    throw new CswarmError('ANCHOR_HASH_TAMPERED', 'mission.outcome_anchor is fixed once the board exists')
  }
  // v0.1.16 audit P0-2: the plan generation the binding is signed for only counts up (a whole-board rollback is a known limit).
  if ((next.plan_generation ?? 0) < (previous.plan_generation ?? 0)) {
    throw new CswarmError('PLAN_GENERATION_ROLLBACK', `plan_generation only counts up: ${previous.plan_generation} -> ${next.plan_generation ?? 'absent'}`)
  }
  const nextIds = new Set(Array.isArray(next.agent_ledger) ? next.agent_ledger.map(entry => entry?.agent_run_id) : [])
  const missing = previous.agent_ledger.map(entry => entry.agent_run_id).filter(id => !nextIds.has(id))
  if (missing.length > 0) {
    throw new CswarmError('LEDGER_ENTRY_DELETED', `agent_ledger is append-only; the update removes ${missing.join(', ')}`, missing)
  }
  // #4 (audit F35): the status moves only along shared/status.ts's table (a DONE board never runs again).
  // An unknown status is left to the schema check, which names it.
  if (isStatus('board', previous.status) && isStatus('board', next.status) && !canTransition('board', previous.status, next.status)) {
    throw new CswarmError('INVARIANT', `illegal board status transition ${previous.status} -> ${next.status} (mission ${previous.mission.mission_id})`)
  }
}

/**
 * Locks the board, hands the mutator a deep copy, checks the result against the immutable
 * fields and the append-only ledger, validates it, and writes it atomically. `updated_at` is
 * stamped here. Returns the board as written.
 */
export async function updateBoard(repoRoot: string, mutator: BoardMutator, options: UpdateOptions = {}): Promise<BoardState> {
  return withBoardLock(
    repoRoot,
    async () => {
      const previous = readBoard(repoRoot)
      const draft = structuredClone(previous)
      const returned = await mutator(draft)
      const next = returned === undefined ? draft : returned
      assertBoardTransition(previous, next)
      const now = (options.now ?? new Date()).toISOString()
      next.updated_at = Date.parse(now) < Date.parse(previous.updated_at) ? previous.updated_at : now
      checkAnchorIntegrity(next)
      writeBoardAtomic(repoRoot, next)
      return next
    },
    options,
  )
}

/** Appends a ledger entry, or replaces the one with the same agent_run_id (never removes any). */
export async function upsertLedgerEntry(repoRoot: string, entry: AgentTokenLedgerEntry, options: UpdateOptions = {}): Promise<BoardState> {
  const verdict = validateAgentTokenLedgerEntry(entry)
  if (!verdict.ok) throw new CswarmError('INVALID_LEDGER_ENTRY', 'the ledger entry is invalid', verdict.errors)
  return updateBoard(
    repoRoot,
    draft => {
      const at = draft.agent_ledger.findIndex(item => item.agent_run_id === entry.agent_run_id)
      // v0.1.17 audit: an entry keeps the run that started it; a new one takes the board's current run.
      const runId = (at === -1 ? undefined : draft.agent_ledger[at]?.run_id) ?? entry.run_id ?? draft.run_id
      const stamped = runId === undefined ? entry : { ...entry, run_id: runId }
      if (at === -1) draft.agent_ledger.push(stamped)
      else draft.agent_ledger[at] = stamped
    },
    options,
  )
}

/** v0.1.17 audit: the board's ledger entries of its current run (all of them on a board without run_id). */
export function currentRunEntries(board: Pick<BoardState, 'agent_ledger' | 'run_id'>): AgentTokenLedgerEntry[] {
  return board.run_id === undefined ? [...board.agent_ledger] : board.agent_ledger.filter(entry => entry.run_id === board.run_id)
}

/** v0.1.17 audit: this run's orchestrator, worker (+ fix-worker) and all-agent tokens, from its own ledger entries only. */
export function runTokenTotals(board: Pick<BoardState, 'agent_ledger' | 'run_id'>): { orch: number; worker: number; total: number } {
  let orch = 0
  let worker = 0
  let total = 0
  for (const entry of currentRunEntries(board)) {
    const sum = entry.fresh_input_tokens + entry.cache_read_input_tokens + entry.cache_creation_input_tokens + entry.output_tokens
    total += sum
    if (entry.role === 'orchestrator') orch += sum
    else if (entry.role === 'worker' || entry.role === 'fix_worker') worker += sum
  }
  return { orch, worker, total }
}

/** Counts one deterministic zero-token step on the board. */
export async function recordZeroTokenStep(repoRoot: string, options: UpdateOptions = {}): Promise<BoardState> {
  return updateBoard(
    repoRoot,
    draft => {
      draft.deterministic_zero_token_steps += 1
    },
    options,
  )
}

// ---------------------------------------------------------------------------------------------
// Ledger finalization and terminal-board archival

/**
 * Every still-ACTIVE ledger row of agents that will never report again (a crash, a kill, a stop)
 * is closed with its streamed totals as PARTIAL_ON_ABORT. Never removes or reorders a row.
 */
export function finalizeActiveLedger(ledger: readonly AgentTokenLedgerEntry[], lifecycle: Extract<LedgerLifecycleStatus, 'ABORTED' | 'FAILED'>, at: string): AgentTokenLedgerEntry[] {
  return ledger.map(entry => {
    if (entry.lifecycle_status !== 'ACTIVE') return entry
    const finishedAt = Date.parse(at) < Date.parse(entry.started_at) ? entry.started_at : at
    return { ...entry, accounting_source: 'PARTIAL_ON_ABORT' as const, lifecycle_status: lifecycle, finished_at: finishedAt }
  })
}

/** The run files that move into `.swarm/history/<ts>-<mission_id>-<run_id>/` (telemetry, cache, lessons.jsonl and the key stay). */
/**
 * v0.1.18: the run's terminal event (DONE / BLOCKED / NEEDS_USER) with the board's run_id, so a
 * session restarted under a live supervisor wakes Main Chat with the real event once it ends.
 */
export const TERMINAL_EVENT_FILE = 'terminal-event.json'

/** Saves a terminal event for a reattached session; best effort, never fails the run. */
export function saveTerminalEvent(repoRoot: string, event: { type: string }): void {
  if (event.type !== 'DONE' && event.type !== 'BLOCKED' && event.type !== 'NEEDS_USER') return
  try {
    const runId = readBoard(repoRoot).run_id ?? null
    writeFileAtomic(join(ensureSwarmRoot(repoRoot), TERMINAL_EVENT_FILE), `${canonicalJson({ run_id: runId, event })}\n`)
  } catch {
    // The wake-up of a session that watched the run comes from the event pipe.
  }
}

export const ARCHIVED_RUN_FILES = ['board.json', 'ledger.jsonl', 'task-packets.json', 'execution-plan.md', 'proposed-mission.json', 'abort.signal', 'proof-ledger.json', 'report.html', 'plan-binding.json', 'task-packets.prev.json', 'plan-binding.prev.json', TERMINAL_EVENT_FILE] as const
/** v0.1.17 audit: the run's directories that move with it, so the next run never overwrites its logs. */
export const ARCHIVED_RUN_DIRS = ['logs', 'results'] as const

/** v0.1.17 audit: where finished runs go: `.swarm/history/<compact_utc_ts>-<mission_id>-<run_id>/`. */
export function historyRoot(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'history')
}

/** Before v0.1.17 (read only): `.swarm/archive/<mission_id>-<ts>/`. */
export function archiveRoot(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'archive')
}

export type ArchiveOptions = {
  allowOrphaned?: boolean
  now?: Date
  /** Called after an orphaned board was ended ABORTED, before its files move (the CLI writes report.html here). */
  onOrphanEnded?: (repoRoot: string) => void
}

export type ArchiveResult =
  | { archived: false; reason: 'NO_BOARD' }
  | {
      archived: true
      mission_id: string
      status: BoardStatus
      /** The board was left active by a dead supervisor and was ended here first. */
      orphaned: boolean
      /** Repo-relative POSIX: `.swarm/history/<compact_utc_ts>-<mission_id>-<run_id>`. */
      archive_dir: string
      moved: string[]
      removed_staging_worktree: boolean
      /** `swarm/<mission_id>`: kept in git refs while it has commits over its base. */
      staging_branch: string
      /** v0.1.17 audit: commits `swarm/<mission_id>` has over the base branch (undefined: unknown). */
      staging_branch_ahead?: number
      /** v0.1.17 audit: the branch had 0 commits over its base and was deleted. */
      staging_branch_deleted: boolean
      /** v0.1.17 live: a stopped run's branch with commits, renamed `swarm/<mission_id>-<run_id>`. */
      staging_branch_kept_as?: string
      cleaned_workers: string[]
      partial_diffs: string[]
      finalized_ledger_entries: string[]
    }

/** `2026-12-09T10:00:00.123Z` -> `20261209T100000Z`. */
export function compactUtcStamp(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '')
}

function proposalMissionId(path: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { mission_id?: unknown }
    return typeof parsed.mission_id === 'string' ? parsed.mission_id : undefined
  } catch {
    return undefined
  }
}

function relativeTo(root: string, path: string): string {
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
}

/**
 * Moves a finished run out of the way so the next mission can start: `board.json`,
 * `task-packets.json`, `execution-plan.md`, `proof-ledger.json`, `report.html`, its own
 * `proposed-mission.json` and `abort.signal` go
 * into `.swarm/archive/<mission_id>-<compact_utc_ts>/`, and `.swarm/wt/_staging` is removed while
 * the `swarm/<mission_id>` branch stays. `.swarm/telemetry/`, `.swarm/cache/`, `.swarm/lessons.jsonl`
 * and the receipt key are never touched.
 *
 * Refuses (SWARM_ALREADY_RUNNING) an active board whose supervisor is alive. An active board whose
 * supervisor is gone is archived only with `allowOrphaned`, after its worker worktrees are saved as
 * partial diffs and its ACTIVE ledger rows closed PARTIAL_ON_ABORT (board ABORTED); otherwise
 * ORPHANED_RUN. A proposal for another mission is left in place.
 */
export async function archiveTerminalBoard(repoRootInput: string, options: ArchiveOptions = {}): Promise<ArchiveResult> {
  // Sync is safe: one read-only `rev-parse --show-toplevel` at entry, before the board lock; no lock.
  const repoRoot = resolveRepoRoot(repoRootInput)
  if (!boardExists(repoRoot)) return { archived: false, reason: 'NO_BOARD' }
  const now = options.now ?? new Date()
  return withBoardLock(repoRoot, async () => {
    let board = readBoard(repoRoot)
    const missionId = board.mission.mission_id
    const pid = board.supervisor_pid
    const alive = isSupervisorAlive(board)
    const terminal = isArchivable('board', board.status)
    // v0.1.18: a terminal status is written before the supervisor saves its ledger and report and
    // removes _staging; it clears supervisor_pid as its very last step. Archiving under it let its
    // teardown remove the next run's _staging. (This process's own pid is never "another" supervisor.)
    if (terminal && alive && pid !== process.pid) throw new CswarmError('SUPERVISOR_FINISHING', `mission ${missionId} is ${board.status} and its supervisor pid ${pid} is still finishing (ledger, report, staging teardown); try again in a few seconds`)
    const cleaned: string[] = []
    const diffs: string[] = []
    let finalized: string[] = []
    // Save every leftover worker's work as a partial diff and remove its worktree and branch.
    // v0.1.18: a terminal board too (a supervisor killed after writing its status leaves its workers;
    // their swarm-wt/<mission_id>/<worker> branches stopped the same mission's next run with
    // WORKER_BRANCH_EXISTS), and a branch whose worktree is already gone.
    const cleanWorkers = async (): Promise<void> => {
      await sweepRedCheckWorktrees(repoRoot)
      const byWorker = new Map(Object.values(board.tasks).map(task => [task.worker_id, task] as const))
      for (const workerId of [...new Set([...listWorkerWorktreeIds(repoRoot), ...listWorkerBranchIds(repoRoot, missionId)])].sort()) {
        const task = byWorker.get(workerId)
        try {
          const fork = workerForkPoint(repoRoot, missionId, workerId) ?? board.base_commit
          const taskId = task?.task_id ?? workerId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
          const cleanup = await abortAndCleanupWorker(repoRoot, missionId, taskId, workerId, fork)
          cleaned.push(workerId)
          const diff = partialDiffPath(repoRoot, taskId)
          if (cleanup.partialDiff !== undefined && existsSync(diff)) diffs.push(relativeTo(repoRoot, diff))
        } catch {
          // Best effort: `git worktree prune` covers the rest.
        }
      }
    }
    if (terminal) await cleanWorkers()
    if (!terminal) {
      if (alive) throw new CswarmError('SWARM_ALREADY_RUNNING', `mission ${missionId} is ${board.status} under live supervisor pid ${pid}; /swarm-abort it first`)
      if (options.allowOrphaned !== true) throw new CswarmError('ORPHANED_RUN', `mission ${missionId} was left ${board.status} with no live supervisor: run /swarm-reset or /swarm-abort first`)
      // Orphaned: nobody else will clean up. Save every worker's work, close the ledger, end the board.
      await cleanWorkers()
      const at = now.toISOString()
      finalized = board.agent_ledger.filter(entry => entry.lifecycle_status === 'ACTIVE').map(entry => entry.agent_run_id)
      const next = structuredClone(board)
      next.agent_ledger = finalizeActiveLedger(next.agent_ledger, 'ABORTED', at)
      next.status = 'ABORTED'
      const wave = next.waves[next.wave_number - 1]
      if (wave !== undefined && wave.phase !== 'MERGED') wave.phase = 'BLOCKED'
      for (const task of Object.values(next.tasks)) {
        if (task.status === 'ACTIVE' || task.status === 'VERIFYING' || task.status === 'FIXING') {
          task.status = 'ABORTED'
          task.current_action = ''
        }
      }
      next.escalation = { at, reason: 'ABORTED: no live supervisor; the run was archived by reset' }
      assertBoardTransition(board, next)
      next.updated_at = Date.parse(at) < Date.parse(board.updated_at) ? board.updated_at : at
      writeBoardAtomic(repoRoot, next)
      board = next
      try {
        options.onOrphanEnded?.(repoRoot)
      } catch {
        // The report is a convenience; archiving goes on.
      }
    }

    // v0.2 #10: after a crash board.json may trail the log; the archived pair must agree.
    syncBoardFiles(repoRoot)
    // v0.1.17 audit: the whole run (board, ledger, proof ledger, logs/, results/) moves together, never overwritten.
    const root = historyRoot(repoRoot)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const base = `${compactUtcStamp(now)}-${missionId}-${board.run_id ?? 'run'}`
    let name = base
    for (let n = 2; existsSync(join(root, name)); n++) name = `${base}-${n}`
    const dir = join(root, name)
    mkdirSync(dir, { mode: 0o700 })
    chmodSync(dir, 0o700)
    const swarm = join(repoRoot, '.swarm')
    const moved: string[] = []
    // v0.2 #10: the board's log goes first. A crash here leaves board.json behind without its log: it
    // reads as a pre-log board, and the next open or write migrates it into a fresh log (#205), whose
    // retried archive then moves both (the v1 bytes stay in that log's v1-board.json).
    const log = boardLogDir(repoRoot)
    if (existsSync(log)) {
      try {
        mkdirSync(join(dir, 'milestones'), { mode: 0o700 })
        renameSync(log, join(dir, 'milestones', BOARD_LOG_NAME))
        moved.push(`milestones/${BOARD_LOG_NAME}/`)
      } catch (error) {
        throw new CswarmError('IO_ERROR', `cannot archive .swarm/milestones/${BOARD_LOG_NAME}/: ${messageOf(error)}`)
      }
    }
    for (const file of ARCHIVED_RUN_FILES) {
      const from = join(swarm, file)
      if (!existsSync(from)) continue
      // A proposal for the next mission is that mission's, not this run's.
      if (file === 'proposed-mission.json' && proposalMissionId(from) !== missionId) continue
      try {
        renameSync(from, join(dir, file))
        chmodSync(join(dir, file), 0o600)
        moved.push(file)
      } catch (error) {
        throw new CswarmError('IO_ERROR', `cannot archive .swarm/${file}: ${messageOf(error)}`)
      }
    }
    for (const sub of ARCHIVED_RUN_DIRS) {
      const from = join(swarm, sub)
      if (!existsSync(from)) continue
      try {
        renameSync(from, join(dir, sub))
        chmodSync(join(dir, sub), 0o700)
        moved.push(`${sub}/`)
      } catch (error) {
        throw new CswarmError('IO_ERROR', `cannot archive .swarm/${sub}/: ${messageOf(error)}`)
      }
    }
    let removed = false
    try {
      removed = (await teardownStagingWorktree(repoRoot, missionId)).removedWorktree
    } catch {
      removed = false
    }
    // v0.1.17 audit: a swarm/<id> with 0 commits over its base is a leftover; one with commits stays.
    let branch: { deleted: boolean; ahead: number | undefined } = { deleted: false, ahead: undefined }
    try {
      const baseRef = (await gitActivity({ cwd: repoRoot, args: ['show-ref', '--verify', '--quiet', `refs/heads/${board.base_branch}`] })).status === 0 ? `refs/heads/${board.base_branch}` : board.base_commit
      branch = await deleteZeroAheadStagingBranch(repoRoot, missionId, baseRef)
    } catch {
      branch = { deleted: false, ahead: undefined }
    }
    // v0.1.17 live (run 17 stopped before any agent: STAGING_BRANCH_EXISTS): a stopped run's branch
    // with commits moves to a per-run name, so the same mission stages again; its commits stay.
    let keptAs: string | undefined
    if (!branch.deleted && board.status !== 'DONE' && board.run_id !== undefined) {
      const from = `refs/heads/${board.staging_branch}`
      const to = `${board.staging_branch}-${board.run_id}`
      if ((await gitActivity({ cwd: repoRoot, args: ['show-ref', '--verify', '--quiet', from] })).status === 0 && (await gitActivity({ cwd: repoRoot, args: ['branch', '-m', '--', board.staging_branch, to] })).status === 0) keptAs = to
    }
    const archiveDir = `.swarm/history/${name}`
    return {
      archived: true as const,
      mission_id: missionId,
      status: board.status,
      orphaned: !terminal,
      archive_dir: archiveDir,
      moved,
      removed_staging_worktree: removed,
      staging_branch: board.staging_branch,
      ...(branch.ahead === undefined ? {} : { staging_branch_ahead: branch.ahead }),
      staging_branch_deleted: branch.deleted,
      ...(keptAs === undefined ? {} : { staging_branch_kept_as: keptAs }),
      cleaned_workers: cleaned,
      // The partial diffs moved with logs/.
      partial_diffs: diffs.map(path => (path.startsWith('.swarm/logs/') && moved.includes('logs/') ? `${archiveDir}/logs/${path.slice('.swarm/logs/'.length)}` : path)),
      finalized_ledger_entries: finalized,
    }
  })
}

/** Archives the board only when it is already terminal; an active (or orphaned) board stays put. */
export async function archiveIfTerminal(repoRoot: string, options: { now?: Date } = {}): Promise<ArchiveResult | undefined> {
  if (!boardExists(repoRoot)) return undefined
  let board: BoardState
  try {
    board = readBoard(repoRoot)
  } catch {
    return undefined
  }
  if (!isArchivable('board', board.status)) return undefined
  return archiveTerminalBoard(repoRoot, options)
}

// ---------------------------------------------------------------------------------------------
// #14: quarantine of an unreadable store (`supervisor-cli reset --force`)

/** The codes a read of a store nobody can use fails with; only these let `reset --force` quarantine it (shared with the Mod, #207). */
export { UNREADABLE_STORE_CODES }

/** Where unreadable stores go: `.swarm/quarantine/<compact_utc_ts>[-n]/`, kept for inspection, never read. */
export function quarantineRoot(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'quarantine')
}

export type QuarantineResult =
  | {
      quarantined: true
      /** Repo-relative POSIX: `.swarm/quarantine/<compact_utc_ts>[-n]`. */
      quarantine_dir: string
      moved: string[]
      /** The read failure that made the store unreadable (`CODE: message`). */
      reason: string
      /** #237: only with `removeWorktrees`: what was listed before any removal, and what was then removed or kept. */
      cleanup?: { planned?: SwarmLeftovers } & SwarmLeftoverRemoval
    }
  /** The store read cleanly again under the lock (a writer healed it): nothing moved. */
  | { quarantined: false; moved: []; reason: string }

type SupervisorRef = { pid: number; ticks?: number }

/** supervisor_pid / supervisor_start_ticks of a parsed board value; null when it names none. */
function supervisorRefOf(value: unknown): SupervisorRef | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const pid = record.supervisor_pid
  const ticks = record.supervisor_start_ticks
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return null
  return { pid, ...(typeof ticks === 'number' && Number.isSafeInteger(ticks) ? { ticks } : {}) }
}

/**
 * The supervisor an unreadable store names: from board.json when its JSON still parses, else from
 * the board log's last board write. null: it names none. undefined: neither source can be read
 * while a board log exists, so a live supervisor cannot be ruled out.
 */
function storeSupervisorOf(repoRoot: string): SupervisorRef | null | undefined {
  const text = readText(boardPath(repoRoot))
  if (text !== undefined) {
    try {
      return supervisorRefOf(JSON.parse(text))
    } catch {
      // Torn JSON: the board log may still name it.
    }
  }
  if (!existsSync(boardLogDir(repoRoot))) return null
  try {
    return supervisorRefOf(projectBoardLog(repoRoot).board)
  } catch {
    return undefined
  }
}

/** The read failure that makes the store unreadable now (`CODE: headline`), or undefined when it reads. */
function unreadableNow(repoRoot: string): string | undefined {
  try {
    const text = currentBoardText(repoRoot)
    if (text !== undefined) parseBoard(repoRoot, text)
    return undefined
  } catch (error) {
    if (error instanceof CswarmError && UNREADABLE_STORE_CODES.has(error.code)) return `${error.code}: ${error.headline}`
    throw error
  }
}

/**
 * Moves an unreadable store aside under the board lock: the board log (`.swarm/milestones/_board/`),
 * board.json and the run's files and dirs (as archiving does, except a proposal, which may be the
 * next mission's) go to `.swarm/quarantine/<ts>/`, so the next mission starts clean. Refuses
 * (SWARM_ALREADY_RUNNING) while the supervisor board.json or the board log names is alive, or when
 * neither can say which supervisor it is. Moves nothing when the store reads cleanly again under the
 * lock. Worktrees and branches are left as they are, unless `removeWorktrees` (#237, `reset --force
 * --remove-worktrees`): then, still under the lock and only once the store has moved, every worktree
 * git lists under `.swarm/wt/` and every `refs/heads/swarm/*` and `refs/heads/swarm-wt/*` branch is listed (`onCleanupPlan`, before
 * any removal) and removed when git can do it without forcing (removeSwarmLeftovers). The caller decides the store is unreadable
 * (UNREADABLE_STORE_CODES). A torn board.json whose board log replays is not unreadable: reads
 * rebuild it from the log (#208), so a torn board.json moves only when its log cannot be replayed.
 */
export async function quarantineStore(
  repoRootInput: string,
  reason: string,
  options: { now?: Date; removeWorktrees?: boolean; onCleanupPlan?: (plan: SwarmLeftovers) => void; git?: GitOptions } = {},
): Promise<QuarantineResult> {
  // Sync is safe: one read-only `rev-parse --show-toplevel` at entry, before the board lock; no lock.
  const repoRoot = resolveRepoRoot(repoRootInput)
  const now = options.now ?? new Date()
  return withBoardLock(repoRoot, async (): Promise<QuarantineResult> => {
    if (unreadableNow(repoRoot) === undefined) return { quarantined: false, moved: [], reason: 'the store reads cleanly now; nothing was moved' }
    const holder = storeSupervisorOf(repoRoot)
    if (holder === undefined) {
      throw new CswarmError('SWARM_ALREADY_RUNNING', `neither board.json nor the board log ${boardLogDir(repoRoot)} names the store's supervisor, so a live one cannot be ruled out; nothing was moved`)
    }
    if (holder !== null && holder.pid !== process.pid && isProcessAlive(holder.pid, holder.ticks)) {
      throw new CswarmError('SWARM_ALREADY_RUNNING', `the store is unreadable but its supervisor pid ${holder.pid} is alive; /swarm-abort it first`)
    }
    const root = quarantineRoot(repoRoot)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const base = compactUtcStamp(now)
    let name = base
    for (let n = 2; existsSync(join(root, name)); n++) name = `${base}-${n}`
    const dir = join(root, name)
    mkdirSync(dir, { mode: 0o700 })
    chmodSync(dir, 0o700)
    const swarm = join(repoRoot, '.swarm')
    const moved: string[] = []
    const move = (from: string, to: string, label: string): void => {
      try {
        renameSync(from, to)
        moved.push(label)
      } catch (error) {
        throw new CswarmError('IO_ERROR', `cannot quarantine .swarm/${label}: ${messageOf(error)}`)
      }
    }
    // The log first, as when archiving: a board.json left behind then reads as a pre-log board (migrated into a fresh log on the next open, #205).
    if (existsSync(boardLogDir(repoRoot))) {
      mkdirSync(join(dir, 'milestones'), { mode: 0o700 })
      move(boardLogDir(repoRoot), join(dir, 'milestones', BOARD_LOG_NAME), `milestones/${BOARD_LOG_NAME}/`)
    }
    for (const file of ARCHIVED_RUN_FILES) {
      if (file === 'proposed-mission.json' || !existsSync(join(swarm, file))) continue
      move(join(swarm, file), join(dir, file), file)
    }
    for (const sub of ARCHIVED_RUN_DIRS) {
      if (existsSync(join(swarm, sub))) move(join(swarm, sub), join(dir, sub), `${sub}/`)
    }
    const result = { quarantined: true as const, quarantine_dir: `.swarm/quarantine/${name}`, moved, reason }
    if (options.removeWorktrees !== true) return result
    // #237: the supervisor is ruled out above and the lock is still held, so no run owns these now.
    // A failure here never loses the quarantine: the result says what moved, what was removed, and the error.
    let planned: SwarmLeftovers | undefined
    try {
      planned = await listSwarmLeftovers(repoRoot, options.git)
      options.onCleanupPlan?.(planned)
    } catch (error) {
      const why = error instanceof CswarmError ? `${error.code}: ${error.message}` : `IO_ERROR: ${messageOf(error)}`
      return { ...result, cleanup: { ...(planned === undefined ? {} : { planned }), removed: { worktrees: [], branches: [] }, kept: [], error: why } }
    }
    return { ...result, cleanup: { planned, ...(await removeSwarmLeftovers(repoRoot, planned, options.git)) } }
  })
}

/** `dropped`: #206, the fields its tolerant read dropped (`$.a.b`; empty when it was archived valid). */
export type ArchivedBoard = { archive_dir: string; board: BoardState; dropped: string[] }

/**
 * The newest `.swarm/history/<ts>-<mission_id>-<run_id>/board.json` (or legacy `.swarm/archive/<mission_id>-<ts>/`) that still validates, or undefined.
 * #206: read as the live board is (kernel/migrate.ts): a field this version does not know is dropped, never a reason to skip the archive.
 */
export function newestArchivedBoard(repoRoot: string): ArchivedBoard | undefined {
  // history: `<ts>-<mission>-<run>[-n]`; legacy archive: `<mission>-<ts>[-n]`.
  const stampOf = (dir: 'history' | 'archive', name: string): string => {
    const hit = dir === 'history' ? /^(\d{8}T\d{6}Z)-.*?(?:-(\d+))?$/.exec(name) : /-(\d{8}T\d{6}Z)(?:-(\d+))?$/.exec(name)
    return hit?.slice(1).map(part => (part ?? '0').padStart(6, '0')).join('') ?? ''
  }
  const candidates: Array<{ dir: 'history' | 'archive'; name: string; stamp: string }> = []
  for (const dir of ['history', 'archive'] as const) {
    const root = dir === 'history' ? historyRoot(repoRoot) : archiveRoot(repoRoot)
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) candidates.push({ dir, name: entry.name, stamp: stampOf(dir, entry.name) })
  }
  candidates.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
  for (const { dir, name } of candidates) {
    const path = join(repoRoot, '.swarm', dir, name, 'board.json')
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    try {
      const parsed = JSON.parse(text) as unknown
      const migrated = migrateBoard(parsed)
      if (!migrated.ok) continue
      checkAnchorIntegrity(migrated.board)
      return { archive_dir: `.swarm/${dir}/${name}`, board: migrated.board, dropped: droppedFieldsOf(migrated.applied) }
    } catch {
      continue
    }
  }
  return undefined
}
