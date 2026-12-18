// Wave planner and conflict engine: verifies every task's signed ADMIT receipt, 100% OC-*/PR-*
// coverage and an acyclic dependency graph, then packs tasks into waves deterministically,
// writes `.swarm/board.json` and renders the execution plan, all with zero model tokens.
import { auditTaskPacket } from '../shared/task-audit'
import type { VerifyCmdEnv } from '../shared/task-audit'
import { verifyCmdEnvOf } from './dependency-roots'
import { readVerifyLedger } from './verify-ledger'
import { probeVerifyCommands } from './verify-probe'
import type { VerifyProbeOptions } from './verify-probe'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { acceptsWork } from '../shared/status'
import {
  CANDIDATE_EXTRA_FIELDS,
  DEFAULT_TASK_MODE,
  anchorHashPreimage,
  checkWaveProofGates,
  compareCodeUnits,
  dropUnknownBoardFields,
  dropUnknownFields,
  extractBudgetManifestPayload,
  isSafeTaskId,
  receiptSignedPayload,
  stripLineRange,
  transitiveDependents,
  validateBoardState,
  validateBudgetReceipt,
  validateMissionPacket,
  validateOutcomeAnchor,
  validateTaskPacket,
  briefSaysNoVerification,
} from '../shared/schemas'
import type {
  BoardState,
  BoardWave,
  BudgetManifestPayload,
  BudgetPolicy,
  BudgetReceipt,
  OutcomeAnchor,
  SpecCard,
  TaskMode,
  TaskPacket,
  TaskProgressRecord,
  WaveProofGate,
} from '../shared/schemas'
import { constraintsWaiveGate, isTestFilePath } from './anti-slack'
import type { EditSlices } from '../shared/edit-slices'
import { ONE_WAY_DOOR_CALLOUT, isOneWayDoor } from './spec-card'
import { loadVerifiedPackets, writeBoundPackets } from './packet-store'
import { recordAdvisories } from './advisory-stats'
import { PLAN_CHECK_ONE_WAY_NEEDS_CHECK, PLAN_DRAFT_FIELDS_DROPPED, planCheck, planCheckAdvisories, planCheckWarnings } from './plan-check'
import type { PlanCheckTask, PlanWarning } from './plan-check'
import { missionCommandsOf, missionCorpusOf, missionLiteralSetsOf, repoImportsOf, repoOneWaySignals, repoRefactorDoorSignals } from './plan-prep'
import { openEventLog, readEventLog } from './kernel/log'
import { normalizePlan, reanchorTask } from './planner/normalize'
import type { NormalizeFix, NormalizeMeasure, NormalizeResult, ReanchorFailure } from './planner/normalize'
import type { CswarmEvent } from '../shared/events'
import { assertBoardTransition, boardPath as boardFilePath, readBoard, resolveBaseBranch, withBoardLock, writeBoardAtomic } from './board-store'
import {
  CswarmError,
  EXECUTION_PLAN_TEMPLATE_PATH,
  errorJson,
  formatErrorDetails,
  hexDigestsEqual,
  hmacSha256Hex,
  loadPolicy,
  messageOf,
  readFilePrefix,
  readJsonFile,
  readReceiptKey,
  resolveCommit,
  resolveRepoRoot,
  sha256Hex,
  specCardSha256,
  editSlicesSha256,
  isEntryPoint,
  writeFileAtomic,
} from './support'

export const MAX_TASKS_PER_WAVE = 3

export type PlanIssue = { code: string; message: string; task_id?: string; ids?: string[] }

export type PlanOptions = {
  tasksPath: string
  boardPath: string
  outPath: string
  maxPerWave?: number
  /** Repository root; defaults to the cwd. */
  repo?: string
  now?: Date
  policyPath?: string
  templatePath?: string
  /** v0.1.16: dry-run each new verify_cmd on the clean staging tree first (the engine sets this). */
  probe?: VerifyProbeOptions
  /** v0.2 E7.5 (#65): the deterministic measure_task the $0 normalizer re-measures with; absent, the plan is checked as sent. */
  normalize?: NormalizeMeasure
  /** v0.2 E7.8 (#68): told of each task whose refs or slices the normalizer could not re-anchor (the plan refuses it as REANCHOR_FAILED). */
  onReanchorFailed?: (failure: ReanchorFailure) => void | Promise<void>
}

export type PlanResult = {
  total_waves: number
  max_per_wave: number
  waves: { wave_number: number; task_ids: string[]; worker_ids: string[]; reviewer_id: string }[]
  board_path: string
  packets_path: string
  plan_path: string
  /** F8 + D4: non-blocking plan-check warnings (literal spray, advisory rules), then the draft's dropped fields (#242); absent when there are none. */
  warnings?: PlanWarning[]
  /** v0.2 E7.5 (#65): what the $0 normalizer fixed before the plan check; absent when nothing. */
  normalized?: NormalizeFix[]
}

type Candidate = {
  task_id: string
  title: string
  raw: Record<string, unknown>
  payload: BudgetManifestPayload
  depends_on: string[]
  satisfies_outcomes: string[]
  produces_proofs: string[]
  exclusive_resources?: string[]
  receipt_hash: string
  pickup_branch?: string
  pickup_pr?: string
}

const REQUIRED_TASK_FIELDS = [
  'task_id',
  'title',
  'tier',
  'read_only_refs',
  'edit_targets',
  'depends_on',
  'satisfies_outcomes',
  'produces_proofs',
  'contract',
  'verify_cmd',
  'receipt_hash',
] as const

/**
 * v0.1.16 audit: a refusal with more than one issue opens with `N plan-check issues: CODE1, CODE2:`
 * (so the codes survive the board's 300-char reason clip), then lists each issue once,
 * `T1: CODE: message` per line.
 */
function fail(issues: PlanIssue[]): never {
  const first = issues[0] as PlanIssue
  const codes = [...new Set(issues.map(issue => issue.code))].join(', ')
  const summary = issues.length === 1 ? first.message : `${issues.length} plan-check issues: ${codes}:${formatErrorDetails(issues, '', Number.POSITIVE_INFINITY)}`
  throw new CswarmError(first.code, summary, issues)
}

// ---------------------------------------------------------------------------------------------
// Tasks

function readTaskList(path: string): unknown[] {
  const raw = readJsonFile(path, 'INVALID_TASKS', 'tasks file')
  const list = Array.isArray(raw) ? raw : typeof raw === 'object' && raw !== null && Array.isArray((raw as { tasks?: unknown }).tasks) ? (raw as { tasks: unknown[] }).tasks : undefined
  if (list === undefined) fail([{ code: 'INVALID_TASKS', message: `${path} must hold { "tasks": [...] } or an array of tasks` }])
  return list
}

function readTasks(path: string, issues: PlanIssue[], env?: VerifyCmdEnv): Candidate[] {
  return parseTasks(readTaskList(path), issues, env)
}

// ---------------------------------------------------------------------------------------------
// v0.2 E7.5 (#65): the $0 normalizer's hooks into planning

/**
 * The commit `raw`'s receipt was measured at when the receipt is genuine and still signs every field
 * of `raw` (verifyReceipt against the receipt's own head); undefined for a missing, forged, stale-policy
 * or out-of-date receipt, or a task that does not parse. Only such a receipt is rebound.
 */
function genuineReceiptHead(root: string, raw: Record<string, unknown>, keyHex: string, policy: BudgetPolicy, policyHash: string, env: VerifyCmdEnv): string | undefined {
  const issues: PlanIssue[] = []
  const [task] = parseTasks([raw], issues, env)
  if (task === undefined || issues.length > 0) return undefined
  let head: unknown
  try {
    head = (JSON.parse(readFileSync(receiptPath(root, task.receipt_hash), 'utf8')) as { git_head?: unknown }).git_head
  } catch {
    return undefined
  }
  if (typeof head !== 'string') return undefined
  return verifyReceipt(task, root, keyHex, policy, policyHash, head).issue === undefined ? head : undefined
}

/**
 * Runs the normalizer over `list` at `head` (design §3.6): literal spelling, seam_contract upstream_files
 * derived from imports (#225), then every genuine receipt measured elsewhere (or voided by a card fix)
 * re-anchored (#68) and re-measured at `head`. Undefined, and the plan checked
 * as sent, when there is nothing to normalize or the receipt key cannot be read (the check reports it).
 */
async function normalizeList(root: string, list: readonly unknown[], head: string, mission: BoardState['mission'] | undefined, carriers: readonly PlanCheckTask[], measure: NormalizeMeasure, policyPath: string | undefined, onReanchorFailed?: PlanOptions['onReanchorFailed']): Promise<NormalizeResult | undefined> {
  const tasks = list.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item))
  if (tasks.length === 0 || tasks.length !== list.length) return undefined
  let keyHex: string
  try {
    keyHex = readReceiptKey(root)
  } catch {
    return undefined
  }
  const { policy, policyHash } = loadPolicy(policyPath)
  const env = verifyCmdEnvOf(root)
  const missionLiterals = mission === undefined ? [] : missionLiteralSetsOf(root, mission).required
  const normalized = await normalizePlan({ tasks, head, missionLiterals, carriers, receiptHeadOf: task => genuineReceiptHead(root, task, keyHex, policy, policyHash, env), measure, importsOf: repoImportsOf(root), reanchor: (task, from, to) => reanchorTask(root, task, from, to) })
  for (const failure of normalized.reanchor_failed) await onReanchorFailed?.(failure)
  return normalized
}

/** #68: a task whose refs or slices could not be carried to the plan's head keeps its old receipt, which signs lines at another commit: it is measured again from the head. */
function reanchorIssues(normalized: NormalizeResult | undefined): PlanIssue[] {
  return (normalized?.reanchor_failed ?? []).map(item => ({
    code: 'REANCHOR_FAILED',
    task_id: item.task_id,
    message: `task ${item.task_id}: its line ranges were measured at ${item.from.slice(0, 12)} and could not be re-anchored to the plan's head ${item.to.slice(0, 12)} (${item.reason}); read the ranges again at the head, measure it again and submit the plan again`,
  }))
}

/** A task whose genuine receipt the normalizer re-measured at the plan's head and that no longer fits: a split, the model's call. */
function unfitIssues(normalized: NormalizeResult | undefined): PlanIssue[] {
  return (normalized?.unfit ?? []).map(item => ({
    code: 'RECEIPT_NOT_ADMITTED',
    task_id: item.task_id,
    message: `task ${item.task_id}: its receipt was measured at ${item.measured_at.slice(0, 12)}; re-measured at the plan's head it is ${item.verdict}${item.measured_initial === undefined || item.max_initial_allowed === undefined ? '' : ` (${item.measured_initial} of ${item.max_initial_allowed} tokens)`}: split it, measure the parts and submit the plan again`,
  }))
}

