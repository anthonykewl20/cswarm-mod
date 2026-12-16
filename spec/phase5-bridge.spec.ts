// Phase 5: the supervisor side of the Mod bridge. Terminal BLOCKED events, pre-spawn ACTIVE ledger
// rows closed by abort, the proposal / approval gate, the CLI JSON modes, and the fallback framing
// fit. Scripted agents only: no model, no network.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import type { AgentTokenLedgerEntry, BoardState, SwarmEvent } from '../shared/schemas'
import { classifyApprovalReply } from '../shared/ui-state'
import { readBoard, updateBoard } from '../supervisor/board-store'
import { proposeMission } from '../supervisor/mod-bridge'
import { requestAbort } from '../supervisor/swarm-engine'
import { TIER_SYSTEM_PROMPTS, TIER_TOOLS, WORKER_HEADER_MAX_CHARS } from '../supervisor/tier-prompts'
import type { AgentTransportRequest } from '../supervisor/transport'
import { CLI, MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, forgeBoard, missionOf, ofType, planVia, policy, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, runCli, textOfBytes } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const oneTask = () => (req: AgentTransportRequest) => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })])
const mission = () => missionOf(anchorOf(['OC-1'], []))

/** A pid no process holds any more. */
function deadPid(): number {
  const ran = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' })
  return Number(ran.stdout.trim())
}

function expectOneTerminalBlocked(events: readonly SwarmEvent[], board: BoardState) {
  const blocked = ofType(events, 'BLOCKED')
  expect(blocked).toHaveLength(1)
  expect(ofType(events, 'DONE')).toHaveLength(0)
  const event = blocked[0] as (typeof blocked)[number]
  // The code is the reason's own leading code; the status is the board's final one.
  expect(event.code).toBe(event.reason.split(':')[0])
  expect(event.board_status).toBe(board.status)
  return event
}

describe('0.1 every non-abort terminal failure emits exactly one BLOCKED', () => {
  it('a failing worker verify_cmd: BLOCKED carries VERIFY_FAILED, the task, its log, the partial diff and FAILED', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({ orchestrator: oneTask(), worker: req => doneWorker(req, 'broken') })
    const { result, events, board } = await runMission(repo, mission(), transport)
    expect(result.status).toBe('FAILED')
    const event = expectOneTerminalBlocked(events, board)
    expect(event).toMatchObject({ code: 'VERIFY_FAILED', task_id: 'T1', board_status: 'FAILED', partial_diff_path: '.swarm/logs/T1.partial.diff' })
    expect(event.log_path).toMatch(/^\.swarm\//)
    expect(existsSync(join(repo.root, event.log_path as string))).toBe(true)
    expect(readFileSync(join(repo.root, '.swarm/logs/T1.partial.diff'), 'utf8')).toContain('broken T1')
  })

  it('a worker that reports FAILED: one BLOCKED with its code, task and result log', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const failed = { status: 'FAILED', files_changed: [], verify: { cmd: '', exit_code: null, passed: false, summary: '' }, notes: 'cannot find the exporter' }
    const transport = new ScriptedTransport({ orchestrator: oneTask(), worker: () => ({ packet: failed }) })
    const { events, board } = await runMission(repo, mission(), transport)
    const event = expectOneTerminalBlocked(events, board)
    expect(event.task_id).toBe('T1')
    expect(event.log_path).toMatch(/^\.swarm\/results\/.+\.json$/)
  })

  it('a worker whose output is not JSON: one BLOCKED with its code and task', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({ orchestrator: oneTask(), worker: () => ({ finalText: 'I made the change, all good!' }) })
    const { events, board } = await runMission(repo, mission(), transport)
    const event = expectOneTerminalBlocked(events, board)
    expect(event.task_id).toBe('T1')
    expect(['FAILED', 'BLOCKED']).toContain(board.status)
  })
})

