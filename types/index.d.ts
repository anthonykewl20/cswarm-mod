/**
 * cswarm-mod's public contract. Self-contained (no import or reference), as the engine requires of
 * a plugin.json "types" contract.
 *
 * Two kinds of type live here:
 * - the run's data models (wave phases, task progress, the whole-run token ledger), which
 *   `shared/schemas.ts` re-exports and validates at runtime, so `.swarm/board.json`, the
 *   supervisor's events and the UI state all share one definition;
 * - the Claude Code UI state the Mod keeps in `$.state` under `{ plugin: 'cswarm-mod', key: 'ui' }`,
 *   produced by the reducer in `shared/ui-state.ts`.
 */

// ---------------------------------------------------------------------------------------------
// Run data models

/** A wave's place on the 4-step stepper (Coding, Verify, Opus Review, Merge & Proofs) plus the silent fix loop. */
export type WavePhase = 'QUEUED' | 'CODING' | 'VERIFYING' | 'REVIEWING' | 'FIXING' | 'MERGING' | 'MERGED' | 'BLOCKED'

export type WorkerTier = 'haiku' | 'sonnet'

export type TaskProgressStatus =
  | 'QUEUED'
  | 'ACTIVE'
  | 'VERIFYING'
  | 'DONE'
  | 'FIXING'
  | 'SOFT_CAPPED'
  | 'HARD_CAPPED'
  | 'NEED_CONTEXT'
  | 'FAILED'
  | 'ABORTED'

/** What the board and the pane know about one task while it runs. */
export type TaskProgressRecord = {
  task_id: string
  /** Human-readable, 5..90 characters: what the person sees the worker doing. */
  title: string
  wave: number
  worker_id: string
  tier: WorkerTier
  depends_on: string[]
  satisfies_outcomes: string[]
  produces_proofs: string[]
  /** Tokens of the worker's first request, as measured (not estimated). */
  measured_initial_tokens: number
  status: TaskProgressStatus
  /** Short present-tense line, e.g. "editing src/export/csv.ts". */
  current_action: string
  current_file?: string
  turn: number
  max_turns: number
  /** Context-window occupancy of the latest request (what the circuit breaker gates on). */
  step_context_tokens: number
  peak_step_context_tokens: number
  /** v0.1.16 Michelin: set by plan-waves when the task's spec_card says one_way (hard to reverse once merged). */
  door_type?: 'one_way'
}

export type LedgerRole = 'scout' | 'orchestrator' | 'worker' | 'fix_worker' | 'reviewer'
export type LedgerTier = 'scout' | 'haiku' | 'sonnet' | 'opus_orchestrator' | 'opus_reviewer'
export type LedgerCapStatus = 'OK' | 'WARN' | 'SOFT_CAPPED' | 'HARD_CAPPED'

/**
 * LIVE_STREAM_ESTIMATE: summed from stream deltas while the agent runs.
 * RECONCILED_MODEL_USAGE: replaced by the SDK result's `modelUsage` over every model key (authoritative).
 * PARTIAL_ON_ABORT: the agent was killed mid-stream; the last streamed totals are kept.
 */
export type LedgerAccountingSource = 'LIVE_STREAM_ESTIMATE' | 'RECONCILED_MODEL_USAGE' | 'PARTIAL_ON_ABORT'

export type LedgerLifecycleStatus = 'ACTIVE' | 'DONE' | 'RETIRED' | 'SOFT_CAPPED' | 'HARD_CAPPED' | 'FAILED' | 'ABORTED'

export type LedgerTokenCounts = {
  fresh_input_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  output_tokens: number
}

/**
 * One agent run's tokens. Append-only across the whole run: never deleted on wave rollover or
 * worker teardown. Token totals include auxiliary models; `auxiliary_by_model` breaks those out.
 */
export type AgentTokenLedgerEntry = {
  agent_run_id: string
  role: LedgerRole
  /** 0 for agents that run before the first wave (scout, the first orchestrator). */
  wave: number
  task_id?: string
  task_title: string
  tier: LedgerTier
  primary_model: string
  turns_completed: number
  max_turns?: number
  peak_step_context_tokens: number
  soft_cap: number
  hard_cap: number
  cap_status: LedgerCapStatus
  fresh_input_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  output_tokens: number
  /** Always fresh_input + cache_read + cache_creation + output. */
  total_tokens: number
  auxiliary_by_model?: Record<string, LedgerTokenCounts>
  accounting_source: LedgerAccountingSource
  lifecycle_status: LedgerLifecycleStatus
  started_at: string
  finished_at?: string
  /** v0.1.17 audit: the supervisor run (board.run_id) that started this agent; per-run token sums filter on it. */
  run_id?: string
}

