// Zero-token bounded shell runner for verify commands and proofs: `/bin/sh -c` in its own
// process group with a non-interactive environment, output streamed to a capped log on disk,
// SIGTERM -> SIGKILL of the whole group on timeout or abort, and a short ANSI-free excerpt that
// keeps the head and, above all, the tail (where compilers and test runners print the failure).
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { constants as osConstants } from 'node:os'

import { CswarmError } from './support'

export const DEFAULT_TIMEOUT_MS = 10 * 60_000
export const DEFAULT_MAX_LOG_BYTES = 32 * 1024 * 1024
export const KILL_GRACE_MS = 1_500
export const EXCERPT_MAX_CHARS = 1_500
export const EXCERPT_HEAD_CHARS = 450
export const EXCERPT_TAIL_CHARS = 950
export const LOG_CAP_MARKER = '\n[LOG_SIZE_CAP_EXCEEDED]\n'
/** After the shell exits, how long its pipes may stay open (a grandchild holding them) before we stop reading. */
const PIPE_DRAIN_MS = 250
/** Raw bytes kept in memory for the excerpt: all of an output up to FULL, else its head and its tail. */
const KEEP_FULL_BYTES = 128 * 1024
const KEEP_HEAD_BYTES = 16 * 1024
const KEEP_TAIL_BYTES = 64 * 1024

export type DeterministicRunOptions = {
  cmd: string
  cwd: string
  logPath: string
  timeoutMs?: number
  signal?: AbortSignal
  maxLogBytes?: number
  env?: NodeJS.ProcessEnv
  /** Called once the command has finished: one deterministic step that spent no model tokens. */
  onZeroTokenStep?: () => Promise<void> | void
}

export type DeterministicRunResult = {
  exitCode: number
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  logCapExceeded: boolean
  durationMs: number
  logPath: string
  /** Bytes of command output written to the log (the cap marker excluded). */
  bytesWritten: number
  /** ANSI-free, at most 1,500 chars: whole output, or head + truncation marker + tail. */
  excerpt: string
  /** Set when onZeroTokenStep threw; the run's own result stands. */
  zeroTokenStepError?: string
}

const STRIPPED_PREFIXES = ['CLAUDE_CODE_']
const STRIPPED_NAMES = ['CLAUDECODE', 'CLAUDE_EFFORT']

/** The parent env minus Claude session variables, plus a non-interactive, colorless terminal. */
export function buildRunnerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (STRIPPED_NAMES.includes(key) || STRIPPED_PREFIXES.some(prefix => key.startsWith(prefix))) continue
    env[key] = value
  }
  return { ...env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', GIT_TERMINAL_PROMPT: '0' }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const OTHER_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(OTHER_CONTROL, '')
}

