// Phase 3 · External supervisor core. Real temporary git repos, a mocked Agent SDK query, zero
// live model or API calls.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { anchorHashPreimage, validateAgentTokenLedgerEntry, validateBoardState, validateScoutReport, validateTaskPacket } from '../shared/schemas'
import type { AgentTokenLedgerEntry, BoardState, BoardWave, MissionPacket, OutcomeAnchor, TaskPacket, TaskProgressRecord } from '../shared/schemas'
import {
  DETACHED_HEAD_BRANCH,
  boardLockPath,
  boardPath,
  initBoard,
  readBoard,
  recordZeroTokenStep,
  updateBoard,
  upsertLedgerEntry,
} from '../supervisor/board-store'
import { buildRunnerEnv, runDeterministicCommand } from '../supervisor/deterministic-runner'
import { measureTask } from '../supervisor/measure-task'
import { loadVerifiedPackets, writeBoundPackets } from '../supervisor/packet-store'
import { ROOT_GREP_EXCLUDE_GLOB, buildSanitizedWorkerEnv, checkScoutToolUse, runScout } from '../supervisor/scout-runner'
import type { SdkQueryFn } from '../supervisor/scout-runner'
import { SlotWindow } from '../supervisor/schedule/slots'
import { SpawnGate } from '../supervisor/spawn-gate'
import type { SpawnLease } from '../supervisor/spawn-gate'
import { CswarmError, sha256Hex } from '../supervisor/support'
import {
  abortAndCleanupWorker,
  capturePartialDiff,
  commitWorkerEditTargets,
  createWorkerWorktree,
  finalizeWaveStagingHead,
  initStagingWorktree,
  mergeWorkerIntoStaging,
  stagingMerges,
  stagingWorktreePath,
  teardownStagingWorktree,
  worktreeTreeHash,
} from '../supervisor/worktree-manager'
import { cleanupTemp, forbidNetwork, offlineEnv, PLUGIN_ROOT, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const MISSION_ID = 'csv-export'
const STAGING = `swarm/${MISSION_ID}`
const CLI = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
const IDENTITY = {
  GIT_AUTHOR_NAME: 'worker',
  GIT_AUTHOR_EMAIL: 'worker@example.invalid',
  GIT_COMMITTER_NAME: 'worker',
  GIT_COMMITTER_EMAIL: 'worker@example.invalid',
}

// ---------------------------------------------------------------------------------------------
// Fixtures

function anchor(): OutcomeAnchor {
  const body = {
    final_outcome_summary: 'Users can export any report as a valid CSV file',
    must_be_true: [{ id: 'OC-1', assertion: 'Every report downloads as CSV with a header row' }],
    must_not_break: [{ id: 'INV-1', invariant: 'Existing JSON export output is unchanged' }],
    proof_contract: [{ id: 'PR-1', type: 'automated_test' as const, cmd: 'npm test -- csv', expected: 'CSV suite passes' }],
  }
  return { anchor_hash: sha256Hex(anchorHashPreimage(body)), ...body }
}

function mission(extra: Partial<MissionPacket> = {}): MissionPacket {
  return {
    mission_id: MISSION_ID,
    goal: 'Add CSV export to every report',
    scope: ['src'],
    non_goals: ['PDF export'],
    constraints: ['No new dependencies'],
    acceptance: ['CSV opens in a spreadsheet'],
    open_questions: [],
    outcome_anchor: anchor(),
    ...extra,
  }
}

type TaskSpec = { id: string; tier?: 'haiku' | 'sonnet'; edits?: string[]; deps?: string[]; wave?: number; receipt?: string }

function packetOf(spec: TaskSpec): TaskPacket {
  const tier = spec.tier ?? 'sonnet'
  const workerId = `w${spec.wave ?? 1}-${spec.id}`
  return {
    task_id: spec.id,
    title: `Build the ${spec.id} slice of CSV export`,
    worker_id: workerId,
    tier,
    worktree: `.swarm/wt/${workerId}`,
    read_only_refs: [],
    edit_targets: tier === 'haiku' ? [] : (spec.edits ?? [`src/${spec.id.toLowerCase()}.ts`]),
    depends_on: spec.deps ?? [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: [],
    contract: `Implement the ${spec.id} part of the CSV exporter`,
    verify_cmd: tier === 'haiku' ? '' : 'npm test',
    receipt_hash: spec.receipt ?? 'f'.repeat(64),
  }
}

function recordOf(packet: TaskPacket, wave: number, status: TaskProgressRecord['status'] = 'QUEUED'): TaskProgressRecord {
  return {
    task_id: packet.task_id,
    title: packet.title,
    wave,
    worker_id: packet.worker_id,
    tier: packet.tier,
    depends_on: packet.depends_on,
    satisfies_outcomes: packet.satisfies_outcomes,
    produces_proofs: packet.produces_proofs,
    measured_initial_tokens: 1_000,
    status,
    current_action: '',
    turn: 0,
    max_turns: packet.tier === 'haiku' ? 4 : 8,
    step_context_tokens: 0,
    peak_step_context_tokens: 0,
  }
}

function wavesOf(packets: TaskPacket[], waveOf: (id: string) => number): BoardWave[] {
  const count = Math.max(0, ...packets.map(packet => waveOf(packet.task_id)))
  return Array.from({ length: count }, (_, index) => ({
    wave_number: index + 1,
    phase: 'QUEUED' as const,
    task_ids: packets.filter(packet => waveOf(packet.task_id) === index + 1).map(packet => packet.task_id),
    review_cycles: 0,
    reviewer_id: `reviewer-w${index + 1}`,
  }))
}

function srcRepo(): TempRepo {
  const repo = tempRepo()
  repo.write('src/a.ts', 'export const a = 1\n')
  repo.write('src/b.ts', 'export const b = 2\n')
  repo.write('src/shared.ts', 'export const shared = "base"\n')
  repo.commit('src')
  return repo
}

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim()
}

function codeOf(error: unknown): string | undefined {
  return error instanceof CswarmError ? error.code : undefined
}

async function rejectionCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return codeOf(error)
  }
}

function syncCode(fn: () => unknown): string | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    return codeOf(error)
  }
}

const ledgerEntry = (id: string, extra: Partial<AgentTokenLedgerEntry> = {}): AgentTokenLedgerEntry => ({
  agent_run_id: id,
  role: 'scout',
  wave: 0,
  task_title: 'Scout the export code',
  tier: 'scout',
  primary_model: 'claude-haiku-5-5',
  turns_completed: 1,
  max_turns: 2,
  peak_step_context_tokens: 5_000,
  soft_cap: 40_000,
  hard_cap: 40_000,
  cap_status: 'OK',
  fresh_input_tokens: 100,
  cache_read_input_tokens: 4_000,
  cache_creation_input_tokens: 900,
  output_tokens: 200,
  total_tokens: 5_200,
  accounting_source: 'RECONCILED_MODEL_USAGE',
  lifecycle_status: 'DONE',
  started_at: '2026-12-09T10:00:00Z',
  finished_at: '2026-12-09T10:00:30Z',
  ...extra,
})

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------------------------
// board-store

