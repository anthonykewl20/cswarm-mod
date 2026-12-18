// The $0 numeric calibrator: reads `.swarm/telemetry/outcomes.jsonl`, groups attempts by
// (skill_version, policy_hash, tier), computes deterministic metrics and turns them into
// schema-validated PROPOSALS. It never writes budget-policy.json or any SKILL.md: every candidate
// policy is validated with validateBudgetPolicy and shown as a unified JSON diff for a person to apply.
//
//   analyze-telemetry --repo <path> [--telemetry <jsonl-path>] [--policy <policy-path>]
//                     [--min-samples 5] [--format json|markdown|both] [--out <dir-or-file>] [--strict]
//
// Exit 0: a report (also when there is no telemetry yet). Exit 1: --strict and a malformed line, or
// an unreadable input. Exit 2: bad flags.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { reserveTurnsOf, validateBudgetPolicy } from '../shared/schemas'
import type { BudgetPolicy, MissionOutcome, TelemetryEstimateMode, TelemetryOutcome, WorkerTier } from '../shared/schemas'
import { CswarmError, PLUGIN_ROOT, POLICY_PATH, errorJson, isEntryPoint, messageOf, sha256Hex, writeFileAtomic } from './support'
import { outcomesPath, readTelemetryOutcomes } from './telemetry'

export const ANALYZE_USAGE =
  'usage: analyze-telemetry --repo <path> [--telemetry <jsonl-path>] [--policy <policy-path>] [--min-samples 5] [--format json|markdown|both] [--out <dir-or-file>] [--strict]'

export const DEFAULT_MIN_SAMPLES = 5
/** Haiku's context must never approach this: a single row over it is a safety cliff. */
export const HAIKU_CLIFF_TOKENS = 95_000
export const HAIKU_SAFE_SOFT_CAP = 75_000
export const BREACH_RATE_LIMIT = 0.05
export const BREACH_EXTRA_READ_STEP = 4_000
export const NEED_CONTEXT_RATE_LIMIT = 0.1
export const NEED_CONTEXT_EXTRA_READ_STEP = 2_000
export const HEADROOM_WASTE_LIMIT = 45_000
export const OVER_SPLIT_AVG = 2
export const TURN_OUTPUT_STEP = 1_024
export const HAIKU_REVIEW_FAIL_LIMIT = 0.15
export const MISSING_SPEC_RATE_LIMIT = 0.1
/** p50 turn-1 inflation above this (with no cap breach) means the fallback over-reserves. */
export const FALLBACK_OVERCONSERVATIVE_RATIO = 1.45
/** Any ratio under this means real turn 1 was bigger than the fallback admitted. */
export const FALLBACK_UNDERESTIMATING_RATIO = 0.9
/** measure-task's offline fallback: tokens = ceil(bytes / 2). */
export const FALLBACK_BYTES_PER_TOKEN = 2

export type AnalyzeFormat = 'json' | 'markdown' | 'both'

export type AnalyzeOptions = {
  repo: string
  telemetryPath?: string
  policyPath?: string
  minSamples?: number
  format?: AnalyzeFormat
  out?: string
  strict?: boolean
}

export type TriggerId = 'SAFETY_CLIFF' | 'CAP_BREACH_RATE' | 'NEED_CONTEXT_RATE' | 'HEADROOM_WASTE' | 'HAIKU_REVIEW_FAIL_RATE' | 'MISSING_SPEC_RATE'

export type GroupMetrics = {
  skill_version: string
  policy_hash: string
  tier: WorkerTier
  n: number
  sample_confidence: 'OK' | 'INSUFFICIENT_SAMPLES'
  p50_peak_context: number
  p95_peak_context: number
  p50_headroom_waste: number
  mean_headroom_waste: number
  avg_splits: number
  soft_cap_breach_rate: number
  hard_cap_breach_rate: number
  need_context_rate: number
  /** Haiku groups only (null for Sonnet). */
  haiku_review_fail_rate: number | null
  haiku_over_95k_count: number
  missing_spec_escalation_rate: number
  abort_rate: number
  cache_hit_ratio: number
  triggers: TriggerId[]
  /** Statistical triggers that would fire but were held back by too few samples. */
  suppressed_triggers: TriggerId[]
}

export type PolicyPatchOp = { op: 'replace'; path: string; from: number; value: number }

export type Proposal = {
  id: string
  trigger: TriggerId
  tier: WorkerTier
  /** What a person would change: the budget policy, or a skill's routing text. */
  target: 'skills/task-budgeting/config/budget-policy.json' | 'skills/task-budgeting/SKILL.md' | 'skills/intent-triage/SKILL.md'
  groups: string[]
  /** The group was measured under the policy file analyzed now. */
  applies_to_current_policy: boolean
  rationale: string
  recommendations: string[]
  patch: PolicyPatchOp[]
  /** validateBudgetPolicy on the patched policy (always true for an emitted policy patch). */
  candidate_policy_valid: boolean | null
  unified_diff: string
}

/** Turn-1 estimator accuracy for one (estimate_mode, primary extension) group. */
export type EstimatorGroup = {
  estimate_mode: TelemetryEstimateMode
  /** The first edit-target extension, or `(none)` (read-only tasks). */
  primary_extension: string
  n: number
  sample_confidence: 'OK' | 'INSUFFICIENT_SAMPLES'
  /** inflation_ratio = admitted_initial_tokens / turn1_actual_tokens. */
  p50_inflation_ratio: number
  p95_inflation_ratio: number
  min_inflation_ratio: number
  max_inflation_ratio: number
  cap_breaches: number
  triggers: EstimatorTriggerId[]
  suppressed_triggers: EstimatorTriggerId[]
  /**
   * FALLBACK_OVERCONSERVATIVE only: the bytes-per-token divisor that would have admitted these
   * samples at the smallest observed ratio with a 10% margin (the fallback divides by 2 today).
   */
  safe_bytes_per_token?: number
}

export type EstimatorTriggerId = 'FALLBACK_OVERCONSERVATIVE' | 'FALLBACK_UNDERESTIMATING'

export type EstimatorFinding = { trigger: EstimatorTriggerId; group: string; message: string }

