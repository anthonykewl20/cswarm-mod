// Zero-token bounded shell runner for verify commands and proofs: `/bin/sh -c` in its own
// process group with a non-interactive environment (local toolchain bins first on PATH), output
// streamed to a capped log on disk, SIGTERM -> SIGKILL of the whole group on timeout or abort, a
// short ANSI-free excerpt that keeps the head and the tail, and the run_verify compactor: noise
// stripping, framework-frame folding, a <=160-byte pass receipt and a <=2,000-byte failure digest
// that always points at the raw 0600 log.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs'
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
 * v0.2 (#139, design §3.8): Vite's cache dir (`node_modules/.vite`, where Vitest keeps
 * `vitest/<hash>/results.json` and Vite its deps cache and command locks) follows only the config's
 * `cacheDir`. No env variable sets it (vite dist/node/chunks/node.js:38370: `config.cacheDir`, else
 * `<pkgDir>/node_modules/.vite`), and no CLI flag does: Vitest 5.1.2's cac rejects `--cacheDir`
 * ("Unknown option"), its `--cache` takes no dir (dist/chunks/cac.DnNTZKhD.js:1164) and `cache.dir`
 * is deprecated with no effect (dist/chunks/index.6pLw0FLK.js:9233); the Vite 8 CLI has no such flag
 * (dist/node/cli.js:960-1062). In a worktree that link goes to the primary checkout's node_modules,
 * so parallel verifies all write one Vite cache. A recognised vitest / vite command run in a cswarm
 * worktree therefore gets `--config <wrapper>`: a generated config, kept under the worktree's git dir
 * (removed with it, like WORKTREE_CACHE_ENV), that loads the project's own config unchanged and sets
 * `cacheDir` to `<worktreeCacheDir>/vite`.
 *
 * Recognised (recogniseViteCommand), conservatively, as one simple command of plain tokens (letters,
 * digits and `_ . / : = @ % + , -` only: no quotes, globs, `$`, pipes, `&&`, `;` or redirections):
 * - an optional `npx`, `pnpm exec` or `bunx` prefix, then `vitest`, `vite` or
 *   `[./]node_modules/.bin/vitest|vite` (not `pnpm vitest` / `yarn vitest`: either could run a
 *   package.json script named `vitest`);
 * - vitest: any subcommand but `init` / `complete` (run, related, bench, list, watch, or filters);
 * - vite: `build` only, every other token a flag, a `--flag=value` or the value of a known
 *   value-taking flag (a bare token could be a root dir, which moves the config search).
 * Never recognised, so left unchanged: any `-c` / `--config*` / `--no-config` / `-r` / `--root`
 * (they choose the config themselves), `--coverage.thresholds.autoUpdate*` (Vitest rewrites the
 * config file, which magicast cannot parse in the wrapper) or `--` token; a leading `VAR=value`
 * assignment; and commands
 * that run Vitest indirectly (`npm test`, `npm run test:unit`, `pnpm test`, a shell script). Those
 * have no env-variable fallback (see above), so their Vite cache stays shared; their file-system
 * module cache is still per worktree (VITEST_FS_MODULE_CACHE_PATH). Inline or file-based Vitest
 * `projects` with their own `cacheDir` keep it. A project config that would load as CommonJS, or that
 * mentions `autoUpdate`, is also left alone (wrappableViteConfig).
 */
export const VITE_CACHE_SUBDIR = 'vite'
/** v0.2 (#139): the subdirectory of worktreeCacheDir that holds the generated wrapper configs. */
export const VITE_CONFIG_SUBDIR = 'vite-config'