describe('board-store', () => {
  it('initializes from git: base commit, base branch, staging branch, anchor hash', async () => {
    const repo = srcRepo()
    const board = await initBoard({ repoRoot: repo.root, mission: mission() })
    expect(board.base_commit).toBe(repo.git('rev-parse', 'HEAD'))
    expect(board.base_branch).toBe('main')
    expect(board.staging_branch).toBe(STAGING)
    expect(validateBoardState(board).ok).toBe(true)
    expect(readBoard(repo.root)).toEqual(board)
    expect(await rejectionCode(initBoard({ repoRoot: repo.root, mission: mission() }))).toBe('BOARD_EXISTS')
    expect(existsSync(boardLockPath(repo.root))).toBe(false)
  })

  it('records a detached HEAD as DETACHED_HEAD instead of failing', async () => {
    const repo = srcRepo()
    repo.git('checkout', '-q', '--detach')
    const board = await initBoard({ repoRoot: repo.root, mission: mission() })
    expect(board.base_branch).toBe(DETACHED_HEAD_BRANCH)
    expect(validateBoardState(readBoard(repo.root)).ok).toBe(true)
  })

  // #211: 944 ms solo. The 25 writers stay contended; under load the last waiter can outlive the default
  // 5 s lock wait (BOARD_LOCK_TIMEOUT) and the 5 s test default, so both are explicit: a 30 s lock wait
  // (~30x solo) inside a 60 s test, so a lock that never frees fails as BOARD_LOCK_TIMEOUT, not a timeout.
  it('serializes concurrent read-modify-write updates under contention: no lost update, no temp files left', { timeout: 60_000 }, async () => {
    const repo = srcRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    const updates = Array.from({ length: 25 }, (_, index) =>
      updateBoard(
        repo.root,
        async draft => {
          const seen = draft.deterministic_zero_token_steps
          await sleep(index % 3) // widen the read-modify-write window
          draft.deterministic_zero_token_steps = seen + 1
          draft.decisions.push({ at: '2026-12-09T10:00:00Z', by: 'supervisor', decision: `update ${index}` })
        },
        { lockTimeoutMs: 30_000 },
      ),
    )
    await Promise.all(updates)
    const board = readBoard(repo.root)
    expect(board.deterministic_zero_token_steps).toBe(25)
    expect(board.decisions).toHaveLength(25)
    const leftovers = readdirSync(join(repo.root, '.swarm')).filter(name => name.includes('.tmp.') || name.endsWith('.lock'))
    expect(leftovers).toEqual([])
  })

  it('breaks a lock held by a dead pid, but times out on a live pid without removing its lock', async () => {
    const repo = srcRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    const dead = spawnSync(process.execPath, ['-e', '']).pid as number
    writeFileSync(boardLockPath(repo.root), JSON.stringify({ pid: dead, token: '0'.repeat(32), acquired_at_ms: Date.now() }))
    await recordZeroTokenStep(repo.root, { lockTimeoutMs: 1_000 })
    expect(readBoard(repo.root).deterministic_zero_token_steps).toBe(1)
    expect(existsSync(boardLockPath(repo.root))).toBe(false)

    const live = JSON.stringify({ pid: process.pid, token: '1'.repeat(32), acquired_at_ms: Date.now() })
    writeFileSync(boardLockPath(repo.root), live)
    const started = Date.now()
    expect(await rejectionCode(recordZeroTokenStep(repo.root, { lockTimeoutMs: 250 }))).toBe('BOARD_LOCK_TIMEOUT')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(readFileSync(boardLockPath(repo.root), 'utf8')).toBe(live)
    expect(readBoard(repo.root).deterministic_zero_token_steps).toBe(1)
  })

  it('waits on a fresh corrupt lock, and breaks one older than 30s', async () => {
    const repo = srcRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    writeFileSync(boardLockPath(repo.root), '{"pid": ')
    expect(await rejectionCode(recordZeroTokenStep(repo.root, { lockTimeoutMs: 150 }))).toBe('BOARD_LOCK_TIMEOUT')
    const old = new Date(Date.now() - 60_000)
    utimesSync(boardLockPath(repo.root), old, old)
    await recordZeroTokenStep(repo.root, { lockTimeoutMs: 1_000 })
    expect(readBoard(repo.root).deterministic_zero_token_steps).toBe(1)
  })

  it('rejects any mutation of the immutable fields and of the anchor, leaving the board untouched', async () => {
    const repo = srcRepo()
    const board = await initBoard({ repoRoot: repo.root, mission: mission() })
    const before = readFileSync(boardPath(repo.root), 'utf8')
    const attempt = (fn: (draft: BoardState) => void) => rejectionCode(updateBoard(repo.root, fn))

    expect(await attempt(draft => void (draft.base_commit = '0'.repeat(40)))).toBe('IMMUTABLE_BOARD_FIELD_MUTATION')
    expect(await attempt(draft => void (draft.base_branch = 'release'))).toBe('IMMUTABLE_BOARD_FIELD_MUTATION')
    expect(await attempt(draft => void (draft.staging_branch = 'swarm/other'))).toBe('IMMUTABLE_BOARD_FIELD_MUTATION')
    expect(await attempt(draft => void (draft.mission.mission_id = 'other-mission'))).toBe('IMMUTABLE_BOARD_FIELD_MUTATION')
    expect(
      await attempt(draft => {
        draft.outcome_anchor.anchor_hash = 'e'.repeat(64)
        draft.mission.outcome_anchor.anchor_hash = 'e'.repeat(64)
      }),
    ).toBe('ANCHOR_HASH_TAMPERED')
    // Rewording the anchor while keeping its hash is caught by the recomputed hash.
    expect(
      await attempt(draft => {
        draft.outcome_anchor.final_outcome_summary = 'Users can export some reports as CSV'
        draft.mission.outcome_anchor.final_outcome_summary = 'Users can export some reports as CSV'
      }),
    ).toBe('ANCHOR_HASH_TAMPERED')
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(before)

    // A board edited on disk behind the store's back fails closed on read.
    const tampered = JSON.parse(before) as BoardState
    tampered.outcome_anchor.must_be_true[0]!.assertion = 'Only some reports export'
    tampered.mission.outcome_anchor.must_be_true[0]!.assertion = 'Only some reports export'
    writeFileSync(boardPath(repo.root), JSON.stringify(tampered))
    expect(syncCode(() => readBoard(repo.root))).toBe('ANCHOR_HASH_TAMPERED')
    expect(board.outcome_anchor.anchor_hash).toBe(anchor().anchor_hash)
  })

  it('keeps agent_ledger append-only: upserts are fine, deletions are refused', async () => {
    const repo = srcRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    await upsertLedgerEntry(repo.root, ledgerEntry('scout-1', { accounting_source: 'LIVE_STREAM_ESTIMATE', lifecycle_status: 'ACTIVE', finished_at: undefined }))
    await upsertLedgerEntry(repo.root, ledgerEntry('scout-1'))
    await upsertLedgerEntry(repo.root, ledgerEntry('scout-2'))
    expect(readBoard(repo.root).agent_ledger.map(entry => [entry.agent_run_id, entry.lifecycle_status])).toEqual([
      ['scout-1', 'DONE'],
      ['scout-2', 'DONE'],
    ])
    expect(await rejectionCode(updateBoard(repo.root, draft => void draft.agent_ledger.shift()))).toBe('LEDGER_ENTRY_DELETED')
    expect(await rejectionCode(updateBoard(repo.root, draft => void (draft.agent_ledger = [])))).toBe('LEDGER_ENTRY_DELETED')
    expect(readBoard(repo.root).agent_ledger).toHaveLength(2)
  })

  it('validates .swarm/task-packets.json', async () => {
    const repo = srcRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    expect(syncCode(() => loadVerifiedPackets(repo.root))).toBe('TASK_PACKETS_MISSING')
    const good = packetOf({ id: 'T1' })
    const write = (packets: unknown[]) =>
      writeFileSync(join(repo.root, '.swarm', 'task-packets.json'), JSON.stringify({ schema_version: 1, base_commit: repo.git('rev-parse', 'HEAD'), packets }))
    write([good])
    // v0.1.16 audit P0-2: there is no unverified read; a schema-valid file gets as far as the receipt key.
    expect(syncCode(() => loadVerifiedPackets(repo.root))).toBe('MISSING_RECEIPT_KEY')
    write([good, { ...good, tier: 'haiku' }])
    expect(syncCode(() => loadVerifiedPackets(repo.root))).toBe('INVALID_TASK_PACKETS')
  })
})

// ---------------------------------------------------------------------------------------------
// worktree-manager

