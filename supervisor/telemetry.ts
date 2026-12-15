// Zero-token telemetry: one validated row per worker attempt, plus (v0.1.16) one `record_kind: 'mission'`
// row per mission run (terminal status, failure code, run_seq, plan-check rejections, orchestrator tokens,
// FPY, rework), in `<repo>/.swarm/telemetry/outcomes.jsonl` (0600) and per-task artifacts under `<repo>/.swarm/telemetry/artifacts/<mission_id>/<task_id>/`
// (0700 dirs, 0600 files). Never inside a skill directory, never a model call.
//
// Rows are appended under an exclusive lockfile with one write(2) per flush, so concurrent
// supervisors never interleave lines. One attempt may be flushed more than once (when the worker
// finishes, then again with its wave's review): readers keep the LAST row per `record_id`.
//
// Mission rows (v0.1.16): one per run, written BEFORE `.swarm/report.html` is rendered (DONE, NEEDS_USER,
// stops) and by `requestAbort` when the abort ends a board outside a supervisor (ABORTED). `run_seq`
// counts the mission's runs; plan_check_rejections, orch_tokens, first_pass_yield and rework_tokens all
// span EVERY run of the mission (a re-run reuses record ids, so readers keep each run's attempt rows apart
// in `attempt_runs`). Readers keep the highest run_seq per mission (a tie goes to the later line).
// A torn last line (no trailing newline) gets one before the next mission row is appended.
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { TELEMETRY_MAX_FILE_EXTENSIONS, stripLineRange, telemetryArtifactDir, telemetryRecordId, isMissionOutcomeLine, validateMissionOutcome, validateTelemetryOutcome } from '../shared/schemas'
import type { MissionOutcome } from '../shared/schemas'
import type { ReviewPacket, TelemetryEstimateMode, TelemetryFailureCategory, TelemetryFaultAttribution, TelemetryNeedContextCategory, TelemetryOutcome, TelemetryReviewVerdict, TelemetryTaskStatus } from '../shared/schemas'
import { CswarmError, PLUGIN_ROOT, ensureSwarmRoot, errnoOf, messageOf, writeFileAtomic } from './support'

export const OUTCOMES_FILE = 'outcomes.jsonl'
export const TELEMETRY_LOCK_TIMEOUT_MS = 5_000

export function telemetryDir(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'telemetry')
}

export function outcomesPath(repoRoot: string): string {
  return join(telemetryDir(repoRoot), OUTCOMES_FILE)
}

export function artifactDirPath(repoRoot: string, missionId: string, taskId: string): string {
  return join(repoRoot, ...telemetryArtifactDir(missionId, taskId).split('/'))
}

/** Telemetry is repo data: it never lands inside this plugin's skills (they ship, and are read by models). */
function assertOutsideSkills(path: string): void {
  const skills = resolve(PLUGIN_ROOT, 'skills')
  const target = resolve(path)
  if (target === skills || target.startsWith(`${skills}${sep}`)) {
    throw new CswarmError('PATH_ESCAPE', `refusing to write telemetry inside a skill directory: ${target}`)
  }
}

function mkdirPrivate(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700)
}

/** Creates `.swarm/telemetry/` (0700) and returns it. */
export function ensureTelemetryDir(repoRoot: string): string {
  ensureSwarmRoot(repoRoot)
  const dir = telemetryDir(repoRoot)
  assertOutsideSkills(dir)
  mkdirPrivate(dir)
  return dir
}

// ---------------------------------------------------------------------------------------------
// Lockfile-protected atomic append

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errnoOf(error) === 'EPERM'
  }
}

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms))