const normalizedOf = (normalized: NormalizeResult | undefined): { normalized?: NormalizeFix[] } => (normalized === undefined || normalized.fixes.length === 0 ? {} : { normalized: normalized.fixes })

/** The baseline dry run (verify-probe.ts): a refused plan names each broken verify_cmd. */
async function probeOrFail(list: readonly unknown[], probe: VerifyProbeOptions, env: VerifyCmdEnv): Promise<void> {
  const broken = await probeVerifyCommands(list, { ...probe, env })
  if (broken.length > 0) fail(broken)
}

/** The board's mission as the probe's corpus; no readable mission, no pre-existing-red check. */
function missionCorpusOption(root: string, boardPath: string): { missionCorpus?: string; missionCommands?: string[] } {
  try {
    const board = JSON.parse(readFileSync(boardPath, 'utf8')) as { mission?: unknown }
    if (typeof board.mission !== 'object' || board.mission === null) return {}
    return { missionCorpus: missionCorpusOf(root, board.mission as never), missionCommands: missionCommandsOf(board.mission as never) }
  } catch {
    return {}
  }
}

function parseTasks(list: readonly unknown[], issues: PlanIssue[], env?: VerifyCmdEnv): Candidate[] {
  if (list.length === 0) fail([{ code: 'EMPTY_TASKS', message: 'tasks[] is empty: there is nothing to plan' }])

  const seen = new Set<string>()
  const out: Candidate[] = []
  list.forEach((item, index) => {
    const where = `tasks[${index}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      issues.push({ code: 'INVALID_TASK', message: `${where}: expected an object` })
      return
    }
    const task = item as Record<string, unknown>
    const id = task.task_id
    if (!isSafeTaskId(id)) {
      issues.push({ code: 'INVALID_TASK_ID', message: `${where}.task_id: ${JSON.stringify(id) ?? 'undefined'} is not a safe slug (letters, digits, "_" or "-", 1..48 chars)` })
      return
    }
    if (seen.has(id)) {
      issues.push({ code: 'DUPLICATE_TASK_ID', message: `${where}.task_id: duplicate ${JSON.stringify(id)}`, task_id: id })
      return
    }
    seen.add(id)

    const errors: string[] = []
    const allowed = new Set<string>([...REQUIRED_TASK_FIELDS, ...CANDIDATE_EXTRA_FIELDS, 'exclusive_resources'])
    for (const key of Object.keys(task)) {
      if (!allowed.has(key)) errors.push(key === 'worker_id' || key === 'worktree' ? `$.${key}: assigned by plan-waves` : `$.${key}: unknown field`)
    }
    for (const key of REQUIRED_TASK_FIELDS) if (task[key] === undefined) errors.push(`$.${key}: required field missing`)
    const payload = extractBudgetManifestPayload(task)
    if (!payload.ok) errors.push(...payload.errors)
    for (const key of ['pickup_branch', 'pickup_pr'] as const) {
      if (task[key] !== undefined && (typeof task[key] !== 'string' || (task[key] as string).trim() === '' || /[\x00-\x1f`]/.test(task[key] as string))) {
        errors.push(`$.${key}: expected a non-empty single-line string without backticks`)
      }
    }
    if (payload.ok) {
      // Shape-check the packet this task becomes (paths now canonical); a self-dependency is left to the cycle check.
      const probe = packetOf(task, payload.value, 1)
      const verdict = validateTaskPacket(probe)
      if (!verdict.ok) errors.push(...verdict.errors.filter(error => !error.startsWith("$.depends_on: must not contain the task's own id")))
    }
    if (errors.length > 0 || !payload.ok) {
      issues.push({ code: 'INVALID_TASK', message: `task ${id} is invalid: ${[...new Set(errors)].join('; ')}`, task_id: id })
      return
    }
    // v0.1.16 hermetic bridge: a worker only knows its packet and only reaches its worktree.
    const audit = auditTaskPacket({ task_id: id, contract: payload.value.contract, verify_cmd: payload.value.verify_cmd }, env)
    if (audit.length > 0) {
      for (const issue of audit) issues.push({ code: issue.code, message: issue.message, task_id: id })
      return
    }
    out.push({
      task_id: id,
      title: task.title as string,
      raw: task,
      payload: payload.value,
      depends_on: task.depends_on as string[],
      satisfies_outcomes: task.satisfies_outcomes as string[],
      produces_proofs: task.produces_proofs as string[],
      ...(task.exclusive_resources === undefined ? {} : { exclusive_resources: task.exclusive_resources as string[] }),
      receipt_hash: task.receipt_hash as string,
      ...(task.pickup_branch === undefined ? {} : { pickup_branch: task.pickup_branch as string }),
      ...(task.pickup_pr === undefined ? {} : { pickup_pr: task.pickup_pr as string }),
    })
  })
  return out.sort((a, b) => compareCodeUnits(a.task_id, b.task_id))
}

export function workerIdOf(wave: number, taskId: string): string {
  return `w${wave}-${taskId}`
}

function packetOf(task: Record<string, unknown>, payload: BudgetManifestPayload, wave: number): TaskPacket {
  const id = task.task_id as string
  return {
    task_id: id,
    title: task.title as string,
    worker_id: workerIdOf(wave, id),
    tier: payload.tier,
    worktree: `.swarm/wt/${workerIdOf(wave, id)}`,
    read_only_refs: payload.read_only_refs,
    edit_targets: payload.edit_targets,
    ...(task.exclusive_resources === undefined ? {} : { exclusive_resources: task.exclusive_resources as string[] }),
    depends_on: task.depends_on as string[],
    satisfies_outcomes: task.satisfies_outcomes as string[],
    produces_proofs: task.produces_proofs as string[],
    contract: payload.contract,
    verify_cmd: payload.verify_cmd,
    receipt_hash: task.receipt_hash as string,
    // Not budget fields: the receipt does not cover them, the packet carries them to the worker and reviewer.
    ...(task.task_mode === undefined ? {} : { task_mode: task.task_mode as TaskMode }),
    ...(task.test_seam === undefined ? {} : { test_seam: task.test_seam as string }),
    ...(task.spec_card === undefined ? {} : { spec_card: task.spec_card as SpecCard }),
    ...(task.edit_slices === undefined ? {} : { edit_slices: task.edit_slices as EditSlices }),
  }
}

// ---------------------------------------------------------------------------------------------
// Board draft and anchor

const BOARD_FIELDS = new Set([
  'schema_version',
  'mission',
  'base_branch',
  'base_commit',
  'staging_branch',
  'supervisor_pid',
  'supervisor_start_ticks',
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
  'escalation',
  'wave_proof_gates',
  // v0.1.16 audit P0-2: a re-plan of the written board carries its generation forward.
  'plan_generation',
  // v0.1.17 audit: the supervisor run whose ledger entries the mission row sums.
  'run_id',
  // v0.2 #36: the measurement mode the mission is pinned to.
  'measurement_mode',
])

type Draft = Record<string, unknown> & { mission: BoardState['mission']; outcome_anchor: OutcomeAnchor }

export { PLAN_DRAFT_FIELDS_DROPPED }

/** #242: the board sections a plan carries over from the draft as they are; their unknown fields are dropped by the board's own read (#14). */
const DRAFT_CARRIED_SECTIONS = ['decisions', 'agent_ledger', 'escalation'] as const

const rebase = (fields: readonly string[], at: string): string[] => fields.map(field => field.replace(/^\$/, at))

/**
 * The draft board and the fields its tolerant read dropped (#242, as #14 for the board and #206 for
 * packets): a top-level key, or a field inside the mission or the anchor, that this version does not
 * know is dropped and reported, never a reason to refuse the draft; so is one nested in a section
 * the plan carries over (decisions, agent_ledger, escalation). Every known field is still
 * validated strictly, and a draft past planning is still refused.
 */
function readDraft(path: string, issues: PlanIssue[]): { draft: Draft; dropped: string[] } | undefined {
  const raw = readJsonFile(path, 'INVALID_BOARD', 'board')
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    issues.push({ code: 'INVALID_BOARD', message: `${path} must hold a JSON object` })
    return undefined
  }
  const board = raw as Record<string, unknown>
  const errors: string[] = []
  const missionRead = dropUnknownFields(validateMissionPacket, board.mission)
  const anchorRead = dropUnknownFields(validateOutcomeAnchor, board.outcome_anchor)
  const dropped = [
    ...Object.keys(board).filter(key => !BOARD_FIELDS.has(key)).map(key => `$.${key}`),
    ...rebase(missionRead.dropped, '$.mission'),
    ...rebase(anchorRead.dropped, '$.outcome_anchor'),
  ]
  const carried = dropUnknownBoardFields(Object.fromEntries(DRAFT_CARRIED_SECTIONS.filter(key => board[key] !== undefined).map(key => [key, board[key]])))
  dropped.push(...carried.dropped)
  const mission = validateMissionPacket(missionRead.value)
  if (!mission.ok) errors.push(...mission.errors.map(error => error.replace(/^\$/, '$.mission')))
  if (board.status !== undefined && board.status !== 'PROPOSED' && board.status !== 'APPROVED') {
    issues.push({ code: 'BOARD_NOT_PLANNABLE', message: `board status ${JSON.stringify(board.status)} is past planning (only PROPOSED or APPROVED can be planned)` })
  }
  if (board.wave_number !== undefined && board.wave_number !== 0) {
    issues.push({ code: 'BOARD_NOT_PLANNABLE', message: `board wave_number is ${JSON.stringify(board.wave_number)}: a started run is never re-planned` })
  }
  if (Array.isArray(board.waves) && board.waves.some(wave => typeof wave !== 'object' || wave === null || (wave as { phase?: unknown }).phase !== 'QUEUED')) {
    issues.push({ code: 'BOARD_NOT_PLANNABLE', message: 'the board has a wave that is no longer QUEUED' })
  }
  const anchor = validateOutcomeAnchor(anchorRead.value)
  if (!anchor.ok) {
    issues.push({ code: 'INVALID_ANCHOR', message: `board.outcome_anchor is invalid: ${anchor.errors.join('; ')}` })
  } else {
    // #242 decision: the hash is checked over the anchor as read (fields dropped), against the
    // anchor_hash its writer stored. The anchor this version plans and writes is the dropped one, so
    // it must be the anchor the writer signed: a dropped field inside the hashed part (an outcome, an
    // invariant or a proof) changes what the anchor requires, and planning without it would be
    // planning another anchor. That is refused as a newer cswarm-mod's anchor (as #206 does for a
    // packet), never a hand edit; a field dropped outside the hashed part leaves the hash intact.
    const expected = sha256Hex(anchorHashPreimage(anchor.value))
    if (anchor.value.anchor_hash !== expected) {
      const newer = anchorRead.dropped.length > 0 && sha256Hex(anchorHashPreimage(board.outcome_anchor as OutcomeAnchor)) === anchor.value.anchor_hash
      issues.push({
        code: 'INVALID_ANCHOR_HASH',
        message: newer
          ? `board.outcome_anchor.anchor_hash covers ${rebase(anchorRead.dropped, '$.outcome_anchor').join(', ')}, field(s) this version does not know, so a newer cswarm-mod wrote the anchor: update the plugin or run /swarm-reset`
          : `board.outcome_anchor.anchor_hash ${anchor.value.anchor_hash} != sha256(canonical anchor) ${expected}: the anchor was edited after it was hashed`,
      })
    }
    if (mission.ok && canonicalJson(mission.value.outcome_anchor) !== canonicalJson(anchor.value)) {
      issues.push({ code: 'INVALID_ANCHOR_HASH', message: 'board.outcome_anchor differs from board.mission.outcome_anchor' })
    }
  }
  if (errors.length > 0) issues.push({ code: 'INVALID_BOARD', message: `the board is invalid: ${errors.join('; ')}` })
  if (errors.length > 0 || !anchor.ok || !mission.ok) return undefined
  const known = Object.fromEntries(Object.entries(board).filter(([key]) => BOARD_FIELDS.has(key)))
  return { draft: { ...known, ...(carried.value as Record<string, unknown>), mission: mission.value, outcome_anchor: anchor.value }, dropped }
}

