// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// The reducer and selectors behind cswarm-mod's two-tab pane, its status line and /swarm-tokens.
// State types live in the plugin's contract (types/index.d.ts) so `$.state` is typed by the engine.

import type {
  AgentTokenLedgerEntry,
  AnchorProgress,
  LedgerTier,
  LedgerTokenCounts,
  SwarmActiveAgent,
  SwarmBlocker,
  SwarmContextGauge,
  SwarmControl,
  SwarmPhase,
  SwarmPlanPreview,
  SwarmTab,
  SwarmTier,
  SwarmUiState,
  SwarmWaveView,
  TaskProgressRecord,
  WavePhase,
} from '../types'
import { UNTRACKED_ENV_NOTE } from './preflight'
import { breakingTestEditsAllowed, missionAnchorTexts } from './breaking-edits'
import { computeContextZone, deriveCapStatus, gaugeFamily } from './context-zone'
import { addTokenCounts, estimateTokens, ledgerCountsFromModelUsage, sumTokenCounts, zeroTokenCounts } from './schemas'
import type { AgentUsageEvent, BoardState, MissionPacket, ProgressEvent, ProofCheckTally, ProofSummaryFacts, StagingFacts, SwarmEvent, SwarmEventType } from './schemas'
import { isAbortablePhase, isRunActivePhase, isStoppedPhase, isUnfinishedTaskProgress } from './status'

export { WARN_AT, computeContextZone, deriveCapStatus, gaugeFamily } from './context-zone'
export type {
  AgentTokenLedgerEntry,
  AnchorProgress,
  SwarmActiveAgent,
  SwarmApprovalStatus,
  SwarmBlocker,
  SwarmContextGauge,
  SwarmContextZone,
  SwarmControl,
  SwarmPaneMode,
  SwarmPendingApproval,
  SwarmSessionInfo,
  SwarmPhase,
  SwarmPlanPreview,
  SwarmTab,
  SwarmTier,
  SwarmUiState,
  SwarmWaveView,
  SwarmZoneColor,
  TaskProgressRecord,
  WavePhase,
} from '../types'

/** The run's task count above which MERGED waves collapse in the checklist on their own. */
export const AUTO_COLLAPSE_TASK_THRESHOLD = 6

/** Caps the gauges assume when nothing else is known; they mirror budget-policy.json (spec-checked). */
export const DEFAULT_CAPS: Readonly<Record<SwarmTier, { softCap: number; hardCap: number }>> = {
  haiku: { softCap: 80_000, hardCap: 95_000 },
  sonnet: { softCap: 120_000, hardCap: 150_000 },
  opus: { softCap: 120_000, hardCap: 150_000 },
}

export function makeGauge(
  tier: SwarmTier,
  stepContextTokens: number,
  caps: { softCap: number; hardCap: number } = DEFAULT_CAPS[tier],
): SwarmContextGauge {
  const { zone, color } = computeContextZone(tier, stepContextTokens, caps.softCap, caps.hardCap)
  return { tier, stepContextTokens, softCap: caps.softCap, hardCap: caps.hardCap, zone, color }
}

// ---------------------------------------------------------------------------------------------
// State and actions

function emptyAnchorProgress(): AnchorProgress {
  return { oc: { done: 0, total: 0 }, inv: { done: 0, total: 0 }, pr: { done: 0, total: 0 } }
}

export function initialUiState(isInteractive = true): SwarmUiState {
  return {
    phase: 'IDLE',
    missionId: null,
    stagingBranch: null,
    isInteractive,
    paneMode: 'HIDDEN',
    activeTab: 'PROGRESS',
    expandedWaves: [],
    confirmingAbort: false,
    abortArmedAtMs: null,
    pendingApproval: null,
    overallProgress: { completedTasks: 0, totalTasks: 0, percent: 0 },
    currentWave: 0,
    totalWaves: 0,
    waves: [],
    activeAgents: [],
    tasksByWave: {},
    agentLedger: [],
    deterministicSteps: 0,
    anchorProgress: emptyAnchorProgress(),
    reviewCycle: { current: 0, max: 2 },
    attention: null,
    blocker: null,
    phaseBeforeScout: null,
    scouting: false,
    planPreview: null,
  }
}

export function initialControl(): SwarmControl {
  return { userTurn: 0, fastTrackTurn: null, wakeNonce: null, terminalSeen: false, runningMissionId: null }
}

export type SwarmUiAction =
  | { type: 'SESSION_STARTED'; isInteractive: boolean }
  /** A scout starts: a new cycle after a finished run; during a run the run's phase stays. */
  | { type: 'SCOUT_STARTED' }
  /** The scout ended (`entry` its ledger row when it reported one); the phase it interrupted returns. */
  | { type: 'SCOUT_FINISHED'; entry?: AgentTokenLedgerEntry }
  | {
      type: 'MISSION_PROPOSED'
      missionId: string
      anchorHash: string
      missionHash: string
      baseCommit: string
      /** The user turn the proposal was made in. */
      proposedTurn: number
      anchorTotals: { oc: number; inv: number; pr: number }
      /** A `/swarm` fast track with no open questions: approved as proposed. */
      fastTrack?: boolean
      /** v0.1.16: what the pane's Plan Preview shows. */
      preview?: SwarmPlanPreview
    }
  /** v0.1.16: the pane's Dismiss: an unapproved plan is dropped and the pane returns to Ready. */
  | { type: 'PROPOSAL_DISMISSED' }
  /** A prompt the person sent (turn `turn`), classified by classifyApprovalReply. */
  | { type: 'USER_MESSAGE'; verdict: ApprovalReplyVerdict; turn: number }
  /** `/approve` accepted the pending proposal. */
  | { type: 'APPROVED_BY_COMMAND'; missionHash: string }
  /** The proposal no longer stands (a /clear, a new /swarm goal). */
  | { type: 'PROPOSAL_INVALIDATED' }
  /** #84: the launch of the approved `missionHash` was refused: the approval is cleared and Main Chat unlocks. */
  | { type: 'LAUNCH_REFUSED'; missionHash: string }
  /** The approved mission's supervisor started: the approval is spent. */
  | { type: 'LAUNCHED'; missionHash: string }
  | { type: 'RERUN_LAUNCHED' }
  /** The supervisor process ended; `terminalSeen` says whether it sent DONE / BLOCKED / NEEDS_USER first. */
  | { type: 'SUPERVISOR_EXITED'; code: number | null; signal: string | null; at: string; terminalSeen: boolean; detail?: string }
  | { type: 'PANE_OPEN_RESULT'; isPlaced: boolean }
  /** An IDLE session shows the finished or archived run read from disk (0 tokens); ignored once a run is live. */
  | { type: 'DISK_RUN_LOADED'; state: SwarmUiState }
  /** Esc, the close mark, the Hide button or an unload: hides the pane, never stops the run. */
  | { type: 'PANE_CLOSED'; origin: 'person' | 'plugin' | 'unload' }
  | { type: 'TAB_SELECTED'; tab: SwarmTab }
  | { type: 'WAVE_TOGGLED'; waveNumber: number }
  | { type: 'SWARM_EVENT'; event: SwarmEvent }
  | { type: 'REVIEW_STARTED'; cycle: number; maxCycles?: number }
  /** The pane's Abort button at `atMs`: the first press arms the latch, a second within 4 s aborts. */
  | { type: 'ABORT_PRESSED'; atMs: number }
  /** The latch armed at `armedAtMs` was not confirmed in time. */
  | { type: 'ABORT_EXPIRED'; armedAtMs: number }
  /** `/swarm-abort`: an explicit typed command aborts at once. */
  | { type: 'ABORT_COMMAND' }
  | { type: 'ABORT_CANCELLED' }
  /** The supervisor confirmed every agent is stopped; agents still live keep their streamed tokens. */
  | { type: 'ABORT_COMPLETED'; at: string }
  | { type: 'ORPHAN_DETECTED'; missionId: string; board?: BoardState; detail?: string }
  /** v0.1.18: a restarted session found this board's supervisor alive (and each poll while it lives); an abort under way stays ABORTING. */
  | { type: 'RUN_REATTACHED'; board: BoardState; phase: SwarmPhase }
  | { type: 'RESET' }

/** Phases with something an abort can stop. */
export function isAbortable(state: SwarmUiState): boolean {
  return isAbortablePhase(state.phase)
}

/** Phases where events no longer move the phase (aborting or finished). */
function isSettled(phase: SwarmPhase): boolean {
  return phase === 'ABORTING' || phase === 'ABORTED' || phase === 'DONE'
}

/** Phases in which a swarm is under way: no new proposal and no second dispatch. */
export function isRunActive(state: Pick<SwarmUiState, 'phase'>): boolean {
  return isRunActivePhase(state.phase)
}

/** The pending proposal can still be approved (by /approve, or a later unambiguous reply). */
export function canApprove(state: SwarmUiState, missionHash: string): boolean {
  return state.pendingApproval?.status === 'PENDING_APPROVAL' && state.pendingApproval.missionHash === missionHash && !isRunActive(state)
}

/** The proposal is approved and may be launched now. */
/**
 * v0.1.17 re-run: with no plan staged, /approve re-runs a stopped mission's failed and cancelled
 * tasks once when the run FAILED or hit a rate limit (the engine re-checks: RERUN_NOT_ALLOWED).
 */
export function canRerun(state: SwarmUiState): boolean {
  return !isRunActive(state) && state.pendingApproval === null && state.phase === 'BLOCKED' && state.blocker !== null && (state.blocker.boardStatus === 'FAILED' || state.blocker.code === 'RATE_LIMITED')
}

export function canLaunch(state: SwarmUiState, missionHash: string): boolean {
  return state.pendingApproval?.status === 'APPROVED' && state.pendingApproval.missionHash === missionHash && !isRunActive(state)
}

// ---------------------------------------------------------------------------------------------
// Approval replies

export type ApprovalReplyVerdict = 'APPROVE' | 'INVALIDATE_ON_EDIT'

const APPROVAL_PHRASES: readonly (readonly string[])[] = [
  ['ship', 'it'],
  ['go', 'ahead'],
  ['looks', 'good'],
  ['run', 'it'],
  ['yes'],
  ['y'],
  ['approve'],
  ['approved'],
  ['lgtm'],
  ['proceed'],
]
/** Courtesy words an approval may carry; anything else fails closed. */
const FILLER_PHRASES: readonly (readonly string[])[] = [['thank', 'you'], ['please'], ['thanks'], ['ok'], ['okay'], ['sure']]
const MODIFIER_WORDS: ReadonlySet<string> = new Set([
  'but',
  'except',
  'also',
  'change',
  'add',
  'remove',
  'instead',
  'wait',
  'hold',
  'no',
  'not',
  'dont',
  "don't",
  'nope',
  'cancel',
  'stop',
  'without',
  'only',
  'first',
  'before',
  'after',
  'and',
  'then',
  'if',
  'unless',
])
const APPROVAL_REPLY_MAX_CHARS = 80

/**
 * Whether a reply to a pending proposal approves it, decided by words alone (no model):
 * APPROVE only when the whole message is made of unambiguous approvals (`yes`, `y`, `approve`,
 * `approved`, `lgtm`, `ship it`, `go ahead`, `proceed`, `looks good`, `run it`) and courtesy
 * words, with no question mark and no modifying word (`but`, `except`, `also`, `change`, `add`,
 * `remove`, `instead`, `wait`, `hold`, `no`, ...). Anything else is an edit: INVALIDATE_ON_EDIT.
 */
