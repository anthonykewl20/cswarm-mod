// The agent transport: one clean, mockable interface for every model call the supervisor makes
// (orchestrator, Haiku grunt, Sonnet coder, reviewer), and its Agent SDK implementation.
//
// SdkAgentTransport runs one `query()` per agent with strict child isolation: no settings, no
// built-in tools, no session file, a sanitized env, and a single in-process MCP server
// (`cswarm-tools`) whose tools enforce path containment and the CircuitBreaker on every call. A
// PreToolUse hook allows only the `mcp__cswarm-tools__*` tools registered for the role. The prompt
// is a stream, so a soft cap can push exactly one wrap-up message; a hard cap aborts on the spot.
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

import type { HookCallback, McpServerConfig, Options, SDKUserMessage, SdkMcpToolDefinition, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

import { canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { deriveCapStatus } from '../shared/context-zone'
import { ErrorClass, classOfCode, classify } from '../shared/errors'
import type { ClassifyOptions, ErrorClassification } from '../shared/errors'
import { ORCHESTRATOR_FREEZE_TURN, ORCHESTRATOR_MAX_TURNS, PLAN_BLOCKER_CODES, clipAtWord } from '../shared/task-audit'
import type { PlanBlocker, PlanBlockerCode } from '../shared/task-audit'
import { BUDGET_MANIFEST_FIELDS, TASK_MODES, TASK_TITLE_MAX_CHARS, TEST_SEAM_MAX_CHARS, WORKER_BLOCKER_KINDS, clampCurrentAction, ledgerCountsFromModelUsage, sumTokenCounts, taskModeOf, validateAgentTokenLedgerEntry, zeroTokenCounts } from '../shared/schemas'
import type { AgentTokenLedgerEntry, AgentUsageEvent, BudgetPolicy, LedgerLifecycleStatus, LedgerAccountingSource, LedgerRole, LedgerTokenCounts, SdkModelUsage, TaskPacket, WorkerBlockerKind } from '../shared/schemas'
import { AGENT_LINT_FILE, fastTscCheck, formatAgentLintFindings, loadAgentLintRules, runAgentLint } from './agent-lint'
import type { AgentLintFinding, AgentLintRule, ChangedFile } from './agent-lint'
import { EditVerifyTracker, detectVacuousVerify, readLogForScan } from './anti-slack'
import { runGhRead } from './gh-read'
import { READ_TICKET_PAGE_CHARS, readTicketPage } from './preflight'
import { auditDevopsFiles, devopsAuditKind, formatAuditDigest } from './workflow-audit'
import type { EditVerifyLedger } from './anti-slack'
import {
  CircuitBreaker,
  HARD_CAP_ABORT_REASON,
  NEED_CONTEXT_ABORT_REASON,
  WRAP_UP_EXCEEDED_ABORT_REASON,
  capResultPacket,
  softCapWrapUpMessage,
  truncateDeterministic,
} from './circuit-breaker'
import type { BreakerSnapshot, StepUsage, ToolKind } from './circuit-breaker'
import { compactVerifyOutput, runDeterministicCommand, stripVerifyNoise, swarmRelativeLogPath, toolchainEnv } from './deterministic-runner'
import { decodeText, sliceLines } from './measure-task'
import { MONOLITH_SLICE_TOKENS, READ_SLICE_MAX_LINES, estimateTokensOfBytes, formatSliceRanges } from '../shared/edit-slices'
import type { EditSlice } from '../shared/edit-slices'
import type { AgentRole, BuiltPrompt } from './prompts'
import { ROLE_TIER } from './prompts'
import { partitionNoise } from './repo-noise'
import type { ActivityClock, RetryPolicy } from './runtime/activity'
import { gitStep, runGitOp } from './runtime/git'
import type { GitOp, GitOptions, GitRun } from './runtime/git'
import { AGENT_CLOCK_BUDGET_SEC, agentActivityLimits, runAgentActivity, runWithTransientRetry, stopText, untilAborted } from './runtime/agent-activity'
import type { AgentActivityStop, TransientAttempt } from './runtime/agent-activity'
import { buildSanitizedWorkerEnv, extractJsonObject } from './scout-runner'
import { proofArtifactGranted } from './gates/rules'
import { CswarmError, loadPolicy, messageOf } from './support'
import { TOOL_DESCRIPTIONS, fileFooter, fileHeader } from './tier-prompts'
import { editTargetsFingerprint } from './worktree-manager'
import { failingOwnershipNote, splitFailingTests } from './test-ownership'
import type { TestOwnership } from './test-ownership'
import { failingTestsOf } from './verify-probe'

export type SdkQueryFn = typeof sdkQuery

export const CSWARM_MCP_SERVER = 'cswarm-tools'
export const CSWARM_TOOL_NAME_PREFIX = `mcp__${CSWARM_MCP_SERVER}__`
/** Every built-in tool a child agent could otherwise reach. `tools: []` already removes them; this is the second lock. */
export const DISALLOWED_BUILTIN_TOOLS = ['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash', 'Grep', 'Glob', 'Agent', 'Task', 'WebFetch', 'WebSearch'] as const

export const GREP_MAX_MATCHES = 50
export const GREP_MAX_PATTERN_CHARS = 200
export const LIST_MAX_FILES = 200
const GREP_MAX_FILE_BYTES = 1024 * 1024
const GREP_MAX_SCANNED_BYTES = 32 * 1024 * 1024

/**
 * The one working directory every orchestrator, worker and reviewer CLI child runs in:
 * `<repo>/.swarm/cache/agent-cwd` (0700, empty). Their only tools are the in-process
 * `mcp__cswarm-tools__*` handlers, which resolve paths against the request's own `cwd` (a worker
 * worktree or `_staging`) in Node, so the CLI's cwd is never read. One shared directory keeps the
 * CLI's working-directory and git context identical across agents, so same-tier siblings and
 * later waves share one prompt-cache prefix. GIT_CEILING_DIRECTORIES stops git above it.
 */
export function agentCwdOf(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'cache', 'agent-cwd')
}

export function ensureAgentCwd(repoRoot: string): string {
  const dir = agentCwdOf(repoRoot)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // Best effort: a filesystem without modes still works.
  }
  return dir
}

/** The child env: sanitized, quiet, and git-free in the shared agent cwd. */
export function buildAgentChildEnv(repoRoot: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { ...buildSanitizedWorkerEnv(baseEnv), GIT_CEILING_DIRECTORIES: join(repoRoot, '.swarm', 'cache') }
}

export type ToolName = 'read_slice' | 'grep_repo' | 'list_files' | 'surgical_edit' | 'write_target' | 'run_verify' | 'diff_worktree' | 'report_blocker' | 'measure_task' | 'submit_plan' | 'read_staging_slice' | 'gh_read' | 'report_plan_blocker' | 'read_ticket'

/** The tools each role is given (read_staging_slice only when the reviewer's diff was truncated). */
export const ROLE_TOOLS: Readonly<Record<AgentRole, readonly ToolName[]>> = {
  haiku_grunt: ['read_slice', 'grep_repo', 'list_files'],
  sonnet_coder: ['read_slice', 'grep_repo', 'list_files', 'surgical_edit', 'write_target', 'run_verify', 'diff_worktree', 'report_blocker'],
  // gh_read (v0.1.16) is Opus-only: the Haiku/Sonnet worker tool schemas, and so their measured
  // turn-1 prefix, stay exactly as they were.
  opus_orchestrator: ['read_slice', 'grep_repo', 'list_files', 'measure_task', 'submit_plan', 'gh_read', 'report_plan_blocker', 'read_ticket'],
  opus_reviewer: ['read_staging_slice', 'gh_read'],
}

/** The Opus roles' gh_read: one read-only GitHub CLI query (shared/gh-policy.ts), $0 model tokens. */
export const GH_READ_DESCRIPTION = 'Read-only GitHub CLI query (issue/pr/run/workflow/release/ruleset/project/search list|view, REST GET api, GraphQL query documents). Pass gh_user for another gh account, repo as owner/name.'

const TOOL_KIND: Readonly<Record<ToolName, ToolKind>> = {
  read_slice: 'read',
  grep_repo: 'read',
  list_files: 'read',
  read_staging_slice: 'read',
  surgical_edit: 'mutate',
  write_target: 'mutate',
  run_verify: 'verify',
  diff_worktree: 'read',
  report_blocker: 'verify',
  measure_task: 'plan',
  submit_plan: 'plan',
  gh_read: 'read',
  report_plan_blocker: 'plan',
  read_ticket: 'read',
}

// ---------------------------------------------------------------------------------------------
// Interface

export type ProgressPatch = {
  current_action?: string
  current_file?: string
  turn?: number
  step_context_tokens?: number
  peak_step_context_tokens?: number
}

/** `passed` is exit 0 with real tests: a vacuous test run (`vacuous`) exits 0 yet never passes. */
export type VerifyRecord = { cmd: string; exitCode: number; passed: boolean; excerpt: string; logPath: string; fingerprint: string; vacuous?: boolean; /** Wall-clock ms of the run (the micro-mutator's baseline). */ durationMs?: number; /** v0.1.16: in-loop agent-lint codes that failed this run (empty or absent when clean). */ lintCodes?: string[] }

/** In-process planning hooks the orchestrator's measure_task / submit_plan call (no shell, no skill dir). */
export type OrchestratorTools = {
  measureTask(candidate: Record<string, unknown>): Promise<unknown>
  /** submit_plan's tasks, each resolved from its ADMIT receipt to the candidate as measured. */
  planWaves(tasks: Record<string, unknown>[]): Promise<unknown>
  /**
   * v0.2 E7.3 (#63): candidates an earlier run of this planning measured ADMIT (the checkpoint's
   * receipts), each with its receipt_hash: submit_plan resolves references to them as to its own.
   */
  admitted?: readonly Record<string, unknown>[]
  /**
   * v0.2 E7.3 (#63): submit_plan refused its references before planWaves ran (PLAN_REFS_REFUSED), so
   * the engine records the refusal as it records a planWaves one. Best effort: it never changes the answer.
   */
  onRefused?(refs: readonly Record<string, unknown>[], error: CswarmError): void | Promise<void>
}

export type AgentTransportRequest = {
  role: AgentRole
  /** Ledger row id: `orch-w1`, `w2-T3`, `w2-T3-retry1`, `reviewer-w1-c2`, ... */
  agentRunId: string
  ledgerRole: LedgerRole
  missionId: string
  /** 0 for planning before wave 1. */
  wave: number
  taskId?: string
  taskTitle: string
  prompt: BuiltPrompt
  repoRoot: string
  /** Where the agent's tools resolve paths: a worker worktree, or `.swarm/wt/_staging`. */
  cwd: string
  /** Workers: the packet (edit targets, verify_cmd). */
  task?: TaskPacket
  /** Specs injected in turn 1 (edit targets whole, read refs whole or `:start-end`): reading them is free. */
  preInjected?: readonly string[]
  /** v0.1.16: verification is on, so verify/ledger.tsv and verify/models/*.model.mjs are writable outputs too. */
  verifyOutputs?: boolean
  /** v0.1.18: workers: every planned task's files, so a failing run_verify names whose each failing test is. */
  testOwnership?: TestOwnership
  orchestrator?: OrchestratorTools
  /** Reviewer: register read_staging_slice (the inline diff was truncated). */
  allowStagingSlices?: boolean
  maxTurns?: number
  signal?: AbortSignal
  onProgress?: (patch: ProgressPatch) => void
  onUsage?: (event: AgentUsageEvent) => void
}

export type AgentOutcome = 'COMPLETED' | 'SOFT_CAPPED' | 'HARD_CAPPED' | 'NEED_CONTEXT' | 'ABORTED' | 'FAILED'

export type AgentTransportResult = {
  outcome: AgentOutcome
  /** The agent's last answer text ('' when it never answered). */
  finalText: string
  /** The first JSON object in finalText, if any. Workers' is also bounded by capResultPacket. */
  packet?: unknown
  ledgerEntry: AgentTokenLedgerEntry
  breaker?: BreakerSnapshot
  /** Workers: every run_verify, in order. */
  verifyRuns?: VerifyRecord[]
  /** Workers: where the last edit and the last passing verify fall in the run's call order. */
  editVerify?: EditVerifyLedger
  missingFiles?: string[]
  /** Workers (v0.1.14): the blocker report_blocker named; the run stopped right after it. */
  blocker?: WorkerBlocker
  /** Orchestrator: candidates measured ADMIT during this run, with their receipt_hash. */
  admitted?: Record<string, unknown>[]
  /** Orchestrator: submit_plan answered ok during this run. */
  planned?: boolean
  /** Orchestrator (v0.1.16): report_plan_blocker ended planning; no worker may start. */
  planBlocker?: PlanBlocker
  error?: string
  /** v0.2 (#18): the run passed its deadline or idle window and was aborted (outcome ABORTED, TRANSIENT). */
  activityStop?: AgentActivityStop
  /** v0.2 (#19): attempts the run took, when a TRANSIENT failure was retried (runAgentWithRetry). */
  attempts?: number
  /** v0.2 (#19): every attempt failed TRANSIENT; this is the last one's result (a TASK_FAULT, never a mission stop). */
  retriesExhausted?: true
}

