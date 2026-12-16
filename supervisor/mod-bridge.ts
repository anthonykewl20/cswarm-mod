// The supervisor side of the Mod shell: what hooks/register.ts asks `supervisor-cli` for through
// `$.process.run`, every answer one JSON object and none of them a model call.
//
// - proposeMission: validates a MissionPacket against the repository and, when it passes, writes
//   `.swarm/proposed-mission.json` (0600): the mission with its hash and the HEAD it was proposed at.
// - checkApproval: the mechanical gate before a launch (the proposal still matches the approved
//   hash, HEAD has not moved since, no supervisor is already running); on a pass it snapshots the
//   approved plan to `.swarm/approved/<hash>.json` (#84).
// - modStatus: the board, its ledger and orphan detection, for session start and /swarm-status.
// - unwrapProposal: `run --mission .swarm/proposed-mission.json` re-checks the same facts at launch.
// - approvedMission: `run --approved-hash <hash>` launches the snapshot, and refuses when the
//   proposal on disk is no longer the plan that was approved (#84, audit F5).
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { validateMissionPacket } from '../shared/schemas'
import type { BoardState, MissionPacket } from '../shared/schemas'
import { isActive, isArchivable, isTerminal } from '../shared/status'
import { formatTokenLedgerReport, initialUiState } from '../shared/ui-state'
import { boardExists, isSupervisorAlive, newestArchivedBoard, readBoard } from './board-store'
import { validateMission } from './mission-validate'
import { CswarmError, ensureSwarmRoot, messageOf, resolveCommit, resolveRepoRoot, sha256Hex, writeFileAtomic } from './support'

export const PROPOSED_MISSION_FILE = 'proposed-mission.json'
export const PROPOSAL_SCHEMA = 'cswarm-proposal/1'
export const APPROVED_DIR = 'approved'

export function proposedMissionPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', PROPOSED_MISSION_FILE)
}

/** #84: the snapshot check-approval writes of the plan it passed, named by its mission hash. */
export function approvedPlanPath(repoRoot: string, missionHash: string): string {
  return join(repoRoot, '.swarm', APPROVED_DIR, `${missionHash}.json`)
}

export type ProposalFile = {
  schema: typeof PROPOSAL_SCHEMA
  mission_id: string
  mission_hash: string
  anchor_hash: string
  base_branch: string
  base_commit: string
  proposed_at: string
  mission: MissionPacket
}

export type ProposeResult = {
  ok: boolean
  mission_id?: string
  mission_hash?: string
  anchor_hash?: string
  base_branch?: string
  base_commit?: string
  /** Repo-relative, when written. */
  proposal_path?: string
  errors?: string[]
}

/**
 * Validates `raw` as a mission ready for approval. Only a fully valid mission (no open questions,
 * a sound anchor hash, every scope path inside the repo) is written to the proposal file; an
 * invalid one leaves any earlier proposal file untouched.
 */
export function proposeMission(repo: string, raw: unknown, now: Date = new Date()): ProposeResult {
  const repoRoot = resolveRepoRoot(repo)
  const check = validateMission(repoRoot, raw)
  const missionId = typeof raw === 'object' && raw !== null && typeof (raw as { mission_id?: unknown }).mission_id === 'string' ? (raw as { mission_id: string }).mission_id : undefined
  if (!check.ok || check.mission_hash === undefined || check.anchor_hash === undefined || check.base_commit === undefined || check.base_branch === undefined) {
    return {
      ok: false,
      ...(missionId === undefined ? {} : { mission_id: missionId }),
      ...(check.mission_hash === undefined ? {} : { mission_hash: check.mission_hash }),
      ...(check.base_commit === undefined ? {} : { base_commit: check.base_commit }),
      errors: check.errors ?? ['$: the mission could not be validated'],
    }
  }
  const mission = raw as MissionPacket
  const file: ProposalFile = {
    schema: PROPOSAL_SCHEMA,
    mission_id: mission.mission_id,
    mission_hash: check.mission_hash,
    anchor_hash: check.anchor_hash,
    base_branch: check.base_branch,
    base_commit: check.base_commit,
    proposed_at: now.toISOString(),
    mission,
  }
  ensureSwarmRoot(repoRoot)
  writeFileAtomic(proposedMissionPath(repoRoot), `${canonicalJson(file)}\n`, 0o600)
  return {
    ok: true,
    mission_id: mission.mission_id,
    mission_hash: check.mission_hash,
    anchor_hash: check.anchor_hash,
    base_branch: check.base_branch,
    base_commit: check.base_commit,
    proposal_path: `.swarm/${PROPOSED_MISSION_FILE}`,
  }
}