/** #242: the draft's dropped fields as one plan warning; `[]` when none were dropped. */
function draftWarnings(dropped: readonly string[]): PlanWarning[] {
  if (dropped.length === 0) return []
  return [{ code: PLAN_DRAFT_FIELDS_DROPPED, ids: [...dropped], message: `the draft board has ${dropped.join(', ')}, field(s) this version does not know; they were dropped and the plan is written without them` }]
}

/** #242: the board decision that tells the user which draft fields the plan dropped (one line, at most 600 characters). */
function draftDecision(dropped: readonly string[], at: string): BoardState['decisions'] {
  if (dropped.length === 0) return []
  const text = `${PLAN_DRAFT_FIELDS_DROPPED} ${dropped.join(', ')}: field(s) this version does not know, dropped from the draft board when it was planned`
  return [{ at, by: 'supervisor', decision: text.length > 600 ? `${text.slice(0, 597)}...` : text }]
}

type Coverage = { task_id: string; satisfies_outcomes: readonly string[]; produces_proofs: readonly string[] }

function checkCoverage(tasks: readonly Coverage[], anchor: OutcomeAnchor, gates: readonly WaveProofGate[], issues: PlanIssue[], alreadyCovered: readonly Coverage[] = []): void {
  const ocIds = anchor.must_be_true.map(entry => entry.id)
  const prIds = anchor.proof_contract.map(entry => entry.id)
  const known = new Set([...ocIds, ...prIds])
  const unknown = new Map<string, string[]>()
  for (const task of tasks) {
    for (const id of [...task.satisfies_outcomes, ...task.produces_proofs]) {
      if (!known.has(id)) unknown.set(id, [...(unknown.get(id) ?? []), task.task_id])
    }
  }
  for (const [id, by] of [...unknown].sort((a, b) => compareCodeUnits(a[0], b[0]))) {
    issues.push({ code: 'UNKNOWN_OUTCOME_OR_PROOF_ID', message: `${id} (referenced by ${by.join(', ')}) is not in the outcome anchor`, ids: [id] })
  }
  const all = [...alreadyCovered, ...tasks]
  const coveredOc = new Set(all.flatMap(task => task.satisfies_outcomes))
  const missingOc = ocIds.filter(id => !coveredOc.has(id))
  if (missingOc.length > 0) {
    issues.push({ code: 'UNCOVERED_OUTCOMES', message: `no task satisfies ${missingOc.join(', ')}`, ids: missingOc })
  }
  const coveredPr = new Set([...all.flatMap(task => task.produces_proofs), ...gates.map(gate => gate.proof_id)])
  const missingPr = prIds.filter(id => !coveredPr.has(id))
  if (missingPr.length > 0) {
    issues.push({ code: 'UNCOVERED_PROOFS', message: `no task produces, and no wave_proof_gates entry runs, ${missingPr.join(', ')}`, ids: missingPr })
  }
}

// ---------------------------------------------------------------------------------------------
// Dependency DAG

/** Kahn's algorithm; on a cycle, the closed path (rotated to its smallest id) through the remaining nodes. */
export function findCycle(tasks: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const remaining = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const [id, deps] of tasks) {
    remaining.set(id, new Set(deps).size)
    for (const dep of new Set(deps)) dependents.set(dep, [...(dependents.get(dep) ?? []), id])
  }
  const queue = [...remaining].filter(([, degree]) => degree === 0).map(([id]) => id).sort(compareCodeUnits)
  while (queue.length > 0) {
    const id = queue.shift() as string
    remaining.delete(id)
    for (const next of dependents.get(id) ?? []) {
      const degree = (remaining.get(next) ?? 0) - 1
      remaining.set(next, degree)
      if (degree === 0) queue.push(next)
    }
  }
  if (remaining.size === 0) return undefined
  // Every remaining node still waits on a remaining dependency: walk those edges until one repeats.
  const path: string[] = []
  const at = new Map<string, number>()
  let node = [...remaining.keys()].sort(compareCodeUnits)[0] as string
  while (!at.has(node)) {
    at.set(node, path.length)
    path.push(node)
    node = [...new Set(tasks.get(node) ?? [])].filter(dep => remaining.has(dep)).sort(compareCodeUnits)[0] as string
  }
  const cycle = path.slice(at.get(node))
  let start = 0
  cycle.forEach((id, index) => {
    if (compareCodeUnits(id, cycle[start] as string) < 0) start = index
  })
  const rotated = [...cycle.slice(start), ...cycle.slice(0, start)]
  return [...rotated, rotated[0] as string]
}

