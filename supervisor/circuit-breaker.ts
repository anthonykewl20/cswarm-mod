// Deterministic, transport-agnostic 2-stage context and I/O circuit breaker for one agent run.
//
// Gating number: the context occupancy of ONE model request,
//   step_context_tokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens,
// never the cumulative billed tokens (those come from the SDK result's modelUsage, for the ledger).
//
// - Stage 1, soft cap: mutating, verify and planning tools lock (SOFT_CAP_LOCKOUT); one terse
//   wrap-up turn may flush the final packet; a second request after the soft cap terminates.
// - Stage 2, hard cap: the run is aborted on the spot ('HARD_CAP_BREACH'), terminal HARD_CAPPED.
// - Tool output: every tool result of one assistant turn shares ONE maxToolResultPerTurn budget;
//   anything over it is spilled to `.swarm/logs/` and replaced by a bounded head+tail excerpt.
// - Unplanned reads: pre-injected slices are free; any other read meters ceil(bytes / 2) tokens
//   against extraReadBudget, and the read that would overrun it is denied and fast-fails the run
//   to NEED_CONTEXT, so the worker never guesses.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { normalizeRepoPath } from '../shared/canonical'
import { FIX_DISPOSITIONS_MAX, FIX_DISPOSITION_REF_MAX_CHARS, FIX_DISPOSITION_SUMMARY_MAX_CHARS, RESULT_NOTES_MAX_CHARS, RESULT_NOTES_MAX_TOKENS, RESULT_SIGNAL_MAX_CHARS, RESULT_SIGNAL_MAX_ITEMS, RESULT_STATUSES, estimateTokens } from '../shared/schemas'
import type { BudgetPolicy, FixDisposition, ResultPacket, ResultStatus } from '../shared/schemas'
import { extractJsonObject } from './scout-runner'
import { CswarmError, ensureSwarmRoot } from './support'

export type BreakerTier = 'haiku' | 'sonnet' | 'opus_orchestrator' | 'opus_reviewer'
export const BREAKER_TIERS: readonly BreakerTier[] = ['haiku', 'sonnet', 'opus_orchestrator', 'opus_reviewer']

/** The 4-characters-per-token rate tool-output budgets are expressed in (2,000 tokens = 8,000 chars). */
export const TOOL_OUTPUT_CHARS_PER_TOKEN = 4
/** The Opus tiers have no per-turn tool budget in the policy; they get the workers' 2,000 tokens. */
export const DEFAULT_MAX_TOOL_RESULT_PER_TURN = 2_000
/** A worker's ResultPacket: at most this many characters (~150 tokens) of model-authored JSON. */
export const RESULT_PACKET_MAX_CHARS = RESULT_NOTES_MAX_CHARS
/** Prose this long with no JSON object in it is refused outright, never mined for a packet. */
export const NON_JSON_PROSE_MAX_CHARS = 2_000

/** What a tool does, for the soft-cap lockout: only reads stay open after Stage 1. */
export type ToolKind = 'read' | 'mutate' | 'verify' | 'plan'

export type BreakerLimits = {
  tier: BreakerTier
  softCap: number
  hardCap: number
  maxToolResultPerTurnTokens: number
  maxToolResultPerTurnChars: number
  /** Tokens of unplanned reads allowed; Infinity for the Opus tiers (their caps bound them). */
  extraReadBudget: number
  maxTurns?: number
}

export function breakerLimitsFor(policy: BudgetPolicy, tier: BreakerTier): BreakerLimits {
  if (tier === 'haiku' || tier === 'sonnet') {
    const t = policy[tier]
    return {
      tier,
      softCap: t.softCap,
      hardCap: t.hardCap,
      maxToolResultPerTurnTokens: t.maxToolResultPerTurn,
      maxToolResultPerTurnChars: t.maxToolResultPerTurn * TOOL_OUTPUT_CHARS_PER_TOKEN,
      extraReadBudget: t.extraReadBudget,
      maxTurns: t.maxTurns,
    }
  }
  const t = policy[tier]
  return {
    tier,
    softCap: t.softCap,
    hardCap: t.hardCap,
    maxToolResultPerTurnTokens: DEFAULT_MAX_TOOL_RESULT_PER_TURN,
    maxToolResultPerTurnChars: DEFAULT_MAX_TOOL_RESULT_PER_TURN * TOOL_OUTPUT_CHARS_PER_TOKEN,
    extraReadBudget: Number.POSITIVE_INFINITY,
  }
}