export function classifyApprovalReply(text: string): ApprovalReplyVerdict {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[\u2019`]/g, "'").trim()
  if (normalized === '' || normalized.length > APPROVAL_REPLY_MAX_CHARS || normalized.includes('?')) return 'INVALIDATE_ON_EDIT'
  const words = normalized
    .replace(/[.,!;:()"*_~\-]+/g, ' ')
    .split(/\s+/)
    .filter(word => word !== '')
  if (words.length === 0 || words.some(word => MODIFIER_WORDS.has(word))) return 'INVALIDATE_ON_EDIT'
  let approvals = 0
  for (let at = 0; at < words.length; ) {
    const match = (phrases: readonly (readonly string[])[]) =>
      phrases.find(phrase => phrase.every((word, offset) => words[at + offset] === word))
    const approval = match(APPROVAL_PHRASES)
    if (approval !== undefined) {
      approvals += 1
      at += approval.length
      continue
    }
    const filler = match(FILLER_PHRASES)
    if (filler === undefined) return 'INVALIDATE_ON_EDIT'
    at += filler.length
  }
  return approvals > 0 ? 'APPROVE' : 'INVALIDATE_ON_EDIT'
}

/** How long the pane's armed Abort waits for its confirming press. */
export const ABORT_LATCH_MS = 4_000

/**
 * #83 (design §3.10, audit F6 / F8): how often a supervisor writes a HEARTBEAT to its run stream.
 * The Mod reads a run as running while a heartbeat is under SUPERVISOR_STALE_MS old, or else while
 * its pid and start ticks still name a live process; never from this atom alone.
 */
export const SUPERVISOR_HEARTBEAT_MS = 5_000
/** #83: the bound on noticing a dead supervisor, from its death: two heartbeats, plus one `status` call. */
export const SUPERVISOR_STALE_MS = 2 * SUPERVISOR_HEARTBEAT_MS
/** #83 (audit F6): how long an aborted supervisor has after SIGTERM before its group gets SIGKILL. */
export const ABORT_KILL_AFTER_MS = 30_000

// ---------------------------------------------------------------------------------------------
// The whole-run token ledger

function countsOf(entry: LedgerTokenCounts): LedgerTokenCounts {
  return {
    fresh_input_tokens: entry.fresh_input_tokens,
    cache_read_input_tokens: entry.cache_read_input_tokens,
    cache_creation_input_tokens: entry.cache_creation_input_tokens,
    output_tokens: entry.output_tokens,
  }
}

/**
 * Applies one AGENT_USAGE event to the ledger and returns the new ledger (the input is not
 * changed). Append-only: an unseen agent run is appended, a known one replaced in place, and no
 * entry is ever removed.
 *
 * - LIVE_STREAM_ESTIMATE adds its `delta`.
 * - RECONCILED_MODEL_USAGE replaces the totals with `model_usage` summed over every model key,
 *   so the live estimate is never counted on top of it; auxiliary models are broken out.
 * - PARTIAL_ON_ABORT keeps what was streamed (plus an optional last `delta`) for a killed agent.
 * - Once reconciled, later estimates are stale and dropped; a repeated reconcile replaces again.
 * - The peak context only grows; cap_status is derived from it.
 * - An event whose role or tier contradicts the entry's is refused (the ledger is returned as is).
 */
export function upsertAgentLedgerUsage(ledger: readonly AgentTokenLedgerEntry[], event: AgentUsageEvent): AgentTokenLedgerEntry[] {
  const index = ledger.findIndex(entry => entry.agent_run_id === event.agent_run_id)
  const existing = index === -1 ? undefined : ledger[index]

  if (existing !== undefined) {
    if (existing.role !== event.role || existing.tier !== event.tier) return [...ledger]
    if (existing.accounting_source === 'RECONCILED_MODEL_USAGE' && event.accounting_source !== 'RECONCILED_MODEL_USAGE') {
      return [...ledger]
    }
    if (existing.accounting_source === 'PARTIAL_ON_ABORT' && event.accounting_source === 'LIVE_STREAM_ESTIMATE') {
      return [...ledger]
    }
  }

  let counts = existing === undefined ? zeroTokenCounts() : countsOf(existing)
  let auxiliary = existing?.auxiliary_by_model
  switch (event.accounting_source) {
    case 'LIVE_STREAM_ESTIMATE':
    case 'PARTIAL_ON_ABORT':
      counts = addTokenCounts(counts, event.delta ?? zeroTokenCounts())
      break
    case 'RECONCILED_MODEL_USAGE': {
      const reconciled = ledgerCountsFromModelUsage(event.model_usage ?? {}, event.primary_model)
      counts = reconciled.totals
      auxiliary = Object.keys(reconciled.auxiliaryByModel).length > 0 ? reconciled.auxiliaryByModel : undefined
      break
    }
  }

  const peak = Math.max(existing?.peak_step_context_tokens ?? 0, event.step_context_tokens)
  const maxTurns = event.max_turns ?? existing?.max_turns
  const taskId = existing?.task_id ?? event.task_id
  const entry: AgentTokenLedgerEntry = {
    agent_run_id: event.agent_run_id,
    role: event.role,
    wave: existing?.wave ?? event.wave,
    ...(taskId !== undefined ? { task_id: taskId } : {}),
    task_title: event.task_title,
    tier: event.tier,
    primary_model: existing?.primary_model ?? event.primary_model,
    turns_completed: Math.max(existing?.turns_completed ?? 0, event.turn),
    ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}),
    peak_step_context_tokens: peak,
    soft_cap: event.soft_cap,
    hard_cap: event.hard_cap,
    cap_status: deriveCapStatus(event.tier, peak, event.soft_cap, event.hard_cap),
    ...counts,
    total_tokens: sumTokenCounts(counts),
    ...(auxiliary !== undefined ? { auxiliary_by_model: auxiliary } : {}),
    accounting_source: event.accounting_source,
    lifecycle_status: event.lifecycle_status,
    started_at: existing?.started_at ?? event.at,
    ...(event.lifecycle_status !== 'ACTIVE' ? { finished_at: event.at } : {}),
  }
  return index === -1 ? [...ledger, entry] : ledger.map((item, at) => (at === index ? entry : item))
}

/** On abort: every still-ACTIVE entry keeps its streamed tokens as PARTIAL_ON_ABORT / ABORTED. */
export function abortActiveLedgerEntries(ledger: readonly AgentTokenLedgerEntry[], at: string): AgentTokenLedgerEntry[] {
  return ledger.map(entry =>
    entry.lifecycle_status === 'ACTIVE'
      ? { ...entry, accounting_source: 'PARTIAL_ON_ABORT', lifecycle_status: 'ABORTED', finished_at: at }
      : entry,
  )
}

export type TierSubtotal = {
  agents: number
  freshInput: number
  cacheRead: number
  cacheWrite: number
  output: number
  total: number
  /** Share of the run's grand total, 0..100; 0 when the run has spent nothing. */
  sharePercent: number
}

export type RunTokenSummary = {
  agents: number
  freshInput: number
  cacheRead: number
  cacheWrite: number
  output: number
  grandTotal: number
  /** Net Cache: cacheRead / (freshInput + cacheRead + cacheWrite), 0..1; 0 (never NaN) when no input was billed. */
  cacheHitRatio: number
  /** Same as cacheHitRatio, by its display name. */
  netCacheRatio: number
  /** Warm Reuse: cacheRead / (cacheRead + freshInput), 0..1 (writes excluded); 0 when nothing was read. */
  warmReuseRatio: number
  /** Agent runs whose peak reached their soft or hard cap. */
  capBreaches: number
  deterministicSteps: number
  byTier: Record<SwarmTier, TierSubtotal>
}

/** Warm Reuse: cache reads over the input that was not a cache write. Zero-safe. */
export function warmReuseRatioOf(counts: { freshInput: number; cacheRead: number }): number {
  const base = counts.freshInput + counts.cacheRead
  return base > 0 && Number.isFinite(base) ? counts.cacheRead / base : 0
}

/** Net Cache: cache reads over every billed input token, writes included. Zero-safe. */
export function netCacheRatioOf(counts: { freshInput: number; cacheRead: number; cacheWrite: number }): number {
  const base = counts.freshInput + counts.cacheRead + counts.cacheWrite
  return base > 0 && Number.isFinite(base) ? counts.cacheRead / base : 0
}

function emptySubtotal(): TierSubtotal {
  return { agents: 0, freshInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, sharePercent: 0 }
}

/**
 * Whole-run totals and per-tier subtotals. Every token an agent run spent (auxiliary models
 * included) counts toward the tier that agent ran at: scout and Haiku under `haiku`, the
 * orchestrator and the reviewer under `opus`.
 */
export function computeRunTokenSummary(ledger: readonly AgentTokenLedgerEntry[], deterministicSteps: number): RunTokenSummary {
  const byTier: Record<SwarmTier, TierSubtotal> = { opus: emptySubtotal(), sonnet: emptySubtotal(), haiku: emptySubtotal() }
  let capBreaches = 0
  for (const entry of ledger) {
    const tier = byTier[gaugeFamily(entry.tier)]
    tier.agents += 1
    tier.freshInput += entry.fresh_input_tokens
    tier.cacheRead += entry.cache_read_input_tokens
    tier.cacheWrite += entry.cache_creation_input_tokens
    tier.output += entry.output_tokens
    tier.total += entry.total_tokens
    if (entry.cap_status === 'SOFT_CAPPED' || entry.cap_status === 'HARD_CAPPED') capBreaches += 1
  }
  const tiers = Object.values(byTier)
  const sum = (pick: (tier: TierSubtotal) => number) => tiers.reduce((total, tier) => total + pick(tier), 0)
  const freshInput = sum(tier => tier.freshInput)
  const cacheRead = sum(tier => tier.cacheRead)
  const cacheWrite = sum(tier => tier.cacheWrite)
  const output = sum(tier => tier.output)
  const grandTotal = sum(tier => tier.total)
  for (const tier of tiers) tier.sharePercent = grandTotal > 0 ? (tier.total / grandTotal) * 100 : 0
  const net = netCacheRatioOf({ freshInput, cacheRead, cacheWrite })
  return {
    agents: ledger.length,
    freshInput,
    cacheRead,
    cacheWrite,
    output,
    grandTotal,
    cacheHitRatio: net,
    netCacheRatio: net,
    warmReuseRatio: warmReuseRatioOf({ freshInput, cacheRead }),
    capBreaches,
    deterministicSteps: Number.isSafeInteger(deterministicSteps) && deterministicSteps > 0 ? deterministicSteps : 0,
    byTier,
  }
}

// ---------------------------------------------------------------------------------------------
// Waves and tasks

export function allTasks(state: Pick<SwarmUiState, 'tasksByWave'>): TaskProgressRecord[] {
  return Object.keys(state.tasksByWave)
    .map(Number)
    .sort((a, b) => a - b)
    .flatMap(wave => state.tasksByWave[String(wave)] ?? [])
}

function computeOverall(tasksByWave: Record<string, TaskProgressRecord[]>): SwarmUiState['overallProgress'] {
  const tasks = allTasks({ tasksByWave })
  const completedTasks = tasks.filter(task => task.status === 'DONE').length
  const totalTasks = tasks.length
  return { completedTasks, totalTasks, percent: totalTasks > 0 ? Math.floor((completedTasks * 100) / totalTasks) : 0 }
}

function newWave(waveNumber: number): SwarmWaveView {
  return { waveNumber, phase: 'QUEUED', taskIds: [], reviewCycles: 0, reviewVerdict: null, verifyPassed: null }
}

/** Adds wave views 1..upTo that are missing, kept in order; a new wave starts expanded. */
function ensureWaves(state: SwarmUiState, upTo: number): SwarmUiState {
  const known = new Set(state.waves.map(wave => wave.waveNumber))
  const added: number[] = []
  for (let wave = 1; wave <= upTo; wave++) if (!known.has(wave)) added.push(wave)
  if (added.length === 0) return state
  return {
    ...state,
    waves: [...state.waves, ...added.map(newWave)].sort((a, b) => a.waveNumber - b.waveNumber),
    expandedWaves: [...new Set([...state.expandedWaves, ...added])].sort((a, b) => a - b),
  }
}

function setWavePhase(state: SwarmUiState, waveNumber: number, phase: WavePhase): SwarmUiState {
  const withWave = ensureWaves(state, waveNumber)
  const before = withWave.waves.find(wave => wave.waveNumber === waveNumber)
  const step = phase === 'BLOCKED' ? -1 : waveStepIndex(phase)
  const waves = withWave.waves.map(wave => (wave.waveNumber === waveNumber ? { ...wave, phase, reachedStep: Math.max(wave.reachedStep ?? 0, step) } : wave))
  let expandedWaves = withWave.expandedWaves
  // Collapse on the transition into MERGED only, so a wave the person re-opens stays open.
  if (phase === 'MERGED' && before?.phase !== 'MERGED' && withWave.overallProgress.totalTasks > AUTO_COLLAPSE_TASK_THRESHOLD) {
    expandedWaves = expandedWaves.filter(wave => wave !== waveNumber)
  }
  return { ...withWave, waves, expandedWaves }
}

function upsertTask(state: SwarmUiState, incoming: TaskProgressRecord): SwarmUiState {
  // A snapshot never lowers the peak the task already reached.
  const known = findTask(state, incoming.task_id)
  const record =
    known !== undefined && known.peak_step_context_tokens > incoming.peak_step_context_tokens
      ? { ...incoming, peak_step_context_tokens: known.peak_step_context_tokens }
      : incoming
  const withWave = ensureWaves(state, record.wave)
  const key = String(record.wave)
  const tasksByWave: Record<string, TaskProgressRecord[]> = {}
  for (const [wave, tasks] of Object.entries(withWave.tasksByWave)) {
    const kept = wave === key ? tasks : tasks.filter(task => task.task_id !== record.task_id)
    if (kept.length > 0 || wave === key) tasksByWave[wave] = kept
  }
  const list = tasksByWave[key] ?? []
  const at = list.findIndex(task => task.task_id === record.task_id)
  tasksByWave[key] = at === -1 ? [...list, record] : list.map((task, index) => (index === at ? record : task))

  const waves = withWave.waves.map(wave => {
    if (wave.waveNumber === record.wave) {
      return wave.taskIds.includes(record.task_id) ? wave : { ...wave, taskIds: [...wave.taskIds, record.task_id] }
    }
    return wave.taskIds.includes(record.task_id) ? { ...wave, taskIds: wave.taskIds.filter(id => id !== record.task_id) } : wave
  })
  const activeAgents = withWave.activeAgents.map(agent =>
    agent.taskId === record.task_id && (agent.role === 'worker' || agent.role === 'fix_worker')
      ? {
          ...agent,
          title: record.title,
          currentAction: record.current_action === '' ? agent.currentAction : record.current_action,
          currentFile: record.current_file ?? agent.currentFile,
          turn: Math.max(agent.turn, record.turn),
        }
      : agent,
  )
  return { ...withWave, tasksByWave, waves, activeAgents, overallProgress: computeOverall(tasksByWave) }
}

function applyPlan(state: SwarmUiState, plan: NonNullable<ProgressEvent['plan']>): SwarmUiState {
  const tasksByWave: Record<string, TaskProgressRecord[]> = {}
  for (const wave of plan.waves) {
    tasksByWave[String(wave.wave_number)] = wave.task_ids
      .map(id => plan.tasks.find(task => task.task_id === id))
      .filter((task): task is TaskProgressRecord => task !== undefined)
  }
  const waves = plan.waves.map(wave => {
    const known = state.waves.find(view => view.waveNumber === wave.wave_number)
    return { ...(known ?? newWave(wave.wave_number)), taskIds: [...wave.task_ids] }
  })
  return {
    ...state,
    stagingBranch: plan.staging_branch,
    totalWaves: plan.total_waves,
    waves,
    tasksByWave,
    expandedWaves: waves.filter(wave => wave.phase !== 'MERGED').map(wave => wave.waveNumber),
    overallProgress: computeOverall(tasksByWave),
  }
}

function findTask(state: SwarmUiState, taskId: string): TaskProgressRecord | undefined {
  return allTasks(state).find(task => task.task_id === taskId)
}

// ---------------------------------------------------------------------------------------------
// Events

function applyAgentUsage(state: SwarmUiState, event: AgentUsageEvent): SwarmUiState {
  const agentLedger = upsertAgentLedgerUsage(state.agentLedger, event)
  const entry = agentLedger.find(item => item.agent_run_id === event.agent_run_id)
  // Refused (contradicting identity) or a stale estimate after the final reconcile: cards untouched.
  const accepted =
    entry !== undefined && entry.accounting_source === event.accounting_source && entry.role === event.role && entry.tier === event.tier
  if (!accepted) return { ...state, agentLedger }

  const others = state.activeAgents.filter(agent => agent.agentRunId !== event.agent_run_id)
  let activeAgents = others
  if (event.lifecycle_status === 'ACTIVE') {
    const previous = state.activeAgents.find(agent => agent.agentRunId === event.agent_run_id)
    const task = event.task_id !== undefined ? findTask(state, event.task_id) : undefined
    const taskAction = task?.current_action === '' ? undefined : task?.current_action
    const card: SwarmActiveAgent = {
      agentRunId: event.agent_run_id,
      role: event.role,
      tier: event.tier,
      taskId: event.task_id ?? null,
      title: task?.title ?? event.task_title,
      currentAction: event.current_action ?? taskAction ?? previous?.currentAction ?? null,
      currentFile: event.current_file ?? task?.current_file ?? previous?.currentFile ?? null,
      turn: event.turn,
      maxTurns: event.max_turns ?? null,
      gauge: makeGauge(gaugeFamily(event.tier), event.step_context_tokens, { softCap: event.soft_cap, hardCap: event.hard_cap }),
    }
    activeAgents =
      previous === undefined ? [...others, card] : state.activeAgents.map(agent => (agent.agentRunId === card.agentRunId ? card : agent))
  }

  let next: SwarmUiState = { ...state, agentLedger, activeAgents }
  const task = event.task_id !== undefined ? findTask(state, event.task_id) : undefined
  if (task !== undefined && (event.role === 'worker' || event.role === 'fix_worker')) {
    next = upsertTask(next, {
      ...task,
      turn: Math.min(task.max_turns, Math.max(task.turn, event.turn)),
      step_context_tokens: event.step_context_tokens,
      peak_step_context_tokens: Math.max(task.peak_step_context_tokens, event.step_context_tokens),
      ...(event.current_action !== undefined ? { current_action: event.current_action } : {}),
      ...(event.current_file !== undefined ? { current_file: event.current_file } : {}),
    })
  }
  return next
}

function applyProgress(state: SwarmUiState, event: ProgressEvent): SwarmUiState {
  let next = state
  if (event.plan !== undefined) next = applyPlan(next, event.plan)
  if (event.wave_number > 0) {
    next = ensureWaves(next, event.wave_number)
    next = { ...next, currentWave: event.wave_number, totalWaves: Math.max(next.totalWaves, event.wave_number) }
  }
  if (event.task !== undefined) next = upsertTask(next, event.task)
  if (event.wave_phase !== undefined) next = setWavePhase(next, event.wave_number, event.wave_phase)
  if (event.anchor_progress !== undefined) next = { ...next, anchorProgress: event.anchor_progress }
  const reviewCycle = event.review_cycle
  if (reviewCycle !== undefined) {
    next = {
      ...next,
      reviewCycle: { ...next.reviewCycle, current: reviewCycle },
      waves: next.waves.map(wave =>
        wave.waveNumber === event.wave_number ? { ...wave, reviewCycles: Math.max(wave.reviewCycles, reviewCycle) } : wave,
      ),
    }
  }
  if (event.deterministic_steps !== undefined) {
    next = { ...next, deterministicSteps: Math.max(next.deterministicSteps, event.deterministic_steps) }
  }

  if (isSettled(state.phase)) return next
  const reviewing = event.wave_phase === 'REVIEWING' || event.wave_phase === 'FIXING'
  const phase: SwarmPhase =
    event.wave_phase === 'BLOCKED'
      ? 'BLOCKED'
      : reviewing || (event.wave_phase === undefined && state.phase === 'REVIEWING')
        ? 'REVIEWING'
        : 'RUNNING'
  return { ...next, phase, attention: phase === 'BLOCKED' ? next.attention : null }
}

/**
 * The footer's PR tally never trails the mechanical proof ledger (v0.1.16): a terminal event's
 * proof_summary counts PR-* rows VERIFIED by the supervisor itself, review or no review.
 */
function withProofLedger(state: SwarmUiState, summary: ProofSummaryFacts | undefined): SwarmUiState {
  if (summary === undefined || summary.verification_disabled === true) return state
  const pr = state.anchorProgress.pr
  const total = Math.max(pr.total, summary.total)
  const done = Math.min(total, Math.max(pr.done, summary.verified))
  return done === pr.done && total === pr.total ? state : { ...state, anchorProgress: { ...state.anchorProgress, pr: { done, total } } }
}

/** A terminal event's exact OC / INV / PR tallies (v0.1.16), then the proof ledger's PR floor. */
function withTerminalTallies(state: SwarmUiState, event: { anchor_progress?: AnchorProgress; proof_summary?: ProofSummaryFacts }): SwarmUiState {
  const tallied = event.anchor_progress === undefined ? state : { ...state, anchorProgress: event.anchor_progress }
  return withProofLedger(tallied, event.proof_summary)
}

function applyEvent(state: SwarmUiState, event: SwarmEvent): SwarmUiState {
  // No run produces events before its mission is approved, and another mission's are not ours.
  if (state.phase === 'MISSION_PROPOSED') return state
  if (state.missionId !== null && event.mission_id !== state.missionId) return state
  const base: SwarmUiState = { ...state, missionId: event.mission_id }
  const settled = isSettled(state.phase)

  switch (event.type) {
    case 'PROGRESS':
      return applyProgress(base, event)
    case 'WAVE_ROLLOVER': {
      // Agents retire with their wave; their ledger entries stay.
      const withWaves = ensureWaves(base, event.total_waves)
      return {
        ...withWaves,
        phase: settled ? state.phase : 'WAVE_ROLLOVER',
        currentWave: event.to_wave,
        totalWaves: event.total_waves,
        activeAgents: [],
        reviewCycle: { ...withWaves.reviewCycle, current: 0 },
      }
    }
    case 'AGENT_USAGE':
      return applyAgentUsage(base, event)
    case 'BLOCKED': {
      const blocker: SwarmBlocker = {
        code: event.code ?? 'BLOCKED',
        reason: event.reason,
        taskId: event.task_id ?? null,
        logPath: event.log_path ?? null,
        partialDiffPath: event.partial_diff_path ?? null,
        boardStatus: event.board_status ?? null,
      }
      const synced = withTerminalTallies(base, event)
      return settled ? { ...synced, blocker } : { ...synced, phase: 'BLOCKED', attention: event.reason, blocker, confirmingAbort: false, abortArmedAtMs: null, activeAgents: [] }
    }
    case 'NEEDS_USER': {
      const synced = withTerminalTallies(base, event)
      return settled ? synced : { ...synced, phase: 'NEEDS_USER', attention: event.question }
    }
    case 'DONE': {
      if (state.phase === 'ABORTING' || state.phase === 'ABORTED') return base
      const synced = withTerminalTallies(base, event)
      return {
        ...synced,
        phase: 'DONE',
        stagingBranch: event.staging_branch,
        confirmingAbort: false,
        attention: null,
        activeAgents: [],
        anchorProgress: { ...synced.anchorProgress, oc: { done: event.outcomes_proven, total: event.outcomes_total } },
      }
    }
  }
}

export function reduceUiState(state: SwarmUiState, action: SwarmUiAction): SwarmUiState {
  const next = reduceUiStateOnce(state, action)
  return next === state ? state : latchVerifying(next)
}

/**
 * The VERIFYING latch (v0.1.16): a CODING wave that reads VERIFYING keeps it; any other wave phase
 * (VERIFYING, REVIEWING, FIXING, ...) clears it, so only a new cycle that codes again reads CODING.
 */
function latchVerifying(state: SwarmUiState): SwarmUiState {
  let changed = false
  const waves = state.waves.map(wave => {
    if (wave.phase !== 'CODING') {
      if (wave.verifyLatched !== true) return wave
      changed = true
      const { verifyLatched: _cleared, ...rest } = wave
      return rest
    }
    if (wave.verifyLatched === true || effectiveWavePhase(state, wave) !== 'VERIFYING') return wave
    changed = true
    return { ...wave, verifyLatched: true }
  })
  return changed ? { ...state, waves } : state
}

function reduceUiStateOnce(state: SwarmUiState, action: SwarmUiAction): SwarmUiState {
  switch (action.type) {
    case 'SESSION_STARTED':
      return { ...state, isInteractive: action.isInteractive }
    case 'SCOUT_STARTED': {
      // A Main Chat scout is not a mission (v0.1.16): the phase never moves for it. A finished
      // run's view gives way to READY; anything else (idle, a proposal, a run, BLOCKED) stays.
      const base = state.phase === 'DONE' || state.phase === 'ABORTED' ? freshCycle(state) : state
      return base.scouting ? base : { ...base, scouting: true }
    }
    case 'SCOUT_FINISHED': {
      const agentLedger = action.entry === undefined ? state.agentLedger : upsertLedgerEntry(state.agentLedger, action.entry)
      // A state stored by an older version may still be in SCOUTING: it returns to what it interrupted.
      if (state.phase === 'SCOUTING') return { ...state, agentLedger, scouting: false, phase: state.phaseBeforeScout ?? 'IDLE', phaseBeforeScout: null }
      return { ...state, agentLedger, scouting: false }
    }
    case 'MISSION_PROPOSED': {
      if (isRunActive(state)) return state
      // v0.1.17 live: a stopped run (BLOCKED, NEEDS_USER) ends its cycle too, or its agent rows and
      // one-way-door notes leak into the next mission's report.
      const base = state.phase === 'DONE' || state.phase === 'ABORTED' || state.phase === 'BLOCKED' || state.phase === 'NEEDS_USER' ? freshCycle(state) : state
      const fastTrack = action.fastTrack === true
      return {
        ...base,
        // FIX-LIVE-3e: a newly staged plan opens on its Plan Preview, never on a sticky Usage tab.
        activeTab: 'PROGRESS',
        phase: 'MISSION_PROPOSED',
        phaseBeforeScout: null,
        missionId: action.missionId,
        pendingApproval: {
          missionId: action.missionId,
          anchorHash: action.anchorHash,
          missionHash: action.missionHash,
          baseCommit: action.baseCommit,
          status: fastTrack ? 'APPROVED' : 'PENDING_APPROVAL',
          proposedTurn: action.proposedTurn,
          approvedVia: fastTrack ? 'fast_track' : null,
        },
        anchorProgress: {
          oc: { done: 0, total: action.anchorTotals.oc },
          inv: { done: 0, total: action.anchorTotals.inv },
          pr: { done: 0, total: action.anchorTotals.pr },
        },
        confirmingAbort: false,
        abortArmedAtMs: null,
        attention: null,
        blocker: null,
        planPreview: action.preview ?? null,
      }
    }
    case 'PROPOSAL_DISMISSED': {
      const pending = state.pendingApproval
      if (pending === null || pending.status === 'APPROVED' || isRunActive(state)) return state
      if (state.phase !== 'MISSION_PROPOSED') return { ...state, pendingApproval: null, planPreview: null }
      return { ...state, phase: 'IDLE', missionId: null, pendingApproval: null, planPreview: null, anchorProgress: emptyAnchorProgress() }
    }
    case 'USER_MESSAGE': {
      const next = state.confirmingAbort ? { ...state, confirmingAbort: false, abortArmedAtMs: null } : state
      const pending = next.pendingApproval
      // Only a message from a later turn than the proposal's can answer it. Any other reply sets
      // the draft aside quietly (v0.1.16): it can no longer be approved or dispatched, and nothing
      // asks Main Chat to propose it again (see formatRoutingHint).
      if (pending?.status !== 'PENDING_APPROVAL' || action.turn <= pending.proposedTurn) return next
      return action.verdict === 'APPROVE'
        ? { ...next, pendingApproval: { ...pending, status: 'APPROVED', approvedVia: 'reply' } }
        : { ...next, pendingApproval: { ...pending, status: 'STALE_ON_EDIT' } }
    }
    case 'APPROVED_BY_COMMAND':
      if (!canApprove(state, action.missionHash) || state.pendingApproval === null) return state
      return { ...state, pendingApproval: { ...state.pendingApproval, status: 'APPROVED', approvedVia: 'command' } }
    case 'PROPOSAL_INVALIDATED': {
      const pending = state.pendingApproval
      if (pending === null || pending.status === 'STALE_ON_EDIT') return state
      return { ...state, pendingApproval: { ...pending, status: 'STALE_ON_EDIT' } }
    }
    case 'LAUNCH_REFUSED': {
      // #84 (audit F7): an approval whose launch was refused never stays APPROVED, or Main Chat stays locked.
      const pending = state.pendingApproval
      if (pending?.status !== 'APPROVED' || pending.missionHash !== action.missionHash || isRunActive(state)) return state
      if (state.phase !== 'MISSION_PROPOSED') return { ...state, pendingApproval: null, planPreview: null }
      return { ...state, phase: 'IDLE', missionId: null, pendingApproval: null, planPreview: null, anchorProgress: emptyAnchorProgress() }
    }
    case 'LAUNCHED':
      if (!canLaunch(state, action.missionHash)) return state
      // A new run always opens on Progress, never on a stale Token Ledger tab.
      return { ...state, phase: 'STARTING', activeTab: 'PROGRESS', pendingApproval: null, planPreview: null, attention: null, blocker: null, confirmingAbort: false, abortArmedAtMs: null }
    case 'RERUN_LAUNCHED':
      if (!canRerun(state)) return state
      return { ...state, phase: 'STARTING', activeTab: 'PROGRESS', planPreview: null, attention: null, blocker: null, confirmingAbort: false, abortArmedAtMs: null }
    case 'SUPERVISOR_EXITED': {
      if (state.phase === 'ABORTING') return reduceUiState(state, { type: 'ABORT_COMPLETED', at: action.at })
      if (action.terminalSeen || isSettled(state.phase) || state.phase === 'BLOCKED' || state.phase === 'NEEDS_USER') return state
      const how = action.signal !== null ? `signal ${action.signal}` : action.code !== null ? `exit code ${action.code}` : 'gone, no exit status'
      const reason = `SUPERVISOR_UNEXPECTED_EXIT: the supervisor ended (${how}) before reporting DONE, BLOCKED or NEEDS_USER${action.detail === undefined ? '' : `: ${action.detail}`}`
      return {
        ...state,
        phase: 'BLOCKED',
        attention: reason,
        blocker: { code: 'SUPERVISOR_UNEXPECTED_EXIT', reason, taskId: null, logPath: null, partialDiffPath: null, boardStatus: null },
        activeAgents: [],
        confirmingAbort: false,
        abortArmedAtMs: null,
        agentLedger: abortActiveLedgerEntries(state.agentLedger, action.at),
      }
    }
    case 'PANE_OPEN_RESULT':
      return { ...state, paneMode: action.isPlaced ? 'OPEN' : 'UNPLACED_FALLBACK' }
    case 'DISK_RUN_LOADED': {
      // #84: a Main Chat scout's rows are not a run: they never keep the stopped run on disk (and its re-run) away.
      if (state.phase !== 'IDLE' || state.pendingApproval !== null || state.agentLedger.some(entry => !isScoutEntry(entry))) return state
      const agentLedger = state.agentLedger.reduce((ledger, entry) => upsertLedgerEntry(ledger, entry), action.state.agentLedger)
      return { ...action.state, agentLedger, isInteractive: state.isInteractive, paneMode: state.paneMode, activeTab: state.activeTab }
    }
    case 'PANE_CLOSED':
      return { ...state, paneMode: 'HIDDEN', confirmingAbort: false }
    case 'TAB_SELECTED':
      return state.activeTab === action.tab ? state : { ...state, activeTab: action.tab, confirmingAbort: false }
    case 'WAVE_TOGGLED': {
      if (!state.waves.some(wave => wave.waveNumber === action.waveNumber)) return state
      const isOpen = state.expandedWaves.includes(action.waveNumber)
      const expandedWaves = isOpen
        ? state.expandedWaves.filter(wave => wave !== action.waveNumber)
        : [...state.expandedWaves, action.waveNumber].sort((a, b) => a - b)
      return { ...state, expandedWaves }
    }
    case 'SWARM_EVENT':
      return applyEvent(state, action.event)
    case 'REVIEW_STARTED':
      if (isSettled(state.phase)) return state
      return {
        ...state,
        phase: 'REVIEWING',
        reviewCycle: { current: action.cycle, max: action.maxCycles ?? state.reviewCycle.max },
      }
    case 'ABORT_PRESSED': {
      if (!isAbortable(state)) return state.confirmingAbort ? { ...state, confirmingAbort: false, abortArmedAtMs: null } : state
      const armedAt = state.abortArmedAtMs
      const isLive = state.confirmingAbort && armedAt !== null && action.atMs >= armedAt && action.atMs - armedAt <= ABORT_LATCH_MS
      if (!isLive) return { ...state, confirmingAbort: true, abortArmedAtMs: action.atMs }
      return { ...state, phase: 'ABORTING', confirmingAbort: false, abortArmedAtMs: null, pendingApproval: null }
    }
    case 'ABORT_EXPIRED':
      return state.confirmingAbort && state.abortArmedAtMs === action.armedAtMs ? { ...state, confirmingAbort: false, abortArmedAtMs: null } : state
    case 'ABORT_COMMAND':
      if (!isAbortable(state)) return state
      return { ...state, phase: 'ABORTING', confirmingAbort: false, abortArmedAtMs: null, pendingApproval: null }
    case 'ABORT_CANCELLED':
      return state.confirmingAbort ? { ...state, confirmingAbort: false, abortArmedAtMs: null } : state
    case 'ABORT_COMPLETED': {
      const tasksByWave: Record<string, TaskProgressRecord[]> = {}
      for (const [wave, tasks] of Object.entries(state.tasksByWave)) {
        tasksByWave[wave] = tasks.map(task =>
          isUnfinishedTaskProgress(task.status) ? { ...task, status: 'ABORTED' as const } : task,
        )
      }
      return {
        ...state,
        phase: 'ABORTED',
        confirmingAbort: false,
        abortArmedAtMs: null,
        pendingApproval: null,
        activeAgents: [],
        agentLedger: abortActiveLedgerEntries(state.agentLedger, action.at),
        tasksByWave,
        overallProgress: computeOverall(tasksByWave),
      }
    }
    case 'ORPHAN_DETECTED': {
      const hydrated = action.board === undefined ? state : hydrateFromBoard(state, action.board)
      return { ...hydrated, phase: 'ORPHAN_RECOVERY', missionId: action.missionId, attention: action.detail ?? null, activeAgents: [], phaseBeforeScout: null }
    }
    case 'RUN_REATTACHED': {
      const hydrated = hydrateFromBoard(state, action.board)
      return { ...hydrated, phase: state.phase === 'ABORTING' ? 'ABORTING' : action.phase, attention: null, activeAgents: [], phaseBeforeScout: null }
    }
    case 'RESET':
      return { ...initialUiState(state.isInteractive), paneMode: state.paneMode }
  }
}

/** A new mission cycle: the finished run's view goes, the pane and tab stay. */
function freshCycle(state: SwarmUiState): SwarmUiState {
  return { ...initialUiState(state.isInteractive), paneMode: state.paneMode, activeTab: state.activeTab }
}

/** #84: a row of Main Chat's read-only scout, not of a mission's agents. */
export function isScoutEntry(entry: Pick<AgentTokenLedgerEntry, 'role'>): boolean {
  return entry.role === 'scout'
}

/** Appends a ledger row, or replaces the one with the same agent_run_id; never removes any. */
export function upsertLedgerEntry(ledger: readonly AgentTokenLedgerEntry[], entry: AgentTokenLedgerEntry): AgentTokenLedgerEntry[] {
  const at = ledger.findIndex(item => item.agent_run_id === entry.agent_run_id)
  return at === -1 ? [...ledger, entry] : ledger.map((item, index) => (index === at ? entry : item))
}

/**
 * The UI state rebuilt from `.swarm/board.json` (session start after a lost supervisor): waves,
 * tasks, anchor totals and every ledger row the board kept, the UI's own rows (a scout) included.
 */
export function hydrateFromBoard(state: SwarmUiState, board: BoardState): SwarmUiState {
  const tasksByWave: Record<string, TaskProgressRecord[]> = {}
  for (const wave of board.waves) {
    tasksByWave[String(wave.wave_number)] = wave.task_ids
      .map(id => board.tasks[id])
      .filter((task): task is TaskProgressRecord => task !== undefined)
  }
  const waves: SwarmWaveView[] = board.waves.map(wave => ({
    waveNumber: wave.wave_number,
    phase: wave.phase,
    taskIds: [...wave.task_ids],
    reviewCycles: wave.review_cycles,
    reviewVerdict: wave.review_verdict ?? null,
    verifyPassed: wave.verify_passed ?? null,
  }))
  let agentLedger = [...board.agent_ledger]
  for (const entry of state.agentLedger) if (!agentLedger.some(item => item.agent_run_id === entry.agent_run_id)) agentLedger = [...agentLedger, entry]
  const anchor = board.outcome_anchor
  return {
    ...state,
    missionId: board.mission.mission_id,
    stagingBranch: board.staging_branch,
    currentWave: board.wave_number,
    totalWaves: board.total_waves,
    waves,
    tasksByWave,
    expandedWaves: waves.filter(wave => wave.phase !== 'MERGED').map(wave => wave.waveNumber),
    overallProgress: computeOverall(tasksByWave),
    agentLedger,
    deterministicSteps: Math.max(state.deterministicSteps, board.deterministic_zero_token_steps),
    // The board's own tallies (v0.1.16) when it has them: a fresh session reads `INV 2/2`, not 0/2.
    anchorProgress: board.anchor_progress ?? {
      oc: { done: state.anchorProgress.oc.done, total: anchor.must_be_true.length },
      inv: { done: state.anchorProgress.inv.done, total: anchor.must_not_break.length },
      pr: { done: state.anchorProgress.pr.done, total: anchor.proof_contract.length },
    },
    pendingApproval: null,
    confirmingAbort: false,
    abortArmedAtMs: null,
  }
}

// ---------------------------------------------------------------------------------------------
// Formatting and selectors

/** `950`, `314.2k`, `1.25M`. Never NaN: anything non-finite or negative reads `?`. */
export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '?'
  if (tokens < 1000) return String(Math.round(tokens))
  if (tokens < 999_950) return `${(tokens / 1000).toFixed(1)}k`
  return `${(tokens / 1_000_000).toFixed(2)}M`
}

/** `1,234,567`: locale-independent, so reports are deterministic. */
export function groupDigits(value: number): string {
  if (!Number.isFinite(value)) return '?'
  const sign = value < 0 ? '-' : ''
  return sign + String(Math.round(Math.abs(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function formatPercent(value: number, digits = 1): string {
  return `${Number.isFinite(value) ? value.toFixed(digits) : (0).toFixed(digits)}%`
}

/** A fixed-width bar of `width` cells filled up to tokens / hardCap. */
export function formatGaugeBar(gauge: Pick<SwarmContextGauge, 'stepContextTokens' | 'hardCap'>, width: number): string {
  const cells = Math.max(1, Math.floor(width))
  const ratio = gauge.hardCap > 0 ? Math.min(1, Math.max(0, gauge.stepContextTokens / gauge.hardCap)) : 1
  const filled = Math.round(ratio * cells)
  return '#'.repeat(filled) + '-'.repeat(cells - filled)
}

const WAVE_PHASE_LABELS: Readonly<Record<WavePhase, string>> = {
  QUEUED: 'Queued',
  CODING: 'Coding',
  VERIFYING: 'Verify',
  REVIEWING: 'Opus Review',
  FIXING: 'Fixing',
  MERGING: 'Merge & Proofs',
  MERGED: 'Merged',
  BLOCKED: 'Blocked',
}

export function wavePhaseLabel(phase: WavePhase): string {
  return WAVE_PHASE_LABELS[phase]
}

/** The 4-step stepper: 1 Coding, 2 Verify, 3 Opus Review, 4 Merge & Proofs. */
export const WAVE_STEPS = ['Coding', 'Verify', 'Opus Review', 'Merge & Proofs'] as const

/**
 * The step a wave is on (1..4), 0 before it starts (or while blocked) and 5 once merged. The
 * silent fix loop runs inside step 3: its fixes are re-reviewed before the wave can merge.
 */
export function waveStepIndex(phase: WavePhase): number {
  switch (phase) {
    case 'QUEUED':
    case 'BLOCKED':
      return 0
    case 'CODING':
      return 1
    case 'VERIFYING':
      return 2
    case 'REVIEWING':
    case 'FIXING':
      return 3
    case 'MERGING':
      return 4
    case 'MERGED':
      return 5
  }
}

export function currentWaveView(state: SwarmUiState): SwarmWaveView | undefined {
  return state.waves.find(wave => wave.waveNumber === state.currentWave)
}

const STATUS_LINE_MAX = 120

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/** `Wave 1/2` (the total never below the current wave). */
function waveOf(state: SwarmUiState): string {
  return `Wave ${state.currentWave}/${Math.max(state.totalWaves, state.currentWave)}`
}

/**
 * v0.1.16 `/swarm-mode`: `auto` (every session's default), `strict` (alias `locked`) or `off`
 * (aliases `unlocked`, `direct`).
 */
export type GovernanceMode = 'auto' | 'strict' | 'off'
export const GOVERNANCE_MODES: readonly GovernanceMode[] = ['auto', 'strict', 'off']
const GOVERNANCE_ALIASES: Readonly<Record<string, GovernanceMode>> = {
  auto: 'auto',
  strict: 'strict',
  locked: 'strict',
  lock: 'strict',
  off: 'off',
  unlocked: 'off',
  unlock: 'off',
  direct: 'off',
}

/** A `/swarm-mode` argument as a mode (aliases included), or null when it names none. */
export function parseGovernanceMode(arg: string): GovernanceMode | null {
  return GOVERNANCE_ALIASES[arg.trim().toLowerCase()] ?? null
}

/** What each mode means, in the words `/swarm-mode` answers with (the native `/model` tone). */
export const GOVERNANCE_SUMMARIES: Readonly<Record<GovernanceMode, string>> = {
  auto: 'native tools for quick tasks, swarm for multi-file changes',
  strict: 'Main Chat plans and scouts only; code changes go through a swarm',
  off: 'native tools only; a swarm runs only when you type /swarm',
}

/** `/swarm-mode` and `/swarm-mode <mode>`: one line, no plugin or command prefix. */
export function formatSwarmModeText(mode: GovernanceMode, changed: boolean): string {
  return `${changed ? 'Swarm mode set to' : 'Swarm mode is'} ${mode} (${GOVERNANCE_SUMMARIES[mode]})`
}

/**
 * The status line (v0.1.16): only while background work runs, never while the person is the one
 * to act. Claude Code draws every plugin status with a warning mark, so a status left set while
 * IDLE, awaiting /approve, or after DONE / BLOCKED / NEEDS_USER / ABORTED reads as an alarm:
 * those are `undefined`. Otherwise one line of at most 120 characters, e.g.
 * `Swarm · Wave 1/2 · Coding · 3/5 tasks · 314.2k tokens` or `Scout · scanning repo`.
 */
export function formatStatusLine(state: SwarmUiState): string | undefined {
  const tokens = `${formatTokens(computeRunTokenSummary(state.agentLedger, state.deterministicSteps).grandTotal)} tokens`
  const tasks = `${state.overallProgress.completedTasks}/${state.overallProgress.totalTasks} tasks`
  let parts: string[]
  if (state.confirmingAbort && isRunActive(state)) {
    parts = ['Swarm', 'press Abort again to stop']
  } else if (state.pendingApproval?.status === 'APPROVED' && !isRunActive(state)) {
    parts = ['Swarm', 'Launching']
  } else {
    switch (state.phase) {
      case 'STARTING':
        parts = ['Swarm', 'Planning']
        break
      case 'WAVE_ROLLOVER':
        parts = ['Swarm', ...(state.currentWave > 0 ? [waveOf(state)] : []), 'Planning', tokens]
        break
      case 'RUNNING':
      case 'REVIEWING': {
        if (state.currentWave < 1) {
          parts = ['Swarm', 'Planning', tokens]
          break
        }
        parts = ['Swarm', waveOf(state), waveStepWord(state), tasks, tokens]
        break
      }
      case 'ABORTING':
        parts = ['Swarm', 'Aborting']
        break
      default:
        return state.scouting ? SCOUTING_STATUS : undefined
    }
  }
  return clip(parts.join(' · '), STATUS_LINE_MAX)
}

// ---------------------------------------------------------------------------------------------
// The token ledger table (/swarm-tokens, the TOKENS tab, the final summary)

/** The Main Chat ledger table's columns: compact `k` units, so a row fits a split ~105-col chat. */
export const LEDGER_COLUMNS = ['Agent', 'Tier', 'Trn', 'Peak/Cap', 'In', 'Hit', 'Wr', 'Out', 'Total'] as const

/** Columns that hold numbers, right-aligned. */
const NUMERIC_COLUMNS = new Set<number>([2, 3, 4, 5, 6, 7, 8])
/** No ledger report line is wider than this (Main Chat beside the 72-col pane on a 180-col screen). */
export const LEDGER_REPORT_MAX_COLUMNS = 97
const REPORT_AGENT_MAX = 14
const REPORT_CELL_MAX = 12

const TIER_LABELS: Readonly<Record<LedgerTier, string>> = {
  scout: 'scout',
  haiku: 'haiku',
  sonnet: 'sonnet',
  opus_orchestrator: 'opus-or',
  opus_reviewer: 'opus-rv',
}

/** `0`, `48`, `0.6k`, `4.9k`, `114.1k`, `1.25M`: compact token units for tight columns. */
export function formatTokensK(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '?'
  if (tokens < 100) return String(Math.round(tokens))
  if (tokens < 999_950) return `${(tokens / 1000).toFixed(1)}k`
  return `${(tokens / 1_000_000).toFixed(2)}M`
}

/** A cap: `120k`, `95k`, `40k` (whole thousands without the `.0`). */
export function formatCap(tokens: number): string {
  if (Number.isFinite(tokens) && tokens >= 1000 && tokens % 1000 === 0 && tokens < 1_000_000) return `${tokens / 1000}k`
  return formatTokensK(tokens)
}

/**
 * The short id a person reads for an agent run: `scout-mxg5ottc-14eb43` -> `scout-1` (by order
 * among the ledger's scouts), `reviewer-w1-c2` -> `rev-w1-c2`; anything else as is.
 */
export function displayAgentId(agentRunId: string, ledger: readonly Pick<AgentTokenLedgerEntry, 'agent_run_id' | 'role'>[] = []): string {
  if (/^scout-/.test(agentRunId) || ledger.some(entry => entry.agent_run_id === agentRunId && entry.role === 'scout')) {
    const scouts = ledger.filter(entry => entry.role === 'scout' || /^scout-/.test(entry.agent_run_id)).map(entry => entry.agent_run_id)
    const at = scouts.indexOf(agentRunId)
    return `scout-${at === -1 ? 1 : at + 1}`
  }
  return agentRunId.replace(/^reviewer-/, 'rev-')
}

/** A title without the role prefixes a scout or orchestrator row repeats (`scout: Scout: ...`). */
export function cleanAgentTitle(title: string): string {
  let text = title.replace(/\s+/g, ' ').trim()
  for (;;) {
    const next = text.replace(/^(scout|orchestrator|reviewer|worker|fix[_ ]worker|planner)\s*:\s*/i, '')
    if (next === text) break
    text = next
  }
  return text === '' ? title.trim() : text
}

/** Peak context over the soft cap, `!` once the soft or hard cap was reached. */
function peakOfEntry(entry: AgentTokenLedgerEntry): string {
  return `${formatTokensK(entry.peak_step_context_tokens)}/${formatCap(entry.soft_cap)}${entry.cap_status === 'OK' ? '' : '!'}`
}

function turnsOfEntry(entry: AgentTokenLedgerEntry): string {
  return entry.max_turns !== undefined ? `${entry.turns_completed}/${entry.max_turns}` : String(entry.turns_completed)
}

/** One row of cells per ledger entry, in ledger order (the Main Chat table). */
export function ledgerTableRows(ledger: readonly AgentTokenLedgerEntry[]): string[][] {
  return ledger.map(entry => [
    // The ids the pane shows (v0.1.16): scout-N for random scout ids, rev-wN for reviewer-wN.
    clip(displayAgentId(entry.agent_run_id, ledger), REPORT_AGENT_MAX),
    TIER_LABELS[entry.tier],
    clip(turnsOfEntry(entry), 5),
    clip(peakOfEntry(entry), REPORT_CELL_MAX),
    formatTokensK(entry.fresh_input_tokens),
    formatTokensK(entry.cache_read_input_tokens),
    formatTokensK(entry.cache_creation_input_tokens),
    formatTokensK(entry.output_tokens),
    formatTokensK(entry.total_tokens),
  ])
}

/** Pads every cell to its column's width (numbers right, text left). */
export function alignColumns(rows: readonly (readonly string[])[]): string[][] {
  // At least 3 wide, so a `--:` / `---` rule cell is exactly as wide as its column's cells.
  const widths: number[] = rows[0]?.map(() => 3) ?? []
  for (const row of rows) row.forEach((cell, index) => (widths[index] = Math.max(widths[index] ?? 0, cell.length)))
  return rows.map(row =>
    row.map((cell, index) => (NUMERIC_COLUMNS.has(index) ? cell.padStart(widths[index] ?? 0) : cell.padEnd(widths[index] ?? 0))),
  )
}

export function formatTierSubtotals(summary: RunTokenSummary): string {
  const tiers: [string, TierSubtotal][] = [
    ['Opus', summary.byTier.opus],
    ['Sonnet', summary.byTier.sonnet],
    ['Haiku', summary.byTier.haiku],
  ]
  return tiers.map(([name, tier]) => `${name} ${formatTokensK(tier.total)} (${formatPercent(tier.sharePercent)}, ${tier.agents})`).join(' · ')
}

/** `114.1k tok · in 8.7k · hit 67.5k · wr 27.8k · out 10.1k`. */
export function formatRunTotals(summary: RunTokenSummary): string {
  return [
    `${formatTokens(summary.grandTotal)} tok`,
    `in ${formatTokensK(summary.freshInput)}`,
    `hit ${formatTokensK(summary.cacheRead)}`,
    `wr ${formatTokensK(summary.cacheWrite)}`,
    `out ${formatTokensK(summary.output)}`,
  ].join(' · ')
}

/** `warm 88.6% · net 65.0% · cap breaches 0 · zero-token steps 1`. */
export function formatCacheLine(summary: RunTokenSummary): string {
  return [
    `warm ${formatPercent(summary.warmReuseRatio * 100)}`,
    `net ${formatPercent(summary.netCacheRatio * 100)}`,
    `cap breaches ${summary.capBreaches}`,
    `zero-token steps ${summary.deterministicSteps}`,
  ].join(' · ')
}

/**
 * A deterministic Markdown report of the whole ledger for `/swarm-tokens` (no model call) and the
 * final DONE / BLOCKED wake-up: compact `k` units, and no line wider than 97 columns, so no table
 * row wraps in a Main Chat split beside the pane.
 */
export function formatTokenLedgerReport(state: SwarmUiState): string {
  const summary = computeRunTokenSummary(state.agentLedger, state.deterministicSteps)
  const lines = [clip(`Token usage · ${state.missionId ?? 'no mission'} · ${state.phase}`, LEDGER_REPORT_MAX_COLUMNS), '']
  if (state.agentLedger.length === 0) {
    lines.push('No agent has run yet.')
  } else {
    const aligned = alignColumns([[...LEDGER_COLUMNS], ...ledgerTableRows(state.agentLedger)])
    const widths = (aligned[0] ?? []).map(cell => cell.length)
    const rule = widths.map((width, index) => (NUMERIC_COLUMNS.has(index) ? `${'-'.repeat(width - 1)}:` : '-'.repeat(width)))
    const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |`
    lines.push(row(aligned[0] ?? []), row(rule), ...aligned.slice(1).map(row))
  }
  const sources = { RECONCILED_MODEL_USAGE: 0, LIVE_STREAM_ESTIMATE: 0, PARTIAL_ON_ABORT: 0 }
  for (const entry of state.agentLedger) sources[entry.accounting_source] += 1
  lines.push(
    '',
    `Whole run: ${formatRunTotals(summary)}`,
    `Cache: ${formatCacheLine(summary)}`,
    `Tiers: ${formatTierSubtotals(summary)}`,
    `Accounting: ${sources.RECONCILED_MODEL_USAGE} reconciled · ${sources.LIVE_STREAM_ESTIMATE} live estimate · ${sources.PARTIAL_ON_ABORT} partial on abort`,
  )
  return lines.map(line => clip(line, LEDGER_REPORT_MAX_COLUMNS)).join('\n')
}

