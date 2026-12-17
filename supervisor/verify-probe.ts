// v0.1.16 polyglot audit: the $0 baseline dry run. A planner-written verify_cmd that cannot run at
// all (TS5112 from `tsc file.ts` next to a tsconfig, an unknown option, a missing runner, a
// Composer bootstrap fatal) used to surface only after a worker spent its turns on it. plan_waves
// now runs each new verify_cmd on the clean `_staging` tree (10 s cap, the worktree PATH) and
// refuses the plan with PLAN_VERIFY_CMD_BROKEN_ON_BASE and the exact output line.
//
// v0.2 E10.9 (#32, design §3.8, D4): the probe is deterministic. Each run goes through the verify
// activity (its own process group, deadline and orphan cleanup). A red run is re-run, up to
// VERIFY_PROBE_MAX_RUNS in all, and the outcome is classified explicitly:
//   - stable-red: every run red, on the same tests: those tests may refuse the plan (PREEXISTING_RED);
//   - flaky: a later run is green (or the red tests change between runs): never a refusal, a
//     VERIFY_PROBE_FLAKY advisory, and the tests are quarantined from the red-on-base proof (a red
//     there that only they explain proves nothing);
//   - timeout (or error: the run's activity failed, e.g. a spawn error): VERIFY_PROBE_INCONCLUSIVE,
//     an advisory and never a pass (verdict inconclusive, no green duration recorded); it is cached
//     like the rest, so a replan never pays the deadline or repeats the advisory.
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { auditTaskPacket, classifyBaselineProbe } from '../shared/task-audit'
import type { BaselineProbeVerdict, VerifyCmdEnv } from '../shared/task-audit'
import { runVerifyActivity } from './runtime/verify-activity'

export const PLAN_VERIFY_CMD_BROKEN_ON_BASE = 'PLAN_VERIFY_CMD_BROKEN_ON_BASE'
/**
 * v0.1.17 live gate (run 8): the command runs, but a test it selects is already red on the base, the
 * task edits no file of that test and the mission never names it: no worker can turn it green.
 */
export const PLAN_VERIFY_CMD_PREEXISTING_RED = 'PLAN_VERIFY_CMD_PREEXISTING_RED'
/** E10.9 advisory: the command's red on the base did not repeat; its tests are quarantined, never refused. */
export const VERIFY_PROBE_FLAKY = 'VERIFY_PROBE_FLAKY'
/** E10.9 advisory: the dry run timed out, or its activity failed; it proves nothing, so it is neither a pass nor a refusal. */
export const VERIFY_PROBE_INCONCLUSIVE = 'VERIFY_PROBE_INCONCLUSIVE'
/** The dry run's cap: long suites are inconclusive, never refused. */
export const VERIFY_PROBE_TIMEOUT_MS = 10_000
/** A red dry run is repeated until it is green or this many runs were red. */
export const VERIFY_PROBE_MAX_RUNS = 3

/** The explicit classification of one command's probe. */
export type VerifyProbeOutcome = 'ok' | 'stable-red' | 'flaky' | 'broken' | 'timeout' | 'error'
export type VerifyProbeResult = {
  /** The baseline verdict: `failing` only for a stable red; a flaky or timed-out probe is `inconclusive`. */
  verdict: BaselineProbeVerdict
  outcome: VerifyProbeOutcome
  /** Runs made (1..VERIFY_PROBE_MAX_RUNS). */
  runs: number
  exitCode: number
  durationMs: number
  evidence?: string
  /** stable-red: the tests red in every run. */
  failing?: string[]
  /** The tests red in some runs but not all: quarantined from red-on-base. */
  flaky?: string[]
}
/** One mission's classified probe results by `cwd \0 cmd`: each command is probed at most once per mission. */
export type VerifyProbeCache = Map<string, VerifyProbeResult>

export type VerifyProbeAdvisory = { code: typeof VERIFY_PROBE_FLAKY | typeof VERIFY_PROBE_INCONCLUSIVE; message: string; task_id: string; tests?: string[] }