/** Done/total of each anchor family: outcomes (OC), invariants (INV) and proofs (PR). */
export type AnchorProgress = {
  oc: { done: number; total: number }
  inv: { done: number; total: number }
  pr: { done: number; total: number }
}

// ---------------------------------------------------------------------------------------------
// Zero-token telemetry: one row per worker attempt, plus one `record_kind: 'mission'` row per mission run, in `<repo>/.swarm/telemetry/outcomes.jsonl`

/** One mission run's terminal row (v0.1.16). Cumulative over the mission's runs; readers keep the highest run_seq. */
export type MissionOutcome = {
  record_kind: 'mission'
  mission_id: string
  recorded_at: string
  run_seq: number
  terminal_status: 'DONE' | 'FAILED' | 'BLOCKED' | 'NEEDS_USER' | 'ABORTED'
  failure_code: string | null
  /** plan_waves refusals carrying a PLAN_CHECK_* code. */
  plan_check_rejections: number
  /** Orchestrator tokens of THIS run only (v0.1.17 audit): fresh + cache read + cache write + output. */
  orch_tokens: number
  first_pass_yield: number | null
  rework_tokens: number
  /** v0.1.17 audit: the supervisor run this row closes (board.run_id); absent on older rows. */
  run_id?: string
  /** v0.1.17 audit: this run's worker + fix-worker tokens. */
  worker_tokens?: number
  /** v0.1.17 audit: this run's tokens over every agent on the board (the wake-up "Whole run" total). */
  total_tokens?: number
}

export type TelemetryRole = 'worker' | 'fix_worker'

/** What a task's attempt ended as (the board's task status at the end of that attempt). */
export type TelemetryTaskStatus = 'DONE' | 'NEED_CONTEXT' | 'SOFT_CAPPED' | 'HARD_CAPPED' | 'FAILED' | 'ABORTED'

export type TelemetryReviewVerdict = 'PASS' | 'FAIL' | 'SKIPPED'

export type TelemetryFailureCategory =
  | 'NONE'
  | 'OUTCOME_MISS'
  | 'INVARIANT_BREAK'
  | 'PROOF_FAIL'
  | 'VERIFY_FAIL'
  | 'CONTEXT_CAP'
  | 'NEED_CONTEXT'
  | 'MERGE_CONFLICT'
  | 'ABORTED'
  | 'TRANSPORT_ERROR'

/** What the signed ADMIT receipt predicted before the worker ran. */
export type TelemetryPrediction = {
  measured_initial: number
  dynamic_reserve: number
  max_initial_allowed: number
  /** MUST_SPLIT verdicts this task id got before it was admitted (this supervisor's measurements). */
  splits_before_admit: number
  verdict: 'ADMIT'
  measurement_mode: 'exact_count_tokens' | 'pessimistic_fallback'
}

/** What the attempt actually did, from the circuit breaker, the ledger row and the post-worker gate. */
export type TelemetryActual = {
  peak_context: number
  turns: number
  max_turns: number
  soft_cap_hit: boolean
  hard_cap_hit: boolean
  truncations: number
  blocked_reads: number
  status: TelemetryTaskStatus
  /** The gate's verify exit code; null when no verify ran (Haiku, or a stop before verify). */
  verify_exit: number | null
  duration_ms: number
  fresh_input_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  output_tokens: number
  /** fresh_input + cache_read + cache_creation + output. */
  total_billed_tokens: number
  accounting_source: LedgerAccountingSource
}

export type TelemetryReview = {
  /** The first Opus review that covered this attempt; SKIPPED when none did. */
  opus_verdict: TelemetryReviewVerdict
  /** Silent fix cycles the attempt's wave ran. */
  fix_cycles: number
  failure_category: TelemetryFailureCategory
}