function isProposalShape(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && (value as { schema?: unknown }).schema === PROPOSAL_SCHEMA
}

/** Reads and re-verifies the proposal file: its mission hashes to the recorded hash. */
export function readProposal(repoRoot: string): ProposalFile {
  const path = proposedMissionPath(repoRoot)
  if (!existsSync(path)) throw new CswarmError('NO_PROPOSAL', 'no mission has been proposed (.swarm/proposed-mission.json is missing)')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new CswarmError('INVALID_PROPOSAL', `.swarm/${PROPOSED_MISSION_FILE} is unreadable: ${messageOf(error)}`)
  }
  return verifyProposal(parsed)
}

function verifyProposal(parsed: unknown): ProposalFile {
  if (!isProposalShape(parsed)) throw new CswarmError('INVALID_PROPOSAL', `the proposal is not a ${PROPOSAL_SCHEMA} file`)
  const mission = validateMissionPacket(parsed.mission)
  if (!mission.ok) throw new CswarmError('INVALID_PROPOSAL', 'the proposed mission is invalid', mission.errors)
  const hash = sha256Hex(canonicalJson(mission.value))
  if (hash !== parsed.mission_hash) throw new CswarmError('MISSION_HASH_MISMATCH', `the proposal file's mission hashes to ${hash}, not its recorded ${String(parsed.mission_hash)}`)
  for (const key of ['base_commit', 'base_branch', 'anchor_hash', 'proposed_at'] as const) {
    if (typeof parsed[key] !== 'string') throw new CswarmError('INVALID_PROPOSAL', `the proposal has no ${key}`)
  }
  return parsed as unknown as ProposalFile
}

/** HEAD of the primary checkout, or a BASE_COMMIT_DRIFT error naming both commits. */
function assertNoDrift(repoRoot: string, baseCommit: string): void {
  let head: string
  try {
    head = resolveCommit(repoRoot, 'HEAD')
  } catch (error) {
    throw new CswarmError('BASE_COMMIT_DRIFT', `HEAD cannot be resolved: ${messageOf(error)}`)
  }
  if (head !== baseCommit) {
    throw new CswarmError('BASE_COMMIT_DRIFT', `HEAD moved to ${head.slice(0, 12)} since the mission was proposed at ${baseCommit.slice(0, 12)}: re-propose it`, { head, base_commit: baseCommit })
  }
}

/**
 * A board that blocks a new run: a live supervisor or an orphaned run. A finished board (DONE,
 * BLOCKED, FAILED, NEEDS_USER, ABORTED: isArchivable) does not: the launch archives it before
 * the new board is made. Since #4 a NEEDS_USER board is archived as it is, not as an orphan.
 */
function assertNoActiveRun(repoRoot: string): void {
  if (!boardExists(repoRoot)) return
  let board: BoardState
  try {
    board = readBoard(repoRoot)
  } catch (error) {
    throw new CswarmError('BOARD_EXISTS', `.swarm/board.json exists but is unreadable: ${messageOf(error)}`)
  }
  const alive = board.supervisor_pid !== undefined && board.supervisor_pid !== process.pid && isSupervisorAlive(board)
  if (isArchivable('board', board.status)) return
  if (alive) {
    throw new CswarmError('ALREADY_RUNNING', `mission ${board.mission.mission_id} is ${board.status} under supervisor pid ${board.supervisor_pid ?? '?'}`)
  }
  throw new CswarmError('ORPHANED_RUN', `mission ${board.mission.mission_id} was left ${board.status} with no live supervisor: run /swarm-reset or /swarm-abort first`)
}

