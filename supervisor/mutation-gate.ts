// Zero-trust proof gates after a worker's verify passes (0 model tokens):
//
// 1. Red-on-base (bugfix tasks): the worker's changed or added test files are overlaid on a
//    throwaway detached checkout of the staging HEAD it forked from (`.swarm/wt/_redcheck-<id>`),
//    with every production file left as it was, and verify_cmd runs there. A regression test that
//    already passes without the fix proves nothing: BUGFIX_TEST_PASSED_ON_BASE. A bugfix with no
//    test file at all is BUGFIX_MISSING_REGRESSION_TEST.
// 2. A bounded single-site micro-mutator (feature and bugfix tasks): up to 4 one-token mutants of
//    the worker's own added lines (equality, boundary, boolean literal, logical connective), run
//    one at a time under a 10 s wall budget. The first mutant verify_cmd kills ends the check;
//    when at least 2 completed and none was killed, the tests are too weak to pin the change:
//    WEAK_TESTS_SURVIVED_ALL_MUTANTS. Every mutated file gets its exact original bytes back, and the
//    SHA-256 of what is on disk is checked against the snapshot (MUTATION_RESTORE_FAILED).
//
// v0.2 E10.4 (#27, audit engine M5): a proof gate never mutates a worker, queue or staging worktree.
// With `checkout`, the mutants run in a throwaway `_redcheck-<id>-<hex>` checkout (the git activity of
// E3.5) holding the source worktree's exact bytes; the source is only read. supervisor/gates/ always
// passes it. The copy holds HEAD plus every changed, deleted, untracked, skip-worktree and
// assume-unchanged path; files staged as new are intent-to-add in its index, so `git ls-files` lists
// them. Known gap: ignored files (a local .env, build output) are not copied. A verify that needs one
// fails its unmutated control run in the copy and the check stops with PROOF_CHECKOUT_DIVERGED
// (SYSTEMIC); a control run that times out stops with PROOF_CONTROL_TIMEOUT (TRANSIENT). Neither is a
// pass.
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { normalizeRepoPath } from '../shared/canonical'
import type { AddedLine } from './anti-slack'
import { isTestFilePath } from './anti-slack'
import { refuseDependencyWrite, runDeterministicCommand, toolchainEnv } from './deterministic-runner'
import type { DeterministicRunResult } from './deterministic-runner'
import { CswarmError, git, messageOf, sha256Hex } from './support'
import { parsePropertyReceipts } from './property-checker'
import { git as gitActivity } from './runtime/git'
import { failingTestsOf } from './verify-probe'
import { createRedCheckWorktreeAsync, redCheckWorktreePath, removeRedCheckWorktreeAsync } from './worktree-manager'

/** The red-on-base run gets at most this long (or the verify timeout, if shorter). */
export const REDCHECK_TIMEOUT_MS = 15_000
/**
 * v0.1.17 live run 23 (#4151 T3 verify 13.1 s, red check capped at 15 s): the red check of a slow suite
 * gets twice its baseline plus 5 s, never less than REDCHECK_TIMEOUT_MS.
 */
export function redCheckTimeoutMs(baselineMs: number): number {
  return Math.max(REDCHECK_TIMEOUT_MS, Math.ceil(Math.max(0, baselineMs) * 2) + 5_000)
}
/** A baseline verify slower than this skips the micro-mutator (slow integration suites never stall a wave). */
export const MUTATION_SLOW_VERIFY_MS = 5_000
/** Hard wall budget of all mutants of one task together. */
export const MUTATION_TOTAL_BUDGET_MS = 10_000
export const MUTATION_MAX_MUTANTS = 4
export const MUTANT_TIMEOUT_MIN_MS = 1_500
export const MUTANT_TIMEOUT_MAX_MS = 8_000

export type MutationOperator = 'equality' | 'boundary' | 'boolean' | 'logical' | 'math' | 'arithmetic' | 'negation'
export const MUTATION_OPERATOR_ORDER: readonly MutationOperator[] = ['equality', 'boundary', 'boolean', 'logical']
/** v0.1.16 stratified sampling: at most this many mutants per task, one per changed logic file and hunk first. */
export const STRATIFIED_MAX_MUTANTS = 6
/** v0.1.16: the wall budget of a task's stratified mutants together. */
export const STRATIFIED_BUDGET_MS = 20_000
/**
 * v0.1.16 adaptive cap: how many stratified mutants a task (or a model row) gets, from its baseline
 * verify time. Under 500 ms: 12; up to 2.5 s: 6; up to 5 s: 3; slower: 0 (skip with a
 * `slow_verify_suite` waiver, never stall a wave).
 */
export function adaptiveMutantCap(baselineMs: number): number {
  if (!Number.isFinite(baselineMs) || baselineMs < 0) return STRATIFIED_MAX_MUTANTS
  if (baselineMs < 500) return 12
  if (baselineMs <= 2_500) return 6
  if (baselineMs <= MUTATION_SLOW_VERIFY_MS) return 3
  return 0
}
/** Boundary flips first, then equality, Math rounding, connectives, guard negation, arithmetic, boolean returns. */
export const STRATIFIED_OPERATOR_PRIORITY: readonly MutationOperator[] = ['boundary', 'equality', 'math', 'logical', 'negation', 'arithmetic', 'boolean']

// ---------------------------------------------------------------------------------------------
// Changed files

export type ChangedTarget = { path: string; added: boolean }