describe('0.2 pre-spawn ACTIVE ledger rows', () => {
  it('each agent has an ACTIVE 0-token LIVE_STREAM_ESTIMATE row before it runs; an orphan abort closes it PARTIAL_ON_ABORT', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    let midRun: BoardState | undefined
    let status: Awaited<ReturnType<typeof runCli>> | undefined
    let aborted: Awaited<ReturnType<typeof requestAbort>> | undefined
    let afterAbort: BoardState | undefined
    const transport = new ScriptedTransport({
      orchestrator: oneTask(),
      worker: async () => {
        midRun = readBoard(repo.root)
        // The supervisor is SIGKILLed here: its pid is gone and the board still says RUNNING.
        await updateBoard(repo.root, draft => {
          draft.supervisor_pid = deadPid()
        })
        status = await runCli(CLI, ['status', '--repo', repo.root, '--json'], repo.root)
        aborted = await requestAbort(repo.root, { now: new Date('2026-12-09T12:00:00Z') })
        afterAbort = readBoard(repo.root)
        return { outcome: 'ABORTED' }
      },
    })
    await runMission(repo, mission(), transport)

    const row = (midRun as BoardState).agent_ledger.find(entry => entry.agent_run_id === 'w1-T1') as AgentTokenLedgerEntry
    expect(row).toMatchObject({ lifecycle_status: 'ACTIVE', accounting_source: 'LIVE_STREAM_ESTIMATE', total_tokens: 0, fresh_input_tokens: 0, output_tokens: 0 })
    expect(row.hard_cap).toBe(policy.sonnet.hardCap)

    expect(status?.json).toMatchObject({ hasBoard: true, isOrphaned: true, supervisorAlive: false })
    expect(String(status?.json.formattedLedger)).toContain('w1-T1')

    expect(aborted).toMatchObject({ status: 'ABORTED', signalled: false })
    expect(aborted?.finalized_ledger_entries).toEqual(['w1-T1'])
    const after = afterAbort as BoardState
    expect(after.agent_ledger.filter(entry => entry.lifecycle_status === 'ACTIVE')).toEqual([])
    expect(after.agent_ledger.find(entry => entry.agent_run_id === 'w1-T1')).toMatchObject({ lifecycle_status: 'ABORTED', accounting_source: 'PARTIAL_ON_ABORT' })
    // Finished rows keep their reconciled counts.
    expect(after.agent_ledger.find(entry => entry.agent_run_id === 'orch-w1')).toMatchObject({ accounting_source: 'RECONCILED_MODEL_USAGE' })
    expect(readBoard(repo.root).status).toBe('ABORTED')
  })
})

describe('0.3 the worker mission header fits the fallback framing', () => {
  for (const tier of ['haiku', 'sonnet'] as const) {
    it(`${tier}: static prompt + tool schemas + worst-case header fit basePromptFallbackTokens`, () => {
      const system = Math.ceil(Buffer.byteLength(TIER_SYSTEM_PROMPTS[tier], 'utf8') / 2)
      const tools = Math.ceil(Buffer.byteLength(canonicalJson(TIER_TOOLS[tier]), 'utf8') / 2)
      expect(WORKER_HEADER_MAX_CHARS).toBeGreaterThanOrEqual(1_600)
      expect(system + tools + WORKER_HEADER_MAX_CHARS).toBeLessThanOrEqual(policy[tier].basePromptFallbackTokens)
    })
  }
})