export type StepUsage = { input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown }

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

/** Context occupancy of one request: what both caps compare against. */
export function stepContextOf(usage: StepUsage): number {
  return count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens)
}

export type BreakerSignal = 'OK' | 'SOFT_CAP' | 'HARD_CAP'
export type StepStart = 'OK' | 'WRAP_UP' | 'TERMINATE'

export type ToolGate =
  | { allow: true }
  | { allow: false; code: 'SOFT_CAP_LOCKOUT' | 'HARD_CAP_BREACH' | 'NEED_CONTEXT_FAST_FAIL'; reason: string }

export type ReadMeter =
  | { allow: true; tokens: number }
  | { allow: false; code: 'EXTRA_READ_BUDGET_EXCEEDED'; reason: string; tokens: number }

export type BoundedOutput = { text: string; truncated: boolean; logPath?: string; chars: number }

export type BreakerSnapshot = {
  tier: BreakerTier
  soft_cap: number
  hard_cap: number
  step_context_tokens: number
  peak_step_context_tokens: number
  turns_completed: number
  truncations_count: number
  blocked_reads_count: number
  soft_cap_hit: boolean
  hard_cap_hit: boolean
  used_extra_read_tokens: number
  extra_read_budget: number | null
  missing_files: string[]
  forced_status?: 'NEED_CONTEXT'
  terminal_status?: 'HARD_CAPPED'
}

export const SOFT_CAP_WRAP_UP_MESSAGE = 'SOFT_CAP_REACHED: Tools are locked. Output only your final JSON packet now.'
/**
 * v0.2 (#35): a Sonnet session's wrap-up also asks for what is done, left and failing. For a first pass or
 * a handoff session its notes become the `remaining` line of the handoff note (supervisor/exec/handoff.ts);
 * a fixer or gate-repair session (also sonnet_coder) never hands off, and its notes are just its report.
 */
export const WORKER_SOFT_CAP_WRAP_UP_MESSAGE = `${SOFT_CAP_WRAP_UP_MESSAGE} In its notes, list what is done, what remains and which checks fail, so the next step can continue from them.`

/** The one wrap-up message the transport pushes at the soft cap: a Sonnet worker's asks for its handoff facts. */
export function softCapWrapUpMessage(role: string): string {
  return role === 'sonnet_coder' ? WORKER_SOFT_CAP_WRAP_UP_MESSAGE : SOFT_CAP_WRAP_UP_MESSAGE
}
export const HARD_CAP_ABORT_REASON = 'HARD_CAP_BREACH'
export const NEED_CONTEXT_ABORT_REASON = 'NEED_CONTEXT_FAST_FAIL'
export const WRAP_UP_EXCEEDED_ABORT_REASON = 'SOFT_CAP_WRAP_UP_EXCEEDED'