export type EstimatorReport = {
  /** Rows with admitted_initial_tokens and turn1_actual_tokens > 0. */
  ratio_samples: number
  /** Rows without the v0.1.11 fields (v0.1.10 telemetry), skipped for ratios. */
  legacy_rows: number
  groups: EstimatorGroup[]
  findings: EstimatorFinding[]
}

/** v0.1.16: the mission-level rows (latest run of each mission): outcome counts, plan-check refusals, tokens and FPY. */
export type MissionSummary = {
  total: number
  by_status: Record<string, number>
  by_failure_code: Record<string, number>
  plan_check_rejections: number
  orch_tokens: number
  rework_tokens: number
  /** Mean first_pass_yield over the missions that ran a task; null when none did. */
  first_pass_yield: number | null
}

export function summarizeMissions(missions: readonly MissionOutcome[]): MissionSummary {
  const by_status: Record<string, number> = {}
  const by_failure_code: Record<string, number> = {}
  const yields: number[] = []
  let plan_check_rejections = 0
  let orch_tokens = 0
  let rework_tokens = 0
  for (const mission of missions) {
    by_status[mission.terminal_status] = (by_status[mission.terminal_status] ?? 0) + 1
    if (mission.failure_code !== null) by_failure_code[mission.failure_code] = (by_failure_code[mission.failure_code] ?? 0) + 1
    plan_check_rejections += mission.plan_check_rejections
    orch_tokens += mission.orch_tokens
    rework_tokens += mission.rework_tokens
    if (mission.first_pass_yield !== null) yields.push(mission.first_pass_yield)
  }
  return { total: missions.length, by_status, by_failure_code, plan_check_rejections, orch_tokens, rework_tokens, first_pass_yield: yields.length === 0 ? null : round(yields.reduce((a, b) => a + b, 0) / yields.length) }
}

export type AnalyzeReport = {
  total_records: number
  malformed_lines: number
  groups: GroupMetrics[]
  proposals: Proposal[]
  estimator?: EstimatorReport
  raw_lines?: number
  duplicates_dropped?: number
  /** v0.1.16: mission lines (one per run) in the file: unique + re-flushes + mission rows + malformed = raw_lines. */
  mission_rows?: number
  missions?: MissionSummary
  warnings?: string[]
  min_samples?: number
  policy_hash?: string
  telemetry_path?: string
}

// ---------------------------------------------------------------------------------------------
// Metrics

/** Nearest-rank percentile of `values` (deterministic, no interpolation); 0 for none. */
export function nearestRank(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length))
  return sorted[Math.min(rank, sorted.length) - 1] as number
}

