// #84 (design §3.10, audit F5 / F7, state M5): approval safety on the supervisor side and in the
// pure reducer. check-approval snapshots the approved plan by hash, `run --approved-hash` refuses a
// proposal swapped after the check, a refused launch clears the approval, and a scout's ledger
// rows never keep a stopped run (and its re-run) from loading. The concurrent-approve latch lives
// in hooks/register.ts and is driven in tests/mod-shell.test.ts.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { classifyCode } from '../shared/errors'
import type { AgentTokenLedgerEntry } from '../shared/schemas'
import { initialUiState, reduceUiState } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { approvedMission, approvedPlanPath, checkApproval, proposeMission, proposedMissionPath } from '../supervisor/mod-bridge'
import { CswarmError } from '../supervisor/support'
import { ORPHAN_BOARD } from '../tests/fixtures/orphan-board'
import { CLI, SLOW, anchorOf, missionOf, repoWith } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, runCli, tempDir } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const mission = (goal?: string) => missionOf(anchorOf(['OC-1'], []), goal === undefined ? {} : { goal })

function codeOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof CswarmError ? error.code : `not a CswarmError: ${String(error)}`
  }
  return undefined
}

function staged() {
  const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
  const proposed = proposeMission(repo.root, mission())
  expect(proposed.ok, JSON.stringify(proposed.errors)).toBe(true)
  return { repo, hash: proposed.mission_hash as string }
}

describe('approved-hash snapshot (audit F5)', () => {
  it('check-approval snapshots the approved proposal by its hash, 0600', () => {
    const { repo, hash } = staged()
    expect(existsSync(approvedPlanPath(repo.root, hash))).toBe(false)
    // A folder left behind with a looser mode is tightened to 0700.
    const dir = join(repo.root, '.swarm', 'approved')
    mkdirSync(dir)
    chmodSync(dir, 0o755)
    expect(checkApproval(repo.root, hash).ok).toBe(true)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const path = approvedPlanPath(repo.root, hash)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, 'utf8')).toBe(readFileSync(proposedMissionPath(repo.root), 'utf8'))
    expect(approvedMission(repo.root, JSON.parse(readFileSync(proposedMissionPath(repo.root), 'utf8')), hash)).toEqual(mission())
  })

  it('a refused check-approval writes no snapshot', () => {
    const { repo } = staged()
    const other = 'f'.repeat(64)
    expect(checkApproval(repo.root, other)).toMatchObject({ ok: false, code: 'MISSION_HASH_MISMATCH' })
    expect(existsSync(approvedPlanPath(repo.root, other))).toBe(false)
  })

  it('a proposal swapped after check-approval is refused: APPROVED_PLAN_CHANGED, and the swapped plan never runs', () => {
    const { repo, hash } = staged()
    expect(checkApproval(repo.root, hash).ok).toBe(true)
    const swapped = proposeMission(repo.root, mission('Delete every report nobody approved'))
    expect(swapped.ok).toBe(true)
    expect(swapped.mission_hash).not.toBe(hash)
    const onDisk = JSON.parse(readFileSync(proposedMissionPath(repo.root), 'utf8')) as unknown
    expect(codeOf(() => approvedMission(repo.root, onDisk, hash))).toBe('APPROVED_PLAN_CHANGED')
  })

  it('a run with an approved hash check-approval never passed is refused: APPROVAL_SNAPSHOT_MISSING', () => {
    const { repo, hash } = staged()
    const onDisk = JSON.parse(readFileSync(proposedMissionPath(repo.root), 'utf8')) as unknown
    expect(codeOf(() => approvedMission(repo.root, onDisk, hash))).toBe('APPROVAL_SNAPSHOT_MISSING')
  })

  it('the snapshot itself is re-verified: one edited on disk is refused', () => {
    const { repo, hash } = staged()
    expect(checkApproval(repo.root, hash).ok).toBe(true)
    const path = approvedPlanPath(repo.root, hash)
    const file = JSON.parse(readFileSync(path, 'utf8')) as { mission: { goal: string } }
    file.mission.goal = 'Edited after approval'
    writeFileSync(path, canonicalJson(file))
    const onDisk = JSON.parse(readFileSync(proposedMissionPath(repo.root), 'utf8')) as unknown
    expect(codeOf(() => approvedMission(repo.root, onDisk, hash))).toBe('APPROVAL_SNAPSHOT_MISSING')
  })

  it('a valid snapshot of another plan filed under the approved hash is refused: APPROVAL_SNAPSHOT_MISSING, no board', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const other = proposeMission(repo.root, mission('Delete every report nobody approved'))
    expect(other.ok).toBe(true)
    expect(checkApproval(repo.root, other.mission_hash as string).ok).toBe(true)
    const approved = proposeMission(repo.root, mission())
    const hash = approved.mission_hash as string
    expect(hash).not.toBe(other.mission_hash)
    copyFileSync(approvedPlanPath(repo.root, other.mission_hash as string), approvedPlanPath(repo.root, hash))
    const onDisk = JSON.parse(readFileSync(proposedMissionPath(repo.root), 'utf8')) as unknown
    expect(codeOf(() => approvedMission(repo.root, onDisk, hash))).toBe('APPROVAL_SNAPSHOT_MISSING')
    const run = await runCli(CLI, ['run', '--repo', repo.root, '--mission', proposedMissionPath(repo.root), '--approved-hash', hash, '--offline-fallback'], repo.root)
    expect(run.code).toBe(1)
    expect((run.json as { error?: { code?: string } }).error?.code).toBe('APPROVAL_SNAPSHOT_MISSING')
    expect(existsSync(join(repo.root, '.swarm', 'board.json'))).toBe(false)
  })

  it('a symlinked .swarm/approved folder is refused (PATH_ESCAPE) and nothing is written through it', () => {
    const { repo, hash } = staged()
    const elsewhere = tempDir()
    symlinkSync(elsewhere, join(repo.root, '.swarm', 'approved'))
    expect(checkApproval(repo.root, hash)).toMatchObject({ ok: false, code: 'PATH_ESCAPE' })
    expect(readdirSync(elsewhere)).toEqual([])
  })

  it('both codes are PREREQUISITE in the class table', () => {
    expect(classifyCode('APPROVED_PLAN_CHANGED').class).toBe('PREREQUISITE')
    expect(classifyCode('APPROVAL_SNAPSHOT_MISSING').class).toBe('PREREQUISITE')
  })

  it('`run --approved-hash` on a swapped proposal exits 1 with APPROVED_PLAN_CHANGED before any board exists', { timeout: SLOW }, async () => {
    const { repo, hash } = staged()
    expect(checkApproval(repo.root, hash).ok).toBe(true)
    expect(proposeMission(repo.root, mission('Delete every report nobody approved')).ok).toBe(true)
    const run = await runCli(CLI, ['run', '--repo', repo.root, '--mission', proposedMissionPath(repo.root), '--approved-hash', hash, '--offline-fallback'], repo.root)
    expect(run.code).toBe(1)
    expect((run.json as { error?: { code?: string } }).error?.code).toBe('APPROVED_PLAN_CHANGED')
    expect(existsSync(join(repo.root, '.swarm', 'board.json'))).toBe(false)
  })
})