export type CircuitBreakerOptions = {
  policy: BudgetPolicy
  tier: BreakerTier
  /** Names the spill logs: `.swarm/logs/<agentRunId>-turn-<turn>-tool-<seq>.log`. */
  agentRunId: string
  /** The repository whose `.swarm/logs/` receives spilled tool output. */
  repoRoot: string
  /** Aborted with 'HARD_CAP_BREACH' the moment a request reaches the hard cap. */
  abortController?: AbortController
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export class CircuitBreaker {
  readonly limits: BreakerLimits
  readonly agentRunId: string
  private readonly repoRoot: string
  private readonly abortController: AbortController | undefined

  private step = 0
  private peak = 0
  private turns = 0
  private truncations = 0
  private blockedReads = 0
  private softHit = false
  private hardHit = false
  private extraUsed = 0
  private readonly missing: string[] = []
  private forced: 'NEED_CONTEXT' | undefined
  private stepsAfterSoftCap = 0
  private turnChars = 0
  private toolSeq = 0
  private readonly stepIds = new Set<string>()

  constructor(options: CircuitBreakerOptions) {
    if (!BREAKER_TIERS.includes(options.tier)) throw new CswarmError('USAGE', `unknown breaker tier ${JSON.stringify(options.tier)}`)
    if (!RUN_ID.test(options.agentRunId)) throw new CswarmError('INVALID_RUN_ID', `${JSON.stringify(options.agentRunId)} is not a valid agent run id`)
    this.limits = breakerLimitsFor(options.policy, options.tier)
    this.agentRunId = options.agentRunId
    this.repoRoot = options.repoRoot
    this.abortController = options.abortController
  }

  get isSoftCapped(): boolean {
    return this.softHit
  }

  get isHardCapped(): boolean {
    return this.hardHit
  }

  /** A blocked unplanned read forced NEED_CONTEXT: the run must end now. */
  get isFastFailed(): boolean {
    return this.forced === 'NEED_CONTEXT'
  }

  get currentTurn(): number {
    return this.turns
  }

  get stepContextTokens(): number {
    return this.step
  }

  get missingFiles(): string[] {
    return [...this.missing]
  }

  /**
   * A new model request (one assistant turn) started. Resets the per-turn tool-output budget.
   * After a soft cap the first new request is the single wrap-up turn; any later one must end
   * the run (TERMINATE). Repeated ids (stream event and assistant frame of one request) count once.
   */
  beginStep(requestId: string): StepStart {
    if (this.stepIds.has(requestId)) return this.softHit && this.stepsAfterSoftCap > 1 ? 'TERMINATE' : this.softHit && this.stepsAfterSoftCap === 1 ? 'WRAP_UP' : 'OK'
    this.stepIds.add(requestId)
    this.turns += 1
    this.turnChars = 0
    this.toolSeq = 0
    if (!this.softHit) return 'OK'
    this.stepsAfterSoftCap += 1
    return this.stepsAfterSoftCap > 1 ? 'TERMINATE' : 'WRAP_UP'
  }

  /** Usage of the current request (message_start, message_delta or the assistant frame). Checked immediately. */
  observeUsage(usage: StepUsage): BreakerSignal {
    const step = stepContextOf(usage)
    // A delta that carries only output tokens says nothing about the context: keep the last value.
    if (step === 0) return this.hardHit ? 'HARD_CAP' : this.softHit ? 'SOFT_CAP' : 'OK'
    this.step = step
    this.peak = Math.max(this.peak, step)
    if (step >= this.limits.hardCap) {
      if (!this.hardHit) {
        this.hardHit = true
        this.softHit = true
        this.abortController?.abort(HARD_CAP_ABORT_REASON)
      }
      return 'HARD_CAP'
    }
    if (step >= this.limits.softCap) {
      this.softHit = true
      return 'SOFT_CAP'
    }
    return this.hardHit ? 'HARD_CAP' : this.softHit ? 'SOFT_CAP' : 'OK'
  }

  /** May a tool of this kind run now? Reads stay open after the soft cap; nothing runs after a fast fail or hard cap. */
  checkTool(kind: ToolKind): ToolGate {
    if (this.hardHit) return { allow: false, code: 'HARD_CAP_BREACH', reason: `HARD_CAP_BREACH: the context reached the ${this.limits.hardCap}-token hard cap` }
    if (this.forced === 'NEED_CONTEXT') {
      return { allow: false, code: 'NEED_CONTEXT_FAST_FAIL', reason: 'NEED_CONTEXT: the unplanned-read budget is spent; end the task now with status NEED_CONTEXT' }
    }
    if (this.softHit && kind !== 'read') return { allow: false, code: 'SOFT_CAP_LOCKOUT', reason: SOFT_CAP_WRAP_UP_MESSAGE }
    return { allow: true }
  }

  /**
   * Meters `bytes` of unplanned read output (ceil(bytes / 2) tokens). Pre-injected content must not
   * be metered: callers pass only what was not in the turn-1 payload. Overrunning the budget denies
   * the read, records the normalized path as missing and forces NEED_CONTEXT.
   */
  meterUnplannedRead(path: string, bytes: number): ReadMeter {
    const tokens = Math.ceil(Math.max(0, bytes) / 2)
    if (this.extraUsed + tokens > this.limits.extraReadBudget) {
      this.blockedReads += 1
      const parsed = normalizeRepoPath(path, { allowLineRange: true, allowGlobs: false })
      const spec = parsed.ok ? parsed.canonicalSpec : undefined
      if (spec !== undefined && !this.missing.includes(spec)) this.missing.push(spec)
      this.forced = 'NEED_CONTEXT'
      return {
        allow: false,
        code: 'EXTRA_READ_BUDGET_EXCEEDED',
        tokens,
        reason: `NEED_CONTEXT: reading ${path} (${tokens} tokens) would exceed the ${this.limits.extraReadBudget}-token unplanned-read budget (${this.extraUsed} used); end the task now with status NEED_CONTEXT and list it in missing_files`,
      }
    }
    this.extraUsed += tokens
    return { allow: true, tokens }
  }

  /**
   * Bounds one tool result against what is left of this turn's shared budget. Anything over it is
   * written in full to `.swarm/logs/<agentRunId>-turn-<turn>-tool-<seq>.log` and replaced by a
   * head+tail excerpt and a `[truncated -> full log at ...]` marker that fit what is left.
   */
  boundToolOutput(text: string): BoundedOutput {
    this.toolSeq += 1
    const remaining = Math.max(0, this.limits.maxToolResultPerTurnChars - this.turnChars)
    if (text.length <= remaining) {
      this.turnChars += text.length
      return { text, truncated: false, chars: text.length }
    }
    const relLog = `.swarm/logs/${this.agentRunId}-turn-${this.turns}-tool-${this.toolSeq}.log`
    ensureSwarmRoot(this.repoRoot)
    mkdirSync(join(this.repoRoot, '.swarm', 'logs'), { recursive: true, mode: 0o700 })
    const logPath = join(this.repoRoot, ...relLog.split('/'))
    writeFileSync(logPath, text, { mode: 0o600 })
    this.truncations += 1
    const marker = `\n[truncated -> full log at ${relLog}]\n`
    const room = remaining - marker.length
    let bounded: string
    if (room < 16) {
      // The turn's budget is spent: only the pointer goes back.
      bounded = marker.trim()
    } else {
      const headChars = Math.floor(room * 0.3)
      const tailChars = room - headChars
      bounded = `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`
    }
    this.turnChars += bounded.length
    return { text: bounded, truncated: true, logPath, chars: bounded.length }
  }

  /** Characters of tool output returned so far in the current turn. */
  get turnToolChars(): number {
    return this.turnChars
  }

  snapshot(): BreakerSnapshot {
    return {
      tier: this.limits.tier,
      soft_cap: this.limits.softCap,
      hard_cap: this.limits.hardCap,
      step_context_tokens: this.step,
      peak_step_context_tokens: this.peak,
      turns_completed: this.turns,
      truncations_count: this.truncations,
      blocked_reads_count: this.blockedReads,
      soft_cap_hit: this.softHit,
      hard_cap_hit: this.hardHit,
      used_extra_read_tokens: this.extraUsed,
      extra_read_budget: Number.isFinite(this.limits.extraReadBudget) ? this.limits.extraReadBudget : null,
      missing_files: [...this.missing],
      ...(this.forced === undefined ? {} : { forced_status: this.forced }),
      ...(this.hardHit ? { terminal_status: 'HARD_CAPPED' as const } : {}),
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Worker ResultPacket output cap

export type CappedResult =
  | { ok: true; packet: ResultPacket; notesTruncated: boolean }
  | { ok: false; code: 'NON_JSON_OUTPUT' | 'INVALID_RESULT_PACKET'; reason: string }

function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
}

function paths(value: unknown, allowLineRange: boolean): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const parsed = normalizeRepoPath(typeof item === 'string' ? item.trim().replace(/^\.\//, '') : item, { allowLineRange, allowGlobs: false })
    if (!parsed.ok) continue
    if (parsed.filePath === '.swarm' || parsed.filePath.startsWith('.swarm/') || parsed.filePath.split('/').includes('.git')) continue
    if (!out.includes(parsed.canonicalSpec)) out.push(parsed.canonicalSpec)
    if (out.length >= 20) break
  }
  return out
}

/** v0.1.16 audit P2-15: a cut that ends on a high surrogate drops it, so no lone half of an emoji is written out. */
/** `text` without a trailing lone high surrogate, so a cut never splits a code point. */
export function wholeCodePoints(text: string): string {
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text
}

/** Cuts text to `max` chars on a word boundary when one is close, with a trailing ellipsis (never mid-surrogate). */
export function truncateDeterministic(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 1) return wholeCodePoints(text.slice(0, Math.max(0, max)))
  const cut = wholeCodePoints(text.slice(0, max - 1))
  const space = cut.lastIndexOf(' ')
  return `${(space >= max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** v0.1.16: the result file of a worker that ended through report_blocker (no JSON packet expected). */
export type BlockerReceipt = {
  outcome: string
  blocker: { code: string; kind: string; reason: string; turn: number | null; files_touched: string[]; requested_paths: string[] }
  packet: null
  rejected: null
}

/**
 * The structured receipt `.swarm/results/<worker>.json` holds when a worker stops on report_blocker:
 * the blocker code, its reason (control characters flattened, at most 600 chars), the turn it
 * stopped on, and the files its worktree had touched. It replaces "the final answer holds no JSON
 * packet", which blamed a worker that did exactly what it was told.
 */
export function blockerReceipt(input: { code: string; kind: string; reason: string; turn: number | null; files_touched: readonly string[]; requested_paths?: readonly string[]; outcome?: string }): BlockerReceipt {
  return {
    outcome: input.outcome ?? 'FAILED',
    blocker: {
      code: input.code,
      kind: input.kind,
      reason: truncateDeterministic(clean(input.reason), 600),
      turn: input.turn !== null && Number.isSafeInteger(input.turn) && input.turn >= 0 ? input.turn : null,
      files_touched: [...new Set(input.files_touched)].sort(),
      requested_paths: [...new Set(input.requested_paths ?? [])].sort(),
    },
    packet: null,
    rejected: null,
  }
}

/**
 * The worker's answer as a bounded ResultPacket: the first JSON object in its final text (prose
 * with no JSON is refused; long prose is never mined), unknown fields dropped, paths normalized,
 * and `notes` truncated deterministically so the model-authored packet fits 600 chars / 150 tokens.
 * The packet's claims are hints only: the supervisor re-checks status, files and verify itself.
 */
export function capResultPacket(output: unknown, taskId: string, logRef: string): CappedResult {
  let raw: unknown = output
  if (typeof output === 'string') {
    raw = extractJsonObject(output)
    if (raw === undefined) {
      const reason = output.length > NON_JSON_PROSE_MAX_CHARS ? `${output.length} chars of prose with no JSON packet` : 'the final answer holds no JSON packet'
      return { ok: false, code: 'NON_JSON_OUTPUT', reason }
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, code: 'INVALID_RESULT_PACKET', reason: 'the packet is not a JSON object' }
  const record = raw as Record<string, unknown>
  const status = record.status
  if (typeof status !== 'string' || !RESULT_STATUSES.includes(status as ResultStatus)) {
    return { ok: false, code: 'INVALID_RESULT_PACKET', reason: `status ${JSON.stringify(status)} is not one of ${RESULT_STATUSES.join(', ')}` }
  }
  const verifyRaw = typeof record.verify === 'object' && record.verify !== null ? (record.verify as Record<string, unknown>) : {}
  const exit = typeof verifyRaw.exit_code === 'number' && Number.isSafeInteger(verifyRaw.exit_code) && verifyRaw.exit_code >= 0 && verifyRaw.exit_code <= 255 ? verifyRaw.exit_code : null
  const cmd = typeof verifyRaw.cmd === 'string' ? truncateDeterministic(clean(verifyRaw.cmd), 200) : ''
  const verify = {
    cmd: exit === null ? '' : cmd,
    exit_code: exit === null || cmd === '' ? null : exit,
    passed: verifyRaw.passed === true && (exit === null || exit === 0),
    summary: typeof verifyRaw.summary === 'string' ? truncateDeterministic(clean(verifyRaw.summary), 120) : '',
  }
  const missing = paths(record.missing_files, true)
  const base: ResultPacket = {
    task_id: taskId,
    status: status as ResultStatus,
    files_changed: paths(record.files_changed, false),
    verify,
    notes: '',
    ...(missing.length > 0 ? { missing_files: missing } : {}),
    log_ref: logRef,
  }
  const dispositions = dispositionsOf(record.dispositions)
  const notesRaw = typeof record.notes === 'string' ? clean(record.notes) : ''
  // The model-authored part (everything but task_id and log_ref, which the supervisor fills in).
  const { task_id: _t, log_ref: _l, ...authored } = base
  const room = Math.max(0, Math.min(RESULT_NOTES_MAX_CHARS, RESULT_PACKET_MAX_CHARS - JSON.stringify(authored).length))
  let notes = truncateDeterministic(notesRaw, room)
  while (estimateTokens(notes) > RESULT_NOTES_MAX_TOKENS) notes = truncateDeterministic(notes, notes.length - 4)
  const assumptions = signalsOf(record.assumptions)
  const friction = signalsOf(record.friction_signals)
  return {
    ok: true,
    packet: {
      ...base,
      notes,
      ...(dispositions.length > 0 ? { dispositions } : {}),
      ...(assumptions.length > 0 ? { assumptions } : {}),
      ...(friction.length > 0 ? { friction_signals: friction } : {}),
    },
    notesTruncated: notes !== notesRaw,
  }
}

/**
 * v0.1.16 Michelin: a worker's `assumptions` / `friction_signals`, bounded: the first 6 non-empty
 * strings, each one line cut to 140 chars, `<` and `>` stripped. Anything else is dropped.
 */
export function signalsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (out.length >= RESULT_SIGNAL_MAX_ITEMS) break
    if (typeof item !== 'string') continue
    const line = truncateDeterministic(clean(item).replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim(), RESULT_SIGNAL_MAX_CHARS)
    if (line !== '') out.push(line)
  }
  return out
}

const DISPOSITION_ID = /^(?:(?:OC|INV|PR)-[A-Za-z0-9][A-Za-z0-9_-]*|STD-[1-9][0-9]*)$/

/**
 * A fixer's dispositions, bounded: at most 12, the first per finding id, each a known id, FIXED or
 * DISPUTED, a one-line ref (<= 200 chars) and a one-line summary cut to 100 chars, `<` and `>`
 * stripped. Anything else is dropped. They are claims: the engine checks every DISPUTED citation.
 */
export function dispositionsOf(value: unknown): FixDisposition[] {
  if (!Array.isArray(value)) return []
  const out: FixDisposition[] = []
  for (const item of value) {
    if (out.length >= FIX_DISPOSITIONS_MAX) break
    if (typeof item !== 'object' || item === null) continue
    const raw = item as Record<string, unknown>
    const id = typeof raw.finding_id === 'string' ? raw.finding_id.trim() : ''
    if (!DISPOSITION_ID.test(id) || out.some(entry => entry.finding_id === id)) continue
    if (raw.action !== 'FIXED' && raw.action !== 'DISPUTED') continue
    const ref = typeof raw.ref === 'string' ? clean(raw.ref).replace(/[<>]/g, '') : ''
    if (ref === '' || ref.length > FIX_DISPOSITION_REF_MAX_CHARS) continue
    const summary = truncateDeterministic(typeof raw.summary === 'string' ? clean(raw.summary).replace(/[<>]/g, '') : '', FIX_DISPOSITION_SUMMARY_MAX_CHARS)
    out.push({ finding_id: id, action: raw.action, ref, summary })
  }
  return out
}