export type VerifyProbeOptions = {
  /** The clean tree to run in: `.swarm/wt/_staging`. */
  cwd: string
  cache: VerifyProbeCache
  logDir: string
  prependPath?: readonly string[]
  /** v0.1.18: the worktree's editable-install source dirs (toolchainEnv). */
  pythonPath?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
  /** Static lint facts: a command the lints already refuse is never run (no npx download). */
  env?: VerifyCmdEnv
  /** Called after each run: restores the clean tree (a probe must leave no file behind). */
  afterRun?: () => unknown
  /** The mission's own words (goal, checks, anchor, context file): a red test it names is the work. */
  missionCorpus?: string
  /** The mission's own verify and proof commands: narrowing a task cannot fix one of these. */
  missionCommands?: readonly string[]
  /**
   * v0.1.18 (user decision): node:test files and go packages are named for a task's plan check only.
   * The mission-proof check passes `false`: a test written first, red on the base until the mission
   * lands, stays allowed there for those runners.
   */
  nameNodeAndGo?: boolean
  /** E10.9: the mission's quarantine; every flaky test id a probe sees is added (red-on-base reads it). */
  quarantine?: Set<string>
  /** E10.9: told each advisory (flaky, inconclusive) as it is found. */
  onAdvisory?: (advisory: VerifyProbeAdvisory) => unknown
}

export type VerifyProbeIssue = { code: typeof PLAN_VERIFY_CMD_BROKEN_ON_BASE | typeof PLAN_VERIFY_CMD_PREEXISTING_RED; message: string; task_id: string }

function cacheKey(cwd: string, cmd: string): string {
  return `${cwd}\0${cmd}`
}

/** The probe's recorded duration for a command, for the adaptive mutant cap; undefined if never run green. */
export function probedDurationMs(cache: VerifyProbeCache, cwd: string, cmd: string): number | undefined {
  const hit = cache.get(cacheKey(cwd, cmd))
  return hit?.verdict === 'ok' ? hit.durationMs : undefined
}

/**
 * Dry-runs every distinct verify_cmd of `tasks` not probed before (deduplicated, in order) and
 * returns one issue per task whose command is broken on the base. Tasks the static audit refuses
 * are skipped: their own issue reports them, and nothing they name is ever executed. A task whose
 * command names a file it creates (an edit target absent from the base) is excused only when the
 * failure is about that file: a missing runner module or binary (vitest.mjs, phpunit) is never
 * excused by a missing test file.
 */
/**
 * True unless the broken run's evidence names something other than the created file: a silent
 * exit (no output, evidence `exit N`) or a line naming the file's basename is its absence; a line
 * naming a missing runner module or binary is not.
 */
function namesCreatedFile(evidence: string | undefined, path: string): boolean {
  if (evidence === undefined || /^exit \d+$/.test(evidence)) return true
  const base = path.split('/').pop() ?? path
  return base !== '' && evidence.includes(base)
}

/** One dry run, classified on its own; undefined when the caller aborted it. */
type ProbeRun = { verdict: BaselineProbeVerdict; exitCode: number; durationMs: number; evidence?: string; failing: string[]; timedOut: boolean; error?: string }

async function probeRunOnce(cmd: string, logPath: string, options: VerifyProbeOptions): Promise<ProbeRun | undefined> {
  const timeoutMs = options.timeoutMs ?? VERIFY_PROBE_TIMEOUT_MS
  const activity = await runVerifyActivity(
    {
      key: 'verify-probe',
      cmd,
      cwd: options.cwd,
      logPath,
      timeoutMs,
      ...(options.prependPath === undefined ? {} : { prependPath: options.prependPath }),
      ...(options.pythonPath === undefined ? {} : { pythonPath: options.pythonPath }),
    },
    options.signal === undefined ? {} : { signal: options.signal },
  )
  try {
    await options.afterRun?.()
  } catch {
    // Best effort: the gate's own checks still see a dirty tree.
  }
  if (options.signal?.aborted === true) return undefined
  // The activity's own deadline or failure proves nothing about the base: inconclusive, never a pass.
  // Only its deadline is a timeout; any other failure (spawn, I/O) is named as the error it is.
  if (!activity.ok) {
    const timedOut = activity.code === 'ACTIVITY_TIMEOUT'
    return { verdict: 'inconclusive', exitCode: -1, durationMs: timedOut ? timeoutMs : 0, failing: [], timedOut, ...(timedOut ? {} : { error: [activity.code, activity.message].filter(Boolean).join(': ').slice(0, 300) }) }
  }
  const run = activity.value
  if (run.aborted) return undefined
  let output = run.excerpt
  try {
    output = readFileSync(logPath, 'utf8').slice(0, 512 * 1024)
  } catch {
    // The excerpt stands in.
  }
  const verdict = classifyBaselineProbe({ exitCode: run.exitCode, timedOut: run.timedOut, output })
  // v0.1.18: an absolute node:test path is named relative to the repo, as the task's edit targets are.
  const root = `${options.cwd.replace(/\/+$/, '')}/`
  const nodeGo = options.nameNodeAndGo !== false
  const failing = verdict.verdict === 'failing' ? [...failingTestsOf(output, nodeGo).map(name => (name.startsWith(root) ? name.slice(root.length) : name)), ...(nodeGo ? goFailingPackageDirs(output, options.cwd) : [])] : []
  return { verdict: verdict.verdict, exitCode: run.exitCode, durationMs: run.durationMs, ...(verdict.evidence === undefined ? {} : { evidence: verdict.evidence }), failing, timedOut: run.timedOut }
}