export type ApprovalCheck =
  | { ok: true; mission_id: string; mission_hash: string; base_commit: string; base_branch: string; proposal_path: string }
  | { ok: false; code: string; message: string; details?: unknown }

/**
 * The mechanical gate in front of every launch: the proposal on disk is the one approved (same
 * mission hash), HEAD is still the commit it was proposed at (BASE_COMMIT_DRIFT otherwise), and
 * no supervisor is already running (ALREADY_RUNNING). Fails closed on anything it cannot read.
 */
export function checkApproval(repo: string, missionHash: string): ApprovalCheck {
  try {
    const repoRoot = resolveRepoRoot(repo)
    if (!/^[0-9a-f]{64}$/.test(missionHash)) throw new CswarmError('USAGE', '--mission-hash must be 64 lowercase hex characters')
    const proposal = readProposal(repoRoot)
    if (proposal.mission_hash !== missionHash) {
      throw new CswarmError('MISSION_HASH_MISMATCH', `the proposed mission is ${proposal.mission_hash.slice(0, 12)}, not the approved ${missionHash.slice(0, 12)}`)
    }
    assertNoDrift(repoRoot, proposal.base_commit)
    assertNoActiveRun(repoRoot)
    snapshotApproved(repoRoot, proposal)
    return {
      ok: true,
      mission_id: proposal.mission_id,
      mission_hash: proposal.mission_hash,
      base_commit: proposal.base_commit,
      base_branch: proposal.base_branch,
      proposal_path: `.swarm/${PROPOSED_MISSION_FILE}`,
    }
  } catch (error) {
    if (error instanceof CswarmError) return { ok: false, code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) }
    return { ok: false, code: 'INTERNAL_ERROR', message: messageOf(error) }
  }
}

/** #84: writes the approved proposal to `.swarm/approved/<hash>.json` (0600, in a 0700 folder, never a symlink). */
function snapshotApproved(repoRoot: string, proposal: ProposalFile): void {
  const dir = join(ensureSwarmRoot(repoRoot), APPROVED_DIR)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new CswarmError('PATH_ESCAPE', `${dir} must be a real directory, not a symlink or file`)
  // A folder left with a looser mode is tightened, as ensureSwarmRoot does for .swarm itself.
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700)
  writeFileAtomic(approvedPlanPath(repoRoot, proposal.mission_hash), `${canonicalJson(proposal)}\n`, 0o600)
}

/**
 * #84 (audit F5): `run --mission <proposal> --approved-hash <hash>`. The proposal handed to the run
 * must still be the plan approved under `hash`, and check-approval must have snapshotted that plan;
 * otherwise APPROVED_PLAN_CHANGED or APPROVAL_SNAPSHOT_MISSING. The snapshot's mission is what runs,
 * so a proposal swapped after the check never reaches the engine.
 */