// ---------------------------------------------------------------------------------------------
// The dashboard pane, line by line (pure: hooks/pane-view.tsx draws these; specs check widths)

/** Every pane text line fits this many columns (a 72-col pane, its frame and 1-col padding). */
export const PANE_TEXT_WIDTH = 64

export type PaneTone = 'claude' | 'success' | 'warning' | 'error'
export type PaneLine = {
  key: string
  text: string
  tone?: PaneTone
  bold?: boolean
  dim?: boolean
  /** A wave header: pressing it folds or unfolds that wave's tasks. */
  waveToggle?: number
  /** v0.1.16: a status word the line ends with (` · failed`): kept whole when the line is refit. */
  suffix?: string
}

/**
 * One pane line refit to a narrower body (v0.1.16 split screen): the progress rule is redrawn at
 * exactly `width` cells (never cut to `...`), a status suffix is reserved first and the title cut
 * on its left, and any other line is cut with `…` before the terminal would cut it.
 */
export function refitPaneLine(line: PaneLine, width: number): PaneLine {
  if (width >= PANE_TEXT_WIDTH || line.text.length <= width) return line
  if (line.key === 'bar') {
    const percent = Number(/(\d+)%$/.exec(line.text)?.[1] ?? '0')
    const cells = Math.max(1, width - 5)
    const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * cells)
    return { ...line, text: `${'━'.repeat(filled)}${'─'.repeat(cells - filled)} ${String(percent).padStart(3)}%` }
  }
  if (line.suffix !== undefined && line.text.endsWith(` · ${line.suffix}`)) {
    const head = line.text.slice(0, line.text.length - line.suffix.length - 3).trimEnd()
    return { ...line, text: `${fitLine(head, Math.max(4, width - line.suffix.length - 3))} · ${line.suffix}` }
  }
  return { ...line, text: fitLine(line.text, width) }
}