export type TelemetryOutcome = {
  /** `<mission_id>:w<wave>:<task_id>:a<attempt>`: re-flushes of one attempt share it (last wins). */
  record_id: string
  mission_id: string
  wave: number
  task_id: string
  /** 0 for the first run; 1.. for NEED_CONTEXT retries. */
  attempt: number
  role: TelemetryRole
  /** ISO-8601 UTC. */
  ts: string
  skill_version: string
  policy_hash: string
  /** The staging commit the receipt was measured against. */
  git_head: string
  tier: WorkerTier
  model: string
  prediction: TelemetryPrediction
  actual: TelemetryActual
  review: TelemetryReview
  /** The attempt escalated because its contract (not a file) was missing something. */
  escalated_for_missing_spec: boolean
  /** The person aborted the run after this attempt was dispatched. */
  user_aborted_after_dispatch: boolean
  /** Repo-relative POSIX: `.swarm/telemetry/artifacts/<mission_id>/<task_id>`. */
  artifact_dir: string
  // Production-calibration fields (v0.1.11+). Optional: v0.1.10 rows carry none of them.
  /** How the ADMIT receipt counted turn 1. */
  estimate_mode?: TelemetryEstimateMode
  /** The receipt's measured_initial (turn-1 tokens measure-task admitted). */
  admitted_initial_tokens?: number
  /** Bytes of the admitted files and slices (the receipt breakdown, framing excluded). */
  admitted_slice_bytes?: number
  /** Turn-1 context actually seen (fresh_input + cache_read + cache_write); null if aborted before any usage. */
  turn1_actual_tokens?: number | null
  /** Wall-clock ms of the post-worker gate's verify_cmd; null when it did not run (Haiku, reuse, a stop). */
  verify_duration_ms?: number | null
  /** The shape of what a NEED_CONTEXT escalation asked for (never the path itself); null otherwise. */
  need_context_category?: TelemetryNeedContextCategory | null
  /** Deduplicated lowercase extensions of edit_targets (max 8, no file names). */
  file_extensions?: string[]
  /** v0.1.14: the kind a worker's report_blocker named, when it ended the attempt. */
  blocker_kind?: 'missing_slice' | 'broken_toolchain' | 'missing_env_or_cred' | 'contradictory_spec' | 'out_of_scope'
  // v0.1.16 first-pass-yield ratchet. Optional: older rows carry none of them.
  /** DONE with no gatefix, no fix cycle and review PASS on cycle 1. */
  first_pass_yield?: boolean
  /** Billed tokens of gatefix and fix-worker attempts for the task. */
  rework_tokens?: number
  /** rework_tokens / total billed tokens of the task, 0..1. */
  rework_ratio?: number
  /** Where the fault entered: NONE when no fault was recorded. */
  fault_attribution?: 'NONE' | 'PLAN_OMISSION' | 'MODEL_DRIFT' | 'LINT_CAUGHT_IN_LOOP'
}

export type TelemetryEstimateMode = 'count_tokens' | 'pessimistic_fallback'
export type TelemetryNeedContextCategory = 'alias_or_config' | 'barrel_or_reexport' | 'test_fixture' | 'relative_import' | 'other'

// ---------------------------------------------------------------------------------------------
// Skill eval suites: `skills/*/evals/evals.json`, in the format Claude Code's local `skill-creator`
// reads (each `assertions` entry becomes one text grader), plus deterministic `machine_checks`.

export type EvalMachineCheckType =
  | 'tool_called'
  | 'tool_not_called'
  | 'script_invoked'
  | 'verdict'
  | 'field_equals'
  | 'field_at_most'
  | 'field_at_least'
  | 'order'
  | 'error_code'
  | 'output_contains'
  | 'output_not_contains'
  | 'count_at_most'
  | 'count_equals'

/** A structured check a harness can evaluate without a model. */
export type EvalMachineCheck = {
  id: string
  type: EvalMachineCheckType
  target: string
  expected: string | number | boolean | (string | number)[]
}

export type EvalCase = {
  /** 1..N in file order. */
  id: number
  /** Unique kebab-ish label; skill-creator slugs it into the case name. */
  name: string
  prompt: string
  expected_output: string
  /** Paths relative to the skill root. */
  files: string[]
  /** Concrete, objectively checkable statements about the run; one grader each. */
  assertions: string[]
  machine_checks: EvalMachineCheck[]
}

export type EvalSuite = {
  skill_name: string
  metadata: { skill_version: string; baseline_score: number; target_score: number }
  evals: EvalCase[]
}

// ---------------------------------------------------------------------------------------------
// Event log (schema `cswarm-event/2`, validated by `shared/events.ts`)

/** The event kinds this version knows; a reader keeps any other well-formed kind as an unknown kind. */
export type CswarmEventKind =
  | 'PROGRESS'
  | 'WAVE_ROLLOVER'
  | 'AGENT_USAGE'
  | 'BLOCKED'
  | 'NEEDS_USER'
  | 'DONE'
  | 'ACTIVITY_INTENT'
  | 'ACTIVITY_DONE'
  | 'ACTIVITY_FAILED'
  | 'PAUSED_UNTIL'
  | 'GATE_RESULT'
  | 'DECISION'

