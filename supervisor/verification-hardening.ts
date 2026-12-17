// v0.1.16 verification hardening ($0, no model tokens):
//
// 1. Strict wiring waiver: a task labelled `wiring` keeps its wiring waivers only when its changed
//    executable lines hold no branch, comparison, arithmetic, Math call, throw or catch
//    (wiringLogicMarkers). Anything else is proved like a feature task.
// 2. Test tamper gate: added lines of test files may not focus or skip tests (`.only(`, `.skip(`,
//    `fit(`, `xit(`, `t.Skip(`, `pytest.mark.skip`, ...): TEST_TAMPER_FOCUS_OR_SKIP.
// 3. Base-test replay: when production code AND pre-existing test files changed together, the old
//    test files are put back at their base versions on a throwaway detached checkout (with every
//    other change kept) and the verify command runs there. A failing base assertion is
//    BASE_REGRESSION_BROKEN, so a worker cannot hide a regression by editing an old assertion.
//    The checkout is a `_redcheck-*` worktree: removed in `finally`, swept on startup.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { AddedLine } from './anti-slack'
import { isTestFilePath } from './anti-slack'
import { refuseDependencyWrite, runDeterministicCommand, toolchainEnv } from './deterministic-runner'
import type { DeterministicRunResult } from './deterministic-runner'
import { MUTABLE_CODE_EXTS, maskCode, opaqueLines, redCheckVerdict } from './mutation-gate'
import { git } from './support'
import { createRedCheckWorktreeAsync, redCheckWorktreePath, removeRedCheckWorktreeAsync } from './worktree-manager'

const extOf = (file: string): string => {
  const base = file.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}

export type LineHit = { file: string; line: number; marker: string }

const opaqueOf = (read: ((file: string) => string | undefined) | undefined, file: string): ReadonlySet<number> => {
  const text = read?.(file)
  return text === undefined ? new Set() : opaqueLines(text, extOf(file))
}

// ---------------------------------------------------------------------------------------------
// 1. Wiring waiver eligibility

/** Declarative lines: imports, re-exports, type and interface declarations, comments. */
const DECLARATIVE_LINE: readonly RegExp[] = [
  /^\s*(?:\/\/|\/\*|\*|#|--|<!--)/,
  /^\s*(?:import|from|use|require|package|namespace)\b/,
  /^\s*export\s+(?:\*|\{[^}]*\}|type\s+\{[^}]*\})\s*(?:as\s+\w+\s*)?from\b/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:type|interface)\s+\w/,
]