const round = (value: number, digits = 4): number => {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

const rate = (rows: readonly TelemetryOutcome[], test: (row: TelemetryOutcome) => boolean): number => (rows.length === 0 ? 0 : round(rows.filter(test).length / rows.length))

export function groupKey(row: Pick<TelemetryOutcome, 'skill_version' | 'policy_hash' | 'tier'>): string {
  return `${row.skill_version}|${row.policy_hash}|${row.tier}`
}

export function isNeedContext(row: TelemetryOutcome): boolean {
  return row.actual.status === 'NEED_CONTEXT' || row.review.failure_category === 'NEED_CONTEXT'
}

export function isHaikuCliff(row: TelemetryOutcome): boolean {
  return row.tier === 'haiku' && (row.actual.peak_context > HAIKU_CLIFF_TOKENS || row.actual.hard_cap_hit)
}

export function computeGroup(rows: readonly TelemetryOutcome[], softCap: number, minSamples: number): GroupMetrics {
  const first = rows[0] as TelemetryOutcome
  const peaks = rows.map(row => row.actual.peak_context)
  const waste = rows.map(row => Math.max(0, softCap - row.actual.peak_context))
  const inputs = rows.reduce((sum, row) => sum + row.actual.fresh_input_tokens + row.actual.cache_read_input_tokens + row.actual.cache_creation_input_tokens, 0)
  const cacheRead = rows.reduce((sum, row) => sum + row.actual.cache_read_input_tokens, 0)
  const metrics: GroupMetrics = {
    skill_version: first.skill_version,
    policy_hash: first.policy_hash,
    tier: first.tier,
    n: rows.length,
    sample_confidence: rows.length >= minSamples ? 'OK' : 'INSUFFICIENT_SAMPLES',
    p50_peak_context: nearestRank(peaks, 50),
    p95_peak_context: nearestRank(peaks, 95),
    p50_headroom_waste: nearestRank(waste, 50),
    mean_headroom_waste: round(waste.reduce((a, b) => a + b, 0) / rows.length, 2),
    avg_splits: round(rows.reduce((sum, row) => sum + row.prediction.splits_before_admit, 0) / rows.length),
    soft_cap_breach_rate: rate(rows, row => row.actual.soft_cap_hit),
    hard_cap_breach_rate: rate(rows, row => row.actual.hard_cap_hit),
    need_context_rate: rate(rows, isNeedContext),
    haiku_review_fail_rate: first.tier === 'haiku' ? rate(rows, row => row.review.opus_verdict === 'FAIL') : null,
    haiku_over_95k_count: rows.filter(isHaikuCliff).length,
    missing_spec_escalation_rate: rate(rows, row => row.escalated_for_missing_spec),
    abort_rate: rate(rows, row => row.user_aborted_after_dispatch),
    cache_hit_ratio: inputs === 0 ? 0 : round(cacheRead / inputs),
    triggers: [],
    suppressed_triggers: [],
  }
  const statistical: [TriggerId, boolean][] = [
    ['CAP_BREACH_RATE', metrics.soft_cap_breach_rate > BREACH_RATE_LIMIT || metrics.hard_cap_breach_rate > BREACH_RATE_LIMIT],
    ['NEED_CONTEXT_RATE', metrics.need_context_rate > NEED_CONTEXT_RATE_LIMIT],
    ['HEADROOM_WASTE', metrics.p50_headroom_waste > HEADROOM_WASTE_LIMIT && metrics.avg_splits >= OVER_SPLIT_AVG && metrics.soft_cap_breach_rate === 0],
    ['HAIKU_REVIEW_FAIL_RATE', metrics.tier === 'haiku' && (metrics.haiku_review_fail_rate ?? 0) > HAIKU_REVIEW_FAIL_LIMIT],
    ['MISSING_SPEC_RATE', metrics.missing_spec_escalation_rate > MISSING_SPEC_RATE_LIMIT],
  ]
  // The safety cliff ignores --min-samples: one Haiku row near its window is enough.
  if (metrics.haiku_over_95k_count >= 1) metrics.triggers.push('SAFETY_CLIFF')
  for (const [id, fired] of statistical) {
    if (!fired) continue
    if (metrics.sample_confidence === 'OK') metrics.triggers.push(id)
    else metrics.suppressed_triggers.push(id)
  }
  return metrics
}

// ---------------------------------------------------------------------------------------------
// Proposals

type TierKnobs = BudgetPolicy['haiku']

/**
 * The tier with knobs changed and dynamicReserve / maxInitial recomputed. v0.2 (#34): the reserve
 * budgets its own turn count (reserveTurnsOf), not maxTurns (a high backstop); `reserveTurns` changes it.
 */
function retune(t: TierKnobs, change: Partial<Pick<TierKnobs, 'softCap' | 'maxTurnOutput' | 'extraReadBudget'>> & { reserveTurns?: number }): TierKnobs {
  const { reserveTurns = reserveTurnsOf(t), ...knobs } = change
  const next = { ...t, ...knobs }
  next.dynamicReserve = reserveTurns * (next.maxTurnOutput + next.maxToolResultPerTurn) + next.extraReadBudget
  next.maxInitial = next.softCap - next.dynamicReserve
  return next
}

const KNOBS = ['softCap', 'maxTurns', 'maxTurnOutput', 'extraReadBudget', 'dynamicReserve', 'maxInitial'] as const

function patchOf(tier: WorkerTier, before: TierKnobs, after: TierKnobs): PolicyPatchOp[] {
  return KNOBS.filter(key => before[key] !== after[key]).map(key => ({ op: 'replace' as const, path: `/${tier}/${key}`, from: before[key], value: after[key] }))
}

/** A unified diff of two texts whose lines correspond one to one (a value-only JSON change). */
export function unifiedLineDiff(before: string, after: string, label: string, context = 3): string {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length !== b.length) throw new CswarmError('INTERNAL_ERROR', 'a policy patch must change values only')
  const changed = a.map((line, i) => line !== b[i]).flatMap((diff, i) => (diff ? [i] : []))
  if (changed.length === 0) return ''
  const hunks: [number, number][] = []
  for (const i of changed) {
    const start = Math.max(0, i - context)
    const end = Math.min(a.length - 1, i + context)
    const last = hunks[hunks.length - 1]
    if (last !== undefined && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else hunks.push([start, end])
  }
  const out = [`--- a/${label}`, `+++ b/${label}`]
  for (const [start, end] of hunks) {
    const size = end - start + 1
    out.push(`@@ -${start + 1},${size} +${start + 1},${size} @@`)
    for (let i = start; i <= end; i++) {
      if (a[i] === b[i]) out.push(` ${a[i]}`)
      else out.push(`-${a[i]}`, `+${b[i]}`)
    }
  }
  return `${out.join('\n')}\n`
}

const POLICY_LABEL = 'skills/task-budgeting/config/budget-policy.json'

function policyProposal(
  policy: BudgetPolicy,
  tier: WorkerTier,
  trigger: TriggerId,
  after: TierKnobs,
  rationale: string,
  recommendations: string[],
  group: GroupMetrics,
  currentHash: string,
): Proposal | undefined {
  const candidate = structuredClone(policy) as BudgetPolicy
  candidate[tier] = after
  const check = validateBudgetPolicy(candidate)
  if (!check.ok) return undefined
  const patch = patchOf(tier, policy[tier], after)
  if (patch.length === 0) return undefined
  return {
    id: `${trigger}:${tier}:${patch.map(op => `${op.path}=${op.value}`).join(',')}`,
    trigger,
    tier,
    target: POLICY_LABEL,
    groups: [groupKey(group)],
    applies_to_current_policy: group.policy_hash === currentHash,
    rationale,
    recommendations,
    patch,
    candidate_policy_valid: true,
    unified_diff: unifiedLineDiff(`${JSON.stringify(policy, null, 2)}\n`, `${JSON.stringify(candidate, null, 2)}\n`, POLICY_LABEL),
  }
}

function adviceProposal(trigger: TriggerId, tier: WorkerTier, target: Proposal['target'], rationale: string, recommendations: string[], group: GroupMetrics, currentHash: string): Proposal {
  return {
    id: `${trigger}:${tier}:${target}`,
    trigger,
    tier,
    target,
    groups: [groupKey(group)],
    applies_to_current_policy: group.policy_hash === currentHash,
    rationale,
    recommendations,
    patch: [],
    candidate_policy_valid: null,
    unified_diff: '',
  }
}

export function proposalsFor(group: GroupMetrics, policy: BudgetPolicy, currentHash: string): Proposal[] {
  const tier = group.tier
  const t = policy[tier]
  const out: (Proposal | undefined)[] = []
  for (const trigger of group.triggers) {
    if (trigger === 'SAFETY_CLIFF') {
      const softCap = t.softCap > HAIKU_SAFE_SOFT_CAP ? HAIKU_SAFE_SOFT_CAP : t.softCap - 5_000
      out.push(
        policyProposal(
          policy,
          tier,
          trigger,
          retune(t, { softCap }),
          `${group.haiku_over_95k_count} Haiku attempt(s) peaked over ${HAIKU_CLIFF_TOKENS.toLocaleString('en-US')} tokens or hit the hard cap (p95 ${group.p95_peak_context}). Haiku's window must never approach 95k/100k.`,
          [`Lower haiku.softCap to ${softCap} and recompute haiku.maxInitial = softCap - dynamicReserve.`],
          group,
          currentHash,
        ),
      )
    } else if (trigger === 'CAP_BREACH_RATE') {
      out.push(
        policyProposal(
          policy,
          tier,
          trigger,
          retune(t, { extraReadBudget: t.extraReadBudget + BREACH_EXTRA_READ_STEP }),
          `Soft-cap breach rate ${group.soft_cap_breach_rate}, hard-cap breach rate ${group.hard_cap_breach_rate} (limit ${BREACH_RATE_LIMIT}) over ${group.n} attempts: turn-1 admission leaves too little headroom.`,
          [`Reserve ${BREACH_EXTRA_READ_STEP} more tokens (extraReadBudget), lowering ${tier}.maxInitial by the same step.`],
          group,
          currentHash,
        ),
      )
    } else if (trigger === 'NEED_CONTEXT_RATE') {
      out.push(
        policyProposal(
          policy,
          tier,
          trigger,
          retune(t, { extraReadBudget: t.extraReadBudget + NEED_CONTEXT_EXTRA_READ_STEP }),
          `NEED_CONTEXT rate ${group.need_context_rate} (limit ${NEED_CONTEXT_RATE_LIMIT}) over ${group.n} attempts: workers keep asking for files turn 1 did not hold.`,
          [
            `Raise ${tier}.extraReadBudget by ${NEED_CONTEXT_EXTRA_READ_STEP} (dynamicReserve and maxInitial recomputed).`,
            'task-budgeting: auto-include each 1-hop unlisted_imports entry of an edit target as a bounded read_only_refs slice in turn 1.',
          ],
          group,
          currentHash,
        ),
      )
    } else if (trigger === 'HEADROOM_WASTE') {
      const turns = reserveTurnsOf(t)
      const after = turns > 1 ? retune(t, { reserveTurns: turns - 1 }) : retune(t, { maxTurnOutput: Math.max(1, t.maxTurnOutput - TURN_OUTPUT_STEP) })
      out.push(
        policyProposal(
          policy,
          tier,
          trigger,
          after,
          `p50 headroom waste ${group.p50_headroom_waste} (limit ${HEADROOM_WASTE_LIMIT}) with ${group.avg_splits} MUST_SPLITs per admit and no soft-cap breach: the reserve is larger than workers use, and tasks are split for nothing.`,
          [turns > 1 ? `Trim ${tier}.dynamicReserve by one turn (${turns} to ${turns - 1}), raising maxInitial by the freed reserve.` : `Trim ${tier}.maxTurnOutput by ${TURN_OUTPUT_STEP}, raising maxInitial by the freed reserve.`],
          group,
          currentHash,
        ),
      )
    } else if (trigger === 'HAIKU_REVIEW_FAIL_RATE') {
      out.push(
        adviceProposal(
          trigger,
          tier,
          'skills/task-budgeting/SKILL.md',
          `Haiku review failure rate ${group.haiku_review_fail_rate} (limit ${HAIKU_REVIEW_FAIL_LIMIT}) over ${group.n} attempts: Haiku gets tasks beyond grunt work.`,
          [
            'Tighten Haiku routing eligibility in task-budgeting to pure log / grep / config-audit tasks.',
            'Route multi-hop code analysis (call chains, cross-file reasoning) to Sonnet.',
          ],
          group,
          currentHash,
        ),
      )
    } else if (trigger === 'MISSING_SPEC_RATE') {
      out.push(
        adviceProposal(
          trigger,
          tier,
          'skills/intent-triage/SKILL.md',
          `Missing-spec escalation rate ${group.missing_spec_escalation_rate} (limit ${MISSING_SPEC_RATE_LIMIT}) over ${group.n} attempts: missions reach workers with outcomes still open.`,
          [
            'intent-triage: in UNDERSPECIFIED_CHANGE, narrow the edge-case / failure-mode outcome axis before proposing.',
            'intent-triage: require every PR-* proof to name its exact command and expected result before propose_mission.',
          ],
          group,
          currentHash,
        ),
      )
    }
  }
  return out.filter((item): item is Proposal => item !== undefined)
}

// ---------------------------------------------------------------------------------------------
// Turn-1 estimator accuracy

/** The admitted / actual turn-1 ratio of a row, or undefined for a legacy row or an empty turn 1. */
export function inflationRatioOf(row: TelemetryOutcome): number | undefined {
  const admitted = row.admitted_initial_tokens
  const actual = row.turn1_actual_tokens
  if (admitted === undefined || actual === undefined || actual === null || actual <= 0) return undefined
  return admitted / actual
}

export function computeEstimator(rows: readonly TelemetryOutcome[], minSamples: number): EstimatorReport {
  const byGroup = new Map<string, { mode: TelemetryEstimateMode; ext: string; ratios: number[]; breaches: number }>()
  let samples = 0
  let legacy = 0
  for (const row of rows) {
    if (row.admitted_initial_tokens === undefined || row.turn1_actual_tokens === undefined) legacy++
    const ratio = inflationRatioOf(row)
    if (ratio === undefined) continue
    samples++
    const mode: TelemetryEstimateMode = row.estimate_mode ?? (row.prediction.measurement_mode === 'exact_count_tokens' ? 'count_tokens' : 'pessimistic_fallback')
    const ext = row.file_extensions?.[0] ?? '(none)'
    const key = `${mode}|${ext}`
    const entry = byGroup.get(key) ?? { mode, ext, ratios: [], breaches: 0 }
    entry.ratios.push(ratio)
    if (row.actual.soft_cap_hit || row.actual.hard_cap_hit) entry.breaches++
    byGroup.set(key, entry)
  }
  const groups: EstimatorGroup[] = []
  const findings: EstimatorFinding[] = []
  for (const key of [...byGroup.keys()].sort()) {
    const { mode, ext, ratios, breaches } = byGroup.get(key) as { mode: TelemetryEstimateMode; ext: string; ratios: number[]; breaches: number }
    const sorted = [...ratios].sort((a, b) => a - b)
    const group: EstimatorGroup = {
      estimate_mode: mode,
      primary_extension: ext,
      n: ratios.length,
      sample_confidence: ratios.length >= minSamples ? 'OK' : 'INSUFFICIENT_SAMPLES',
      p50_inflation_ratio: round(nearestRank(ratios, 50)),
      p95_inflation_ratio: round(nearestRank(ratios, 95)),
      min_inflation_ratio: round(sorted[0] as number),
      max_inflation_ratio: round(sorted[sorted.length - 1] as number),
      cap_breaches: breaches,
      triggers: [],
      suppressed_triggers: [],
    }
    if (mode === 'pessimistic_fallback') {
      if (group.p50_inflation_ratio > FALLBACK_OVERCONSERVATIVE_RATIO && breaches === 0) {
        if (group.sample_confidence === 'OK') {
          // A divisor this large would still have admitted the tightest sample with 10% to spare.
          const safe = Math.max(FALLBACK_BYTES_PER_TOKEN, Math.floor(((FALLBACK_BYTES_PER_TOKEN * group.min_inflation_ratio) / 1.1) * 20) / 20)
          group.safe_bytes_per_token = round(safe, 2)
          group.triggers.push('FALLBACK_OVERCONSERVATIVE')
          findings.push({
            trigger: 'FALLBACK_OVERCONSERVATIVE',
            group: key,
            message: `pessimistic_fallback admitted p50 ${group.p50_inflation_ratio}x the real turn-1 tokens (${ext}, n ${group.n}, 0 cap breaches): a bytes/${group.safe_bytes_per_token} divisor (today bytes/${FALLBACK_BYTES_PER_TOKEN}) would still cover the tightest sample with a 10% margin.`,
          })
        } else {
          group.suppressed_triggers.push('FALLBACK_OVERCONSERVATIVE')
        }
      }
      // Safety: one under-estimate is enough, whatever --min-samples says.
      if (group.min_inflation_ratio < FALLBACK_UNDERESTIMATING_RATIO) {
        group.triggers.push('FALLBACK_UNDERESTIMATING')
        findings.push({
          trigger: 'FALLBACK_UNDERESTIMATING',
          group: key,
          message: `real turn-1 tokens exceeded the pessimistic_fallback estimate (${ext}, min ratio ${group.min_inflation_ratio} < ${FALLBACK_UNDERESTIMATING_RATIO}): the fallback is not pessimistic for these files; measure with count_tokens or narrow the slices.`,
        })
      }
    }
    groups.push(group)
  }
  return { ratio_samples: samples, legacy_rows: legacy, groups, findings }
}

// ---------------------------------------------------------------------------------------------
// Analysis

export function loadPolicyFile(path: string): { policy: BudgetPolicy; hash: string } {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new CswarmError('INVALID_POLICY', `cannot read ${path}: ${messageOf(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new CswarmError('INVALID_POLICY', `${path} is not valid JSON: ${messageOf(error)}`)
  }
  const check = validateBudgetPolicy(parsed)
  if (!check.ok) throw new CswarmError('INVALID_POLICY', `${path} fails validation`, check.errors)
  return { policy: check.value, hash: sha256Hex(canonicalJson(check.value)) }
}

/** Groups, proposals and turn-1 estimator accuracy for already-read rows (also the harvester's corpus). */
export function analyzeRows(rows: readonly TelemetryOutcome[], policy: BudgetPolicy, hash: string, minSamples: number): { groups: GroupMetrics[]; proposals: Proposal[]; estimator: EstimatorReport } {
  const byGroup = new Map<string, TelemetryOutcome[]>()
  for (const row of rows) byGroup.set(groupKey(row), [...(byGroup.get(groupKey(row)) ?? []), row])
  const keys = [...byGroup.keys()].sort()
  const groups = keys.map(key => {
    const list = byGroup.get(key) as TelemetryOutcome[]
    return computeGroup(list, policy[(list[0] as TelemetryOutcome).tier].softCap, minSamples)
  })
  const proposals = new Map<string, Proposal>()
  for (const group of groups) {
    for (const proposal of proposalsFor(group, policy, hash)) {
      const seen = proposals.get(proposal.id)
      if (seen === undefined) proposals.set(proposal.id, proposal)
      else seen.groups = [...new Set([...seen.groups, ...proposal.groups])]
    }
  }
  return { groups, proposals: [...proposals.values()], estimator: computeEstimator(rows, minSamples) }
}

export function analyzeTelemetry(options: AnalyzeOptions): AnalyzeReport {
  const repo = resolve(options.repo)
  const telemetryPath = options.telemetryPath === undefined ? outcomesPath(repo) : resolve(options.telemetryPath)
  const minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES
  const read = readTelemetryOutcomes(telemetryPath)
  if (options.strict === true && read.malformed_lines > 0) {
    throw new CswarmError('MALFORMED_TELEMETRY', `${read.malformed_lines} malformed line(s) in ${telemetryPath}`, read.warnings)
  }
  if (read.rows.length === 0 && read.malformed_lines === 0 && read.mission_runs.length === 0) return { total_records: 0, malformed_lines: 0, groups: [], proposals: [] }
  const { policy, hash } = loadPolicyFile(options.policyPath ?? POLICY_PATH)
  const { groups, proposals, estimator } = analyzeRows(read.rows, policy, hash, minSamples)
  return {
    total_records: read.rows.length,
    malformed_lines: read.malformed_lines,
    groups,
    proposals,
    estimator,
    raw_lines: read.raw_lines,
    duplicates_dropped: read.duplicates_dropped,
    mission_rows: read.mission_runs.length,
    ...(read.missions.length === 0 ? {} : { missions: summarizeMissions(read.missions) }),
    warnings: read.warnings,
    min_samples: minSamples,
    policy_hash: hash,
    telemetry_path: telemetryPath,
  }
}

export function renderEstimatorMarkdown(estimator: EstimatorReport | undefined): string[] {
  const lines = ['## Turn-1 estimator accuracy', '']
  if (estimator === undefined || estimator.ratio_samples === 0) {
    lines.push(`No ratio samples (ratio_samples: 0; ${estimator?.legacy_rows ?? 0} legacy row(s) without turn-1 fields).`)
    return lines
  }
  lines.push(`Samples: ${estimator.ratio_samples} (${estimator.legacy_rows} legacy row(s) skipped). inflation_ratio = admitted_initial_tokens / turn1_actual_tokens.`, '')
  lines.push('| mode | ext | n | confidence | p50 | p95 | min | max | cap breaches | triggers |', '|---|---|---|---|---|---|---|---|---|---|')
  for (const g of estimator.groups) {
    const triggers = [...g.triggers, ...g.suppressed_triggers.map(id => `(${id})`)].join(' ') || '-'
    lines.push(`| ${g.estimate_mode} | ${g.primary_extension} | ${g.n} | ${g.sample_confidence} | ${g.p50_inflation_ratio} | ${g.p95_inflation_ratio} | ${g.min_inflation_ratio} | ${g.max_inflation_ratio} | ${g.cap_breaches} | ${triggers} |`)
  }
  for (const finding of estimator.findings) lines.push('', `- **${finding.trigger}** (${finding.group}): ${finding.message}`)
  return lines
}

const pct = (value: number | null): string => (value === null ? 'n/a' : `${round(value * 100, 1)}%`)

export function renderMarkdown(report: AnalyzeReport): string {
  const lines = ['# cswarm telemetry calibration', '']
  if (report.total_records === 0 && report.malformed_lines === 0 && report.missions === undefined) return `${[...lines, 'No telemetry yet: `.swarm/telemetry/outcomes.jsonl` is missing or empty.'].join('\n')}\n`
  lines.push(`Records: ${report.total_records} unique (${report.raw_lines ?? report.total_records} lines, ${report.duplicates_dropped ?? 0} re-flushes merged, ${report.mission_rows ?? 0} mission row(s), ${report.malformed_lines} malformed). Min samples: ${report.min_samples ?? DEFAULT_MIN_SAMPLES}.`, '')
  for (const warning of report.warnings ?? []) lines.push(`> warning: ${warning}`)
  if ((report.warnings ?? []).length > 0) lines.push('')
  lines.push('## Groups', '', '| skill | policy | tier | n | confidence | p50 peak | p95 peak | p50 waste | splits | soft breach | hard breach | NEED_CONTEXT | haiku FAIL | >95k | missing spec | abort | cache hit | triggers |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const g of report.groups) {
    const triggers = [...g.triggers, ...g.suppressed_triggers.map(id => `(${id})`)].join(' ') || '-'
    lines.push(
      `| ${g.skill_version} | ${g.policy_hash.slice(0, 12)} | ${g.tier} | ${g.n} | ${g.sample_confidence} | ${g.p50_peak_context} | ${g.p95_peak_context} | ${g.p50_headroom_waste} | ${g.avg_splits} | ${pct(g.soft_cap_breach_rate)} | ${pct(g.hard_cap_breach_rate)} | ${pct(g.need_context_rate)} | ${pct(g.haiku_review_fail_rate)} | ${g.haiku_over_95k_count} | ${pct(g.missing_spec_escalation_rate)} | ${pct(g.abort_rate)} | ${pct(g.cache_hit_ratio)} | ${triggers} |`,
    )
  }
  if (report.missions !== undefined) {
    const m = report.missions
    const counts = (record: Record<string, number>): string => Object.entries(record).map(([key, n]) => `${key} ${n}`).join(', ') || 'none'
    lines.push('', '## Mission outcomes', '', `Missions: ${m.total} (latest run of each). Status: ${counts(m.by_status)}. Failure codes: ${counts(m.by_failure_code)}.`, `Plan-check rejections: ${m.plan_check_rejections}. Orchestrator tokens: ${m.orch_tokens}. Rework tokens: ${m.rework_tokens}. Mission first-pass yield (latest run): ${m.first_pass_yield === null ? 'n/a (no task ran)' : pct(m.first_pass_yield)}.`)
  }
  lines.push('', ...renderEstimatorMarkdown(report.estimator))
  lines.push('', '## Proposals (not applied: review, then edit by hand)', '')
  if (report.proposals.length === 0) lines.push('None.')
  for (const p of report.proposals) {
    lines.push(`### ${p.trigger} · ${p.tier} · ${p.target}`, '', p.rationale, '', ...p.recommendations.map(item => `- ${item}`), '')
    if (!p.applies_to_current_policy) lines.push('_Measured under another policy hash than the file analyzed now._', '')
    if (p.unified_diff !== '') lines.push('```diff', p.unified_diff.trimEnd(), '```', '')
  }
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------------------------
// Budget calibration (v0.2 E11.4, #37)
//
// `supervisor-cli calibrate` derives each worker tier's run budgets (maxTokens, maxWallSec, #34) from
// the attempts that finished (status DONE) in one or more repos' outcomes.jsonl: the p95 with a
// margin, rounded up to a step. It only proposes: the result is a unified diff of budget-policy.json
// (with the policy version bumped, so receipts and telemetry tell the two policies apart) for a
// person to apply. The reserve (dynamicReserve, maxInitial) and the turn backstop are never touched.

export const CALIBRATE_PERCENTILE = 95
/** p95 x 1.25: a finished attempt at the p95 still has a quarter of its budget left. */
export const DEFAULT_CALIBRATE_MARGIN = 1.25
export const TOKEN_BUDGET_STEP = 10_000
export const WALL_BUDGET_STEP_SEC = 30

export const CALIBRATE_USAGE = 'usage: supervisor-cli calibrate --repo <path>... [--telemetry <jsonl-path>]... [--policy <policy-path>] [--margin 1.25] [--min-samples 5] [--out <diff-path>]'

export type BudgetKnob = 'maxTokens' | 'maxWallSec'

/** One tier budget derived from finished attempts: p95 x margin, rounded up to its step. */
export type BudgetDerivation = {
  tier: WorkerTier
  knob: BudgetKnob
  /** Finished (DONE) attempts of the tier. */
  n: number
  sample_confidence: 'OK' | 'INSUFFICIENT_SAMPLES'
  /** total_billed_tokens (maxTokens) or seconds of duration_ms - verify_duration_ms (maxWallSec), nearest-rank p95. */
  p95: number
  current: number
  /** Null with too few samples: nothing is proposed for this knob. */
  derived: number | null
  /**
   * maxWallSec only: a per-session deadline, but a row's duration spans the whole attempt (handoff
   * sessions, continuations, gate repair and mutation runs). Telemetry records no session count, so
   * only the verify time is taken out and the derived value is an upper bound.
   */
  upper_bound?: true
}

export type BudgetCalibration = {
  percentile: number
  margin: number
  min_samples: number
  /** Worker rows read / of them finished (DONE). */
  outcomes: number
  finished: number
  /** The analyzed policy's own version and hash; receipts carry the same version (#37). */
  policy_version: string
  policy_hash: string
  /** The version the candidate carries, or null when nothing changes. */
  proposed_policy_version: string | null
  derivations: BudgetDerivation[]
  patch: PolicyPatchOp[]
  candidate_policy_valid: boolean | null
  unified_diff: string
}

/** The next patch version: 0.2.0 -> 0.2.1 (a pre-release tag is dropped). */
export function nextPolicyVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (match === null) throw new CswarmError('INVALID_POLICY', `policy version ${JSON.stringify(version)} is not semver`)
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
}

/** Rounded to 3 decimals first, so float noise (1,900,000 x 1.25) never adds a step. */
const roundUpTo = (value: number, step: number): number => Math.max(step, Math.ceil(round(value, 3) / step) * step)

/** Pure: the proposed tier budgets for already-read rows. Never reads or writes a file. */
export function calibrateBudgets(rows: readonly TelemetryOutcome[], policy: BudgetPolicy, hash: string, options: { margin?: number; minSamples?: number } = {}): BudgetCalibration {
  const margin = options.margin ?? DEFAULT_CALIBRATE_MARGIN
  const minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES
  const workers = rows.filter(row => row.tier === 'haiku' || row.tier === 'sonnet')
  const finished = workers.filter(row => row.actual.status === 'DONE')
  const derivations: BudgetDerivation[] = []
  const candidate = structuredClone(policy) as BudgetPolicy
  const patch: PolicyPatchOp[] = []
  for (const tier of ['haiku', 'sonnet'] as const) {
    const done = finished.filter(row => row.tier === tier)
    const confidence = done.length >= minSamples ? 'OK' : 'INSUFFICIENT_SAMPLES'
    const t = policy[tier]
    const tokens = nearestRank(done.map(row => row.actual.total_billed_tokens), CALIBRATE_PERCENTILE)
    const seconds = nearestRank(done.map(row => Math.max(0, row.actual.duration_ms - (row.verify_duration_ms ?? 0))), CALIBRATE_PERCENTILE) / 1000
    // maxTokens must still hold one request at the hard cap (validateBudgetPolicy).
    const wanted: [BudgetKnob, number, number][] = [
      ['maxTokens', tokens, Math.max(t.hardCap, roundUpTo(tokens * margin, TOKEN_BUDGET_STEP))],
      ['maxWallSec', seconds, roundUpTo(seconds * margin, WALL_BUDGET_STEP_SEC)],
    ]
    for (const [knob, p95, value] of wanted) {
      const derived = confidence === 'OK' ? value : null
      derivations.push({ tier, knob, n: done.length, sample_confidence: confidence, p95: round(p95, 3), current: t[knob], derived, ...(knob === 'maxWallSec' ? { upper_bound: true as const } : {}) })
      if (derived === null || derived === t[knob]) continue
      candidate[tier] = { ...candidate[tier], [knob]: derived }
      patch.push({ op: 'replace', path: `/${tier}/${knob}`, from: t[knob], value: derived })
    }
  }
  const base = { percentile: CALIBRATE_PERCENTILE, margin, min_samples: minSamples, outcomes: workers.length, finished: finished.length, policy_version: policy.skill_version, policy_hash: hash, derivations, patch }
  if (patch.length === 0) return { ...base, proposed_policy_version: null, candidate_policy_valid: null, unified_diff: '' }
  candidate.skill_version = nextPolicyVersion(policy.skill_version)
  const check = validateBudgetPolicy(candidate)
  return {
    ...base,
    proposed_policy_version: candidate.skill_version,
    candidate_policy_valid: check.ok,
    unified_diff: check.ok ? unifiedLineDiff(`${JSON.stringify(policy, null, 2)}\n`, `${JSON.stringify(candidate, null, 2)}\n`, POLICY_LABEL) : '',
  }
}

export type CalibrateOptions = { repos: string[]; telemetryPaths: string[]; policyPath?: string; margin?: number; minSamples?: number; out?: string }

/** The real path of `path`, or of its nearest existing ancestor joined with the rest (a file not yet written). */
function realOf(path: string): string {
  const abs = resolve(path)
  if (existsSync(abs)) return realpathSync(abs)
  const parent = dirname(abs)
  return parent === abs ? abs : join(realOf(parent), basename(abs))
}

/**
 * Every --repo's outcomes.jsonl and every --telemetry file (once per real path), read and calibrated.
 * A missing source is a warning naming it; every source missing is USAGE. `--out` gets the diff only,
 * only when there is one, and never over an input.
 */
export function runCalibrate(options: CalibrateOptions): BudgetCalibration & { sources: number; missing_sources: string[]; malformed_lines: number; warnings: string[]; written?: string } {
  const paths = [...new Set([...options.repos.map(repo => outcomesPath(resolve(repo))), ...options.telemetryPaths].map(realOf))]
  const rows: TelemetryOutcome[] = []
  const warnings: string[] = []
  const missing: string[] = []
  let malformed = 0
  for (const path of paths) {
    const read = readTelemetryOutcomes(path)
    if (read.missing) {
      missing.push(path)
      warnings.push(`${path}: no telemetry file`)
      continue
    }
    rows.push(...read.rows)
    malformed += read.malformed_lines
    warnings.push(...read.warnings.map(warning => `${path}: ${warning}`))
  }
  if (missing.length === paths.length) throw new CswarmError('USAGE', `no telemetry file at any source: ${missing.join(', ')}`)
  const policyPath = options.policyPath ?? POLICY_PATH
  const { policy, hash } = loadPolicyFile(policyPath)
  const calibration = calibrateBudgets(rows, policy, hash, { ...(options.margin === undefined ? {} : { margin: options.margin }), ...(options.minSamples === undefined ? {} : { minSamples: options.minSamples }) })
  const report = { ...calibration, sources: paths.length, missing_sources: missing, malformed_lines: malformed, warnings }
  if (options.out === undefined) return report
  assertSafeOut(options.out)
  const target = realOf(options.out)
  if ([realOf(policyPath), ...paths].includes(target)) throw new CswarmError('USAGE', `--out may not be an input (the policy or a telemetry file): ${target}`)
  if (calibration.unified_diff === '') return report
  mkdirSync(dirname(target), { recursive: true })
  writeFileAtomic(target, calibration.unified_diff, 0o644)
  return { ...report, written: target }
}

export function parseCalibrateArgs(argv: readonly string[]): CalibrateOptions {
  const repos: string[] = []
  const telemetryPaths: string[] = []
  const single: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string
    if (!['--repo', '--telemetry', '--policy', '--margin', '--min-samples', '--out'].includes(flag)) throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(flag)}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new CswarmError('USAGE', `${flag} needs a value`)
    i++
    if (flag === '--repo') repos.push(value)
    else if (flag === '--telemetry') telemetryPaths.push(value)
    else if (single[flag] !== undefined) throw new CswarmError('USAGE', `${flag} given twice`)
    else single[flag] = value
  }
  if (repos.length === 0 && telemetryPaths.length === 0) throw new CswarmError('USAGE', 'calibrate needs at least one --repo or --telemetry')
  const margin = single['--margin'] === undefined ? undefined : Number(single['--margin'])
  if (margin !== undefined && !(Number.isFinite(margin) && margin >= 1 && margin <= 4)) throw new CswarmError('USAGE', '--margin must be a number from 1 to 4')
  const minSamples = single['--min-samples'] === undefined ? undefined : Number(single['--min-samples'])
  if (minSamples !== undefined && !(Number.isSafeInteger(minSamples) && minSamples >= 1)) throw new CswarmError('USAGE', '--min-samples must be an integer >= 1')
  return {
    repos,
    telemetryPaths,
    ...(single['--policy'] === undefined ? {} : { policyPath: single['--policy'] }),
    ...(margin === undefined ? {} : { margin }),
    ...(minSamples === undefined ? {} : { minSamples }),
    ...(single['--out'] === undefined ? {} : { out: single['--out'] }),
  }
}