/**
 * One event of the append-only log. Writers stamp `v`; readers keep every field they do not know
 * (top level and inside `data`) unchanged, and older versions are upgraded on read.
 */
export type CswarmEvent = {
  /** Position in the log, monotonic per run; 0 for a v1 event upgraded without one. */
  seq: number
  /** ISO-8601 time the event was written. */
  at: string
  run_id: string
  kind: string
  /** Idempotency key, e.g. `task:T-12:attempt:2:merge`. */
  key: string
  /** The kind's payload (see EVENT_KINDS in shared/events.ts). */
  data: Record<string, unknown>
  v: 2
  [field: string]: unknown
}

// ---------------------------------------------------------------------------------------------
// UI state

export type SwarmPhase =
  | 'IDLE'
  | 'SCOUTING'
  | 'MISSION_PROPOSED'
  | 'STARTING'
  | 'RUNNING'
  | 'REVIEWING'
  | 'WAVE_ROLLOVER'
  | 'BLOCKED'
  | 'NEEDS_USER'
  | 'ABORTING'
  | 'ABORTED'
  | 'DONE'
  | 'ORPHAN_RECOVERY'

/** HIDDEN: no pane; OPEN: placed; UNPLACED_FALLBACK: `$.ui.open` answered `isPlaced: false`. */
export type SwarmPaneMode = 'HIDDEN' | 'OPEN' | 'UNPLACED_FALLBACK'

export type SwarmTab = 'PROGRESS' | 'TOKENS'

/** Model family a context gauge is judged by: scout and haiku are `haiku`, both Opus roles `opus`. */
export type SwarmTier = 'haiku' | 'sonnet' | 'opus'

export type SwarmContextZone = 'HEALTHY' | 'WARN' | 'WRAP_UP' | 'CAPPED'

/** Semantic Claude Code theme keys only, so the view follows light, dark and high-contrast themes. */
export type SwarmZoneColor = 'success' | 'warning' | 'error'

export type SwarmContextGauge = {
  tier: SwarmTier
  /** Single-request context-window occupancy (not cumulative billing). */
  stepContextTokens: number
  softCap: number
  hardCap: number
  zone: SwarmContextZone
  color: SwarmZoneColor
}

/**
 * PENDING_APPROVAL: proposed, waiting for the person.
 * APPROVED: `/approve`, an unambiguous reply on a later turn, or a `/swarm` fast track allowed it.
 * STALE_ON_EDIT: the person sent anything else after the proposal; it must be re-proposed.
 */
export type SwarmApprovalStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'STALE_ON_EDIT'

export type SwarmPendingApproval = {
  missionId: string
  anchorHash: string
  /** sha256 of the canonical MissionPacket: what dispatch_swarm must name. */
  missionHash: string
  /** HEAD when it was proposed; a launch re-checks it (BASE_COMMIT_DRIFT). */
  baseCommit: string
  status: SwarmApprovalStatus
  /** The user-turn sequence number the proposal was made in: approval must come from a later one. */
  proposedTurn: number
  approvedVia: 'command' | 'reply' | 'fast_track' | null
}

/** What the last BLOCKED event (or the crash failsafe) said about the stop. */
export type SwarmBlocker = {
  code: string
  reason: string
  taskId: string | null
  logPath: string | null
  partialDiffPath: string | null
  boardStatus: string | null
}

export type SwarmWaveView = {
  waveNumber: number
  phase: WavePhase
  taskIds: string[]
  reviewCycles: number
  reviewVerdict: 'PASS' | 'FAIL' | null
  verifyPassed: boolean | null
  /** v0.1.16: the furthest stepper step the wave reached (0 Plan .. 4 Merge, 5 merged), for BLOCKED's ✗. */
  reachedStep?: number
  /**
   * v0.1.16: set once a worker on this CODING wave showed `verifying`, so the wave keeps reading
   * VERIFYING after the worker card retires; cleared when the wave's own phase leaves CODING.
   */
  verifyLatched?: boolean
}

/** A card in the pane: the orchestrator, the reviewer, or a worker with its task. */
export type SwarmActiveAgent = {
  agentRunId: string
  role: LedgerRole
  tier: LedgerTier
  taskId: string | null
  title: string
  currentAction: string | null
  currentFile: string | null
  turn: number
  maxTurns: number | null
  gauge: SwarmContextGauge
}