/**
 * E10.9: the classification of a command's runs. The first run decides unless it is red; a red one
 * is repeated (up to VERIFY_PROBE_MAX_RUNS) until a run is not red. Any timeout is `timeout`; a later
 * run that is not red, or red tests that differ between runs, is `flaky`; only the tests red in every
 * one of VERIFY_PROBE_MAX_RUNS runs are a stable red.
 */
function classifyProbeRuns(runs: readonly ProbeRun[]): VerifyProbeResult {
  const last = runs[runs.length - 1] as ProbeRun
  const base = { runs: runs.length, exitCode: last.exitCode, durationMs: last.durationMs, ...(last.evidence === undefined ? {} : { evidence: last.evidence }) }
  const stuck = runs.find(run => run.verdict === 'inconclusive')
  if (stuck !== undefined) return { ...base, verdict: 'inconclusive', outcome: stuck.timedOut ? 'timeout' : 'error', ...(stuck.error === undefined ? {} : { evidence: stuck.error }) }
  const first = runs[0] as ProbeRun
  if (first.verdict === 'ok') return { ...base, verdict: 'ok', outcome: 'ok' }
  if (first.verdict === 'broken') return { ...base, verdict: 'broken', outcome: 'broken' }
  const red = runs.filter(run => run.verdict === 'failing')
  const seen = [...new Set(red.flatMap(run => run.failing))]
  const stable = red.length === runs.length && runs.length >= VERIFY_PROBE_MAX_RUNS ? seen.filter(name => red.every(run => run.failing.includes(name))) : []
  const flaky = seen.filter(name => !stable.includes(name))
  const consistent = red.length === runs.length && runs.length >= VERIFY_PROBE_MAX_RUNS && (seen.length === 0 || stable.length > 0)
  if (!consistent) return { ...base, verdict: 'inconclusive', outcome: 'flaky', ...(flaky.length === 0 ? {} : { flaky }) }
  return { ...base, verdict: 'failing', outcome: 'stable-red', ...(stable.length === 0 ? {} : { failing: stable }), ...(flaky.length === 0 ? {} : { flaky }) }
}

export type VerifyProbeReport = { issues: VerifyProbeIssue[]; advisories: VerifyProbeAdvisory[] }

/** The blocking issues of probeVerifyCommandsReport (its advisories go to `options.onAdvisory`). */
export async function probeVerifyCommands(tasks: readonly unknown[], options: VerifyProbeOptions): Promise<VerifyProbeIssue[]> {
  return (await probeVerifyCommandsReport(tasks, options)).issues
}

