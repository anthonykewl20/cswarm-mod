// Zero-token bounded shell runner for verify commands and proofs: `/bin/sh -c` in its own
// process group with a non-interactive environment (local toolchain bins first on PATH), output
// streamed to a capped log on disk, SIGTERM -> SIGKILL of the whole group on timeout or abort, a
// short ANSI-free excerpt that keeps the head and the tail, and the run_verify compactor: noise
// stripping, framework-frame folding, a <=160-byte pass receipt and a <=2,000-byte failure digest
// that always points at the raw 0600 log.
import { spawn } from 'node:child_process'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { constants as osConstants } from 'node:os'

import { editableSourceDirs } from './dependency-roots'
import { CswarmError } from './support'
import { thrownText } from '../shared/safe-json'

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
  /** Directories put in front of the child's PATH, in order (see toolchainBinDirs). */
  prependPath?: readonly string[]
  /** v0.1.18: directories put in front of the child's PYTHONPATH, in order (see toolchainEnv). */
  pythonPath?: readonly string[]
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

/**
 * The parent env minus Claude session variables, plus a non-interactive, colorless terminal. A
 * command whose `cwd` is inside a cswarm worktree (`.swarm/wt/<name>`) also gets that worktree's own
 * dependency caches (withWorktreeCaches); anywhere else the env is unchanged.
 */
export function buildRunnerEnv(base: NodeJS.ProcessEnv = process.env, cwd?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (STRIPPED_NAMES.includes(key) || STRIPPED_PREFIXES.some(prefix => key.startsWith(prefix))) continue
    env[key] = value
  }
  const runner = { ...env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', GIT_TERMINAL_PROMPT: '0' }
  return cwd === undefined ? runner : withWorktreeCaches(runner, cwd)
}

/** v0.2 (#31): the directory, inside a worktree's own git dir, that holds its dependency caches. */
export const WORKTREE_CACHE_DIR = 'cswarm-cache'

/**
 * v0.2 (#31, design §3.8): the cache variables a command in a cswarm worktree gets, each pointing
 * at a subdirectory of that worktree's cache dir. Only caches that per-project tools write, and
 * that the shared `node_modules` link would otherwise put in one place for every worktree:
 * - `CACHE_DIR`: find-cache-dir's override for `node_modules/.cache/<name>` (babel-loader,
 *   @babel/register, ava, nyc, terser-webpack-plugin...), written by parallel verifies and mutants
 *   through the link into the primary checkout.
 * - `VITEST_FS_MODULE_CACHE_PATH`: Vitest's file-system module cache, which otherwise lives in the
 *   shared Vite cache dir.
 * Global, read-mostly caches stay as they are (XDG_CACHE_HOME, npm/yarn/composer caches, HOME):
 * they hold installed data verifies depend on (Playwright browsers, npx packages, Go/Deno/HF
 * caches) and are built for concurrent use. Vite's own `node_modules/.vite` has no env override.
 */
export const WORKTREE_CACHE_ENV: readonly (readonly [name: string, subdir: string])[] = [
  ['CACHE_DIR', 'find-cache-dir'],
  ['VITEST_FS_MODULE_CACHE_PATH', 'vitest-fs-module'],
]

/** The `.swarm/wt/<name>` worktree that `cwd` is in (itself or a subdirectory), else undefined. */
export function swarmWorktreeRoot(cwd: string): string | undefined {
  const match = /^(.*[\\/]\.swarm[\\/]wt[\\/][^\\/]+)(?:[\\/]|$)/.exec(resolve(cwd))
  return match?.[1]
}

/**
 * v0.2 (#31): `<worktree's git dir>/cswarm-cache`. A linked worktree's git dir is
 * `<repo>/.git/worktrees/<name>` (read from its `.git` file, no git call): outside the working tree,
 * so git status, partial diffs and commits never see a cache file, and deleted by the same
 * `git worktree remove` / `git worktree prune` that removes the worktree. Undefined when `worktree`
 * has no `.git`.
 */
export function worktreeCacheDir(worktree: string): string | undefined {
  const dotGit = join(worktree, '.git')
  try {
    const stat = lstatSync(dotGit)
    if (stat.isDirectory()) return join(dotGit, WORKTREE_CACHE_DIR)
    if (!stat.isFile()) return undefined
    const gitdir = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]
    return gitdir === undefined ? undefined : join(resolve(worktree, gitdir), WORKTREE_CACHE_DIR)
  } catch {
    return undefined
  }
}

