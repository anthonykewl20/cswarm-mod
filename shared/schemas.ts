// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// Every validator fails closed: unknown fields, wrong types and broken invariants are errors,
// each reported as `<path>: <reason>` with a JSONPath-like path rooted at `$`. The one exception is a
// tolerant event read (`validateSwarmEvent(value, { tolerant: true })`), which keeps unknown fields, and
// a tolerant store read (`dropUnknownFields`: the board #14, task packets #206), which removes them
// before strict validation.

import type {
  AgentTokenLedgerEntry,
  AnchorProgress,
  EvalCase,
  EvalMachineCheck,
  EvalMachineCheckType,
  EvalSuite,
  LedgerAccountingSource,
  LedgerCapStatus,
  LedgerLifecycleStatus,
  LedgerRole,
  LedgerTier,
  LedgerTokenCounts,
  TaskProgressRecord,
  TaskProgressStatus,
  TelemetryActual,
  TelemetryEstimateMode,
  TelemetryFailureCategory,
  TelemetryNeedContextCategory,
  TelemetryOutcome,
  TelemetryPrediction,
  TelemetryReview,
  TelemetryReviewVerdict,
  TelemetryRole,
  TelemetryTaskStatus,
  WavePhase,
  WorkerTier,
} from '../types'
import { canonicalJson, normalizeRepoPath } from './canonical'
import type { RepoPathOptions } from './canonical'
import { deriveCapStatus } from './context-zone'
import { editSlicesErrors } from './edit-slices'
import type { EditSlices } from './edit-slices'
import { BOARD_STATUSES, TASK_PROGRESS_STATUSES, TERMINAL_BOARD_STATUSES } from './status'

export { BOARD_STATUSES, TASK_PROGRESS_STATUSES } from './status'

export type {
  AgentTokenLedgerEntry,
  AnchorProgress,
  EvalCase,
  EvalMachineCheck,
  EvalMachineCheckType,
  EvalSuite,
  LedgerAccountingSource,
  LedgerCapStatus,
  LedgerLifecycleStatus,
  LedgerRole,
  LedgerTier,
  LedgerTokenCounts,
  TaskProgressRecord,
  TaskProgressStatus,
  TelemetryActual,
  TelemetryEstimateMode,
  TelemetryFailureCategory,
  TelemetryNeedContextCategory,
  TelemetryOutcome,
  TelemetryPrediction,
  TelemetryReview,
  TelemetryReviewVerdict,
  TelemetryRole,
  TelemetryTaskStatus,
  WavePhase,
  WorkerTier,
} from '../types'

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] }

// ---------------------------------------------------------------------------------------------
// Shared limits and patterns

export const SCOUT_REPORT_MAX_CHARS = 3_600
export const SCOUT_REPORT_MAX_TOKENS = 900
export const RESULT_NOTES_MAX_CHARS = 600
export const RESULT_NOTES_MAX_TOKENS = 150
export const MIN_OUTCOME_SUMMARY_CHARS = 15

const HEX64 = /^[0-9a-f]{64}$/
const COMMIT_SHA = /^[0-9a-f]{7,64}$/
const MISSION_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const TOKEN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const OC_ID = /^OC-[A-Za-z0-9][A-Za-z0-9_-]*$/
const INV_ID = /^INV-[A-Za-z0-9][A-Za-z0-9_-]*$/
const PR_ID = /^PR-[A-Za-z0-9][A-Za-z0-9_-]*$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const GENERIC_PLACEHOLDERS = new Set([
  '',
  'todo',
  'tbd',
  'tba',
  'tbc',
  'fix',
  'fix it',
  'fixit',
  'fixme',
  'fix this',
  'fix the bug',
  'n/a',
  'na',
  'none',
  'null',
  'nothing',
  'placeholder',
  'xxx',
  'wip',
  'stuff',
  'something',
  'do it',
  'make it work',
  'etc',
  'test',
  'lorem ipsum',
])

/** Rough token estimate used for packet budgets: 4 characters per token, rounded up. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

function nonWhitespaceLength(text: string): number {
  return text.replace(/\s/g, '').length
}

/** True for empty text or a stock placeholder ("todo", "TBD.", "fix it!", "..."). */
export function isGenericPlaceholder(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '')
  return GENERIC_PLACEHOLDERS.has(normalized)
}

// ---------------------------------------------------------------------------------------------
// Checker toolkit (internal)

type Errors = string[]

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function child(path: string, key: string): string {
  return `${path}.${key}`
}

function readObject(
  value: unknown,
  path: string,
  errors: Errors,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push(`${path}: expected object, got ${describe(value)}`)
    return undefined
  }
  const record = value as Record<string, unknown>
  for (const key of required) {
    if (record[key] === undefined) {
      errors.push(`${child(path, key)}: required field missing`)
    }
  }
  if (keepUnknownFields) return record
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      if (droppedUnknownFields !== undefined) {
        delete record[key]
        droppedUnknownFields.push(child(path, key))
      } else {
        errors.push(`${child(path, key)}: unknown field`)
      }
    }
  }
  return record
}

/**
 * Set only while a tolerant event read runs (`validateSwarmEvent(value, { tolerant: true })`):
 * fields a newer writer added, at any depth, are kept instead of refused. Validation is synchronous,
 * so the flag never leaks into another validator.
 */
let keepUnknownFields = false

/**
 * Set only while `dropUnknownFields` runs (#14, #206): each field this version does not know, at any
 * depth, is deleted from the value being read and its path collected here instead of refused.
 */
let droppedUnknownFields: string[] | undefined

type StringRules = {
  nonEmpty?: boolean
  pattern?: RegExp
  patternName?: string
  maxLength?: number
  notGeneric?: boolean
  minNonWhitespace?: number
}

/** `undefined` means absent (already reported by readObject when required): skipped. */
function readString(value: unknown, path: string, errors: Errors, rules: StringRules = {}): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    errors.push(`${path}: expected string, got ${describe(value)}`)
    return undefined
  }
  if (rules.nonEmpty === true && value.trim() === '') {
    errors.push(`${path}: must not be empty`)
    return value
  }
  if (rules.pattern !== undefined && !rules.pattern.test(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} is not a valid ${rules.patternName ?? 'value'}`)
  }
  if (rules.maxLength !== undefined && value.length > rules.maxLength) {
    errors.push(`${path}: ${value.length} chars exceeds the ${rules.maxLength}-char limit`)
  }
  if (rules.notGeneric === true && isGenericPlaceholder(value)) {
    errors.push(`${path}: generic placeholder ${JSON.stringify(value)} is not allowed`)
  }
  if (rules.minNonWhitespace !== undefined && nonWhitespaceLength(value) < rules.minNonWhitespace) {
    errors.push(`${path}: needs at least ${rules.minNonWhitespace} non-whitespace characters`)
  }
  return value
}

function readInt(
  value: unknown,
  path: string,
  errors: Errors,
  rules: { min?: number; max?: number } = {},
): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    errors.push(`${path}: expected integer, got ${describe(value)}`)
    return undefined
  }
  if (rules.min !== undefined && value < rules.min) {
    errors.push(`${path}: must be >= ${rules.min}, got ${value}`)
  }
  if (rules.max !== undefined && value > rules.max) {
    errors.push(`${path}: must be <= ${rules.max}, got ${value}`)
  }
  return value
}

function readNumber(value: unknown, path: string, errors: Errors, rules: { min?: number } = {}): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(`${path}: expected finite number, got ${describe(value)}`)
    return undefined
  }
  if (rules.min !== undefined && value < rules.min) {
    errors.push(`${path}: must be >= ${rules.min}, got ${value}`)
  }
  return value
}

function readBoolean(value: unknown, path: string, errors: Errors): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    errors.push(`${path}: expected boolean, got ${describe(value)}`)
    return undefined
  }
  return value
}

function readEnum<T extends string>(value: unknown, path: string, errors: Errors, values: readonly T[]): T | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    errors.push(`${path}: expected one of ${values.map(v => JSON.stringify(v)).join(' | ')}, got ${JSON.stringify(value) ?? describe(value)}`)
    return undefined
  }
  return value as T
}

function readArray(value: unknown, path: string, errors: Errors, rules: { nonEmpty?: boolean } = {}): unknown[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    errors.push(`${path}: expected array, got ${describe(value)}`)
    return undefined
  }
  if (rules.nonEmpty === true && value.length === 0) {
    errors.push(`${path}: must not be empty`)
  }
  return value
}

function readStringArray(
  value: unknown,
  path: string,
  errors: Errors,
  rules: { nonEmpty?: boolean; unique?: boolean; item?: StringRules } = {},
): string[] | undefined {
  const list = readArray(value, path, errors, rules)
  if (list === undefined) return undefined
  const out: string[] = []
  const seen = new Map<string, number>()
  list.forEach((item, index) => {
    const itemPath = `${path}[${index}]`
    if (item === undefined) {
      errors.push(`${itemPath}: expected string, got undefined`)
      return
    }
    const text = readString(item, itemPath, errors, rules.item ?? {})
    if (text === undefined) return
    if (rules.unique === true) {
      const first = seen.get(text)
      if (first !== undefined) {
        errors.push(`${itemPath}: duplicate ${JSON.stringify(text)} (also at ${path}[${first}])`)
      } else {
        seen.set(text, index)
      }
    }
    out.push(text)
  })
  return out
}

/** Repository paths must already be in canonical form, so string comparison is path comparison. */
function readRepoPaths(
  value: unknown,
  path: string,
  errors: Errors,
  options: RepoPathOptions,
  rules: { nonEmpty?: boolean } = {},
): string[] | undefined {
  const list = readArray(value, path, errors, rules)
  if (list === undefined) return undefined
  const out: string[] = []
  const seen = new Map<string, number>()
  list.forEach((item, index) => {
    const spec = readRepoPath(item, `${path}[${index}]`, errors, options)
    if (spec === undefined) return
    const first = seen.get(spec)
    if (first !== undefined) {
      errors.push(`${path}[${index}]: duplicate ${JSON.stringify(spec)} (also at ${path}[${first}])`)
    } else {
      seen.set(spec, index)
    }
    out.push(spec)
  })
  return out
}

function readRepoPath(value: unknown, path: string, errors: Errors, options: RepoPathOptions): string | undefined {
  if (value === undefined) {
    errors.push(`${path}: expected string, got undefined`)
    return undefined
  }
  if (typeof value !== 'string') {
    errors.push(`${path}: expected string, got ${describe(value)}`)
    return undefined
  }
  const parsed = normalizeRepoPath(value, options)
  if (!parsed.ok) {
    errors.push(`${path}: ${parsed.error}`)
    return undefined
  }
  if (parsed.canonicalSpec !== value) {
    errors.push(`${path}: not canonical, expected ${JSON.stringify(parsed.canonicalSpec)}`)
    return undefined
  }
  return value
}

function readIsoTime(value: unknown, path: string, errors: Errors): string | undefined {
  const text = readString(value, path, errors, { pattern: ISO_TIME, patternName: 'ISO-8601 timestamp' })
  if (text !== undefined && ISO_TIME.test(text) && !Number.isFinite(Date.parse(text))) {
    errors.push(`${path}: ${JSON.stringify(text)} is not a real date`)
  }
  return text
}

function result<T>(value: unknown, errors: Errors): ValidationResult<T> {
  return errors.length === 0 ? { ok: true, value: value as T } : { ok: false, errors: [...new Set(errors)] }
}

// ---------------------------------------------------------------------------------------------
// OutcomeAnchor

export type OutcomeAssertion = { id: string; assertion: string }
export type OutcomeInvariant = { id: string; invariant: string }
export type ProofType = 'automated_test' | 'build' | 'live_dev_proof' | 'manual_check'
export type ProofContract = { id: string; type: ProofType; cmd: string; expected: string }

export type OutcomeAnchor = {
  /** 64-char lowercase hex digest of the anchor's canonical form. */
  anchor_hash: string
  final_outcome_summary: string
  must_be_true: OutcomeAssertion[]
  must_not_break: OutcomeInvariant[]
  proof_contract: ProofContract[]
}

export const PROOF_TYPES: readonly ProofType[] = ['automated_test', 'build', 'live_dev_proof', 'manual_check']

function checkOutcomeAnchor(value: unknown, path: string, errors: Errors): void {
  const anchor = readObject(value, path, errors, [
    'anchor_hash',
    'final_outcome_summary',
    'must_be_true',
    'must_not_break',
    'proof_contract',
  ])
  if (anchor === undefined) return

  readString(anchor.anchor_hash, child(path, 'anchor_hash'), errors, {
    pattern: HEX64,
    patternName: '64-char lowercase hex hash',
  })
  readString(anchor.final_outcome_summary, child(path, 'final_outcome_summary'), errors, {
    nonEmpty: true,
    notGeneric: true,
    minNonWhitespace: MIN_OUTCOME_SUMMARY_CHARS,
  })

  const ids = new Map<string, string>()
  const checkId = (raw: unknown, idPath: string, pattern: RegExp, name: string): void => {
    const id = readString(raw, idPath, errors, { pattern, patternName: name })
    if (id === undefined) return
    const key = id.toUpperCase()
    const first = ids.get(key)
    if (first !== undefined) {
      errors.push(`${idPath}: duplicate id ${JSON.stringify(id)} (also at ${first})`)
    } else {
      ids.set(key, idPath)
    }
  }

  const mustBeTrue = readArray(anchor.must_be_true, child(path, 'must_be_true'), errors, { nonEmpty: true })
  mustBeTrue?.forEach((item, index) => {
    const itemPath = `${path}.must_be_true[${index}]`
    const entry = readObject(item, itemPath, errors, ['id', 'assertion'])
    if (entry === undefined) return
    checkId(entry.id, child(itemPath, 'id'), OC_ID, 'OC-* id')
    readString(entry.assertion, child(itemPath, 'assertion'), errors, { nonEmpty: true, notGeneric: true })
  })

  const mustNotBreak = readArray(anchor.must_not_break, child(path, 'must_not_break'), errors, { nonEmpty: true })
  mustNotBreak?.forEach((item, index) => {
    const itemPath = `${path}.must_not_break[${index}]`
    const entry = readObject(item, itemPath, errors, ['id', 'invariant'])
    if (entry === undefined) return
    checkId(entry.id, child(itemPath, 'id'), INV_ID, 'INV-* id')
    readString(entry.invariant, child(itemPath, 'invariant'), errors, { nonEmpty: true, notGeneric: true })
  })

  const proofs = readArray(anchor.proof_contract, child(path, 'proof_contract'), errors, { nonEmpty: true })
  proofs?.forEach((item, index) => {
    const itemPath = `${path}.proof_contract[${index}]`
    const entry = readObject(item, itemPath, errors, ['id', 'type', 'cmd', 'expected'])
    if (entry === undefined) return
    checkId(entry.id, child(itemPath, 'id'), PR_ID, 'PR-* id')
    const type = readEnum(entry.type, child(itemPath, 'type'), errors, PROOF_TYPES)
    const cmd = readString(entry.cmd, child(itemPath, 'cmd'), errors)
    if (type !== undefined && type !== 'manual_check' && cmd !== undefined && cmd.trim() === '') {
      errors.push(`${itemPath}.cmd: must not be empty when type is ${JSON.stringify(type)}`)
    }
    readString(entry.expected, child(itemPath, 'expected'), errors, { nonEmpty: true, notGeneric: true })
  })
}

export function validateOutcomeAnchor(value: unknown): ValidationResult<OutcomeAnchor> {
  const errors: Errors = []
  checkOutcomeAnchor(value, '$', errors)
  return result(value, errors)
}

/** Every OC-*, INV-* and PR-* id the anchor requires a reviewer to account for. */
export function requiredAnchorIds(anchor: OutcomeAnchor): string[] {
  return [
    ...anchor.must_be_true.map(entry => entry.id),
    ...anchor.must_not_break.map(entry => entry.id),
    ...anchor.proof_contract.map(entry => entry.id),
  ]
}

// ---------------------------------------------------------------------------------------------
// MissionPacket

export type MissionPacket = {
  mission_id: string
  goal: string
  /** Canonical repo paths (no line ranges, no globs) the mission may touch. */
  scope: string[]
  non_goals: string[]
  constraints: string[]
  acceptance: string[]
  open_questions: string[]
  outcome_anchor: OutcomeAnchor
  merge_cmd?: string
  fast_track_slash_swarm?: boolean
  /**
   * v0.1.14: 'standard' (the default) runs every proof gate; 'disabled' is the human opt-out, valid
   * only when "no verification" appears in the goal or a constraint (INVALID_VERIFICATION_OPTOUT).
   */
  verification_mode?: VerificationMode
}

export type VerificationMode = 'standard' | 'disabled'
export const VERIFICATION_MODES: readonly VerificationMode[] = ['standard', 'disabled']
/** The phrase a human must write in the brief to turn verification off. */

/** A mission's verification mode ('standard' when left out). */
export function verificationModeOf(mission: Pick<MissionPacket, 'verification_mode'>): VerificationMode {
  return mission.verification_mode ?? 'standard'
}

const CLAUSE_MARKS = ['.', ';', '!', '?', '\n']
/** Another negation in the same clause ("must not skip ... unless", "doesn't want ...") voids the opt-out. */
const OTHER_NEGATION = /\b(?:not|never|without|nor|unless|except|cannot)\b|n't\b/i
/** "no verification of the token", "no verification is done": a description of the code, not an instruction. */
const DESCRIPTIVE_TAIL = /^\s+(?:of|for|on|in|at|by|from|that|which|is|was|are|were|happens|occurs|exists|step|logic|code|check)\b/i

/**
 * Does this one text say "no verification" as an instruction? Fail-closed like the v0.1.13 gate
 * waivers: a question, another negation in the clause, or a descriptive tail
 * ("login does no verification of the token") does not count.
 */
export function saysNoVerification(text: string): boolean {
  for (const hit of text.matchAll(/\bno verification\b/gi)) {
    const at = hit.index ?? 0
    const after = at + hit[0].length
    const start = Math.max(...CLAUSE_MARKS.map(mark => text.lastIndexOf(mark, at - 1))) + 1
    const ends = CLAUSE_MARKS.map(mark => text.indexOf(mark, after)).filter(index => index !== -1)
    const end = ends.length === 0 ? text.length : Math.min(...ends)
    if (text[end] === '?' || DESCRIPTIVE_TAIL.test(text.slice(after, end))) continue
    if (OTHER_NEGATION.test(`${text.slice(start, at)} ${text.slice(after, end)}`)) continue
    return true
  }
  return false
}

/** Does the human-written brief (goal or a constraint) say "no verification" as an instruction? */
export function briefSaysNoVerification(mission: { goal?: unknown; constraints?: unknown }): boolean {
  return (typeof mission.goal === 'string' && saysNoVerification(mission.goal)) || (Array.isArray(mission.constraints) && mission.constraints.some(item => typeof item === 'string' && saysNoVerification(item)))
}

const MISSION_FIELDS = [
  'mission_id',
  'goal',
  'scope',
  'non_goals',
  'constraints',
  'acceptance',
  'open_questions',
  'outcome_anchor',
] as const

function checkMissionPacket(value: unknown, path: string, errors: Errors): Record<string, unknown> | undefined {
  const mission = readObject(value, path, errors, MISSION_FIELDS, ['merge_cmd', 'fast_track_slash_swarm', 'verification_mode'])
  if (mission === undefined) return undefined
  readString(mission.mission_id, child(path, 'mission_id'), errors, {
    pattern: MISSION_SLUG,
    patternName: 'mission slug (lowercase letters, digits, single hyphens)',
    maxLength: 64,
  })
  readString(mission.goal, child(path, 'goal'), errors)
  readStringArray(mission.scope, child(path, 'scope'), errors)
  readStringArray(mission.non_goals, child(path, 'non_goals'), errors, { item: { nonEmpty: true } })
  readStringArray(mission.constraints, child(path, 'constraints'), errors, { item: { nonEmpty: true } })
  readStringArray(mission.acceptance, child(path, 'acceptance'), errors, { item: { nonEmpty: true } })
  readStringArray(mission.open_questions, child(path, 'open_questions'), errors, { item: { nonEmpty: true } })
  checkOutcomeAnchor(mission.outcome_anchor, child(path, 'outcome_anchor'), errors)
  readString(mission.merge_cmd, child(path, 'merge_cmd'), errors, { nonEmpty: true })
  readBoolean(mission.fast_track_slash_swarm, child(path, 'fast_track_slash_swarm'), errors)
  if (mission.verification_mode !== undefined) readEnum(mission.verification_mode, child(path, 'verification_mode'), errors, VERIFICATION_MODES)
  return mission
}

/** Structural validation: a draft mission may still carry open questions. */
export function validateMissionPacket(value: unknown): ValidationResult<MissionPacket> {
  const errors: Errors = []
  checkMissionPacket(value, '$', errors)
  return result(value, errors)
}

/** Validation for a mission about to be proposed for approval: structural rules plus the proposal gate. */
export function validateMissionForProposal(value: unknown): ValidationResult<MissionPacket> {
  const errors: Errors = []
  const mission = checkMissionPacket(value, '$', errors)
  if (mission !== undefined) {
    readString(mission.goal, '$.goal', errors, { nonEmpty: true, notGeneric: true })
    if (Array.isArray(mission.scope)) {
      if (mission.scope.length === 0) {
        errors.push('$.scope: must not be empty')
      }
      readRepoPaths(mission.scope, '$.scope', errors, { allowLineRange: false, allowGlobs: false })
    }
    if (Array.isArray(mission.non_goals) && mission.non_goals.length === 0) {
      errors.push('$.non_goals: must not be empty')
    }
    if (Array.isArray(mission.open_questions) && mission.open_questions.length > 0) {
      errors.push(`$.open_questions: ${mission.open_questions.length} open question(s) must be resolved before proposal`)
    }
  }
  return result(value, errors)
}

// ---------------------------------------------------------------------------------------------
// ScoutReport

export type ScoutReport = {
  answer: string
  /** Canonical repo paths; `:start-end` ranges allowed. */
  relevant_files: string[]
  existing_patterns: string[]
  unknowns: string[]
}

export function validateScoutReport(value: unknown): ValidationResult<ScoutReport> {
  const errors: Errors = []
  const report = readObject(value, '$', errors, ['answer', 'relevant_files', 'existing_patterns', 'unknowns'])
  if (report !== undefined) {
    const answer = readString(report.answer, '$.answer', errors, { nonEmpty: true, notGeneric: true })
    const files = readRepoPaths(report.relevant_files, '$.relevant_files', errors, {
      allowLineRange: true,
      allowGlobs: false,
    })
    const patterns = readStringArray(report.existing_patterns, '$.existing_patterns', errors, { item: { nonEmpty: true } })
    const unknowns = readStringArray(report.unknowns, '$.unknowns', errors, { item: { nonEmpty: true } })
    const chars = [answer ?? '', ...(files ?? []), ...(patterns ?? []), ...(unknowns ?? [])].reduce(
      (sum, text) => sum + text.length,
      0,
    )
    const tokens = Math.ceil(chars / 4)
    if (chars > SCOUT_REPORT_MAX_CHARS || tokens > SCOUT_REPORT_MAX_TOKENS) {
      errors.push(
        `$: scout report is ${chars} chars (~${tokens} tokens), over the ${SCOUT_REPORT_MAX_CHARS}-char / ${SCOUT_REPORT_MAX_TOKENS}-token budget`,
      )
    }
  }
  return result(value, errors)
}

// ---------------------------------------------------------------------------------------------
// TaskPacket

export type TaskPacket = {
  task_id: string
  /** Human-readable, single line, 5..90 characters, not a placeholder. */
  title: string
  worker_id: string
  tier: WorkerTier
  /** Canonical repo-relative worktree path. */
  worktree: string
  /** Canonical repo paths; `:start-end` ranges allowed. */
  read_only_refs: string[]
  /** Canonical repo paths; no ranges, no globs. Empty for Haiku (read-only tier). */
  edit_targets: string[]
  exclusive_resources?: string[]
  depends_on: string[]
  satisfies_outcomes: string[]
  produces_proofs: string[]
  contract: string
  /** Required for Sonnet; may be empty for Haiku. */
  verify_cmd: string
  receipt_hash: string
  /** How the worker proves the change; absent means "feature". Not a budget field: receipts ignore it. */
  task_mode?: TaskMode
  /** The public interface the tests cross (API, CLI, endpoint, package boundary); <= 160 chars, one line. */
  test_seam?: string
  /** v0.1.16 Michelin: the task's SpecCard (dynamic turn-1 context, counted by measure-task; not a budget field). */
  spec_card?: SpecCard
  /**
   * v0.1.17: the line windows a task edits in a large file (keys are edit_targets). measure-task
   * charges the padded windows instead of the whole file and the receipt binds them (edit_slices_sha256).
   */
  edit_slices?: EditSlices
}

// ---------------------------------------------------------------------------------------------
// SpecCard (v0.1.16 Michelin orchestrator): the verbatim, testable shape of one task

export type SpecCardPlaybook = 'bugfix' | 'feature' | 'refactor' | 'migration' | 'devops'
export type SpecCardDoorType = 'two_way' | 'one_way'
export type SpecCardBoundaryKind = 'on_point' | 'off_point'
/** v0.1.16 audit: `kind` (any case) marks the row's side of a threshold (else an on_point/off_point token anywhere in the row). */
export type SpecCardBoundary = { case: string; input: string; expected: string; kind?: SpecCardBoundaryKind }
export type SpecCardSeam = { upstream_files: string[]; invariant: string }
/**
 * FIX-LIVE-2: the seam_contract shape, word for word in the orchestrator prompt (rule 2c), the
 * PLAN_CHECK_MISSING_SEAM message and the one hint line a wrong seam_contract is refused with.
 */
export const SPEC_CARD_SEAM_FILE_PLACEHOLDER = '<repo path>'
export const SPEC_CARD_SEAM_INVARIANT_PLACEHOLDER = '<one line>'
export const SPEC_CARD_SEAM_SHAPE = JSON.stringify({ upstream_files: [SPEC_CARD_SEAM_FILE_PLACEHOLDER], invariant: SPEC_CARD_SEAM_INVARIANT_PLACEHOLDER })
export type SpecCard = {
  /** Why the task exists, <= 140 chars. */
  why: string
  playbook: SpecCardPlaybook
  /** one_way: hard to reverse (money, schema, auth, public exports, deletes, prod deploys). */
  door_type: SpecCardDoorType
  /** <= 280 chars; required on feature and migration. */
  data_shape?: string
  /** Strings the code must carry byte for byte (headers, codes, keys). */
  verbatim_literals: string[]
  /**
   * Threshold logic carries an on_point row and a different off_point row (`kind`, or on_point / on-point /
   * on point anywhere in case/input/expected), or >= 2 rows with different inputs and different expected outcomes.
   */
  boundary_matrix: SpecCardBoundary[]
  /** Every error class, ending with an `otherwise:` rule. */
  error_partition: string[]
  /** The upstream contract a later-wave task builds on. */
  seam_contract?: SpecCardSeam
  /** true lets the task grow a > 500-line file by > 150 lines (the in-loop LINT_GOD_FILE_GROWTH waiver). */
  allow_large_file?: boolean
}

export const SPEC_CARD_PLAYBOOKS: readonly SpecCardPlaybook[] = ['bugfix', 'feature', 'refactor', 'migration', 'devops']
export const SPEC_CARD_DOOR_TYPES: readonly SpecCardDoorType[] = ['two_way', 'one_way']
export const SPEC_CARD_BOUNDARY_KINDS: readonly SpecCardBoundaryKind[] = ['on_point', 'off_point']

/**
 * v0.1.16 audit (W1-A F17): the side a whole boundary value names: on_point, on-point, on point or
 * bare on (and the off forms), trimmed, any case. planCheck and the validator share it.
 */
export function boundarySideOf(value: unknown): 'on' | 'off' | undefined {
  if (typeof value !== 'string') return undefined
  const side = /^(on|off)(?:[ _-]?point)?$/.exec(value.trim().replace(/\s+/g, ' ').toLowerCase())?.[1]
  return side === 'on' || side === 'off' ? side : undefined
}
export const SPEC_CARD_WHY_MAX_CHARS = 140
/** The playbooks a spec_card must carry a data_shape on. */
export const SPEC_CARD_DATA_SHAPE_PLAYBOOKS: readonly SpecCardPlaybook[] = ['feature', 'migration']
/**
 * FIX-LIVE-2b: the spec_card field rules otherwise learned only by refusal (playbook enum, why cap,
 * where data_shape is required), built from the constants checkSpecCard enforces, quoted in rule 2c.
 */
export const SPEC_CARD_PROMPT_FIELDS = `why (<= ${SPEC_CARD_WHY_MAX_CHARS} chars), playbook (${SPEC_CARD_PLAYBOOKS.join('|')}), door_type, data_shape (required for ${SPEC_CARD_DATA_SHAPE_PLAYBOOKS.join(' and ')})`
export const SPEC_CARD_DATA_SHAPE_MAX_CHARS = 280
export const SPEC_CARD_ITEM_MAX_CHARS = 200
export const SPEC_CARD_MAX_ITEMS = 16
const SPEC_CARD_FIELDS = ['why', 'playbook', 'door_type', 'verbatim_literals', 'boundary_matrix', 'error_partition'] as const
const ONE_LINE = /^[^\x00-\x1f\x7f]*$/

function readSpecLine(value: unknown, path: string, errors: Errors, max: number): string | undefined {
  const text = readString(value, path, errors, { nonEmpty: true, maxLength: max })
  if (text !== undefined && !ONE_LINE.test(text)) errors.push(`${path}: must be one line with no control characters`)
  return text
}

function readSpecList(value: unknown, path: string, errors: Errors): string[] | undefined {
  const list = readStringArray(value, path, errors, { unique: true, item: { nonEmpty: true, maxLength: SPEC_CARD_ITEM_MAX_CHARS } })
  if (list !== undefined && list.length > SPEC_CARD_MAX_ITEMS) errors.push(`${path}: at most ${SPEC_CARD_MAX_ITEMS} items, got ${list.length}`)
  list?.forEach((item, index) => {
    if (!ONE_LINE.test(item)) errors.push(`${path}[${index}]: must be one line with no control characters`)
  })
  return list
}

function checkSpecCard(value: unknown, path: string, errors: Errors): void {
  const start = errors.length
  const card = readObject(value, path, errors, SPEC_CARD_FIELDS, ['data_shape', 'seam_contract', 'allow_large_file'])
  if (card === undefined) return
  if (card.allow_large_file !== undefined) readBoolean(card.allow_large_file, child(path, 'allow_large_file'), errors)
  readSpecLine(card.why, child(path, 'why'), errors, SPEC_CARD_WHY_MAX_CHARS)
  const playbook = readEnum(card.playbook, child(path, 'playbook'), errors, SPEC_CARD_PLAYBOOKS)
  readEnum(card.door_type, child(path, 'door_type'), errors, SPEC_CARD_DOOR_TYPES)
  if (card.data_shape !== undefined) readSpecLine(card.data_shape, child(path, 'data_shape'), errors, SPEC_CARD_DATA_SHAPE_MAX_CHARS)
  else if (playbook !== undefined && SPEC_CARD_DATA_SHAPE_PLAYBOOKS.includes(playbook)) errors.push(`${child(path, 'data_shape')}: required on a ${playbook} playbook`)
  readSpecList(card.verbatim_literals, child(path, 'verbatim_literals'), errors)
  readSpecList(card.error_partition, child(path, 'error_partition'), errors)
  const rows = readArray(card.boundary_matrix, child(path, 'boundary_matrix'), errors)
  if (rows !== undefined && rows.length > SPEC_CARD_MAX_ITEMS) errors.push(`${child(path, 'boundary_matrix')}: at most ${SPEC_CARD_MAX_ITEMS} rows, got ${rows.length}`)
  rows?.forEach((row, index) => {
    const at = `${child(path, 'boundary_matrix')}[${index}]`
    const entry = readObject(row, at, errors, ['case', 'input', 'expected'], ['kind'])
    if (entry === undefined) return
    for (const key of ['case', 'input', 'expected'] as const) readSpecLine(entry[key], `${at}.${key}`, errors, SPEC_CARD_ITEM_MAX_CHARS)
    // v0.1.16 audit (W1-A F6, F17): kind is any spelling boundarySideOf reads (ON_POINT, on-point, off).
    if (entry.kind !== undefined) {
      const side = boundarySideOf(entry.kind)
      readEnum(side === undefined ? entry.kind : `${side}_point`, `${at}.kind`, errors, SPEC_CARD_BOUNDARY_KINDS)
    }
  })
  if (card.seam_contract !== undefined) {
    const at = child(path, 'seam_contract')
    const before = errors.length
    const seam = readObject(card.seam_contract, at, errors, ['upstream_files', 'invariant'])
    if (seam !== undefined) {
      const files = readRepoPaths(seam.upstream_files, `${at}.upstream_files`, errors, { allowLineRange: false, allowGlobs: false }, { nonEmpty: true })
      if (files !== undefined && files.length > 8) errors.push(`${at}.upstream_files: at most 8 files, got ${files.length}`)
      // FIX-LIVE-2b: the shape's own placeholders, copied literally, are refused here, not a turn later at plan_waves.
      if (Array.isArray(seam.upstream_files)) seam.upstream_files.forEach((file: unknown, index) => {
        if (typeof file === 'string' && file.includes(SPEC_CARD_SEAM_FILE_PLACEHOLDER)) errors.push(`${at}.upstream_files[${index}]: "${SPEC_CARD_SEAM_FILE_PLACEHOLDER}" is the shape's placeholder: name the upstream task's source file this task relies on`)
      })
      const invariant = readSpecLine(seam.invariant, `${at}.invariant`, errors, SPEC_CARD_DATA_SHAPE_MAX_CHARS)
      if (invariant?.includes(SPEC_CARD_SEAM_INVARIANT_PLACEHOLDER)) errors.push(`${at}.invariant: "${SPEC_CARD_SEAM_INVARIANT_PLACEHOLDER}" is the shape's placeholder: state the upstream contract this task relies on`)
    }
    // FIX-LIVE-2: one hint line with the expected shape, first among the card's errors, so it
    // survives the tool result's clip to the first few details; the per-field errors stay.
    if (errors.length > before) errors.splice(start, 0, `${at}: expected ${SPEC_CARD_SEAM_SHAPE}`)
  }
}