export async function probeVerifyCommandsReport(tasks: readonly unknown[], options: VerifyProbeOptions): Promise<VerifyProbeReport> {
  const byCmd = new Map<string, string[]>()
  const creates = new Map<string, string[]>()
  const editTargets = new Map<string, string[]>()
  for (const item of tasks) {
    if (typeof item !== 'object' || item === null) continue
    const task = item as { task_id?: unknown; verify_cmd?: unknown; contract?: unknown; edit_targets?: unknown }
    if (typeof task.task_id !== 'string' || typeof task.verify_cmd !== 'string' || task.verify_cmd.trim() === '') continue
    if (auditTaskPacket({ task_id: task.task_id, contract: typeof task.contract === 'string' ? task.contract : '', verify_cmd: task.verify_cmd }, options.env).length > 0) continue
    byCmd.set(task.verify_cmd, [...(byCmd.get(task.verify_cmd) ?? []), task.task_id])
    // Files the task creates: a command that runs one of them cannot run before the worker writes it.
    const targets = Array.isArray(task.edit_targets) ? task.edit_targets.filter((path): path is string => typeof path === 'string') : []
    creates.set(task.task_id, targets.filter(path => !existsSync(join(options.cwd, path))))
    editTargets.set(task.task_id, targets)
  }
  const issues: VerifyProbeIssue[] = []
  const advisories: VerifyProbeAdvisory[] = []
  const advise = async (advisory: VerifyProbeAdvisory): Promise<void> => {
    advisories.push(advisory)
    try {
      await options.onAdvisory?.(advisory)
    } catch {
      // An advisory is telemetry: its sink never fails the probe.
    }
  }
  for (const [cmd, ids] of byCmd) {
    const key = cacheKey(options.cwd, cmd)
    let result = options.cache.get(key)
    if (result === undefined) {
      const logPath = join(options.logDir, `verify-probe-${createHash('sha256').update(key).digest('hex').slice(0, 12)}.log`)
      const runs: ProbeRun[] = []
      let aborted = false
      while (runs.length < VERIFY_PROBE_MAX_RUNS && (runs.length === 0 || runs[runs.length - 1]?.verdict === 'failing')) {
        const run = await probeRunOnce(cmd, logPath, options)
        if (run === undefined) {
          aborted = true
          break
        }
        runs.push(run)
      }
      if (aborted) continue
      result = classifyProbeRuns(runs)
      // Every classification is kept, a timeout's too: it is inconclusive (never a green duration), and a
      // replan must neither pay the deadline again nor repeat the advisory.
      options.cache.set(key, result)
      for (const name of result.flaky ?? []) options.quarantine?.add(name)
      for (const id of ids) {
        if (result.outcome === 'error') {
          await advise({ code: VERIFY_PROBE_INCONCLUSIVE, task_id: id, message: `task ${id}: verify_cmd \`${cmd}\` could not be run on the clean base (${result.evidence ?? 'the run failed'}), so the dry run proves nothing (inconclusive, not a pass)` })
        } else if (result.outcome === 'timeout') {
          await advise({ code: VERIFY_PROBE_INCONCLUSIVE, task_id: id, message: `task ${id}: verify_cmd \`${cmd}\` did not finish on the clean base within ${options.timeoutMs ?? VERIFY_PROBE_TIMEOUT_MS} ms, so the dry run proves nothing (inconclusive, not a pass)` })
        } else if (result.flaky !== undefined || result.outcome === 'flaky') {
          const tests = result.flaky ?? []
          await advise({ code: VERIFY_PROBE_FLAKY, task_id: id, message: `task ${id}: verify_cmd \`${cmd}\` was red on the clean base in only some of ${result.runs} runs${tests.length === 0 ? '' : ` (${tests.slice(0, 6).join(', ')}, quarantined from red-on-base)`}; a flaky base test never blocks the plan`, ...(tests.length === 0 ? {} : { tests }) })
        }
      }
    }
    if (result.verdict === 'failing' && result.failing !== undefined && options.missionCorpus !== undefined) {
      for (const id of ids) {
        const unrelated = result.failing.filter(name => !testIsTheWork(name, editTargets.get(id) ?? [], options.missionCorpus as string))
        if (unrelated.length === 0) continue
        issues.push({
          code: PLAN_VERIFY_CMD_PREEXISTING_RED,
          task_id: id,
          message: (options.missionCommands ?? []).some(own => own.trim() === cmd.trim())
            ? `task ${id}: verify_cmd \`${cmd}\` is the mission's own verify command and is already red on the clean base on ${unrelated.slice(0, 6).join(', ')}, which the mission does not name, so its proof can never pass; call report_plan_blocker so Main Chat restages the mission without ${unrelated.slice(0, 6).join(', ')} (or names it as work to fix)`
            : `task ${id}: verify_cmd \`${cmd}\` is already red on the clean base on ${unrelated.slice(0, 6).join(', ')}, which the task does not edit and the mission does not name, so no worker can turn it green; narrow the command to the tests this task writes or changes`,
        })
      }
      continue
    }
    if (result.verdict !== 'broken') continue
    for (const id of ids) {
      if ((creates.get(id) ?? []).some(path => cmd.includes(path) && namesCreatedFile(result.evidence, path))) continue
      issues.push({
        code: PLAN_VERIFY_CMD_BROKEN_ON_BASE,
        task_id: id,
        message: `task ${id}: verify_cmd \`${cmd}\` cannot run on the clean base (exit ${result.exitCode}): ${result.evidence ?? 'no output'}. Use the mission's probed verify commands (mission.verify) or fix the command; never invent single-file tsc or npx downloads`,
      })
    }
  }
  return { issues, advisories }
}