function ancestorsOf(id: string, deps: ReadonlyMap<string, readonly string[]>): Set<string> {
  const out = new Set<string>()
  const stack = [...(deps.get(id) ?? [])]
  while (stack.length > 0) {
    const next = stack.pop() as string
    if (out.has(next)) continue
    out.add(next)
    stack.push(...(deps.get(next) ?? []))
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Receipts

export function receiptPath(repoRoot: string, receiptHash: string): string {
  return join(repoRoot, '.swarm', 'receipts', `${receiptHash}.json`)
}

/** v0.2 E7.3 (#63): the event kind of one ADMIT receipt a planner was given (design §3.6, checkpointing). */
export const PLAN_RECEIPT_KIND = 'PLAN_RECEIPT'

/** One PLAN_RECEIPT: the candidate exactly as measured ADMIT, its receipt, the planning run and the head it was measured at. */
export type PlanReceiptRecord = { task_id: string; receipt_hash: string; agent_run_id: string; staging_head: string; candidate: Record<string, unknown> }

/** `<repo>/.swarm/plan-receipts/<mission_id>/`: the mission's PLAN_RECEIPT event log (kernel/log.ts). */
export function planReceiptLogDir(repoRoot: string, missionId: string): string {
  return join(repoRoot, '.swarm', 'plan-receipts', missionId)
}

/**
 * Appends one PLAN_RECEIPT event (fsynced) under the key `receipt:<task_id>:<receipt_hash>`, so the
 * admitted candidates outlive the planner session that measured them: a plan references them by
 * receipt and a later planning attempt resumes from them. Throws INVALID_TASK_ID for an unsafe id.
 */
export function recordPlanReceipt(repoRoot: string, missionId: string, runId: string, record: PlanReceiptRecord): CswarmEvent {
  if (!isSafeTaskId(record.task_id)) throw new CswarmError('INVALID_TASK_ID', `PLAN_RECEIPT needs a safe task_id, got ${JSON.stringify(record.task_id)}`)
  const log = openEventLog(planReceiptLogDir(repoRoot, missionId), { runId })
  try {
    return log.append({ kind: PLAN_RECEIPT_KIND, key: `receipt:${record.task_id}:${record.receipt_hash}`, data: { ...record } })
  } finally {
    log.close()
  }
}

/** The mission's PLAN_RECEIPT events in log order (an absent log is none), each with the run that wrote it. */
export function readPlanReceipts(repoRoot: string, missionId: string): (PlanReceiptRecord & { run_id: string })[] {
  const dir = planReceiptLogDir(repoRoot, missionId)
  if (!existsSync(dir)) return []
  const out: (PlanReceiptRecord & { run_id: string })[] = []
  for (const event of readEventLog(dir)) if (event.kind === PLAN_RECEIPT_KIND) out.push({ ...(event.data as PlanReceiptRecord), run_id: event.run_id })
  return out
}

function verifyReceipt(
  task: Candidate,
  repoRoot: string,
  keyHex: string,
  policy: BudgetPolicy,
  policyHash: string,
  baseCommit: string,
): { receipt?: BudgetReceipt; issue?: PlanIssue } {
  const id = task.task_id
  const path = receiptPath(repoRoot, task.receipt_hash)
  if (!existsSync(path)) {
    return { issue: { code: 'MISSING_RECEIPT', message: `task ${id}: no receipt ${task.receipt_hash} in .swarm/receipts/ (run measure-task and attach its receipt_hash)`, task_id: id } }
  }
  let receipt: Record<string, unknown>
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not a JSON object')
    receipt = parsed as Record<string, unknown>
  } catch (error) {
    return { issue: { code: 'INVALID_RECEIPT', message: `task ${id}: receipt ${task.receipt_hash} is unreadable: ${messageOf(error)}`, task_id: id } }
  }
  if (receipt.verdict !== 'ADMIT') {
    return { issue: { code: 'RECEIPT_NOT_ADMITTED', message: `task ${id}: receipt verdict is ${JSON.stringify(receipt.verdict)}, not "ADMIT"; split the task and re-measure`, task_id: id } }
  }
  // v0.1.16: a receipt signed before spec_card_sha256 existed cannot vouch for the card; refuse it rather than trust it.
  if (typeof receipt.spec_card_sha256 !== 'string') {
    return { issue: { code: 'INVALID_RECEIPT', message: `task ${id}: receipt ${task.receipt_hash} predates spec_card_sha256 (v0.1.16); re-measure`, task_id: id } }
  }
  let expected: string | undefined
  try {
    expected = hmacSha256Hex(
      keyHex,
      receiptSignedPayload({
        git_head: receipt.git_head as string,
        policy_hash: receipt.policy_hash as string,
        manifest: receipt.manifest as BudgetManifestPayload,
        measured_initial: receipt.measured_initial as number,
        verdict: 'ADMIT',
        assumed_upstream_creations: Array.isArray(receipt.assumed_upstream_creations) ? (receipt.assumed_upstream_creations as string[]) : [],
        spec_card_sha256: receipt.spec_card_sha256 as string,
        ...(typeof receipt.edit_slices_sha256 === 'string' ? { edit_slices_sha256: receipt.edit_slices_sha256 } : {}),
      }),
    )
  } catch {
    expected = undefined
  }
  if (
    expected === undefined ||
    !Array.isArray(receipt.assumed_upstream_creations) ||
    !hexDigestsEqual(expected, task.receipt_hash) ||
    receipt.receipt_hash !== task.receipt_hash
  ) {
    return { issue: { code: 'INVALID_RECEIPT_SIGNATURE', message: `task ${id}: receipt ${task.receipt_hash} fails HMAC-SHA256 verification against .swarm/receipt.key`, task_id: id } }
  }
  if (receipt.policy_hash !== policyHash) {
    return { issue: { code: 'STALE_POLICY_HASH', message: `task ${id}: receipt was measured under policy ${String(receipt.policy_hash)}, the policy is now ${policyHash}; re-measure`, task_id: id } }
  }
  if (receipt.git_head !== baseCommit) {
    return { issue: { code: 'STALE_GIT_HEAD', message: `task ${id}: receipt was measured at ${String(receipt.git_head)}, the board's base commit is ${baseCommit}; re-measure`, task_id: id } }
  }
  if (canonicalJson(receipt.manifest) !== canonicalJson(task.payload)) {
    return { issue: { code: 'MANIFEST_RECEIPT_MISMATCH', message: `task ${id}: tier/read_only_refs/edit_targets/contract/verify_cmd changed after measurement; re-measure`, task_id: id } }
  }
  if (receipt.spec_card_sha256 !== specCardSha256(task.raw.spec_card)) {
    return { issue: { code: 'RECEIPT_SPEC_CARD_TAMPERED', message: `task ${id}: spec_card differs from the card the signed receipt measured (edited, added or removed after measurement); re-measure`, task_id: id } }
  }
  // v0.1.17: the admitted line windows are signed; widening, narrowing or dropping them voids the receipt.
  if (receipt.edit_slices_sha256 !== editSlicesSha256(task.raw.edit_slices)) {
    return { issue: { code: 'RECEIPT_EDIT_SLICES_TAMPERED', message: `task ${id}: edit_slices differ from the windows the signed receipt measured (widened, narrowed, added or removed after measurement); re-measure`, task_id: id } }
  }
  const verdict = validateBudgetReceipt(receipt, policy)
  if (!verdict.ok) {
    return { issue: { code: 'INVALID_RECEIPT', message: `task ${id}: receipt is malformed: ${verdict.errors.join('; ')}`, task_id: id } }
  }
  return { receipt: verdict.value }
}

// ---------------------------------------------------------------------------------------------
// Conflicts and packing

/** An exclusive resource that names a repo path compares as that path; any other name, case-folded. */
export function normalizeResource(resource: string): string {
  const parsed = normalizeRepoPath(resource.trim(), { allowLineRange: false, allowGlobs: false })
  return parsed.ok ? parsed.filePath : resource.trim().toLowerCase()
}

/** What a task writes (edit targets), reads (line ranges stripped) and claims (exclusive resources, normalized). */
export type Footprint = { edits: Set<string>; reads: Set<string>; exclusive: Set<string> }

/** The paths and resources a task's packet names, as `tasksConflict` compares them. */
export type FootprintFields = { edit_targets: readonly string[]; read_only_refs: readonly string[]; exclusive_resources?: readonly string[] }

export function fileFootprint(fields: FootprintFields): Footprint {
  return {
    edits: new Set(fields.edit_targets),
    reads: new Set(fields.read_only_refs.map(stripLineRange)),
    exclusive: new Set((fields.exclusive_resources ?? []).map(normalizeResource)),
  }
}

function footprintOf(task: Candidate): Footprint {
  return fileFootprint({ ...task.payload, ...(task.exclusive_resources === undefined ? {} : { exclusive_resources: task.exclusive_resources }) })
}

function intersects(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) if (b.has(item)) return true
  return false
}

/**
 * u and v may not share a wave when one writes what the other writes or reads (line ranges
 * stripped), or both claim an exclusive resource. An exclusive resource that is a path also
 * excludes a task that edits that path.
 */
export function tasksConflict(u: Footprint, v: Footprint): boolean {
  return (
    intersects(u.edits, v.edits) ||
    intersects(u.edits, v.reads) ||
    intersects(v.edits, u.reads) ||
    intersects(u.exclusive, v.exclusive) ||
    intersects(u.exclusive, v.edits) ||
    intersects(v.exclusive, u.edits)
  )
}

export type TaskRisk = { transitive_dependents_count: number; architectural_risk_score: number; admitted_initial_tokens: number }
export const RISK_COVERAGE_CAP = 4
/** v0.1.17 live run 17: a bugfix task with no test file among its edit targets. */
export const PLAN_BUGFIX_WITHOUT_TEST = 'PLAN_BUGFIX_WITHOUT_TEST'
/** v0.1.17 live run 23: a test-only feature task after a source task proves nothing of its own and mutates nothing. */
export const PLAN_TEST_ONLY_FEATURE_AFTER_FIX = 'PLAN_TEST_ONLY_FEATURE_AFTER_FIX'

/**
 * Each task's scheduling weight (v0.1.13): how many tasks it unlocks (transitive dependents), and
 * an architectural risk score: feature/bugfix +2 (wiring 0), +1 per OC or INV id it covers (at most
 * +4), +2 when a downstream task reads or edits one of its non-test edit targets.
 */
export function taskRisks(tasks: readonly Candidate[], admitted: ReadonlyMap<string, number> = new Map()): Map<string, TaskRisk> {
  const dependents = transitiveDependents(tasks)
  const byId = new Map(tasks.map(task => [task.task_id, task]))
  const out = new Map<string, TaskRisk>()
  for (const task of tasks) {
    const downstream = dependents.get(task.task_id) ?? new Set<string>()
    const mode = typeof task.raw.task_mode === 'string' ? task.raw.task_mode : DEFAULT_TASK_MODE
    const covered = task.satisfies_outcomes.filter(id => /^(?:OC|INV)-/.test(id)).length
    const sources = task.payload.edit_targets.filter(path => !isTestFilePath(path))
    const touched = new Set(
      [...downstream].flatMap(id => {
        const other = byId.get(id)
        return other === undefined ? [] : [...other.payload.read_only_refs.map(stripLineRange), ...other.payload.edit_targets]
      }),
    )
    const score = (mode === 'wiring' ? 0 : 2) + Math.min(RISK_COVERAGE_CAP, covered) + (sources.some(path => touched.has(path)) ? 2 : 0)
    out.set(task.task_id, { transitive_dependents_count: downstream.size, architectural_risk_score: score, admitted_initial_tokens: admitted.get(task.task_id) ?? 0 })
  }
  return out
}

/** Risk-first order: unlocks DESC, risk DESC, admitted initial tokens DESC, task_id ASC. */
export function compareByRisk(risks: ReadonlyMap<string, TaskRisk>): (a: string, b: string) => number {
  const zero: TaskRisk = { transitive_dependents_count: 0, architectural_risk_score: 0, admitted_initial_tokens: 0 }
  return (a, b) => {
    const x = risks.get(a) ?? zero
    const y = risks.get(b) ?? zero
    return (
      y.transitive_dependents_count - x.transitive_dependents_count ||
      y.architectural_risk_score - x.architectural_risk_score ||
      y.admitted_initial_tokens - x.admitted_initial_tokens ||
      compareCodeUnits(a, b)
    )
  }
}

/**
 * Greedy deterministic packing: at wave w, ready tasks (all deps in earlier waves) in risk-first
 * order (compareByRisk), each admitted unless it conflicts with one already in the wave, at most
 * maxPerWave per wave.
 */
export function packWaves(tasks: readonly Candidate[], maxPerWave: number, admitted: ReadonlyMap<string, number> = new Map()): string[][] {
  const footprints = new Map(tasks.map(task => [task.task_id, footprintOf(task)]))
  const byId = new Map(tasks.map(task => [task.task_id, task]))
  const order = compareByRisk(taskRisks(tasks, admitted))
  const scheduledBefore = new Set<string>()
  const unscheduled = new Set(tasks.map(task => task.task_id))
  const waves: string[][] = []
  while (unscheduled.size > 0) {
    const ready = [...unscheduled]
      .filter(id => (byId.get(id) as Candidate).depends_on.every(dep => scheduledBefore.has(dep)))
      .sort(order)
    if (ready.length === 0) throw new CswarmError('DEPENDENCY_CYCLE', 'no task is ready: the dependency graph has a cycle')
    const wave: string[] = []
    for (const id of ready) {
      if (wave.length >= maxPerWave) break
      const mine = footprints.get(id) as Footprint
      if (wave.every(other => !tasksConflict(mine, footprints.get(other) as Footprint))) wave.push(id)
    }
    for (const id of wave) unscheduled.delete(id)
    for (const id of wave) scheduledBefore.add(id)
    waves.push(wave)
  }
  return waves
}

// ---------------------------------------------------------------------------------------------
// Execution plan

function code(text: string): string {
  return text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``
}