export function validateSpecCard(value: unknown): ValidationResult<SpecCard> {
  const errors: Errors = []
  checkSpecCard(value, '$', errors)
  return result(value, errors)
}

export type TaskMode = 'feature' | 'bugfix' | 'refactor' | 'wiring'
export const TASK_MODES: readonly TaskMode[] = ['feature', 'bugfix', 'refactor', 'wiring']
export const DEFAULT_TASK_MODE: TaskMode = 'feature'
export const TEST_SEAM_MAX_CHARS = 160

/** A packet's task_mode, "feature" when the orchestrator left it out. */
export function taskModeOf(task: Pick<TaskPacket, 'task_mode'>): TaskMode {
  return task.task_mode ?? DEFAULT_TASK_MODE
}

export const WORKER_TIERS: readonly WorkerTier[] = ['haiku', 'sonnet']
export const TASK_TITLE_MIN_CHARS = 5
export const TASK_TITLE_MAX_CHARS = 90

/** A task title the person reads in the pane: one line, 5..90 characters, at least 5 of them visible, no placeholder. */
function readTaskTitle(value: unknown, path: string, errors: Errors): string | undefined {
  const title = readString(value, path, errors, {
    nonEmpty: true,
    notGeneric: true,
    minNonWhitespace: TASK_TITLE_MIN_CHARS,
    maxLength: TASK_TITLE_MAX_CHARS,
  })
  if (title !== undefined && /[\x00-\x1f\x7f]/.test(title)) {
    errors.push(`${path}: must be one line with no control characters`)
  }
  if (title !== undefined && title !== title.trim()) {
    errors.push(`${path}: has leading or trailing whitespace`)
  }
  return title
}

const TASK_FIELDS = [
  'task_id',
  'title',
  'worker_id',
  'tier',
  'worktree',
  'read_only_refs',
  'edit_targets',
  'depends_on',
  'satisfies_outcomes',
  'produces_proofs',
  'contract',
  'verify_cmd',
  'receipt_hash',
] as const

function checkTaskPacket(value: unknown, path: string, errors: Errors): void {
  const task = readObject(value, path, errors, TASK_FIELDS, ['exclusive_resources', 'task_mode', 'test_seam', 'spec_card', 'edit_slices'])
  if (task === undefined) return
  const taskId = readString(task.task_id, child(path, 'task_id'), errors, { pattern: TOKEN_ID, patternName: 'task id' })
  readTaskTitle(task.title, child(path, 'title'), errors)
  readString(task.worker_id, child(path, 'worker_id'), errors, { pattern: TOKEN_ID, patternName: 'worker id' })
  const tier = readEnum(task.tier, child(path, 'tier'), errors, WORKER_TIERS)
  if (task.worktree !== undefined) {
    readRepoPath(task.worktree, child(path, 'worktree'), errors, { allowLineRange: false, allowGlobs: false })
  }
  readRepoPaths(task.read_only_refs, child(path, 'read_only_refs'), errors, { allowLineRange: true, allowGlobs: false })
  readRepoPaths(task.edit_targets, child(path, 'edit_targets'), errors, {
    allowLineRange: false,
    allowGlobs: false,
  })
  readStringArray(task.exclusive_resources, child(path, 'exclusive_resources'), errors, {
    unique: true,
    item: { nonEmpty: true },
  })
  const dependsOn = readStringArray(task.depends_on, child(path, 'depends_on'), errors, {
    unique: true,
    item: { pattern: TOKEN_ID, patternName: 'task id' },
  })
  readStringArray(task.satisfies_outcomes, child(path, 'satisfies_outcomes'), errors, {
    unique: true,
    item: { pattern: OC_ID, patternName: 'OC-* id' },
  })
  readStringArray(task.produces_proofs, child(path, 'produces_proofs'), errors, {
    unique: true,
    item: { pattern: PR_ID, patternName: 'PR-* id' },
  })
  readString(task.contract, child(path, 'contract'), errors, { nonEmpty: true, notGeneric: true })
  const verifyCmd = readString(task.verify_cmd, child(path, 'verify_cmd'), errors)
  readString(task.receipt_hash, child(path, 'receipt_hash'), errors, {
    pattern: HEX64,
    patternName: '64-char lowercase hex hash',
  })
  if (task.task_mode !== undefined) readEnum(task.task_mode, child(path, 'task_mode'), errors, TASK_MODES)
  if (task.test_seam !== undefined) {
    const seam = readString(task.test_seam, child(path, 'test_seam'), errors, { nonEmpty: true, maxLength: TEST_SEAM_MAX_CHARS })
    if (seam !== undefined && /[\x00-\x1f\x7f]/.test(seam)) errors.push(`${child(path, 'test_seam')}: must be one line with no control characters`)
  }
  if (task.spec_card !== undefined) checkSpecCard(task.spec_card, child(path, 'spec_card'), errors)
  if (task.edit_slices !== undefined) {
    const targets = Array.isArray(task.edit_targets) ? task.edit_targets.flatMap(item => {
      const parsed = normalizeRepoPath(item, { allowLineRange: false, allowGlobs: false })
      return parsed.ok ? [parsed.filePath] : []
    }) : undefined
    errors.push(...editSlicesErrors(task.edit_slices, child(path, 'edit_slices'), targets))
  }

  if (tier === 'haiku' && Array.isArray(task.edit_targets) && task.edit_targets.length > 0) {
    errors.push(`${path}.edit_targets: must be empty for tier "haiku" (read-only), got ${task.edit_targets.length}`)
  }
  if (tier === 'sonnet' && verifyCmd !== undefined && verifyCmd.trim() === '') {
    errors.push(`${path}.verify_cmd: must not be empty for tier "sonnet"`)
  }
  if (taskId !== undefined && dependsOn?.includes(taskId) === true) {
    errors.push(`${path}.depends_on: must not contain the task's own id ${JSON.stringify(taskId)}`)
  }
}

export function validateTaskPacket(value: unknown): ValidationResult<TaskPacket> {
  const errors: Errors = []
  checkTaskPacket(value, '$', errors)
  return result(value, errors)
}

// ---------------------------------------------------------------------------------------------
// ResultPacket

export type ResultStatus = 'DONE' | 'NEED_CONTEXT' | 'SOFT_CAPPED' | 'HARD_CAPPED' | 'FAILED'

export type VerifyOutcome = {
  /** Empty when nothing ran (then exit_code is null). */
  cmd: string
  exit_code: number | null
  passed: boolean
  summary: string
}

/**
 * A fixer's one-line answer to one review finding it was handed (v0.1.13): FIXED, or DISPUTED with
 * a citation the supervisor checks mechanically (`<relPath>:<line>` inside `_staging`, or a PR-* id).
 */
export type FixDisposition = { finding_id: string; action: 'FIXED' | 'DISPUTED'; ref: string; summary: string }
export const FIX_DISPOSITION_SUMMARY_MAX_CHARS = 100
export const FIX_DISPOSITION_REF_MAX_CHARS = 200
export const FIX_DISPOSITIONS_MAX = 12

export type ResultPacket = {
  task_id: string
  status: ResultStatus
  commit?: string
  files_changed: string[]
  verify: VerifyOutcome
  /** At most 600 chars (~150 tokens). */
  notes: string
  missing_files?: string[]
  log_ref: string
  /** Fix tasks only: one disposition per finding id the fixer was handed. */
  dispositions?: FixDisposition[]
  /** v0.1.16: one-line assumptions the worker made (surfaced to rev-wN). */
  assumptions?: string[]
  /** v0.1.16: one-line friction signals (contract gaps, seam surprises) for the post-wave seam check. */
  friction_signals?: string[]
}

export const RESULT_SIGNAL_MAX_ITEMS = 6
export const RESULT_SIGNAL_MAX_CHARS = 140

export const RESULT_STATUSES: readonly ResultStatus[] = ['DONE', 'NEED_CONTEXT', 'SOFT_CAPPED', 'HARD_CAPPED', 'FAILED']

function checkResultPacket(value: unknown, path: string, errors: Errors): void {
  const packet = readObject(
    value,
    path,
    errors,
    ['task_id', 'status', 'files_changed', 'verify', 'notes', 'log_ref'],
    ['commit', 'missing_files', 'dispositions', 'assumptions', 'friction_signals'],
  )
  if (packet === undefined) return
  for (const name of ['assumptions', 'friction_signals'] as const) {
    if (packet[name] === undefined) continue
    const list = readStringArray(packet[name], child(path, name), errors, { item: { maxLength: RESULT_SIGNAL_MAX_CHARS, pattern: /^[^\x00-\x1f\x7f]*$/, patternName: 'one line' } })
    if (list !== undefined && list.length > RESULT_SIGNAL_MAX_ITEMS) errors.push(`${path}.${name}: at most ${RESULT_SIGNAL_MAX_ITEMS} items`)
  }
  if (packet.dispositions !== undefined) {
    const list = readArray(packet.dispositions, child(path, 'dispositions'), errors)
    if (list !== undefined && list.length > FIX_DISPOSITIONS_MAX) errors.push(`${path}.dispositions: at most ${FIX_DISPOSITIONS_MAX} items`)
    list?.forEach((item, index) => {
      const at = `${path}.dispositions[${index}]`
      const entry = readObject(item, at, errors, ['finding_id', 'action', 'ref', 'summary'])
      if (entry === undefined) return
      readString(entry.finding_id, `${at}.finding_id`, errors, { pattern: FIX_REF_ID, patternName: 'OC-*/INV-*/PR-* or STD-<n> id' })
      readEnum(entry.action, `${at}.action`, errors, ['FIXED', 'DISPUTED'] as const)
      const ref = readString(entry.ref, `${at}.ref`, errors, { nonEmpty: true, maxLength: FIX_DISPOSITION_REF_MAX_CHARS })
      const summary = readString(entry.summary, `${at}.summary`, errors, { maxLength: FIX_DISPOSITION_SUMMARY_MAX_CHARS })
      for (const [name, text] of [['ref', ref], ['summary', summary]] as const) {
        if (text !== undefined && /[\x00-\x1f\x7f<>]/.test(text)) errors.push(`${at}.${name}: one line without < or >`)
      }
    })
  }
  readString(packet.task_id, child(path, 'task_id'), errors, { pattern: TOKEN_ID, patternName: 'task id' })
  const status = readEnum(packet.status, child(path, 'status'), errors, RESULT_STATUSES)
  const commit = readString(packet.commit, child(path, 'commit'), errors, {
    pattern: COMMIT_SHA,
    patternName: 'git commit sha (7-64 lowercase hex)',
  })
  const filesChanged = readRepoPaths(packet.files_changed, child(path, 'files_changed'), errors, {
    allowLineRange: false,
    allowGlobs: false,
  })
  const missingFiles =
    packet.missing_files === undefined
      ? undefined
      : readRepoPaths(packet.missing_files, child(path, 'missing_files'), errors, {
          allowLineRange: true,
          allowGlobs: false,
        })
  readString(packet.log_ref, child(path, 'log_ref'), errors, { nonEmpty: true })

  const notes = readString(packet.notes, child(path, 'notes'), errors)
  if (notes !== undefined && (notes.length > RESULT_NOTES_MAX_CHARS || estimateTokens(notes) > RESULT_NOTES_MAX_TOKENS)) {
    errors.push(
      `${path}.notes: ${notes.length} chars (~${estimateTokens(notes)} tokens) exceeds the ${RESULT_NOTES_MAX_CHARS}-char / ${RESULT_NOTES_MAX_TOKENS}-token cap`,
    )
  }

  const verifyPath = child(path, 'verify')
  const verify = readObject(packet.verify, verifyPath, errors, ['cmd', 'exit_code', 'passed', 'summary'])
  let passed: boolean | undefined
  let verifyCmd: string | undefined
  if (verify !== undefined) {
    verifyCmd = readString(verify.cmd, child(verifyPath, 'cmd'), errors)
    let exitCode: number | null | undefined
    if (verify.exit_code === null) {
      exitCode = null
    } else {
      exitCode = readInt(verify.exit_code, child(verifyPath, 'exit_code'), errors, { min: 0, max: 255 })
    }
    passed = readBoolean(verify.passed, child(verifyPath, 'passed'), errors)
    readString(verify.summary, child(verifyPath, 'summary'), errors)
    if (verifyCmd !== undefined && verifyCmd.trim() === '' && exitCode !== null && exitCode !== undefined) {
      errors.push(`${verifyPath}.exit_code: must be null when verify.cmd is empty (nothing ran)`)
    }
    if (verifyCmd !== undefined && verifyCmd.trim() !== '' && exitCode === null) {
      errors.push(`${verifyPath}.exit_code: must be an integer when verify.cmd ran`)
    }
    if (passed === true && typeof exitCode === 'number' && exitCode !== 0) {
      errors.push(`${verifyPath}.passed: true contradicts exit_code ${exitCode}`)
    }
  }

  if (status === 'NEED_CONTEXT' && (missingFiles === undefined || missingFiles.length === 0)) {
    errors.push(`${path}.missing_files: must be a non-empty list when status is "NEED_CONTEXT"`)
  }
  if (status === 'DONE') {
    if (passed !== true) {
      errors.push(`${path}.verify.passed: must be true when status is "DONE"`)
    }
    if (filesChanged !== undefined && filesChanged.length > 0) {
      if (commit === undefined) {
        errors.push(`${path}.commit: required when status is "DONE" and files_changed is non-empty`)
      }
      if (verifyCmd !== undefined && verifyCmd.trim() === '') {
        errors.push(`${path}.verify.cmd: must not be empty when status is "DONE" and files_changed is non-empty`)
      }
    }
  }
}

export function validateResultPacket(value: unknown): ValidationResult<ResultPacket> {
  const errors: Errors = []
  checkResultPacket(value, '$', errors)
  return result(value, errors)
}

// ---------------------------------------------------------------------------------------------
// ReviewPacket

export type MatrixStatus = 'PASS' | 'FAIL' | 'UNPROVEN'
export type MatrixEntry = { id: string; status: MatrixStatus; evidence: string }
/** `outcome_id` names the OC-*, INV-* or PR-* id a fix restores, or `STD-<n>`: standards_findings[n - 1]. */
export type ReviewFix = { outcome_id: string; file: string; line?: number; issue: string; required_fix: string }
export type ReviewAxisVerdict = 'PASS' | 'FAIL'

export type ReviewPacket = {
  verdict: 'PASS' | 'FAIL'
  outcome_matrix: MatrixEntry[]
  invariant_matrix: MatrixEntry[]
  proof_matrix: MatrixEntry[]
  fixes: ReviewFix[]
  summary: string
  /**
   * Axis 1, strict OC-* / INV-* / PR-* compliance. Axis 2, engineering standards: tests cross only
   * the agreed test_seam, no mocks of the repo's own modules, no tautological tests, no
   * pass-through bloat, repo lessons respected. The axes are never blended: the wave passes only
   * when both are PASS (reviewFailureReasons). Optional so packets written before 0.1.12 still
   * parse; a packet without them never passes the gate.
   */
  spec_verdict?: ReviewAxisVerdict
  standards_verdict?: ReviewAxisVerdict
  standards_findings?: string[]
}