/** Edit targets whose bytes in the worktree differ from `base` (or that `base` lacks). Deletions are left out. */
export function changedEditTargets(worktree: string, base: string, targets: readonly string[]): ChangedTarget[] {
  const out: ChangedTarget[] = []
  const seen = new Set<string>()
  for (const spec of targets) {
    const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
    if (!parsed.ok || seen.has(parsed.filePath)) continue
    seen.add(parsed.filePath)
    const abs = join(worktree, ...parsed.filePath.split('/'))
    if (!existsSync(abs)) continue
    const before = git(worktree, ['cat-file', 'blob', `${base}:${parsed.filePath}`])
    if (before.status !== 0) {
      out.push({ path: parsed.filePath, added: true })
      continue
    }
    if (!before.stdout.equals(readFileSync(abs))) out.push({ path: parsed.filePath, added: false })
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function testFilesOf(changed: readonly ChangedTarget[]): string[] {
  return changed.filter(item => isTestFilePath(item.path)).map(item => item.path)
}

// ---------------------------------------------------------------------------------------------
// Red-on-base

export type RedCheckVerdict = 'RED' | 'PASSED_ON_BASE' | 'INCONCLUSIVE'

export type RedCheckResult = {
  /** RED, PASSED_ON_BASE or INCONCLUSIVE (see redCheckVerdict). */
  verdict: RedCheckVerdict
  /** verify_cmd's exit on the base with only the test files overlaid (null: it never ran). */
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  durationMs: number
  /** The test passed without the production fix. */
  passedOnBase: boolean
  logPath: string
  overlaid: string[]
  /** `_redcheck-<worker_id>` was removed afterwards. */
  cleanedUp: boolean
  /** v0.1.17: with restoreFromBase, verify's exit on that base before the overlay (must be 0 for a RED to count). */
  controlExitCode?: number | null
  /** E10.9 (#32): the red was only quarantined flaky tests (none overlaid), so the verdict is INCONCLUSIVE. */
  quarantinedRed?: string[]
  /** E10.6 (#29): how many times the check ran (2: an INCONCLUSIVE first try was retried). */
  attempts?: number
  /** E10.6 (#29): each attempt's log (`logPath` is the last one's) and duration (`durationMs` is the last one's). */
  attemptLogs?: string[]
  attemptsMs?: number[]
  /** E10.6 (#29): the run was ended by a signal (a kill under load, not a timeout). */
  killed?: boolean
  /** E10.6 (#29): the control run (restoreFromBase) timed out or was killed, rather than exiting non-zero. */
  controlInterrupted?: boolean
}

const stemOf = (path: string): string => (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '')

/**
 * E10.9 (#32): the failing tests a red-on-base log names when every one of them is a quarantined
 * flaky test of the base and none is an overlaid file; undefined otherwise (no names read, or one
 * the quarantine does not explain). Such a red is the flake, not the task's tests.
 */
export function quarantinedOnlyRed(output: string, root: string, overlaid: readonly string[], quarantined: ReadonlySet<string>): string[] | undefined {
  if (quarantined.size === 0) return undefined
  const prefix = `${root.replace(/\/+$/, '')}/`
  const names = failingTestsOf(output).map(name => (name.startsWith(prefix) ? name.slice(prefix.length) : name))
  if (names.length === 0) return undefined
  const overlaidName = (name: string): boolean => overlaid.some(file => file === name || stemOf(file) === stemOf(name))
  return names.every(name => quarantined.has(name) && !overlaidName(name)) ? names : undefined
}

/** Exit codes a shell gives when the command itself could not run (126 not executable, 127 not found or spawn error). */
const CANNOT_RUN_EXITS: ReadonlySet<number> = new Set([126, 127])

/**
 * Fail-closed reading of a red-on-base run. RED only for a run that completed and failed: a
 * non-zero exit, no timeout, no abort, no signal, and not a shell "could not run" code. Exit 0 is
 * PASSED_ON_BASE; anything else (a timeout, a spawn error, a missing binary, a kill) proves nothing
 * and is INCONCLUSIVE, which blocks the task like a pass on base would.
 */
export function redCheckVerdict(run: Pick<DeterministicRunResult, 'exitCode' | 'timedOut' | 'aborted' | 'signal'>): RedCheckVerdict {
  if (run.timedOut || run.aborted || run.signal !== null) return 'INCONCLUSIVE'
  if (run.exitCode === 0) return 'PASSED_ON_BASE'
  return CANNOT_RUN_EXITS.has(run.exitCode) || run.exitCode < 0 ? 'INCONCLUSIVE' : 'RED'
}

/**
 * E10.6 (#29): an INCONCLUSIVE red check that may say something on a second try is run once more: a
 * red only quarantined flaky tests explain, a run or a control run that timed out or was killed
 * (load). Final, as a second run would repeat them: a stop (abort), a command that could not run at
 * all (126, 127, a spawn error), and a control that completed and failed (a test-only task's
 * verify_cmd runs tests absent before the fix: see redCheckFailure in gates/red-on-base.ts). This is the red-on-base
 * gate's own retry; the plan-time verify probe (#32) keeps its separate red re-runs.
 */
export function redCheckRetryable(result: Pick<RedCheckResult, 'verdict' | 'aborted' | 'timedOut' | 'killed' | 'quarantinedRed' | 'controlExitCode' | 'controlInterrupted'>): boolean {
  if (result.verdict !== 'INCONCLUSIVE' || result.aborted) return false
  if (result.quarantinedRed !== undefined) return true
  const controlFailed = result.controlExitCode !== undefined && (result.controlExitCode !== 0 || result.controlInterrupted === true)
  if (controlFailed) return result.controlInterrupted === true
  return result.timedOut || result.killed === true
}

/** The log of attempt `n` (the first keeps `logPath`; a retry's sits beside it, so both stay). */
export const redCheckAttemptLog = (logPath: string, n: number): string => (n <= 1 ? logPath : /\.log$/.test(logPath) ? logPath.replace(/\.log$/, `-attempt${n}.log`) : `${logPath}-attempt${n}`)

/** A red check is run at most this many times (the first try plus one retry of an INCONCLUSIVE one). */
export const REDCHECK_MAX_ATTEMPTS = 2

/**
 * Runs `verifyCmd` on `.swarm/wt/_redcheck-<workerId>` (detached at `base`) with ONLY `testFiles`
 * copied in from the worker's worktree. The checkout is removed in `finally`, whatever happened.
 * E10.6 (#29): a retryable INCONCLUSIVE result (redCheckRetryable) is retried once, in a fresh
 * checkout; the second verdict is final (`attempts` says how many ran).
 */
export async function runRedOnBaseCheck(input: RedCheckInput): Promise<RedCheckResult> {
  let result = await runRedOnBaseCheckOnce(input)
  const attemptLogs = [result.logPath]
  const attemptsMs = [result.durationMs]
  while (attemptLogs.length < REDCHECK_MAX_ATTEMPTS && redCheckRetryable(result) && input.signal?.aborted !== true) {
    result = await runRedOnBaseCheckOnce({ ...input, logPath: redCheckAttemptLog(input.logPath, attemptLogs.length + 1) })
    attemptLogs.push(result.logPath)
    attemptsMs.push(result.durationMs)
  }
  return { ...result, attempts: attemptLogs.length, attemptLogs, attemptsMs }
}

export type RedCheckInput = {
  repoRoot: string
  workerId: string
  base: string
  worktree: string
  testFiles: readonly string[]
  verifyCmd: string
  logPath: string
  verifyTimeoutMs?: number
  /** v0.1.17: this run's timeout (a slow suite's, sized to its baseline); default REDCHECK_TIMEOUT_MS. */
  timeoutMs?: number
  /**
   * v0.1.17 live run 23: files put back to `commit` before the tests are overlaid (a file absent there
   * is removed): a test-only task after another task's fix is checked against the base before that fix.
   * verify then runs twice: without the overlay (the control, which must pass) and with it. A failing
   * control is INCONCLUSIVE: the red would not be this task's tests'.
   */
  restoreFromBase?: { commit: string; files: readonly string[] }
  signal?: AbortSignal
  onZeroTokenStep?: () => Promise<void> | void
  /** E10.9 (#32): the base's flaky test ids (the verify probe's quarantine): a red only they explain is INCONCLUSIVE. */
  quarantined?: ReadonlySet<string>
}

async function runRedOnBaseCheckOnce(input: RedCheckInput): Promise<RedCheckResult> {
  const path = redCheckWorktreePath(input.repoRoot, input.workerId)
  let run: DeterministicRunResult | undefined
  let control: DeterministicRunResult | undefined
  let cleanedUp = false
  try {
    await createRedCheckWorktreeAsync(input.repoRoot, input.workerId, input.base)
    for (const file of input.restoreFromBase?.files ?? []) {
      const to = join(path, ...file.split('/'))
      const shown = git(path, ['show', `${input.restoreFromBase?.commit}:${file}`])
      if (shown.status === 0) {
        mkdirSync(dirname(to), { recursive: true })
        writeFileSync(to, shown.stdout)
      } else if (existsSync(to)) {
        rmSync(to)
      }
    }
    if (input.restoreFromBase !== undefined) {
      control = await runDeterministicCommand({
        cmd: input.verifyCmd,
        cwd: path,
        logPath: input.logPath.replace(/\.log$/, '-control.log'),
        timeoutMs: Math.min(input.verifyTimeoutMs ?? REDCHECK_TIMEOUT_MS, input.timeoutMs ?? REDCHECK_TIMEOUT_MS),
        env: GATE_ENV(),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...toolchainEnv(path, input.repoRoot),
        ...(input.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: input.onZeroTokenStep }),
      })
    }
    for (const file of input.testFiles) {
      const from = join(input.worktree, ...file.split('/'))
      const to = join(path, ...file.split('/'))
      mkdirSync(dirname(to), { recursive: true })
      writeFileSync(to, readFileSync(from))
    }
    run = await runDeterministicCommand({
      cmd: input.verifyCmd,
      cwd: path,
      logPath: input.logPath,
      timeoutMs: Math.min(input.verifyTimeoutMs ?? REDCHECK_TIMEOUT_MS, input.timeoutMs ?? REDCHECK_TIMEOUT_MS),
      env: GATE_ENV(),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...toolchainEnv(path, input.repoRoot),
      ...(input.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: input.onZeroTokenStep }),
    })
  } finally {
    // Also when createRedCheckWorktreeAsync threw after `git worktree add`: removal is a no-op otherwise.
    await removeRedCheckWorktreeAsync(input.repoRoot, input.workerId)
    cleanedUp = !existsSync(path)
  }
  // #140: a run that wrote into a linked dependency dir proves nothing red: refused, never RED.
  if (control !== undefined) refuseDependencyWrite(control)
  refuseDependencyWrite(run)
  const verdict = control !== undefined && redCheckVerdict(run) === 'RED' && (control.exitCode !== 0 || control.timedOut || control.aborted) ? 'INCONCLUSIVE' : redCheckVerdict(run)
  let quarantinedRed: string[] | undefined
  if (verdict === 'RED' && input.quarantined !== undefined && input.quarantined.size > 0) {
    let output = run.excerpt
    try {
      output = readFileSync(input.logPath, 'utf8').slice(0, 512 * 1024)
    } catch {
      // The excerpt stands in.
    }
    quarantinedRed = quarantinedOnlyRed(output, path, input.testFiles, input.quarantined)
  }
  return {
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    aborted: run.aborted,
    durationMs: run.durationMs,
    passedOnBase: run.exitCode === 0 && !run.timedOut && !run.aborted,
    verdict: quarantinedRed === undefined ? verdict : 'INCONCLUSIVE',
    ...(quarantinedRed === undefined ? {} : { quarantinedRed }),
    logPath: input.logPath,
    overlaid: [...input.testFiles],
    cleanedUp,
    ...(control === undefined ? {} : { controlExitCode: control.exitCode }),
    ...(control !== undefined && (control.timedOut || control.signal !== null) ? { controlInterrupted: true } : {}),
    ...(run.signal === null ? {} : { killed: true }),
  }
}