export type WorkerBlocker = { kind: WorkerBlockerKind; summary: string; requested_paths: string[] }

/**
 * v0.2 (§3.3): the failure class of an agent run's ending, or undefined for a run that ended well
 * (COMPLETED, or SOFT_CAPPED with its wrap-up). Classification only: nothing branches on it yet.
 * An abort is TRANSIENT; a hard cap or an unplanned-read stop spent a budget (TASK_FAULT); a
 * blocker is classed by its code; any other failure by its error text (shared/errors `classify`).
 */
export function classifyAgentResult(result: Pick<AgentTransportResult, 'outcome' | 'error' | 'blocker' | 'planBlocker'>, options: ClassifyOptions = {}): ErrorClassification | undefined {
  switch (result.outcome) {
    case 'COMPLETED':
    case 'SOFT_CAPPED':
      return undefined
    case 'ABORTED':
      return { class: ErrorClass.TRANSIENT, rule: 'aborted' }
    case 'HARD_CAPPED':
      return { class: ErrorClass.TASK_FAULT, rule: 'hard_cap', code: 'HARD_CAP_BREACH' }
    case 'NEED_CONTEXT':
    case 'FAILED': {
      if (result.blocker !== undefined) {
        const code = `WORKER_BLOCKER_${result.blocker.kind.toUpperCase()}`
        return { class: classOfCode(code), rule: 'blocker', code }
      }
      if (result.planBlocker !== undefined) {
        const code = `PLAN_BLOCKER_${result.planBlocker.code}`
        return { class: classOfCode(code), rule: 'plan_blocker', code }
      }
      if (result.outcome === 'NEED_CONTEXT') return { class: ErrorClass.TASK_FAULT, rule: 'need_context', code: 'NEED_CONTEXT_FAST_FAIL' }
      return classify(result.error ?? '', options)
    }
  }
}

/**
 * v0.2 (#19): the failure of a run that a fresh attempt may clear: a FAILED run (no blocker, no plan
 * written) whose error is TRANSIENT (429, 529, overloaded, network). An abort (a user stop or an
 * activity deadline) and a usage window are not: those keep their own handling.
 */
export function transientFailureOf(result: AgentTransportResult): (ErrorClassification & { message: string }) | undefined {
  if (result.outcome !== 'FAILED' || result.blocker !== undefined || result.planBlocker !== undefined || result.planned === true) return undefined
  const failure = classifyAgentResult(result)
  return failure?.class === ErrorClass.TRANSIENT ? { ...failure, message: result.error ?? '' } : undefined
}

export type AgentRetryOptions = {
  policy?: RetryPolicy
  clock?: ActivityClock
  random?: () => number
  /** Before each retry: the attempt it replaces (its result, when it returned one). */
  onRetry?: (previous: TransientAttempt<AgentTransportResult>) => void | Promise<void>
}

/**
 * v0.2 (#19): one agent run through the agent activity's TRANSIENT retry policy. A run that fails
 * TRANSIENT is started again (same request, same run id) after a backoff; the result says how many
 * attempts it took. Exhausted, the last FAILED result comes back with `retriesExhausted`, or a
 * TRANSIENT throw becomes CswarmError MODEL_RETRIES_EXHAUSTED. A usage window is never retried.
 */
export async function runAgentWithRetry(transport: AgentTransport, request: AgentTransportRequest, options: AgentRetryOptions = {}): Promise<AgentTransportResult> {
  const run = await runWithTransientRetry(() => transport.runAgent(request), {
    key: request.agentRunId,
    failureOf: transientFailureOf,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.onRetry === undefined ? {} : { onRetry: options.onRetry }),
  })
  if (run.attempts <= 1 && !run.exhausted) return run.value
  return { ...run.value, attempts: run.attempts, ...(run.exhausted ? { retriesExhausted: true as const } : {}) }
}

/**
 * The wall-clock budget each role is shown in the `[clock: ...]` tool footer, in seconds. v0.2 (#18):
 * the same constant is the run's enforced deadline (runtime/agent-activity).
 */
export { AGENT_CLOCK_BUDGET_SEC }
export const DIFF_WORKTREE_MAX_BYTES = 2_400
export const BLOCKER_SUMMARY_MAX_CHARS = 500
export const PLAN_BLOCKER_REASON_MAX_CHARS = 500
export const PLAN_BLOCKER_ABORT_REASON = 'PLAN_BLOCKER'
export const BLOCKER_PATHS_MAX = 10
export const WORKER_BLOCKER_ABORT_REASON = 'WORKER_BLOCKER'

/** `\n[clock: <elapsed>s/<budget>s | turn <n>/<max>]`: appended to every executed cswarm tool result. */
export function clockFooter(elapsedSec: number, budgetSec: number, turn: number, maxTurns: number | undefined): string {
  return `\n[clock: ${Math.max(0, Math.floor(elapsedSec))}s/${budgetSec}s | turn ${turn}/${maxTurns ?? '-'}]`
}

export interface AgentTransport {
  runAgent(request: AgentTransportRequest): Promise<AgentTransportResult>
}

// ---------------------------------------------------------------------------------------------
// Ledger helpers (shared with mock transports)

export type LedgerEntryInput = {
  request: Pick<AgentTransportRequest, 'agentRunId' | 'ledgerRole' | 'wave' | 'taskId' | 'taskTitle' | 'prompt'>
  counts: LedgerTokenCounts
  auxiliaryByModel?: Record<string, LedgerTokenCounts>
  source: LedgerAccountingSource
  lifecycle: LedgerLifecycleStatus
  turns: number
  peak: number
  softCap: number
  hardCap: number
  maxTurns?: number
  startedAt: string
  finishedAt?: string
}

export function cleanTitle(title: string): string {
  // eslint-disable-next-line no-control-regex
  const text = title.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
  return truncateDeterministic(text === '' ? 'agent run' : text, TASK_TITLE_MAX_CHARS)
}

/** A validated ledger row. Throws INTERNAL_ERROR if the inputs would make an invalid one. */
export function buildLedgerEntry(input: LedgerEntryInput): AgentTokenLedgerEntry {
  const tier = input.request.prompt.tier
  const turns = input.maxTurns === undefined ? input.turns : Math.min(input.turns, input.maxTurns)
  const finishedAt = input.lifecycle === 'ACTIVE' ? undefined : (input.finishedAt ?? new Date().toISOString())
  const entry: AgentTokenLedgerEntry = {
    agent_run_id: input.request.agentRunId,
    role: input.request.ledgerRole,
    wave: input.request.wave,
    ...(input.request.taskId === undefined ? {} : { task_id: input.request.taskId }),
    task_title: cleanTitle(input.request.taskTitle),
    tier,
    primary_model: input.request.prompt.model,
    turns_completed: turns,
    ...(input.maxTurns === undefined ? {} : { max_turns: input.maxTurns }),
    peak_step_context_tokens: input.peak,
    soft_cap: input.softCap,
    hard_cap: input.hardCap,
    cap_status: deriveCapStatus(tier, input.peak, input.softCap, input.hardCap),
    ...input.counts,
    total_tokens: sumTokenCounts(input.counts),
    ...(input.auxiliaryByModel === undefined || Object.keys(input.auxiliaryByModel).length === 0 ? {} : { auxiliary_by_model: input.auxiliaryByModel }),
    accounting_source: input.source,
    lifecycle_status: input.lifecycle,
    started_at: input.startedAt,
    ...(finishedAt === undefined ? {} : { finished_at: Date.parse(finishedAt) < Date.parse(input.startedAt) ? input.startedAt : finishedAt }),
  }
  const check = validateAgentTokenLedgerEntry(entry)
  if (!check.ok) throw new CswarmError('INTERNAL_ERROR', 'the transport built an invalid ledger entry', check.errors)
  return entry
}

/** Only the four token fields (and costUSD) of each model: what an AGENT_USAGE event may carry. */
export function sanitizeModelUsage(raw: unknown): Record<string, SdkModelUsage> {
  const out: Record<string, SdkModelUsage> = {}
  if (typeof raw !== 'object' || raw === null) return out
  const n = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^claude-[a-z0-9-]+$/.test(model) || typeof value !== 'object' || value === null) continue
    const usage = value as Record<string, unknown>
    out[model] = {
      inputTokens: n(usage.inputTokens),
      outputTokens: n(usage.outputTokens),
      cacheReadInputTokens: n(usage.cacheReadInputTokens),
      cacheCreationInputTokens: n(usage.cacheCreationInputTokens),
      ...(typeof usage.costUSD === 'number' && Number.isFinite(usage.costUSD) && usage.costUSD >= 0 ? { costUSD: usage.costUSD } : {}),
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Live usage (per request id, so stream events and assistant frames count once)

class UsageMeter {
  private readonly requests = new Map<string, LedgerTokenCounts>()
  private emitted = zeroTokenCounts()

  record(id: string, usage: StepUsage & { output_tokens?: unknown }, outputOnly: boolean): void {
    const n = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)
    const current = this.requests.get(id) ?? zeroTokenCounts()
    if (!outputOnly) {
      current.fresh_input_tokens = Math.max(current.fresh_input_tokens, n(usage.input_tokens))
      current.cache_read_input_tokens = Math.max(current.cache_read_input_tokens, n(usage.cache_read_input_tokens))
      current.cache_creation_input_tokens = Math.max(current.cache_creation_input_tokens, n(usage.cache_creation_input_tokens))
    }
    current.output_tokens = Math.max(current.output_tokens, n(usage.output_tokens))
    this.requests.set(id, current)
  }

  get lastId(): string | undefined {
    return [...this.requests.keys()].pop()
  }

  totals(): LedgerTokenCounts {
    let totals = zeroTokenCounts()
    for (const counts of this.requests.values()) {
      totals = {
        fresh_input_tokens: totals.fresh_input_tokens + counts.fresh_input_tokens,
        cache_read_input_tokens: totals.cache_read_input_tokens + counts.cache_read_input_tokens,
        cache_creation_input_tokens: totals.cache_creation_input_tokens + counts.cache_creation_input_tokens,
        output_tokens: totals.output_tokens + counts.output_tokens,
      }
    }
    return totals
  }

  /** Tokens streamed since the previous call (never negative). */
  takeDelta(): LedgerTokenCounts {
    const totals = this.totals()
    const delta = {
      fresh_input_tokens: Math.max(0, totals.fresh_input_tokens - this.emitted.fresh_input_tokens),
      cache_read_input_tokens: Math.max(0, totals.cache_read_input_tokens - this.emitted.cache_read_input_tokens),
      cache_creation_input_tokens: Math.max(0, totals.cache_creation_input_tokens - this.emitted.cache_creation_input_tokens),
      output_tokens: Math.max(0, totals.output_tokens - this.emitted.output_tokens),
    }
    this.emitted = totals
    return delta
  }
}

// ---------------------------------------------------------------------------------------------
// The prompt stream

/** An open-ended prompt: the first message, then at most one wrap-up message, then close. */
export class PromptStream implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = []
  private wake: (() => void) | undefined
  private closed = false
  pushed = 0

  push(text: string): void {
    if (this.closed) return
    this.pushed += 1
    this.queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })
    this.wake?.()
  }

  close(): void {
    this.closed = true
    this.wake?.()
  }

  get isClosed(): boolean {
    return this.closed
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length > 0) yield this.queue.shift() as SDKUserMessage
      if (this.closed) return
      await new Promise<void>(resolve => {
        this.wake = resolve
      })
      this.wake = undefined
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Path containment

type Resolved = { spec: string; path: string; abs: string }

function reservedPath(path: string): boolean {
  const segments = path.split('/')
  return segments[0] === '.swarm' || segments.includes('.git')
}

/** Dependency trees (`node_modules/`, `vendor/`): often a symlink into the primary checkout, never a worker's to edit. */
export const DEPENDENCY_DIRS: readonly string[] = ['node_modules', 'vendor']