export const MATRIX_STATUSES: readonly MatrixStatus[] = ['PASS', 'FAIL', 'UNPROVEN']
export const REVIEW_AXIS_VERDICTS: readonly ReviewAxisVerdict[] = ['PASS', 'FAIL']
export const STANDARDS_FINDINGS_MAX = 20
export const STANDARDS_FINDING_MAX_CHARS = 400
const FIX_REF_ID = /^(?:(?:OC|INV|PR)-[A-Za-z0-9][A-Za-z0-9_-]*|STD-[1-9][0-9]*)$/

export function validateReviewPacket(value: unknown): ValidationResult<ReviewPacket> {
  const errors: Errors = []
  const packet = readObject(
    value,
    '$',
    errors,
    ['verdict', 'outcome_matrix', 'invariant_matrix', 'proof_matrix', 'fixes', 'summary'],
    ['spec_verdict', 'standards_verdict', 'standards_findings'],
  )
  if (packet !== undefined) {
    const verdict = readEnum(packet.verdict, '$.verdict', errors, ['PASS', 'FAIL'] as const)
    const specVerdict = packet.spec_verdict === undefined ? undefined : readEnum(packet.spec_verdict, '$.spec_verdict', errors, REVIEW_AXIS_VERDICTS)
    const standardsVerdict = packet.standards_verdict === undefined ? undefined : readEnum(packet.standards_verdict, '$.standards_verdict', errors, REVIEW_AXIS_VERDICTS)
    const findings =
      packet.standards_findings === undefined
        ? undefined
        : readStringArray(packet.standards_findings, '$.standards_findings', errors, { item: { nonEmpty: true, maxLength: STANDARDS_FINDING_MAX_CHARS } })
    if (findings !== undefined && findings.length > STANDARDS_FINDINGS_MAX) errors.push(`$.standards_findings: at most ${STANDARDS_FINDINGS_MAX} items, got ${findings.length}`)
    if ((packet.standards_verdict === undefined) !== (packet.standards_findings === undefined)) {
      errors.push('$.standards_findings: standards_verdict and standards_findings come together')
    }
    if (standardsVerdict === 'FAIL' && findings !== undefined && findings.length === 0) {
      errors.push('$.standards_findings: standards_verdict "FAIL" requires at least one finding')
    }
    for (const [name, axis] of [['spec_verdict', specVerdict], ['standards_verdict', standardsVerdict]] as const) {
      if (axis === 'FAIL' && Array.isArray(packet.fixes) && packet.fixes.length === 0) errors.push(`$.fixes: ${name} "FAIL" requires at least one fix`)
    }
    const matrices: [string, RegExp, string][] = [
      ['outcome_matrix', OC_ID, 'OC-* id'],
      ['invariant_matrix', INV_ID, 'INV-* id'],
      ['proof_matrix', PR_ID, 'PR-* id'],
    ]
    for (const [name, pattern, patternName] of matrices) {
      const list = readArray(packet[name], `$.${name}`, errors)
      const seen = new Map<string, number>()
      list?.forEach((item, index) => {
        const itemPath = `$.${name}[${index}]`
        const entry = readObject(item, itemPath, errors, ['id', 'status', 'evidence'])
        if (entry === undefined) return
        const id = readString(entry.id, `${itemPath}.id`, errors, { pattern, patternName })
        if (id !== undefined) {
          const first = seen.get(id)
          if (first !== undefined) {
            errors.push(`${itemPath}.id: duplicate id ${JSON.stringify(id)} (also at $.${name}[${first}])`)
          } else {
            seen.set(id, index)
          }
        }
        readEnum(entry.status, `${itemPath}.status`, errors, MATRIX_STATUSES)
        readString(entry.evidence, `${itemPath}.evidence`, errors, { nonEmpty: true })
      })
    }
    const fixes = readArray(packet.fixes, '$.fixes', errors)
    fixes?.forEach((item, index) => {
      const itemPath = `$.fixes[${index}]`
      const fix = readObject(item, itemPath, errors, ['outcome_id', 'file', 'issue', 'required_fix'], ['line'])
      if (fix === undefined) return
      const ref = readString(fix.outcome_id, `${itemPath}.outcome_id`, errors, {
        pattern: FIX_REF_ID,
        patternName: 'OC-*/INV-*/PR-* or STD-<n> id',
      })
      if (ref?.startsWith('STD-') === true && Number(ref.slice(4)) > (findings?.length ?? 0)) {
        errors.push(`${itemPath}.outcome_id: ${ref} names no standards_findings entry`)
      }
      if (fix.file !== undefined) {
        readRepoPath(fix.file, `${itemPath}.file`, errors, { allowLineRange: false, allowGlobs: false })
      }
      readInt(fix.line, `${itemPath}.line`, errors, { min: 1 })
      readString(fix.issue, `${itemPath}.issue`, errors, { nonEmpty: true })
      readString(fix.required_fix, `${itemPath}.required_fix`, errors, { nonEmpty: true, notGeneric: true })
    })
    if (verdict === 'FAIL' && Array.isArray(packet.fixes) && packet.fixes.length === 0) {
      errors.push('$.fixes: verdict "FAIL" requires at least one fix')
    }
    readString(packet.summary, '$.summary', errors, { nonEmpty: true })
  }
  return result(value, errors)
}

/** How the tolerant reader saw a reviewer's packet (FEAT-24, v0.1.16). */
export type ReviewNormalization = {
  /** A packet `validateReviewPacket` accepts with every required id present and no malformed row. */
  ok: boolean
  /** The routed packet, when its non-matrix fields validate (even if ids are missing). */
  packet?: ReviewPacket
  /** Required ids with no valid row anywhere. */
  missing: string[]
  /** Ids (or `$.<matrix>[n]` for a row with no id) whose row lacks an explicit verdict or evidence. */
  malformed: string[]
  /** Canonical-looking ids the anchor does not pin: flagged and dropped, never counted. */
  unknown: string[]
  /** Ids given conflicting verdicts by duplicate rows: forced FAIL (fail-closed). */
  conflicts: string[]
  /** v0.1.16: rows for outcomes a later wave delivers (any status, DEFERRED / PENDING included): dropped, never judged. */
  deferred: string[]
  /** Ids found in another id family's table and moved to their own. */
  rerouted: string[]
  /** Field errors outside the three matrices (verdict, fixes, summary, ...). */
  errors: string[]
  /** Every valid row, routed and de-duplicated, in table order (a repair keeps these). */
  rows: MatrixEntry[]
}

/** FIX-LIVE-1c: the review packet's top-level verdict fields, read by `readReviewVerdict`. */
const REVIEW_VERDICT_FIELDS = ['verdict', 'spec_verdict', 'standards_verdict'] as const

/** FIX-LIVE-1c: the nine top-level fields of a `ReviewPacket`; a repair key outside them is dropped. */
const REVIEW_PACKET_FIELDS: ReadonlySet<string> = new Set([
  'verdict', 'spec_verdict', 'standards_verdict', 'standards_findings', 'outcome_matrix', 'invariant_matrix', 'proof_matrix', 'fixes', 'summary',
])

/**
 * FIX-LIVE-1c, FIX-LIVE-1d: a top-level verdict as the tolerant reader sees it. The value is trimmed
 * and must then be printable ASCII (so "paß" or "ſ" can never fold into PASS); it is upper-cased.
 * Exactly PASS or PASSED is PASS. A leading word FAIL, FAILED, REJECT, REJECTED or BLOCKED
 * ("FAIL: x", "FAILED (2 issues)") is FAIL. Anything else ("PASS (no blockers)", "NOT FAILED",
 * "UNBLOCKED", non-ASCII) is returned unchanged, so validation names it broken and a repair may
 * supply it: a guessed FAIL with no fix would deadlock the review (liveness).
 */
export function readReviewVerdict(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!/^[\x20-\x7e]*$/.test(trimmed)) return value
  const word = trimmed.toUpperCase()
  if (word === 'PASS' || word === 'PASSED') return 'PASS'
  if (/^(?:FAIL|FAILED|REJECT|REJECTED|BLOCKED)\b/.test(word)) return 'FAIL'
  return value
}

/**
 * FIX-LIVE-1d: one bounded clause per top-level verdict of `first` that was not given as is: one
 * coerced by more than trim and case (`verdict "FAIL: x" read as FAIL`), or one left broken and
 * then supplied by a repair (`verdict "PASS (no blockers)" unrecognised; repair supplied PASS`).
 */
export function reviewVerdictNotes(first: unknown, final?: unknown): string[] {
  if (!isRecord(first)) return []
  const shown = (value: unknown) => {
    const text = typeof value === 'string' ? value : String(JSON.stringify(value))
    return JSON.stringify(text.length > 40 ? `${text.slice(0, 39)}…` : text)
  }
  const notes: string[] = []
  for (const field of REVIEW_VERDICT_FIELDS) {
    const raw = first[field]
    if (raw === undefined) continue
    const read = readReviewVerdict(raw)
    if (read === 'PASS' || read === 'FAIL') {
      if (typeof raw === 'string' && raw.trim().toUpperCase() !== read) notes.push(`${field} ${shown(raw)} read as ${read}`)
    } else if (isRecord(final) && final[field] !== undefined) {
      notes.push(`${field} ${shown(raw)} unrecognised; repair supplied ${shown(final[field]).slice(1, -1)}`)
    }
  }
  return notes
}

/** FIX-LIVE-1c: a packet's verdict fields read by `readReviewVerdict` (other fields as they are). */
function withReadVerdicts(packet: Record<string, unknown>): Record<string, unknown> {
  const out = { ...packet }
  for (const field of REVIEW_VERDICT_FIELDS) if (Object.hasOwn(out, field) && out[field] !== undefined) out[field] = readReviewVerdict(out[field])
  return out
}

const MATRIX_FAMILIES: readonly (readonly ['outcome_matrix' | 'invariant_matrix' | 'proof_matrix', RegExp])[] = [
  ['outcome_matrix', OC_ID],
  ['invariant_matrix', INV_ID],
  ['proof_matrix', PR_ID],
]

/**
 * The tolerant, zero-trust reader of a reviewer's packet (FEAT-24): every OC-*, INV-* and PR-*
 * row is routed to its own table by its id prefix, whichever table the reviewer put it in. A row
 * counts only with an explicit PASS / FAIL / UNPROVEN status (case-insensitive) and non-empty
 * evidence. Duplicate rows for one id collapse when they agree and fail closed (FAIL) when they
 * do not; an id the anchor does not pin (`knownIds`) is flagged and dropped, so it can never
 * stand in for a missing one. The non-matrix fields still pass `validateReviewPacket` as is.
 */
export function normalizeReviewPacket(value: unknown, options: { requiredIds: readonly string[]; knownIds: readonly string[]; deferredIds?: readonly string[] }): ReviewNormalization {
  const out: ReviewNormalization = { ok: false, missing: [], malformed: [], unknown: [], conflicts: [], deferred: [], rerouted: [], errors: [], rows: [] }
  const deferredIds = new Set((options.deferredIds ?? []).filter(id => !options.requiredIds.includes(id)))
  if (!isRecord(value)) {
    out.errors.push(`$: expected a JSON object, got ${describe(value)}`)
    out.missing = [...options.requiredIds]
    return out
  }
  const known = new Set(options.knownIds)
  const byId = new Map<string, MatrixEntry>()
  const order: string[] = []
  const flag = (list: string[], item: string) => (list.includes(item) ? undefined : list.push(item))
  for (const [table] of MATRIX_FAMILIES) {
    const list = value[table]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      out.errors.push(`$.${table}: expected array, got ${describe(list)}`)
      continue
    }
    list.forEach((item, index) => {
      const at = `$.${table}[${index}]`
      const id = isRecord(item) && typeof item.id === 'string' ? item.id.trim() : ''
      const family = MATRIX_FAMILIES.find(([, pattern]) => pattern.test(id))
      if (id === '' || !isRecord(item)) return void flag(out.malformed, at)
      if (family === undefined) return void flag(out.unknown, id)
      if (deferredIds.has(id)) return void flag(out.deferred, id)
      const status = typeof item.status === 'string' ? item.status.trim().toUpperCase() : ''
      const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
      if (!(MATRIX_STATUSES as readonly string[]).includes(status) || evidence === '') return void flag(out.malformed, id)
      if (!known.has(id)) return void flag(out.unknown, id)
      if (family[0] !== table) flag(out.rerouted, id)
      const entry: MatrixEntry = { id, status: status as MatrixStatus, evidence }
      const prior = byId.get(id)
      if (prior === undefined) {
        byId.set(id, entry)
        order.push(id)
      } else if (prior.status !== entry.status) {
        flag(out.conflicts, id)
        byId.set(id, { id, status: 'FAIL', evidence: `conflicting verdicts for ${id}: ${prior.status} and ${entry.status}` })
      }
    })
  }
  out.rows = order.map(id => byId.get(id) as MatrixEntry)
  out.missing = options.requiredIds.filter(id => !byId.has(id))
  const tableOf = (table: string) => out.rows.filter(entry => MATRIX_FAMILIES.find(([name]) => name === table)?.[1].test(entry.id) === true)
  const routed = { ...withReadVerdicts(value), outcome_matrix: tableOf('outcome_matrix'), invariant_matrix: tableOf('invariant_matrix'), proof_matrix: tableOf('proof_matrix') }
  const checked = validateReviewPacket(routed)
  if (checked.ok) out.packet = checked.value
  else out.errors.push(...checked.errors)
  out.ok = out.packet !== undefined && out.missing.length === 0 && out.malformed.length === 0 && out.errors.length === 0
  return out
}

/** Every row of a packet's three matrices, in table order. */
function matrixRowsOf(packet: unknown): unknown[] {
  return isRecord(packet) ? MATRIX_FAMILIES.flatMap(([table]) => (Array.isArray(packet[table]) ? (packet[table] as unknown[]) : [])) : []
}

const rowIdOf = (row: unknown): string => (isRecord(row) && typeof row.id === 'string' ? row.id.trim() : '')

/** What the first packet (or the packet left by an earlier repair) is judged by in a merge. */
export type ReviewRepairBase = Pick<ReviewNormalization, 'rows' | 'malformed' | 'conflicts' | 'errors'>

/**
 * FIX-LIVE-1b: the ids whose first row stands against a repair: a valid row that is neither
 * malformed elsewhere in the packet (the engine asked for it again) nor a conflicting duplicate.
 */
function keptRepairIds(base: ReviewRepairBase): Set<string> {
  const asked = new Set([...base.malformed, ...base.conflicts])
  return new Set(base.rows.map(entry => entry.id).filter(id => !asked.has(id)))
}

