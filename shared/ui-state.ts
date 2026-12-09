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
  SwarmTab,
  SwarmTier,
  SwarmUiState,
  SwarmWaveView,
  TaskProgressRecord,
  WavePhase,
} from '../types'
import { computeContextZone, deriveCapStatus, gaugeFamily } from './context-zone'
import { addTokenCounts, estimateTokens, ledgerCountsFromModelUsage, sumTokenCounts, zeroTokenCounts } from './schemas'
import type { AgentUsageEvent, BoardState, MissionPacket, ProgressEvent, ProofSummaryFacts, SwarmEvent, SwarmEventType } from './schemas'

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
    }
  /** A prompt the person sent (turn `turn`), classified by classifyApprovalReply. */
  | { type: 'USER_MESSAGE'; verdict: ApprovalReplyVerdict; turn: number }
  /** `/approve` accepted the pending proposal. */
  | { type: 'APPROVED_BY_COMMAND'; missionHash: string }
  /** The proposal no longer stands (a /clear, a new /swarm goal). */
  | { type: 'PROPOSAL_INVALIDATED' }
  /** The approved mission's supervisor started: the approval is spent. */
  | { type: 'LAUNCHED'; missionHash: string }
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
  | { type: 'RESET' }

const ACTIVE_PHASES: readonly SwarmPhase[] = [
  'SCOUTING',
  'MISSION_PROPOSED',
  'STARTING',
  'RUNNING',
  'REVIEWING',
  'WAVE_ROLLOVER',
  'BLOCKED',
  'NEEDS_USER',
  'ORPHAN_RECOVERY',
]

/** Phases with something an abort can stop. */
export function isAbortable(state: SwarmUiState): boolean {
  return ACTIVE_PHASES.includes(state.phase)
}

/** Phases where events no longer move the phase (aborting or finished). */
function isSettled(phase: SwarmPhase): boolean {
  return phase === 'ABORTING' || phase === 'ABORTED' || phase === 'DONE'
}

/** Phases in which a swarm is under way: no new proposal and no second dispatch. */
const RUN_ACTIVE_PHASES: readonly SwarmPhase[] = ['STARTING', 'RUNNING', 'REVIEWING', 'WAVE_ROLLOVER', 'ABORTING']

export function isRunActive(state: Pick<SwarmUiState, 'phase'>): boolean {
  return RUN_ACTIVE_PHASES.includes(state.phase)
}

/** The pending proposal can still be approved (by /approve, or a later unambiguous reply). */
export function canApprove(state: SwarmUiState, missionHash: string): boolean {
  return state.pendingApproval?.status === 'PENDING_APPROVAL' && state.pendingApproval.missionHash === missionHash && !isRunActive(state)
}

/** The proposal is approved and may be launched now. */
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
  const waves = withWave.waves.map(wave => (wave.waveNumber === waveNumber ? { ...wave, phase } : wave))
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
      return settled ? { ...base, blocker } : { ...base, phase: 'BLOCKED', attention: event.reason, blocker, confirmingAbort: false, abortArmedAtMs: null, activeAgents: [] }
    }
    case 'NEEDS_USER':
      return settled ? base : { ...base, phase: 'NEEDS_USER', attention: event.question }
    case 'DONE':
      if (state.phase === 'ABORTING' || state.phase === 'ABORTED') return base
      return {
        ...base,
        phase: 'DONE',
        stagingBranch: event.staging_branch,
        confirmingAbort: false,
        attention: null,
        activeAgents: [],
        anchorProgress: { ...base.anchorProgress, oc: { done: event.outcomes_proven, total: event.outcomes_total } },
      }
  }
}

const UNFINISHED_TASK_STATUSES: readonly TaskProgressRecord['status'][] = ['QUEUED', 'ACTIVE', 'VERIFYING', 'FIXING']