describe('0.3 a wave re-plan that rolls over keeps its MUST_SPLIT breakdown', () => {
  it('orch-w2 checkpoints at its soft cap; the checkpoint and the continuation carry over_by, largest first', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/big.ts': textOfBytes(2_000), 'src/a.ts': 'export const a = 0\n' })
    const cands = [
      cand('T1', { edit_targets: ['src/big.ts'], verify_cmd: 'test -s src/big.ts', produces_proofs: ['PR-1'] }),
      cand('T2', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts'], depends_on: ['T1'], satisfies_outcomes: ['OC-2'] }),
    ]
    let continuation = ''
    const transport = new ScriptedTransport({
      orchestrator: async (req, nth) => {
        if (nth === 1) return planVia(req, cands)
        if (nth === 2) return { outcome: 'SOFT_CAPPED', packet: { status: 'CHECKPOINT', decisions: ['T2 must split around src/big.ts'], next: 'split T2' } }
        continuation = req.prompt.userMessage
        return planVia(req, [
          cand('T2a', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts:1-500'], satisfies_outcomes: ['OC-2'] }),
          cand('T2b', { edit_targets: ['src/c.ts'], read_only_refs: ['src/big.ts:501-1000'], satisfies_outcomes: ['OC-2'] }),
        ])
      },
      worker: req => {
        if (req.taskId === 'T1') {
          writeText(join(req.cwd, 'src/big.ts'), textOfBytes(100_000))
          return { packet: { status: 'DONE', files_changed: ['src/big.ts'], verify: { cmd: 'test -s src/big.ts', exit_code: 0, passed: true, summary: 'ok' }, notes: 'grown' } }
        }
        return doneWorker(req)
      },
    })
    const { result, board } = await runMission(repo, missionOf(anchorOf(['OC-1', 'OC-2'], [])), transport)
    expect(result.status).toBe('DONE')
    const checkpoint = board.decisions.find(decision => decision.decision.startsWith('CHECKPOINT '))
    const summary = JSON.parse(checkpoint?.decision.slice('CHECKPOINT '.length) ?? '{}') as { must_split?: { from_wave: number; oversized: { task_id: string; over_by: number; max_initial_allowed: number }[] } }
    expect(summary.must_split?.from_wave).toBe(2)
    expect(summary.must_split?.oversized).toHaveLength(1)
    expect(summary.must_split?.oversized[0]).toMatchObject({ task_id: 'T2', max_initial_allowed: 46_848 })
    expect(summary.must_split?.oversized[0]?.over_by).toBeGreaterThan(0)
    expect(continuation).toContain('MUST_SPLIT')
    expect(continuation).toContain('T2')
    expect(board.waves[1]?.task_ids.sort()).toEqual(['T2a', 'T2b'])
  })
})

describe('0.4 proposal, approval gate and CLI JSON modes', () => {
  async function proposed(repo: TempRepo) {
    // v0.1.16 preflight: a staged plan lists files, not a directory.
    const ran = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify({ ...mission(), scope: ['src/report.ts', 'src/csv.ts'] })], repo.root)
    expect(ran.code, ran.stdout).toBe(0)
    expect(ran.json).toMatchObject({ ok: true, mission_id: MISSION_ID, base_branch: expect.any(String), proposal_path: '.swarm/proposed-mission.json' })
    return ran.json as { mission_hash: string; anchor_hash: string; base_commit: string }
  }

  it('validate-mission writes a 0600 proposal; check-approval passes on it and refuses another hash', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const facts = await proposed(repo)
    expect(facts.mission_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(facts.base_commit).toBe(repo.git('rev-parse', 'HEAD'))
    expect(statSync(join(repo.root, '.swarm/proposed-mission.json')).mode & 0o777).toBe(0o600)
    const ok = await runCli(CLI, ['check-approval', '--repo', repo.root, '--mission-hash', facts.mission_hash], repo.root)
    expect(ok.code).toBe(0)
    expect(ok.json).toMatchObject({ ok: true, mission_hash: facts.mission_hash })
    const other = await runCli(CLI, ['check-approval', '--repo', repo.root, '--mission-hash', 'f'.repeat(64)], repo.root)
    expect(other.code).toBe(1)
    expect(other.json).toMatchObject({ ok: false, code: 'MISSION_HASH_MISMATCH' })
  })

  it('an invalid mission returns errors and writes nothing', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const bad = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify({ ...mission(), open_questions: ['Which reports?'] })], repo.root)
    expect(bad.code).toBe(1)
    expect(bad.json).toMatchObject({ ok: false })
    expect(String((bad.json.errors as string[]).join(' '))).toContain('open question')
    expect(existsSync(join(repo.root, '.swarm/proposed-mission.json'))).toBe(false)
  })

  it('check-approval: BASE_COMMIT_DRIFT once HEAD moves', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const facts = await proposed(repo)
    repo.write('src/later.ts', 'export const later = 1\n')
    repo.commit('moved on')
    const drift = await runCli(CLI, ['check-approval', '--repo', repo.root, '--mission-hash', facts.mission_hash], repo.root)
    expect(drift.code).toBe(1)
    expect(drift.json).toMatchObject({ ok: false, code: 'BASE_COMMIT_DRIFT', details: { base_commit: facts.base_commit } })
  })

  it('check-approval: ALREADY_RUNNING while a live supervisor holds the board, ORPHANED_RUN once it is gone', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    await runMission(repo, mission(), new ScriptedTransport({ orchestrator: oneTask() }))
    const facts = proposeMission(repo.root, mission())
    expect(facts.ok).toBe(true)
    const hash = facts.mission_hash as string
    // #4: a DONE board never runs again through updateBoard, so the live run is forged.
    forgeBoard(repo.root, draft => {
      draft.status = 'RUNNING'
      draft.supervisor_pid = process.pid
    })
    const running = await runCli(CLI, ['check-approval', '--repo', repo.root, '--mission-hash', hash], repo.root)
    expect(running.json).toMatchObject({ ok: false, code: 'ALREADY_RUNNING' })
    await updateBoard(repo.root, draft => {
      draft.supervisor_pid = deadPid()
    })
    const orphan = await runCli(CLI, ['check-approval', '--repo', repo.root, '--mission-hash', hash], repo.root)
    expect(orphan.json).toMatchObject({ ok: false, code: 'ORPHANED_RUN' })
  })

  it('status --json answers with no board; the legacy status form is unchanged', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const status = await runCli(CLI, ['status', '--repo', repo.root, '--json'], repo.root)
    expect(status.code).toBe(0)
    expect(status.json).toMatchObject({ hasBoard: false, isOrphaned: false })
    const usage = await runCli(CLI, ['validate-mission', '--repo', repo.root], repo.root)
    expect(usage.code).toBe(2)
    expect(usage.stderr).toContain('check-approval --repo <path> --mission-hash <sha256>')
  })

  it('run --mission accepts the proposal file and refuses one whose hash was edited', { timeout: SLOW }, async () => {
    const repo = repoWith()
    await proposed(repo)
    const path = join(repo.root, '.swarm/proposed-mission.json')
    const file = JSON.parse(readFileSync(path, 'utf8')) as { mission: { goal: string } }
    file.mission.goal = 'Something nobody approved'
    const { writeFileSync } = await import('node:fs')
    writeFileSync(path, JSON.stringify(file))
    const run = await runCli(CLI, ['run', '--repo', repo.root, '--mission', path, '--offline-fallback'], repo.root)
    expect(run.code).toBe(1)
    expect(JSON.stringify(run.json)).toContain('MISSION_HASH_MISMATCH')
  })
})