/** Runs `fn` while holding the exclusive lockfile `lockPath` (stale locks of dead pids are broken). */
export async function withAppendLock<T>(lockPath: string, fn: () => T, timeoutMs = TELEMETRY_LOCK_TIMEOUT_MS): Promise<T> {
  const token = randomBytes(16).toString('hex')
  const deadline = Date.now() + timeoutMs
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, token })}\n`, { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      if (errnoOf(error) !== 'EEXIST') throw new CswarmError('IO_ERROR', `cannot create ${lockPath}: ${messageOf(error)}`)
    }
    let holder: { pid?: unknown } | undefined
    try {
      holder = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown }
    } catch {
      holder = undefined
    }
    const stale = typeof holder?.pid === 'number' ? !pidAlive(holder.pid) : (() => {
      try {
        return Date.now() - statSync(lockPath).mtimeMs > 30_000
      } catch {
        return true
      }
    })()
    if (stale) {
      try {
        unlinkSync(lockPath)
      } catch {
        // Someone else broke it first.
      }
      continue
    }
    if (Date.now() >= deadline) throw new CswarmError('TELEMETRY_LOCK_TIMEOUT', `${lockPath} is held; gave up after ${timeoutMs}ms`)
    await sleep(Math.min(5 * 2 ** Math.min(attempt, 4), 80))
  }
  try {
    return fn()
  } finally {
    try {
      const text = readFileSync(lockPath, 'utf8')
      if ((JSON.parse(text) as { token?: unknown }).token === token) unlinkSync(lockPath)
    } catch {
      // Already gone.
    }
  }
}

/** True when the file exists, is not empty and its last byte is not a newline. */
function endsMidLine(path: string): boolean {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return false
  }
  try {
    const size = fstatSync(fd).size
    if (size === 0) return false
    const last = Buffer.alloc(1)
    readSync(fd, last, 0, 1, size - 1)
    return last[0] !== 0x0a
  } finally {
    closeSync(fd)
  }
}

/** v0.1.16: appends one mission-level terminal row (validated, same lock as the attempt rows). */
export async function appendMissionOutcome(repoRoot: string, row: MissionOutcome): Promise<void> {
  const check = validateMissionOutcome(row)
  if (!check.ok) throw new CswarmError('INVALID_TELEMETRY', `refusing to write an invalid mission row ${row.mission_id}`, check.errors)
  ensureTelemetryDir(repoRoot)
  const path = outcomesPath(repoRoot)
  await withAppendLock(`${path}.lock`, () => {
    // v0.1.16: a torn last line (a killed writer) gets its newline first, so it never swallows this row.
    const data = `${endsMidLine(path) ? '\n' : ''}${canonicalJson(row)}\n`
    const fd = openSync(path, 'a', 0o600)
    try {
      writeSync(fd, data)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
  })
}

/**
 * Validates every row, then appends them as one write under `.swarm/telemetry/outcomes.jsonl.lock`.
 * An invalid row fails closed before anything is written (INVALID_TELEMETRY).
 */
export async function appendTelemetryRows(repoRoot: string, rows: readonly TelemetryOutcome[]): Promise<void> {
  if (rows.length === 0) return
  for (const row of rows) {
    const check = validateTelemetryOutcome(row)
    if (!check.ok) throw new CswarmError('INVALID_TELEMETRY', `refusing to write an invalid telemetry row ${row.record_id}`, check.errors)
  }
  ensureTelemetryDir(repoRoot)
  const path = outcomesPath(repoRoot)
  const data = rows.map(row => `${canonicalJson(row)}\n`).join('')
  await withAppendLock(`${path}.lock`, () => {
    const fd = openSync(path, 'a', 0o600)
    try {
      writeSync(fd, data)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
  })
}

/** Writes one artifact file (0600) under the task's artifact directory (0700 at every level). */
export function writeTelemetryArtifact(repoRoot: string, missionId: string, taskId: string, name: 'manifest.json' | 'result.json' | 'failure.json', body: unknown): string {
  ensureTelemetryDir(repoRoot)
  const dir = artifactDirPath(repoRoot, missionId, taskId)
  assertOutsideSkills(dir)
  const artifacts = join(telemetryDir(repoRoot), 'artifacts')
  mkdirPrivate(artifacts)
  mkdirPrivate(join(artifacts, missionId))
  mkdirPrivate(dir)
  const path = join(dir, name)
  writeFileAtomic(path, `${canonicalJson(body)}\n`, 0o600)
  return path
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------------------------
// Failure classification

const MERGE_CODES = new Set(['MERGE_CONFLICT', 'MERGE_FAILED', 'UNAUTHORIZED_FILE_MODIFICATION', 'DIRTY_WORKER_WORKTREE', 'STAGING_WORKTREE_DIRTY', 'WORKER_WORKTREE_MISSING', 'WORKER_BRANCH_MISMATCH'])

const INVARIANT_GATE_CODES = /^BASE_REGRESSION_BROKEN$/
/** The swarm engine's VERIFY_GATE_CODES (proof gates and verify-ledger stops) plus the post-merge verify. */
const VERIFY_GATE_CODES = /^(?:INTEGRATION_MERGE_VERIFY_FAILED|BUGFIX_[A-Z_]+|WEAK_TESTS_SURVIVED_ALL_MUTANTS|PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS|PROPERTY_VIOLATED|VERIFY_LEDGER_[A-Z_]+)$/
/** The remaining code gates of shared/ui-state.ts CODE_GATE_FAILURE, and the one-way-door proofs. */
const PROOF_GATE_CODES = /^(?:SURVIVING_MUTANT|WEAK_TESTS_[A-Z_]+|TEST_TAMPER_[A-Z_]+|DEVOPS-\d+|WORKFLOW_AUDIT_FAILED|UNCOVERED_CODE_NO_RULE|PROOF_LEDGER_UNVERIFIED|SEAM_DEFERRED_UNVERIFIED|MODEL_SIX_QUESTIONS_INCOMPLETE|ONE_WAY_DOOR_[A-Z_]+)$/

/** The telemetry category of a stop code (`VERIFY_FAILED` -> VERIFY_FAIL, ...). */
export function failureCategoryOfCode(code: string): TelemetryFailureCategory {
  if (code === 'ABORTED') return 'ABORTED'
  if (code === 'VERIFY_FAILED' || code === 'UNVERIFIED_FINAL_EDIT' || code === 'VACUOUS_VERIFY_NO_TESTS' || code === 'UNFINISHED_STUB_MARKER') return 'VERIFY_FAIL'
  if (code === 'HARD_CAP_BREACH') return 'CONTEXT_CAP'
  if (code === 'REPEATED_NEED_CONTEXT' || code === 'OVERSIZED_NEED_CONTEXT') return 'NEED_CONTEXT'
  if (MERGE_CODES.has(code)) return 'MERGE_CONFLICT'
  if (code === 'MERGE_CMD_FAILED') return 'PROOF_FAIL'
  if (code === 'REVIEW_FAILED' || code === 'FIX_OUT_OF_SCOPE' || code === 'FIX_OVERSIZED') return 'OUTCOME_MISS'
  // FIX-LIVE-3: code-gate stops are gate failures, never transport. A pre-existing test that the new
  // code breaks is an invariant; the proof and ledger gates (PROPERTY_VIOLATED is a verify-ledger
  // stop, FIX-LIVE-3b) verify, the same category the engine's per-attempt row gives them.
  if (INVARIANT_GATE_CODES.test(code)) return 'INVARIANT_BREAK'
  if (VERIFY_GATE_CODES.test(code)) return 'VERIFY_FAIL'
  if (PROOF_GATE_CODES.test(code)) return 'PROOF_FAIL'
  // FIX-LIVE-7: a worker's report_blocker is the worker speaking, never a transport fault. A spec
  // that cannot be met as written misses its outcome (as FIX_OUT_OF_SCOPE does); a broken toolchain
  // or a missing credential leaves the task unverifiable.
  if (code === 'WORKER_BLOCKER_CONTRADICTORY_SPEC' || code === 'WORKER_BLOCKER_OUT_OF_SCOPE') return 'OUTCOME_MISS'
  // v0.1.18: a worker whose verify still failed when its turns ran out (or that reported the failure)
  // is a verify failure, never a transport fault (the billing run's T1 was recorded TRANSPORT_ERROR).
  if (code === 'WORKER_TURN_LIMIT' || code === 'WORKER_OUTSIDE_SLICES' || code === 'WORKER_DOWNSTREAM_TESTS' || code === 'CONTINUATION_PROGRESS') return 'VERIFY_FAIL'
  if (code === 'WORKER_BLOCKER_BROKEN_TOOLCHAIN' || code === 'WORKER_BLOCKER_MISSING_ENV_OR_CRED') return 'VERIFY_FAIL'
  return 'TRANSPORT_ERROR'
}

/** What a failed review missed first: an outcome, then an invariant, then a proof. */
export function failureCategoryOfReview(packet: Pick<ReviewPacket, 'outcome_matrix' | 'invariant_matrix' | 'proof_matrix'>, requiredIds: readonly string[]): TelemetryFailureCategory {
  const required = new Set(requiredIds)
  const missed = (entries: readonly { id: string; status: string }[], prefix: string): boolean =>
    entries.some(entry => entry.status !== 'PASS' && required.has(entry.id)) || [...required].some(id => id.startsWith(prefix) && !entries.some(entry => entry.id === id))
  if (missed(packet.outcome_matrix, 'OC-')) return 'OUTCOME_MISS'
  if (missed(packet.invariant_matrix, 'INV-')) return 'INVARIANT_BREAK'
  if (missed(packet.proof_matrix, 'PR-')) return 'PROOF_FAIL'
  return 'OUTCOME_MISS'
}

// ---------------------------------------------------------------------------------------------
// Production-calibration fields (pure, 0 tokens)

/** The receipt's measurement mode in telemetry's vocabulary. */
export function estimateModeOf(mode: 'exact_count_tokens' | 'pessimistic_fallback'): TelemetryEstimateMode {
  return mode === 'exact_count_tokens' ? 'count_tokens' : 'pessimistic_fallback'
}

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.rb', '.php', '.cs', '.swift', '.c', '.h', '.cc', '.cpp', '.hpp', '.vue', '.svelte'])
const CONFIG_BASENAME = /^(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|jsconfig\.json|\.babelrc(?:\.\w+)?|\.env(?:\.[\w-]+)?|[\w-]+\.config\.[cm]?[jt]s|[\w.-]+\.(?:ya?ml|toml|ini))$/i
const BARREL_BASENAME = /^index\.[cm]?[jt]sx?$|^__init__\.py$|^mod\.rs$/i
const TEST_FIXTURE = /(?:^|\/)(?:__fixtures__|fixtures?|__mocks__|mocks?|testdata|__tests__|tests?|spec)\/|\.(?:test|spec)\.[\w]+$/i

/** The lowercase extension of one specifier ('' when none). */
function extensionOf(spec: string): string {
  const base = stripLineRange(spec).split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot).toLowerCase()
}

function categoryOf(spec: string): TelemetryNeedContextCategory {
  const path = stripLineRange(spec.trim())
  const base = path.split('/').pop() ?? path
  if (/^(?:@\/|~\/|#)/.test(path) || CONFIG_BASENAME.test(base)) return 'alias_or_config'
  if (BARREL_BASENAME.test(base)) return 'barrel_or_reexport'
  if (TEST_FIXTURE.test(path)) return 'test_fixture'
  if (/^\.\.?\//.test(path) || CODE_EXTENSIONS.has(extensionOf(path))) return 'relative_import'
  return 'other'
}

const CATEGORY_ORDER: readonly TelemetryNeedContextCategory[] = ['alias_or_config', 'barrel_or_reexport', 'test_fixture', 'relative_import', 'other']

/**
 * The shape of what a NEED_CONTEXT escalation asked for, from specifier shape and extension only
 * (no path is stored). With several files, the most specific category wins; none named is `other`.
 */
export function classifyNeedContext(missing: readonly string[]): TelemetryNeedContextCategory {
  const found = new Set(missing.filter(item => item.trim() !== '').map(categoryOf))
  return CATEGORY_ORDER.find(category => found.has(category)) ?? 'other'
}

/** Deduplicated lowercase extensions of the edit targets, first-seen order, at most 8. */
export function fileExtensionsOf(editTargets: readonly string[]): string[] {
  const out: string[] = []
  for (const target of editTargets) {
    const ext = extensionOf(target)
    if (/^\.[a-z0-9]{1,16}$/.test(ext) && !out.includes(ext)) out.push(ext)
    if (out.length === TELEMETRY_MAX_FILE_EXTENSIONS) break
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// First-pass yield and fault attribution (v0.1.16, pure, 0 tokens)

/** What the engine saw for one task, for attributeFault. Every field defaults to "did not happen". */
export type FaultSignals = {
  /** plan-check codes (PLAN_CHECK_*) that fired on this task. */
  planCheckCodes?: readonly string[]
  /** The in-loop agent-lint caught a fault that the worker fixed before it finished. */
  lintCaughtInLoop?: boolean
  /** A post-worker gate stop (the task needed a gatefix pass, or stopped). */
  gateFailed?: boolean
  /** The wave's review failed this task (a fix cycle ran). */
  reviewFailed?: boolean
  /** The attempt escalated because its contract (not a file) was missing something. */
  missingSpecEscalation?: boolean
  /** FIX-LIVE-4: a gate failed on a check whose fix lies outside the task's edit_targets (the plan split it wrong). */
  fixOutsideTargets?: boolean
  /** v0.1.16: the worker stopped on a broken toolchain running a verify_cmd that is not one of mission.verify. */
  brokenToolchainOffMission?: boolean
  /** v0.1.16: the task ended DONE with no gate repair, no gate stop and no review finding. */
  cleanPass?: boolean
}

/**
 * Where a task's fault entered, first match wins: PLAN_OMISSION when the worker's broken toolchain
 * was a planner-written verify_cmd outside mission.verify; NONE (or LINT_CAUGHT_IN_LOOP) for a
 * clean pass (DONE, no gate repair or stop, no review finding); PLAN_OMISSION (plan-check codes fired, the
 * attempt escalated for a missing spec, or a gate failed where only another task's files could fix it); LINT_CAUGHT_IN_LOOP (agent-lint caught it in the loop and
 * neither the gate nor the review failed afterwards); MODEL_DRIFT (the gate or the review failed
 * with no plan omission); NONE otherwise.
 */
export function attributeFault(signals: FaultSignals): TelemetryFaultAttribution {
  // v0.1.16: an invented verify_cmd that cannot run is the plan's fault, whatever else happened.
  if (signals.brokenToolchainOffMission === true) return 'PLAN_OMISSION'
  // v0.1.16: a clean pass carries no fault: a plan_waves call the orchestrator re-sent before this
  // plan was accepted is not an omission of the plan that ran (Seam Wave-2 T2 was charged one).
  if (signals.cleanPass === true) return signals.lintCaughtInLoop === true ? 'LINT_CAUGHT_IN_LOOP' : 'NONE'
  if ((signals.planCheckCodes ?? []).length > 0 || signals.missingSpecEscalation === true || signals.fixOutsideTargets === true) return 'PLAN_OMISSION'
  const failedLate = signals.gateFailed === true || signals.reviewFailed === true
  if (signals.lintCaughtInLoop === true && !failedLate) return 'LINT_CAUGHT_IN_LOOP'
  if (failedLate) return 'MODEL_DRIFT'
  return 'NONE'
}

export type FirstPassSignals = {
  status: TelemetryTaskStatus
  /** A `<worker>-gatefix` repair pass ran for the task. */
  gatefix: boolean
  /** Fix cycles the task's wave ran (review FAIL -> fix workers). */
  fixCycles: number
  /** The task's first review verdict. */
  reviewVerdict: TelemetryReviewVerdict
}

/** DONE with no gatefix, no fix cycle and a review PASS on cycle 1 (a SKIPPED review is no pass). */
export function firstPassYieldOf(signals: FirstPassSignals): boolean {
  return signals.status === 'DONE' && !signals.gatefix && signals.fixCycles === 0 && signals.reviewVerdict === 'PASS'
}

/** rework / total, clamped to [0, 1] and rounded to 4 places (0 when total is 0). */
export function reworkRatioOf(reworkTokens: number, totalTokens: number): number {
  if (!(totalTokens > 0) || !(reworkTokens > 0)) return 0
  return Math.round(Math.min(1, reworkTokens / totalTokens) * 10_000) / 10_000
}

/** The four optional FPY fields one task's final row carries. */
export type TaskQuality = Required<Pick<TelemetryOutcome, 'first_pass_yield' | 'rework_tokens' | 'rework_ratio' | 'fault_attribution'>>

/**
 * One call for the engine: the task's FPY fields from what it saw. `reworkTokens` is the billed
 * tokens of the task's gatefix and fix-worker attempts; `totalTokens` every billed token of the task
 * (first attempt included).
 */
export function taskQualityOf(input: FaultSignals & FirstPassSignals & { reworkTokens: number; totalTokens: number }): TaskQuality {
  const rework = Math.max(0, Math.round(input.reworkTokens))
  return {
    first_pass_yield: firstPassYieldOf(input),
    rework_tokens: rework,
    rework_ratio: reworkRatioOf(rework, input.totalTokens),
    fault_attribution: attributeFault({
      ...input,
      cleanPass: input.cleanPass ?? (input.status === 'DONE' && !input.gatefix && input.gateFailed !== true && input.reviewFailed !== true && input.reviewVerdict !== 'FAIL'),
    }),
  }
}

export type FpySummary = {
  /** Tasks whose final row carries first_pass_yield (one per mission_id + task_id). */
  attempts: number
  first_pass: number
  /** first_pass / attempts, 0 when there is none. */
  fpy: number
  rework_tokens: number
  /** Token-weighted: total rework over the tasks' total billed tokens, 0..1. */
  rework_ratio: number
  by_fault: Record<TelemetryFaultAttribution, number>
}

/**
 * v0.1.16: FPY over every run of one mission: each run's tasks count once (the last row of a task in
 * that run), so a re-run adds attempts instead of replacing the earlier run's.
 */
export function summarizeMissionFpy(attemptRuns: readonly { run: number; row: TelemetryOutcome }[], missionId: string): FpySummary {
  const runs = new Map<number, TelemetryOutcome[]>()
  for (const item of attemptRuns) if (item.row.mission_id === missionId) runs.set(item.run, [...(runs.get(item.run) ?? []), item.row])
  const by_fault: Record<TelemetryFaultAttribution, number> = { NONE: 0, PLAN_OMISSION: 0, MODEL_DRIFT: 0, LINT_CAUGHT_IN_LOOP: 0 }
  let attempts = 0
  let firstPass = 0
  let rework = 0
  let weighted = 0
  for (const rows of runs.values()) {
    const part = summarizeFpy(rows)
    attempts += part.attempts
    firstPass += part.first_pass
    rework += part.rework_tokens
    weighted += part.rework_ratio > 0 ? part.rework_tokens / part.rework_ratio : 0
    for (const key of Object.keys(by_fault) as TelemetryFaultAttribution[]) by_fault[key] += part.by_fault[key]
  }
  return { attempts, first_pass: firstPass, fpy: attempts === 0 ? 0 : firstPass / attempts, rework_tokens: rework, rework_ratio: weighted > 0 ? Math.min(1, rework / weighted) : 0, by_fault }
}

/**
 * FPY over outcomes rows. Legacy rows (no first_pass_yield) are skipped; a task seen twice keeps its
 * last row. A task's total is rework_tokens / rework_ratio when both are > 0, else the row's
 * total_billed_tokens.
 */
export function summarizeFpy(rows: readonly TelemetryOutcome[]): FpySummary {
  const byTask = new Map<string, TelemetryOutcome>()
  for (const row of rows) if (typeof row.first_pass_yield === 'boolean') byTask.set(`${row.mission_id}\u0000${row.task_id}`, row)
  const by_fault: Record<TelemetryFaultAttribution, number> = { NONE: 0, PLAN_OMISSION: 0, MODEL_DRIFT: 0, LINT_CAUGHT_IN_LOOP: 0 }
  let firstPass = 0
  let rework = 0
  let total = 0
  for (const row of byTask.values()) {
    if (row.first_pass_yield === true) firstPass++
    if (row.fault_attribution !== undefined) by_fault[row.fault_attribution]++
    const taskRework = row.rework_tokens ?? 0
    rework += taskRework
    total += taskRework > 0 && (row.rework_ratio ?? 0) > 0 ? taskRework / (row.rework_ratio as number) : Math.max(row.actual.total_billed_tokens, taskRework)
  }
  const attempts = byTask.size
  return {
    attempts,
    first_pass: firstPass,
    fpy: attempts === 0 ? 0 : firstPass / attempts,
    rework_tokens: rework,
    rework_ratio: total > 0 ? Math.min(1, rework / total) : 0,
    by_fault,
  }
}

// ---------------------------------------------------------------------------------------------
// The engine's recorder: attempts recorded as workers finish, finalized per wave or on a stop

export type AttemptArtifacts = {
  manifest: Record<string, unknown>
  result: Record<string, unknown>
  /** Repo-relative evidence for failure.json. */
  evidence: { result_log?: string; verify_log?: string }
}

export type StopSummary = { aborted: boolean; code: string; reason: string; taskId?: string; partialDiff?: (taskId: string) => string | undefined }

type Pending = { row: TelemetryOutcome; evidence: AttemptArtifacts['evidence']; reviewed: boolean }

/**
 * Keeps the attempts of the running mission until their wave settles. Every method is best effort
 * from the engine's side (the engine wraps calls): telemetry never decides or breaks a run.
 */
export class TelemetryRecorder {
  private readonly pending = new Map<string, Pending>()
  private readonly fixCycles = new Map<number, number>()
  private readonly quality = new Map<string, Partial<TaskQuality>>()

  constructor(
    readonly repoRoot: string,
    readonly missionId: string,
  ) {}

  /** Writes the attempt's manifest and result artifacts, and its provisional row (review SKIPPED). */
  async recordAttempt(row: TelemetryOutcome, artifacts: AttemptArtifacts): Promise<void> {
    writeTelemetryArtifact(this.repoRoot, row.mission_id, row.task_id, 'manifest.json', artifacts.manifest)
    const resultPath = join(artifactDirPath(this.repoRoot, row.mission_id, row.task_id), 'result.json')
    const previous = existsSync(resultPath) ? readJsonObject(resultPath) : undefined
    const attempts = typeof previous?.attempts === 'object' && previous.attempts !== null ? (previous.attempts as Record<string, unknown>) : {}
    writeTelemetryArtifact(this.repoRoot, row.mission_id, row.task_id, 'result.json', {
      record_id: row.record_id,
      task_id: row.task_id,
      latest_attempt: row.attempt,
      attempts: { ...attempts, [`a${row.attempt}`]: { record_id: row.record_id, actual: row.actual, ...artifacts.result } },
    })
    this.pending.set(row.record_id, { row, evidence: artifacts.evidence, reviewed: false })
    await appendTelemetryRows(this.repoRoot, [row])
  }

  /** The first review that covers an attempt sets its verdict (and, on FAIL, its category). */
  noteReview(wave: number, verdict: 'PASS' | 'FAIL', category: TelemetryFailureCategory): void {
    for (const item of this.pending.values()) {
      if (item.row.wave !== wave || item.reviewed) continue
      item.reviewed = true
      item.row = {
        ...item.row,
        review: {
          ...item.row.review,
          opus_verdict: verdict,
          failure_category: verdict === 'FAIL' && item.row.review.failure_category === 'NONE' ? category : item.row.review.failure_category,
        },
      }
    }
  }

  noteFixCycle(wave: number): void {
    this.fixCycles.set(wave, (this.fixCycles.get(wave) ?? 0) + 1)
  }

  /**
   * v0.1.16: the task's FPY fields (taskQualityOf). Call before the wave's flushWave (or a stop's
   * flushStopped): they land on the task's latest pending attempt row; a later call for the same
   * task overrides field by field.
   */
  noteQuality(taskId: string, quality: Partial<TaskQuality>): void {
    this.quality.set(taskId, { ...this.quality.get(taskId), ...quality })
  }

  /** The noted FPY fields on each task's highest pending attempt; the note is consumed. */
  private withQuality(items: readonly Pending[]): void {
    const latest = new Map<string, Pending>()
    for (const item of items) {
      const seen = latest.get(item.row.task_id)
      if (seen === undefined || item.row.attempt >= seen.row.attempt) latest.set(item.row.task_id, item)
    }
    for (const [taskId, item] of latest) {
      const quality = this.quality.get(taskId)
      if (quality === undefined) continue
      item.row = { ...item.row, ...quality }
      this.quality.delete(taskId)
    }
  }

  private take(filter: (item: Pending) => boolean): Pending[] {
    const out: Pending[] = []
    for (const [id, item] of this.pending) {
      if (!filter(item)) continue
      out.push(item)
      this.pending.delete(id)
    }
    return out
  }

  private withFixCycles(row: TelemetryOutcome): TelemetryOutcome {
    return { ...row, review: { ...row.review, fix_cycles: this.fixCycles.get(row.wave) ?? 0 } }
  }

  private writeFailure(item: Pending, reason: string, partialDiff: string | undefined): void {
    const row = item.row
    if (row.review.failure_category === 'NONE') return
    writeTelemetryArtifact(this.repoRoot, row.mission_id, row.task_id, 'failure.json', {
      record_id: row.record_id,
      failure_category: row.review.failure_category,
      status: row.actual.status,
      reason,
      ...(item.evidence.result_log === undefined ? {} : { result_log: item.evidence.result_log }),
      ...(item.evidence.verify_log === undefined ? {} : { verify_log: item.evidence.verify_log }),
      ...(partialDiff === undefined ? {} : { partial_diff: partialDiff }),
    })
  }

  /** A merged wave: its attempts are final with the review verdict and the wave's fix cycles. */
  async flushWave(wave: number): Promise<TelemetryOutcome[]> {
    const items = this.take(item => item.row.wave === wave)
    this.withQuality(items)
    const rows = items.map(item => (item.row = this.withFixCycles(item.row)))
    for (const item of items) this.writeFailure(item, item.row.review.failure_category === 'NONE' ? '' : `wave ${wave} merged after review ${item.row.review.opus_verdict}`, undefined)
    await appendTelemetryRows(this.repoRoot, rows)
    return rows
  }

  /**
   * A stopped run (BLOCKED / FAILED / ABORTED): every attempt still pending is finalized. On an
   * abort each row is `user_aborted_after_dispatch` with a SKIPPED review; otherwise the failing
   * task takes the stop's category, and a review with no actionable fix marks missing specs.
   */
  async flushStopped(stop: StopSummary): Promise<TelemetryOutcome[]> {
    const items = this.take(() => true)
    this.withQuality(items)
    const stopCategory = failureCategoryOfCode(stop.code)
    const noActionableFix = stop.code === 'REVIEW_FAILED' && /no actionable fix/.test(stop.reason)
    for (const item of items) {
      let row = this.withFixCycles(item.row)
      if (stop.aborted) {
        row = {
          ...row,
          user_aborted_after_dispatch: true,
          review: { ...row.review, opus_verdict: 'SKIPPED' as TelemetryReviewVerdict, failure_category: row.review.failure_category === 'NONE' ? 'ABORTED' : row.review.failure_category },
        }
      } else if (stop.taskId !== undefined && stop.taskId === row.task_id && row.review.failure_category === 'NONE') {
        row = {
          ...row,
          actual: { ...row.actual, status: row.actual.status === 'DONE' ? 'FAILED' : row.actual.status },
          review: { ...row.review, failure_category: stopCategory },
        }
      } else if (stop.taskId === undefined && row.review.failure_category === 'NONE' && stopCategory !== 'OUTCOME_MISS') {
        row = { ...row, review: { ...row.review, failure_category: stopCategory } }
      }
      if (noActionableFix) row = { ...row, escalated_for_missing_spec: true }
      item.row = row
      this.writeFailure(item, stop.reason, stop.partialDiff?.(row.task_id))
    }
    const rows = items.map(item => item.row)
    await appendTelemetryRows(this.repoRoot, rows)
    return rows
  }

  get pendingCount(): number {
    return this.pending.size
  }
}

export { telemetryRecordId }

// ---------------------------------------------------------------------------------------------
// Reading outcomes.jsonl (the calibrator and the failure promoter)

export type TelemetryReadResult = {
  /** Unique attempts, the last row of each record_id, in first-seen order. */
  rows: TelemetryOutcome[]
  /** v0.1.16: the latest run (highest run_seq) of each mission's terminal row, first-seen order; never counted as malformed. */
  missions: MissionOutcome[]
  /** v0.1.16: every valid mission line (one per run), file order. */
  mission_runs: MissionOutcome[]
  /**
   * v0.1.16: the attempt rows by run: `run` counts the mission's rows written before the attempt, so a
   * re-run (which reuses record ids) keeps its own rows; re-flushes within one run still collapse.
   */
  attempt_runs: { run: number; row: TelemetryOutcome }[]
  /** Non-empty lines read. */
  raw_lines: number
  malformed_lines: number
  duplicates_dropped: number
  /** `line N: ...` for every malformed line, in file order. */
  warnings: string[]
  missing: boolean
}

/**
 * Reads `outcomes.jsonl` line by line. A truncated or corrupt line, or one that fails
 * validateTelemetryOutcome, is counted and warned about (the caller decides whether that is fatal).
 * Re-flushes of one attempt collapse to its last row.
 */
export function readTelemetryOutcomes(path: string): TelemetryReadResult {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return { rows: [], missions: [], mission_runs: [], attempt_runs: [], raw_lines: 0, malformed_lines: 0, duplicates_dropped: 0, warnings: [], missing: true }
    throw new CswarmError('IO_ERROR', `cannot read ${path}: ${messageOf(error)}`)
  }
  const byId = new Map<string, TelemetryOutcome>()
  const byRun = new Map<string, { run: number; row: TelemetryOutcome }>()
  const runCount = new Map<string, number>()
  const warnings: string[] = []
  const runs: MissionOutcome[] = []
  let raw = 0
  let malformed = 0
  let valid = 0
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') return
    raw++
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      malformed++
      warnings.push(`line ${index + 1}: invalid JSON (${messageOf(error)})`)
      return
    }
    if (isMissionOutcomeLine(parsed)) {
      const mission = validateMissionOutcome(parsed)
      if (mission.ok) {
        runs.push(mission.value)
        runCount.set(mission.value.mission_id, (runCount.get(mission.value.mission_id) ?? 0) + 1)
      } else {
        malformed++
        warnings.push(`line ${index + 1}: mission row fails validation: ${mission.errors.slice(0, 3).join('; ')}`)
      }
      return
    }
    const check = validateTelemetryOutcome(parsed)
    if (!check.ok) {
      malformed++
      warnings.push(`line ${index + 1}: fails validation: ${check.errors.slice(0, 3).join('; ')}`)
      return
    }
    valid++
    // Map.set keeps the first position and the last content of a re-flushed attempt.
    byId.set(check.value.record_id, check.value)
    const run = runCount.get(check.value.mission_id) ?? 0
    byRun.set(`${run}\u0000${check.value.record_id}`, { run, row: check.value })
  })
  const latest = new Map<string, MissionOutcome>()
  for (const run of runs) {
    const kept = latest.get(run.mission_id)
    if (kept === undefined || run.run_seq >= kept.run_seq) latest.set(run.mission_id, run)
  }
  return { rows: [...byId.values()], missions: [...latest.values()], mission_runs: runs, attempt_runs: [...byRun.values()], raw_lines: raw, malformed_lines: malformed, duplicates_dropped: valid - byId.size, warnings, missing: false }
}