export function groupDigits(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function kTokens(value: number): string {
  return value % 1000 === 0 ? `${value / 1000}k` : groupDigits(value)
}

const TIER_LABEL = { haiku: 'Haiku', sonnet: 'Sonnet' } as const

/** Fills `{{name}}` placeholders; an unknown or unused placeholder is an error, never a silent blank. */
export function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  const used = new Set<string>()
  const out = template.replace(/\{\{([a-z_]+)\}\}/g, (_, name: string) => {
    const value = values[name]
    if (value === undefined) throw new CswarmError('INVALID_TEMPLATE', `execution-plan template uses unknown placeholder {{${name}}}`)
    used.add(name)
    return value
  })
  const unused = Object.keys(values).filter(name => !used.has(name))
  if (unused.length > 0) throw new CswarmError('INVALID_TEMPLATE', `execution-plan template is missing {{${unused.join('}}, {{')}}}`)
  return out
}

function renderPlan(
  template: string,
  board: BoardState,
  packets: ReadonlyMap<string, TaskPacket>,
  candidates: ReadonlyMap<string, Candidate>,
  policy: BudgetPolicy,
  policyHash: string,
  maxPerWave: number,
): string {
  const anchor = board.outcome_anchor
  const proofs = new Map(anchor.proof_contract.map(proof => [proof.id, proof]))
  const invariants = anchor.must_not_break.map(entry => entry.id)
  const gates = board.wave_proof_gates ?? []
  const unlocks = transitiveDependents([...packets.values()])
  const sections = board.waves.map(wave => {
    const n = wave.wave_number
    const heading = n === 1 ? `## Wave 1 — Running next` : `## Wave ${n} — Queued, fresh workers + receipt refresh`
    const lines = [heading, '']
    for (const id of wave.task_ids) {
      const packet = packets.get(id) as TaskPacket
      const record = board.tasks[id] as TaskProgressRecord
      const candidate = candidates.get(id) as Candidate
      const tier = policy[packet.tier]
      const tags = [...packet.satisfies_outcomes, ...packet.produces_proofs]
      lines.push(
        `- **${id}** · ${packet.title} — worker ${code(packet.worker_id)} · ${TIER_LABEL[packet.tier]} (${code(tier.model)}) · ` +
          `${groupDigits(record.measured_initial_tokens)} / ${groupDigits(tier.maxInitial)} initial tokens · ` +
          `${tags.length > 0 ? tags.join(', ') : 'no OC/PR tags'} · after: ${packet.depends_on.length > 0 ? packet.depends_on.join(', ') : 'none'} · unlocks: ${unlocks.get(id)?.size ?? 0}`,
      )
      const pickup = [
        ...(candidate.pickup_branch === undefined ? [] : [`branch ${code(candidate.pickup_branch)}`]),
        ...(candidate.pickup_pr === undefined ? [] : [`PR ${candidate.pickup_pr}`]),
      ]
      if (pickup.length > 0) lines.push(`  - picks up from ${pickup.join(' · ')}`)
      if (isOneWayDoor(packet)) lines.push(`  - ${ONE_WAY_DOOR_CALLOUT} hard to reverse once merged: ${packet.spec_card?.why ?? ''}`)
    }
    const waveOutcomes = [...new Set(wave.task_ids.flatMap(id => (packets.get(id) as TaskPacket).satisfies_outcomes))].sort(compareCodeUnits)
    const waveProofs = [
      ...new Set([
        ...wave.task_ids.flatMap(id => (packets.get(id) as TaskPacket).produces_proofs),
        ...gates.filter(gate => gate.wave === n || (gate.wave === 'FINAL' && n === board.total_waves)).map(gate => gate.proof_id),
      ]),
    ].sort(compareCodeUnits)
    const audit = [...waveOutcomes, ...invariants, ...waveProofs]
    const proofText =
      waveProofs.length === 0
        ? 'no PR-* proof is due in this wave'
        : `proofs ${waveProofs
            .map(proofId => {
              const proof = proofs.get(proofId)
              return proof === undefined || proof.cmd.trim() === '' ? `${proofId} (manual check)` : `${proofId} (${code(proof.cmd)})`
            })
            .join(', ')}`
    const merge = board.mission.merge_cmd === undefined ? `merge into ${code(board.staging_branch)} (supervisor default)` : code(board.mission.merge_cmd)
    lines.push(
      '',
      `**Closure gates, in order — Wave ${n} contexts retire only after both pass:**`,
      '',
      `1. ${code(wave.reviewer_id)} (${code(policy.opus_reviewer.model)}, fresh 0-history context): 3-axis review (correctness, scope & design, tests) + security pass + Outcome Audit Matrix over ${audit.join(', ')}`,
      `2. Deterministic merge & proof gate: ${merge}, then ${proofText}`,
    )
    return lines.join('\n')
  })
  const caps = (soft: number, hard: number) => `${kTokens(soft)}/${kTokens(hard)}`
  return renderTemplate(template, {
    mission_id: board.mission.mission_id,
    total_waves: String(board.total_waves),
    max_per_wave: String(maxPerWave),
    total_tasks: String(Object.keys(board.tasks).length),
    staging_branch: code(board.staging_branch),
    base_branch: code(board.base_branch),
    base_commit_short: code(board.base_commit.slice(0, 12)),
    reviewer_model: code(policy.opus_reviewer.model),
    haiku_caps: caps(policy.haiku.softCap, policy.haiku.hardCap),
    sonnet_caps: caps(policy.sonnet.softCap, policy.sonnet.hardCap),
    opus_caps: caps(policy.opus_reviewer.softCap, policy.opus_reviewer.hardCap),
    policy_hash_short: code(policyHash.slice(0, 12)),
    wave_sections: sections.join('\n\n'),
  })
}

// ---------------------------------------------------------------------------------------------
// Plan

/** v0.1.16 audit (W1-A r2): moved to plan-prep so SpawnGate shares it; re-exported for callers. */
export { repoOneWaySignals }

/** Live Suite 2: the files a verify/ledger.tsv block / seam row covers (a one_way JS door it may prove). */
function repoModelPinned(root: string): (path: string) => boolean {
  let pinned: Set<string>
  try {
    pinned = new Set((readVerifyLedger(root)?.rows ?? []).filter(row => row.kind === 'block' || row.kind === 'seam').flatMap(row => row.covered_files))
  } catch {
    pinned = new Set()
  }
  return path => pinned.has(path)
}

/** v0.1.16 audit: the packing plan_waves is about to write, or undefined when the graph cannot pack. */
function packedOrUndefined(tasks: readonly Candidate[], maxPerWave: number, admitted: ReadonlyMap<string, number>): string[][] | undefined {
  try {
    return packWaves(tasks, maxPerWave, admitted)
  } catch {
    return undefined
  }
}

/**
 * The plan check over `tasks`. A replan passes the merged waves' packets as `merged`: they resolve
 * depends_on seams and count toward the mission literals, but only the new tasks are reported.
 * #69: no packing is passed; the seam check follows 1-hop imports into files a dependency edits.
 */
function checkedOf(tasks: readonly Candidate[]): PlanCheckTask[] {
  return tasks.map(task => ({
    task_id: task.task_id,
    contract: task.payload.contract,
    edit_targets: task.payload.edit_targets,
    read_only_refs: task.payload.read_only_refs,
    depends_on: task.depends_on,
    produces_proofs: task.produces_proofs,
    verify_cmd: task.payload.verify_cmd,
    ...(task.raw.spec_card === undefined ? {} : { spec_card: task.raw.spec_card as SpecCard }),
  }))
}

/**
 * F8 + D4: the plan's non-blocking warnings (literal spray, then the findings of rules the registry
 * marks advisory), each ending with what to do; `{}` when there are none. E10.7b (#147): each one is
 * recorded in the advisory telemetry for the mission's run.
 */
function michelinPlanWarnings(root: string, missionId: string, tasks: readonly Candidate[], advisories: readonly PlanWarning[] = []): { warnings?: PlanWarning[] } {
  const warnings = [...planCheckWarnings({ tasks: checkedOf(tasks) }), ...advisories].map(item => ({ ...item, message: `${item.message}; the plan is written: to apply this, fix those spec_cards, re-measure and submit the plan again` }))
  recordAdvisories(root, missionId, warnings.map(item => ({ rule_id: item.code, ...(item.task_id === undefined ? {} : { task_id: item.task_id }) })))
  return warnings.length === 0 ? {} : { warnings }
}

/** The plan check over the new tasks: blocking issues refuse the plan; advisories ride along as warnings. */
type MichelinCheck = { issues: PlanIssue[]; advisories: PlanWarning[] }

function michelinPlanIssues(root: string, mission: BoardState['mission'], tasks: readonly Candidate[], merged: readonly PlanCheckTask[] = []): MichelinCheck {
  const checked = checkedOf(tasks)
  if (!checked.some(task => task.spec_card !== undefined)) return { issues: [], advisories: [] }
  const ids = new Set(checked.map(task => task.task_id))
  // v0.2 E10.7 (#30): a quoted literal dropped refuses; a guessed one dropped is an advisory.
  const literals = missionLiteralSetsOf(root, mission)
  const input = {
    tasks: [...merged, ...checked],
    missionLiterals: literals.required,
    heuristicLiterals: literals.heuristic,
    oneWaySignals: repoOneWaySignals(root),
    refactorDoorSignals: repoRefactorDoorSignals(root),
    modelPinned: repoModelPinned(root),
    importsOf: repoImportsOf(root),
  }
  const own = <T extends { task_id?: string }>(issue: T): boolean => issue.task_id === undefined || ids.has(issue.task_id)
  const issues = planCheck(input).filter(own).map(issue => ({
    code: issue.code,
    // F2: a missing one-way check is fixed in edit_targets, verify_cmd or produces_proofs, not the card.
    message: `${issue.message}; ${issue.code === PLAN_CHECK_ONE_WAY_NEEDS_CHECK ? 'fix edit_targets, verify_cmd or produces_proofs' : 'fix the spec_card (or contract)'}, re-measure and submit the plan again`,
    ...(issue.task_id === undefined ? {} : { task_id: issue.task_id }),
  }))
  return { issues, advisories: planCheckAdvisories(input).filter(own) }
}

/**
 * Plans the waves. The whole read-check-write runs under the board lock that board-store's
 * `updateBoard` uses, so a supervisor updating the ledger never interleaves with a plan; an
 * existing valid board must still be plannable and the plan must respect its fixed fields.
 */