/** The text width inside the pane's 1-col padding for a host body of `bodyColumns`, at most 64. */
export function paneTextWidth(bodyColumns: number | undefined): number {
  if (bodyColumns === undefined || !Number.isFinite(bodyColumns) || bodyColumns <= 0) return PANE_TEXT_WIDTH
  return Math.max(24, Math.min(PANE_TEXT_WIDTH, Math.floor(bodyColumns) - 2))
}

/** Cut to `width` columns with `…`. */
export function fitLine(text: string, width = PANE_TEXT_WIDTH): string {
  return clip(text.replace(/[\u0000-\u001f\u007f]/g, ' '), width)
}

/**
 * Cut to `width` columns at a word boundary with `…`, so no word is clipped mid-way (v0.1.16 Plan
 * Preview); a single word longer than the room (a long path) is still cut with `…`.
 */
export function fitWords(text: string, width = PANE_TEXT_WIDTH): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (flat.length <= width) return flat
  const room = flat.slice(0, Math.max(0, width - 1))
  const space = room.lastIndexOf(' ')
  if (space <= 0) return clip(flat, width)
  return `${room.slice(0, space).replace(/[\s,;:·-]+$/, '')}…`
}

/** Word-wrapped to `width`, at most `maxLines` lines (the last cut with `…`; at a word boundary with `wholeWords`). */
export function wrapLine(text: string, width = PANE_TEXT_WIDTH, maxLines = 6, wholeWords = false): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(word => word !== '')
  const lines: string[] = []
  let line = ''
  for (let word of words) {
    while (word.length > width) {
      if (line !== '') {
        lines.push(line)
        line = ''
      }
      lines.push(word.slice(0, width))
      word = word.slice(width)
    }
    if (line === '') line = word
    else if (line.length + 1 + word.length <= width) line = `${line} ${word}`
    else {
      lines.push(line)
      line = word
    }
  }
  if (line !== '') lines.push(line)
  if (lines.length <= maxLines) return lines
  const kept = lines.slice(0, maxLines)
  const rest = `${kept[maxLines - 1] ?? ''} ${lines.slice(maxLines).join(' ')}`
  kept[maxLines - 1] = wholeWords ? fitWords(rest, width) : clip(rest, width)
  return kept
}

/**
 * v0.1.16: word-wraps an error or blocker for the pane. A line breaks at a space, or right after
 * a colon, comma or slash, so a long path or `file:line` list wraps instead of being chopped; a
 * piece with no break point is split at the width. Past `maxLines` the last line ends at its last
 * break point that fits: never an ellipsis or a cut word.
 */
export function wrapAtBreaks(text: string, width = PANE_TEXT_WIDTH, maxLines = 5): string[] {
  const pieces = text.replace(/\s+/g, ' ').trim().match(/[^ :,/]*[:,/]+|[^ :,/]+| /g) ?? []
  const lines: string[] = []
  let line = ''
  const flush = () => {
    if (line.trim() !== '') lines.push(line.trim())
    line = ''
  }
  for (let piece of pieces) {
    if (piece === ' ') {
      if (line !== '') line += ' '
      continue
    }
    while (piece.length > width) {
      flush()
      lines.push(piece.slice(0, width))
      piece = piece.slice(width)
    }
    if (line.trimEnd().length + (line.endsWith(' ') ? 1 : 0) + piece.length > width) flush()
    line += piece
  }
  flush()
  return lines.slice(0, maxLines)
}

/** `━━━━━━━━░░░░`: `width` cells, filled up to `ratio` (0..1). */
export function unicodeBar(ratio: number, width: number): string {
  const cells = Math.max(1, Math.floor(width))
  const filled = Math.round((Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0) * cells)
  return '━'.repeat(filled) + '░'.repeat(cells - filled)
}

/** The wave's step in the words the pane, the status line and the header share (sentence case). */
const WAVE_WORDS: Readonly<Record<WavePhase, string>> = {
  QUEUED: 'Planning',
  CODING: 'Coding',
  VERIFYING: 'Verifying',
  REVIEWING: 'Reviewing',
  FIXING: 'Fixing',
  MERGING: 'Merging',
  MERGED: 'Merged',
  BLOCKED: 'Blocked',
}

/**
 * The wave phase the person should read (v0.1.16): a CODING wave whose worker is running its
 * verify command reads VERIFYING, so the header, stepper, wave row and task row never disagree
 * with the worker card's `verifying: ...`. The reading is monotonic: once shown, VERIFYING is
 * latched on the wave (`verifyLatched`) until the wave's own phase moves on, so the worker card
 * retiring never dips the header back to CODING for the frame before the supervisor's VERIFYING.
 */
export function effectiveWavePhase(state: SwarmUiState, wave: SwarmWaveView): WavePhase {
  if (wave.phase !== 'CODING') return wave.phase
  if (wave.verifyLatched === true) return 'VERIFYING'
  const verifying = (action: string | null | undefined) => typeof action === 'string' && /^verifying\b/i.test(action)
  const tasks = state.tasksByWave[String(wave.waveNumber)] ?? []
  const byTask = tasks.some(task => task.status === 'VERIFYING' || (task.status === 'ACTIVE' && verifying(task.current_action)))
  const byAgent = wave.waveNumber === state.currentWave && state.activeAgents.some(agent => (agent.role === 'worker' || agent.role === 'fix_worker') && verifying(agent.currentAction))
  return byTask || byAgent ? 'VERIFYING' : 'CODING'
}

/** The current wave's step as a word: `Coding`, `Verifying`, `Reviewing`, `Fixing`, `Merging`, ... */
export function waveStepWord(state: SwarmUiState): string {
  const wave = currentWaveView(state)
  if (state.phase === 'REVIEWING' && wave?.phase !== 'FIXING') return 'Reviewing'
  return wave === undefined ? 'Coding' : (WAVE_WORDS[effectiveWavePhase(state, wave)] ?? 'Coding')
}

/** A stale (set-aside) or no proposal, and no run: the pane reads Ready. */
function isReadyView(state: SwarmUiState): boolean {
  if (state.phase === 'IDLE' || state.phase === 'SCOUTING') return true
  return state.phase === 'MISSION_PROPOSED' && state.pendingApproval?.status !== 'PENDING_APPROVAL' && state.pendingApproval?.status !== 'APPROVED'
}

/** A staged plan awaiting /approve, or approved and launching: the Plan Preview. */
function isPlanView(state: SwarmUiState): boolean {
  return state.phase === 'MISSION_PROPOSED' && (state.pendingApproval?.status === 'PENDING_APPROVAL' || state.pendingApproval?.status === 'APPROVED')
}

/**
 * The header's state words after `Swarm · ` (v0.1.16, sentence case): `Ready`, `Plan ready`,
 * `Launching`, `Planning`, `Wave 1/2 · Verifying`, `Done`, `Blocked`, `Needs you`, ...
 */
export function phaseBadge(state: SwarmUiState): string {
  if (isReadyView(state)) return 'Ready'
  switch (state.phase) {
    case 'MISSION_PROPOSED':
      return state.pendingApproval?.status === 'APPROVED' ? 'Launching' : 'Plan ready'
    case 'STARTING':
      return 'Planning'
    case 'WAVE_ROLLOVER':
      return state.currentWave > 0 ? `${waveOf(state)} · Planning` : 'Planning'
    case 'RUNNING':
    case 'REVIEWING':
      return state.currentWave < 1 ? 'Planning' : `${waveOf(state)} · ${waveStepWord(state)}`
    case 'BLOCKED':
      return state.blocker !== null && (state.blocker.boardStatus === 'FAILED' || isCodeGateFailure(state.blocker.code)) ? 'Failed' : 'Blocked'
    case 'NEEDS_USER':
      return 'Needs you'
    case 'ABORTING':
      return 'Aborting'
    case 'ABORTED':
      return 'Aborted'
    case 'DONE':
      return 'Done'
    case 'ORPHAN_RECOVERY':
      return 'Orphaned run'
    default:
      return 'Ready'
  }
}

function badgeTone(state: SwarmUiState): PaneTone {
  switch (state.phase) {
    case 'DONE':
      return 'success'
    case 'BLOCKED':
    case 'ABORTED':
    case 'ABORTING':
      return 'error'
    case 'NEEDS_USER':
    case 'ORPHAN_RECOVERY':
      return 'warning'
    default:
      return 'claude'
  }
}

const TIER_NAMES: Readonly<Record<LedgerTier, string>> = {
  scout: 'Scout',
  haiku: 'Haiku',
  sonnet: 'Sonnet',
  opus_orchestrator: 'Opus',
  opus_reviewer: 'Opus',
}

/** The tab buttons' labels (the terminal draws the `[ ]` itself): `▸ Progress`, `Usage · 32.2k`. */
export function paneTabLabels(state: SwarmUiState): { progress: string; tokens: string } {
  const total = computeRunTokenSummary(state.agentLedger, state.deterministicSteps).grandTotal
  const mark = (tab: SwarmTab) => (state.activeTab === tab ? '▸ ' : '')
  return {
    progress: `${mark('PROGRESS')}Progress`,
    tokens: `${mark('TOKENS')}Usage${total > 0 ? ` · ${formatTokens(total)}` : ''}`,
  }
}

/** The subtle, non-mission line a Main Chat scout shows while it runs (no Abort: it is not a swarm). */
export const SCOUT_PANE_LINE = 'Scout · scanning repo (read-only, Haiku 5.5)'

/** The Ready screen's Progress body: what the swarm is for, and the caps, in plain words. */
export function paneIdleLines(state: SwarmUiState): { head: PaneLine[]; body: PaneLine[] } {
  const head: PaneLine[] = [
    { key: 'title', text: 'Swarm · Ready', tone: 'claude', bold: true },
    { key: 'sub', text: 'Nothing running', dim: true },
  ]
  const body: PaneLine[] =
    state.activeTab === 'TOKENS'
      ? [
          { key: 'what', text: 'No usage yet. Totals appear once a scout or swarm runs.' },
          { key: 'gap', text: '' },
          { key: 'warm', text: 'Warm cache  share of input read from the prompt cache', dim: true },
          { key: 'net', text: 'Net         cache reads over all input, writes included', dim: true },
        ]
      : [
          { key: 'what', text: 'Describe a change in chat. Quick fixes stay native;' },
          { key: 'what-2', text: 'multi-file work is staged here as a plan you approve.' },
          { key: 'gap', text: '' },
          { key: 'caps', text: 'Caps     Haiku 80k · Sonnet 120k · Opus 120k per agent', dim: true },
          { key: 'workers', text: 'Workers  up to 3 per wave · Scout 40k, read-only', dim: true },
        ]
  return { head, body: body.map(line => ({ ...line, text: fitLine(line.text) })) }
}

/** Stepper steps (v0.1.16): Plan, then the wave's 4 phases Code, Verify, Review and Merge. */
export const STEPPER_STEPS = ['Plan', 'Code', 'Verify', 'Review', 'Merge'] as const

/**
 * The one-line wave stepper (v0.1.16): `✓ Plan  ▸ Code  · Verify  · Review  · Merge`. A step is
 * ✓ once the wave is past it, so a sub-200 ms VERIFYING / MERGING / MERGED transition leaves a
 * durable mark; a BLOCKED or ABORTED run puts ✗ on the step it stopped in. The wave itself is
 * named in the header, so the stepper carries no `W1/1` prefix.
 */