describe('worktree-manager', () => {
  it('merges two workers into swarm/<id> via _staging while the dirty primary checkout on feat/local-wip stays untouched', async () => {
    const repo = srcRepo()
    repo.git('checkout', '-q', '-b', 'feat/local-wip')
    repo.write('src/a.ts', 'export const a = "my uncommitted wip"\n')
    repo.write('notes.txt', 'untracked user notes\n')
    repo.write('src/b.ts', 'export const b = "staged wip"\n')
    repo.git('add', 'src/b.ts')
    const snapshot = () => ({
      branch: repo.git('symbolic-ref', '--short', 'HEAD'),
      head: repo.git('rev-parse', 'HEAD'),
      status: repo.git('status', '--porcelain=v1', '--untracked-files=all'),
      a: readFileSync(join(repo.root, 'src/a.ts'), 'utf8'),
      b: readFileSync(join(repo.root, 'src/b.ts'), 'utf8'),
      notes: readFileSync(join(repo.root, 'notes.txt'), 'utf8'),
      stash: repo.git('stash', 'list'),
    })
    const before = snapshot()

    const staging = await initStagingWorktree(repo.root, MISSION_ID, before.head)
    expect(staging).toMatchObject({ branchName: STAGING, head: before.head, reused: false })
    // v0.1.17 audit: a swarm/<id> with 0 commits over the base is reset, never STAGING_BRANCH_EXISTS.
    expect(await initStagingWorktree(repo.root, MISSION_ID, before.head)).toMatchObject({ branchName: STAGING, head: before.head, reused: false, resetFromZeroAhead: true })

    const t1 = packetOf({ id: 't1', edits: ['src/a.ts'] })
    const t2 = packetOf({ id: 't2', edits: ['src/b.ts', 'src/new.ts'] })
    const w1 = await createWorkerWorktree(repo.root, MISSION_ID, t1.worker_id)
    const w2 = await createWorkerWorktree(repo.root, MISSION_ID, t2.worker_id)
    expect([w1.branchName, w2.branchName]).toEqual([`swarm-wt/${MISSION_ID}/w1-t1`, `swarm-wt/${MISSION_ID}/w1-t2`])
    expect([w1.baseCommit, w2.baseCommit]).toEqual([before.head, before.head])
    // Both namespaces coexist: no refs/heads/swarm/<id> file-vs-directory collision.
    expect(repo.git('for-each-ref', '--format=%(refname)', 'refs/heads/swarm', 'refs/heads/swarm-wt').split('\n').sort()).toEqual([
      `refs/heads/swarm-wt/${MISSION_ID}/w1-t1`,
      `refs/heads/swarm-wt/${MISSION_ID}/w1-t2`,
      `refs/heads/${STAGING}`,
    ])

    writeFileSync(join(w1.worktreePath, 'src/a.ts'), 'export const a = "csv"\n')
    gitIn(w1.worktreePath, 'commit', '-qam', 'w1: csv a')
    writeFileSync(join(w2.worktreePath, 'src/b.ts'), 'export const b = "csv"\n')
    writeFileSync(join(w2.worktreePath, 'src/new.ts'), 'export const fresh = true\n')
    gitIn(w2.worktreePath, 'add', '-A')
    gitIn(w2.worktreePath, 'commit', '-qm', 'w2: csv b')

    const m1 = await mergeWorkerIntoStaging(repo.root, MISSION_ID, t1)
    expect(m1).toMatchObject({ ok: true, merged: true, noOp: false })
    const m2 = await mergeWorkerIntoStaging(repo.root, MISSION_ID, t2)
    expect(m2).toMatchObject({ ok: true, merged: true, noOp: false })
    if (!m2.ok) throw new Error('unreachable')

    const stagingPath = stagingWorktreePath(repo.root)
    expect(gitIn(stagingPath, 'rev-parse', 'HEAD')).toBe(m2.mergedCommit)
    expect(repo.git('rev-parse', `refs/heads/${STAGING}`)).toBe(m2.mergedCommit)
    expect(gitIn(stagingPath, 'log', '-1', '--format=%an <%ae>|%s')).toBe(`cswarm-supervisor <cswarm@local>|cswarm(${MISSION_ID}): merge t2 (w1-t2)`)
    expect(gitIn(stagingPath, 'show', 'HEAD:src/a.ts')).toBe('export const a = "csv"')
    expect(gitIn(stagingPath, 'show', 'HEAD:src/new.ts')).toBe('export const fresh = true')
    expect(gitIn(stagingPath, 'status', '--porcelain')).toBe('')
    // Worker worktrees and branches are gone; only the staging branch remains.
    expect(existsSync(w1.worktreePath) || existsSync(w2.worktreePath)).toBe(false)
    expect(repo.git('for-each-ref', '--format=%(refname)', 'refs/heads/swarm', 'refs/heads/swarm-wt')).toBe(`refs/heads/${STAGING}`)
    expect(await finalizeWaveStagingHead(repo.root, MISSION_ID)).toBe(m2.mergedCommit)

    expect(snapshot()).toEqual(before)
    expect(repo.git('status', '--porcelain=v1', '--untracked-files=all')).not.toContain('.swarm')
  })

  it('capturePartialDiff keeps committed, unstaged and untracked work without touching the worker index; abort cleans up', async () => {
    const repo = srcRepo()
    const base = repo.git('rev-parse', 'HEAD')
    await initStagingWorktree(repo.root, MISSION_ID, base)
    const w = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-t1')
    writeFileSync(join(w.worktreePath, 'src/a.ts'), 'export const a = "committed"\n')
    gitIn(w.worktreePath, 'commit', '-qam', 'committed but unmerged')
    writeFileSync(join(w.worktreePath, 'src/b.ts'), 'export const b = "unstaged"\n')
    writeFileSync(join(w.worktreePath, 'src/brand-new.ts'), 'export const brandNew = 1\n')
    const statusBefore = gitIn(w.worktreePath, 'status', '--porcelain=v1', '--untracked-files=all')

    const diff = await capturePartialDiff(repo.root, 't1', w.worktreePath, w.baseCommit)
    expect(diff).toMatchObject({ diffPath: join(repo.root, '.swarm', 'logs', 't1.partial.diff'), hasChanges: true })
    const text = readFileSync(diff.diffPath, 'utf8')
    for (const needle of ['+export const a = "committed"', '+export const b = "unstaged"', 'new file mode', '+export const brandNew = 1']) {
      expect(text).toContain(needle)
    }
    expect(diff.bytes).toBe(Buffer.byteLength(text))
    // The worker's own index is untouched: the untracked file is still untracked.
    expect(gitIn(w.worktreePath, 'status', '--porcelain=v1', '--untracked-files=all')).toBe(statusBefore)
    expect(statusBefore).toContain('?? src/brand-new.ts')

    const stagingHead = repo.git('rev-parse', `refs/heads/${STAGING}`)
    const cleanup = await abortAndCleanupWorker(repo.root, MISSION_ID, 't1-abort', 'w1-t1', w.baseCommit)
    expect(cleanup).toMatchObject({ removedWorktree: true, deletedBranch: true, partialDiff: { hasChanges: true } })
    expect(readFileSync(join(repo.root, '.swarm', 'logs', 't1-abort.partial.diff'), 'utf8')).toContain('brandNew')
    expect(existsSync(w.worktreePath)).toBe(false)
    expect(repo.git('branch', '--list', 'swarm-wt/*')).toBe('')
    expect(repo.git('rev-parse', `refs/heads/${STAGING}`)).toBe(stagingHead)

    // A clean worker writes the deterministic no-changes marker.
    const clean = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-t9')
    const none = await capturePartialDiff(repo.root, 't9', clean.worktreePath, clean.baseCommit)
    expect(none.hasChanges).toBe(false)
    expect(readFileSync(none.diffPath, 'utf8')).toBe(`# no changes (task t9, base ${clean.baseCommit})\n`)
  })

  it('fails closed on edits outside edit_targets, symlinks, and a dirty worktree, preserving the partial diff', async () => {
    const repo = srcRepo()
    const base = repo.git('rev-parse', 'HEAD')
    await initStagingWorktree(repo.root, MISSION_ID, base)
    const stagingHead = () => repo.git('rev-parse', `refs/heads/${STAGING}`)

    const rogue = packetOf({ id: 'rogue', edits: ['src/a.ts'] })
    const wr = await createWorkerWorktree(repo.root, MISSION_ID, rogue.worker_id)
    writeFileSync(join(wr.worktreePath, 'src/a.ts'), 'export const a = "ok"\n')
    writeFileSync(join(wr.worktreePath, 'src/b.ts'), 'export const b = "not mine"\n')
    gitIn(wr.worktreePath, 'commit', '-qam', 'touches b too')
    const r1 = await mergeWorkerIntoStaging(repo.root, MISSION_ID, rogue)
    expect(r1).toMatchObject({ ok: false, code: 'UNAUTHORIZED_FILE_MODIFICATION', offendingFiles: ['src/b.ts'] })
    expect(readFileSync(join(repo.root, '.swarm', 'logs', 'rogue.partial.diff'), 'utf8')).toContain('not mine')
    expect(stagingHead()).toBe(base)

    const linker = packetOf({ id: 'linker', edits: ['src/link.ts'] })
    const wl = await createWorkerWorktree(repo.root, MISSION_ID, linker.worker_id)
    symlinkSync('/etc/passwd', join(wl.worktreePath, 'src/link.ts'))
    gitIn(wl.worktreePath, 'add', '-A')
    gitIn(wl.worktreePath, 'commit', '-qm', 'symlink')
    expect(await mergeWorkerIntoStaging(repo.root, MISSION_ID, linker)).toMatchObject({ ok: false, code: 'UNAUTHORIZED_FILE_MODIFICATION', offendingFiles: ['src/link.ts'] })

    const sloppy = packetOf({ id: 'sloppy', edits: ['src/a.ts'] })
    const ws = await createWorkerWorktree(repo.root, MISSION_ID, sloppy.worker_id)
    writeFileSync(join(ws.worktreePath, 'src/a.ts'), 'export const a = "forgot to commit"\n')
    writeFileSync(join(ws.worktreePath, 'src/stray.ts'), 'stray\n')
    const r3 = await mergeWorkerIntoStaging(repo.root, MISSION_ID, sloppy)
    expect(r3).toMatchObject({ ok: false, code: 'DIRTY_WORKER_WORKTREE', offendingFiles: ['src/a.ts', 'src/stray.ts'] })
    const sloppyDiff = readFileSync(join(repo.root, '.swarm', 'logs', 'sloppy.partial.diff'), 'utf8')
    expect(sloppyDiff).toContain('forgot to commit')
    expect(sloppyDiff).toContain('src/stray.ts')
    expect(stagingHead()).toBe(base)
    expect(gitIn(stagingWorktreePath(repo.root), 'status', '--porcelain')).toBe('')
  })

  it('aborts a conflicting merge, leaves _staging clean at its previous HEAD, and reports the conflicting files', async () => {
    const repo = srcRepo()
    await initStagingWorktree(repo.root, MISSION_ID, repo.git('rev-parse', 'HEAD'))
    const first = packetOf({ id: 'first', edits: ['src/shared.ts'] })
    const second = packetOf({ id: 'second', edits: ['src/shared.ts'] })
    const w1 = await createWorkerWorktree(repo.root, MISSION_ID, first.worker_id)
    const w2 = await createWorkerWorktree(repo.root, MISSION_ID, second.worker_id)
    writeFileSync(join(w1.worktreePath, 'src/shared.ts'), 'export const shared = "first"\n')
    gitIn(w1.worktreePath, 'commit', '-qam', 'first')
    writeFileSync(join(w2.worktreePath, 'src/shared.ts'), 'export const shared = "second"\n')
    gitIn(w2.worktreePath, 'commit', '-qam', 'second')

    const ok = await mergeWorkerIntoStaging(repo.root, MISSION_ID, first)
    if (!ok.ok) throw new Error(`first merge failed: ${ok.message}`)
    const conflict = await mergeWorkerIntoStaging(repo.root, MISSION_ID, second)
    expect(conflict).toMatchObject({ ok: false, code: 'MERGE_CONFLICT', conflictingFiles: ['src/shared.ts'], stagingHead: ok.mergedCommit })
    const staging = stagingWorktreePath(repo.root)
    expect(gitIn(staging, 'status', '--porcelain', '--untracked-files=all')).toBe('')
    expect(gitIn(staging, 'rev-parse', 'HEAD')).toBe(ok.mergedCommit)
    expect(spawnSync('git', ['-C', staging, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).status).not.toBe(0)
    expect(readFileSync(join(repo.root, '.swarm', 'logs', 'second.partial.diff'), 'utf8')).toContain('"second"')
    // The losing worker is kept for a retry or an explicit abort.
    expect(existsSync(w2.worktreePath)).toBe(true)
  })

  it('target-repo hooks (Husky core.hooksPath, pre-merge-commit, commit-msg) never block supervisor commits and merges', async () => {
    const repo = srcRepo()
    repo.write('.husky/pre-commit', '#!/bin/sh\necho husky-blocked >&2\nexit 1\n')
    repo.write('.husky/commit-msg', '#!/bin/sh\nexit 1\n')
    repo.write('.husky/pre-merge-commit', '#!/bin/sh\nexit 1\n')
    execFileSync('chmod', ['+x', join(repo.root, '.husky/pre-commit'), join(repo.root, '.husky/commit-msg'), join(repo.root, '.husky/pre-merge-commit')])
    repo.commit('husky')
    repo.git('config', 'core.hooksPath', '.husky')
    await initStagingWorktree(repo.root, MISSION_ID, repo.git('rev-parse', 'HEAD'))
    const task = packetOf({ id: 'hooked', edits: ['src/a.ts'] })
    const w = await createWorkerWorktree(repo.root, MISSION_ID, task.worker_id)
    writeFileSync(join(w.worktreePath, 'src/a.ts'), 'export const a = "hooked"\n')
    writeFileSync(join(w.worktreePath, 'build-artifact.log'), 'left by verify_cmd\n')
    const commit = await commitWorkerEditTargets(repo.root, MISSION_ID, task)
    expect(commit).toMatchObject({ committed: true, committedPaths: ['src/a.ts'], discardedPaths: ['build-artifact.log'] })
    expect(existsSync(join(w.worktreePath, 'build-artifact.log'))).toBe(false)
    const merged = await mergeWorkerIntoStaging(repo.root, MISSION_ID, task)
    expect(merged).toMatchObject({ ok: true, merged: true })
    expect(gitIn(stagingWorktreePath(repo.root), 'show', 'HEAD:src/a.ts')).toBe('export const a = "hooked"')
  })

  it('reports MERGE_FAILED (not MERGE_CONFLICT) when git merge fails without unmerged entries, leaving _staging intact', async () => {
    const repo = srcRepo()
    await initStagingWorktree(repo.root, MISSION_ID, repo.git('rev-parse', 'HEAD'))
    const task = packetOf({ id: 'locked', edits: ['src/a.ts'] })
    const w = await createWorkerWorktree(repo.root, MISSION_ID, task.worker_id)
    writeFileSync(join(w.worktreePath, 'src/a.ts'), 'export const a = "locked"\n')
    gitIn(w.worktreePath, 'commit', '-qam', 'locked')
    const staging = stagingWorktreePath(repo.root)
    const head = gitIn(staging, 'rev-parse', 'HEAD')
    const indexPath = gitIn(staging, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
    writeFileSync(`${indexPath}.lock`, '')
    try {
      // A lock that is never released: every retry is refused (zero backoff keeps the test quick).
      const failed = await mergeWorkerIntoStaging(repo.root, MISSION_ID, task, { git: { random: () => 0 } })
      expect(failed).toMatchObject({ ok: false, code: 'MERGE_FAILED', stagingHead: head })
      if (failed.ok) throw new Error('unreachable')
      expect(failed.conflictingFiles).toBeUndefined()
      expect(failed.message).toContain('index')
    } finally {
      rmSync(`${indexPath}.lock`, { force: true })
    }
    expect(gitIn(staging, 'rev-parse', 'HEAD')).toBe(head)
    // The next merge first clears the MERGE_HEAD git left behind, then succeeds.
    expect(await mergeWorkerIntoStaging(repo.root, MISSION_ID, task)).toMatchObject({ ok: true, merged: true })
    expect(gitIn(staging, 'status', '--porcelain', '--untracked-files=all')).toBe('')
  })

  it('capturePartialDiff force-stages an assigned edit target that a broad .gitignore rule hides', async () => {
    const repo = srcRepo()
    repo.write('.gitignore', 'generated/\n*.gen.ts\n')
    repo.commit('ignore generated')
    await initStagingWorktree(repo.root, MISSION_ID, repo.git('rev-parse', 'HEAD'))
    const w = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-gen')
    writeFileSync(join(w.worktreePath, 'src/out.gen.ts'), 'export const generated = 1\n')
    writeFileSync(join(w.worktreePath, 'src/other.gen.ts'), 'not assigned\n')
    const without = await capturePartialDiff(repo.root, 'gen0', w.worktreePath, w.baseCommit)
    expect(without.hasChanges).toBe(false)
    const forced = await capturePartialDiff(repo.root, 'gen1', w.worktreePath, w.baseCommit, ['src/out.gen.ts', 'src/missing.ts', '.swarm/board.json'])
    const text = readFileSync(forced.diffPath, 'utf8')
    expect(forced.hasChanges).toBe(true)
    expect(text).toContain('+export const generated = 1')
    expect(text).not.toContain('not assigned')
    // The tree hash sees the same content, so a verify that passed on it need not run twice.
    const before = await worktreeTreeHash(repo.root, w.worktreePath, ['src/out.gen.ts'])
    expect(await worktreeTreeHash(repo.root, w.worktreePath, ['src/out.gen.ts'])).toBe(before)
    writeFileSync(join(w.worktreePath, 'src/out.gen.ts'), 'export const generated = 2\n')
    expect(await worktreeTreeHash(repo.root, w.worktreePath, ['src/out.gen.ts'])).not.toBe(before)
  })

  // #211: 645 ms solo (two worktrees, two merges, a teardown: all git); it hit the 5 s default under load. 30 s explicit.
  it('a read-only Haiku wave is a no-op merge whose staging HEAD satisfies the MERGED invariant', { timeout: 30_000 }, async () => {
    const repo = srcRepo()
    const base = repo.git('rev-parse', 'HEAD')
    const scout = packetOf({ id: 'H1', tier: 'haiku' })
    const snooper = packetOf({ id: 'H2', tier: 'haiku' })
    await initBoard({
      repoRoot: repo.root,
      mission: mission(),
      status: 'RUNNING',
      waves: wavesOf([scout, snooper], () => 1),
      tasks: { H1: recordOf(scout, 1), H2: recordOf(snooper, 1) },
    })
    await initStagingWorktree(repo.root, MISSION_ID, base)
    await createWorkerWorktree(repo.root, MISSION_ID, scout.worker_id)
    expect(await mergeWorkerIntoStaging(repo.root, MISSION_ID, scout)).toEqual({ ok: true, merged: false, noOp: true, mergedCommit: base, stagingHead: base })

    const ws = await createWorkerWorktree(repo.root, MISSION_ID, snooper.worker_id)
    writeFileSync(join(ws.worktreePath, 'src/a.ts'), 'haiku must not write\n')
    expect(await mergeWorkerIntoStaging(repo.root, MISSION_ID, snooper)).toMatchObject({ ok: false, code: 'UNAUTHORIZED_FILE_MODIFICATION', offendingFiles: ['src/a.ts'] })

    const merged = await finalizeWaveStagingHead(repo.root, MISSION_ID)
    expect(merged).toBe(base)
    const board = await updateBoard(repo.root, draft => {
      draft.wave_number = 1
      draft.waves[0] = { ...(draft.waves[0] as BoardWave), phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: merged }
    })
    expect(validateBoardState(board).ok).toBe(true)

    expect(await teardownStagingWorktree(repo.root, MISSION_ID, { deleteStagingBranch: true })).toEqual({ removedWorktree: true, deletedBranch: true })
    expect(repo.git('branch', '--list', STAGING)).toBe('')
  })

  it('reuses an existing staging branch only on request, clean and descending from the base', async () => {
    const repo = srcRepo()
    const base = repo.git('rev-parse', 'HEAD')
    await initStagingWorktree(repo.root, MISSION_ID, base)
    expect(await initStagingWorktree(repo.root, MISSION_ID, base, { reuseExisting: true })).toMatchObject({ reused: true, head: base })
    writeFileSync(join(stagingWorktreePath(repo.root), 'src/a.ts'), 'dirty\n')
    expect(await rejectionCode(initStagingWorktree(repo.root, MISSION_ID, base, { reuseExisting: true }))).toBe('STAGING_WORKTREE_DIRTY')
  })
})

// ---------------------------------------------------------------------------------------------
// deterministic-runner

describe('deterministic-runner', () => {
  const pids: number[] = []
  afterEach(() => {
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  })

  it('logs to .swarm/proofs/<mission>/wave-1/PR-1.log, strips ANSI, and keeps the trailing error in a head+tail excerpt', async () => {
    const repo = srcRepo()
    const logPath = join(repo.root, '.swarm', 'proofs', MISSION_ID, 'wave-1', 'PR-1.log')
    const cmd = [
      `printf '\\033[1;32mRUN\\033[0m first line of the suite\\n'`,
      `i=0; while [ $i -lt 600 ]; do printf '\\033[33mok\\033[0m %04d filler filler filler filler\\n' $i; i=$((i+1)); done`,
      `printf '\\033[31mFAIL\\033[0m src/csv.test.ts > exports a header row\\n' >&2`,
      `printf 'AssertionError: expected "a,b" to equal "a,b,c"\\n    at src/csv.test.ts:42:7\\n' >&2`,
      'exit 3',
    ].join('; ')
    const result = await runDeterministicCommand({ cmd, cwd: repo.root, logPath })
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, aborted: false, logCapExceeded: false, logPath })
    const log = readFileSync(logPath, 'utf8')
    expect(Buffer.byteLength(log)).toBe(result.bytesWritten)
    expect(result.bytesWritten).toBeGreaterThan(20_000)
    expect(log).toContain('\u001b[31mFAIL')
    expect(result.excerpt.length).toBeLessThanOrEqual(1_500)
    expect(result.excerpt).not.toContain('\u001b')
    expect(result.excerpt.startsWith('RUN first line of the suite')).toBe(true)
    expect(result.excerpt).toContain(`\n...[truncated -> full output at .swarm/proofs/${MISSION_ID}/wave-1/PR-1.log]...\n`)
    expect(result.excerpt.endsWith('FAIL src/csv.test.ts > exports a header row\nAssertionError: expected "a,b" to equal "a,b,c"\n    at src/csv.test.ts:42:7\n')).toBe(true)
    const [head, tail] = result.excerpt.split(/\n\.\.\.\[truncated -> [^\]]*\]\.\.\.\n/)
    expect(head!.length).toBeLessThanOrEqual(450)
    expect(tail!.length).toBeLessThanOrEqual(950)
  })

  it('runs in a sanitized non-interactive env and returns short output whole', async () => {
    const repo = srcRepo()
    const result = await runDeterministicCommand({
      cmd: 'echo "ci=$CI color=$NO_COLOR force=$FORCE_COLOR prompt=$GIT_TERMINAL_PROMPT effort=${CLAUDE_EFFORT:-none} cc=${CLAUDECODE:-none} ep=${CLAUDE_CODE_ENTRYPOINT:-none}"',
      cwd: repo.root,
      logPath: join(repo.root, '.swarm', 'logs', 'env.log'),
      env: { ...process.env, CLAUDE_EFFORT: 'high', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' },
    })
    expect(result.excerpt).toBe('ci=1 color=1 force=0 prompt=0 effort=none cc=none ep=none\n')
    expect(result.exitCode).toBe(0)
  })

  // v0.1.18: 1939 ms solo, it neared the 5 s default under the parallel suite; 30 s explicit.
  it('kills a TERM-ignoring shell and its grandchild sleep loop on timeout within the grace budget', { timeout: 30_000 }, async () => {
    const repo = srcRepo()
    const cmd = `trap '' TERM; (trap '' TERM; while true; do sleep 1; done) & echo "GRANDCHILD $!"; while true; do sleep 1; done`
    const started = Date.now()
    const result = await runDeterministicCommand({ cmd, cwd: repo.root, logPath: join(repo.root, '.swarm', 'logs', 'stubborn.log'), timeoutMs: 300 })
    const elapsed = Date.now() - started
    expect(result.timedOut).toBe(true)
    expect(result.exitCode).not.toBe(0)
    expect(result.signal).toBe('SIGKILL')
    expect(elapsed).toBeGreaterThanOrEqual(300 + 1_500 - 50)
    expect(elapsed).toBeLessThan(300 + 1_500 + 1_500)
    const grandchild = Number(/GRANDCHILD (\d+)/.exec(readFileSync(result.logPath, 'utf8'))?.[1])
    expect(grandchild).toBeGreaterThan(0)
    pids.push(grandchild)
    await sleep(100)
    expect(() => process.kill(grandchild, 0)).toThrow()
  })

  it('does not hang when a grandchild escapes the group and holds the pipes open', async () => {
    const hasSetsid = spawnSync('sh', ['-c', 'command -v setsid']).status === 0
    if (!hasSetsid) return
    const repo = srcRepo()
    const started = Date.now()
    const result = await runDeterministicCommand({
      cmd: 'setsid sleep 30 & echo "ESCAPED $!"; echo done',
      cwd: repo.root,
      logPath: join(repo.root, '.swarm', 'logs', 'escaped.log'),
      timeoutMs: 10_000,
    })
    const escaped = Number(/ESCAPED (\d+)/.exec(readFileSync(result.logPath, 'utf8'))?.[1])
    if (escaped > 0) pids.push(escaped)
    expect(result.exitCode).toBe(0)
    expect(result.excerpt).toContain('done')
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('caps the log, honors AbortSignal, and fails closed on an empty command or a missing cwd', async () => {
    const repo = srcRepo()
    const capped = await runDeterministicCommand({ cmd: 'yes runaway', cwd: repo.root, logPath: join(repo.root, '.swarm', 'logs', 'runaway.log'), maxLogBytes: 4_096 })
    expect(capped).toMatchObject({ logCapExceeded: true, bytesWritten: 4_096 })
    expect(capped.exitCode).not.toBe(0)
    expect(readFileSync(capped.logPath, 'utf8').endsWith('\n[LOG_SIZE_CAP_EXCEEDED]\n')).toBe(true)

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    const aborted = await runDeterministicCommand({ cmd: 'sleep 20', cwd: repo.root, logPath: join(repo.root, '.swarm', 'logs', 'abort.log'), signal: controller.signal })
    expect(aborted).toMatchObject({ aborted: true, timedOut: false })
    expect(aborted.exitCode).not.toBe(0)
    expect(aborted.durationMs).toBeLessThan(1_500)

    expect(await rejectionCode(runDeterministicCommand({ cmd: '   ', cwd: repo.root, logPath: join(repo.root, 'x.log') }))).toBe('EMPTY_COMMAND')
    expect(await rejectionCode(runDeterministicCommand({ cmd: 'true', cwd: join(repo.root, 'nope'), logPath: join(repo.root, 'x.log') }))).toBe('MISSING_CWD')
  })

  it('counts each run as a zero-token step on the board', async () => {
    const repo = srcRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    for (const cmd of ['true', 'false']) {
      await runDeterministicCommand({ cmd, cwd: repo.root, logPath: join(repo.root, '.swarm', 'logs', `${cmd}.log`), onZeroTokenStep: () => recordZeroTokenStep(repo.root).then(() => undefined) })
    }
    expect(readBoard(repo.root).deterministic_zero_token_steps).toBe(2)
  })
})

// ---------------------------------------------------------------------------------------------
// spawn-gate

type GateFixture = { repo: TempRepo; root: string; stagingHead: string; packets: Map<string, TaskPacket> }

const GATE_TASKS: TaskSpec[] = [
  { id: 'T1', wave: 1 },
  { id: 'T2', wave: 1 },
  { id: 'T3', wave: 1 },
  { id: 'T4', wave: 1 },
  { id: 'H1', tier: 'haiku', wave: 1 },
  { id: 'T5', wave: 2, deps: ['T1'] },
]

/** A running mission at wave 1 with staging initialized and a signed receipt per task, measured at the staging HEAD. */
async function gateFixture(): Promise<GateFixture> {
  const repo = srcRepo()
  const root = repo.root
  const stagingHead = (await initStagingWorktree(root, MISSION_ID, repo.git('rev-parse', 'HEAD'))).head
  const packets = new Map<string, TaskPacket>()
  for (const spec of GATE_TASKS) {
    const draft = packetOf(spec)
    const manifest = { tier: draft.tier, read_only_refs: draft.read_only_refs, edit_targets: draft.edit_targets, contract: draft.contract, verify_cmd: draft.verify_cmd }
    const receipt = await measureTask({ manifest, repo: root, commit: stagingHead, offlineFallback: true })
    expect(receipt.verdict).toBe('ADMIT')
    const packet = { ...draft, receipt_hash: (receipt as { receipt_hash: string }).receipt_hash }
    expect(validateTaskPacket(packet).ok).toBe(true)
    packets.set(spec.id, packet)
  }
  const waveOf = (id: string) => GATE_TASKS.find(spec => spec.id === id)?.wave ?? 1
  await initBoard({
    repoRoot: root,
    mission: mission(),
    status: 'RUNNING',
    waves: wavesOf([...packets.values()], waveOf),
    tasks: Object.fromEntries([...packets.values()].map(packet => [packet.task_id, recordOf(packet, waveOf(packet.task_id))])),
  })
  await updateBoard(root, draft => {
    draft.wave_number = 1
    draft.waves[0]!.phase = 'CODING'
    // v0.1.16 audit P0-2: a hand-written plan goes through the one writer, bound to this board.
    writeBoundPackets(root, { base_commit: stagingHead, packets: [...packets.values()] }, draft)
  })
  return { repo, root, stagingHead, packets }
}

function rewritePackets(fixture: GateFixture, edit: (packet: TaskPacket) => TaskPacket): void {
  const packets = [...fixture.packets.values()].map(edit)
  writeFileSync(join(fixture.root, '.swarm', 'task-packets.json'), JSON.stringify({ schema_version: 1, base_commit: fixture.stagingHead, packets }))
}

describe('spawn-gate', () => {
  it('admits a valid task with the pinned model, effort and tools, matching the staging HEAD', async () => {
    const fx = await gateFixture()
    const gate = new SpawnGate({ repoRoot: fx.root })
    const sonnet = await gate.admit({ taskId: 'T1', waveNumber: 1, requestedModel: 'claude-sonnet-5-5', requestedEffort: 'high' })
    expect(sonnet).toMatchObject({ taskId: 'T1', workerId: 'w1-T1', tier: 'sonnet', model: 'claude-sonnet-5-5', effort: 'high', stagingHead: fx.stagingHead, editTargets: ['src/t1.ts'] })
    expect(sonnet.receipt.git_head).toBe(fx.stagingHead)
    const haiku = await gate.admit({ taskId: 'H1', waveNumber: 1 })
    expect(haiku).toMatchObject({ tier: 'haiku', model: 'claude-haiku-5-5', effort: 'low', editTargets: [], allowedTools: ['Read', 'Grep', 'Glob'] })
    expect(haiku.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit', 'Bash', 'Agent', 'WebFetch']))
    expect(gate.activeCount).toBe(2)
  })

  it('rejects a tampered manifest and a tampered HMAC', async () => {
    const fx = await gateFixture()
    const gate = new SpawnGate({ repoRoot: fx.root })
    rewritePackets(fx, packet => (packet.task_id === 'T2' ? { ...packet, edit_targets: ['src/t2.ts', 'src/extra.ts'] } : packet))
    expect(await rejectionCode(gate.admit({ taskId: 'T2', waveNumber: 1 }))).toBe('MANIFEST_RECEIPT_MISMATCH')
    rewritePackets(fx, packet => packet)

    // Inflating nothing but the receipt's own numbers breaks its signature.
    const t3 = fx.packets.get('T3') as TaskPacket
    const receiptPath = join(fx.root, '.swarm', 'receipts', `${t3.receipt_hash}.json`)
    const original = readFileSync(receiptPath, 'utf8')
    writeFileSync(receiptPath, original.replace(/"measured_initial":(\d+)/, (_, n: string) => `"measured_initial":${Number(n) - 1}`))
    expect(await rejectionCode(gate.admit({ taskId: 'T3', waveNumber: 1 }))).toBe('INVALID_RECEIPT_SIGNATURE')
    writeFileSync(receiptPath, original)
    // A different key cannot vouch for the receipt either.
    writeFileSync(join(fx.root, '.swarm', 'receipt.key'), `${'ab'.repeat(32)}\n`, { mode: 0o600 })
    expect(await rejectionCode(gate.admit({ taskId: 'T3', waveNumber: 1 }))).toBe('INVALID_RECEIPT_SIGNATURE')
    expect(gate.activeCount).toBe(0)
  })

  it('rejects a receipt gone stale once a Wave 1 merge advances swarm/<mission_id>', async () => {
    const fx = await gateFixture()
    const gate = new SpawnGate({ repoRoot: fx.root })
    const lease = await gate.admit({ taskId: 'T1', waveNumber: 1 })
    const worker = await createWorkerWorktree(fx.root, MISSION_ID, lease.workerId)
    writeFileSync(join(worker.worktreePath, 'src/t1.ts'), 'export const t1 = true\n')
    gitIn(worker.worktreePath, 'add', '-A')
    gitIn(worker.worktreePath, 'commit', '-qm', 't1')
    const merge = await mergeWorkerIntoStaging(fx.root, MISSION_ID, lease.packet)
    expect(merge).toMatchObject({ ok: true, merged: true })
    lease.release()
    expect(await rejectionCode(gate.admit({ taskId: 'T2', waveNumber: 1 }))).toBe('STALE_RECEIPT_COMMIT')
  })

  it('#40: an attempt-scoped lease names its worker <task>.a<n>, and its merge carries that id', async () => {
    const fx = await gateFixture()
    const gate = new SpawnGate({ repoRoot: fx.root })
    const lease = await gate.admit({ taskId: 'T1', waveNumber: 1, attempt: 2 })
    expect(lease).toMatchObject({ taskId: 'T1', workerId: 'T1.a2', attempt: 2, packet: { task_id: 'T1', worker_id: 'T1.a2', worktree: '.swarm/wt/T1.a2' } })
    const worker = await createWorkerWorktree(fx.root, MISSION_ID, lease.workerId)
    writeFileSync(join(worker.worktreePath, 'src/t1.ts'), 'export const t1 = 2\n')
    gitIn(worker.worktreePath, 'add', '-A')
    gitIn(worker.worktreePath, 'commit', '-qm', 't1')
    expect(await mergeWorkerIntoStaging(fx.root, MISSION_ID, lease.packet)).toMatchObject({ ok: true, merged: true })
    expect((await stagingMerges(fx.root, MISSION_ID, fx.stagingHead, [])).map(merge => [merge.taskId, merge.workerId])).toEqual([['T1', 'T1.a2']])
    lease.release()
    expect(gate.activeCount).toBe(0)
  })

  it('#34: a receipt signed under another budget policy is refused as STALE_POLICY_HASH with a re-measure instruction', async () => {
    const fx = await gateFixture()
    // The policy moved on after the receipts were signed: Sonnet's soft cap rose 120,000 -> 130,000.
    const moved = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'config', 'budget-policy.json'), 'utf8')) as Record<string, Record<string, unknown>>
    moved.sonnet = { ...moved.sonnet, softCap: 130_000, maxInitial: 56_848 }
    const policyPath = join(tempDir(), 'budget-policy.json')
    writeFileSync(policyPath, JSON.stringify(moved))
    const gate = new SpawnGate({ repoRoot: fx.root, policyPath })
    const refused = await gate.admit({ taskId: 'T1', waveNumber: 1 }).then(() => undefined, (error: unknown) => error)
    expect(codeOf(refused)).toBe('STALE_POLICY_HASH')
    expect((refused as Error).message).toMatch(/re-measure/)
    expect(gate.activeCount).toBe(0)
  })

  it('forbids model, effort and tool overrides (Haiku -> high is rejected)', async () => {
    const fx = await gateFixture()
    const gate = new SpawnGate({ repoRoot: fx.root })
    expect(await rejectionCode(gate.admit({ taskId: 'H1', waveNumber: 1, requestedEffort: 'high' }))).toBe('EFFORT_OVERRIDE_FORBIDDEN')
    expect(await rejectionCode(gate.admit({ taskId: 'H1', waveNumber: 1, requestedModel: 'claude-sonnet-5-5' }))).toBe('MODEL_OVERRIDE_FORBIDDEN')
    expect(await rejectionCode(gate.admit({ taskId: 'T1', waveNumber: 1, requestedModel: 'claude-opus-5-5' }))).toBe('MODEL_OVERRIDE_FORBIDDEN')
    expect(await rejectionCode(gate.admit({ taskId: 'T1', waveNumber: 1, requestedEffort: 'max' }))).toBe('EFFORT_OVERRIDE_FORBIDDEN')
    expect(await rejectionCode(gate.admit({ taskId: 'H1', waveNumber: 1, requestedTools: ['Read', 'Write'] }))).toBe('TOOL_OVERRIDE_FORBIDDEN')
    expect(gate.activeCount).toBe(0)
  })

  it('rejects unmet depends_on, a wrong wave, unknown and completed tasks', async () => {
    const fx = await gateFixture()
    const gate = new SpawnGate({ repoRoot: fx.root })
    expect(await rejectionCode(gate.admit({ taskId: 'T5', waveNumber: 1 }))).toBe('WRONG_WAVE')
    expect(await rejectionCode(gate.admit({ taskId: 'T1', waveNumber: 2 }))).toBe('WRONG_WAVE')
    expect(await rejectionCode(gate.admit({ taskId: 'NOPE', waveNumber: 1 }))).toBe('UNKNOWN_TASK')

    await updateBoard(fx.root, draft => {
      draft.wave_number = 2
      draft.waves[0] = { ...(draft.waves[0] as BoardWave), phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: fx.stagingHead }
      draft.waves[1]!.phase = 'CODING'
      draft.tasks.T1!.status = 'FAILED'
    })
    expect(await rejectionCode(gate.admit({ taskId: 'T5', waveNumber: 2 }))).toBe('UNMET_DEPENDENCY')
    await updateBoard(fx.root, draft => void (draft.tasks.T1!.status = 'DONE'))
    expect(await rejectionCode(gate.admit({ taskId: 'T1', waveNumber: 2 }))).toBe('TASK_ALREADY_COMPLETED')
    const lease = await gate.admit({ taskId: 'T5', waveNumber: 2 })
    expect(lease.workerId).toBe('w2-T5')
  })

  it('holds a Promise.all burst to 3 slots, refuses duplicates synchronously, and frees a slot on (idempotent) release', async () => {
    const fx = await gateFixture()
    const gate = new SpawnGate({ repoRoot: fx.root })
    const burst = ['T1', 'T2', 'T3', 'T4'].map(taskId => gate.admit({ taskId, waveNumber: 1 }))
    // Reservation is synchronous: the slots are taken before any validation awaits.
    expect(gate.activeCount).toBe(3)
    const duplicate = rejectionCode(gate.admit({ taskId: 'T1', waveNumber: 1 }))
    const settled = await Promise.allSettled(burst)
    expect(settled.map(item => item.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected'])
    expect(codeOf((settled[3] as PromiseRejectedResult).reason)).toBe('MAX_CONCURRENCY_EXCEEDED')
    expect(await duplicate).toBe('DUPLICATE_ACTIVE_TASK')
    expect(gate.activeTaskIds()).toEqual(['T1', 'T2', 'T3'])

    const leases = settled.slice(0, 3).map(item => (item as PromiseFulfilledResult<SpawnLease>).value)
    const first = leases[0] as SpawnLease
    first.release()
    first.release()
    expect(first.released).toBe(true)
    expect(gate.activeCount).toBe(2)
    const fourth = await gate.admit({ taskId: 'T4', waveNumber: 1 })
    expect(gate.activeTaskIds()).toEqual(['T2', 'T3', 'T4'])
    // A stale double release of the first lease cannot free anyone else's slot.
    first.release()
    expect(gate.activeCount).toBe(3)
    expect(await rejectionCode(gate.admit({ taskId: 'T1', waveNumber: 1 }))).toBe('MAX_CONCURRENCY_EXCEEDED')
    for (const lease of [...leases.slice(1), fourth]) lease.release()
    expect(gate.activeCount).toBe(0)
  })

  it('#48: the adaptive slot window, not a constant 3, caps a burst; a lease carries its slot abort signal', async () => {
    const fx = await gateFixture()
    // max_slots 4: the window starts at 3, a failure halves it to 1.
    const gate = new SpawnGate({ repoRoot: fx.root, maxConcurrentWorkers: 4 })
    gate.slots.record('failed')
    const narrow = await Promise.allSettled(['T1', 'T2'].map(taskId => gate.admit({ taskId, waveNumber: 1 })))
    expect(narrow.map(item => item.status)).toEqual(['fulfilled', 'rejected'])
    expect(codeOf((narrow[1] as PromiseRejectedResult).reason)).toBe('MAX_CONCURRENCY_EXCEEDED')
    const only = (narrow[0] as PromiseFulfilledResult<SpawnLease>).value
    gate.slots.abort('T1', 'stop')
    expect(only.signal.aborted).toBe(true)
    only.release()
    expect(gate.slots.activeCount).toBe(0)

    // Three clean merges grow it 1 -> 4 (past the old constant 3): four of five start.
    for (let i = 0; i < 3; i++) gate.slots.record('merged')
    const wide = await Promise.allSettled(['T1', 'T2', 'T3', 'T4', 'H1'].map(taskId => gate.admit({ taskId, waveNumber: 1 })))
    expect(wide.map(item => item.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'rejected'])
    expect(gate.activeTaskIds()).toEqual(['T1', 'T2', 'T3', 'T4'])
    const leases = wide.slice(0, 4).map(item => (item as PromiseFulfilledResult<SpawnLease>).value)
    expect(leases.map(lease => lease.signal.aborted)).toEqual([false, false, false, false])
    for (const lease of leases) lease.release()
    expect(gate.slots.activeCount).toBe(0)

    // A shared window carries its own max_slots: passing a second max as well is refused.
    const shared = new SlotWindow({ maxSlots: 5 })
    expect(new SpawnGate({ repoRoot: fx.root, slots: shared }).maxConcurrentWorkers).toBe(5)
    let both: unknown
    try {
      new SpawnGate({ repoRoot: fx.root, slots: shared, maxConcurrentWorkers: 4 })
    } catch (error) {
      both = error
    }
    expect(codeOf(both)).toBe('USAGE')
  })
})

// ---------------------------------------------------------------------------------------------
// scout-runner and the CLI

type Captured = { prompt?: string; options?: Record<string, unknown> }

/** A stand-in for the SDK's query(): yields scripted messages, honoring the abort controller. */
function mockQuery(script: (options: Record<string, unknown>) => AsyncGenerator<unknown>, captured: Captured): SdkQueryFn {
  const fn = (params: { prompt: unknown; options?: Record<string, unknown> }) => {
    captured.prompt = String(params.prompt)
    captured.options = params.options ?? {}
    return script(captured.options)
  }
  return fn as unknown as SdkQueryFn
}

const messageStart = (id: string, input: number, cacheRead: number, cacheCreation: number) => ({
  type: 'stream_event',
  parent_tool_use_id: null,
  event: { type: 'message_start', message: { id, usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreation, output_tokens: 1 } } },
})

describe('scout-runner and supervisor-cli', () => {
  it('builds a worker env free of the parent Claude session but keeping the login paths', () => {
    const env = buildSanitizedWorkerEnv({
      HOME: '/home/u',
      USER: 'u',
      LOGNAME: 'u',
      PATH: '/usr/bin',
      TMPDIR: '/tmp',
      XDG_CONFIG_HOME: '/home/u/.config',
      SSH_AUTH_SOCK: '/tmp/ssh',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      ANTHROPIC_API_KEY: 'sk-test',
      CLAUDECODE: '1',
      CLAUDE_EFFORT: 'high',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SSE_PORT: '1234',
      CLAUDE_PLUGIN_ROOT: '/plugins/x',
      CLAUDE_SKILL_DIR: '/skills/y',
      RANDOM_PARENT_VAR: 'leak',
    })
    expect(Object.keys(env).sort()).toEqual(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_NON_ESSENTIAL_MODEL_CALLS', 'HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SSH_AUTH_SOCK', 'TMPDIR', 'USER', 'XDG_CONFIG_HOME'])
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1')
    expect(env.DISABLE_NON_ESSENTIAL_MODEL_CALLS).toBe('1')
    expect(buildSanitizedWorkerEnv({ HOME: '/h' })).toEqual({ HOME: '/h', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1' })
    const runner = buildRunnerEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_EFFORT: 'high', CLAUDE_CODE_X: 'y' })
    expect(runner).toEqual({ PATH: '/bin', CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', GIT_TERMINAL_PROMPT: '0' })
  })

  it('returns a validated <=900-token report, reconciles every model in modelUsage, and blocks writes and .swarm/ reads', async () => {
    const repo = srcRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    const saved = { effort: process.env.CLAUDE_EFFORT, cc: process.env.CLAUDECODE }
    process.env.CLAUDE_EFFORT = 'high'
    process.env.CLAUDECODE = '1'
    const decisions: Record<string, unknown> = {}
    const captured: Captured = {}
    const long = 'x'.repeat(150)
    const sdkQueryFn = mockQuery(async function* (options) {
      // No canUseTool: allowedTools would shadow it. PreToolUse is the one gate and sees every call.
      decisions.canUseTool = options.canUseTool
      const hooks = options.hooks as { PreToolUse: { hooks: ((input: unknown, id: undefined, o: { signal: AbortSignal }) => Promise<Record<string, unknown>>)[] }[] }
      const signal = new AbortController().signal
      const gate = async (tool_name: string, tool_input: Record<string, unknown>) => {
        const out = await hooks.PreToolUse[0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name, tool_input }, undefined, { signal })
        return (out.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision ?? 'allow'
      }
      decisions.write = await gate('Write', { file_path: join(repo.root, 'src/a.ts'), content: 'x' })
      decisions.key = await gate('Read', { file_path: join(repo.root, '.swarm', 'receipt.key') })
      decisions.gitConfig = await gate('Read', { file_path: join(repo.root, '.git', 'config') })
      decisions.outside = await gate('Read', { file_path: '/etc/passwd' })
      decisions.climb = await gate('Glob', { pattern: '../**/*.ts' })
      decisions.ok = await gate('Read', { file_path: join(repo.root, 'src', 'a.ts') })
      decisions.hook = await hooks.PreToolUse[0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'key', path: join(repo.root, '.swarm') } }, undefined, { signal })
      yield messageStart('msg_1', 1_200, 3_000, 500)
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', usage: { input_tokens: 1_200, cache_read_input_tokens: 3_000, cache_creation_input_tokens: 500, output_tokens: 90 } } }
      yield messageStart('msg_2', 300, 4_500, 200)
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 2,
        result: `Here you go:\n\`\`\`json\n${JSON.stringify({
          answer: 'CSV export belongs next to the JSON exporter in src/a.ts; reuse its row iterator.',
          relevant_files: ['./src/a.ts', 'src/b.ts:1-1', '../etc/passwd', '.swarm/board.json', 'src/a.ts'],
          existing_patterns: ['exporters return string', long, `${long}2`, `${long}3`, `${long}4`, `${long}5`],
          unknowns: ['delimiter for EU locales', `${long}u1`, `${long}u2`],
          extra_field: 'dropped',
        })}\n\`\`\``,
        modelUsage: {
          'claude-haiku-5-5': { inputTokens: 1_500, outputTokens: 180, cacheReadInputTokens: 7_500, cacheCreationInputTokens: 700, costUSD: 0.01 },
          'claude-sonnet-5-5': { inputTokens: 400, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.002 },
        },
      }
    }, captured)
    let result
    try {
      result = await runScout({ repoRoot: repo.root, question: 'Where should CSV export live?', hints: ['src', ' '], scoutRunId: 'scout-1', sdkQueryFn })
    } finally {
      if (saved.effort === undefined) delete process.env.CLAUDE_EFFORT
      else process.env.CLAUDE_EFFORT = saved.effort
      if (saved.cc === undefined) delete process.env.CLAUDECODE
      else process.env.CLAUDECODE = saved.cc
    }

    expect(captured.options).toMatchObject({
      model: 'claude-haiku-5-5',
      effort: 'low',
      maxTurns: 8,
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      includePartialMessages: true,
      cwd: repo.root,
      allowedTools: ['Read', 'Grep', 'Glob', 'mcp__cswarm-scout__git_info'],
      disallowedTools: ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'Agent', 'Task', 'WebFetch', 'WebSearch'],
    })
    expect(captured.options?.abortController).toBeInstanceOf(AbortController)
    const env = captured.options?.env as Record<string, string>
    expect(env.CLAUDE_EFFORT).toBeUndefined()
    expect(env.CLAUDECODE).toBeUndefined()
    expect(Object.keys(env).filter(key => key.startsWith('CLAUDE_CODE_') && key !== 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')).toEqual([])
    expect(captured.prompt).toContain('Where should CSV export live?')
    expect(decisions).toMatchObject({ write: 'deny', key: 'deny', gitConfig: 'deny', outside: 'deny', climb: 'deny', ok: 'allow' })
    expect(decisions.canUseTool).toBeUndefined()
    expect(decisions.hook).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })

    if (!result.ok) throw new Error(`scout failed: ${result.message}`)
    expect(validateScoutReport(result.report).ok).toBe(true)
    const r = result.report
    expect(r.relevant_files).toEqual(['src/a.ts', 'src/b.ts:1-1'])
    expect([r.answer, ...r.relevant_files, ...r.existing_patterns, ...r.unknowns].join('').length).toBeLessThanOrEqual(3_600)
    expect(r.unknowns[0]).toBe('delimiter for EU locales')
    expect(result.ledgerEntry).toMatchObject({
      agent_run_id: 'scout-1',
      role: 'scout',
      tier: 'scout',
      primary_model: 'claude-haiku-5-5',
      turns_completed: 2,
      fresh_input_tokens: 1_900,
      cache_read_input_tokens: 7_500,
      cache_creation_input_tokens: 700,
      output_tokens: 230,
      total_tokens: 10_330,
      auxiliary_by_model: { 'claude-sonnet-5-5': { fresh_input_tokens: 400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 } },
      peak_step_context_tokens: 5_000,
      cap_status: 'OK',
      accounting_source: 'RECONCILED_MODEL_USAGE',
      lifecycle_status: 'DONE',
    })
    expect(validateAgentTokenLedgerEntry(result.ledgerEntry).ok).toBe(true)
    expect(result.ledgerRecorded).toBe(true)
    expect(readBoard(repo.root).agent_ledger).toEqual([result.ledgerEntry])
  })

  it('aborts the moment a streamed step reaches 41,500 context tokens and records PARTIAL_ON_ABORT', async () => {
    const repo = srcRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    const captured: Captured = {}
    let yieldedAfterCap = false
    const sdkQueryFn = mockQuery(async function* (options) {
      const controller = options.abortController as AbortController
      yield messageStart('msg_1', 2_000, 6_000, 1_000)
      yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', usage: { output_tokens: 120 } } }
      yield messageStart('msg_2', 1_500, 40_000, 0)
      yieldedAfterCap = !controller.signal.aborted
      yield { type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: '{}', modelUsage: {} }
    }, captured)
    const result = await runScout({ repoRoot: repo.root, question: 'What does src/a.ts export?', scoutRunId: 'scout-capped', sdkQueryFn })
    expect((captured.options?.abortController as AbortController).signal.aborted).toBe(true)
    expect(yieldedAfterCap).toBe(false)
    expect(result).toMatchObject({ ok: false, code: 'SCOUT_HARD_CAPPED' })
    expect(result.ledgerEntry).toMatchObject({
      accounting_source: 'PARTIAL_ON_ABORT',
      lifecycle_status: 'HARD_CAPPED',
      cap_status: 'HARD_CAPPED',
      peak_step_context_tokens: 41_500,
      hard_cap: 40_000,
      fresh_input_tokens: 3_500,
      cache_read_input_tokens: 46_000,
      cache_creation_input_tokens: 1_000,
      output_tokens: 121,
      total_tokens: 50_621,
      turns_completed: 2,
    })
    expect(validateAgentTokenLedgerEntry(result.ledgerEntry).ok).toBe(true)
    expect(readBoard(repo.root).agent_ledger.map(entry => entry.agent_run_id)).toEqual(['scout-capped'])
  })

  it('caps a ninth turn as well (v0.1.16: 8 scout turns)', async () => {
    const repo = srcRepo()
    const sdkQueryFn = mockQuery(async function* () {
      for (let turn = 1; turn <= 9; turn++) yield messageStart(`m${turn}`, 100, 1_000, 0)
    }, {})
    const result = await runScout({ repoRoot: repo.root, question: 'List exporters', sdkQueryFn })
    expect(result).toMatchObject({ ok: false, code: 'SCOUT_HARD_CAPPED', ledgerRecorded: false, ledgerEntry: { turns_completed: 8, lifecycle_status: 'HARD_CAPPED', cap_status: 'OK' } })
  })

  it('checkScoutToolUse refuses symlinks that lead out of the repository', () => {
    const repo = srcRepo()
    symlinkSync('/etc', join(repo.root, 'escape'))
    expect(checkScoutToolUse(repo.root, 'Read', { file_path: join(repo.root, 'escape', 'passwd') })).toMatchObject({ allow: false })
    expect(checkScoutToolUse(repo.root, 'Grep', { pattern: 'x', path: 'src' })).toEqual({ allow: true })
    expect(checkScoutToolUse(repo.root, 'Bash', { command: 'cat .swarm/receipt.key' })).toMatchObject({ allow: false })
  })

  it('checkScoutToolUse keeps .swarm/ and .git/ out of reach of Grep and Glob, even without .swarm/.gitignore', () => {
    const repo = srcRepo()
    // A repo-root Grep without a glob is rewritten to exclude both directories.
    expect(checkScoutToolUse(repo.root, 'Grep', { pattern: 'x' })).toEqual({ allow: true, updatedInput: { pattern: 'x', glob: ROOT_GREP_EXCLUDE_GLOB } })
    expect(checkScoutToolUse(repo.root, 'Grep', { pattern: 'x', path: '.' })).toEqual({ allow: true, updatedInput: { pattern: 'x', path: '.', glob: ROOT_GREP_EXCLUDE_GLOB } })
    expect(checkScoutToolUse(repo.root, 'Grep', { pattern: 'x', path: repo.root })).toMatchObject({ allow: true, updatedInput: { glob: ROOT_GREP_EXCLUDE_GLOB } })
    // A root Grep with an unanchored glob could match .swarm/board.json or .swarm/receipt.key.
    for (const glob of ['*.json', '**/*.key', '*']) {
      expect(checkScoutToolUse(repo.root, 'Grep', { pattern: 'x', glob })).toMatchObject({ allow: false })
    }
    expect(checkScoutToolUse(repo.root, 'Grep', { pattern: 'x', glob: 'src/**/*.ts' })).toEqual({ allow: true })
    expect(checkScoutToolUse(repo.root, 'Grep', { pattern: 'x', path: 'src', glob: '*.ts' })).toEqual({ allow: true })
    // Paths and globs naming a reserved directory, however spelled.
    for (const input of [
      { pattern: 'x', path: '.swarm' },
      { pattern: 'x', path: '.git' },
      { pattern: 'x', path: 'src/../.swarm' },
      { pattern: 'x', glob: '.swarm/**' },
      { pattern: 'x', glob: '{.swarm,src}/**' },
      { pattern: 'x', glob: '.SWARM/*' },
      { pattern: 'x', glob: '.git/**' },
      { pattern: 'x', glob: '.*/**' },
      { pattern: 'x', glob: '.s*/**' },
    ]) {
      expect(checkScoutToolUse(repo.root, 'Grep', input)).toMatchObject({ allow: false })
    }
    for (const input of [{ pattern: '.swarm/**' }, { pattern: '{.git,src}/**' }, { pattern: '.*/*' }, { pattern: '**/*', path: '.swarm' }, { pattern: '.git*' }]) {
      expect(checkScoutToolUse(repo.root, 'Glob', input)).toMatchObject({ allow: false })
    }
    // .gitignore and .github/ are ordinary repository files.
    expect(checkScoutToolUse(repo.root, 'Glob', { pattern: '.github/**/*.yml' })).toEqual({ allow: true })
    expect(checkScoutToolUse(repo.root, 'Read', { file_path: '.gitignore' })).toMatchObject({ allow: true })
  })

  // v0.1.18: 680 ms solo, it neared the 5 s default under the parallel suite; 30 s explicit.
  it('supervisor-cli validate-mission passes a valid mission and fails closed with exact errors', { timeout: 30_000 }, () => {
    const repo = srcRepo()
    const run = (args: string[], input?: string) => {
      const out = spawnSync(process.execPath, [CLI, ...args], { cwd: repo.root, env: offlineEnv(), encoding: 'utf8', input })
      return { code: out.status, json: JSON.parse(out.stdout) as Record<string, unknown>, stderr: out.stderr }
    }
    // Greenfield nesting: src/csv/ does not exist yet, but its nearest existing ancestor src/ is a real directory.
    writeFileSync(join(repo.root, 'mission.json'), JSON.stringify(mission({ scope: ['src', 'src/csv/deep/new-exporter.ts', 'README.md'] })))
    const greenfield = run(['validate-mission', '--repo', repo.root, '--mission', 'mission.json'])
    expect([greenfield.code, greenfield.json.ok, greenfield.json.errors]).toEqual([0, true, undefined])

    // The nearest existing ancestor is a regular file, or a symlink that leads out of the repository.
    const outside = tempDir()
    symlinkSync(outside, join(repo.root, 'linked'))
    writeFileSync(join(repo.root, 'mission.json'), JSON.stringify(mission({ scope: ['src', 'README.md/new.ts', 'linked/new/file.ts'] })))
    const badAncestors = run(['validate-mission', '--repo', repo.root, '--mission', 'mission.json'])
    expect(badAncestors.code).toBe(1)
    expect(badAncestors.json.errors).toEqual([
      '$.scope[1]: "README.md/new.ts" does not exist and its nearest existing ancestor "README.md" is not a directory',
      '$.scope[2]: "linked/new/file.ts" resolves outside the repository',
    ])
    rmSync(join(repo.root, 'linked'))

    const good = mission({ scope: ['src', 'src/csv.ts', 'README.md'] })
    writeFileSync(join(repo.root, 'mission.json'), JSON.stringify(good))
    const ok = run(['validate-mission', '--repo', repo.root, '--mission', 'mission.json'])
    expect(ok.code).toBe(0)
    expect(ok.json).toEqual({
      ok: true,
      mission_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      anchor_hash: good.outcome_anchor.anchor_hash,
      base_branch: 'main',
      base_commit: repo.git('rev-parse', 'HEAD'),
      mission: good,
    })
    const viaStdin = run(['validate-mission', '--repo', repo.root, '--mission', '-'], JSON.stringify(good))
    expect(viaStdin.json).toEqual(ok.json)

    const bad = mission({ scope: ['../outside', './src', '.swarm/board.json'] })
    bad.outcome_anchor = { ...bad.outcome_anchor, final_outcome_summary: 'Users can export some reports as CSV files' }
    const failed = run(['validate-mission', '--repo', repo.root, '--mission', '-'], JSON.stringify(bad))
    expect(failed.code).toBe(1)
    expect(failed.json.ok).toBe(false)
    expect(failed.json.errors).toEqual([
      '$.scope[0]: path contains a parent traversal (..)',
      '$.scope[1]: not canonical, expected "src"',
      `$.outcome_anchor.anchor_hash: ${bad.outcome_anchor.anchor_hash} != sha256(canonical anchor) ${sha256Hex(anchorHashPreimage(bad.outcome_anchor))}`,
      '$.scope[2]: ".swarm/board.json" is inside .swarm/',
    ])
    expect(failed.json.anchor_hash).toBeUndefined()

    const usage = run(['validate-mission', '--repo', repo.root])
    expect(usage.code).toBe(2)
    expect(usage.stderr).toContain('usage: supervisor-cli')
    // The scout subcommand refuses bad flags before any SDK is loaded.
    const scoutUsage = run(['scout', '--repo', repo.root])
    expect([scoutUsage.code, (scoutUsage.json.error as { code: string }).code]).toEqual([2, 'USAGE'])
  })
})