/**
 * v0.2 (#31): `env` with every WORKTREE_CACHE_ENV variable set to its directory (created 0700) under
 * the worktreeCacheDir of the cswarm worktree `cwd` is in. Unchanged outside `.swarm/wt/*`, or when
 * the cache dir cannot be created.
 */
export function withWorktreeCaches(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const worktree = swarmWorktreeRoot(cwd)
  const root = worktree === undefined ? undefined : worktreeCacheDir(worktree)
  if (root === undefined) return env
  const caches: NodeJS.ProcessEnv = {}
  try {
    for (const [name, subdir] of WORKTREE_CACHE_ENV) {
      const dir = join(root, subdir)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      caches[name] = dir
    }
  } catch {
    return env
  }
  return { ...env, ...caches }
}

/**
 * The repo-local toolchain bins a verify command should find first: `<worktree>/node_modules/.bin`,
 * `<repoRoot>/node_modules/.bin`, `<worktree>/vendor/bin`, `<repoRoot>/vendor/bin`, the existing
 * directories only, deduplicated. Local vitest / tsc / vite / eslint / phpunit / pest / phpstan
 * then resolve inside `.swarm/wt/*` with no global install.
 */
export function toolchainBinDirs(worktree: string, repoRoot: string): string[] {
  const out: string[] = []
  for (const dir of [join(worktree, 'node_modules', '.bin'), join(repoRoot, 'node_modules', '.bin'), join(worktree, 'vendor', 'bin'), join(repoRoot, 'vendor', 'bin')]) {
    try {
      if (statSync(dir).isDirectory() && !out.includes(dir)) out.push(dir)
    } catch {
      // Absent: nothing to prepend.
    }
  }
  return out
}

/**
 * v0.1.18: what a command run in `worktree` needs from the toolchain: the bin dirs for PATH, and the
 * worktree's copies of the source dirs an editable Python install points to in the main checkout
 * (editableSourceDirs), for PYTHONPATH. In the main checkout itself the latter is empty.
 */
export function toolchainEnv(worktree: string, repoRoot: string): { prependPath: string[]; pythonPath: string[] } {
  const pythonPath: string[] = []
  if (resolve(worktree) !== resolve(repoRoot)) {
    for (const rel of editableSourceDirs(repoRoot)) {
      const dir = join(worktree, ...rel.split('/'))
      try {
        if (statSync(dir).isDirectory()) pythonPath.push(dir)
      } catch {
        // Not in this checkout: nothing to map.
      }
    }
  }
  return { prependPath: toolchainBinDirs(worktree, repoRoot), pythonPath }
}

/**
 * v0.1.18: a command run in a cswarm worktree (`.swarm/wt/*`) gets UV_NO_SYNC=1. The worktree shares
 * the main checkout's .venv, and `uv run` would sync the worktree's project into it, repointing the
 * main checkout's editable install at the worktree (user decision: no sync; the venv is used as is).
 */
export function withWorktreeUvNoSync(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  return /[\\/]\.swarm[\\/]wt[\\/]/.test(`${resolve(cwd)}/`) ? { ...env, UV_NO_SYNC: '1' } : env
}

/** v0.1.18: `env` with `dirs` in front of its PYTHONPATH (path.delimiter); unchanged when there are none. */
export function withPythonPathPrefix(env: NodeJS.ProcessEnv, dirs: readonly string[]): NodeJS.ProcessEnv {
  if (dirs.length === 0) return env
  const rest = (env.PYTHONPATH ?? '').split(delimiter).filter(entry => entry !== '' && !dirs.includes(entry))
  return { ...env, PYTHONPATH: [...dirs, ...rest].join(delimiter) }
}