export function paneStepperLine(state: SwarmUiState): PaneLine {
  const wave = currentWaveView(state)
  let at: number
  let mark = '▸'
  switch (state.phase) {
    case 'IDLE':
    case 'SCOUTING':
    case 'MISSION_PROPOSED':
      at = -1
      break
    case 'STARTING':
    case 'WAVE_ROLLOVER':
      at = 0
      break
    case 'DONE':
      at = STEPPER_STEPS.length
      break
    case 'BLOCKED':
    case 'ABORTED':
    case 'ABORTING':
    case 'ORPHAN_RECOVERY':
      mark = '✗'
      at = wave === undefined ? 0 : Math.min(STEPPER_STEPS.length - 1, wave.phase === 'BLOCKED' ? Math.max(0, wave.reachedStep ?? 0) : waveStepIndex(effectiveWavePhase(state, wave)))
      break
    default:
      at = wave === undefined ? 0 : waveStepIndex(effectiveWavePhase(state, wave))
  }
  const steps = STEPPER_STEPS.map((name, index) => `${index < at ? '✓' : index === at ? mark : '·'} ${name}`).join('  ')
  const tone: PaneTone | undefined = mark === '✗' ? 'error' : at >= STEPPER_STEPS.length ? 'success' : at < 0 ? undefined : 'claude'
  return { key: 'stepper', text: fitLine(steps), ...(tone === undefined ? { dim: true } : { tone }) }
}

/** `━━━━━━━━──────── 60%`: a slim bar the full text width. */
export function paneProgressBarLine(state: SwarmUiState, width = PANE_TEXT_WIDTH): PaneLine {
  const { percent } = state.overallProgress
  const cells = Math.max(1, width - 5)
  const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * cells)
  return { key: 'bar', text: `${'━'.repeat(filled)}${'─'.repeat(cells - filled)} ${String(percent).padStart(3)}%`, tone: state.phase === 'DONE' ? 'success' : state.phase === 'BLOCKED' || state.phase === 'ABORTED' ? 'error' : 'claude' }
}

/**
 * The pinned head (v0.1.16): always exactly PANE_HEAD_ROWS rows (title, one muted line, a
 * breathing row) in every state, so the tab row never moves. Titles: `Swarm · Ready`,
 * `Swarm · Plan ready`, `Swarm · Wave 1/2 · Verifying`, `Swarm · Done`, ...
 */
export function paneHeaderLines(state: SwarmUiState, governance: GovernanceMode = 'auto'): PaneLine[] {
  const { completedTasks, totalTasks } = state.overallProgress
  const branch = state.stagingBranch ?? (state.missionId !== null ? `swarm/${state.missionId}` : 'no branch yet')
  const mission = state.missionId ?? 'mission'
  let sub: string
  if (isReadyView(state)) sub = `Nothing running · mode ${governance}`
  else if (isPlanView(state)) sub = state.pendingApproval?.status === 'APPROVED' ? `${mission} · approved, starting` : `${mission} · awaiting /approve`
  // v0.1.16: the branch names the mission once (<= 56 cols even for a 36-char slug).
  else sub = `${branch} · ${completedTasks}/${totalTasks} tasks`
  return [
    { key: 'title', text: fitLine(`Swarm · ${phaseBadge(state)}`), tone: isReadyView(state) || isPlanView(state) ? 'claude' : badgeTone(state), bold: true },
    { key: 'sub', text: fitLine(sub), dim: true },
    { key: 'head-gap', text: '' },
  ]
}

/** What the person should read before the waves: a scout, a set-aside plan, a blocker or a question. */
export function paneNoticeLines(state: SwarmUiState): PaneLine[] {
  const lines: PaneLine[] = []
  if (state.scouting && !isRunActive(state)) lines.push({ key: 'scout', text: fitLine(SCOUT_PANE_LINE), dim: true })
  const pending = state.pendingApproval
  if (pending?.status === 'STALE_ON_EDIT') lines.push({ key: 'set-aside', text: fitLine(`Draft set aside · ${pending.missionId}`), dim: true })
  const blocked = isStoppedPhase(state.phase)
  const why = state.attention ?? state.blocker?.reason ?? null
  if (why !== null && state.phase !== 'MISSION_PROPOSED') {
    const tone: PaneTone = state.phase === 'BLOCKED' || state.phase === 'ABORTED' ? 'error' : 'warning'
    wrapAtBreaks(why, PANE_TEXT_WIDTH, 5).forEach((text, index) => lines.push({ key: `why-${index}`, text, tone }))
  }
  if (blocked && state.phase !== 'NEEDS_USER') {
    const where = state.blocker?.partialDiffPath ?? null
    if (where !== null) lines.push({ key: 'diff', text: fitLine(`Partial diff  ${where}`), dim: true })
    lines.push({ key: 'hint', text: fitLine('Next: /swarm-reset archives the run (branch and diffs kept).'), dim: true })
  }
  return lines
}

/** Label column of the Plan Preview: `Files    `, `Checks   `, ... */
const PLAN_LABEL = 9

/** Rows the Plan Preview gives the goal: 8 rows of 64 hold a whole 450-char (FLAT_GOAL_MAX) goal. */
export const PLAN_GOAL_ROWS = 8

/** The untracked-.env note as one short Plan Preview row (the receipt keeps the full sentence). */
export const UNTRACKED_ENV_PANE = 'root .env untracked · not in worktrees'

/**
 * Tab 1 while a plan is staged (v0.1.16): the goal word-wrapped over up to PLAN_GOAL_ROWS lines (a whole
 * 450-char goal), then the target files, the checks, the verify commands and the guards, each a labelled
 * group, folded to fit `budget` rows. A check or guard longer than its row ends at a word with `…`; when
 * the rows run short the goal folds last, down to 4 rows, its last row ending with `…`.
 */
export function panePlanLines(state: SwarmUiState, budget = Number.POSITIVE_INFINITY, width = PANE_TEXT_WIDTH): PaneLine[] {
  const plan = state.planPreview
  if (plan === null) {
    const id = state.pendingApproval?.missionId ?? ''
    return [{ key: 'plan-none', text: fitLine(state.pendingApproval?.status === 'APPROVED' ? `Plan ${id} is approved; the swarm is starting.` : `Plan ${id} is staged. Run /approve to start it.`) }]
  }
  // A group shows up to `max` rows; past that, its last row reads `+N more` (a 1-row group keeps
  // its first item and appends the count), so every label stays on screen.
  const group = (key: string, label: string, items: readonly string[], max: number, numbered: boolean): PaneLine[] => {
    if (items.length === 0) return []
    const over = items.length > max
    const shown = over ? items.slice(0, Math.max(1, max - 1)) : items
    const rest = items.length - shown.length
    const rows = shown.map((item, index) => {
      const head = `${(index === 0 ? label : '').padEnd(PLAN_LABEL)}${numbered ? `${index + 1}  ` : ''}`
      const tail = over && max <= 1 ? ` +${rest} more` : ''
      return { key: `${key}-${index}`, text: `${head}${fitWords(item, PANE_TEXT_WIDTH - head.length - tail.length)}${tail}` }
    })
    if (over && max > 1) rows.push({ key: `${key}-more`, text: `${''.padEnd(PLAN_LABEL)}+${rest} more` })
    return rows
  }
  const warning = planWarningLines(plan, width)
  // Everything shows when it fits; otherwise groups shrink in this order until the plan fits.
  const max = { goal: PLAN_GOAL_ROWS, file: 3, check: 5, verify: 4, guard: 3, env: 3 }
  // What Main Chat probed (env_verified, word-wrapped to 2 rows, never cut mid-word) and the
  // worktree .env note, as muted rows.
  const env = (plan.env ?? []).flatMap(item => (item === UNTRACKED_ENV_NOTE ? [UNTRACKED_ENV_PANE] : wrapLine(item, PANE_TEXT_WIDTH - PLAN_LABEL, 2, true)))
  const build = (): PaneLine[] => [
    ...wrapLine(plan.goal, PANE_TEXT_WIDTH, max.goal, true).map((text, index): PaneLine => ({ key: `goal-${index}`, text, bold: true })),
    { key: 'plan-gap', text: '' },
    ...group('file', 'Files', plan.files, max.file, false),
    ...group('check', 'Checks', plan.checks, max.check, true),
    ...group('verify', 'Verify', plan.verify, max.verify, false),
    ...group('env', 'Env', env, max.env, false).map(line => ({ ...line, dim: true })),
    ...group('guard', 'Guards', plan.guards, max.guard, false).map(line => ({ ...line, dim: true })),
  ]
  const shrink: Array<keyof typeof max> = ['guard', 'verify', 'guard', 'env', 'file', 'check', 'verify', 'check', 'file', 'guard', 'check', 'goal', 'goal', 'goal', 'goal']
  // The warning rows are kept whatever the budget: the plan body is cut first.
  const room = Math.max(1, budget) - warning.length
  let lines = build()
  for (const key of shrink) {
    if (lines.length <= room) break
    if (max[key] > (key === 'goal' ? 4 : 1)) max[key] -= 1
    lines = build()
  }
  return [...lines.slice(0, Math.max(0, room)), ...warning].slice(0, Math.max(1, budget))
}

/** FIX-LIVE-3d: the keys of a plan's warning rows (`no-verify`, `breaking-edits`, and `-1`, `-2` for wrapped rows). */
export const PLAN_WARNING_KEY = /^(no-verify|breaking-edits)(-\d+)?$/

/**
 * The plan's approval-relevant warnings, word-wrapped to `width` and never clipped (FIX-LIVE-3d):
 * verification off, and breaking test edits allowed (FIX-LIVE-3b: a waived gate is shown before
 * /approve, like verification off). These are every warning row the Plan Preview has.
 */
export function planWarningLines(plan: SwarmPlanPreview, width = PANE_TEXT_WIDTH): PaneLine[] {
  const texts: Array<[string, string]> = [
    ...(plan.verificationDisabled ? [['no-verify', NO_VERIFICATION_LINE] as [string, string]] : []),
    ...(plan.breakingTestEdits === true ? [['breaking-edits', BREAKING_TEST_EDITS_LINE] as [string, string]] : []),
  ]
  return texts.flatMap(([key, text]) =>
    wrapLine(text, Math.max(1, Math.floor(width)), Number.POSITIVE_INFINITY, true).map((row, index): PaneLine => ({ key: index === 0 ? key : `${key}-${index}`, text: row, tone: 'warning' })),
  )
}

const TASK_MARKS: Readonly<Record<TaskProgressRecord['status'], { mark: string; word: string; tone?: PaneTone; dim?: true }>> = {
  QUEUED: { mark: '○', word: 'queued', dim: true },
  ACTIVE: { mark: '●', word: 'coding', tone: 'claude' },
  VERIFYING: { mark: '●', word: 'verifying', tone: 'claude' },
  FIXING: { mark: '●', word: 'fixing', tone: 'claude' },
  DONE: { mark: '✓', word: 'done', tone: 'success' },
  NEED_CONTEXT: { mark: '?', word: 'needs context', tone: 'warning' },
  SOFT_CAPPED: { mark: '?', word: 'soft cap', tone: 'warning' },
  HARD_CAPPED: { mark: '✗', word: 'hard cap', tone: 'error' },
  FAILED: { mark: '✗', word: 'failed', tone: 'error' },
  ABORTED: { mark: '✗', word: 'aborted', tone: 'error' },
}

/** Task titles are cut at this column whatever the status word after them (the longest is `needs context`). */
export const TASK_TITLE_COLUMNS = PANE_TEXT_WIDTH - ' · '.length - Math.max(...Object.values(TASK_MARKS).map(look => look.word.length))

/** Two lines per live agent: who and what [tier · turn], then a context bar and the current action. */
export function paneAgentCardLines(state: SwarmUiState, agent: SwarmActiveAgent): PaneLine[] {
  const id = agent.taskId ?? displayAgentId(agent.agentRunId, state.agentLedger)
  const title = cleanAgentTitle(agent.title)
  const suffix = ` [${TIER_NAMES[agent.tier]} · T${agent.turn}${agent.maxTurns !== null ? `/${agent.maxTurns}` : ''}]`
  const head = `${fitLine(`● ${id} · ${title}`, PANE_TEXT_WIDTH - suffix.length)}${suffix}`
  const gauge = agent.gauge
  const used = `${formatTokensK(gauge.stepContextTokens)}/${formatCap(gauge.softCap)}`
  const action = agent.currentAction ?? (agent.role === 'orchestrator' ? 'planning waves & budgets' : 'working')
  const tone: PaneTone | undefined = gauge.zone === 'HEALTHY' ? undefined : gauge.color
  return [
    { key: `agent-${agent.agentRunId}`, text: head, tone: 'claude' },
    { key: `agent-${agent.agentRunId}-bar`, text: fitLine(`  ${unicodeBar(gauge.softCap > 0 ? gauge.stepContextTokens / gauge.softCap : 0, 12)} ${used} · ${action}`), ...(tone === undefined ? { dim: true } : { tone }) },
  ]
}

/** What the Active slot says while no agent holds it (the supervisor's own 0-token steps). */
function idleSlotText(state: SwarmUiState): string {
  if (state.phase === 'STARTING' || state.phase === 'WAVE_ROLLOVER') return '● Opus orchestrator · planning waves and budgets…'
  const wave = currentWaveView(state)
  const phase = wave === undefined ? 'QUEUED' : effectiveWavePhase(state, wave)
  if (phase === 'VERIFYING') return '○ Supervisor · running verify gates (0 tokens)'
  if (phase === 'MERGING' || phase === 'MERGED') return '○ Supervisor · merging and proving (0 tokens)'
  if (phase === 'REVIEWING' || phase === 'FIXING') return '○ Supervisor · preparing the Opus review (0 tokens)'
  return '○ Supervisor · next step (0 tokens)'
}

/**
 * Tab 1 during and after a run: the Active slot (fixed height during a run: 2 rows per worker the
 * wave may run, 1..3), then the Waves list with each open wave's tasks. With `maxLines`, windowed
 * to that many rows (live agents, the current wave and live tasks first, then nearby waves and
 * recent tasks) with a `+N more lines` summary row.
 */
export function paneProgressLines(state: SwarmUiState, maxLines = Number.POSITIVE_INFINITY): PaneLine[] {
  const lines: PaneLine[] = []
  const ranked: RankedLine[] = []
  const add = (line: PaneLine, rank: number, kind: WindowKind): void => {
    lines.push(line)
    ranked.push({ line, rank, kind })
  }
  const agents = state.activeAgents
  if (agents.length > 0 || isRunActive(state)) {
    add({ key: 'active', text: 'Active', bold: true }, 0, 'head')
    const waveTasks = (state.tasksByWave[String(state.currentWave)] ?? []).length
    const slots = Math.max(agents.length, Math.min(3, Math.max(1, waveTasks)))
    agents.forEach((agent, index) => {
      const [head, bar] = paneAgentCardLines(state, agent)
      add(head as PaneLine, 1 + index / 1_000, 'agent')
      add(bar as PaneLine, 3 + index / 1_000, 'detail')
    })
    // Empty slot rows keep the Active block one height during a run; they fold (silently, before
    // any live line) only when a big milestone overflows the body.
    for (let slot = agents.length; slot < slots; slot++) {
      if (slot === agents.length) add({ key: `slot-${slot}`, text: fitLine(idleSlotText(state)), dim: true }, 0, 'head')
      else add({ key: `slot-${slot}`, text: '' }, 8, 'space')
      add({ key: `slot-${slot}-bar`, text: '' }, 8, 'space')
    }
  }
  if (state.waves.length > 0) {
    if (lines.length > 0) add({ key: 'waves-gap', text: '' }, 9, 'space')
    add({ key: 'waves', text: 'Waves', bold: true }, 0, 'head')
    for (const wave of state.waves) {
      const tasks = state.tasksByWave[String(wave.waveNumber)] ?? []
      const done = tasks.filter(task => task.status === 'DONE').length
      const isCurrent = wave.waveNumber === state.currentWave
      const shown = effectiveWavePhase(state, wave)
      // v0.1.16: the wave a stopped run died in reads `Failed` / `Blocked`, never its last live step.
      const stopped = state.phase === 'BLOCKED' && wave.phase !== 'MERGED' && (wave.phase === 'BLOCKED' || isCurrent)
      const mark = wave.phase === 'MERGED' ? '✓' : stopped || wave.phase === 'BLOCKED' ? '✗' : isCurrent && state.phase !== 'DONE' ? '●' : '○'
      const tone: PaneTone | undefined = wave.phase === 'MERGED' ? 'success' : stopped || wave.phase === 'BLOCKED' ? 'error' : isCurrent ? 'claude' : undefined
      const open = state.expandedWaves.includes(wave.waveNumber)
      const distance = Math.abs(wave.waveNumber - (state.currentWave ?? wave.waveNumber))
      const word = stopped ? phaseBadge(state) : shown === 'QUEUED' ? 'Queued' : WAVE_WORDS[shown]
      add(
        {
          key: `wave-toggle-${wave.waveNumber}`,
          text: fitLine(`${mark} Wave ${wave.waveNumber} · ${word} · ${done}/${tasks.length}${open || tasks.length === 0 ? '' : ' ▸'}`),
          ...(tone === undefined ? { dim: true } : { tone }),
          bold: isCurrent,
          waveToggle: wave.waveNumber,
        },
        isCurrent ? 0 : 2 + distance / 100,
        'wave',
      )
      if (!open) continue
      tasks.forEach((task, index) => {
        const verifying = task.status === 'ACTIVE' && /^verifying\b/i.test(task.current_action)
        const look = TASK_MARKS[verifying ? 'VERIFYING' : task.status]
        const live = task.status !== 'DONE' && task.status !== 'QUEUED'
        add(
          {
            key: `task-${task.task_id}`,
            // The title is cut at one fixed column, so a status change never re-cuts it.
            text: `${fitLine(`  ${look.mark} ${task.task_id} · ${task.title}`, TASK_TITLE_COLUMNS)} · ${look.word}`,
            suffix: look.word,
            ...(look.tone === undefined ? {} : { tone: look.tone }),
            ...(look.dim === true ? { dim: true } : {}),
          },
          // Live tasks first, then queued in order, then the most recently finished.
          live ? 1.5 + index / 1_000 : task.status === 'QUEUED' ? 4 + distance / 100 + index / 10_000 : 5 + distance / 100 + (tasks.length - index) / 10_000,
          'task',
        )
      })
    }
  }
  return windowPaneLines(lines, ranked, maxLines)
}

/** The dashboard is a 72x22 box: 20 rows inside its border, 64 text columns inside its padding. */
export const PANE_INNER_ROWS = 20
/** The one geometry every `$.ui.open` of the dashboard asks for (v0.1.16): never 80 columns. */
export const PANE_OPEN_SIZE = { rows: 22, columns: 72 } as const
/** The pinned head's rows: the tab row is always row 3 (0-based) and the buttons the last row. */
export const PANE_HEAD_ROWS = 3
export const PANE_TAB_ROW = PANE_HEAD_ROWS

type WindowKind = 'head' | 'agent' | 'wave' | 'task' | 'detail' | 'tier' | 'space'
type RankedLine = { line: PaneLine; rank: number; kind: WindowKind }

/**
 * Keeps the lines that fit `maxLines`: blank breathing rows fold first and silently; past that,
 * the `maxLines - 1` lowest-rank lines stay in their original order and one `+N more lines` row
 * names what was folded away. Lines already within `maxLines` come back unchanged.
 */