const HASH = 'a'.repeat(64)
function proposed(status: 'PENDING_APPROVAL' | 'APPROVED'): SwarmUiState {
  return reduceUiState(initialUiState(true), {
    type: 'MISSION_PROPOSED',
    missionId: 'csv-export',
    anchorHash: 'b'.repeat(64),
    missionHash: HASH,
    baseCommit: 'c'.repeat(40),
    proposedTurn: 1,
    anchorTotals: { oc: 1, inv: 0, pr: 1 },
    fastTrack: status === 'APPROVED',
  })
}

describe('a refused launch clears the approval (audit F7)', () => {
  it('LAUNCH_REFUSED clears an APPROVED proposal and returns the session to IDLE', () => {
    const before = proposed('APPROVED')
    expect(before.pendingApproval?.status).toBe('APPROVED')
    const after = reduceUiState(before, { type: 'LAUNCH_REFUSED', missionHash: HASH })
    expect(after.pendingApproval).toBeNull()
    expect(after.phase).toBe('IDLE')
    expect(after.planPreview).toBeNull()
  })

  it('LAUNCH_REFUSED for another hash, or while a run is live, changes nothing', () => {
    const approved = proposed('APPROVED')
    expect(reduceUiState(approved, { type: 'LAUNCH_REFUSED', missionHash: 'd'.repeat(64) })).toBe(approved)
    const running: SwarmUiState = { ...approved, phase: 'RUNNING' }
    expect(reduceUiState(running, { type: 'LAUNCH_REFUSED', missionHash: HASH })).toBe(running)
  })
})

describe('scout ledger rows never block a re-approve (state M5)', () => {
  const row = (agent_run_id: string, role: AgentTokenLedgerEntry['role']): AgentTokenLedgerEntry => ({ ...(ORPHAN_BOARD.agent_ledger[0] as AgentTokenLedgerEntry), agent_run_id, role, tier: role === 'scout' ? 'scout' : 'sonnet' })
  const stopped: SwarmUiState = { ...initialUiState(true), phase: 'BLOCKED', missionId: 'csv-export', agentLedger: [row('w1-T1', 'worker')] }

  it('an IDLE session holding only scout rows loads the stopped run and keeps the scout rows', () => {
    const idle: SwarmUiState = { ...initialUiState(true), agentLedger: [row('scout-1a', 'scout')] }
    const after = reduceUiState(idle, { type: 'DISK_RUN_LOADED', state: stopped })
    expect(after.phase).toBe('BLOCKED')
    expect(after.agentLedger.map(entry => entry.agent_run_id)).toEqual(['w1-T1', 'scout-1a'])
  })

  it('a mission row in the ledger still keeps the disk run away', () => {
    const idle: SwarmUiState = { ...initialUiState(true), agentLedger: [row('scout-1a', 'scout'), row('w9-T9', 'worker')] }
    expect(reduceUiState(idle, { type: 'DISK_RUN_LOADED', state: stopped })).toBe(idle)
  })
})
