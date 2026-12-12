// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// v0.1.16 native UX: propose_mission takes a short flat plan ({ id, goal, files, checks, verify,
// guards? }) instead of the nested MissionPacket, so Claude Code's transcript shows a few short
// fields, not a 25-line JSON wall. The supervisor still validates and locks a full MissionPacket:
// this module only builds one. The legacy `{ mission: MissionPacket }` input is passed through.

import type { MissionPacket } from './schemas'

export const FLAT_ID_MAX = 36
export const FLAT_GOAL_MAX = 450
export const FLAT_CHECK_MAX = 450
export const FLAT_CHECKS = { min: 1, max: 5 } as const
export const FLAT_VERIFY = { min: 1, max: 4 } as const
export const FLAT_GUARDS = { min: 0, max: 3 } as const

/** The guard every flat plan gets when it names none: the swarm stays in its files and breaks nothing. */
export const DEFAULT_GUARD = 'Behavior outside the listed files is unchanged; existing tests keep passing'
/**
 * The default guard when the user asked to change behaviour existing tests assert
 * (`allow_breaking_test_edits`): it must not contradict the assertions the change replaces.
 */
/**
 * FIX-LIVE-3b: the constraint `allow_breaking_test_edits: true` adds. A fixed sentence, never the goal:
 * constraints can waive gates (constraintsWaiveGate), so free plan text must not reach them this way.
 */
export const BREAKING_TEST_EDITS_CONSTRAINT = 'allow_breaking_test_edits: the user asked for a behaviour change that existing tests assert'
/**
 * Live Suite 3: the constraint `accept_runtime_blocker: true` adds. A fixed sentence: the user,
 * told one task needs a live environment the workers lack, chose to stage it anyway. The
 * orchestrator then plans that task on its own instead of a mission-wide PLAN_BLOCKER, its worker
 * reports the blocker at run time, and the other tasks of the wave still merge.
 */
export const ACCEPTED_RUNTIME_BLOCKER_CONSTRAINT =
  'accepted_runtime_blocker: the user chose to stage a task that needs a live environment the workers lack; plan it in its own task, and its worker reports the blocker at run time'
export const DEFAULT_GUARD_BREAKING = `${DEFAULT_GUARD} except assertions the requested change replaces`
/** The one non-goal a flat plan carries: the scope is the file list. */
export const DEFAULT_NON_GOAL = 'Changes outside the listed files'

