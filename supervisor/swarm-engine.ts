// The swarm engine: drives one approved mission from planning to a merged, proven staging branch.
//
// Mode A (`runMission`): validate the mission, create the board and `swarm/<mission_id>`, let the
// Opus orchestrator measure tasks and plan waves (rolling over at most twice at its soft cap),
// then run the waves. Mode B (`runFromBoard`, `resume`, #13): resume a board killed in any phase
// (planning, coding, gates, merge queue, review, merging, final gates) from its last recorded step.
//
// Each wave: anchor check -> receipt refresh at the staging head (a task that no longer fits is
// re-planned by a fresh orchestrator) -> workers (same-tier starts staggered so siblings share the
// prompt cache; every spawn through the SpawnGate) -> mechanical post-worker gate (verify, commit
// only the edit targets) -> merges in task order -> proofs -> Opus review with mechanical overrides
// -> silent fix cycles -> MERGED. The engine itself never asks a model to decide anything the
// supervisor can check.
import { BLOCKER_SUMMARY_MAX_CHARS } from './transport'
import { contextFileRel, readFileIndex } from './preflight'
import { ORCHESTRATOR_MAX_TURNS, clipAtWord } from '../shared/task-audit'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { thrownText } from '../shared/safe-json'
import { ErrorClass, classOfCode } from '../shared/errors'
import { guardSwarmEvent } from '../shared/events'
import { heldAbortHint, isHeldForUser, isStatus, isTerminal } from '../shared/status'
import {
  clampCurrentAction,
  computeEffectiveReviewVerdict,
  mergeReviewRepair,
  normalizeReviewPacket,
  reviewVerdictNotes,
  reviewRepairDiscards,
  STAGING_STAGED_MAX,
  requiredAnchorIds,
  reviewFailureReasons,
  stripLineRange,
  taskModeOf,
  telemetryArtifactDir,
  telemetryRecordId,
  validateMissionPacket,
  verificationModeOf,
} from '../shared/schemas'
import type {
  AgentTokenLedgerEntry,
  AnchorProgress,
  FixDisposition,
  BoardState,
  BoardStatus,
  BoardWave,
  BudgetMeasurement,
  MeasurementMode,
  LedgerRole,
  MatrixEntry,
  RestatedRepairRow,
  MatrixStatus,
  MissionOutcome,
  MissionPacket,
  ProofContract,
  ProofSummaryFacts,
  StagingFacts,
  ReviewFix,
  ReviewPacket,
  ResultPacket,
  SwarmEvent,
  TaskMode,
  TaskPacket,
  TaskProgressRecord,
  TelemetryOutcome,
  TelemetryTaskStatus,
  WavePhase,
  WorkerBlockerKind,
} from '../shared/schemas'
import { formatTokenLedgerReport, initialUiState } from '../shared/ui-state'
import {
  appendBoardFacts,
  assertBoardTransition,
  assertBoardValid,
  boardExists,
  archiveIfTerminal,
  checkAnchorIntegrity,
  finalizeActiveLedger,
  initBoard,
  newRunId,
  projectBoardLog,
  runTokenTotals,
  isSupervisorAlive,
  supervisorStartOf,
  readBoard,
  rebuildBoardCache,
  recordZeroTokenStep,
  updateBoard,
  upsertLedgerEntry,
  withBoardLock,
  writeBoardAtomic,
} from './board-store'
import { ANTI_SLACK_CODES, addedLinesOfTargets, constraintsWaiveGate, isTestFilePath, isTestRunnerCommand, isUnverifiedFinalEdit, readLogForScan, readUnder } from './anti-slack'
import type { StubHit } from './anti-slack'
import { VerifyBaselineStore, calibrateVerifyBaseline, describeBaseline, gateBaselineMs, gateTimeoutBaselineMs } from './gates/calibrate'
import type { CalibrationDeps, CalibrationSource } from './gates/calibrate'
import { finalEditGate } from './gates/final-edit'
import type { Fail, Gate, GateTask } from './gates/gate'
import { lintGate } from './gates/lint'
import { runGates } from './gates/pipeline'
import type { GateJournal } from './gates/pipeline'
import { stubGate } from './gates/stub'
import { tamperGate } from './gates/tamper'
import { vacuousGate } from './gates/vacuous'
import { blockerReceipt, capResultPacket, truncateDeterministic } from './circuit-breaker'
import type { CappedResult } from './circuit-breaker'
import { DEFAULT_TIMEOUT_MS, runDeterministicCommand, stripVerifyNoise, toolchainEnv } from './deterministic-runner'
import { writeRunReport } from './html-report'
import { gateStopLesson, lessonExtensionsOf, needContextLesson, recordLesson, repoLessonsBlock, specReviewLesson, standardsReviewLesson, workerBlockerLesson } from './lessons-store'
import type { LessonInput } from './lessons-store'
import { dynamicReserveOf, measureTask, pinMeasurementMode } from './measure-task'
import type { FetchLike } from './measure-task'
import type { ActivityClock, RetryPolicy } from './runtime/activity'
import { gitStep, runGitOp } from './runtime/git'
import type { GitOp, GitOptions } from './runtime/git'
import { startVerifyGroupJournal } from './runtime/verify-activity'
import { HANDOFF_MAX_PASSES, HANDOFF_REMAINING_MAX_CHARS, handoffReceipt, handoffRunId, renderHandoffNote, shouldHandOff } from './exec/handoff'
import { validateMission } from './mission-validate'
import type { RedCheckResult } from './mutation-gate'
import { MUTANT_TIMEOUT_MAX_MS, STRATIFIED_BUDGET_MS, adaptiveMutantCap, redCheckTimeoutMs, changedEditTargets, findMutationSites, opaqueLinesOf, restoreFiles, runMicroMutation, runRedOnBaseCheck, selectStratifiedMutants, siteLabel, snapshotFiles, testFilesOf } from './mutation-gate'
import { NO_TESTS_SELECTED, breakingTestEditsAllowed, changedBetween, formatHits, replaySplit, runBaseRegressionReplay, wiringLogicMarkers } from './verification-hardening'
import type { LineHit } from './verification-hardening'
import {
  BOUNDED_ADVICE,
  VERIFY_LEDGER_HEADER,
  baseLedgerRows,
  ensureLedgerUnionMerge,
  filesSha256,
  formatRowProblems,
  modelRepairAdvice,
  parseVerifyLedger,
  pinnedFiles,
  readVerifyLedger,
  rowModelFile,
  seamCheckOf,
  seamRowsOf,
  serializeVerifyLedger,
  touchedFiles,
  touchedRowProblems,
  touchedRows,
  verifyLedgerCodeOf,
  verifyMutate,
  verifyRun,
  writeVerifyLedger,
} from './verify-ledger'
import type { RowStatus, RunLine, VerifyRow } from './verify-ledger'
import { isVerifyOutputPath, VERIFY_LEDGER_PATH } from '../shared/verify-paths'
import { missionAnchorTexts } from '../shared/breaking-edits'
import { MONOLITH_SLICE_TOKENS, estimateTokensOfBytes, fixEditSlices } from '../shared/edit-slices'
import { buildSymbolMap } from '../shared/symbol-index'
import type { EditSlice, EditSlices, Hunk } from '../shared/edit-slices'
import { DIRECT_PLANNER_DECISION, directPlanTask } from './direct-planner'
import {
  addWaiver,
  SAMPLED_ONLY,
  assuranceOfLog,
  changedNonTestFiles,
  commandSha256,
  coveredHashOf,
  loadProofLedger,
  markStale,
  recordIntegrationCheck,
  recordMutantResult,
  recordProofRun,
  recordSeamDeferral,
  stampVerifiedCommit,
  reusableEntry,
  isLayoutOrCopyFile,
  recordTaskCheck,
  saveProofLedger,
  stagingTreeId,
  summarizeProofLedger,
  taskAssurance,
  uncoveredFiles,
  unresolvedSeamDeferrals,
} from './proof-ledger'
import type { IntegrationCheck, ProofGate, ProofLedger, RunAssurance, SeamDeferral } from './proof-ledger'
import { waveSeamTargets } from './seam-deferral'
import type { SeamPlanTask } from './seam-deferral'
import { loadVerifiedPackets, writeBoundPackets } from './packet-store'
import type { VerifiedPackets } from './packet-store'
import { recordAdvisories, taskAdvisories } from './advisory-stats'
import { planWaves, receiptPath, recordPlanReceipt, replanRemainingWaves, workerIdOf } from './plan-waves'
import { PLANNER_MAX_ATTEMPTS, PLANNER_REASON_MAX_CHARS, PLANNER_TRANSIENT_RETRY, readPlanCheckpoint, revokePlanReceipts, runPlannerActivity } from './planner/activity'
import type { PlannerAttemptContext, PlannerAttemptEnd } from './planner/activity'
import { REANCHOR_FAILED_KIND, candidateOfPacket, reanchorSlicesAcross, reanchorTask } from './planner/normalize'
import type { NormalizeMeasure, ReanchorFailure } from './planner/normalize'
import { PLAN_VERIFY_CMD_PREEXISTING_RED, failingTestCasesOf, failingTestsOf, probeVerifyCommands, probedDurationMs } from './verify-probe'
import type { VerifyProbeAdvisory, VerifyProbeCache, VerifyProbeOptions } from './verify-probe'
import { hunksByPath } from './slice-drift'
import {
  FIX_DISPOSITIONS_MAX_BYTES,
  GATE_REPAIR_MAX_TURNS,
  REVIEW_REPAIR_MAX_ASKS,
  buildGateRepairPrompt,
  buildHandoffPrompt,
  buildHaikuGruntPrompt,
  buildOpusReviewerPrompt,
  buildOrchestratorPrompt,
  SCOPE_INLINE_MAX_BYTES,
  SCOPE_INLINE_MAX_FILES,
  buildReviewRepairPrompt,
  buildSonnetCoderPrompt,
  loadInjectedFiles,
  preInjectedOf,
  reviewRepairCause,
  scopeFilesText,
  waveReplanContextOf,
} from './prompts'
import type { AnchoredRanges, BuiltPrompt, MissionContext, OrchestratorCheckpoint, OrchestratorMode, ProofLogExcerpt, ScopeExtension } from './prompts'
import { SpawnGate } from './spawn-gate'
import { emptyExecutorFacts, emptyReviewFacts, FIX_DISPOSITION_KIND, OUTCOME_MATRIX_KIND, PROOF_FAILURE_KIND, reduceExecutorFacts, reduceReviewFacts, TASK_SIGNALS_KIND, TRIAGE_KIND } from './kernel/project'
import type { ExecutorFacts, ProofFailure, ReviewFacts, ReviewTriage, TaskSignals } from './kernel/project'
import { SEAM_SOURCE_MAX_BYTES, checkSeams, seamDriftLines } from './seam-check'
import type { SeamDrift } from './seam-check'
import { formatPlanScaffoldDigest, missionCorpusOf, preparePlanScaffold } from './plan-prep'
import { ONE_WAY_DOOR_CALLOUT, isOneWayDoor } from './spec-card'
import { classifyOneWayFile, classifyOneWayPath, judgeOneWayDoor, modelProves, oneWayModelRows, oneWayMutantGuidance, revertOutcome } from './one-way-proof'
import type { OneWayAudit, OneWayFile, OneWayModel, OneWayMutants, OneWayProofRun, OneWayProofs, OneWayRevert } from './one-way-proof'
import { loadAgentLintRules, runAgentLint } from './agent-lint'
import type { SpawnLease } from './spawn-gate'
import { CswarmError, PLUGIN_ROOT, ensureSwarmDir, shellQuote, git, isUsageWindowText, loadPolicy, messageOf, rateLimitReason, readFilePrefix, resolveRepoRoot, sha256Hex, writeFileAtomic } from './support'
import { confirmReceipt } from './property-receipt'
import type { ReceiptCheckInput, ReceiptVerdict } from './property-receipt'
import { auditDevopsFiles, devopsAuditKind, formatAuditDigest, isDevopsConfigPath } from './workflow-audit'
import type { AuditReport } from './workflow-audit'
import { TelemetryRecorder, appendMissionOutcome, classifyNeedContext, estimateModeOf, failureCategoryOfCode, failureCategoryOfReview, fileExtensionsOf, outcomesPath, readTelemetryOutcomes, summarizeMissionFpy, taskQualityOf } from './telemetry'
import type { AgentTransport, AgentTransportRequest, AgentTransportResult, ProgressPatch } from './transport'
import { buildLedgerEntry, cleanTitle, runAgentWithRetry } from './transport'
import type { AgentRetryOptions } from './transport'
import { hoistableTestFiles, splitFailingTests, testOwnershipOf } from './test-ownership'
import type { FailingOwner, FailingSplit, TestOwnership } from './test-ownership'
import {
  abortAndCleanupWorker,
  commitWorkerEditTargets,
  createWorkerWorktree,
  editTargetsFingerprint,
  finalizeWaveStagingHead,
  initStagingWorktree,
  listWorkerWorktreeIds,
  mergeWorkerIntoStaging,
  partialDiffPath,
  restoreCleanWorktree,
  worktreeChangedPaths,
  changedPathsIn,
  stagingWorktreePath,
  SUPERVISOR_COMMIT_CONFIG,
  sweepRedCheckWorktrees,
  teardownStagingWorktree,
  workerForkPoint,
} from './worktree-manager'
import { RESUME_DECISION, isInterrupted, resumePointOf, reviewResumeCycle, waveTasksMerged } from './kernel/index'
import type { ResumePoint } from './kernel/index'
import { judgeStagingMerges, recoverAtStart, recoverySummary, releaseFinishedStaging } from './kernel/recover'

/**
 * The longest a same-tier sibling waits for the tier leader's turn-1 prompt-cache write before it
 * starts anyway. The barrier opens as soon as the leader's first usage event arrives (its prompt is
 * processed and cached), or when the leader settles or errors.
 */
export const DEFAULT_CACHE_WARMUP_TIMEOUT_MS = 12_000
/** @deprecated the blind stagger was replaced by the warm-up barrier; kept as an alias. */
export const DEFAULT_CACHE_STAGGER_MS = DEFAULT_CACHE_WARMUP_TIMEOUT_MS
/** #232: soft-cap continuations one planning gets: every attempt after the planner activity's first. */
export const MAX_ORCHESTRATOR_ROLLOVERS = PLANNER_MAX_ATTEMPTS - 1
export const MAX_NEED_CONTEXT_RETRIES = 1
export const FIX_BATCH_SIZE = 3
export const ABORT_SIGNAL_FILE = 'abort.signal'
const ABORT_POLL_MS = 250
const PROGRESS_MESSAGE_MAX = 200
const CONTRACT_MAX_CHARS = 4_000
/** At most this many lessons are recorded from one failed review. */
const REVIEW_LESSONS_MAX = 6
/** v0.1.13 zero-trust proof-gate stops (red-on-base and the micro-mutator). */
// #218: the model repair advice lives in verify-ledger.ts (shared with the verify-models gate).
export { modelRepairAdvice }

export const PROOF_GATE_CODES = ['BUGFIX_MISSING_REGRESSION_TEST', 'BUGFIX_TEST_PASSED_ON_BASE', 'BUGFIX_RED_CHECK_INCONCLUSIVE', 'WEAK_TESTS_SURVIVED_ALL_MUTANTS', 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS'] as const
/**
 * v0.1.16: post-turn gate stops that earn one bounded in-worktree repair pass (`<workerId>-gatefix`)
 * when verify passed and the worker ended under its soft cap. UNCOVERED_CODE_NO_RULE is a run-level
 * gate (coverageGate) and is listed for the failure-category maps only.
 */
export const GATE_REPAIR_CODES: ReadonlySet<string> = new Set([
  'SURVIVING_MUTANT',
  'WEAK_TESTS_SURVIVED_ALL_MUTANTS',
  'TEST_TAMPER_FOCUS_OR_SKIP',
  'BASE_REGRESSION_BROKEN',
  'UNCOVERED_CODE_NO_RULE',
  'UNVERIFIED_FINAL_EDIT',
  'UNFINISHED_STUB_MARKER',
  'WORKFLOW_AUDIT_FAILED',
  'PROPERTY_VIOLATED',
  'VERIFY_LEDGER_STALE',
  'VERIFY_LEDGER_BROKEN',
  'VERIFY_LEDGER_RED_UNPROVEN',
  'ONE_WAY_DOOR_UNPROVEN',
  'ONE_WAY_DOOR_WAIVER_REFUSED',
  // v0.1.17 live run 24 (user choice "repair for the missing test"): verify green, no test catches the bug.
  'BUGFIX_TEST_PASSED_ON_BASE',
])
/**
 * The SDK's turn-limit error, whole: the CLI's "Reached maximum number of turns (N)", which the SDK
 * throws wrapped as "Claude Code returned an error result: <text>" (the live run's exact shape).
 */
/** v0.1.17 live gate (run 5): failing-test windows a turn-limit continuation may add to edit_slices. */
export const TURN_LIMIT_MAX_WINDOWS = 8
/**
 * v0.1.18: the most starting context a turn-limit / slice continuation may measure (the 4-turn budget
 * admits up to 79,424). Ten observed 4-turn repair passes measured 29.4k-46.5k and peaked 25.3k-37.4k,
 * each below its measured start: a bound seen in practice, not a proof.
 */
export const CONTINUATION_MAX_START_TOKENS = 65_000
const TURN_LIMIT_ERROR = /^(?:Claude Code returned an error result: )?Reached maximum number of turns \(\d+\)$/
/**
 * FIX-LIVE-5 / 5b: a gate-repair pass that ended on the SDK's max-turns error with no JSON in its
 * answer: the one ending that says nothing against its edits. undefined for every other ending (a
 * clean or soft-capped exit with prose, a malformed or present packet, a crash with no error text,
 * any other error, a blocker): those fail as before.
 */
export function packetlessRepairEnding(result: Pick<AgentTransportResult, 'outcome' | 'error' | 'blocker'>, capped: { ok: boolean; code?: string }): { maxTurns: true; detail: string } | undefined {
  if (capped.ok || capped.code !== 'NON_JSON_OUTPUT' || result.blocker !== undefined || result.outcome !== 'FAILED') return undefined
  return result.error !== undefined && TURN_LIMIT_ERROR.test(result.error.trim()) ? { maxTurns: true, detail: oneLine(result.error, 200) } : undefined
}
/**
 * v0.1.16 (100x): the verify-ledger gate stops. PROPERTY_VIOLATED: a touched block / seam model
 * failed (its counterexample is in the reason); the others: a touched row is STALE / FAIL (STALE),
 * BROKEN or never run (BROKEN), or its red was never proven (RED_UNPROVEN).
 */
export const VERIFY_LEDGER_GATE_CODES = ['PROPERTY_VIOLATED', 'VERIFY_LEDGER_STALE', 'VERIFY_LEDGER_BROKEN', 'VERIFY_LEDGER_RED_UNPROVEN'] as const
/** Gate stops charged to the verify step in telemetry: a failing verify, the anti-slacking checks and the proof gates. */
const VERIFY_GATE_CODES: ReadonlySet<string> = new Set(['VERIFY_FAILED', ...ANTI_SLACK_CODES, ...PROOF_GATE_CODES, ...VERIFY_LEDGER_GATE_CODES])
/** A cycle-2 review is skipped when the fix cycle left `_staging` unchanged without verified disputes, or a proof failed identically. */
export const REVIEW_STALLED_CODES = ['REVIEW_STALLED_NO_DIFF', 'REVIEW_STALLED_IDENTICAL_PROOF_FAILURE'] as const

export type DispositionVerdict = { finding_id: string; disposition?: FixDisposition; verified: boolean }

export function abortSignalPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', ABORT_SIGNAL_FILE)
}

/** `measurementMode`: the mode pinned for the run (#36); absent, it is pinned once from the other settings when the engine starts. */
export type MeasureSettings = { offlineFallback?: boolean; apiKey?: string; fetchImpl?: FetchLike; measurementMode?: MeasurementMode; clock?: ActivityClock; random?: () => number }

export type SwarmEngineOptions = {
  repoRoot: string
  transport: AgentTransport
  /**
   * Safety timeout of the per-tier warm-up barrier: same-tier siblings start once the tier's first
   * worker has committed its turn-1 prompt cache, or after this many ms. 0 starts them at once
   * (offline tests). Defaults to DEFAULT_CACHE_WARMUP_TIMEOUT_MS.
   */
  cacheWarmupTimeoutMs?: number
  /** @deprecated alias of cacheWarmupTimeoutMs. */
  cacheStaggerMs?: number
  signal?: AbortSignal
  onEvent?: (event: SwarmEvent) => void
  measure?: MeasureSettings
  policyPath?: string
  /** Turn SIGTERM / SIGINT into an orderly abort (the CLI sets this). */
  handleSignals?: boolean
  now?: () => Date
  /** The micro-mutation time budget (tests shrink it); defaults to STRATIFIED_BUDGET_MS. */
  mutationBudgetMs?: number
  /** A one-way revert mutant's per-check timeout (tests shrink it); defaults to the runner's. */
  revertTimeoutMs?: number
  /** One planning attempt's wall-clock deadline (a spec seam); defaults to PLANNING_ATTEMPT_TIMEOUT_MS. */
  planningAttemptTimeoutMs?: number
  /** v0.1.18: a fixed micro-mutation cap in place of the adaptive one (a spec seam: the measured baseline varies with load). */
  mutantCap?: number
  /**
   * v0.2 (#19): the TRANSIENT retry of every agent run (429, 529, overloaded, network). Absent, the
   * agent activity's MODEL_TRANSIENT_RETRY on the system clock; tests inject a virtual clock.
   */
  modelRetry?: { policy?: RetryPolicy; clock?: ActivityClock; random?: () => number }
  /**
   * v0.2 (#162): how the engine's own git writes run (the verify-ledger sync, the staging reset, a
   * fenced run's checkout, a retried run's worktree reset): async git activities with a timeout and
   * lock retry. Tests inject a fake binary or clock.
   */
  gitOptions?: GitOptions
  /** E10.6 (#29): the batch's verify calibration (runner, checkout helpers); tests inject fakes. */
  verifyCalibration?: Partial<CalibrationDeps>
  /** #201: a calibration's bounded wait for running verify and mutation runs (default CALIBRATION_EXCLUSIVE_WAIT_MS). */
  verifyCalibrationWaitMs?: number
  /**
   * E10.6 (#29): the clock that times the gate's own verify run (a spec seam for a loaded machine).
   * That timing sizes the gate's timeouts (with the calibration, the longer wins) and stands in for
   * the cap baseline of a command with no usable calibration.
   */
  verifyClock?: () => number
}

export type EngineResult = { status: BoardStatus; reason?: string; board: BoardState }

type StopKind = 'ABORTED' | 'FAILED' | 'BLOCKED' | 'NEEDS_USER'
class Stop extends Error {
  constructor(
    readonly kind: StopKind,
    readonly reason: string,
    readonly taskId?: string,
    /** Repo-relative log of the failing step (a verify log, a worker's result record). */
    readonly logPath?: string,
    /** NEEDS_USER (v0.1.16): what the person is asked. */
    readonly question?: string,
    /** v0.1.16 P0-3: only the plan can fix it (no gate repair pass). */
    readonly planFault = false,
  ) {
    super(reason)
  }
}

/** v0.2 (#19): the ledger id of a failed attempt that was retried (a TOKEN_ID: 64 chars at most). */
function retryRunId(runId: string, attempt: number): string {
  const suffix = `-try${attempt}`
  return `${runId.slice(0, 64 - suffix.length)}${suffix}`
}

/**
 * v0.2 (#19): the reason a run ends with once every attempt failed TRANSIENT: a TASK_FAULT, ended
 * FAILED rather than BLOCKED (a task's re-runs; a planner that failed before any wave stops the run).
 */
function retriesExhaustedReason(runId: string, result: AgentTransportResult): string {
  return `MODEL_RETRIES_EXHAUSTED: ${runId}: ${result.attempts ?? 1} attempts failed on a transient model error; the last: ${oneLine(result.error ?? 'no error text', 200)}`
}

/** v0.2 (#19): a task worktree as it was before an agent run: its HEAD and the bytes of every path with uncommitted work. */
export type WorktreeSnapshot = { head: string; files: Map<string, Buffer | null> }

async function snapshotWorktree(worktree: string): Promise<WorktreeSnapshot> {
  const head = git(worktree, ['rev-parse', '--verify', 'HEAD'])
  if (head.status !== 0) throw new CswarmError('GIT_FAILED', `cannot read HEAD of ${worktree}: ${head.stderr}`)
  return { head: head.stdout.toString('utf8').trim(), files: snapshotFiles(worktree, await changedPathsIn(worktree, [':(top)', ':(top,exclude).swarm'])) }
}

/**
 * v0.2 (#19): puts a task worktree back as it was before the run, so a retried attempt never builds
 * on a failed one's partial edits: HEAD and the index reset, untracked files cleaned (ignored ones,
 * the dependency caches, kept), then the run's starting uncommitted work written back.
 * #162: an async git activity (timeout, lock retry).
 */
export async function restoreWorktree(worktree: string, snapshot: WorktreeSnapshot, gitOptions: GitOptions = {}): Promise<void> {
  await runGitOp(resetWorktreeOp(worktree, snapshot.head), gitOptions)
  restoreFiles(worktree, snapshot.files)
}

// v0.2 (#162): the engine's own git writes, each a GitOp (supervisor/runtime/git): a hung git is
// killed past its timeout (ACTIVITY_TIMEOUT), a held index.lock is retried.

function* resetWorktreeOp(worktree: string, head: string): GitOp<void> {
  for (const args of [['reset', '--hard', '--quiet', head], ['clean', '-fdq', '-e', '.swarm']]) {
    const run = yield* gitStep(worktree, args)
    if (run.status !== 0) throw new CswarmError('GIT_FAILED', `git ${args[0]} in ${worktree} failed: ${run.stderr}`)
  }
}

/** Commits the staged verify ledger on `_staging`; a refused commit is unstaged. True when it committed. */
function* commitLedgerSyncOp(staging: string, message: string): GitOp<boolean> {
  yield* gitStep(staging, ['add', '--', VERIFY_LEDGER_PATH])
  const commit = yield* gitStep(staging, [...SUPERVISOR_COMMIT_CONFIG, 'commit', '--no-verify', '--quiet', '-m', message, '--', VERIFY_LEDGER_PATH])
  if (commit.status === 0) return true
  yield* gitStep(staging, ['reset', '--quiet', '--', VERIFY_LEDGER_PATH])
  return false
}

function* cleanStagingOp(staging: string): GitOp<void> {
  yield* gitStep(staging, ['reset', '--hard', '--quiet', 'HEAD'])
  yield* gitStep(staging, ['clean', '-fdq'])
}

/** Puts tracked paths back to the index (`--literal-pathspecs`: a path is never a glob). */
function* checkoutPathsOp(worktree: string, paths: readonly string[]): GitOp<void> {
  for (const path of paths) yield* gitStep(worktree, ['--literal-pathspecs', 'checkout', '--', path])
}

/**
 * v0.2 (#18, #34): a run its agent activity stopped failed; it was not a user abort. The stop names
 * ACTIVITY_TIMEOUT or ACTIVITY_IDLE (re-runnable FAILED) or ACTIVITY_TOKEN_BUDGET (a worker's token
 * budget: its first pass takes the turn-limit continuation, not the #35 handoff: the stop aborts the
 * session with no wrap-up turn, so there is no packet saying what is left).
 */
function activityStopReason(runId: string, result: AgentTransportResult): string {
  const stop = result.activityStop
  return stop === undefined ? '' : `${stop.code}: ${runId}: ${oneLine(stop.message, 300)}`
}

/** v0.1.16 wave-scoped review: what a wave's Opus review must PASS and what it defers. */
export type ReviewScope = { required: string[]; active: string[]; deferred: string[]; final: boolean }

/**
 * v0.1.16: an intermediate wave N < W is judged on the OC-* ids its waves 1..N deliver
 * (`active`), every INV-* and its runnable PR-* proofs; OC-* ids of later waves are `deferred`
 * (never judged, whether omitted or labelled DEFERRED / PENDING). The final wave W must PASS every
 * OC-*, INV-* and runnable PR-* explicitly.
 */
export function reviewScopeOf(board: Pick<BoardState, 'waves' | 'tasks' | 'outcome_anchor'>, wave: number, prs: readonly string[]): ReviewScope {
  const final = wave >= board.waves.length
  const all = board.outcome_anchor.must_be_true.map(item => item.id)
  const covered = new Set(board.waves.slice(0, wave).flatMap(entry => entry.task_ids.flatMap(id => board.tasks[id]?.satisfies_outcomes ?? [])))
  const active = final ? [...new Set(all)].sort(compareIds) : all.filter(id => covered.has(id)).sort(compareIds)
  const deferred = final ? [] : all.filter(id => !covered.has(id)).sort(compareIds)
  const invs = board.outcome_anchor.must_not_break.map(item => item.id)
  return { required: [...active, ...invs, ...prs], active, deferred, final }
}

/** v0.1.16: setup refusals where the run never started, so no mission row is written. */
const NOT_STARTED_CODES: ReadonlySet<string> = new Set(['BOARD_EXISTS', 'BOARD_NOT_PLANNED', 'BOARD_NOT_RESUMABLE', 'ALREADY_RUNNING'])

/** v0.1.16: the board's orchestrator tokens on the attempt rows' total_billed_tokens basis (fresh + cache read + cache write + output). */
/** The failure code a stop reason leads with (`VERIFY_FAILED: ...` -> `VERIFY_FAILED`). */
export function failureCodeOf(reason: string): string {
  const match = /^([A-Z][A-Z0-9_]{1,63}):/.exec(reason)
  return match?.[1] ?? 'BLOCKED'
}

/**
 * v0.1.16: writes one mission row. `base` is what earlier runs of the mission counted; the FPY and
 * rework fields cover every run's tasks, like tokens and rejections. Throws on a bad write: callers guard.
 */
async function writeMissionRow(repoRoot: string, missionId: string, base: { seq: number; rejections: number }, run: { runId?: string; orch: number; worker: number; total: number }, status: string, failureCode: string | null, at: Date): Promise<void> {
  const read = readTelemetryOutcomes(outcomesPath(repoRoot))
  // v0.1.17 audit: FPY and rework over THIS run's attempt rows only (those after the mission's earlier rows).
  const earlier = read.mission_runs.filter(row => row.mission_id === missionId).length
  const fpy = summarizeMissionFpy(read.attempt_runs.filter(item => item.run === earlier), missionId)
  await appendMissionOutcome(repoRoot, {
    record_kind: 'mission',
    mission_id: missionId,
    recorded_at: at.toISOString(),
    run_seq: base.seq,
    terminal_status: status as 'DONE',
    failure_code: status === 'DONE' ? null : failureCode,
    plan_check_rejections: base.rejections,
    orch_tokens: run.orch,
    first_pass_yield: fpy.attempts === 0 ? null : fpy.fpy,
    rework_tokens: Math.round(fpy.rework_tokens),
    ...(run.runId === undefined ? {} : { run_id: run.runId }),
    worker_tokens: run.worker,
    total_tokens: run.total,
  })
}

/** The tokens a mission row reports: the board's current run only (v0.1.17 audit), or zeros with no readable board. */
function runTokensOf(board: BoardState | undefined): { runId?: string; orch: number; worker: number; total: number } {
  if (board === undefined) return { orch: 0, worker: 0, total: 0 }
  return { ...(board.run_id === undefined ? {} : { runId: board.run_id }), ...runTokenTotals(board) }
}

/** v0.1.16: the base a new run of `missionId` starts from: the last row's run_seq + 1 and its cumulative plan-check rejections (tokens are per run since v0.1.17). */
function missionRunBase(repoRoot: string, missionId: string): { seq: number; rejections: number } {
  const runs = readTelemetryOutcomes(outcomesPath(repoRoot)).mission_runs.filter(row => row.mission_id === missionId)
  const prior = runs.reduce<MissionOutcome | undefined>((best, row) => (best === undefined || row.run_seq >= best.run_seq ? row : best), undefined)
  return prior === undefined ? { seq: 1, rejections: 0 } : { seq: prior.run_seq + 1, rejections: prior.plan_check_rejections }
}

export { finalizeActiveLedger } from './board-store'

/** Caps an agent tier runs under, from the budget policy. */
function capsFor(policy: ReturnType<typeof loadPolicy>['policy'], tier: string): { softCap: number; hardCap: number } {
  switch (tier) {
    case 'haiku':
      return { softCap: policy.haiku.softCap, hardCap: policy.haiku.hardCap }
    case 'sonnet':
      return { softCap: policy.sonnet.softCap, hardCap: policy.sonnet.hardCap }
    case 'opus_reviewer':
      return { softCap: policy.opus_reviewer.softCap, hardCap: policy.opus_reviewer.hardCap }
    default:
      return { softCap: policy.opus_orchestrator.softCap, hardCap: policy.opus_orchestrator.hardCap }
  }
}

type WorkerOutcome =
  | { kind: 'READY'; taskId: string; lease: SpawnLease }
  | { kind: 'NEED_CONTEXT'; taskId: string; missing: string[] }
  | { kind: 'STOP'; stop: Stop; blockerKind?: WorkerBlockerKind }
  /** v0.1.16: stopped before its first edit because a sibling hit a systemic blocker. */
  | { kind: 'CANCELLED'; taskId: string }

/** A wave sibling's cancel handle: its own abort, the lease once admitted, and whether it settled. */
type SiblingSlot = { taskId: string; controller: AbortController; lease?: SpawnLease; settled: boolean }

/** The abort reason of a sibling cancelled because another task of its wave stopped first (fail-fast). */
export const SIBLING_CANCEL_REASON = 'SIBLING_BLOCKED'
/** The board decision that marks a mission's one re-run (rerunFailed). */
export const RERUN_DECISION = 'RERUN'
/** A function, so TypeScript does not narrow a signal that another task may abort meanwhile. */
const isCancelled = (slot: SiblingSlot | undefined): boolean => slot?.controller.signal.aborted === true
export const PARTIAL_WAVE_MERGE_DECISION = 'PARTIAL_WAVE_MERGE'

/**
 * #131: wave N is at `phase` with every task merged (DONE). A wave's tasks are all DONE only once its
 * coding merged, so a stop there (phase BLOCKED) came from its review phase, which can resume.
 */
function reviewResumable(board: BoardState, wave: number, phase: WavePhase): boolean {
  return board.waves[wave - 1]?.phase === phase && waveTasksMerged(board, wave)
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    if (ms <= 0 || signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })

/** The sentence plan-check appends to every issue; it is addressed to the orchestrator, not the person. */
const PLAN_CHECK_ADVICE = /;?\s*fix the spec_card \(or contract\), re-measure and submit the plan again\.?$/

/** v0.1.16 audit P2-15: an over-budget measurement as text: the task, the overshoot, the sizes and the biggest file. */
export function describeSplit(id: string, measured: Record<string, unknown>): string {
  // v0.2 E7.2 (#62): a MUST_SPLIT from a task-level refusal (no over_by) names its reasons, not a budget.
  const refusals = Array.isArray(measured.refusals) ? (measured.refusals as { code?: unknown; message?: unknown }[]).filter(item => typeof item?.code === 'string' && typeof item?.message === 'string') : []
  if (refusals.length > 0 && measured.over_by === undefined) return `${id}: ${refusals.map(item => `${item.code as string}: ${item.message as string}`).join('; ')}`
  const pieces = Array.isArray(measured.largest_first_breakdown) ? (measured.largest_first_breakdown as { spec?: unknown }[]) : []
  const file = pieces.map(piece => piece?.spec).find((spec): spec is string => typeof spec === 'string' && spec !== '(framing)')
  const over = typeof measured.over_by === 'number' ? ` over by ${measured.over_by.toLocaleString('en-US')} tokens` : ' over budget'
  const sizes = typeof measured.measured_initial === 'number' && typeof measured.max_initial_allowed === 'number' ? ` (${measured.measured_initial.toLocaleString('en-US')} of ${measured.max_initial_allowed.toLocaleString('en-US')} allowed)` : ''
  // v0.1.17 audit: a sliced task's refusal carries measure-task's SLICE_WINDOW_TOO_WIDE guidance.
  const wide = Array.isArray(measured.warnings) ? (measured.warnings as unknown[]).find((item): item is string => typeof item === 'string' && item.startsWith('SLICE_WINDOW_TOO_WIDE: ')) : undefined
  return `${id}${over}${sizes}${file === undefined ? '' : `, largest ${file}`}${wide === undefined ? '' : `; ${wide}`}`
}

/**
 * v0.1.16 audit P2-15: the ONE place a thrown refusal becomes text; it never throws. A CswarmError
 * renders as `CODE: message` (string details appended); several PlanIssues as
 * `CODE1, CODE2 (N issues): first message (+N-1 more)` with the orchestrator-addressed advice stripped.
 */
export function describeRefusal(source: unknown): string {
  try {
    return describeRefusalUnsafe(source)
  } catch {
    return 'ERROR: [unprintable]'
  }
}

function describeRefusalUnsafe(source: unknown): string {
  // Integration: the one shared serializer (W1-A safeStringify via thrownText), never `[object Object]`.
  if (!(source instanceof CswarmError)) return `ERROR: ${thrownText(source)}`
  const details = Array.isArray(source.details) ? (source.details as unknown[]) : []
  const issues = details.filter((item): item is { code?: unknown; message: string } => typeof item === 'object' && item !== null && typeof (item as { message?: unknown }).message === 'string')
  if (issues.length === 0) {
    const strings = details.filter((item): item is string => typeof item === 'string' && item !== '')
    return `${source.code}: ${source.headline}${strings.length === 0 ? '' : `: ${strings.slice(0, 4).join('; ')}${strings.length > 4 ? ` (+${strings.length - 4} more)` : ''}`}`
  }
  const code = (issue: { code?: unknown }): string => (typeof issue.code === 'string' ? issue.code : source.code)
  const codes = [...new Set(issues.map(code))]
  const first = oneLine(issues[0]!.message.replace(PLAN_CHECK_ADVICE, ''), 240)
  if (issues.length === 1) return `${code(issues[0]!)}: ${first}`
  return `${codes.join(', ')} (${issues.length} issues): ${first} (+${issues.length - 1} more)`
}

/** #232: the board decision that keeps a planning stop's every reason (`PLAN_NEEDS_USER {from, attempts, reasons}`). */
export const PLAN_NEEDS_USER_DECISION = 'PLAN_NEEDS_USER'
/** The most characters a PLAN_NEEDS_USER stop reason keeps (the old PLAN_NOT_WRITTEN bound). */
const PLAN_NEEDS_USER_REASON_MAX = 500
/**
 * #232 review: the exact terminal command that re-runs a planning stop (the mod offers no re-run for
 * one). Every path is one single-quoted shell word, so `$`, backticks, `!` and spaces stay literal.
 */
export function planRerunCommand(repoRoot: string): string {
  return `node ${shellQuote(join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs'))} run --repo ${shellQuote(repoRoot)} --rerun-failed`
}
/**
 * #232 review: one planning attempt's wall-clock deadline. The orchestrator never had one (its turn
 * and context caps end it), so the planner activity gets the longest delay a timer holds, not its
 * 60-minute default: a timed-out attempt's session could still be cleaning up when the next began.
 */
export const PLANNING_ATTEMPT_TIMEOUT_MS = 2 ** 31 - 1
/**
 * #232 review: an attempt is one orchestrator session under one run id. The activity never re-runs
 * it (the session's own model retries handle a TRANSIENT failure), so no run id is used twice.
 */
export const PLANNING_ATTEMPT_RETRY: RetryPolicy = { ...PLANNER_TRANSIENT_RETRY, maxAttempts: 1 }
/** The classes a planning tool failure parks at once (design §3.3): only the user can clear them. */
const PLAN_TOOL_NEEDS_USER_CLASSES: ReadonlySet<string> = new Set([ErrorClass.SYSTEMIC, ErrorClass.PREREQUISITE])

/** The last refusal in time with the turn it came in and the run that received it. */
function describeLast(last: { runId: string; turn: number; max: number; text: string }): string {
  return `last refusal (turn ${last.turn} of ${last.max}, ${last.runId}): ${last.text}`
}

/** FIX-LIVE-1: at most 8 ids, then `+N more`, so a decision note stays bounded. */
function boundedIds(ids: readonly string[], max = 8): string {
  return ids.length <= max ? ids.join(', ') : `${ids.slice(0, max).join(', ')} +${ids.length - max} more`
}

function oneLine(text: string, max = PROGRESS_MESSAGE_MAX): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()
  return truncateDeterministic(flat === '' ? '-' : flat, max)
}

/**
 * The seam check's reader over the merged staging tree: a repo-relative path's first
 * SEAM_SOURCE_MAX_BYTES as UTF-8, undefined when the path is unsafe, missing or not a regular file.
 */
export function seamSourceReader(staging: string): (path: string) => string | undefined {
  return path => {
    const parsed = normalizeRepoPath(path, { allowLineRange: false, allowGlobs: false })
    if (!parsed.ok) return undefined
    try {
      return readFilePrefix(join(staging, parsed.filePath), SEAM_SOURCE_MAX_BYTES).toString('utf8')
    } catch {
      return undefined
    }
  }
}

export class SwarmEngine {
  readonly repoRoot: string
  private readonly transport: AgentTransport
  private readonly modelRetry: Pick<AgentRetryOptions, 'policy' | 'clock' | 'random'>
  private readonly warmupTimeoutMs: number
  private readonly onEvent: ((event: SwarmEvent) => void) | undefined
  private readonly measureSettings: MeasureSettings
  private readonly policyPath: string | undefined
  private readonly handleSignals: boolean
  private readonly now: () => Date
  private readonly mutationBudgetMs: number
  private readonly revertTimeoutMs: number | undefined
  private readonly planningAttemptTimeoutMs: number
  private readonly gitOptions: GitOptions
  private readonly fixedMutantCap: number | undefined
  private readonly controller = new AbortController()
  private readonly gate: SpawnGate
  private missionId = ''
  /** Set once DONE, NEEDS_USER or BLOCKED went out: a run ends with exactly one of them. */
  private terminalEmitted = false
  /**
   * #15: the executor facts as the board log holds them (TASK_SIGNALS, OUTCOME_MATRIX): each task's
   * latest accepted result packet signals (reviewer + seam check) and the latest reviewed status of
   * every anchor id. Changed only by folding an appended event (recordFacts), and replayed from the
   * log on resume, so a resumed run reads what the uninterrupted run would have.
   */
  private facts: ExecutorFacts = emptyExecutorFacts()
  /**
   * #220: the review facts as the board log holds them (TRIAGE, FIX_DISPOSITION, PROOF_FAILURE): the
   * pending $0 triage of the last review fix cycle with its fixers' dispositions, and the failed
   * PR-* proofs of the latest proof run. Changed only by folding an appended event, and replayed
   * from the log on resume, so a resumed review triages the fix cycle the killed run finished.
   */
  private reviewFacts: ReviewFacts = emptyReviewFacts()
  /** #15: executor-fact events this supervisor run appended (their idempotency keys count on from it). */
  private factCount = 0
  /** The orchestrator answers of the current planning run, for continuation checkpoints. */
  private disposers: (() => void)[] = []
  /** Zero-token outcome telemetry for the running mission (never decides anything). */
  private telemetry: TelemetryRecorder | undefined
  /** MUST_SPLIT verdicts per task id this supervisor measured, for telemetry's splits_before_admit. */
  private readonly splits = new Map<string, number>()
  /** The `<REPO_LESSONS>` block snapshotted once per wave: every agent of the wave gets the same bytes. */
  private lessonsSnapshot: { wave: number; block: string } | undefined
  /** `.swarm/proof-ledger.json`, loaded once the board exists (v0.1.13). */
  private proofLedger: ProofLedger | undefined
  private verificationMode: 'standard' | 'disabled' = 'standard'
  /** FIX-LIVE-4b: the inherited seam check whose failure stopped a task's last gate run (its repair may widen its scope). */
  private readonly inheritedFailures = new Map<string, InheritedFailure>()
  /** Set once this supervisor added (or re-attached) `.swarm/wt/_staging`: it releases it on every exit path. */
  private stagingOwned = false
  /** v0.1.16 Michelin: PLAN_CHECK_* codes a rejected plan_waves call named, by task id (FPY telemetry). */
  private readonly planCheckCodes = new Map<string, Set<string>>()
  /** v0.1.16: each verify_cmd's baseline dry run on the clean staging tree, once per mission. */
  private readonly verifyProbeCache: VerifyProbeCache = new Map()
  /** E10.9 (#32): the base's flaky test ids the verify probe found; red-on-base never counts a red only they explain. */
  private readonly verifyProbeQuarantine = new Set<string>()
  /** E10.6 (#29): each verify_cmd's calibrated baseline (median of 3 on a throwaway checkout) and the calibration lock. */
  private readonly verifyBaselines = new VerifyBaselineStore()
  private readonly verifyCalibration: Partial<CalibrationDeps> | undefined
  private readonly verifyCalibrationWaitMs: number | undefined
  private readonly verifyClock: () => number
  /** '' for a first run; '-rerun1' for the one re-run of a stopped wave (rerunFailed). */
  private runSuffix = ''
  /** #13: '-resume<N>' when this run resumes a killed one: its orchestrators get it, so the killed rows stay. */
  private resumeSuffix = ''
  /** #232: '-rerun1' when this run re-runs a planning stop (PLAN_NEEDS_USER): initial planning resumes from its receipts under it. */
  private planRerunSuffix = ''
  /** #232 review: SYSTEMIC / PREREQUISITE failures a planning tool raised, rethrown to the planner activity. */
  private readonly planToolFailures = new WeakSet<object>()
  /** v0.1.16: plan_waves calls refused with a PLAN_CHECK_* code this run, for the mission row. */
  private planRefusals = 0
  private missionRowWritten = false
  /** v0.1.16: this run's place in the mission's rows and the plan-check rejections earlier runs counted. */
  private runBase = { seq: 1, rejections: 0 }
  /** v0.1.17 audit: this supervisor run's id, on the board and on every ledger entry it starts. */
  private runId = ''
  /** v0.1.16 Michelin: what the engine saw per task for its FPY row (telemetry only, never a gate). */
  private readonly qualityFacts = new Map<string, QualityFacts>()
  /** v0.1.16 Michelin: fix task id -> the owner task ids whose files it fixes. */
  private readonly fixOwners = new Map<string, string[]>()
  /** v0.1.16 Michelin: the first review verdict of each wave. */
  private readonly firstReview = new Map<number, 'PASS' | 'FAIL'>()

  constructor(options: SwarmEngineOptions) {
    this.repoRoot = resolveRepoRoot(options.repoRoot)
    this.transport = options.transport
    this.modelRetry = options.modelRetry ?? {}
    this.gitOptions = options.gitOptions ?? {}
    this.warmupTimeoutMs = Math.max(0, options.cacheWarmupTimeoutMs ?? options.cacheStaggerMs ?? DEFAULT_CACHE_WARMUP_TIMEOUT_MS)
    this.onEvent = options.onEvent
    // #36: the measurement mode is pinned once, at the start, so exact and fallback never mix in a run.
    const measure = options.measure ?? {}
    this.measureSettings = { ...measure, measurementMode: measure.measurementMode ?? pinMeasurementMode(measure) }
    this.policyPath = options.policyPath
    this.handleSignals = options.handleSignals === true
    this.now = options.now ?? (() => new Date())
    this.mutationBudgetMs = options.mutationBudgetMs ?? STRATIFIED_BUDGET_MS
    this.revertTimeoutMs = options.revertTimeoutMs
    this.planningAttemptTimeoutMs = options.planningAttemptTimeoutMs ?? PLANNING_ATTEMPT_TIMEOUT_MS
    this.fixedMutantCap = options.mutantCap
    this.verifyCalibration = options.verifyCalibration
    this.verifyCalibrationWaitMs = options.verifyCalibrationWaitMs
    this.verifyClock = options.verifyClock ?? Date.now
    this.gate = new SpawnGate({ repoRoot: this.repoRoot, ...(options.policyPath === undefined ? {} : { policyPath: options.policyPath }) })
    if (options.signal?.aborted === true) this.controller.abort('ABORTED')
    else options.signal?.addEventListener('abort', () => this.abort(), { once: true })
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  /** Stops the run: agents are cancelled, worker worktrees saved as partial diffs, the board ends ABORTED. */
  abort(reason = 'ABORTED'): void {
    if (!this.controller.signal.aborted) this.controller.abort(reason)
  }

  // -------------------------------------------------------------------------------------------
  // Entry points

  /** Mode A: plan a validated mission from scratch, then run every wave. */
  async runMission(raw: unknown): Promise<EngineResult> {
    await this.healBoardFiles()
    this.startVerifyGroups()
    const check = validateMission(this.repoRoot, raw)
    if (!check.ok) throw new CswarmError('INVALID_MISSION', 'the mission packet is invalid', check.errors)
    const parsed = validateMissionPacket(raw)
    if (!parsed.ok) throw new CswarmError('INVALID_MISSION', 'the mission packet is invalid', parsed.errors)
    const mission = parsed.value
    this.missionId = mission.mission_id
    this.telemetry = new TelemetryRecorder(this.repoRoot, this.missionId)
    this.loadRunBase()
    this.runId = newRunId(this.now())
    await this.guardSetup(async () => {
      // A finished run's board is archived first, so consecutive missions never hit BOARD_EXISTS.
      await archiveIfTerminal(this.repoRoot, { now: this.now() })
      if (boardExists(this.repoRoot)) throw new CswarmError('BOARD_EXISTS', 'a board already exists; resume it with --from-board or abort it first')
      ensureSwarmDir(this.repoRoot)
      rmSync(abortSignalPath(this.repoRoot), { force: true })
      const board = await initBoard({ repoRoot: this.repoRoot, mission, supervisor_pid: process.pid, run_id: this.runId, ...(this.measureSettings.measurementMode === undefined ? {} : { measurement_mode: this.measureSettings.measurementMode }), now: this.now() })
      await initStagingWorktree(this.repoRoot, mission.mission_id, board.base_commit)
      // v0.1.16 (100x): parallel workers' verify/ledger.tsv rows merge line-wise (merge=union).
      ensureLedgerUnionMerge(this.repoRoot)
      this.stagingOwned = true
    })
    return this.supervise(async () => {
      const unprovable = await this.missionProofPreexistingRed(mission)
      if (unprovable !== undefined) throw unprovable
      const planned = (await this.directPlan(mission)) ? 'PLANNED' : await this.runOrchestrator(1, { kind: 'INITIAL' })
      if (planned !== 'PLANNED') throw planned
      this.emitPlanReady()
      await this.runWaves()
    })
  }

  /**
   * v0.1.17 re-run (user choice): one re-run of a fail-fast stop. The stopped wave is rewound to
   * "between waves" on the same staging branch (its merged waves kept), and only its unfinished tasks
   * run again, under `-rerun1` agent ids; waveBoundary re-measures every receipt at the staging head.
   * A FAILED run or a rate limit qualifies, and (#232) initial planning that ended PLAN_NEEDS_USER,
   * which plans again from its PLAN_RECEIPT checkpoint; a prerequisite blocker, a hard cap, a re-plan
   * after merged waves that wrote no plan, a wave that kept verified work, or a second re-run is
   * refused (RERUN_NOT_ALLOWED).
   */
  async rerunFailed(): Promise<EngineResult> {
    await this.healBoardFiles()
    this.startVerifyGroups()
    const board = readBoard(this.repoRoot)
    const refuse = (why: string): never => {
      throw new CswarmError('RERUN_NOT_ALLOWED', `${why}; /swarm-reset and stage the mission again`)
    }
    // v0.1.18: judged on the board under the lock too (two re-runs started together both passed a
    // check made before it, and both rewound); this early read only refuses before any setup.
    const judge = (current: BoardState): { code: string; wave: number; entry?: BoardWave; review?: true } => {
      const code = failureCodeOf(current.escalation?.reason ?? '')
      // #232: planning that wrote no plan in K attempts waits on the user, and is re-run from its checkpoint.
      const planStop = current.status === 'NEEDS_USER' && code === 'PLAN_NEEDS_USER'
      if (current.status !== 'FAILED' && !(current.status === 'BLOCKED' && code === 'RATE_LIMITED') && !planStop) refuse(`the run is ${current.status}${code === '' ? '' : ` (${code})`}: only a FAILED run, a rate limit or a planning stop is re-run`)
      if (current.decisions.some(item => item.decision.startsWith(`${RERUN_DECISION} `))) refuse('this mission was re-run once already')
      const wave = current.wave_number
      if (planStop) return wave === 0 && current.total_waves === 0 ? { code, wave } : refuse(`the re-plan after wave ${wave} wrote no plan; a re-run would resume past it`)
      // #36: a count_tokens outage at a wave boundary stopped before the next wave started: resume between waves.
      // #131: so did one while planning (no wave planned yet): runFromBoard plans again.
      if (code === 'UNKNOWN_RETRY' && (wave === 0 ? true : current.total_waves > wave && current.waves[wave - 1]?.phase === 'MERGED')) return { code, wave }
      const entry = current.waves[wave - 1]
      if (entry === undefined) return refuse('the run stopped before a wave ran')
      // #131: an outage in a review-phase fix cycle (every task of the stopped wave merged): resume its review.
      if (code === 'UNKNOWN_RETRY' && reviewResumable(current, wave, 'BLOCKED')) return { code, wave, entry, review: true }
      if (entry.task_ids.some(id => current.tasks[id]?.status === 'DONE')) refuse(`wave ${wave} kept verified work (PARTIAL_WAVE_MERGE)`)
      return { code, wave, entry }
    }
    judge(board)
    // #12: read-only here; the recovery itself runs in runFromBoard once the rewound board is claimed.
    await this.judgeUnrecordedMerges(board)
    this.adoptMeasurementMode(board)
    let raced: unknown
    await this.guardSetup(async () => {
      await updateBoard(
        this.repoRoot,
        draft => {
          let judged: ReturnType<typeof judge>
          try {
            judged = judge(draft)
          } catch (error) {
            // Refused like the early check: no setup ran, so no BLOCKED event and no outcome row.
            raced = error
            return
          }
          const { code, wave, entry, review } = judged
          const stoppedAs = draft.status
          if (review === true && entry !== undefined) {
            // The merged tasks (DONE) stay; the wave is reviewed again from its next cycle.
            draft.status = 'WAVE_ROLLOVER'
            const resumed = draft.waves[wave - 1]
            if (resumed !== undefined) {
              resumed.phase = 'REVIEWING'
              delete resumed.review_verdict
              delete resumed.verify_passed
            }
            delete draft.escalation
            draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${RERUN_DECISION} ${draft.run_id ?? 'run'}: wave ${wave} review from cycle ${reviewResumeCycle(draft, wave)} on ${draft.staging_branch} after ${code} (kept ${entry.task_ids.join(', ')})`, 600) })
            return
          }
          if (entry === undefined) {
            draft.status = wave === 0 ? 'APPROVED' : 'WAVE_ROLLOVER'
            delete draft.escalation
            // #131: an unplanned board is planned again, and plan-waves takes only a board as initBoard wrote it.
            if (draft.total_waves === 0) delete draft.anchor_progress
            draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${RERUN_DECISION} ${draft.run_id ?? 'run'}: from ${draft.staging_branch} before wave ${wave + 1} after ${code}`, 600) })
            return
          }
          draft.status = wave === 1 ? 'APPROVED' : 'WAVE_ROLLOVER'
          draft.wave_number = wave - 1
          const rewound = draft.waves[wave - 1]
          if (rewound !== undefined) {
            rewound.phase = 'QUEUED'
            rewound.review_cycles = 0
            delete rewound.review_verdict
            delete rewound.verify_passed
            delete rewound.merged_commit
          }
          for (const id of entry.task_ids) {
            const task = draft.tasks[id]
            if (task !== undefined) Object.assign(task, { status: 'QUEUED', current_action: '', turn: 0, step_context_tokens: 0 })
          }
          delete draft.escalation
          draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${RERUN_DECISION} ${draft.run_id ?? 'run'}: ${entry.task_ids.join(', ')} once more from ${draft.staging_branch} after ${code || stoppedAs}`, 600) })
        },
        { now: this.now() },
      )
    })
    if (raced !== undefined) throw raced
    this.runSuffix = '-rerun1'
    if (failureCodeOf(board.escalation?.reason ?? '') === 'PLAN_NEEDS_USER') this.planRerunSuffix = '-rerun1'
    return this.runFromBoard()
  }

  /**
   * v0.2 #12 (design §3.2, audit F33): start-up reconciliation of git with the board. Run only once
   * the board is claimed for this process and found resumable (v0.1.18: the board is claimed under
   * the lock before _staging is touched). A staging merge the board never recorded (the supervisor
   * died between the merge and its board write) is adopted when git proves it is its task's own
   * merge, and refused (STAGING_UNRECORDED_MERGE) otherwise; orphan workers and a dirty staging
   * worktree are cleaned, their work saved. What it changed is said on stderr and in a board decision.
   */
  private async recoverAtStart(board: BoardState): Promise<void> {
    const report = await recoverAtStart({ ...this.recoveryInputs(board), now: this.now })
    const summary = recoverySummary(report)
    if (summary !== '') process.stderr.write(`cswarm: start-up recovery: ${summary}\n`)
  }

  /** #228: start-up recovery of a finished board: the staging worktree its killed run left is removed (swarm/<id> stays). */
  private async releaseFinishedStaging(board: BoardState): Promise<void> {
    try {
      const removed = await releaseFinishedStaging({ repoRoot: this.repoRoot, board })
      if (removed !== undefined) process.stderr.write(`cswarm: start-up recovery: removed the finished run's staging worktree ${removed}\n`)
    } catch (error) {
      // Best effort, as the run's own release; the person is told.
      process.stderr.write(`cswarm: start-up recovery: could not remove .swarm/wt/_staging: ${oneLine(messageOf(error), 300)}; /swarm-reset removes it\n`)
    }
  }

  /** #12: the read-only part of recovery, before any setup: an unprovable unrecorded merge is refused. */
  private async judgeUnrecordedMerges(board: BoardState): Promise<void> {
    await judgeStagingMerges(this.recoveryInputs(board))
  }

  private recoveryInputs(board: BoardState): { repoRoot: string; board: BoardState; packets: TaskPacket[]; verifyOutputs: boolean } {
    let packets: TaskPacket[] = []
    try {
      packets = loadVerifiedPackets(this.repoRoot, board).packets
    } catch {
      // No verified packet: no merge can be proven, so an unrecorded one is refused.
    }
    let verifyOutputs = false
    try {
      verifyOutputs = !this.verificationDisabled()
    } catch {
      // An unreadable ledger proves nothing beside the edit targets.
    }
    return { repoRoot: this.repoRoot, board, packets, verifyOutputs }
  }

  /**
   * #36: a resumed mission measures in the mode recorded when it started, never a mix. A mission
   * pinned to exact counts is refused when this run cannot count (no key, or --offline-fallback).
   */
  private adoptMeasurementMode(board: BoardState): void {
    const recorded = board.measurement_mode
    if (recorded === undefined) return
    if (recorded === 'exact_count_tokens' && pinMeasurementMode(this.measureSettings) !== 'exact_count_tokens') {
      const why = this.measureSettings.offlineFallback === true ? '--offline-fallback is set' : 'ANTHROPIC_API_KEY is not set'
      throw new CswarmError('EXACT_COUNT_UNAVAILABLE', `mission ${board.mission.mission_id} was measured with exact count_tokens, but ${why}: resume it with the key (its receipts are never mixed with the bytes/2 fallback)`)
    }
    this.measureSettings.measurementMode = recorded
  }

  /**
   * v0.2 #13 (design §3.2): the one replay path. `run --from-board` and `run --rerun-failed` are its
   * aliases: a FAILED run (or a rate limit, or a planning stop) is re-run once (rerunFailed), any other board resumes.
   */
  async resume(): Promise<EngineResult> {
    await this.healBoardFiles()
    const board = readBoard(this.repoRoot)
    // #232: a planning stop (NEEDS_USER PLAN_NEEDS_USER) is re-run too; rerunFailed keeps its guards (wave 0, once).
    const planStop = board.status === 'NEEDS_USER' && failureCodeOf(board.escalation?.reason ?? '') === 'PLAN_NEEDS_USER'
    return board.status === 'FAILED' || board.status === 'BLOCKED' || planStop ? this.rerunFailed() : this.runFromBoard()
  }

  /**
   * Mode B: resume a board from wherever its run stands (#13: no phase whitelist). A run killed while
   * planning, coding, gating, in the merge queue, in review or in its final gates goes on from its last
   * recorded step (kernel/index.ts resumePointOf); a finished or stopped board is refused.
   */
  async runFromBoard(): Promise<EngineResult> {
    await this.healBoardFiles()
    this.startVerifyGroups()
    const board = readBoard(this.repoRoot)
    checkAnchorIntegrity(board)
    this.missionId = board.mission.mission_id
    this.telemetry = new TelemetryRecorder(this.repoRoot, this.missionId)
    this.loadRunBase()
    this.runId = newRunId(this.now())
    await sweepRedCheckWorktrees(this.repoRoot)
    // v0.1.18: never a second supervisor over a live one (another session resuming between waves).
    const otherSupervisor = (current: BoardState): void => {
      if (current.supervisor_pid !== undefined && current.supervisor_pid !== process.pid && isSupervisorAlive(current)) {
        throw new CswarmError('ALREADY_RUNNING', `mission ${current.mission.mission_id} is ${current.status} under live supervisor pid ${current.supervisor_pid}; /swarm-abort it first`)
      }
    }
    otherSupervisor(board)
    // #228: a finished board is refused below, but a supervisor killed between its DONE board write
    // and its own release left .swarm/wt/_staging: start-up removes it as that release would have.
    if (board.status === 'DONE') await this.releaseFinishedStaging(board)
    await this.judgeUnrecordedMerges(board)
    this.adoptMeasurementMode(board)
    // Set inside the setup below (TypeScript does not follow assignments made in a callback).
    let point = { kind: 'WAVES' } as ResumePoint
    await this.guardSetup(async () => {
      point = resumePointOf(board)
      // An unplanned board has no packets yet: planning writes them.
      if (point.kind !== 'PLAN') loadVerifiedPackets(this.repoRoot, board)
      ensureSwarmDir(this.repoRoot)
      // v0.1.18: the board is claimed under the lock before _staging is touched, so a refused resume
      // (ALREADY_RUNNING) never owns, and never tears down, a live supervisor's staging worktree.
      await this.transact(draft => {
        otherSupervisor(draft)
        draft.supervisor_pid = process.pid
        delete draft.supervisor_start_ticks
        Object.assign(draft, supervisorStartOf(process.pid))
      })
      rmSync(abortSignalPath(this.repoRoot), { force: true })
      // #12: git is reconciled with the board only now, claimed for this process and found resumable.
      await this.recoverAtStart(readBoard(this.repoRoot))
      await initStagingWorktree(this.repoRoot, this.missionId, board.base_commit, { reuseExisting: true })
      // v0.1.16 (100x): parallel workers' verify/ledger.tsv rows merge line-wise (merge=union).
      ensureLedgerUnionMerge(this.repoRoot)
      this.stagingOwned = true
      // #13: a killed run's agents carry ids of their own on resume, so its ledger entries stay.
      const interrupted = this.runSuffix === '' && isInterrupted(readBoard(this.repoRoot))
      if (interrupted) this.resumeSuffix = `-resume${readBoard(this.repoRoot).decisions.filter(item => item.decision.startsWith(`${RESUME_DECISION} `)).length + 1}`
      await this.transact(draft => {
        // v0.1.17 audit: a resume is a new run; the entries it starts carry this id, earlier ones keep theirs.
        draft.run_id = this.runId
        // #36: a board from before the pin gets this run's mode, kept by every later resume.
        if (draft.measurement_mode === undefined && this.measureSettings.measurementMode !== undefined) draft.measurement_mode = this.measureSettings.measurementMode
        // Judged again after recovery, which may have adopted merges the killed run never recorded.
        point = resumePointOf(draft)
        if (!interrupted) return
        const at = this.now().toISOString()
        // A killed supervisor never closed its agents' rows: their streamed totals are kept as partial.
        draft.agent_ledger = finalizeActiveLedger(draft.agent_ledger, 'ABORTED', at)
        // #131: plan-waves takes only a board as initBoard wrote it.
        if (point.kind === 'PLAN') delete draft.anchor_progress
        if (point.kind === 'WAVE') {
          for (const id of point.requeue) {
            const task = draft.tasks[id]
            if (task !== undefined) Object.assign(task, { status: 'QUEUED', current_action: '', turn: 0, step_context_tokens: 0 })
          }
        }
        const where = point.kind === 'PLAN' ? 'planning' : point.kind === 'WAVES' ? `after wave ${draft.wave_number}` : point.kind === 'WAVE' ? `wave ${point.wave} coding (queued again: ${point.requeue.join(', ') || 'none'})` : point.kind === 'MERGE' ? `wave ${point.wave} merging (its review passed)` : `wave ${point.wave} review from cycle ${point.cycle}`
        draft.decisions.push({ at, by: 'supervisor', decision: oneLine(`${RESUME_DECISION} ${this.runId}: ${draft.status} run resumed at ${where} on ${draft.staging_branch}`, 600) })
      })
      // No worker ran before planning: a resumed plan's workers keep their first-run ids.
      if (interrupted && point.kind !== 'PLAN') this.runSuffix = this.resumeSuffix
    })
    // The board as claimed and reconciled above (recovery may have changed it).
    const resumed = readBoard(this.repoRoot)
    // #15: a resumed run reads the facts the log recorded (never a blanket PASS for merged waves),
    // once here for every resume point (PLAN, WAVE, REVIEW, MERGE, the waves after and the final gates).
    const projected = projectBoardLog(this.repoRoot)
    this.facts = projected.executor_facts
    this.reviewFacts = projected.review_facts
    const resumeAt = point
    return this.supervise(async () => {
      if (resumeAt.kind === 'PLAN') {
        const planned = (await this.directPlan(resumed.mission)) ? 'PLANNED' : await this.runOrchestrator(1, { kind: 'INITIAL' })
        if (planned !== 'PLANNED') throw planned
      }
      if (resumed.wave_number === 0) this.emitPlanReady()
      if (resumeAt.kind === 'WAVE') {
        // The wave's receipts are measured again at the staging head its merged tasks moved.
        await this.waveBoundary(resumeAt.wave)
        await this.runWave(resumeAt.wave)
      }
      if (resumeAt.kind === 'REVIEW') await this.runWave(resumeAt.wave, resumeAt.cycle)
      if (resumeAt.kind === 'MERGE') await this.runWave(resumeAt.wave, resumeAt.cycle, { merging: true })
      await this.runWaves()
    })
  }

  // -------------------------------------------------------------------------------------------
  // Supervision: signals, abort file, final status

  private async supervise(body: () => Promise<void>): Promise<EngineResult> {
    this.watchAbort()
    try {
      await body()
      const board = readBoard(this.repoRoot)
      await this.recordMissionOutcome(board.status, board.status === 'DONE' ? null : failureCodeOf(board.escalation?.reason ?? board.status))
      return { status: board.status, board }
    } catch (error) {
      const stop = this.controller.signal.aborted ? new Stop('ABORTED', 'ABORTED: the run was stopped') : error instanceof Stop ? error : new Stop('BLOCKED', `INTERNAL_ERROR: ${messageOf(error)}`)
      try {
        return await this.finishStopped(stop)
      } finally {
        await this.recordMissionOutcome(stop.kind === 'ABORTED' ? 'ABORTED' : stop.kind === 'FAILED' ? 'FAILED' : stop.kind === 'NEEDS_USER' ? 'NEEDS_USER' : 'BLOCKED', failureCodeOf(stop.reason))
      }
    } finally {
      for (const dispose of this.disposers) dispose()
      this.disposers = []
      await this.releaseStaging()
      await this.releaseSupervisorPid()
    }
  }

  /**
   * v0.1.18: the very last step of a run (after the ledger, the report and the staging teardown):
   * the board stops naming this process, so a /swarm-reset or the next run may archive it. Until
   * then archiveTerminalBoard refuses SUPERVISOR_FINISHING.
   */
  private async releaseSupervisorPid(): Promise<void> {
    if (this.missionId === '' || !boardExists(this.repoRoot)) return
    try {
      await updateBoard(this.repoRoot, draft => {
        if (draft.supervisor_pid !== process.pid) return
        delete draft.supervisor_pid
        delete draft.supervisor_start_ticks
      })
    } catch {
      // Best effort: a pid that is gone reads as gone, and start_ticks tells a reused one apart.
    }
  }

  /**
   * v0.1.16: exactly one mission-level terminal row per supervise() run (DONE, FAILED, BLOCKED,
   * NEEDS_USER, ABORTED, incl. PLAN_NEEDS_USER): a mission stopped before dispatch writes no attempt
   * row, so without this the FPY ratchet never sees it. Telemetry only: a failed write changes nothing.
   * The mission's last row (highest run_seq) fixes this run's run_seq and the rejections earlier runs
   * counted. v0.1.17 audit: tokens are this run's only (ledger entries stamped with board.run_id), so
   * a row always matches the wake-up's token table. Unreadable telemetry leaves a first run.
   */
  private loadRunBase(): void {
    this.runBase = { seq: 1, rejections: 0 }
    this.missionRowWritten = false
    try {
      this.runBase = missionRunBase(this.repoRoot, this.missionId)
    } catch {
      // Telemetry never decides anything.
    }
  }

  /**
   * Writes this run's one mission row, at most once: the report calls it before rendering, supervise()
   * again on the way out (a no-op then). A run that ended before its row is written still gets one.
   */
  private async recordMissionOutcome(status: string, failureCode: string | null): Promise<void> {
    if (this.missionId === '' || this.missionRowWritten || !isStatus('board', status) || !isTerminal('board', status)) return
    this.missionRowWritten = true
    await this.telemetrySafe(async () => {
      let board: BoardState | undefined
      try {
        board = readBoard(this.repoRoot)
      } catch {
        // No readable board: this run reports no tokens.
      }
      await writeMissionRow(this.repoRoot, this.missionId, { ...this.runBase, rejections: this.runBase.rejections + this.planRefusals }, runTokensOf(board), status, failureCode, this.now())
    })
  }

  /**
   * v0.1.16: whatever way the run ends (DONE, FAILED, BLOCKED, NEEDS_USER, ABORTED, an uncaught
   * error, SIGINT / SIGTERM, a setup failure after the worktree was added), the supervisor that
   * added `.swarm/wt/_staging` releases it (`git worktree remove --force` + `prune`), so
   * `git checkout swarm/<id>` works in the repo at once. The `swarm/<id>` branch, the partial
   * diffs, board.json and proof-ledger.json stay; a resume re-adds the worktree from the branch.
   */
  private async releaseStaging(): Promise<void> {
    if (this.missionId === '' || !this.stagingOwned) return
    this.stagingOwned = false
    try {
      await teardownStagingWorktree(this.repoRoot, this.missionId)
    } catch {
      // Best effort: /swarm-reset still removes it.
    }
  }

  private watchAbort(): void {
    const file = abortSignalPath(this.repoRoot)
    const timer = setInterval(() => {
      if (existsSync(file)) this.abort('ABORT_SIGNAL_FILE')
    }, ABORT_POLL_MS)
    timer.unref?.()
    this.disposers.push(() => clearInterval(timer))
    if (this.handleSignals) {
      const onSignal = (): void => this.abort('SIGNAL')
      process.on('SIGTERM', onSignal)
      process.on('SIGINT', onSignal)
      this.disposers.push(() => {
        process.off('SIGTERM', onSignal)
        process.off('SIGINT', onSignal)
      })
    }
  }

  /**
   * v0.2 #22: verify process groups a SIGKILLed supervisor left running are killed, and this run's
   * own groups are journaled from here on, so the next start can do the same for them.
   */
  private startVerifyGroups(): void {
    const reap = startVerifyGroupJournal(this.repoRoot)
    // Said on stderr (stdout stays the command's): a start that killed processes is never silent.
    if (reap.killed.length > 0) process.stderr.write(`cswarm: killed ${reap.killed.length} leftover verify process group(s) of a dead supervisor: pgid ${reap.killed.join(', ')}\n`)
  }

  /**
   * v0.2 #10: a supervisor killed between a logged board write and its files left board.json and
   * milestone.json behind the log (hooks and doctor read board.json directly): they are rewritten
   * from the log under the board lock (breaking a dead supervisor's lock) before the run starts.
   */
  private async healBoardFiles(): Promise<void> {
    try {
      await rebuildBoardCache(this.repoRoot)
    } catch {
      // The board reads that follow report a broken board or a held lock.
    }
  }

  /**
   * A failure while a run is being set up (a board in the way, a staging worktree that cannot be
   * made) still ends with one BLOCKED event naming its code, so the Mod is never left waiting on a
   * supervisor that has already given up. The error is re-thrown for the CLI's exit status.
   */
  private async guardSetup(body: () => Promise<void>): Promise<void> {
    try {
      await body()
    } catch (error) {
      const code = error instanceof CswarmError ? error.code : 'INTERNAL_ERROR'
      const reason = `${/^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : 'INTERNAL_ERROR'}: ${oneLine(messageOf(error), 300)}`
      let boardStatus: BoardStatus | undefined
      try {
        boardStatus = boardExists(this.repoRoot) ? readBoard(this.repoRoot).status : undefined
      } catch {
        boardStatus = undefined
      }
      // v0.1.17 live (run 17): a setup stop after this run wrote its board ends that board BLOCKED;
      // left APPROVED, it read as an orphan with no supervisor.
      if (!NOT_STARTED_CODES.has(code) && boardStatus === 'APPROVED' && this.runId !== undefined) {
        try {
          await updateBoard(this.repoRoot, draft => {
            if (draft.run_id !== this.runId) return
            draft.status = 'BLOCKED'
            draft.escalation = { at: this.now().toISOString(), reason }
          }, { now: this.now() })
          boardStatus = readBoard(this.repoRoot).status
        } catch {
          // The BLOCKED event below still goes out.
        }
      }
      await this.releaseStaging()
      // v0.1.18: a setup that claimed the board for this process and stopped no longer names it.
      if (!NOT_STARTED_CODES.has(code)) await this.releaseSupervisorPid()
      // v0.1.16: a setup stop after the mission has a board is a terminal BLOCKED run; one refused before it starts (BOARD_EXISTS, BOARD_NOT_*) is not.
      if (!NOT_STARTED_CODES.has(code) && boardStatus !== undefined) await this.recordMissionOutcome('BLOCKED', failureCodeOf(reason))
      this.emitTerminalBlocked({ reason, code: failureCodeOf(reason), ...(boardStatus === undefined ? {} : { board_status: boardStatus }) })
      throw error
    }
  }

  /**
   * Ends a stopped run: the board ends ABORTED / FAILED / BLOCKED, every agent row still ACTIVE is
   * closed (PARTIAL_ON_ABORT), and exactly one BLOCKED event goes out carrying the failure code,
   * the failing task, its log and partial diff, and the board's final status. Never throws: a
   * board that cannot be written still gets its BLOCKED event.
   */
  private async finishStopped(stop: Stop): Promise<EngineResult> {
    const status: BoardStatus = stop.kind === 'ABORTED' ? 'ABORTED' : stop.kind === 'FAILED' ? 'FAILED' : stop.kind === 'NEEDS_USER' ? 'NEEDS_USER' : 'BLOCKED'
    const at = this.now().toISOString()
    let board: BoardState | undefined
    try {
      board = await this.transact(
        draft => {
          draft.status = status
          const wave = draft.waves[draft.wave_number - 1]
          if (wave !== undefined && wave.phase !== 'MERGED') wave.phase = 'BLOCKED'
          // A terminal board never shows a task still running: the faulting task FAILED, the rest ABORTED.
          for (const task of Object.values(draft.tasks)) {
            if (task.status === 'ACTIVE' || task.status === 'VERIFYING' || task.status === 'FIXING') {
              task.status = stop.kind !== 'ABORTED' && task.task_id === stop.taskId ? 'FAILED' : 'ABORTED'
              task.current_action = ''
            }
          }
          draft.agent_ledger = finalizeActiveLedger(draft.agent_ledger, stop.kind === 'ABORTED' ? 'ABORTED' : 'FAILED', at)
          draft.escalation = { at, reason: stop.reason, ...(stop.question === undefined ? {} : { question: stop.question }) }
          draft.anchor_progress = this.anchorProgress(draft)
        },
        { allowFromAborting: true },
      )
    } catch {
      try {
        board = readBoard(this.repoRoot)
      } catch {
        board = undefined
      }
    }
    const diff = stop.taskId === undefined ? undefined : partialDiffPath(this.repoRoot, stop.taskId)
    const diffPath = diff !== undefined && existsSync(diff) ? relative(this.repoRoot, diff) : undefined
    if (board !== undefined && board.wave_number > 0) await this.noteWaveQuality(board, board.wave_number, stop.kind === 'ABORTED' ? 'ABORTED' : 'FAILED')
    await this.telemetrySafe(recorder =>
      recorder.flushStopped({
        aborted: stop.kind === 'ABORTED',
        code: failureCodeOf(stop.reason),
        reason: stop.reason,
        ...(stop.taskId === undefined ? {} : { taskId: stop.taskId }),
        partialDiff: taskId => {
          const path = partialDiffPath(this.repoRoot, taskId)
          return existsSync(path) ? relative(this.repoRoot, path) : undefined
        },
      }),
    )
    this.saveLedger()
    // v0.1.16: the mission row first, so report.html shows this run's outcome.
    await this.recordMissionOutcome(status, failureCodeOf(stop.reason))
    if (board !== undefined) this.writeReport()
    const proofSummary = board === undefined ? undefined : this.proofSummary()
    const staging = board === undefined ? undefined : this.stagingFacts(board)
    if (stop.kind === 'NEEDS_USER' && !this.terminalEmitted) {
      // v0.1.16: the orchestrator's report_plan_blocker: the person answers, nothing ran.
      this.emit({ type: 'NEEDS_USER', question: stop.question ?? stop.reason, ...(staging === undefined ? {} : { staging }), ...(board === undefined ? {} : { anchor_progress: board.anchor_progress ?? this.anchorProgress(board) }) })
      if (board === undefined) throw new CswarmError('BOARD_MISSING', `the run stopped (${stop.reason}) and its board could not be read`)
      return { status: board.status, reason: stop.reason, board }
    }
    this.emitTerminalBlocked({
      reason: stop.reason,
      code: failureCodeOf(stop.reason),
      board_status: board?.status ?? status,
      ...(proofSummary === undefined ? {} : { proof_summary: proofSummary }),
      ...(staging === undefined ? {} : { staging }),
      ...(board === undefined ? {} : { anchor_progress: board.anchor_progress ?? this.anchorProgress(board) }),
      ...(stop.taskId === undefined ? {} : { task_id: stop.taskId }),
      ...(stop.logPath === undefined ? {} : { log_path: stop.logPath }),
      ...(diffPath === undefined ? {} : { partial_diff_path: diffPath }),
    })
    if (board === undefined) throw new CswarmError('BOARD_MISSING', `the run stopped (${stop.reason}) and its board could not be read`)
    return { status: board.status, reason: stop.reason, board }
  }

  /** One BLOCKED per run; a detail the schema refuses (an odd log path) is dropped by emit, never the event. */
  private emitTerminalBlocked(fields: { reason: string; code: string } & Record<string, unknown>): void {
    if (this.terminalEmitted || this.missionId === '') return
    this.emit({ type: 'BLOCKED', ...fields })
  }

  private throwIfAborted(): void {
    if (this.controller.signal.aborted) throw new Stop('ABORTED', 'ABORTED: the run was stopped')
    if (readBoard(this.repoRoot).status === 'ABORTING') {
      this.abort('BOARD_ABORTING')
      throw new Stop('ABORTED', 'ABORTED: the board was marked ABORTING')
    }
  }

  // -------------------------------------------------------------------------------------------
  // Board transactions

  /**
   * Read-modify-write of the board (and, with `packets`, the verified packets, re-bound on write) under the board lock.
   * A board another process marked ABORTING stays ABORTING until the engine itself ends it.
   */
  private async transact(
    mutate: (board: BoardState, packets: TaskPacket[]) => void,
    options: { packets?: boolean; allowFromAborting?: boolean } = {},
  ): Promise<BoardState> {
    return withBoardLock(this.repoRoot, () => {
      const previous = readBoard(this.repoRoot)
      const board = structuredClone(previous)
      const file = options.packets === true ? this.verifiedPackets(previous) : undefined
      const packets = file === undefined ? [] : structuredClone(file.packets)
      mutate(board, packets)
      if (previous.status === 'ABORTING' && board.status !== 'ABORTED' && options.allowFromAborting !== true) board.status = 'ABORTING'
      assertBoardTransition(previous, board)
      const now = this.now().toISOString()
      board.updated_at = Date.parse(now) < Date.parse(previous.updated_at) ? previous.updated_at : now
      checkAnchorIntegrity(board)
      // v0.1.16 audit P0-2: the one writer re-binds every packet to this mission and the next plan generation.
      // Validate before the writer bumps the generation, so a schema failure cannot leave the binding ahead of the board.
      assertBoardValid(board)
      if (file !== undefined) writeBoundPackets(this.repoRoot, { base_commit: file.base_commit, packets }, board)
      writeBoardAtomic(this.repoRoot, board)
      return board
    })
  }

  private async setTask(taskId: string, patch: Partial<TaskProgressRecord>, message?: string): Promise<TaskProgressRecord> {
    const board = await this.transact(draft => {
      const task = draft.tasks[taskId]
      if (task === undefined) throw new CswarmError('UNKNOWN_TASK', `task ${taskId} is not on the board`)
      Object.assign(task, patch.current_action === undefined ? patch : { ...patch, current_action: clampCurrentAction(patch.current_action) })
      if (task.turn > task.max_turns) task.turn = task.max_turns
      if (task.peak_step_context_tokens < task.step_context_tokens) task.peak_step_context_tokens = task.step_context_tokens
    })
    const task = board.tasks[taskId] as TaskProgressRecord
    this.emit({ type: 'PROGRESS', wave_number: task.wave, message: oneLine(message ?? `${taskId}: ${task.status}`), task })
    return task
  }

  private async recordLedger(entry: AgentTokenLedgerEntry): Promise<void> {
    await upsertLedgerEntry(this.repoRoot, entry, { now: this.now() })
  }

  /** Telemetry is evidence, never a gate: a write that fails is dropped, the run goes on. */
  /** v0.1.16 Michelin: one task's FPY facts (created on first use). */
  private qualityOf(taskId: string): QualityFacts {
    let facts = this.qualityFacts.get(taskId)
    if (facts === undefined) {
      facts = { gatefix: false, gateFailed: false, reviewFailed: false, fixCycles: 0, lintCaughtInLoop: false, missingSpecEscalation: false, reworkTokens: 0, totalTokens: 0 }
      this.qualityFacts.set(taskId, facts)
    }
    return facts
  }

  /** v0.1.16 Michelin: one worker or fixer attempt's tokens and signals; a fixer's tokens are its owners' rework. */
  private noteAttemptQuality(taskId: string, role: LedgerRole, result: AgentTransportResult, verdict: WorkerOutcome): void {
    const billed = billedOf(result.ledgerEntry)
    if (role === 'fix_worker') {
      const owners = this.fixOwners.get(taskId) ?? []
      for (const owner of owners) {
        const facts = this.qualityOf(owner)
        facts.reworkTokens += billed / owners.length
        facts.totalTokens += billed / owners.length
      }
      return
    }
    const facts = this.qualityOf(taskId)
    facts.totalTokens += billed
    const runs = result.verifyRuns ?? []
    if (runs.some(run => (run.lintCodes ?? []).length > 0) && runs[runs.length - 1]?.passed === true) facts.lintCaughtInLoop = true
    if (verdict.kind === 'NEED_CONTEXT' && verdict.missing.length === 0) facts.missingSpecEscalation = true
    if (verdict.kind === 'STOP' && verdict.stop.kind === 'FAILED') facts.gateFailed = true
  }

  /** v0.1.16 Michelin: the FPY fields of a wave's own tasks (fix tasks excluded), before its rows flush. */
  private async noteWaveQuality(board: BoardState, wave: number, status: TelemetryTaskStatus): Promise<void> {
    const ids = (board.waves[wave - 1]?.task_ids ?? []).filter(id => !this.fixOwners.has(id) && !/^fix-w\d+-c\d+-\d+$/.test(id))
    const first = this.firstReview.get(wave)
    await this.telemetrySafe(recorder => {
      for (const id of ids) {
        const facts = this.qualityOf(id)
        // A task no review finding named passed its first review even when a sibling's did not.
        const reviewVerdict = first === undefined ? 'SKIPPED' : facts.reviewFailed ? 'FAIL' : 'PASS'
        recorder.noteQuality(
          id,
          taskQualityOf({
            planCheckCodes: [...(this.planCheckCodes.get(id) ?? [])],
            lintCaughtInLoop: facts.lintCaughtInLoop,
            gateFailed: facts.gateFailed,
            reviewFailed: facts.reviewFailed,
            missingSpecEscalation: facts.missingSpecEscalation,
            fixOutsideTargets: facts.fixOutsideTargets === true,
            brokenToolchainOffMission: facts.brokenToolchainOffMission === true,
            status,
            gatefix: facts.gatefix,
            fixCycles: facts.fixCycles,
            reviewVerdict,
            reworkTokens: facts.reworkTokens,
            totalTokens: facts.totalTokens,
          }),
        )
      }
    })
  }

  private async telemetrySafe(fn: (recorder: TelemetryRecorder) => unknown): Promise<void> {
    const recorder = this.telemetry
    if (recorder === undefined) return
    try {
      await fn(recorder)
    } catch {
      // Best effort.
    }
  }

  /**
   * Every agent run goes through here: its ACTIVE row (0 tokens, LIVE_STREAM_ESTIMATE) is on the
   * board before the transport starts it, so a supervisor killed mid-run (SIGKILL, a lost host)
   * still leaves a row that `abort` / orphan cleanup closes as ABORTED / PARTIAL_ON_ABORT.
   */
  private async runAgent(input: AgentTransportRequest, onSent?: () => void): Promise<AgentTransportResult> {
    // v0.1.16: with verification on, a worker may also write verify/ledger.tsv and verify/models/*.model.mjs.
    let request: AgentTransportRequest = input.task !== undefined && !this.verificationDisabled() ? { ...input, verifyOutputs: true } : input
    // v0.1.18: a coder's failing run_verify names whose each failing test is (its own, a later task's, nobody's).
    if (request.task !== undefined && request.role === 'sonnet_coder' && request.testOwnership === undefined) {
      const ownership = this.testOwnershipFor(request.task.task_id, request.task.edit_targets)
      if (ownership !== undefined) request = { ...request, testOwnership: ownership }
    }
    const caps = capsFor(loadPolicy(this.policyPath).policy, request.prompt.tier)
    const active = buildLedgerEntry({
      request,
      counts: { fresh_input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
      source: 'LIVE_STREAM_ESTIMATE',
      lifecycle: 'ACTIVE',
      turns: 0,
      peak: 0,
      softCap: caps.softCap,
      hardCap: caps.hardCap,
      ...(request.maxTurns === undefined ? {} : { maxTurns: request.maxTurns }),
      startedAt: this.now().toISOString(),
    })
    await this.recordLedger(active)
    // v0.2 (#19): a TRANSIENT failure (429, 529, overloaded, network) is retried under the same run id;
    // each failed attempt keeps its own ledger row (`<id>-tryN`) and a MODEL_RETRY decision line. A
    // task's worktree is put back as it was before the run first, so no partial edit carries over.
    const snapshot = request.task === undefined ? undefined : await snapshotWorktree(request.cwd)
    let attempts = 0
    const transport: AgentTransport = {
      runAgent: async attempt => {
        attempts++
        if (attempts > 1 && snapshot !== undefined) await restoreWorktree(attempt.cwd, snapshot, { ...this.gitOptions, signal: this.controller.signal })
        return this.transport.runAgent(attempt)
      },
    }
    const running = runAgentWithRetry(transport, request, {
      ...this.modelRetry,
      onRetry: async previous => {
        if (previous.value !== undefined) await this.recordLedger({ ...previous.value.ledgerEntry, agent_run_id: retryRunId(request.agentRunId, previous.attempt) })
        await this.decide(`MODEL_RETRY ${request.agentRunId}: attempt ${previous.attempt} failed ${previous.failure.class} (${previous.failure.rule}): ${oneLine(previous.message, 200)}; attempt ${previous.attempt + 1} starts`)
      },
    }).catch((error: unknown) => {
      // Every attempt threw TRANSIENT: a TASK_FAULT that ends FAILED, never a BLOCKED mission stop.
      if (error instanceof CswarmError && error.code === 'MODEL_RETRIES_EXHAUSTED') throw new Stop('FAILED', `MODEL_RETRIES_EXHAUSTED: ${oneLine(error.message, 200)}`, request.taskId)
      throw error
    })
    onSent?.()
    return running
  }

  // -------------------------------------------------------------------------------------------
  // Events

  /**
   * Never fatal: an event that fails validation (or the size cap) is logged to stderr and replaced
   * by a minimal valid one, so the run goes on and a terminal event still reaches the wire. Only
   * when not even a minimal event can be built (an invalid mission id) does a terminal event throw.
   */
  private emit(event: Record<string, unknown> & { type: SwarmEvent['type'] }): void {
    const full = { at: this.now().toISOString(), mission_id: this.missionId, ...event }
    const guarded = guardSwarmEvent(full)
    if (guarded.degraded) {
      const outcome = guarded.event === null ? 'dropped it' : `emitted a minimal ${guarded.event.type} instead`
      try {
        process.stderr.write(`cswarm: the engine built an invalid ${event.type} event (${guarded.errors.slice(0, 5).join('; ')}); ${outcome}\n`)
      } catch {
        // Logging never breaks the run.
      }
    }
    if (guarded.event === null) {
      // Only a non-terminal event may be dropped: a run never ends without its terminal event.
      if (event.type === 'DONE' || event.type === 'NEEDS_USER' || event.type === 'BLOCKED') {
        throw new CswarmError('INTERNAL_ERROR', `the engine built an invalid ${event.type} event`, guarded.errors)
      }
      return
    }
    const sent = guarded.event
    if (sent.type === 'DONE' || sent.type === 'NEEDS_USER' || sent.type === 'BLOCKED') this.terminalEmitted = true
    try {
      this.onEvent?.(sent)
    } catch {
      // An event sink never breaks the run.
    }
  }

  private emitPlanReady(): void {
    const board = readBoard(this.repoRoot)
    const tasks = board.waves.flatMap(wave => wave.task_ids.map(id => board.tasks[id] as TaskProgressRecord))
    this.emit({
      type: 'PROGRESS',
      wave_number: 0,
      message: oneLine(`plan ready: ${tasks.length} task(s) in ${board.total_waves} wave(s) on ${board.staging_branch}`),
      plan: {
        staging_branch: board.staging_branch,
        total_waves: board.total_waves,
        waves: board.waves.map(wave => ({ wave_number: wave.wave_number, task_ids: wave.task_ids })),
        tasks,
      },
      deterministic_steps: board.deterministic_zero_token_steps,
    })
  }

  private emitWave(wave: number, phase: WavePhase, message: string, extra: Record<string, unknown> = {}): void {
    this.emit({ type: 'PROGRESS', wave_number: wave, wave_phase: phase, message: oneLine(message), ...extra })
  }

  private async setWavePhase(wave: number, phase: WavePhase, status?: BoardStatus): Promise<BoardState> {
    return this.transact(draft => {
      const entry = draft.waves[wave - 1]
      if (entry === undefined) throw new CswarmError('INTERNAL_ERROR', `wave ${wave} does not exist`)
      entry.phase = phase
      if (status !== undefined) draft.status = status
    })
  }

  // -------------------------------------------------------------------------------------------
  // Mission context and helpers

  /** The $0 workflow audit of the .github/ and CODEOWNERS files a wave changed, in the staging tree (undefined: none). */
  private auditWaveDevops(waveBase: string, stagingBranch: string): AuditReport | undefined {
    const out = git(this.repoRoot, ['diff', '--name-only', '--no-renames', '--diff-filter=AMR', `${waveBase}...${stagingBranch}`])
    if (out.status !== 0) return undefined
    const files = out.stdout.toString('utf8').split('\n').filter(path => path !== '' && devopsAuditKind(path) !== undefined)
    return files.length === 0 ? undefined : auditDevopsFiles(stagingWorktreePath(this.repoRoot), files, { touched: true })
  }

  /** v0.1.16: `.swarm/context/<mission_id>-context.md`, as propose_mission hydrated it, or undefined. */
  private hydratedContext(): string | undefined {
    try {
      const text = readFileSync(join(this.repoRoot, ...contextFileRel(this.missionId).split('/')), 'utf8')
      return text.trim() === '' ? undefined : text
    } catch {
      return undefined
    }
  }

  private missionContext(board: BoardState): MissionContext {
    const m = board.mission
    const a = board.outcome_anchor
    return {
      mission_id: m.mission_id,
      goal: m.goal,
      scope: m.scope,
      non_goals: m.non_goals,
      constraints: m.constraints,
      acceptance: m.acceptance,
      ...(m.merge_cmd === undefined ? {} : { merge_cmd: m.merge_cmd }),
      // The mode the gates really run in, so a brief that merely says "no verification" never drops the model block.
      verification_mode: verificationModeOf(m),
      outcome_anchor: { final_outcome_summary: a.final_outcome_summary, must_be_true: a.must_be_true, must_not_break: a.must_not_break },
    }
  }

  /**
   * The wave's `<REPO_LESSONS>` block, read from `.swarm/lessons.jsonl` the first time the wave
   * asks and reused for the rest of it (orchestrator re-plan, workers, fixers, reviewer), so a
   * lesson learned mid-wave reaches the next wave, and siblings share one prompt prefix.
   */
  private lessonsForWave(wave: number): string {
    if (this.lessonsSnapshot?.wave === wave) return this.lessonsSnapshot.block
    let extensions: string[] = []
    try {
      const board = readBoard(this.repoRoot)
      const ids = new Set(board.waves[wave - 1]?.task_ids ?? [])
      extensions = lessonExtensionsOf(this.verifiedPackets().packets.filter(packet => ids.has(packet.task_id)).flatMap(packet => packet.edit_targets))
    } catch {
      extensions = []
    }
    const block = repoLessonsBlock(this.repoRoot, extensions)
    this.lessonsSnapshot = { wave, block }
    return block
  }

  /** Records a lesson at $0. Lessons are advice: a failure here never touches the run. */
  private async learn(input: LessonInput | undefined, taskId?: string): Promise<void> {
    if (input === undefined) return
    try {
      await recordLesson(this.repoRoot, taskId === undefined ? input : { ...input, task_id: taskId }, { now: this.now() })
    } catch {
      // recordLesson never throws; this guard keeps it that way.
    }
  }

  // -------------------------------------------------------------------------------------------
  // The proof ledger (v0.1.13)

  /** The run's proof ledger: loaded on first use from `.swarm/proof-ledger.json` when it is this mission's and untracked, else fresh. */
  private ledger(): ProofLedger {
    if (this.proofLedger === undefined) {
      const board = readBoard(this.repoRoot)
      const ledger = loadProofLedger(this.repoRoot, board.mission.mission_id, board.outcome_anchor.anchor_hash)
      // v0.1.14: the mode comes only from the anchor-checked mission, never from the file on disk
      // (code a worker wrote may have run before this load). "no verification" is stamped, never hidden.
      this.verificationMode = verificationModeOf(board.mission)
      if (this.verificationMode === 'disabled') {
        ledger.verification_mode = 'disabled'
        ledger.summary_verdict = 'NOTHING_WAS_VERIFIED'
      } else {
        delete ledger.verification_mode
        delete ledger.summary_verdict
      }
      // Coverage is judged from this run's task checks: a file that dropped them gets an empty list.
      ledger.task_checks ??= []
      this.proofLedger = ledger
    }
    return this.proofLedger
  }

  /** Was verification turned off in the brief ("no verification")? */
  private verificationDisabled(): boolean {
    this.ledger()
    return this.verificationMode === 'disabled'
  }

  /** Writes the ledger (0600, atomic). A failed write keeps the in-memory ledger authoritative for this run. */
  private saveLedger(): void {
    if (this.proofLedger === undefined) return
    try {
      saveProofLedger(this.repoRoot, this.proofLedger)
    } catch {
      // Evidence, never a gate.
    }
  }

  private waive(scopeId: string, gate: ProofGate, reason: string, excusedFiles?: readonly string[]): void {
    addWaiver(this.ledger(), { scope_id: scopeId, gate, reason, ...(excusedFiles === undefined || excusedFiles.length === 0 ? {} : { excused_files: [...excusedFiles] }) })
  }

  /** The ledger's headline for the DONE / BLOCKED event, or undefined before a board exists. */
  private proofSummary(): ProofSummaryFacts | undefined {
    try {
      const board = readBoard(this.repoRoot)
      return summarizeProofLedger(this.ledger(), board.outcome_anchor.proof_contract.filter(proof => proof.type !== 'manual_check'), this.stagingVerifyRows(board.staging_branch))
    } catch {
      return undefined
    }
  }

  /** v0.1.16 (100x): the verify-ledger rows committed on the staging branch ([] when it has none or they do not parse). */
  private stagingVerifyRows(branch: string): VerifyRow[] {
    const out = git(this.repoRoot, ['show', `${branch}:${VERIFY_LEDGER_PATH}`])
    if (out.status !== 0) return []
    const parsed = parseVerifyLedger(out.stdout.toString('utf8'))
    return parsed.errors.length > 0 ? [] : parsed.rows
  }

  /** The staging branch's git state for a terminal event (FEAT-12); undefined if git cannot tell. */
  private stagingFacts(board: Pick<BoardState, 'staging_branch' | 'base_branch' | 'base_commit'>): StagingFacts | undefined {
    try {
      return stagingFactsOf(this.repoRoot, board)
    } catch {
      return undefined
    }
  }

  /** `.swarm/report.html` for a run that just ended (0600, self-contained). Best effort. */
  private writeReport(): void {
    try {
      writeRunReport(this.repoRoot)
    } catch {
      // The report is a convenience; the board is the record.
    }
  }

  private stagingHead(): string {
    const out = git(this.repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/swarm/${this.missionId}^{commit}`])
    const head = out.stdout.toString('utf8').trim()
    if (out.status !== 0 || head === '') throw new CswarmError('STAGING_BRANCH_MISSING', `swarm/${this.missionId} does not exist`)
    return head
  }

  private packetOf(taskId: string): TaskPacket {
    const packet = this.verifiedPackets().packets.find(item => item.task_id === taskId)
    if (packet === undefined) throw new CswarmError('UNKNOWN_TASK', `task ${taskId} has no packet`)
    return packet
  }

  /**
   * v0.1.17 live run 20 (PLAN_NOT_WRITTEN; the refused tries were kept nowhere): each planning call,
   * its tasks' shape (ids, mode, targets, slices, contract size) and its outcome, one JSON line in
   * `.swarm/logs/<orchestrator run>-attempts.jsonl`. Best effort: logging never fails planning.
   */
  private recordPlanAttempt(runId: string, turn: number, tool: 'measure_task' | 'submit_plan', tasks: readonly Record<string, unknown>[], answer: string, refused: boolean): void {
    try {
      const shape = tasks.map(task => ({
        task_id: task.task_id,
        task_mode: task.task_mode,
        edit_targets: task.edit_targets,
        depends_on: task.depends_on,
        contract_words: typeof task.contract === 'string' ? task.contract.split(/\s+/).filter(word => word !== '').length : undefined,
        ...(typeof task.edit_slices === 'object' && task.edit_slices !== null ? { edit_slices: Object.fromEntries(Object.entries(task.edit_slices as Record<string, unknown>).map(([path, list]) => [path, Array.isArray(list) ? list.map(slice => `${String((slice as { start_line?: unknown }).start_line)}-${String((slice as { end_line?: unknown }).end_line)}`) : list])) } : {}),
      }))
      const dir = join(this.repoRoot, '.swarm', 'logs')
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, `${runId}-attempts.jsonl`), `${JSON.stringify({ at: this.now().toISOString(), turn, tool, refused, tasks: shape, answer: answer.slice(0, 1_500) })}\n`)
    } catch {
      // diagnostics only
    }
  }

  /**
   * v0.1.17 live run 23: a task that edits only test files and depends (transitively) on tasks that
   * edit source files proves those tasks' fix. Returns their source files and ids, else undefined.
   */
  private dependencyFixOf(board: BoardState, packet: TaskPacket): { sources: string[]; targets: string[]; taskIds: string[] } | undefined {
    if (packet.edit_targets.length === 0 || !packet.edit_targets.every(isTestFilePath) || packet.depends_on.length === 0) return undefined
    const byId = new Map(this.verifiedPackets(board).packets.map(item => [item.task_id, item]))
    const seen = new Set<string>()
    const queue = [...packet.depends_on]
    const sources = new Set<string>()
    const targets = new Set<string>()
    const taskIds: string[] = []
    while (queue.length > 0) {
      const id = queue.shift() as string
      if (seen.has(id)) continue
      seen.add(id)
      const dep = byId.get(id)
      if (dep === undefined) continue
      const own = dep.edit_targets.filter(path => !isTestFilePath(path))
      if (own.length > 0) taskIds.push(id)
      for (const path of own) sources.add(path)
      for (const path of dep.edit_targets) targets.add(path)
      queue.push(...dep.depends_on)
    }
    return sources.size === 0 ? undefined : { sources: [...sources].sort(), targets: [...targets].sort(), taskIds: taskIds.sort(compareIds) }
  }

  /** A review or gate fix task: its contract is the engine's (a re-run has no fixOwners, hence the id). */
  private isFixTask(taskId: string): boolean {
    return this.fixOwners.has(taskId) || /^fix-w\d+-c\d+-\d+$/.test(taskId)
  }

  /** `signal` (#131): a narrower cancel than the run's (a wave sibling's slot); the run signal always applies. */
  /** `countSplit` false (#65): a $0 normalizer re-measure is no planner split, so splits_before_admit does not count it. */
  private async measure(candidate: Record<string, unknown>, commit: string, maxTurns?: number, engineAuthored = false, signal?: AbortSignal, countSplit = true): Promise<BudgetMeasurement> {
    let result: BudgetMeasurement
    try {
      result = await this.measureOnce(candidate, commit, maxTurns, engineAuthored, signal ?? this.controller.signal)
    } catch (error) {
      // #36: count_tokens stayed down through its retries: a re-runnable FAILED stop that keeps the
      // code (not an INTERNAL_ERROR block), so --rerun-failed resumes once the endpoint answers.
      if (error instanceof CswarmError && error.code === 'UNKNOWN_RETRY') {
        const id = typeof candidate.task_id === 'string' ? candidate.task_id : undefined
        // #131 review: a fix task that stops mid-count ends FAILED, and --rerun-failed refuses a wave
        // whose review cannot resume (PARTIAL_WAVE_MERGE), so its stop does not advise the re-run.
        // engineAuthored marks a fix task (runFixCycle rewrites the advice for the fix it is creating).
        const advice = engineAuthored ? 'a review fix task is not resumed: run /swarm-reset and re-plan once count_tokens answers' : 're-run with --rerun-failed once count_tokens answers'
        throw new Stop('FAILED', `UNKNOWN_RETRY: ${id ?? (engineAuthored ? 'a review fix task' : 'a task')}: ${oneLine(error.message, 300)}; ${advice}`, id)
      }
      throw error
    }
    const id = candidate.task_id
    if (countSplit && result.verdict === 'MUST_SPLIT' && typeof id === 'string') this.splits.set(id, (this.splits.get(id) ?? 0) + 1)
    return result
  }

  private async measureOnce(candidate: Record<string, unknown>, commit: string, maxTurns: number | undefined, engineAuthored: boolean, signal: AbortSignal): Promise<BudgetMeasurement> {
    return measureTask({
      manifest: candidate,
      repo: this.repoRoot,
      commit,
      ...(maxTurns === undefined ? {} : { maxTurns }),
      // v0.1.17 live run 23: a fix task's contract is the engine's, which cannot split it.
      ...(engineAuthored ? { engineAuthored: true } : {}),
      ...(this.measureSettings.offlineFallback === undefined ? {} : { offlineFallback: this.measureSettings.offlineFallback }),
      ...(this.measureSettings.apiKey === undefined ? {} : { apiKey: this.measureSettings.apiKey }),
      ...(this.measureSettings.fetchImpl === undefined ? {} : { fetchImpl: this.measureSettings.fetchImpl }),
      ...(this.measureSettings.measurementMode === undefined ? {} : { measurementMode: this.measureSettings.measurementMode }),
      ...(this.measureSettings.clock === undefined ? {} : { clock: this.measureSettings.clock }),
      ...(this.measureSettings.random === undefined ? {} : { random: this.measureSettings.random }),
      ...(this.policyPath === undefined ? {} : { policyPath: this.policyPath }),
      verificationOn: !this.verificationDisabled(),
      signal,
    })
  }

  // -------------------------------------------------------------------------------------------
  // Orchestrator (planning, continuation, wave re-plan)

  /**
   * v0.2 E7.14 (#232, design §3.6, audit F21): planning is the planner activity (planner/activity.ts).
   * Each attempt is one orchestrator: `orch-w<wave>`, then `-cont`, `-cont2`, ... An attempt that
   * reaches its soft cap or runs out of turns is EXHAUSTED and the next attempt continues from the
   * checkpoint; one that ends without a plan is REFUSED and the next is told why. Both checkpoints are
   * the PLAN_RECEIPT log, read again before each attempt. After `maxAttempts` attempts with no plan the
   * run ends NEEDS_USER `PLAN_NEEDS_USER` with every attempt's reasons: no plan stop is a block.
   * The orchestrator's own ends that are not planning failures (a plan blocker, an abort, a hard cap,
   * a count outage, a usage window, spent model retries) stop the run as before.
   */
  private async runOrchestrator(wave: number, initial: OrchestratorMode, options: { runIdSuffix?: string; maxTurns?: number; maxAttempts?: number } = {}): Promise<'PLANNED' | Stop> {
    const family = `orch-w${wave}${options.runIdSuffix ?? ''}`
    // #232: a re-run of a planning stop plans under ids of its own, so the first run's ledger rows stay.
    const baseId = `${family}${this.resumeSuffix}${initial.kind === 'INITIAL' ? this.planRerunSuffix : ''}`
    // The receipts of this planning (any of its attempts, resumes or re-runs), never another wave's.
    const ownRun = new RegExp(`^${family}(?:-resume\\d+)?(?:-rerun\\d+)?(?:-cont\\d*)?$`)
    // A re-run of a planning stop starts from the checkpoint the stopped run left.
    const resumesCheckpoint = initial.kind === 'INITIAL' && this.planRerunSuffix !== ''
    // v0.1.16 Michelin: the $0 plan scaffold (literals, one-way doors, core/seam/leaf) for orch-w1.
    const planScaffold = initial.kind === 'INITIAL' ? this.planScaffoldDigest() : undefined
    // Initial planning sees every lesson (no wave yet); a wave re-plan sees the wave's snapshot.
    const lessons = initial.kind === 'WAVE_REPLAN' ? this.lessonsForWave(wave) : repoLessonsBlock(this.repoRoot, [])
    // v0.2 E7.5 (#65): a remaining task's receipt is submittable by reference; the plan normalizer re-measures it at the staging head, $0.
    // A remaining task measured MUST_SPLIT is dropped for every later attempt.
    const seeds = new Map<string, Record<string, unknown>>()
    if (initial.kind === 'WAVE_REPLAN') for (const packet of initial.remaining) seeds.set(packet.task_id, candidateOfPacket(packet as unknown as Record<string, unknown>))
    // What the previous attempt hands the next: its run id, decisions, and whether it reached its soft cap.
    let carried: { runId: string; decisions: string[]; softCap: boolean } | undefined
    const result = await runPlannerActivity<{ stop: Stop } | { thrown: unknown }>({
      key: `plan:${this.missionId}:${baseId}`,
      maxAttempts: options.maxAttempts ?? PLANNER_MAX_ATTEMPTS,
      // #232 review: one session per attempt, never re-run (PLANNING_ATTEMPT_RETRY), and no
      // wall-clock cap the orchestrator did not have (PLANNING_ATTEMPT_TIMEOUT_MS).
      retry: PLANNING_ATTEMPT_RETRY,
      timeoutMs: this.planningAttemptTimeoutMs,
      // A receipt log that cannot be read resumes nothing: the attempt re-measures, and its own
      // receipt writes refuse loudly (PLAN_RECEIPT_WRITE_FAILED) if the log is truly broken.
      checkpoint: () => {
        try {
          return readPlanCheckpoint(this.repoRoot, this.missionId, id => ownRun.test(id))
        } catch (error) {
          this.emit({ type: 'PROGRESS', wave_number: 0, message: oneLine(`${baseId}: the plan receipt log is unreadable, so this planning attempt resumes no receipts (${messageOf(error)})`, 200) })
          return []
        }
      },
      attempt: async ctx => {
        try {
          return await this.orchestratorAttempt(ctx, {
            wave,
            initial,
            baseId,
            seeds,
            fromCheckpoint: ctx.attempt > 1 || resumesCheckpoint,
            ...(carried === undefined ? {} : { carried }),
            ...(options.maxTurns === undefined ? {} : { maxTurns: options.maxTurns }),
            ...(planScaffold === undefined ? {} : { planScaffold }),
            lessons,
            carry: next => {
              carried = next
            },
          })
        } catch (error) {
          // A SYSTEMIC or PREREQUISITE failure inside the planning tools goes to the activity, which
          // parks planning NEEDS_USER at once (design §3.3): another session would hit it again.
          if (this.planToolFailures.has(error as object)) throw error
          // The engine's own failures end planning exactly as they always did: thrown to the caller.
          return { kind: 'STOPPED', stop: error instanceof Stop ? { stop: error } : { thrown: error } }
        }
      },
    })
    if (result.status === 'PLANNED') return 'PLANNED'
    if (result.status === 'STOPPED') {
      if ('stop' in result.stop) return result.stop.stop
      throw result.stop.thrown
    }
    if (this.controller.signal.aborted) return new Stop('ABORTED', 'ABORTED: the run was stopped')
    // The engine's usage-window stop, as an orchestrator that hits the window ends.
    if (result.status === 'PAUSED') return new Stop('BLOCKED', rateLimitReason(baseId, result.message))
    if (result.status === 'FAILED') return new Stop('FAILED', `${result.failure.code ?? 'INVARIANT'}: ${oneLine(result.failure.message, 300)}`)
    return this.planNeedsUser(baseId, initial, result.attempts, result.reasons)
  }

  /**
   * #232: planning wrote no plan in K attempts. The board keeps every reason (a `PLAN_NEEDS_USER`
   * decision, as JSON), and the run ends NEEDS_USER. Initial planning is re-run from its checkpoint
   * with --rerun-failed; a re-plan after merged waves is not (the re-run would resume past it).
   */
  private async planNeedsUser(baseId: string, initial: OrchestratorMode, attempts: number, reasons: readonly string[]): Promise<Stop> {
    let merged = 0
    await this.transact(draft => {
      merged = draft.wave_number
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: `${PLAN_NEEDS_USER_DECISION} ${canonicalJson({ from: baseId, attempts, reasons })}` })
    })
    const head = `${baseId}: ${plural(attempts, 'planning attempt')} wrote no plan`
    // Initial planning names its re-run command on a fenced line of its own, so a wake-up never wraps it.
    const rerun = initial.kind === 'INITIAL' ? `\n\`\`\`\n${planRerunCommand(this.repoRoot)}\n\`\`\`` : ''
    const next =
      initial.kind === 'INITIAL'
        ? 'No worker started. Fix the cause in Main Chat if it needs you, then re-run it from a terminal with the command below; it resumes from the admitted receipts (/approve does not re-run a planning stop):'
        : merged > 0
          ? 'The merged waves are kept on the staging branch. Resolve it in Main Chat, run /swarm-reset, and stage a clean batch for the rest.'
          : 'No wave merged, and a re-plan is not re-run. Resolve it in Main Chat, run /swarm-reset, and stage a clean batch.'
    // The reason carries the last attempt's why (bounded like every stop reason); the board decision above keeps them all.
    const question = clipAtWord(`${PLAN_NEEDS_USER_DECISION}: ${head}. The last: ${reasons.at(-1) ?? 'no reason recorded'}. ${next}`, 1_500 - rerun.length)
    return new Stop('NEEDS_USER', oneLine(`PLAN_NEEDS_USER: ${head}; the last: ${reasons.at(-1) ?? 'no reason recorded'}`, PLAN_NEEDS_USER_REASON_MAX), undefined, undefined, `${question}${rerun}`)
  }

  /** One planning attempt: one orchestrator run, its end told as the planner activity reads it. */
  private async orchestratorAttempt(
    ctx: PlannerAttemptContext,
    input: {
      wave: number
      initial: OrchestratorMode
      baseId: string
      seeds: Map<string, Record<string, unknown>>
      /** Offer the receipts the log holds (every attempt after the first, and a planning re-run's first). */
      fromCheckpoint: boolean
      carried?: { runId: string; decisions: string[]; softCap: boolean }
      maxTurns?: number
      planScaffold?: string
      lessons: string
      carry: (next: { runId: string; decisions: string[]; softCap: boolean }) => void
    },
  ): Promise<PlannerAttemptEnd<{ stop: Stop } | { thrown: unknown }>> {
    const { wave, initial, baseId, seeds, planScaffold, lessons } = input
    const stop = (value: Stop): PlannerAttemptEnd<{ stop: Stop }> => ({ kind: 'STOPPED', stop: { stop: value } })
    this.throwIfAborted()
    const index = ctx.attempt - 1
    const runId = index === 0 ? baseId : index === 1 ? `${baseId}-cont` : `${baseId}-cont${index}`
    const board = readBoard(this.repoRoot)
    const stagingHead = this.stagingHead()
    const admitted = new Map(seeds)
    // v0.2 E7.4 (#64): tasks whose PLAN_RECEIPT stands for this planning, so a later MUST_SPLIT revokes it.
    const receipted = new Set<string>()
    if (input.fromCheckpoint) {
      for (const receipt of ctx.admitted) {
        // A receipt signs the head it was measured at; another head's is not offered.
        if (receipt.staging_head !== stagingHead) continue
        admitted.set(receipt.task_id, { ...receipt.candidate, receipt_hash: receipt.receipt_hash })
        receipted.add(receipt.task_id)
      }
    }
    const from = input.carried?.runId ?? ctx.admitted.at(-1)?.agent_run_id
    const resumed = ctx.attempt > 1 || (input.fromCheckpoint && from !== undefined && receipted.size > 0)
    const mode: OrchestratorMode = !resumed
      ? initial
      : {
          kind: 'CONTINUATION',
          checkpoint: {
            from_agent_run_id: from ?? baseId,
            admitted: [...admitted.values()],
            decisions: input.carried?.decisions ?? [],
            ...(input.carried?.softCap === true ? {} : { ended: 'NO_PLAN' as const }),
            // A wave re-plan's continuation gets its MUST_SPLIT breakdown verbatim.
            ...(initial.kind === 'WAVE_REPLAN' ? { must_split: { from_wave: initial.from_wave, oversized: initial.oversized } } : {}),
            // v0.2 E7.4 (#64, audit F24): the continuation keeps the remaining tasks, completed ids, seam drift and scaffold.
            ...(initial.kind === 'WAVE_REPLAN' ? { replan: waveReplanContextOf(initial) } : {}),
            ...(planScaffold === undefined ? {} : { plan_scaffold: planScaffold }),
          },
          board_decisions: board.decisions,
        }
    const context = this.hydratedContext()
    // v0.1.16: the $0 file index propose_mission wrote (line counts, exports, imports, verify cover).
    const fileIndex = readFileIndex(this.repoRoot, board.mission.mission_id)
    const prompt = buildOrchestratorPrompt({ mission: this.missionContext(board), anchor: board.outcome_anchor, base_commit: board.base_commit, staging_head: stagingHead, mode, lessons, ...(context === undefined ? {} : { context }), ...(fileIndex === undefined ? {} : { file_index: fileIndex }), ...(planScaffold === undefined ? {} : { plan_scaffold: planScaffold }), ...(mode.kind === 'INITIAL' ? { scope_files: this.scopeFileTexts(board.mission.scope) } : {}) })
    let planned = false
    const runMax = Math.min(ORCHESTRATOR_MAX_TURNS, input.maxTurns ?? ORCHESTRATOR_MAX_TURNS)
    let turnNow = 1
    // v0.1.16 audit P2-15: the literal LAST plan_waves / measure_task refusal of this attempt.
    let last: { runId: string; turn: number; max: number; text: string } | undefined
    const refused = (text: string): void => {
      last = { runId, turn: turnNow, max: runMax, text }
    }
    const ledgerWave = initial.kind === 'INITIAL' ? 0 : wave
    // #131: a count outage ends this planner at once (a re-runnable FAILED stop), instead of handing
    // it a tool error it can only spend its turns on.
    const outageStop = new AbortController()
    let outage: Stop | undefined
    // #232 review: a SYSTEMIC or PREREQUISITE tool failure (an unwritable receipt log) ends this session
    // at once; the attempt rethrows it so planning parks NEEDS_USER instead of spending more sessions.
    let toolFailure: CswarmError | undefined
    const noteToolFailure = (error: unknown): void => {
      if (!(error instanceof CswarmError) || !PLAN_TOOL_NEEDS_USER_CLASSES.has(classOfCode(error.code)) || this.controller.signal.aborted) return
      toolFailure ??= error
      outageStop.abort(error.message)
    }
    const result = await this.runAgent({
      role: 'opus_orchestrator',
      agentRunId: runId,
      ledgerRole: 'orchestrator',
      missionId: this.missionId,
      wave: ledgerWave,
      taskTitle: initial.kind === 'INITIAL' ? 'Plan mission waves' : `Re-plan from wave ${wave}`,
      prompt,
      repoRoot: this.repoRoot,
      cwd: stagingWorktreePath(this.repoRoot),
      // v0.1.16: planning is bounded: feasibility on turn 1, the tools freeze from turn 5.
      maxTurns: runMax,
      signal: AbortSignal.any([this.controller.signal, outageStop.signal, ctx.signal]),
      onUsage: event => {
        turnNow = Math.max(1, event.turn)
        this.emit(event)
      },
      orchestrator: {
        // v0.2 E7.3 (#63): the checkpoint's receipts: a continuation's submit_plan references them as they were measured.
        admitted: [...admitted.values()],
        measureTask: async candidate => {
          try {
            const measured = await this.measure(candidate, stagingHead)
            if (measured.verdict !== 'ADMIT') {
              const why = `MUST_SPLIT: ${describeSplit(typeof candidate.task_id === 'string' ? candidate.task_id : 'candidate', measured as unknown as Record<string, unknown>)}`
              refused(why)
              this.recordPlanAttempt(runId, turnNow, 'measure_task', [candidate], why, true)
              // v0.2 E7.4 (#64): a task measured MUST_SPLIT after an ADMIT no longer holds its receipt: a resumed attempt is not offered it.
              if (typeof candidate.task_id === 'string') {
                // Only a receipt this planning wrote is revoked in the log; the durable write goes first,
                // so a failed write leaves the in-memory checkpoint as the log still has it.
                if (receipted.has(candidate.task_id)) {
                  try {
                    revokePlanReceipts(this.repoRoot, this.missionId, this.runId || this.missionId, { task_id: candidate.task_id, agent_run_id: runId, reason: why })
                  } catch (error) {
                    throw new CswarmError('PLAN_RECEIPT_WRITE_FAILED', `${candidate.task_id} measured MUST_SPLIT, but revoking its PLAN_RECEIPT in the receipt log failed: ${messageOf(error)}`)
                  }
                }
                // Intended for every task, receipted or not: a WAVE_REPLAN remaining task seeded into
                // `admitted` (no receipt in this log) is no longer offered by reference once it measures MUST_SPLIT.
                admitted.delete(candidate.task_id)
                seeds.delete(candidate.task_id)
                receipted.delete(candidate.task_id)
              }
            } else {
              this.recordPlanAttempt(runId, turnNow, 'measure_task', [candidate], `ADMIT ${measured.measured_initial} of ${measured.max_initial_allowed}`, false)
              // v0.2 E7.3 (#63): each ADMIT is a PLAN_RECEIPT event; submit_plan then references it by receipt_hash.
              const receiptHash = (measured as { receipt_hash?: unknown }).receipt_hash
              if (typeof candidate.task_id === 'string' && typeof receiptHash === 'string') {
                try {
                  recordPlanReceipt(this.repoRoot, this.missionId, this.runId || this.missionId, { task_id: candidate.task_id, receipt_hash: receiptHash, agent_run_id: runId, staging_head: stagingHead, candidate: { ...candidate } })
                  receipted.add(candidate.task_id)
                  admitted.set(candidate.task_id, { ...candidate, receipt_hash: receiptHash })
                } catch (error) {
                  // The task was ADMITted; only its durable receipt failed, so say so (still loudly).
                  throw new CswarmError('PLAN_RECEIPT_WRITE_FAILED', `${candidate.task_id} measured ADMIT, but writing its PLAN_RECEIPT to the receipt log failed: ${messageOf(error)}`)
                }
              }
            }
            return measured
          } catch (error) {
            refused(describeRefusal(error))
            this.recordPlanAttempt(runId, turnNow, 'measure_task', [candidate], describeRefusal(error), true)
            if (error instanceof Stop && failureCodeOf(error.reason) === 'UNKNOWN_RETRY' && !this.controller.signal.aborted) {
              outage ??= error
              outageStop.abort(error.reason)
            }
            noteToolFailure(error)
            throw error
          }
        },
        planWaves: async tasks => {
          let out: unknown
          try {
            out = initial.kind === 'WAVE_REPLAN' ? await this.replan(wave, tasks, stagingHead) : await this.planInitial(runId, tasks)
            this.recordPlanAttempt(runId, turnNow, 'submit_plan', tasks, 'planned', false)
          } catch (error) {
            refused(describeRefusal(error))
            this.recordPlanAttempt(runId, turnNow, 'submit_plan', tasks, describeRefusal(error), true)
            // #65: the plan normalizer measures too; a count outage there ends planning as measure_task's does (#131).
            if (error instanceof Stop && failureCodeOf(error.reason) === 'UNKNOWN_RETRY' && !this.controller.signal.aborted) {
              outage ??= error
              outageStop.abort(error.reason)
            }
            noteToolFailure(error)
            const codes = this.notePlanCheckIssues(error)
            if (codes.length > 0) {
              this.planRefusals++
              // Live Suite 2: a refused plan costs an orch turn; the board keeps why, for the audit.
              await this.decide(`PLAN_CHECK_REFUSED: ${codes.join(', ')}`).catch(() => undefined)
            }
            throw error
          }
          planned = true
          return out
        },
        onRefused: async (refs, error) => {
          // v0.2 E7.3 (#63): a reference refusal never reaches planWaves; it is the last refusal all the same.
          refused(describeRefusal(error))
          this.recordPlanAttempt(runId, turnNow, 'submit_plan', refs, describeRefusal(error), true)
          const issues = (error.details as { issues?: { code?: unknown; task_id?: unknown; field?: unknown }[] } | undefined)?.issues ?? []
          const named = issues.map(issue => `${String(issue.task_id)}${typeof issue.field === 'string' ? `.${issue.field}` : ''} ${String(issue.code)}`)
          await this.decide(`${error.code}: ${named.join(', ')}`).catch(() => undefined)
        },
      },
    })
    for (const item of result.admitted ?? []) if (typeof item.task_id === 'string') admitted.set(item.task_id, item)
    const softCapped = result.outcome === 'SOFT_CAPPED' && !planned && result.planned !== true
    // v0.1.16 audit P2-15: an orchestrator that ended with no plan (and no blocker) did not finish: never DONE.
    const unplanned = !planned && result.planned !== true && result.planBlocker === undefined && !softCapped
    const entry = softCapped && result.ledgerEntry.accounting_source === 'RECONCILED_MODEL_USAGE' ? { ...result.ledgerEntry, lifecycle_status: 'RETIRED' as const } : unplanned && result.ledgerEntry.lifecycle_status === 'DONE' ? { ...result.ledgerEntry, lifecycle_status: 'FAILED' as const } : result.ledgerEntry
    await this.recordLedger(entry)
    if (planned || result.planned === true) return { kind: 'PLANNED' }
    if (toolFailure !== undefined && !this.controller.signal.aborted) {
      this.planToolFailures.add(toolFailure)
      throw toolFailure
    }
    if (outage !== undefined && !this.controller.signal.aborted) return stop(outage)
    if (result.planBlocker !== undefined) {
      const blocker = result.planBlocker
      const missing = blocker.missing_items.length > 0 ? ` Missing: ${blocker.missing_items.join('; ')}.` : ''
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'orchestrator', decision: oneLine(`PLAN_BLOCKER ${blocker.code}: ${blocker.reason}`, 600) })
      })
      return stop(new Stop('NEEDS_USER', `PLAN_BLOCKER_${blocker.code}: ${blocker.reason}`, undefined, undefined, clipAtWord(`${blocker.reason}${missing} No worker started. Resolve it in Main Chat, run /swarm-reset, and stage a clean batch.`, 1_500)))
    }
    if (result.activityStop !== undefined && !this.controller.signal.aborted) return stop(new Stop('FAILED', activityStopReason(runId, result)))
    if (result.outcome === 'ABORTED' || this.controller.signal.aborted) return stop(new Stop('ABORTED', 'ABORTED: the run was stopped'))
    if (result.outcome === 'HARD_CAPPED') return stop(new Stop('BLOCKED', `HARD_CAP_BREACH: ${runId} reached its hard cap; resume is blocked`))
    // v0.2 (#19): every attempt failed TRANSIENT: the run fails (no wave ran), never a terminal block.
    if (result.retriesExhausted === true) return stop(new Stop('FAILED', retriesExhaustedReason(runId, result)))
    if (result.outcome === 'FAILED' && isUsageWindowText(result.error)) return stop(new Stop('BLOCKED', rateLimitReason(runId, result.error)))
    if (!softCapped) {
      const packet = result.packet as { status?: unknown; reason?: unknown } | undefined
      // v0.1.16 audit P2-15: what ended the attempt (its own BLOCKED reason, else a transport error; a bare turn limit is no cause) leads; the refusal is context.
      const turnLimited = result.error !== undefined && /maximum number of turns/i.test(result.error)
      const cause = packet?.status === 'BLOCKED' && typeof packet.reason === 'string' ? packet.reason : turnLimited ? undefined : result.error
      const head = entry.max_turns === undefined ? runId : `${runId} used ${entry.turns_completed}/${entry.max_turns} turns`
      const parts = [cause === undefined ? head : `${head}: ${oneLine(cause, 160)}`]
      if (cause === undefined && last === undefined) parts.push('the orchestrator ended without writing a plan')
      if (last !== undefined) parts.push(describeLast(last))
      const why = oneLine(parts.join('; '), PLANNER_REASON_MAX_CHARS)
      input.carry({ runId, decisions: [why], softCap: false })
      // #232: out of turns, the next attempt continues from the receipts; otherwise it is told why this one failed.
      return turnLimited ? { kind: 'EXHAUSTED', limit: 'TURNS', reasons: [why] } : { kind: 'REFUSED', reasons: [why] }
    }
    const packet = (result.packet ?? {}) as { decisions?: unknown; next?: unknown }
    const decisions = Array.isArray(packet.decisions) ? packet.decisions.filter((d): d is string => typeof d === 'string').slice(0, 20).map(d => oneLine(d, 200)) : []
    const carriedDecisions = typeof packet.next === 'string' ? [...decisions, `next: ${oneLine(packet.next, 200)}`] : decisions
    const mustSplit = initial.kind === 'WAVE_REPLAN' ? { from_wave: initial.from_wave, oversized: initial.oversized } : undefined
    const summary = { from: runId, admitted: [...admitted.keys()].sort(), decisions: carriedDecisions, ...(mustSplit === undefined ? {} : { must_split: mustSplit }) }
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'orchestrator', decision: `CHECKPOINT ${canonicalJson(summary)}` })
    })
    this.emit({ type: 'PROGRESS', wave_number: 0, message: oneLine(`${runId} reached its soft cap; a fresh orchestrator continues from its checkpoint`) })
    input.carry({ runId, decisions: carriedDecisions, softCap: true })
    // A context soft cap is a token limit: the activity labels the attempt "ran out of tokens".
    return { kind: 'EXHAUSTED', limit: 'TOKENS', reasons: [oneLine(`${runId} reached its context soft cap${last === undefined ? '' : `; ${describeLast(last)}`}`, PLANNER_REASON_MAX_CHARS)] }
  }

  /** v0.1.16 Michelin: orch-w1's `<PLAN_SCAFFOLD>` digest ($0); undefined when it cannot be built. */
  private planScaffoldDigest(): string | undefined {
    try {
      const board = readBoard(this.repoRoot)
      return formatPlanScaffoldDigest(preparePlanScaffold(this.repoRoot, { ...board.mission, outcome_anchor: board.mission.outcome_anchor ?? board.outcome_anchor }))
    } catch {
      return undefined
    }
  }

  /** v0.1.16 Michelin: PLAN_CHECK_* issues a rejected plan_waves call named, per task, for telemetry (`T1 PLAN_CHECK_X` each). */
  private notePlanCheckIssues(error: unknown): string[] {
    if (!(error instanceof CswarmError)) return []
    const issues = Array.isArray(error.details) ? error.details : []
    const named: string[] = []
    for (const issue of issues as { code?: unknown; task_id?: unknown }[]) {
      if (typeof issue?.code !== 'string' || !issue.code.startsWith('PLAN_CHECK_')) continue
      named.push(`${typeof issue.task_id === 'string' ? issue.task_id : '-'} ${issue.code}`)
      if (typeof issue.task_id !== 'string') continue
      const codes = this.planCheckCodes.get(issue.task_id) ?? new Set<string>()
      codes.add(issue.code)
      this.planCheckCodes.set(issue.task_id, codes)
    }
    return named
  }

  /**
   * The $0 direct single-wave planner (v0.1.14): a 1-2 file scope ADMITted under the Sonnet budget
   * is planned as one task without an Opus orchestrator. False (nothing written) falls back to it.
   */
  private async directPlan(mission: MissionPacket): Promise<boolean> {
    this.throwIfAborted()
    let verdict: Awaited<ReturnType<typeof directPlanTask>>
    const head = this.stagingHead()
    try {
      verdict = await directPlanTask({ repoRoot: this.repoRoot, mission, commit: head, measure: candidate => this.measure(candidate, head) })
    } catch (error) {
      // #36: the fallback to the orchestrator is visible when count_tokens was down.
      // #131: not when the user stopped the run mid-count: that count was cancelled, not unanswered.
      if (error instanceof Stop && failureCodeOf(error.reason) === 'UNKNOWN_RETRY' && !this.controller.signal.aborted) {
        await this.transact(draft => {
          draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${DIRECT_PLANNER_DECISION} skipped: ${error.reason}`, 600) })
        })
      }
      return false
    }
    if (!verdict.ok) return false
    try {
      await this.planInitial('direct-w1', [verdict.task])
    } catch {
      return false
    }
    await recordZeroTokenStep(this.repoRoot, { now: this.now() })
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${DIRECT_PLANNER_DECISION} (${verdict.mode}, ${verdict.measured} tokens, 0 LLM tokens)`, 600) })
    })
    return true
  }

  /** The baseline dry run's settings: the clean staging tree, its toolchain PATH, 10 s per command. */
  /**
   * v0.1.16 P2-5: the texts of a small scope's plain files at the staging worktree (no globs, no
   * directories), for orch-w1's `<SCOPE_FILES>`; empty when a scope entry is not one readable file
   * or the scope is past SCOPE_INLINE_MAX_FILES / SCOPE_INLINE_MAX_BYTES.
   */
  private scopeFileTexts(scope: readonly string[]): { path: string; text: string }[] {
    if (scope.length === 0 || scope.length > SCOPE_INLINE_MAX_FILES) return []
    const cwd = stagingWorktreePath(this.repoRoot)
    const out: { path: string; text: string }[] = []
    let bytes = 0
    for (const entry of scope) {
      const path = entry.replace(/^\.\//, '')
      if (/[*?[\]{}]/.test(path) || path.split('/').includes('..') || path.startsWith('/')) return []
      try {
        const file = join(cwd, ...path.split('/'))
        const size = statSync(file)
        if (!size.isFile()) return []
        bytes += size.size
        if (bytes > SCOPE_INLINE_MAX_BYTES) return []
        out.push({ path, text: readFileSync(file, 'utf8') })
      } catch {
        return []
      }
    }
    return out
  }

  /**
   * v0.1.17 live gate (run 10): the mission's own automated proofs run once on the clean staging
   * tree ($0, before any agent). A proof red on a test outside the mission's scope that the mission
   * never names can never pass: Main Chat restages it (NEEDS_USER) instead of the orchestrator
   * spending its turns on a plan no verify can satisfy.
   */
  private async missionProofPreexistingRed(mission: MissionPacket): Promise<Stop | undefined> {
    if (this.verificationDisabled()) return undefined
    const proofs = mission.outcome_anchor.proof_contract.filter(proof => proof.type === 'automated_test' && proof.cmd.trim() !== '')
    if (proofs.length === 0) return undefined
    const scope = (mission.scope ?? []).filter((path): path is string => typeof path === 'string')
    const issues = await probeVerifyCommands(
      proofs.map(proof => ({ task_id: proof.id, verify_cmd: proof.cmd, contract: '', edit_targets: scope })),
      { ...this.verifyProbeOptions(), missionCorpus: missionCorpusOf(this.repoRoot, mission as never), nameNodeAndGo: false },
    )
    const red = issues.filter(issue => issue.code === PLAN_VERIFY_CMD_PREEXISTING_RED)
    if (red.length === 0) return undefined
    const names = red.map(issue => {
      const proof = proofs.find(item => item.id === issue.task_id) as (typeof proofs)[number]
      const tests = /already red on the clean base on (.+?), which the task/.exec(issue.message)?.[1] ?? 'a test'
      return `${proof.id} \`${proof.cmd}\` is red on the base on ${tests}`
    })
    const reason = `MISSION_PROOF_PREEXISTING_RED: ${names.join('; ')}, which the mission neither scopes nor names, so this proof can never pass`
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(reason, 600) })
    })
    return new Stop('NEEDS_USER', oneLine(reason, 900), undefined, undefined, clipAtWord(`${reason}. No agent started. In Main Chat, drop those tests from the proof (they are red before this change), or name them in the mission as work to fix; then /swarm-reset and stage again.`, 1_500))
  }

  /**
   * E10.6 (#29): before a wave's workers start (no sibling load), the verify_cmd of each sonnet task
   * whose gate will use a baseline (gateUsesVerifyBaseline) is calibrated once for the batch in a
   * throwaway checkout of the staging head. A command with no usable baseline there (its test file is
   * the task's to add) is calibrated again at gate time (calibrateVerifyCmd, the worker's tree).
   */
  private async calibrateVerifyBaselines(taskIds: readonly string[]): Promise<void> {
    if (this.verificationDisabled()) return
    const board = readBoard(this.repoRoot)
    const packets = this.verifiedPackets().packets
    const cmds = [
      ...new Set(
        taskIds
          .map(id => packets.find(item => item.task_id === id))
          .filter((packet): packet is TaskPacket => packet !== undefined && packet.tier === 'sonnet' && !this.isFixTask(packet.task_id) && gateUsesVerifyBaseline({ packet, mode: taskModeOf(packet), constraints: board.mission.constraints, fixedMutantCap: this.fixedMutantCap }))
          .map(packet => packet.verify_cmd),
      ),
    ]
    const base = cmds.length === 0 ? '' : this.stagingHead()
    for (const cmd of cmds) await this.calibrateVerifyCmd(cmd, { base })
    this.throwIfAborted()
  }

  /**
   * E10.6 (#29): calibrates `cmd` (median of 3 in a throwaway checkout of `source`, under the mission's
   * calibration lock) unless the store already settled it, and records a new result as a
   * VERIFY_BASELINE decision. A calibration that fails to run leaves the command uncalibrated (the gate
   * then times its own run, as before); an abort stops the run.
   */
  private async calibrateVerifyCmd(cmd: string, source: CalibrationSource): Promise<void> {
    this.throwIfAborted()
    try {
      await calibrateVerifyBaseline({
        repoRoot: this.repoRoot,
        source,
        cmd,
        store: this.verifyBaselines,
        logDir: join(this.repoRoot, '.swarm', 'logs'),
        signal: this.controller.signal,
        ...(this.verifyCalibration === undefined ? {} : { deps: this.verifyCalibration }),
        ...(this.verifyCalibrationWaitMs === undefined ? {} : { exclusiveWaitMs: this.verifyCalibrationWaitMs }),
        onRecord: record =>
          this.transact(draft => {
            // #201: whether a sibling's verify or mutation run overlapped it is the record's own part
            // (`exclusive` or `loaded (N …)`); this only says where it ran.
            const when = 'worktree' in source ? ' (at gate time)' : ''
            draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${describeBaseline(record)}${when}`, 600) })
          }),
      })
    } catch (error) {
      if (this.controller.signal.aborted) throw error
    }
  }

  private verifyProbeOptions(): VerifyProbeOptions {
    const cwd = stagingWorktreePath(this.repoRoot)
    return {
      cwd,
      cache: this.verifyProbeCache,
      logDir: join(this.repoRoot, '.swarm', 'logs'),
      ...toolchainEnv(cwd, this.repoRoot),
      signal: this.controller.signal,
      afterRun: () => restoreCleanWorktree(cwd),
      quarantine: this.verifyProbeQuarantine,
      // E10.9 (#32, D4): a flaky or inconclusive probe is an advisory, recorded with the plan's others.
      onAdvisory: (advisory: VerifyProbeAdvisory) => recordAdvisories(this.repoRoot, this.missionId, [{ rule_id: advisory.code, task_id: advisory.task_id }]),
    }
  }

  private async planInitial(runId: string, tasks: Record<string, unknown>[]): Promise<unknown> {
    const dir = join(this.repoRoot, '.swarm', 'plan')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tasksPath = join(dir, `${runId}-tasks.json`)
    writeFileSync(tasksPath, `${canonicalJson({ tasks })}\n`, { mode: 0o600 })
    const result = await planWaves({
      tasksPath,
      boardPath: join(this.repoRoot, '.swarm', 'board.json'),
      outPath: join(this.repoRoot, '.swarm', 'execution-plan.md'),
      repo: this.repoRoot,
      now: this.now(),
      probe: this.verifyProbeOptions(),
      normalize: this.normalizeMeasure(),
      onReanchorFailed: failure => this.recordReanchorFailure(failure, 'plan', 0),
      ...(this.policyPath === undefined ? {} : { policyPath: this.policyPath }),
    })
    return { total_waves: result.total_waves, waves: result.waves.map(wave => ({ wave_number: wave.wave_number, task_ids: wave.task_ids })), ...(result.warnings === undefined ? {} : { warnings: result.warnings }), ...(result.normalized === undefined ? {} : { normalized: result.normalized }) }
  }

  private async replan(fromWave: number, tasks: Record<string, unknown>[], stagingHead: string): Promise<unknown> {
    const result = await replanRemainingWaves({ repoRoot: this.repoRoot, tasks, fromWave, stagingHead, probe: this.verifyProbeOptions(), normalize: this.normalizeMeasure(), onReanchorFailed: failure => this.recordReanchorFailure(failure, 'replan', fromWave - 1), ...(this.policyPath === undefined ? {} : { policyPath: this.policyPath }) })
    return { total_waves: result.total_waves, waves: result.waves.map(wave => ({ wave_number: wave.wave_number, task_ids: wave.task_ids })), removed_task_ids: result.removed_task_ids, ...(result.warnings === undefined ? {} : { warnings: result.warnings }), ...(result.normalized === undefined ? {} : { normalized: result.normalized }) }
  }

  /** v0.2 E7.5 (#65): the deterministic measure the plan normalizer re-measures with (no model turn). */
  private normalizeMeasure(): NormalizeMeasure {
    return async (candidate, head) => {
      const measured = await this.measure(candidate, head, undefined, this.isFixTask(String(candidate.task_id)), undefined, false)
      await recordZeroTokenStep(this.repoRoot, { now: this.now() })
      return measured
    }
  }

  /**
   * v0.2 E7.8 (#68): a task's refs or slices could not be carried to a new head. It is never bound
   * there as it is: the failure is a REANCHOR_FAILED board-log event and a progress line, and the
   * caller sends the task to be measured again (the plan refuses it; a wave boundary re-plans it).
   * Initial planning has no board log yet (the board is a draft), so there it is the progress line and the refusal.
   */
  private async recordReanchorFailure(failure: ReanchorFailure, where: 'plan' | 'replan' | 'wave_boundary' | 'replan_prompt' | 'review_fix', wave: number): Promise<void> {
    if (where !== 'plan') await this.appendFact(REANCHOR_FAILED_KIND, { ...failure, where })
    this.emit({ type: 'PROGRESS', wave_number: wave, message: oneLine(`${REANCHOR_FAILED_KIND} ${failure.task_id}: its line ranges could not be carried from ${failure.from.slice(0, 12)} to ${failure.to.slice(0, 12)} (${failure.reason}); it is measured again at the head`) })
  }

  /**
   * #68: each remaining task's ranges carried from its receipt's commit to `head`, for the re-plan
   * prompt (the receipts and the by-reference seeds stay as measured; the normalizer re-anchors those).
   * `known` holds tasks already carried (or failed) by the caller. A task that cannot be carried is a
   * REANCHOR_FAILED event and is shown as needing a re-measure, never with its old ranges.
   */
  private async anchorRemaining(remaining: readonly TaskPacket[], head: string, wave: number, known: ReadonlyMap<string, AnchoredRanges> = new Map()): Promise<Record<string, AnchoredRanges>> {
    const out: Record<string, AnchoredRanges> = {}
    for (const packet of remaining) {
      const given = known.get(packet.task_id)
      if (given !== undefined) {
        out[packet.task_id] = given
        continue
      }
      const from = receiptHeadOf(this.repoRoot, packet.receipt_hash)
      if (from === undefined || from === head) continue
      const anchored = reanchorTask(this.repoRoot, packet as unknown as Record<string, unknown>, from, head)
      if (!anchored.ok) {
        await this.recordReanchorFailure({ task_id: packet.task_id, from, to: head, reason: anchored.reason }, 'replan_prompt', wave)
        out[packet.task_id] = { reanchor_failed: anchored.reason }
        continue
      }
      out[packet.task_id] = { read_only_refs: anchored.read_only_refs, ...(anchored.edit_slices === undefined ? {} : { edit_slices: anchored.edit_slices }) }
    }
    return out
  }

  // -------------------------------------------------------------------------------------------
  // Waves

  private async runWaves(): Promise<void> {
    for (;;) {
      this.throwIfAborted()
      const board = readBoard(this.repoRoot)
      const next = board.wave_number + 1
      if (next > board.total_waves) break
      await this.waveBoundary(next)
      await this.runWave(next)
    }
    await this.finish()
  }

  /** Before wave N: anchor check, then every receipt of wave N re-measured at the staging head. */
  private async waveBoundary(wave: number): Promise<void> {
    const board = readBoard(this.repoRoot)
    checkAnchorIntegrity(board)
    this.lessonsForWave(wave)
    const head = this.stagingHead()
    const entry = board.waves[wave - 1]
    if (entry === undefined) throw new CswarmError('INTERNAL_ERROR', `wave ${wave} does not exist`)
    const packets = this.verifiedPackets().packets
    // Every packet of this wave and later ones is verified before it is re-measured or handed to a re-plan.
    const refreshed = new Map<string, { packet: TaskPacket; receipt_hash: string; measured: number }>()
    const oversized: { task_id: string; measured_initial: number; max_initial_allowed: number; over_by: number; largest: { spec: string; tokens: number }[] }[] = []
    const drifted: string[] = []
    // #68: tasks whose lines could not be carried to this head; they are re-planned, never bound as they are.
    const unanchored = new Map<string, string>()
    for (const id of entry.task_ids) {
      this.throwIfAborted()
      const packet = packets.find(item => item.task_id === id)
      if (packet === undefined) throw new CswarmError('UNKNOWN_TASK', `task ${id} has no packet`)
      // Earlier waves may have moved the lines a `:start-end` ref or an edit_slices window names: carry
      // each from the receipt's commit to this head before measuring, so the worker never gets shifted
      // lines (#68: through the normalizer's reanchorTask). A ref whose lines were all deleted is dropped.
      const measuredAt = receiptHeadOf(this.repoRoot, packet.receipt_hash)
      if (measuredAt !== undefined && measuredAt !== head) {
        const anchored = reanchorTask(this.repoRoot, packet as unknown as Record<string, unknown>, measuredAt, head)
        if (!anchored.ok) {
          await this.recordReanchorFailure({ task_id: id, from: measuredAt, to: head, reason: anchored.reason }, 'wave_boundary', wave - 1)
          unanchored.set(id, anchored.reason)
          continue
        }
        packet.read_only_refs = anchored.read_only_refs
        if (anchored.edit_slices !== undefined) packet.edit_slices = anchored.edit_slices
        drifted.push(...anchored.drift.map(fix => `${id} ${fix.from} -> ${fix.to === 'dropped' ? 'dropped' : fix.to.slice(fix.to.lastIndexOf(':') + 1)} (${fix.how ?? 'moved'})`))
      }
      const result = await this.measure(manifestOf(packet), head, undefined, this.isFixTask(id))
      await recordZeroTokenStep(this.repoRoot, { now: this.now() })
      if (result.verdict === 'ADMIT' && 'receipt_hash' in result) {
        refreshed.set(id, { packet, receipt_hash: (result as { receipt_hash: string }).receipt_hash, measured: result.measured_initial })
      } else {
        this.splits.set(id, (this.splits.get(id) ?? 0) + 1)
        oversized.push({
          task_id: id,
          measured_initial: result.measured_initial,
          max_initial_allowed: result.max_initial_allowed,
          over_by: result.over_by ?? result.measured_initial - result.max_initial_allowed,
          largest: result.largest_first_breakdown.slice(0, 5).map(piece => ({ spec: piece.spec, tokens: piece.tokens })),
        })
      }
    }
    if (drifted.length > 0) {
      this.emit({ type: 'PROGRESS', wave_number: wave - 1, message: oneLine(`slice drift before wave ${wave}: re-anchored ${drifted.join('; ')}`) })
    }
    if (oversized.length === 0 && unanchored.size === 0) {
      await this.transact(
        (draft, list) => {
          // The verified packet is written back whole: an edit on disk since the check is overwritten, never bound.
          for (const [id, fresh] of refreshed) {
            const index = list.findIndex(item => item.task_id === id)
            if (index >= 0) list[index] = { ...fresh.packet, receipt_hash: fresh.receipt_hash }
            const task = draft.tasks[id]
            if (task !== undefined) task.measured_initial_tokens = fresh.measured
          }
        },
        { packets: true },
      )
      return
    }
    // A task no longer fits at the new staging head, or (#68) its lines could not be carried to it: a
    // fresh orchestrator splits and re-packs, and the re-plan's normalizer re-anchors or refuses it.
    const why = [...oversized.map(item => `${item.task_id} over by ${item.over_by}`), ...[...unanchored.keys()].map(id => `${id} not re-anchored`)]
    this.emit({ type: 'PROGRESS', wave_number: wave - 1, message: oneLine(`receipt refresh before wave ${wave}: ${why.join(', ')}; re-planning`) })
    // #65: a task the refresh re-anchored and ADMITted is handed over under that receipt (it signs the moved
    // ranges), so the planner can submit it by reference as it is; the old receipt signs the old ranges.
    const remaining = board.waves
      .slice(wave - 1)
      .flatMap(item => item.task_ids)
      .map(id => {
        const fresh = refreshed.get(id)
        return fresh === undefined ? (packets.find(packet => packet.task_id === id) as TaskPacket) : { ...fresh.packet, receipt_hash: fresh.receipt_hash }
      })
    const completed = board.waves.slice(0, wave - 1).flatMap(item => item.task_ids)
    // #68: this wave's packets were carried to the head above (or failed there); later ones are carried for the prompt.
    const carried = new Map<string, AnchoredRanges>(
      entry.task_ids.flatMap((id): [string, AnchoredRanges][] => {
        const failed = unanchored.get(id)
        const packet = packets.find(item => item.task_id === id)
        if (failed !== undefined) return [[id, { reanchor_failed: failed }]]
        return packet === undefined ? [] : [[id, { read_only_refs: packet.read_only_refs, ...(packet.edit_slices === undefined ? {} : { edit_slices: packet.edit_slices }) }]]
      }),
    )
    const anchored = await this.anchorRemaining(remaining, head, wave - 1, carried)
    // #232 review: wave 1's re-plan gets ids of its own: `orch-w1` is initial planning's family, whose
    // receipts (measured at the old head) the re-plan must not be offered.
    const outcome = await this.runOrchestrator(wave, { kind: 'WAVE_REPLAN', from_wave: wave, completed_task_ids: completed, remaining, oversized, anchored }, wave === 1 ? { runIdSuffix: '-split' } : {})
    if (outcome !== 'PLANNED') throw outcome
    const after = readBoard(this.repoRoot)
    this.emit({
      type: 'PROGRESS',
      wave_number: wave - 1,
      message: oneLine(`re-planned waves ${wave}..${after.total_waves}`),
      deterministic_steps: after.deterministic_zero_token_steps,
    })
  }

  /** Runs wave N; `resumeCycle` (#131) skips its merged tasks and resumes its review at that cycle. */
  private async runWave(wave: number, resumeCycle?: number, resume: { merging?: boolean } = {}): Promise<void> {
    let waveBase: string
    if (resumeCycle === undefined) {
      const started = await this.transact(draft => {
        draft.wave_number = wave
        draft.status = 'RUNNING'
        const entry = draft.waves[wave - 1]
        if (entry !== undefined) entry.phase = 'CODING'
        delete draft.escalation
      })
      this.emit({ type: 'WAVE_ROLLOVER', from_wave: wave - 1, to_wave: wave, total_waves: Math.max(1, started.total_waves) })
      const entry = started.waves[wave - 1]
      if (entry === undefined) throw new CswarmError('INTERNAL_ERROR', `wave ${wave} does not exist`)
      this.emitWave(wave, 'CODING', `wave ${wave}: ${entry.task_ids.length} task(s) coding`)
      // #12: a task start-up recovery adopted (its merge is already on swarm/<id>) is not run again,
      // and the wave is reviewed from where it started, so its review still sees the adopted merge.
      const adopted = entry.task_ids.filter(id => started.tasks[id]?.status === 'DONE')
      waveBase = adopted.length === 0 ? this.stagingHead() : wave === 1 ? started.base_commit : (started.waves[wave - 2]?.merged_commit ?? started.base_commit)

      await this.calibrateVerifyBaselines(entry.task_ids.filter(id => !adopted.includes(id)))
      await this.runAndMerge(wave, entry.task_ids.filter(id => !adopted.includes(id)), 'worker')
    } else {
      const resumed = await this.transact(draft => {
        draft.wave_number = wave
        draft.status = 'RUNNING'
        delete draft.escalation
      })
      // The wave started where the previous one merged (wave 1: the mission's base commit).
      waveBase = wave === 1 ? resumed.base_commit : (resumed.waves[wave - 2]?.merged_commit ?? resumed.base_commit)
      if (resume.merging === true) this.emitWave(wave, 'MERGING', `wave ${wave}: its review passed; merging resumes`)
      else this.emitWave(wave, 'REVIEWING', `wave ${wave}: its merged tasks are kept; review resumes at cycle ${resumeCycle}`, { review_cycle: resumeCycle })
    }

    const reviewPolicy = loadPolicy(this.policyPath).policy.opus_reviewer
    // #220: a new wave starts with no triage. A resumed review keeps the recorded triage of this
    // wave's last fix cycle only when that fix cycle ran to its end (see pendingTriage).
    const kept = resumeCycle === undefined || resume.merging === true ? undefined : this.pendingTriage(wave, resumeCycle)
    if (kept === undefined) await this.clearTriage()
    // #13: a wave killed in MERGING already passed its review: it is not paid for again.
    if (resume.merging !== true) for (let cycle = resumeCycle ?? 1; ; cycle++) {
      this.throwIfAborted()
      const triage = this.pendingTriage(wave, cycle)
      // $0 STALLED triage of the previous fix cycle, before another Opus review is paid for.
      const dispositions = triage === undefined ? undefined : await this.triageNoDiff(triage, cycle)
      const proofs = await this.runProofs(wave)
      if (triage !== undefined) this.triageIdenticalProofs(triage, cycle)
      // v0.1.16: the $0 post-merge combined gate on _staging. A failure goes straight to a wave
      // fixer with its compacted digest; no reviewer token is spent on a tree that does not hold.
      const gate = await this.integrationGate(wave, cycle, waveBase, proofs)
      if (gate !== undefined) {
        if (cycle >= reviewPolicy.maxReviewCycles) {
          throw new Stop('BLOCKED', `INTEGRATION_MERGE_VERIFY_FAILED: wave ${wave}: ${oneLine(gate.summary, 300)}; the cycle limit is ${reviewPolicy.maxReviewCycles}`)
        }
        // A post-merge gate fix cycle is not triaged: the next review gets no dispositions.
        await this.clearTriage()
        await this.runFixCycle(wave, cycle, gate.fixes, { joint: true })
        continue
      }
      const passed = await this.review(wave, cycle, waveBase, proofs, dispositions)
      if (passed) break
      if (cycle >= reviewPolicy.maxReviewCycles) {
        throw new Stop('BLOCKED', `REVIEW_FAILED: wave ${wave} failed ${cycle} review(s); the review cycle limit is ${reviewPolicy.maxReviewCycles}`)
      }
    }

    // MERGING -> MERGED
    await this.setWavePhase(wave, 'MERGING')
    this.emitWave(wave, 'MERGING', `wave ${wave}: merging`)
    const merged = await finalizeWaveStagingHead(this.repoRoot, this.missionId)
    // v0.1.16: the wave's VERIFIED PR-* rows are checkpointed at its swarm/<id> commit on disk now.
    stampVerifiedCommit(this.ledger(), merged)
    this.saveLedger()
    const board = await this.transact(draft => {
      const item = draft.waves[wave - 1]
      if (item === undefined) return
      item.phase = 'MERGED'
      item.merged_commit = merged
      draft.status = wave < draft.total_waves ? 'WAVE_ROLLOVER' : draft.status
      draft.anchor_progress = this.anchorProgress(draft)
    })
    await this.noteWaveQuality(board, wave, 'DONE')
    await this.telemetrySafe(recorder => recorder.flushWave(wave))
    this.emitWave(wave, 'MERGED', `wave ${wave} merged at ${merged.slice(0, 12)}`, {
      anchor_progress: board.anchor_progress ?? this.anchorProgress(board),
      deterministic_steps: board.deterministic_zero_token_steps,
    })
    if (wave < board.total_waves) await this.seamCheck(wave, board)
  }

  /**
   * v0.1.16 Michelin: the $0 post-wave seam check. Wave N+1's seam contracts are read against the
   * merged staging tree, with wave N's friction signals. Clean: no model turn. Drift: one bounded
   * re-plan (`orch-w<N+1>-replan`, at most SEAM_REPLAN_MAX_TURNS turns, no rollover) handed the drift
   * lines; a re-plan that does not write a plan stops the mission like a failed WAVE_REPLAN.
   */
  private async seamCheck(wave: number, board: BoardState): Promise<void> {
    const next = board.waves[wave]
    if (next === undefined) return
    const packets = this.verifiedPackets().packets
    // The seam check reads wave N+1's cards and a drift re-plan hands every later packet to the orchestrator.
    const nextTasks = next.task_ids.flatMap(id => packets.filter(packet => packet.task_id === id))
    const mergedResults = (board.waves[wave - 1]?.task_ids ?? []).flatMap(id => {
      const signals = this.signalsOf(id)
      return signals === undefined ? [] : [signals]
    })
    const seams = nextTasks.filter(task => task.spec_card?.seam_contract !== undefined).length
    const flagged = mergedResults.some(result => (result.friction_signals ?? []).length > 0)
    if (seams === 0 && !flagged) return
    const staging = stagingWorktreePath(this.repoRoot)
    const check = checkSeams({
      readFile: seamSourceReader(staging),
      mergedResults,
      nextWaveTasks: nextTasks,
    })
    await recordZeroTokenStep(this.repoRoot, { now: this.now() })
    if (check.clean) {
      this.emit({ type: 'PROGRESS', wave_number: wave, message: oneLine(`seam check before wave ${wave + 1}: ${plural(seams, 'seam contract')} hold (0 tokens)`) })
      return
    }
    await this.replanForSeamDrift(wave, board, packets, check.drift)
  }

  private async replanForSeamDrift(wave: number, board: BoardState, packets: readonly TaskPacket[], drift: readonly SeamDrift[]): Promise<void> {
    const lines = seamDriftLines(drift)
    this.emit({ type: 'PROGRESS', wave_number: wave, message: oneLine(`seam drift before wave ${wave + 1}: ${lines.join('; ')}; re-planning`) })
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`SEAM_DRIFT before wave ${wave + 1}: ${lines.join('; ')}`, 600) })
    })
    const remaining = board.waves.slice(wave).flatMap(item => item.task_ids).flatMap(id => packets.filter(packet => packet.task_id === id))
    const completed = board.waves.slice(0, wave).flatMap(item => item.task_ids)
    // #68: the planner is shown every remaining task's ranges at the staging head, never its receipt's.
    const anchored = await this.anchorRemaining(remaining, this.stagingHead(), wave)
    // A Stop thrown out of the re-plan (a transport that surfaces the tool error) is handled like one returned.
    const outcome = await this.runOrchestrator(
      wave + 1,
      {
        kind: 'WAVE_REPLAN',
        from_wave: wave + 1,
        completed_task_ids: completed,
        remaining,
        oversized: [],
        anchored,
        // Code-verified drift keeps the factual label; worker friction goes in as unverified reports.
        seam_drift: seamDriftLines(drift.filter(entry => entry.source !== 'worker')),
        seam_reports: seamDriftLines(drift.filter(entry => entry.source === 'worker')),
      },
      { runIdSuffix: '-replan', maxTurns: SEAM_REPLAN_MAX_TURNS, maxAttempts: 1 },
    ).catch((error: unknown) => {
      if (error instanceof Stop) return error
      throw error
    })
    // #131: a re-run resumes after the merged wave and would skip this seam check, so a seam re-plan
    // outage is not a resumable UNKNOWN_RETRY. #232: it is the re-plan's NEEDS_USER (no plan stop is a
    // block), which --rerun-failed refuses after merged waves.
    if (outcome instanceof Stop && failureCodeOf(outcome.reason) === 'UNKNOWN_RETRY') {
      const why = oneLine(`the seam re-plan before wave ${wave + 1}: count_tokens did not answer; start a new mission once it answers (${outcome.reason.replace(/; re-run with --rerun-failed[^;]*$/, '')})`, PLANNER_REASON_MAX_CHARS)
      throw await this.planNeedsUser(`orch-w${wave + 1}-replan${this.resumeSuffix}`, { kind: 'WAVE_REPLAN', from_wave: wave + 1, completed_task_ids: completed, remaining, oversized: [] }, 1, [why])
    }
    if (outcome !== 'PLANNED') throw outcome
    const after = readBoard(this.repoRoot)
    this.emit({ type: 'PROGRESS', wave_number: wave, message: oneLine(`re-planned waves ${wave + 1}..${after.total_waves} after seam drift`), deterministic_steps: after.deterministic_zero_token_steps })
  }

  // -------------------------------------------------------------------------------------------
  // Workers

  /**
   * Runs `taskIds` behind a per-tier prompt-cache warm-up barrier, then merges the ready ones in
   * task order. The first worker of each tier starts at once; its same-tier siblings start the
   * moment it reports its turn-1 usage (the shared system + tools + mission prefix is cached by
   * then), when it settles or errors, or after the warm-up timeout, whichever comes first.
   */
  private async runAndMerge(wave: number, taskIds: readonly string[], role: LedgerRole): Promise<void> {
    const order = [...taskIds]
    const barriers = new Map<string, Promise<void>>()
    // #21: a sibling's warm-up window opens once the leader's agent request is sent, not while the
    // leader still sets up its worktree (async git no longer blocks the loop through that).
    const leaderStarts = new Map<string, Promise<void>>()
    const slots = new Map<string, SiblingSlot>(order.map(id => [id, { taskId: id, controller: new AbortController(), settled: false }]))
    // v0.1.16: a systemic blocker (missing tool, env, credential or spec) stops every sibling that has
    // not edited a file yet: they would hit the same wall. Siblings with edits finish and may merge.
    const onSettled = (id: string, outcome: WorkerOutcome): WorkerOutcome => {
      const slot = slots.get(id)
      if (slot !== undefined) slot.settled = true
      // v0.1.17 fail-fast (user rule): the first stop cancels every running or queued sibling, edits or
      // not; nothing keeps spending after a failure. Siblings that already finished and passed are not
      // running: a prerequisite blocker still merges those (PARTIAL_WAVE_MERGE).
      if (outcome.kind === 'STOP') this.cancelRunningSiblings(wave, id, slots)
      return outcome
    }
    const jobs = order.map(id => {
      const tier = this.packetOf(id).tier
      const slot = slots.get(id) as SiblingSlot
      const leaderWarm = barriers.get(tier)
      if (leaderWarm === undefined) {
        let open: () => void = () => undefined
        let started: () => void = () => undefined
        barriers.set(tier, new Promise<void>(resolve => (open = resolve)))
        leaderStarts.set(tier, new Promise<void>(resolve => (started = resolve)))
        // Every way the leader ends (cancelled, refused, stopped, thrown) releases both: no sibling waits forever.
        return this.runWorkerWithRetry(wave, id, role, open, slot, started)
          .finally(() => {
            started()
            open()
          })
          .then(outcome => onSettled(id, outcome))
      }
      // No barrier (offline tests): start in task order, exactly as the leader did.
      if (this.warmupTimeoutMs <= 0) return this.runWorkerWithRetry(wave, id, role, undefined, slot).then(outcome => onSettled(id, outcome))
      return this.awaitCacheWarmup(leaderStarts.get(tier) as Promise<void>, leaderWarm).then(() => this.runWorkerWithRetry(wave, id, role, undefined, slot)).then(outcome => onSettled(id, outcome))
    })
    const settled = await Promise.all(jobs)
    const ready = settled.filter((item): item is Extract<WorkerOutcome, { kind: 'READY' }> => item.kind === 'READY')
    const stops = settled.flatMap(item => (item.kind === 'STOP' ? [item.stop] : []))
    if (stops.length > 0 || this.controller.signal.aborted) {
      const rank: Record<StopKind, number> = { ABORTED: 0, FAILED: 1, BLOCKED: 2, NEEDS_USER: 3 }
      const first = this.controller.signal.aborted ? new Stop('ABORTED', 'ABORTED: the run was stopped') : ([...stops].sort((a, b) => rank[a.kind] - rank[b.kind])[0] as Stop)
      // Only a prerequisite blocker (report_blocker, or the person's answer) keeps verified siblings; a
      // failing verify or a gate error keeps the old contract: nothing of the wave merges.
      const prerequisite = first.kind === 'NEEDS_USER' || (first.kind === 'BLOCKED' && first.reason.startsWith('WORKER_BLOCKER_'))
      if (this.controller.signal.aborted || !prerequisite) {
        for (const item of ready) await this.discardWorker(item.lease, 'not merged: the wave stopped')
        throw first
      }
      // v0.1.16 PARTIAL_WAVE_MERGE: a sibling that passed every mechanical gate keeps its work on
      // swarm/<mission_id> (task DONE, commit on the board) before the run halts on the blocker.
      await this.mergeVerifiedSiblings(wave, order, ready, first)
      throw first
    }
    for (const id of order) {
      this.throwIfAborted()
      const item = ready.find(entry => entry.taskId === id)
      if (item === undefined) continue
      const result = await mergeWorkerIntoStaging(this.repoRoot, this.missionId, item.lease.packet, { verifyOutputs: !this.verificationDisabled() })
      if (!result.ok) {
        await this.setTask(id, { status: 'FAILED', current_action: '' }, `${id}: ${result.code}`)
        for (const rest of ready.filter(entry => order.indexOf(entry.taskId) > order.indexOf(id))) await this.discardWorker(rest.lease, 'not merged: an earlier merge failed')
        const files = result.conflictingFiles ?? result.offendingFiles ?? []
        throw new Stop('BLOCKED', `${result.code}: ${oneLine(result.message, 300)}${files.length > 0 ? ` (${files.join(', ')})` : ''}`, id)
      }
      await this.transact(draft => {
        const task = draft.tasks[id]
        if (task !== undefined) {
          task.status = 'DONE'
          task.current_action = ''
        }
        if (result.merged && !draft.completed_commits.includes(result.mergedCommit)) draft.completed_commits.push(result.mergedCommit)
      })
      const task = readBoard(this.repoRoot).tasks[id] as TaskProgressRecord
      this.emit({ type: 'PROGRESS', wave_number: wave, message: oneLine(`${id}: merged${result.merged ? ` at ${result.mergedCommit.slice(0, 12)}` : ' (no changes)'}`), task })
    }
  }

  /** Cancels every unsettled sibling of `stoppedId` (running or queued, edits or not). */
  private cancelRunningSiblings(wave: number, stoppedId: string, slots: ReadonlyMap<string, SiblingSlot>): void {
    const cancelled: string[] = []
    for (const slot of slots.values()) {
      if (slot.taskId === stoppedId || slot.settled || slot.controller.signal.aborted) continue
      slot.controller.abort(SIBLING_CANCEL_REASON)
      cancelled.push(slot.taskId)
    }
    if (cancelled.length > 0) this.emit({ type: 'PROGRESS', wave_number: wave, message: oneLine(`${stoppedId} stopped; cancelled sibling(s) ${cancelled.join(', ')}`) })
  }

  /** Merges a stopped wave's verified siblings in task order; the first merge failure discards the rest. */
  private async mergeVerifiedSiblings(wave: number, order: readonly string[], ready: readonly Extract<WorkerOutcome, { kind: 'READY' }>[], stop: Stop): Promise<void> {
    let failed = false
    for (const id of order) {
      const item = ready.find(entry => entry.taskId === id)
      if (item === undefined) continue
      if (failed || item.lease.packet.tier === 'haiku') {
        await this.discardWorker(item.lease, 'not merged: the wave stopped')
        continue
      }
      const result = await mergeWorkerIntoStaging(this.repoRoot, this.missionId, item.lease.packet, { verifyOutputs: !this.verificationDisabled() })
      if (!result.ok) {
        failed = true
        await this.discardWorker(item.lease, `not merged: ${result.code}`)
        continue
      }
      await this.transact(draft => {
        const task = draft.tasks[id]
        if (task !== undefined) {
          task.status = 'DONE'
          task.current_action = ''
        }
        if (result.merged && !draft.completed_commits.includes(result.mergedCommit)) draft.completed_commits.push(result.mergedCommit)
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${PARTIAL_WAVE_MERGE_DECISION} ${id}: verified; merged${result.merged ? ` at ${result.mergedCommit.slice(0, 12)}` : ' (no changes)'} while wave ${wave} stopped on ${failureCodeOf(stop.reason)}`, 600) })
      })
      await this.creditPartialMerge(id, item.lease.packet)
      const task = readBoard(this.repoRoot).tasks[id] as TaskProgressRecord
      this.emit({ type: 'PROGRESS', wave_number: wave, message: oneLine(`${id}: kept (verified) on the staging branch while the wave stopped`), task })
    }
  }

  /**
   * v0.1.17: a sibling kept by PARTIAL_WAVE_MERGE passed its verify_cmd and every mechanical gate,
   * so the OC-* / PR-* ids only it claims count as verified in the stop's tallies (they used to read
   * 0/N checks · 0/M verified). Ids another, unmerged task also claims stay open.
   */
  private async creditPartialMerge(taskId: string, packet: TaskPacket): Promise<void> {
    let others: TaskPacket[] = []
    try {
      others = this.verifiedPackets().packets.filter(item => item.task_id !== taskId)
    } catch {
      return
    }
    const board = readBoard(this.repoRoot)
    const shared = new Set(others.filter(item => board.tasks[item.task_id]?.status !== 'DONE').flatMap(item => [...item.satisfies_outcomes, ...item.produces_proofs]))
    const entries: MatrixEntry[] = []
    for (const id of new Set([...packet.satisfies_outcomes, ...packet.produces_proofs])) {
      if (shared.has(id) || this.matrixEntry(id)?.status === 'PASS') continue
      entries.push({ id, status: 'PASS', evidence: `${PARTIAL_WAVE_MERGE_DECISION} ${taskId}: verify and mechanical gates passed; merged before the stop, not yet reviewed` })
    }
    await this.recordMatrix(entries)
  }

  /** #15: an anchor id's latest recorded matrix row. */
  private matrixEntry(id: string): MatrixEntry | undefined {
    return Object.prototype.hasOwnProperty.call(this.facts.matrix, id) ? this.facts.matrix[id] : undefined
  }

  /** #15: a task's latest accepted result packet signals. */
  private signalsOf(taskId: string): TaskSignals | undefined {
    return Object.prototype.hasOwnProperty.call(this.facts.signals, taskId) ? this.facts.signals[taskId] : undefined
  }

  /** #15: outcome-matrix rows, logged as one OUTCOME_MATRIX event. */
  private async recordMatrix(entries: readonly MatrixEntry[]): Promise<void> {
    if (entries.length === 0) return
    await this.recordFacts(OUTCOME_MATRIX_KIND, { entries: entries.map(({ id, status, evidence }) => ({ id, status, evidence })) })
  }

  /**
   * #15: appends one executor-fact event to the board log, then folds it into `facts`. The event is
   * folded once before it is appended, so a record the projection would refuse is never written.
   */
  private async recordFacts(kind: string, data: Record<string, unknown>): Promise<void> {
    reduceExecutorFacts(this.facts, { kind, data })
    for (const event of await this.appendFact(kind, data)) this.facts = reduceExecutorFacts(this.facts, event)
  }

  /** #220: appends one review-fact event (TRIAGE, FIX_DISPOSITION, PROOF_FAILURE), planned first like recordFacts. */
  private async recordReviewFact(kind: string, data: Record<string, unknown>): Promise<void> {
    reduceReviewFacts(this.reviewFacts, { kind, data })
    for (const event of await this.appendFact(kind, data)) this.reviewFacts = reduceReviewFacts(this.reviewFacts, event)
  }

  private async appendFact(kind: string, data: Record<string, unknown>): Promise<ReturnType<typeof appendBoardFacts>> {
    const key = `${kind.toLowerCase()}:${this.runId || this.missionId}:${++this.factCount}`
    return withBoardLock(this.repoRoot, () => appendBoardFacts(this.repoRoot, this.runId || this.missionId, [{ kind, key, data }]))
  }

  private async discardWorker(lease: SpawnLease, why: string): Promise<void> {
    try {
      await abortAndCleanupWorker(this.repoRoot, this.missionId, lease.taskId, lease.workerId, lease.stagingHead, lease.editTargets)
    } catch {
      // Best effort: the partial diff is evidence, not a gate.
    }
    await this.setTask(lease.taskId, { status: 'ABORTED', current_action: '' }, `${lease.taskId}: ${why}`)
  }

  /**
   * Resolves when the tier leader's cache write committed, the timeout passed, or the run stopped.
   * The timeout counts from the leader's agent request, not from its worktree setup.
   */
  private async awaitCacheWarmup(leaderStarted: Promise<void>, leaderWarm: Promise<void>): Promise<void> {
    if (this.warmupTimeoutMs <= 0 || this.controller.signal.aborted) return
    const stopWait = new AbortController()
    const onAbort = (): void => stopWait.abort()
    this.controller.signal.addEventListener('abort', onAbort, { once: true })
    const stopped = new Promise<void>(resolve => stopWait.signal.addEventListener('abort', () => resolve(), { once: true }))
    try {
      await Promise.race([leaderStarted, stopped])
      if (stopWait.signal.aborted) return
      await Promise.race([leaderWarm, sleep(this.warmupTimeoutMs, stopWait.signal)])
    } finally {
      stopWait.abort()
      this.controller.signal.removeEventListener('abort', onAbort)
    }
  }

  private async runWorkerWithRetry(wave: number, taskId: string, role: LedgerRole, onFirstUsage?: () => void, slot?: SiblingSlot, onStarted?: () => void): Promise<WorkerOutcome> {
    let outcome = await this.runWorker(wave, taskId, role, 0, onFirstUsage, slot, onStarted)
    for (let attempt = 1; outcome.kind === 'NEED_CONTEXT'; attempt++) {
      if (attempt > MAX_NEED_CONTEXT_RETRIES) {
        return { kind: 'STOP', stop: new Stop('BLOCKED', `REPEATED_NEED_CONTEXT: ${taskId} still needs ${outcome.missing.join(', ') || 'unnamed files'} after ${MAX_NEED_CONTEXT_RETRIES} re-measured retry`, taskId) }
      }
      // #36: a count outage while re-measuring is this worker's stop, so its siblings are cancelled as usual.
      // #131: the re-measure runs under the slot signal: a sibling's stop cancels its count too.
      const signal = slot === undefined ? undefined : AbortSignal.any([this.controller.signal, slot.controller.signal])
      const resized = await this.remeasureWithMissing(taskId, outcome.missing, signal).catch((error: unknown) => {
        if (error instanceof Stop && failureCodeOf(error.reason) === 'UNKNOWN_RETRY') return error
        throw error
      })
      if (isCancelled(slot) && !this.controller.signal.aborted) {
        await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first' }, `${taskId}: cancelled while re-measuring (sibling stop)`)
        return { kind: 'CANCELLED', taskId }
      }
      if (resized !== undefined) return { kind: 'STOP', stop: resized }
      outcome = await this.runWorker(wave, taskId, role, attempt, undefined, slot)
    }
    return outcome
  }

  /**
   * v0.1.16 audit P0-2: the engine's only packet read; every packet is verified on every read. A failure
   * stops the mission with the recovery that works (a BLOCKED board is never resumed).
   */
  private verifiedPackets(board?: BoardState): VerifiedPackets {
    try {
      return loadVerifiedPackets(this.repoRoot, board)
    } catch (error) {
      if (!(error instanceof CswarmError)) throw error
      const id = /^task ([^\s:,]+)/.exec(error.message)?.[1]
      // The loader may already end in the reset advice; say it once (P0-2 r5 F1).
      const why = oneLine(messageOf(error), 300).replace(/;\s*run \/swarm-reset and re-plan$/, '')
      throw new Stop('BLOCKED', `${error.code}: ${id ?? 'packets'}: ${why}; no worker was started for it; run /swarm-reset and re-plan`, id)
    }
  }

  /** Adds the files a worker asked for to its refs and re-measures at the staging head. */
  private async remeasureWithMissing(taskId: string, missing: readonly string[], signal?: AbortSignal): Promise<Stop | undefined> {
    const packet = this.packetOf(taskId)
    const head = this.stagingHead()
    const refs = new Set(packet.read_only_refs)
    // v0.1.17 live gate (run 4): a window of one of the task's own sliced monoliths joins its
    // edit_slices (the worker edits through it), never read_only_refs, and is never dropped.
    const slices: EditSlices = Object.fromEntries(Object.entries(packet.edit_slices ?? {}).map(([path, list]) => [path, [...list]]))
    const usable = missing.filter(spec => {
      const parsed = normalizeRepoPath(spec, { allowLineRange: true, allowGlobs: false })
      if (!parsed.ok) return false
      if (packet.edit_targets.includes(parsed.filePath)) {
        const own = slices[parsed.filePath]
        if (own === undefined || parsed.startLine === undefined || parsed.endLine === undefined) return false
        if (own.some(slice => slice.start_line <= (parsed.startLine as number) && (parsed.endLine as number) <= slice.end_line)) return false
        own.push({ start_line: parsed.startLine, end_line: parsed.endLine, label: 'need_context' })
        own.sort((a, b) => a.start_line - b.start_line || a.end_line - b.end_line)
        return true
      }
      if (git(this.repoRoot, ['cat-file', '-e', `${head}:${parsed.filePath}`]).status !== 0) return false
      refs.add(spec)
      return true
    })
    if (usable.length === 0) return new Stop('BLOCKED', `REPEATED_NEED_CONTEXT: ${taskId} asked for no file that exists at the staging head and no new window of its sliced edit targets (${missing.join(', ') || 'none named'})`, taskId)
    const candidate = { ...manifestOf(packet), read_only_refs: [...refs], ...(packet.edit_slices === undefined ? {} : { edit_slices: slices }) }
    const result = await this.measure(candidate, head, undefined, this.isFixTask(taskId), signal)
    await recordZeroTokenStep(this.repoRoot, { now: this.now() })
    if (result.verdict !== 'ADMIT' || !('receipt_hash' in result)) {
      return new Stop('BLOCKED', `OVERSIZED_NEED_CONTEXT: ${taskId} with ${usable.join(', ')} measures ${result.measured_initial} tokens, over the ${result.max_initial_allowed} limit by ${result.over_by ?? 0}`, taskId)
    }
    const receiptHash = (result as { receipt_hash: string }).receipt_hash
    await this.transact(
      (draft, list) => {
        const index = list.findIndex(entry => entry.task_id === taskId)
        if (index >= 0) list[index] = { ...packet, read_only_refs: result.manifest.read_only_refs, ...(packet.edit_slices === undefined ? {} : { edit_slices: slices }), receipt_hash: receiptHash }
        const task = draft.tasks[taskId]
        if (task !== undefined) task.measured_initial_tokens = result.measured_initial
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: `NEED_CONTEXT ${taskId}: re-measured with ${usable.join(', ')} (${result.measured_initial} tokens)` })
      },
      { packets: true },
    )
    return undefined
  }

  private async runWorker(wave: number, taskId: string, role: LedgerRole, attempt: number, onFirstUsage?: () => void, slot?: SiblingSlot, onStarted?: () => void): Promise<WorkerOutcome> {
    if (this.controller.signal.aborted) return { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
    if (slot?.controller.signal.aborted === true) {
      onFirstUsage?.()
      await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first' }, `${taskId}: cancelled before it started`)
      return { kind: 'CANCELLED', taskId }
    }
    let lease: SpawnLease
    try {
      lease = await this.gate.admit({ taskId, waveNumber: wave })
    } catch (error) {
      const code = error instanceof CswarmError ? error.code : 'SPAWN_REFUSED'
      return { kind: 'STOP', stop: new Stop('BLOCKED', spawnRefusedText(code, messageOf(error)), taskId) }
    }
    let keepWorktree = false
    // Fail-fast: a sibling may stop while this one waits in admit; it never starts with an aborted signal.
    if (isCancelled(slot)) {
      lease.release()
      onFirstUsage?.()
      await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first' }, `${taskId}: cancelled before it started`)
      return { kind: 'CANCELLED', taskId }
    }
    if (slot !== undefined) slot.lease = lease
    const signal = slot === undefined ? this.controller.signal : AbortSignal.any([this.controller.signal, slot.controller.signal])
    // v0.1.17 re-run: a re-run's agents carry their own ids, so the failed attempt's ledger entries stay.
    const base = `${lease.workerId}${this.runSuffix}`
    const runId = attempt === 0 ? base : `${base}-retry${attempt}`
    const probe: GateProbe = { verifyExit: null, verifyDurationMs: null }
    // Turn-1 context actually seen: the first usage that reports a context size (calibration only).
    let turn1Actual: number | null = null
    let result: AgentTransportResult | undefined
    let peak = { turn: 0, step_context_tokens: 0, peak_step_context_tokens: 0 }
    let verdict: WorkerOutcome | undefined
    const startedMs = this.now().getTime()
    let firstUsage = onFirstUsage
    // v0.1.18: a continuation may widen the task's edit targets (a hoisted test file); the partial diff keeps them.
    let cleanupTargets = lease.editTargets
    try {
      const packet = lease.packet
      const worktree = await createWorkerWorktree(this.repoRoot, this.missionId, lease.workerId)
      // Fail-fast again: a sibling may stop while git sets up the worktree (the finally cleans it).
      if (isCancelled(slot)) {
        await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first' }, `${taskId}: cancelled before it started`)
        verdict = { kind: 'CANCELLED', taskId }
        return verdict
      }
      await this.setTask(taskId, { status: 'ACTIVE', current_action: 'starting', turn: 0, step_context_tokens: 0 }, `${taskId}: started (${runId})`)
      const board = readBoard(this.repoRoot)
      const files = loadInjectedFiles(this.repoRoot, lease.stagingHead, packet)
      const input = { mission: this.missionContext(board), task: packet, files, lessons: this.lessonsForWave(wave) }
      const prompt = packet.tier === 'haiku' ? buildHaikuGruntPrompt(input) : buildSonnetCoderPrompt(input)
      const live = { ...(board.tasks[taskId] as TaskProgressRecord) }
      result = await this.runAgent({
        role: packet.tier === 'haiku' ? 'haiku_grunt' : 'sonnet_coder',
        agentRunId: runId,
        ledgerRole: role,
        missionId: this.missionId,
        wave,
        taskId,
        taskTitle: packet.title,
        prompt,
        repoRoot: this.repoRoot,
        cwd: worktree.worktreePath,
        task: packet,
        preInjected: preInjectedOf(files),
        maxTurns: lease.maxTurns,
        signal,
        onUsage: event => {
          if (turn1Actual === null && event.turn <= 1 && event.step_context_tokens > 0) turn1Actual = event.step_context_tokens
          // The first usage of turn 1 means the shared prompt prefix is cached: release the siblings.
          if (firstUsage !== undefined) {
            const release = firstUsage
            firstUsage = undefined
            release()
          }
          this.emit(event)
        },
        onProgress: patch => this.liveProgress(live, patch),
        // The request is with the transport: the siblings' warm-up window starts now.
      }, onStarted)
      peak = { turn: Math.min(result.breaker?.turns_completed ?? 0, live.max_turns), step_context_tokens: result.breaker?.step_context_tokens ?? 0, peak_step_context_tokens: Math.max(live.peak_step_context_tokens, result.breaker?.peak_step_context_tokens ?? 0) }
      await this.recordLedger(result.ledgerEntry)
      if (isCancelled(slot) && !this.controller.signal.aborted) {
        // Cancelled by a sibling's systemic blocker: its worktree (no edits) is cleaned below.
        await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first', ...peak }, `${taskId}: cancelled (sibling blocker)`)
        verdict = { kind: 'CANCELLED', taskId }
        return verdict
      }
      verdict = await this.postWorkerGate(wave, lease, runId, result, peak, probe, role)
      // v0.1.18: a sibling stopped the wave while this task sat in its gates. A gate stop is moot (the
      // task re-runs with the wave) and must neither start a repair pass nor stand as the wave's reason.
      if (verdict.kind === 'STOP' && isCancelled(slot) && !this.controller.signal.aborted) {
        await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first', ...peak }, `${taskId}: cancelled in its gates (sibling stop)`)
        verdict = { kind: 'CANCELLED', taskId }
        return verdict
      }
      // v0.2 (#35): a first pass that reached its context soft cap and did not get through the gates
      // hands off to a fresh session in this worktree (at most HANDOFF_MAX_PASSES), not to a continuation.
      if (verdict.kind === 'STOP' && shouldHandOff({ outcome: result.outcome, stopKind: verdict.stop.kind, planFault: verdict.stop.planFault === true, role, tier: lease.packet.tier, aborted: this.controller.signal.aborted, used: 0 })) {
        verdict = await this.runHandoffs({ wave, lease, role, firstRunId: runId, firstResult: result, first: verdict.stop, input, signal, live, slot })
        keepWorktree = verdict.kind === 'READY'
        return verdict
      }
      // The soft-cap check takes the larger of the live breaker peak and the reconciled ledger peak.
      const spent = Math.max(peak.peak_step_context_tokens, result.ledgerEntry.peak_step_context_tokens ?? 0)
      // v0.1.17 live gate (run 5): a first pass that hit its turn limit with edits gets one bounded continuation.
      const eligible = verdict.kind === 'STOP' && !this.controller.signal.aborted && role === 'worker' && lease.packet.tier === 'sonnet' && spent < lease.softCap
      // v0.2 (#34): a first pass stopped at its token budget still takes this continuation, not the #35
      // handoff: the budget stop aborts the session with no wrap-up turn, so no packet says what is left.
      const turnLimited = eligible && verdict.kind === 'STOP' && failureCodeOf(verdict.stop.reason) === 'WORKER_FAILED' && (TURN_LIMIT_ERROR.test((result.error ?? '').trim()) || result.activityStop?.code === 'ACTIVITY_TOKEN_BUDGET')
      // v0.1.17 live run 18: a worker that reports FAILED because verify fails in a test outside its
      // edit_slices gets the same bounded window continuation; any other FAILED report stands.
      // v0.1.18 (billing run): so does a FAILED report (or a red verify claimed DONE) whose failing
      // tests a later task owns: the continuation hands those test files to this task (hoist).
      const stopCode = verdict.kind === 'STOP' ? failureCodeOf(verdict.stop.reason) : ''
      const downstream = eligible && (stopCode === 'WORKER_REPORTED_FAILED' || stopCode === 'VERIFY_FAILED') && this.hasDownstreamEditors(taskId)
      const reportedOutside = eligible && verdict.kind === 'STOP' && stopCode === 'WORKER_REPORTED_FAILED' && lease.packet.edit_slices !== undefined
      if ((turnLimited || reportedOutside || downstream) && verdict.kind === 'STOP') {
        const next = await this.turnLimitContinuation(lease, runId, verdict.stop, turnLimited ? 'turn_limit' : 'reported_failed', { slices: turnLimited || reportedOutside })
        if (next !== undefined && 'green' in next) {
          const claimed = { ...result, outcome: 'COMPLETED' as const, error: undefined, packet: { status: 'DONE', files_changed: next.files, verify: { cmd: lease.packet.verify_cmd, exit_code: 0, passed: true, summary: next.summary }, notes: `turn limit reached; the supervisor ran verify (exit 0) and submitted these bytes` } }
          verdict = await this.postWorkerGate(wave, lease, runId, claimed, peak, probe, role)
        } else if (next !== undefined) {
          cleanupTargets = next.lease.editTargets
          verdict = await this.runGateRepair({ wave, lease: next.lease, role, first: next.first, firstRunId: runId, firstResult: result, input, signal, live, ...(next.hoisted.length === 0 ? {} : { hoisted: next.hoisted }), windowsAdded: next.windowsAdded })
          keepWorktree = verdict.kind === 'READY'
          return verdict
        }
      }
      if (this.gateRepairEligible(verdict, lease, role, probe, { peak_step_context_tokens: spent })) {
        verdict = await this.runGateRepair({ wave, lease, role, first: verdict.stop, firstRunId: runId, firstResult: result, input, signal, live })
      }
      keepWorktree = verdict.kind === 'READY'
      return verdict
    } catch (error) {
      keepWorktree = false
      const message = messageOf(error)
      if (this.controller.signal.aborted) verdict = { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
      // #36: a count_tokens outage (turn-limit continuation or gate-repair re-measure) keeps its re-runnable FAILED stop.
      else if (error instanceof Stop) verdict = { kind: 'STOP', stop: error }
      // #140: a gate run wrote into the main checkout's linked dependency dir: a re-runnable task fault, not BLOCKED.
      else if (error instanceof CswarmError && error.code === 'DEPENDENCY_DIR_WRITE') verdict = { kind: 'STOP', stop: new Stop('FAILED', `DEPENDENCY_DIR_WRITE: ${taskId}: ${oneLine(message, 300)}`, taskId) }
      // #27: a proof gate's unmutated control run was red in its throwaway checkout (SYSTEMIC: the verify
      // needs something a fresh copy lacks): BLOCKED, never a pass, and the worker's worktree is kept
      // for inspection (/swarm-reset removes it).
      else if (error instanceof CswarmError && error.code === 'PROOF_CHECKOUT_DIVERGED') {
        keepWorktree = true
        verdict = { kind: 'STOP', stop: new Stop('BLOCKED', `PROOF_CHECKOUT_DIVERGED: ${taskId}: ${oneLine(message, 300)}; the worktree .swarm/wt/${lease.workerId} is kept`, taskId) }
      }
      // #27: the control run timed out there (TRANSIENT: load, not the task): a re-runnable stop, never a
      // pass. The worktree goes (its partial diff is saved) so --rerun-failed can make it again.
      else if (error instanceof CswarmError && error.code === 'PROOF_CONTROL_TIMEOUT') verdict = { kind: 'STOP', stop: new Stop('FAILED', `PROOF_CONTROL_TIMEOUT: ${taskId}: ${oneLine(message, 300)}; re-run with --rerun-failed`, taskId) }
      else if (isUsageWindowText(message)) verdict = { kind: 'STOP', stop: new Stop('BLOCKED', rateLimitReason(runId, message), taskId) }
      else verdict = { kind: 'STOP', stop: new Stop('BLOCKED', `WORKER_ERROR: ${taskId}: ${oneLine(message, 300)}`, taskId) }
      // Never leave the faulting task ACTIVE / VERIFYING on the board.
      try {
        await this.setTask(taskId, { status: verdict.stop.kind === 'ABORTED' ? 'ABORTED' : 'FAILED', current_action: '' }, `${taskId}: ${failureCodeOf(verdict.stop.reason)}`)
      } catch {
        // finishStopped closes it as well.
      }
      return verdict
    } finally {
      firstUsage?.()
      // Every worker that ran is recorded, whatever the gate did (a throw included).
      if (result !== undefined && verdict !== undefined) {
        const ran = { result, verdict }
        await this.telemetrySafe(recorder => this.recordAttempt(recorder, { wave, lease, role, attempt, runId, result: ran.result, peak, probe, verdict: ran.verdict, startedMs, turn1Actual }))
        this.noteAttemptQuality(taskId, role, ran.result, ran.verdict)
      }
      if (!keepWorktree) {
        try {
          await abortAndCleanupWorker(this.repoRoot, this.missionId, taskId, lease.workerId, lease.stagingHead, cleanupTargets)
        } catch {
          // Nothing left to clean.
        }
      }
      lease.release()
    }
  }

  /**
   * v0.2 E11.2 (#35): the in-task handoff. The session `from` reached its context soft cap and stopped
   * in the gates; a fresh session continues in the same worktree with a capped `<HANDOFF>` note (done,
   * remaining, failing) as the end of its turn-1 message, then every post-turn gate runs again. A
   * session that soft-caps again hands off again, at most HANDOFF_MAX_PASSES times; each handoff
   * writes its receipt (`<run>-note.json`: the note and its measured size against the cap).
   */
  private async runHandoffs(input: {
    wave: number
    lease: SpawnLease
    role: LedgerRole
    firstRunId: string
    firstResult: AgentTransportResult
    first: Stop
    input: Parameters<typeof buildSonnetCoderPrompt>[0]
    signal: AbortSignal
    live: TaskProgressRecord
    slot: SiblingSlot | undefined
  }): Promise<WorkerOutcome> {
    const { wave, lease, role } = input
    const taskId = lease.taskId
    const packet = lease.packet
    const quality = this.qualityOf(taskId)
    // Budget: each handoff session runs on a fresh per-session token / wall-clock budget (the first
    // pass's own limits), so a task spends at most 1 + HANDOFF_MAX_PASSES sessions' worth; there is no
    // separate task-level cap. HANDOFF_MAX_PASSES is what bounds it.
    let from = { runId: input.firstRunId, result: input.firstResult, stop: input.first }
    let used = 0
    for (;;) {
      if (this.controller.signal.aborted) return { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
      if (input.signal.aborted) {
        await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first' }, `${taskId}: cancelled before its handoff (sibling stop)`)
        return { kind: 'CANCELLED', taskId }
      }
      used++
      const runId = handoffRunId(input.firstRunId, used)
      const capped = capResultPacket(from.result.packet ?? from.result.finalText, taskId, `.swarm/results/${from.runId}.json`)
      const remaining = capped.ok ? capped.packet.notes : oneLine(from.result.finalText ?? '', HANDOFF_REMAINING_MAX_CHARS)
      const facts = { task_id: taskId, from_run_id: from.runId, pass: used, verify_cmd: packet.verify_cmd, done: await this.filesTouched(lease.workerId), remaining, failing: [from.stop.reason] }
      const note = renderHandoffNote(facts)
      this.writeResult(`${runId}-note`, handoffReceipt(facts, runId, note))
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`HANDOFF ${runId}: ${from.runId} reached its context soft cap after ${failureCodeOf(from.stop.reason)}; a fresh session continues in the same worktree (handoff ${used} of ${HANDOFF_MAX_PASSES}, note ${note.bytes} of ${note.cap_bytes} bytes${note.truncated ? ', cut' : ''})`, 600) })
      })
      await this.setTask(taskId, { status: 'ACTIVE', current_action: `handoff ${used} of ${HANDOFF_MAX_PASSES}` }, `${taskId}: handoff (${runId})`)
      // A fresh session starts a fresh peak: the first pass's (at or over the soft cap) is not this one's.
      const live = { ...input.live, status: 'ACTIVE' as const, turn: 0, step_context_tokens: 0, peak_step_context_tokens: 0 }
      let result: AgentTransportResult
      try {
        result = await this.runAgent({
          role: 'sonnet_coder',
          agentRunId: runId,
          ledgerRole: role,
          missionId: this.missionId,
          wave,
          taskId,
          taskTitle: packet.title,
          prompt: buildHandoffPrompt(buildSonnetCoderPrompt(input.input), note),
          repoRoot: this.repoRoot,
          cwd: join(this.repoRoot, '.swarm', 'wt', lease.workerId),
          task: packet,
          preInjected: preInjectedOf(input.input.files),
          maxTurns: lease.maxTurns,
          signal: input.signal,
          onUsage: event => this.emit(event),
          onProgress: patch => this.liveProgress(live, patch),
        })
      } catch (error) {
        if (this.controller.signal.aborted) return { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
        await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: handoff errored`)
        return { kind: 'STOP', stop: new Stop('FAILED', `${from.stop.reason} (handoff ${runId} errored: ${oneLine(messageOf(error), 200)})`, taskId, from.stop.logPath) }
      }
      await this.recordLedger(result.ledgerEntry)
      quality.totalTokens += billedOf(result.ledgerEntry)
      const peak = { turn: Math.min(result.breaker?.turns_completed ?? 0, live.max_turns), step_context_tokens: result.breaker?.step_context_tokens ?? 0, peak_step_context_tokens: result.breaker?.peak_step_context_tokens ?? 0 }
      const probe: GateProbe = { verifyExit: null, verifyDurationMs: null }
      const verdict = await this.postWorkerGate(wave, lease, runId, result, peak, probe, role)
      if (verdict.kind !== 'STOP') return verdict
      if (isCancelled(input.slot) && !this.controller.signal.aborted) {
        await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first', ...peak }, `${taskId}: cancelled in its handoff's gates (sibling stop)`)
        return { kind: 'CANCELLED', taskId }
      }
      if (!shouldHandOff({ outcome: result.outcome, stopKind: verdict.stop.kind, planFault: verdict.stop.planFault === true, role, tier: packet.tier, aborted: this.controller.signal.aborted, used })) {
        // A handoff session that ended under its soft cap gets the same bounded gate repair a first pass does,
        // follow-ups (testfix, gatefix2) included: the repair starts from this session's peak, not the first
        // pass's. The turn-limit and slice continuations stay first-pass only.
        if (this.gateRepairEligible(verdict as WorkerOutcome, lease, role, probe, { peak_step_context_tokens: Math.max(peak.peak_step_context_tokens, result.ledgerEntry.peak_step_context_tokens ?? 0) })) return this.runGateRepair({ wave, lease, role, first: verdict.stop, firstRunId: runId, firstResult: result, input: input.input, signal: input.signal, live: { ...live, ...peak } })
        if (result.outcome !== 'SOFT_CAPPED' || used < HANDOFF_MAX_PASSES || verdict.stop.kind !== 'FAILED') return verdict
        const stop = verdict.stop
        return { ...verdict, stop: new Stop(stop.kind, `${stop.reason} (context soft cap reached again after ${HANDOFF_MAX_PASSES} handoffs)`, stop.taskId, stop.logPath, stop.question, stop.planFault) }
      }
      from = { runId, result, stop: verdict.stop }
    }
  }

  /**
   * v0.1.17 live gate (run 5): a sonnet worker that ended on the SDK's turn limit after editing its
   * targets gets one continuation: verify runs on its edits; each failing test it names inside a
   * sliced edit target joins edit_slices (the enclosing symbol, located in base coordinates by name);
   * the widened task is re-measured; then the bounded gate-repair pass (GATE_REPAIR_MAX_TURNS) runs
   * with the failure, and every post-turn gate runs again. undefined keeps the WORKER_FAILED stop: no
   * edit to a target, a re-measure over budget, or an abort.
   */
  /** v0.1.17 live run 16: runs verify in `worktree`; the changed edit targets and a summary when it exits 0. */
  /**
   * v0.1.17 live run 26: did the continuation repair make progress? The failing test cases of the
   * turn-limit verify (before) against a fresh verify of the repair's bytes (after): progress when some
   * still fail, fewer than before, and every one of them failed before (nothing newly broken).
   */
  private async continuationProgress(worktree: string, packet: TaskPacket, firstRunId: string, runId: string): Promise<{ before: number; after: string[]; log: string } | undefined> {
    const beforeLog = join(this.repoRoot, '.swarm', 'logs', `${firstRunId}-turn-limit-verify.log`)
    if (!existsSync(beforeLog)) return undefined
    const before = failingTestCasesOf(stripVerifyNoise(readLogForScan(beforeLog, 256 * 1024)))
    const logPath = join(this.repoRoot, '.swarm', 'logs', `${runId}-progress-verify.log`)
    const run = await runDeterministicCommand({
      cmd: packet.verify_cmd,
      cwd: worktree,
      logPath,
      signal: this.controller.signal,
      ...toolchainEnv(worktree, this.repoRoot),
      onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
    })
    if (run.aborted || this.controller.signal.aborted || run.exitCode === 0) return undefined
    const after = failingTestCasesOf(stripVerifyNoise(readLogForScan(logPath, 256 * 1024)))
    if (after.length === 0 || after.length >= before.length || !after.every(name => before.includes(name))) return undefined
    return { before: before.length, after, log: relative(this.repoRoot, logPath) }
  }

  private async supervisorVerifyClaim(worktree: string, packet: TaskPacket, runId: string): Promise<{ files: string[]; summary: string } | undefined> {
    const touched = await changedPathsIn(worktree, packet.edit_targets)
    if (touched.length === 0) return undefined
    const logPath = join(this.repoRoot, '.swarm', 'logs', `${runId}-supervisor-verify.log`)
    const run = await runDeterministicCommand({
      cmd: packet.verify_cmd,
      cwd: worktree,
      logPath,
      signal: this.controller.signal,
      ...toolchainEnv(worktree, this.repoRoot),
      onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
    })
    if (run.aborted || this.controller.signal.aborted || run.exitCode !== 0) return undefined
    const output = stripVerifyNoise(readLogForScan(logPath, 256 * 1024))
    const files = touched
    return { files, summary: oneLine(output.split('\n').filter(line => line.trim() !== '').slice(-2).join(' | '), 300) || 'exit 0' }
  }

  private async turnLimitContinuation(
    lease: SpawnLease,
    runId: string,
    first: Stop,
    cause: 'turn_limit' | 'reported_failed' = 'turn_limit',
    /** v0.1.18: `slices: false` (a downstream-only continuation) adds no edit_slices window, only hoisted test files. */
    options: { slices: boolean } = { slices: true },
  ): Promise<{ lease: SpawnLease; first: Stop; hoisted: FailingOwner[]; windowsAdded: boolean } | { green: true; files: string[]; summary: string } | undefined> {
    const packet = lease.packet
    const taskId = lease.taskId
    const worktree = join(this.repoRoot, '.swarm', 'wt', lease.workerId)
    const touched = await changedPathsIn(worktree, packet.edit_targets)
    if (touched.length === 0) return undefined
    const logPath = join(this.repoRoot, '.swarm', 'logs', `${runId}-turn-limit-verify.log`)
    // #34: a first pass stopped at its token budget did not use up its turns.
    const used = failureCodeOf(first.reason) === 'WORKER_FAILED' && first.reason.includes('ACTIVITY_TOKEN_BUDGET') ? 'its token budget' : `${lease.maxTurns} turns`
    const run = await runDeterministicCommand({
      cmd: packet.verify_cmd,
      cwd: worktree,
      logPath,
      signal: this.controller.signal,
      ...toolchainEnv(worktree, this.repoRoot),
      onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
    })
    if (run.aborted || this.controller.signal.aborted) return undefined
    const output = stripVerifyNoise(readLogForScan(logPath, 256 * 1024))
    // v0.1.17 live gate (run 13): verify already passes. The bytes go to the gates as a DONE claim;
    // a missing proof (red-on-base test, contract check) comes back as a named gate failure.
    // A worker that reported FAILED with a green verify keeps its report: it said the work is not done.
    if (run.exitCode === 0 && cause === 'reported_failed') return undefined
    if (run.exitCode === 0) {
      const files = touched
      const summary = oneLine(output.split('\n').filter(line => line.trim() !== '').slice(-2).join(' | '), 300) || 'exit 0'
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`TURN_LIMIT_CONTINUATION ${runId}: ${used} used with edits; verify exits 0 (${summary}); submitted to the gates as DONE`, 600) })
      })
      return { green: true, files, summary }
    }
    const slices: EditSlices = Object.fromEntries(Object.entries(packet.edit_slices ?? {}).map(([path, list]) => [path, [...list]]))
    const added: string[] = []
    for (const [path, own] of Object.entries(options.slices ? slices : {})) {
      const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const lines = [...new Set([...output.matchAll(new RegExp(`(?:^|[\\s/(])${escaped}:(\\d+)`, 'g'))].map(hit => Number(hit[1])))]
      if (lines.length === 0) continue
      const shown = git(this.repoRoot, ['show', `${lease.stagingHead}:${path}`])
      if (shown.status !== 0 || !existsSync(join(worktree, path))) continue
      const now = buildSymbolMap(path, readFileSync(join(worktree, path), 'utf8'))
      const base = buildSymbolMap(path, shown.stdout.toString('utf8'))
      for (const line of lines) {
        const name = now.symbols.find(symbol => symbol.start <= line && line <= symbol.end)?.name
        const span = name === undefined ? undefined : base.symbols.find(symbol => symbol.name === name)
        if (span === undefined || own.some(slice => slice.start_line <= span.start && span.end <= slice.end_line)) continue
        if (added.length >= TURN_LIMIT_MAX_WINDOWS) break
        own.push({ start_line: span.start, end_line: span.end, label: `turn_limit:${name}`.slice(0, 60) })
        added.push(`${path}:${span.start}-${span.end}`)
      }
      own.sort((a, b) => a.start_line - b.start_line || a.end_line - b.end_line)
    }
    // v0.1.18 (billing run): failing tests in an existing test file only this task's dependents edit
    // (the plan gave the flipped expectation to a later task) join this task's edit_targets.
    const placed = this.placeFailingTests(taskId, packet, output, lease.stagingHead)
    const hoisted = placed.hoisted
    // v0.1.17 live run 18: a FAILED report continues only when its failure lies outside its slices.
    if (cause === 'reported_failed' && added.length === 0 && hoisted.length === 0) return undefined
    // v0.1.18: a downstream-only continuation (a red DONE claim, a FAILED report without slices) needs a hoist.
    if (!options.slices && hoisted.length === 0) return undefined
    let next = packet
    if (added.length > 0 || hoisted.length > 0) {
      // v0.1.17 live re-run: a refused re-measure is recorded (it used to end the task without a reason).
      const refused = async (why: string): Promise<undefined> => {
        const widening = [...(added.length > 0 ? [`windows ${added.join(', ')}`] : []), ...(hoisted.length > 0 ? [`test file(s) ${hoisted.map(item => item.file).join(', ')}`] : [])].join(' and ')
        await this.transact(draft => {
          draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${cause === 'turn_limit' ? `TURN_LIMIT_CONTINUATION ${runId}: ${used} used with edits` : `SLICE_CONTINUATION ${runId}: reported FAILED`}; verify exits ${run.exitCode}; ${widening} do not fit one worker (${why}); no continuation: the task needs a split plan`, 600) })
        })
        return undefined
      }
      const targets = [...packet.edit_targets, ...hoisted.map(item => item.file).filter(file => !packet.edit_targets.includes(file))]
      const widened = { ...manifestOf(packet), edit_targets: targets, ...(packet.edit_slices === undefined && added.length === 0 ? {} : { edit_slices: slices }) }
      let result: BudgetMeasurement
      try {
        // v0.1.17 live run 19: the continuation is a GATE_REPAIR_MAX_TURNS pass, so it is measured for those turns.
        result = await this.measure(widened, lease.stagingHead, GATE_REPAIR_MAX_TURNS, this.isFixTask(lease.taskId))
      } catch (error) {
        if (error instanceof CswarmError) return refused(`${error.code}: ${oneLine(error.message, 240)}`)
        throw error
      }
      await recordZeroTokenStep(this.repoRoot, { now: this.now() })
      if (result.verdict !== 'ADMIT' || !('receipt_hash' in result)) return refused(`MUST_SPLIT: measures ${result.measured_initial} of ${result.max_initial_allowed} tokens`)
      // v0.1.18: the 4-turn admission allows up to 79,424 tokens of starting context; a continuation keeps
      // its context window under CONTINUATION_MAX_START_TOKENS at the start, as every observed pass did.
      if (result.measured_initial > CONTINUATION_MAX_START_TOKENS) return refused(`CONTINUATION_TOO_LARGE: measures ${result.measured_initial.toLocaleString('en-US')} tokens of starting context; a continuation starts with at most ${CONTINUATION_MAX_START_TOKENS.toLocaleString('en-US')} so its context window keeps room`)
      next = { ...packet, edit_targets: targets, ...(widened.edit_slices === undefined ? {} : { edit_slices: slices }), receipt_hash: (result as { receipt_hash: string }).receipt_hash }
      await this.transact(
        (draft, list) => {
          const index = list.findIndex(entry => entry.task_id === taskId)
          if (index >= 0) list[index] = next
          const task = draft.tasks[taskId]
          if (task !== undefined) task.measured_initial_tokens = result.measured_initial
        },
        { packets: true },
      )
    }
    // v0.1.17 live gate (run 6): a filter that matches no test ("No tests executed!") is named as such,
    // so the pass writes the tests the contract names instead of spending its turns looking for a bug.
    const selectsNone = run.exitCode !== 0 && NO_TESTS_SELECTED.test(output)
    const failing = selectsNone
      ? `verify selects no test (${oneLine(NO_TESTS_SELECTED.exec(output)?.[0] ?? '', 60)}): write the tests your contract names so \`${packet.verify_cmd}\` selects and runs them`
      : oneLine(output.split('\n').filter(line => /fail|error|assert|expected|actual|not ok|exception/i.test(line)).slice(0, 12).join(' | '), 900) || oneLine(output.split('\n').filter(line => line.trim() !== '').slice(-6).join(' | '), 600)
    const handed = hoisted.map(item => `${item.file} (planned for ${item.owner}, which builds on ${taskId})`).join(', ')
    await this.transact(draft => {
      const head = cause === 'turn_limit' ? `TURN_LIMIT_CONTINUATION ${runId}: ${used} used with edits; verify exits ${run.exitCode}${selectsNone ? ' (verify selects no test)' : ''}` : added.length > 0 ? `SLICE_CONTINUATION ${runId}: reported FAILED; verify fails outside its edit_slices` : `DOWNSTREAM_TEST_CONTINUATION ${runId}: ${failureCodeOf(first.reason)}; verify fails in a later task's test file`
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`${head}; ${added.length === 0 ? 'no new window' : `windows added: ${added.join(', ')}`}${hoisted.length === 0 ? '' : `; TEST_OWNERSHIP_HOIST: ${handed} joined its edit_targets`}`, 600) })
    })
    // v0.1.18: the stop names the failing tests no task may edit, so a final stop says what scope is missing.
    const outsideNote = placed.split !== undefined && placed.split.outside.length > 0 ? `; failing outside every task's files: ${placed.split.outside.join(', ')} (a regression to fix, or a file the mission must add)` : ''
    const hoistNote = hoisted.length === 0 ? '' : `; ${handed} now in its edit_targets: update only the assertions this task's change flips`
    const stop =
      cause === 'turn_limit'
        ? new Stop('FAILED', `WORKER_TURN_LIMIT: ${taskId}: ${runId} used ${used} before DONE; \`${packet.verify_cmd}\` exits ${run.exitCode}: ${failing || 'see the log'}${hoistNote}${outsideNote}`, taskId, relative(this.repoRoot, logPath))
        : added.length > 0
          ? new Stop('FAILED', `WORKER_OUTSIDE_SLICES: ${taskId}: ${runId} reported FAILED; \`${packet.verify_cmd}\` exits ${run.exitCode} in ${added.join(', ')}, outside its edit_slices: ${failing || 'see the log'}${hoistNote}${outsideNote}`, taskId, relative(this.repoRoot, logPath))
          : new Stop('FAILED', `WORKER_DOWNSTREAM_TESTS: ${taskId}: \`${packet.verify_cmd}\` exits ${run.exitCode} in a later task's test file: ${failing || 'see the log'}${hoistNote}${outsideNote}`, taskId, relative(this.repoRoot, logPath))
    const widened = next === packet ? lease : (Object.create(lease, { packet: { value: next }, editTargets: { value: next.edit_targets } }) as SpawnLease)
    void first
    return { lease: widened, first: stop, hoisted, windowsAdded: added.length > 0 }
  }

  /**
   * v0.1.16: a FAILED post-turn gate stop is repairable once, in the same worktree, when verify
   * passed (UNVERIFIED_FINAL_EDIT excepted: its verify failure is the gate) and the worker ended
   * under its soft cap. Fixers, Haiku answers and an aborted run never get a repair pass.
   */
  private gateRepairEligible(
    verdict: WorkerOutcome,
    lease: SpawnLease,
    role: LedgerRole,
    probe: GateProbe,
    peak: { peak_step_context_tokens: number },
  ): verdict is { kind: 'STOP'; stop: Stop } {
    if (verdict.kind !== 'STOP' || verdict.stop.kind !== 'FAILED' || role !== 'worker' || lease.packet.tier !== 'sonnet') return false
    if (this.controller.signal.aborted) return false
    const code = failureCodeOf(verdict.stop.reason)
    if (!GATE_REPAIR_CODES.has(code)) return false
    // P0-3: a stop only the plan can fix (a counted waiver, a PR-* writing a tracked file) gets no repair pass.
    if (verdict.stop.planFault) return false
    if (code !== 'UNVERIFIED_FINAL_EDIT' && probe.verifyExit !== 0) return false
    return peak.peak_step_context_tokens < lease.softCap
  }

  /**
   * v0.1.16 bounded gate repair: one pass of at most GATE_REPAIR_MAX_TURNS turns in the worker's
   * own worktree (ledger `<workerId>-gatefix`), handed the exact gate failure and the task's
   * OC-* / acceptance checks, then the full post-turn gate pipeline again. A pass that changes no
   * byte of the edit targets keeps the first failure; a second failure fails the task.
   */
  private async runGateRepair(input: {
    wave: number
    lease: SpawnLease
    role: LedgerRole
    first: Stop
    /** FIX-LIVE-5: the first pass, whose packet is the claims record when the repair writes none. */
    firstRunId: string
    firstResult: AgentTransportResult
    input: Parameters<typeof buildSonnetCoderPrompt>[0]
    signal: AbortSignal
    live: TaskProgressRecord
    /**
     * v0.1.17 live run 24: 'testfix' is the one extra pass after a repair whose gates found no catching
     * test; live run 26: 'gatefix2' the one extra pass after a continuation that cut its failing tests.
     */
    pass?: 'gatefix' | 'testfix' | 'gatefix2'
    /** v0.1.18: test files the continuation handed over from a later task (now edit targets). */
    hoisted?: readonly FailingOwner[]
    /** v0.1.18: did the continuation add edit_slices windows? (The prompt says so only then.) */
    windowsAdded?: boolean
  }): Promise<WorkerOutcome> {
    const { wave, lease, role, first } = input
    const taskId = lease.taskId
    const pass = input.pass ?? 'gatefix'
    // v0.1.18: no repair pass once a sibling stop cancelled this task (gatefix2 / testfix included).
    if (input.signal.aborted && !this.controller.signal.aborted) {
      await this.setTask(taskId, { status: 'ABORTED', current_action: 'cancelled: a sibling stopped first' }, `${taskId}: cancelled before its gate repair (sibling stop)`)
      return { kind: 'CANCELLED', taskId }
    }
    // v0.1.18: named after the pass it repairs (`w1-T1-rerun1-gatefix`), so a re-run's or retry's
    // repair never replaces the failed attempt's ledger entry, logs or results of the same name.
    const runId = `${input.firstRunId}-${pass}`
    const code = failureCodeOf(first.reason)
    // FIX-LIVE-4b: a repair of an inherited seam check may also edit that check's model and upstream files.
    const scope = this.inheritedRepairScope(taskId, lease.packet)
    if (scope !== undefined) {
      // v0.1.18: the scoped files join this pass's edit targets, so the pass is measured with them at
      // GATE_REPAIR_MAX_TURNS and held to the continuation's start cap. The prompt keeps the first
      // pass's files (8bb769a); a read of a scoped file it did not inject is metered (preInjectedOf).
      const refusal = await this.scopedRepairRefusal(taskId, scope.packet, lease.stagingHead, scope.files)
      if (refusal !== undefined) {
        await this.transact(draft => {
          draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`GATE_REPAIR ${runId}: refused: the repair scope (${scope.files.join(', ')}, inherited ${scope.failure.check} from ${scope.failure.from}) ${refusal}; no repair pass`, 600) })
        })
        await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: ${code} (repair scope too large)`)
        return { kind: 'STOP', stop: new Stop('FAILED', `${first.reason} (no gate repair: the repair scope ${refusal})`, taskId, first.logPath) }
      }
    }
    const packet = scope?.packet ?? lease.packet
    const repairLease: SpawnLease = scope === undefined ? lease : (Object.create(lease, { packet: { value: packet }, editTargets: { value: packet.edit_targets } }) as SpawnLease)
    const watched = [...packet.edit_targets, ...(scope?.outputs ?? [])]
    const quality = this.qualityOf(taskId)
    quality.gatefix = true
    quality.gateFailed = true
    const worktree = join(this.repoRoot, '.swarm', 'wt', lease.workerId)
    const before = editTargetsFingerprint(worktree, watched)
    const board = readBoard(this.repoRoot)
    const outcomes = new Set(packet.satisfies_outcomes)
    const checks = [
      ...board.outcome_anchor.must_be_true.filter(item => outcomes.has(item.id)).map(item => `${item.id}: ${item.assertion}`),
      ...board.mission.acceptance.map(item => `acceptance: ${item}`),
    ]
    await this.setTask(taskId, { status: 'FIXING', current_action: `gate repair: ${code}` }, `${taskId}: gate repair (${runId})`)
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`GATE_REPAIR ${runId}: one ${GATE_REPAIR_MAX_TURNS}-turn pass in the same worktree after ${code}`, 600) })
      if (scope !== undefined) draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(scopeExtendedDecision({ task_id: taskId, files: scope.files, check: scope.failure.check, from: scope.failure.from }), 600) })
    })
    const extended = scope === undefined ? {} : { scope: { files: scope.files, check: scope.failure.check, from: scope.failure.from } }
    // v0.1.18: a turn-limit / slice continuation widened lease.packet's edit_slices and re-measured it
    // at GATE_REPAIR_MAX_TURNS; the prompt injects and lists those windows (it reused the first pass's).
    // An inherited seam scope keeps the first pass's files: its extra targets were never measured.
    const promptInput = lease.packet === input.input.task ? input.input : { ...input.input, task: lease.packet, files: loadInjectedFiles(this.repoRoot, lease.stagingHead, lease.packet) }
    const handed = input.hoisted === undefined || input.hoisted.length === 0 ? {} : { hoisted: input.hoisted.map(item => ({ file: item.file, owner: item.owner })) }
    const prompt = buildGateRepairPrompt(buildSonnetCoderPrompt(promptInput), { task_id: taskId, code, failure: first.reason, verify_cmd: packet.verify_cmd, checks, ...extended, ...handed, ...(input.windowsAdded === undefined ? {} : { windows_added: input.windowsAdded }) })
    const live = { ...input.live, status: 'FIXING' as const }
    let result: AgentTransportResult
    try {
      result = await this.runAgent({
        role: 'sonnet_coder',
        agentRunId: runId,
        ledgerRole: role,
        missionId: this.missionId,
        wave,
        taskId,
        taskTitle: packet.title,
        prompt,
        repoRoot: this.repoRoot,
        cwd: worktree,
        task: packet,
        preInjected: preInjectedOf(promptInput.files),
        maxTurns: Math.min(GATE_REPAIR_MAX_TURNS, lease.maxTurns),
        signal: input.signal,
        onUsage: event => this.emit(event),
        onProgress: patch => this.liveProgress(live, patch),
      })
    } catch (error) {
      if (this.controller.signal.aborted) return { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
      await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: gate repair errored`)
      return { kind: 'STOP', stop: new Stop('FAILED', `${first.reason} (gate repair ${runId} errored: ${oneLine(messageOf(error), 200)})`, taskId, first.logPath) }
    }
    await this.recordLedger(result.ledgerEntry)
    quality.reworkTokens += billedOf(result.ledgerEntry)
    quality.totalTokens += billedOf(result.ledgerEntry)
    const peak = { turn: Math.min(result.breaker?.turns_completed ?? 0, live.max_turns), step_context_tokens: result.breaker?.step_context_tokens ?? 0, peak_step_context_tokens: Math.max(live.peak_step_context_tokens, result.breaker?.peak_step_context_tokens ?? 0) }
    if (!this.controller.signal.aborted && editTargetsFingerprint(worktree, watched) === before) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '', ...peak }, `${taskId}: ${code} (gate repair changed nothing)`)
      return { kind: 'STOP', stop: new Stop('FAILED', `${first.reason} (gate repair ${runId} changed no edit target)`, taskId, first.logPath) }
    }
    // FIX-LIVE-5: a repair that ends on the SDK's max-turns error without a packet is judged by the
    // gates on its edits, not by the missing self-report: the first pass's DONE packet stands as the
    // claims record. Any other ending (5b: prose, a malformed packet) still fails in postWorkerGate.
    let claims: { packet: ResultPacket; from: string; note: string } | undefined
    let ending: { maxTurns: true; detail: string } | undefined
    if (!this.controller.signal.aborted) {
      ending = packetlessRepairEnding(result, capResultPacket(result.packet ?? result.finalText, taskId, `.swarm/results/${runId}.json`))
      const firstCapped = ending === undefined ? undefined : capResultPacket(input.firstResult.packet ?? input.firstResult.finalText, taskId, `.swarm/results/${input.firstRunId}.json`)
      if (ending !== undefined && firstCapped?.ok === true && firstCapped.packet.status === 'DONE') {
        claims = { packet: firstCapped.packet, from: input.firstRunId, note: `gate repair ${runId} ended at max turns; its gates were re-run; these claims are from ${input.firstRunId}, before its edits` }
        await this.transact(draft => {
          draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`GATE_REPAIR ${runId} ended at max turns without a packet; gates re-run on its edits, ${input.firstRunId}'s packet kept as the claims record (${ending?.detail ?? ''})`, 600) })
        })
      } else if (ending !== undefined) {
        // v0.1.17 live run 16: neither pass wrote a packet (both ran out of turns). The supervisor runs
        // verify itself ($0); green, its own DONE claim goes to the gates, which judge the bytes.
        const green = await this.supervisorVerifyClaim(worktree, lease.packet, runId)
        if (green !== undefined) {
          claims = { packet: { status: 'DONE', files_changed: green.files, verify: { cmd: lease.packet.verify_cmd, exit_code: 0, passed: true, summary: green.summary }, notes: `turn limit reached in ${input.firstRunId} and ${runId}; the supervisor ran verify (exit 0) and submitted these bytes` } as ResultPacket, from: 'supervisor', note: `${input.firstRunId} and gate repair ${runId} both ended at max turns; the supervisor ran verify (exit 0)` }
          await this.transact(draft => {
            draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`GATE_REPAIR ${runId} ended at max turns without a packet; the supervisor ran verify (exit 0, ${green.summary}); submitted to the gates as DONE`, 600) })
          })
        } else ending = undefined
      } else ending = undefined
    }
    let healed = await this.postWorkerGate(wave, repairLease, runId, result, peak, { verifyExit: null, verifyDurationMs: null }, role, claims)
    if (healed.kind === 'STOP' && ending !== undefined && healed.stop.kind === 'FAILED') {
      const stop = healed.stop
      healed = { ...healed, stop: new Stop(stop.kind, `${stop.reason} (gate repair ${runId} ended at max turns without a packet: ${ending.detail})`, stop.taskId, stop.logPath, stop.question, stop.planFault) }
    }
    // v0.1.17 live run 24 (user choice "repair for the missing test"): a repair of another failure (the
    // turn-limit continuation) whose bytes now pass verify, but whose tests pass without the fix, gets
    // one more bounded pass told exactly that. Never a third pass, never after a testfix.
    // v0.1.17 live run 26 (user choice "progress-gated 2nd pass"): the turn-limit continuation ended red
    // but cut the failing test cases, every one left having failed before it: one more bounded pass,
    // told exactly which cases are left. Never a third pass.
    if (healed.kind === 'STOP' && healed.stop.kind === 'FAILED' && pass === 'gatefix' && code === 'WORKER_TURN_LIMIT' && !this.controller.signal.aborted && peak.peak_step_context_tokens < lease.softCap) {
      const progress = await this.continuationProgress(worktree, packet, input.firstRunId, runId)
      if (progress !== undefined) {
        await this.transact(draft => {
          draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`CONTINUATION_PROGRESS ${runId}: verify failed ${progress.before} test(s) before the repair and ${progress.after.length} after (${progress.after.join(', ')}); one more ${GATE_REPAIR_MAX_TURNS}-turn pass`, 600) })
        })
        const stop = new Stop('FAILED', `CONTINUATION_PROGRESS: ${taskId}: \`${packet.verify_cmd}\` still fails ${progress.after.length} of the ${progress.before} tests it failed before your last pass: ${progress.after.join(', ')}. Make exactly these pass (the mission's behaviour change may mean an old test's expectation is what changes); change nothing else (log ${progress.log})`, taskId, progress.log)
        return this.runGateRepair({ ...input, first: stop, live: { ...input.live, ...peak }, pass: 'gatefix2' })
      }
    }
    // v0.1.18: only straight after the first repair pass; after gatefix2 a testfix was a third pass.
    if (healed.kind === 'STOP' && healed.stop.kind === 'FAILED' && pass === 'gatefix' && code !== 'BUGFIX_TEST_PASSED_ON_BASE' && failureCodeOf(healed.stop.reason) === 'BUGFIX_TEST_PASSED_ON_BASE' && !this.controller.signal.aborted && peak.peak_step_context_tokens < lease.softCap) {
      return this.runGateRepair({ ...input, first: healed.stop, live: { ...input.live, ...peak }, pass: 'testfix' })
    }
    if (healed.kind === 'READY') {
      // v0.1.16 (100x): the proof summary's self_healed count.
      const ledger = this.ledger()
      ledger.gate_repairs_succeeded = (ledger.gate_repairs_succeeded ?? 0) + 1
      this.saveLedger()
    }
    return healed
  }

  /**
   * FIX-LIVE-4b: when the failure that triggered a repair is a seam check the task INHERITED, the
   * one repair pass may also edit the check's model file and the upstream files its rows cover,
   * unless another not-yet-merged task owns one of them (then nothing widens). Model files are
   * verify outputs every worker may write already; the others join the pass's edit targets, so the
   * transport, tamper, mutation, coverage, door, commit and merge checks all see the same scope.
   */
  private inheritedRepairScope(taskId: string, packet: TaskPacket): { packet: TaskPacket; files: string[]; outputs: string[]; failure: InheritedFailure } | undefined {
    const failure = this.inheritedFailures.get(taskId)
    if (failure === undefined) return undefined
    const pathOf = (target: string): string => target.replace(/:\d+(?:-\d+)?$/, '')
    const mine = new Set(packet.edit_targets.map(pathOf))
    const files = [...new Set(failure.rows.flatMap(row => [rowModelFile(row) ?? '', ...row.covered_files]))].filter(file => file !== '' && !mine.has(file))
    if (files.length === 0) return undefined
    const board = readBoard(this.repoRoot)
    const merged = new Set(board.waves.filter(wave => wave.phase === 'MERGED').flatMap(wave => wave.task_ids))
    if (this.verifiedPackets(board).packets.some(other => other.task_id !== taskId && !merged.has(other.task_id) && other.edit_targets.some(target => files.includes(pathOf(target))))) return undefined
    const outputs = files.filter(file => isVerifyOutputPath(file))
    const extra = files.filter(file => !isVerifyOutputPath(file))
    return { packet: { ...packet, edit_targets: [...packet.edit_targets, ...extra] }, files, outputs, failure }
  }

  /** Why a scoped repair pass does not fit one worker's context window, or undefined when it does. */
  private async scopedRepairRefusal(taskId: string, packet: TaskPacket, commit: string, files: readonly string[]): Promise<string | undefined> {
    let result: BudgetMeasurement
    try {
      result = await this.measure({ ...manifestOf(packet), ...(packet.edit_slices === undefined ? {} : { edit_slices: packet.edit_slices }) }, commit, GATE_REPAIR_MAX_TURNS, this.isFixTask(taskId))
    } catch (error) {
      if (error instanceof CswarmError) return `cannot be measured (${error.code}: ${oneLine(error.message, 240)})`
      throw error
    }
    await recordZeroTokenStep(this.repoRoot, { now: this.now() })
    if (result.verdict !== 'ADMIT') return `does not fit one worker (MUST_SPLIT: measures ${result.measured_initial} of ${result.max_initial_allowed} tokens with ${files.join(', ')})`
    if (result.measured_initial > CONTINUATION_MAX_START_TOKENS) return `measures ${result.measured_initial.toLocaleString('en-US')} tokens of starting context; a repair pass starts with at most ${CONTINUATION_MAX_START_TOKENS.toLocaleString('en-US')} so its context window keeps room`
    return undefined
  }

  private liveProgress(live: TaskProgressRecord, patch: ProgressPatch): void {
    if (patch.current_action !== undefined) live.current_action = clampCurrentAction(patch.current_action)
    if (patch.current_file !== undefined) {
      const parsed = normalizeRepoPath(patch.current_file, { allowLineRange: true, allowGlobs: false })
      if (parsed.ok) live.current_file = parsed.canonicalSpec
    }
    if (patch.turn !== undefined) live.turn = Math.min(patch.turn, live.max_turns)
    if (patch.step_context_tokens !== undefined) live.step_context_tokens = patch.step_context_tokens
    live.peak_step_context_tokens = Math.max(live.peak_step_context_tokens, patch.peak_step_context_tokens ?? 0, live.step_context_tokens)
    try {
      this.emit({ type: 'PROGRESS', wave_number: live.wave, message: oneLine(`${live.task_id}: ${live.current_action || 'working'}`), task: { ...live } })
    } catch {
      // A malformed live patch never stops a worker.
    }
  }

  /**
   * The mechanical gate after a worker ends. Its packet is a hint: status, files and verify are
   * re-checked here. Sonnet work passes only on a verify exit 0 at the exact bytes committed.
   */
  private async postWorkerGate(
    wave: number,
    lease: SpawnLease,
    runId: string,
    result: AgentTransportResult,
    peak: { turn: number; step_context_tokens: number; peak_step_context_tokens: number },
    probe: GateProbe = { verifyExit: null },
    role: LedgerRole = 'worker',
    /** FIX-LIVE-5: a packet-less gate repair is gated against its first pass's packet; `note` heads its assumptions for the reviewer. */
    claims?: { packet: ResultPacket; from: string; note: string },
  ): Promise<WorkerOutcome> {
    const taskId = lease.taskId
    const packet = lease.packet
    // FIX-LIVE-4b: only a failure of THIS gate run may widen the next repair's scope.
    this.inheritedFailures.delete(taskId)
    const logRef = `.swarm/results/${runId}.json`
    const own = capResultPacket(result.packet ?? result.finalText, taskId, logRef)
    const borrowed = !own.ok && claims !== undefined
    // FIX-LIVE-5b: the reviewer reads the borrowed claims with a note that they predate the repair.
    const capped: CappedResult = borrowed ? { ok: true, packet: { ...claims.packet, assumptions: [claims.note, ...(claims.packet.assumptions ?? [])] }, notesTruncated: false } : own
    this.writeResult(runId, { outcome: result.outcome, packet: own.ok ? own.packet : null, rejected: own.ok ? null : own.reason, ...(borrowed ? { claims_from: claims.from } : {}), breaker: result.breaker ?? null })
    // A fixer's dispositions are claims, checked mechanically before the next review.
    if (role === 'fix_worker') {
      // #220: logged only for a fix task the pending triage handed findings to (no other one counts).
      const triage = this.reviewFacts.triage
      if (triage !== null && Object.prototype.hasOwnProperty.call(triage.fixes, taskId)) {
        await this.recordReviewFact(FIX_DISPOSITION_KIND, { wave: triage.wave, cycle: triage.cycle, task_id: taskId, dispositions: capped.ok ? (capped.packet.dispositions ?? []) : [] })
      }
    } else if (capped.ok) {
      const { files_changed, assumptions, friction_signals } = capped.packet
      await this.recordFacts(TASK_SIGNALS_KIND, { task_id: taskId, files_changed, ...(assumptions === undefined ? {} : { assumptions }), ...(friction_signals === undefined ? {} : { friction_signals }) })
    }

    if (result.activityStop !== undefined && !this.controller.signal.aborted) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '', ...peak }, `${taskId}: ${result.activityStop.code}`)
      // #34: a token-budget stop is a WORKER_FAILED, like a turn-limit stop, so the first pass gets its continuation.
      const reason = result.activityStop.code === 'ACTIVITY_TOKEN_BUDGET' ? `WORKER_FAILED: ${activityStopReason(runId, result)}` : activityStopReason(runId, result)
      return { kind: 'STOP', stop: new Stop('FAILED', reason, taskId, logRef) }
    }
    if (result.outcome === 'ABORTED' || this.controller.signal.aborted) {
      await this.setTask(taskId, { status: 'ABORTED', current_action: '', ...peak }, `${taskId}: aborted`)
      return { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
    }
    if (result.outcome === 'HARD_CAPPED') {
      await this.setTask(taskId, { status: 'HARD_CAPPED', current_action: '', ...peak }, `${taskId}: hard cap reached`)
      return { kind: 'STOP', stop: new Stop('BLOCKED', `HARD_CAP_BREACH: ${runId} reached the ${lease.hardCap}-token hard cap; resume is blocked`, taskId, logRef) }
    }
    // v0.1.14: a worker's report_blocker ends its turn at once. A missing slice takes the bounded
    // NEED_CONTEXT retry; a broken toolchain, a missing credential or a contradictory spec halts the wave.
    const blocker = result.blocker
    if (blocker !== undefined && blocker.kind !== 'missing_slice') {
      const code = workerBlockerCode(blocker.kind)
      // v0.1.16: the result file is the blocker's structured receipt, not "no JSON packet".
      this.writeResult(runId, blockerReceipt({ code, kind: blocker.kind, reason: blocker.summary, turn: result.breaker?.turns_completed ?? null, files_touched: await this.filesTouched(lease.workerId), requested_paths: blocker.requested_paths, outcome: result.outcome }))
      const offMissionVerify = blocker.kind === 'broken_toolchain' && isOffMissionVerify(packet.verify_cmd, this.missionVerifyCmds())
      if (offMissionVerify) this.qualityOf(taskId).brokenToolchainOffMission = true
      await this.setTask(taskId, { status: 'FAILED', current_action: `blocked: ${blocker.kind}: ${blocker.summary}`, ...peak }, `${taskId}: ${code}`)
      await this.learn(workerBlockerLesson({ kind: blocker.kind, edit_targets: packet.edit_targets, mission_id: this.missionId, offMissionVerify }), packet.task_id)
      // v0.1.18: an out-of-scope blocker leads with the file(s) the mission must add.
      const needs = blocker.kind === 'out_of_scope' && blocker.requested_paths.length > 0 ? `needs ${blocker.requested_paths.join(', ')} (outside its edit_targets): ` : ''
      return { kind: 'STOP', stop: new Stop('BLOCKED', `${code}: ${taskId}: ${needs}${clipAtWord(blocker.summary, BLOCKER_SUMMARY_MAX_CHARS)}`, taskId, logRef), blockerKind: blocker.kind }
    }
    const needContext = result.outcome === 'NEED_CONTEXT' || blocker?.kind === 'missing_slice' || (capped.ok && capped.packet.status === 'NEED_CONTEXT')
    if (needContext) {
      const missing = [...new Set([...(result.missingFiles ?? []), ...(blocker?.requested_paths ?? []), ...(capped.ok ? (capped.packet.missing_files ?? []) : [])])]
      await this.setTask(taskId, { status: 'NEED_CONTEXT', current_action: '', ...peak }, `${taskId}: needs ${missing.join(', ') || 'more context'}`)
      await this.learn(needContextLesson({ category: classifyNeedContext(missing), missing, edit_targets: packet.edit_targets, mission_id: this.missionId }), packet.task_id)
      return { kind: 'NEED_CONTEXT', taskId, missing }
    }
    if (result.retriesExhausted === true) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '', ...peak }, `${taskId}: MODEL_RETRIES_EXHAUSTED`)
      return { kind: 'STOP', stop: new Stop('FAILED', retriesExhaustedReason(runId, result), taskId, logRef) }
    }
    if (result.outcome === 'FAILED' && isUsageWindowText(result.error)) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '', ...peak }, `${taskId}: rate limited`)
      return { kind: 'STOP', stop: new Stop('BLOCKED', rateLimitReason(runId, result.error), taskId, logRef) }
    }
    if (result.outcome === 'FAILED' && !capped.ok) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '', ...peak }, `${taskId}: agent failed`)
      return { kind: 'STOP', stop: new Stop('FAILED', `WORKER_FAILED: ${runId}: ${oneLine(result.error ?? 'the agent run failed', 300)}`, taskId, logRef) }
    }
    if (!capped.ok) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '', ...peak }, `${taskId}: ${capped.code}`)
      return { kind: 'STOP', stop: new Stop('FAILED', `${capped.code}: ${runId}: ${capped.reason}`, taskId, logRef) }
    }
    // #35: a soft-capped Sonnet worker that did not report DONE stops here too (its handoff picks it up),
    // so unfinished work never merges on a green verify. A soft-capped -gatefix / -testfix / -gatefix2 repair
    // (role worker) that reports non-DONE now fails here terminally: repairs do not hand off. A soft-capped
    // haiku answer or fixer still goes on.
    if (capped.packet.status !== 'DONE' && (result.outcome !== 'SOFT_CAPPED' || (role === 'worker' && packet.tier === 'sonnet'))) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '', ...peak }, `${taskId}: reported ${capped.packet.status}`)
      return { kind: 'STOP', stop: new Stop('FAILED', `WORKER_REPORTED_${capped.packet.status}: ${runId}: ${oneLine(capped.packet.notes, 200)}`, taskId, logRef) }
    }

    if (packet.tier === 'haiku') {
      await this.setTask(taskId, { status: 'VERIFYING', current_action: 'answer recorded', ...peak }, `${taskId}: answered`)
      return { kind: 'READY', taskId, lease }
    }

    // Sonnet: verify exactly what will be committed. The worker's own passing run on identical bytes
    // is reused, unless it edited after its last passing run_verify (UNVERIFIED_FINAL_EDIT): then
    // the gate verifies on its behalf and a failure is charged to the unverified edit.
    await this.setTask(taskId, { status: 'VERIFYING', current_action: `verifying: ${packet.verify_cmd}`, ...peak }, `${taskId}: verifying`)
    const worktree = join(this.repoRoot, '.swarm', 'wt', lease.workerId)
    const fingerprint = editTargetsFingerprint(worktree, packet.edit_targets)
    const unverified = isUnverifiedFinalEdit(result.editVerify)
    const reused = unverified ? undefined : (result.verifyRuns ?? []).filter(run => run.passed && run.fingerprint === fingerprint).pop()
    let exitCode = reused?.exitCode ?? -1
    let logPath = reused?.logPath
    // The clean-base probe's duration (plan time) stands in until a run on these bytes is timed.
    let baselineMs = reused?.durationMs ?? probedDurationMs(this.verifyProbeCache, stagingWorktreePath(this.repoRoot), packet.verify_cmd)
    if (reused === undefined) {
      logPath = join(this.repoRoot, '.swarm', 'logs', `${runId}-gate-verify.log`)
      const verifyStarted = this.verifyClock()
      const run = await runDeterministicCommand({
        cmd: packet.verify_cmd,
        cwd: worktree,
        logPath,
        signal: this.controller.signal,
        ...toolchainEnv(worktree, this.repoRoot),
        onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
      })
      probe.verifyDurationMs = Math.max(0, this.verifyClock() - verifyStarted)
      baselineMs = probe.verifyDurationMs
      if (run.aborted || this.controller.signal.aborted) {
        await this.setTask(taskId, { status: 'ABORTED', current_action: '' }, `${taskId}: aborted during verify`)
        return { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
      }
      exitCode = run.exitCode
    }
    probe.verifyExit = exitCode
    if (logPath !== undefined) probe.verifyLog = relative(this.repoRoot, logPath)
    const logRel = logPath === undefined ? undefined : relative(this.repoRoot, logPath)
    if (exitCode !== 0) {
      // #260: the final-edit gate module charges the failure to an unverified last edit.
      const finalEdit = await runCheapGates(taskId, [finalEditGate()], { editVerify: result.editVerify, verifyCmd: packet.verify_cmd, exitCode, ...(logRel === undefined ? {} : { logRel }) })
      await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: verify exited ${exitCode}`)
      const reason = finalEdit !== undefined ? cheapGateReason(taskId, finalEdit) : `VERIFY_FAILED: ${taskId}: \`${packet.verify_cmd}\` exited ${exitCode} (log ${logRel ?? ''})`
      const logText = logPath === undefined ? '' : stripVerifyNoise(readLogForScan(logPath, 256 * 1024))
      await this.learn(gateStopLesson(finalEdit !== undefined ? 'UNVERIFIED_FINAL_EDIT' : 'VERIFY_FAILED', { verify_cmd: packet.verify_cmd, edit_targets: packet.edit_targets, mission_id: this.missionId, log_text: logText, exit_code: exitCode }), packet.task_id)
      return { kind: 'STOP', stop: new Stop('FAILED', reason, taskId, logRel) }
    }
    const disabled = this.verificationDisabled()
    // v0.1.16: a `wiring` label keeps its waivers only when the added lines hold no logic.
    const mode = await this.effectiveTaskMode(taskId, packet, worktree, lease.stagingHead)
    // #260: the vacuous-verify gate module reads the gate's own verify log (a reused worker run was screened in the loop).
    const vacuous = await runCheapGates(taskId, [vacuousGate()], {
      verificationDisabled: disabled,
      mode,
      verifyCmd: packet.verify_cmd,
      reusedWorkerRun: reused !== undefined,
      ...(logPath === undefined ? {} : { logPath }),
      ...(logRel === undefined ? {} : { logRel }),
    })
    if (vacuous !== undefined) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: verify ran no test`)
      await this.learn(gateStopLesson('VACUOUS_VERIFY_NO_TESTS', { verify_cmd: packet.verify_cmd, edit_targets: packet.edit_targets, mission_id: this.missionId }), packet.task_id)
      return { kind: 'STOP', stop: new Stop('FAILED', cheapGateReason(taskId, vacuous), taskId, logRel) }
    }
    // v0.1.17: a sliced monolith's final bytes stay inside the admitted windows (base coordinates), verification on or off (#260: the lint gate module).
    const outside = await runCheapGates(taskId, [lintGate()], { worktree, base: lease.stagingHead, ...(packet.edit_slices === undefined ? {} : { editSlices: packet.edit_slices }) })
    if (outside !== undefined) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: ${outside.code}`)
      return { kind: 'STOP', stop: new Stop('FAILED', cheapGateReason(taskId, outside), taskId, logRel) }
    }
    // v0.1.16: the $0 workflow audit on the task's touched .github/ files and CODEOWNERS.
    const audited = packet.edit_targets.filter(path => devopsAuditKind(path) !== undefined)
    let auditFindings = 0
    if (audited.length > 0) {
      const audit = auditDevopsFiles(worktree, audited, { touched: true })
      auditFindings = audit.findings.length
      if (audit.blocking > 0) {
        const first = audit.findings.filter(item => item.severity === 'blocking').slice(0, 3).map(item => `${item.rule} ${item.file}:${item.line}`).join(', ')
        await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: workflow audit`)
        return { kind: 'STOP', stop: new Stop('FAILED', `WORKFLOW_AUDIT_FAILED: ${taskId}: ${audit.blocking} blocking finding(s): ${oneLine(first, 300)}`, taskId, logRel) }
      }
    }
    const board = readBoard(this.repoRoot)
    // #260: the stub gate module (it waives when the mission anchor permits placeholders).
    let stubs: readonly StubHit[] = []
    const stub = await runCheapGates(taskId, [stubGate()], {
      anchorTexts: anchorTexts(board),
      worktree,
      base: lease.stagingHead,
      editTargets: packet.edit_targets,
      onHits: hits => {
        stubs = hits
      },
    })
    if (stub !== undefined) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: unfinished stub marker`)
      await this.learn(gateStopLesson('UNFINISHED_STUB_MARKER', { verify_cmd: packet.verify_cmd, edit_targets: packet.edit_targets, mission_id: this.missionId, ...(stubs[0] === undefined ? {} : { marker: stubs[0].marker }) }), packet.task_id)
      return { kind: 'STOP', stop: new Stop('FAILED', cheapGateReason(taskId, stub), taskId, logRef) }
    }
    // "no verification" in the brief skips every proof gate (red-on-base, the micro-mutator, coverage).
    if (!disabled) {
      const tamper = await this.testTamperGate(taskId, packet, worktree, lease.stagingHead, logRel)
      if (tamper !== undefined) return tamper
      const replay = await this.baseReplayGate({ lease, runId, worktree, board, logRel })
      if (replay !== undefined) return replay
      // v0.1.16 (100x): the touched block / seam / static rows of verify/ledger.tsv run now.
      const models = await this.verifyModelsGate(wave, taskId, packet, worktree, lease.stagingHead, logRel)
      if (models !== undefined) return models
      // v0.1.16: a devops/config-only task is proven by the static audit above, not by waivers.
      const devopsOnly = this.devopsOnlyFiles(worktree, lease.stagingHead, packet)
      if (devopsOnly !== undefined) {
        recordTaskCheck(this.ledger(), { task_id: taskId, assurance_level: 'static_audit', files: devopsOnly, red_on_base: false, mutants_killed: 0, workflow_audit: 'pass', findings: auditFindings })
        this.saveLedger()
      }
      const facts: GateFacts = { red: false, killed: 0, tested: 0, sites: 0, timedOut: 0, perFile: {} }
      // A gatefix pass starts its task's mutant row afresh: the first attempt's counts never linger.
      if (isGatefixRun(runId) && (this.ledger().mutant_results ?? []).some(item => item.scope_id === taskId)) this.recordTaskMutants(taskId, runId, facts)
      // E10.6 (#29): the mutant cap comes from the calibrated baseline, never this run's timing; a command
      // with none yet (its test file is new) is calibrated now in a copy of the worker's tree. #201: it
      // holds the run gate exclusively, so no sibling verify or mutation run starts while it runs; one
      // still going after the bounded wait makes it loaded (its decision says exclusive or loaded).
      // The timeouts take the longer of the calibration and this run.
      const gated = devopsOnly === undefined && role !== 'fix_worker'
      if (gated && gateUsesVerifyBaseline({ packet, mode, constraints: board.mission.constraints, fixedMutantCap: this.fixedMutantCap })) {
        await this.calibrateVerifyCmd(packet.verify_cmd, { worktree, label: lease.workerId })
      }
      const gateBaseline = gateBaselineMs(this.verifyBaselines, packet.verify_cmd, baselineMs)
      const timeoutBaseline = gateTimeoutBaselineMs(this.verifyBaselines, packet.verify_cmd, baselineMs)
      if (gated) {
        const stopped = await this.proofGates({ wave, lease, runId, worktree, board, baselineMs: gateBaseline, timeoutBaselineMs: timeoutBaseline, logRel, facts, mode })
        if (stopped !== undefined) return stopped
      }
      const stopped = devopsOnly === undefined ? await this.recordTaskCoverage({ lease, runId, worktree, logPath, baselineMs: timeoutBaseline, facts, logRel, mode }) : undefined
      if (stopped !== undefined) return stopped
      // v0.1.16 Michelin: a one-way door takes no waiver, bar micro_mutation under a passing verify model.
      const refused = await this.oneWayWaiverGate(wave, taskId, packet, worktree, lease.stagingHead, logRel, facts, board, mode)
      if (refused !== undefined) return refused
      // v0.1.16 (100x): sync the touched test:anchor rows to this passing verify, then every touched row must hold.
      const rows = await this.verifyRowsGate(wave, taskId, packet, worktree, lease.stagingHead, facts, logRel)
      if (rows !== undefined) return rows
    }
    if (unverified) {
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`UNVERIFIED_FINAL_EDIT: ${runId} edited after its last passing run_verify; the gate verified the final bytes itself (exit 0)`, 600) })
      })
    }
    const commit = await commitWorkerEditTargets(this.repoRoot, this.missionId, packet, `cswarm(${this.missionId}): ${taskId} ${packet.title}`, { verifyOutputs: !disabled })
    await this.setTask(taskId, { status: 'VERIFYING', current_action: commit.committed ? 'verified; awaiting merge' : 'verified; no changes' }, `${taskId}: verified`)
    return { kind: 'READY', taskId, lease }
  }

  /**
   * v0.1.16 Michelin, P0-3 r3: a one-way door is proven file by file (one-way-proof.ts): each
   * changed JS file by a passing block / seam row, its own changed-line mutants or its revert
   * mutant; the non-JS files together by their revert mutant. 0 counted waivers, the strict audit
   * of touched .github files, agent-lint on the non-JS files and every task-owned PR-* (fenced) hold for both.
   */
  private async oneWayWaiverGate(wave: number, taskId: string, packet: TaskPacket, worktree: string, base: string, logRel: string | undefined, facts: GateFacts, board: BoardState, mode: TaskMode): Promise<WorkerOutcome | undefined> {
    if (!isOneWayDoor(packet)) return undefined
    // FIX-LIVE-4b: a seam-deferred row never ran on this tree, so it proves nothing here; a file only
    // such rows pin has its door verdict deferred with them to the consumer (seam_deferrals).
    const waiting = this.doorDeferrals(wave, taskId, packet, worktree)
    const files: OneWayFile[] = []
    for (const { path } of changedEditTargets(worktree, base, packet.edit_targets)) {
      const after = readFileOrNull(join(worktree, ...path.split('/')))
      const sites = after !== null && classifyOneWayPath(path) === 'js' ? findMutationSites(addedLinesOfTargets(worktree, base, [path]), opaqueLinesOf(worktree, [path]), { extended: true }).length : 0
      const cls = classifyOneWayFile({ path, deleted: after === null, before: baseText(worktree, base, path) ?? '', after: after?.toString('utf8') ?? '', sites })
      if (cls === 'neutral') continue
      files.push({ path, cls, sites, mutants: facts.perFile[path] ?? { killed: 0, tested: 0, timedOut: 0 } })
    }
    const { own, shared } = this.oneWayOwnProofs(taskId, packet, board)
    const verdict = await judgeOneWayDoor({
      files,
      waivers: this.ledger().waivers.filter(waiver => waiver.scope_id === taskId),
      models: this.oneWayModels(worktree, files.map(file => file.path)).filter(model => !waiting.rows.has(model.id)),
      verifyCmd: packet.verify_cmd,
      mode,
      testRunner: isTestRunnerCommand(packet.verify_cmd),
      audit: this.oneWayAudit(worktree, base, files.map(file => file.path)),
      proofs: () => this.oneWayProofRuns(taskId, packet, worktree, own, shared),
      lint: () => this.oneWayLint(packet, worktree, base, files.filter(file => file.cls === 'non-js').map(file => file.path)),
      revert: paths => this.oneWayRevert(taskId, packet, worktree, base, paths, own),
      tests: packet.edit_targets.filter(path => isTestFilePath(path)),
      deferred: [...waiting.files.keys()],
    })
    if (verdict.ok) {
      await this.noteDoorDeferrals(wave, taskId, waiting.files, verdict.deferred ?? [])
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`ONE_WAY_DOOR ${taskId}: proven${verdict.notes.length === 0 ? '' : `; ${verdict.notes.join('; ')}`}`, 600) })
      })
      return undefined
    }
    await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: ${verdict.code}`)
    this.saveLedger()
    return { kind: 'STOP', stop: new Stop('FAILED', `${verdict.code}: ${taskId}: ${oneLine(verdict.detail, 400)}`, taskId, logRel, undefined, verdict.planFault) }
  }

  /**
   * FIX-LIVE-4b: for a one-way task, `rows`: the block / seam rows its declared seam defers (they
   * never ran on its tree); `files`: its edit targets every block / seam row pinning which is such a
   * row (the door on them can only be proven by those rows, at the consumer they wait for).
   */
  private doorDeferrals(wave: number, taskId: string, packet: TaskPacket, worktree: string): { rows: Set<string>; files: Map<string, { rows: string[]; to: string }> } {
    const files = new Map<string, { rows: string[]; to: string }>()
    if (!isOneWayDoor(packet)) return { rows: new Set(), files }
    const models = (readVerifyLedger(worktree)?.rows ?? []).filter(row => row.kind === 'block' || row.kind === 'seam')
    if (models.length === 0) return { rows: new Set(), files }
    const { own } = this.seamRowsOf(wave, taskId, packet, models)
    for (const path of new Set(packet.edit_targets.map(target => target.replace(/:\d+(?:-\d+)?$/, '')))) {
      const pinning = models.filter(row => pinnedFiles(row).includes(path))
      const to = own.get(pinning[0]?.property_id ?? '')?.to
      if (to !== undefined && pinning.every(row => own.get(row.property_id)?.to === to)) files.set(path, { rows: pinning.map(row => row.property_id), to })
    }
    return { rows: new Set(own.keys()), files }
  }

  /** FIX-LIVE-4b: records each deferred door (`one-way:<file>`); a file proven on a later pass of the same task clears its deferral. */
  private async noteDoorDeferrals(wave: number, taskId: string, waiting: ReadonlyMap<string, { rows: string[]; to: string }>, deferred: readonly string[]): Promise<void> {
    const rows: SeamDeferral[] = []
    const decisions: string[] = []
    const earlier = this.ledger().seam_deferrals ?? []
    for (const [file, wait] of waiting) {
      const check = `one-way:${file}`
      if (deferred.includes(file)) {
        const detail = `one-way door on ${file} deferred with ${wait.rows.map(id => `model:${id}`).join(', ')} to ${wait.to}`
        rows.push({ wave, scope_id: taskId, check, status: 'DEFERRED', deferred_to: wait.to, detail })
        decisions.push(`SEAM_DEFERRED ${taskId}: ${detail}`)
      } else if (earlier.some(item => item.scope_id === taskId && item.check === check && item.status === 'DEFERRED')) {
        rows.push({ wave, scope_id: taskId, check, status: 'PASS', deferred_to: '-', detail: `one-way door on ${file} proven by ${taskId} itself` })
      }
    }
    await this.noteSeamDeferrals(rows, decisions)
  }

  /**
   * FIX-LIVE-4b: the one-way doors deferred to this task resolve as the door rule would have: a
   * passing block / seam row pinning the file that proves it (modelProves) satisfies the door,
   * anything else fails it. Recorded PASS / FAIL in seam_deferrals; the first failure is returned.
   * FIX-LIVE-4c: only a row that RAN and passed in this gate (`ran`) proves a door; when every row
   * pinning the file is deferred again by this task (`own`, to one consumer), the door goes with them.
   */
  private async resolveDoorDeferrals(wave: number, taskId: string, worktree: string, violated: string | undefined, ran: ReadonlySet<string>, own: ReadonlyMap<string, { to: string }>): Promise<{ file: string; from: string; rows: VerifyRow[] } | undefined> {
    const doors = (this.ledger().seam_deferrals ?? []).filter(item => item.status === 'DEFERRED' && item.deferred_to === taskId && item.check.startsWith('one-way:'))
    if (doors.length === 0) return undefined
    const ledgerRows = (readVerifyLedger(worktree)?.rows ?? []).filter(row => row.kind === 'block' || row.kind === 'seam')
    let failed: { file: string; from: string; rows: VerifyRow[] } | undefined
    const rows: SeamDeferral[] = []
    const decisions: string[] = []
    for (const door of doors) {
      const file = door.check.slice('one-way:'.length)
      const pinning = ledgerRows.filter(row => pinnedFiles(row).includes(file))
      const by = pinning.map(row => `model:${row.property_id}`).join(', ') || 'no block/seam row'
      const to = own.get(pinning[0]?.property_id ?? '')?.to
      if (to !== undefined && pinning.every(row => own.get(row.property_id)?.to === to)) {
        const detail = `one-way door on ${file} (deferred by ${door.scope_id}) deferred again with ${by} to ${to}`
        rows.push({ wave, scope_id: taskId, check: door.check, status: 'DEFERRED', deferred_to: to, detail })
        decisions.push(`SEAM_DEFERRED ${taskId}: ${detail}`)
        continue
      }
      const proven = violated === undefined && this.oneWayModels(worktree, [file]).some(model => model.files.includes(file) && ran.has(model.id) && modelProves(model))
      rows.push({ wave, scope_id: taskId, check: door.check, status: proven ? 'PASS' : 'FAIL', deferred_to: '-', detail: `one-way door on ${file} ${proven ? 'proven' : 'unproven'} by ${by} (deferred by ${door.scope_id})` })
      if (!proven) failed ??= { file, from: door.scope_id, rows: pinning }
    }
    await this.noteSeamDeferrals(rows, decisions)
    return failed
  }

  /** P0-3: every passing block / seam row of the worktree's verify/ledger.tsv pinning a changed file. */
  private oneWayModels(worktree: string, changed: readonly string[]): OneWayModel[] {
    return oneWayModelRows((readVerifyLedger(worktree)?.rows ?? []).map(row => ({ ...row, pinned: pinnedFiles(row) })), changed)
  }

  /** P0-3: the strict audit of the touched .github files: warnings and `cswarm-waive:` lines (preexisting: the base has the line). */
  private oneWayAudit(worktree: string, base: string, changed: readonly string[]): OneWayAudit {
    const touched = changed.filter(path => devopsAuditKind(path) !== undefined)
    if (touched.length === 0) return { warnings: [], waivers: [] }
    const audit = auditDevopsFiles(worktree, touched, { touched: true })
    const waivers = touched.flatMap(file => {
      const old = new Set((baseText(worktree, base, file) ?? '').split('\n').map(text => text.trim()))
      return readFileSync(join(worktree, ...file.split('/')), 'utf8')
        .split('\n')
        .flatMap((text, index) => (/cswarm-waive:/.test(text) ? [{ rule: /DEVOPS-\d\d/.exec(text)?.[0] ?? 'DEVOPS', file, line: index + 1, preexisting: old.has(text.trim()) }] : []))
    })
    return { warnings: audit.findings.filter(item => item.severity !== 'blocking').map(item => ({ rule: item.rule, file: item.file, line: item.line })), waivers }
  }

  /** P0-3: the runnable PR-* commands this task produces alone; a PR-* another board task lists is shared (the post-merge wave gate runs it). */
  private oneWayOwnProofs(taskId: string, packet: TaskPacket, board: BoardState): { own: { id: string; cmd: string }[]; shared: string[] } {
    const ids = new Set(packet.produces_proofs)
    const others = new Set(Object.entries(board.tasks).filter(([id]) => id !== taskId).flatMap(([, task]) => task.produces_proofs ?? []))
    const runnable = board.outcome_anchor.proof_contract.filter(proof => ids.has(proof.id) && proof.type !== 'manual_check' && proof.cmd.trim() !== '')
    return { own: runnable.filter(proof => !others.has(proof.id)).map(proof => ({ id: proof.id, cmd: proof.cmd })), shared: runnable.filter(proof => others.has(proof.id)).map(proof => proof.id) }
  }

  /** P0-3: the task-owned PR-* on the worker's bytes, each fenced (one identical to verify_cmd included). */
  private async oneWayProofRuns(taskId: string, packet: TaskPacket, worktree: string, own: readonly { id: string; cmd: string }[], shared: readonly string[]): Promise<OneWayProofs> {
    const runs: OneWayProofRun[] = []
    for (const proof of own) {
      await this.setTask(taskId, { status: 'VERIFYING', current_action: `one-way door: ${proof.id}` }, `${taskId}: one-way ${proof.id}`)
      runs.push({ id: proof.id, cmd: proof.cmd, ...(await this.fencedRun(packet, worktree, proof.cmd, `${taskId}-oneway-${proof.id}`)) })
    }
    return { runs, shared }
  }

  /**
   * P0-3: a revert mutant: `paths` restored to base (absent there: removed), then verify_cmd and
   * each task-owned PR-* (fenced) until one fails; the worker's bytes come back either way.
   */
  private async oneWayRevert(taskId: string, packet: TaskPacket, worktree: string, base: string, paths: readonly string[], own: readonly { id: string; cmd: string }[]): Promise<OneWayRevert> {
    await this.setTask(taskId, { status: 'VERIFYING', current_action: `one-way door: revert ${paths.join(', ')}` }, `${taskId}: one-way revert`)
    const snapshot = snapshotFiles(worktree, [...packet.edit_targets, ...paths])
    try {
      for (const path of paths) {
        const abs = join(worktree, ...path.split('/'))
        const old = git(worktree, ['show', `${base}:${path}`])
        if (old.status !== 0) {
          rmSync(abs, { force: true })
          continue
        }
        mkdirSync(dirname(abs), { recursive: true })
        writeFileSync(abs, old.stdout)
      }
      const checks = [{ id: 'verify_cmd', cmd: packet.verify_cmd }, ...own.filter(proof => proof.cmd.trim() !== packet.verify_cmd.trim())]
      const dead = { crashed: 0, timedOut: 0 }
      for (const [n, check] of checks.entries()) {
        const run = await this.fencedRun(packet, worktree, check.cmd, `${taskId}-oneway-revert-${n + 1}`, this.revertTimeoutMs)
        // F4: verify's classifier: only an assertion failure is a real kill; a crash or a hang is not.
        const outcome = revertOutcome(run)
        if (outcome === 'killed') return { detected: true, by: check.id, ...dead }
        if (outcome === 'crashed') dead.crashed += 1
        if (outcome === 'timed_out') dead.timedOut += 1
      }
      return { detected: false, by: '', ...dead }
    } finally {
      restoreFiles(worktree, snapshot)
    }
  }

  /**
   * P0-3 fence: run `cmd` in the worktree; an edit target or tracked file it changed is restored
   * (`modified`), an untracked file it left is deleted (`removed`).
   */
  private async fencedRun(packet: TaskPacket, worktree: string, cmd: string, log: string, timeoutMs?: number): Promise<{ exitCode: number; timedOut: boolean; modified: string[]; removed: string[] }> {
    const status = (): Set<string> => new Set(git(worktree, ['status', '--porcelain', '-uall', '-z']).stdout.toString('utf8').split('\0').filter(line => line !== ''))
    const bytes = snapshotFiles(worktree, packet.edit_targets)
    const before = status()
    const run = await runDeterministicCommand({
      cmd,
      cwd: worktree,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      logPath: join(this.repoRoot, '.swarm', 'logs', `${log}.log`),
      signal: this.controller.signal,
      ...toolchainEnv(worktree, this.repoRoot),
      onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
    })
    this.throwIfAborted()
    const modified = restoreFiles(worktree, bytes)
    const removed: string[] = []
    const checkout: string[] = []
    for (const line of status()) {
      const path = line.slice(3)
      if (before.has(line) || bytes.has(path)) continue
      if (line.startsWith('??')) {
        rmSync(join(worktree, ...path.split('/')), { force: true, recursive: true })
        removed.push(path)
      } else {
        checkout.push(path)
        modified.push(path)
      }
    }
    await this.engineGit(checkoutPathsOp(worktree, checkout), packet.task_id)
    return { exitCode: run.exitCode, timedOut: run.timedOut, modified, removed }
  }

  /** P0-3: agent-lint on the task's final changed bytes (the in-loop rules; spec literals from its card). */
  private oneWayLint(packet: TaskPacket, worktree: string, base: string, changed: readonly string[]): { code: string; file: string; line?: number }[] {
    const read = (path: string): string => {
      try {
        return readFileSync(join(worktree, ...path.split('/')), 'utf8')
      } catch {
        return ''
      }
    }
    const files = changed.map(path => ({ path, before: baseText(worktree, base, path) ?? '', after: read(path) }))
    const touched = new Set(files.filter(file => file.before !== file.after).map(file => file.path))
    return runAgentLint({
      repoRoot: this.repoRoot,
      cwd: worktree,
      changedFiles: files,
      specLiterals: packet.spec_card?.verbatim_literals ?? [],
      allowLargeFile: packet.spec_card === undefined || packet.spec_card.allow_large_file === true,
      rules: loadAgentLintRules(this.repoRoot).rules,
      ...(packet.edit_slices === undefined ? {} : { editSlices: packet.edit_slices }),
    }).filter(finding => finding.code === 'LINT_MISSING_SPEC_LITERAL' || touched.has(finding.file))
  }

  /** v0.1.16: the changed non-test files of a task whose edit targets are all devops/config paths (else undefined). */
  private devopsOnlyFiles(worktree: string, base: string, packet: TaskPacket): string[] | undefined {
    const targets = packet.edit_targets.filter(path => !isTestFilePath(path))
    if (targets.length === 0 || !targets.every(isDevopsConfigPath)) return undefined
    const changed = changedEditTargets(worktree, base, packet.edit_targets).map(item => item.path).filter(path => !isTestFilePath(path))
    return changed.length === 0 ? undefined : changed
  }

  /**
   * v0.1.16: the task's mode for the proof gates. A `wiring` label keeps its three waivers
   * (vacuous_test, micro_mutation, coverage) only when the added non-test lines hold no branch,
   * comparison, arithmetic, Math call, throw or catch; otherwise it runs as a feature task.
   */
  private async effectiveTaskMode(taskId: string, packet: TaskPacket, worktree: string, base: string): Promise<TaskMode> {
    const mode = taskModeOf(packet)
    if (mode !== 'wiring') return mode
    const sources = packet.edit_targets.filter(target => !isTestFilePath(target))
    const hits = wiringLogicMarkers(addedLinesOfTargets(worktree, base, sources), readUnder(worktree))
    if (hits.length === 0) return mode
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`WIRING_WAIVER_DENIED ${taskId}: the wiring label holds logic (${formatHits(hits)}); every proof gate runs as for a feature task`, 600) })
    })
    return 'feature'
  }

  /** v0.1.16: an added focus or skip marker in a test file (`.only(`, `.skip(`, `xit(`, …) fails the task. */
  /** v0.1.16 (100x): the repo files a task touched, verify outputs included (changed against `base`, deletions left out). */
  private touchedFiles(worktree: string, base: string, packet: TaskPacket, rows: readonly VerifyRow[]): string[] {
    return touchedFiles(worktree, base, packet.edit_targets, rows)
  }

  /** v0.1.16 (100x): the rows a task touched: a pinned file changed, or the row itself is new or edited in the ledger. */
  private touchedRows(worktree: string, base: string, rows: readonly VerifyRow[], touched: readonly string[]): VerifyRow[] {
    return touchedRows(rows, touched, baseLedgerRows(worktree, base))
  }

  /**
   * v0.1.18: `taskId`'s view of who edits what: its own targets, and every other planned packet's with
   * whether it builds on `taskId`. undefined when the packets cannot be read (the note is advisory).
   */
  private testOwnershipFor(taskId: string, editTargets: readonly string[]): TestOwnership | undefined {
    try {
      const board = readBoard(this.repoRoot)
      const packets = this.verifiedPackets(board).packets
      const plan = packets.map(packet => ({ task_id: packet.task_id, edit_targets: packet.edit_targets, read_only_refs: packet.read_only_refs, depends_on: packet.depends_on }))
      return testOwnershipOf(plan, taskId, editTargets, { hoistAllowed: breakingTestEditsAllowed(anchorTexts(board)) })
    } catch {
      return undefined
    }
  }

  /** v0.1.18: does any planned task that builds on `taskId` edit a file? (Only then can a hoist apply.) */
  private hasDownstreamEditors(taskId: string): boolean {
    const ownership = this.testOwnershipFor(taskId, [])
    return ownership !== undefined && ownership.others.some(other => other.downstream)
  }

  /**
   * v0.1.18 (billing run): where the failing tests of a verify `output` belong, and the existing test
   * files only this task's dependents edit that it may take over. Hoists only when the mission allows
   * breaking test edits: otherwise a downstream test this change breaks is a regression, which the
   * worker fixes in its own code (the base-regression replay would refuse an edited assertion anyway).
   */
  private placeFailingTests(taskId: string, packet: TaskPacket, output: string, stagingHead: string): { split?: FailingSplit; hoisted: FailingOwner[] } {
    const ownership = this.testOwnershipFor(taskId, packet.edit_targets)
    if (ownership === undefined) return { hoisted: [] }
    const split = splitFailingTests(failingTestsOf(output), ownership)
    if (split.downstream.length === 0 || ownership.hoist_allowed !== true) return { split, hoisted: [] }
    const exists = (file: string): boolean => git(this.repoRoot, ['cat-file', '-e', `${stagingHead}:${file}`]).status === 0
    return { split, hoisted: hoistableTestFiles(split, ownership, exists) }
  }

  /** FIX-LIVE-4: the plan as seam deferral sees it: every planned packet at its wave (fix tasks are not planned). */
  private seamPlan(board: BoardState): SeamPlanTask[] {
    const waveOf = new Map<string, number>()
    for (const entry of board.waves) for (const id of entry.task_ids) waveOf.set(id, entry.wave_number)
    return this.verifiedPackets(board).packets.flatMap(packet => {
      const wave = waveOf.get(packet.task_id)
      return wave === undefined ? [] : [{ task_id: packet.task_id, wave, edit_targets: packet.edit_targets, spec_card: packet.spec_card }]
    })
  }

  /** FIX-LIVE-4: the seam-deferral view of `taskId`'s rows (verify-ledger.ts seamRowsOf) over the board's plan and the ledger's deferrals. */
  private seamRowsOf(wave: number, taskId: string, packet: TaskPacket, rows: readonly VerifyRow[]): ReturnType<typeof seamRowsOf> {
    const plan = this.seamPlan(readBoard(this.repoRoot))
    return seamRowsOf({ plan, deferrals: this.ledger().seam_deferrals ?? [], wave, task_id: taskId, edit_targets: packet.edit_targets }, rows)
  }

  /** FIX-LIVE-4: records seam-deferral rows (and a decision per new deferral) in one ledger save. */
  private async noteSeamDeferrals(rows: readonly SeamDeferral[], decisions: readonly string[]): Promise<void> {
    if (rows.length === 0 && decisions.length === 0) return
    const ledger = this.ledger()
    for (const row of rows) recordSeamDeferral(ledger, row)
    this.saveLedger()
    if (decisions.length === 0) return
    await this.transact(draft => {
      for (const decision of decisions) draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(decision, 600) })
    })
  }

  /**
   * v0.1.16 (100x): MODELS IN GATES. When the worktree has verify/ledger.tsv, every block / seam /
   * static row the task touched is re-run (`verify run <ids>`, synced in the worktree and committed
   * with the task). A failing model stops the task with PROPERTY_VIOLATED and its counterexample
   * (the gate repair gets the exact trace); an unreadable ledger is VERIFY_LEDGER_BROKEN.
   */
  private async verifyModelsGate(wave: number, taskId: string, packet: TaskPacket, worktree: string, base: string, logRel: string | undefined): Promise<WorkerOutcome | undefined> {
    const parsed = readVerifyLedger(worktree)
    if (parsed === undefined) return undefined
    const stop = async (code: string, detail: string): Promise<WorkerOutcome> => {
      await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: ${code}`)
      return { kind: 'STOP', stop: new Stop('FAILED', `${code}: ${taskId}: ${oneLine(detail, 600)}`, taskId, logRel) }
    }
    if (parsed.errors.length > 0) return stop('VERIFY_LEDGER_BROKEN', `${VERIFY_LEDGER_PATH} does not parse: ${parsed.errors.slice(0, 2).join('; ')}`)
    const touched = this.touchedFiles(worktree, base, packet, parsed.rows)
    // FIX-LIVE-4: a row over a declared seam consumer's files waits for the consumer (recorded
    // DEFERRED); a row deferred to this task runs here, touched or not, and gates it.
    const seam = this.seamRowsOf(wave, taskId, packet, parsed.rows)
    const touchedModels = this.touchedRows(worktree, base, parsed.rows, touched).filter(row => row.kind !== 'test')
    const deferredNow = touchedModels.filter(row => seam.own.has(row.property_id))
    const inherited = new Set(seam.inherited.filter(row => row.kind !== 'test').map(row => row.property_id))
    const ids = [...new Set([...touchedModels.map(row => row.property_id).filter(id => !seam.own.has(id) && !seam.pending.has(id)), ...inherited])]
    const deferral = (row: VerifyRow): { to: string; detail: string } => seam.own.get(row.property_id) ?? { to: '-', detail: '' }
    await this.noteSeamDeferrals(
      deferredNow.map(row => ({ wave, scope_id: taskId, check: seamCheckOf(row), status: 'DEFERRED', deferred_to: deferral(row).to, detail: deferral(row).detail })),
      deferredNow.map(row => `SEAM_DEFERRED ${taskId}: ${row.property_id} ${deferral(row).detail}`),
    )
    // FIX-LIVE-4b: a one-way door deferred to this task with its row resolves here, after the row ran.
    const doorStop = async (violated: string | undefined, ran: ReadonlySet<string> = new Set()): Promise<WorkerOutcome | undefined> => {
      const door = await this.resolveDoorDeferrals(wave, taskId, worktree, violated, ran, seam.own)
      if (door === undefined || violated !== undefined) return undefined
      this.inheritedFailures.set(taskId, { check: `one-way:${door.file}`, from: door.from, rows: door.rows })
      return stop('ONE_WAY_DOOR_UNPROVEN', `the one-way door on ${door.file} (deferred by ${door.from}) needs a passing block/seam verify model row pinning it that proves it (exhaustive, or bounded with every model mutant killed); ${door.rows.length === 0 ? 'none is left in verify/ledger.tsv' : `${door.rows.map(row => `${row.property_id} is ${row.status} ${row.tier}`).join(', ')}`}`)
    }
    if (ids.length === 0) return doorStop(undefined)
    await this.setTask(taskId, { status: 'VERIFYING', current_action: `verify run: ${ids.length} model / static row(s)` }, `${taskId}: verify run`)
    let run: Awaited<ReturnType<typeof verifyRun>>
    try {
      run = await verifyRun(worktree, ids, { write: true })
    } catch (error) {
      return stop('VERIFY_LEDGER_BROKEN', `verify run ${ids.join(' ')} could not run: ${messageOf(error)}`)
    }
    this.throwIfAborted()
    if (run.errors.length > 0) return stop('VERIFY_LEDGER_BROKEN', run.errors.slice(0, 2).join('; '))
    const failed = run.lines.filter(line => !line.ok)
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`VERIFY_RUN ${taskId}: ${run.lines.map(line => line.line).join(' | ')}`, 600) })
    })
    await this.noteSeamDeferrals(
      run.lines.filter(line => inherited.has(line.id)).map(line => ({ wave, scope_id: taskId, check: `model:${line.id}`, status: line.ok ? 'PASS' : 'FAIL', deferred_to: '-', detail: line.line })),
      [],
    )
    const violated = failed.find(line => parsed.rows.find(row => row.property_id === line.id)?.kind !== 'static')
    const door = await doorStop(violated?.id, new Set(run.lines.filter(line => line.ok).map(line => line.id)))
    if (door !== undefined) return door
    if (violated !== undefined) {
      // FIX-LIVE-4: a model over files this task may not edit is a plan fault, not the worker's.
      const covered = parsed.rows.find(row => row.property_id === violated.id)?.covered_files ?? []
      if (covered.some(file => !packet.edit_targets.some(target => target === file || target.startsWith(`${file}:`)))) this.qualityOf(taskId).fixOutsideTargets = true
      const row = parsed.rows.find(item => item.property_id === violated.id)
      const from = (this.ledger().seam_deferrals ?? []).find(item => item.status === 'DEFERRED' && item.deferred_to === taskId && item.check === `model:${violated.id}`)?.scope_id
      const upstream = inherited.has(violated.id) && row !== undefined && from !== undefined
      if (upstream) this.inheritedFailures.set(taskId, { check: `model:${violated.id}`, from, rows: [row] })
      const cx = violated.counterexample === undefined ? '' : ` Counterexample: ${violated.counterexample}`
      const advice = modelRepairAdvice(violated.line, upstream)
      const line = upstream ? violated.line.replace(BOUNDED_ADVICE, '') : violated.line
      return stop('PROPERTY_VIOLATED', `model ${violated.id} failed on the changed code: ${line}.${cx} ${advice} until \`verify run ${violated.id}\` passes`)
    }
    if (failed.length > 0) return stop('WORKFLOW_AUDIT_FAILED', failed.map(line => line.line).join('; '))
    // A passing model whose red was never proven (NEVER_FAILED: `verify run` above already mutated it
    // and nothing died) is logged with `verify mutate`'s view of it. mutate never raises a row, so it
    // prints NEVER_FAILED and the task stops VERIFY_LEDGER_RED_UNPROVEN; only `verify run` earns red_proven.
    const unproven = (readVerifyLedger(worktree)?.rows ?? []).filter(row => ids.includes(row.property_id) && (row.kind === 'block' || row.kind === 'seam') && row.status === 'pass' && !row.red_proven).map(row => row.property_id)
    if (unproven.length > 0) {
      const mutate = await verifyMutate(worktree, unproven).catch((error: unknown) => ({ ok: false, lines: [`verify mutate could not run: ${messageOf(error)}`], errors: [] }))
      this.throwIfAborted()
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`VERIFY_MUTATE ${taskId}: ${[...mutate.errors, ...mutate.lines].join(' | ')}`, 600) })
      })
    }
    return undefined
  }

  /**
   * v0.1.16 (100x): after the task's verify and proof gates passed, its touched test:anchor rows are
   * synced to that run (status pass, tier sampled, files_sha256 of the bytes verified, red_proven
   * when red-on-base went red or a mutant was killed); then every touched row must hold
   * (touchedRowProblems): FAIL / STALE -> VERIFY_LEDGER_STALE, BROKEN / never run ->
   * VERIFY_LEDGER_BROKEN, a red never proven -> VERIFY_LEDGER_RED_UNPROVEN. A test row of a task
   * whose micro-mutation gate was waived (no mutant could run) is excused from the red check only.
   */
  private async verifyRowsGate(wave: number, taskId: string, packet: TaskPacket, worktree: string, base: string, facts: GateFacts, logRel: string | undefined): Promise<WorkerOutcome | undefined> {
    const parsed = readVerifyLedger(worktree)
    if (parsed === undefined) return undefined
    // FIX-LIVE-4: rows a declared seam defers are neither synced nor held here; rows deferred to
    // this task are held here (their files join the touched set), and their result is recorded.
    const seam = parsed.errors.length > 0 ? undefined : this.seamRowsOf(wave, taskId, packet, parsed.rows)
    const waits = (id: string): boolean => seam !== undefined && (seam.own.has(id) || seam.pending.has(id))
    const touched = parsed.errors.length > 0 ? [] : [...new Set([...this.touchedFiles(worktree, base, packet, parsed.rows), ...(seam?.inherited ?? []).flatMap(row => pinnedFiles(row))])]
    if (parsed.errors.length === 0) {
      const touchedTests = this.touchedRows(worktree, base, parsed.rows, touched).filter(row => row.kind === 'test')
      const deferredNow = touchedTests.filter(row => seam?.own.has(row.property_id) === true)
      const detail = (row: VerifyRow): { to: string; detail: string } => seam?.own.get(row.property_id) ?? { to: '-', detail: '' }
      await this.noteSeamDeferrals(
        deferredNow.map(row => ({ wave, scope_id: taskId, check: seamCheckOf(row), status: 'DEFERRED', deferred_to: detail(row).to, detail: detail(row).detail })),
        deferredNow.map(row => `SEAM_DEFERRED ${taskId}: ${row.property_id} ${detail(row).detail}`),
      )
      const tests = new Set(touchedTests.filter(row => row.tier !== 'waived' && !waits(row.property_id)).map(row => row.property_id))
      if (tests.size > 0) {
        const red = facts.red || facts.killed > 0
        const rows = parsed.rows.map(row =>
          tests.has(row.property_id)
            ? {
                ...row,
                status: 'pass',
                tier: 'sampled' as const,
                files_sha256: filesSha256(worktree, pinnedFiles(row)),
                red_proven: row.red_proven || red,
                ...(facts.tested > 0 ? { mutants: `${facts.killed}/${facts.tested}/${Math.max(facts.sites, facts.tested)}` } : {}),
                updated_commit: /^[0-9a-f]{40,64}$/.test(base) ? base : '-',
              }
            : row,
        )
        try {
          writeVerifyLedger(worktree, rows)
        } catch (error) {
          await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: VERIFY_LEDGER_BROKEN`)
          return { kind: 'STOP', stop: new Stop('FAILED', `VERIFY_LEDGER_BROKEN: ${taskId}: ${oneLine(messageOf(error), 400)}`, taskId, logRel) }
        }
      }
    }
    const waivedMutation = facts.tested === 0 && this.ledger().waivers.some(waiver => waiver.scope_id === taskId && waiver.gate === 'micro_mutation')
    const kinds = new Map((readVerifyLedger(worktree)?.rows ?? []).map(row => [row.property_id, row.kind]))
    const problems = touchedRowProblems(worktree, parsed.errors.length > 0 ? [VERIFY_LEDGER_PATH] : touched).filter(
      problem => !(problem.verdict === 'NEVER_FAILED' && waivedMutation && kinds.get(problem.id) === 'test') && !waits(problem.id),
    )
    const failedIds = new Set(problems.map(problem => problem.id))
    await this.noteSeamDeferrals(
      (seam?.inherited ?? []).map(row => ({ wave, scope_id: taskId, check: seamCheckOf(row), status: failedIds.has(row.property_id) ? 'FAIL' : 'PASS', deferred_to: '-', detail: failedIds.has(row.property_id) ? `${row.property_id} does not hold on ${taskId}` : `${row.property_id} holds on ${taskId}` })),
      [],
    )
    if (problems.length === 0) return undefined
    const code = verifyLedgerCodeOf(problems)
    await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: ${code}`)
    return { kind: 'STOP', stop: new Stop('FAILED', `${code}: ${taskId}: ${oneLine(formatRowProblems(problems), 500)}`, taskId, logRel) }
  }

  /** #260: the tamper gate module over the task's own test-file edit targets (run only with verification on). */
  private async testTamperGate(taskId: string, packet: TaskPacket, worktree: string, base: string, logRel: string | undefined): Promise<WorkerOutcome | undefined> {
    const tamper = await runCheapGates(taskId, [tamperGate()], { worktree, base, editTargets: packet.edit_targets })
    if (tamper === undefined) return undefined
    await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: ${tamper.code}`)
    return { kind: 'STOP', stop: new Stop('FAILED', cheapGateReason(taskId, tamper), taskId, logRel) }
  }

  /**
   * v0.1.16: production code and pre-existing tests changed together. The base versions of those
   * tests must still pass against the new code (a disposable `_redcheck-<id>-br` checkout), unless
   * the mission allows breaking test edits or names an explicit deprecation.
   */
  private async baseReplayGate(input: { lease: SpawnLease; runId: string; worktree: string; board: BoardState; logRel: string | undefined }): Promise<WorkerOutcome | undefined> {
    const { lease, worktree } = input
    const taskId = lease.taskId
    const packet = lease.packet
    const changed = changedEditTargets(worktree, lease.stagingHead, packet.edit_targets)
    const { sources, legacyTests } = replaySplit(changed)
    if (sources.length === 0 || legacyTests.length === 0) return undefined
    if (breakingTestEditsAllowed(anchorTexts(input.board))) {
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`BASE_REGRESSION_REPLAY ${taskId}: skipped, the mission allows breaking test edits (${legacyTests.join(', ')})`, 600) })
      })
      return undefined
    }
    await this.setTask(taskId, { status: 'VERIFYING', current_action: `base replay: ${legacyTests.length} pre-existing test file(s)` }, `${taskId}: base regression replay`)
    const logPath = join(this.repoRoot, '.swarm', 'logs', `${input.runId}-base-replay.log`)
    const replay = await runBaseRegressionReplay({
      repoRoot: this.repoRoot,
      id: `${lease.workerId.slice(0, 60)}-br`,
      commit: lease.stagingHead,
      testBase: lease.stagingHead,
      worktree,
      overlay: changed.map(item => item.path),
      legacyTests,
      verifyCmd: packet.verify_cmd,
      logPath,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal: this.controller.signal,
      onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
    })
    if (replay.aborted || this.controller.signal.aborted) {
      await this.setTask(taskId, { status: 'ABORTED', current_action: '' }, `${taskId}: aborted during base replay`)
      return { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
    }
    const logRel = relative(this.repoRoot, logPath)
    if (replay.verdict === 'PASS') {
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(replay.selectsNone === true ? `BASE_REGRESSION_REPLAY ${taskId}: \`${packet.verify_cmd}\` selects none of the base tests of ${legacyTests.join(', ')}: nothing to replay (log ${logRel})` : `BASE_REGRESSION_REPLAY ${taskId}: the base versions of ${legacyTests.join(', ')} still pass on the new code (log ${logRel})`, 600) })
      })
      return undefined
    }
    await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: BASE_REGRESSION_BROKEN`)
    const broken = replay.failing.length > 0 ? `failing: ${replay.failing.join('; ')}` : replay.verdict === 'INCONCLUSIVE' ? 'the replay could not complete' : `exit ${replay.exitCode}`
    return {
      kind: 'STOP',
      stop: new Stop('FAILED', `BASE_REGRESSION_BROKEN: ${taskId}: the base version of ${legacyTests.join(', ')} fails against the new ${sources.join(', ')} (${oneLine(broken, 240)}, log ${logRel}); keep the old assertions, or re-propose with allow_breaking_test_edits: true when the user asked for this change`, taskId, logRel),
    }
  }

  /**
   * The v0.1.13 zero-trust proof gates, after verify_cmd passed on the final bytes (0 tokens):
   * red-on-base for bugfix tasks, then the bounded micro-mutator for feature and bugfix tasks.
   * Every skip is recorded as an explicit waiver in the proof ledger. Fix tasks never get here.
   */
  private async proofGates(input: {
    wave: number
    lease: SpawnLease
    runId: string
    worktree: string
    board: BoardState
    /** E10.6 (#29): the mutant cap's baseline (calibrated). */
    baselineMs: number | undefined
    /** E10.6 (#29): the timeouts' baseline (the longer of the calibration and the gate's own run). */
    timeoutBaselineMs: number | undefined
    logRel: string | undefined
    /** Filled in for the task's coverage row: red-on-base went RED, mutants killed / tested, mutable sites. */
    facts: GateFacts
    /** The effective task mode (a logic-bearing `wiring` label is already downgraded to feature). */
    mode: TaskMode
  }): Promise<WorkerOutcome | undefined> {
    const { lease, runId, worktree, board } = input
    const taskId = lease.taskId
    const packet = lease.packet
    const mode = input.mode
    const constraints = board.mission.constraints
    const fail = async (code: string, detail: string, logRel: string | undefined, lesson: { operator?: string } = {}): Promise<WorkerOutcome> => {
      await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: ${code}`)
      await this.learn(gateStopLesson(code, { verify_cmd: packet.verify_cmd, edit_targets: packet.edit_targets, mission_id: this.missionId, ...lesson }), packet.task_id)
      this.saveLedger()
      return { kind: 'STOP', stop: new Stop('FAILED', `${code}: ${taskId}: ${oneLine(detail, 400)}`, taskId, logRel) }
    }
    const aborted = async (): Promise<WorkerOutcome> => {
      await this.setTask(taskId, { status: 'ABORTED', current_action: '' }, `${taskId}: aborted during a proof gate`)
      return { kind: 'STOP', stop: new Stop('ABORTED', 'ABORTED: the run was stopped', taskId) }
    }
    const zeroTokenStep = () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined)
    if (mode === 'wiring' && isTestRunnerCommand(packet.verify_cmd)) this.waive(taskId, 'vacuous_test', 'wiring_task')

    // v0.1.17 live run 23 (user choice "prove vs the fix's base"): a test-only task after another
    // task's fix proves that fix: its red check and its mutants use the fix's source files.
    const fixed = this.dependencyFixOf(board, packet)
    const slowTimeoutMs = redCheckTimeoutMs(input.timeoutBaselineMs ?? 0)
    // 1. Red-on-base: the bugfix's own test must fail without the production fix.
    if (mode === 'bugfix') {
      if (constraintsWaiveGate(constraints, 'regression_test')) {
        this.waive(taskId, 'red_on_base', 'constraint_waiver')
      } else {
        const tests = testFilesOf(changedEditTargets(worktree, lease.stagingHead, packet.edit_targets))
        if (tests.length === 0) {
          return fail('BUGFIX_MISSING_REGRESSION_TEST', `the bugfix changed or added no test file (*.test.*, *.spec.*, *_test.go, *Test.php, test/, tests/, spec/, __tests__/) among its edit targets`, input.logRel)
        }
        await this.setTask(taskId, { status: 'VERIFYING', current_action: `red-on-base: ${tests.length} test file(s) on the staging base` }, `${taskId}: red-on-base check`)
        const logPath = join(this.repoRoot, '.swarm', 'logs', `${runId}-redcheck.log`)
        const red = await runRedOnBaseCheck(
          engineRedCheckOptions({
            repoRoot: this.repoRoot,
            workerId: lease.workerId,
            base: lease.stagingHead,
            worktree,
            testFiles: tests,
            verifyCmd: packet.verify_cmd,
            logPath,
            timeoutMs: slowTimeoutMs,
            ...(fixed === undefined ? {} : { restoreFromBase: { commit: board.base_commit, files: [...new Set([...fixed.targets, ...tests])].sort() } }),
            signal: this.controller.signal,
            onZeroTokenStep: zeroTokenStep,
            quarantine: this.verifyProbeQuarantine,
          }),
        )
        if (red.aborted || this.controller.signal.aborted) return aborted()
        // E10.6 (#29): a retried check keeps both attempts' logs.
        const logRel = (red.attemptLogs ?? [red.logPath]).map(path => relative(this.repoRoot, path)).join(', ')
        const onBase = fixed === undefined ? 'the staging base' : `the staging base with ${fixed.targets.join(', ')} at the mission base (before ${fixed.taskIds.join(', ')})`
        const refused = engineRedCheckFailure(red, { verifyCmd: packet.verify_cmd, onBase, tests, logRel, ...(fixed === undefined ? {} : { fixedTaskIds: fixed.taskIds }) })
        if (refused !== undefined) return fail(refused.code, refused.detail, logRel)
        input.facts.red = true
        this.recordTaskMutants(taskId, runId, input.facts)
        await this.transact(draft => {
          draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`RED_ON_BASE ${runId}: ${tests.join(', ')} exited ${red.exitCode} on ${onBase} without the fix (log ${logRel})`, 600) })
        })
      }
    }

    // 2. The bounded single-site micro-mutator. P0-3: a one-way door with a JS target runs it in every mode.
    const oneWayLogic = isOneWayDoor(packet) && packet.edit_targets.some(path => classifyOneWayPath(path) === 'js')
    if (mode === 'wiring' && !oneWayLogic) {
      this.waive(taskId, 'micro_mutation', 'wiring_task')
    } else if (mode === 'feature' || mode === 'bugfix' || oneWayLogic) {
      // v0.1.16 (100x): the cap adapts to the baseline verify time (12 / 6 / 3 mutants); a one-way door
      // gets ONE_WAY_DOOR_MUTANT_FLOOR, inside the same time budget. E10.6 (#29): a loaded gate's sized
      // timing may lower it to the mutants that fit MUTATION_SIZED_WALL_MS (0: the slow_verify_suite waiver).
      const capped = this.fixedMutantCap ?? mutantCapFor(packet, input.baselineMs ?? 0, fixed !== undefined)
      const { maxMutants: fitting, ...timing } = mutationTimingFor(packet, input.baselineMs ?? 0, fixed !== undefined, input.timeoutBaselineMs, capped)
      const cap = fitting ?? capped
      const waiver = constraintsWaiveGate(constraints, 'mutation')
        ? 'constraint_waiver'
        : !isTestRunnerCommand(packet.verify_cmd)
          ? 'non_test_verify_cmd'
          : input.baselineMs === undefined
            ? 'no_baseline_duration'
            : cap === 0
              ? 'slow_verify_suite'
              : undefined
      if (waiver !== undefined) {
        this.waive(taskId, 'micro_mutation', waiver)
      } else {
        const own = packet.edit_targets.filter(target => !isTestFilePath(target))
        // A test-only task after a fix mutates that fix's lines (its changes since the mission base).
        const sources = own.length === 0 && fixed !== undefined ? fixed.sources : own
        const added = addedLinesOfTargets(worktree, own.length === 0 && fixed !== undefined ? board.base_commit : lease.stagingHead, sources)
        // v0.1.16: stratified over files, hunks and lines (boundary flips first), every mutant run.
        const candidates = findMutationSites(added, opaqueLinesOf(worktree, sources), { extended: true })
        const sites = selectStratifiedMutants(candidates, added, cap)
        if (sites.length < 2) this.waive(taskId, 'micro_mutation', 'insufficient_mutable_operators')
        if (sites.length > 0) {
          await this.setTask(taskId, { status: 'VERIFYING', current_action: `micro-mutation: ${sites.length} of ${candidates.length} site(s)` }, `${taskId}: micro-mutation`)
          const report = await runMicroMutation({
            repoRoot: this.repoRoot,
            worktree,
            sites,
            verifyCmd: packet.verify_cmd,
            baselineMs: input.timeoutBaselineMs ?? 0,
            logPathOf: n => join(this.repoRoot, '.swarm', 'logs', `${runId}-mutant-${n}.log`),
            // A verify_cmd that regenerates an edit target under a mutant must not leave that copy behind.
            restoreTargets: [...new Set([...packet.edit_targets, ...sources])],
            signal: this.controller.signal,
            onZeroTokenStep: zeroTokenStep,
            stratified: true,
            maxMutants: cap,
            budgetMs: this.mutationBudgetMs,
            // #27 (M5): the mutants run in a throwaway copy, never in the worker's worktree.
            checkout: { id: `${lease.workerId}-mt` },
            ...timing,
          })
          if (this.controller.signal.aborted) return aborted()
          // E10.6 (#29) backstop: every tested mutant timed out, so none ran to a verdict and the gate
          // proved nothing; it takes the slow_verify_suite waiver a cap of 0 takes. A one-way door does not
          // count that waiver (micro_mutation is a gate its per-file proof replaces); it fails on that proof
          // instead, which needs at least one real kill (ONE_WAY_DOOR_UNPROVEN).
          const inconclusive = report.tested > 0 && report.timedOut === report.tested
          if (inconclusive) this.waive(taskId, 'micro_mutation', 'slow_verify_suite')
          // This attempt's result REPLACES any earlier attempt's (a gatefix re-runs every gate).
          input.facts.killed += report.killed
          input.facts.tested += report.tested
          input.facts.timedOut += report.timedOut
          input.facts.sites += Math.max(candidates.length, report.tested)
          // P0-3: each file's own tally (a one-way door proves file by file).
          const fileOf = new Map(sites.map(site => [siteLabel(site), site.file]))
          for (const mutant of report.mutants) {
            const file = fileOf.get(mutant.site)
            if (file === undefined) continue
            const tally = (input.facts.perFile[file] ??= { killed: 0, tested: 0, timedOut: 0 })
            tally.tested += 1
            // F4: revertOutcome is verify's classifier: a kill whose check crashed is counted, never real;
            // F10: one that exited 124 (a wrapping `timeout`) is a timeout.
            const outcome = mutant.killed ? revertOutcome(mutant) : mutant.timedOut ? 'timed_out' : 'survived'
            if (outcome === 'killed' || outcome === 'crashed') tally.killed += 1
            else if (outcome === 'timed_out') tally.timedOut += 1
            if (outcome === 'crashed') tally.crashed = (tally.crashed ?? 0) + 1
          }
          this.recordTaskMutants(taskId, runId, input.facts)
          await this.transact(draft => {
            draft.decisions.push({
              at: this.now().toISOString(),
              by: 'supervisor',
              decision: oneLine(`MICRO_MUTATION ${runId}: ${report.killed} killed of ${report.tested} tested (${sites.length} of ${report.candidates === sites.length ? candidates.length : report.candidates} site(s), stratified${report.timedOut > 0 ? `, ${report.timedOut} timed out` : ''}${report.budgetExhausted ? ', budget exhausted' : ''})${inconclusive ? '; every mutant timed out: waived slow_verify_suite' : ''}${report.restored.length > 0 ? `; ${report.restored.join(', ')} regenerated under a mutant and put back in the throwaway checkout (the worktree was never written)` : ''}`, 600),
            })
          })
          // P0-3: a one-way door's repair leads with the kill ratio it needs.
          const ratio = isOneWayDoor(packet) ? `${oneWayMutantGuidance(input.facts, sources.filter(path => classifyOneWayPath(path) === 'js'))}; ` : ''
          if (report.weak) {
            const operator = report.mutants[0]?.operator
            return fail('WEAK_TESTS_SURVIVED_ALL_MUTANTS', `${ratio}\`${packet.verify_cmd}\` still passed with each of ${report.tested} single-token mutants: ${report.survivors.join(', ')}`, input.logRel, operator === undefined ? {} : { operator })
          }
          // FIX-LIVE-4b: a one-way door's survivors in files only a seam-deferred model row can prove wait with that row.
          const waiting = isOneWayDoor(packet) ? this.doorDeferrals(input.wave, taskId, packet, worktree).files : new Map<string, unknown>()
          const survivor = report.mutants.find(item => !item.killed && !item.timedOut && !waiting.has(fileOf.get(item.site) ?? ''))
          if (survivor !== undefined) {
            return fail('SURVIVING_MUTANT', `${ratio}\`${packet.verify_cmd}\` still passed with ${report.survivors.length} of ${report.tested} mutant(s) applied: ${report.survivors.slice(0, 3).map(label => `${label}`).join(', ')} (operator ${survivor.operator}); add a test that fails on ${survivor.site}`, input.logRel, { operator: survivor.operator })
          }
        }
      }
    }
    this.saveLedger()
    return undefined
  }

  /**
   * v0.1.16 (100x): the task's mutant result, keyed by task id. Each gate pass starts its facts at
   * zero, so a gatefix pass REPLACES the failed first attempt's counts (never adds to them);
   * mutation_summary is derived from these rows.
   */
  private recordTaskMutants(taskId: string, runId: string, facts: GateFacts): void {
    recordMutantResult(this.ledger(), { scope_id: taskId, killed: facts.killed, tested: facts.tested, total_sites: Math.max(facts.sites, facts.tested), red_on_base: facts.red, self_healed: isGatefixRun(runId) })
  }

  /**
   * v0.1.14 per-file coverage of one passing worker (0 model tokens): its changed non-test edit
   * targets are covered by its verify (sampled; bounded when it also went red on base or killed a
   * mutant; exhaustive / bounded from a property receipt), excused by a wiring waiver (wiring tasks),
   * or excused as layout / copy files. An exhaustive receipt first has to kill a production mutant
   * of the files it bound to (PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS).
   */
  private async recordTaskCoverage(input: {
    lease: SpawnLease
    runId: string
    worktree: string
    logPath: string | undefined
    baselineMs: number | undefined
    facts: GateFacts
    logRel: string | undefined
    mode: TaskMode
  }): Promise<WorkerOutcome | undefined> {
    const { lease, worktree } = input
    const taskId = lease.taskId
    const packet = lease.packet
    const changed = changedEditTargets(worktree, lease.stagingHead, packet.edit_targets)
      .map(item => item.path)
      .filter(path => !isTestFilePath(path))
    if (input.mode === 'wiring') {
      this.waive(taskId, 'wiring', 'wiring_task', changed)
      this.saveLedger()
      return undefined
    }
    const read = (path: string): string | undefined => {
      try {
        return readFileSync(join(worktree, ...path.split('/')), 'utf8')
      } catch {
        return undefined
      }
    }
    const layout = changed.filter(path => isLayoutOrCopyFile(path, read))
    if (layout.length > 0) this.waive(taskId, 'layout_or_copy', 'layout_or_copy_target', layout)
    const logic = changed.filter(path => !layout.includes(path))
    const claimed: RunAssurance = input.logPath === undefined ? SAMPLED_ONLY : assuranceOfLog(readLogForScan(input.logPath, 512 * 1024))
    const { run, stopped, mutants } = await this.confirmReceipt({ scope: taskId, cwd: worktree, base: lease.stagingHead, run: claimed, allowed: logic, restore: packet.edit_targets, cmd: packet.verify_cmd, baselineMs: input.baselineMs ?? 0, logPrefix: input.runId })
    if (mutants !== undefined) {
      // The property cross-check's planted mutants are this task's too (exhaustive needs one killed).
      input.facts.killed += mutants.killed
      input.facts.tested += mutants.tested
      input.facts.sites += Math.max(mutants.sites, mutants.tested)
      this.recordTaskMutants(taskId, input.runId, input.facts)
    }
    if (stopped !== undefined) {
      await this.setTask(taskId, { status: 'FAILED', current_action: '' }, `${taskId}: PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS`)
      await this.learn(gateStopLesson('PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', { verify_cmd: packet.verify_cmd, edit_targets: packet.edit_targets, mission_id: this.missionId }), packet.task_id)
      this.saveLedger()
      return { kind: 'STOP', stop: new Stop('FAILED', `PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS: ${taskId}: ${stopped}`, taskId, input.logRel) }
    }
    // run.target_files is a subset of logic (propertyTargets), so logic is the covered set.
    if (logic.length > 0) {
      recordTaskCheck(this.ledger(), {
        task_id: taskId,
        assurance_level: taskAssurance(run, input.facts.red, mutants?.killed ?? 0),
        files: logic,
        red_on_base: input.facts.red,
        mutants_killed: input.facts.killed,
        mutants: { killed: input.facts.killed, tested: input.facts.tested, total_sites: Math.max(input.facts.sites, input.facts.tested), self_healed: isGatefixRun(input.runId) },
      })
    }
    this.saveLedger()
    return undefined
  }

  /**
   * What a passing command's receipt really proves (property-receipt.ts, shared with the coverage
   * gate since #28): an exhaustive receipt must kill a production mutant of the files it bound to.
   */
  private confirmReceipt(input: ReceiptCheckInput): Promise<ReceiptVerdict> {
    return confirmReceipt(input, {
      repoRoot: this.repoRoot,
      signal: this.controller.signal,
      onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
      afterCheck: () => this.throwIfAborted(),
      onDecision: decision =>
        this.transact(draft => {
          draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision })
        }).then(() => undefined),
    })
  }

  /**
   * One worker attempt's telemetry: the receipt's prediction (read back from
   * `.swarm/receipts/<hash>.json`), what the breaker, ledger row and gate saw, and artifacts that
   * point at the result record and verify log. 0 model tokens.
   */
  private async recordAttempt(
    recorder: TelemetryRecorder,
    input: {
      wave: number
      lease: SpawnLease
      role: LedgerRole
      attempt: number
      runId: string
      result: AgentTransportResult
      peak: { turn: number; peak_step_context_tokens: number }
      probe: GateProbe
      verdict: WorkerOutcome
      startedMs: number
      turn1Actual: number | null
    },
  ): Promise<void> {
    const { wave, lease, attempt, runId, result, peak, probe, verdict } = input
    const packet = lease.packet
    const loaded = loadPolicy(this.policyPath)
    const tierPolicy = loaded.policy[packet.tier]
    const receipt = readReceiptPrediction(this.repoRoot, packet.receipt_hash)
    const measuredFallback = readBoard(this.repoRoot).tasks[lease.taskId]?.measured_initial_tokens ?? 0
    const breaker = result.breaker
    const entry = result.ledgerEntry
    const status: TelemetryTaskStatus =
      verdict.kind === 'READY' ? 'DONE' : verdict.kind === 'NEED_CONTEXT' ? 'NEED_CONTEXT' : verdict.kind === 'CANCELLED' ? 'ABORTED' : result.outcome === 'HARD_CAPPED' ? 'HARD_CAPPED' : verdict.stop.kind === 'ABORTED' ? 'ABORTED' : 'FAILED'
    const peakContext = Math.max(peak.peak_step_context_tokens, breaker?.peak_step_context_tokens ?? 0, entry.peak_step_context_tokens)
    const maxTurns = Math.max(1, lease.maxTurns)
    const stopCode = verdict.kind === 'STOP' ? failureCodeOf(verdict.stop.reason) : undefined
    const category =
      status === 'NEED_CONTEXT' ? 'NEED_CONTEXT' : status === 'HARD_CAPPED' ? 'CONTEXT_CAP' : status === 'ABORTED' ? 'ABORTED' : stopCode !== undefined && VERIFY_GATE_CODES.has(stopCode) ? 'VERIFY_FAIL' : status === 'FAILED' ? (stopCode === undefined ? 'TRANSPORT_ERROR' : failureCategoryOfCode(stopCode)) : 'NONE'
    const missing = verdict.kind === 'NEED_CONTEXT' ? verdict.missing : []
    const row: TelemetryOutcome = {
      record_id: telemetryRecordId(this.missionId, wave, lease.taskId, attempt),
      mission_id: this.missionId,
      wave,
      task_id: lease.taskId,
      attempt,
      role: input.role === 'fix_worker' ? 'fix_worker' : 'worker',
      ts: this.now().toISOString(),
      skill_version: loaded.policy.skill_version,
      policy_hash: receipt?.policy_hash ?? loaded.policyHash,
      git_head: receipt?.git_head ?? lease.stagingHead,
      tier: packet.tier,
      model: entry.primary_model,
      prediction: {
        measured_initial: receipt?.measured_initial ?? measuredFallback,
        dynamic_reserve: receipt?.dynamic_reserve ?? dynamicReserveOf(loaded.policy, packet.tier),
        max_initial_allowed: receipt?.max_initial_allowed ?? tierPolicy.maxInitial,
        splits_before_admit: this.splits.get(lease.taskId) ?? 0,
        verdict: 'ADMIT',
        measurement_mode: receipt?.measurement_mode ?? 'pessimistic_fallback',
      },
      actual: {
        peak_context: peakContext,
        turns: Math.min(breaker?.turns_completed ?? entry.turns_completed, maxTurns),
        max_turns: maxTurns,
        soft_cap_hit: result.outcome === 'SOFT_CAPPED' || breaker?.soft_cap_hit === true || peakContext >= tierPolicy.softCap,
        hard_cap_hit: result.outcome === 'HARD_CAPPED' || breaker?.hard_cap_hit === true || peakContext >= tierPolicy.hardCap,
        truncations: breaker?.truncations_count ?? 0,
        blocked_reads: breaker?.blocked_reads_count ?? 0,
        status,
        verify_exit: probe.verifyExit,
        duration_ms: Math.max(0, this.now().getTime() - input.startedMs),
        fresh_input_tokens: entry.fresh_input_tokens,
        cache_read_input_tokens: entry.cache_read_input_tokens,
        cache_creation_input_tokens: entry.cache_creation_input_tokens,
        output_tokens: entry.output_tokens,
        total_billed_tokens: entry.fresh_input_tokens + entry.cache_read_input_tokens + entry.cache_creation_input_tokens + entry.output_tokens,
        accounting_source: entry.accounting_source,
      },
      review: { opus_verdict: 'SKIPPED', fix_cycles: 0, failure_category: category },
      // The worker could not go on from its contract and named no file it lacked: the spec was short.
      escalated_for_missing_spec: verdict.kind === 'NEED_CONTEXT' && missing.length === 0,
      user_aborted_after_dispatch: false,
      artifact_dir: telemetryArtifactDir(this.missionId, lease.taskId),
      // Production calibration (0 tokens): the receipt's estimate next to what turn 1 really held.
      estimate_mode: estimateModeOf(receipt?.measurement_mode ?? 'pessimistic_fallback'),
      admitted_initial_tokens: receipt?.measured_initial ?? measuredFallback,
      ...(receipt?.slice_bytes === undefined ? {} : { admitted_slice_bytes: receipt.slice_bytes }),
      turn1_actual_tokens: input.turn1Actual,
      verify_duration_ms: probe.verifyDurationMs ?? null,
      need_context_category: verdict.kind === 'NEED_CONTEXT' ? classifyNeedContext(missing) : null,
      file_extensions: fileExtensionsOf(packet.edit_targets),
      ...(result.blocker === undefined ? {} : { blocker_kind: result.blocker.kind }),
    }
    await recorder.recordAttempt(row, {
      manifest: {
        record_id: row.record_id,
        mission_id: this.missionId,
        task_id: lease.taskId,
        title: packet.title,
        wave,
        attempt,
        role: row.role,
        tier: packet.tier,
        receipt_hash: packet.receipt_hash,
        manifest: manifestOf(packet),
        prediction: row.prediction,
      },
      result: {
        agent_run_id: runId,
        outcome: result.outcome,
        result_log: `.swarm/results/${runId}.json`,
        ...(probe.verifyLog === undefined ? {} : { verify_log: probe.verifyLog }),
        ...(missing.length === 0 ? {} : { missing_files: missing }),
        ...(verdict.kind === 'STOP' ? { stop: verdict.stop.reason } : {}),
      },
      evidence: { result_log: `.swarm/results/${runId}.json`, ...(probe.verifyLog === undefined ? {} : { verify_log: probe.verifyLog }) },
    })
  }

  /** The mission's own verify commands (mission.verify, as the proof contract's cmds). */
  private missionVerifyCmds(): string[] {
    try {
      return readBoard(this.repoRoot).outcome_anchor.proof_contract.map(proof => proof.cmd.trim())
    } catch {
      return []
    }
  }

  /** Paths a worker's worktree changed (best effort, for a blocker receipt). */
  private filesTouched(workerId: string): Promise<string[]> {
    return worktreeChangedPaths(join(this.repoRoot, '.swarm', 'wt', workerId))
  }

  private writeResult(runId: string, body: unknown): void {
    const path = join(this.repoRoot, '.swarm', 'results', `${runId}.json`)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, `${canonicalJson(body)}\n`, { mode: 0o600 })
  }

  // -------------------------------------------------------------------------------------------
  // Closure gate: proofs, review, fixes

  private proofsDue(board: BoardState, wave: number): ProofContract[] {
    // FIX-LIVE-4: a wave whose declared seam consumer comes later runs its PR-* there instead.
    const due = this.seamProofWaves(board)
    const ids = new Set<string>()
    for (let from = 1; from <= board.total_waves; from += 1) if (due.runAt(from) === wave) for (const id of this.ownProofIds(board, from)) ids.add(id)
    return board.outcome_anchor.proof_contract.filter(proof => ids.has(proof.id))
  }

  /** The PR-* ids wave `wave` itself produces or is gated on (before any seam deferral). */
  private ownProofIds(board: BoardState, wave: number): Set<string> {
    const entry = board.waves[wave - 1]
    const ids = new Set(entry?.task_ids.flatMap(id => board.tasks[id]?.produces_proofs ?? []) ?? [])
    const last = wave === board.total_waves
    for (const gate of board.wave_proof_gates ?? []) if (gate.wave === wave || (gate.wave === 'FINAL' && last)) ids.add(gate.proof_id)
    return ids
  }

  /**
   * FIX-LIVE-4: the wave-level seam deferral: `target(w)` is the consumer wave wave w's checks
   * wait for (undefined: none), `runAt(w)` the wave they finally run in (a chain of deferrals followed).
   */
  private seamProofWaves(board: BoardState): { target: (wave: number) => { wave: number; files: string[]; tasks: string[] } | undefined; runAt: (wave: number) => number } {
    const plan = this.seamPlan(board)
    const target = (wave: number) => waveSeamTargets(plan, wave)
    const runAt = (wave: number): number => {
      let at = wave
      for (let next = target(at); next !== undefined && next.wave > at && next.wave <= board.total_waves; next = target(at)) at = next.wave
      return at
    }
    return { target, runAt }
  }

  /** FIX-LIVE-4: a later wave's result for a check an earlier wave or task deferred (nothing when none did). */
  private seamResolution(wave: number, check: string, status: 'PASS' | 'FAIL', detail: string): SeamDeferral[] {
    const deferred = (this.ledger().seam_deferrals ?? []).some(item => item.check === check && item.status === 'DEFERRED' && item.wave < wave)
    return deferred ? [{ wave, scope_id: `wave-${wave}`, check, status, deferred_to: '-', detail }] : []
  }

  /**
   * Runs the wave's due proofs in `_staging`, through the proof ledger: VERIFIED rows whose covered
   * files changed are marked STALE first; on a non-final wave a VERIFIED row with the same command
   * and covered digest is reused instead of re-run. Every run is recorded (VERIFIED or FAILED).
   */
  private async runProofs(wave: number): Promise<ProofLogExcerpt[]> {
    await this.setWavePhase(wave, 'VERIFYING', 'RUNNING')
    this.emitWave(wave, 'VERIFYING', `wave ${wave}: running proofs`)
    const board = readBoard(this.repoRoot)
    const out: ProofLogExcerpt[] = []
    let allPassed = true
    const ledger = this.ledger()
    const covered = this.coveredHashes(board)
    markStale(ledger, id => covered(id))
    const last = wave === board.total_waves
    const failures: ({ id: string } & ProofFailure)[] = []
    // FIX-LIVE-4: this wave's own PR-* wait for its declared seam consumer's wave: recorded, never dropped.
    const seamWaves = this.seamProofWaves(board)
    const runAt = seamWaves.runAt(wave)
    const waiting = runAt === wave ? [] : board.outcome_anchor.proof_contract.filter(proof => proof.type !== 'manual_check' && this.ownProofIds(board, wave).has(proof.id))
    const seamTarget = seamWaves.target(wave)
    await this.noteSeamDeferrals(
      waiting.map(proof => ({ wave, scope_id: `wave-${wave}`, check: `proof:${proof.id}`, status: 'DEFERRED', deferred_to: `wave-${runAt}`, detail: `deferred to wave ${runAt}: ${seamTarget?.tasks.join(', ') ?? ''} has a declared seam consumer (${seamTarget?.files.slice(0, 4).join(', ') ?? ''})` })),
      waiting.length === 0 ? [] : [`SEAM_DEFERRED wave ${wave}: ${waiting.map(proof => proof.id).join(', ')} run at wave ${runAt}, after the declared seam consumer (${seamTarget?.files.slice(0, 4).join(', ') ?? ''})`],
    )
    const resolved: SeamDeferral[] = []
    for (const proof of this.proofsDue(board, wave)) {
      this.throwIfAborted()
      const log = `.swarm/proofs/${this.missionId}/wave-${wave}/${proof.id}.log`
      if (proof.type === 'manual_check') {
        out.push({ id: proof.id, type: proof.type, cmd: proof.cmd, exit_code: null, excerpt: `manual check, not run: ${proof.expected}`, log })
        continue
      }
      const hash = covered(proof.id) as string
      const cached = last ? undefined : reusableEntry(ledger, proof, hash)
      if (cached !== undefined) {
        ledger.cached_reuse_count += 1
        out.push({ id: proof.id, type: proof.type, cmd: proof.cmd, exit_code: 0, excerpt: `cached: VERIFIED in wave ${cached.last_verified_wave}; command and covered files (${hash.slice(0, 18)}…) unchanged, not re-run`, log: cached.log_path })
        resolved.push(...this.seamResolution(wave, `proof:${proof.id}`, 'PASS', `${proof.id} VERIFIED (cached, unchanged)`))
        continue
      }
      const run = await this.runProofCommand(proof, log, wave, hash)
      if (run.failure !== undefined) failures.push({ id: proof.id, ...run.failure })
      if (run.exitCode !== 0) allPassed = false
      resolved.push(...this.seamResolution(wave, `proof:${proof.id}`, run.exitCode === 0 ? 'PASS' : 'FAIL', `${proof.id} exited ${run.exitCode}`))
      out.push({ id: proof.id, type: proof.type, cmd: proof.cmd, exit_code: run.exitCode, excerpt: run.excerpt, log })
    }
    for (const row of resolved) recordSeamDeferral(ledger, row)
    this.saveLedger()
    await this.cleanStaging()
    await this.transact(draft => {
      const entry = draft.waves[wave - 1]
      if (entry !== undefined) entry.verify_passed = allPassed
    })
    // #220: this run's failed PR-* proofs replace the last run's (logged only when they differ).
    // Written once, at the end of the run, which is enough: every reader (the review FAIL snapshot,
    // the identical-proof triage) follows a completed runProofs, and a run killed midway runs again.
    const before = this.reviewFacts.proof_failures
    const same = failures.length === Object.keys(before).length && failures.every(item => Object.prototype.hasOwnProperty.call(before, item.id) && before[item.id]?.exit === item.exit && before[item.id]?.digest === item.digest)
    if (!same) await this.recordReviewFact(PROOF_FAILURE_KIND, { wave, failures })
    return out
  }

  /** Each anchor proof's covered digest at the current staging HEAD (memoized per call site). */
  private coveredHashes(board: BoardState): (proofId: string) => string | undefined {
    const staging = stagingWorktreePath(this.repoRoot)
    const memo = new Map<string, string>()
    return proofId => {
      const proof = board.outcome_anchor.proof_contract.find(item => item.id === proofId)
      if (proof === undefined || proof.type === 'manual_check') return undefined
      const key = proof.type === 'build' ? 'tree' : 'files'
      let hash = memo.get(key)
      if (hash === undefined) {
        hash = coveredHashOf(proof, staging, board.base_commit, board.mission.scope)
        memo.set(key, hash)
      }
      return hash
    }
  }

  /**
   * Runs one anchor proof (its command comes from the anchor-hash-checked board, never from the
   * ledger) and records the result; a failure also keeps its normalized failure digest.
   */
  private async runProofCommand(proof: ProofContract, log: string, wave: number, coveredHash: string): Promise<{ exitCode: number; excerpt: string; failure?: ProofFailure }> {
    const logPath = join(this.repoRoot, ...log.split('/'))
    const run = await runDeterministicCommand({
      cmd: proof.cmd,
      cwd: stagingWorktreePath(this.repoRoot),
      logPath,
      signal: this.controller.signal,
      ...toolchainEnv(stagingWorktreePath(this.repoRoot), this.repoRoot),
      onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
    })
    this.throwIfAborted()
    // v0.1.14: what the pass proves. An exhaustive property receipt must also kill a production
    // mutant of the files it bound to, or the proof fails (PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS).
    const disabled = this.verificationDisabled()
    const claimed: RunAssurance = run.exitCode === 0 && !disabled ? assuranceOfLog(readLogForScan(logPath, 512 * 1024)) : SAMPLED_ONLY
    let exitCode = run.exitCode
    let excerpt = run.excerpt
    let assurance = claimed
    if (exitCode === 0 && claimed.receipt) {
      const staging = stagingWorktreePath(this.repoRoot)
      const base = readBoard(this.repoRoot).base_commit
      const confirmed = await this.confirmReceipt({ scope: proof.id, cwd: staging, base, run: claimed, allowed: changedNonTestFiles(staging, base), restore: [], cmd: proof.cmd, baselineMs: run.durationMs, logPrefix: `proof-${this.missionId}-w${wave}-${proof.id}` })
      assurance = confirmed.run
      // v0.1.16 (100x): keyed by the PR-* id, so re-running the proof on a later wave replaces it.
      if (confirmed.mutants !== undefined) recordMutantResult(this.ledger(), { scope_id: proof.id, killed: confirmed.mutants.killed, tested: confirmed.mutants.tested, total_sites: Math.max(confirmed.mutants.sites, confirmed.mutants.tested), red_on_base: false, self_healed: false })
      if (confirmed.stopped !== undefined) {
        exitCode = 1
        excerpt = `PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS: ${confirmed.stopped}`
      }
    }
    const level = disabled ? 'unverified' : assurance.level
    recordProofRun(this.ledger(), {
      proof_id: proof.id,
      command_sha256: commandSha256(proof.cmd),
      status: exitCode === 0 ? 'VERIFIED' : 'FAILED',
      covered_tree_or_files_hash: coveredHash,
      last_verified_wave: wave,
      exit_code: exitCode,
      duration_ms: Math.max(0, Math.round(run.durationMs)),
      log_path: log,
      assurance_level: level,
      details: oneLine(exitCode === 0 ? `exit 0 in ${Math.max(0, Math.round(run.durationMs))}ms, ${level}${assurance.receipt ? ` (property receipt: ${assurance.target_files.join(', ')})` : ''}` : `exit ${exitCode ?? 'none'}: ${excerpt}`, 280),
      ...(assurance.liveness_verdict === undefined ? {} : { liveness_verdict: assurance.liveness_verdict }),
      ...(assurance.target_files.length === 0 ? {} : { target_files: assurance.target_files }),
    })
    if (exitCode !== 0) return { exitCode, excerpt, failure: { exit: exitCode, digest: exitCode === run.exitCode ? failureDigestOf(readLogForScan(logPath, 512 * 1024)) : 'property-insensitive' } }
    return { exitCode, excerpt }
  }

  /**
   * Before DONE: every automated PR-* of the anchor must hold a VERIFIED row matching the final
   * staging digests. A row that is missing, STALE or FAILED is run once more now; any that still
   * fails blocks the run (PROOF_LEDGER_UNVERIFIED). No STALE or FAILED row survives to DONE.
   */
  private async verifyFinalProofs(): Promise<void> {
    const board = readBoard(this.repoRoot)
    const ledger = this.ledger()
    const covered = this.coveredHashes(board)
    markStale(ledger, id => covered(id))
    const failed: string[] = []
    let ran = false
    for (const proof of board.outcome_anchor.proof_contract) {
      if (proof.type === 'manual_check') continue
      this.throwIfAborted()
      const hash = covered(proof.id) as string
      if (reusableEntry(ledger, proof, hash) !== undefined) continue
      ran = true
      const run = await this.runProofCommand(proof, `.swarm/proofs/${this.missionId}/final/${proof.id}.log`, board.total_waves, hash)
      if (run.exitCode !== 0) failed.push(`${proof.id} exited ${run.exitCode}`)
    }
    this.saveLedger()
    if (ran) await this.cleanStaging()
    const unverified = board.outcome_anchor.proof_contract.filter(proof => proof.type !== 'manual_check' && ledger.entries.find(entry => entry.proof_id === proof.id)?.status !== 'VERIFIED')
    if (failed.length > 0 || unverified.length > 0) {
      throw new Stop('BLOCKED', `PROOF_LEDGER_UNVERIFIED: ${oneLine([...failed, ...unverified.filter(proof => !failed.some(item => item.startsWith(`${proof.id} `))).map(proof => `${proof.id} not VERIFIED`)].join(', '), 300)} against the final staging tree`)
    }
  }

  /**
   * v0.1.14 per-file coverage before DONE: every changed or added non-test file of `_staging` must
   * be covered by a passing task verify or a VERIFIED PR-* property receipt, or be named in a
   * waiver's excused_files. Skipped only when the brief said "no verification".
   */
  private coverageGate(): void {
    const ledger = this.ledger()
    if (this.verificationDisabled()) return
    const board = readBoard(this.repoRoot)
    // v0.1.16 (100x): verify/ledger.tsv and verify/models/*.model.mjs are proof artifacts, not code.
    const changed = changedNonTestFiles(stagingWorktreePath(this.repoRoot), board.base_commit).filter(path => !isVerifyOutputPath(path))
    const uncovered = uncoveredFiles(changed, ledger)
    ledger.coverage = { checked_files: changed.length, uncovered: uncovered.slice(0, 50) }
    this.saveLedger()
    if (uncovered.length > 0) {
      throw new Stop('BLOCKED', `UNCOVERED_CODE_NO_RULE: ${oneLine(uncovered.join(', '), 300)} changed with no passing test or proof and no wiring / layout_or_copy waiver`)
    }
  }

  /**
   * v0.1.16 (100x): before DONE, every verify-ledger row covering a file the mission changed must
   * hold on the final `_staging` tree: none STALE, FAIL, BROKEN, never run, or with its red never
   * proven (touchedRowProblems). Skipped only when the brief said "no verification".
   */
  private verifyLedgerFinalGate(): void {
    if (this.verificationDisabled()) return
    const staging = stagingWorktreePath(this.repoRoot)
    const board = readBoard(this.repoRoot)
    const changed = changedBetween(staging, board.base_commit).map(item => item.path)
    if (changed.length === 0) return
    // A test row whose code no mutant could run against (every covering task waived the
    // micro-mutator, recorded in the ledger) is excused from the red check only, as in the worker gate.
    const ledger = this.ledger()
    const waivedTasks = new Set(ledger.waivers.filter(waiver => waiver.gate === 'micro_mutation').map(waiver => waiver.scope_id))
    for (const result of ledger.mutant_results ?? []) if (result.tested > 0) waivedTasks.delete(result.scope_id)
    const unmutated = new Set(this.verifiedPackets().packets.filter(packet => waivedTasks.has(packet.task_id)).flatMap(packet => packet.edit_targets))
    const rows = readVerifyLedger(staging)?.rows ?? []
    const excused = (problem: RowStatus): boolean => {
      const row = rows.find(item => item.property_id === problem.id)
      return problem.verdict === 'NEVER_FAILED' && row?.kind === 'test' && row.covered_files.filter(file => !isTestFilePath(file)).every(file => unmutated.has(file))
    }
    const problems = touchedRowProblems(staging, changed).filter(problem => !excused(problem))
    if (problems.length === 0) return
    throw new Stop('BLOCKED', `${verifyLedgerCodeOf(problems)}: ${oneLine(formatRowProblems(problems), 300)} on the final ${board.staging_branch}; run \`verify run\` (and \`verify mutate\`) there`)
  }

  /**
   * FIX-LIVE-4: before DONE, every check a declared seam deferred must have run and passed after
   * it was deferred (a consumer that never ran, or failed, leaves it unresolved): never skipped at the end.
   */
  private seamDeferralFinalGate(): void {
    if (this.verificationDisabled()) return
    const open = unresolvedSeamDeferrals(this.ledger())
    if (open.length === 0) return
    throw new Stop('BLOCKED', `SEAM_DEFERRED_UNVERIFIED: ${oneLine(open.map(item => `${item.check} (deferred by ${item.scope_id} to ${item.deferred_to})`).join(', '), 300)} never passed after the deferral; the consumer task did not run or did not pass`)
  }

  /**
   * v0.1.16 (100x): after the integration gate's `verify run` on _staging. When every model row
   * held, passing test:anchor rows over files this wave changed are re-pinned to the merged bytes
   * (only when `repin` is non-empty: every PR-* command exited 0 on this tree); when a row failed,
   * the run's statuses are dropped and the reconciled merge is kept. Either way the ledger is
   * committed on _staging (ledger-only) when it differs from the merged bytes beyond updated_commit,
   * so a fixer never branches from two union-merged copies of one row; otherwise `mergedText` is
   * put back and _staging holds exactly its commits.
   */
  private async settleStagingVerifyLedger(wave: number, mergedText: string, reconciledText: string, ok: boolean, repin: readonly string[]): Promise<void> {
    const staging = stagingWorktreePath(this.repoRoot)
    const file = join(staging, ...VERIFY_LEDGER_PATH.split('/'))
    const restore = (): void => {
      if (readTextOrUndefined(file) !== mergedText) writeFileAtomic(file, mergedText, 0o644)
    }
    const synced = ok ? readVerifyLedger(staging) : undefined
    let target = reconciledText
    if (synced !== undefined && synced.errors.length === 0) {
      const changed = new Set(repin)
      const head = this.stagingHead()
      const rows = synced.rows.map(row => {
        if (row.kind !== 'test' || row.status !== 'pass' || !pinnedFiles(row).some(path => changed.has(path))) return row
        const sha = filesSha256(staging, pinnedFiles(row))
        return sha === row.files_sha256 ? row : { ...row, files_sha256: sha, updated_commit: head }
      })
      target = serializeVerifyLedger(rows)
    }
    const before = parseVerifyLedger(mergedText)
    const after = parseVerifyLedger(target)
    const sansCommit = (list: readonly VerifyRow[]): string => canonicalJson(list.map(row => ({ ...row, updated_commit: '' })).sort((a, b) => (a.property_id < b.property_id ? -1 : 1)))
    if (target === mergedText || (before.errors.length === 0 && after.errors.length === 0 && sansCommit(before.rows) === sansCommit(after.rows))) return restore()
    writeFileAtomic(file, target, 0o644)
    let committed = false
    try {
      committed = await this.engineGit(commitLedgerSyncOp(staging, `cswarm(${this.missionId}) verify-ledger sync (wave ${wave})`))
    } finally {
      // A refused commit, or a git that timed out or was cancelled: _staging keeps the merged bytes.
      if (!committed) restore()
    }
  }

  /** Proof commands run in `_staging`; whatever they leave behind (not ignored) is dropped so merges stay clean. */
  private async cleanStaging(): Promise<void> {
    await this.engineGit(cleanStagingOp(stagingWorktreePath(this.repoRoot)))
  }

  /**
   * v0.2 (#162): runs one of the engine's git writes as an async git activity, cancelled with the run
   * (an abort kills a hung git at once). A git that fails to finish (ACTIVITY_TIMEOUT past its
   * timeout, GIT_FAILED when it cannot run) stops the run BLOCKED under that code, naming `taskId`
   * when a task's step ran it.
   */
  private async engineGit<T>(op: GitOp<T>, taskId?: string): Promise<T> {
    try {
      return await runGitOp(op, { ...this.gitOptions, signal: this.controller.signal })
    } catch (error) {
      if (this.controller.signal.aborted || !(error instanceof CswarmError)) throw error
      throw new Stop('BLOCKED', `${error.code}: ${oneLine(error.headline, 300)}`, taskId)
    }
  }

  /** Ids the wave's review must PASS (see `reviewScopeOf`). */
  private requiredIds(board: BoardState, wave: number): string[] {
    return this.reviewScope(board, wave).required
  }

  private reviewScope(board: BoardState, wave: number): ReviewScope {
    const prs = this.proofsDue(board, wave).filter(proof => proof.type !== 'manual_check').map(proof => proof.id)
    return reviewScopeOf(board, wave, prs)
  }

  /**
   * #220: the recorded triage review cycle `cycle` of wave N runs (undefined: none). It is this
   * wave's, of the cycle just before, and its fix cycle ran to its end (TRIAGE FIXED). An
   * uninterrupted run always meets it at the very next cycle: a review FAIL records the next one
   * (OPEN), a post-merge gate fix cycle or a new wave clears it. A triage of an older cycle is
   * stale: a run stopped after a later review was spent (killed in that review, or after it
   * recorded its FAIL but before its OPEN) resumes two cycles on, and that later review's verdict,
   * not the older fix cycle, is what the resumed review follows.
   *
   * What a resumed fix cycle means: the #131 resume path never re-runs a fix cycle; it resumes the
   * wave's review at the cycle after its last review and its last fix tasks (reviewResumeCycle). So:
   *   - killed after the fix cycle ran to its end (FIXED; e.g. in the next cycle's proofs, or in its
   *     review): the resumed review triages that fix cycle exactly as the uninterrupted run did,
   *     with the same snapshot, dispositions and pre-fix proof failures;
   *   - stopped before the fix cycle ended (an UNKNOWN_RETRY while measuring a fix task, re-run with
   *     --rerun-failed): the resumed run re-reviews instead. Its triage is not applied, and cleared:
   *     the fixes it was handed never ran, so the no-diff check would stop a review an
   *     uninterrupted run (whose fixers did run) never stops (REVIEW_STALLED_NO_DIFF).
   */
  private pendingTriage(wave: number, cycle: number): ReviewTriage | undefined {
    const triage = this.reviewFacts.triage
    return triage !== null && triage.wave === wave && triage.cycle === cycle - 1 && triage.fixed ? triage : undefined
  }

  /** #220: drops the recorded triage (one TRIAGE CLEARED event, only when one is recorded). */
  private async clearTriage(): Promise<void> {
    if (this.reviewFacts.triage !== null) await this.recordReviewFact(TRIAGE_KIND, { action: 'CLEARED' })
  }

  /**
   * Stall check 1, before the cycle's proofs and review: a fix cycle that left `_staging`'s tree
   * exactly as it was may go on to the reviewer only when every finding it was handed carries a
   * DISPUTED disposition whose citation checks out. Returns the `<FIX_DISPOSITIONS>` block.
   */
  private async triageNoDiff(triage: ReviewTriage, cycle: number): Promise<string> {
    const staging = stagingWorktreePath(this.repoRoot)
    const anchor = readBoard(this.repoRoot).outcome_anchor
    // Only a fixer's answers to the findings it was handed count, in fix-task order.
    const given = Object.entries(triage.fixes)
      .sort(([a], [b]) => compareIds(a, b))
      .flatMap(([, fix]) => fix.dispositions.filter(item => fix.findings.includes(item.finding_id)))
    const proofIds = anchor.proof_contract.map(proof => proof.id)
    const verdicts: DispositionVerdict[] = triage.findings.map(id => {
      const disposition = given.find(item => item.finding_id === id)
      if (disposition === undefined) return { finding_id: id, verified: false }
      const citable = Object.prototype.hasOwnProperty.call(triage.citable, id) ? new Set([...triage.wave_files, ...(triage.citable[id] as string[])]) : undefined
      return { finding_id: id, disposition, verified: verifyCitation(disposition.ref, staging, proofIds, citable) }
    })
    const ledger = this.ledger()
    for (const verdict of verdicts) {
      if (verdict.disposition === undefined) continue
      const row = { wave: triage.wave, cycle: triage.cycle, finding_id: verdict.finding_id, action: verdict.disposition.action, ref: verdict.disposition.ref, summary: verdict.disposition.summary, verified: verdict.verified }
      // #220: one row per (wave, cycle, finding). A resumed review triages the same fix cycle again,
      // and a rewound wave reruns its cycles: the latest verdict replaces the row it repeats.
      const at = ledger.dispositions.findIndex(item => item.wave === row.wave && item.cycle === row.cycle && item.finding_id === row.finding_id)
      if (at >= 0) ledger.dispositions[at] = row
      else if (ledger.dispositions.length < 100) ledger.dispositions.push(row)
    }
    this.saveLedger()
    const unchanged = stagingTreeId(staging) === triage.pre_fix_tree
    const disputed = verdicts.every(verdict => verdict.disposition?.action === 'DISPUTED' && verdict.verified)
    if (unchanged && !disputed) {
      const open = verdicts.filter(verdict => !(verdict.disposition?.action === 'DISPUTED' && verdict.verified)).map(verdict => verdict.finding_id)
      throw new Stop(
        'BLOCKED',
        `REVIEW_STALLED_NO_DIFF: wave ${triage.wave} fix cycle ${triage.cycle} left _staging unchanged and ${open.length} of ${verdicts.length} finding(s) have no verified DISPUTED citation (${open.join(', ')}); review cycle ${cycle} was not run`,
      )
    }
    return renderFixDispositions(verdicts)
  }

  /** Stall check 2, after the cycle's proofs: a PR-* failing with the same exit code and failure digest as before the fix. */
  private triageIdenticalProofs(triage: ReviewTriage, cycle: number): void {
    const latest = this.reviewFacts.proof_failures
    const same = Object.entries(triage.failed_proofs).filter(([id, before]) => {
      const now = Object.prototype.hasOwnProperty.call(latest, id) ? latest[id] : undefined
      return now !== undefined && now.exit === before.exit && now.digest === before.digest
    })
    if (same.length === 0) return
    throw new Stop(
      'BLOCKED',
      `REVIEW_STALLED_IDENTICAL_PROOF_FAILURE: after wave ${triage.wave} fix cycle ${triage.cycle}, ${same.map(([id, failure]) => `${id} (exit ${failure.exit ?? 'none'}, digest ${failure.digest.slice(0, 12)})`).join(', ')} failed exactly as before; review cycle ${cycle} was not run`,
    )
  }

  /** Returns true when the wave passed; false when a fix cycle ran and the wave needs another review. */
  /**
   * v0.1.16 post-merge combined wave gate, on `_staging` after every worker branch of the wave
   * merged, before any reviewer token: the runnable PR-* commands (already run by runProofs),
   * added focus/skip markers in test files, the base-regression replay of the mission's
   * pre-existing tests, and the workflow audit when .github/ files changed. Every gate is recorded
   * in the proof ledger (integration_checks). Undefined: the merged tree holds; otherwise the
   * fixes a wave fixer gets (INTEGRATION_MERGE_VERIFY_FAILED).
   */
  private async integrationGate(wave: number, cycle: number, waveBase: string, proofs: readonly ProofLogExcerpt[]): Promise<{ summary: string; fixes: ReviewFix[] } | undefined> {
    if (this.verificationDisabled()) return undefined
    const board = readBoard(this.repoRoot)
    const staging = stagingWorktreePath(this.repoRoot)
    const ledger = this.ledger()
    const packets = this.verifiedPackets().packets
    const owned = new Set<string>()
    for (const item of board.waves.slice(0, wave)) {
      for (const id of item.task_ids) {
        const packet = packets.find(entry => entry.task_id === id)
        if (packet?.tier === 'sonnet') for (const target of packet.edit_targets) owned.add(target)
      }
    }
    const waveChanged = changedBetween(staging, waveBase).map(item => item.path)
    const waveSources = waveChanged.filter(path => owned.has(path) && !isTestFilePath(path) && devopsAuditKind(path) === undefined)
    const record = (gate: IntegrationCheck['gate'], status: IntegrationCheck['status'], detail: string): void => recordIntegrationCheck(ledger, { wave, cycle, gate, status, detail })
    const failures: { gate: string; summary: string; fixes: ReviewFix[] }[] = []
    // FIX-LIVE-4: checks over a declared seam consumer's files wait for its wave (recorded DEFERRED).
    const seamWave = this.seamProofWaves(board).target(wave)
    const seamRows: SeamDeferral[] = []
    const deferTo = (check: string, detail: string): void => {
      if (seamWave !== undefined) seamRows.push({ wave, scope_id: `wave-${wave}`, check, status: 'DEFERRED', deferred_to: `wave-${seamWave.wave}`, detail: `deferred to wave ${seamWave.wave} (declared seam consumer of ${seamWave.tasks.join(', ')}): ${detail}` })
    }
    const fixesFor = (outcome: string, files: readonly string[], issue: string, required: string): ReviewFix[] =>
      [...new Set(files.filter(file => owned.has(file)))].slice(0, 3).map(file => ({ outcome_id: outcome, file, issue: oneLine(issue, 400), required_fix: oneLine(required, 300) }))
    const mentioned = (text: string): string[] => [...owned].filter(file => text.includes(file)).sort()

    // 1. PR-* commands on the merged tree. A failure is a merge collision (each worker passed its own
    // verify) when 2+ worker branches of the wave merged: that goes to the fixer. A single worker's
    // failing proof keeps the reviewer path (and its $0 STALLED triage).
    const failed = proofs.filter(proof => proof.type !== 'manual_check' && proof.exit_code !== null && proof.exit_code !== 0)
    const runnable = proofs.filter(proof => proof.type !== 'manual_check')
    const mergedWorkers = (board.waves[wave - 1]?.task_ids ?? []).filter(id => !id.startsWith('fix-') && board.tasks[id]?.tier === 'sonnet' && board.tasks[id]?.status === 'DONE').length
    const collision = failed.length > 0 && mergedWorkers >= 2
    if (runnable.length > 0) record('PR_COMMANDS', failed.length === 0 ? 'PASS' : 'FAIL', failed.length === 0 ? `${runnable.length} PR-* command(s) exit 0` : `${failed.map(proof => `${proof.id} exited ${proof.exit_code}`).join(', ')}${collision ? ` after merging ${mergedWorkers} worker branches` : ''}`)
    for (const proof of collision ? failed : []) {
      const digest = stripVerifyNoise(readLogForScan(join(this.repoRoot, ...proof.log.split('/')), 64 * 1024))
      const tail = oneLine(digest.split('\n').filter(line => line.trim() !== '').slice(-12).join(' | '), 360)
      const files = mentioned(digest).filter(file => !isTestFilePath(file))
      failures.push({
        gate: proof.id,
        summary: `${proof.id} \`${oneLine(proof.cmd, 80)}\` exited ${proof.exit_code} after the merge`,
        fixes: fixesFor(proof.id, files.length > 0 ? files : waveSources, `${proof.id} \`${proof.cmd}\` exits ${proof.exit_code} on the merged wave (each worker passed alone): ${tail}`, `make ${proof.id} pass on the merged tree; reconcile the merged workers' changes, keep every existing assertion`),
      })
    }

    // 2. Focus / skip markers the wave added to test files.
    const waveTests = waveChanged.filter(path => isTestFilePath(path))
    // #260: the tamper gate module decides; its hits name every marker in the ledger row and the fix.
    const tamper: LineHit[] = []
    const tampered = await runCheapGates(`wave-${wave}`, [tamperGate()], { worktree: staging, base: waveBase, editTargets: waveTests, onHits: hits => tamper.push(...hits) })
    if (waveTests.length > 0) record('TEST_TAMPER_FOCUS_OR_SKIP', tampered === undefined ? 'PASS' : 'FAIL', tampered === undefined ? `${waveTests.length} test file(s) clean` : formatHits(tamper))
    if (tampered !== undefined) {
      failures.push({ gate: 'TEST_TAMPER_FOCUS_OR_SKIP', summary: `focus/skip marker(s) ${formatHits(tamper, 2)}`, fixes: fixesFor('TEST_TAMPER_FOCUS_OR_SKIP', tamper.map(hit => hit.file), `added focus/skip marker(s) hide tests: ${formatHits(tamper)}`, 'remove every .only/.skip/.todo/xit/fdescribe marker; run the whole suite') })
    }

    // 3. The mission's pre-existing tests (base_commit versions) against the merged code.
    const cumulative = changedBetween(staging, board.base_commit)
    const { sources, legacyTests } = replaySplit(cumulative)
    const testCmd = board.outcome_anchor.proof_contract.find(proof => proof.type === 'automated_test')?.cmd
    if (sources.length > 0 && legacyTests.length > 0) {
      if (breakingTestEditsAllowed(anchorTexts(board))) {
        record('BASE_REGRESSION_BROKEN', 'SKIPPED', 'the mission allows breaking test edits')
      } else if (testCmd === undefined) {
        record('BASE_REGRESSION_BROKEN', 'SKIPPED', 'no automated_test PR-* command to replay with')
      } else {
        const logPath = join(this.repoRoot, '.swarm', 'logs', `${this.missionId.slice(0, 40)}-w${wave}-c${cycle}-base-replay.log`)
        const replay = await runBaseRegressionReplay({
          repoRoot: this.repoRoot,
          id: `w${wave}-c${cycle}-gate`,
          commit: this.stagingHead(),
          testBase: board.base_commit,
          legacyTests,
          verifyCmd: testCmd,
          logPath,
          timeoutMs: DEFAULT_TIMEOUT_MS,
          signal: this.controller.signal,
          onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
        })
        this.throwIfAborted()
        const logRel = relative(this.repoRoot, logPath)
        const names = replay.failing.length > 0 ? replay.failing.join('; ') : replay.verdict === 'INCONCLUSIVE' ? 'the replay could not complete' : `exit ${replay.exitCode}`
        if (replay.verdict === 'PASS') {
          record('BASE_REGRESSION_BROKEN', 'PASS', `base versions of ${legacyTests.join(', ')} pass`)
          seamRows.push(...this.seamResolution(wave, 'replay:BASE_REGRESSION_BROKEN', 'PASS', `base versions of ${legacyTests.join(', ')} pass`))
        } else if (seamWave !== undefined) {
          // The suite replay runs the consumer's tests too: on a wave whose consumer is still to come
          // it waits for that wave (the task's own base replay already held its own tests).
          record('BASE_REGRESSION_BROKEN', 'DEFERRED', `deferred to wave ${seamWave.wave} (declared seam): ${legacyTests.join(', ')}: ${names} (log ${logRel})`)
          deferTo('replay:BASE_REGRESSION_BROKEN', `${names} (log ${logRel})`)
        } else {
          record('BASE_REGRESSION_BROKEN', 'FAIL', `${legacyTests.join(', ')}: ${names} (log ${logRel})`)
          seamRows.push(...this.seamResolution(wave, 'replay:BASE_REGRESSION_BROKEN', 'FAIL', `${names} (log ${logRel})`))
          const files = sources.filter(file => owned.has(file))
          failures.push({
            gate: 'BASE_REGRESSION_BROKEN',
            summary: `the base version of ${legacyTests.join(', ')} fails on the merged code (${names})`,
            fixes: fixesFor('BASE_REGRESSION_BROKEN', files, `the pre-existing test(s) ${legacyTests.join(', ')} at the mission base fail against the merged code: ${names}`, 'restore the behaviour the old tests pin; never weaken an existing assertion'),
          })
        }
      }
    }

    // 5 (v0.1.16, 100x). Every block / seam / static row of the merged verify/ledger.tsv, re-run on
    // the merged code (`verify run`). The union merge of two workers' syncs of one row is reconciled
    // first; the re-synced rows (every row held) or the reconciled merge (a row failed) are committed
    // on _staging (a ledger-only commit, and only when more than updated_commit changed).
    const ledgerFile = join(staging, ...VERIFY_LEDGER_PATH.split('/'))
    const mergedText = readTextOrUndefined(ledgerFile)
    if (mergedText !== undefined) {
      const reconciled = reconcileMergedVerifyLedger(mergedText)
      const verifyLedger = parseVerifyLedger(reconciled)
      if (reconciled !== mergedText) writeFileAtomic(ledgerFile, reconciled, 0o644)
      // FIX-LIVE-4: rows over the declared seam consumer's files wait for its wave; the rest run now.
      const consumerFiles = new Set(seamWave?.files ?? [])
      const waiting = verifyLedger.errors.length > 0 ? [] : verifyLedger.rows.filter(row => row.kind !== 'test' && row.covered_files.some(file => consumerFiles.has(file)))
      for (const row of waiting) deferTo(seamCheckOf(row), `${row.property_id} covers ${row.covered_files.filter(file => consumerFiles.has(file)).join(', ')}`)
      const runIds = verifyLedger.rows.filter(row => row.kind !== 'test' && !waiting.includes(row)).map(row => row.property_id)
      const models =
        waiting.length > 0 && runIds.length === 0
          ? { ok: true, lines: [] as RunLine[], errors: [] as string[], unsettled: [] as RowStatus[] }
          : await verifyRun(staging, waiting.length > 0 ? runIds : [], { write: true }).catch((error: unknown) => ({ ok: false, lines: [] as RunLine[], errors: [messageOf(error)], unsettled: [] as RowStatus[] }))
      this.throwIfAborted()
      for (const line of models.lines) seamRows.push(...this.seamResolution(wave, `model:${line.id}`, line.ok ? 'PASS' : 'FAIL', line.line))
      // v0.1.16: the wave gate fails only on rows that fail, are BROKEN or STALE on the merged tree,
      // never on a merely unsettled one (NEVER_FAILED, NEVER_RUN, a skipped test row); `verify run`'s
      // exit 1 on those stays a CLI rule.
      const bad: { id: string; code: string; line: string; counterexample?: string }[] = [
        ...models.lines.filter(line => !line.ok).map(line => ({ id: line.id, code: line.code ?? 'FAIL', line: line.line, ...(line.counterexample === undefined ? {} : { counterexample: line.counterexample }) })),
        ...(models.unsettled ?? []).filter(state => state.verdict === 'FAIL' || state.verdict === 'BROKEN' || state.verdict === 'STALE').map(state => ({ id: state.id, code: state.verdict, line: `${state.verdict} ${state.id}. ${state.detail}` })),
      ]
      const held = models.errors.length === 0 && bad.length === 0
      await this.settleStagingVerifyLedger(wave, mergedText, reconciled, held, runnable.length > 0 && failed.length === 0 ? waveChanged : [])
      const ran = models.lines.filter(line => !line.line.startsWith('skip '))
      const waitNote = waiting.length === 0 ? '' : `; ${waiting.length} deferred to wave ${seamWave?.wave ?? '?'} (declared seam): ${waiting.map(row => row.property_id).join(', ')}`
      record('PROPERTY_MODELS', held ? 'PASS' : 'FAIL', models.errors.length > 0 ? `${VERIFY_LEDGER_PATH}: ${models.errors.slice(0, 2).join('; ')}` : bad.length === 0 ? `${ran.length} model / static row(s) hold on the merged tree${waitNote}` : `${bad.map(line => line.line).join(' | ')}${waitNote}`)
      if (!held) {
        const covered = (id: string): string[] => verifyLedger.rows.find(row => row.property_id === id)?.covered_files ?? []
        const files = models.errors.length > 0 ? [...owned].filter(file => file === VERIFY_LEDGER_PATH) : bad.flatMap(line => covered(line.id))
        const first = bad[0]
        failures.push({
          gate: 'PROPERTY_MODELS',
          summary: models.errors.length > 0 ? `${VERIFY_LEDGER_PATH} does not parse on the merged tree` : `${bad.length} verify-ledger row(s) fail on the merged tree (${bad.map(line => `${line.id}: ${line.code}`).join(', ')})`,
          fixes: fixesFor('PROPERTY_MODELS', files.length > 0 ? files : waveSources, first === undefined ? `${VERIFY_LEDGER_PATH}: ${models.errors.slice(0, 2).join('; ')}` : `${first.line}${first.counterexample === undefined ? '' : ` Counterexample: ${first.counterexample}`}`, 'make every touched model hold on the merged code; never weaken a model or delete its row'),
        })
      }
    }

    // 4. The workflow audit of the .github/ and CODEOWNERS files the wave changed.
    const audit = this.auditWaveDevops(waveBase, board.staging_branch)
    if (audit !== undefined) {
      const blocking = audit.findings.filter(item => item.severity === 'blocking')
      record('DEVOPS_AUDIT', blocking.length === 0 ? 'PASS' : 'FAIL', blocking.length === 0 ? `${audit.files.length} file(s): 0 blocking, ${audit.warnings} warning(s)` : blocking.slice(0, 4).map(item => `${item.rule} ${item.file}:${item.line}`).join(', '))
      if (blocking.length > 0) {
        failures.push({
          gate: 'DEVOPS_AUDIT',
          summary: `${blocking.length} blocking workflow-audit finding(s)`,
          fixes: fixesFor('DEVOPS_AUDIT', blocking.map(item => item.file), `workflow audit: ${blocking.slice(0, 4).map(item => `${item.rule} ${item.file}:${item.line} ${item.message}`).join('; ')}`, 'fix each blocking DEVOPS finding with a minimal surgical diff'),
        })
      }
    }
    for (const row of seamRows) recordSeamDeferral(ledger, row)
    this.saveLedger()
    if (seamRows.some(row => row.status === 'DEFERRED')) {
      await this.transact(draft => {
        draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`SEAM_DEFERRED wave ${wave}: ${seamRows.filter(row => row.status === 'DEFERRED').map(row => row.check).join(', ')} run at wave ${seamWave?.wave ?? '?'}, after the declared seam consumer`, 600) })
      })
    }
    if (failures.length === 0) return undefined
    const fixes = failures.flatMap(item => item.fixes)
    const summary = failures.map(item => item.summary).join('; ')
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(`INTEGRATION_MERGE_VERIFY_FAILED wave ${wave} cycle ${cycle}: ${summary}${fixes.length > 0 ? `; routed to a wave fixer (${[...new Set(fixes.map(fix => fix.file))].join(', ')}) before any review` : ''}`, 600) })
    })
    if (fixes.length === 0) throw new Stop('BLOCKED', `INTEGRATION_MERGE_VERIFY_FAILED: wave ${wave}: ${oneLine(summary, 300)}; no task of waves 1..${wave} owns a file to fix`)
    return { summary, fixes }
  }

  /**
   * FIX-LIVE-8 (live seam Run 2): the reviewer saw a gate repair's stronger model and its synced
   * ledger row as a hand edit outside the edit targets and ordered the model reverted to its weaker
   * wave-1 text, which let mutants survive. It now gets the supervisor's own `verify run` of the
   * merged tree and the rows that run left, so a model or ledger edit is judged on that evidence.
   */
  private reviewVerifyEvidence(wave: number, cycle: number): { verify_evidence?: string } {
    if (this.verificationDisabled()) return {}
    const gate = (this.ledger().integration_checks ?? []).find(check => check.wave === wave && check.cycle === cycle && check.gate === 'PROPERTY_MODELS')
    const text = readTextOrUndefined(join(stagingWorktreePath(this.repoRoot), ...VERIFY_LEDGER_PATH.split('/')))
    const rows = text === undefined ? [] : parseVerifyLedger(text).rows.filter(row => row.kind !== 'test')
    if (gate === undefined && rows.length === 0) return {}
    const ran = gate === undefined ? 'no model row ran on the merged tree this cycle' : `verify run on the merged tree: ${gate.status} (${gate.detail})`
    const listed = rows.slice(0, 12).map(row => `${row.property_id} ${row.kind} ${row.tier} ${row.status} mutants ${row.mutants} over ${row.covered_files.join(',')} at ${row.updated_commit.slice(0, 12)}`)
    return { verify_evidence: oneLine(`${ran}. verify/ledger.tsv rows are written and re-synced by the supervisor (files_sha256 is recomputed on every run, never by hand): ${listed.length === 0 ? '(none)' : listed.join('; ')}. Use this as the evidence for any model or ledger row; a stronger model is not a scope violation.`, 1400) }
  }

  private async review(wave: number, cycle: number, waveBase: string, proofs: ProofLogExcerpt[], fixDispositions?: string): Promise<boolean> {
    await this.setWavePhase(wave, 'REVIEWING', 'REVIEWING')
    this.emitWave(wave, 'REVIEWING', `wave ${wave}: Opus review, cycle ${cycle}`, { review_cycle: cycle })
    const board = readBoard(this.repoRoot)
    const entry = board.waves[wave - 1]
    if (entry === undefined) throw new CswarmError('INTERNAL_ERROR', `wave ${wave} does not exist`)
    const scope = this.reviewScope(board, wave)
    const required = scope.required
    const packets = this.verifiedPackets().packets
    const diff = (range: string): string => {
      const out = git(this.repoRoot, ['diff', '--no-color', '--no-ext-diff', range, '--', '.', ':(exclude).swarm'])
      if (out.status !== 0) throw new CswarmError('GIT_FAILED', `git diff ${range} failed: ${out.stderr}`)
      return out.stdout.toString('utf8')
    }
    // v0.1.16: the pre-review $0 workflow audit of every .github/ or CODEOWNERS file the wave changed.
    const waveAudit = this.auditWaveDevops(waveBase, board.staging_branch)
    const seamWave = this.seamProofWaves(board).target(wave)
    const extensions = scopeExtensionsOf(board, entry.task_ids)
    const prompt = buildOpusReviewerPrompt({
      ...(waveAudit === undefined || waveAudit.findings.length === 0 ? {} : { workflow_audit: formatAuditDigest(waveAudit) }),
      mission: this.missionContext(board),
      anchor: board.outcome_anchor,
      wave: {
        wave_number: wave,
        review_cycle: cycle,
        tasks: entry.task_ids.map(id => packets.find(packet => packet.task_id === id) as TaskPacket),
        required_ids: required,
        ...(scope.final ? {} : { active_wave_outcomes: scope.active, deferred_future_outcomes: scope.deferred }),
        ...(seamWave === undefined ? {} : { seam_deferred: { wave: seamWave.wave, files: seamWave.files } }),
        // FIX-LIVE-6: what the engine itself let this wave's tasks edit beyond their edit_targets.
        ...(extensions.length === 0 ? {} : { scope_extensions: extensions }),
      },
      proofs,
      staging_branch: board.staging_branch,
      base_commit: board.base_commit,
      wave_base_head: waveBase,
      current_wave_diff: diff(`${waveBase}...${board.staging_branch}`),
      cumulative_diff: diff(`${board.base_commit}...${board.staging_branch}`),
      lessons: this.lessonsForWave(wave),
      ...(fixDispositions === undefined || fixDispositions === '' ? {} : { fix_dispositions: fixDispositions }),
      ...this.reviewVerifyEvidence(wave, cycle),
      // v0.1.16 Michelin: what each worker assumed, from its accepted result packet.
      worker_assumptions: entry.task_ids.flatMap(id => {
        const assumptions = this.signalsOf(id)?.assumptions ?? []
        return assumptions.length === 0 ? [] : [{ task_id: id, assumptions }]
      }),
      // #147: the plan advisories recorded for this run's wave tasks (taskAdvisories never throws).
      advisories: taskAdvisories(this.repoRoot, this.missionId, entry.task_ids, this.runBase.seq),
    })
    if (prompt.current_wave_too_large) {
      throw new Stop('BLOCKED', `REVIEW_DIFF_TOO_LARGE: wave ${wave}'s own diff is ${prompt.current_wave_diff_bytes} bytes, over the reviewer's 160,000-byte inline limit`)
    }
    const runId = cycle === 1 ? entry.reviewer_id : `${entry.reviewer_id}-c${cycle}`
    const result = await this.runAgent({
      role: 'opus_reviewer',
      agentRunId: runId,
      ledgerRole: 'reviewer',
      missionId: this.missionId,
      wave,
      taskTitle: `Review wave ${wave} (cycle ${cycle})`,
      prompt,
      repoRoot: this.repoRoot,
      cwd: stagingWorktreePath(this.repoRoot),
      allowStagingSlices: prompt.diff_truncated,
      signal: this.controller.signal,
      onUsage: event => this.emit(event),
    })
    await this.recordLedger(result.ledgerEntry)
    this.throwIfAborted()
    // v0.2 (#18): a deadline or idle stop is a failed review run, never a schema-repair ask.
    if (result.activityStop !== undefined) throw new Stop('FAILED', activityStopReason(runId, result))
    if (result.outcome === 'HARD_CAPPED') throw new Stop('BLOCKED', `HARD_CAP_BREACH: ${runId} reached its hard cap; resume is blocked`)
    if (result.retriesExhausted === true) throw new Stop('FAILED', retriesExhaustedReason(runId, result))
    if (result.outcome === 'FAILED' && isUsageWindowText(result.error)) throw new Stop('BLOCKED', rateLimitReason(runId, result.error))
    // v0.1.17 live (run 16 re-run): an answer with no JSON packet is kept for diagnosis.
    if (result.packet === undefined && typeof result.finalText === 'string') writeFileSync(join(this.repoRoot, '.swarm', 'logs', `${runId}-answer.log`), result.finalText.slice(0, 64 * 1024))
    const parsed = await this.readReviewPacket(result.packet, { runId, wave, cycle, prompt, required, deferred: scope.deferred, board })

    const effective = applyWorkflowAuditOverrides(applyMechanicalOverrides(parsed, proofs), waveAudit)
    const verdict = computeEffectiveReviewVerdict(effective, required)
    const reasons = reviewFailureReasons(effective, required)
    await this.transact(draft => {
      draft.review_cycles += 1
      const item = draft.waves[wave - 1]
      if (item !== undefined) {
        item.review_cycles = cycle
        item.review_verdict = verdict
      }
      draft.decisions.push({ at: this.now().toISOString(), by: 'reviewer', decision: oneLine(`REVIEW ${runId}: ${verdict}${reasons.length > 0 ? ` (${reasons.slice(0, 4).join('; ')})` : ''} - ${effective.summary}`, 600) })
    })
    await this.telemetrySafe(recorder => recorder.noteReview(wave, verdict, failureCategoryOfReview(effective, required)))
    if (!this.firstReview.has(wave)) this.firstReview.set(wave, verdict)
    if (verdict !== 'PASS') {
      const wavePackets = entry.task_ids.flatMap(id => packets.filter(packet => packet.task_id === id))
      const waveTargets = wavePackets.flatMap(packet => packet.edit_targets)
      for (const lesson of reviewLessons(effective, required, waveTargets, this.missionId)) await this.learn(lesson, reviewLessonTaskId(lesson.edit_targets, wavePackets))
    }
    if (verdict === 'PASS') {
      await this.recordMatrix([...effective.outcome_matrix, ...effective.invariant_matrix, ...effective.proof_matrix])
      this.writeResult(runId, { verdict, effective })
      return true
    }
    this.writeResult(runId, { verdict, reasons, effective })
    const policy = loadPolicy(this.policyPath).policy.opus_reviewer
    if (cycle >= policy.maxReviewCycles) return false
    if (effective.fixes.length === 0) throw new Stop('BLOCKED', `REVIEW_FAILED: wave ${wave} failed review with no actionable fix (${oneLine(reasons.join('; '), 300)})`)
    // Snapshot for the $0 STALLED triage the next cycle runs before its Opus review.
    const latest = this.reviewFacts.proof_failures
    const failedProofs: Record<string, ProofFailure> = {}
    for (const proof of proofs) {
      if (proof.type === 'manual_check' || proof.exit_code === 0) continue
      failedProofs[proof.id] = Object.prototype.hasOwnProperty.call(latest, proof.id) ? (latest[proof.id] as ProofFailure) : { exit: proof.exit_code, digest: '' }
    }
    const waveFiles = entry.task_ids.flatMap(id => {
      const packet = packets.find(item => item.task_id === id)
      return packet === undefined ? [] : [...packet.edit_targets, ...packet.read_only_refs.map(stripLineRange)]
    })
    // #220: logged, so a restart after the fix cycle triages it as an uninterrupted run would.
    await this.recordReviewFact(TRIAGE_KIND, triageOpenData({ wave, cycle, preFixTree: stagingTreeId(stagingWorktreePath(this.repoRoot)), fixes: effective.fixes, failedProofs, waveFiles }))
    await this.runFixCycle(wave, cycle, effective.fixes)
    await this.recordReviewFact(TRIAGE_KIND, { action: 'FIXED', wave, cycle })
    return false
  }

  /**
   * FEAT-24: the reviewer's packet read tolerantly (rows routed by id prefix, duplicates fail
   * closed, unknown ids dropped). Missing pinned ids or malformed rows get at most
   * REVIEW_REPAIR_MAX_ASKS schema-repair turns (`<runId>-repair`, a ledger row of its own); only a
   * repair that still fails validation blocks the run as REVIEW_INVALID. FIX-LIVE-1: a repair only
   * fills gaps; a row it restates for an id the first packet already gave is ignored (the first
   * verdict stands) and named in the decision note.
   */
  private async readReviewPacket(
    raw: unknown,
    context: { runId: string; wave: number; cycle: number; prompt: BuiltPrompt; required: readonly string[]; deferred?: readonly string[]; board: BoardState },
  ): Promise<ReviewPacket> {
    const { runId, wave, cycle, prompt, required, board } = context
    const anchor = board.outcome_anchor
    const options = { requiredIds: required, knownIds: [...anchor.must_be_true, ...anchor.must_not_break, ...anchor.proof_contract].map(item => item.id), deferredIds: context.deferred ?? [] }
    const first = normalizeReviewPacket(raw, options)
    // FIX-LIVE-1b: the notes of every packet read (first and repaired), so a first-packet conflict or reroute stays named.
    const note = (...norms: (typeof first)[]): string[] => {
      const all = (key: 'rerouted' | 'unknown' | 'conflicts' | 'deferred') => [...new Set(norms.flatMap(norm => norm[key]))]
      const [rerouted, unknown, conflicts, deferred] = [all('rerouted'), all('unknown'), all('conflicts'), all('deferred')]
      return [
        ...(rerouted.length > 0 ? [`rerouted ${rerouted.join(', ')}`] : []),
        ...(unknown.length > 0 ? [`ignored unknown ${unknown.join(', ')}`] : []),
        ...(conflicts.length > 0 ? [`conflicting duplicates forced FAIL: ${conflicts.join(', ')}`] : []),
        ...(deferred.length > 0 ? [`deferred to later waves ${deferred.join(', ')}`] : []),
      ]
    }
    if (first.ok && first.packet !== undefined) {
      const notes = [...reviewVerdictNotes(raw), ...note(first)]
      if (notes.length > 0) await this.decide(`REVIEW_ROUTED ${runId}: ${notes.join('; ')}`)
      return first.packet
    }
    let current = first
    let packet: unknown = raw
    const seen = [first]
    const restated = new Map<string, RestatedRepairRow>()
    const ignoredFields = new Set<string>()
    const droppedKeys = new Set<string>()
    for (let ask = 1; ask <= REVIEW_REPAIR_MAX_ASKS; ask++) {
      const cause = reviewRepairCause(current)
      await this.decide(`REVIEW_SCHEMA_REPAIR ${runId}: ${ask} ask (${cause})`)
      const repairId = `${runId}-repair`
      const repair = await this.runAgent({
        role: 'opus_reviewer',
        agentRunId: repairId,
        ledgerRole: 'reviewer',
        missionId: this.missionId,
        wave,
        taskTitle: `Repair review packet, wave ${wave} (cycle ${cycle})`,
        prompt: buildReviewRepairPrompt(prompt, current),
        repoRoot: this.repoRoot,
        cwd: stagingWorktreePath(this.repoRoot),
        signal: this.controller.signal,
        onUsage: event => this.emit(event),
      })
      await this.recordLedger(repair.ledgerEntry)
      this.throwIfAborted()
      if (repair.activityStop !== undefined) throw new Stop('FAILED', activityStopReason(repairId, repair))
      if (repair.outcome === 'HARD_CAPPED') throw new Stop('BLOCKED', `HARD_CAP_BREACH: ${repairId} reached its hard cap; resume is blocked`)
      if (repair.retriesExhausted === true) throw new Stop('FAILED', retriesExhaustedReason(repairId, repair))
      if (repair.outcome === 'FAILED' && isUsageWindowText(repair.error)) throw new Stop('BLOCKED', rateLimitReason(repairId, repair.error))
      const discards = reviewRepairDiscards(packet, current, repair.packet)
      for (const row of discards.restated) if (!restated.has(row.id)) restated.set(row.id, row)
      for (const field of discards.fields) ignoredFields.add(field)
      for (const key of discards.unknown) droppedKeys.add(key.length > 40 ? `${key.slice(0, 39)}…` : key)
      packet = mergeReviewRepair(packet, current, repair.packet)
      current = normalizeReviewPacket(packet, options)
      seen.push(current)
      if (current.ok && current.packet !== undefined) {
        const notes = [
          ...(restated.size > 0 ? [`repair restated (first verdict stands): ${boundedIds([...restated.values()].map(row => `${row.id} ${row.kept} (repair said ${row.discarded}, ignored)`), 4)}`] : []),
          ...(ignoredFields.size > 0 ? [`repair fields ignored (first value stands): ${boundedIds([...ignoredFields], 6)}`] : []),
          ...(droppedKeys.size > 0 ? [`repair unknown fields dropped: ${boundedIds([...droppedKeys], 6)}`] : []),
          ...reviewVerdictNotes(raw, current.packet),
          ...note(...seen),
        ]
        await this.decide(`REVIEW_SCHEMA_REPAIR ${runId}: repaired by ${repairId}${notes.length > 0 ? ` (${notes.join('; ')})` : ''}`)
        return current.packet
      }
    }
    throw new Stop('BLOCKED', `REVIEW_INVALID: ${runId} returned no valid review packet after ${REVIEW_REPAIR_MAX_ASKS} schema repair (${reviewRepairCause(current)})`)
  }

  /** One board decision by the supervisor (bounded, one line). */
  private async decide(text: string): Promise<void> {
    await this.transact(draft => {
      draft.decisions.push({ at: this.now().toISOString(), by: 'supervisor', decision: oneLine(text, 600) })
    })
  }

  /**
   * One silent fix cycle: the reviewer's fixes grouped by file, one Sonnet fix task per file, ≤3 at a
   * time. `joint` (v0.1.16, a post-merge integration failure): one wave fixer owns every routed file,
   * so a cross-file collision is healed in one change that the whole suite can verify.
   */
  private async runFixCycle(wave: number, cycle: number, fixes: readonly ReviewFix[], options: { joint?: boolean } = {}): Promise<void> {
    await this.telemetrySafe(recorder => recorder.noteFixCycle(wave))
    await this.setWavePhase(wave, 'FIXING', 'RUNNING')
    this.emitWave(wave, 'FIXING', `wave ${wave}: fix cycle ${cycle} (${fixes.length} fix(es))`, { review_cycle: cycle })
    const board = readBoard(this.repoRoot)
    const packets = this.verifiedPackets().packets
    const owners = new Map<string, TaskPacket>()
    const editSets: string[][] = []
    for (const item of board.waves.slice(0, wave)) {
      for (const id of item.task_ids) {
        const packet = packets.find(entry => entry.task_id === id)
        if (packet?.tier !== 'sonnet') continue
        editSets.push(packet.edit_targets)
        for (const target of packet.edit_targets) if (!owners.has(target)) owners.set(target, packet)
      }
    }
    // FIX-LIVE-6: a file the engine granted a task (GATE_SCOPE_EXTENDED) is that task's to fix too.
    const extensions = scopeExtensionsOf(board, board.waves.slice(0, wave).flatMap(item => item.task_ids))
    for (const ext of extensions) {
      const packet = packets.find(entry => entry.task_id === ext.task_id)
      if (packet?.tier !== 'sonnet') continue
      for (const file of ext.files) if (!owners.has(file)) owners.set(file, packet)
      // FIX-LIVE-8: the granted files were edited together with the task's own, so their fixes share one task.
      editSets.push([...packet.edit_targets, ...ext.files])
    }
    const waveExtensions = scopeExtensionsOf(board, board.waves[wave - 1]?.task_ids ?? [])
    const byFile = new Map<string, ReviewFix[]>()
    for (const fix of fixes) {
      const parsed = normalizeRepoPath(fix.file.trim().replace(/^\.\//, ''), { allowLineRange: false, allowGlobs: false })
      if (!parsed.ok || !owners.has(parsed.filePath)) {
        throw new Stop('BLOCKED', `FIX_OUT_OF_SCOPE: the reviewer asks to change ${fix.file}, which no task of waves 1..${wave} may edit`)
      }
      byFile.set(parsed.filePath, [...(byFile.get(parsed.filePath) ?? []), fix])
    }
    const files = [...byFile.keys()].sort()
    // v0.1.16 Michelin (FPY): each owner of a fixed file ran one more fix cycle.
    for (const ownerId of new Set(files.map(file => (owners.get(file) as TaskPacket).task_id))) {
      const quality = this.qualityOf(ownerId)
      quality.fixCycles += 1
      if (options.joint === true) quality.gateFailed = true
      else quality.reviewFailed = true
    }
    // FIX-LIVE-7: files one task edited together (a source and its test) are fixed by one task, so a
    // new test is verified against its own source fix, never against the unfixed base.
    const groups: string[][] = options.joint === true ? [files] : coupledFixGroups(files, editSets)
    for (let start = 0; start < groups.length; start += FIX_BATCH_SIZE) {
      this.throwIfAborted()
      const batch = groups.slice(start, start + FIX_BATCH_SIZE)
      const ids: string[] = []
      const head = this.stagingHead()
      const created: { packet: TaskPacket; record: TaskProgressRecord }[] = []
      const policy = loadPolicy(this.policyPath).policy
      for (const [offset, group] of batch.entries()) {
        const groupOwners = group.map(item => owners.get(item) as TaskPacket)
        const owner = groupOwners[0] as TaskPacket
        const file = group.join(', ')
        const items = group.flatMap(item => byFile.get(item) ?? [])
        const verifyCmd = [...new Set(groupOwners.map(item => item.verify_cmd).filter(cmd => cmd !== ''))].join(' && ')
        // FIX-LIVE-6: a fix of a task, or of a file, the engine extended this wave keeps that extended
        // scope (its non-verify-output files join the edit targets, unless another fix of this cycle
        // owns one) and is told why it was granted. Every gate runs on the fix as usual.
        const granted = waveExtensions.filter(ext => ext.files.some(item => group.includes(item)) || groupOwners.some(item => item.task_id === ext.task_id))
        const targets = [...group, ...new Set(granted.flatMap(ext => ext.files).filter(item => !group.includes(item) && !files.includes(item) && !isVerifyOutputPath(item)))]
        const taskId = `fix-w${wave}-c${cycle}-${start + offset + 1}`
        this.fixOwners.set(taskId, [...new Set(groupOwners.map(item => item.task_id))])
        const findingIds = [...new Set(items.map(fix => fix.outcome_id))].sort(compareIds)
        const triage = this.reviewFacts.triage
        if (triage?.wave === wave && triage.cycle === cycle) await this.recordReviewFact(FIX_DISPOSITION_KIND, { wave, cycle, task_id: taskId, findings: findingIds })
        const contract = truncateDeterministic(
          [
            options.joint === true
              ? `Make the merged wave ${wave} hold again: apply the post-merge gate's required fixes across ${file} (cycle ${cycle}) in one coherent change. Change nothing else.`
              : `Apply the reviewer's required fixes to ${file} (wave ${wave}, review cycle ${cycle}). Change nothing else.${group.length > 1 ? ' One task edited these files together, so their fixes land in this one change: a test you add must pass with your own source fix.' : ''}`,
            ...granted.map(ext => `ENGINE-GRANTED SCOPE: ${ext.task_id} was granted ${scopeFilesText(ext.files)} when its inherited check ${ext.check} (deferred by ${ext.from}) failed; their current content is what makes that check pass, and every gate runs again on your change. A finding that asks to revert them is wrong if the revert fails that check: mark it DISPUTED citing the file. If you change them, simplify a redundant guard (behaviour-preserving) and/or strengthen the model; never lower a tier, weaken the model or edit tests to pass.`),
            `FINDINGS: ${findingIds.join(', ')}. Your final JSON must add "dispositions":[{"finding_id":"<id>","action":"FIXED|DISPUTED","ref":"<path>:<line> or <PR-id>","summary":"<=100 chars, one line"}], one per finding. DISPUTED only with a ref that shows the finding is wrong; the supervisor checks every ref.`,
            ...items.map(fix => `- [${fix.outcome_id}]${group.length > 1 ? ` ${fix.file}` : ''}${fix.line === undefined ? '' : ` line ${fix.line}`}: ${fix.issue} -> ${fix.required_fix}`),
          ].join('\n'),
          CONTRACT_MAX_CHARS,
        )
        // v0.1.17 live run 2: a monolith target is fixed through windows (owner slices, wave hunks, finding lines).
        const findingLines = new Map(group.map(item => [item, (byFile.get(item) ?? []).flatMap(fix => (fix.line === undefined ? [] : [fix.line]))]))
        const { slices, unanchored } = fixSlicesOf(this.repoRoot, head, targets, groupOwners, path => findingLines.get(path) ?? [])
        // #68: an owner's slices that could not be carried to the head are left out of the fix's windows, loudly.
        for (const failure of unanchored) await this.recordReanchorFailure(failure, 'review_fix', wave)
        const manifest = { tier: 'sonnet', read_only_refs: [], edit_targets: targets, contract, verify_cmd: verifyCmd, ...(slices === undefined ? {} : { edit_slices: slices }) }
        // #131: an outage here is re-runnable: --rerun-failed keeps the merged tasks and resumes the review.
        const measured = await this.measure(manifest, head, undefined, true).catch((error: unknown) => {
          if (error instanceof Stop && failureCodeOf(error.reason) === 'UNKNOWN_RETRY') {
            throw new Stop('FAILED', `UNKNOWN_RETRY: the fix task for ${file}: count_tokens did not answer; the merged wave tasks are kept: re-run with --rerun-failed once count_tokens answers to resume the review`, error.taskId)
          }
          throw error
        })
        await recordZeroTokenStep(this.repoRoot, { now: this.now() })
        if (measured.verdict !== 'ADMIT' || !('receipt_hash' in measured)) {
          throw new Stop('BLOCKED', `FIX_OVERSIZED: the fix task for ${file} measures ${measured.measured_initial} tokens, over the ${measured.max_initial_allowed} limit`)
        }
        const workerId = workerIdOf(wave, taskId)
        const ocs = [...new Set(items.map(fix => fix.outcome_id).filter(id => /^OC-/.test(id)))].sort()
        const title = cleanTitle(`Fix ${file} after wave ${wave} ${options.joint === true ? 'merge' : 'review'}`)
        const packet: TaskPacket = {
          task_id: taskId,
          title,
          worker_id: workerId,
          tier: 'sonnet',
          worktree: `.swarm/wt/${workerId}`,
          read_only_refs: [],
          edit_targets: targets,
          depends_on: [],
          satisfies_outcomes: ocs,
          produces_proofs: [],
          contract: measured.manifest.contract,
          verify_cmd: measured.manifest.verify_cmd,
          receipt_hash: (measured as { receipt_hash: string }).receipt_hash,
          ...(slices === undefined ? {} : { edit_slices: slices }),
          // A fix proves itself the way its owner did, at the same seam.
          ...(owner.task_mode === undefined ? {} : { task_mode: owner.task_mode }),
          ...(owner.test_seam === undefined ? {} : { test_seam: owner.test_seam }),
        }
        const record: TaskProgressRecord = {
          task_id: taskId,
          title,
          wave,
          worker_id: workerId,
          tier: 'sonnet',
          depends_on: [],
          satisfies_outcomes: ocs,
          produces_proofs: [],
          measured_initial_tokens: measured.measured_initial,
          status: 'QUEUED',
          current_action: '',
          turn: 0,
          max_turns: policy.sonnet.maxTurns,
          step_context_tokens: 0,
          peak_step_context_tokens: 0,
        }
        created.push({ packet, record })
        ids.push(taskId)
      }
      await this.transact(
        (draft, list) => {
          for (const { packet, record } of created) {
            draft.tasks[packet.task_id] = record
            draft.waves[wave - 1]?.task_ids.push(packet.task_id)
            list.push(packet)
          }
        },
        { packets: true },
      )
      await this.setWavePhase(wave, 'FIXING', 'RUNNING')
      await this.runAndMerge(wave, ids, 'fix_worker')
    }
  }

  // -------------------------------------------------------------------------------------------
  // Final gate

  private anchorProgress(board: BoardState): AnchorProgress {
    const anchor = board.outcome_anchor
    const passed = (id: string): boolean => this.matrixEntry(id)?.status === 'PASS'
    return {
      oc: { done: anchor.must_be_true.filter(item => passed(item.id)).length, total: anchor.must_be_true.length },
      inv: { done: anchor.must_not_break.filter(item => passed(item.id)).length, total: anchor.must_not_break.length },
      pr: { done: anchor.proof_contract.filter(item => passed(item.id)).length, total: anchor.proof_contract.length },
    }
  }

  private async finish(): Promise<void> {
    await this.verifyFinalProofs()
    this.coverageGate()
    this.verifyLedgerFinalGate()
    this.seamDeferralFinalGate()
    const board = readBoard(this.repoRoot)
    const manual = board.outcome_anchor.proof_contract.filter(proof => proof.type === 'manual_check')
    if (manual.length > 0) {
      const question = oneLine(
        `All ${plural(board.total_waves, 'wave')} merged into ${board.staging_branch}. Manual checks are due before it merges: ${manual.map(proof => `${proof.id} (${proof.cmd}): expect ${proof.expected}`).join('; ')}. Confirm each passes, then merge the staging branch.`,
        2_000,
      )
      await this.transact(draft => {
        draft.status = 'NEEDS_USER'
        draft.escalation = { at: this.now().toISOString(), reason: 'MANUAL_CHECKS', question }
        draft.anchor_progress = this.anchorProgress(draft)
      })
      await this.recordMissionOutcome('NEEDS_USER', 'MANUAL_CHECKS')
      this.writeReport()
      // The wake-up's Proofs line (and NOTHING WAS VERIFIED for a "no verification" brief) rides
      // on this NEEDS_USER exactly as on DONE: manual checks are the usual end of an opted-out run.
      const proofSummary = this.proofSummary()
      const staging = this.stagingFacts(board)
      this.emit({ type: 'NEEDS_USER', question, ...(proofSummary === undefined ? {} : { proof_summary: proofSummary }), ...(staging === undefined ? {} : { staging }), anchor_progress: this.anchorProgress(board) })
      return
    }
    const mergeCmd = board.mission.merge_cmd
    if (mergeCmd !== undefined && mergeCmd.trim() !== '') {
      const run = await runDeterministicCommand({
        cmd: mergeCmd,
        cwd: this.repoRoot,
        logPath: join(this.repoRoot, '.swarm', 'logs', 'merge-cmd.log'),
        signal: this.controller.signal,
        onZeroTokenStep: () => recordZeroTokenStep(this.repoRoot, { now: this.now() }).then(() => undefined),
      })
      this.throwIfAborted()
      if (run.exitCode !== 0) throw new Stop('BLOCKED', `MERGE_CMD_FAILED: \`${mergeCmd}\` exited ${run.exitCode} (log .swarm/logs/merge-cmd.log)`)
    }
    const done = await this.transact(draft => {
      draft.status = 'DONE'
      draft.anchor_progress = this.anchorProgress(draft)
    })
    this.saveLedger()
    await this.recordMissionOutcome('DONE', null)
    this.writeReport()
    const proofSummary = this.proofSummary()
    const staging = this.stagingFacts(done)
    const anchor = done.outcome_anchor
    const ids = requiredAnchorIds(anchor)
    const matrixLines = ids.map(id => {
      const entry = this.matrixEntry(id)
      const status: MatrixStatus = entry?.status ?? 'UNPROVEN'
      return `- ${id}: ${status}${entry === undefined ? '' : ` - ${oneLine(entry.evidence, 160)}`}`
    })
    const ui = { ...initialUiState(false), missionId: this.missionId, phase: 'DONE' as const, agentLedger: done.agent_ledger, deterministicSteps: done.deterministic_zero_token_steps }
    // v0.1.16 Michelin: hard-to-reverse tasks are named in the wake-up, for a deliberate merge.
    const oneWay = this.verifiedPackets()
      .packets.filter(packet => isOneWayDoor(packet))
      .map(packet => `${ONE_WAY_DOOR_CALLOUT} ${packet.task_id}: ${oneLine(packet.spec_card?.why ?? packet.title, 140)}`)
    const summary = [
      `Mission ${this.missionId} is done: ${plural(done.total_waves, 'wave')} merged into ${done.staging_branch}${mergeCmd === undefined ? '' : ' and merge_cmd passed'}.`,
      ...(oneWay.length === 0 ? [] : ['', ...oneWay.slice(0, 12)]),
      '',
      '## Outcome matrix',
      ...matrixLines,
      '',
      formatTokenLedgerReport(ui),
    ].join('\n')
    this.emit({
      type: 'DONE',
      staging_branch: done.staging_branch,
      commits: done.completed_commits,
      summary,
      outcomes_proven: anchor.must_be_true.filter(item => this.matrixEntry(item.id)?.status === 'PASS').length,
      outcomes_total: Math.max(1, anchor.must_be_true.length),
      ...(proofSummary === undefined ? {} : { proof_summary: proofSummary }),
      ...(staging === undefined ? {} : { staging }),
      ...(done.anchor_progress === undefined ? {} : { anchor_progress: done.anchor_progress }),
    })
  }
}

// ---------------------------------------------------------------------------------------------
// Helpers

/** `1 wave`, `2 waves`: never `wave(s)`. */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

const RESET_ADVICE_CODES = /^(MANIFEST_RECEIPT_MISMATCH|RECEIPT_SPEC_CARD_TAMPERED|RECEIPT_EDIT_SLICES_TAMPERED|INVALID_RECEIPT|INVALID_RECEIPT_SIGNATURE|MISSING_RECEIPT)$/

/** The one-line BLOCKED reason when the spawn gate refuses; a receipt/tamper refusal says how to recover. */
export function spawnRefusedText(code: string, message: string): string {
  const text = `SPAWN_REFUSED: ${code}: ${oneLine(message, 300)}`
  return RESET_ADVICE_CODES.test(code) && !text.includes('/swarm-reset') ? `${text}; run /swarm-reset and re-plan` : text
}

const STAGED_SUBJECT = /^cswarm\([^)]*\): (?:merge )?([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s|$)/

/**
 * What `swarm/<mission_id>` holds against the run's base (FEAT-12): its head, the first-parent
 * commits past base_commit (one merge per task), the task ids those merges name, and whether the
 * base branch still points at base_commit. Read-only `git`; nothing is fetched or written.
 */
export function stagingFactsOf(repoRoot: string, board: Pick<BoardState, 'staging_branch' | 'base_branch' | 'base_commit'>): StagingFacts {
  const resolve = (ref: string): string => {
    const out = git(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    return out.status === 0 ? out.stdout.toString('utf8').trim() : ''
  }
  const base = resolve(board.base_commit) || board.base_commit
  const head = resolve(`refs/heads/${board.staging_branch}`)
  const facts: StagingFacts = { branch: board.staging_branch, base_branch: board.base_branch, base_commit: base, head_commit: head === '' ? null : head, commits_ahead: 0, staged: [], base_untouched: resolve(`refs/heads/${board.base_branch}`) === base }
  if (head === '') return facts
  const log = git(repoRoot, ['log', '--first-parent', '--format=%s', `${base}..${head}`])
  if (log.status !== 0) throw new CswarmError('GIT_FAILED', `git log ${base}..${board.staging_branch} failed: ${log.stderr}`)
  const subjects = log.stdout.toString('utf8').split('\n').filter(line => line.trim() !== '').reverse()
  const staged: string[] = []
  for (const subject of subjects) {
    const id = STAGED_SUBJECT.exec(subject)?.[1]
    if (id !== undefined && !staged.includes(id) && staged.length < STAGING_STAGED_MAX) staged.push(id)
  }
  return { ...facts, commits_ahead: subjects.length, staged }
}

function readTextOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * v0.1.16 (100x): `verify/ledger.tsv` merges with `merge=union`, so two workers that both synced one
 * row leave two lines with one property_id (the parser refuses a duplicate). When the copies agree on
 * what the row checks (kind, covered_files, model_export), they collapse into one (red_proven if
 * either proved it; a test row stays pass only if both passed); the integration gate's `verify run`
 * then re-syncs it on the merged bytes. Copies that disagree, or any other malformed line, are left
 * as they are: the parser reports them and the fixer gets the ledger.
 */
export function reconcileMergedVerifyLedger(text: string): string {
  const lines = text.split(/\r?\n/)
  const header = lines.findIndex(line => line.trim() !== '' && !line.startsWith('#'))
  if (header === -1 || lines[header] !== VERIFY_LEDGER_HEADER) return text
  const groups = new Map<string, VerifyRow[]>()
  for (const line of lines.slice(header + 1)) {
    if (line.trim() === '' || line.startsWith('#')) continue
    const parsed = parseVerifyLedger(`${VERIFY_LEDGER_HEADER}\n${line}\n`)
    const row = parsed.rows[0]
    if (parsed.errors.length > 0 || row === undefined) return text
    groups.set(row.property_id, [...(groups.get(row.property_id) ?? []), row])
  }
  if ([...groups.values()].every(group => group.length === 1)) return text
  const definition = (row: VerifyRow): string => canonicalJson({ kind: row.kind, covered_files: [...new Set(row.covered_files)].sort(), model_export: row.model_export })
  const rows: VerifyRow[] = []
  for (const group of groups.values()) {
    const first = group[0] as VerifyRow
    if (group.length === 1) {
      rows.push(first)
      continue
    }
    if (new Set(group.map(definition)).size > 1) return text
    const waived = group.every(row => row.status === first.status && row.tier === first.tier) && first.status.startsWith('waived:')
    const passed = group.every(row => row.status === 'pass')
    rows.push(
      waived
        ? first
        : { ...first, red_proven: group.some(row => row.red_proven), ...(first.kind === 'test' && !passed ? { status: 'never_run', tier: 'unverified' as const, files_sha256: '-' } : {}) },
    )
  }
  return serializeVerifyLedger(rows)
}

/** v0.1.16 (100x): a `-gatefix` run is a self-healed attempt. */
const isGatefixRun = (runId: string): boolean => runId.endsWith('-gatefix')

/** v0.1.16 (100x): one gate pass's proof facts: red on base, and the mutants it killed / tested of the mutable sites. */
/** P0-3: a file's bytes, or null when it does not exist. */
/** P0-3: a file's text at `base`, or null when absent there. */
function baseText(worktree: string, base: string, path: string): string | null {
  const out = git(worktree, ['show', `${base}:${path}`])
  return out.status === 0 ? out.stdout.toString('utf8') : null
}

function readFileOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

/** `perFile`: P0-3, each changed file's own sampled mutant tally (one gate pass). */
type GateFacts = { red: boolean; killed: number; tested: number; sites: number; timedOut: number; perFile: Record<string, OneWayMutants> }

/** v0.1.16 Michelin: one task's FPY inputs, gathered as the run goes. */
/** FIX-LIVE-4b: an inherited seam check (`model:<id>` / `one-way:<file>`) that failed at its consumer: the task that deferred it and its verify rows. */
type InheritedFailure = { check: string; from: string; rows: readonly VerifyRow[] }

/** FIX-LIVE-6: the GATE_SCOPE_EXTENDED board decision; scopeExtensionsOf reads it back. */
export function scopeExtendedDecision(ext: ScopeExtension): string {
  return `GATE_SCOPE_EXTENDED ${ext.task_id}: ${ext.check} (inherited from ${ext.from}) failed; the repair may also edit ${ext.files.join(', ')} (no unmerged task owns them); every gate runs again`
}
const SCOPE_EXTENDED_RE = /^GATE_SCOPE_EXTENDED (\S+): (\S+) \(inherited from (\S+)\) failed; the repair may also edit (.+) \(no unmerged task owns them\); every gate runs again$/

/** FIX-LIVE-6: the scope extensions the engine granted `taskIds`, from the board's GATE_SCOPE_EXTENDED decisions (the latest per task). */
export function scopeExtensionsOf(board: Pick<BoardState, 'decisions'>, taskIds: readonly string[]): ScopeExtension[] {
  const ids = new Set(taskIds)
  const found = new Map<string, ScopeExtension>()
  for (const item of board.decisions) {
    const match = SCOPE_EXTENDED_RE.exec(item.decision)
    if (match === null || !ids.has(match[1] as string)) continue
    found.set(match[1] as string, { task_id: match[1] as string, check: match[2] as string, from: match[3] as string, files: (match[4] as string).split(', ') })
  }
  return [...found.values()].sort((a, b) => compareIds(a.task_id, b.task_id))
}

type QualityFacts = { gatefix: boolean; gateFailed: boolean; reviewFailed: boolean; fixCycles: number; lintCaughtInLoop: boolean; missingSpecEscalation: boolean; reworkTokens: number; totalTokens: number; fixOutsideTargets?: boolean; brokenToolchainOffMission?: boolean }

/** Billed tokens of one ledger row: fresh input + cache read + cache creation + output. */
function billedOf(entry: Pick<AgentTokenLedgerEntry, 'fresh_input_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens' | 'output_tokens'>): number {
  return entry.fresh_input_tokens + entry.cache_read_input_tokens + entry.cache_creation_input_tokens + entry.output_tokens
}

type GateProbe = { verifyExit: number | null; verifyLog?: string; /** Wall-clock ms of the gate's own verify run (null: none ran). */ verifyDurationMs?: number | null }

type ReceiptPrediction = {
  measured_initial: number
  dynamic_reserve: number
  max_initial_allowed: number
  measurement_mode: 'exact_count_tokens' | 'pessimistic_fallback'
  git_head: string
  policy_hash: string
  /** Bytes of the admitted files and slices (breakdown pieces other than framing). */
  slice_bytes?: number
}

/** The prediction fields of a stored ADMIT receipt, or undefined when it cannot be read. */
/** The commit a stored receipt was measured at (its ranged refs name lines of this commit). */
function receiptHeadOf(repoRoot: string, receiptHash: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(receiptPath(repoRoot, receiptHash), 'utf8')) as { git_head?: unknown }
    return typeof raw.git_head === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(raw.git_head) ? raw.git_head : undefined
  } catch {
    return undefined
  }
}

function readReceiptPrediction(repoRoot: string, receiptHash: string): ReceiptPrediction | undefined {
  try {
    const raw = JSON.parse(readFileSync(receiptPath(repoRoot, receiptHash), 'utf8')) as Record<string, unknown>
    const num = (key: string): number | undefined => (typeof raw[key] === 'number' && Number.isSafeInteger(raw[key]) ? (raw[key] as number) : undefined)
    const mode = raw.measurement_mode
    const measured = num('measured_initial')
    const reserve = num('dynamic_reserve')
    const max = num('max_initial_allowed')
    if (measured === undefined || reserve === undefined || max === undefined || measured > max) return undefined
    if (mode !== 'exact_count_tokens' && mode !== 'pessimistic_fallback') return undefined
    if (typeof raw.git_head !== 'string' || typeof raw.policy_hash !== 'string') return undefined
    const pieces = Array.isArray(raw.largest_first_breakdown) ? (raw.largest_first_breakdown as unknown[]) : undefined
    const sliceBytes = pieces?.reduce<number>((sum, piece) => {
      const p = piece as { kind?: unknown; bytes?: unknown }
      return p.kind === 'framing' || typeof p.bytes !== 'number' || !Number.isSafeInteger(p.bytes) ? sum : sum + p.bytes
    }, 0)
    return {
      measured_initial: measured,
      dynamic_reserve: reserve,
      max_initial_allowed: max,
      measurement_mode: mode,
      git_head: raw.git_head,
      policy_hash: raw.policy_hash,
      ...(sliceBytes === undefined ? {} : { slice_bytes: sliceBytes }),
    }
  } catch {
    return undefined
  }
}

/**
 * FIX-LIVE-7: the fix-task groups of a failed review. Two fixed files share a group when one task
 * (`editSets`, the edit targets of waves 1..N) edited both, transitively; a task's files that the
 * review did not touch never join. Each group and the group order follow `files` (sorted), so
 * fixes on unrelated files stay one parallel task per file, as before.
 */
export function coupledFixGroups(files: readonly string[], editSets: readonly (readonly string[])[]): string[][] {
  const root = new Map<string, string>(files.map(file => [file, file]))
  const find = (file: string): string => {
    let at = file
    while (root.get(at) !== at) at = root.get(at) as string
    return at
  }
  for (const set of editSets) {
    const touched = set.filter(file => root.has(file))
    for (const file of touched.slice(1)) {
      const [a, b] = [find(touched[0] as string), find(file)]
      if (a !== b) root.set(files.indexOf(a) < files.indexOf(b) ? b : a, files.indexOf(a) < files.indexOf(b) ? a : b)
    }
  }
  const groups = new Map<string, string[]>()
  for (const file of files) groups.set(find(file), [...(groups.get(find(file)) ?? []), file])
  return [...groups.values()]
}

/** E10.9 (#32): the engine's red-on-base run: the verify default cap and the mission's quarantine of flaky base tests. */
export function engineRedCheckOptions(input: Omit<Parameters<typeof runRedOnBaseCheck>[0], 'verifyTimeoutMs' | 'quarantined'> & { quarantine: ReadonlySet<string> }): Parameters<typeof runRedOnBaseCheck>[0] {
  const { quarantine, ...run } = input
  return { ...run, verifyTimeoutMs: DEFAULT_TIMEOUT_MS, quarantined: quarantine }
}

/** The engine's stop for a red-on-base result that proves nothing (passed on base, inconclusive); undefined for a RED. */
export function engineRedCheckFailure(
  red: RedCheckResult,
  ctx: { verifyCmd: string; onBase: string; tests: readonly string[]; logRel: string; fixedTaskIds?: readonly string[] },
): { code: 'BUGFIX_TEST_PASSED_ON_BASE' | 'BUGFIX_RED_CHECK_INCONCLUSIVE'; detail: string } | undefined {
  const { verifyCmd, onBase, tests, logRel, fixedTaskIds } = ctx
  if (red.verdict === 'PASSED_ON_BASE') {
    const hint = fixedTaskIds === undefined ? '' : `; a task that only updates existing tests for ${fixedTaskIds.join(', ')}'s new behaviour is task_mode refactor`
    return { code: 'BUGFIX_TEST_PASSED_ON_BASE', detail: `\`${verifyCmd}\` exited 0 on ${onBase} with only ${tests.join(', ')} overlaid, so the test does not catch the bug: add the new tests your contract asks for, which must fail without the fix (re-seeding existing tests does not)${hint} (log ${logRel})` }
  }
  if (red.verdict !== 'INCONCLUSIVE') return undefined
  if (fixedTaskIds !== undefined && red.controlExitCode !== undefined && red.controlExitCode !== 0) {
    return { code: 'BUGFIX_RED_CHECK_INCONCLUSIVE', detail: `\`${verifyCmd}\` exited ${red.controlExitCode} on ${onBase} before ${tests.join(', ')} were overlaid, so a red would not be this task's tests': a test-only task's verify_cmd runs only test files that exist before ${fixedTaskIds.join(', ')} (log ${logRel})` }
  }
  if (red.quarantinedRed !== undefined) {
    return { code: 'BUGFIX_RED_CHECK_INCONCLUSIVE', detail: `\`${verifyCmd}\` failed on ${onBase} only on ${red.quarantinedRed.join(', ')}, which the verify probe found flaky on the clean base (quarantined), so the red is not ${tests.join(', ')}'s; narrow verify_cmd to the task's own tests (log ${logRel})` }
  }
  const why = red.timedOut ? `timed out after ${Math.round(red.durationMs)} ms` : `exited ${red.exitCode} (the command could not run)`
  return { code: 'BUGFIX_RED_CHECK_INCONCLUSIVE', detail: `\`${verifyCmd}\` ${why} on ${onBase} with only ${tests.join(', ')} overlaid, so it proves nothing about the fix; make the test fail fast on the bug (log ${logRel})` }
}

/** The stop code of a worker's report_blocker that halts the wave. */
/**
 * v0.1.16: a verify_cmd is the planner's own invention when the mission names verify commands and
 * it is not made of them (each `&&` step one of mission.verify). A mission with none has nothing
 * to reuse, so nothing is off-mission there.
 */
export function isOffMissionVerify(verifyCmd: string, missionCmds: readonly string[]): boolean {
  const known = new Set(missionCmds.map(cmd => cmd.trim()).filter(cmd => cmd !== ''))
  if (known.size === 0) return false
  const steps = verifyCmd.split('&&').map(step => step.trim()).filter(step => step !== '')
  return steps.length === 0 || !steps.every(step => known.has(step))
}

export function workerBlockerCode(kind: Exclude<WorkerBlockerKind, 'missing_slice'>): string {
  return `WORKER_BLOCKER_${kind.toUpperCase()}`
}

/**
 * v0.1.17 live run 2: the edit_slices of a review fix, at `head`, for each target over
 * MONOLITH_SLICE_TOKENS: each owner's slices carried from its receipt's commit, the lines the wave
 * changed since then and the reviewer's finding lines. `slices` undefined: no monolith target (or nothing to anchor).
 * #68: an owner whose slices cannot be carried to `head` adds none (they name lines of another commit)
 * and is listed in `unanchored`.
 */
export function fixSlicesOf(repoRoot: string, head: string, targets: readonly string[], owners: readonly TaskPacket[], findingLinesOf: (path: string) => readonly number[]): { slices: EditSlices | undefined; unanchored: ReanchorFailure[] } {
  const out: EditSlices = {}
  const unanchored: ReanchorFailure[] = []
  for (const path of targets) {
    const shown = git(repoRoot, ['show', `${head}:${path}`])
    if (shown.status !== 0 || estimateTokensOfBytes(shown.stdout.length) <= MONOLITH_SLICE_TOKENS) continue
    const text = shown.stdout.toString('utf8')
    const ownerSlices: EditSlice[] = []
    const changed: Hunk[] = []
    for (const owner of owners) {
      const from = receiptHeadOf(repoRoot, owner.receipt_hash)
      if (from === undefined) continue
      const own = owner.edit_slices?.[path]
      if (own !== undefined && from === head) ownerSlices.push(...own)
      else if (own !== undefined) {
        const moved = reanchorSlicesAcross(repoRoot, from, head, { [path]: own })
        if (moved.failed === undefined) ownerSlices.push(...(moved.slices[path] ?? []))
        else unanchored.push({ task_id: owner.task_id, from, to: head, reason: `edit_slices ${path}: ${moved.failed}` })
      }
      const diff = git(repoRoot, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', from, head, '--', path])
      if (diff.status === 0) changed.push(...(hunksByPath(diff.stdout.toString('utf8')).get(path) ?? []))
    }
    const slices = fixEditSlices({ totalLines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), ownerSlices, changed, findingLines: findingLinesOf(path) })
    if (slices !== undefined) out[path] = slices
  }
  return { slices: Object.keys(out).length === 0 ? undefined : out, unanchored }
}

function manifestOf(packet: TaskPacket): Record<string, unknown> {
  // v0.1.16 Michelin: the card is part of the measured bytes, so a refreshed receipt still matches it.
  // v0.1.17: and the admitted monolith windows, so a refreshed receipt charges (and binds) the same slices.
  return { tier: packet.tier, read_only_refs: packet.read_only_refs, edit_targets: packet.edit_targets, contract: packet.contract, verify_cmd: packet.verify_cmd, ...(packet.spec_card === undefined ? {} : { spec_card: packet.spec_card }), ...(packet.edit_slices === undefined ? {} : { edit_slices: packet.edit_slices }) }
}

/** v0.1.16 Michelin: a one-way door's micro-mutation floor (still bounded by STRATIFIED_BUDGET_MS). */
export const ONE_WAY_DOOR_MUTANT_FLOOR = 12
/** v0.1.16 Michelin: the bounded re-plan after post-wave seam drift (`orch-w<N+1>-replan`). */
export const SEAM_REPLAN_MAX_TURNS = 3

/**
 * E10.6 (#29): whether a task's proof gates will read a verify baseline, so calibrating its verify_cmd
 * is worth its runs: the red-on-base check of a bugfix (its timeout) unless regression_test is waived,
 * or the micro-mutator (its cap) of a feature, bugfix or one-way-door logic task with a test-runner
 * verify_cmd, unless mutation is waived or the engine fixes the cap.
 */
export function gateUsesVerifyBaseline(input: { packet: Pick<TaskPacket, 'verify_cmd' | 'edit_targets' | 'spec_card'>; mode: TaskMode; constraints: readonly string[]; fixedMutantCap: number | undefined }): boolean {
  const { packet, mode, constraints } = input
  if (mode === 'bugfix' && !constraintsWaiveGate(constraints, 'regression_test')) return true
  if (input.fixedMutantCap !== undefined || constraintsWaiveGate(constraints, 'mutation') || !isTestRunnerCommand(packet.verify_cmd)) return false
  const oneWayLogic = isOneWayDoor(packet) && packet.edit_targets.some(path => classifyOneWayPath(path) === 'js')
  return mode === 'feature' || mode === 'bugfix' || oneWayLogic
}

/**
 * The micro-mutation cap: the adaptive cap, raised to ONE_WAY_DOOR_MUTANT_FLOOR for a one-way door
 * whose suite is fast enough to mutate at all. A too-slow suite stays 0 (the slow_verify_suite
 * waiver), which oneWayWaiverGate refuses unless a passing block / seam verify model covers the task.
 */
export function mutantCapFor(task: Pick<TaskPacket, 'spec_card'>, baselineMs: number, provesDependencyFix = false): number {
  const cap = adaptiveMutantCap(baselineMs)
  // v0.1.17 live run 23: a test-only task proving an earlier task's fix gets the slow-suite floor too.
  if (provesDependencyFix && cap === 0) return baselineMs <= ONE_WAY_DOOR_SLOW_VERIFY_MAX_MS ? ONE_WAY_DOOR_SLOW_MUTANTS : 0
  if (!isOneWayDoor(task)) return cap
  if (cap > 0) return Math.max(ONE_WAY_DOOR_MUTANT_FLOOR, cap)
  // v0.1.17 live #4151 (user choice "real mutants"): a one-way door on a slow suite is still mutated.
  return baselineMs <= ONE_WAY_DOOR_SLOW_VERIFY_MAX_MS ? ONE_WAY_DOOR_SLOW_MUTANTS : 0
}

/**
 * v0.1.17: a one-way door (or a test-only task proving an earlier fix) whose verify takes up to this
 * long is mutated even though it is a slow suite. Live #4150: ProbeSiteHealthJobTest alone takes 82-85 s,
 * so its 3 mutants cost about 4-5 minutes; a slower suite is still waived slow_verify_suite.
 */
export const ONE_WAY_DOOR_SLOW_VERIFY_MAX_MS = 120_000
/** v0.1.17: the mutants such a door gets (one per changed file first, by stratified selection). */
export const ONE_WAY_DOOR_SLOW_MUTANTS = 3

/**
 * v0.1.17 live run 23 (#4151 T3 verify 13.1 s): the default mutant timeout (at most 8 s) would time
 * out every mutant of a slow one-way door, proving nothing. Such a door gets a timeout of twice its
 * baseline plus 5 s, and a budget of that for each of its mutants. A fast suite keeps the defaults.
 *
 * E10.6 (#29): whether the slow floor applies is the cap (calibrated) baseline's call. A gate whose own
 * run (`timeoutBaselineMs`) was slower than that baseline, far enough that the default timeout's 8 s
 * cap would bite, gets the same sizing from that run for each of its `cap` mutants: an idle-sized cap
 * on a loaded machine must not time out every mutant and prove nothing. That sized budget never exceeds
 * MUTATION_SIZED_WALL_MS: the cap is lowered to the mutants that fit (`maxMutants`), each keeping its
 * full timeout (never shorter than the run seen); none fitting is `maxMutants: 0` (slow_verify_suite).
 */
export const MUTATION_SIZED_WALL_MS = 10 * 60_000

export function mutationTimingFor(task: Pick<TaskPacket, 'spec_card'>, baselineMs: number, provesDependencyFix = false, timeoutBaselineMs = baselineMs, cap = mutantCapFor(task, baselineMs, provesDependencyFix)): { mutantTimeoutMs?: number; budgetMs?: number; maxMutants?: number } {
  const sizedFrom = (ms: number) => Math.ceil(ms * 2) + 5_000
  if (adaptiveMutantCap(baselineMs) === 0) {
    if (mutantCapFor(task, baselineMs, provesDependencyFix) === 0) return {}
    const mutantTimeoutMs = sizedFrom(Math.max(baselineMs, timeoutBaselineMs))
    return { mutantTimeoutMs, budgetMs: ONE_WAY_DOOR_SLOW_MUTANTS * mutantTimeoutMs }
  }
  if (cap === 0 || timeoutBaselineMs <= baselineMs || timeoutBaselineMs * 3 + 1_000 <= MUTANT_TIMEOUT_MAX_MS) return {}
  const mutantTimeoutMs = sizedFrom(timeoutBaselineMs)
  const fits = Math.min(cap, Math.floor(MUTATION_SIZED_WALL_MS / mutantTimeoutMs))
  return { mutantTimeoutMs, budgetMs: fits * mutantTimeoutMs, ...(fits < cap ? { maxMutants: fits } : {}) }
}

function relative(root: string, path: string): string {
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
}

/**
 * The lessons a failed review teaches, at most REVIEW_LESSONS_MAX: each spec id (OC-*, INV-*, PR-*)
 * that is required and not PASS when spec_verdict is not PASS, then each standards finding
 * (STD-<n>) when standards_verdict is FAIL. Every rule is a closed template: the reviewer's own
 * words only choose which standards sentence applies, and are never copied into it.
 */
export function reviewLessons(packet: ReviewPacket, requiredIds: readonly string[], waveTargets: readonly string[], missionId: string): LessonInput[] {
  const out: LessonInput[] = []
  const targetsOf = (ref: string): string[] => {
    const file = packet.fixes.find(fix => fix.outcome_id === ref)?.file
    return file === undefined ? [...waveTargets] : [file]
  }
  if (packet.spec_verdict !== 'PASS') {
    const entries = [...packet.outcome_matrix, ...packet.invariant_matrix, ...packet.proof_matrix]
    for (const id of requiredIds) {
      const entry = entries.find(item => item.id === id)
      if (entry !== undefined && entry.status === 'PASS') continue
      out.push(specReviewLesson({ id, edit_targets: targetsOf(id), mission_id: missionId }))
    }
  }
  if (packet.standards_verdict === 'FAIL') {
    for (const [index, finding] of (packet.standards_findings ?? []).entries()) {
      out.push(standardsReviewLesson({ finding, edit_targets: targetsOf(`STD-${index + 1}`), mission_id: missionId }))
    }
  }
  return out.slice(0, REVIEW_LESSONS_MAX)
}

/**
 * v0.1.16 (W1-C r3 F1): the task a review lesson is about, so mine-lints counts two tasks of one
 * mission as two sightings: the one wave task whose edit_targets hold every file the lesson names.
 * Undefined (the lesson stays `mission/`) when the files span tasks or match none.
 */
export function reviewLessonTaskId(targets: readonly string[], wavePackets: readonly Pick<TaskPacket, 'task_id' | 'edit_targets'>[]): string | undefined {
  if (targets.length === 0) return undefined
  const owners = wavePackets.filter(packet => targets.every(target => packet.edit_targets.includes(target)))
  return owners.length === 1 ? owners[0]?.task_id : undefined
}

/** What the mission anchor and the mission's constraints say (anchorPermitsPlaceholders, the base replay); the Plan Preview reads the same. */
function anchorTexts(board: BoardState): string[] {
  return missionAnchorTexts(board.outcome_anchor, board.mission.constraints)
}

/** #260: the engine journals no GATE_RESULT: its record stays the board, lessons and proof ledger (the executor's journal is the kernel log). */
const UNJOURNALED: GateJournal = { record: () => undefined }

/**
 * #260: runs cheap gate modules (supervisor/gates/) through the pipeline, in order, to the first
 * Fail: that Fail (undefined: every gate passed, waived or did not apply). Two engine paths are kept
 * as they were: the Fail is the gate's own, unbounded (a Stop reason names the whole command, never
 * the retry ladder's cut digest), and an error a gate throws is rethrown, never read as a verdict.
 */
async function runCheapGates<F>(taskId: string, gates: readonly Gate<GateTask, F>[], facts: F): Promise<Fail | undefined> {
  const fails = new Map<string, Fail>()
  let thrown: { error: unknown } | undefined
  const kept = gates.map(
    (gate): Gate<GateTask, F> => ({
      id: gate.id,
      applies: (task, given) => {
        try {
          return gate.applies(task, given)
        } catch (error) {
          thrown ??= { error }
          throw error
        }
      },
      run: async ctx => {
        try {
          const result = await gate.run(ctx)
          if (result.outcome === 'fail') fails.set(gate.id, result)
          return result
        } catch (error) {
          thrown ??= { error }
          throw error
        }
      },
    }),
  )
  const result = await runGates(kept, { task: { task_id: taskId }, facts, journal: UNJOURNALED, keyPrefix: `task:${taskId}` })
  if (thrown !== undefined) throw thrown.error
  if (result.ok) return undefined
  const fail = fails.get(result.failed)
  // A malformed gate result fails the pipeline (GATE_INVALID_RESULT): an engine error, never a pass.
  if (fail === undefined || fail.code !== result.digest.code) throw new CswarmError(result.digest.code, result.digest.detail)
  return fail
}

/** A cheap gate's Stop reason: `CODE: <task>: <the gate's digest>`. */
function cheapGateReason(taskId: string, fail: Fail): string {
  return `${fail.code}: ${taskId}: ${fail.digest}`
}

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * A failure's identity for the STALLED check: SHA-256 of its log with ANSI codes, spinners, framework
 * frames, durations, timestamps, hex addresses and absolute temp paths normalized away, so the same
 * failure twice has the same digest and a different failure a different one.
 */
export function failureDigestOf(raw: string): string {
  const normalized = stripVerifyNoise(raw)
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<ts>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|secs|seconds|µs|us|ns)\b/g, '<dur>')
    .replace(/\b0x[0-9a-fA-F]+\b/g, '<hex>')
    .replace(/(?:\/tmp|\/var\/folders|\/private\/var)\/[^\s:'"]+/g, '<tmp>')
    .replace(/[ \t]+/g, ' ')
    .trim()
  return sha256Hex(normalized)
}

/**
 * #220: the TRIAGE OPEN record of a failed review. The wave's files (citable for every finding) are
 * held once in `wave_files`, and each finding keeps only its own fix files, so the record grows with
 * findings + files, never findings x files, and a large review stays far under EVENT_MAX_BYTES.
 */
export function triageOpenData(input: { wave: number; cycle: number; preFixTree: string; fixes: readonly ReviewFix[]; failedProofs: Record<string, ProofFailure>; waveFiles: readonly string[] }): Record<string, unknown> {
  const citable = new Map<string, Set<string>>()
  for (const fix of input.fixes) {
    const files = citable.get(fix.outcome_id) ?? new Set<string>()
    files.add(fix.file.trim().replace(/^\.\//, ''))
    citable.set(fix.outcome_id, files)
  }
  return {
    action: 'OPEN',
    wave: input.wave,
    cycle: input.cycle,
    pre_fix_tree: input.preFixTree,
    findings: [...citable.keys()].sort(compareIds),
    failed_proofs: input.failedProofs,
    wave_files: [...new Set(input.waveFiles)],
    citable: Object.fromEntries([...citable].map(([id, files]) => [id, [...files]])),
  }
}

/**
 * Does a disposition's `ref` cite something real and relevant? `<relPath>:<line>` must name a file
 * in `_staging`'s HEAD (no `.swarm/`, no `..`) with at least that many lines and, when `citable` is
 * given, one of those files (the finding's fix files and the wave's own files); `<PR-id>` must be
 * an anchor proof.
 */
export function verifyCitation(ref: string, stagingPath: string, proofIds: readonly string[], citable?: ReadonlySet<string>): boolean {
  const text = ref.trim()
  if (/^PR-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(text)) return proofIds.includes(text)
  const match = /^(.+):([1-9][0-9]{0,6})$/.exec(text)
  if (match === null) return false
  const parsed = normalizeRepoPath((match[1] as string).replace(/^\.\//, ''), { allowLineRange: false, allowGlobs: false })
  if (!parsed.ok || parsed.filePath === '.swarm' || parsed.filePath.startsWith('.swarm/') || parsed.filePath.split('/').includes('.git')) return false
  if (citable !== undefined && !citable.has(parsed.filePath)) return false
  const blob = git(stagingPath, ['cat-file', 'blob', `HEAD:${parsed.filePath}`])
  if (blob.status !== 0) return false
  const lines = blob.stdout.toString('utf8').split('\n')
  if (lines.at(-1) === '') lines.pop()
  return Number(match[2]) <= lines.length
}

/** The `<FIX_DISPOSITIONS>` block (<= 450 bytes): summaries shortened, then dropped, then lines, until it fits. */
export function renderFixDispositions(verdicts: readonly DispositionVerdict[]): string {
  if (verdicts.length === 0) return ''
  const head = '<FIX_DISPOSITIONS>\nCheck each claim against the diff; DISPUTED_UNVERIFIED cites nothing real.\n'
  const tail = '</FIX_DISPOSITIONS>\n'
  const clean = (text: string, max: number) => truncateDeterministic(text.replace(/[<>\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim(), max)
  const lineOf = (verdict: DispositionVerdict, summaryMax: number, refMax: number): string => {
    const d = verdict.disposition
    if (d === undefined) return `- ${verdict.finding_id} MISSING`
    const action = d.action === 'DISPUTED' && !verdict.verified ? 'DISPUTED_UNVERIFIED' : d.action
    const summary = summaryMax > 0 ? clean(d.summary, summaryMax) : ''
    return [`- ${verdict.finding_id} ${action}`, clean(d.ref, refMax), summary].filter(part => part !== '').join(' ')
  }
  for (const [summaryMax, refMax] of [[100, 80], [48, 60], [0, 60], [0, 0]] as const) {
    const block = `${head}${verdicts.map(verdict => `${lineOf(verdict, summaryMax, refMax)}\n`).join('')}${tail}`
    if (Buffer.byteLength(block, 'utf8') <= FIX_DISPOSITIONS_MAX_BYTES) return block
  }
  let body = ''
  for (const verdict of verdicts) {
    const line = `${lineOf(verdict, 0, 0)}\n`
    if (Buffer.byteLength(head + body + line + tail, 'utf8') > FIX_DISPOSITIONS_MAX_BYTES) break
    body += line
  }
  return body === '' ? '' : `${head}${body}${tail}`
}

/**
 * The reviewer's packet with what the supervisor knows for certain forced in: a proof whose
 * command exited non-zero is FAIL (and so is the spec axis), a manual check is UNPROVEN, whatever
 * the reviewer wrote. The standards axis is the reviewer's alone and is never raised here.
 */
export function applyMechanicalOverrides(packet: ReviewPacket, proofs: readonly ProofLogExcerpt[]): ReviewPacket {
  const proofMatrix = packet.proof_matrix.map(entry => ({ ...entry }))
  for (const proof of proofs) {
    let forced: MatrixEntry | undefined
    if (proof.type === 'manual_check') forced = { id: proof.id, status: 'UNPROVEN', evidence: 'manual check: needs a person' }
    else if (proof.exit_code !== 0) forced = { id: proof.id, status: 'FAIL', evidence: `\`${proof.cmd}\` exited ${proof.exit_code ?? 'not run'} (${proof.log})` }
    if (forced === undefined) continue
    const at = proofMatrix.findIndex(entry => entry.id === proof.id)
    if (at === -1) proofMatrix.push(forced)
    else proofMatrix[at] = forced
  }
  const failed = proofs.some(proof => proof.type !== 'manual_check' && proof.exit_code !== 0)
  return { ...packet, proof_matrix: proofMatrix, verdict: failed ? 'FAIL' : packet.verdict, ...(failed ? { spec_verdict: 'FAIL' as const } : {}) }
}

/**
 * v0.1.16: blocking workflow-audit findings are standards failures whatever the reviewer wrote:
 * each becomes a standards finding and a fix naming its file, and the wave fails.
 */
export function applyWorkflowAuditOverrides(packet: ReviewPacket, audit: AuditReport | undefined): ReviewPacket {
  const blocking = audit?.findings.filter(item => item.severity === 'blocking') ?? []
  if (blocking.length === 0) return packet
  const prior = packet.standards_findings ?? []
  const start = prior.length
  const findings = blocking.map(item => `${item.rule} ${item.file}:${item.line} ${item.message}`.slice(0, 300))
  const fixes = blocking.map((item, index) => ({ outcome_id: `STD-${start + index + 1}`, file: item.file, line: item.line, issue: `${item.rule}: ${item.message}`.slice(0, 300), required_fix: `resolve ${item.rule} at ${item.file}:${item.line} (see the github-devops rules), or waive it in the file with # cswarm-waive: ${item.rule} <reason>` }))
  return { ...packet, verdict: 'FAIL', standards_verdict: 'FAIL', standards_findings: [...prior, ...findings], fixes: [...packet.fixes, ...fixes] }
}

export type { MissionPacket }

// ---------------------------------------------------------------------------------------------
// Out-of-process control: status and abort (the CLI's `status` / `abort`)

export type StatusReport = {
  mission_id: string
  status: BoardStatus
  wave_number: number
  total_waves: number
  staging_branch: string
  supervisor_pid: number | null
  supervisor_alive: boolean
  waves: { wave_number: number; phase: WavePhase; task_ids: string[]; review_cycles: number; merged_commit: string | null }[]
  tasks: { task_id: string; wave: number; tier: string; status: string; current_action: string }[]
  escalation: BoardState['escalation'] | null
  ledger_report: string
}

export function statusReport(repoRoot: string): StatusReport {
  const board = readBoard(resolveRepoRoot(repoRoot))
  const pid = board.supervisor_pid
  const ui = { ...initialUiState(false), missionId: board.mission.mission_id, agentLedger: board.agent_ledger, deterministicSteps: board.deterministic_zero_token_steps }
  return {
    mission_id: board.mission.mission_id,
    status: board.status,
    wave_number: board.wave_number,
    total_waves: board.total_waves,
    staging_branch: board.staging_branch,
    supervisor_pid: pid ?? null,
    supervisor_alive: isSupervisorAlive(board),
    waves: board.waves.map(wave => ({ wave_number: wave.wave_number, phase: wave.phase, task_ids: wave.task_ids, review_cycles: wave.review_cycles, merged_commit: wave.merged_commit ?? null })),
    tasks: board.waves.flatMap(wave =>
      wave.task_ids.map(id => {
        const task = board.tasks[id] as TaskProgressRecord
        return { task_id: id, wave: task.wave, tier: task.tier, status: task.status, current_action: task.current_action }
      }),
    ),
    escalation: board.escalation ?? null,
    ledger_report: formatTokenLedgerReport(ui),
  }
}

export type AbortReport = {
  status: BoardStatus
  /** SIGTERM was sent to a live supervisor, which finishes the abort itself. */
  signalled: boolean
  supervisor_pid: number | null
  /** Worker worktrees an orphaned run left, saved as partial diffs and removed here. */
  cleaned_workers: string[]
  /** Repo-relative partial diffs saved by this abort. */
  partial_diffs: string[]
  /** Ledger rows a dead supervisor left ACTIVE, closed here as ABORTED / PARTIAL_ON_ABORT. */
  finalized_ledger_entries: string[]
}

/**
 * Requests an abort. A live supervisor gets `.swarm/abort.signal` and SIGTERM and ends the run
 * itself (board ABORTING, then ABORTED). With no live supervisor, the run is ended here: worker
 * worktrees saved as partial diffs and removed, active tasks ABORTED, the board ABORTED. A BLOCKED
 * or NEEDS_USER board is refused (ABORT_REFUSED, with what to do instead); another ended board is left as it is.
 */
export async function requestAbort(repoRootInput: string, options: { now?: Date; kill?: (pid: number) => void } = {}): Promise<AbortReport> {
  const repoRoot = resolveRepoRoot(repoRootInput)
  const board = readBoard(repoRoot)
  const pid = board.supervisor_pid
  // #4 (audit F17): a run that stopped on a blocker or a question keeps it (and its re-run eligibility).
  if (isHeldForUser(board.status)) throw new CswarmError('ABORT_REFUSED', heldAbortHint(board.status, board.mission.mission_id))
  if (isTerminal('board', board.status)) return { status: board.status, signalled: false, supervisor_pid: pid ?? null, cleaned_workers: [], partial_diffs: [], finalized_ledger_entries: [] }
  ensureSwarmDir(repoRoot)
  writeFileSync(abortSignalPath(repoRoot), `${new Date().toISOString()}\n`, { mode: 0o600 })
  const alive = pid !== undefined && pid !== process.pid && isSupervisorAlive(board)
  if (alive) {
    try {
      ;(options.kill ?? ((target: number) => process.kill(target, 'SIGTERM')))(pid)
    } catch {
      // It may have exited between the check and the signal; the abort file still stops a late start.
    }
    const next = await updateBoard(
      repoRoot,
      draft => {
        if (!isTerminal('board', draft.status)) draft.status = 'ABORTING'
      },
      options.now === undefined ? {} : { now: options.now },
    )
    return { status: next.status, signalled: true, supervisor_pid: pid, cleaned_workers: [], partial_diffs: [], finalized_ledger_entries: [] }
  }

  // Orphaned run: nobody else will clean up.
  const missionId = board.mission.mission_id
  const byWorker = new Map(Object.values(board.tasks).map(task => [task.worker_id, task] as const))
  const cleaned: string[] = []
  const diffs: string[] = []
  // A red-on-base checkout a killed supervisor left behind: registered worktree plus dependency links.
  await sweepRedCheckWorktrees(repoRoot)
  for (const workerId of listWorkerWorktreeIds(repoRoot)) {
    const task = byWorker.get(workerId)
    try {
      const fork = workerForkPoint(repoRoot, missionId, workerId) ?? board.base_commit
      const taskId = task?.task_id ?? workerId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
      const cleanup = await abortAndCleanupWorker(repoRoot, missionId, taskId, workerId, fork)
      cleaned.push(workerId)
      const diff = partialDiffPath(repoRoot, taskId)
      if (cleanup.partialDiff !== undefined && existsSync(diff)) diffs.push(relative(repoRoot, diff))
    } catch {
      // Best effort; `git worktree prune` covers the rest on the next run.
    }
  }
  const at = (options.now ?? new Date()).toISOString()
  const finalized = board.agent_ledger.filter(entry => entry.lifecycle_status === 'ACTIVE').map(entry => entry.agent_run_id)
  const next = await updateBoard(
    repoRoot,
    draft => {
      // A SIGKILL'd supervisor never closed its agents' rows: keep their streamed totals as partial.
      draft.agent_ledger = finalizeActiveLedger(draft.agent_ledger, 'ABORTED', at)
      draft.status = 'ABORTED'
      const wave = draft.waves[draft.wave_number - 1]
      if (wave !== undefined && wave.phase !== 'MERGED') wave.phase = 'BLOCKED'
      for (const task of Object.values(draft.tasks)) {
        if (task.status === 'ACTIVE' || task.status === 'VERIFYING' || task.status === 'FIXING') {
          task.status = 'ABORTED'
          task.current_action = ''
        }
      }
      draft.escalation = { at: (options.now ?? new Date()).toISOString(), reason: 'ABORTED: no live supervisor; the run was ended by abort' }
    },
    options.now === undefined ? {} : { now: options.now },
  )
  rmSync(abortSignalPath(repoRoot), { force: true })
  // v0.1.16: an abort from outside the supervisor ends the mission here, so it writes the mission's ABORTED row.
  // v0.1.17 audit: with the tokens of the board's current run only, so nothing is ever counted twice.
  try {
    await writeMissionRow(repoRoot, missionId, missionRunBase(repoRoot, missionId), runTokensOf(next), 'ABORTED', 'ABORTED', options.now ?? new Date())
  } catch {
    // Telemetry never decides anything.
  }
  try {
    writeRunReport(repoRoot)
  } catch {
    // The report is a convenience.
  }
  return { status: next.status, signalled: false, supervisor_pid: pid ?? null, cleaned_workers: cleaned, partial_diffs: diffs, finalized_ledger_entries: finalized }
}