// ---------------------------------------------------------------------------------------------
// CLI

/** Never write into the shipped skills (the policy and every SKILL.md are only ever proposed against). */
function assertSafeOut(path: string): void {
  const target = resolve(path)
  const skills = resolve(PLUGIN_ROOT, 'skills')
  if (target === skills || target.startsWith(`${skills}${sep}`) || basename(target) === 'SKILL.md' || basename(target) === 'budget-policy.json') {
    throw new CswarmError('USAGE', `--out may not point into the skills or at a policy / SKILL.md: ${target}`)
  }
}

function writeOutputs(out: string, format: AnalyzeFormat, report: AnalyzeReport): string[] {
  assertSafeOut(out)
  const ext = extname(out).toLowerCase()
  const isDir = (existsSync(out) && statSync(out).isDirectory()) || (ext !== '.json' && ext !== '.md')
  const written: string[] = []
  const json = `${JSON.stringify(report, null, 2)}\n`
  const md = renderMarkdown(report)
  if (isDir) {
    mkdirSync(out, { recursive: true })
    if (format !== 'markdown') written.push(join(out, 'telemetry-report.json'))
    if (format !== 'json') written.push(join(out, 'telemetry-report.md'))
  } else {
    mkdirSync(dirname(out), { recursive: true })
    const stem = out.slice(0, out.length - ext.length)
    if (format === 'json') written.push(ext === '.json' ? out : `${stem}.json`)
    else if (format === 'markdown') written.push(ext === '.md' ? out : `${stem}.md`)
    else written.push(`${stem}.json`, `${stem}.md`)
  }
  for (const path of written) writeFileAtomic(path, path.endsWith('.md') ? md : json, 0o644)
  return written
}