/** Is a repo path inside a dependency tree at any depth (`node_modules/x`, `packages/a/node_modules/y`, `vendor/z`)? */
export function isDependencyPath(path: string): boolean {
  const segments = path.replace(/\\/g, '/').replace(/^\.\//, '').split('/')
  return segments.slice(0, -1).some(segment => DEPENDENCY_DIRS.includes(segment)) || DEPENDENCY_DIRS.includes(segments[segments.length - 1] ?? '')
}

function realInside(root: string, abs: string): boolean {
  const rel = relative(root, abs)
  return rel === '' || !(rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith(sep))
}

/**
 * Is `real` inside the dependency tree `path` passes through (`node_modules/`, `vendor/`), where
 * that tree is the worktree's own or the link worktree-manager made into the primary checkout
 * (`repoRoot`)? Live Suite 3: a worker reads an installed SDK's types through that link.
 */
function insideLinkedDependency(root: string, repoRoot: string | undefined, path: string, real: string): boolean {
  const segments = path.split('/')
  for (let index = 0; index < segments.length - 1; index++) {
    if (!DEPENDENCY_DIRS.includes(segments[index] as string)) continue
    let target: string
    try {
      target = realpathSync(join(root, ...segments.slice(0, index + 1)))
    } catch {
      return false
    }
    const allowed = [root, ...(repoRoot === undefined ? [] : [safeRealpath(repoRoot)])].filter((dir): dir is string => dir !== undefined)
    if (!allowed.some(dir => realInside(dir, target))) return false
    return real === target || real.startsWith(target + sep)
  }
  return false
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/** A canonical repo path inside `cwd`, never .swarm/ or .git/, never through a symlink out of it (but an installed dependency's link). */
function resolveForRead(cwd: string, raw: unknown, repoRoot?: string): Resolved {
  const parsed = normalizeRepoPath(typeof raw === 'string' ? raw.trim().replace(/^\.\//, '') : raw, { allowLineRange: false, allowGlobs: false })
  if (!parsed.ok) throw new CswarmError('PATH_REFUSED', `path ${JSON.stringify(raw)}: ${parsed.error}`)
  if (reservedPath(parsed.filePath)) throw new CswarmError('PATH_REFUSED', `${parsed.filePath} is inside .swarm/ or .git/`)
  const root = realpathSync(cwd)
  const abs = join(root, ...parsed.filePath.split('/'))
  let real: string
  try {
    real = realpathSync(abs)
  } catch {
    throw new CswarmError('FILE_NOT_FOUND', `${parsed.filePath} does not exist; list_files with its directory as path_prefix shows what does`)
  }
  if (!realInside(root, real) && !insideLinkedDependency(root, repoRoot, parsed.filePath, real)) throw new CswarmError('PATH_REFUSED', `${parsed.filePath} resolves outside the worktree`)
  const relReal = relative(root, real).split(sep).join('/')
  if (reservedPath(relReal)) throw new CswarmError('PATH_REFUSED', `${parsed.filePath} resolves into .swarm/ or .git/`)
  return { spec: parsed.filePath, path: parsed.filePath, abs: real }
}

/** A write target: in `editTargets`, inside `cwd`, never a symlink, its existing ancestors real directories inside `cwd`. */
function resolveForWrite(cwd: string, raw: unknown, editTargets: readonly string[], verifyOutputs = false): Resolved {
  const parsed = normalizeRepoPath(typeof raw === 'string' ? raw.trim().replace(/^\.\//, '') : raw, { allowLineRange: false, allowGlobs: false })
  if (!parsed.ok) throw new CswarmError('PATH_REFUSED', `path ${JSON.stringify(raw)}: ${parsed.error}`)
  const path = parsed.filePath
  if (reservedPath(path)) throw new CswarmError('PATH_REFUSED', `${path} is inside .swarm/ or .git/`)
  if (isDependencyPath(path)) throw new CswarmError('PATH_REFUSED', `${path} is inside a dependency tree (node_modules/ or vendor/); dependencies are never edited`)
  if (!editTargets.includes(path) && !proofArtifactGranted(path, verifyOutputs)) throw new CswarmError('UNAUTHORIZED_EDIT', `${path} is not one of this task's edit_targets (${editTargets.join(', ') || 'none'}); if the task cannot be done without changing it, report_blocker kind out_of_scope with requested_paths ["${path}"]`)
  const root = realpathSync(cwd)
  const abs = join(root, ...path.split('/'))
  try {
    const stat = lstatSync(abs)
    if (stat.isSymbolicLink()) throw new CswarmError('PATH_REFUSED', `${path} is a symlink; edit targets must be regular files`)
    if (!stat.isFile()) throw new CswarmError('PATH_REFUSED', `${path} is not a regular file`)
  } catch (error) {
    if (error instanceof CswarmError) throw error
  }
  let ancestor = dirname(abs)
  while (ancestor !== root && !exists(ancestor)) ancestor = dirname(ancestor)
  let real: string
  try {
    real = realpathSync(ancestor)
  } catch (error) {
    throw new CswarmError('PATH_REFUSED', `${path}: ${messageOf(error)}`)
  }
  if (!realInside(root, real)) throw new CswarmError('PATH_REFUSED', `${path} resolves outside the worktree`)
  if (reservedPath(relative(root, real).split(sep).join('/'))) throw new CswarmError('PATH_REFUSED', `${path} resolves into .swarm/ or .git/`)
  if (realDependencyPath(root, path)) throw new CswarmError('PATH_REFUSED', `${path} resolves into a dependency tree (node_modules/ or vendor/); dependencies are never edited`)
  return { spec: path, path, abs }
}

function exists(abs: string): boolean {
  try {
    lstatSync(abs)
    return true
  } catch {
    return false
  }
}

/** Is `path:start-end` (or the whole path) inside what turn 1 already injected? */
export function isPreInjected(preInjected: readonly string[], path: string, start?: number, end?: number): boolean {
  for (const spec of preInjected) {
    const parsed = normalizeRepoPath(spec, { allowLineRange: true, allowGlobs: false })
    if (!parsed.ok || parsed.filePath !== path) continue
    if (parsed.startLine === undefined || parsed.endLine === undefined) return true
    if (start !== undefined && end !== undefined && start >= parsed.startLine && end <= parsed.endLine) return true
  }
  return false
}

// ---------------------------------------------------------------------------------------------
// Duplicate-read guard

/** A whole-file read covers every line. */
export const WHOLE_FILE: Readonly<{ start: number; end: number }> = { start: 1, end: Number.MAX_SAFE_INTEGER }

type ReadRecord = { mutationEpoch: number; readRanges: { start: number; end: number }[] }

/**
 * What one agent session has already read, per canonical repo path, since that path last changed.
 * surgical_edit / write_target bump the path's mutation epoch and forget its ranges, so the next
 * read returns the new bytes; until then a read the ranges already cover is answered with a
 * one-line ALREADY_IN_CONTEXT notice instead of the same lines again.
 */
export class ReadLedger {
  private readonly files = new Map<string, ReadRecord>()

  /** Does a read of `path` lines start..end at the current epoch repeat what is already in context? */
  covers(path: string, start: number, end: number): boolean {
    const record = this.files.get(path)
    if (record === undefined) return false
    // The ranges are kept merged and sorted, so one range must hold the whole request.
    return record.readRanges.some(range => range.start <= start && range.end >= end)
  }

  noteRead(path: string, start: number, end: number): void {
    const record = this.files.get(path) ?? { mutationEpoch: 0, readRanges: [] }
    const ranges = [...record.readRanges, { start, end }].sort((a, b) => a.start - b.start || a.end - b.end)
    const merged: { start: number; end: number }[] = []
    for (const range of ranges) {
      const last = merged[merged.length - 1]
      // Adjacent ranges join: lines 1-10 then 11-20 cover 1-20.
      if (last !== undefined && range.start <= (last.end === Number.MAX_SAFE_INTEGER ? last.end : last.end + 1)) last.end = Math.max(last.end, range.end)
      else merged.push({ ...range })
    }
    this.files.set(path, { mutationEpoch: record.mutationEpoch, readRanges: merged })
  }

  noteMutation(path: string): void {
    const record = this.files.get(path)
    this.files.set(path, { mutationEpoch: (record?.mutationEpoch ?? 0) + 1, readRanges: [] })
  }

  snapshot(path: string): ReadRecord | undefined {
    const record = this.files.get(path)
    return record === undefined ? undefined : { mutationEpoch: record.mutationEpoch, readRanges: record.readRanges.map(range => ({ ...range })) }
  }
}

/** The exact refusal for a covered re-read; an open-ended range is shown up to the file's last line. */
export function alreadyInContextNotice(path: string, start: number, end: number): string {
  return `ALREADY_IN_CONTEXT: ${path}:${start}-${end} is unchanged since your earlier read in this session. Use the slice already in context.`
}

function lineCountOf(content: string): number {
  return Math.max(1, content === '' ? 1 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0))
}

// v0.2 (#150): the tools' git calls (ls-files, show, status, diff) are GitOps run as async git
// activities: they never block the supervisor's event loop (every worker shares it), are killed with
// their process group past the timeout or when the run is aborted, and retry a held lock.

/** A read-only git call of a tool: optional locks off, so it never takes index.lock itself. */
function* toolGitOp(cwd: string, args: readonly string[]): GitOp<GitRun> {
  return yield* gitStep(cwd, args, { GIT_OPTIONAL_LOCKS: '0' })
}

/** The output caps the tools' git calls had as spawnSync maxBuffer: past one the call fails as before. */
const LS_FILES_MAX_BYTES = 256 * 1024 * 1024
const DIFF_WORKTREE_GIT_MAX_BYTES = 16 * 1024 * 1024

/** The git activity options of a session: cancelled with its run, capped at `maxBytes` (and a spec's fake git or clock). */
function sessionGitOptions(session: Session, maxBytes: number): GitOptions {
  return { maxBytes, ...session.gitOptions, signal: session.abortController.signal }
}

/** Tracked and new (not ignored) files of the worktree, `.swarm/` and `.git/` excluded. */
async function repoFiles(session: Session, cwd: string): Promise<string[]> {
  const out = await runGitOp(toolGitOp(cwd, ['ls-files', '-z', '-co', '--exclude-standard']), sessionGitOptions(session, LS_FILES_MAX_BYTES))
  if (out.status !== 0) throw new CswarmError('GIT_FAILED', `git ls-files failed in ${cwd}: ${out.stderr}`)
  return [...new Set(out.stdout.split('\0').filter(path => path !== '' && !reservedPath(path)))].sort()
}

function prefixOf(raw: unknown): string {
  if (raw === undefined || raw === '' || raw === '.') return ''
  const parsed = normalizeRepoPath(typeof raw === 'string' ? raw.trim().replace(/^\.\//, '').replace(/\/+$/, '') : raw, { allowLineRange: false, allowGlobs: false })
  if (!parsed.ok) throw new CswarmError('PATH_REFUSED', `path_prefix ${JSON.stringify(raw)}: ${parsed.error}`)
  if (reservedPath(parsed.filePath)) throw new CswarmError('PATH_REFUSED', `${parsed.filePath} is inside .swarm/ or .git/`)
  return parsed.filePath
}

function underPrefix(path: string, prefix: string): boolean {
  return prefix === '' || path === prefix || path.startsWith(`${prefix}/`)
}

// ---------------------------------------------------------------------------------------------
// The session: tools of one agent run

type CallToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

type Session = {
  request: AgentTransportRequest
  breaker: CircuitBreaker
  abortController: AbortController
  verifyRuns: VerifyRecord[]
  editVerify: EditVerifyTracker
  reads: ReadLedger
  admitted: Map<string, Record<string, unknown>>
  planned: boolean
  /** Wall-clock ms the run started at (the clock footer). */
  startedMs?: number
  /** The run's turn limit (the clock footer). */
  maxTurns?: number
  /** v0.2 (#34): the run's enforced deadline in seconds (the clock footer); absent, the role's constant. */
  clockBudgetSec?: number
  /** Set by report_blocker: the run stops right after the call. */
  blocker?: WorkerBlocker
  /** Set by report_plan_blocker (orchestrator): planning stops right after the call. */
  planBlocker?: PlanBlocker
  /** For specs: the clock the footer reads. */
  nowMs?: () => number
  /** For specs: the tools' git activity options (a fake git, a fake clock). */
  gitOptions?: GitOptions
  /** v0.2 (#18): keeps the agent activity's idle window open while a tool call runs. */
  keepAlive?: <T>(work: () => Promise<T>) => Promise<T>
}

/** The footer of one executed tool call: elapsed and budget seconds, turn and turn limit. */
function sessionClock(session: Session): string {
  const now = session.nowMs?.() ?? Date.now()
  const turn = Math.max(1, session.breaker.currentTurn)
  return clockFooter((now - (session.startedMs ?? now)) / 1000, session.clockBudgetSec ?? AGENT_CLOCK_BUDGET_SEC[session.request.role], session.maxTurns === undefined ? turn : Math.min(turn, session.maxTurns), session.maxTurns)
}

function text(body: string, isError = false): CallToolResult {
  return isError ? { content: [{ type: 'text', text: body }], isError: true } : { content: [{ type: 'text', text: body }] }
}

function progress(session: Session, patch: ProgressPatch): void {
  if (patch.current_action !== undefined) patch.current_action = clampCurrentAction(patch.current_action)
  try {
    session.request.onProgress?.(patch)
  } catch {
    // A progress sink never breaks the agent.
  }
}

/** Gate, run and bound one tool call. Denials and errors go back to the model as error text. */
async function guarded(session: Session, name: ToolName, run: () => Promise<string> | string): Promise<CallToolResult> {
  // v0.1.16: from turn 5 the orchestrator may only finish: measure, submit_plan or report_plan_blocker.
  if (orchestratorToolFrozen(session.request.role, session.breaker.currentTurn, name)) {
    return text(`TURN_FREEZE: turn ${session.breaker.currentTurn} of ${ORCHESTRATOR_MAX_TURNS}; ${name} is closed. Call submit_plan with the admitted receipts now, or report_plan_blocker.${sessionClock(session)}`, true)
  }
  const gate = session.breaker.checkTool(TOOL_KIND[name])
  if (!gate.allow) return text(gate.reason, true)
  let body: string
  try {
    body = session.keepAlive === undefined ? await run() : await session.keepAlive(async () => run())
  } catch (error) {
    const code = error instanceof CswarmError ? error.code : 'TOOL_ERROR'
    const bounded = session.breaker.boundToolOutput(`${code}: ${messageOf(error)}`)
    if (session.breaker.isFastFailed) failFast(session)
    return text(`${bounded.text}${sessionClock(session)}`, true)
  }
  // The clock rides on tool results only, so the turn-1 system and user prefix stays cacheable.
  return text(`${session.breaker.boundToolOutput(body).text}${sessionClock(session)}`)
}

/** A blocked unplanned read ends the run now: the denial reaches the model, then the query is aborted. */
function failFast(session: Session): void {
  setImmediate(() => session.abortController.abort(NEED_CONTEXT_ABORT_REASON))
}

function readFileText(abs: string, path: string): string {
  return decodeText(path, readFileSync(abs))
}

/**
 * v0.1.17: a monolith is a sliced edit target of this task, or any file over MONOLITH_SLICE_TOKENS
 * (~bytes / 2). Its size and admitted windows, or undefined for an ordinary file.
 */
function monolithOf(session: Session, path: string, abs: string): { bytes: number; slices?: readonly EditSlice[] } | undefined {
  const slices = session.request.task?.edit_slices?.[path]
  let bytes: number
  try {
    bytes = statSync(abs).size
  } catch {
    return undefined
  }
  if (slices === undefined && estimateTokensOfBytes(bytes) <= MONOLITH_SLICE_TOKENS) return undefined
  return { bytes, ...(slices === undefined ? {} : { slices }) }
}

/**
 * MONOLITH_SLICE_GUARD, $0 and before any byte enters the model's context: a monolith is read
 * only as start_line..end_line windows of at most READ_SLICE_MAX_LINES lines.
 */
export function monolithReadRefusal(path: string, info: { bytes: number; totalLines: number; slices?: readonly EditSlice[] }, start: number | undefined, end: number | undefined): string | undefined {
  if (start !== undefined && end !== undefined && end >= start && end - start + 1 <= READ_SLICE_MAX_LINES) return undefined
  const ranges = info.slices === undefined ? 'none (grep_repo for the symbol, then read_slice around it)' : formatSliceRanges(info.slices)
  return `MONOLITH_SLICE_GUARD: ${path} is ${info.totalLines} lines (~${estimateTokensOfBytes(info.bytes)} tokens). Pass start_line & end_line (<= ${READ_SLICE_MAX_LINES} lines) to read_slice, or use grep_repo, within your admitted edit_slices: ${ranges}.`
}

function sliceFor(session: Session, resolved: Resolved, start: number | undefined, end: number | undefined): string {
  const monolith = monolithOf(session, resolved.path, resolved.abs)
  if (monolith !== undefined) {
    const refusal = monolithReadRefusal(resolved.path, { ...monolith, totalLines: 0 }, start, end)
    if (refusal !== undefined) {
      const totalLines = lineCountOf(readFileText(resolved.abs, resolved.path))
      throw new CswarmError('MONOLITH_SLICE_GUARD', (monolithReadRefusal(resolved.path, { ...monolith, totalLines }, start, end) as string).replace(/^MONOLITH_SLICE_GUARD: /, ''))
    }
  }
  const asked = start === undefined && end === undefined ? WHOLE_FILE : { start: start ?? 1, end: end ?? Number.MAX_SAFE_INTEGER }
  if (asked.end >= asked.start && session.reads.covers(resolved.path, asked.start, asked.end)) {
    progress(session, { current_action: `already read ${resolved.path}`, current_file: resolved.path })
    let shownEnd = asked.end
    if (shownEnd === Number.MAX_SAFE_INTEGER) {
      try {
        shownEnd = Math.max(asked.start, lineCountOf(readFileText(resolved.abs, resolved.path)))
      } catch {
        shownEnd = asked.start
      }
    }
    return alreadyInContextNotice(resolved.path, asked.start, shownEnd)
  }
  const content = readFileText(resolved.abs, resolved.path)
  let body = content
  let lines: { start: number; end: number } | undefined
  if (start !== undefined || end !== undefined) {
    const from = start ?? 1
    const to = end ?? Number.MAX_SAFE_INTEGER
    if (to < from) throw new CswarmError('INVALID_RANGE', `end_line ${to} is before start_line ${from}; pass start_line <= end_line`)
    const slice = sliceLines(resolved.path, content, from, Math.min(to, 1_000_000_000))
    body = slice.content
    lines = { start: from, end: slice.endLine }
  }
  const range = lines ?? { start: 1, end: lineCountOf(content) }
  const free = session.request.preInjected !== undefined && isPreInjected(session.request.preInjected, resolved.path, range.start, range.end)
  if (!free) {
    const spec = lines === undefined ? resolved.path : `${resolved.path}:${lines.start}-${lines.end}`
    const meter = session.breaker.meterUnplannedRead(spec, Buffer.byteLength(body, 'utf8'))
    if (!meter.allow) throw new CswarmError(meter.code, meter.reason)
  }
  progress(session, { current_action: `reading ${resolved.path}`, current_file: resolved.path })
  session.reads.noteRead(resolved.path, asked.start, asked.end)
  return `${fileHeader(resolved.path, 'read', lines)}${body}${fileFooter(body)}`
}

async function grep(session: Session, pattern: string, rawPrefix: unknown): Promise<string> {
  if (pattern === '' || pattern.length > GREP_MAX_PATTERN_CHARS) throw new CswarmError('INVALID_PATTERN', `pattern must be 1..${GREP_MAX_PATTERN_CHARS} chars; search for the most specific identifier instead`)
  let re: RegExp
  try {
    re = new RegExp(pattern)
  } catch (error) {
    throw new CswarmError('INVALID_PATTERN', `${messageOf(error)}; escape regex metacharacters such as ( [ { . * + ? with a backslash`)
  }
  const prefix = prefixOf(rawPrefix)
  const root = realpathSync(session.request.cwd)
  const lines: string[] = []
  let unplannedBytes = 0
  let scanned = 0
  const tooLarge: string[] = []
  for (const path of partitionNoise((await repoFiles(session, root)).filter(file => underPrefix(file, prefix)), prefix).kept) {
    if (lines.length >= GREP_MAX_MATCHES || scanned > GREP_MAX_SCANNED_BYTES) break
    let content: string
    try {
      const abs = realpathSync(join(root, ...path.split('/')))
      if (!realInside(root, abs)) continue
      const bytes = readFileSync(abs)
      // A file named exactly as path_prefix is searched up to the scan budget; others over the
      // per-file cap are skipped and counted, so "(no matches)" never hides an unsearched file.
      if (bytes.length > (path === prefix ? GREP_MAX_SCANNED_BYTES : GREP_MAX_FILE_BYTES)) {
        tooLarge.push(path)
        continue
      }
      scanned += bytes.length
      content = decodeText(path, bytes)
    } catch {
      continue
    }
    const fileLines = content.split('\n')
    for (let index = 0; index < fileLines.length && lines.length < GREP_MAX_MATCHES; index++) {
      const line = (fileLines[index] as string).slice(0, 2_000)
      if (!re.test(line)) continue
      const hit = `${path}:${index + 1}: ${line.slice(0, 200)}`
      lines.push(hit)
      if (session.request.preInjected === undefined || !isPreInjected(session.request.preInjected, path, index + 1, index + 1)) unplannedBytes += Buffer.byteLength(hit, 'utf8') + 1
    }
  }
  const meter = session.breaker.meterUnplannedRead(prefix === '' ? `grep:${pattern}` : prefix, unplannedBytes)
  if (!meter.allow) throw new CswarmError(meter.code, meter.reason)
  progress(session, { current_action: `searching ${prefix === '' ? 'the repo' : prefix}`, ...(prefix === '' ? {} : { current_file: prefix }) })
  const skippedNote =
    tooLarge.length === 0 ? '' : `\n(${tooLarge.length} file${tooLarge.length === 1 ? '' : 's'} over 1 MiB not searched (${tooLarge.slice(0, 3).join(', ')}${tooLarge.length > 3 ? ', ...' : ''}); name it as path_prefix to search it)`
  return lines.length === 0 ? `(no matches)${skippedNote}` : `${lines.join('\n')}${lines.length >= GREP_MAX_MATCHES ? `\n(first ${GREP_MAX_MATCHES} matches)` : ''}${skippedNote}`
}

async function listFiles(session: Session, rawPrefix: unknown): Promise<string> {
  const prefix = prefixOf(rawPrefix)
  const { kept: all, skipped } = partitionNoise((await repoFiles(session, realpathSync(session.request.cwd))).filter(file => underPrefix(file, prefix)), prefix)
  const shown = all.slice(0, LIST_MAX_FILES)
  const hidden = skipped === 0 ? '' : `\n(${skipped} lockfile/minified/generated/vendor files hidden; pass their directory as path_prefix to list them)`
  const body = `${shown.join('\n')}${all.length > shown.length ? `\n(${all.length - shown.length} more)` : ''}${shown.length === 0 && hidden !== '' ? hidden.slice(1) : hidden}`
  const meter = session.breaker.meterUnplannedRead(prefix === '' ? 'list:.' : prefix, Buffer.byteLength(body, 'utf8'))
  if (!meter.allow) throw new CswarmError(meter.code, meter.reason)
  progress(session, { current_action: `listing ${prefix === '' ? 'the repo' : prefix}` })
  if (body === '' && prefix !== '') {
    const onDisk = gitignoredListing(session, prefix)
    if (onDisk !== undefined) return onDisk
  }
  const deps = isDependencyPath(`${prefix}/x`) ? '' : installedDependencyNote(session, prefix)
  return body === '' ? (deps === '' ? '(no files)' : deps.slice(1)) : `${body}${deps}`
}

/** At most this many installed, manifest-declared package names in a list_files dependency note. */
const DEPENDENCY_NOTE_MAX_NAMES = 20

/**
 * Live Suite 3: `node_modules/` under the listed directory exists on disk but is gitignored, so
 * the listing never showed it and the planner wrote "there is no node_modules". This names it,
 * with the packages the sibling package.json declares that are installed there.
 */
function installedDependencyNote(session: Session, prefix: string): string {
  const rel = prefix === '' ? 'node_modules' : `${prefix}/node_modules`
  let root: string
  try {
    root = realpathSync(session.request.cwd)
    if (!statSync(join(root, ...rel.split('/'))).isDirectory()) return ''
  } catch {
    return ''
  }
  let declared: string[] = []
  try {
    const manifest = JSON.parse(readFileSync(join(root, ...(prefix === '' ? [] : prefix.split('/')), 'package.json'), 'utf8')) as Record<string, unknown>
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const block = manifest[field]
      if (typeof block === 'object' && block !== null) declared.push(...Object.keys(block))
    }
  } catch {
    // No manifest: the note still names the directory.
  }
  declared = [...new Set(declared)].filter(name => {
    try {
      return statSync(join(root, ...rel.split('/'), ...name.split('/'))).isDirectory()
    } catch {
      return false
    }
  }).sort()
  const named = declared.slice(0, DEPENDENCY_NOTE_MAX_NAMES).map(name => `${rel}/${name}`).join(', ')
  const more = declared.length > DEPENDENCY_NOTE_MAX_NAMES ? ` (+${declared.length - DEPENDENCY_NOTE_MAX_NAMES} more)` : ''
  return `\n(${rel}/ is installed but gitignored, so not listed here${named === '' ? '' : `; declared packages installed: ${named}${more}`}; pass one as path_prefix to list it, then read_slice its files, such as index.d.ts)`
}

/**
 * Live Suite 3: `git ls-files` shows nothing under a gitignored directory, so an installed
 * dependency (`node_modules/@corp/vault-sdk`) listed as "(no files)" and the planner read it as
 * not installed. A gitignored directory that exists is listed from disk, and says so.
 */
function gitignoredListing(session: Session, prefix: string): string | undefined {
  let dir: Resolved
  try {
    dir = resolveForRead(session.request.cwd, prefix, session.request.repoRoot)
    if (!statSync(dir.abs).isDirectory()) return undefined
  } catch {
    return undefined
  }
  const found: string[] = []
  let more = 0
  const walk = (abs: string, rel: string, depth: number): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git') continue
      const childRel = `${rel}/${entry.name}`
      if (entry.isDirectory() && depth < 6) walk(join(abs, entry.name), childRel, depth + 1)
      else if (entry.isFile()) {
        if (found.length < LIST_MAX_FILES) found.push(childRel)
        else more++
      }
    }
  }
  walk(dir.abs, prefix, 0)
  const kind = isDependencyPath(`${prefix}/x`) ? 'installed dependency files' : 'files'
  const head = `(${prefix}/ is gitignored, so not in git; ${kind} on disk, read-only:)`
  const body = found.length === 0 ? `(${prefix}/ is gitignored, so not in git; it exists on disk but holds no files)` : `${head}\n${found.join('\n')}${more > 0 ? `\n(${more} more)` : ''}`
  const meter = session.breaker.meterUnplannedRead(prefix, Buffer.byteLength(body, 'utf8'))
  if (!meter.allow) throw new CswarmError(meter.code, meter.reason)
  return body
}

function editTargetsOf(session: Session): string[] {
  const task = session.request.task
  if (task === undefined) throw new CswarmError('UNAUTHORIZED_EDIT', 'this agent has no edit targets; it is read-only, so report findings in the final packet instead')
  return task.edit_targets
}

function surgicalEdit(session: Session, args: { path: string; old_text: string; new_text: string; replace_all?: boolean }): string {
  const target = resolveForWrite(session.request.cwd, args.path, editTargetsOf(session), session.request.verifyOutputs === true)
  if (!exists(target.abs)) throw new CswarmError('FILE_NOT_FOUND', `${target.path} does not exist yet; create it with write_target`)
  if (args.old_text === '') throw new CswarmError('INVALID_EDIT', 'old_text must not be empty; to create or replace a whole file use write_target')
  const content = readFileText(target.abs, target.path)
  const occurrences = content.split(args.old_text).length - 1
  if (occurrences === 0) throw new CswarmError('EDIT_NOT_FOUND', `old_text does not occur in ${target.path}; read_slice the current lines and copy old_text exactly, whitespace included`)
  if (occurrences > 1 && args.replace_all !== true) throw new CswarmError('EDIT_NOT_UNIQUE', `old_text occurs ${occurrences} times in ${target.path}; add context or pass replace_all`)
  const next = args.replace_all === true ? content.split(args.old_text).join(args.new_text) : content.replace(args.old_text, () => args.new_text)
  progress(session, { current_action: `editing ${target.path}`, current_file: target.path })
  writeFileSync(target.abs, next)
  session.editVerify.noteMutation()
  session.reads.noteMutation(target.path)
  return `ok: replaced ${args.replace_all === true ? occurrences : 1} occurrence(s) in ${target.path}`
}

function writeTarget(session: Session, args: { path: string; content: string }): string {
  const target = resolveForWrite(session.request.cwd, args.path, editTargetsOf(session), session.request.verifyOutputs === true)
  // v0.1.17: an existing monolith is never overwritten whole (that is how code gets dropped or moved out).
  if (exists(target.abs) && monolithOf(session, target.path, target.abs) !== undefined) {
    throw new CswarmError('MONOLITH_WRITE_FORBIDDEN', `${target.path} is a sliced monolith: use surgical_edit within the admitted edit_slices${session.request.task?.edit_slices?.[target.path] === undefined ? '' : ` (${formatSliceRanges(session.request.task.edit_slices[target.path] as EditSlice[])})`}`)
  }
  progress(session, { current_action: `editing ${target.path}`, current_file: target.path })
  mkdirSync(dirname(target.abs), { recursive: true })
  writeFileSync(target.abs, args.content)
  session.editVerify.noteMutation()
  session.reads.noteMutation(target.path)
  return `ok: wrote ${Buffer.byteLength(args.content, 'utf8')} bytes to ${target.path}`
}

/** In-loop agent lint: files above this many bytes are skipped (the lint is $0 and < 50 ms). */
const IN_LOOP_LINT_MAX_FILE_BYTES = 1024 * 1024
const IN_LOOP_TSC_TIMEOUT_MS = 5_000
/** verify/agent-lint.json of the repo root (its rules and load errors), loaded once per agent run. */
const lintRulesBySession = new WeakMap<Session, { rules: AgentLintRule[]; errors: string[] }>()

function sessionLintRules(session: Session): { rules: AgentLintRule[]; errors: string[] } {
  let loaded = lintRulesBySession.get(session)
  if (loaded === undefined) {
    loaded = loadAgentLintRules(session.request.repoRoot)
    lintRulesBySession.set(session, loaded)
  }
  return loaded
}

/** The task's edit targets as they are now in the worktree, against HEAD (`''` when new or absent). */
async function editTargetChanges(session: Session, cwd: string, editTargets: readonly string[]): Promise<ChangedFile[]> {
  const out: ChangedFile[] = []
  const paths = new Set(editTargets.flatMap(spec => {
    const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
    return parsed.ok ? [parsed.filePath] : []
  }))
  for (const path of paths) {
    let after: string
    try {
      const abs = join(cwd, ...path.split('/'))
      const stat = lstatSync(abs)
      if (!stat.isFile() || stat.size > IN_LOOP_LINT_MAX_FILE_BYTES) continue
      after = readFileSync(abs, 'utf8')
    } catch {
      continue
    }
    let before = ''
    try {
      const shown = await runGitOp(toolGitOp(cwd, ['show', `HEAD:${path}`]), sessionGitOptions(session, IN_LOOP_LINT_MAX_FILE_BYTES * 2))
      if (shown.status === 0) before = shown.stdout
    } catch (error) {
      // An aborted run stops here; any other git failure (spawn error, timeout, output over the cap)
      // reads as no HEAD blob, as the sync call did, so a finished verify run is never thrown away.
      if (session.abortController.signal.aborted) throw error
    }
    out.push({ path, before, after })
  }
  return out
}

/**
 * v0.1.16 Michelin: the $0 agent lint over the worker's edit targets (spec literals, tautological
 * tests, god-file growth, verify/agent-lint.json rules) plus the repo's own fast tsc when verify
 * passed. Findings on an untouched file count only for a missing spec literal; tsc findings count
 * only on edit targets, so a repo's pre-existing type errors elsewhere never block the worker.
 */
async function inLoopLint(session: Session, task: TaskPacket, commandPassed: boolean): Promise<AgentLintFinding[]> {
  const cwd = session.request.cwd
  const changed = await editTargetChanges(session, cwd, task.edit_targets)
  const touched = new Set(changed.filter(file => file.before !== file.after).map(file => file.path))
  const lint = sessionLintRules(session)
  const findings = runAgentLint({
    repoRoot: session.request.repoRoot,
    cwd,
    changedFiles: changed,
    specLiterals: task.spec_card?.verbatim_literals ?? [],
    // God-file growth binds only carded tasks (legacy tasks keep the pre-Michelin lint); the card can waive it.
    allowLargeFile: task.spec_card === undefined || task.spec_card.allow_large_file === true,
    rules: lint.rules,
    ruleErrors: lint.errors,
    ...(task.edit_slices === undefined ? {} : { editSlices: task.edit_slices }),
    // v0.1.16 audit: a bad verify/agent-lint.json fails closed (LINT_CONFIG_INVALID), touched or not.
  }).filter(finding => finding.code === 'LINT_MISSING_SPEC_LITERAL' || finding.code === 'LINT_CONFIG_INVALID' || touched.has(finding.file))
  if (!commandPassed || findings.length > 0 || touched.size === 0) return findings
  const targets = new Set(changed.map(file => file.path))
  return (await fastTscCheck(cwd, task.verify_cmd, IN_LOOP_TSC_TIMEOUT_MS)).filter(finding => targets.has(finding.file.replace(/^\.\//, '')))
}

async function runVerify(session: Session): Promise<string> {
  const task = session.request.task
  if (task === undefined || task.verify_cmd.trim() === '') throw new CswarmError('NO_VERIFY_CMD', 'this task has no verify_cmd; finish with the final packet, or report_blocker kind contradictory_spec if the change needs a check')
  progress(session, { current_action: `verifying: ${task.verify_cmd}` })
  const fingerprint = editTargetsFingerprint(session.request.cwd, task.edit_targets)
  const seq = session.verifyRuns.length + 1
  const logPath = verifyLogPath(session.request.repoRoot, session.request.agentRunId, seq)
  const run = await runDeterministicCommand({
    cmd: task.verify_cmd,
    cwd: session.request.cwd,
    logPath,
    signal: session.abortController.signal,
    ...toolchainEnv(session.request.cwd, session.request.repoRoot),
  })
  // The raw log holds every byte (0600). The anti-slack check reads it, never the compacted answer.
  const raw = readLogForScan(logPath)
  const vacuous = run.exitCode === 0 ? detectVacuousVerify({ cmd: task.verify_cmd, output: raw, taskMode: taskModeOf(task) }) : { vacuous: false as const }
  // v0.1.16: touched workflows, actions, dependabot.yml and CODEOWNERS pass the $0 workflow audit too.
  const audited = task.edit_targets.filter(path => devopsAuditKind(path) !== undefined)
  const audit = audited.length === 0 ? undefined : auditDevopsFiles(session.request.cwd, audited, { touched: true })
  const commandPassed = run.exitCode === 0 && !vacuous.vacuous && (audit === undefined || audit.blocking === 0)
  const lint = await inLoopLint(session, task, commandPassed)
  const lintCodes = [...new Set(lint.map(finding => finding.code))]
  const passed = commandPassed && lint.length === 0
  session.verifyRuns.push({ cmd: task.verify_cmd, exitCode: run.exitCode, passed, excerpt: run.excerpt, logPath, fingerprint, durationMs: run.durationMs, ...(vacuous.vacuous ? { vacuous: true } : {}), ...(lintCodes.length > 0 ? { lintCodes } : {}) })
  session.editVerify.noteVerify(passed)
  const answer = compactVerifyOutput({ exitCode: run.exitCode, durationMs: run.durationMs, timedOut: run.timedOut, raw, logPath: swarmRelativeLogPath(logPath) })
  const note = vacuous.vacuous
    ? `\nVACUOUS_VERIFY_NO_TESTS: the command exited 0 but ran no test ("${vacuous.marker}"); this run does not count as passing. Add the test at the task's test_seam so verify_cmd runs it.`
    : ''
  const auditNote = audit === undefined || audit.findings.length === 0 ? '' : `\n${formatAuditDigest(audit, 12)}${audit.blocking > 0 ? '\nFix every BLOCK line (or waive it in the file with # cswarm-waive: DEVOPS-0N <reason>), then run_verify again.' : ''}`
  // The rules load from the repo root, once per run: a worker can never fix them from its worktree.
  const configBroken = lintCodes.includes('LINT_CONFIG_INVALID')
  const lintNote =
    lint.length === 0
      ? ''
      : `\n${formatAgentLintFindings(lint)}\n${configBroken ? `${AGENT_LINT_FILE} in the repo root is invalid: report_blocker kind broken_toolchain.` : "Fix every LINT line above (the spec card's literals verbatim, real assertions), then run_verify again."}`
  // v0.1.18 (billing run): a failing test in a file this worker cannot edit is named as such, so no
  // turn goes to a file only a later task (or nobody) may change.
  const ownership = run.exitCode !== 0 && !run.timedOut && session.request.testOwnership !== undefined ? failingOwnershipNote(splitFailingTests(failingTestsOf(stripVerifyNoise(raw)), session.request.testOwnership), session.request.testOwnership.hoist_allowed !== false) : ''
  return `${answer}${note}${auditNote}${lintNote}${ownership === '' ? '' : `\n${ownership}`}`
}

/**
 * diff_worktree (read-only): `git status --short` and `git diff` of the worker's worktree, under an
 * optional path (confined like every other path argument), as a stat with `stat_only`. Linked
 * dependencies stay out (they are in the worktree's info/exclude). Bounded to DIFF_WORKTREE_MAX_BYTES.
 */
async function diffWorktree(session: Session, rawPath: unknown, statOnly: boolean): Promise<string> {
  const prefix = prefixOf(rawPath)
  const cwd = session.request.cwd
  const run = async (args: string[]): Promise<string> => {
    const out = await runGitOp(toolGitOp(cwd, [...args, '--', ...(prefix === '' ? [] : [prefix])]), sessionGitOptions(session, DIFF_WORKTREE_GIT_MAX_BYTES))
    if (out.status !== 0) throw new CswarmError('GIT_FAILED', `git ${args.find(arg => !arg.startsWith('-') && !arg.includes('=')) ?? ''} failed: ${out.stderr.slice(0, 200)}`)
    return out.stdout
  }
  const status = (await run(['-c', 'color.status=false', 'status', '--short', '--untracked-files=all']))
    .split('\n')
    .filter(line => line !== '' && !reservedPath(line.slice(3)))
    .join('\n')
  const diff = await run(statOnly ? ['diff', '--stat', '--no-color'] : ['diff', '--no-color', '--no-ext-diff'])
  progress(session, { current_action: prefix === '' ? 'reviewing its diff' : `reviewing its diff of ${prefix}` })
  const body = `## status\n${status === '' ? '(clean)' : status}\n## ${statOnly ? 'diff --stat' : 'diff'}\n${diff === '' ? '(no tracked changes)' : diff}`
  if (Buffer.byteLength(body, 'utf8') <= DIFF_WORKTREE_MAX_BYTES) return body
  const hint = `\n[truncated at ${DIFF_WORKTREE_MAX_BYTES} bytes: call diff_worktree with path or stat_only]`
  return `${Buffer.from(body, 'utf8').subarray(0, DIFF_WORKTREE_MAX_BYTES - Buffer.byteLength(hint, 'utf8')).toString('utf8').replace(/\uFFFD+$/, '')}${hint}`
}

/**
 * report_blocker: records the blocker and ends the run right after this call answers, so a worker
 * that cannot go on never thrashes through more turns. The engine routes missing_slice to the
 * bounded NEED_CONTEXT retry and every other kind to a wave halt.
 */
function reportBlocker(session: Session, args: { kind: string; summary: string; requested_paths?: string[] }): string {
  if (!(WORKER_BLOCKER_KINDS as readonly string[]).includes(args.kind)) throw new CswarmError('INVALID_BLOCKER', `kind must be one of ${WORKER_BLOCKER_KINDS.join(', ')}`)
  const summary = clipAtWord(args.summary, BLOCKER_SUMMARY_MAX_CHARS)
  if (summary === '') throw new CswarmError('INVALID_BLOCKER', 'summary must say what blocks the task; name the missing file, command or decision in one sentence')
  const paths: string[] = []
  for (const raw of (args.requested_paths ?? []).slice(0, BLOCKER_PATHS_MAX)) {
    const parsed = normalizeRepoPath(typeof raw === 'string' ? raw.trim() : raw, { allowLineRange: true, allowGlobs: false })
    if (parsed.ok && !reservedPath(parsed.filePath)) paths.push(parsed.canonicalSpec)
  }
  // v0.1.18: an out-of-scope blocker names the file(s) the user must add; an edit target is never one.
  if (args.kind === 'out_of_scope') {
    const targets = new Set(session.request.task?.edit_targets ?? [])
    const outside = paths.filter(spec => !targets.has(spec.replace(/:\d+(?:-\d+)?$/, '')))
    if (outside.length === 0) {
      throw new CswarmError(
        'INVALID_BLOCKER',
        paths.length === 0
          ? 'kind out_of_scope needs requested_paths: the file(s) outside your edit_targets the task must change'
          : `${paths.join(', ')} ${paths.length === 1 ? 'is' : 'are'} already your edit target(s): edit ${paths.length === 1 ? 'it' : 'them'}; name only files outside your edit_targets`,
      )
    }
    paths.splice(0, paths.length, ...outside)
  }
  if (session.blocker === undefined) {
    session.blocker = { kind: args.kind as WorkerBlockerKind, summary, requested_paths: [...new Set(paths)] }
    progress(session, { current_action: `blocked: ${args.kind}` })
    setImmediate(() => session.abortController.abort(WORKER_BLOCKER_ABORT_REASON))
  }
  return `BLOCKER_RECORDED: ${args.kind}. Your run ends now; the supervisor takes it from here.`
}

/** v0.1.16: from ORCHESTRATOR_FREEZE_TURN the orchestrator's survey tools close; only finishing ones answer. */
export function orchestratorToolFrozen(role: AgentRole, turn: number, name: ToolName): boolean {
  return role === 'opus_orchestrator' && turn >= ORCHESTRATOR_FREEZE_TURN && name !== 'measure_task' && name !== 'submit_plan' && name !== 'report_plan_blocker'
}

/** report_plan_blocker: the orchestrator stops planning; the engine ends the run NEEDS_USER with 0 workers. */
function reportPlanBlocker(session: Session, args: { code: string; reason: string; missing_items?: string[] }): string {
  if (!(PLAN_BLOCKER_CODES as readonly string[]).includes(args.code)) throw new CswarmError('INVALID_BLOCKER', `code must be one of ${PLAN_BLOCKER_CODES.join(', ')}`)
  const reason = clipAtWord(args.reason, PLAN_BLOCKER_REASON_MAX_CHARS)
  if (reason === '') throw new CswarmError('INVALID_BLOCKER', 'reason must say what the mission lacks, in one or two sentences')
  const missing = (args.missing_items ?? []).map(item => clipAtWord(item, 160)).filter(item => item !== '').slice(0, 10)
  if (session.planBlocker === undefined) {
    session.planBlocker = { code: args.code as PlanBlockerCode, reason, missing_items: missing }
    progress(session, { current_action: `plan blocked: ${args.code}` })
    setImmediate(() => session.abortController.abort(PLAN_BLOCKER_ABORT_REASON))
  }
  return `PLAN_BLOCKER_RECORDED: ${args.code}. Planning ends now; no worker starts and the user is asked.`
}

/** `<repo>/.swarm/logs/verify-<agent_run_id>-<seq>.log`: the raw, uncompacted output of one run_verify. */
export function verifyLogPath(repoRoot: string, agentRunId: string, seq: number): string {
  return join(repoRoot, '.swarm', 'logs', `verify-${agentRunId}-${seq}.log`)
}

function summarizeMeasurement(result: unknown): string {
  if (typeof result !== 'object' || result === null) return canonicalJson(result ?? null)
  const r = result as Record<string, unknown>
  const breakdown = Array.isArray(r.largest_first_breakdown) ? (r.largest_first_breakdown as Record<string, unknown>[]).slice(0, 6).map(piece => ({ spec: piece.spec, tokens: piece.tokens })) : []
  const imports = Array.isArray(r.unlisted_imports) ? (r.unlisted_imports as Record<string, unknown>[]).slice(0, 5).map(item => ({ path: item.path, bytes: item.bytes })) : []
  return canonicalJson({
    verdict: r.verdict,
    ...(r.receipt_hash === undefined ? {} : { receipt_hash: r.receipt_hash }),
    measured_initial: r.measured_initial,
    max_initial_allowed: r.max_initial_allowed,
    ...(r.over_by === undefined ? {} : { over_by: r.over_by }),
    // v0.2 E7.2 (#62): a task-level MUST_SPLIT names its refusals (code and fix), never a thrown error.
    ...(Array.isArray(r.refusals) ? { refusals: r.refusals } : {}),
    largest_first_breakdown: breakdown,
    unlisted_imports: imports,
    warnings: Array.isArray(r.warnings) ? (r.warnings as unknown[]).slice(0, 3) : [],
  })
}

async function measure(session: Session, candidate: Record<string, unknown>): Promise<string> {
  const tools = session.request.orchestrator
  if (tools === undefined) throw new CswarmError('NO_PLANNER', 'measure_task is not available to this agent')
  progress(session, { current_action: `measuring ${typeof candidate.task_id === 'string' ? candidate.task_id : 'a candidate'}` })
  const result = await tools.measureTask(candidate)
  const r = (result ?? {}) as Record<string, unknown>
  const id = typeof candidate.task_id === 'string' ? candidate.task_id : undefined
  if (id !== undefined) {
    if (r.verdict === 'ADMIT' && typeof r.receipt_hash === 'string') session.admitted.set(id, { ...candidate, receipt_hash: r.receipt_hash })
    else session.admitted.delete(id)
  }
  return summarizeMeasurement(result)
}

/** v0.1.17 live gate: the fields a budget receipt signs (manifest hash, spec_card_sha256, edit_slices_sha256). */
export const RECEIPT_BOUND_FIELDS = [...BUDGET_MANIFEST_FIELDS, 'spec_card', 'edit_slices'] as const

/** v0.2 E7.3 (#63): what one submit_plan entry holds: a reference to an ADMIT receipt, and the task's dependencies. */
export const PLAN_REF_FIELDS = ['task_id', 'receipt_hash', 'depends_on'] as const

/** The session's receipt map, seeded with the candidates an earlier run of this planning admitted. */
function seededReceipts(admitted: readonly Record<string, unknown>[] | undefined): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>()
  for (const item of admitted ?? []) if (typeof item.task_id === 'string' && typeof item.receipt_hash === 'string') out.set(item.task_id, item)
  return out
}

export type PlanRefIssue = { code: 'PLAN_REF_NOT_MEASURED' | 'PLAN_REF_STALE_RECEIPT' | 'PLAN_REF_UNMEASURED_FIELD'; task_id: string; field?: string; message: string }

const shortHash = (value: unknown): string => (typeof value === 'string' ? value.slice(0, 12) : JSON.stringify(value) ?? 'none')

/**
 * v0.2 E7.3 (#63, audit F27): submit_plan's references resolved to the candidates measure_task
 * admitted, so the plan never re-sends a task's JSON. Each entry names a task_id and the receipt_hash
 * its latest ADMIT returned; depends_on (unsigned) may be given to rewire it. Any other field that
 * differs from what was measured was edited after ADMIT: it is refused naming the field (re-measure
 * it), never silently reverted to the measured value. Throws PLAN_REFS_REFUSED listing every issue.
 */
export function resolvePlanRefs(admitted: ReadonlyMap<string, Record<string, unknown>>, refs: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const issues: PlanRefIssue[] = []
  const tasks: Record<string, unknown>[] = []
  for (const ref of refs) {
    const id = typeof ref.task_id === 'string' ? ref.task_id : String(ref.task_id)
    const measured = admitted.get(id)
    if (measured === undefined) {
      issues.push({ code: 'PLAN_REF_NOT_MEASURED', task_id: id, message: `${id} has no ADMIT receipt in this planning: measure_task it, then submit its receipt_hash` })
      continue
    }
    if (measured.receipt_hash !== ref.receipt_hash) {
      issues.push({ code: 'PLAN_REF_STALE_RECEIPT', task_id: id, field: 'receipt_hash', message: `${id}: receipt_hash ${shortHash(ref.receipt_hash)} is not its latest ADMIT (${shortHash(measured.receipt_hash)}); submit the latest one` })
      continue
    }
    const edited = Object.keys(ref)
      .filter(key => !(PLAN_REF_FIELDS as readonly string[]).includes(key))
      .filter(key => canonicalJson(ref[key] ?? null) !== canonicalJson(measured[key] ?? null))
      .sort()
    for (const field of edited) {
      issues.push({ code: 'PLAN_REF_UNMEASURED_FIELD', task_id: id, field, message: `${id}.${field} differs from the candidate measure_task admitted: measure_task the edited ${id}, then submit its new receipt_hash` })
    }
    if (edited.length > 0) continue
    tasks.push(ref.depends_on === undefined ? { ...measured } : { ...measured, depends_on: ref.depends_on })
  }
  if (issues.length > 0) {
    throw new CswarmError('PLAN_REFS_REFUSED', `${issues.length} submit_plan reference(s) refused: ${issues.map(issue => `${issue.code}: ${issue.message}`).join('; ')}`, { issues })
  }
  return tasks
}

async function plan(session: Session, refs: Record<string, unknown>[]): Promise<string> {
  const tools = session.request.orchestrator
  if (tools === undefined) throw new CswarmError('NO_PLANNER', 'submit_plan is not available to this agent')
  progress(session, { current_action: `planning waves for ${refs.length} task(s)` })
  try {
    let tasks: Record<string, unknown>[]
    try {
      tasks = resolvePlanRefs(session.admitted, refs)
    } catch (error) {
      if (error instanceof CswarmError) await Promise.resolve(tools.onRefused?.(refs, error)).catch(() => undefined)
      throw error
    }
    const result = await tools.planWaves(tasks)
    session.planned = true
    return canonicalJson({ ok: true, result })
  } catch (error) {
    if (error instanceof CswarmError) return canonicalJson({ ok: false, error: { code: error.code, message: error.message, details: error.details ?? null } })
    throw error
  }
}

const pathArg = z.string().min(1).describe("Repo-relative POSIX path (e.g. 'src/index.ts'); no leading '/', no '..', nothing in .swarm/ or .git/.")
const lineArg = (what: string) => z.number().int().min(1).describe(`${what} line, 1-indexed, inclusive.`)
const idList = (what: string) => z.array(z.string()).describe(what)

/**
 * A candidate task as measure_task reads it: the five budget fields plus the rest of the task.
 * Loose, so an unknown field reaches the budgeter's own validator, which names it.
 */
const candidateShape = {
  task_id: z.string().describe('Task slug, e.g. "T1" (no dots, slashes or spaces).').optional(),
  title: z.string().describe('One-line task title.').optional(),
  tier: z.enum(['haiku', 'sonnet']).describe('"haiku" (read-only) or "sonnet" (edits).'),
  read_only_refs: z.array(z.string()).describe("Repo-relative paths the worker reads, optionally 'path:start-end'."),
  edit_targets: z.array(z.string()).describe('Repo-relative files the worker may edit ([] for haiku).'),
  contract: z.string().describe('What the worker must deliver, specifically.'),
  verify_cmd: z.string().describe('Command proving the task (required non-empty for sonnet).'),
  depends_on: idList('Task ids this task waits for.').optional(),
  satisfies_outcomes: idList('OC-* ids this task satisfies.').optional(),
  produces_proofs: idList('PR-* ids this task produces.').optional(),
  exclusive_resources: idList('Resources no other task in the same wave may hold.').optional(),
  upstream_creations: z.array(z.string()).describe('Files an upstream task creates that this task reads.').optional(),
  pickup_branch: z.string().optional(),
  pickup_pr: z.string().optional(),
  receipt_hash: z.string().describe("The receipt_hash measure_task answered ADMIT with, unchanged.").optional(),
  task_mode: z.enum(TASK_MODES as [string, ...string[]]).describe('How the worker proves it: feature (default), bugfix, refactor or wiring.').optional(),
  test_seam: z.string().max(TEST_SEAM_MAX_CHARS).describe('The public interface the tests cross: API, CLI, endpoint or package boundary.').optional(),
  spec_card: z.object({}).loose().describe('Rule 2c card; the worker gets it as <SPEC_CARD>. verbatim_literals: only the mission literals this task\'s own edited files must contain. boundary_matrix rows {case,input,expected,kind?}: kind "on_point" | "off_point" (or on_point/on-point/on point anywhere in the row) marks a threshold side; else >= 2 rows with distinct input and expected.').optional(),
}
const candidateArg = z.object(candidateShape).loose()
/** v0.2 E7.3 (#63): one submit_plan entry. Loose, so a resent field reaches resolvePlanRefs, which names it. */
const planRefArg = z
  .object({
    task_id: z.string().min(1).describe('The task_id measure_task admitted.'),
    receipt_hash: z.string().min(1).describe('The receipt_hash of its latest ADMIT, unchanged.'),
    depends_on: idList('Task ids this task waits for.').optional(),
  })
  .loose()
/** Candidates one batched measure_task call takes. */
export const MEASURE_BATCH_MAX = 12

/** One typed adapter: the SDK validates args against `inputSchema` before calling the handler. */
function defineTool<A>(name: ToolName, description: string, inputSchema: Record<string, z.ZodType>, handler: (args: A) => Promise<CallToolResult>): SdkMcpToolDefinition {
  return { name, description, inputSchema, handler: handler as unknown as SdkMcpToolDefinition['handler'] } as SdkMcpToolDefinition
}

/** The tool definitions one role gets, each closing over the session. */
export function buildSessionTools(session: Session): SdkMcpToolDefinition[] {
  const role = session.request.role
  const names = ROLE_TOOLS[role].filter(name => name !== 'read_staging_slice' || session.request.allowStagingSlices === true)
  const defs: Record<ToolName, () => SdkMcpToolDefinition> = {
    read_slice: () =>
      defineTool('read_slice', TOOL_DESCRIPTIONS.read_slice, { path: pathArg, start_line: lineArg('First').optional(), end_line: lineArg('Last').optional() }, async (args: { path: string; start_line?: number; end_line?: number }) =>
        guarded(session, 'read_slice', () => sliceFor(session, resolveForRead(session.request.cwd, args.path, session.request.repoRoot), args.start_line, args.end_line))),
    read_staging_slice: () =>
      defineTool('read_staging_slice', 'Read lines start_line..end_line (1-indexed, inclusive) of a file in the staging tree.', { path: pathArg, start_line: lineArg('First'), end_line: lineArg('Last') }, async (args: { path: string; start_line: number; end_line: number }) =>
        guarded(session, 'read_staging_slice', () => sliceFor(session, resolveForRead(session.request.cwd, args.path, session.request.repoRoot), args.start_line, args.end_line))),
    grep_repo: () =>
      defineTool('grep_repo', TOOL_DESCRIPTIONS.grep_repo, { pattern: z.string().min(1).describe('JavaScript regular expression.'), path_prefix: pathArg.optional() }, async (args: { pattern: string; path_prefix?: string }) => guarded(session, 'grep_repo', () => grep(session, args.pattern, args.path_prefix))),
    list_files: () =>
      defineTool('list_files', TOOL_DESCRIPTIONS.list_files, { path_prefix: pathArg.optional() }, async (args: { path_prefix?: string }) => guarded(session, 'list_files', () => listFiles(session, args.path_prefix))),
    surgical_edit: () =>
      defineTool('surgical_edit', TOOL_DESCRIPTIONS.surgical_edit, { path: pathArg, old_text: z.string().min(1).describe('The exact text to replace.'), new_text: z.string().describe('The replacement text.'), replace_all: z.boolean().describe('Replace every occurrence (default false).').optional() }, async (args: { path: string; old_text: string; new_text: string; replace_all?: boolean }) => guarded(session, 'surgical_edit', () => surgicalEdit(session, args))),
    write_target: () =>
      defineTool('write_target', TOOL_DESCRIPTIONS.write_target, { path: pathArg, content: z.string().describe('The whole new file content.') }, async (args: { path: string; content: string }) => guarded(session, 'write_target', () => writeTarget(session, args))),
    run_verify: () =>
      defineTool('run_verify', TOOL_DESCRIPTIONS.run_verify, {}, async () => guarded(session, 'run_verify', () => runVerify(session))),
    diff_worktree: () =>
      defineTool('diff_worktree', TOOL_DESCRIPTIONS.diff_worktree, { path: pathArg.optional(), stat_only: z.boolean().optional() }, async (args: { path?: string; stat_only?: boolean }) =>
        guarded(session, 'diff_worktree', () => diffWorktree(session, args.path, args.stat_only === true))),
    gh_read: () =>
      defineTool(
        'gh_read',
        GH_READ_DESCRIPTION,
        { args: z.array(z.string()).min(1).max(64).describe('gh arguments, e.g. ["run","view","123","--log-failed"].'), gh_user: z.string().optional(), repo: z.string().optional() },
        async (args: { args: string[]; gh_user?: string; repo?: string }) =>
          guarded(session, 'gh_read', async () => {
            progress(session, { current_action: `gh ${args.args.slice(0, 3).join(' ')}` })
            const out = await runGhRead({ repoRoot: session.request.repoRoot, args: args.args, ghUser: args.gh_user, repo: args.repo })
            if (!out.ok) throw new CswarmError(out.code, [out.message, out.output, out.hint].filter(part => part !== undefined && part !== '').join('\n'))
            return out.output === '' ? '(gh printed nothing)' : out.output
          }),
      ),
    report_blocker: () =>
      defineTool(
        'report_blocker',
        TOOL_DESCRIPTIONS.report_blocker,
        { kind: z.enum(WORKER_BLOCKER_KINDS as unknown as [string, ...string[]]), summary: z.string().min(1).max(2_000), requested_paths: z.array(z.string()).max(50).optional() },
        async (args: { kind: string; summary: string; requested_paths?: string[] }) => guarded(session, 'report_blocker', () => reportBlocker(session, args)),
      ),
    measure_task: () =>
      defineTool(
        'measure_task',
        "Measure candidate tasks' exact turn-1 context at the staging head: ADMIT with receipt_hash, or MUST_SPLIT with over_by and the largest pieces. Pass every candidate in candidates for one call.",
        { candidate: candidateArg.describe('One candidate task.').optional(), candidates: z.array(candidateArg).min(1).max(MEASURE_BATCH_MAX).describe('Every candidate task, measured in one call.').optional() },
        async (args: { candidate?: Record<string, unknown>; candidates?: Record<string, unknown>[] }) =>
          guarded(session, 'measure_task', async () => {
            const list = [...(args.candidate === undefined ? [] : [args.candidate]), ...(args.candidates ?? [])]
            if (list.length === 0) throw new CswarmError('USAGE', 'give candidate or candidates')
            if (list.length === 1) return measure(session, list[0] as Record<string, unknown>)
            const out: string[] = []
            for (const candidate of list) out.push(`${typeof candidate.task_id === 'string' ? candidate.task_id : '?'}: ${await measure(session, candidate).catch(error => `${error instanceof CswarmError ? error.code : 'ERROR'}: ${messageOf(error)}`)}`)
            return out.join('\n')
          }),
      ),
    read_ticket: () =>
      defineTool(
        'read_ticket',
        `A hydrated ticket's full body (stored untruncated): at most ${READ_TICKET_PAGE_CHARS} chars from offset; a page that stops short names the next offset.`,
        { n: z.number().int().positive().describe('The ticket number.'), offset: z.number().int().min(0).describe('First char (default 0).').optional(), max_chars: z.number().int().positive().describe(`At most ${READ_TICKET_PAGE_CHARS}.`).optional() },
        async (args: { n: number; offset?: number; max_chars?: number }) =>
          guarded(session, 'read_ticket', () => readTicketPage(session.request.repoRoot, session.request.missionId, args.n, args.offset, args.max_chars)),
      ),
    report_plan_blocker: () =>
      defineTool(
        'report_plan_blocker',
        'Stop planning before any worker starts and hand the mission back to the user.',
        { code: z.enum(PLAN_BLOCKER_CODES as unknown as [string, ...string[]]), reason: z.string().min(1).max(2_000), missing_items: z.array(z.string()).max(20).optional() },
        async (args: { code: string; reason: string; missing_items?: string[] }) => guarded(session, 'report_plan_blocker', () => reportPlanBlocker(session, args)),
      ),
    submit_plan: () =>
      defineTool(
        'submit_plan',
        'Submit the plan by reference: one entry per task, its task_id and the receipt_hash its latest measure_task ADMIT returned, plus depends_on. The engine plans each task exactly as measured, verifies receipts, coverage and dependencies, packs the waves and writes the board. Change anything else in a task: measure_task it again first. A one_way task editing JS and non-JS files needs a test file in its edit_targets, a test-runner verify_cmd or a PR-* only it produces. Each spec_card.verbatim_literals holds only the literals the files of that task must contain.',
        { tasks: z.array(planRefArg).min(1).describe('Every task of the plan, by reference.') },
        async (args: { tasks: Record<string, unknown>[] }) => guarded(session, 'submit_plan', () => plan(session, args.tasks)),
      ),
  }
  return names.map(name => defs[name]())
}

// ---------------------------------------------------------------------------------------------
// The SDK transport

export type McpServerFactory = (name: string, tools: SdkMcpToolDefinition[]) => McpServerConfig | Promise<McpServerConfig>

export type SdkAgentTransportOptions = {
  /** For offline tests: a fake `query`. Defaults to the Agent SDK's. */
  sdkQueryFn?: SdkQueryFn
  /** For offline tests: how the tool list becomes an MCP server. Defaults to createSdkMcpServer. */
  mcpServerFactory?: McpServerFactory
  policyPath?: string
  policy?: BudgetPolicy
  now?: () => Date
  /** For offline tests: the clock of the run's deadline and idle window (runtime/agent-activity). */
  activityClock?: ActivityClock
}

/** Allows a call only when it names one of this run's registered `mcp__cswarm-tools__*` tools. */
export function checkAgentToolName(registered: readonly string[], toolName: string): { allow: true } | { allow: false; reason: string } {
  if (toolName.startsWith(CSWARM_TOOL_NAME_PREFIX) && registered.includes(toolName.slice(CSWARM_TOOL_NAME_PREFIX.length))) return { allow: true }
  return { allow: false, reason: `only ${registered.map(name => CSWARM_TOOL_NAME_PREFIX + name).join(', ') || 'no tools'} may run here; ${JSON.stringify(toolName)} is refused` }
}

/**
 * The only tool gate: `allowedTools` pre-approves the registered tools, so a `canUseTool`
 * callback would never be asked about them (CLAUDE_SDK_CAN_USE_TOOL_SHADOWED). The hook sees
 * every call and denies anything but this run's own `mcp__cswarm-tools__*` tools.
 */
export function preToolUseHook(registered: readonly string[], cwd?: string): HookCallback {
  return async input => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    const decision = checkAgentToolName(registered, input.tool_name)
    const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } })
    if (!decision.allow) return deny(decision.reason)
    const write = checkDependencyWrite(input.tool_name, (input as { tool_input?: unknown }).tool_input, cwd)
    return write.allow ? {} : deny(write.reason)
  }
}

/**
 * surgical_edit / write_target on a path inside node_modules/ or vendor/ is refused before the
 * tool runs: by its spelling, and (given the worktree) by its realpath, so `lib/link/x.js` where
 * `lib/link` points into a dependency tree is refused too.
 */
export function checkDependencyWrite(toolName: string, toolInput: unknown, cwd?: string): { allow: true } | { allow: false; reason: string } {
  if (toolName !== `${CSWARM_TOOL_NAME_PREFIX}surgical_edit` && toolName !== `${CSWARM_TOOL_NAME_PREFIX}write_target`) return { allow: true }
  const raw = typeof toolInput === 'object' && toolInput !== null ? (toolInput as { path?: unknown }).path : undefined
  if (typeof raw !== 'string') return { allow: true }
  const path = raw.trim()
  const refuse = { allow: false as const, reason: `${path} is inside a dependency tree (node_modules/ or vendor/); dependencies are never edited` }
  if (isDependencyPath(path)) return refuse
  if (cwd !== undefined && realDependencyPath(cwd, path)) return refuse
  return { allow: true }
}

/** Does `path` (repo-relative to `cwd`) resolve, through its nearest existing ancestor, into a dependency tree? */
export function realDependencyPath(cwd: string, path: string): boolean {
  try {
    const root = realpathSync(cwd)
    let probe = join(root, ...path.replace(/^\.\//, '').split('/'))
    while (probe !== root && !exists(probe)) probe = dirname(probe)
    const real = realpathSync(probe)
    const rel = relative(root, real).split(sep).join('/')
    if (rel !== '' && !rel.startsWith('..') && isDependencyPath(`${rel}/x`)) return true
    for (const dir of DEPENDENCY_DIRS) {
      let target: string
      try {
        target = realpathSync(join(root, dir))
      } catch {
        continue
      }
      if (real === target || real.startsWith(target + sep)) return true
    }
    return false
  } catch {
    return false
  }
}

/** Does the answer hold the packet this role must end with? */
function hasFinalPacket(role: AgentRole, finalText: string, taskId: string | undefined): boolean {
  if (role === 'haiku_grunt' || role === 'sonnet_coder') return capResultPacket(finalText, taskId ?? 'task', '.swarm/logs').ok
  const packet = extractJsonObject(finalText)
  return typeof packet === 'object' && packet !== null
}

export class SdkAgentTransport implements AgentTransport {
  private readonly options: SdkAgentTransportOptions

  constructor(options: SdkAgentTransportOptions = {}) {
    this.options = options
  }

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    const policy = this.options.policy ?? loadPolicy(this.options.policyPath).policy
    const now = this.options.now ?? (() => new Date())
    const startedAt = now().toISOString()
    const abortController = new AbortController()
    const onOuterAbort = (): void => abortController.abort('ABORTED')
    if (request.signal?.aborted === true) abortController.abort('ABORTED')
    else request.signal?.addEventListener('abort', onOuterAbort, { once: true })

    if (ROLE_TIER[request.role] !== request.prompt.tier) throw new CswarmError('USAGE', `role ${request.role} runs at tier ${ROLE_TIER[request.role]}, not ${request.prompt.tier}`)
    const breaker = new CircuitBreaker({ policy, tier: request.prompt.tier, agentRunId: request.agentRunId, repoRoot: request.repoRoot, abortController })
    const maxTurns = request.maxTurns ?? breaker.limits.maxTurns
    const session: Session = { request, breaker, abortController, verifyRuns: [], editVerify: new EditVerifyTracker(), reads: new ReadLedger(), admitted: seededReceipts(request.orchestrator?.admitted), planned: false, startedMs: Date.parse(startedAt), ...(maxTurns === undefined ? {} : { maxTurns }) }
    const tools = buildSessionTools(session)
    const registered = tools.map(tool => tool.name)
    const factory: McpServerFactory =
      this.options.mcpServerFactory ?? (async (name, list) => (await import('@anthropic-ai/claude-agent-sdk')).createSdkMcpServer({ name, version: '1.0.0', tools: list }))
    const server = await factory(CSWARM_MCP_SERVER, tools)

    const sdkOptions: Options = {
      model: request.prompt.model,
      effort: request.prompt.effort,
      systemPrompt: request.prompt.systemPrompt,
      ...(maxTurns === undefined ? {} : { maxTurns }),
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      includePartialMessages: true,
      // Never the worktree: see agentCwdOf. Tools still resolve against request.cwd.
      cwd: ensureAgentCwd(request.repoRoot),
      env: buildAgentChildEnv(request.repoRoot),
      abortController,
      tools: [],
      allowedTools: registered.map(name => CSWARM_TOOL_NAME_PREFIX + name),
      disallowedTools: [...DISALLOWED_BUILTIN_TOOLS],
      mcpServers: { [CSWARM_MCP_SERVER]: server },
      hooks: { PreToolUse: [{ hooks: [preToolUseHook(registered, request.cwd)] }] },
    }

    const meter = new UsageMeter()
    const prompt = new PromptStream()
    prompt.push(request.prompt.userMessage)
    let wrapUpSent = false
    let wrapUpExceeded = false
    let lastResult: Record<string, unknown> | undefined
    let finalText = ''
    let failure: string | undefined

    const emit = (event: Omit<AgentUsageEvent, 'type' | 'at' | 'mission_id' | 'agent_run_id' | 'role' | 'tier' | 'primary_model' | 'wave' | 'task_title' | 'soft_cap' | 'hard_cap' | 'turn' | 'step_context_tokens'>): void => {
      const turn = maxTurns === undefined ? breaker.currentTurn : Math.min(breaker.currentTurn, maxTurns)
      const full: AgentUsageEvent = {
        type: 'AGENT_USAGE',
        at: now().toISOString(),
        mission_id: request.missionId,
        agent_run_id: request.agentRunId,
        role: request.ledgerRole,
        tier: request.prompt.tier,
        primary_model: request.prompt.model,
        wave: request.wave,
        ...(request.taskId === undefined ? {} : { task_id: request.taskId }),
        task_title: cleanTitle(request.taskTitle),
        turn,
        ...(maxTurns === undefined ? {} : { max_turns: maxTurns }),
        step_context_tokens: breaker.stepContextTokens,
        soft_cap: breaker.limits.softCap,
        hard_cap: breaker.limits.hardCap,
        ...event,
      }
      try {
        request.onUsage?.(full)
      } catch {
        // A usage sink never breaks the agent.
      }
    }

    // v0.2 (#34): the agent activity's token budget hears the run's spend on every usage event.
    let reportTokens: ((total: number) => void) | undefined
    const onStepUsage = (id: string, usage: StepUsage & { output_tokens?: unknown }, outputOnly: boolean): void => {
      meter.record(id, usage, outputOnly)
      const spent = meter.totals()
      reportTokens?.(spent.fresh_input_tokens + spent.cache_read_input_tokens + spent.cache_creation_input_tokens + spent.output_tokens)
      if (!outputOnly) breaker.observeUsage(usage)
      const snapshot = breaker.snapshot()
      progress(session, { turn: maxTurns === undefined ? snapshot.turns_completed : Math.min(snapshot.turns_completed, maxTurns), step_context_tokens: snapshot.step_context_tokens, peak_step_context_tokens: snapshot.peak_step_context_tokens })
      if (!breaker.isHardCapped) emit({ accounting_source: 'LIVE_STREAM_ESTIMATE', lifecycle_status: 'ACTIVE', delta: meter.takeDelta() })
    }

    const queryFn: SdkQueryFn = this.options.sdkQueryFn ?? (await import('@anthropic-ai/claude-agent-sdk')).query
    // v0.2 (#18): the run is an agent activity. Past its role's deadline or idle window the query is
    // aborted and the stream abandoned; what streamed so far becomes the PARTIAL_ON_ABORT record.
    // v0.2 (#34): a worker's deadline is its tier's maxWallSec, and its tier's maxTokens stops it the same way.
    const limits = agentActivityLimits(request.role, policy)
    session.clockBudgetSec = limits.deadlineMs / 1000
    const activity = await runAgentActivity({ key: request.agentRunId, ...limits, ...(this.options.activityClock === undefined ? {} : { clock: this.options.activityClock }) }, async ctx => {
      const onStop = (): void => abortController.abort(ctx.signal.reason)
      ctx.signal.addEventListener('abort', onStop, { once: true })
      session.keepAlive = ctx.keepAlive
      reportTokens = ctx.tokens
      try {
        const stream = queryFn({ prompt, options: sdkOptions })
        for await (const raw of untilAborted(stream as AsyncIterable<unknown>, abortController.signal)) {
          ctx.heartbeat()
          if (abortController.signal.aborted) break
          const message = raw as Record<string, unknown>
          if (message.type === 'stream_event' && message.parent_tool_use_id == null) {
            const event = message.event as Record<string, unknown> | undefined
            if (event?.type === 'message_start') {
              const msg = event.message as { id?: unknown; usage?: StepUsage } | undefined
              const id = String(msg?.id ?? `req-${breaker.currentTurn + 1}`)
              if (breaker.beginStep(id) === 'TERMINATE') {
                wrapUpExceeded = true
                abortController.abort(WRAP_UP_EXCEEDED_ABORT_REASON)
                break
              }
              onStepUsage(id, msg?.usage ?? {}, false)
            } else if (event?.type === 'message_delta') {
              const usage = (event.usage ?? {}) as StepUsage & { output_tokens?: unknown }
              const id = meter.lastId
              if (id !== undefined) onStepUsage(id, usage, usage.input_tokens === undefined)
            }
          } else if (message.type === 'assistant' && message.parent_tool_use_id == null) {
            const msg = message.message as { id?: unknown; usage?: StepUsage & { output_tokens?: unknown } } | undefined
            if (msg?.usage !== undefined) {
              const id = String(msg.id ?? `req-${breaker.currentTurn + 1}`)
              if (breaker.beginStep(id) === 'TERMINATE') {
                wrapUpExceeded = true
                abortController.abort(WRAP_UP_EXCEEDED_ABORT_REASON)
                break
              }
              onStepUsage(id, msg.usage, false)
            }
          } else if (message.type === 'result') {
            lastResult = message
            finalText = typeof message.result === 'string' ? message.result : ''
            const needsWrapUp = breaker.isSoftCapped && !breaker.isHardCapped && !wrapUpSent && !hasFinalPacket(request.role, finalText, request.taskId)
            if (needsWrapUp) {
              wrapUpSent = true
              prompt.push(softCapWrapUpMessage(request.role))
            } else {
              prompt.close()
            }
          }
          if (breaker.isHardCapped || breaker.isFastFailed) break
        }
      } catch (error) {
        if (!abortController.signal.aborted) failure = messageOf(error)
      } finally {
        prompt.close()
        request.signal?.removeEventListener('abort', onOuterAbort)
        ctx.signal.removeEventListener('abort', onStop)
        delete session.keepAlive
      }
    })
    const stopped = activity.stopped

    const reason = abortController.signal.aborted ? String(abortController.signal.reason ?? '') : ''
    let outcome: AgentOutcome
    if (breaker.isHardCapped || reason === HARD_CAP_ABORT_REASON) outcome = 'HARD_CAPPED'
    else if (breaker.isFastFailed) outcome = 'NEED_CONTEXT'
    else if (session.blocker !== undefined) outcome = session.blocker.kind === 'missing_slice' ? 'NEED_CONTEXT' : 'FAILED'
    else if (session.planBlocker !== undefined) outcome = 'FAILED'
    else if (wrapUpExceeded) outcome = 'SOFT_CAPPED'
    else if (abortController.signal.aborted) outcome = 'ABORTED'
    else if (failure !== undefined || lastResult === undefined) outcome = 'FAILED'
    else if (lastResult.subtype !== 'success' || lastResult.is_error === true) outcome = 'FAILED'
    else if (breaker.isSoftCapped) outcome = 'SOFT_CAPPED'
    else outcome = 'COMPLETED'
    // v0.2 (#19): the CLI reports an API error it gave up on (429, 529, overloaded) as an error result,
    // not a throw. When its text is TRANSIENT it is the run's error, so the run is retried.
    const resultText = typeof lastResult?.result === 'string' ? lastResult.result : ''
    const apiError = failure === undefined && outcome === 'FAILED' && session.blocker === undefined && session.planBlocker === undefined && resultText !== '' && classify(resultText).class === ErrorClass.TRANSIENT ? resultText.slice(0, 2_000) : undefined

    const snapshot = breaker.snapshot()
    const finishedAt = now().toISOString()
    const base = { request, turns: snapshot.turns_completed, peak: snapshot.peak_step_context_tokens, softCap: breaker.limits.softCap, hardCap: breaker.limits.hardCap, ...(maxTurns === undefined ? {} : { maxTurns }), startedAt, finishedAt }
    let ledgerEntry: AgentTokenLedgerEntry
    const reconcile = lastResult !== undefined && outcome !== 'HARD_CAPPED' && !abortController.signal.aborted
    if (reconcile) {
      // Authoritative: modelUsage over every model key REPLACES the live estimate (never added to it).
      let modelUsage = sanitizeModelUsage((lastResult as Record<string, unknown>).modelUsage)
      if (Object.keys(modelUsage).length === 0) {
        const t = meter.totals()
        modelUsage = { [request.prompt.model]: { inputTokens: t.fresh_input_tokens, outputTokens: t.output_tokens, cacheReadInputTokens: t.cache_read_input_tokens, cacheCreationInputTokens: t.cache_creation_input_tokens } }
      }
      if (modelUsage[request.prompt.model] === undefined) modelUsage[request.prompt.model] = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
      const counts = ledgerCountsFromModelUsage(modelUsage, request.prompt.model)
      const lifecycle: LedgerLifecycleStatus = outcome === 'FAILED' ? 'FAILED' : outcome === 'SOFT_CAPPED' ? 'SOFT_CAPPED' : 'DONE'
      ledgerEntry = buildLedgerEntry({ ...base, counts: counts.totals, auxiliaryByModel: counts.auxiliaryByModel, source: 'RECONCILED_MODEL_USAGE', lifecycle })
      emit({ accounting_source: 'RECONCILED_MODEL_USAGE', lifecycle_status: lifecycle, model_usage: modelUsage })
    } else {
      // Killed mid-stream: keep what streamed so far.
      const lifecycle: LedgerLifecycleStatus = outcome === 'HARD_CAPPED' ? 'HARD_CAPPED' : outcome === 'FAILED' ? 'FAILED' : 'ABORTED'
      ledgerEntry = buildLedgerEntry({ ...base, counts: meter.totals(), source: 'PARTIAL_ON_ABORT', lifecycle })
      emit({ accounting_source: 'PARTIAL_ON_ABORT', lifecycle_status: lifecycle, delta: meter.takeDelta() })
    }

    let packet: unknown = extractJsonObject(finalText)
    if (outcome === 'NEED_CONTEXT' && (request.role === 'haiku_grunt' || request.role === 'sonnet_coder')) {
      const missing = session.blocker === undefined ? snapshot.missing_files : [...new Set([...snapshot.missing_files, ...session.blocker.requested_paths])]
      packet = { status: 'NEED_CONTEXT', files_changed: [], verify: { cmd: '', exit_code: null, passed: false, summary: '' }, notes: session.blocker === undefined ? 'unplanned-read budget exhausted' : 'report_blocker: missing_slice', missing_files: missing }
    }
    return {
      outcome,
      finalText,
      ...(packet === undefined ? {} : { packet }),
      ledgerEntry,
      breaker: snapshot,
      ...(request.role === 'sonnet_coder' ? { verifyRuns: session.verifyRuns, editVerify: session.editVerify.ledger() } : {}),
      ...(snapshot.missing_files.length > 0 ? { missingFiles: snapshot.missing_files } : {}),
      ...(session.blocker === undefined ? {} : { blocker: session.blocker }),
      ...(session.planBlocker === undefined ? {} : { planBlocker: session.planBlocker }),
      ...(request.role === 'opus_orchestrator' ? { admitted: [...session.admitted.values()], planned: session.planned } : {}),
      ...(failure !== undefined ? { error: failure } : apiError !== undefined ? { error: apiError } : stopped !== undefined && outcome === 'ABORTED' ? { error: stopText(stopped), activityStop: stopped } : {}),
    }
  }
}