export async function planWaves(options: PlanOptions): Promise<PlanResult> {
  const maxPerWave = options.maxPerWave ?? MAX_TASKS_PER_WAVE
  if (!Number.isSafeInteger(maxPerWave) || maxPerWave < 1 || maxPerWave > MAX_TASKS_PER_WAVE) {
    throw new CswarmError('USAGE', `--max-per-wave must be an integer in 1..${MAX_TASKS_PER_WAVE}, got ${String(maxPerWave)}`)
  }
  const root = resolveRepoRoot(options.repo ?? process.cwd())
  if (options.probe !== undefined) {
    // The $0 dry run, outside the lock; a command the static lints refuse is never run (no npx
    // download): probeVerifyCommands skips it and the locked parse reports it.
    const env = verifyCmdEnvOf(root)
    await probeOrFail(readTaskList(options.tasksPath), { ...options.probe, ...missionCorpusOption(root, options.boardPath) }, env)
  }
  const normalized = options.normalize === undefined ? undefined : await normalizeInitial(options, root, options.normalize)
  return withBoardLock(root, () => planWavesLocked(options, root, maxPerWave, normalized))
}

/** The normalizer over plan_waves' tasks at the draft board's base commit; undefined when the draft or tasks cannot be read (the locked check reports why). */
async function normalizeInitial(options: PlanOptions, root: string, measure: NormalizeMeasure): Promise<NormalizeResult | undefined> {
  let draft: { mission?: unknown; base_commit?: unknown }
  let list: unknown[]
  let head: string
  try {
    draft = JSON.parse(readFileSync(options.boardPath, 'utf8')) as { mission?: unknown; base_commit?: unknown }
    list = readTaskList(options.tasksPath)
    head = resolveCommit(root, typeof draft.base_commit === 'string' ? draft.base_commit : 'HEAD')
  } catch {
    return undefined
  }
  const mission = typeof draft.mission === 'object' && draft.mission !== null ? (draft.mission as BoardState['mission']) : undefined
  return normalizeList(root, list, head, mission, [], measure, options.policyPath, options.onReanchorFailed)
}

/** The current `.swarm/board.json` when it is a full valid board; undefined when absent or only a draft. */
function existingBoard(root: string): BoardState | undefined {
  try {
    return readBoard(root)
  } catch (error) {
    if (error instanceof CswarmError && (error.code === 'BOARD_MISSING' || error.code === 'INVALID_BOARD')) return undefined
    throw error
  }
}

function planWavesLocked(options: PlanOptions, root: string, maxPerWave: number, normalized?: NormalizeResult): PlanResult {
  const { policy, policyHash } = loadPolicy(options.policyPath)
  const issues: PlanIssue[] = []
  const existing = existingBoard(root)
  if (existing !== undefined) {
    if ((existing.status !== 'PROPOSED' && existing.status !== 'APPROVED') || existing.wave_number !== 0 || existing.waves.some(wave => wave.phase !== 'QUEUED')) {
      fail([{ code: 'BOARD_NOT_PLANNABLE', message: `${boardFilePath(root)} is ${existing.status} at wave ${existing.wave_number}: a started run is never re-planned` }])
    }
  }

  const tasks = normalized === undefined ? readTasks(options.tasksPath, issues, verifyCmdEnvOf(root)) : parseTasks(normalized.tasks, issues, verifyCmdEnvOf(root))
  const read = readDraft(options.boardPath, issues)
  if (issues.length > 0 || read === undefined) fail(issues)
  const draft = read.draft
  const byId = new Map(tasks.map(task => [task.task_id, task]))

  const gateErrors: string[] = []
  checkWaveProofGates(draft.wave_proof_gates, '$.wave_proof_gates', gateErrors, draft.outcome_anchor, undefined)
  if (gateErrors.length > 0) issues.push({ code: 'INVALID_WAVE_PROOF_GATES', message: gateErrors.join('; ') })
  const gates = gateErrors.length === 0 ? ((draft.wave_proof_gates as WaveProofGate[] | undefined) ?? []) : []
  checkCoverage(tasks, draft.outcome_anchor, gates, issues)

  // v0.1.17 live run 17: a bugfix task proves itself with its own test red on the base; one with no
  // test file among its edit targets always stops at BUGFIX_MISSING_REGRESSION_TEST, and a test-only
  // task after another task's fix sees its test pass on that base. Refused here, before any worker.
  if (!constraintsWaiveGate(draft.mission.constraints ?? [], 'regression_test') && !briefSaysNoVerification(draft.mission)) {
    for (const task of tasks) {
      if (task.raw.task_mode !== 'bugfix' || task.payload.edit_targets.some(path => isTestFilePath(path))) continue
      issues.push({ code: PLAN_BUGFIX_WITHOUT_TEST, task_id: task.task_id, message: `${task.task_id} is a bugfix with no test file among its edit_targets: its regression test belongs in the same task, which must fail on the base without the fix. Add the test to this task (a new test file costs far less of the context window than an existing monolith test file); never split a fix from its test. Re-measure and submit the plan again` })
    }
  }

  // v0.1.17 live run 23 (user choice "prove vs the fix's base"): a task editing only tests after a
  // task that edits source is either a bugfix (its tests fail on the base before that fix, and its
  // mutants run over the fix's lines) or a refactor (it only updates existing tests). As a feature
  // it would mutate nothing and leave a waiver.
  for (const task of tasks) {
    const mode = typeof task.raw.task_mode === 'string' ? task.raw.task_mode : DEFAULT_TASK_MODE
    if (mode !== 'feature' || task.payload.edit_targets.length === 0 || !task.payload.edit_targets.every(path => isTestFilePath(path))) continue
    const seen = new Set<string>()
    const queue = [...task.depends_on]
    const fixes: string[] = []
    while (queue.length > 0) {
      const id = queue.shift() as string
      const dep = byId.get(id)
      if (seen.has(id) || dep === undefined) continue
      seen.add(id)
      if (dep.payload.edit_targets.some(path => !isTestFilePath(path))) fixes.push(id)
      queue.push(...dep.depends_on)
    }
    if (fixes.length === 0) continue
    issues.push({ code: PLAN_TEST_ONLY_FEATURE_AFTER_FIX, task_id: task.task_id, message: `${task.task_id} edits only test files after ${fixes.sort().join(', ')}: give it task_mode bugfix if it adds tests that must fail without that fix (checked on the base before it; its verify_cmd runs only test files that exist before it), or refactor if it only updates existing tests for the new behaviour. Re-measure it and submit the plan again` })
  }

  // Dependencies: unknown ids first, then cycles.
  let graphOk = true
  for (const task of tasks) {
    const unknown = task.depends_on.filter(dep => !byId.has(dep))
    if (unknown.length > 0) {
      graphOk = false
      issues.push({ code: 'UNKNOWN_DEPENDENCY_ID', message: `task ${task.task_id} depends on unknown task(s) ${unknown.join(', ')}`, task_id: task.task_id, ids: unknown })
    }
  }
  const deps = new Map(tasks.map(task => [task.task_id, task.depends_on]))
  if (graphOk) {
    const cycle = findCycle(deps)
    if (cycle !== undefined) {
      graphOk = false
      issues.push({ code: 'DEPENDENCY_CYCLE', message: `depends_on has a cycle: ${cycle.join(' -> ')}`, ids: cycle })
    }
  }

  // Receipts, measured at the board's base commit.
  let baseCommit: string
  try {
    baseCommit = resolveCommit(root, typeof draft.base_commit === 'string' ? draft.base_commit : 'HEAD')
  } catch (error) {
    fail([...issues, { code: error instanceof CswarmError ? error.code : 'INVALID_GIT_COMMIT', message: messageOf(error) }])
  }
  const receipts = new Map<string, BudgetReceipt>()
  let keyHex: string | undefined
  try {
    keyHex = readReceiptKey(root)
  } catch (error) {
    issues.push({ code: error instanceof CswarmError ? error.code : 'INVALID_RECEIPT_KEY', message: messageOf(error) })
  }
  issues.push(...unfitIssues(normalized), ...reanchorIssues(normalized))
  const unfit = new Set([...(normalized?.unfit ?? []), ...(normalized?.reanchor_failed ?? [])].map(item => item.task_id))
  if (keyHex !== undefined) {
    for (const task of tasks) {
      if (unfit.has(task.task_id)) continue
      const { receipt, issue } = verifyReceipt(task, root, keyHex, policy, policyHash, baseCommit)
      if (issue !== undefined) issues.push(issue)
      if (receipt !== undefined) receipts.set(task.task_id, receipt)
    }
  }

  // Assumed upstream creations must be created by a transitive dependency.
  if (graphOk) {
    for (const task of tasks) {
      const assumed = receipts.get(task.task_id)?.assumed_upstream_creations ?? []
      if (assumed.length === 0) continue
      const produced = new Set([...ancestorsOf(task.task_id, deps)].flatMap(id => byId.get(id)?.payload.edit_targets ?? []))
      const unproduced = assumed.filter(path => !produced.has(path))
      if (unproduced.length > 0) {
        issues.push({
          code: 'UNPRODUCED_UPSTREAM_CREATION',
          message: `task ${task.task_id} assumes ${unproduced.join(', ')} will exist, but no task it depends on (transitively) edits ${unproduced.length === 1 ? 'it' : 'them'}`,
          task_id: task.task_id,
          ids: unproduced,
        })
      }
    }
  }
  // v0.1.16 Michelin: the $0 plan check (spec cards hold the mission's literals, boundaries, error
  // partitions, seams and door types). A plan with no spec_card passes unchanged.
  const admitted = new Map([...receipts].map(([id, receipt]) => [id, receipt.measured_initial]))
  const planned = graphOk ? packedOrUndefined(tasks, maxPerWave, admitted) : undefined
  const michelin = michelinPlanIssues(root, draft.mission, tasks, [])
  issues.push(...michelin.issues)
  if (issues.length > 0) fail(issues)

  // Pack, stamp and validate.
  const waveIds = planned ?? packWaves(tasks, maxPerWave, admitted)
  const packets = new Map<string, TaskPacket>()
  const records: Record<string, TaskProgressRecord> = {}
  const waves: BoardWave[] = waveIds.map((ids, index) => {
    const n = index + 1
    for (const id of ids) {
      const task = byId.get(id) as Candidate
      const packet = packetOf(task.raw, task.payload, n)
      const verdict = validateTaskPacket(packet)
      if (!verdict.ok) fail([{ code: 'INVALID_TASK_PACKET', message: `packed task ${id} is invalid: ${verdict.errors.join('; ')}`, task_id: id }])
      packets.set(id, packet)
      records[id] = {
        task_id: id,
        title: task.title,
        wave: n,
        worker_id: packet.worker_id,
        tier: packet.tier,
        depends_on: packet.depends_on,
        satisfies_outcomes: packet.satisfies_outcomes,
        produces_proofs: packet.produces_proofs,
        measured_initial_tokens: (receipts.get(id) as BudgetReceipt).measured_initial,
        status: 'QUEUED',
        current_action: '',
        turn: 0,
        max_turns: policy[packet.tier].maxTurns,
        step_context_tokens: 0,
        peak_step_context_tokens: 0,
        ...(isOneWayDoor(packet) ? { door_type: 'one_way' as const } : {}),
      }
    }
    return { wave_number: n, phase: 'QUEUED', task_ids: ids, review_cycles: 0, reviewer_id: `reviewer-w${n}` }
  })

  const lateGates = gates.filter(gate => gate.wave !== 'FINAL' && gate.wave > waves.length)
  if (lateGates.length > 0) {
    fail([
      {
        code: 'INVALID_WAVE_PROOF_GATES',
        message: `wave_proof_gates name wave(s) past the last of ${waves.length}: ${lateGates.map(gate => `${gate.proof_id}@${String(gate.wave)}`).join(', ')}`,
        ids: lateGates.map(gate => gate.proof_id),
      },
    ])
  }

  const mission = draft.mission
  // A detached primary checkout is recorded as DETACHED_HEAD, exactly as board-store's initBoard does.
  const baseBranch = typeof draft.base_branch === 'string' ? draft.base_branch : resolveBaseBranch(root)
  const now = (options.now ?? new Date()).toISOString()
  const startedAt = typeof draft.started_at === 'string' && Date.parse(draft.started_at) <= Date.parse(now) ? draft.started_at : now
  const board: BoardState = {
    schema_version: 1,
    mission,
    base_branch: baseBranch,
    base_commit: baseCommit,
    staging_branch: typeof draft.staging_branch === 'string' ? draft.staging_branch : `swarm/${mission.mission_id}`,
    ...(typeof draft.supervisor_pid === 'number' ? { supervisor_pid: draft.supervisor_pid } : {}),
    ...(typeof draft.supervisor_start_ticks === 'number' ? { supervisor_start_ticks: draft.supervisor_start_ticks } : {}),
    ...(typeof draft.run_id === 'string' ? { run_id: draft.run_id } : {}),
    ...(draft.measurement_mode === 'exact_count_tokens' || draft.measurement_mode === 'pessimistic_fallback' ? { measurement_mode: draft.measurement_mode } : {}),
    started_at: startedAt,
    updated_at: now,
    outcome_anchor: draft.outcome_anchor,
    wave_number: 0,
    total_waves: waves.length,
    status: draft.status === 'PROPOSED' ? 'PROPOSED' : 'APPROVED',
    waves,
    tasks: records,
    agent_ledger: Array.isArray(draft.agent_ledger) ? (draft.agent_ledger as BoardState['agent_ledger']) : [],
    // Planning itself is a deterministic zero-token step.
    deterministic_zero_token_steps: (typeof draft.deterministic_zero_token_steps === 'number' ? draft.deterministic_zero_token_steps : 0) + 1,
    completed_commits: Array.isArray(draft.completed_commits) ? (draft.completed_commits as string[]) : [],
    decisions: [...(Array.isArray(draft.decisions) ? (draft.decisions as BoardState['decisions']) : []), ...draftDecision(read.dropped, now)],
    review_cycles: typeof draft.review_cycles === 'number' ? draft.review_cycles : 0,
    ...(draft.escalation === undefined ? {} : { escalation: draft.escalation as BoardState['escalation'] }),
    ...(gates.length === 0 ? {} : { wave_proof_gates: gates }),
  }
  const boardCheck = validateBoardState(board)
  if (!boardCheck.ok) fail([{ code: 'INVALID_BOARD_STATE', message: `the planned board is invalid: ${boardCheck.errors.join('; ')}` }])
  // v0.1.16 audit P0-2: a re-plan of an unstarted board keeps counting, so its old binding never verifies again.
  // (Carried forward BEFORE the transition check: that check refuses a lower or absent generation.)
  if (existing?.plan_generation !== undefined) board.plan_generation = existing.plan_generation
  // Same contract as updateBoard: fixed fields, the anchor and the append-only ledger hold.
  if (existing !== undefined) assertBoardTransition(existing, board)

  const template = readFileSync(options.templatePath ?? EXECUTION_PLAN_TEMPLATE_PATH, 'utf8')
  const plan = renderPlan(template, board, packets, byId, policy, policyHash, maxPerWave)

  // Write the plan and packets first; the board is the commit point.
  const planPath = resolve(options.outPath)
  const boardPath = boardFilePath(root)
  mkdirSync(dirname(planPath), { recursive: true })
  writeFileAtomic(planPath, plan.endsWith('\n') ? plan : `${plan}\n`, 0o644)
  const orderedPackets = waveIds.flat().map(id => packets.get(id) as TaskPacket)
  // v0.1.16 audit P0-2: the one writer binds the packets to this mission + plan generation before the board commits.
  const packetsPath = writeBoundPackets(root, { base_commit: baseCommit, packets: orderedPackets }, board)
  writeBoardAtomic(root, board)

  return {
    total_waves: waves.length,
    max_per_wave: maxPerWave,
    waves: waves.map(wave => ({
      wave_number: wave.wave_number,
      task_ids: wave.task_ids,
      worker_ids: wave.task_ids.map(id => (packets.get(id) as TaskPacket).worker_id),
      reviewer_id: wave.reviewer_id,
    })),
    board_path: boardPath,
    packets_path: packetsPath,
    plan_path: planPath,
    ...withDraftWarnings(michelinPlanWarnings(root, board.mission.mission_id, tasks, michelin.advisories), read.dropped),
    ...normalizedOf(normalized),
  }
}