/** At most this many failing test names are read from one probe log. */
const FAILING_TESTS_MAX = 24

/**
 * v0.1.18: PHPUnit numbers the entries of every result section ("There was 1 risky test:", warnings,
 * skipped, incomplete, "1 test triggered 1 deprecation:") the same way as its failures and errors.
 * Only error and failure entries are failing tests; before any section header every entry counts.
 */
const PHPUNIT_SECTION = /^(?:There (?:was|were) \d+ |\d+ tests? triggered \d+ )(.+?):$/
function phpunitFailingSection(line: string, current: boolean): boolean {
  const header = PHPUNIT_SECTION.exec(line)?.[1]
  return header === undefined ? current : /\b(?:errors?|failures?)$/i.test(header) && !/warning|deprecation|notice|risky|skipped|incomplete/i.test(header)
}

/**
 * v0.1.18: Laravel `php artisan test` / Pest (Collision) name a failing class in a ` FAIL  Ns\\ClassTest`
 * header (its cases follow as `⨯ case` lines) and again in the ` FAILED  Ns\\ClassTest > case` summary.
 * The class is a PHP name: backslash-separated, no file extension, so a Jest ` FAIL  path.js` never matches.
 */
const COLLISION_HEADER = /^\s*(PASS|FAIL|WARN)\s+((?:[A-Za-z_]\w*\\)*([A-Za-z_]\w*))\s*$/
const COLLISION_FAILED = /^\s*FAILED\s+(?:[A-Za-z_]\w*\\)*([A-Za-z_]\w*)\s+>/
const COLLISION_CASE = /^\s*⨯ (.+?)(?:\s+[\d.]+m?s)?\s*$/

/**
 * The failing tests a runner names: PHPUnit/Pest `1) Ns\\ClassTest::method` (the class, error and
 * failure sections only), v0.1.18 Collision/Pest ` FAIL  Ns\\ClassTest` and ` FAILED  Ns\\ClassTest > case`
 * (the class), pytest `FAILED path::name` / `ERROR path[::name]`, Jest/Vitest ` FAIL  path` (the file),
 * v0.1.18 node:test `test at path:line:col` (the file). Deduplicated, in output order.
 * go packages need the repo's module path: goFailingPackageDirs.
 */
export function failingTestsOf(output: string, nameNode = true): string[] {
  const out = new Set<string>()
  let failing = true
  for (const line of output.split('\n')) {
    failing = phpunitFailingSection(line, failing)
    const php = failing ? /^\d+\) (?:[A-Za-z_][\w]*\\)*([A-Za-z_]\w*)::\w+/.exec(line) : null
    const header = COLLISION_HEADER.exec(line)
    const collision = header?.[1] === 'FAIL' ? header[3] : COLLISION_FAILED.exec(line)?.[1]
    const py = /^(?:FAILED|ERROR) ([\w./-]+\.py)(?:::| - |\s*$)/.exec(line)
    const js = /^\s*FAIL\s+([\w./-]+\.[cm]?[jt]sx?)\b/.exec(line)
    const node = nameNode && /^test at (?:file:\/\/)?(\S+?\.[cm]?[jt]sx?):\d+:\d+\s*$/.exec(line)
    const name = php?.[1] ?? collision ?? py?.[1] ?? js?.[1] ?? (node ? node[1] : undefined)
    if (name !== undefined) out.add(name)
    if (out.size >= FAILING_TESTS_MAX) break
  }
  return [...out]
}