/** FIX-LIVE-1b: a non-matrix field the first packet already gave validly; a repair cannot replace it. */
function fieldStands(first: Record<string, unknown>, base: ReviewRepairBase, field: string): boolean {
  if (!Object.hasOwn(first, field) || first[field] === undefined) return false
  const prefix = `$.${field}`
  return !base.errors.some(error => error.startsWith(prefix) && /^[.[:\s]|^$/.test(error.slice(prefix.length)))
}

const isMatrixField = (field: string) => MATRIX_FAMILIES.some(([table]) => table === field)

/** One repair row dropped because its id's first row stands: the kept status and what the repair said. */
export type RestatedRepairRow = { id: string; kept: MatrixStatus; discarded: string }

/**
 * What a merge discards of a repair: restated rows, top-level fields it may not override, and
 * (FIX-LIVE-1c) its keys outside the review packet's fields. Prototype names are never listed.
 */
export type ReviewRepairDiscards = { restated: RestatedRepairRow[]; fields: string[]; unknown: string[] }

/** FIX-LIVE-1c: a name `Object.prototype` carries (`constructor`, `__proto__`, ...): never merged, never noted. */
const isPrototypeName = (key: string) => key in Object.prototype

/** FIX-LIVE-1c: the repair's own top-level keys that are review packet fields (matrices excluded). */
const repairFieldsOf = (repair: Record<string, unknown>) => Object.keys(repair).filter(field => REVIEW_PACKET_FIELDS.has(field) && !isMatrixField(field))

/** FIX-LIVE-1c: a field's value as the reader compares it (verdicts read by `readReviewVerdict`). */
const comparable = (field: string, value: unknown) => JSON.stringify((REVIEW_VERDICT_FIELDS as readonly string[]).includes(field) ? readReviewVerdict(value) : value)

/**
 * FIX-LIVE-1b: what `mergeReviewRepair` will drop from this repair. `restated`: rows for ids whose
 * first row stands (`keptRepairIds`), de-duplicated in repair order, with the repair's status
 * (`malformed` when it gave none). `fields`: top-level fields the repair tried to change although
 * the first packet's value was present and not named broken (the first value stands).
 */
export function reviewRepairDiscards(first: unknown, base: ReviewRepairBase, repair: unknown): ReviewRepairDiscards {
  const firstRecord = isRecord(first) ? first : {}
  const kept = keptRepairIds(base)
  const byId = new Map<string, RestatedRepairRow>()
  for (const row of matrixRowsOf(repair)) {
    const id = rowIdOf(row)
    if (!kept.has(id)) continue
    const raw = isRecord(row) && typeof row.status === 'string' ? row.status.trim().toUpperCase() : ''
    const said = (MATRIX_STATUSES as readonly string[]).includes(raw) ? raw : 'malformed'
    const prior = byId.get(id)
    if (prior === undefined) byId.set(id, { id, kept: base.rows.find(entry => entry.id === id)?.status as MatrixStatus, discarded: said })
    else if (!prior.discarded.split('/').includes(said)) prior.discarded = `${prior.discarded}/${said}`
  }
  const fields = isRecord(repair)
    ? repairFieldsOf(repair).filter(field => fieldStands(firstRecord, base, field) && comparable(field, repair[field]) !== comparable(field, firstRecord[field]))
    : []
  const unknown = isRecord(repair) ? Object.keys(repair).filter(key => !REVIEW_PACKET_FIELDS.has(key) && !isPrototypeName(key)) : []
  return { restated: [...byId.values()], fields, unknown }
}

/** FIX-LIVE-1: the ids a schema repair restated although their first row stands (see `reviewRepairDiscards`). */
export function restatedRepairIds(base: ReviewRepairBase, repair: unknown): string[] {
  return reviewRepairDiscards(undefined, base, repair).restated.map(row => row.id)
}

/**
 * The packet a one-turn schema repair leaves (FIX-LIVE-1, FIX-LIVE-1b: a repair only fills gaps,
 * it never changes a verdict the first packet gave). Rows: the first packet's valid rows, then the
 * repair's rows for every id whose first row does not stand. An id the first packet gave validly
 * and also malformed, or as a conflicting duplicate, does not stand: the repair's row joins the
 * first one and the duplicate rule fails closed when they disagree. Top-level fields: the first
 * packet's, and the repair's only where the first packet's field was missing or named broken by
 * its validation (`$.<field>` errors). Malformed rows of the first packet are dropped.
 * FIX-LIVE-1c: only the repair's own keys among the review packet's fields are read; any other
 * key (an unknown field, a prototype name such as `constructor` or `__proto__`) is dropped.
 */
export function mergeReviewRepair(first: unknown, base: ReviewRepairBase, repair: unknown): Record<string, unknown> {
  const firstRecord = isRecord(first) ? first : {}
  const patch = isRecord(repair) ? repair : {}
  const kept = keptRepairIds(base)
  const rows = [...base.rows, ...matrixRowsOf(patch).filter(row => !kept.has(rowIdOf(row)))]
  const pick = (pattern: RegExp) => rows.filter(row => pattern.test(rowIdOf(row)))
  const other = rows.filter(row => !MATRIX_FAMILIES.some(([, pattern]) => pattern.test(rowIdOf(row))))
  const fills = Object.fromEntries(repairFieldsOf(patch).filter(field => !fieldStands(firstRecord, base, field)).map(field => [field, patch[field]]))
  return { ...firstRecord, ...fills, outcome_matrix: [...pick(OC_ID), ...other], invariant_matrix: pick(INV_ID), proof_matrix: pick(PR_ID) }
}

/**
 * Why a review cannot pass, mechanically: the reviewer's own FAIL, a spec or standards axis that
 * is not PASS (missing counts as not PASS), any required id missing from its matrix or not PASS
 * (FAIL or UNPROVEN), any matrix entry that FAILs, or no required ids. Empty means the review passes.
 */
export function reviewFailureReasons(packet: ReviewPacket, requiredIds: readonly string[]): string[] {
  const reasons: string[] = []
  if (packet.verdict !== 'PASS') {
    reasons.push(`reviewer verdict is ${packet.verdict}`)
  }
  // Two unblended axes: a PASS on one never masks a FAIL (or a silence) on the other.
  if (packet.spec_verdict !== 'PASS') {
    reasons.push(`spec axis: ${packet.spec_verdict === undefined ? 'spec_verdict missing' : `spec_verdict is ${packet.spec_verdict}`}`)
  }
  if (packet.standards_verdict !== 'PASS') {
    const first = packet.standards_findings?.[0]
    reasons.push(
      `standards axis: ${packet.standards_verdict === undefined ? 'standards_verdict missing' : `standards_verdict is ${packet.standards_verdict}`}${first === undefined ? '' : ` (${first})`}`,
    )
  }
  if (requiredIds.length === 0) {
    reasons.push('no required ids were given')
  }
  const matrixFor = (id: string): [string, MatrixEntry[]] | undefined => {
    if (id.startsWith('OC-')) return ['outcome_matrix', packet.outcome_matrix]
    if (id.startsWith('INV-')) return ['invariant_matrix', packet.invariant_matrix]
    if (id.startsWith('PR-')) return ['proof_matrix', packet.proof_matrix]
    return undefined
  }
  for (const id of requiredIds) {
    const matrix = matrixFor(id)
    if (matrix === undefined) {
      reasons.push(`${id}: not an OC-*, INV-* or PR-* id`)
      continue
    }
    const entry = matrix[1].find(candidate => candidate.id === id)
    if (entry === undefined) {
      reasons.push(`${id}: missing from ${matrix[0]}`)
    } else if (entry.status !== 'PASS') {
      reasons.push(`${id}: ${entry.status} in ${matrix[0]}`)
    }
  }
  const required = new Set(requiredIds)
  for (const entry of [...packet.outcome_matrix, ...packet.invariant_matrix, ...packet.proof_matrix]) {
    if (!required.has(entry.id) && entry.status === 'FAIL') {
      reasons.push(`${entry.id}: FAIL (not required, still blocks)`)
    }
  }
  return reasons
}

/** The verdict that counts: "FAIL" whenever `reviewFailureReasons` finds anything, even over a reviewer's PASS. */
export function computeEffectiveReviewVerdict(packet: ReviewPacket, requiredIds: readonly string[]): 'PASS' | 'FAIL' {
  return reviewFailureReasons(packet, requiredIds).length === 0 ? 'PASS' : 'FAIL'
}

// ---------------------------------------------------------------------------------------------
// Wave / task progress and the whole-run token ledger

export const WAVE_PHASES: readonly WavePhase[] = [
  'QUEUED',
  'CODING',
  'VERIFYING',
  'REVIEWING',
  'FIXING',
  'MERGING',
  'MERGED',
  'BLOCKED',
]
export const LEDGER_ROLES: readonly LedgerRole[] = ['scout', 'orchestrator', 'worker', 'fix_worker', 'reviewer']
export const LEDGER_TIERS: readonly LedgerTier[] = ['scout', 'haiku', 'sonnet', 'opus_orchestrator', 'opus_reviewer']
export const LEDGER_CAP_STATUSES: readonly LedgerCapStatus[] = ['OK', 'WARN', 'SOFT_CAPPED', 'HARD_CAPPED']
export const LEDGER_ACCOUNTING_SOURCES: readonly LedgerAccountingSource[] = [
  'LIVE_STREAM_ESTIMATE',
  'RECONCILED_MODEL_USAGE',
  'PARTIAL_ON_ABORT',
]
export const LEDGER_LIFECYCLE_STATUSES: readonly LedgerLifecycleStatus[] = [
  'ACTIVE',
  'DONE',
  'RETIRED',
  'SOFT_CAPPED',
  'HARD_CAPPED',
  'FAILED',
  'ABORTED',
]
export const LEDGER_TOKEN_FIELDS = [
  'fresh_input_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'output_tokens',
] as const satisfies readonly (keyof LedgerTokenCounts)[]

/** The most characters a task's `current_action` may hold on the board and in PROGRESS events. */
export const CURRENT_ACTION_MAX_CHARS = 120

/**
 * A `current_action` that always validates: control characters and newlines become spaces,
 * runs of whitespace collapse, and anything past CURRENT_ACTION_MAX_CHARS is cut with `…`.
 * Pure and deterministic, so a 500-char `node -e` verify_cmd can never fail a board write.
 */
export function clampCurrentAction(text: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = String(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
  if (flat.length <= CURRENT_ACTION_MAX_CHARS) return flat
  return `${flat.slice(0, CURRENT_ACTION_MAX_CHARS - 1).trimEnd()}…`
}
const MODEL_ID = /^claude-[a-z0-9-]+$/

/** The tiers each role may run at. */
const ROLE_TIERS: Readonly<Record<LedgerRole, readonly LedgerTier[]>> = {
  scout: ['scout'],
  orchestrator: ['opus_orchestrator'],
  reviewer: ['opus_reviewer'],
  worker: ['haiku', 'sonnet'],
  fix_worker: ['haiku', 'sonnet'],
}

/** Lifecycles an accounting source may carry: live estimates only while running, reconciled or partial only after. */
const SOURCE_LIFECYCLES: Readonly<Record<LedgerAccountingSource, readonly LedgerLifecycleStatus[]>> = {
  LIVE_STREAM_ESTIMATE: ['ACTIVE'],
  RECONCILED_MODEL_USAGE: ['DONE', 'RETIRED', 'SOFT_CAPPED', 'HARD_CAPPED', 'FAILED', 'ABORTED'],
  PARTIAL_ON_ABORT: ['HARD_CAPPED', 'FAILED', 'ABORTED'],
}

export function ledgerTierAllowedForRole(role: LedgerRole, tier: LedgerTier): boolean {
  return ROLE_TIERS[role].includes(tier)
}

export function accountingSourceAllows(source: LedgerAccountingSource, lifecycle: LedgerLifecycleStatus): boolean {
  return SOURCE_LIFECYCLES[source].includes(lifecycle)
}

function checkTokenCounts(value: unknown, path: string, errors: Errors): LedgerTokenCounts | undefined {
  const counts = readObject(value, path, errors, LEDGER_TOKEN_FIELDS)
  if (counts === undefined) return undefined
  let complete = true
  for (const key of LEDGER_TOKEN_FIELDS) {
    if (readInt(counts[key], `${path}.${key}`, errors, { min: 0 }) === undefined) complete = false
  }
  return complete ? (counts as LedgerTokenCounts) : undefined
}

function checkTaskProgressRecord(value: unknown, path: string, errors: Errors): void {
  const task = readObject(
    value,
    path,
    errors,
    [
      'task_id',
      'title',
      'wave',
      'worker_id',
      'tier',
      'depends_on',
      'satisfies_outcomes',
      'produces_proofs',
      'measured_initial_tokens',
      'status',
      'current_action',
      'turn',
      'max_turns',
      'step_context_tokens',
      'peak_step_context_tokens',
    ],
    ['current_file', 'door_type'],
  )
  if (task === undefined) return
  const taskId = readString(task.task_id, `${path}.task_id`, errors, { pattern: TOKEN_ID, patternName: 'task id' })
  if (task.door_type !== undefined) readEnum(task.door_type, `${path}.door_type`, errors, ['one_way'] as const)
  readTaskTitle(task.title, `${path}.title`, errors)
  readInt(task.wave, `${path}.wave`, errors, { min: 1 })
  readString(task.worker_id, `${path}.worker_id`, errors, { pattern: TOKEN_ID, patternName: 'worker id' })
  readEnum(task.tier, `${path}.tier`, errors, WORKER_TIERS)
  const dependsOn = readStringArray(task.depends_on, `${path}.depends_on`, errors, {
    unique: true,
    item: { pattern: TOKEN_ID, patternName: 'task id' },
  })
  if (taskId !== undefined && dependsOn?.includes(taskId) === true) {
    errors.push(`${path}.depends_on: must not contain the task's own id ${JSON.stringify(taskId)}`)
  }
  readStringArray(task.satisfies_outcomes, `${path}.satisfies_outcomes`, errors, {
    unique: true,
    item: { pattern: OC_ID, patternName: 'OC-* id' },
  })
  readStringArray(task.produces_proofs, `${path}.produces_proofs`, errors, {
    unique: true,
    item: { pattern: PR_ID, patternName: 'PR-* id' },
  })
  readInt(task.measured_initial_tokens, `${path}.measured_initial_tokens`, errors, { min: 0 })
  readEnum(task.status, `${path}.status`, errors, TASK_PROGRESS_STATUSES)
  readString(task.current_action, `${path}.current_action`, errors, { maxLength: CURRENT_ACTION_MAX_CHARS })
  if (task.current_file !== undefined) {
    readRepoPath(task.current_file, `${path}.current_file`, errors, { allowLineRange: true, allowGlobs: false })
  }
  const turn = readInt(task.turn, `${path}.turn`, errors, { min: 0 })
  const maxTurns = readInt(task.max_turns, `${path}.max_turns`, errors, { min: 1 })
  if (turn !== undefined && maxTurns !== undefined && turn > maxTurns) {
    errors.push(`${path}.turn: ${turn} exceeds max_turns ${maxTurns}`)
  }
  const step = readInt(task.step_context_tokens, `${path}.step_context_tokens`, errors, { min: 0 })
  const peak = readInt(task.peak_step_context_tokens, `${path}.peak_step_context_tokens`, errors, { min: 0 })
  if (step !== undefined && peak !== undefined && peak < step) {
    errors.push(`${path}.peak_step_context_tokens: ${peak} is below step_context_tokens ${step}`)
  }
}

export function validateTaskProgressRecord(value: unknown): ValidationResult<TaskProgressRecord> {
  const errors: Errors = []
  checkTaskProgressRecord(value, '$', errors)
  return result(value, errors)
}

const LEDGER_REQUIRED = [
  'agent_run_id',
  'role',
  'wave',
  'task_title',
  'tier',
  'primary_model',
  'turns_completed',
  'peak_step_context_tokens',
  'soft_cap',
  'hard_cap',
  'cap_status',
  ...LEDGER_TOKEN_FIELDS,
  'total_tokens',
  'accounting_source',
  'lifecycle_status',
  'started_at',
] as const

function checkLedgerEntry(value: unknown, path: string, errors: Errors): void {
  const entry = readObject(value, path, errors, LEDGER_REQUIRED, ['task_id', 'max_turns', 'auxiliary_by_model', 'finished_at', 'run_id'])
  if (entry === undefined) return
  readString(entry.agent_run_id, `${path}.agent_run_id`, errors, { pattern: TOKEN_ID, patternName: 'agent run id' })
  readString(entry.run_id, `${path}.run_id`, errors, { pattern: TOKEN_ID, patternName: 'run id' })
  const role = readEnum(entry.role, `${path}.role`, errors, LEDGER_ROLES)
  const tier = readEnum(entry.tier, `${path}.tier`, errors, LEDGER_TIERS)
  if (role !== undefined && tier !== undefined && !ledgerTierAllowedForRole(role, tier)) {
    errors.push(`${path}.tier: ${JSON.stringify(tier)} is not a tier for role ${JSON.stringify(role)}`)
  }
  readInt(entry.wave, `${path}.wave`, errors, { min: 0 })
  readString(entry.task_id, `${path}.task_id`, errors, { pattern: TOKEN_ID, patternName: 'task id' })
  if ((role === 'worker' || role === 'fix_worker') && entry.task_id === undefined) {
    errors.push(`${path}.task_id: required for role ${JSON.stringify(role)}`)
  }
  readString(entry.task_title, `${path}.task_title`, errors, { nonEmpty: true, maxLength: TASK_TITLE_MAX_CHARS })
  const primaryModel = readString(entry.primary_model, `${path}.primary_model`, errors, { pattern: MODEL_ID, patternName: 'model id' })

  const turns = readInt(entry.turns_completed, `${path}.turns_completed`, errors, { min: 0 })
  const maxTurns = readInt(entry.max_turns, `${path}.max_turns`, errors, { min: 1 })
  if (turns !== undefined && maxTurns !== undefined && turns > maxTurns) {
    errors.push(`${path}.turns_completed: ${turns} exceeds max_turns ${maxTurns}`)
  }

  const peak = readInt(entry.peak_step_context_tokens, `${path}.peak_step_context_tokens`, errors, { min: 0 })
  const softCap = readInt(entry.soft_cap, `${path}.soft_cap`, errors, { min: 1 })
  const hardCap = readInt(entry.hard_cap, `${path}.hard_cap`, errors, { min: 1 })
  if (softCap !== undefined && hardCap !== undefined && softCap > hardCap) {
    errors.push(`${path}.soft_cap: ${softCap} exceeds hard_cap ${hardCap}`)
  }
  const capStatus = readEnum(entry.cap_status, `${path}.cap_status`, errors, LEDGER_CAP_STATUSES)
  if (capStatus !== undefined && tier !== undefined && peak !== undefined && softCap !== undefined && hardCap !== undefined && softCap <= hardCap) {
    const expected = deriveCapStatus(tier, peak, softCap, hardCap)
    if (capStatus !== expected) {
      errors.push(`${path}.cap_status: ${JSON.stringify(capStatus)} contradicts peak ${peak} (expected ${JSON.stringify(expected)})`)
    }
  }

  const counts = LEDGER_TOKEN_FIELDS.map(key => readInt(entry[key], `${path}.${key}`, errors, { min: 0 }))
  const total = readInt(entry.total_tokens, `${path}.total_tokens`, errors, { min: 0 })
  if (total !== undefined && counts.every(count => count !== undefined)) {
    const sum = (counts as number[]).reduce((a, b) => a + b, 0)
    if (!Number.isSafeInteger(sum)) {
      errors.push(`${path}.total_tokens: the token fields sum past a safe integer`)
    } else if (total !== sum) {
      errors.push(
        `${path}.total_tokens: ${total} != fresh_input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens = ${sum}`,
      )
    }
  }

  if (entry.auxiliary_by_model !== undefined) {
    const auxPath = `${path}.auxiliary_by_model`
    const aux = readObject(entry.auxiliary_by_model, auxPath, errors, [], isRecord(entry.auxiliary_by_model) ? Object.keys(entry.auxiliary_by_model) : [])
    if (aux !== undefined) {
      const auxTotals: Record<string, number> = {}
      for (const [model, item] of Object.entries(aux)) {
        const modelPath = `${auxPath}[${JSON.stringify(model)}]`
        if (!MODEL_ID.test(model)) {
          errors.push(`${modelPath}: ${JSON.stringify(model)} is not a valid model id`)
        }
        if (primaryModel !== undefined && model === primaryModel) {
          errors.push(`${modelPath}: the primary model is not auxiliary`)
        }
        const itemCounts = checkTokenCounts(item, modelPath, errors)
        if (itemCounts !== undefined) {
          for (const key of LEDGER_TOKEN_FIELDS) auxTotals[key] = (auxTotals[key] ?? 0) + itemCounts[key]
        }
      }
      LEDGER_TOKEN_FIELDS.forEach((key, index) => {
        const own = counts[index]
        const auxSum = auxTotals[key] ?? 0
        if (own !== undefined && auxSum > own) {
          errors.push(`${auxPath}: auxiliary ${key} ${auxSum} exceeds the entry's ${own}`)
        }
      })
    }
  }

  const source = readEnum(entry.accounting_source, `${path}.accounting_source`, errors, LEDGER_ACCOUNTING_SOURCES)
  const lifecycle = readEnum(entry.lifecycle_status, `${path}.lifecycle_status`, errors, LEDGER_LIFECYCLE_STATUSES)
  if (source !== undefined && lifecycle !== undefined && !accountingSourceAllows(source, lifecycle)) {
    errors.push(`${path}.accounting_source: ${JSON.stringify(source)} cannot carry lifecycle_status ${JSON.stringify(lifecycle)}`)
  }
  const startedAt = readIsoTime(entry.started_at, `${path}.started_at`, errors)
  const finishedAt = readIsoTime(entry.finished_at, `${path}.finished_at`, errors)
  if (lifecycle === 'ACTIVE' && entry.finished_at !== undefined) {
    errors.push(`${path}.finished_at: must be absent while lifecycle_status is "ACTIVE"`)
  }
  if (lifecycle !== undefined && lifecycle !== 'ACTIVE' && entry.finished_at === undefined) {
    errors.push(`${path}.finished_at: required once lifecycle_status is ${JSON.stringify(lifecycle)}`)
  }
  if (startedAt !== undefined && finishedAt !== undefined && Date.parse(finishedAt) < Date.parse(startedAt)) {
    errors.push(`${path}.finished_at: is earlier than started_at`)
  }
}

export function validateAgentTokenLedgerEntry(value: unknown): ValidationResult<AgentTokenLedgerEntry> {
  const errors: Errors = []
  checkLedgerEntry(value, '$', errors)
  return result(value, errors)
}

function checkAnchorProgress(value: unknown, path: string, errors: Errors): void {
  const progress = readObject(value, path, errors, ['oc', 'inv', 'pr'])
  if (progress === undefined) return
  for (const family of ['oc', 'inv', 'pr'] as const) {
    const familyPath = `${path}.${family}`
    const counter = readObject(progress[family], familyPath, errors, ['done', 'total'])
    if (counter === undefined) continue
    const done = readInt(counter.done, `${familyPath}.done`, errors, { min: 0 })
    const total = readInt(counter.total, `${familyPath}.total`, errors, { min: 0 })
    if (done !== undefined && total !== undefined && done > total) {
      errors.push(`${familyPath}.done: ${done} exceeds total ${total}`)
    }
  }
}

export function validateAnchorProgress(value: unknown): ValidationResult<AnchorProgress> {
  const errors: Errors = []
  checkAnchorProgress(value, '$', errors)
  return result(value, errors)
}

/**
 * Checks waves against tasks: wave numbers run 1..n, every task sits in exactly one wave whose
 * number its `wave` names, task ids are known, and every dependency is in an earlier wave.
 */
function checkWavePlan(
  waves: readonly unknown[],
  wavesPath: string,
  tasks: ReadonlyMap<string, Record<string, unknown>>,
  tasksPathOf: (id: string) => string,
  errors: Errors,
): void {
  const placed = new Map<string, { path: string; wave: number }>()
  waves.forEach((item, index) => {
    if (!isRecord(item) || !Array.isArray(item.task_ids)) return
    item.task_ids.forEach((id, idIndex) => {
      if (typeof id !== 'string') return
      const idPath = `${wavesPath}[${index}].task_ids[${idIndex}]`
      if (!tasks.has(id)) {
        errors.push(`${idPath}: unknown task ${JSON.stringify(id)}`)
      }
      const first = placed.get(id)
      if (first !== undefined) {
        errors.push(`${idPath}: task ${JSON.stringify(id)} is already in ${first.path}`)
      } else {
        placed.set(id, { path: `${wavesPath}[${index}]`, wave: index + 1 })
      }
    })
  })
  for (const [id, task] of tasks) {
    const where = placed.get(id)
    if (where === undefined) {
      errors.push(`${tasksPathOf(id)}: is in no wave`)
      continue
    }
    if (typeof task.wave === 'number' && task.wave !== where.wave) {
      errors.push(`${tasksPathOf(id)}.wave: ${task.wave} differs from its wave ${where.wave}`)
    }
    if (Array.isArray(task.depends_on)) {
      task.depends_on.forEach((dep, depIndex) => {
        if (typeof dep !== 'string') return
        const depPath = `${tasksPathOf(id)}.depends_on[${depIndex}]`
        const depWave = placed.get(dep)
        if (!tasks.has(dep)) {
          errors.push(`${depPath}: unknown task ${JSON.stringify(dep)}`)
        } else if (depWave !== undefined && depWave.wave >= where.wave) {
          errors.push(`${depPath}: ${JSON.stringify(dep)} is in wave ${depWave.wave}, not before wave ${where.wave}`)
        }
      })
    }
  }
}

// ---------------------------------------------------------------------------------------------
// BoardState (.swarm/board.json)

export type BoardStatus =
  | 'PROPOSED'
  | 'APPROVED'
  | 'RUNNING'
  | 'REVIEWING'
  | 'WAVE_ROLLOVER'
  | 'BLOCKED'
  | 'NEEDS_USER'
  | 'ABORTING'
  | 'ABORTED'
  | 'DONE'
  | 'FAILED'

export type BoardWave = {
  wave_number: number
  phase: WavePhase
  task_ids: string[]
  review_cycles: number
  reviewer_id: string
  review_verdict?: 'PASS' | 'FAIL'
  verify_passed?: boolean
  merged_commit?: string
}
export type BoardDecision = { at: string; by: 'user' | 'orchestrator' | 'reviewer' | 'supervisor'; decision: string }
export type BoardEscalation = { at: string; reason: string; question?: string }
/**
 * A proof no task produces, run by the deterministic merge & proof gate after a given wave
 * (or after the last one, `FINAL`) instead. Never a way to leave a PR-* unassigned.
 */
export type WaveProofGate = { proof_id: string; wave: number | 'FINAL' }

export type BoardState = {
  schema_version: 1
  mission: MissionPacket
  base_branch: string
  base_commit: string
  staging_branch: string
  supervisor_pid?: number
  /** v0.1.18: the supervisor's process start time (Linux clock ticks): with supervisor_pid it names one process even after the pid is reused. */
  supervisor_start_ticks?: number
  started_at: string
  updated_at: string
  outcome_anchor: OutcomeAnchor
  /** 0 before the first wave starts. */
  wave_number: number
  total_waves: number
  status: BoardStatus
  waves: BoardWave[]
  tasks: Record<string, TaskProgressRecord>
  /** v0.1.17 audit: this supervisor run's id (a new one on every runMission / runFromBoard); ledger entries carry it. */
  run_id?: string
  /** v0.2 #36: the budget measurement mode pinned when the mission started; every resume reuses it (absent on older boards). */
  measurement_mode?: MeasurementMode
  /** Append-only for the whole run. */
  agent_ledger: AgentTokenLedgerEntry[]
  deterministic_zero_token_steps: number
  completed_commits: string[]
  decisions: BoardDecision[]
  review_cycles: number
  escalation?: BoardEscalation
  wave_proof_gates?: WaveProofGate[]
  /**
   * v0.1.16: the engine's OC / INV / PR tallies, written at every wave merge and when the run
   * stops, so a fresh session hydrating a finished board shows `INV 2/2`, not `INV 0/2`.
   */
  anchor_progress?: AnchorProgress
  /** v0.1.16 audit P0-2: bumped by every packet write; the plan binding's HMAC names it. */
  plan_generation?: number
}

const DECIDERS = ['user', 'orchestrator', 'reviewer', 'supervisor'] as const
const REVIEW_VERDICTS = ['PASS', 'FAIL'] as const
const GIT_REF = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]+(?<![./])$/

function checkBoardWave(value: unknown, path: string, index: number, errors: Errors): void {
  const wave = readObject(
    value,
    path,
    errors,
    ['wave_number', 'phase', 'task_ids', 'review_cycles', 'reviewer_id'],
    ['review_verdict', 'verify_passed', 'merged_commit'],
  )
  if (wave === undefined) return
  const number = readInt(wave.wave_number, `${path}.wave_number`, errors, { min: 1 })
  if (number !== undefined && number !== index + 1) {
    errors.push(`${path}.wave_number: expected ${index + 1}, got ${number}`)
  }
  const phase = readEnum(wave.phase, `${path}.phase`, errors, WAVE_PHASES)
  readStringArray(wave.task_ids, `${path}.task_ids`, errors, {
    nonEmpty: true,
    unique: true,
    item: { pattern: TOKEN_ID, patternName: 'task id' },
  })
  readInt(wave.review_cycles, `${path}.review_cycles`, errors, { min: 0 })
  readString(wave.reviewer_id, `${path}.reviewer_id`, errors, { pattern: TOKEN_ID, patternName: 'reviewer id' })
  const verdict = readEnum(wave.review_verdict, `${path}.review_verdict`, errors, REVIEW_VERDICTS)
  const verifyPassed = readBoolean(wave.verify_passed, `${path}.verify_passed`, errors)
  readString(wave.merged_commit, `${path}.merged_commit`, errors, { pattern: COMMIT_SHA, patternName: 'git commit sha' })
  if (phase === 'MERGED') {
    // A wave merges only once its proofs ran and the reviewer passed it.
    if (verdict !== 'PASS') errors.push(`${path}.review_verdict: must be "PASS" when phase is "MERGED"`)
    if (verifyPassed !== true) errors.push(`${path}.verify_passed: must be true when phase is "MERGED"`)
    if (wave.merged_commit === undefined) errors.push(`${path}.merged_commit: required when phase is "MERGED"`)
  } else if (wave.merged_commit !== undefined) {
    errors.push(`${path}.merged_commit: only a MERGED wave has one`)
  }
}

export function validateBoardState(value: unknown): ValidationResult<BoardState> {
  const errors: Errors = []
  const board = readObject(
    value,
    '$',
    errors,
    [
      'schema_version',
      'mission',
      'base_branch',
      'base_commit',
      'staging_branch',
      'started_at',
      'updated_at',
      'outcome_anchor',
      'wave_number',
      'total_waves',
      'status',
      'waves',
      'tasks',
      'agent_ledger',
      'deterministic_zero_token_steps',
      'completed_commits',
      'decisions',
      'review_cycles',
    ],
    ['supervisor_pid', 'supervisor_start_ticks', 'escalation', 'wave_proof_gates', 'anchor_progress', 'plan_generation', 'run_id', 'measurement_mode'],
  )
  if (board === undefined) return result(value, errors)
  readInt(board.plan_generation, '$.plan_generation', errors, { min: 1 })
  readString(board.run_id, '$.run_id', errors, { pattern: TOKEN_ID, patternName: 'run id' })
  if (board.measurement_mode !== undefined) readEnum(board.measurement_mode, '$.measurement_mode', errors, MEASUREMENT_MODES)

  if (board.schema_version !== undefined && board.schema_version !== 1) {
    errors.push(`$.schema_version: expected 1, got ${JSON.stringify(board.schema_version) ?? describe(board.schema_version)}`)
  }
  const mission = checkMissionPacket(board.mission, '$.mission', errors)
  readString(board.base_branch, '$.base_branch', errors, { pattern: GIT_REF, patternName: 'git branch name' })
  readString(board.base_commit, '$.base_commit', errors, { pattern: COMMIT_SHA, patternName: 'git commit sha' })
  readString(board.staging_branch, '$.staging_branch', errors, { pattern: GIT_REF, patternName: 'git branch name' })
  if (
    typeof board.base_branch === 'string' &&
    typeof board.staging_branch === 'string' &&
    board.base_branch === board.staging_branch
  ) {
    errors.push('$.staging_branch: must differ from base_branch')
  }
  readInt(board.supervisor_pid, '$.supervisor_pid', errors, { min: 1 })
  readInt(board.supervisor_start_ticks, '$.supervisor_start_ticks', errors, { min: 0 })
  const startedAt = readIsoTime(board.started_at, '$.started_at', errors)
  const updatedAt = readIsoTime(board.updated_at, '$.updated_at', errors)
  if (startedAt !== undefined && updatedAt !== undefined && Date.parse(updatedAt) < Date.parse(startedAt)) {
    errors.push('$.updated_at: is earlier than started_at')
  }
  checkOutcomeAnchor(board.outcome_anchor, '$.outcome_anchor', errors)
  const missionAnchor = mission?.outcome_anchor as { anchor_hash?: unknown } | undefined
  const boardAnchor = board.outcome_anchor as { anchor_hash?: unknown } | undefined
  if (
    typeof missionAnchor?.anchor_hash === 'string' &&
    typeof boardAnchor?.anchor_hash === 'string' &&
    missionAnchor.anchor_hash !== boardAnchor.anchor_hash
  ) {
    errors.push('$.outcome_anchor.anchor_hash: differs from $.mission.outcome_anchor.anchor_hash')
  }
  const totalWaves = readInt(board.total_waves, '$.total_waves', errors, { min: 0 })
  const waveNumber = readInt(board.wave_number, '$.wave_number', errors, { min: 0 })
  if (totalWaves !== undefined && waveNumber !== undefined && waveNumber > totalWaves) {
    errors.push(`$.wave_number: ${waveNumber} exceeds total_waves ${totalWaves}`)
  }
  readEnum(board.status, '$.status', errors, BOARD_STATUSES)
  readInt(board.review_cycles, '$.review_cycles', errors, { min: 0 })
  readInt(board.deterministic_zero_token_steps, '$.deterministic_zero_token_steps', errors, { min: 0 })

  // Tasks: each a TaskProgressRecord stored under its own id.
  const taskMap = new Map<string, Record<string, unknown>>()
  const tasks = readObject(board.tasks, '$.tasks', errors, [], isRecord(board.tasks) ? Object.keys(board.tasks) : [])
  const taskPath = (id: string) => `$.tasks[${JSON.stringify(id)}]`
  if (tasks !== undefined) {
    for (const [key, item] of Object.entries(tasks)) {
      checkTaskProgressRecord(item, taskPath(key), errors)
      if (!isRecord(item)) continue
      taskMap.set(key, item)
      if (typeof item.task_id === 'string' && item.task_id !== key) {
        errors.push(`${taskPath(key)}.task_id: ${JSON.stringify(item.task_id)} differs from its key`)
      }
    }
  }

  const waves = readArray(board.waves, '$.waves', errors)
  if (waves !== undefined) {
    if (totalWaves !== undefined && waves.length !== totalWaves) {
      errors.push(`$.waves: has ${waves.length} wave(s) but total_waves is ${totalWaves}`)
    }
    waves.forEach((item, index) => {
      checkBoardWave(item, `$.waves[${index}]`, index, errors)
      // Waves before the current one have merged; waves after it have not started.
      const phase = isRecord(item) ? item.phase : undefined
      if (waveNumber !== undefined && typeof phase === 'string') {
        if (index + 1 < waveNumber && phase !== 'MERGED') {
          errors.push(`$.waves[${index}].phase: wave ${index + 1} precedes current wave ${waveNumber} and must be "MERGED", got ${JSON.stringify(phase)}`)
        }
        if (index + 1 > waveNumber && phase !== 'QUEUED') {
          errors.push(`$.waves[${index}].phase: wave ${index + 1} follows current wave ${waveNumber} and must be "QUEUED", got ${JSON.stringify(phase)}`)
        }
      }
    })
    if (tasks !== undefined) {
      checkWavePlan(waves, '$.waves', taskMap, taskPath, errors)
    }
  }

  const ledger = readArray(board.agent_ledger, '$.agent_ledger', errors)
  if (ledger !== undefined) {
    const seen = new Map<string, number>()
    ledger.forEach((item, index) => {
      const entryPath = `$.agent_ledger[${index}]`
      checkLedgerEntry(item, entryPath, errors)
      if (!isRecord(item)) return
      if (typeof item.agent_run_id === 'string') {
        const first = seen.get(item.agent_run_id)
        if (first !== undefined) {
          errors.push(`${entryPath}.agent_run_id: duplicate ${JSON.stringify(item.agent_run_id)} (also at $.agent_ledger[${first}])`)
        } else {
          seen.set(item.agent_run_id, index)
        }
      }
      if (typeof item.wave === 'number' && totalWaves !== undefined && item.wave > totalWaves) {
        errors.push(`${entryPath}.wave: ${item.wave} exceeds total_waves ${totalWaves}`)
      }
      if (typeof item.task_id === 'string' && tasks !== undefined && !taskMap.has(item.task_id)) {
        errors.push(`${entryPath}.task_id: unknown task ${JSON.stringify(item.task_id)}`)
      }
    })
  }

  readStringArray(board.completed_commits, '$.completed_commits', errors, {
    unique: true,
    item: { pattern: COMMIT_SHA, patternName: 'git commit sha' },
  })
  const decisions = readArray(board.decisions, '$.decisions', errors)
  decisions?.forEach((item, index) => {
    const decisionPath = `$.decisions[${index}]`
    const decision = readObject(item, decisionPath, errors, ['at', 'by', 'decision'])
    if (decision === undefined) return
    readIsoTime(decision.at, `${decisionPath}.at`, errors)
    readEnum(decision.by, `${decisionPath}.by`, errors, DECIDERS)
    readString(decision.decision, `${decisionPath}.decision`, errors, { nonEmpty: true })
  })
  checkWaveProofGates(board.wave_proof_gates, '$.wave_proof_gates', errors, board.outcome_anchor, totalWaves)
  if (board.anchor_progress !== undefined) checkAnchorProgress(board.anchor_progress, '$.anchor_progress', errors)
  if (board.escalation !== undefined) {
    const escalation = readObject(board.escalation, '$.escalation', errors, ['at', 'reason'], ['question'])
    if (escalation !== undefined) {
      readIsoTime(escalation.at, '$.escalation.at', errors)
      readString(escalation.reason, '$.escalation.reason', errors, { nonEmpty: true })
      readString(escalation.question, '$.escalation.question', errors, { nonEmpty: true })
    }
  }
  return result(value, errors)
}

/**
 * #14 (audit F32): a copy of a stored board with every field this version does not know removed, at
 * any depth, and the paths removed (`$.a.b`). Known fields are not checked here: the caller validates
 * the copy strictly afterwards. The input is never changed.
 */
export function dropUnknownBoardFields(value: unknown): { value: unknown; dropped: string[] } {
  return dropUnknownFields(validateBoardState, value)
}

/**
 * #206: the tolerant read of #14 for any stored value whose validator here checks its fields (a task
 * packet: `validateTaskPacket`): a copy with every field `validate` does not know removed, at any
 * depth, and the paths removed (`$.a.b`). Known fields are not checked here: the caller validates
 * the copy strictly afterwards. The input is never changed.
 */
export function dropUnknownFields(validate: (value: unknown) => unknown, value: unknown): { value: unknown; dropped: string[] } {
  // A JSON round trip: the value was read from JSON, and this file stays free of host globals.
  const copy: unknown = value === undefined ? undefined : JSON.parse(JSON.stringify(value))
  const dropped: string[] = []
  droppedUnknownFields = dropped
  try {
    validate(copy)
  } finally {
    droppedUnknownFields = undefined
  }
  return { value: copy, dropped }
}

/** Each gate names a PR-* of the anchor once, and a wave in 1..totalWaves or FINAL. */
export function checkWaveProofGates(
  value: unknown,
  path: string,
  errors: string[],
  anchor: unknown,
  totalWaves: number | undefined,
): void {
  const gates = readArray(value, path, errors)
  if (gates === undefined) return
  const proofIds = new Set(
    isRecord(anchor) && Array.isArray(anchor.proof_contract)
      ? anchor.proof_contract.flatMap(entry => (isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : []))
      : [],
  )
  const seen = new Map<string, number>()
  gates.forEach((item, index) => {
    const p = `${path}[${index}]`
    const gate = readObject(item, p, errors, ['proof_id', 'wave'])
    if (gate === undefined) return
    const id = readString(gate.proof_id, `${p}.proof_id`, errors, { pattern: PR_ID, patternName: 'PR-* id' })
    if (id !== undefined && PR_ID.test(id)) {
      if (!proofIds.has(id)) errors.push(`${p}.proof_id: ${JSON.stringify(id)} is not in outcome_anchor.proof_contract`)
      const first = seen.get(id)
      if (first !== undefined) errors.push(`${p}.proof_id: duplicate ${JSON.stringify(id)} (also at ${path}[${first}])`)
      else seen.set(id, index)
    }
    if (gate.wave !== 'FINAL') {
      const wave = readInt(gate.wave, `${p}.wave`, errors, { min: 1 })
      if (wave !== undefined && totalWaves !== undefined && wave > totalWaves) {
        errors.push(`${p}.wave: ${wave} exceeds total_waves ${totalWaves}`)
      }
    }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ---------------------------------------------------------------------------------------------
// BudgetPolicy (skills/task-budgeting/config/budget-policy.json) and BudgetReceipt

export type ThinkingLevel = 'low' | 'medium' | 'high'

export type WorkerTierPolicy = {
  model: string
  thinking: ThinkingLevel
  softCap: number
  hardCap: number
  /** v0.2 (#34): a high backstop only; a worker stops on its token or wall-clock budget first. */
  maxTurns: number
  /** v0.2 (#34): the tokens one run may spend (input, cache and output, every request summed). */
  maxTokens: number
  /** v0.2 (#34): the run's wall-clock budget, in seconds of model time (its agent activity deadline). */
  maxWallSec: number
  maxTurnOutput: number
  maxToolResultPerTurn: number
  extraReadBudget: number
  basePromptFallbackTokens: number
  /**
   * reserveTurnsOf(tier) * (maxTurnOutput + maxToolResultPerTurn) + extraReadBudget: the context growth
   * admission reserves. v0.2 (#34): its turn count is its own (whole, 1..maxTurns), no longer maxTurns.
   */
  dynamicReserve: number
  /** softCap - dynamicReserve: the most a worker's opening context may hold. */
  maxInitial: number
}

export type OrchestratorPolicy = {
  model: string
  thinking: ThinkingLevel
  softCap: number
  hardCap: number
  basePromptFallbackTokens: number
}

export type ReviewerPolicy = OrchestratorPolicy & { maxReviewCycles: number }

export type ScoutPolicy = {
  model: string
  thinking: ThinkingLevel
  maxTurns: number
  hardCap: number
  maxOutputTokens: number
  basePromptFallbackTokens: number
}

export type BudgetPolicy = {
  skill_version: string
  haiku: WorkerTierPolicy
  sonnet: WorkerTierPolicy
  opus_orchestrator: OrchestratorPolicy
  opus_reviewer: ReviewerPolicy
  scout: ScoutPolicy
}

/** The Haiku context window is held below this on every request. */
export const HAIKU_HARD_CAP_CEILING = 100_000

const THINKING_LEVELS: readonly ThinkingLevel[] = ['low', 'medium', 'high']

function checkModelAndThinking(policy: Record<string, unknown>, path: string, errors: Errors): void {
  readString(policy.model, `${path}.model`, errors, { nonEmpty: true, pattern: /^claude-[a-z0-9-]+$/, patternName: 'model id' })
  readEnum(policy.thinking, `${path}.thinking`, errors, THINKING_LEVELS)
}

function checkCaps(policy: Record<string, unknown>, path: string, errors: Errors): void {
  const softCap = readInt(policy.softCap, `${path}.softCap`, errors, { min: 1 })
  const hardCap = readInt(policy.hardCap, `${path}.hardCap`, errors, { min: 1 })
  if (softCap !== undefined && hardCap !== undefined && !(softCap < hardCap)) {
    errors.push(`${path}.softCap: ${softCap} must be < hardCap ${hardCap}`)
  }
}

/** v0.2 (#34): how many turns of context growth a tier's dynamicReserve budgets (not its turn backstop). */
export function reserveTurnsOf(t: Pick<WorkerTierPolicy, 'dynamicReserve' | 'extraReadBudget' | 'maxTurnOutput' | 'maxToolResultPerTurn'>): number {
  return (t.dynamicReserve - t.extraReadBudget) / (t.maxTurnOutput + t.maxToolResultPerTurn)
}

/**
 * The reserve of a run of `turns` turns (a 4-turn repair pass): never more than the tier's own
 * dynamicReserve. Absent, the tier's dynamicReserve.
 */
export function dynamicReserveFor(t: WorkerTierPolicy, turns?: number): number {
  if (turns === undefined || !Number.isSafeInteger(turns) || turns < 1) return t.dynamicReserve
  return Math.min(turns, reserveTurnsOf(t)) * (t.maxTurnOutput + t.maxToolResultPerTurn) + t.extraReadBudget
}

function checkWorkerTier(value: unknown, path: string, errors: Errors): void {
  const fields = [
    'model',
    'thinking',
    'softCap',
    'hardCap',
    'maxTurns',
    'maxTokens',
    'maxWallSec',
    'maxTurnOutput',
    'maxToolResultPerTurn',
    'extraReadBudget',
    'basePromptFallbackTokens',
    'dynamicReserve',
    'maxInitial',
  ]
  const policy = readObject(value, path, errors, fields)
  if (policy === undefined) return
  checkModelAndThinking(policy, path, errors)
  checkCaps(policy, path, errors)
  const maxTurns = readInt(policy.maxTurns, `${path}.maxTurns`, errors, { min: 1 })
  const maxTokens = readInt(policy.maxTokens, `${path}.maxTokens`, errors, { min: 1 })
  readInt(policy.maxWallSec, `${path}.maxWallSec`, errors, { min: 1 })
  const hardCap = typeof policy.hardCap === 'number' ? policy.hardCap : undefined
  if (maxTokens !== undefined && hardCap !== undefined && maxTokens < hardCap) {
    errors.push(`${path}.maxTokens: ${maxTokens} must be >= hardCap ${hardCap} (one request at the hard cap)`)
  }
  const maxTurnOutput = readInt(policy.maxTurnOutput, `${path}.maxTurnOutput`, errors, { min: 1 })
  const maxToolResult = readInt(policy.maxToolResultPerTurn, `${path}.maxToolResultPerTurn`, errors, { min: 0 })
  const extraRead = readInt(policy.extraReadBudget, `${path}.extraReadBudget`, errors, { min: 0 })
  const basePrompt = readInt(policy.basePromptFallbackTokens, `${path}.basePromptFallbackTokens`, errors, { min: 1 })
  const reserve = readInt(policy.dynamicReserve, `${path}.dynamicReserve`, errors, { min: 0 })
  const maxInitial = readInt(policy.maxInitial, `${path}.maxInitial`, errors, { min: 1 })
  const softCap = typeof policy.softCap === 'number' ? policy.softCap : undefined

  if (
    maxTurns !== undefined &&
    maxTurnOutput !== undefined &&
    maxToolResult !== undefined &&
    extraRead !== undefined &&
    reserve !== undefined
  ) {
    // v0.2 (#34): the reserve budgets a whole number of turns, at least 1 and at most the maxTurns backstop.
    const turns = (reserve - extraRead) / (maxTurnOutput + maxToolResult)
    if (!Number.isSafeInteger(turns) || turns < 1 || turns > maxTurns) {
      errors.push(`${path}.dynamicReserve: ${reserve} - extraReadBudget must be n * (maxTurnOutput + maxToolResultPerTurn) for a whole n in 1..maxTurns (${maxTurns})`)
    }
  }
  if (softCap !== undefined && reserve !== undefined && maxInitial !== undefined && maxInitial !== softCap - reserve) {
    errors.push(`${path}.maxInitial: ${maxInitial} != softCap - dynamicReserve = ${softCap - reserve}`)
  }
  if (basePrompt !== undefined && maxInitial !== undefined && basePrompt >= maxInitial) {
    errors.push(`${path}.basePromptFallbackTokens: ${basePrompt} leaves no room under maxInitial ${maxInitial}`)
  }
}

export function validateBudgetPolicy(value: unknown): ValidationResult<BudgetPolicy> {
  const errors: Errors = []
  const policy = readObject(value, '$', errors, ['skill_version', 'haiku', 'sonnet', 'opus_orchestrator', 'opus_reviewer', 'scout'])
  if (policy !== undefined) {
    readString(policy.skill_version, '$.skill_version', errors, { pattern: SEMVER, patternName: 'semver version' })
    checkWorkerTier(policy.haiku, '$.haiku', errors)
    checkWorkerTier(policy.sonnet, '$.sonnet', errors)
    if (isRecord(policy.haiku) && typeof policy.haiku.hardCap === 'number' && policy.haiku.hardCap >= HAIKU_HARD_CAP_CEILING) {
      errors.push(`$.haiku.hardCap: ${policy.haiku.hardCap} must be < ${HAIKU_HARD_CAP_CEILING}`)
    }

    const orchestrator = readObject(policy.opus_orchestrator, '$.opus_orchestrator', errors, [
      'model',
      'thinking',
      'softCap',
      'hardCap',
      'basePromptFallbackTokens',
    ])
    if (orchestrator !== undefined) {
      checkModelAndThinking(orchestrator, '$.opus_orchestrator', errors)
      checkCaps(orchestrator, '$.opus_orchestrator', errors)
      readInt(orchestrator.basePromptFallbackTokens, '$.opus_orchestrator.basePromptFallbackTokens', errors, { min: 1 })
    }

    const reviewer = readObject(policy.opus_reviewer, '$.opus_reviewer', errors, [
      'model',
      'thinking',
      'softCap',
      'hardCap',
      'maxReviewCycles',
      'basePromptFallbackTokens',
    ])
    if (reviewer !== undefined) {
      checkModelAndThinking(reviewer, '$.opus_reviewer', errors)
      checkCaps(reviewer, '$.opus_reviewer', errors)
      readInt(reviewer.maxReviewCycles, '$.opus_reviewer.maxReviewCycles', errors, { min: 1 })
      readInt(reviewer.basePromptFallbackTokens, '$.opus_reviewer.basePromptFallbackTokens', errors, { min: 1 })
    }

    const scout = readObject(policy.scout, '$.scout', errors, [
      'model',
      'thinking',
      'maxTurns',
      'hardCap',
      'maxOutputTokens',
      'basePromptFallbackTokens',
    ])
    if (scout !== undefined) {
      checkModelAndThinking(scout, '$.scout', errors)
      readInt(scout.maxTurns, '$.scout.maxTurns', errors, { min: 1 })
      const hardCap = readInt(scout.hardCap, '$.scout.hardCap', errors, { min: 1 })
      const maxOutput = readInt(scout.maxOutputTokens, '$.scout.maxOutputTokens', errors, { min: 1 })
      const basePrompt = readInt(scout.basePromptFallbackTokens, '$.scout.basePromptFallbackTokens', errors, { min: 1 })
      if (hardCap !== undefined && maxOutput !== undefined && basePrompt !== undefined && basePrompt + maxOutput >= hardCap) {
        errors.push(`$.scout.hardCap: ${hardCap} leaves no room for basePromptFallbackTokens + maxOutputTokens`)
      }
    }
  }
  return result(value, errors)
}

// ---------------------------------------------------------------------------------------------
// Budget manifest payload: the five budget-affecting fields a candidate and its TaskPacket share

/**
 * What a measurement depends on, and all that a receipt binds: the same five fields read off a
 * pre-wave candidate manifest or a packed TaskPacket. Paths are canonical and sorted, so a
 * receipt measured before `worker_id`/`worktree` exist matches the packet bit-for-bit.
 */
export type BudgetManifestPayload = {
  tier: WorkerTier
  /** Canonical, sorted; `:start-end` ranges allowed. */
  read_only_refs: string[]
  /** Canonical, sorted; no ranges. Empty for Haiku. */
  edit_targets: string[]
  contract: string
  verify_cmd: string
}

function readManifestPaths(
  value: unknown,
  path: string,
  errors: Errors,
  options: RepoPathOptions,
): string[] | undefined {
  const list = readArray(value, path, errors)
  if (list === undefined) return undefined
  const out: string[] = []
  const seen = new Map<string, number>()
  list.forEach((item, index) => {
    const itemPath = `${path}[${index}]`
    const parsed = normalizeRepoPath(item, options)
    if (!parsed.ok) {
      errors.push(`${itemPath}: ${parsed.error}`)
      return
    }
    const first = seen.get(parsed.canonicalSpec)
    if (first !== undefined) {
      errors.push(`${itemPath}: duplicate ${JSON.stringify(parsed.canonicalSpec)} after normalization (also at ${path}[${first}])`)
      return
    }
    seen.set(parsed.canonicalSpec, index)
    out.push(parsed.canonicalSpec)
  })
  return out.sort(compareCodeUnits)
}

/** Plain UTF-16 code-unit order: the same in every engine and locale. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * How many tasks each task unlocks: its distinct transitive dependents through the reverse
 * `depends_on` edges (dependencies outside the list are ignored). Pure and deterministic.
 */
export function transitiveDependents(tasks: readonly { task_id: string; depends_on: readonly string[] }[]): Map<string, Set<string>> {
  const direct = new Map<string, string[]>()
  for (const task of tasks) for (const dep of task.depends_on) direct.set(dep, [...(direct.get(dep) ?? []), task.task_id])
  const out = new Map<string, Set<string>>()
  for (const task of tasks) {
    const seen = new Set<string>()
    const stack = [...(direct.get(task.task_id) ?? [])]
    while (stack.length > 0) {
      const next = stack.pop() as string
      if (seen.has(next) || next === task.task_id) continue
      seen.add(next)
      stack.push(...(direct.get(next) ?? []))
    }
    out.set(task.task_id, seen)
  }
  return out
}

/**
 * Extracts and validates `{ tier, read_only_refs, edit_targets, contract, verify_cmd }` from a
 * candidate manifest or a TaskPacket (other fields are ignored here). Paths are normalized to
 * their canonical spec, sorted, and must be unique after normalization; Haiku may not edit.
 */
export function extractBudgetManifestPayload(input: unknown): ValidationResult<BudgetManifestPayload> {
  const errors: Errors = []
  if (!isRecord(input)) {
    return { ok: false, errors: [`$: expected object, got ${describe(input)}`] }
  }
  for (const key of BUDGET_MANIFEST_FIELDS) {
    if (input[key] === undefined) errors.push(`$.${key}: required field missing`)
  }
  const tier = readEnum(input.tier, '$.tier', errors, WORKER_TIERS)
  const readOnlyRefs = readManifestPaths(input.read_only_refs, '$.read_only_refs', errors, { allowLineRange: true, allowGlobs: false })
  const editTargets = readManifestPaths(input.edit_targets, '$.edit_targets', errors, { allowLineRange: false, allowGlobs: false })
  const contract = readString(input.contract, '$.contract', errors, { nonEmpty: true, notGeneric: true })
  const verifyCmd = readString(input.verify_cmd, '$.verify_cmd', errors)
  if (tier === 'haiku' && editTargets !== undefined && editTargets.length > 0) {
    errors.push(`$.edit_targets: must be empty for tier "haiku" (read-only), got ${editTargets.length}`)
  }
  if (tier === 'sonnet' && verifyCmd !== undefined && verifyCmd.trim() === '') {
    errors.push('$.verify_cmd: must not be empty for tier "sonnet"')
  }
  if (errors.length > 0 || tier === undefined || readOnlyRefs === undefined || editTargets === undefined || contract === undefined || verifyCmd === undefined) {
    return { ok: false, errors: [...new Set(errors)] }
  }
  return { ok: true, value: { tier, read_only_refs: readOnlyRefs, edit_targets: editTargets, contract, verify_cmd: verifyCmd } }
}

export const BUDGET_MANIFEST_FIELDS = ['tier', 'read_only_refs', 'edit_targets', 'contract', 'verify_cmd'] as const

/** Fields a candidate manifest may carry besides the five budget fields (the rest of its task). */
export const CANDIDATE_EXTRA_FIELDS = [
  'task_id',
  'title',
  'depends_on',
  'satisfies_outcomes',
  'produces_proofs',
  'exclusive_resources',
  'upstream_creations',
  'pickup_branch',
  'pickup_pr',
  'receipt_hash',
  'task_mode',
  'test_seam',
  'spec_card',
  'edit_slices',
] as const

/** The file part of a canonical spec: `src/a.ts:3-9` -> `src/a.ts`. */
export function stripLineRange(spec: string): string {
  const parsed = normalizeRepoPath(spec, { allowLineRange: true, allowGlobs: false })
  return parsed.ok ? parsed.filePath : spec
}

/** Task ids name worktrees and worker ids, so they are slugs: no dots, slashes or spaces, 1..48 chars. */
export const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/

export function isSafeTaskId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_TASK_ID.test(value)
}

/** The canonical text an anchor's `anchor_hash` is the SHA-256 of (the hash field itself excluded). */
export function anchorHashPreimage(anchor: Pick<OutcomeAnchor, 'final_outcome_summary' | 'must_be_true' | 'must_not_break' | 'proof_contract'>): string {
  return canonicalJson({
    final_outcome_summary: anchor.final_outcome_summary,
    must_be_true: anchor.must_be_true,
    must_not_break: anchor.must_not_break,
    proof_contract: anchor.proof_contract,
  })
}

// ---------------------------------------------------------------------------------------------
// BudgetReceipt (.swarm/receipts/<receipt_hash>.json) and the measure-task report

export type MeasurementMode = 'exact_count_tokens' | 'pessimistic_fallback'
export type BudgetVerdict = 'ADMIT' | 'MUST_SPLIT'

export type MeasuredPieceKind =
  | 'edit_target'
  | 'new_edit_target'
  | 'read_only_ref'
  | 'upstream_reserve'
  | 'overlap_skipped'
  | 'framing'
  /** v0.1.16: the github-devops skill block in a DevOps/GitHub task's turn-1 context. */
  | 'devops_skill'
  /** v0.1.16: the verify-models block (block/seam model + ledger row instructions) when verification is on. */
  | 'verify_models_skill'
  /** v0.1.16 Michelin: the task's <SPEC_CARD> block (dynamic turn-1 context, never the static prefix). */
  | 'spec_card'
  /** v0.1.17: one padded, merged edit_slices window of a sliced edit target (injected as mode="edit" lines). */
  | 'edit_slice'
  /** v0.1.17: the 2,000-token edit-growth margin charged once per sliced file (a reserve, nothing injected). */
  | 'edit_slice_margin'

/** One injected piece of the worker's turn-1 payload. */
export type MeasuredPiece = {
  kind: MeasuredPieceKind
  /** The canonical spec (`src/a.ts:3-9`), or `(framing)`. */
  spec: string
  /** Bytes the piece adds to the payload, framing included. */
  bytes: number
  /** Its share of measured_initial: exact counts, or ceil(bytes / 2) in fallback mode. */
  tokens: number
  /** SHA-256 of the whole file read (absent when nothing was read). */
  file_sha256?: string
  total_lines?: number
  start_line?: number
  end_line?: number
  /** endLine ran past the file's last line and was clamped to it. */
  clamped?: boolean
}

export type UnlistedImport = { path: string; bytes: number; imported_by: string[] }

export type BudgetMeasurement = {
  receipt_version: 1
  /** v0.1.16: sha256 hex of canonicalJson(spec_card), or "none" for a task without a card; HMAC-signed. */
  spec_card_sha256: string
  /** v0.1.17: sha256 hex of canonicalJson(canonicalEditSlices(edit_slices)); present iff the task is sliced; HMAC-signed. */
  edit_slices_sha256?: string
  verdict: BudgetVerdict
  tier: WorkerTier
  model: string
  git_head: string
  /** Files came from this commit's tree (`--commit`) or from the working tree at it. */
  source: 'git_commit' | 'working_tree'
  policy_hash: string
  /**
   * v0.2 E11.4 (#37): the budget policy's own version (its `skill_version`) the task was measured
   * under. Receipts written before #37 have none and stay valid; when present it must name the
   * policy the receipt is checked against. Not signed: policy_hash (signed) already pins the policy.
   */
  policy_version?: string
  manifest: BudgetManifestPayload
  measurement_mode: MeasurementMode
  fallback_reason?: string
  base_prompt_tokens: number
  injected_bytes: number
  measured_initial: number
  dynamic_reserve: number
  max_initial_allowed: number
  worst_case_tokens: number
  soft_cap: number
  hard_cap: number
  /** Present iff verdict is MUST_SPLIT over budget: measured_initial - max_initial_allowed. */
  over_by?: number
  /**
   * v0.2 E7.2 (#62): the task-level refusals (an invariant rule's code and message, a missing
   * read_only_ref) that make this a MUST_SPLIT whatever its size; never on an ADMIT. A MUST_SPLIT
   * within budget carries at least one.
   */
  refusals?: MeasureRefusal[]
  /** Every piece, largest contribution first. */
  largest_first_breakdown: MeasuredPiece[]
  new_edit_targets: string[]
  assumed_upstream_creations: string[]
  unlisted_imports: UnlistedImport[]
  warnings: string[]
}

/** v0.2 E7.2 (#62): one task-level refusal of a measurement: the rule or failure code and its message. */
export type MeasureRefusal = { code: string; message: string }

/** An ADMIT measurement, signed: what `.swarm/receipts/<receipt_hash>.json` holds. */
export type BudgetReceipt = BudgetMeasurement & { verdict: 'ADMIT'; receipt_hash: string }

/** Bytes assumed for a read-only ref that an upstream task will create. */
export const UPSTREAM_CREATION_RESERVE_BYTES = 8_192

/** The exact text a receipt's HMAC-SHA256 signs. Nothing outside it is trusted on its own. */
export function receiptSignedPayload(fields: {
  git_head: string
  policy_hash: string
  manifest: BudgetManifestPayload
  measured_initial: number
  verdict: BudgetVerdict
  assumed_upstream_creations: readonly string[]
  spec_card_sha256: string
  /** v0.1.17: signed only when present, so an unsliced receipt's bytes are what they were. */
  edit_slices_sha256?: string
}): string {
  return canonicalJson({
    git_head: fields.git_head,
    policy_hash: fields.policy_hash,
    manifest: fields.manifest,
    measured_initial: fields.measured_initial,
    verdict: fields.verdict,
    assumed_upstream_creations: [...fields.assumed_upstream_creations],
    spec_card_sha256: fields.spec_card_sha256,
    ...(fields.edit_slices_sha256 === undefined ? {} : { edit_slices_sha256: fields.edit_slices_sha256 }),
  })
}

const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const MEASUREMENT_MODES: readonly MeasurementMode[] = ['exact_count_tokens', 'pessimistic_fallback']
const BUDGET_VERDICTS: readonly BudgetVerdict[] = ['ADMIT', 'MUST_SPLIT']
const PIECE_KINDS: readonly MeasuredPieceKind[] = [
  'edit_target',
  'new_edit_target',
  'read_only_ref',
  'upstream_reserve',
  'overlap_skipped',
  'framing',
  'devops_skill',
  'verify_models_skill',
  'spec_card',
  'edit_slice',
  'edit_slice_margin',
]
const MEASUREMENT_FIELDS = [
  'receipt_version',
  'spec_card_sha256',
  'verdict',
  'tier',
  'model',
  'git_head',
  'source',
  'policy_hash',
  'manifest',
  'measurement_mode',
  'base_prompt_tokens',
  'injected_bytes',
  'measured_initial',
  'dynamic_reserve',
  'max_initial_allowed',
  'worst_case_tokens',
  'soft_cap',
  'hard_cap',
  'largest_first_breakdown',
  'new_edit_targets',
  'assumed_upstream_creations',
  'unlisted_imports',
  'warnings',
] as const

function checkMeasurement(value: unknown, errors: Errors, policy: BudgetPolicy | undefined, signed: boolean): void {
  const m = readObject(value, '$', errors, signed ? [...MEASUREMENT_FIELDS, 'receipt_hash'] : MEASUREMENT_FIELDS, signed ? ['fallback_reason', 'edit_slices_sha256', 'max_turns', 'policy_version'] : ['fallback_reason', 'over_by', 'edit_slices_sha256', 'max_turns', 'refusals', 'policy_version'])
  if (m === undefined) return
  if (m.receipt_version !== undefined && m.receipt_version !== 1) {
    errors.push(`$.receipt_version: expected 1, got ${JSON.stringify(m.receipt_version) ?? describe(m.receipt_version)}`)
  }
  if (m.spec_card_sha256 !== 'none') readString(m.spec_card_sha256, '$.spec_card_sha256', errors, { pattern: HEX64, patternName: '64-char lowercase hex hash or "none"' })
  readString(m.edit_slices_sha256, '$.edit_slices_sha256', errors, { pattern: HEX64, patternName: '64-char lowercase hex hash' })
  const verdict = readEnum(m.verdict, '$.verdict', errors, BUDGET_VERDICTS)
  if (signed && verdict !== undefined && verdict !== 'ADMIT') errors.push(`$.verdict: a receipt must be "ADMIT", got ${JSON.stringify(verdict)}`)
  const tier = readEnum(m.tier, '$.tier', errors, WORKER_TIERS)
  const model = readString(m.model, '$.model', errors, { pattern: MODEL_ID, patternName: 'model id' })
  readString(m.git_head, '$.git_head', errors, { pattern: GIT_OBJECT_ID, patternName: 'full git commit id' })
  readEnum(m.source, '$.source', errors, ['git_commit', 'working_tree'] as const)
  readString(m.policy_hash, '$.policy_hash', errors, { pattern: HEX64, patternName: '64-char lowercase hex hash' })
  const policyVersion = readString(m.policy_version, '$.policy_version', errors, { pattern: SEMVER, patternName: 'semver version' })
  if (policy !== undefined && policyVersion !== undefined && policyVersion !== policy.skill_version) {
    errors.push(`$.policy_version: ${JSON.stringify(policyVersion)} differs from the policy's skill_version ${JSON.stringify(policy.skill_version)}`)
  }
  if (m.manifest !== undefined) {
    const payload = extractBudgetManifestPayload(m.manifest)
    if (!payload.ok) {
      errors.push(...payload.errors.map(error => error.replace(/^\$/, '$.manifest')))
    } else {
      if (canonicalJson(payload.value) !== canonicalJson(m.manifest)) errors.push('$.manifest: is not in canonical (normalized, sorted) form')
      if (tier !== undefined && payload.value.tier !== tier) errors.push(`$.manifest.tier: ${JSON.stringify(payload.value.tier)} differs from $.tier ${JSON.stringify(tier)}`)
    }
  }
  const mode = readEnum(m.measurement_mode, '$.measurement_mode', errors, MEASUREMENT_MODES)
  const reason = readString(m.fallback_reason, '$.fallback_reason', errors, { nonEmpty: true })
  if (mode === 'exact_count_tokens' && reason !== undefined) errors.push('$.fallback_reason: only a pessimistic_fallback measurement has one')
  const base = readInt(m.base_prompt_tokens, '$.base_prompt_tokens', errors, { min: 0 })
  const bytes = readInt(m.injected_bytes, '$.injected_bytes', errors, { min: 0 })
  const measured = readInt(m.measured_initial, '$.measured_initial', errors, { min: 1 })
  const reserve = readInt(m.dynamic_reserve, '$.dynamic_reserve', errors, { min: 0 })
  const maxInitial = readInt(m.max_initial_allowed, '$.max_initial_allowed', errors, { min: 1 })
  const worst = readInt(m.worst_case_tokens, '$.worst_case_tokens', errors, { min: 1 })
  const softCap = readInt(m.soft_cap, '$.soft_cap', errors, { min: 1 })
  const hardCap = readInt(m.hard_cap, '$.hard_cap', errors, { min: 1 })
  const overBy = readInt(m.over_by, '$.over_by', errors, { min: 1 })
  readString(m.receipt_hash, '$.receipt_hash', errors, { pattern: HEX64, patternName: '64-char lowercase hex hash' })

  if (measured !== undefined && reserve !== undefined && worst !== undefined && worst !== measured + reserve) {
    errors.push(`$.worst_case_tokens: ${worst} != measured_initial + dynamic_reserve = ${measured + reserve}`)
  }
  if (softCap !== undefined && reserve !== undefined && maxInitial !== undefined && maxInitial !== softCap - reserve) {
    errors.push(`$.max_initial_allowed: ${maxInitial} != soft_cap - dynamic_reserve = ${softCap - reserve}`)
  }
  if (softCap !== undefined && hardCap !== undefined && !(softCap < hardCap)) errors.push(`$.soft_cap: ${softCap} must be < hard_cap ${hardCap}`)
  if (mode === 'pessimistic_fallback' && base !== undefined && bytes !== undefined && measured !== undefined && measured !== base + Math.ceil(bytes / 2)) {
    errors.push(`$.measured_initial: ${measured} != base_prompt_tokens + ceil(injected_bytes / 2) = ${base + Math.ceil(bytes / 2)}`)
  }
  // v0.2 E7.2 (#62): a task-level refusal makes a MUST_SPLIT whatever the size.
  const refusals = readArray(m.refusals, '$.refusals', errors, { nonEmpty: true })
  refusals?.forEach((item, index) => {
    const p = `$.refusals[${index}]`
    const refusal = readObject(item, p, errors, ['code', 'message'], [])
    if (refusal === undefined) return
    readString(refusal.code, `${p}.code`, errors, { pattern: /^[A-Z][A-Z0-9_]*$/, patternName: 'failure code' })
    readString(refusal.message, `${p}.message`, errors, { nonEmpty: true })
  })
  if (verdict === 'ADMIT' && m.refusals !== undefined) errors.push('$.refusals: only a MUST_SPLIT measurement has them')
  if (verdict !== undefined && measured !== undefined && maxInitial !== undefined) {
    const admits = measured <= maxInitial
    const refused = refusals !== undefined && refusals.length > 0
    if (verdict === 'ADMIT' && !admits) errors.push(`$.verdict: "ADMIT" contradicts ${measured} > ${maxInitial}`)
    if (verdict === 'MUST_SPLIT' && admits && !refused) errors.push(`$.verdict: "MUST_SPLIT" contradicts ${measured} <= ${maxInitial} with no refusals`)
    if (verdict === 'MUST_SPLIT' && !admits && overBy !== measured - maxInitial) {
      errors.push(`$.over_by: must be measured_initial - max_initial_allowed = ${measured - maxInitial}`)
    }
    if (m.over_by !== undefined && (verdict === 'ADMIT' || admits)) errors.push('$.over_by: only an over-budget MUST_SPLIT measurement has one')
  }

  const pieces = readArray(m.largest_first_breakdown, '$.largest_first_breakdown', errors)
  pieces?.forEach((item, index) => {
    const p = `$.largest_first_breakdown[${index}]`
    const piece = readObject(item, p, errors, ['kind', 'spec', 'bytes', 'tokens'], ['file_sha256', 'total_lines', 'start_line', 'end_line', 'clamped'])
    if (piece === undefined) return
    readEnum(piece.kind, `${p}.kind`, errors, PIECE_KINDS)
    readString(piece.spec, `${p}.spec`, errors, { nonEmpty: true })
    readInt(piece.bytes, `${p}.bytes`, errors, { min: 0 })
    readInt(piece.tokens, `${p}.tokens`, errors, { min: 0 })
    readString(piece.file_sha256, `${p}.file_sha256`, errors, { pattern: HEX64, patternName: '64-char lowercase hex hash' })
    readInt(piece.total_lines, `${p}.total_lines`, errors, { min: 0 })
    readInt(piece.start_line, `${p}.start_line`, errors, { min: 1 })
    readInt(piece.end_line, `${p}.end_line`, errors, { min: 1 })
    readBoolean(piece.clamped, `${p}.clamped`, errors)
  })
  if (pieces !== undefined && bytes !== undefined) {
    const sum = pieces.reduce<number>((total, item) => total + (isRecord(item) && typeof item.bytes === 'number' ? item.bytes : 0), 0)
    if (sum !== bytes) errors.push(`$.injected_bytes: ${bytes} != sum of largest_first_breakdown bytes = ${sum}`)
  }
  if (pieces !== undefined && mode === 'exact_count_tokens' && base !== undefined && measured !== undefined) {
    const tokens = pieces.reduce<number>((total, item) => total + (isRecord(item) && typeof item.tokens === 'number' ? item.tokens : 0), 0)
    if (measured !== base + tokens) errors.push(`$.measured_initial: ${measured} != base_prompt_tokens + sum of piece tokens = ${base + tokens}`)
  }
  const pathRules = { allowLineRange: false, allowGlobs: false }
  readRepoPaths(m.new_edit_targets, '$.new_edit_targets', errors, pathRules)
  readRepoPaths(m.assumed_upstream_creations, '$.assumed_upstream_creations', errors, pathRules)
  const imports = readArray(m.unlisted_imports, '$.unlisted_imports', errors)
  imports?.forEach((item, index) => {
    const p = `$.unlisted_imports[${index}]`
    const entry = readObject(item, p, errors, ['path', 'bytes', 'imported_by'])
    if (entry === undefined) return
    readRepoPath(entry.path, `${p}.path`, errors, pathRules)
    readInt(entry.bytes, `${p}.bytes`, errors, { min: 0 })
    readRepoPaths(entry.imported_by, `${p}.imported_by`, errors, pathRules, { nonEmpty: true })
  })
  readStringArray(m.warnings, '$.warnings', errors, { item: { nonEmpty: true } })

  if (policy !== undefined && tier !== undefined) {
    const expected = policy[tier]
    // v0.1.17 live run 19: a receipt for a shorter pass (a 4-turn repair) names its turns; its reserve
    // and allowance follow from them, never above the tier's maxTurns.
    const turns = m.max_turns === undefined ? undefined : readInt(m.max_turns, '$.max_turns', errors, { min: 1, max: expected.maxTurns })
    const wantedReserve = dynamicReserveFor(expected, turns)
    const wantedMax = turns === undefined ? expected.maxInitial : expected.softCap - wantedReserve
    const pairs: [string, unknown, unknown][] = [
      ['model', model, expected.model],
      ['dynamic_reserve', reserve, wantedReserve],
      ['max_initial_allowed', maxInitial, wantedMax],
      ['soft_cap', softCap, expected.softCap],
      ['hard_cap', hardCap, expected.hardCap],
    ]
    for (const [field, actual, wanted] of pairs) {
      if (actual !== undefined && actual !== wanted) {
        errors.push(`$.${field}: ${JSON.stringify(actual)} differs from the ${tier} policy's ${JSON.stringify(wanted)}`)
      }
    }
  }
}

/** A measure-task report (ADMIT or MUST_SPLIT, unsigned): every invariant between its numbers. */
export function validateBudgetMeasurement(value: unknown, policy?: BudgetPolicy): ValidationResult<BudgetMeasurement> {
  const errors: Errors = []
  checkMeasurement(value, errors, policy, false)
  return result(value, errors)
}

/** A signed ADMIT receipt file. The HMAC itself is checked by the supervisor (it needs the key). */
export function validateBudgetReceipt(value: unknown, policy?: BudgetPolicy): ValidationResult<BudgetReceipt> {
  const errors: Errors = []
  checkMeasurement(value, errors, policy, true)
  return result(value, errors)
}

// ---------------------------------------------------------------------------------------------
// Telemetry and SwarmEvent

/** Per-request usage as `turn.step` / stream-json report it. */
export type RequestUsage = {
  input_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

/** Context occupancy of one request: what the circuit breaker compares to softCap / hardCap. */
export function stepContextTokens(usage: RequestUsage): number {
  return usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
}

/** The SDK result's `modelUsage` entry, as an AGENT_USAGE event carries it (camelCase, per model). */
export type SdkModelUsage = {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  costUSD?: number
}

/** Billing totals across every model in an SDK result's `modelUsage` (auxiliary calls included). */
export function cumulativeBilledFromModelUsage(modelUsage: Readonly<Record<string, SdkModelUsage>>): {
  cumulative_billed_input_tokens: number
  cumulative_billed_output_tokens: number
  cumulative_cache_read_input_tokens: number
  cumulative_cache_creation_input_tokens: number
  cost_usd: number
} {
  const totals = {
    cumulative_billed_input_tokens: 0,
    cumulative_billed_output_tokens: 0,
    cumulative_cache_read_input_tokens: 0,
    cumulative_cache_creation_input_tokens: 0,
    cost_usd: 0,
  }
  for (const usage of Object.values(modelUsage)) {
    totals.cumulative_billed_input_tokens += usage.inputTokens
    totals.cumulative_billed_output_tokens += usage.outputTokens
    totals.cumulative_cache_read_input_tokens += usage.cacheReadInputTokens
    totals.cumulative_cache_creation_input_tokens += usage.cacheCreationInputTokens
    totals.cost_usd += usage.costUSD ?? 0
  }
  return totals
}

export function zeroTokenCounts(): LedgerTokenCounts {
  return { fresh_input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
}

export function addTokenCounts(a: LedgerTokenCounts, b: LedgerTokenCounts): LedgerTokenCounts {
  return {
    fresh_input_tokens: a.fresh_input_tokens + b.fresh_input_tokens,
    cache_read_input_tokens: a.cache_read_input_tokens + b.cache_read_input_tokens,
    cache_creation_input_tokens: a.cache_creation_input_tokens + b.cache_creation_input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
  }
}

export function sumTokenCounts(counts: LedgerTokenCounts): number {
  return counts.fresh_input_tokens + counts.cache_read_input_tokens + counts.cache_creation_input_tokens + counts.output_tokens
}

function countsOfModelUsage(usage: SdkModelUsage): LedgerTokenCounts {
  return {
    fresh_input_tokens: usage.inputTokens,
    cache_read_input_tokens: usage.cacheReadInputTokens,
    cache_creation_input_tokens: usage.cacheCreationInputTokens,
    output_tokens: usage.outputTokens,
  }
}

/**
 * Splits an SDK result's `modelUsage` into the agent's totals over EVERY model key and the
 * non-primary (auxiliary) models' own counts, so nothing an agent spent is left out.
 */
export function ledgerCountsFromModelUsage(
  modelUsage: Readonly<Record<string, SdkModelUsage>>,
  primaryModel: string,
): { totals: LedgerTokenCounts; auxiliaryByModel: Record<string, LedgerTokenCounts> } {
  let totals = zeroTokenCounts()
  const auxiliaryByModel: Record<string, LedgerTokenCounts> = {}
  for (const model of Object.keys(modelUsage).sort()) {
    const usage = modelUsage[model]
    if (usage === undefined) continue
    const counts = countsOfModelUsage(usage)
    totals = addTokenCounts(totals, counts)
    if (model !== primaryModel) auxiliaryByModel[model] = counts
  }
  return { totals, auxiliaryByModel }
}

export type SwarmEventType = 'PROGRESS' | 'WAVE_ROLLOVER' | 'AGENT_USAGE' | 'BLOCKED' | 'NEEDS_USER' | 'DONE'

type EventBase = { at: string; mission_id: string }

/** The approved plan, sent once in the first PROGRESS event of a run. */
export type ProgressPlan = {
  staging_branch: string
  total_waves: number
  waves: { wave_number: number; task_ids: string[] }[]
  tasks: TaskProgressRecord[]
}

export type ProgressEvent = EventBase & {
  type: 'PROGRESS'
  /** The wave this event is about; 0 before the first wave. */
  wave_number: number
  message: string
  wave_phase?: WavePhase
  /** A task's full record; its `wave` must equal `wave_number`. */
  task?: TaskProgressRecord
  plan?: ProgressPlan
  anchor_progress?: AnchorProgress
  review_cycle?: number
  /** Cumulative count of deterministic zero-token steps so far. */
  deterministic_steps?: number
}

/**
 * Usage of one agent run. `step_context_tokens` always carries the latest request's context
 * size, for the gauges and the circuit breaker. The billed tokens come in one of three ways:
 * - LIVE_STREAM_ESTIMATE: `delta`, tokens streamed since this agent's previous event, added up;
 * - RECONCILED_MODEL_USAGE: `model_usage`, the SDK result's final usage over every model key,
 *   which REPLACES whatever was estimated (so nothing is counted twice);
 * - PARTIAL_ON_ABORT: the agent was killed mid-stream; an optional last `delta` is added and the
 *   totals streamed so far are kept.
 */
export type AgentUsageEvent = EventBase & {
  type: 'AGENT_USAGE'
  agent_run_id: string
  role: LedgerRole
  tier: LedgerTier
  primary_model: string
  wave: number
  task_id?: string
  task_title: string
  /** Turns completed so far. */
  turn: number
  max_turns?: number
  step_context_tokens: number
  soft_cap: number
  hard_cap: number
  accounting_source: LedgerAccountingSource
  lifecycle_status: LedgerLifecycleStatus
  delta?: LedgerTokenCounts
  model_usage?: Record<string, SdkModelUsage>
  current_action?: string
  current_file?: string
}

export type SwarmEvent =
  | ProgressEvent
  | (EventBase & { type: 'WAVE_ROLLOVER'; from_wave: number; to_wave: number; total_waves: number })
  | AgentUsageEvent
  | (EventBase & {
      type: 'BLOCKED'
      reason: string
      task_id?: string
      /** The failure code that leads `reason` (`VERIFY_FAILED`, `WORKER_FAILED`, `ABORTED`, ...). */
      code?: string
      /** The board's status once the run stopped (`FAILED`, `BLOCKED`, `ABORTED`, ...). */
      board_status?: BoardStatus
      /** Repo-relative log of the failing step, when one was written. */
      log_path?: string
      /** Repo-relative `.swarm/logs/<task>.partial.diff` saved for the failing task, when one exists. */
      partial_diff_path?: string
      proof_summary?: ProofSummaryFacts
      /** v0.1.16: the staging branch's git state when the run stopped. */
      staging?: StagingFacts
      /** v0.1.16: the engine's OC / INV / PR tallies when the run stopped (exact, not inferred). */
      anchor_progress?: AnchorProgress
    })
  | (EventBase & { type: 'NEEDS_USER'; question: string; proof_summary?: ProofSummaryFacts; staging?: StagingFacts; anchor_progress?: AnchorProgress })
  | (EventBase & {
      type: 'DONE'
      staging_branch: string
      commits: string[]
      summary: string
      outcomes_proven: number
      outcomes_total: number
      proof_summary?: ProofSummaryFacts
      staging?: StagingFacts
      anchor_progress?: AnchorProgress
    })

/**
 * What `swarm/<mission_id>` holds against the run's base when a run stops (v0.1.16, FEAT-12), so
 * every terminal wake-up can say whether work is already committed while the base stays untouched.
 */
export type StagingFacts = {
  branch: string
  base_branch: string
  /** The commit the run started from. */
  base_commit: string
  /** The staging branch's head, or null when the branch does not exist. */
  head_commit: string | null
  /** First-parent commits on the staging branch past base_commit (one per merged task). */
  commits_ahead: number
  /** Task ids whose merge commits are on the staging branch, oldest first (at most 50). */
  staged: string[]
  /** The base branch still points at base_commit. */
  base_untouched: boolean
}

/**
 * The proof ledger's headline (v0.1.13), carried by DONE and BLOCKED for the one-line wake-up
 * summary: PR-* rows VERIFIED of all, red-on-base checks passed, mutants killed, and the waivers.
 */
export type ProofSummaryFacts = {
  verified: number
  total: number
  red: number
  killed: number
  waivers: number
  tags: string[]
  /** v0.1.14: PR-* rows VERIFIED at each assurance tier (exhaustive, bounded, sampled). */
  tiers?: { exhaustive: number; bounded: number; sampled: number }
  /** v0.1.14: the mission ran with verification_mode 'disabled' ("no verification"). */
  verification_disabled?: boolean
  /** v0.1.16: micro-mutants tested (killed counts those that failed a test). */
  mutants_tested?: number
  /**
   * v0.1.16 (100x verification): every check of the run by verify-ledger tier. `passed` of
   * `total` passed; the tier counts say how much each pass proves (`bounded` is not a proof,
   * `sampled` is tests only).
   */
  checks?: ProofCheckTally
  /** v0.1.16: mutable sites in the covered files (`mutants_tested` of them were tested). */
  mutant_sites?: number
  /** v0.1.16: tasks whose bounded gate repair (gatefix) succeeded. */
  self_healed?: number
  /** v0.1.18 (run 27): tasks the proof gates checked; `red` of them have a red-on-base proof. */
  gated_tasks?: number
  /** v0.1.18 (run 27): gated tasks with no red-on-base proof (feature, or a waived red check). */
  no_red_tasks?: string[]
  /** v0.1.18 (run 27): integration gates the run SKIPPED, one phrase per gate and reason. */
  skipped_gates?: string[]
}

export type ProofCheckTally = {
  total: number
  passed: number
  exhaustive: number
  seam_exhaustive: number
  bounded: number
  sampled: number
  static_audit: number
  waived: number
  unverified: number
}
export const PROOF_CHECK_TALLY_KEYS: readonly (keyof ProofCheckTally)[] = ['total', 'passed', 'exhaustive', 'seam_exhaustive', 'bounded', 'sampled', 'static_audit', 'waived', 'unverified']

/** How much a passing check actually proves (v0.1.14), strongest first. */
export type AssuranceLevel = 'exhaustive' | 'bounded' | 'sampled' | 'waived' | 'unverified'
export const ASSURANCE_LEVELS: readonly AssuranceLevel[] = ['exhaustive', 'bounded', 'sampled', 'waived', 'unverified']

function checkProofSummary(value: unknown, path: string, errors: Errors): void {
  const summary = readObject(value, path, errors, ['verified', 'total', 'red', 'killed', 'waivers', 'tags'], ['tiers', 'verification_disabled', 'mutants_tested', 'checks', 'mutant_sites', 'self_healed', 'gated_tasks', 'no_red_tasks', 'skipped_gates'])
  if (summary === undefined) return
  if (summary.checks !== undefined) {
    const checks = readObject(summary.checks, `${path}.checks`, errors, [...PROOF_CHECK_TALLY_KEYS])
    if (checks !== undefined) {
      const n = Object.fromEntries(PROOF_CHECK_TALLY_KEYS.map(key => [key, readInt(checks[key], `${path}.checks.${key}`, errors, { min: 0 })]))
      if (n.passed !== undefined && n.total !== undefined && n.passed > n.total) errors.push(`${path}.checks.passed: ${n.passed} exceeds total ${n.total}`)
    }
  }
  for (const key of ['mutant_sites', 'self_healed', 'gated_tasks'] as const) if (summary[key] !== undefined) readInt(summary[key], `${path}.${key}`, errors, { min: 0 })
  for (const key of ['no_red_tasks', 'skipped_gates'] as const) {
    const list = summary[key] === undefined ? undefined : readStringArray(summary[key], `${path}.${key}`, errors, { item: { maxLength: 300 } })
    if (list !== undefined && list.length > 12) errors.push(`${path}.${key}: at most 12 items`)
  }
  if (summary.tiers !== undefined) {
    const tiers = readObject(summary.tiers, `${path}.tiers`, errors, ['exhaustive', 'bounded', 'sampled'])
    if (tiers !== undefined) for (const key of ['exhaustive', 'bounded', 'sampled'] as const) readInt(tiers[key], `${path}.tiers.${key}`, errors, { min: 0 })
  }
  readBoolean(summary.verification_disabled, `${path}.verification_disabled`, errors)
  const verified = readInt(summary.verified, `${path}.verified`, errors, { min: 0 })
  const total = readInt(summary.total, `${path}.total`, errors, { min: 0 })
  for (const key of ['red', 'killed', 'waivers'] as const) readInt(summary[key], `${path}.${key}`, errors, { min: 0 })
  const tags = readStringArray(summary.tags, `${path}.tags`, errors, { unique: true, item: { pattern: /^[a-z0-9_-]{1,12}$/, patternName: 'short waiver tag' } })
  if (tags !== undefined && tags.length > 6) errors.push(`${path}.tags: at most 6 tags`)
  if (verified !== undefined && total !== undefined && verified > total) errors.push(`${path}.verified: ${verified} exceeds total ${total}`)
  if (summary.mutants_tested !== undefined) {
    const tested = readInt(summary.mutants_tested, `${path}.mutants_tested`, errors, { min: 0 })
    if (tested !== undefined && typeof summary.killed === 'number' && summary.killed > tested) errors.push(`${path}.killed: ${summary.killed} exceeds mutants_tested ${tested}`)
    if (tested !== undefined && typeof summary.mutant_sites === 'number' && tested > summary.mutant_sites) errors.push(`${path}.mutants_tested: ${tested} exceeds mutant_sites ${summary.mutant_sites}`)
  }
}

export const STAGING_STAGED_MAX = 50

function checkStagingFacts(value: unknown, path: string, errors: Errors): void {
  const facts = readObject(value, path, errors, ['branch', 'base_branch', 'base_commit', 'head_commit', 'commits_ahead', 'staged', 'base_untouched'])
  if (facts === undefined) return
  readString(facts.branch, `${path}.branch`, errors, { pattern: GIT_REF, patternName: 'git branch name' })
  readString(facts.base_branch, `${path}.base_branch`, errors, { pattern: GIT_REF, patternName: 'git branch name' })
  readString(facts.base_commit, `${path}.base_commit`, errors, { pattern: COMMIT_SHA, patternName: 'git commit sha' })
  if (facts.head_commit !== null) readString(facts.head_commit, `${path}.head_commit`, errors, { pattern: COMMIT_SHA, patternName: 'git commit sha or null' })
  readInt(facts.commits_ahead, `${path}.commits_ahead`, errors, { min: 0 })
  const staged = readStringArray(facts.staged, `${path}.staged`, errors, { unique: true, item: { pattern: TOKEN_ID, patternName: 'task id' } })
  if (staged !== undefined && staged.length > STAGING_STAGED_MAX) errors.push(`${path}.staged: at most ${STAGING_STAGED_MAX} ids`)
  readBoolean(facts.base_untouched, `${path}.base_untouched`, errors)
}

export const SWARM_EVENT_TYPES: readonly SwarmEventType[] = [
  'PROGRESS',
  'WAVE_ROLLOVER',
  'AGENT_USAGE',
  'BLOCKED',
  'NEEDS_USER',
  'DONE',
]
const PROGRESS_MESSAGE_MAX_CHARS = 200
const FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/
const SDK_USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'] as const

// ---------------------------------------------------------------------------------------------
// TelemetryOutcome (one row of `.swarm/telemetry/outcomes.jsonl`)

export const TELEMETRY_ROLES: readonly TelemetryRole[] = ['worker', 'fix_worker']
export const TELEMETRY_TASK_STATUSES: readonly TelemetryTaskStatus[] = ['DONE', 'NEED_CONTEXT', 'SOFT_CAPPED', 'HARD_CAPPED', 'FAILED', 'ABORTED']
export const TELEMETRY_REVIEW_VERDICTS: readonly TelemetryReviewVerdict[] = ['PASS', 'FAIL', 'SKIPPED']
export const TELEMETRY_FAILURE_CATEGORIES: readonly TelemetryFailureCategory[] = [
  'NONE',
  'OUTCOME_MISS',
  'INVARIANT_BREAK',
  'PROOF_FAIL',
  'VERIFY_FAIL',
  'CONTEXT_CAP',
  'NEED_CONTEXT',
  'MERGE_CONFLICT',
  'ABORTED',
  'TRANSPORT_ERROR',
]
const TELEMETRY_ACTUAL_TOKEN_FIELDS = ['fresh_input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'] as const
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/
const TELEMETRY_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/

/** The correlation key of one worker attempt. */
export function telemetryRecordId(missionId: string, wave: number, taskId: string, attempt: number): string {
  return `${missionId}:w${wave}:${taskId}:a${attempt}`
}

/** Repo-relative POSIX directory of a task's telemetry artifacts. */
export function telemetryArtifactDir(missionId: string, taskId: string): string {
  return `.swarm/telemetry/artifacts/${missionId}/${taskId}`
}

export const TELEMETRY_ESTIMATE_MODES: readonly TelemetryEstimateMode[] = ['count_tokens', 'pessimistic_fallback']
export const TELEMETRY_NEED_CONTEXT_CATEGORIES: readonly TelemetryNeedContextCategory[] = ['alias_or_config', 'barrel_or_reexport', 'test_fixture', 'relative_import', 'other']
export const TELEMETRY_MAX_FILE_EXTENSIONS = 8
const FILE_EXTENSION = /^\.[a-z0-9]{1,16}$/
/** Optional on every row: v0.1.10 rows have none of them and still validate. */
const TELEMETRY_CALIBRATION_FIELDS = ['estimate_mode', 'admitted_initial_tokens', 'admitted_slice_bytes', 'turn1_actual_tokens', 'verify_duration_ms', 'need_context_category', 'file_extensions', 'blocker_kind', 'first_pass_yield', 'rework_tokens', 'rework_ratio', 'fault_attribution'] as const

/** v0.1.16: where a fault entered the pipeline (NONE when no fault was recorded). */
export type TelemetryFaultAttribution = 'NONE' | 'PLAN_OMISSION' | 'MODEL_DRIFT' | 'LINT_CAUGHT_IN_LOOP'
export const TELEMETRY_FAULT_ATTRIBUTIONS: readonly TelemetryFaultAttribution[] = ['NONE', 'PLAN_OMISSION', 'MODEL_DRIFT', 'LINT_CAUGHT_IN_LOOP']

/** What a worker's report_blocker named (v0.1.14; v0.1.18: out_of_scope, a file the task must change but may not). */
export type WorkerBlockerKind = 'missing_slice' | 'broken_toolchain' | 'missing_env_or_cred' | 'contradictory_spec' | 'out_of_scope'
export const WORKER_BLOCKER_KINDS: readonly WorkerBlockerKind[] = ['missing_slice', 'broken_toolchain', 'missing_env_or_cred', 'contradictory_spec', 'out_of_scope']

function checkTelemetry(value: unknown, errors: Errors): void {
  const row = readObject(value, '$', errors, [
    'record_id',
    'mission_id',
    'wave',
    'task_id',
    'attempt',
    'role',
    'ts',
    'skill_version',
    'policy_hash',
    'git_head',
    'tier',
    'model',
    'prediction',
    'actual',
    'review',
    'escalated_for_missing_spec',
    'user_aborted_after_dispatch',
    'artifact_dir',
  ], TELEMETRY_CALIBRATION_FIELDS)
  if (row === undefined) return
  const missionId = readString(row.mission_id, '$.mission_id', errors, { pattern: MISSION_SLUG, patternName: 'mission slug' })
  const wave = readInt(row.wave, '$.wave', errors, { min: 1 })
  const taskId = readString(row.task_id, '$.task_id', errors, { pattern: TELEMETRY_TASK_ID, patternName: 'task id' })
  const attempt = readInt(row.attempt, '$.attempt', errors, { min: 0, max: 99 })
  const recordId = readString(row.record_id, '$.record_id', errors, { nonEmpty: true })
  if (recordId !== undefined && missionId !== undefined && wave !== undefined && taskId !== undefined && attempt !== undefined) {
    const expected = telemetryRecordId(missionId, wave, taskId, attempt)
    if (recordId !== expected) errors.push(`$.record_id: ${JSON.stringify(recordId)} != ${JSON.stringify(expected)}`)
  }
  readEnum(row.role, '$.role', errors, TELEMETRY_ROLES)
  const ts = readString(row.ts, '$.ts', errors, { pattern: UTC_TIME, patternName: 'ISO-8601 UTC timestamp' })
  if (ts !== undefined && UTC_TIME.test(ts) && !Number.isFinite(Date.parse(ts))) errors.push(`$.ts: ${JSON.stringify(ts)} is not a real date`)
  readString(row.skill_version, '$.skill_version', errors, { pattern: SEMVER, patternName: 'semver version' })
  readString(row.policy_hash, '$.policy_hash', errors, { pattern: HEX64, patternName: 'sha256 hex digest' })
  readString(row.git_head, '$.git_head', errors, { pattern: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, patternName: 'full git commit id' })
  readEnum(row.tier, '$.tier', errors, WORKER_TIERS)
  readString(row.model, '$.model', errors, { pattern: /^claude-[a-z0-9-]+$/, patternName: 'model id' })

  const prediction = readObject(row.prediction, '$.prediction', errors, [
    'measured_initial',
    'dynamic_reserve',
    'max_initial_allowed',
    'splits_before_admit',
    'verdict',
    'measurement_mode',
  ])
  if (prediction !== undefined) {
    const measured = readInt(prediction.measured_initial, '$.prediction.measured_initial', errors, { min: 0 })
    readInt(prediction.dynamic_reserve, '$.prediction.dynamic_reserve', errors, { min: 0 })
    const max = readInt(prediction.max_initial_allowed, '$.prediction.max_initial_allowed', errors, { min: 1 })
    readInt(prediction.splits_before_admit, '$.prediction.splits_before_admit', errors, { min: 0 })
    readEnum(prediction.verdict, '$.prediction.verdict', errors, ['ADMIT'] as const)
    readEnum(prediction.measurement_mode, '$.prediction.measurement_mode', errors, MEASUREMENT_MODES)
    if (measured !== undefined && max !== undefined && measured > max) {
      errors.push(`$.prediction.measured_initial: ${measured} exceeds max_initial_allowed ${max} on an ADMIT`)
    }
  }

  const actual = readObject(row.actual, '$.actual', errors, [
    'peak_context',
    'turns',
    'max_turns',
    'soft_cap_hit',
    'hard_cap_hit',
    'truncations',
    'blocked_reads',
    'status',
    'verify_exit',
    'duration_ms',
    ...TELEMETRY_ACTUAL_TOKEN_FIELDS,
    'total_billed_tokens',
    'accounting_source',
  ])
  if (actual !== undefined) {
    readInt(actual.peak_context, '$.actual.peak_context', errors, { min: 0 })
    const turns = readInt(actual.turns, '$.actual.turns', errors, { min: 0 })
    const maxTurns = readInt(actual.max_turns, '$.actual.max_turns', errors, { min: 1 })
    if (turns !== undefined && maxTurns !== undefined && turns > maxTurns) errors.push(`$.actual.turns: ${turns} exceeds max_turns ${maxTurns}`)
    readBoolean(actual.soft_cap_hit, '$.actual.soft_cap_hit', errors)
    readBoolean(actual.hard_cap_hit, '$.actual.hard_cap_hit', errors)
    readInt(actual.truncations, '$.actual.truncations', errors, { min: 0 })
    readInt(actual.blocked_reads, '$.actual.blocked_reads', errors, { min: 0 })
    readEnum(actual.status, '$.actual.status', errors, TELEMETRY_TASK_STATUSES)
    if (actual.verify_exit !== null) readInt(actual.verify_exit, '$.actual.verify_exit', errors, { min: -1 })
    readInt(actual.duration_ms, '$.actual.duration_ms', errors, { min: 0 })
    let sum = 0
    let complete = true
    for (const key of TELEMETRY_ACTUAL_TOKEN_FIELDS) {
      const n = readInt(actual[key], `$.actual.${key}`, errors, { min: 0 })
      if (n === undefined) complete = false
      else sum += n
    }
    const total = readInt(actual.total_billed_tokens, '$.actual.total_billed_tokens', errors, { min: 0 })
    if (complete && total !== undefined && total !== sum) errors.push(`$.actual.total_billed_tokens: ${total} != the sum of its four counts ${sum}`)
    readEnum(actual.accounting_source, '$.actual.accounting_source', errors, LEDGER_ACCOUNTING_SOURCES)
  }

  const review = readObject(row.review, '$.review', errors, ['opus_verdict', 'fix_cycles', 'failure_category'])
  if (review !== undefined) {
    readEnum(review.opus_verdict, '$.review.opus_verdict', errors, TELEMETRY_REVIEW_VERDICTS)
    readInt(review.fix_cycles, '$.review.fix_cycles', errors, { min: 0 })
    readEnum(review.failure_category, '$.review.failure_category', errors, TELEMETRY_FAILURE_CATEGORIES)
  }
  readBoolean(row.escalated_for_missing_spec, '$.escalated_for_missing_spec', errors)
  const aborted = readBoolean(row.user_aborted_after_dispatch, '$.user_aborted_after_dispatch', errors)
  if (aborted === true && review !== undefined && review.opus_verdict !== 'SKIPPED') {
    errors.push('$.review.opus_verdict: a row aborted after dispatch carries SKIPPED')
  }
  const dir = readString(row.artifact_dir, '$.artifact_dir', errors, { nonEmpty: true })
  if (dir !== undefined && missionId !== undefined && taskId !== undefined && dir !== telemetryArtifactDir(missionId, taskId)) {
    errors.push(`$.artifact_dir: ${JSON.stringify(dir)} != ${JSON.stringify(telemetryArtifactDir(missionId, taskId))}`)
  }
  checkTelemetryCalibration(row, errors)
}

function checkTelemetryCalibration(row: Record<string, unknown>, errors: Errors): void {
  if (row.estimate_mode !== undefined) readEnum(row.estimate_mode, '$.estimate_mode', errors, TELEMETRY_ESTIMATE_MODES)
  if (row.admitted_initial_tokens !== undefined) readInt(row.admitted_initial_tokens, '$.admitted_initial_tokens', errors, { min: 0 })
  if (row.admitted_slice_bytes !== undefined) readInt(row.admitted_slice_bytes, '$.admitted_slice_bytes', errors, { min: 0 })
  if (row.turn1_actual_tokens !== undefined && row.turn1_actual_tokens !== null) readInt(row.turn1_actual_tokens, '$.turn1_actual_tokens', errors, { min: 0 })
  if (row.verify_duration_ms !== undefined && row.verify_duration_ms !== null) readInt(row.verify_duration_ms, '$.verify_duration_ms', errors, { min: 0 })
  if (row.need_context_category !== undefined && row.need_context_category !== null) readEnum(row.need_context_category, '$.need_context_category', errors, TELEMETRY_NEED_CONTEXT_CATEGORIES)
  if (row.blocker_kind !== undefined) readEnum(row.blocker_kind, '$.blocker_kind', errors, WORKER_BLOCKER_KINDS)
  if (row.first_pass_yield !== undefined) readBoolean(row.first_pass_yield, '$.first_pass_yield', errors)
  if (row.rework_tokens !== undefined) readInt(row.rework_tokens, '$.rework_tokens', errors, { min: 0 })
  if (row.rework_ratio !== undefined) {
    const ratio = row.rework_ratio
    if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) errors.push('$.rework_ratio: a number in [0, 1]')
  }
  if (row.fault_attribution !== undefined) readEnum(row.fault_attribution, '$.fault_attribution', errors, TELEMETRY_FAULT_ATTRIBUTIONS)
  if (row.file_extensions !== undefined) {
    const list = readStringArray(row.file_extensions, '$.file_extensions', errors, { unique: true, item: { pattern: FILE_EXTENSION, patternName: 'lowercase file extension' } })
    if (list !== undefined && list.length > TELEMETRY_MAX_FILE_EXTENSIONS) errors.push(`$.file_extensions: at most ${TELEMETRY_MAX_FILE_EXTENSIONS} items, got ${list.length}`)
  }
}

export function validateTelemetryOutcome(value: unknown): ValidationResult<TelemetryOutcome> {
  const errors: Errors = []
  checkTelemetry(value, errors)
  return result(value, errors)
}

/** v0.1.16: one mission-level terminal row of outcomes.jsonl (distinct from the per-attempt rows). */
/** A mission row's terminal status: the board's terminal statuses (shared/status.ts). */
export const MISSION_OUTCOME_STATUSES = TERMINAL_BOARD_STATUSES
export type MissionOutcome = {
  record_kind: 'mission'
  mission_id: string
  recorded_at: string
  /** 1-based count of this mission's runs (supervise() runs and setup-time stops) in outcomes.jsonl. */
  run_seq: number
  terminal_status: (typeof MISSION_OUTCOME_STATUSES)[number]
  /** The code prefix of the stop reason (e.g. PLAN_NOT_WRITTEN); null on DONE. */
  failure_code: string | null
  /** plan_waves refusals carrying a PLAN_CHECK_* code, cumulative over this mission's runs. */
  plan_check_rejections: number
  /** Orchestrator tokens of THIS run only (v0.1.17 audit: no longer cumulative); fresh + cache read + cache write + output. */
  orch_tokens: number
  /** First-pass yield over this run's task rows; null when no task ran. */
  first_pass_yield: number | null
  rework_tokens: number
  /** v0.1.17 audit: the supervisor run this row closes (board.run_id); absent on older rows. */
  run_id?: string
  /** v0.1.17 audit: this run's worker + fix-worker tokens. */
  worker_tokens?: number
  /** v0.1.17 audit: this run's tokens over every agent on the board (the wake-up "Whole run" total). */
  total_tokens?: number
}

/** True for a parsed line that claims to be a mission row (the attempt validator never sees it). */
export function isMissionOutcomeLine(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { record_kind?: unknown }).record_kind === 'mission'
}

export function validateMissionOutcome(value: unknown): ValidationResult<MissionOutcome> {
  const errors: Errors = []
  const row = readObject(value, '$', errors, ['record_kind', 'mission_id', 'recorded_at', 'run_seq', 'terminal_status', 'failure_code', 'plan_check_rejections', 'orch_tokens', 'first_pass_yield', 'rework_tokens'], ['run_id', 'worker_tokens', 'total_tokens'])
  if (row !== undefined) {
    readString(row.run_id, '$.run_id', errors, { pattern: TOKEN_ID, patternName: 'run id' })
    readInt(row.worker_tokens, '$.worker_tokens', errors, { min: 0 })
    readInt(row.total_tokens, '$.total_tokens', errors, { min: 0 })
    if (row.record_kind !== 'mission') errors.push('$.record_kind: must be "mission"')
    readString(row.mission_id, '$.mission_id', errors, { pattern: MISSION_SLUG, patternName: 'mission slug' })
    const at = readString(row.recorded_at, '$.recorded_at', errors, { nonEmpty: true, maxLength: 40 })
    if (at !== undefined && !UTC_TIME.test(at)) errors.push('$.recorded_at: must be a UTC ISO-8601 time')
    readInt(row.run_seq, '$.run_seq', errors, { min: 1 })
    readEnum(row.terminal_status, '$.terminal_status', errors, MISSION_OUTCOME_STATUSES)
    if (row.failure_code !== null && row.failure_code !== undefined) readString(row.failure_code, '$.failure_code', errors, { pattern: FAILURE_CODE, patternName: 'failure code' })
    readInt(row.plan_check_rejections, '$.plan_check_rejections', errors, { min: 0 })
    readInt(row.orch_tokens, '$.orch_tokens', errors, { min: 0 })
    readInt(row.rework_tokens, '$.rework_tokens', errors, { min: 0 })
    const fpy = row.first_pass_yield
    if (fpy !== null && fpy !== undefined && (typeof fpy !== 'number' || !Number.isFinite(fpy) || fpy < 0 || fpy > 1)) errors.push('$.first_pass_yield: a number in [0, 1] or null')
    // v0.1.16: cross-field rules: only a DONE run has no failure code; no task ran => no rework to report.
    const hasCode = row.failure_code !== null && row.failure_code !== undefined
    if (row.terminal_status === 'DONE' && hasCode) errors.push('$.failure_code: must be null when terminal_status is DONE')
    if (typeof row.terminal_status === 'string' && row.terminal_status !== 'DONE' && (MISSION_OUTCOME_STATUSES as readonly string[]).includes(row.terminal_status) && !hasCode) errors.push('$.failure_code: required unless terminal_status is DONE')
    if ((fpy === null || fpy === undefined) && typeof row.rework_tokens === 'number' && row.rework_tokens > 0) errors.push('$.rework_tokens: must be 0 when first_pass_yield is null (no task ran)')
  }
  return result(value, errors)
}

// ---------------------------------------------------------------------------------------------
// EvalSuite (`skills/*/evals/evals.json`, skill-creator compatible)

export const EVAL_MACHINE_CHECK_TYPES: readonly EvalMachineCheckType[] = [
  'tool_called',
  'tool_not_called',
  'script_invoked',
  'verdict',
  'field_equals',
  'field_at_most',
  'field_at_least',
  'order',
  'error_code',
  'output_contains',
  'output_not_contains',
  'count_at_most',
  'count_equals',
]
const EVAL_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const EVAL_CHECK_ID = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/

function readScore(value: unknown, path: string, errors: Errors): number | undefined {
  const score = readNumber(value, path, errors, { min: 0 })
  if (score !== undefined && score > 1) errors.push(`${path}: must be <= 1, got ${score}`)
  return score
}

function checkEvalExpected(value: unknown, path: string, errors: Errors): void {
  if (typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    readNumber(value, path, errors)
    return
  }
  const list = readArray(value, path, errors, { nonEmpty: true })
  list?.forEach((item, index) => {
    if (typeof item === 'string') return
    if (typeof item === 'number') readNumber(item, `${path}[${index}]`, errors)
    else errors.push(`${path}[${index}]: expected string or number, got ${describe(item)}`)
  })
}

/** The check types whose `target` the $0 grader resolves against an observed JSON value. */
export const EVAL_FIELD_CHECK_TYPES: readonly EvalMachineCheckType[] = ['field_equals', 'field_at_most', 'field_at_least']

/** One step of an eval target: a field (`.length` of an array or string included), an index (negative from the end), every element, or the elements whose `key` equals `value`. */
export type EvalTargetStep = { field: string } | { index: number } | { each: true } | { where: [string, string] }

const EVAL_TARGET_FIELD = /^[A-Za-z_][A-Za-z0-9_]*/
const EVAL_TARGET_SELECTOR = /^\[(?:(-?\d+)|(\*)|([A-Za-z_][A-Za-z0-9_]*)=([A-Za-z0-9_.-]+))\]/

/**
 * Parses a machine-check target: `board.waves[*].task_ids.length`, `measurements[-1].verdict`,
 * `receipts[tier=haiku].worst_case_tokens`. Anything else is refused, so no check silently relies
 * on syntax the grader does not evaluate.
 */
export function parseEvalTarget(target: string): { ok: true; steps: EvalTargetStep[] } | { ok: false; error: string } {
  const steps: EvalTargetStep[] = []
  let rest = target
  let expectField = true
  while (rest !== '') {
    if (expectField) {
      const field = EVAL_TARGET_FIELD.exec(rest)
      if (field === null) return { ok: false, error: `expected a field name at ${JSON.stringify(rest)}` }
      steps.push({ field: field[0] })
      rest = rest.slice(field[0].length)
      expectField = false
      continue
    }
    if (rest.startsWith('.')) {
      rest = rest.slice(1)
      expectField = true
      if (rest === '') return { ok: false, error: 'target ends with "."' }
      continue
    }
    const selector = EVAL_TARGET_SELECTOR.exec(rest)
    if (selector === null) return { ok: false, error: `expected ".field" or a [N], [-N], [*] or [key=value] selector at ${JSON.stringify(rest)}` }
    if (selector[1] !== undefined) steps.push({ index: Number(selector[1]) })
    else if (selector[2] !== undefined) steps.push({ each: true })
    else steps.push({ where: [selector[3] as string, selector[4] as string] })
    rest = rest.slice(selector[0].length)
  }
  if (steps.length === 0) return { ok: false, error: 'target is empty' }
  return { ok: true, steps }
}

/** Every value `target` names in `observed` (`[*]` and `[key=value]` fan out); [] when nothing matches. Throws on an unparsable target. */
export function resolveEvalTarget(observed: unknown, target: string): unknown[] {
  const parsed = parseEvalTarget(target)
  if (!parsed.ok) throw new Error(`eval target ${JSON.stringify(target)}: ${parsed.error}`)
  let values: unknown[] = [observed]
  for (const step of parsed.steps) {
    const next: unknown[] = []
    for (const value of values) {
      if ('field' in step) {
        if (step.field === 'length' && (Array.isArray(value) || typeof value === 'string')) next.push(value.length)
        else if (isRecord(value) && Object.hasOwn(value, step.field)) next.push(value[step.field])
      } else if (!Array.isArray(value)) continue
      else if ('index' in step) {
        const at = step.index < 0 ? value.length + step.index : step.index
        if (at >= 0 && at < value.length) next.push(value[at])
      } else if ('each' in step) next.push(...value)
      else next.push(...value.filter(item => isRecord(item) && Object.hasOwn(item, step.where[0]) && String(item[step.where[0]]) === step.where[1]))
    }
    values = next
  }
  return values
}

/**
 * Grades one field_equals / field_at_most / field_at_least check: every value its target names
 * must satisfy it, and a target that names nothing fails.
 */
export function gradeFieldCheck(check: EvalMachineCheck, observed: unknown): { pass: true } | { pass: false; reason: string } {
  if (!EVAL_FIELD_CHECK_TYPES.includes(check.type)) return { pass: false, reason: `${check.type} is not a field check` }
  const parsed = parseEvalTarget(check.target)
  if (!parsed.ok) return { pass: false, reason: parsed.error }
  const values = resolveEvalTarget(observed, check.target)
  if (values.length === 0) return { pass: false, reason: `${check.target} resolves to nothing` }
  for (const value of values) {
    const ok =
      check.type === 'field_equals'
        ? value !== undefined && canonicalJson(value) === canonicalJson(check.expected)
        : typeof value === 'number' && typeof check.expected === 'number' && (check.type === 'field_at_most' ? value <= check.expected : value >= check.expected)
    if (!ok) return { pass: false, reason: `${check.target} = ${value === undefined ? 'undefined' : canonicalJson(value)} fails ${check.type} ${canonicalJson(check.expected)}` }
  }
  return { pass: true }
}

function checkEvalCase(value: unknown, path: string, index: number, errors: Errors): void {
  const entry = readObject(value, path, errors, ['id', 'name', 'prompt', 'expected_output', 'files', 'assertions', 'machine_checks'])
  if (entry === undefined) return
  const id = readInt(entry.id, `${path}.id`, errors, { min: 1 })
  if (id !== undefined && id !== index + 1) errors.push(`${path}.id: ids run 1..N in order, expected ${index + 1}, got ${id}`)
  readString(entry.name, `${path}.name`, errors, { nonEmpty: true, maxLength: 120 })
  readString(entry.prompt, `${path}.prompt`, errors, { nonEmpty: true, minNonWhitespace: 20 })
  readString(entry.expected_output, `${path}.expected_output`, errors, { nonEmpty: true, minNonWhitespace: 20 })
  readStringArray(entry.files, `${path}.files`, errors, { unique: true, item: { nonEmpty: true } })
  // skill-creator turns each text assertion into one grader: concrete statements, never structured objects.
  readStringArray(entry.assertions, `${path}.assertions`, errors, { nonEmpty: true, unique: true, item: { nonEmpty: true, minNonWhitespace: 10, maxLength: 400 } })
  const checks = readArray(entry.machine_checks, `${path}.machine_checks`, errors, { nonEmpty: true })
  const seen = new Set<string>()
  checks?.forEach((item, at) => {
    const where = `${path}.machine_checks[${at}]`
    const check = readObject(item, where, errors, ['id', 'type', 'target', 'expected'])
    if (check === undefined) return
    const cid = readString(check.id, `${where}.id`, errors, { pattern: EVAL_CHECK_ID, patternName: 'machine check id' })
    if (cid !== undefined) {
      if (seen.has(cid)) errors.push(`${where}.id: duplicate ${JSON.stringify(cid)}`)
      seen.add(cid)
    }
    const type = readEnum(check.type, `${where}.type`, errors, EVAL_MACHINE_CHECK_TYPES)
    const target = readString(check.target, `${where}.target`, errors, { nonEmpty: true })
    if (check.expected !== undefined) checkEvalExpected(check.expected, `${where}.expected`, errors)
    // A field check is graded by resolveEvalTarget: its target must be syntax the grader evaluates.
    if (type !== undefined && target !== undefined && EVAL_FIELD_CHECK_TYPES.includes(type)) {
      const parsed = parseEvalTarget(target)
      if (!parsed.ok) errors.push(`${where}.target: ${parsed.error}`)
      if (type !== 'field_equals' && typeof check.expected !== 'number') errors.push(`${where}.expected: ${type} needs a number`)
    }
  })
}

/** A skill-creator `evals/evals.json`, strict: ids 1..N, text `assertions` (one grader each) plus `machine_checks`. */
export function validateEvalSuite(value: unknown): ValidationResult<EvalSuite> {
  const errors: Errors = []
  const suite = readObject(value, '$', errors, ['skill_name', 'metadata', 'evals'])
  if (suite !== undefined) {
    readString(suite.skill_name, '$.skill_name', errors, { pattern: EVAL_SKILL_NAME, patternName: 'skill name' })
    const metadata = readObject(suite.metadata, '$.metadata', errors, ['skill_version', 'baseline_score', 'target_score'])
    if (metadata !== undefined) {
      readString(metadata.skill_version, '$.metadata.skill_version', errors, { pattern: SEMVER, patternName: 'semver version' })
      const baseline = readScore(metadata.baseline_score, '$.metadata.baseline_score', errors)
      const target = readScore(metadata.target_score, '$.metadata.target_score', errors)
      if (baseline !== undefined && target !== undefined && target < baseline) errors.push(`$.metadata.target_score: ${target} is below baseline_score ${baseline}`)
    }
    const evals = readArray(suite.evals, '$.evals', errors, { nonEmpty: true })
    const names = new Map<string, number>()
    evals?.forEach((item, index) => {
      checkEvalCase(item, `$.evals[${index}]`, index, errors)
      const name = isRecord(item) && typeof item.name === 'string' ? item.name : undefined
      if (name === undefined) return
      const first = names.get(name)
      if (first !== undefined) errors.push(`$.evals[${index}].name: duplicate ${JSON.stringify(name)} (also at $.evals[${first}])`)
      else names.set(name, index)
    })
  }
  return result(value, errors)
}

function checkModelUsage(value: unknown, path: string, errors: Errors, primaryModel: string | undefined): void {
  const usage = readObject(value, path, errors, [], isRecord(value) ? Object.keys(value) : [])
  if (usage === undefined) return
  const models = Object.keys(usage)
  if (models.length === 0) {
    errors.push(`${path}: must name at least one model`)
    return
  }
  if (primaryModel !== undefined && !models.includes(primaryModel)) {
    errors.push(`${path}: has no entry for primary_model ${JSON.stringify(primaryModel)}`)
  }
  for (const model of models) {
    const modelPath = `${path}[${JSON.stringify(model)}]`
    if (!MODEL_ID.test(model)) {
      errors.push(`${modelPath}: ${JSON.stringify(model)} is not a valid model id`)
    }
    const entry = readObject(usage[model], modelPath, errors, SDK_USAGE_FIELDS, ['costUSD'])
    if (entry === undefined) continue
    for (const key of SDK_USAGE_FIELDS) readInt(entry[key], `${modelPath}.${key}`, errors, { min: 0 })
    readNumber(entry.costUSD, `${modelPath}.costUSD`, errors, { min: 0 })
  }
}

function checkAgentUsage(event: Record<string, unknown>, errors: Errors): void {
  readString(event.agent_run_id, '$.agent_run_id', errors, { pattern: TOKEN_ID, patternName: 'agent run id' })
  const role = readEnum(event.role, '$.role', errors, LEDGER_ROLES)
  const tier = readEnum(event.tier, '$.tier', errors, LEDGER_TIERS)
  if (role !== undefined && tier !== undefined && !ledgerTierAllowedForRole(role, tier)) {
    errors.push(`$.tier: ${JSON.stringify(tier)} is not a tier for role ${JSON.stringify(role)}`)
  }
  if ((role === 'worker' || role === 'fix_worker') && event.task_id === undefined) {
    errors.push(`$.task_id: required for role ${JSON.stringify(role)}`)
  }
  const primaryModel = readString(event.primary_model, '$.primary_model', errors, { pattern: MODEL_ID, patternName: 'model id' })
  readInt(event.wave, '$.wave', errors, { min: 0 })
  readString(event.task_title, '$.task_title', errors, { nonEmpty: true, maxLength: TASK_TITLE_MAX_CHARS })
  const turn = readInt(event.turn, '$.turn', errors, { min: 0 })
  const maxTurns = readInt(event.max_turns, '$.max_turns', errors, { min: 1 })
  if (turn !== undefined && maxTurns !== undefined && turn > maxTurns) {
    errors.push(`$.turn: ${turn} exceeds max_turns ${maxTurns}`)
  }
  readInt(event.step_context_tokens, '$.step_context_tokens', errors, { min: 0 })
  const softCap = readInt(event.soft_cap, '$.soft_cap', errors, { min: 1 })
  const hardCap = readInt(event.hard_cap, '$.hard_cap', errors, { min: 1 })
  if (softCap !== undefined && hardCap !== undefined && softCap > hardCap) {
    errors.push(`$.soft_cap: ${softCap} exceeds hard_cap ${hardCap}`)
  }
  readString(event.current_action, '$.current_action', errors, { maxLength: CURRENT_ACTION_MAX_CHARS })
  if (event.current_file !== undefined) {
    readRepoPath(event.current_file, '$.current_file', errors, { allowLineRange: true, allowGlobs: false })
  }

  const source = readEnum(event.accounting_source, '$.accounting_source', errors, LEDGER_ACCOUNTING_SOURCES)
  const lifecycle = readEnum(event.lifecycle_status, '$.lifecycle_status', errors, LEDGER_LIFECYCLE_STATUSES)
  if (source !== undefined && lifecycle !== undefined && !accountingSourceAllows(source, lifecycle)) {
    errors.push(`$.accounting_source: ${JSON.stringify(source)} cannot carry lifecycle_status ${JSON.stringify(lifecycle)}`)
  }
  if (event.delta !== undefined) checkTokenCounts(event.delta, '$.delta', errors)
  if (event.model_usage !== undefined) checkModelUsage(event.model_usage, '$.model_usage', errors, primaryModel)
  switch (source) {
    case 'LIVE_STREAM_ESTIMATE':
      if (event.delta === undefined) errors.push('$.delta: required when accounting_source is "LIVE_STREAM_ESTIMATE"')
      if (event.model_usage !== undefined) errors.push('$.model_usage: only "RECONCILED_MODEL_USAGE" carries model_usage')
      break
    case 'RECONCILED_MODEL_USAGE':
      if (event.model_usage === undefined) errors.push('$.model_usage: required when accounting_source is "RECONCILED_MODEL_USAGE"')
      if (event.delta !== undefined) errors.push('$.delta: "RECONCILED_MODEL_USAGE" replaces estimates and carries no delta')
      break
    case 'PARTIAL_ON_ABORT':
      if (event.model_usage !== undefined) errors.push('$.model_usage: only "RECONCILED_MODEL_USAGE" carries model_usage')
      break
    case undefined:
      break
  }
}

function checkProgress(event: Record<string, unknown>, errors: Errors): void {
  const waveNumber = readInt(event.wave_number, '$.wave_number', errors, { min: 0 })
  readString(event.message, '$.message', errors, { nonEmpty: true, maxLength: PROGRESS_MESSAGE_MAX_CHARS })
  readEnum(event.wave_phase, '$.wave_phase', errors, WAVE_PHASES)
  if (event.wave_phase !== undefined && waveNumber === 0) {
    errors.push('$.wave_phase: needs a wave_number of at least 1')
  }
  if (event.task !== undefined) {
    checkTaskProgressRecord(event.task, '$.task', errors)
    const taskWave = isRecord(event.task) ? event.task.wave : undefined
    if (typeof taskWave === 'number' && waveNumber !== undefined && taskWave !== waveNumber) {
      errors.push(`$.task.wave: ${taskWave} differs from wave_number ${waveNumber}`)
    }
  }
  if (event.anchor_progress !== undefined) checkAnchorProgress(event.anchor_progress, '$.anchor_progress', errors)
  readInt(event.review_cycle, '$.review_cycle', errors, { min: 0 })
  readInt(event.deterministic_steps, '$.deterministic_steps', errors, { min: 0 })

  if (event.plan === undefined) return
  const plan = readObject(event.plan, '$.plan', errors, ['staging_branch', 'total_waves', 'waves', 'tasks'])
  if (plan === undefined) return
  readString(plan.staging_branch, '$.plan.staging_branch', errors, { pattern: GIT_REF, patternName: 'git branch name' })
  const totalWaves = readInt(plan.total_waves, '$.plan.total_waves', errors, { min: 1 })
  const taskMap = new Map<string, Record<string, unknown>>()
  const tasks = readArray(plan.tasks, '$.plan.tasks', errors, { nonEmpty: true })
  const indexOf = new Map<string, number>()
  tasks?.forEach((item, index) => {
    checkTaskProgressRecord(item, `$.plan.tasks[${index}]`, errors)
    if (!isRecord(item) || typeof item.task_id !== 'string') return
    const first = indexOf.get(item.task_id)
    if (first !== undefined) {
      errors.push(`$.plan.tasks[${index}].task_id: duplicate ${JSON.stringify(item.task_id)} (also at $.plan.tasks[${first}])`)
      return
    }
    indexOf.set(item.task_id, index)
    taskMap.set(item.task_id, item)
  })
  const waves = readArray(plan.waves, '$.plan.waves', errors, { nonEmpty: true })
  if (waves === undefined) return
  if (totalWaves !== undefined && waves.length !== totalWaves) {
    errors.push(`$.plan.waves: has ${waves.length} wave(s) but total_waves is ${totalWaves}`)
  }
  waves.forEach((item, index) => {
    const wavePath = `$.plan.waves[${index}]`
    const wave = readObject(item, wavePath, errors, ['wave_number', 'task_ids'])
    if (wave === undefined) return
    const number = readInt(wave.wave_number, `${wavePath}.wave_number`, errors, { min: 1 })
    if (number !== undefined && number !== index + 1) {
      errors.push(`${wavePath}.wave_number: expected ${index + 1}, got ${number}`)
    }
    readStringArray(wave.task_ids, `${wavePath}.task_ids`, errors, { nonEmpty: true, unique: true, item: { pattern: TOKEN_ID, patternName: 'task id' } })
  })
  if (tasks !== undefined) {
    checkWavePlan(waves, '$.plan.waves', taskMap, id => `$.plan.tasks[${indexOf.get(id) ?? -1}]`, errors)
  }
}

/** Fields every v1 run-stream event carries. */
export const SWARM_EVENT_BASE_FIELDS: readonly string[] = ['type', 'at', 'mission_id']

/**
 * Each v1 run-stream event type's own fields: [required, optional]. The documented schema of the
 * PROGRESS / WAVE_ROLLOVER / AGENT_USAGE / BLOCKED / NEEDS_USER / DONE event kinds (shared/events.ts).
 */
export const SWARM_EVENT_SHAPES: Readonly<Record<SwarmEventType, readonly [readonly string[], readonly string[]]>> = {
  PROGRESS: [
    ['wave_number', 'message'],
    ['wave_phase', 'task', 'plan', 'anchor_progress', 'review_cycle', 'deterministic_steps'],
  ],
  WAVE_ROLLOVER: [['from_wave', 'to_wave', 'total_waves'], []],
  AGENT_USAGE: [
    [
      'agent_run_id',
      'role',
      'tier',
      'primary_model',
      'wave',
      'task_title',
      'turn',
      'step_context_tokens',
      'soft_cap',
      'hard_cap',
      'accounting_source',
      'lifecycle_status',
    ],
    ['task_id', 'max_turns', 'delta', 'model_usage', 'current_action', 'current_file'],
  ],
  BLOCKED: [['reason'], ['task_id', 'code', 'board_status', 'log_path', 'partial_diff_path', 'proof_summary', 'staging', 'anchor_progress']],
  NEEDS_USER: [['question'], ['proof_summary', 'staging', 'anchor_progress']],
  DONE: [['staging_branch', 'commits', 'summary', 'outcomes_proven', 'outcomes_total'], ['proof_summary', 'staging', 'anchor_progress']],
}

export type SwarmEventReadOptions = {
  /**
   * Keep fields this version does not know (a newer supervisor's), at any depth, instead of
   * refusing the event; they stay on the returned value unchanged. Known fields are still checked.
   */
  tolerant?: boolean
}

export function validateSwarmEvent(value: unknown, options: SwarmEventReadOptions = {}): ValidationResult<SwarmEvent> {
  if (options.tolerant !== true) return checkSwarmEvent(value)
  keepUnknownFields = true
  try {
    return checkSwarmEvent(value)
  } finally {
    keepUnknownFields = false
  }
}

function checkSwarmEvent(value: unknown): ValidationResult<SwarmEvent> {
  const errors: Errors = []
  if (!isRecord(value)) {
    errors.push(`$: expected object, got ${describe(value)}`)
    return result(value, errors)
  }
  const type = readEnum(value.type, '$.type', errors, SWARM_EVENT_TYPES)
  if (value.type === undefined) {
    errors.push('$.type: required field missing')
  }
  if (type === undefined) return result(value, errors)

  const base = SWARM_EVENT_BASE_FIELDS
  const [required, optional] = SWARM_EVENT_SHAPES[type]
  const event = readObject(value, '$', errors, [...base, ...required], optional)
  if (event === undefined) return result(value, errors)
  readIsoTime(event.at, '$.at', errors)
  readString(event.mission_id, '$.mission_id', errors, { pattern: MISSION_SLUG, patternName: 'mission slug', maxLength: 64 })
  readString(event.task_id, '$.task_id', errors, { pattern: TOKEN_ID, patternName: 'task id' })
  if (event.staging !== undefined) checkStagingFacts(event.staging, '$.staging', errors)
  if (type !== 'PROGRESS' && event.anchor_progress !== undefined) checkAnchorProgress(event.anchor_progress, '$.anchor_progress', errors)

  switch (type) {
    case 'PROGRESS':
      checkProgress(event, errors)
      break
    case 'WAVE_ROLLOVER': {
      const from = readInt(event.from_wave, '$.from_wave', errors, { min: 0 })
      const to = readInt(event.to_wave, '$.to_wave', errors, { min: 1 })
      const total = readInt(event.total_waves, '$.total_waves', errors, { min: 1 })
      if (from !== undefined && to !== undefined && to !== from + 1) {
        errors.push(`$.to_wave: expected ${from + 1}, got ${to}`)
      }
      if (to !== undefined && total !== undefined && to > total) {
        errors.push(`$.to_wave: ${to} exceeds total_waves ${total}`)
      }
      break
    }
    case 'AGENT_USAGE':
      checkAgentUsage(event, errors)
      break
    case 'BLOCKED':
      readString(event.reason, '$.reason', errors, { nonEmpty: true })
      readString(event.code, '$.code', errors, { pattern: FAILURE_CODE, patternName: 'failure code (A-Z, digits, _)' })
      readEnum(event.board_status, '$.board_status', errors, BOARD_STATUSES)
      if (event.log_path !== undefined) readRepoPath(event.log_path, '$.log_path', errors, { allowLineRange: false, allowGlobs: false })
      if (event.partial_diff_path !== undefined) readRepoPath(event.partial_diff_path, '$.partial_diff_path', errors, { allowLineRange: false, allowGlobs: false })
      if (event.proof_summary !== undefined) checkProofSummary(event.proof_summary, '$.proof_summary', errors)
      break
    case 'NEEDS_USER':
      readString(event.question, '$.question', errors, { nonEmpty: true })
      if (event.proof_summary !== undefined) checkProofSummary(event.proof_summary, '$.proof_summary', errors)
      break
    case 'DONE': {
      readString(event.staging_branch, '$.staging_branch', errors, { pattern: GIT_REF, patternName: 'git branch name' })
      readStringArray(event.commits, '$.commits', errors, { unique: true, item: { pattern: COMMIT_SHA, patternName: 'git commit sha' } })
      readString(event.summary, '$.summary', errors, { nonEmpty: true })
      const proven = readInt(event.outcomes_proven, '$.outcomes_proven', errors, { min: 0 })
      const total = readInt(event.outcomes_total, '$.outcomes_total', errors, { min: 1 })
      if (proven !== undefined && total !== undefined && proven > total) {
        errors.push(`$.outcomes_proven: ${proven} exceeds outcomes_total ${total}`)
      }
      if (event.proof_summary !== undefined) checkProofSummary(event.proof_summary, '$.proof_summary', errors)
      break
    }
  }
  return result(value, errors)
}