export function windowPaneLines(lines: readonly PaneLine[], ranked: readonly RankedLine[], maxLines: number): PaneLine[] {
  if (lines.length <= maxLines) return [...lines]
  const spaces = ranked.filter(item => item.kind === 'space').map(item => item.line)
  if (spaces.length > 0) {
    const fold = new Set(spaces.slice(-Math.min(spaces.length, lines.length - Math.floor(maxLines))))
    const rest = ranked.filter(item => !fold.has(item.line))
    return windowPaneLines(
      rest.map(item => item.line),
      rest,
      maxLines,
    )
  }
  const keepCount = Math.max(0, Math.floor(maxLines) - 1)
  const order = ranked.map((item, index) => ({ ...item, index })).sort((a, b) => a.rank - b.rank || a.index - b.index)
  const kept = new Set(order.slice(0, keepCount).map(item => item.index))
  const dropped = order.slice(keepCount)
  const count = (kind: WindowKind) => dropped.filter(item => item.kind === kind).length
  const parts = [
    [count('task'), 'task'],
    [count('wave'), 'wave'],
    [count('agent'), 'agent'],
    [count('tier'), 'tier row'],
    [count('detail'), 'detail'],
  ] as const
  const named = parts.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}${n === 1 ? '' : 's'}`)
  const text = fitLine(`+${dropped.length} more line${dropped.length === 1 ? '' : 's'}${named.length > 0 ? ` (${named.join(' · ')})` : ''}`)
  return [...ranked.filter((_, index) => kept.has(index)).map(item => item.line), { key: 'window-more', text, dim: true }]
}

/** Phases a live supervisor is launching or running in: the only ones with an [ Abort ] button (v0.1.16). */
export function showsAbortButton(state: Pick<SwarmUiState, 'phase'>): boolean {
  return state.phase === 'STARTING' || state.phase === 'RUNNING' || state.phase === 'REVIEWING' || state.phase === 'WAVE_ROLLOVER'
}

/** A plan awaiting /approve: the only state with [ Approve ] and [ Dismiss ] buttons (v0.1.16). */
export function showsPlanButtons(state: SwarmUiState): boolean {
  return state.phase === 'MISSION_PROPOSED' && state.pendingApproval?.status === 'PENDING_APPROVAL'
}

/**
 * Rows the active tab's body may use so the head rows + tabs + body + footer + buttons fill
 * exactly PANE_INNER_ROWS: never fewer than 4.
 */
export function paneBodyBudget(state: SwarmUiState, rows = PANE_INNER_ROWS): number {
  return Math.max(4, rows - PANE_HEAD_ROWS - 1 - paneFooterLines(state).length - 1)
}

/** The active tab's body, windowed to `budget` rows (not padded). */
export function paneBodyLines(state: SwarmUiState, budget = paneBodyBudget(state), width = PANE_TEXT_WIDTH): PaneLine[] {
  if (state.activeTab === 'TOKENS') {
    if (state.agentLedger.length === 0) return windowPaneLines(paneIdleLines({ ...state, activeTab: 'TOKENS' }).body, [], budget)
    return paneTokenLines(state, budget)
  }
  const notices = paneNoticeLines(state)
  if (isReadyView(state)) return [...notices, ...(notices.length > 0 ? [{ key: 'notice-gap', text: '' }] : []), ...paneIdleLines(state).body].slice(0, budget)
  if (isPlanView(state)) return panePlanLines(state, budget, width)
  // The breathing row under the stepper folds first when the run's lines overflow the body.
  const roomy = paneProgressLines(state).length + notices.length + 4 <= budget
  const head = [paneProgressBarLine(state), paneStepperLine(state), ...(roomy ? [{ key: 'run-gap', text: '' }] : [])]
  // A blocker notice keeps one blank row before the run's own lines when there is room.
  const tail = roomy && notices.length > 0 ? [{ key: 'notice-gap', text: '' }] : []
  const top = [...head, ...notices, ...tail].slice(0, Math.max(0, budget - 1))
  return [...top, ...paneProgressLines(state, Math.max(1, budget - top.length))].slice(0, budget)
}

/**
 * The muted line above the buttons (v0.1.16, plain words): `4/4 checks · 2/2 guards · 2/2
 * verified` during and after a run, the plan's size while one is staged, the mode while Ready.
 */
export function paneFooterLines(state: SwarmUiState): PaneLine[] {
  if (isReadyView(state)) return [{ key: 'anchors', text: 'Quick start: describe a change, or /swarm <goal>', dim: true }]
  if (isPlanView(state)) {
    const plan = state.planPreview
    if (state.pendingApproval?.status === 'APPROVED') return [{ key: 'anchors', text: 'Approved · the supervisor is starting', dim: true }]
    if (plan === null) return [{ key: 'anchors', text: 'Run /approve to start, or reply in chat to adjust', dim: true }]
    const size = `${pluralize(plan.files.length, 'file')} · ${pluralize(plan.checks.length, 'check')} · ${pluralize(Math.max(1, plan.guards.length), 'guard')} · ${plan.verify.length} verify ${plan.verify.length === 1 ? 'cmd' : 'cmds'}`
    return [{ key: 'anchors', text: fitLine(size), dim: true }]
  }
  const { oc, inv, pr } = state.anchorProgress
  const lines: PaneLine[] = [{ key: 'anchors', text: fitLine(`${oc.done}/${oc.total} checks · ${inv.done}/${inv.total} guards · ${pr.done}/${pr.total} verified`), dim: true }]
  if (state.confirmingAbort) lines.push({ key: 'confirm', text: fitLine('Press Confirm abort within 4 s to stop every agent.'), tone: 'error' })
  return lines
}

/** The tab row's text as the terminal draws it: `[ ▸ Progress ]  [ Usage · 32.2k ]`. */
export function paneTabsText(state: SwarmUiState): string {
  const labels = paneTabLabels(state)
  return fitLine(`[ ${labels.progress} ]  [ ${labels.tokens} ]`)
}

/** The button row's text: `[ Approve ]  [ Dismiss ]` for a staged plan, `[ Hide (Esc) ]`, `[ Abort ]` while a run is live. */
export function paneButtonsText(state: SwarmUiState): string {
  const buttons = [...(showsPlanButtons(state) ? ['Approve', 'Dismiss'] : []), 'Hide (Esc)', ...(showsAbortButton(state) ? [state.confirmingAbort ? 'Confirm abort?' : 'Abort'] : [])]
  return buttons.map(label => `[ ${label} ]`).join('  ')
}

/**
 * The whole pane, row by row (v0.1.16): exactly `rows` lines (20 in the 72x22 pane). Rows 0-2
 * are the pinned head, row 3 the tab row (`key: 'tabs'`), then the body padded to its fixed
 * height, the footer, and the button row last (`key: 'buttons'`), in every state. An inline box
 * with fewer rows (the 96x24 UNPLACED_FALLBACK box has 6) keeps, in this order of priority, the
 * buttons, a plan's warning rows (FIX-LIVE-3d), the title, the tab row, the footer and a `+N more
 * lines` note, then as many of the other rows as fit, top first. A box too short for every
 * warning row and the buttons draws no button row (so no [ Approve ]): the warnings, then
 * `Enlarge pane or /approve` on its last row. Any tab but Progress, while the staged plan has
 * warnings, ends on `Warnings on Progress tab` in place of the button row (FIX-LIVE-3e).
 */
export function paneFrameLines(state: SwarmUiState, rows = PANE_INNER_ROWS, governance: GovernanceMode = 'auto', width = PANE_TEXT_WIDTH): PaneLine[] {
  const lines = paneFrameLinesAt64(state, rows, governance, width)
  return width >= PANE_TEXT_WIDTH ? lines : lines.map(line => (line.key === 'tabs' || line.key === 'buttons' ? line : refitPaneLine(line, width)))
}

/** The last row of a box too short for a plan's warnings and [ Approve ] (FIX-LIVE-3d): fits 24 columns. */
export const APPROVE_HINT_LINE = 'Enlarge pane or /approve'

/** The last row of a tab other than Progress while the staged plan has warnings (FIX-LIVE-3e): 24 columns. */
export const USAGE_WARNINGS_HINT_LINE = 'Warnings on Progress tab'

/**
 * FIX-LIVE-3e: only the Progress tab shows a staged plan's warning rows, so any other tab draws
 * no button row (so no [ Approve ]) while that plan has warnings; its last row says where they are.
 */
function withholdsApproveOffPlanTab(state: SwarmUiState): boolean {
  return showsPlanButtons(state) && state.activeTab !== 'PROGRESS' && state.planPreview !== null && planWarningLines(state.planPreview).length > 0
}

function paneFrameLinesAt64(state: SwarmUiState, rows: number, governance: GovernanceMode, width: number): PaneLine[] {
  const head = paneHeaderLines(state, governance)
  const footer = paneFooterLines(state)
  const budget = paneBodyBudget(state)
  // Warning rows are wrapped to the real width here; every other row is refit by the caller.
  const body = paneBodyLines(state, budget, width)
  const padded = [...body, ...Array.from({ length: Math.max(0, budget - body.length) }, (_, index) => ({ key: `pad-${index}`, text: '' }))]
  const tabs: PaneLine = { key: 'tabs', text: paneTabsText(state) }
  const buttons: PaneLine = withholdsApproveOffPlanTab(state) ? { key: 'approve-hint', text: USAGE_WARNINGS_HINT_LINE, tone: 'warning' } : { key: 'buttons', text: paneButtonsText(state) }
  const full = [...head, tabs, ...padded, ...footer, buttons]
  if (rows >= full.length) return full
  const content = full.filter(line => line !== buttons && line.text.trim() !== '')
  const room = Math.max(1, Math.floor(rows)) - 1
  if (content.length <= room) return [...content, buttons]
  // FIX-LIVE-3d: a plan's warning rows are pinned before everything but the buttons, and
  // [ Approve ] is never drawn without all of them: a box too short draws no button row.
  const warnings = isPlanView(state) ? content.filter(line => PLAN_WARNING_KEY.test(line.key)) : []
  if (warnings.length > room && showsPlanButtons(state)) {
    const total = Math.max(1, Math.floor(rows))
    const hint: PaneLine = { key: 'approve-hint', text: APPROVE_HINT_LINE, tone: 'warning' }
    return total >= 2 ? [...warnings.slice(0, total - 1), hint] : warnings.slice(0, total)
  }
  // Must-keep rows first, by priority; then a note for what folds; then the rest, top first.
  const title = content[0] as PaneLine
  const pinned = [...warnings, title, tabs, ...footer.filter(line => line.text.trim() !== '')].slice(0, room)
  const kept = new Set<PaneLine>(pinned)
  const others = content.filter(line => !kept.has(line))
  const noteRoom = room - pinned.length
  if (noteRoom >= 1) {
    const extra = others.slice(0, noteRoom - 1)
    for (const line of extra) kept.add(line)
  }
  const elided = content.filter(line => !kept.has(line)).length
  const note: PaneLine = { key: 'inline-more', text: fitLine(`+${elided} more lines · a wider terminal shows the pane`), dim: true }
  const out: PaneLine[] = []
  for (const line of content) {
    if (!kept.has(line)) continue
    if (footer.includes(line) && noteRoom >= 1 && !out.includes(note)) out.push(note)
    out.push(line)
  }
  if (noteRoom >= 1 && !out.includes(note)) out.push(note)
  return [...out, buttons]
}

/** The pane as plain text (specs, the soak and the audit): one string per row, each <= 64 columns. */
export function paneAsciiFrame(state: SwarmUiState, rows = PANE_INNER_ROWS, governance: GovernanceMode = 'auto', width = PANE_TEXT_WIDTH): string[] {
  return paneFrameLines(state, rows, governance, width).map(line => line.text)
}

/** Tab 2's Agent column: wide enough for `rev-w1-repair` and `w1-fix-w1-c1-1` (row stays <= 59 cols). */
export const AGENT_COLUMN = 15

/**
 * Tab 2, Usage (v0.1.16): one totals line (`32.2k tokens · 99.9% warm cache · 66.0% net`), its
 * breakdown, an aligned per-agent table, and a one-line model split (`Opus 21% · Sonnet 55% ·
 * Haiku 24%`); every line <= 64 cols. With `maxLines`, windowed: totals, live agents and the
 * newest rows first.
 */
export function paneTokenLines(state: SwarmUiState, maxLines = Number.POSITIVE_INFINITY): PaneLine[] {
  const summary = computeRunTokenSummary(state.agentLedger, state.deterministicSteps)
  const pct = (ratio: number) => formatPercent(ratio * 100)
  const ranked: RankedLine[] = []
  const add = (line: PaneLine, rank: number, kind: WindowKind) => ranked.push({ line, rank, kind })
  const caps = summary.capBreaches > 0 ? ` · ${summary.capBreaches} cap hit${summary.capBreaches === 1 ? '' : 's'}` : ''
  add({ key: 'sum-1', text: fitLine(`${formatTokens(summary.grandTotal)} tokens · ${pct(summary.warmReuseRatio)} warm cache · ${pct(summary.netCacheRatio)} net${caps}`), bold: true, ...(summary.capBreaches > 0 ? { tone: 'warning' as const } : {}) }, 0, 'head')
  add({ key: 'sum-2', text: fitLine(`In ${formatTokensK(summary.freshInput)} · Hit ${formatTokensK(summary.cacheRead)} · Wr ${formatTokensK(summary.cacheWrite)} · Out ${formatTokensK(summary.output)} · ${summary.deterministicSteps} free steps`), dim: true }, 3, 'detail')
  add({ key: 'agents-gap', text: '' }, 9, 'space')
  const row = (agent: string, tier: string, turns: string, peak: string, total: string, warm: string) =>
    `${clip(agent, AGENT_COLUMN).padEnd(AGENT_COLUMN)} ${clip(tier, 7).padEnd(7)} ${clip(turns, 5).padStart(5)} ${clip(peak, 13).padStart(13)} ${clip(total, 8).padStart(8)} ${clip(warm, 6).padStart(6)}`
  add({ key: 'agents-head', text: row('Agent', 'Model', 'Turns', 'Peak / cap', 'Tokens', 'Warm'), dim: true }, 1, 'head')
  const count = state.agentLedger.length
  state.agentLedger.forEach((entry, index) => {
    // Live agents, then the newest rows.
    const recency = (count - index) / 10_000
    const warm = warmReuseRatioOf({ freshInput: entry.fresh_input_tokens, cacheRead: entry.cache_read_input_tokens })
    add(
      {
        key: `ledger-${entry.agent_run_id}`,
        text: row(displayAgentId(entry.agent_run_id, state.agentLedger), entry.tier === 'scout' ? 'Haiku' : TIER_NAMES[entry.tier], turnsOfEntry(entry), peakOfEntry(entry), formatTokensK(entry.total_tokens), formatPercent(warm * 100)),
        ...(entry.cap_status === 'OK' ? {} : { tone: entry.cap_status === 'HARD_CAPPED' ? ('error' as const) : ('warning' as const) }),
      },
      entry.lifecycle_status === 'ACTIVE' ? 1.05 + recency : 1.1 + recency,
      'agent',
    )
  })
  add({ key: 'split-gap', text: '' }, 9, 'space')
  const split = (
    [
      ['Opus', summary.byTier.opus],
      ['Sonnet', summary.byTier.sonnet],
      ['Haiku', summary.byTier.haiku],
    ] as [string, TierSubtotal][]
  )
    .filter(([, tier]) => tier.agents > 0)
    .map(([name, tier]) => `${name} ${Math.round(tier.sharePercent)}%`)
  add({ key: 'split', text: fitLine(split.length > 0 ? split.join(' · ') : 'Scout only (no swarm models yet)'), tone: 'claude' }, 1.6, 'tier')
  return windowPaneLines(
    ranked.map(item => item.line),
    ranked,
    maxLines,
  )
}

// status-list-ok: these are SwarmEvent types (the run's terminal events), not statuses.
const WAKING_EVENTS: readonly SwarmEventType[] = ['BLOCKED', 'NEEDS_USER', 'DONE']

/** Only events the person must act on, or the final result, start a Main Chat turn. */
export function shouldWakeMainChat(event: Pick<SwarmEvent, 'type'>): boolean {
  return WAKING_EVENTS.includes(event.type)
}

// ---------------------------------------------------------------------------------------------
// Texts the Mod shell shows or hands Main Chat (all deterministic, no model)

/** The status line while the read-only scout runs. */
export const SCOUTING_STATUS = 'Scout · scanning repo'

export type ProposalFacts = {
  mission_hash: string
  anchor_hash: string
  base_branch: string
  base_commit: string
}

const bulletList = (items: readonly string[]): string[] => (items.length === 0 ? ['- none'] : items.map(item => `- ${item}`))

/**
 * The Mission & Outcome Brief propose_mission answers with: the anchor (OC-*, INV-*, PR-*),
 * scope, non-goals, constraints, and how to approve. `approved` marks a `/swarm` fast track.
 */
export function formatMissionBrief(mission: MissionPacket, facts: ProposalFacts, approved = false): string {
  const anchor = mission.outcome_anchor
  const lines = [
    `## Mission & Outcome Brief · \`${mission.mission_id}\``,
    '',
    `**Goal:** ${mission.goal}`,
    `**Final outcome:** ${anchor.final_outcome_summary}`,
    '',
    '**Must be true**',
    ...anchor.must_be_true.map(item => `- ${item.id}: ${item.assertion}`),
    '',
    '**Must not break**',
    ...anchor.must_not_break.map(item => `- ${item.id}: ${item.invariant}`),
    '',
    '**Proof contract**',
    ...anchor.proof_contract.map(item => `- ${item.id} (${item.type}): ${item.cmd.trim() === '' ? '(manual)' : `\`${item.cmd}\``} -> ${item.expected}`),
    '',
    `**Scope:** ${mission.scope.map(path => `\`${path}\``).join(', ')}`,
    '**Non-goals**',
    ...bulletList(mission.non_goals),
    '**Constraints**',
    ...bulletList(mission.constraints),
    '',
    `Base \`${facts.base_branch}\` @ \`${facts.base_commit.slice(0, 12)}\` · mission hash \`${facts.mission_hash.slice(0, 12)}\` · anchor \`${facts.anchor_hash.slice(0, 12)}\``,
    '',
  ]
  if (mission.verification_mode === 'disabled') lines.push(VERIFICATION_DISABLED_BRIEF_LINE, '')
  if (approved) {
    lines.push(`**Fast track (/swarm):** approved as proposed. Call \`mcp__cswarm-mod__dispatch_swarm\` with mission_hash \`${facts.mission_hash}\` now.`)
  } else {
    lines.push(
      '**Next:** STOP here. The user approves with `/approve` (or an unambiguous reply such as "approve"); any other reply makes this proposal stale.',
      `Only after that approval, call \`mcp__cswarm-mod__dispatch_swarm\` with mission_hash \`${facts.mission_hash}\`.`,
    )
  }
  return lines.join('\n')
}

/**
 * What propose_mission answers (v0.1.16): two plain lines, no Markdown, no hashes. The pane shows
 * the full Plan Preview; the mission hash reaches Main Chat in the routing hint once approved.
 *   Staged plan "csv-export".
 *   Review in the Swarm panel, then /approve or reply to adjust.
 * A plan with verification off, or a preflight note (an untracked root .env), says so between the
 * two; a `/swarm` fast track says what to call.
 */
/**
 * The widest line of propose_mission's reply (bar a fast track's model-facing hash line): with a
 * 36-character id it still fits an 80-column terminal's result preview (5 columns of `  ⎿  `).
 */