/** What a changed line may not hold if its file is to be waived as `wiring`. */
const LOGIC_MARKERS: readonly { marker: string; re: RegExp }[] = [
  { marker: 'if', re: /\bif\b/ },
  { marker: 'switch', re: /\b(?:switch|case)\b/ },
  { marker: 'loop', re: /\b(?:for|while)\s*\(/ },
  { marker: '??', re: /\?\?/ },
  { marker: 'ternary', re: /\?(?![.?:])/ },
  { marker: '&&', re: /&&/ },
  { marker: '||', re: /\|\|/ },
  { marker: 'comparison', re: /===|!==|==|!=|<=|>=|\s[<>]\s|[\w)\]][<>][\d(-]/ },
  { marker: 'Math', re: /\bMath\./ },
  { marker: 'arithmetic', re: /(?<![=!<>])[+\-*%](?![>])|\/(?![/*])/ },
  { marker: 'throw', re: /\bthrow\b/ },
  { marker: 'catch', re: /\bcatch\b/ },
]

/**
 * Every logic marker in the changed executable lines of code files (MUTABLE_CODE_EXTS, non-test).
 * Empty means the change is pure wiring (imports, re-exports, types, declarative glue) and may keep
 * a `wiring` waiver; any hit means the file must be proved like a feature.
 */
export function wiringLogicMarkers(lines: readonly AddedLine[], read?: (file: string) => string | undefined): LineHit[] {
  const out: LineHit[] = []
  const opaque = new Map<string, ReadonlySet<number>>()
  for (const line of lines) {
    const lang = extOf(line.file)
    if (!MUTABLE_CODE_EXTS.has(lang) || isTestFilePath(line.file)) continue
    if (DECLARATIVE_LINE.some(pattern => pattern.test(line.text))) continue
    if (!opaque.has(line.file)) opaque.set(line.file, opaqueOf(read, line.file))
    if (opaque.get(line.file)?.has(line.line) === true) continue
    const masked = maskCode(line.text, lang)
    if (masked === undefined) continue
    for (const { marker, re } of LOGIC_MARKERS) {
      if (re.test(masked)) {
        out.push({ file: line.file, line: line.line, marker })
        break
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// 2. Focused / skipped tests

const TAMPER_MARKERS: readonly { marker: string; re: RegExp }[] = [
  { marker: '.only(', re: /\.only\s*\(/ },
  { marker: '.skip(', re: /\.skip\s*\(/ },
  { marker: '.todo(', re: /\.todo\s*\(/ },
  { marker: 'fdescribe(', re: /(?<![\w$.])fdescribe\s*\(/ },
  { marker: 'fit(', re: /(?<![\w$.])fit\s*\(/ },
  { marker: 'xit(', re: /(?<![\w$.])xit\s*\(/ },
  { marker: 'xdescribe(', re: /(?<![\w$.])xdescribe\s*\(/ },
  { marker: 'xtest(', re: /(?<![\w$.])xtest\s*\(/ },
  { marker: 't.Skip(', re: /\bt\.Skip(?:f|Now)?\s*\(/ },
  { marker: 'pytest.mark.skip', re: /\bpytest\.mark\.skip(?:if)?\b/ },
  { marker: '@unittest.skip', re: /@unittest\.skip\w*/ },
  { marker: '{ only: true }', re: /[{,]\s*only\s*:\s*true\b/ },
  { marker: '{ skip: true }', re: /[{,]\s*(?:skip|todo)\s*:\s*(?:true\b|['"`])/ },
]

/** Focus / skip markers the added lines of test files introduce (comments and strings ignored). */
export function scanTestTamper(lines: readonly AddedLine[], read?: (file: string) => string | undefined): LineHit[] {
  const out: LineHit[] = []
  const opaque = new Map<string, ReadonlySet<number>>()
  for (const line of lines) {
    if (!isTestFilePath(line.file)) continue
    const lang = extOf(line.file)
    if (!opaque.has(line.file)) opaque.set(line.file, opaqueOf(read, line.file))
    if (opaque.get(line.file)?.has(line.line) === true) continue
    if (/^\s*(?:\/\/|\/\*|\*|<!--)/.test(line.text) || (lang === 'py' && /^\s*#/.test(line.text))) continue
    const masked = maskCode(line.text, lang)
    if (masked === undefined) continue
    for (const { marker, re } of TAMPER_MARKERS) {
      if (re.test(masked)) {
        out.push({ file: line.file, line: line.line, marker })
        break
      }
    }
  }
  return out
}

export const formatHits = (hits: readonly LineHit[], max = 4): string =>
  `${hits.slice(0, max).map(hit => `${hit.file}:${hit.line} ${hit.marker}`).join(', ')}${hits.length > max ? ` (+${hits.length - max} more)` : ''}`

// ---------------------------------------------------------------------------------------------
// 3. Base-test replay

// FIX-LIVE-3c: moved unchanged to shared/breaking-edits (no Node imports), so the Plan Preview
// decides with the engine's own rule. Re-exported for existing imports.
export { breakingTestEditsAllowed } from '../shared/breaking-edits'

export type ChangedPath = { path: string; added: boolean }

/** Changed production code files and modified (not added) pre-existing test files. */
export function replaySplit(changed: readonly ChangedPath[]): { sources: string[]; legacyTests: string[] } {
  const sources = changed.filter(item => !isTestFilePath(item.path) && MUTABLE_CODE_EXTS.has(extOf(item.path))).map(item => item.path)
  const legacyTests = changed.filter(item => isTestFilePath(item.path) && !item.added).map(item => item.path)
  return { sources, legacyTests }
}

/** Files changed between `base` and `head` inside `cwd` (deletions left out), with added flags. */
export function changedBetween(cwd: string, base: string, head = 'HEAD'): ChangedPath[] {
  const out = git(cwd, ['diff', '--no-renames', '--name-status', '-z', base, head, '--', '.', ':(exclude).swarm'])
  if (out.status !== 0) return []
  const parts = out.stdout.toString('utf8').split('\0').filter(part => part !== '')
  const list: ChangedPath[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i] as string
    const path = parts[i + 1] as string
    if (status.startsWith('D')) continue
    list.push({ path, added: status.startsWith('A') })
  }
  return list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** v0.1.17 live gate (run 6): a test runner's "nothing matched" line (PHPUnit, Pest, Jest, Vitest, pytest, node --test). */
export const NO_TESTS_SELECTED = /No tests executed!?|No tests found|No test files found|no tests ran|collected 0 items|^\S*\s*tests 0\s*$/im

export type BaseReplayResult = {
  verdict: 'PASS' | 'BROKEN' | 'INCONCLUSIVE'
  /** The command selected none of the base tests (a filter on tests the task adds): nothing to replay. */
  selectsNone?: boolean
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  durationMs: number
  legacyTests: string[]
  /** Failing test names the log shows (node:test, TAP, Vitest/Jest, pytest, go test), at most 4. */
  failing: string[]
  logPath: string
  cleanedUp: boolean
}

/** Failing test names a test log shows, at most `max`. */
export function failingTestNames(log: string, max = 4): string[] {
  const out: string[] = []
  const add = (name: string | undefined): void => {
    const clean = (name ?? '').replace(/\x1b\[[0-9;]*m/g, '').trim().slice(0, 120)
    if (clean !== '' && !out.includes(clean) && out.length < max) out.push(clean)
  }
  for (const line of log.split('\n')) {
    let hit = /^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/.exec(line)
    if (hit !== null) {
      add(hit[1])
      continue
    }
    hit = /^\s*(?:✖|×|✗|✕)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/.exec(line)
    // node:test's spec reporter heads its recap with `✖ failing tests:`; that is no test name.
    if (hit !== null && /^failing tests:?$/i.test(hit[1] ?? '')) continue
    if (hit !== null) {
      add(hit[1])
      continue
    }
    hit = /^\s*(?:FAILED\s+(\S+)|--- FAIL: (\S+))/.exec(line)
    if (hit !== null) add(hit[1] ?? hit[2])
  }
  return out
}

/**
 * Replays the pre-existing tests: a detached `_redcheck-<id>` checkout of `commit`, with `overlay`
 * files copied in from `worktree` (a path missing there is deleted), then every `legacyTests` file
 * put back at its `testBase` version, then `verifyCmd`. Removed in `finally`, whatever happened.
 */
export async function runBaseRegressionReplay(input: {
  repoRoot: string
  id: string
  commit: string
  testBase: string
  worktree?: string
  overlay?: readonly string[]
  legacyTests: readonly string[]
  verifyCmd: string
  logPath: string
  timeoutMs: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  onZeroTokenStep?: () => Promise<void> | void
}): Promise<BaseReplayResult> {
  const path = redCheckWorktreePath(input.repoRoot, input.id)
  let run: DeterministicRunResult | undefined
  let cleanedUp = false
  try {
    await createRedCheckWorktreeAsync(input.repoRoot, input.id, input.commit)
    if (input.worktree !== undefined) {
      for (const file of input.overlay ?? []) {
        if (input.legacyTests.includes(file)) continue
        const from = join(input.worktree, ...file.split('/'))
        const to = join(path, ...file.split('/'))
        if (!existsSync(from)) {
          rmSync(to, { force: true })
          continue
        }
        mkdirSync(dirname(to), { recursive: true })
        writeFileSync(to, readFileSync(from))
      }
    }
    for (const file of input.legacyTests) {
      const blob = git(path, ['cat-file', 'blob', `${input.testBase}:${file}`])
      if (blob.status !== 0) continue
      const to = join(path, ...file.split('/'))
      mkdirSync(dirname(to), { recursive: true })
      writeFileSync(to, blob.stdout)
    }
    run = await runDeterministicCommand({
      cmd: input.verifyCmd,
      cwd: path,
      logPath: input.logPath,
      timeoutMs: input.timeoutMs,
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...toolchainEnv(path, input.repoRoot),
      ...(input.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: input.onZeroTokenStep }),
    })
  } finally {
    await removeRedCheckWorktreeAsync(input.repoRoot, input.id)
    cleanedUp = !existsSync(path)
  }
  // #140: a replay that wrote into a linked dependency dir is refused, never read as a red base.
  refuseDependencyWrite(run)
  const red = redCheckVerdict(run)
  let log = ''
  try {
    log = readFileSync(input.logPath, 'utf8')
  } catch {
    log = ''
  }
  const selectsNone = run.exitCode !== 0 && !run.timedOut && !run.aborted && NO_TESTS_SELECTED.test(log)
  return {
    verdict: red === 'PASSED_ON_BASE' || selectsNone ? 'PASS' : red === 'RED' ? 'BROKEN' : 'INCONCLUSIVE',
    ...(selectsNone ? { selectsNone: true } : {}),
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    aborted: run.aborted,
    durationMs: run.durationMs,
    legacyTests: [...input.legacyTests],
    failing: red === 'RED' ? failingTestNames(log) : [],
    logPath: input.logPath,
    cleanedUp,
  }
}