// ---------------------------------------------------------------------------------------------
// Mutation sites

/**
 * The gate runs' environment: no bytecode cache is read or written. CPython trusts a `.pyc` whose
 * source has the same whole-second mtime and size, so a mutant written within a second of the
 * baseline run (or of a same-length mutant) would otherwise run stale bytecode. A fresh, never
 * created PYTHONPYCACHEPREFIX hides every existing `__pycache__`; PYTHONDONTWRITEBYTECODE keeps it empty.
 */
const GATE_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPYCACHEPREFIX: join(tmpdir(), `cswarm-nopyc-${randomBytes(8).toString('hex')}`) })

export type MutationSite = {
  file: string
  line: number
  /** Index of `from` in the line's text. */
  col: number
  from: string
  to: string
  operator: MutationOperator
  /** The line as the diff showed it: a mutant is applied only when the file still holds it. */
  lineText: string
}

const extOf = (file: string): string => {
  const base = file.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}

const HASH_COMMENT_LANGS = new Set(['py', 'php', 'rb', 'sh', 'bash', 'pl', 'r', 'yaml', 'yml', 'toml'])
const LOOSE_EQUALITY_LANGS = new Set(['go', 'php', 'py'])
const STRICT_EQUALITY_LANGS = new Set(['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'php'])

/**
 * The line with string-literal contents and trailing comments blanked (same length, so indices
 * still point into the original). Undefined for a line that is all comment.
 */
export function maskCode(text: string, lang: string): string | undefined {
  const out = text.split('')
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (quote !== null) {
      if (ch === '\\') {
        out[i] = ' '
        if (i + 1 < text.length) out[i + 1] = ' '
        i++
        continue
      }
      if (ch === quote) quote = null
      else out[i] = ' '
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    const rest = text.slice(i)
    if (rest.startsWith('//') || rest.startsWith('/*') || (HASH_COMMENT_LANGS.has(lang) && ch === '#')) {
      for (let j = i; j < text.length; j++) out[j] = ' '
      break
    }
  }
  const masked = out.join('')
  return masked.trim() === '' ? undefined : masked
}

/** Lines that never get a mutant: comments, logging, imports and type-only declarations. */
const SKIP_LINE: readonly RegExp[] = [
  /^\s*(?:\/\/|\/\*|\*|#|--|<!--)/,
  /\b(?:console\.\w+|logger\.\w+|log\.\w+|Log\.\w+|fmt\.(?:Print|Fprint|Sprint)\w*|print\s*\(|println!?\s*\(|printf\s*\(|echo\b|error_log|var_dump|logging\.\w+)/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:type|interface)\s+\w/,
  /^\s*(?:import|from|use|require|package|namespace)\b/,
  /^\s*(?:export\s+)?(?:abstract\s+)?(?:function|func|def)\b[^{]*;\s*$/,
]

type Pattern = { operator: MutationOperator; re: RegExp; flip: (from: string) => string; langs?: ReadonlySet<string> }

const PATTERNS: readonly Pattern[] = [
  { operator: 'equality', re: /===|!==/g, flip: from => (from === '===' ? '!==' : '==='), langs: STRICT_EQUALITY_LANGS },
  { operator: 'equality', re: /(?<![=!<>])(?:==|!=)(?!=)/g, flip: from => (from === '==' ? '!=' : '=='), langs: LOOSE_EQUALITY_LANGS },
  { operator: 'boundary', re: /(?<![<>=!-])>=(?!=)|(?<![<=!])<=(?![=>])/g, flip: from => (from === '>=' ? '>' : '<') },
  { operator: 'boundary', re: /(?<=\s)[<>](?=\s)/g, flip: from => `${from}=` },
  { operator: 'boolean', re: /(?<=\breturn\s+)(?:true|false|True|False)\b/g, flip: from => ({ true: 'false', false: 'true', True: 'False', False: 'True' })[from] as string },
  { operator: 'logical', re: /&&|\|\|/g, flip: from => (from === '&&' ? '||' : '&&') },
]

const MATH_FLIP: Readonly<Record<string, string>> = { floor: 'ceil', ceil: 'floor', min: 'max', max: 'min', round: 'floor', trunc: 'ceil' }
const ARITH_FLIP: Readonly<Record<string, string>> = { '+': '-', '-': '+', '*': '/', '/': '*', '%': '*' }

/**
 * v0.1.16 extra families (stratified mode only): `Math.floor` <-> `Math.ceil` (and min/max), spaced
 * arithmetic (` + ` <-> ` - `, ` * ` <-> ` / `), and negation of a ternary's plain condition
 * (`res.allowed ? 200 : 429` -> `!res.allowed ? 200 : 429`). TypeScript's `a?: T` and `a?.b` are left alone.
 */
const EXTENDED_PATTERNS: readonly Pattern[] = [
  { operator: 'math', re: /\bMath\.(?:floor|ceil|min|max|round|trunc)\b/g, flip: from => `Math.${MATH_FLIP[from.slice(5)] as string}` },
  { operator: 'arithmetic', re: /(?<=\s)[+\-*/%](?=\s)/g, flip: from => ARITH_FLIP[from] as string },
  { operator: 'negation', re: /(?<=(?:[:=(,]|\breturn)\s*)!?[A-Za-z_$][\w$.]*(?=\s*\?(?![.?:]))/g, flip: from => (from.startsWith('!') ? from.slice(1) : `!${from}`) },
  // v0.1.17 live #4151: a boolean literal assigned to a property or variable (`public bool $deleteWhenMissingModels = true;`).
  // A comparison (`==`, `===`, `!=`, `<=`, `>=`) or an array arrow (`=>`) is not an assignment.
  { operator: 'boolean', re: /(?<=(?<![=!<>])=\s*)(?:true|false|True|False)\b/g, flip: from => ({ true: 'false', false: 'true', True: 'False', False: 'True' })[from] as string },
]

/** Source languages the mutator touches. Markdown, YAML, CSS, HTML, JSON and the like never get a mutant. */
export const MUTABLE_CODE_EXTS: ReadonlySet<string> = new Set(['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'py', 'go', 'php', 'rb', 'java', 'kt', 'kts', 'cs', 'rs', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'scala', 'dart'])
const C_COMMENT_LANGS = new Set(['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'go', 'php', 'java', 'kt', 'kts', 'cs', 'rs', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'scala', 'dart'])
const BACKTICK_STRING_LANGS = new Set(['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'go'])
const TEXT_BLOCK_LANGS = new Set(['java', 'kt', 'kts', 'swift', 'scala', 'dart', 'cs'])
/** Quote characters whose ordinary strings may span lines. */
const MULTILINE_QUOTES: Readonly<Record<string, string>> = { php: `'"`, rb: `'"`, rs: '"', dart: '' }

type LexState = { kind: 'line' } | { kind: 'block' } | { kind: 'str'; close: string; multi: boolean; raw: boolean } | null

/**
 * The 1-based lines of a whole source file that start inside, or run into, a multi-line string or
 * block comment (template literals, docstrings, text blocks, Go raw strings, `/* ... *\/`). maskCode
 * sees one line at a time and cannot tell; these lines never get a mutant.
 */
export function opaqueLines(text: string, lang: string): Set<number> {
  const out = new Set<number>()
  const slashes = C_COMMENT_LANGS.has(lang)
  const hash = HASH_COMMENT_LANGS.has(lang)
  const multiQuotes = MULTILINE_QUOTES[lang] ?? ''
  let state: LexState = null
  let line = 1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (ch === '\n') {
      if (state?.kind === 'line' || (state?.kind === 'str' && !state.multi)) state = null
      if (state !== null) out.add(line).add(line + 1)
      line++
      continue
    }
    if (state?.kind === 'line') continue
    if (state?.kind === 'block') {
      if (text.startsWith('*/', i)) {
        state = null
        i++
      }
      continue
    }
    if (state?.kind === 'str') {
      if (ch === '\\' && !state.raw) i++
      else if (text.startsWith(state.close, i)) {
        i += state.close.length - 1
        state = null
      }
      continue
    }
    if (slashes && text.startsWith('//', i)) state = { kind: 'line' }
    else if (slashes && text.startsWith('/*', i)) {
      state = { kind: 'block' }
      i++
    } else if (hash && ch === '#') state = { kind: 'line' }
    else if ((lang === 'py' && (text.startsWith('"""', i) || text.startsWith("'''", i))) || (TEXT_BLOCK_LANGS.has(lang) && text.startsWith('"""', i))) {
      state = { kind: 'str', close: text.slice(i, i + 3), multi: true, raw: false }
      i += 2
    } else if (ch === '`' && BACKTICK_STRING_LANGS.has(lang)) state = { kind: 'str', close: '`', multi: true, raw: lang === 'go' }
    else if (ch === '"' || ch === "'") state = { kind: 'str', close: ch, multi: multiQuotes.includes(ch), raw: false }
  }
  return out
}

/** opaqueLines for each file as it is in `worktree` now (a file that cannot be read is all opaque). */
export function opaqueLinesOf(worktree: string, files: readonly string[]): Map<string, ReadonlySet<number> | 'all'> {
  const out = new Map<string, ReadonlySet<number> | 'all'>()
  for (const file of new Set(files)) {
    try {
      out.set(file, opaqueLines(readFileSync(join(worktree, ...file.split('/')), 'utf8'), extOf(file)))
    } catch {
      out.set(file, 'all')
    }
  }
  return out
}

/**
 * Every single-token mutation site in the added lines: code files only (MUTABLE_CODE_EXTS), never a
 * line `opaque` marks (inside a multi-line string or comment), and only the code part of each line.
 */
export function findMutationSites(lines: readonly AddedLine[], opaque: ReadonlyMap<string, ReadonlySet<number> | 'all'> = new Map(), options: { extended?: boolean } = {}): MutationSite[] {
  const patterns = options.extended === true ? [...PATTERNS, ...EXTENDED_PATTERNS] : PATTERNS
  const sites: MutationSite[] = []
  for (const line of lines) {
    if (SKIP_LINE.some(pattern => pattern.test(line.text))) continue
    const lang = extOf(line.file)
    if (!MUTABLE_CODE_EXTS.has(lang)) continue
    const hidden = opaque.get(line.file)
    if (hidden === 'all' || hidden?.has(line.line) === true) continue
    const masked = maskCode(line.text, lang)
    if (masked === undefined) continue
    const taken = new Set<number>()
    for (const pattern of patterns) {
      if (pattern.langs !== undefined && !pattern.langs.has(lang)) continue
      for (const hit of masked.matchAll(pattern.re)) {
        const col = hit.index ?? 0
        if (taken.has(col)) continue
        taken.add(col)
        sites.push({ file: line.file, line: line.line, col, from: hit[0], to: pattern.flip(hit[0]), operator: pattern.operator, lineText: line.text })
      }
    }
  }
  return sites.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.col - b.col))
}

/** Up to `max` sites, one operator family at a time (equality, boundary, boolean, logical), in file order. */
export function selectMutants(sites: readonly MutationSite[], max = MUTATION_MAX_MUTANTS): MutationSite[] {
  const queues = MUTATION_OPERATOR_ORDER.map(operator => sites.filter(site => site.operator === operator))
  const out: MutationSite[] = []
  for (let round = 0; out.length < max && queues.some(queue => queue.length > round); round++) {
    for (const queue of queues) {
      const site = queue[round]
      if (site !== undefined && out.length < max) out.push(site)
    }
  }
  return out
}

/**
 * v0.1.16 stratified selection, at most `max` sites: first one site per changed file, then one per
 * distinct changed hunk (a run of consecutive added lines), then one per distinct changed line, then
 * the rest, each round in STRATIFIED_OPERATOR_PRIORITY order (boundary flips first) and round-robin
 * over files. `hunkStarts` maps a file to the first line of each of its hunks (from the added lines).
 */
export function selectStratifiedMutants(sites: readonly MutationSite[], lines: readonly AddedLine[] = [], max = STRATIFIED_MAX_MUTANTS): MutationSite[] {
  const rank = (site: MutationSite): number => STRATIFIED_OPERATOR_PRIORITY.indexOf(site.operator)
  const hunkOf = hunkIndexer(lines)
  const ordered = [...sites].sort((a, b) => rank(a) - rank(b) || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.col - b.col))
  const out: MutationSite[] = []
  const taken = new Set<MutationSite>()
  const round = (keyOf: (site: MutationSite) => string): void => {
    const seen = new Set(out.map(keyOf))
    const byFile = new Map<string, MutationSite[]>()
    for (const site of ordered) {
      if (taken.has(site) || seen.has(keyOf(site))) continue
      seen.add(keyOf(site))
      byFile.set(site.file, [...(byFile.get(site.file) ?? []), site])
    }
    const queues = [...byFile.values()]
    for (let i = 0; out.length < max && queues.some(queue => queue.length > i); i++) {
      for (const queue of queues) {
        const site = queue[i]
        if (site === undefined || out.length >= max) continue
        out.push(site)
        taken.add(site)
      }
    }
  }
  round(site => site.file)
  round(site => `${site.file}#${hunkOf(site)}`)
  round(site => `${site.file}:${site.line}`)
  round(site => `${site.file}:${site.line}:${site.col}`)
  return out
}

/** A site's hunk: the index of the run of consecutive added lines of its file that holds its line. */
function hunkIndexer(lines: readonly AddedLine[]): (site: MutationSite) => number {
  const starts = new Map<string, number[]>()
  const byFile = new Map<string, number[]>()
  for (const line of lines) byFile.set(line.file, [...(byFile.get(line.file) ?? []), line.line])
  for (const [file, numbers] of byFile) {
    const sorted = [...new Set(numbers)].sort((a, b) => a - b)
    starts.set(file, sorted.filter((n, i) => i === 0 || sorted[i - 1] !== n - 1))
  }
  return site => {
    const list = starts.get(site.file)
    if (list === undefined) return site.line
    let index = 0
    list.forEach((start, i) => {
      if (start <= site.line) index = i
    })
    return index
  }
}

export function mutantTimeoutMs(verifyDurationMs: number): number {
  return Math.min(MUTANT_TIMEOUT_MAX_MS, Math.max(MUTANT_TIMEOUT_MIN_MS, verifyDurationMs * 3 + 1_000))
}

// ---------------------------------------------------------------------------------------------
// Running mutants

/**
 * Writes the one-token mutant of `site` into `<worktree>/<file>`, runs `fn`, then restores the
 * exact original bytes and checks their SHA-256 against the snapshot taken before mutating.
 * Undefined (nothing written) when the file no longer holds the line the diff showed.
 */
export type MutantIo = { read: (path: string) => Buffer; write: (path: string, data: string | Uint8Array) => void }
const FS_IO: MutantIo = { read: path => readFileSync(path), write: (path, data) => writeFileSync(path, data) }

export async function withMutant<T>(worktree: string, site: MutationSite, fn: () => Promise<T>, io: MutantIo = FS_IO): Promise<T | undefined> {
  const abs = join(worktree, ...site.file.split('/'))
  const original = io.read(abs)
  const before = sha256Hex(original)
  const lines = original.toString('utf8').split('\n')
  const index = site.line - 1
  if (lines[index] !== site.lineText || lines[index].slice(site.col, site.col + site.from.length) !== site.from) return undefined
  lines[index] = `${site.lineText.slice(0, site.col)}${site.to}${site.lineText.slice(site.col + site.from.length)}`
  io.write(abs, lines.join('\n'))
  try {
    return await fn()
  } finally {
    io.write(abs, original)
    const after = sha256Hex(io.read(abs))
    if (after !== before) throw new CswarmError('MUTATION_RESTORE_FAILED', `${site.file} did not get its original bytes back after a mutant (sha256 ${after} != ${before})`)
  }
}

export type MutantRecord = { site: string; operator: MutationOperator; exitCode: number; timedOut: boolean; killed: boolean; durationMs: number }

export type MutationReport = {
  candidates: number
  tested: number
  killed: number
  timedOut: number
  survivors: string[]
  mutants: MutantRecord[]
  /** Stopped at the first killed mutant. */
  earlyExit: boolean
  /** The wall budget ran out before every selected mutant ran. */
  budgetExhausted: boolean
  /** >= 2 mutants completed (no timeout) and none was killed. */
  weak: boolean
  /** Edit targets a mutant run changed (beyond the mutated token), put back to their verified bytes. */
  restored: string[]
}

export const siteLabel = (site: MutationSite): string => `${site.file}:${site.line} ${site.from}->${site.to}`

/**
 * Tests the selected mutants one at a time. With fewer than 2 candidate sites the result is
 * informational only (never weak). `now` is injectable for specs.
 */
export async function runMicroMutation(input: {
  repoRoot: string
  worktree: string
  sites: readonly MutationSite[]
  verifyCmd: string
  baselineMs: number
  logPathOf: (n: number) => string
  signal?: AbortSignal
  now?: () => number
  onZeroTokenStep?: () => Promise<void> | void
  /** Files snapshotted before the first mutant and put back byte for byte after the last (the edit targets). */
  restoreTargets?: readonly string[]
  /** Mutants to try (default MUTATION_MAX_MUTANTS). */
  maxMutants?: number
  /** Wall budget of all mutants together (default MUTATION_TOTAL_BUDGET_MS). */
  budgetMs?: number
  /** v0.1.17: each mutant's timeout (default mutantTimeoutMs(baselineMs), at most MUTANT_TIMEOUT_MAX_MS). */
  mutantTimeoutMs?: number
  /** A completed non-zero run counts as a kill only if this accepts its log (default: any). */
  isKill?: (logPath: string) => boolean
  /** v0.1.16: run exactly these sites (already selected) and never stop at the first kill. */
  stratified?: boolean
  /** v0.2 #27: run in a throwaway copy of `worktree` (which is then only read), never in it. */
  checkout?: ProofCheckout
}): Promise<MutationReport> {
  if (input.checkout !== undefined) return runMutantsInCheckout(input, input.checkout)
  const snapshot = snapshotFiles(input.worktree, input.restoreTargets ?? [])
  const report: MutationReport = { candidates: input.sites.length, tested: 0, killed: 0, timedOut: 0, survivors: [], mutants: [], earlyExit: false, budgetExhausted: false, weak: false, restored: [] }
  try {
    await mutate(input, report)
  } finally {
    report.restored = restoreFiles(input.worktree, snapshot)
  }
  report.weak = input.sites.length >= 2 && report.tested - report.timedOut >= 2 && report.killed === 0
  return report
}

type MutateInput = Parameters<typeof runMicroMutation>[0]

async function mutate(input: MutateInput, report: MutationReport): Promise<void> {
  const now = input.now ?? (() => Date.now())
  const chosen = input.stratified === true ? input.sites.slice(0, input.maxMutants ?? STRATIFIED_MAX_MUTANTS) : selectMutants(input.sites, input.maxMutants ?? MUTATION_MAX_MUTANTS)
  const budget = input.budgetMs ?? MUTATION_TOTAL_BUDGET_MS
  const started = now()
  // #201: time a run spent waiting on the run gate (behind a sibling's calibration) is no mutant's time.
  let gateWaitMs = 0
  const perMutant = input.mutantTimeoutMs ?? mutantTimeoutMs(input.baselineMs)
  for (const [n, site] of chosen.entries()) {
    if (input.signal?.aborted === true) break
    const remaining = budget - (now() - started - gateWaitMs)
    if (remaining < MUTANT_TIMEOUT_MIN_MS) {
      report.budgetExhausted = true
      break
    }
    const run = await withMutant(input.worktree, site, () =>
      runDeterministicCommand({
        cmd: input.verifyCmd,
        cwd: input.worktree,
        logPath: input.logPathOf(n + 1),
        timeoutMs: Math.min(perMutant, remaining),
        env: GATE_ENV(),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...toolchainEnv(input.worktree, input.repoRoot),
        ...(input.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: input.onZeroTokenStep }),
      }),
    )
    if (run === undefined) continue
    gateWaitMs += run.gateWaitMs ?? 0
    // #140: a mutant run that wrote into a linked dependency dir is refused, never counted as a kill.
    refuseDependencyWrite(run)
    if (run.aborted) break
    report.tested += 1
    // A timeout is never a kill here (verify-ledger counts one only beside a real assertion kill): a verify command's exit code cannot tell an assertion from a crash.
    const killed = run.exitCode !== 0 && !run.timedOut && (input.isKill?.(input.logPathOf(n + 1)) ?? true)
    report.mutants.push({ site: siteLabel(site), operator: site.operator, exitCode: run.exitCode, timedOut: run.timedOut, killed, durationMs: run.durationMs })
    if (run.timedOut) {
      report.timedOut += 1
      continue
    }
    if (killed) {
      report.killed += 1
      if (input.stratified === true) continue
      report.earlyExit = n + 1 < chosen.length
      break
    }
    report.survivors.push(siteLabel(site))
  }
}

// ---------------------------------------------------------------------------------------------
// Throwaway proof checkouts (v0.2 E10.4, #27)

export type ProofCheckout = {
  /** Names the checkout `_redcheck-<id>-<random hex>` (other characters become `_`). */
  id: string
  /** More paths to copy in from the source (assigned edit targets, even when ignored). */
  editTargets?: readonly string[]
}

/** The safe checkout id for `id`: a worker-id-shaped prefix plus a random suffix, so two checks never share a checkout. */
export function proofCheckoutId(id: string): string {
  const prefix = id.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 48) || 'proof'
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

/** Paths of `git status --porcelain=v1 -z` output (a rename's source path included). */
function porcelainPaths(out: string): string[] {
  const entries = out.split('\0').filter(entry => entry !== '')
  const paths: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as string
    paths.push(entry.slice(3))
    if (entry[0] === 'R' || entry[0] === 'C') {
      const from = entries[i + 1]
      if (from !== undefined) paths.push(from)
      i++
    }
  }
  return paths
}

/** Removes whatever is at `path` (file, link or directory tree); nothing there, or a parent that is a file, is fine. */
function removePath(path: string): void {
  try {
    lstatSync(path)
  } catch {
    return
  }
  rmSync(path, { recursive: true, force: true })
}

/**
 * Puts `<from>/<file>` at `<to>/<file>` byte for byte (mode and symlinks kept); absent in `from` means
 * deleted in `to`. A path whose type changed (a directory that became a file or the reverse) is
 * replaced whole. A copy that still fails is REDCHECK_WORKTREE_FAILED, never a raw fs error.
 */
function copyPath(from: string, to: string, file: string): void {
  const src = join(from, ...file.split('/'))
  const dst = join(to, ...file.split('/'))
  let kind: 'file' | 'link' | 'dir' | 'none'
  try {
    const stat = lstatSync(src)
    kind = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file'
  } catch {
    kind = 'none'
  }
  try {
    if (kind === 'dir') {
      // A nested repository or submodule, or a file that became a directory: its contents are never
      // copied through (listed files inside it are copied one by one), but a file there must go.
      let dstIsDir = false
      try {
        dstIsDir = lstatSync(dst).isDirectory()
      } catch {
        dstIsDir = false
      }
      if (!dstIsDir) {
        removePath(dst)
        mkdirSync(dst, { recursive: true })
      }
      return
    }
    removePath(dst)
    if (kind === 'none') return
    mkdirSync(dirname(dst), { recursive: true })
    if (kind === 'link') symlinkSync(readlinkSync(src), dst)
    else {
      copyFileSync(src, dst)
      chmodSync(dst, statSync(src).mode & 0o7777)
    }
  } catch (error) {
    throw new CswarmError('REDCHECK_WORKTREE_FAILED', `could not copy ${file} into the throwaway checkout ${to}: ${messageOf(error)}`)
  }
}

/** Paths of `git ls-files -v -z` output marked skip-worktree (S, s) or assume-unchanged (lower case). */
function hiddenChangePaths(out: string): string[] {
  return out
    .split('\0')
    .filter(entry => entry.length > 2 && (/^[Ss] /.test(entry) || /^[a-z] /.test(entry)))
    .map(entry => entry.slice(2))
}

/**
 * Runs `fn` in a throwaway detached checkout (`.swarm/wt/_redcheck-<id>`, created and removed by the
 * git activity) of `worktree`'s HEAD with every changed, deleted, untracked, skip-worktree and
 * assume-unchanged path and every `editTargets` path copied in from `worktree`, which is only read. Each of `files` must then hold the
 * same bytes as in `worktree`, or the check refuses to run (PROOF_CHECKOUT_DIVERGED): a mutant of a
 * line the checkout lacks would be skipped, never tested. The checkout is removed in `finally`.
 */
export async function withProofCheckout<T>(
  input: { repoRoot: string; worktree: string; id: string; files: readonly string[]; editTargets?: readonly string[] },
  fn: (path: string) => Promise<T>,
): Promise<T> {
  const gitRead = async (args: string[], what: string): Promise<string> => {
    const run = await gitActivity({ cwd: input.worktree, args: ['--no-optional-locks', ...args] })
    if (run.status !== 0) throw new CswarmError('REDCHECK_WORKTREE_FAILED', `${what} failed in ${input.worktree}: ${run.stderr.trim()}`)
    return run.stdout
  }
  const NOT_SWARM = ['--', ':(top)', ':(top,exclude).swarm']
  const head = (await gitRead(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 'resolving HEAD')).trim()
  const status = await gitRead(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', ...NOT_SWARM], 'git status')
  // A skip-worktree or assume-unchanged file's edits are invisible to git status: copied as well.
  const hidden = hiddenChangePaths(await gitRead(['ls-files', '-v', '-z', ...NOT_SWARM], 'git ls-files -v'))
  // Files staged as new: listed by `git ls-files` in the source, so in the copy's index too.
  const stagedNew = (await gitRead(['diff', '--cached', '--name-only', '-z', '--diff-filter=A', '--no-renames', 'HEAD', ...NOT_SWARM], 'git diff --cached')).split('\0').filter(Boolean)
  const keep = (spec: string): string | undefined => {
    const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
    return parsed.ok && parsed.filePath !== '.swarm' && !parsed.filePath.startsWith('.swarm/') ? parsed.filePath : undefined
  }
  const paths = new Set<string>()
  for (const spec of [...porcelainPaths(status), ...hidden, ...(input.editTargets ?? []), ...input.files]) {
    const file = keep(spec)
    if (file !== undefined) paths.add(file)
  }
  const id = proofCheckoutId(input.id)
  const path = redCheckWorktreePath(input.repoRoot, id)
  try {
    await createRedCheckWorktreeAsync(input.repoRoot, id, head)
    for (const file of [...paths].sort()) copyPath(input.worktree, path, file)
    const intent = stagedNew.map(keep).filter((file): file is string => file !== undefined && existsSync(join(path, ...file.split('/'))))
    if (intent.length > 0) {
      const added = await gitActivity({ cwd: path, args: ['add', '--intent-to-add', '--', ...intent] })
      if (added.status !== 0) throw new CswarmError('REDCHECK_WORKTREE_FAILED', `git add --intent-to-add failed in the throwaway checkout ${path}: ${added.stderr.trim()}`)
    }
    for (const file of new Set(input.files)) {
      const read = (root: string): Buffer | null => {
        try {
          return readFileSync(join(root, ...file.split('/')))
        } catch {
          return null
        }
      }
      const want = read(input.worktree)
      const got = read(path)
      if (want === null || got === null || !want.equals(got)) throw new CswarmError('PROOF_CHECKOUT_DIVERGED', `${file} in the throwaway checkout does not hold the bytes of ${input.worktree}`)
    }
    return await fn(path)
  } finally {
    await removeRedCheckWorktreeAsync(input.repoRoot, id)
  }
}

/**
 * runMicroMutation in a throwaway checkout of `input.worktree`. verify first runs there unmutated
 * (the control, outside the mutant budget): a checkout that does not pass as the source did would
 * count every mutant as killed, so a failing control refuses the check (PROOF_CHECKOUT_DIVERGED).
 */
async function runMutantsInCheckout(input: MutateInput, checkout: ProofCheckout): Promise<MutationReport> {
  const { checkout: _isolated, ...rest } = input
  const files = [...new Set(input.sites.map(site => site.file))]
  return withProofCheckout({ repoRoot: input.repoRoot, worktree: input.worktree, id: checkout.id, files, editTargets: [...(checkout.editTargets ?? []), ...(input.restoreTargets ?? [])] }, async path => {
    if (input.sites.length > 0) {
      const logPath = input.logPathOf(0)
      const control = await runDeterministicCommand({
        cmd: input.verifyCmd,
        cwd: path,
        logPath,
        timeoutMs: Math.max(redCheckTimeoutMs(input.baselineMs), input.mutantTimeoutMs ?? mutantTimeoutMs(input.baselineMs)),
        env: GATE_ENV(),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...toolchainEnv(path, input.repoRoot),
        ...(input.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: input.onZeroTokenStep }),
      })
      refuseDependencyWrite(control)
      if (control.aborted) return { candidates: input.sites.length, tested: 0, killed: 0, timedOut: 0, survivors: [], mutants: [], earlyExit: false, budgetExhausted: false, weak: false, restored: [] }
      if (control.timedOut) {
        throw new CswarmError('PROOF_CONTROL_TIMEOUT', `\`${input.verifyCmd}\` timed out unmutated in the throwaway checkout of ${input.worktree}, so its mutants were not run (log ${logPath})`)
      }
      if (control.exitCode !== 0 || control.signal !== null) {
        throw new CswarmError('PROOF_CHECKOUT_DIVERGED', `\`${input.verifyCmd}\` exited ${control.exitCode}${control.signal === null ? '' : ` (${control.signal})`} unmutated in the throwaway checkout of ${input.worktree}: it depends on something the copy lacks (an ignored file, git state), so no mutant there proves anything (log ${logPath})`)
      }
    }
    return runMicroMutation({ ...rest, worktree: path })
  })
}

/** Each file's bytes now (null: absent), keyed by its repo path. */
export function snapshotFiles(root: string, files: readonly string[]): Map<string, Buffer | null> {
  const out = new Map<string, Buffer | null>()
  for (const file of new Set(files)) {
    try {
      out.set(file, readFileSync(join(root, ...file.split('/'))))
    } catch {
      out.set(file, null)
    }
  }
  return out
}

/** Puts every snapshotted file back (an absent one is deleted again); returns the paths that had changed. */
export function restoreFiles(root: string, snapshot: ReadonlyMap<string, Buffer | null>): string[] {
  const changed: string[] = []
  for (const [file, bytes] of snapshot) {
    const abs = join(root, ...file.split('/'))
    let now: Buffer | null = null
    try {
      now = readFileSync(abs)
    } catch {
      now = null
    }
    if (bytes === null ? now === null : now !== null && now.equals(bytes)) continue
    changed.push(file)
    if (bytes === null) rmSync(abs, { force: true })
    else {
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, bytes)
    }
  }
  return changed.sort()
}

// ---------------------------------------------------------------------------------------------
// Property-vs-mutant sensitivity (v0.1.14)
//
// An exhaustive property receipt is a claim about the production files it bound to. Before it
// counts, up to PROPERTY_MUTANT_MAX single-site mutants of those files are run against the same
// command under a PROPERTY_MUTANT_BUDGET_MS wall budget, stopping at the first kill. Sites come
// from the changed lines of those files when there are enough, else from the whole files. A kill
// counts only when the same model's own receipt turns ok:false (another test in the command
// failing proves nothing about the model). No kill means the receipt stays unconfirmed (bounded,
// not exhaustive); on changed-line sites with a completed survivor and budget left it is
// insensitive: PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS. Every file gets its exact bytes back.

export const PROPERTY_MUTANT_MAX = 2
export const PROPERTY_MUTANT_BUDGET_MS = 6_000
/** A receipt's target files need at least this many mutable sites before the cross-check runs. */
export const PROPERTY_MIN_SITES = 2

/** Every mutation site of whole source files as they are in `root` now (unreadable files give none). */
export function wholeFileSites(root: string, files: readonly string[]): MutationSite[] {
  const lines: AddedLine[] = []
  const sources = [...new Set(files)].filter(file => !isTestFilePath(file))
  for (const file of sources) {
    let text: string
    try {
      text = readFileSync(join(root, ...file.split('/')), 'utf8')
    } catch {
      continue
    }
    text.split('\n').forEach((line, index) => lines.push({ file, line: index + 1, text: line }))
  }
  return findMutationSites(lines, opaqueLinesOf(root, sources))
}

export type PropertySensitivity = MutationReport & {
  sites: number
  ran: boolean
  /** Sites were the changed lines of the bound files (a survivor there is conclusive). */
  scoped: boolean
  /** A mutant made one of `models` report ok:false. */
  confirmed: boolean
  insensitive: boolean
}

/** Did this mutant run's log hold a failing receipt of one of `models`? */
export function modelFailedIn(logPath: string, models: readonly string[]): boolean {
  let text: string
  try {
    text = readFileSync(logPath, 'utf8')
  } catch {
    return false
  }
  return parsePropertyReceipts(text).some(receipt => !receipt.ok && models.includes(receipt.model))
}

/**
 * The cross-check of an exhaustive receipt of `models` over `files` in `worktree` (`cmd` is the
 * command that emitted it). `changedSites` are the sites on the files' changed lines; with fewer
 * than PROPERTY_MIN_SITES of them the whole files are used, and survivors are then inconclusive.
 * Skipped (ran: false) below PROPERTY_MIN_SITES sites in all.
 */
export async function runPropertySensitivityCheck(input: {
  repoRoot: string
  worktree: string
  files: readonly string[]
  models: readonly string[]
  changedSites?: readonly MutationSite[]
  /** More files to snapshot and put back (the task's edit targets). */
  restoreTargets?: readonly string[]
  cmd: string
  baselineMs: number
  logPathOf: (n: number) => string
  signal?: AbortSignal
  now?: () => number
  onZeroTokenStep?: () => Promise<void> | void
  /** v0.2 #27: the mutants run in a throwaway copy of `worktree`, never in it. */
  checkout?: ProofCheckout
}): Promise<PropertySensitivity> {
  const changed = (input.changedSites ?? []).filter(site => input.files.includes(site.file))
  const scoped = changed.length >= PROPERTY_MIN_SITES
  const sites = scoped ? changed : wholeFileSites(input.worktree, input.files)
  const empty: MutationReport = { candidates: sites.length, tested: 0, killed: 0, timedOut: 0, survivors: [], mutants: [], earlyExit: false, budgetExhausted: false, weak: false, restored: [] }
  if (sites.length < PROPERTY_MIN_SITES || input.models.length === 0) return { ...empty, sites: sites.length, ran: false, scoped, confirmed: false, insensitive: false }
  const report = await runMicroMutation({
    repoRoot: input.repoRoot,
    worktree: input.worktree,
    sites,
    verifyCmd: input.cmd,
    baselineMs: input.baselineMs,
    logPathOf: input.logPathOf,
    restoreTargets: [...new Set([...input.files, ...(input.restoreTargets ?? [])])],
    isKill: logPath => modelFailedIn(logPath, input.models),
    maxMutants: PROPERTY_MUTANT_MAX,
    budgetMs: PROPERTY_MUTANT_BUDGET_MS,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: input.onZeroTokenStep }),
    ...(input.checkout === undefined ? {} : { checkout: input.checkout }),
  })
  const completed = report.tested - report.timedOut
  const confirmed = report.killed >= 1
  return { ...report, sites: sites.length, ran: true, scoped, confirmed, insensitive: scoped && !confirmed && completed >= 1 && !report.budgetExhausted }
}