/** The plan-check warnings, then the draft's dropped fields (#242); `{}` when there are none. */
function withDraftWarnings(plan: { warnings?: PlanWarning[] }, dropped: readonly string[]): { warnings?: PlanWarning[] } {
  const warnings = [...(plan.warnings ?? []), ...draftWarnings(dropped)]
  return warnings.length === 0 ? {} : { warnings }
}

// ---------------------------------------------------------------------------------------------
// Mid-run re-plan (a wave-boundary split by a fresh orchestrator)

export type ReplanOptions = {
  repoRoot: string
  /** Candidate tasks for every not-yet-run wave, each with its ADMIT receipt_hash measured at `stagingHead`. */
  tasks: readonly unknown[]
  /** The first wave to replace; waves before it must be MERGED. */
  fromWave: number
  /** The `swarm/<mission_id>` commit every receipt must be measured at. */
  stagingHead: string
  maxPerWave?: number
  policyPath?: string
  /** v0.1.16: dry-run each new verify_cmd on the clean staging tree first. */
  probe?: VerifyProbeOptions
  /** v0.2 E7.5 (#65): re-measure every task whose genuine receipt is from another head at `stagingHead`, $0; absent, receipts must already be at it. */
  normalize?: NormalizeMeasure
  /** v0.2 E7.8 (#68): told of each task whose refs or slices the normalizer could not re-anchor (the plan refuses it as REANCHOR_FAILED). */
  onReanchorFailed?: (failure: ReanchorFailure) => void | Promise<void>
}

export type ReplanResult = {
  total_waves: number
  waves: { wave_number: number; task_ids: string[]; worker_ids: string[]; reviewer_id: string }[]
  removed_task_ids: string[]
  /** F8 + D4: non-blocking plan-check warnings (literal spray, advisory rules); absent when there are none. */
  warnings?: PlanWarning[]
  /** v0.2 E7.5 (#65): what the $0 normalizer fixed before the plan check; absent when nothing. */
  normalized?: NormalizeFix[]
}

/** The normalizer over a re-plan's tasks at the staging head, merged tasks' packets as literal carriers; undefined when the board or head cannot be read (the locked check reports why). */
async function normalizeReplan(options: ReplanOptions, root: string, measure: NormalizeMeasure): Promise<NormalizeResult | undefined> {
  let board: BoardState
  let head: string
  try {
    board = readBoard(root)
    head = resolveCommit(root, options.stagingHead)
  } catch {
    return undefined
  }
  const merged = new Set(board.waves.filter(wave => wave.phase === 'MERGED').flatMap(wave => wave.task_ids))
  let carriers: PlanCheckTask[] = []
  try {
    carriers = loadVerifiedPackets(root, board).packets.filter(packet => merged.has(packet.task_id))
  } catch {
    carriers = []
  }
  return normalizeList(root, options.tasks, head, board.mission, carriers, measure, options.policyPath, options.onReanchorFailed)
}

/**
 * Replaces waves `fromWave..` of a running board with a fresh deterministic packing of `tasks`,
 * keeping every merged wave, its task records and the whole ledger. Receipts are verified at the
 * staging head; coverage counts outcomes and proofs already delivered by merged tasks; dependencies
 * may name merged tasks. Runs under the board lock and writes the board and the task packets.
 */