/**
 * v0.1.17 live run 26: the failing test CASES of a verify output, so progress inside one test class
 * can be counted: PHPUnit `Class::method` (error and failure sections, its `with data set` label
 * kept), pytest FAILED / ERROR node ids, node:test spec `✖` and TAP `not ok` lines, vitest `×` lines,
 * jest `●` headers, go `--- FAIL:` and cargo `test x ... FAILED`; v0.1.18 Collision/Pest `⨯ case` lines
 * under a ` FAIL  Ns\\ClassTest` header, as `Ns\\ClassTest > case`. At most 200, first seen first.
 */
export function failingTestCasesOf(output: string): string[] {
  const out = new Set<string>()
  let failing = true
  // The Collision class whose `⨯` case lines follow (a PASS / WARN header or a FAILED summary line ends it).
  let collisionClass: string | undefined
  for (const line of output.split('\n')) {
    failing = phpunitFailingSection(line, failing)
    const header = COLLISION_HEADER.exec(line)
    if (header !== undefined && header !== null) collisionClass = header[1] === 'FAIL' ? header[2] : undefined
    else if (COLLISION_FAILED.test(line)) collisionClass = undefined
    const collision = collisionClass === undefined ? undefined : COLLISION_CASE.exec(line)?.[1]
    if (collision !== undefined) {
      out.add(`${collisionClass} > ${collision}`)
      if (out.size >= 200) break
      continue
    }
    const php = failing ? /^\d+\) ([A-Za-z_][\w\\]*::[\w@]+(?: with data set (?:"(?:[^"\\]|\\.)*"|#\d+))?)/.exec(line)?.[1] : undefined
    const py = /^(?:FAILED|ERROR) ([\w./-]+\.py(?:::.+?)?)(?: - .*)?$/.exec(line)?.[1]
    const node = /^\s*✖ (.+?)(?: \([\d.]+m?s\))?\s*$/.exec(line)?.[1]
    const tap = /^\s*not ok \d+ - (.+?)\s*$/.exec(line)?.[1]
    const vitest = /^\s*[×✗] (.+?)(?: \d+m?s)?\s*$/.exec(line)?.[1]
    const jest = /^\s*● (.+?)\s*$/.exec(line)?.[1]
    const go = /^\s*--- FAIL: (\S+) \(/.exec(line)?.[1]
    const cargo = /^test (\S+) \.\.\. FAILED\s*$/.exec(line)?.[1]
    const name = php ?? py ?? (node === 'failing tests:' ? undefined : node) ?? (tap === undefined || /\s#\s*(?:TODO|SKIP)\b/i.test(tap) ? undefined : tap) ?? vitest ?? jest ?? go ?? cargo
    if (name !== undefined) out.add(name)
    if (out.size >= 200) break
  }
  return [...out]
}

/**
 * v0.1.18: the repo directories (`pkg/calc/`, the root `./`) of the go packages `go test` reports
 * `FAIL\t<import path>`, mapped through the root go.mod's module path. A package outside that module
 * is left out: it cannot be tied to a task's files (the probe then fails open, as before).
 */
export function goFailingPackageDirs(output: string, repoRoot: string): string[] {
  let module: string | undefined
  try {
    module = /^module\s+(\S+)/m.exec(readFileSync(join(repoRoot, 'go.mod'), 'utf8'))?.[1]
  } catch {
    return []
  }
  if (module === undefined) return []
  const out = new Set<string>()
  for (const hit of output.matchAll(/^FAIL\s+(\S+)\s+(?:[\d.]+s|\[[^\]\n]+\])\s*$/gm)) {
    const path = hit[1] as string
    if (path === module) out.add('./')
    else if (path.startsWith(`${module}/`)) out.add(`${path.slice(module.length + 1)}/`)
    if (out.size >= FAILING_TESTS_MAX) break
  }
  return [...out]
}

/** A red test is the task's work when the task edits its file (v0.1.18: or, for a go package dir, a file in it) or the mission names it. */
function testIsTheWork(name: string, editTargets: readonly string[], corpus: string): boolean {
  if (name.endsWith('/')) {
    const dir = name === './' ? '' : name
    if (editTargets.some(path => (dir === '' ? !path.includes('/') : path.startsWith(dir)))) return true
    return dir !== '' && corpus.includes(dir.slice(0, -1))
  }
  const stem = (name.split('/').pop() ?? name).replace(/\.[^.]+$/, '')
  if (editTargets.some(path => path === name || (path.split('/').pop() ?? '').replace(/\.[^.]+$/, '') === stem)) return true
  return corpus.includes(name) || new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(corpus)
}