/** How the log is named in the excerpt: from `.swarm/` on when it lives there, else relative to cwd. */
function displayLogPath(logPath: string, cwd: string): string {
  const marker = `${sep}.swarm${sep}`
  const at = logPath.lastIndexOf(marker)
  if (at !== -1) return logPath.slice(at + 1).split(sep).join('/')
  const rel = relative(cwd, logPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : logPath
}

/** Whole text when it fits; otherwise <= 450 head chars + marker + <= 950 tail chars, never over 1,500. */
export function buildExcerpt(cleaned: string, relLogPath: string): string {
  if (cleaned.length <= EXCERPT_MAX_CHARS) return cleaned
  let shown = relLogPath
  let marker = `\n...[truncated -> full output at ${shown}]...\n`
  if (marker.length > EXCERPT_MAX_CHARS / 2) {
    shown = `...${relLogPath.slice(-(EXCERPT_MAX_CHARS / 2 - 50))}`
    marker = `\n...[truncated -> full output at ${shown}]...\n`
  }
  const budget = EXCERPT_MAX_CHARS - marker.length
  const tailChars = Math.min(EXCERPT_TAIL_CHARS, budget)
  const headChars = Math.min(EXCERPT_HEAD_CHARS, budget - tailChars)
  return `${cleaned.slice(0, headChars)}${marker}${cleaned.slice(cleaned.length - tailChars)}`
}

function killGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

/** Runs one command to completion (or to its bound). Rejects only on bad input (EMPTY_COMMAND / MISSING_CWD). */
export async function runDeterministicCommand(options: DeterministicRunOptions): Promise<DeterministicRunResult> {
  if (typeof options.cmd !== 'string' || options.cmd.trim() === '') {
    throw new CswarmError('EMPTY_COMMAND', 'refusing to run an empty command')
  }
  const cwd = resolve(options.cwd ?? '')
  let isDir = false
  try {
    isDir = statSync(cwd).isDirectory()
  } catch {
    isDir = false
  }
  if (typeof options.cwd !== 'string' || options.cwd === '' || !isDir) {
    throw new CswarmError('MISSING_CWD', `${String(options.cwd)} is not an existing directory`)
  }
  const logPath = resolve(options.logPath)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
  const fd = openSync(logPath, 'w', 0o600)

  const started = Date.now()
  let bytesWritten = 0
  let totalSeen = 0
  let full: Buffer[] | undefined = []
  let head: Buffer = Buffer.alloc(0)
  let tail: Buffer = Buffer.alloc(0)
  let timedOut = false
  let aborted = false
  let logCapExceeded = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let fdOpen = true

  const child = spawn('/bin/sh', ['-c', options.cmd], {
    cwd,
    detached: true,
    env: buildRunnerEnv(options.env ?? process.env),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const pid = child.pid

  const terminate = (): void => {
    if (pid === undefined || killTimer !== undefined) return
    killGroup(pid, 'SIGTERM')
    killTimer = setTimeout(() => {
      if (groupAlive(pid)) killGroup(pid, 'SIGKILL')
    }, KILL_GRACE_MS)
  }

  const onData = (chunk: Buffer): void => {
    totalSeen += chunk.length
    if (full !== undefined) {
      full.push(chunk)
      if (totalSeen > KEEP_FULL_BYTES) {
        const all = Buffer.concat(full)
        head = Buffer.from(all.subarray(0, KEEP_HEAD_BYTES))
        tail = Buffer.from(all.subarray(all.length - KEEP_TAIL_BYTES))
        full = undefined
      }
    } else {
      tail = Buffer.concat([tail, chunk])
      if (tail.length > KEEP_TAIL_BYTES) tail = Buffer.from(tail.subarray(tail.length - KEEP_TAIL_BYTES))
    }
    if (logCapExceeded || !fdOpen) return
    const room = maxLogBytes - bytesWritten
    if (chunk.length <= room) {
      writeSync(fd, chunk)
      bytesWritten += chunk.length
      return
    }
    if (room > 0) {
      writeSync(fd, chunk.subarray(0, room))
      bytesWritten += room
    }
    writeSync(fd, LOG_CAP_MARKER)
    logCapExceeded = true
    terminate()
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)

  const timer = setTimeout(() => {
    timedOut = true
    terminate()
  }, timeoutMs)
  const onAbort = (): void => {
    aborted = true
    terminate()
  }
  if (options.signal?.aborted === true) onAbort()
  else options.signal?.addEventListener('abort', onAbort, { once: true })

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }>(resolveExit => {
    child.once('error', error => resolveExit({ code: null, signal: null, spawnError: error }))
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
  clearTimeout(timer)
  options.signal?.removeEventListener('abort', onAbort)

  // The shell is gone. Reap anything it left in its group, then give the pipes a moment to drain;
  // a grandchild that escaped the group may hold them open forever, so stop reading after that.
  if (pid !== undefined && groupAlive(pid)) killGroup(pid, 'SIGKILL')
  if (killTimer !== undefined) clearTimeout(killTimer)
  await new Promise<void>(resolveDrain => {
    const streams = [child.stdout, child.stderr]
    let open = streams.filter(stream => !stream.readableEnded && !stream.destroyed).length
    if (open === 0) return resolveDrain()
    const done = setTimeout(resolveDrain, PIPE_DRAIN_MS)
    for (const stream of streams) {
      const finish = (): void => {
        open--
        if (open <= 0) {
          clearTimeout(done)
          resolveDrain()
        }
      }
      stream.once('end', finish)
      stream.once('close', finish)
    }
  })
  child.stdout.removeListener('data', onData)
  child.stderr.removeListener('data', onData)
  child.stdout.destroy()
  child.stderr.destroy()
  if (exit.spawnError !== undefined && fdOpen) {
    writeSync(fd, `\n[SPAWN_ERROR] ${exit.spawnError.message}\n`)
  }
  closeSync(fd)
  fdOpen = false

  const signalNumber = exit.signal === null ? undefined : (osConstants.signals as Record<string, number>)[exit.signal]
  let exitCode = exit.code ?? (signalNumber === undefined ? 1 : 128 + signalNumber)
  if (timedOut && exitCode === 0) exitCode = 124
  if (aborted && exitCode === 0) exitCode = 130
  if (logCapExceeded && exitCode === 0) exitCode = 1
  if (exit.spawnError !== undefined) exitCode = 127

  // A truncated capture joins head and tail; the excerpt only ever shows their outer ends.
  const captured = full !== undefined ? Buffer.concat(full).toString('utf8') : `${head.toString('utf8')}${tail.toString('utf8')}`
  const excerpt = buildExcerpt(stripAnsi(captured), displayLogPath(logPath, cwd))

  const result: DeterministicRunResult = {
    exitCode,
    signal: exit.signal,
    timedOut,
    aborted,
    logCapExceeded,
    durationMs: Date.now() - started,
    logPath,
    bytesWritten,
    excerpt,
  }
  if (options.onZeroTokenStep !== undefined) {
    try {
      await options.onZeroTokenStep()
    } catch (error) {
      result.zeroTokenStepError = error instanceof Error ? error.message : String(error)
    }
  }
  return result
}