export type SwarmUiState = {
  phase: SwarmPhase
  missionId: string | null
  stagingBranch: string | null
  isInteractive: boolean
  paneMode: SwarmPaneMode
  activeTab: SwarmTab
  /** Waves whose task checklist is open. MERGED waves collapse on their own when the run has more than 6 tasks. */
  expandedWaves: number[]
  /** Two-press safety latch for the pane's Abort button (the /swarm-abort command skips it). */
  confirmingAbort: boolean
  /** When the latch was armed (`$.clock.now()`); it disarms 4 s later unless confirmed. */
  abortArmedAtMs: number | null
  pendingApproval: SwarmPendingApproval | null
  overallProgress: { completedTasks: number; totalTasks: number; percent: number }
  /** 0 before the first wave. */
  currentWave: number
  totalWaves: number
  waves: SwarmWaveView[]
  activeAgents: SwarmActiveAgent[]
  /** Task records keyed by wave number (as a string, for JSON). */
  tasksByWave: Record<string, TaskProgressRecord[]>
  /** Append-only for the whole run. */
  agentLedger: AgentTokenLedgerEntry[]
  /** Steps the supervisor did deterministically, spending no model tokens. */
  deterministicSteps: number
  anchorProgress: AnchorProgress
  reviewCycle: { current: number; max: number }
  /** Why the run is BLOCKED / NEEDS_USER, or null. */
  attention: string | null
  /** The structured stop behind a BLOCKED phase, or null. */
  blocker: SwarmBlocker | null
  /** The phase a scout interrupted (scouting during a run never moves the run's phase). */
  phaseBeforeScout: SwarmPhase | null
  /** v0.1.16: a Main Chat scout_repo is running; the phase never changes for it. */
  scouting: boolean
  /** v0.1.16: the staged plan the pane previews while it awaits /approve (null otherwise). */
  planPreview: SwarmPlanPreview | null
}

/** The session the Mod runs in, saved at `session.start`. */
export type SwarmSessionInfo = {
  cwd: string
  surface: 'terminal' | 'desktop' | 'vscode' | 'mobile' | null
  isInteractive: boolean
}

/**
 * Mechanical bookkeeping the hooks share across events (never drawn): the user-turn counter the
 * approval gate compares against, an armed `/swarm` fast track, and the wake-up nonce that tells
 * the Mod's own Main Chat wake-up apart from text the person typed.
 */
export type SwarmControl = {
  /** Prompts the person sent, plus the goal a `/swarm` submits for them (slash commands and wake-ups excluded). */
  userTurn: number
  /** The user turn a `/swarm <goal>` opened, while its fast track is still unused. */
  fastTrackTurn: number | null
  /** Set just before the Mod wakes Main Chat; consumed by the prompt.submit hook. */
  wakeNonce: string | null
  /** True once the supervisor sent DONE, BLOCKED or NEEDS_USER (Main Chat was woken for it). */
  terminalSeen: boolean
  /** The mission the live supervisor runs, or null when none is held by this load. */
  runningMissionId: string | null
}

/**
 * v0.1.16 `/swarm-mode` (`auto` at every session start): `auto` keeps Main Chat's native tools
 * while no swarm runs and blocks mutating ones while one does; `strict` (alias `locked`) blocks
 * host reads, edits, shell and subagents even while idle; `off` (aliases `unlocked`, `direct`)
 * keeps native tools and never escalates to a swarm unless the person runs `/swarm <goal>`.
 */
export type SwarmGovernance = { mode: 'auto' | 'strict' | 'off' }

/** v0.1.16: the plan propose_mission staged, as the pane's Plan Preview shows it (0 tokens). */
export type SwarmPlanPreview = {
  missionId: string
  goal: string
  files: string[]
  checks: string[]
  guards: string[]
  verify: string[]
  verificationDisabled: boolean
  /** FIX-LIVE-3b: the plan allows breaking test edits (allow_breaking_test_edits), so the base-test replay is off. */
  breakingTestEdits?: boolean
  /** v0.1.16 preflight: what Main Chat probed (env_verified) and the worktree .env note, if any. */
  env?: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'cswarm-mod': {
      ui: Shaped<SwarmUiState>
      session: Shaped<SwarmSessionInfo>
      control: Shaped<SwarmControl>
      governance: Shaped<SwarmGovernance>
    }
  }
}