export const PROPOSAL_REPLY_MAX_COLUMNS = 64
/** The most preflight notes propose_mission's reply shows (the rest are counted), and lines per note. */
export const PROPOSAL_NOTES_MAX = 3
export const PROPOSAL_NOTE_LINES = 3

export function formatProposalStaged(
  preview: Pick<SwarmPlanPreview, 'missionId' | 'files' | 'checks' | 'verify' | 'verificationDisabled' | 'breakingTestEdits'> & { notes?: readonly string[] },
  fastTrack: { missionHash: string } | null = null,
): string {
  // Each line fits PROPOSAL_REPLY_MAX_COLUMNS (v0.1.17): the host previews a result cut at the
  // terminal width, mid-word (`… 1 verify cmd` / `).`), and the call's row already shows the counts.
  const lines = [`Staged plan "${preview.missionId}".`]
  if (preview.verificationDisabled) lines.push(VERIFICATION_DISABLED_BRIEF_LINE)
  if (preview.breakingTestEdits === true) lines.push(BREAKING_TEST_EDITS_LINE)
  // The preflight's notes (an untracked root .env, so Main Chat checks worktree test isolation; v0.2
  // #30 advisories, e.g. a hedge). Each is word-wrapped to the reply width (continuations indented),
  // at most PROPOSAL_NOTE_LINES lines, and at most PROPOSAL_NOTES_MAX notes are shown (as the pane's Env rows).
  const notes = (preview.notes ?? []).map(note => note.replace(/\s+/g, ' ').trim()).filter(note => note !== '')
  for (const note of notes.slice(0, PROPOSAL_NOTES_MAX)) {
    const first = wrapLine(note, PROPOSAL_REPLY_MAX_COLUMNS, Number.MAX_SAFE_INTEGER)[0] ?? ''
    const rest = note.startsWith(first) ? note.slice(first.length).trim() : ''
    lines.push(first, ...(rest === '' ? [] : wrapLine(rest, PROPOSAL_REPLY_MAX_COLUMNS - 2, PROPOSAL_NOTE_LINES - 1, true).map(line => `  ${line}`)))
  }
  if (notes.length > PROPOSAL_NOTES_MAX) lines.push(`+${notes.length - PROPOSAL_NOTES_MAX} more preflight notes`)
  lines.push(
    fastTrack === null
      ? 'Review in the Swarm panel, then /approve or reply to adjust.'
      : `Fast track (/swarm): approved as staged. Call mcp__cswarm-mod__dispatch_swarm with mission_hash ${fastTrack.missionHash} now.`,
  )
  return lines.join('\n')
}

/** The Plan Preview of a locked MissionPacket (checks, guards and verify commands in order). */
export function planPreviewOf(mission: MissionPacket): SwarmPlanPreview {
  const anchor = mission.outcome_anchor
  return {
    missionId: mission.mission_id,
    goal: mission.goal,
    files: [...mission.scope],
    checks: anchor.must_be_true.map(item => item.assertion),
    guards: anchor.must_not_break.map(item => item.invariant),
    verify: anchor.proof_contract.map(item => (item.cmd.trim() === '' ? `(manual) ${item.expected}` : item.cmd)),
    verificationDisabled: mission.verification_mode === 'disabled',
    // FIX-LIVE-3c: the engine's own decision (the flag, or an un-negated breaking change / deprecation).
    ...(breakingTestEditsAllowed(missionAnchorTexts(anchor, mission.constraints)) ? { breakingTestEdits: true } : {}),
  }
}

/**
 * What scout_repo answers Main Chat (v0.1.16): plain text, no JSON braces. The direct answer in
 * one paragraph, then `Files: a.ts, b.ts`, and the patterns and open points when the scout found any.
 */
export function formatScoutAnswer(report: { answer: string; relevant_files: readonly string[]; existing_patterns?: readonly string[]; unknowns?: readonly string[] }): string {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
  const lines = [flat(report.answer), `Files: ${report.relevant_files.length > 0 ? report.relevant_files.join(', ') : 'none found'}`]
  const patterns = (report.existing_patterns ?? []).map(flat).filter(item => item !== '')
  const unknowns = (report.unknowns ?? []).map(flat).filter(item => item !== '')
  if (patterns.length > 0) lines.push(`Patterns: ${patterns.join('; ')}`)
  if (unknowns.length > 0) lines.push(`Unknown: ${unknowns.join('; ')}`)
  return lines.join('\n')
}

/** `/swarm-status` as text (headless, an unplaced pane, idle or an orphaned run): no model call. */
export function formatProgressSnapshot(state: SwarmUiState): string {
  if (state.phase === 'IDLE' && state.pendingApproval === null) return 'Swarm is ready: nothing running. Describe a change, or /swarm <goal> to start one.'
  const { completedTasks, totalTasks, percent } = state.overallProgress
  const { oc, inv, pr } = state.anchorProgress
  const lines = [
    `Swarm · ${phaseBadge(state)} · ${state.missionId ?? 'no mission'}`,
    `Progress ${percent}% (${completedTasks}/${totalTasks} tasks)${state.currentWave > 0 ? ` · wave ${state.currentWave}/${Math.max(state.totalWaves, state.currentWave)}` : ''}${state.stagingBranch === null ? '' : ` · branch ${state.stagingBranch}`}`,
    `${oc.done}/${oc.total} checks · ${inv.done}/${inv.total} guards · ${pr.done}/${pr.total} verified · review ${state.reviewCycle.current}/${state.reviewCycle.max}`,
  ]
  if (state.pendingApproval !== null) lines.push(`Proposal ${state.pendingApproval.missionId}: ${state.pendingApproval.status}`)
  if (state.attention !== null) lines.push(`Attention: ${state.attention}`)
  if (state.phase === 'ORPHAN_RECOVERY') lines.push('This run has no live supervisor in this session. `/swarm-abort` cleans it up (worktrees saved as partial diffs).')
  for (const wave of state.waves) {
    const tasks = state.tasksByWave[String(wave.waveNumber)] ?? []
    lines.push(`- Wave ${wave.waveNumber} · ${wavePhaseLabel(wave.phase)} · ${tasks.filter(task => task.status === 'DONE').length}/${tasks.length}`)
    for (const task of tasks) lines.push(`  - ${task.task_id} ${task.title} · ${task.tier} · ${task.status}`)
  }
  for (const agent of state.activeAgents) {
    lines.push(`- Active ${agent.agentRunId} (${agent.tier}): ${agent.currentAction ?? 'working'} · ${formatTokens(agent.gauge.stepContextTokens)}/${formatTokens(agent.gauge.hardCap)} ${agent.gauge.zone}`)
  }
  lines.push('', `Whole run: ${formatRunTotals(computeRunTokenSummary(state.agentLedger, state.deterministicSteps))}`)
  return lines.join('\n')
}

/** The widest line a wake-up prompt may have (the Main Chat ledger width). */
export const WAKE_PROMPT_MAX_COLUMNS = LEDGER_REPORT_MAX_COLUMNS
/**
 * v0.1.16 split screen: beside the docked 72-col pane, a 145-180 col terminal leaves Main Chat
 * ~66-85 usable columns (its own gutter included). Wake-up prose wraps at 74 and the wake-up
 * ledger table is at most 58 columns, so neither ever wraps there.
 */
export const WAKE_PROSE_COLUMNS = 74
export const WAKE_TABLE_MAX_COLUMNS = 58
/** The wake-up ledger's columns: the four token buckets move to the summary line below it. */
export const WAKE_LEDGER_COLUMNS = ['Agent', 'Model', 'Trn', 'Peak', 'Tokens'] as const

/** The compact Main Chat wake-up ledger: a <= 58-col 5-column table, then <= 74-col summary lines. */
export function formatWakeLedger(state: SwarmUiState): string {
  const summary = computeRunTokenSummary(state.agentLedger, state.deterministicSteps)
  const lines = [`Token usage · ${state.missionId ?? 'no mission'} · ${state.phase}`, '']
  if (state.agentLedger.length === 0) {
    lines.push('No agent has run yet.')
  } else {
    const rows = state.agentLedger.map(entry => [
      clip(displayAgentId(entry.agent_run_id, state.agentLedger), REPORT_AGENT_MAX),
      TIER_LABELS[entry.tier],
      clip(turnsOfEntry(entry), 5),
      `${formatTokensK(entry.peak_step_context_tokens)}${entry.cap_status === 'OK' ? '' : '!'}`,
      formatTokensK(entry.total_tokens),
    ])
    const aligned = alignColumns([[...WAKE_LEDGER_COLUMNS], ...rows])
    const widths = (aligned[0] ?? []).map(cell => cell.length)
    const rule = widths.map((width, index) => (NUMERIC_COLUMNS.has(index) ? `${'-'.repeat(width - 1)}:` : '-'.repeat(width)))
    const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |`
    lines.push(row(aligned[0] ?? []), row(rule), ...aligned.slice(1).map(row))
  }
  lines.push('', `Whole run: ${formatRunTotals(summary)}`, `Tiers: ${formatTierSubtotals(summary)}`)
  return lines.join('\n')
}

/**
 * v0.1.16: the stop codes that mean the swarm's own code or proof gates rejected the work (title
 * `Swarm · Failed`), as opposed to an external, env, credential or review blocker (`Blocked`).
 */
const CODE_GATE_FAILURE = /^(?:SURVIVING_MUTANT|WEAK_TESTS_[A-Z_]+|BASE_REGRESSION_BROKEN|TEST_TAMPER_[A-Z_]+|DEVOPS-\d+|WORKFLOW_AUDIT_FAILED|VERIFY_FAILED|UNVERIFIED_FINAL_EDIT|UNFINISHED_STUB_MARKER|VACUOUS_VERIFY_NO_TESTS|PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS|BUGFIX_[A-Z_]+|UNCOVERED_CODE_NO_RULE|INTEGRATION_MERGE_VERIFY_FAILED|PROOF_LEDGER_UNVERIFIED|SEAM_DEFERRED_UNVERIFIED|PROPERTY_VIOLATED|VERIFY_LEDGER_[A-Z_]+|MODEL_SIX_QUESTIONS_INCOMPLETE)$/

/** True when `code` is a verification / code-gate failure (the work was rejected, not blocked). */
export function isCodeGateFailure(code: string | null | undefined): boolean {
  return code !== null && code !== undefined && CODE_GATE_FAILURE.test(code)
}

/** True when the follow-up is a focused re-mission on the preserved commits (code gates and review rejections). */
export function needsFollowUpMission(code: string | null | undefined): boolean {
  return isCodeGateFailure(code) || (code !== null && code !== undefined && /^REVIEW_(?:REJECTED|FAILED)$/.test(code))
}

/** v0.1.16: the Next step after a code/proof gate or review rejection: the commits stay; nothing is resolved by hand. */
export const WAKE_NEXT_STEP_FOLLOW_UP =
  'Next: Inspect the partial diff and log from repo root, run /swarm-reset, and stage a focused follow-up mission for the remaining task(s) on top of the preserved commits (do not cd into .swarm/ or bypass verification).'

/**
 * v0.1.16: what a stopped run left on its staging branch, without contradiction: earlier merged
 * commits stay (`Wave 3 (T3) did not merge; 2 earlier commits remain on swarm/x (main untouched).`),
 * or none (`No commits merged onto swarm/x (main untouched).`).
 */
export function formatStoppedStagingLine(staging: StagingFacts | undefined, branch: string, wave: number, taskId: string | null): string {
  if (staging === undefined || staging.head_commit === null) return formatStagingLine(staging, branch)
  const base = staging.base_untouched ? `${staging.base_branch} untouched` : `${staging.base_branch} moved since launch`
  if (staging.commits_ahead === 0) return `No commits merged onto ${staging.branch} (${base}).`
  const which = wave > 0 ? `Wave ${wave}${taskId === null ? '' : ` (${taskId})`}` : taskId === null ? 'The failed wave' : `Task ${taskId}`
  const remain = staging.commits_ahead === 1 ? '1 earlier commit remains' : `${staging.commits_ahead} earlier commits remain`
  return `${which} did not merge; ${remain} on ${staging.branch} (${base}).`
}

/** What Main Chat does after a BLOCKED or NEEDS_USER wake-up (never "workers cannot run tests"). */
export const WAKE_NEXT_STEP = 'Next: resolve the named prerequisite in Main Chat (gh_read the ticket, probe the env, or ask the user), run /swarm-reset, then stage a clean, self-contained batch. Workers do run tests in their worktrees.'

/** v0.1.16: the Next step after a broken verify command or runner: the toolchain is the prerequisite, not a ticket. */
export const WAKE_NEXT_STEP_TOOLCHAIN =
  'Next: fix the verify command or its runner (use the probed mission.verify commands, run them from repo root), run /swarm-reset, then re-stage the batch.'

/** v0.1.18: the Next step when a worker named a file its task must change but no task may edit. */
export const WAKE_NEXT_STEP_SCOPE =
  'Next: the task needs a file outside the mission scope (named in the reason above). Read it in Main Chat, confirm the change belongs to this mission, add it to the edit targets of the task that needs it, run /swarm-reset, then re-stage the batch.'

/** #232: the Next step after a planning stop that names its terminal re-run command (no reset: the re-run resumes the board). */
export const WAKE_NEXT_STEP_PLAN_RERUN =
  'Next: fix the planning cause above in Main Chat if it needs you, then run the re-run command above from a terminal; it resumes from the admitted receipts. /approve does not re-run a planning stop.'

/** The Next step of a NEEDS_USER wake-up: a planning stop with a fenced re-run command has its own. */
export function wakeNextStepForQuestion(question: string): string {
  return question.startsWith('PLAN_NEEDS_USER: ') && question.includes('\n```\n') ? WAKE_NEXT_STEP_PLAN_RERUN : WAKE_NEXT_STEP
}

/** v0.1.17 re-run: the wake-up line when /approve (no plan staged) would re-run the stopped tasks. */
export const WAKE_RERUN_HINT = 'Or: /approve with no plan staged re-runs the failed and cancelled task(s) once, from the staging branch (one re-run per mission).'

/** v0.1.16: the category-specific Next step for a stop code (toolchain, code gate / review, or env / credential prerequisite). */
export function wakeNextStepFor(code: string | null | undefined): string {
  if (code !== null && code !== undefined && /^(?:WORKER_BLOCKER_BROKEN_TOOLCHAIN|PLAN_VERIFY_CMD_BROKEN_ON_BASE)$/.test(code)) return WAKE_NEXT_STEP_TOOLCHAIN
  if (code === 'WORKER_BLOCKER_OUT_OF_SCOPE') return WAKE_NEXT_STEP_SCOPE
  if (needsFollowUpMission(code)) return WAKE_NEXT_STEP_FOLLOW_UP
  return WAKE_NEXT_STEP
}

/**
 * Soft-wraps Markdown prose to `width` columns at spaces (a word longer than the width is split).
 * Table rows (`|`), fenced code and lines already within the width are kept as they are; a list
 * item's continuation lines are indented under its text.
 */
export function wrapMarkdown(text: string, width = WAKE_PROMPT_MAX_COLUMNS): string {
  const out: string[] = []
  let fenced = false
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced
    if (fenced || line.length <= width || line.trimStart().startsWith('|') || line.trimStart().startsWith('```')) {
      out.push(line)
      continue
    }
    const indent = /^(\s*(?:[-*+] |\d+\. )?)/.exec(line)?.[1] ?? ''
    const hanging = ' '.repeat(indent.length)
    let current = indent
    // True while `current` holds only the indent or list marker (no word yet).
    let fresh = true
    for (const word of line.slice(indent.length).split(' ')) {
      if (word === '') continue
      let rest = word
      while (rest !== '') {
        const prefix = fresh ? current : `${current} `
        if (prefix.length + rest.length <= width) {
          current = prefix + rest
          fresh = false
          rest = ''
        } else if (!fresh) {
          out.push(current)
          current = hanging
          fresh = true
        } else {
          const room = Math.max(1, width - current.length)
          out.push(current + rest.slice(0, room))
          rest = rest.slice(room)
        }
      }
    }
    if (!fresh) out.push(current)
  }
  return out.join('\n')
}

/** The first line of every wake-up prompt; the nonce lets the prompt.submit hook recognize it. */
export function wakeMarker(nonce: string): string {
  return `[cswarm wake-up ${nonce}]`
}

/**
 * FIX-LIVE-3b: one row in the Plan Preview and one line in the staged reply. FIX-LIVE-3d: 31
 * columns, so one row from 31 text columns up; a narrower pane (down to 24) wraps it to two.
 * Old test assertions may be rewritten, so the base-test replay is off.
 */
export const BREAKING_TEST_EDITS_LINE = 'Breaking test edits: replay off'
/** The Plan Preview's row for a plan with verification turned off (wrapped, never clipped). */
export const NO_VERIFICATION_LINE = 'Verification is off for this plan: nothing will be verified.'
/** The Brief's warning line before /approve when the user turned verification off (v0.1.14). */
export const VERIFICATION_DISABLED_BRIEF_LINE = 'Verification: DISABLED ("no verification"); nothing is verified.'
/** The wake-up proof line of a run whose verification was turned off in the brief (v0.1.14), verbatim. */
export const NOTHING_VERIFIED_PROOFS_LINE = 'Proofs: NOTHING WAS VERIFIED (disabled via "no verification" in brief)'

/** `1 commit`, `2 commits`: never `commit(s)`. */
export function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/** v0.1.16: how each verify-ledger tier reads to a person; `bounded` is never a proof. */
export const CHECK_TIER_LABELS: readonly (readonly [Exclude<keyof ProofCheckTally, 'total' | 'passed'>, string])[] = [
  ['exhaustive', 'exhaustive'],
  ['seam_exhaustive', 'seam exhaustive'],
  ['bounded', 'bounded (not a proof)'],
  ['sampled', 'sampled'],
  ['static_audit', 'static_audit'],
  ['waived', 'waived'],
  ['unverified', 'unverified'],
]

/**
 * The run's checks in one phrase (v0.1.16): `5/5 checks verified (3 exhaustive, 1 seam
 * exhaustive, 1 static_audit)` only when every check passed at a tier that proves it
 * (exhaustive, seam exhaustive, static_audit); otherwise `5/5 checks passed (2 exhaustive,
 * 1 sampled · 0 waivers)`. Zero tiers are omitted; nothing sampled or bounded is ever "verified".
 */
export function formatChecksHeadline(checks: ProofCheckTally, waivers: number): string {
  const tiers = CHECK_TIER_LABELS.filter(([key]) => checks[key] > 0).map(([key, label]) => `${checks[key]} ${label}`)
  const proven = checks.total > 0 && checks.passed === checks.total && checks.bounded === 0 && checks.sampled === 0 && checks.waived === 0 && checks.unverified === 0
  const head = `${checks.passed}/${checks.total} gate checks`
  if (proven) return `${head} verified (${tiers.join(', ')})`
  return `${head} passed (${[...(tiers.length > 0 ? [tiers.join(', ')] : []), pluralize(waivers, 'waiver')].join(' · ')})`
}

/**
 * The mutation gate per task (v0.1.16): `mutants 14/14 killed (14/18 sites · 2 self-healed)`:
 * killed of tested, then tested of the mutable sites, then the tasks whose gate repair passed.
 */