export function parseAnalyzeArgs(argv: readonly string[]): AnalyzeOptions {
  const flags: Record<string, string> = {}
  let strict = false
  const valued = ['--repo', '--telemetry', '--policy', '--min-samples', '--format', '--out']
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string
    if (flag === '--strict') {
      if (strict) throw new CswarmError('USAGE', '--strict given twice')
      strict = true
      continue
    }
    if (!valued.includes(flag)) throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(flag)}`)
    if (flags[flag] !== undefined) throw new CswarmError('USAGE', `${flag} given twice`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new CswarmError('USAGE', `${flag} needs a value`)
    flags[flag] = value
    i++
  }
  if (flags['--repo'] === undefined) throw new CswarmError('USAGE', '--repo is required')
  const minText = flags['--min-samples']
  const minSamples = minText === undefined ? DEFAULT_MIN_SAMPLES : Number(minText)
  if (!Number.isSafeInteger(minSamples) || minSamples < 1) throw new CswarmError('USAGE', '--min-samples must be an integer >= 1')
  const format = (flags['--format'] ?? 'json') as AnalyzeFormat
  if (!['json', 'markdown', 'both'].includes(format)) throw new CswarmError('USAGE', '--format must be json, markdown or both')
  return {
    repo: flags['--repo'],
    minSamples,
    format,
    strict,
    ...(flags['--telemetry'] === undefined ? {} : { telemetryPath: flags['--telemetry'] }),
    ...(flags['--policy'] === undefined ? {} : { policyPath: flags['--policy'] }),
    ...(flags['--out'] === undefined ? {} : { out: flags['--out'] }),
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  let options: AnalyzeOptions
  try {
    options = parseAnalyzeArgs(argv)
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    process.stderr.write(`${ANALYZE_USAGE}\n`)
    return 2
  }
  try {
    const report = analyzeTelemetry(options)
    for (const warning of report.warnings ?? []) process.stderr.write(`analyze-telemetry: warning: ${warning}\n`)
    const format = options.format ?? 'json'
    const written = options.out === undefined ? [] : writeOutputs(options.out, format, report)
    if (format === 'markdown') process.stdout.write(renderMarkdown(report))
    else process.stdout.write(`${canonicalJson(written.length === 0 ? report : { ...report, written })}\n`)
    return 0
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    if (error instanceof CswarmError && error.code === 'USAGE') {
      process.stderr.write(`${ANALYZE_USAGE}\n`)
      return 2
    }
    return 1
  }
}

if (isEntryPoint(import.meta.url, ['analyze-telemetry'])) {
  process.exitCode = await main(process.argv.slice(2))
}