/** `env` with `dirs` in front of its PATH (path.delimiter), entries already present moved to the front. */
export function withPathPrefix(env: NodeJS.ProcessEnv, dirs: readonly string[]): NodeJS.ProcessEnv {
  if (dirs.length === 0) return env
  const rest = (env.PATH ?? '').split(delimiter).filter(entry => entry !== '' && !dirs.includes(entry))
  return { ...env, PATH: [...dirs, ...rest].join(delimiter) }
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

// ---------------------------------------------------------------------------------------------
// run_verify output compaction (0 tokens): the raw log keeps every byte; the worker sees a
// one-line pass receipt or a bounded failure digest. Pessimistic tokens are bytes / 2.

/** A passing run_verify answers with at most this many bytes (80 pessimistic tokens). */
export const VERIFY_PASS_RECEIPT_MAX_BYTES = 160
/** A failing run_verify answers with at most this many bytes (500 pessimistic tokens). */
export const VERIFY_FAIL_DIGEST_MAX_BYTES = 1_000
/** The absolute ceiling of any compacted verify answer, whatever the budget above says. */
export const VERIFY_DIGEST_HARD_CAP_BYTES = 2_000
const DIGEST_LINE_MAX_CHARS = 220
const SUMMARY_MAX_CHARS = 60

/** A stack frame in any common runtime: JS `at ...`, PHP `#3 ...`, Python `File "..."`, Go `\t/path/x.go:12 +0x1d`. */
const STACK_FRAME = /^\s*(?:at\s|#\d+\s|File\s+"|\S*\.go:\d+(?:\s+\+0x[0-9a-f]+)?\s*$)/
/** Frames inside dependencies or the runtime itself: never the repo's own code. */
const FRAMEWORK_FRAME = /(?:^|[\s(/\\"'])(?:node_modules[/\\]|vendor[/\\]|pkg[/\\]mod[/\\]|site-packages[/\\]|node:internal[/:]|internal\/(?:modules|process|main|timers)\/|runtime\/[a-z_]+\.go:)/
const COLLAPSED_FRAMES = /^ {2}\.\.\. \(\d+ internal frames omitted\)$/
const SPINNER_ONLY = /^[\s⠀-⣿|/\\\-.·•◐◓◑◒⠁-⣿]*$/u
const PERCENT = /\b\d{1,3}(?:\.\d+)?\s?%/
const BAR_RUN = /[=#█▓▒░■□▏▎▍▌▋▊▉━─>\-.]{8,}|\[[=#>\-.\s]{4,}\]/u
const TRANSFER = /\b(?:download(?:ing|ed)?|fetch(?:ing)?|progress|resolving|extracting|installing|receiving objects|compressing objects|unpacking)\b|\d+(?:\.\d+)?\s?[kKMG]i?B\s*\/\s*\d/i

function isProgressLine(line: string): boolean {
  if (line.trim() === '') return false
  if (SPINNER_ONLY.test(line)) return true
  return PERCENT.test(line) && (BAR_RUN.test(line) || TRANSFER.test(line))
}

/**
 * The output a person would read: ANSI CSI/OSC codes gone, `\r` spinner overwrites resolved to the
 * last frame of each line, progress / download bars and spinner-only lines dropped, runs of
 * dependency or runtime stack frames collapsed to one `  ... (<N> internal frames omitted)` line
 * (every repo-local frame and `file:line:col` diagnostic kept), trailing blanks trimmed.
 */
export function stripVerifyNoise(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const noEscapes = raw.replace(ANSI, '').replace(/\r\n/g, '\n')
  const lines: string[] = []
  let frames = 0
  const flushFrames = (): void => {
    if (frames > 0) lines.push(`  ... (${frames} internal frames omitted)`)
    frames = 0
  }
  for (const physical of noEscapes.split('\n')) {
    // A carriage return redraws the line: only its last frame was ever visible.
    const line = (physical.split('\r').filter(part => part !== '').pop() ?? '').replace(OTHER_CONTROL, '').replace(/\s+$/, '')
    if (isProgressLine(line)) continue
    if (STACK_FRAME.test(line) && FRAMEWORK_FRAME.test(line)) {
      frames++
      continue
    }
    flushFrames()
    if (line === '' && (lines.length === 0 || lines[lines.length - 1] === '')) continue
    lines.push(line)
  }
  flushFrames()
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

/** Runner summaries, most specific first: the last match in the output wins (summaries print last). */
const SUMMARY_PATTERNS: readonly ((text: string) => string | undefined)[] = [
  text => lastMatch(text, /\bTests?\s+(\d+ (?:passed|failed)(?: \| \d+ (?:passed|failed|skipped|todo))*) \((\d+)\)/g, m => `Tests ${m[1]} (${m[2]})`),
  text => lastMatch(text, /\bTests:\s+((?:\d+ \w+, )*\d+ total)/g, m => `Tests: ${m[1]}`),
  text => lastMatch(text, /\bTests:\s+(\d+ passed(?: \(\d+ assertions\))?)/g, m => `Tests: ${m[1]}`),
  text => {
    const pass = lastMatch(text, /^(?:#|ℹ) pass (\d+)$/gm, m => m[1])
    const fail = lastMatch(text, /^(?:#|ℹ) fail (\d+)$/gm, m => m[1])
    return pass === undefined ? undefined : `pass ${pass}, fail ${fail ?? '0'}`
  },
  text => lastMatch(text, /\btest result: (ok|FAILED)\. (\d+ passed; \d+ failed)/g, m => `test result: ${m[1]}. ${m[2]}`),
  text => lastMatch(text, /\bOK \((\d+ tests?(?:, \d+ assertions?)?)\)/g, m => `OK (${m[1]})`),
  text => lastMatch(text, /\b(\d+ examples?, \d+ failures?)/g, m => m[1]),
  text => lastMatch(text, /=+ ((?:\d+ \w+(?:, )?)+ in [\d.]+s) =+/g, m => m[1]),
  text => lastMatch(text, /^\s*(\d+ passing)\b/gm, m => m[1]),
  text => lastMatch(text, /\bRan (\d+ tests?) in [\d.]+s/g, m => `Ran ${m[1]}`),
  text => {
    const pkgs = [...text.matchAll(/^ok\s+(\S+)\s+(?:[\d.]+s|\(cached\))/gm)].map(m => m[1] as string)
    if (pkgs.length === 0) return undefined
    return pkgs.length === 1 ? `ok ${pkgs[0]}` : `ok ${pkgs.length} packages`
  },
]

function lastMatch(text: string, pattern: RegExp, render: (match: RegExpMatchArray) => string | undefined): string | undefined {
  let found: RegExpMatchArray | undefined
  for (const match of text.matchAll(pattern)) found = match
  return found === undefined ? undefined : render(found)
}

/** The runner's own one-line result (`Tests 7 passed (7)`, `pass 7, fail 0`, `OK (5 tests)`, `ok <pkg>`), if it printed one. */
export function extractRunnerSummary(cleaned: string): string | undefined {
  for (const pattern of SUMMARY_PATTERNS) {
    const hit = pattern(cleaned)
    if (hit !== undefined) return hit.replace(/\s+/g, ' ').trim().slice(0, SUMMARY_MAX_CHARS)
  }
  return undefined
}

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8')

/** Cuts a string to at most `max` UTF-8 bytes on a character boundary, marking the cut with `…`. */
export function clampBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text
  let out = ''
  for (const char of text) {
    if (byteLength(out) + byteLength(char) + 3 > max) break
    out += char
  }
  return `${out}…`
}

/** A failure line that carries signal: a FAIL header, a compiler / type / PHP / Go diagnostic, an assertion. */
const FAIL_HEADER = /^\s*(?:FAIL\b|FAILED\b|ERROR\b|not ok\b|--- FAIL:|[✗×✕✘]\s|●\s|\d+\) \S|panic:|Traceback \(most recent call last\))/
const DIAGNOSTIC = /(?:^|\s)[\w./@~-]+\.\w+(?::\d+){1,2}(?::|\s|\)|$)|[\w./-]+\.\w+\(\d+,\d+\): error|\b(?:error|Error|ERROR)(?:\[\w+\])?:|\b(?:TS|E)\d{3,5}\b|\bPHP (?:Fatal|Parse) error\b|\bParse error:|\bFatal error:|\bundefined: \w/
const ASSERTION = /\b(?:AssertionError|AssertionFailedError|ExpectationFailedException|assert(?:ion)? failed|Expected|Actual|Received|expected .+ (?:to|but)|to (?:equal|be|match|contain)\b)/i
const ASSERTION_CONTEXT_LINES = 6

/**
 * The 1-2 line answer of a passing run_verify, at most 160 bytes:
 * `EXIT 0 (<ms>ms) | <runner summary> | raw_log: <path>`. Passing output never reaches the worker.
 */
export function verifyPassReceipt(input: { durationMs: number; summary?: string; logPath: string }): string {
  const head = `EXIT 0 (${Math.max(0, Math.round(input.durationMs))}ms)`
  const log = `raw_log: ${input.logPath}`
  const full = input.summary === undefined ? `${head} | ${log}` : `${head} | ${input.summary} | ${log}`
  if (byteLength(full) <= VERIFY_PASS_RECEIPT_MAX_BYTES) return full
  const bare = `${head} | ${log}`
  // Keep as much of the summary as fits; the raw_log pointer always survives.
  const room = VERIFY_PASS_RECEIPT_MAX_BYTES - byteLength(bare) - 3
  if (input.summary !== undefined && room >= 12) return `${head} | ${clampBytes(input.summary, room)} | ${log}`
  if (byteLength(bare) <= VERIFY_PASS_RECEIPT_MAX_BYTES) return bare
  return clampBytes(bare, VERIFY_PASS_RECEIPT_MAX_BYTES)
}

/**
 * A failing (or timed out) run_verify's digest, at most `maxBytes` (1,000 by default, never over
 * 2,000): line 1 `EXIT <code> (<ms>ms) | raw_log: <path>`, then the high-signal lines in output
 * order (FAIL headers, `file:line:col` and compiler errors, assertion diffs with a few lines of
 * context, repo-local stack frames), then the cleaned tail until the budget is spent.
 */
export function verifyFailureDigest(input: { exitCode: number; durationMs: number; timedOut?: boolean; cleaned: string; logPath: string; maxBytes?: number }): string {
  const max = Math.min(input.maxBytes ?? VERIFY_FAIL_DIGEST_MAX_BYTES, VERIFY_DIGEST_HARD_CAP_BYTES)
  const first = clampBytes(`EXIT ${input.exitCode} (${Math.max(0, Math.round(input.durationMs))}ms${input.timedOut === true ? ', timed out' : ''}) | raw_log: ${input.logPath}`, max)
  const lines = input.cleaned.split('\n')
  const keep = new Set<number>()
  let context = 0
  lines.forEach((line, index) => {
    if (line.trim() === '' || COLLAPSED_FRAMES.test(line)) {
      context = Math.max(0, context - 1)
      return
    }
    if (FAIL_HEADER.test(line) || DIAGNOSTIC.test(line) || (STACK_FRAME.test(line) && !FRAMEWORK_FRAME.test(line))) keep.add(index)
    if (ASSERTION.test(line)) {
      keep.add(index)
      context = ASSERTION_CONTEXT_LINES
      return
    }
    if (context > 0) {
      keep.add(index)
      context--
    }
  })
  const out: string[] = [first]
  let used = byteLength(first)
  const push = (line: string): boolean => {
    const shown = clampBytes(line.length > DIGEST_LINE_MAX_CHARS ? `${line.slice(0, DIGEST_LINE_MAX_CHARS)}…` : line, max)
    const cost = byteLength(shown) + 1
    if (used + cost > max) return false
    out.push(shown)
    used += cost
    return true
  }
  const shown = new Set<number>()
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (!push(lines[index] as string)) break
    shown.add(index)
  }
  // The cleaned tail (where runners print their summary), newest last, in whatever room is left.
  const tail: string[] = []
  let room = max - used - byteLength('\n--- tail ---')
  for (let index = lines.length - 1; index >= 0 && room > 0; index--) {
    if (shown.has(index)) continue
    const line = lines[index] as string
    if (line.trim() === '') continue
    const cut = clampBytes(line.length > DIGEST_LINE_MAX_CHARS ? `${line.slice(0, DIGEST_LINE_MAX_CHARS)}…` : line, max)
    const cost = byteLength(cut) + 1
    if (cost > room) break
    tail.unshift(cut)
    room -= cost
  }
  if (tail.length > 0 && push('--- tail ---')) for (const line of tail) if (!push(line)) break
  return out.join('\n')
}

/** What a worker's run_verify answers: the pass receipt on exit 0, the failure digest otherwise. Raw output stays in the log. */
export function compactVerifyOutput(input: { exitCode: number; durationMs: number; timedOut?: boolean; raw: string; logPath: string }): string {
  const cleaned = stripVerifyNoise(input.raw)
  if (input.exitCode === 0 && input.timedOut !== true) {
    const summary = extractRunnerSummary(cleaned)
    return verifyPassReceipt({ durationMs: input.durationMs, logPath: input.logPath, ...(summary === undefined ? {} : { summary }) })
  }
  return verifyFailureDigest({ exitCode: input.exitCode, durationMs: input.durationMs, ...(input.timedOut === undefined ? {} : { timedOut: input.timedOut }), cleaned, logPath: input.logPath })
}

/** `<repo>/.swarm/logs/x.log` -> `.swarm/logs/x.log`; anything else unchanged. */
export function swarmRelativeLogPath(logPath: string): string {
  return displayLogPath(logPath, dirname(logPath))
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
    env: withWorktreeUvNoSync(withPythonPathPrefix(withPathPrefix(buildRunnerEnv(options.env ?? process.env, cwd), options.prependPath ?? []), options.pythonPath ?? []), cwd),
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
      result.zeroTokenStepError = thrownText(error)
    }
  }
  return result
}