export async function replanRemainingWaves(options: ReplanOptions): Promise<ReplanResult> {
  const root = resolveRepoRoot(options.repoRoot)
  const maxPerWave = options.maxPerWave ?? MAX_TASKS_PER_WAVE
  if (!Number.isSafeInteger(maxPerWave) || maxPerWave < 1 || maxPerWave > MAX_TASKS_PER_WAVE) {
    throw new CswarmError('USAGE', `maxPerWave must be an integer in 1..${MAX_TASKS_PER_WAVE}, got ${String(maxPerWave)}`)
  }
  if (options.probe !== undefined) {
    // As planWaves: statically refused commands are skipped by the probe, never run.
    await probeOrFail(options.tasks, { ...options.probe, ...missionCorpusOption(root, join(root, '.swarm', 'board.json')) }, verifyCmdEnvOf(root))
  }
  const normalized = options.normalize === undefined ? undefined : await normalizeReplan(options, root, options.normalize)
  return withBoardLock(root, () => {
    const { policy, policyHash } = loadPolicy(options.policyPath)
    const previous = readBoard(root)
    const from = options.fromWave
    if (!Number.isSafeInteger(from) || from < 1 || from > previous.total_waves + 1) {
      fail([{ code: 'USAGE', message: `fromWave ${String(from)} is outside 1..${previous.total_waves + 1}` }])
    }
    if (previous.wave_number !== from - 1) {
      fail([{ code: 'BOARD_NOT_PLANNABLE', message: `the board is at wave ${previous.wave_number}; waves from ${from} can be re-planned only between waves ${from - 1} and ${from}` }])
    }
    if (!acceptsWork(previous.status)) {
      fail([{ code: 'BOARD_NOT_PLANNABLE', message: `the board is ${previous.status}` }])
    }
    const kept = previous.waves.slice(0, from - 1)
    if (kept.some(wave => wave.phase !== 'MERGED')) fail([{ code: 'BOARD_NOT_PLANNABLE', message: 'a wave before the re-planned ones has not merged' }])
    const keptIds = new Set(kept.flatMap(wave => wave.task_ids))
    const removed = previous.waves.slice(from - 1).flatMap(wave => wave.task_ids)

    const issues: PlanIssue[] = []
    const tasks = parseTasks(normalized?.tasks ?? options.tasks, issues, verifyCmdEnvOf(root))
    for (const task of tasks) {
      if (keptIds.has(task.task_id)) issues.push({ code: 'DUPLICATE_TASK_ID', message: `task ${task.task_id} already ran in a merged wave`, task_id: task.task_id })
    }
    const gates = previous.wave_proof_gates ?? []
    const done = [...keptIds].map(id => previous.tasks[id] as TaskProgressRecord)
    checkCoverage(tasks, previous.outcome_anchor, gates, issues, done)

    const byId = new Map(tasks.map(task => [task.task_id, task]))
    // Only edges between new tasks order the new waves; a merged dependency is already satisfied.
    const deps = new Map(tasks.map(task => [task.task_id, task.depends_on.filter(dep => byId.has(dep))]))
    let graphOk = true
    for (const task of tasks) {
      const unknown = task.depends_on.filter(dep => !byId.has(dep) && !keptIds.has(dep))
      if (unknown.length > 0) {
        graphOk = false
        issues.push({ code: 'UNKNOWN_DEPENDENCY_ID', message: `task ${task.task_id} depends on unknown task(s) ${unknown.join(', ')}`, task_id: task.task_id, ids: unknown })
      }
    }
    if (graphOk) {
      const cycle = findCycle(deps)
      if (cycle !== undefined) {
        graphOk = false
        issues.push({ code: 'DEPENDENCY_CYCLE', message: `depends_on has a cycle: ${cycle.join(' -> ')}`, ids: cycle })
      }
    }
    const stagingHead = resolveCommit(root, options.stagingHead)
    const receipts = new Map<string, BudgetReceipt>()
    let keyHex: string | undefined
    try {
      keyHex = readReceiptKey(root)
    } catch (error) {
      issues.push({ code: error instanceof CswarmError ? error.code : 'INVALID_RECEIPT_KEY', message: messageOf(error) })
    }
    issues.push(...unfitIssues(normalized), ...reanchorIssues(normalized))
    const unfit = new Set([...(normalized?.unfit ?? []), ...(normalized?.reanchor_failed ?? [])].map(item => item.task_id))
    if (keyHex !== undefined) {
      for (const task of tasks) {
        if (unfit.has(task.task_id)) continue
        const { receipt, issue } = verifyReceipt(task, root, keyHex, policy, policyHash, stagingHead)
        if (issue !== undefined) issues.push(issue)
        if (receipt !== undefined) receipts.set(task.task_id, receipt)
      }
    }
    if (graphOk) {
      for (const task of tasks) {
        const assumed = receipts.get(task.task_id)?.assumed_upstream_creations ?? []
        const produced = new Set([...ancestorsOf(task.task_id, deps)].flatMap(id => byId.get(id)?.payload.edit_targets ?? []))
        const unproduced = assumed.filter(path => !produced.has(path))
        if (unproduced.length > 0) {
          issues.push({ code: 'UNPRODUCED_UPSTREAM_CREATION', message: `task ${task.task_id} assumes ${unproduced.join(', ')} will exist, but no new task it depends on edits it`, task_id: task.task_id, ids: unproduced })
        }
      }
    }
    const { packets: oldPackets } = loadVerifiedPackets(root, previous)
    const keptPackets = oldPackets.filter(packet => keptIds.has(packet.task_id))
    // v0.1.16 Michelin: the same plan check as plan_waves, so a replanned card SpawnGate would refuse is refused here.
    const packable = tasks.map(task => ({ ...task, depends_on: deps.get(task.task_id) ?? [] }))
    const admitted = new Map([...receipts].map(([id, receipt]) => [id, receipt.measured_initial]))
    const planned = graphOk ? packedOrUndefined(packable, maxPerWave, admitted) : undefined
    const michelin = michelinPlanIssues(root, previous.mission, tasks, keptPackets)
    issues.push(...michelin.issues)
    if (issues.length > 0) fail(issues)

    const waveIds = planned ?? packWaves(packable, maxPerWave, admitted)
    const usedWorkers = new Set(keptPackets.map(packet => packet.worker_id))
    const packets: TaskPacket[] = []
    const records: Record<string, TaskProgressRecord> = Object.fromEntries([...keptIds].map(id => [id, previous.tasks[id] as TaskProgressRecord]))
    const waves: BoardWave[] = waveIds.map((ids, index) => {
      const n = from + index
      for (const id of ids) {
        const task = byId.get(id) as Candidate
        const packet = packetOf(task.raw, task.payload, n)
        if (usedWorkers.has(packet.worker_id)) fail([{ code: 'DUPLICATE_WORKER_ID', message: `worker ${packet.worker_id} already ran`, task_id: id }])
        const verdict = validateTaskPacket(packet)
        if (!verdict.ok) fail([{ code: 'INVALID_TASK_PACKET', message: `packed task ${id} is invalid: ${verdict.errors.join('; ')}`, task_id: id }])
        packets.push(packet)
        records[id] = {
          task_id: id,
          title: task.title,
          wave: n,
          worker_id: packet.worker_id,
          tier: packet.tier,
          depends_on: packet.depends_on,
          satisfies_outcomes: packet.satisfies_outcomes,
          produces_proofs: packet.produces_proofs,
          measured_initial_tokens: (receipts.get(id) as BudgetReceipt).measured_initial,
          status: 'QUEUED',
          current_action: '',
          turn: 0,
          max_turns: policy[packet.tier].maxTurns,
          step_context_tokens: 0,
          peak_step_context_tokens: 0,
          ...(isOneWayDoor(packet) ? { door_type: 'one_way' as const } : {}),
        }
      }
      return { wave_number: n, phase: 'QUEUED', task_ids: ids, review_cycles: 0, reviewer_id: `reviewer-w${n}` }
    })
    const totalWaves = kept.length + waves.length
    const late = gates.filter(gate => gate.wave !== 'FINAL' && gate.wave > totalWaves)
    if (late.length > 0) {
      fail([{ code: 'INVALID_WAVE_PROOF_GATES', message: `wave_proof_gates name wave(s) past the last of ${totalWaves}`, ids: late.map(gate => gate.proof_id) }])
    }
    const next: BoardState = {
      ...structuredClone(previous),
      waves: [...structuredClone(kept), ...waves],
      tasks: records,
      total_waves: totalWaves,
      deterministic_zero_token_steps: previous.deterministic_zero_token_steps + 1,
    }
    const check = validateBoardState(next)
    if (!check.ok) fail([{ code: 'INVALID_BOARD_STATE', message: `the re-planned board is invalid: ${check.errors.join('; ')}` }])
    assertBoardTransition(previous, next)
    // v0.1.16 audit P0-2: the binding names exactly these packets (stale ids pruned) under a new generation.
    writeBoundPackets(root, { base_commit: previous.base_commit, packets: [...keptPackets, ...packets] }, next)
    writeBoardAtomic(root, next)
    return {
      total_waves: totalWaves,
      waves: waves.map(wave => ({
        wave_number: wave.wave_number,
        task_ids: wave.task_ids,
        worker_ids: wave.task_ids.map(id => workerIdOf(wave.wave_number, id)),
        reviewer_id: wave.reviewer_id,
      })),
      removed_task_ids: removed.filter(id => !byId.has(id)),
      ...michelinPlanWarnings(root, previous.mission.mission_id, tasks, michelin.advisories),
      ...normalizedOf(normalized),
    }
  })
}

// ---------------------------------------------------------------------------------------------
// CLI

export const PLAN_USAGE = 'usage: plan-waves --tasks <path> --board <path> --out <path> [--max-per-wave 3] [--repo <path>]'

export function parsePlanArgs(argv: readonly string[]): PlanOptions {
  const options: Partial<PlanOptions> = {}
  const seen = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string
    if (seen.has(flag)) throw new CswarmError('USAGE', `${flag} given twice`)
    seen.add(flag)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) throw new CswarmError('USAGE', `${flag} needs a value`)
    i++
    switch (flag) {
      case '--tasks':
        options.tasksPath = next
        break
      case '--board':
        options.boardPath = next
        break
      case '--out':
        options.outPath = next
        break
      case '--repo':
        options.repo = next
        break
      case '--max-per-wave':
        if (!/^[0-9]+$/.test(next)) throw new CswarmError('USAGE', `--max-per-wave must be an integer, got ${JSON.stringify(next)}`)
        options.maxPerWave = Number(next)
        break
      default:
        throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(flag)}`)
    }
  }
  if (options.tasksPath === undefined || options.boardPath === undefined || options.outPath === undefined) {
    throw new CswarmError('USAGE', '--tasks, --board and --out are required')
  }
  const max = options.maxPerWave ?? MAX_TASKS_PER_WAVE
  if (max < 1 || max > MAX_TASKS_PER_WAVE) throw new CswarmError('USAGE', `--max-per-wave must be in 1..${MAX_TASKS_PER_WAVE}, got ${max}`)
  return options as PlanOptions
}

/** Exit 0 with the plan summary; 1 when the plan is refused; 2 on bad flags. */
export async function main(argv: readonly string[]): Promise<number> {
  let options: PlanOptions
  try {
    options = parsePlanArgs(argv)
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    process.stderr.write(`${PLAN_USAGE}\n`)
    return 2
  }
  try {
    const result = await planWaves(options)
    process.stdout.write(`${canonicalJson({ ok: true, ...result })}\n`)
    return 0
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    return error instanceof CswarmError && error.code === 'USAGE' ? 2 : 1
  }
}

if (isEntryPoint(import.meta.url, ['plan-waves'])) {
  process.exitCode = await main(process.argv.slice(2))
}