export function reduceUiState(state: SwarmUiState, action: SwarmUiAction): SwarmUiState {
  switch (action.type) {
    case 'SESSION_STARTED':
      return { ...state, isInteractive: action.isInteractive }
    case 'SCOUT_STARTED': {
      if (state.phase === 'SCOUTING') return state
      // A finished run's view gives way to a new cycle; anything else keeps its run and ledger.
      const base = state.phase === 'DONE' || state.phase === 'ABORTED' ? freshCycle(state) : state
      // During a run (or a recovery) the scout shows in the status line only: the phase stays.
      if (isRunActive(base) || base.phase === 'ORPHAN_RECOVERY' || base.phase === 'BLOCKED' || base.phase === 'NEEDS_USER') return base
      return { ...base, phase: 'SCOUTING', phaseBeforeScout: base.phase }
    }
    case 'SCOUT_FINISHED': {
      const agentLedger = action.entry === undefined ? state.agentLedger : upsertLedgerEntry(state.agentLedger, action.entry)
      if (state.phase !== 'SCOUTING') return { ...state, agentLedger }
      return { ...state, agentLedger, phase: state.phaseBeforeScout ?? 'IDLE', phaseBeforeScout: null }
    }
    case 'MISSION_PROPOSED': {
      if (isRunActive(state)) return state
      const base = state.phase === 'DONE' || state.phase === 'ABORTED' ? freshCycle(state) : state
      const fastTrack = action.fastTrack === true
      return {
        ...base,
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
      }
    }
    case 'USER_MESSAGE': {
      const next = state.confirmingAbort ? { ...state, confirmingAbort: false, abortArmedAtMs: null } : state
      const pending = next.pendingApproval
      // Only a message from a later turn than the proposal's can answer it.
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
    case 'LAUNCHED':
      if (!canLaunch(state, action.missionHash)) return state
      // A new run always opens on Progress, never on a stale Token Ledger tab.
      return { ...state, phase: 'STARTING', activeTab: 'PROGRESS', pendingApproval: null, attention: null, blocker: null, confirmingAbort: false, abortArmedAtMs: null }
    case 'SUPERVISOR_EXITED': {
      if (state.phase === 'ABORTING') return reduceUiState(state, { type: 'ABORT_COMPLETED', at: action.at })
      if (action.terminalSeen || isSettled(state.phase) || state.phase === 'BLOCKED' || state.phase === 'NEEDS_USER') return state
      const how = action.signal !== null ? `signal ${action.signal}` : `exit code ${action.code ?? '?'}`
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
    case 'DISK_RUN_LOADED':
      if (state.phase !== 'IDLE' || state.pendingApproval !== null || state.agentLedger.length > 0) return state
      return { ...action.state, isInteractive: state.isInteractive, paneMode: state.paneMode, activeTab: state.activeTab }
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
          UNFINISHED_TASK_STATUSES.includes(task.status) ? { ...task, status: 'ABORTED' as const } : task,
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
    case 'RESET':
      return { ...initialUiState(state.isInteractive), paneMode: state.paneMode }
  }
}

/** A new mission cycle: the finished run's view goes, the pane and tab stay. */
function freshCycle(state: SwarmUiState): SwarmUiState {
  return { ...initialUiState(state.isInteractive), paneMode: state.paneMode, activeTab: state.activeTab }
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
    anchorProgress: {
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
const RUN_HINTS = ' · /swarm-status · /swarm-tokens'
const RESULT_HINTS = ' · /swarm-tokens'

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function progressSegment(state: SwarmUiState): string {
  const { completedTasks, totalTasks, percent } = state.overallProgress
  return `${percent}% (${completedTasks}/${totalTasks} tasks)`
}

function waveSegment(state: SwarmUiState): string | undefined {
  if (state.currentWave < 1) return undefined
  const wave = currentWaveView(state)
  const total = Math.max(state.totalWaves, state.currentWave)
  return `W${state.currentWave}/${total}${wave !== undefined ? ` ${wavePhaseLabel(wave.phase)}` : ''}`
}

/**
 * The plugin's one status-line text: `undefined` while IDLE (no noise in normal chat), otherwise
 * one line of at most 120 characters, e.g.
 * `60% (3/5 tasks) · W2/3 Coding · 314.2k tok · /swarm-status · /swarm-tokens`. No `cswarm · `
 * prefix: Claude Code already draws `cswarm-mod: ` before it.
 */
export function formatStatusLine(state: SwarmUiState): string | undefined {
  if (state.phase === 'IDLE') return undefined

  const tokens = `${formatTokens(computeRunTokenSummary(state.agentLedger, state.deterministicSteps).grandTotal)} tok`
  const approval = state.pendingApproval
  let parts: string[]
  let hints = RUN_HINTS

  if (state.confirmingAbort) {
    parts = ['press Abort again to stop the swarm']
  } else if (approval?.status === 'STALE_ON_EDIT') {
    parts = [`proposal ${approval.missionId} is stale after your edit, re-propose before /approve`]
    hints = ''
  } else if (approval?.status === 'PENDING_APPROVAL') {
    parts = [`awaiting /approve [${approval.missionId}]`, 'reply to modify']
    hints = ''
  } else if (approval?.status === 'APPROVED') {
    parts = [`mission ${approval.missionId} approved, launching`]
    hints = ''
  } else {
    switch (state.phase) {
      case 'SCOUTING':
        parts = ['scouting', tokens]
        hints = ''
        break
      case 'MISSION_PROPOSED':
        parts = ['mission proposed']
        hints = ''
        break
      case 'STARTING':
      case 'RUNNING':
      case 'REVIEWING':
      case 'WAVE_ROLLOVER': {
        const wave = waveSegment(state)
        parts = [progressSegment(state), ...(wave !== undefined ? [wave] : []), tokens]
        if (state.phase === 'STARTING') parts.unshift('starting')
        if (state.phase === 'WAVE_ROLLOVER') parts.unshift('rollover')
        break
      }
      case 'BLOCKED':
        parts = [`BLOCKED: ${state.attention ?? 'see /swarm-status'}`, tokens]
        break
      case 'NEEDS_USER':
        parts = [`needs you: ${state.attention ?? 'see /swarm-status'}`, tokens]
        break
      case 'ABORTING':
        parts = ['aborting', tokens]
        break
      case 'ABORTED':
        parts = ['aborted', progressSegment(state), tokens]
        hints = RESULT_HINTS
        break
      case 'DONE':
        parts = ['done', `${state.anchorProgress.oc.done}/${state.anchorProgress.oc.total} outcomes proven`, tokens]
        hints = RESULT_HINTS
        break
      case 'ORPHAN_RECOVERY':
        parts = ['found an orphaned run']
        hints = ' · /swarm-status'
        break
    }
  }
  return clip(parts.join(' · '), STATUS_LINE_MAX - hints.length) + hints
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
    // Main Chat has room for full ids (reviewer-w1-c2); only random scout ids are shortened.
    clip(/^scout-/.test(entry.agent_run_id) || entry.role === 'scout' ? displayAgentId(entry.agent_run_id, ledger) : entry.agent_run_id, REPORT_AGENT_MAX),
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
  const widths: number[] = []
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
  const lines = [clip(`## cswarm token ledger · ${state.missionId ?? 'no mission'} · ${state.phase}`, LEDGER_REPORT_MAX_COLUMNS), '']
  if (state.agentLedger.length === 0) {
    lines.push('No agent has run yet.')
  } else {
    const aligned = alignColumns([[...LEDGER_COLUMNS], ...ledgerTableRows(state.agentLedger)])
    const widths = (aligned[0] ?? []).map(cell => cell.length)
    const rule = widths.map((width, index) => (NUMERIC_COLUMNS.has(index) ? `${'-'.repeat(Math.max(2, width - 1))}:` : '-'.repeat(Math.max(3, width))))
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
}

/** Cut to `width` columns with `…`. */
export function fitLine(text: string, width = PANE_TEXT_WIDTH): string {
  return clip(text.replace(/[\u0000-\u001f\u007f]/g, ' '), width)
}

/** Word-wrapped to `width`, at most `maxLines` lines (the last cut with `…`). */
export function wrapLine(text: string, width = PANE_TEXT_WIDTH, maxLines = 6): string[] {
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
  kept[maxLines - 1] = clip(`${kept[maxLines - 1] ?? ''} ${lines.slice(maxLines).join(' ')}`, width)
  return kept
}

/** `━━━━━━━━░░░░`: `width` cells, filled up to `ratio` (0..1). */
export function unicodeBar(ratio: number, width: number): string {
  const cells = Math.max(1, Math.floor(width))
  const filled = Math.round((Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0) * cells)
  return '━'.repeat(filled) + '░'.repeat(cells - filled)
}

const WAVE_BADGES: Readonly<Record<WavePhase, string>> = {
  QUEUED: 'STARTING',
  CODING: 'CODING',
  VERIFYING: 'VERIFYING',
  REVIEWING: 'REVIEWING',
  FIXING: 'FIXING',
  MERGING: 'MERGING',
  MERGED: 'MERGED',
  BLOCKED: 'BLOCKED',
}

/** The header's semantic badge: READY, PLANNING, `W1/2 · CODING`, REVIEWING, DONE, BLOCKED, ... */
export function phaseBadge(state: SwarmUiState): string {
  switch (state.phase) {
    case 'IDLE':
      return 'READY'
    case 'SCOUTING':
      return 'SCOUTING'
    case 'MISSION_PROPOSED':
      return state.pendingApproval?.status === 'STALE_ON_EDIT' ? 'STALE PROPOSAL' : 'AWAITING /approve'
    case 'STARTING':
      return 'PLANNING'
    case 'WAVE_ROLLOVER':
      return state.currentWave > 0 ? `W${state.currentWave}/${Math.max(state.totalWaves, state.currentWave)} · PLANNING` : 'PLANNING'
    case 'RUNNING':
    case 'REVIEWING': {
      if (state.currentWave < 1) return 'PLANNING'
      const wave = currentWaveView(state)
      const label = state.phase === 'REVIEWING' && wave?.phase !== 'FIXING' ? 'REVIEWING' : wave !== undefined ? WAVE_BADGES[wave.phase] : 'CODING'
      return `W${state.currentWave}/${Math.max(state.totalWaves, state.currentWave)} · ${label}`
    }
    case 'BLOCKED':
      return 'BLOCKED'
    case 'NEEDS_USER':
      return 'NEEDS YOU'
    case 'ABORTING':
      return 'ABORTING'
    case 'ABORTED':
      return 'ABORTED'
    case 'DONE':
      return 'DONE'
    case 'ORPHAN_RECOVERY':
      return 'ORPHANED'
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
    case 'MISSION_PROPOSED':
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

/** The tab buttons' labels (the terminal draws the `[ ]` itself). */
export function paneTabLabels(state: SwarmUiState): { progress: string; tokens: string } {
  const total = computeRunTokenSummary(state.agentLedger, state.deterministicSteps).grandTotal
  const mark = (tab: SwarmTab) => (state.activeTab === tab ? '▸ ' : '')
  return {
    progress: `${mark('PROGRESS')}1: Progress`,
    tokens: `${mark('TOKENS')}2: Tokens${state.phase === 'IDLE' || total <= 0 ? '' : ` · ${formatTokens(total)}`}`,
  }
}

/** The idle screen's lines above and below the tab row. */
export function paneIdleLines(state: SwarmUiState): { head: PaneLine[]; body: PaneLine[] } {
  const head: PaneLine[] = [
    { key: 'title', text: 'cswarm · READY', tone: 'claude', bold: true },
    { key: 'sub', text: 'No swarm running. /swarm <goal> starts one.', dim: true },
  ]
  const body: PaneLine[] =
    state.activeTab === 'TOKENS'
      ? [
          { key: 'what', text: 'Token ledger: empty until a swarm runs.', bold: true },
          { key: 'warm', text: 'Warm Reuse % = hit / (hit + in)', dim: true },
          { key: 'net', text: 'Net Cache % = hit / (in + hit + wr)', dim: true },
        ]
      : [
          { key: 'what', text: 'Progress: waiting for a mission.', bold: true },
          { key: 'caps', text: 'Context caps per agent (soft / hard):', dim: true },
          { key: 'caps-1', text: '  Haiku 80k/95k · Sonnet 120k/150k · Opus 120k/150k' },
          { key: 'caps-2', text: '  Scout 40k hard · at most 3 workers per wave' },
          { key: 'quick', text: 'Quick start: /swarm <goal>, then /approve', dim: true },
        ]
  return { head, body: body.map(line => ({ ...line, text: fitLine(line.text) })) }
}

/** The running header: mission · badge, branch + tasks, a progress bar, and any blocker. */
export function paneHeaderLines(state: SwarmUiState): PaneLine[] {
  const { completedTasks, totalTasks, percent } = state.overallProgress
  const branch = state.stagingBranch ?? (state.missionId !== null ? `swarm/${state.missionId}` : 'no branch yet')
  const lines: PaneLine[] = [
    { key: 'title', text: fitLine(`${state.missionId ?? 'mission'} · ${phaseBadge(state)}`), tone: badgeTone(state), bold: true },
    { key: 'branch', text: fitLine(`${branch} · ${completedTasks}/${totalTasks} tasks (${percent}%)`), dim: true },
    { key: 'bar', text: `${unicodeBar(percent / 100, PANE_TEXT_WIDTH - 5)} ${String(percent).padStart(3)}%`, tone: state.phase === 'DONE' ? 'success' : 'claude' },
  ]
  const blocked = state.phase === 'BLOCKED' || state.phase === 'ABORTED' || state.phase === 'NEEDS_USER' || state.phase === 'ORPHAN_RECOVERY'
  const why = state.attention ?? state.blocker?.reason ?? null
  if (why !== null) {
    const tone: PaneTone = state.phase === 'BLOCKED' || state.phase === 'ABORTED' ? 'error' : 'warning'
    wrapLine(why, PANE_TEXT_WIDTH, 6).forEach((text, index) => lines.push({ key: `why-${index}`, text, tone }))
  }
  if (blocked && state.phase !== 'NEEDS_USER') {
    const where = state.blocker?.partialDiffPath ?? null
    if (where !== null) lines.push({ key: 'diff', text: fitLine(`Partial diff: ${where}`), dim: true })
    lines.push({ key: 'hint', text: fitLine('Next: /swarm-reset archives the run (branch + diffs kept).'), dim: true })
  }
  const pending = state.pendingApproval
  if (pending !== null) {
    const text =
      pending.status === 'PENDING_APPROVAL'
        ? `Awaiting /approve of ${pending.missionId} (or reply to modify)`
        : pending.status === 'APPROVED'
          ? `${pending.missionId} approved: launching`
          : 'Proposal is stale after your edit: re-propose first'
    lines.push({ key: 'approval', text: fitLine(text), tone: pending.status === 'STALE_ON_EDIT' ? 'error' : 'warning' })
  }
  return lines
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

/**
 * Tab 1: live agents, then the wave checklist with each wave's tasks, then the anchor footer.
 * With `maxLines`, windowed to that many rows (live agents, the current wave and live tasks
 * first, then nearby waves and recent tasks) with a `+N more` summary row.
 */
export function paneProgressLines(state: SwarmUiState, maxLines = Number.POSITIVE_INFINITY): PaneLine[] {
  const lines: PaneLine[] = []
  const ranked: RankedLine[] = []
  const add = (line: PaneLine, rank: number, kind: WindowKind): void => {
    lines.push(line)
    ranked.push({ line, rank, kind })
  }
  const agents = state.activeAgents
  if (agents.length > 0 || state.phase === 'STARTING' || state.phase === 'WAVE_ROLLOVER') {
    add({ key: 'active', text: 'Active', bold: true }, 0, 'head')
    if (agents.length === 0) add({ key: 'active-none', text: fitLine('● Opus orchestrator · planning waves & budgets…'), tone: 'claude' }, 0, 'head')
    agents.forEach((agent, index) => {
      const [head, bar] = paneAgentCardLines(state, agent)
      add(head as PaneLine, 1 + index / 1_000, 'agent')
      add(bar as PaneLine, 3 + index / 1_000, 'detail')
    })
  }
  if (state.waves.length > 0) {
    add({ key: 'waves', text: 'Waves', bold: true }, 0, 'head')
    for (const wave of state.waves) {
      const tasks = state.tasksByWave[String(wave.waveNumber)] ?? []
      const done = tasks.filter(task => task.status === 'DONE').length
      const isCurrent = wave.waveNumber === state.currentWave
      const mark = wave.phase === 'MERGED' ? '✓' : wave.phase === 'BLOCKED' ? '✗' : isCurrent && state.phase !== 'DONE' ? '●' : '○'
      const tone: PaneTone | undefined = wave.phase === 'MERGED' ? 'success' : wave.phase === 'BLOCKED' ? 'error' : isCurrent ? 'claude' : undefined
      const open = state.expandedWaves.includes(wave.waveNumber)
      const distance = Math.abs(wave.waveNumber - (state.currentWave ?? wave.waveNumber))
      add(
        {
          key: `wave-toggle-${wave.waveNumber}`,
          text: fitLine(`${mark} Wave ${wave.waveNumber} · ${wavePhaseLabel(wave.phase)} · ${done}/${tasks.length}${open || tasks.length === 0 ? '' : ' ▸'}`),
          ...(tone === undefined ? { dim: true } : { tone }),
          bold: isCurrent,
          waveToggle: wave.waveNumber,
        },
        isCurrent ? 0 : 2 + distance / 100,
        'wave',
      )
      if (!open) continue
      tasks.forEach((task, index) => {
        const look = TASK_MARKS[task.status]
        const suffix = ` · ${look.word}`
        const live = task.status !== 'DONE' && task.status !== 'QUEUED'
        add(
          {
            key: `task-${task.task_id}`,
            text: `${fitLine(`  ${look.mark} ${task.task_id} · ${task.title}`, PANE_TEXT_WIDTH - suffix.length)}${suffix}`,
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

type WindowKind = 'head' | 'agent' | 'wave' | 'task' | 'detail' | 'tier'
type RankedLine = { line: PaneLine; rank: number; kind: WindowKind }

/**
 * Keeps the `maxLines - 1` lowest-rank lines in their original order and appends one `+N more`
 * row naming what was folded away. Lines already within `maxLines` come back unchanged.
 */
export function windowPaneLines(lines: readonly PaneLine[], ranked: readonly RankedLine[], maxLines: number): PaneLine[] {
  if (lines.length <= maxLines) return [...lines]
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
  ] as const
  const named = parts.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}${n === 1 ? '' : 's'}`)
  const text = fitLine(`+${dropped.length} more${named.length > 0 ? ` (${named.join(' · ')})` : ''}`)
  return [...ranked.filter((_, index) => kept.has(index)).map(item => item.line), { key: 'window-more', text, dim: true }]
}

/**
 * Rows the active tab's body may use so header + tabs + body + footer + buttons fit the pane's
 * PANE_INNER_ROWS: never fewer than 4.
 */
export function paneBodyBudget(state: SwarmUiState): number {
  return Math.max(4, PANE_INNER_ROWS - paneHeaderLines(state).length - 1 - paneFooterLines(state).length - 1)
}

/** The active tab's body, windowed to the pane. */
export function paneBodyLines(state: SwarmUiState): PaneLine[] {
  const budget = paneBodyBudget(state)
  return state.activeTab === 'PROGRESS' ? paneProgressLines(state, budget) : paneTokenLines(state, budget)
}

/** The anchor tally above the footer buttons. */
export function paneFooterLines(state: SwarmUiState): PaneLine[] {
  const { oc, inv, pr } = state.anchorProgress
  const lines: PaneLine[] = [
    { key: 'anchors', text: fitLine(`OC ${oc.done}/${oc.total} · INV ${inv.done}/${inv.total} · PR ${pr.done}/${pr.total} · review ${state.reviewCycle.current}/${state.reviewCycle.max}`), dim: true },
  ]
  if (state.confirmingAbort) lines.push({ key: 'confirm', text: fitLine('Press Confirm abort within 4 s to stop every agent.'), tone: 'error' })
  return lines
}

/**
 * Tab 2: the run summary, two-line per-agent cards, and tier subtotals; every line <= 64 cols.
 * With `maxLines`, windowed: totals, live agents and the most recent rows first, detail lines last.
 */
export function paneTokenLines(state: SwarmUiState, maxLines = Number.POSITIVE_INFINITY): PaneLine[] {
  const summary = computeRunTokenSummary(state.agentLedger, state.deterministicSteps)
  const pct = (ratio: number) => formatPercent(ratio * 100)
  const ranks: [number, WindowKind][] = [
    [0, 'head'],
    [3, 'detail'],
  ]
  const lines: PaneLine[] = [
    {
      key: 'sum-1',
      text: fitLine(`Total ${formatTokensK(summary.grandTotal)} · Warm ${pct(summary.warmReuseRatio)} · Net ${pct(summary.netCacheRatio)} · ${summary.capBreaches} cap hit${summary.capBreaches === 1 ? '' : 's'}`),
      bold: true,
      ...(summary.capBreaches > 0 ? { tone: 'warning' as const } : {}),
    },
    {
      key: 'sum-2',
      text: fitLine(`In ${formatTokensK(summary.freshInput)} · Hit ${formatTokensK(summary.cacheRead)} · Wr ${formatTokensK(summary.cacheWrite)} · Out ${formatTokensK(summary.output)} · 0-tok steps: ${summary.deterministicSteps}`),
      dim: true,
    },
  ]
  lines.push({ key: 'agents', text: 'Per agent', bold: true })
  ranks.push([0, 'head'])
  if (state.agentLedger.length === 0) {
    lines.push({ key: 'agents-none', text: 'No agent has run yet.', dim: true })
    ranks.push([0, 'head'])
  } else {
    const row = (agent: string, tier: string, turns: string, peak: string, total: string, warm: string) =>
      `${clip(agent, 12).padEnd(12)} ${clip(tier, 7).padEnd(7)} ${clip(turns, 5).padStart(5)} ${clip(peak, 13).padStart(13)} ${clip(total, 8).padStart(8)} ${clip(warm, 6).padStart(6)}`
    lines.push({ key: 'agents-head', text: row('Agent', 'Tier', 'Trn', 'Peak/Cap', 'Total', 'Warm'), dim: true })
    ranks.push([1, 'head'])
    const count = state.agentLedger.length
    state.agentLedger.forEach((entry, index) => {
      // Live agents, then the newest rows; every detail line after every row.
      const recency = (count - index) / 10_000
      ranks.push([entry.lifecycle_status === 'ACTIVE' ? 1.5 + recency : 2 + recency, 'agent'], [6 + recency, 'detail'])
      const warm = warmReuseRatioOf({ freshInput: entry.fresh_input_tokens, cacheRead: entry.cache_read_input_tokens })
      const id = displayAgentId(entry.agent_run_id, state.agentLedger)
      lines.push({
        key: `ledger-${entry.agent_run_id}`,
        text: row(id, TIER_NAMES[entry.tier], turnsOfEntry(entry), peakOfEntry(entry), formatTokensK(entry.total_tokens), formatPercent(warm * 100)),
        ...(entry.cap_status === 'OK' ? {} : { tone: entry.cap_status === 'HARD_CAPPED' ? ('error' as const) : ('warning' as const) }),
      })
      const subject = entry.task_id !== undefined ? `${entry.task_id} ${cleanAgentTitle(entry.task_title)}` : cleanAgentTitle(entry.task_title)
      lines.push({
        key: `ledger-${entry.agent_run_id}-detail`,
        text: fitLine(`  in ${formatTokensK(entry.fresh_input_tokens)} · hit ${formatTokensK(entry.cache_read_input_tokens)} · wr ${formatTokensK(entry.cache_creation_input_tokens)} · out ${formatTokensK(entry.output_tokens)} · ${subject}`),
        dim: true,
      })
    })
  }
  lines.push({ key: 'tiers', text: 'Tiers', bold: true })
  ranks.push([1.2, 'head'])
  const tiers: [string, TierSubtotal][] = [
    ['Opus', summary.byTier.opus],
    ['Sonnet', summary.byTier.sonnet],
    ['Haiku', summary.byTier.haiku],
  ]
  for (const [name, tier] of tiers) {
    lines.push({
      key: `tier-${name}`,
      text: fitLine(`${name.padEnd(7)}${unicodeBar(tier.sharePercent / 100, 20)} ${formatPercent(tier.sharePercent).padStart(6)} · ${tier.agents} agent${tier.agents === 1 ? '' : 's'} · ${formatTokensK(tier.total)}`),
      ...(tier.agents === 0 ? { dim: true } : { tone: 'claude' as const }),
    })
    ranks.push([tier.agents === 0 ? 5 : 1.3, 'tier'])
  }
  const sources = { RECONCILED_MODEL_USAGE: 0, LIVE_STREAM_ESTIMATE: 0, PARTIAL_ON_ABORT: 0 }
  for (const entry of state.agentLedger) sources[entry.accounting_source] += 1
  lines.push({ key: 'accounting', text: fitLine(`${sources.RECONCILED_MODEL_USAGE} reconciled · ${sources.LIVE_STREAM_ESTIMATE} live · ${sources.PARTIAL_ON_ABORT} partial on abort`), dim: true })
  ranks.push([4, 'detail'])
  return windowPaneLines(
    lines,
    lines.map((line, index) => ({ line, rank: (ranks[index] as [number, WindowKind])[0], kind: (ranks[index] as [number, WindowKind])[1] })),
    maxLines,
  )
}

const WAKING_EVENTS: readonly SwarmEventType[] = ['BLOCKED', 'NEEDS_USER', 'DONE']

/** Only events the person must act on, or the final result, start a Main Chat turn. */
export function shouldWakeMainChat(event: Pick<SwarmEvent, 'type'>): boolean {
  return WAKING_EVENTS.includes(event.type)
}

// ---------------------------------------------------------------------------------------------
// Texts the Mod shell shows or hands Main Chat (all deterministic, no model)

/** The status line while the read-only scout runs. */
export const SCOUTING_STATUS = 'scouting repo (Haiku 5.5 · <=40k cap)'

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

/** `/swarm-status` as text (headless, an unplaced pane, idle or an orphaned run): no model call. */
export function formatProgressSnapshot(state: SwarmUiState): string {
  if (state.phase === 'IDLE' && state.pendingApproval === null) return 'idle: no swarm is running. `/swarm <goal>` starts one.'
  const { completedTasks, totalTasks, percent } = state.overallProgress
  const { oc, inv, pr } = state.anchorProgress
  const lines = [
    `## cswarm · ${state.missionId ?? 'no mission'} · ${state.phase}`,
    `Progress ${percent}% (${completedTasks}/${totalTasks} tasks)${state.currentWave > 0 ? ` · wave ${state.currentWave}/${Math.max(state.totalWaves, state.currentWave)}` : ''}${state.stagingBranch === null ? '' : ` · branch ${state.stagingBranch}`}`,
    `Anchors: OC ${oc.done}/${oc.total} · INV ${inv.done}/${inv.total} · PR ${pr.done}/${pr.total} · review ${state.reviewCycle.current}/${state.reviewCycle.max}`,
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
 * The one Main Chat prompt a finished, blocked or waiting run sends: what happened, the Outcome
 * & Proof Audit Matrix, any blocker with its log and partial diff, and the whole-run token ledger.
 */
/** The Brief's warning line before /approve when the user turned verification off (v0.1.14). */
export const VERIFICATION_DISABLED_BRIEF_LINE = 'Verification: DISABLED ("no verification" — report will state nothing was verified)'
/** The wake-up proof line of a run whose verification was turned off in the brief (v0.1.14), verbatim. */
export const NOTHING_VERIFIED_PROOFS_LINE = 'Proofs: NOTHING WAS VERIFIED (disabled via "no verification" in brief)'

/**
 * The proof ledger in one line of at most WAKE_PROMPT_MAX_COLUMNS (v0.1.14):
 * `Proofs: <ok>/<total> PRs (<E>E/<B>B/<S>S) · Red/Mut: <R>R/<K>K · Waived: <W> (<tags | none>)`.
 * Tags are dropped from the end (then cut) until the line fits. A run whose brief said
 * "no verification" gets NOTHING_VERIFIED_PROOFS_LINE instead.
 */
export function formatProofsLine(summary: ProofSummaryFacts): string {
  if (summary.verification_disabled === true) return NOTHING_VERIFIED_PROOFS_LINE
  const t = summary.tiers ?? { exhaustive: 0, bounded: 0, sampled: summary.verified }
  const head = `Proofs: ${summary.verified}/${summary.total} PRs (${t.exhaustive}E/${t.bounded}B/${t.sampled}S) · Red/Mut: ${summary.red}R/${summary.killed}K · Waived: ${summary.waivers}`
  const tags = summary.tags.filter(tag => /^[a-z0-9_-]{1,12}$/.test(tag))
  for (let n = tags.length; n >= 0; n--) {
    const shown = n === 0 ? (summary.waivers === 0 ? 'none' : '…') : `${tags.slice(0, n).join(',')}${n < tags.length ? ',…' : ''}`
    const line = `${head} (${shown})`
    if (line.length <= WAKE_PROMPT_MAX_COLUMNS) return line
  }
  return head.slice(0, WAKE_PROMPT_MAX_COLUMNS)
}

export function formatWakePrompt(event: Extract<SwarmEvent, { type: 'DONE' | 'BLOCKED' | 'NEEDS_USER' }> | { type: 'SUPERVISOR_UNEXPECTED_EXIT'; reason: string }, state: SwarmUiState, nonce: string): string {
  const mission = state.missionId ?? 'mission'
  const { oc, inv, pr } = state.anchorProgress
  const lines = [wakeMarker(nonce)]
  switch (event.type) {
    case 'DONE': {
      const summary = event.summary.split('\n## cswarm token ledger')[0] ?? event.summary
      lines.push(
        `cswarm supervisor: mission ${mission} is DONE on ${event.staging_branch} (${event.outcomes_proven}/${event.outcomes_total} outcomes proven, ${event.commits.length} commit(s)).`,
        '',
        summary.replace('## Outcome matrix', '## Outcome & Proof Audit Matrix').trim(),
      )
      break
    }
    case 'NEEDS_USER':
      lines.push(`cswarm supervisor: mission ${mission} NEEDS the user.`, '', `Question: ${event.question}`, '', '## Outcome & Proof Audit Matrix', `OC ${oc.done}/${oc.total} · INV ${inv.done}/${inv.total} · PR ${pr.done}/${pr.total}`)
      break
    case 'BLOCKED':
    case 'SUPERVISOR_UNEXPECTED_EXIT': {
      const blocker = state.blocker
      lines.push(`cswarm supervisor: mission ${mission} is BLOCKED.`, '', `Reason: ${event.reason}`)
      if (blocker !== null) {
        lines.push(`Code: ${blocker.code}${blocker.boardStatus === null ? '' : ` · board ${blocker.boardStatus}`}`)
        if (blocker.taskId !== null) lines.push(`Task: ${blocker.taskId}`)
        if (blocker.logPath !== null) lines.push(`Log: ${blocker.logPath}`)
        if (blocker.partialDiffPath !== null) lines.push(`Partial diff: ${blocker.partialDiffPath}`)
      }
      lines.push('', '## Outcome & Proof Audit Matrix', `OC ${oc.done}/${oc.total} · INV ${inv.done}/${inv.total} · PR ${pr.done}/${pr.total}`)
      break
    }
  }
  const proofs = event.type === 'DONE' || event.type === 'BLOCKED' || event.type === 'NEEDS_USER' ? event.proof_summary : undefined
  if (proofs !== undefined) lines.push(formatProofsLine(proofs))
  lines.push(
    '',
    formatTokenLedgerReport(state),
    '',
    'Report this to the user concisely. Never call dispatch_swarm again without a new approval.',
  )
  return wrapMarkdown(lines.join('\n'))
}

/** Well under 90 tokens: the turn's routing hint for Main Chat, by what the Mod knows now. */
export const ROUTING_HINT_MAX_TOKENS = 90

export function formatRoutingHint(state: SwarmUiState): string {
  const pending = state.pendingApproval
  let hint: string
  if (pending?.status === 'APPROVED') {
    hint = `cswarm: the user approved mission ${pending.missionId}. Call mcp__cswarm-mod__dispatch_swarm with mission_hash "${pending.missionHash}" now.`
  } else if (pending?.status === 'STALE_ON_EDIT') {
    hint = `cswarm: proposal ${pending.missionId} is stale after the user's edit. Apply the edit, then call propose_mission again; never dispatch it.`
  } else if (pending?.status === 'PENDING_APPROVAL') {
    hint = `cswarm: proposal ${pending.missionId} awaits /approve. Answer questions; do not dispatch.`
  } else if (isRunActive(state)) {
    hint = `cswarm: swarm ${state.missionId ?? ''} is running; do not propose or dispatch. /swarm-status shows progress.`
  } else {
    hint = 'cswarm: triage with the intent-triage skill. Repo facts: mcp__cswarm-mod__scout_repo. Changes: propose_mission, wait for approval, then dispatch_swarm.'
  }
  return estimateTokens(hint) < ROUTING_HINT_MAX_TOKENS ? hint : hint.slice(0, ROUTING_HINT_MAX_TOKENS * 3)
}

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
      lines.push(task === undefined ? `  - ${id}` : `  - ${id} ${task.title} · ${task.tier} · ~${formatTokens(task.measured_initial_tokens)} start`)
    }
  }
  return lines.join('\n')
}