export type FlatMission = {
  id: string
  goal: string
  files: string[]
  checks: string[]
  verify: string[]
  guards?: string[]
  /** Only when the goal came from `/swarm` in this same turn. */
  fast_track?: boolean
  /** Only when the user's own words say "no verification". */
  no_verification?: boolean
  /** v0.1.16 preflight: one line on what Main Chat probed (required when verify needs a stack). */
  env_verified?: string
  /** v0.1.16 preflight: lift the 12-file cap, only when the user asked for one large batch. */
  allow_large_scope?: boolean
  /**
   * v0.1.16 (FIX-LIVE-3): the user asked to change behaviour existing tests assert, so old
   * assertions are rewritten. Becomes BREAKING_TEST_EDITS_CONSTRAINT, which the
   * base-test replay gate reads; without it the old tests replay and fail BASE_REGRESSION_BROKEN.
   */
  allow_breaking_test_edits?: boolean
  /** Live Suite 3: becomes ACCEPTED_RUNTIME_BLOCKER_CONSTRAINT (see there). */
  accept_runtime_blocker?: boolean
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** True when a tool input is the flat plan (an `id`, no legacy `mission` / `mission_id`). */
export function isFlatMissionInput(input: unknown): boolean {
  return isRecord(input) && input.mission === undefined && input.mission_id === undefined && (input.id !== undefined || input.files !== undefined || input.checks !== undefined)
}

function stringList(input: Record<string, unknown>, field: string, bounds: { min: number; max: number }, maxChars: number | null, errors: string[]): string[] {
  const value = input[field]
  if (value === undefined && bounds.min === 0) return []
  if (!Array.isArray(value)) {
    errors.push(`${field}: give a list of ${bounds.min}-${bounds.max} strings`)
    return []
  }
  const items = value.map(item => (typeof item === 'string' ? oneLine(item) : ''))
  if (items.length < bounds.min || items.length > bounds.max) errors.push(`${field}: ${items.length} given, need ${bounds.min}-${bounds.max}`)
  items.forEach((item, index) => {
    if (item === '') errors.push(`${field}[${index}]: empty`)
    else if (maxChars !== null && item.length > maxChars) errors.push(`${field}[${index}]: ${item.length} chars, keep it under ${maxChars + 1}`)
  })
  return items
}

/** Which proof type a verify command is: a build/typecheck, else an automated test. */
function proofType(cmd: string): 'automated_test' | 'build' {
  return /^(?:npm run (?:build|typecheck|lint)|tsc\b|cargo build|go build|make(?: build)?$)/.test(cmd) ? 'build' : 'automated_test'
}

/**
 * The flat plan as a full MissionPacket (checks -> OC-1..N, guards -> INV-1..N or the default
 * scope guard, verify -> PR-1..N), or the problems with it, one short line each.
 */
export function flatMissionToPacket(input: unknown): { ok: true; mission: MissionPacket } | { ok: false; errors: string[] } {
  if (!isRecord(input)) return { ok: false, errors: ['give { id, goal, files, checks, verify, guards? }'] }
  const errors: string[] = []
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!SLUG.test(id)) errors.push('id: a short kebab-case slug, e.g. "auth-token-refresh"')
  else if (id.length > FLAT_ID_MAX) errors.push(`id: ${id.length} chars, keep it under ${FLAT_ID_MAX + 1}`)
  const goal = typeof input.goal === 'string' ? oneLine(input.goal) : ''
  if (goal === '') errors.push('goal: one plain sentence')
  else if (goal.length > FLAT_GOAL_MAX) errors.push(`goal: ${goal.length} chars, keep it under ${FLAT_GOAL_MAX + 1}`)
  const files = stringList(input, 'files', { min: 1, max: 200 }, null, errors)
  const checks = stringList(input, 'checks', FLAT_CHECKS, FLAT_CHECK_MAX, errors)
  const verify = stringList(input, 'verify', FLAT_VERIFY, null, errors)
  const guards = stringList(input, 'guards', FLAT_GUARDS, FLAT_CHECK_MAX, errors)
  if (errors.length > 0) return { ok: false, errors }
  const summary = goal.length >= 15 ? goal : `${goal} (all checks pass)`
  const breaking = input.allow_breaking_test_edits === true
  const mission: MissionPacket = {
    mission_id: id,
    goal,
    scope: files,
    non_goals: [DEFAULT_NON_GOAL],
    // The supervisor accepts verification off only when the brief says "no verification".
    // A declared breaking change is a constraint, so the gates, reviewers and workers all see it.
    constraints: [
      ...(input.no_verification === true ? ['no verification'] : []),
      ...(breaking ? [BREAKING_TEST_EDITS_CONSTRAINT] : []),
      ...(input.accept_runtime_blocker === true ? [ACCEPTED_RUNTIME_BLOCKER_CONSTRAINT] : []),
    ],
    acceptance: checks,
    open_questions: [],
    outcome_anchor: {
      final_outcome_summary: summary,
      must_be_true: checks.map((assertion, index) => ({ id: `OC-${index + 1}`, assertion })),
      must_not_break: (guards.length > 0 ? guards : [breaking ? DEFAULT_GUARD_BREAKING : DEFAULT_GUARD]).map((invariant, index) => ({ id: `INV-${index + 1}`, invariant })),
      proof_contract: verify.map((cmd, index) => ({ id: `PR-${index + 1}`, type: proofType(cmd), cmd, expected: `${cmd} exits 0` })),
    } as MissionPacket['outcome_anchor'],
    ...(input.fast_track === true ? { fast_track_slash_swarm: true } : {}),
    ...(input.no_verification === true ? { verification_mode: 'disabled' as const } : {}),
  }
  return { ok: true, mission }
}

/** The legacy wrapper `{ mission: {...} }` unwrapped, and a flat plan built; anything else as given. */
export function missionInputOf(input: unknown): { ok: true; mission: unknown } | { ok: false; errors: string[] } {
  if (isRecord(input) && input.mission !== undefined) return { ok: true, mission: input.mission }
  if (isFlatMissionInput(input)) return flatMissionToPacket(input)
  return { ok: true, mission: input }
}