/** Vitest's config search, in its order (vitest dist/chunks/constants.DLYM6cZY.js:6-15). */
const VITEST_CONFIG_FILES = ['vitest.config', 'vite.config'].flatMap(name => ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'].map(ext => name + ext))
/** Vite's config search, in its order (vite dist/node/chunks/node.js:732 DEFAULT_CONFIG_FILES). */
const VITE_CONFIG_FILES = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts']
const PLAIN_COMMAND = /^[A-Za-z0-9_./:=@%+,\- \t]+$/
/** Prefixes that run a bin, never a package.json script (`pnpm vitest` / `yarn vitest` could run a script named vitest). */
const RUNNER_PREFIXES: readonly (readonly string[])[] = [['pnpm', 'exec'], ['npx'], ['bunx']]
const VITE_BINARY = /^(?:(?:\.\/)?node_modules\/\.bin\/)?(vitest|vite)$/
/** vite build flags that always take a value (vite dist/node/cli.js:960, 1019). */
const VITE_VALUE_FLAGS = new Set(['--base', '-l', '--logLevel', '-f', '--filter', '-m', '--mode', '--target', '--outDir', '--assetsDir', '--assetsInlineLimit'])

function choosesOwnConfig(token: string): boolean {
  return token === '--' || token.startsWith('--coverage.thresholds.autoUpdate') || /^--(?:config|no-config|root)(?:$|[=A-Z])/.test(token) || /^-[A-Za-z]*[cr]/.test(token)
}

/** v0.2 (#139): `'vitest'` / `'vite'` when `cmd` is one the runner may append `--config` to, else undefined. */
export function recogniseViteCommand(cmd: string): 'vitest' | 'vite' | undefined {
  if (!PLAIN_COMMAND.test(cmd)) return undefined
  const tokens = cmd.trim().split(/[ \t]+/)
  const prefix = RUNNER_PREFIXES.find(words => words.every((word, i) => tokens[i] === word))
  const rest = tokens.slice(prefix?.length ?? 0)
  const tool = VITE_BINARY.exec(rest[0] ?? '')?.[1] as 'vitest' | 'vite' | undefined
  const args = rest.slice(1)
  if (tool === undefined || args.some(choosesOwnConfig)) return undefined
  if (tool === 'vitest') return args[0] === 'init' || args[0] === 'complete' ? undefined : 'vitest'
  if (args[0] !== 'build') return undefined
  for (let i = 1; i < args.length; i++) {
    const token = args[i] as string
    if (!token.startsWith('-')) return undefined
    if (VITE_VALUE_FLAGS.has(token)) i++
  }
  return 'vite'
}

/** v0.2 (#139): the project config `tool` would load from `cwd`, as an absolute path, else undefined. */
export function findViteConfig(cwd: string, tool: 'vitest' | 'vite'): string | undefined {
  for (const name of tool === 'vitest' ? VITEST_CONFIG_FILES : VITE_CONFIG_FILES) {
    const path = join(cwd, name)
    try {
      if (statSync(path).isFile()) return path
    } catch {
      // Absent: try the next name.
    }
  }
  return undefined
}

/**
 * v0.2 (#139): whether the generated `.mjs` wrapper can load `config`. Not when it would load as
 * CommonJS (`.cjs` / `.cts`, or `.js` / `.ts` whose nearest package.json is not `"type": "module"`):
 * bundled into an ESM wrapper, its `require()` of a package gets a `file://` URL and fails. Not when its
 * source mentions `autoUpdate`: Vitest's coverage thresholds.autoUpdate rewrites the config file with
 * magicast, which cannot parse the wrapper.
 */
export function wrappableViteConfig(config: string): boolean {
  if (readFileSync(config, 'utf8').includes('autoUpdate')) return false
  const ext = config.slice(config.lastIndexOf('.'))
  if (ext === '.mjs' || ext === '.mts') return true
  if (ext !== '.js' && ext !== '.ts') return false
  for (let dir = dirname(config); ; dir = dirname(dir)) {
    const pkg = join(dir, 'package.json')
    try {
      if (statSync(pkg).isFile()) return (JSON.parse(readFileSync(pkg, 'utf8')) as { type?: unknown }).type === 'module'
    } catch {
      // No (readable) package.json here: look further up; an unparsable one counts as CommonJS.
      if (existsSync(pkg)) return false
    }
    if (dirname(dir) === dir) return false
  }
}

/**
 * v0.2 (#139): the wrapper config's source. It loads `userConfig` (an object, a promise, or a function
 * of Vite's config env) unchanged and returns it with `cacheDir` replaced; with no user config it is
 * `{ cacheDir }` alone.
 */
export function viteCacheConfigSource(userConfig: string | undefined, cacheDir: string): string {
  return [
    '// Generated by cswarm (#139): the project config, with a per-worktree Vite cacheDir.',
    userConfig === undefined ? 'const user = {}' : `import * as user from ${JSON.stringify(userConfig)}`,
    `const cacheDir = ${JSON.stringify(cacheDir)}`,
    'export default async (env) => {',
    '  let config = user.default',
    "  if (typeof config === 'function') config = await config(env)",
    '  return { ...((await config) ?? {}), cacheDir }',
    '}',
    '',
  ].join('\n')
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * v0.2 (#139): `cmd` with ` --config <wrapper>` appended when it is a recognised vitest / vite command
 * run in a cswarm worktree (the wrapper written first, 0600 in a 0700 dir); otherwise, when the project
 * config is not wrappableViteConfig, or when the wrapper cannot be written, `cmd` unchanged. Nothing is written under node_modules.
 */
export function withWorktreeViteCache(cmd: string, cwd: string): string {
  const tool = recogniseViteCommand(cmd)
  const worktree = tool === undefined ? undefined : swarmWorktreeRoot(cwd)
  const root = worktree === undefined ? undefined : worktreeCacheDir(worktree)
  if (tool === undefined || root === undefined) return cmd
  try {
    const from = resolve(cwd)
    const userConfig = findViteConfig(from, tool)
    if (userConfig !== undefined && !wrappableViteConfig(userConfig)) return cmd
    const cacheDir = join(root, VITE_CACHE_SUBDIR)
    const configDir = join(root, VITE_CONFIG_SUBDIR)
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    const wrapper = join(configDir, `${tool}-${createHash('sha256').update(from).digest('hex').slice(0, 16)}.config.mjs`)
    const temp = `${wrapper}.${process.pid}.tmp`
    writeFileSync(temp, viteCacheConfigSource(userConfig, cacheDir), { mode: 0o600 })
    renameSync(temp, wrapper)
    return `${cmd.trimEnd()} --config ${shellQuote(wrapper)}`
  } catch {
    return cmd
  }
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

  const child = spawn('/bin/sh', ['-c', withWorktreeViteCache(options.cmd, cwd)], {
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