describe('classifyApprovalReply edge cases', () => {
  it.each([
    ['yes', 'APPROVE'],
    ['  YES!  ', 'APPROVE'],
    ['y', 'APPROVE'],
    ['Approve.', 'APPROVE'],
    ['approved', 'APPROVE'],
    ['lgtm', 'APPROVE'],
    ['LGTM 👍', 'INVALIDATE_ON_EDIT'],
    ['ship it', 'APPROVE'],
    ['go ahead', 'APPROVE'],
    ['proceed', 'APPROVE'],
    ['looks good', 'APPROVE'],
    ['run it', 'APPROVE'],
    ['yes, thanks', 'APPROVE'],
    ['yes but skip the docs', 'INVALIDATE_ON_EDIT'],
    ['approve except INV-1', 'INVALIDATE_ON_EDIT'],
    ['also add tests', 'INVALIDATE_ON_EDIT'],
    ['change the scope to src/export', 'INVALIDATE_ON_EDIT'],
    ['add a header row', 'INVALIDATE_ON_EDIT'],
    ['remove PR-2', 'INVALIDATE_ON_EDIT'],
    ['use JSON instead', 'INVALIDATE_ON_EDIT'],
    ['wait', 'INVALIDATE_ON_EDIT'],
    ['hold', 'INVALIDATE_ON_EDIT'],
    ['no', 'INVALIDATE_ON_EDIT'],
    ['yes?', 'INVALIDATE_ON_EDIT'],
    ["don't", 'INVALIDATE_ON_EDIT'],
    ['yesterday', 'INVALIDATE_ON_EDIT'],
    ['proceeding is fine', 'INVALIDATE_ON_EDIT'],
    ['', 'INVALIDATE_ON_EDIT'],
    [`yes ${'please '.repeat(20)}`, 'INVALIDATE_ON_EDIT'],
  ])('%j -> %s', (text, verdict) => {
    expect(classifyApprovalReply(text)).toBe(verdict)
  })
})