export function approvedMission(repo: string, raw: unknown, missionHash: string): MissionPacket {
  const repoRoot = resolveRepoRoot(repo)
  if (!/^[0-9a-f]{64}$/.test(missionHash)) throw new CswarmError('USAGE', '--approved-hash must be 64 lowercase hex characters')
  const path = approvedPlanPath(repoRoot, missionHash)
  if (!existsSync(path)) throw new CswarmError('APPROVAL_SNAPSHOT_MISSING', `no approved plan .swarm/${APPROVED_DIR}/${missionHash.slice(0, 12)}…: run check-approval first`)
  let snapshot: ProposalFile
  try {
    snapshot = verifyProposal(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    throw new CswarmError('APPROVAL_SNAPSHOT_MISSING', `the approved plan snapshot is unreadable: ${messageOf(error)}`)
  }
  if (snapshot.mission_hash !== missionHash) throw new CswarmError('APPROVAL_SNAPSHOT_MISSING', `the snapshot holds ${snapshot.mission_hash.slice(0, 12)}, not the approved ${missionHash.slice(0, 12)}`)
  let proposal: ProposalFile
  try {
    proposal = verifyProposal(raw)
  } catch (error) {
    throw new CswarmError('APPROVED_PLAN_CHANGED', `the proposal changed after approval: ${messageOf(error)}`)
  }
  if (proposal.mission_hash !== missionHash) {
    throw new CswarmError('APPROVED_PLAN_CHANGED', `the proposal is now ${proposal.mission_hash.slice(0, 12)}, not the approved ${missionHash.slice(0, 12)}: approve it again`)
  }
  assertNoDrift(repoRoot, snapshot.base_commit)
  return snapshot.mission
}

/**
 * `run --mission <file>` with a proposal file: re-verify its hash and that HEAD has not drifted,
 * then hand the bare MissionPacket to the engine. A bare mission passes through unchanged.
 */
export function unwrapProposal(repo: string, raw: unknown): unknown {
  if (!isProposalShape(raw)) return raw
  const proposal = verifyProposal(raw)
  assertNoDrift(resolveRepoRoot(repo), proposal.base_commit)
  return proposal.mission
}

export type ModStatus = {
  hasBoard: boolean
  /** A board no live supervisor will finish (not DONE / ABORTED / FAILED, and its pid is gone). */
  isOrphaned: boolean
  supervisorAlive: boolean
  board?: BoardState
  formattedLedger?: string
  executionPlan?: string
  error?: { code: string; message: string }
  /** With no board: the newest archived run (`.swarm/archive/<run>/board.json`), for /swarm-status and /swarm-tokens. */
  lastArchivedBoard?: { archiveDir: string; board: BoardState; formattedLedger: string }
}

function ledgerReportOf(board: BoardState): string {
  return formatTokenLedgerReport({
    ...initialUiState(false),
    missionId: board.mission.mission_id,
    phase: 'DONE',
    agentLedger: board.agent_ledger,
    deterministicSteps: board.deterministic_zero_token_steps,
  })
}

export function modStatus(repo: string): ModStatus {
  const repoRoot = resolveRepoRoot(repo)
  if (!boardExists(repoRoot)) {
    const archived = newestArchivedBoard(repoRoot)
    return {
      hasBoard: false,
      isOrphaned: false,
      supervisorAlive: false,
      ...(archived === undefined ? {} : { lastArchivedBoard: { archiveDir: archived.archive_dir, board: archived.board, formattedLedger: ledgerReportOf(archived.board) } }),
    }
  }
  let board: BoardState
  try {
    board = readBoard(repoRoot)
  } catch (error) {
    const code = error instanceof CswarmError ? error.code : 'INTERNAL_ERROR'
    return { hasBoard: true, isOrphaned: false, supervisorAlive: false, error: { code, message: messageOf(error) } }
  }
  const pid = board.supervisor_pid
  const supervisorAlive = pid !== undefined && pid !== process.pid && isSupervisorAlive(board)
  const ui = {
    ...initialUiState(false),
    missionId: board.mission.mission_id,
    phase: isTerminal('board', board.status) ? ('DONE' as const) : ('ORPHAN_RECOVERY' as const),
    agentLedger: board.agent_ledger,
    deterministicSteps: board.deterministic_zero_token_steps,
  }
  const planPath = join(repoRoot, '.swarm', 'execution-plan.md')
  let executionPlan: string | undefined
  try {
    executionPlan = existsSync(planPath) ? readFileSync(planPath, 'utf8') : undefined
  } catch {
    executionPlan = undefined
  }
  return {
    hasBoard: true,
    // #4 (audit F17): only an active board can be orphaned; a BLOCKED / NEEDS_USER run ended on its own.
    isOrphaned: isActive('board', board.status) && !supervisorAlive,
    supervisorAlive,
    board,
    formattedLedger: formatTokenLedgerReport(ui),
    ...(executionPlan === undefined ? {} : { executionPlan }),
  }
}