export function formatMutantsPhrase(killed: number, tested: number | undefined, sites?: number, selfHealed?: number): string {
  const head = tested === undefined ? (killed > 0 ? `mutants ${killed} killed` : 'mutants none tested') : tested === 0 ? 'mutants none tested' : `mutants ${killed}/${tested} killed`
  const detail = tested !== undefined && tested > 0 && sites !== undefined && sites > 0 ? ` (${tested}/${sites} sites)` : ''
  // v0.1.18 (run 27): "(9/10 sites · 2 self-healed)" read as two mutants that needed a retry; it
  // counts tasks whose gate repair (gatefix) passed, so it stands outside the mutants phrase.
  return `${head}${detail}${selfHealed !== undefined && selfHealed > 0 ? ` · ${pluralize(selfHealed, 'gate repair')} passed` : ''}`
}

/**
 * The proof ledger in plain words (v0.1.16): `Proofs: 1/1 verified (1 sampled) · mutants 1/1
 * killed · waivers 0`, naming exhaustive / bounded (not a proof) / sampled tiers and red-on-base
 * checks only when present. Lines are at most WAKE_PROMPT_MAX_COLUMNS: when one does not fit, the
 * mutation and waiver gates move to a second `Proof gates:` line, and waiver tags are dropped from
 * the end. A "no verification" run gets NOTHING_VERIFIED_PROOFS_LINE.
 */
export function formatProofsLine(summary: ProofSummaryFacts, width = WAKE_PROMPT_MAX_COLUMNS): string {
  if (summary.verification_disabled === true) return NOTHING_VERIFIED_PROOFS_LINE
  const t = summary.tiers ?? { exhaustive: 0, bounded: 0, sampled: summary.verified }
  const tiers = ([['exhaustive', t.exhaustive], ['bounded (not a proof)', t.bounded], ['sampled', t.sampled]] as const).filter(([, n]) => n > 0).map(([name, n]) => `${n} ${name}`)
  const mutants = formatMutantsPhrase(summary.killed, summary.mutants_tested, summary.mutant_sites, summary.self_healed)
  const verified = [`Proofs: ${summary.verified}/${summary.total} verified${tiers.length > 0 ? ` (${tiers.join(', ')})` : ''}`, ...(summary.gated_tasks !== undefined && summary.gated_tasks > 0 ? [`red-on-base ${summary.red}/${pluralize(summary.gated_tasks, 'task')}`] : summary.red > 0 ? [`red-on-base ${summary.red}`] : [])].join(' · ')
  const tags = summary.waivers === 0 ? [] : summary.tags.filter(tag => /^[a-z0-9_-]{1,12}$/.test(tag))
  const waivers = (n: number, word = 'waivers') => `${word} ${summary.waivers}${n === 0 ? '' : ` (${tags.slice(0, n).join(', ')}${n < tags.length ? ', …' : ''})`}`
  const fit = (lead: string, word = 'waivers'): string | undefined => {
    for (let n = tags.length; n >= 0; n--) {
      const line = `${lead}${waivers(n, word)}`
      if (line.length <= width) return line
    }
    return undefined
  }
  // One line when it fits with every tag; else the gates move to a second line before any tag is dropped.
  const one = `${verified} · ${mutants} · ${waivers(tags.length)}`
  if (one.length <= width) return one
  const gates = fit(`Proof gates: ${mutants} · `)
  if (gates !== undefined) return `${clip(verified, width)}\n${gates}`
  // v0.1.16: a per-task mutants phrase too long to share its line keeps it whole; waivers go below.
  const alone = `Proof gates: ${mutants}`
  if (alone.length <= width) return `${clip(verified, width)}\n${alone}\n${fit('', 'Waivers') ?? clip(waivers(0, 'Waivers'), width)}`
  return `${clip(verified, width)}\n${clip(`Proof gates: ${formatMutantsPhrase(summary.killed, summary.mutants_tested)} · ${waivers(0)}`, width)}`
}

/**
 * The staging branch's git state in one line of at most 97 columns (v0.1.16), so Main Chat never
 * guesses whether work was merged: `Branch: swarm/x (1 commit ahead of main; main untouched)`.
 * Undefined facts (a supervisor that died first) say so.
 */
export function formatStagingLine(staging: StagingFacts | undefined, branch?: string): string {
  if (staging === undefined) return clip(`Branch: ${branch ?? 'swarm/<mission>'} (not reported; check git log)`, WAKE_PROMPT_MAX_COLUMNS)
  if (staging.head_commit === null) return clip(`Branch: ${staging.branch} does not exist (nothing merged)`, WAKE_PROMPT_MAX_COLUMNS)
  const base = staging.base_untouched ? `${staging.base_branch} untouched` : `${staging.base_branch} moved since launch`
  const ahead = staging.commits_ahead === 0 ? 'nothing merged' : `${pluralize(staging.commits_ahead, 'commit')} ahead of ${staging.base_branch}`
  return clip(`Branch: ${staging.branch} (${ahead}; ${base})`, WAKE_PROMPT_MAX_COLUMNS)
}

/** v0.1.16 Michelin: the callout of a task whose spec_card says one_way (supervisor/spec-card.ts's ONE_WAY_DOOR_CALLOUT). */
export const ONE_WAY_DOOR_MARK = '[ONE-WAY DOOR]'

/** The wake-up line naming the plan's one-way-door tasks; undefined when there are none. */
export function formatOneWayDoorLine(tasks: readonly Pick<TaskProgressRecord, 'task_id' | 'door_type'>[]): string | undefined {
  const ids = tasks.filter(task => task.door_type === 'one_way').map(task => task.task_id)
  return ids.length === 0 ? undefined : `${ONE_WAY_DOOR_MARK} hard to reverse once merged, review first: ${ids.join(', ')}`
}

/** The Outcome matrix rows of a DONE summary (`- OC-1: PASS - ...`), without its heading or the ledger after it. */
function matrixRowsOf(summary: string): string[] {
  const at = summary.indexOf('## Outcome matrix')
  if (at === -1) return []
  // The run summary ends with the token ledger (`Token usage · ...`; `## cswarm token ledger` before v0.1.16).
  const body = summary.slice(at + '## Outcome matrix'.length).split(/\n(?:## cswarm token ledger|Token usage · )/)[0] ?? ''
  return body.split('\n').filter(line => line.trim() !== '')
}

/**
 * The one Main Chat prompt a finished, blocked or waiting run sends (v0.1.16): what happened in
 * one sentence, the staging branch's git state, the Outcome & Proof Audit Matrix when it has
 * rows, the anchors tally and plain proofs line, any blocker with its log and partial diff, and
 * the whole-run token ledger. No line is wider than 97 columns and nothing in it is addressed to
 * the model: dispatch_swarm refuses an unapproved launch mechanically (NOT_APPROVED).
 */
export function formatWakePrompt(event: Extract<SwarmEvent, { type: 'DONE' | 'BLOCKED' | 'NEEDS_USER' }> | { type: 'SUPERVISOR_UNEXPECTED_EXIT'; reason: string }, state: SwarmUiState, nonce: string): string {
  const mission = state.missionId ?? 'mission'
  const { oc, inv, pr } = state.anchorProgress
  const branch = state.stagingBranch ?? `swarm/${mission}`
  const staging = event.type === 'SUPERVISOR_UNEXPECTED_EXIT' ? undefined : event.staging
  const anchors = `${oc.done}/${oc.total} checks · ${inv.done}/${inv.total} guards · ${pr.done}/${pr.total} verified`
  const lines = [wakeMarker(nonce)]
  switch (event.type) {
    case 'DONE': {
      const waves = Math.max(state.totalWaves, state.waves.length)
      // v0.1.16: never "N/N outcomes proven": the checks by tier, or outcomes that passed.
      const checks = event.proof_summary?.checks
      const headline = checks === undefined ? `${event.outcomes_proven}/${event.outcomes_total} outcomes passed` : formatChecksHeadline(checks, event.proof_summary?.waivers ?? 0)
      const facts = [...(waves > 0 ? [pluralize(waves, 'wave')] : []), pluralize(event.commits.length, 'commit')]
      // v0.1.18 (run 27): the panel's tally, labelled, so its "5/5 checks" (the plan's checks) and
      // the headline's gate checks never read as two counts of one thing.
      lines.push(`Swarm finished ${mission}: ${headline}.`, `Run: ${facts.join(', ')}.`, `Plan: ${anchors}.`, formatStagingLine(staging, event.staging_branch))
      const rows = matrixRowsOf(event.summary)
      if (rows.length > 0) lines.push('', 'Outcomes and proofs:', ...rows)
      break
    }
    case 'NEEDS_USER':
      lines.push(`Swarm paused ${mission}: it needs your answer.`, formatStagingLine(staging, branch), '', `Question: ${event.question}`, '', wakeNextStepForQuestion(event.question), '', anchors)
      break
    case 'BLOCKED':
    case 'SUPERVISOR_UNEXPECTED_EXIT': {
      const blocker = state.blocker
      const aborted = event.type === 'BLOCKED' && (event.board_status === 'ABORTED' || event.code === 'ABORTED')
      const code = blocker?.code ?? (event.type === 'BLOCKED' ? (event.code ?? null) : null)
      const failed = !aborted && isCodeGateFailure(code)
      const where = event.type === 'BLOCKED' && !aborted ? formatStoppedStagingLine(staging, branch, state.currentWave, blocker?.taskId ?? null) : formatStagingLine(staging, branch)
      lines.push(`Swarm ${aborted ? 'aborted' : 'stopped'} ${mission}: ${aborted ? 'aborted' : failed ? 'failed' : 'blocked'}.`, where, '', `Reason: ${event.reason}`)
      if (blocker !== null) {
        lines.push(`Code: ${blocker.code}${blocker.boardStatus === null ? '' : ` · board ${blocker.boardStatus}`}`)
        if (blocker.taskId !== null) lines.push(`Task: ${blocker.taskId}`)
        if (blocker.logPath !== null) lines.push(`Log: ${blocker.logPath}`)
        if (blocker.partialDiffPath !== null) lines.push(`Partial diff: ${blocker.partialDiffPath}`)
      }
      if (!aborted) lines.push('', wakeNextStepFor(code))
      // v0.1.17 re-run: a FAILED run or a rate limit can re-run its unfinished tasks once, no re-stage.
      if (!aborted && canRerun(state)) lines.push(WAKE_RERUN_HINT)
      // v0.1.17: tasks a PARTIAL_WAVE_MERGE kept on the staging branch, verified, before the stop.
      const tasks = allTasks(state)
      const merged = tasks.filter(task => task.status === 'DONE')
      if (merged.length > 0) lines.push('', `Merged before the stop: ${merged.length}/${tasks.length} tasks verified & merged (${merged.map(task => task.task_id).join(', ')}).`)
      lines.push('', anchors)
      break
    }
  }
  const doors = formatOneWayDoorLine(allTasks(state))
  if (doors !== undefined) lines.push('', doors)
  const proofs = event.type === 'SUPERVISOR_UNEXPECTED_EXIT' ? undefined : event.proof_summary
  if (proofs !== undefined) lines.push(...(event.type === 'DONE' ? [''] : []), formatProofsLine(proofs, WAKE_PROSE_COLUMNS))
  if (proofs !== undefined && proofs.verification_disabled !== true) lines.push(...proofGapLines(proofs))
  lines.push('', formatWakeLedger(state))
  return wrapMarkdown(lines.join('\n'), WAKE_PROSE_COLUMNS)
}

/**
 * v0.1.18 (run 27): what the proofs line's counts leave out, named. Run 27's wake-up said
 * "red-on-base 1" and "waivers 0"; Main Chat then said the new proof failed on base for both
 * tickets, and the BASE_REGRESSION_BROKEN replay it skipped in all 3 waves was never mentioned.
 */
export function proofGapLines(proofs: ProofSummaryFacts): string[] {
  const out: string[] = []
  const noRed = proofs.no_red_tasks ?? []
  if (noRed.length > 0) out.push(`No red-on-base proof (tests never shown failing without the change): ${noRed.join(', ')}`)
  const skipped = proofs.skipped_gates ?? []
  if (skipped.length > 0) out.push(`Skipped gates: ${skipped.join('; ')}`)
  return out
}

/** Well under 90 tokens: the turn's routing hint for Main Chat, by what the Mod knows now. */
export const ROUTING_HINT_MAX_TOKENS = 90

/**
 * The per-turn hint (v0.1.16). It never names a skill (Main Chat would load it with a visible
 * Skill call every turn), and a set-aside plan never asks for a re-proposal: a casual reply, a
 * model switch or an unrelated question is answered on its own.
 */
export function formatRoutingHint(state: SwarmUiState, governance: GovernanceMode = 'auto', blocked?: { missionId: string; status: string }): string {
  const pending = state.pendingApproval
  let hint: string
  let plain = true
  if (pending?.status === 'APPROVED') {
    plain = false
    hint = `cswarm: the user approved plan ${pending.missionId}. Call mcp__cswarm-mod__dispatch_swarm with mission_hash "${pending.missionHash}" now.`
  } else if (isRunActive(state)) {
    plain = false
    hint = `cswarm: swarm ${state.missionId ?? ''} runs in the background; Main Chat edits and shell wait for it. Answer questions; /swarm-status shows progress.`
  } else if (pending?.status === 'PENDING_APPROVAL') {
    plain = false
    hint = `cswarm: plan ${pending.missionId} is staged for /approve; do not dispatch it.`
  } else if (pending?.status === 'STALE_ON_EDIT') {
    plain = false
    hint = `cswarm: plan ${pending.missionId} was set aside (not approved). Answer this message on its own; propose again only if the user asks to change or run code.`
  } else if (governance === 'strict') {
    hint = 'cswarm (strict): no host reads or edits. Repo facts: scout_repo; GitHub: gh_read; code changes: propose_mission, then wait for /approve.'
  } else if (governance === 'off') {
    hint = 'cswarm (off): work natively; call propose_mission only after the user types /swarm.'
  } else {
    hint = 'cswarm (auto): answer chat, questions and 1-file tweaks natively; propose_mission only for 2+ file changes or an explicit swarm request.'
  }
  if (blocked !== undefined && governance !== 'off' && plain) {
    // v0.1.16 audit: Main Chat never offers manual, unreviewed edits on a stopped mission's files.
    const label = blocked.missionId === '' ? 'the mission' : `mission ${blocked.missionId}`
    const never = `${label} is ${blocked.status}; never edit its files by hand or offer to. Offer /swarm-reset and a verified re-dispatch.`
    hint = governance === 'strict' ? `${hint} Also ${never}` : `cswarm: ${never} Only the user may /swarm-mode off.`
  }
  return estimateTokens(hint) < ROUTING_HINT_MAX_TOKENS ? hint : hint.slice(0, ROUTING_HINT_MAX_TOKENS * 3)
}

/** The name of the context block the Mod adds once per conversation (prompt.context). */
export const ROUTING_POLICY_BLOCK = 'cswarmRouting'

/**
 * How Main Chat routes in a cswarm session (v0.1.16), added once per conversation through the
 * `prompt.context` hook, so no Skill call is needed (or shown) on any turn. intent-triage's
 * SKILL.md documents the same rules for people.
 */
export const ROUTING_POLICY = [
  'cswarm-mod routes this chat. /swarm-mode is auto unless the user changes it.',
  '- Answer natively, with no swarm: greetings, model or meta tests ("testing sonnet"), concept and codebase questions, ticket or PR listings, reading code. Use Read/Grep, gh_read or scout_repo as needed.',
  '- "Show the TUI", "open swarm status" or "show the panel": call mcp__cswarm-mod__open_swarm_panel. Do not stage a plan for it.',
  '- Stay native for one-file lookups and small one-file edits (under ~30 changed lines: a typo, doc, config or small helper), unless the user asks for /swarm.',
  '- Stage a plan with mcp__cswarm-mod__propose_mission only for changes across 2+ files, cross-module features or refactors, bugfixes with real regression risk, parallel ticket batches, or when the user says /swarm or "use swarm". Then stop: the user approves with /approve.',
  '- Before propose_mission, treat /approve as immediate, unattended worktree execution: a missing prerequisite halts it, and the gate refuses unready plans (PREFLIGHT_*); hedges are flagged as advisories.',
  '- A literal you quote or backtick in a mission field (goal, checks, guards) is mandatory: the plan must carry it verbatim.',
  '  1. Gather and probe first: Read/Grep/Glob (or scout_repo) every target file; read the scripts verify will run (scripts/run-e2e.sh, package.json, composer.json); probe any stack, service, VPN or env with read-only Bash.',
  '  2. Stop and ask on any gap: if a requirement, credential, stack health, target environment (local Docker vs live DEV) or product rule is missing or uncertain, ask with AskUserQuestion first. Do not stage a plan with caveats ("if unavailable", "starting point").',
  '  3. Batch and separate concerns: investigate log-only tickets here first; split milestones into 1-5 tickets (12 files at most) per plan; gh pr create, scripts/safe-merge and live-DEV checks are Main Chat steps after DONE, never worker verify. A verify that needs Docker, E2E or the network takes env_verified: one line on what you probed.',
  '- A reply to a staged plan that is not an approval sets the plan aside. Answer the reply itself; call propose_mission again only if the user asks to change or run the code.',
  '- While a swarm runs, Edit, Write, Bash and Agent wait in Main Chat: answer questions and point to /swarm-status.',
  '- Strict mode: no host reads or edits; use scout_repo for local facts and gh_read for GitHub. Off mode: propose only after the user types /swarm.',
  '- A [cswarm wake-up] report: give the outcomes, branch and any blocker in plain words, citing its exact check tiers and verify/ledger.tsv status. Never call a sampled or bounded result "proven"; add no "I didn\'t re-run tests" disclaimer. Dispatch again only after a new approval.',
  '- After a failed or blocked swarm, never cd into .swarm/ or git commit onto swarm/<id>: inspect from the repo root (git log / git diff swarm/<id>), run /swarm-reset, then stage a verified follow-up batch.',
  '- Never edit or offer to hand-edit a failed or blocked mission\'s files (Edit/Write refuse them): offer /swarm-reset and a verified re-dispatch; manual, unreviewed edits need the user\'s own /swarm-mode off.',
].join('\n')

/**
 * The one line /approve logs when the plan is ready, with no newline in it:
 * `plan ready: 2 waves, 4 tasks on swarm/todo-cli (.swarm/execution-plan.md)`.
 */
export function formatPlanReadyLine(plan: NonNullable<ProgressEvent['plan']>, missionId: string | null): string {
  const tasks = plan.waves.reduce((count, wave) => count + wave.task_ids.length, 0)
  const branch = plan.staging_branch.trim() !== '' ? plan.staging_branch : `swarm/${missionId ?? 'mission'}`
  const line = `plan ready: ${plan.total_waves} wave${plan.total_waves === 1 ? '' : 's'}, ${tasks} task${tasks === 1 ? '' : 's'} on ${branch} (.swarm/execution-plan.md)`
  return line.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
}

/** The execution plan as the plan-ready event carries it (when `.swarm/execution-plan.md` cannot be read). */
export function formatPlanSummary(plan: NonNullable<ProgressEvent['plan']>, missionId: string | null): string {
  const tasks = new Map(plan.tasks.map(task => [task.task_id, task]))
  const lines = [`## cswarm execution plan · ${missionId ?? 'mission'} · ${plan.total_waves} wave(s) on ${plan.staging_branch}`]
  for (const wave of plan.waves) {
    lines.push(`- Wave ${wave.wave_number}`)
    for (const id of wave.task_ids) {
      const task = tasks.get(id)
      lines.push(task === undefined ? `  - ${id}` : `  - ${id} ${task.title} · ${task.tier} · ~${formatTokens(task.measured_initial_tokens)} start${task.door_type === 'one_way' ? ` · ${ONE_WAY_DOOR_MARK}` : ''}`)
    }
  }
  return lines.join('\n')
}
