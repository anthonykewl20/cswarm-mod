// Phase 6: terminal-board archival and reset, MUST_SPLIT ordering, zero-token telemetry, the $0
// calibrator, the failure-to-eval promoter and the committed skill-creator eval suites.
// Temp repos and scripted agents only: no model, no `claude -p`, no network.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import {
  telemetryArtifactDir,
  telemetryRecordId,
  validateBudgetPolicy,
  validateEvalSuite,
  validateTelemetryOutcome,
} from '../shared/schemas'
import type { AgentTokenLedgerEntry, BudgetPolicy, EvalSuite, SwarmEvent, TelemetryOutcome } from '../shared/schemas'
import { analyzeTelemetry, nearestRank, unifiedLineDiff } from '../supervisor/analyze-telemetry'
import type { AnalyzeReport, PolicyPatchOp } from '../supervisor/analyze-telemetry'
import { archiveTerminalBoard, boardExists, readBoard, updateBoard } from '../supervisor/board-store'
import { measureTask } from '../supervisor/measure-task'
import { modStatus } from '../supervisor/mod-bridge'
import { routeFailure, scrubText } from '../supervisor/promote-failure-to-eval'
import { CswarmError, POLICY_PATH, loadPolicy } from '../supervisor/support'
import { readTelemetryOutcomes } from '../supervisor/telemetry'
import type { AgentTransportRequest } from '../supervisor/transport'
import { stagingWorktreePath } from '../supervisor/worktree-manager'
import { CLI, MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, engineFor, forgeBoard, missionOf, ofType, planVia, repoWith, reviewPacket, runMission, writeText } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, runCli, tempDir, textOfBytes } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const SCRIPTS = join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'scripts')
const ANALYZE = join(SCRIPTS, 'analyze-telemetry.mjs')
const PROMOTE = join(SCRIPTS, 'promote-failure-to-eval.mjs')
const { policy, policyHash } = loadPolicy()

const oneTask = (edit = 'src/a.ts') => (req: AgentTransportRequest) => planVia(req, [cand('T1', { edit_targets: [edit], produces_proofs: ['PR-1'] })])
const mission = (id = MISSION_ID) => missionOf(anchorOf(['OC-1'], []), { mission_id: id })

/** A pid no process holds any more. */
function deadPid(): number {
  return Number(spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim())
}

function fileModes(root: string): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else {
        const st = statSync(path)
        out.set(path, `${st.size}:${st.mtimeMs}`)
      }
    }
  }
  walk(root)
  return out
}

const mode = (path: string): number => statSync(path).mode & 0o777

function outcomes(repo: TempRepo): TelemetryOutcome[] {
  return readTelemetryOutcomes(join(repo.root, '.swarm', 'telemetry', 'outcomes.jsonl')).rows
}

// ---------------------------------------------------------------------------------------------
// Step 0: archival, reset, status fallback, MUST_SPLIT order

describe('terminal board auto-archival between consecutive missions', () => {
  it('mission 2 starts over a DONE board (no BOARD_EXISTS); the archive keeps mission 1, telemetry keeps both', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const first = await runMission(repo, mission(), new ScriptedTransport({ orchestrator: oneTask('src/a.ts') }))
    expect(first.result.status).toBe('DONE')
    const key = readFileSync(join(repo.root, '.swarm', 'receipt.key'), 'utf8')

    const events: SwarmEvent[] = []
    const second = await engineFor(repo, new ScriptedTransport({ orchestrator: oneTask('src/b.ts') }), events).runMission(mission('csv-export-two'))
    expect(second.reason).toBeUndefined()
    expect(second.status).toBe('DONE')
    expect(ofType(events, 'BLOCKED')).toHaveLength(0)
    expect(readBoard(repo.root).mission.mission_id).toBe('csv-export-two')

    // v0.1.17 audit: .swarm/history/<ts>-<mission>-<run_id>/
    const archives = readdirSync(join(repo.root, '.swarm', 'history'))
    expect(archives).toHaveLength(1)
    expect(archives[0]).toMatch(new RegExp(`^\\d{8}T\\d{6}Z-${MISSION_ID}-r\\d{8}T\\d{6}Z-[0-9a-f]{6}$`))
    const archived = join(repo.root, '.swarm', 'history', archives[0] as string)
    expect(mode(archived)).toBe(0o700)
    expect(JSON.parse(readFileSync(join(archived, 'board.json'), 'utf8'))).toMatchObject({ status: 'DONE', mission: { mission_id: MISSION_ID } })
    for (const file of ['task-packets.json', 'execution-plan.md']) expect(existsSync(join(archived, file))).toBe(true)
    // Both missions' branches stay in git; v0.1.16: mission 2's DONE released the _staging worktree.
    expect(repo.git('rev-parse', '--verify', `refs/heads/swarm/${MISSION_ID}`)).toMatch(/^[0-9a-f]{40}$/)
    expect(repo.git('rev-parse', '--verify', 'refs/heads/swarm/csv-export-two')).toMatch(/^[0-9a-f]{40}$/)
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(false)
    // Untouched: the receipt key and the telemetry of both missions.
    expect(readFileSync(join(repo.root, '.swarm', 'receipt.key'), 'utf8')).toBe(key)
    const missions = new Set(outcomes(repo).map(row => row.mission_id))
    expect([...missions].sort()).toEqual(['csv-export', 'csv-export-two'])
  })

  it('validate-mission archives a finished board, and check-approval no longer says BOARD_EXISTS', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    await runMission(repo, mission(), new ScriptedTransport({ orchestrator: oneTask() }))
    const ran = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify({ ...mission('csv-export-two'), scope: ['src/a.ts'] })], repo.root)
    expect(ran.code).toBe(0)
    expect(ran.json).toMatchObject({ ok: true, mission_id: 'csv-export-two', archived_board: expect.stringMatching(/^\.swarm\/history\/\d{8}T\d{6}Z-csv-export-r\d{8}T\d{6}Z-[0-9a-f]{6}$/) })
    expect(boardExists(repo.root)).toBe(false)
    // The new proposal is the new mission's: it stays in .swarm/, it was not archived.
    expect(JSON.parse(readFileSync(join(repo.root, '.swarm', 'proposed-mission.json'), 'utf8'))).toMatchObject({ mission_id: 'csv-export-two' })
    const ok = await runCli(CLI, ['check-approval', '--repo', repo.root, '--mission-hash', String(ran.json.mission_hash)], repo.root)
    expect(ok.json).toMatchObject({ ok: true })
  })

  it('check-approval lets a terminal board through: the launch archives it', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    await runMission(repo, mission(), new ScriptedTransport({ orchestrator: oneTask() }))
    // #4: DONE -> BLOCKED is no legal move, so the stopped board is forged.
    forgeBoard(repo.root, draft => {
      draft.status = 'BLOCKED'
    })
    const proposed = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify({ ...mission('next-one'), scope: ['src/a.ts'] })], repo.root)
    expect(proposed.json).toMatchObject({ ok: true, archived_board: expect.stringContaining('.swarm/history/') })
  })
})

describe('reset: refuses a live run, ends an orphaned one, archives a finished one', () => {
  it('SWARM_ALREADY_RUNNING with a live pid; ORPHANED_RUN without allowOrphaned; reset ends and archives an orphan', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const { board } = await runMission(repo, mission(), new ScriptedTransport({ orchestrator: oneTask() }))
    const ghost = { ...(board.agent_ledger.find(entry => entry.role === 'worker') as AgentTokenLedgerEntry), agent_run_id: 'w1-ghost', lifecycle_status: 'ACTIVE' as const, accounting_source: 'LIVE_STREAM_ESTIMATE' as const }
    delete (ghost as Partial<AgentTokenLedgerEntry>).finished_at
    // A supervisor killed mid-run never reached its terminal release: _staging is still checked out.
    repo.git('worktree', 'add', '--quiet', stagingWorktreePath(repo.root), `swarm/${MISSION_ID}`)
    // #4: DONE -> RUNNING is no legal move, so the killed run is forged.
    forgeBoard(repo.root, draft => {
      draft.status = 'RUNNING'
      draft.supervisor_pid = process.pid
      draft.agent_ledger.push(ghost)
    })

    const refused = await runCli(CLI, ['reset', '--repo', repo.root, '--json'], repo.root)
    expect(refused.code).toBe(1)
    expect(refused.json).toMatchObject({ ok: false, error: { code: 'SWARM_ALREADY_RUNNING' } })
    expect(boardExists(repo.root)).toBe(true)

    await updateBoard(repo.root, draft => {
      draft.supervisor_pid = deadPid()
    })
    const strict = await archiveTerminalBoard(repo.root).catch((error: unknown) => error)
    expect(strict).toBeInstanceOf(CswarmError)
    expect((strict as CswarmError).code).toBe('ORPHANED_RUN')

    const reset = await runCli(CLI, ['reset', '--repo', repo.root, '--json'], repo.root)
    expect(reset.code).toBe(0)
    expect(reset.json).toMatchObject({ ok: true, archived: true, orphaned: true, status: 'ABORTED', mission_id: MISSION_ID, finalized_ledger_entries: ['w1-ghost'], removed_staging_worktree: true, staging_branch: `swarm/${MISSION_ID}` })
    expect(boardExists(repo.root)).toBe(false)
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(false)
    const archived = JSON.parse(readFileSync(join(repo.root, String(reset.json.archive_dir), 'board.json'), 'utf8')) as { agent_ledger: AgentTokenLedgerEntry[] }
    expect(archived.agent_ledger.find(entry => entry.agent_run_id === 'w1-ghost')).toMatchObject({ lifecycle_status: 'ABORTED', accounting_source: 'PARTIAL_ON_ABORT' })

    // Nothing left: reset is a no-op, and status falls back to the archived board.
    expect((await runCli(CLI, ['reset', '--repo', repo.root, '--json'], repo.root)).json).toMatchObject({ ok: true, archived: false, reason: 'NO_BOARD' })
    const status = await runCli(CLI, ['status', '--repo', repo.root, '--json'], repo.root)
    expect(status.json).toMatchObject({ hasBoard: false, lastArchivedBoard: { archiveDir: reset.json.archive_dir, board: { status: 'ABORTED', mission: { mission_id: MISSION_ID } } } })
    expect(String((status.json.lastArchivedBoard as { formattedLedger: string }).formattedLedger)).toContain('w1-ghost')
  })

  it('status picks the newest of several archives', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    await runMission(repo, mission(), new ScriptedTransport({ orchestrator: oneTask('src/a.ts') }))
    await archiveTerminalBoard(repo.root, { now: new Date('2026-12-09T10:00:00Z') })
    await engineFor(repo, new ScriptedTransport({ orchestrator: oneTask('src/b.ts') }), []).runMission(mission('later-run'))
    await archiveTerminalBoard(repo.root, { now: new Date('2026-12-09T11:00:00Z') })
    expect(modStatus(repo.root).lastArchivedBoard).toMatchObject({ archiveDir: expect.stringMatching(/^\.swarm\/history\/20261209T110000Z-later-run-r/), board: { mission: { mission_id: 'later-run' } } })
  })
})

describe('MUST_SPLIT ordering across several oversized entries', () => {
  it('measure-task: >= 3 oversized refs come back strictly largest first, by tokens and bytes', async () => {
    const repo = repoWith({ 'src/big1.ts': textOfBytes(60_000), 'src/big2.ts': textOfBytes(45_000), 'src/big3.ts': textOfBytes(30_000), 'src/big4.ts': textOfBytes(15_000) })
    const measured = await measureTask({
      manifest: { tier: 'sonnet', read_only_refs: ['src/big3.ts', 'src/big1.ts', 'src/big4.ts', 'src/big2.ts'], edit_targets: ['src/a.ts'], contract: 'Use every big module in the exporter', verify_cmd: 'true' },
      repo: repo.root,
      offlineFallback: true,
    })
    expect(measured.verdict).toBe('MUST_SPLIT')
    const refs = measured.largest_first_breakdown.filter(piece => piece.kind === 'read_only_ref')
    expect(refs.map(piece => piece.spec)).toEqual(['src/big1.ts', 'src/big2.ts', 'src/big3.ts', 'src/big4.ts'])
    for (let i = 1; i < refs.length; i++) {
      expect((refs[i - 1] as { tokens: number }).tokens).toBeGreaterThan((refs[i] as { tokens: number }).tokens)
      expect((refs[i - 1] as { bytes: number }).bytes).toBeGreaterThan((refs[i] as { bytes: number }).bytes)
    }
    const all = measured.largest_first_breakdown.map(piece => piece.tokens)
    expect([...all].sort((a, b) => b - a)).toEqual(all)
  })

  it('wave re-plan rollover: two oversized tasks keep a strictly descending top-3 breakdown in the checkpoint and the continuation', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/big1.ts': textOfBytes(1_000), 'src/big2.ts': textOfBytes(1_000), 'src/big3.ts': textOfBytes(1_000), 'src/a.ts': 'export const a = 0\n' })
    const bigs = ['src/big1.ts', 'src/big2.ts', 'src/big3.ts']
    const cands = [
      cand('T1', { edit_targets: bigs, verify_cmd: 'test -s src/big1.ts', produces_proofs: ['PR-1'] }),
      cand('T2', { edit_targets: ['src/a.ts'], read_only_refs: bigs, depends_on: ['T1'], satisfies_outcomes: ['OC-2'] }),
      cand('T3', { edit_targets: ['src/c.ts'], read_only_refs: bigs, depends_on: ['T1'], satisfies_outcomes: ['OC-3'] }),
    ]
    let continuation = ''
    const transport = new ScriptedTransport({
      orchestrator: async (req, nth) => {
        if (nth === 1) return planVia(req, cands)
        if (nth === 2) return { outcome: 'SOFT_CAPPED', packet: { status: 'CHECKPOINT', decisions: ['T2 and T3 must split around the big modules'], next: 'slice them' } }
        continuation = req.prompt.userMessage
        return planVia(req, [
          cand('T2a', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big1.ts:1-50'], satisfies_outcomes: ['OC-2'] }),
          cand('T3a', { edit_targets: ['src/c.ts'], read_only_refs: ['src/big2.ts:1-50'], satisfies_outcomes: ['OC-3'] }),
        ])
      },
      worker: req => {
        if (req.taskId === 'T1') {
          writeText(join(req.cwd, 'src/big1.ts'), textOfBytes(60_000))
          writeText(join(req.cwd, 'src/big2.ts'), textOfBytes(45_000))
          writeText(join(req.cwd, 'src/big3.ts'), textOfBytes(30_000))
          return { packet: { status: 'DONE', files_changed: bigs, verify: { cmd: 'test -s src/big1.ts', exit_code: 0, passed: true, summary: 'ok' }, notes: 'grown' } }
        }
        return doneWorker(req)
      },
    })
    const { result, board } = await runMission(repo, missionOf(anchorOf(['OC-1', 'OC-2', 'OC-3'], [])), transport)
    expect(result.status).toBe('DONE')
    const checkpoint = board.decisions.find(decision => decision.decision.startsWith('CHECKPOINT '))
    type Oversized = { task_id: string; over_by: number; largest: { spec: string; tokens: number }[] }
    const summary = JSON.parse(checkpoint?.decision.slice('CHECKPOINT '.length) ?? '{}') as { must_split?: { from_wave: number; oversized: Oversized[] } }
    const oversized = summary.must_split?.oversized ?? []
    expect(oversized.map(item => item.task_id)).toEqual(['T2', 'T3'])
    for (const item of oversized) {
      expect(item.over_by).toBeGreaterThan(0)
      expect(item.largest.length).toBeGreaterThanOrEqual(3)
      expect(item.largest.slice(0, 3).map(piece => piece.spec)).toEqual(bigs)
      const tokens = item.largest.map(piece => piece.tokens)
      for (let i = 1; i < 3; i++) expect(tokens[i - 1]).toBeGreaterThan(tokens[i] as number)
      expect([...tokens].sort((a, b) => b - a)).toEqual(tokens)
    }
    // The continuation prompt carries each breakdown in that same order.
    for (const id of ['T2', 'T3']) expect(continuation).toContain(id)
    const at = bigs.map(spec => continuation.indexOf(spec))
    expect(at.every(index => index >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    // The re-planned slices ran and were recorded; the oversized originals never ran.
    expect(outcomes(repo).map(item => item.task_id).sort()).toEqual(['T1', 'T2a', 'T3a'])
  })
})

// ---------------------------------------------------------------------------------------------
// Step 2: telemetry from a full engine run

describe('zero-token telemetry recorder', () => {
  it('a fix-cycle run writes correlated rows and artifacts under .swarm/telemetry, nothing in skills/', { timeout: SLOW }, async () => {
    const skillsBefore = fileModes(join(PLUGIN_ROOT, 'skills'))
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({
      orchestrator: oneTask(),
      reviewer: (req, nth) =>
        nth === 1
          ? { packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-1', file: 'src/a.ts', line: 1, issue: 'no header row', required_fix: 'export a header row constant' }]) }
          : { packet: reviewPacket(req, 'PASS') },
      worker: req => doneWorker(req, req.taskId?.startsWith('fix-') === true ? 'done header' : 'done'),
    })
    const { result, board } = await runMission(repo, mission(), transport)
    expect(result.status).toBe('DONE')

    const file = join(repo.root, '.swarm', 'telemetry', 'outcomes.jsonl')
    expect(mode(join(repo.root, '.swarm', 'telemetry'))).toBe(0o700)
    expect(mode(file)).toBe(0o600)
    const allLines = readFileSync(file, 'utf8').trim().split('\n')
    // v0.1.16 P1-9: one mission-level terminal row rides along with the attempt rows.
    expect(allLines.filter(line => (JSON.parse(line) as { record_kind?: string }).record_kind === 'mission')).toHaveLength(1)
    const lines = allLines.filter(line => (JSON.parse(line) as { record_kind?: string }).record_kind !== 'mission')
    // Each attempt is flushed when its worker ends and again, final, when its wave merges.
    expect(lines).toHaveLength(4)
    for (const line of lines) expect(validateTelemetryOutcome(JSON.parse(line)).ok).toBe(true)
    const read = readTelemetryOutcomes(file)
    expect(read).toMatchObject({ raw_lines: 5, malformed_lines: 0, duplicates_dropped: 2 })
    const [worker, fix] = read.rows
    expect(worker).toMatchObject({
      record_id: telemetryRecordId(MISSION_ID, 1, 'T1', 0),
      role: 'worker',
      tier: 'sonnet',
      model: 'claude-sonnet-5-5',
      skill_version: policy.skill_version,
      policy_hash: policyHash,
      git_head: board.base_commit,
      prediction: { verdict: 'ADMIT', measurement_mode: 'pessimistic_fallback', max_initial_allowed: 46_848, dynamic_reserve: 73_152, splits_before_admit: 0 },
      actual: { status: 'DONE', peak_context: 5_500, turns: 1, max_turns: 40, soft_cap_hit: false, hard_cap_hit: false, total_billed_tokens: 5_800, accounting_source: 'RECONCILED_MODEL_USAGE' },
      review: { opus_verdict: 'FAIL', fix_cycles: 1, failure_category: 'OUTCOME_MISS' },
      escalated_for_missing_spec: false,
      user_aborted_after_dispatch: false,
      artifact_dir: telemetryArtifactDir(MISSION_ID, 'T1'),
    })
    expect(worker?.prediction.measured_initial).toBe(board.tasks.T1?.measured_initial_tokens)
    expect(fix).toMatchObject({ task_id: 'fix-w1-c1-1', role: 'fix_worker', review: { opus_verdict: 'PASS', fix_cycles: 1, failure_category: 'NONE' } })

    for (const task of ['T1', 'fix-w1-c1-1']) {
      const dir = join(repo.root, ...telemetryArtifactDir(MISSION_ID, task).split('/'))
      expect(mode(dir)).toBe(0o700)
      expect(mode(join(repo.root, '.swarm', 'telemetry', 'artifacts', MISSION_ID))).toBe(0o700)
      for (const name of ['manifest.json', 'result.json']) expect(mode(join(dir, name))).toBe(0o600)
    }
    const t1 = join(repo.root, ...telemetryArtifactDir(MISSION_ID, 'T1').split('/'))
    expect(JSON.parse(readFileSync(join(t1, 'manifest.json'), 'utf8'))).toMatchObject({ task_id: 'T1', manifest: { edit_targets: ['src/a.ts'] }, receipt_hash: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(JSON.parse(readFileSync(join(t1, 'result.json'), 'utf8'))).toMatchObject({ attempts: { a0: { result_log: '.swarm/results/w1-T1.json' } } })
    expect(JSON.parse(readFileSync(join(t1, 'failure.json'), 'utf8'))).toMatchObject({ failure_category: 'OUTCOME_MISS', result_log: '.swarm/results/w1-T1.json' })

    // Not one file in the plugin's skills changed.
    expect(fileModes(join(PLUGIN_ROOT, 'skills'))).toEqual(skillsBefore)
  })

  it('a mid-wave abort flushes the dispatched attempt as user_aborted_after_dispatch with a SKIPPED review', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    let engine: ReturnType<typeof engineFor> | undefined
    const transport = new ScriptedTransport({
      orchestrator: oneTask(),
      worker: async req => {
        writeText(join(req.cwd, 'src/a.ts'), 'export const a = "half done"\n')
        engine?.abort()
        await new Promise(resolve => (req.signal?.aborted === true ? resolve(undefined) : req.signal?.addEventListener('abort', resolve)))
        return { outcome: 'ABORTED' }
      },
    })
    engine = engineFor(repo, transport, [])
    const result = await engine.runMission(mission())
    expect(result.status).toBe('ABORTED')
    const rows = outcomes(repo)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      task_id: 'T1',
      actual: { status: 'ABORTED', accounting_source: 'PARTIAL_ON_ABORT' },
      review: { opus_verdict: 'SKIPPED', failure_category: 'ABORTED' },
      user_aborted_after_dispatch: true,
    })
    const failure = JSON.parse(readFileSync(join(repo.root, ...telemetryArtifactDir(MISSION_ID, 'T1').split('/'), 'failure.json'), 'utf8')) as Record<string, unknown>
    expect(failure).toMatchObject({ failure_category: 'ABORTED', partial_diff: '.swarm/logs/T1.partial.diff' })
  })

  it('a failing verify is VERIFY_FAIL with its exit code and log', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], verify_cmd: 'exit 3', produces_proofs: ['PR-1'] })]) })
    const { result } = await runMission(repo, mission(), transport)
    expect(result.status).toBe('FAILED')
    expect(outcomes(repo)[0]).toMatchObject({ actual: { status: 'FAILED', verify_exit: 3 }, review: { opus_verdict: 'SKIPPED', failure_category: 'VERIFY_FAIL' }, user_aborted_after_dispatch: false })
  })

  it('validateTelemetryOutcome fails closed on broken correlation and totals', () => {
    const good = row()
    expect(validateTelemetryOutcome(good).ok).toBe(true)
    const errors = (value: unknown) => (validateTelemetryOutcome(value) as { errors?: string[] }).errors ?? []
    expect(errors({ ...good, record_id: 'x:w1:T1:a0' }).join(' ')).toContain('record_id')
    expect(errors({ ...good, actual: { ...good.actual, total_billed_tokens: 1 } }).join(' ')).toContain('total_billed_tokens')
    expect(errors({ ...good, user_aborted_after_dispatch: true }).join(' ')).toContain('SKIPPED')
    expect(errors({ ...good, artifact_dir: 'skills/task-budgeting/evals' }).join(' ')).toContain('artifact_dir')
    expect(errors({ ...good, ts: '2026-12-09T10:00:00+01:00' }).join(' ')).toContain('UTC')
    expect(errors({ ...good, extra: 1 }).join(' ')).toContain('unknown field')
  })
})

// ---------------------------------------------------------------------------------------------
// Synthetic rows for the calibrator and the promoter

let seq = 0
function row(over: { tier?: 'haiku' | 'sonnet'; task?: string; actual?: Partial<TelemetryOutcome['actual']>; review?: Partial<TelemetryOutcome['review']>; splits?: number; extra?: Partial<TelemetryOutcome> } = {}): TelemetryOutcome {
  const tier = over.tier ?? 'sonnet'
  const task = over.task ?? `T${++seq}`
  const counts = { fresh_input_tokens: 1_000, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 9_000, output_tokens: 2_000, ...over.actual }
  const base: TelemetryOutcome = {
    record_id: telemetryRecordId('calib', 1, task, 0),
    mission_id: 'calib',
    wave: 1,
    task_id: task,
    attempt: 0,
    role: 'worker',
    ts: '2026-12-09T10:00:00.000Z',
    skill_version: policy.skill_version,
    policy_hash: policyHash,
    git_head: 'a'.repeat(40),
    tier,
    model: tier === 'haiku' ? 'claude-haiku-5-5' : 'claude-sonnet-5-5',
    prediction: { measured_initial: 30_000, dynamic_reserve: policy[tier].dynamicReserve, max_initial_allowed: policy[tier].maxInitial, splits_before_admit: over.splits ?? 0, verdict: 'ADMIT', measurement_mode: 'exact_count_tokens' },
    actual: {
      peak_context: 60_000,
      turns: 2,
      max_turns: policy[tier].maxTurns,
      soft_cap_hit: false,
      hard_cap_hit: false,
      truncations: 0,
      blocked_reads: 0,
      status: 'DONE',
      verify_exit: tier === 'haiku' ? null : 0,
      duration_ms: 1_000,
      accounting_source: 'RECONCILED_MODEL_USAGE',
      ...counts,
      total_billed_tokens: counts.fresh_input_tokens + counts.cache_read_input_tokens + counts.cache_creation_input_tokens + counts.output_tokens,
    },
    review: { opus_verdict: 'PASS', fix_cycles: 0, failure_category: 'NONE', ...over.review },
    escalated_for_missing_spec: false,
    user_aborted_after_dispatch: false,
    artifact_dir: telemetryArtifactDir('calib', task),
    ...over.extra,
  }
  return base
}

function telemetryFile(rows: readonly (TelemetryOutcome | string)[]): string {
  const dir = tempDir()
  const path = join(dir, 'outcomes.jsonl')
  writeFileSync(path, rows.map(item => (typeof item === 'string' ? item : canonicalJson(item))).join('\n') + '\n')
  return path
}

function applyPatch(base: BudgetPolicy, ops: readonly PolicyPatchOp[]): BudgetPolicy {
  const next = structuredClone(base) as unknown as Record<string, Record<string, number>>
  for (const op of ops) {
    const [, tier, key] = op.path.split('/') as [string, string, string]
    expect((next[tier] as Record<string, number>)[key]).toBe(op.from)
    ;(next[tier] as Record<string, number>)[key] = op.value
  }
  return next as unknown as BudgetPolicy
}

const analyze = (path: string, minSamples = 5): AnalyzeReport => analyzeTelemetry({ repo: tempDir(), telemetryPath: path, minSamples })

// ---------------------------------------------------------------------------------------------
// Step 3: analyze-telemetry

describe('analyze-telemetry ($0 calibrator)', () => {
  const policyBytes = readFileSync(POLICY_PATH)

  it('missing or empty telemetry exits 0 with an empty report', async () => {
    const repo = repoWith()
    const missing = await runCli(ANALYZE, ['--repo', repo.root], repo.root)
    expect(missing.code).toBe(0)
    expect(missing.json).toEqual({ total_records: 0, malformed_lines: 0, groups: [], proposals: [] })
    mkdirSync(join(repo.root, '.swarm', 'telemetry'), { recursive: true })
    writeFileSync(join(repo.root, '.swarm', 'telemetry', 'outcomes.jsonl'), '')
    const empty = await runCli(ANALYZE, ['--repo', repo.root], repo.root)
    expect(empty.code).toBe(0)
    expect(empty.json).toEqual({ total_records: 0, malformed_lines: 0, groups: [], proposals: [] })
  })

  it('warns on a corrupt trailing line, keeps the last row per record_id, and --strict exits non-zero', async () => {
    const first = row({ task: 'T-dup', actual: { peak_context: 10_000 } })
    const last = row({ task: 'T-dup', actual: { peak_context: 70_000 } })
    const path = telemetryFile([first, row({ actual: { peak_context: 20_000 } }), last, '{"record_id":"calib:w1:T-x:a0","mission_'])
    const ran = await runCli(ANALYZE, ['--repo', tempDir(), '--telemetry', path, '--min-samples', '1'], PLUGIN_ROOT)
    expect(ran.code).toBe(0)
    expect(ran.json).toMatchObject({ total_records: 2, malformed_lines: 1, raw_lines: 4, duplicates_dropped: 1 })
    expect((ran.json.warnings as string[])[0]).toMatch(/^line 4: invalid JSON/)
    expect(ran.stderr).toContain('line 4')
    const group = (ran.json.groups as AnalyzeReport['groups'])[0]
    expect(group).toMatchObject({ n: 2, p95_peak_context: 70_000, p50_peak_context: 20_000 })
    const strict = await runCli(ANALYZE, ['--repo', tempDir(), '--telemetry', path, '--strict'], PLUGIN_ROOT)
    expect(strict.code).toBe(1)
    expect(strict.json).toMatchObject({ ok: false, error: { code: 'MALFORMED_TELEMETRY' } })
    // A row that parses but fails the schema is malformed too.
    const invalid = analyze(telemetryFile([row(), JSON.stringify({ ...row(), wave: 0 })]), 1)
    expect(invalid.malformed_lines).toBe(1)
    expect(invalid.warnings?.[0]).toMatch(/^line 2: fails validation/)
  })

  it('nearest-rank percentiles are deterministic', () => {
    expect(nearestRank([5, 1, 4, 2, 3], 50)).toBe(3)
    expect(nearestRank([5, 1, 4, 2, 3], 95)).toBe(5)
    expect(nearestRank(Array.from({ length: 20 }, (_, i) => i + 1), 95)).toBe(19)
    expect(nearestRank([], 50)).toBe(0)
  })

  it('n < minSamples: statistical triggers are suppressed as INSUFFICIENT_SAMPLES, no proposal', () => {
    const report = analyze(telemetryFile([1, 2, 3].map(() => row({ actual: { soft_cap_hit: true, peak_context: 125_000 } }))))
    expect(report.groups[0]).toMatchObject({ n: 3, sample_confidence: 'INSUFFICIENT_SAMPLES', soft_cap_breach_rate: 1, triggers: [], suppressed_triggers: ['CAP_BREACH_RATE'] })
    expect(report.proposals).toEqual([])
  })

  it('n = 1 Haiku row over 95k fires the safety cliff: softCap 75,000, maxInitial 54,808, policy untouched', async () => {
    const path = telemetryFile([row({ tier: 'haiku', actual: { peak_context: 96_000, verify_exit: null } })])
    const ran = await runCli(ANALYZE, ['--repo', tempDir(), '--telemetry', path, '--format', 'both'], PLUGIN_ROOT)
    expect(ran.code).toBe(0)
    const report = ran.json as unknown as AnalyzeReport
    expect(report.groups[0]).toMatchObject({ tier: 'haiku', n: 1, sample_confidence: 'INSUFFICIENT_SAMPLES', haiku_over_95k_count: 1, triggers: ['SAFETY_CLIFF'] })
    expect(report.proposals).toHaveLength(1)
    const proposal = report.proposals[0] as AnalyzeReport['proposals'][number]
    expect(proposal).toMatchObject({ trigger: 'SAFETY_CLIFF', tier: 'haiku', candidate_policy_valid: true, applies_to_current_policy: true })
    expect(proposal.patch).toEqual([
      { op: 'replace', path: '/haiku/softCap', from: 80_000, value: 75_000 },
      { op: 'replace', path: '/haiku/maxInitial', from: 59_808, value: 54_808 },
    ])
    expect(validateBudgetPolicy(applyPatch(policy, proposal.patch)).ok).toBe(true)
    expect(proposal.unified_diff).toContain('-    "softCap": 80000,')
    expect(proposal.unified_diff).toContain('+    "softCap": 75000,')
    expect(proposal.unified_diff).toContain('+    "maxInitial": 54808')
    // A hard-cap hit alone (peak below 95k) is the same cliff.
    expect(analyze(telemetryFile([row({ tier: 'haiku', actual: { peak_context: 90_000, hard_cap_hit: true, verify_exit: null } })])).groups[0]?.triggers).toEqual(['SAFETY_CLIFF'])
    expect(readFileSync(POLICY_PATH)).toEqual(policyBytes)
  })

  type Case = { name: string; rows: () => TelemetryOutcome[]; trigger: string; patch?: PolicyPatchOp[]; target?: string; recommend?: string }
  const ten = (make: (i: number) => TelemetryOutcome) => Array.from({ length: 10 }, (_, i) => make(i))
  const cases: Case[] = [
    {
      name: 'headroom waste > 45k with avg_splits >= 2 trims a turn and raises maxInitial',
      rows: () => ten(() => row({ splits: 2, actual: { peak_context: 50_000 } })),
      trigger: 'HEADROOM_WASTE',
      // v0.2 (#34): one turn off the reserve's 8 budgeted turns; the maxTurns backstop (40) is untouched.
      patch: [
        { op: 'replace', path: '/sonnet/dynamicReserve', from: 73_152, value: 65_008 },
        { op: 'replace', path: '/sonnet/maxInitial', from: 46_848, value: 54_992 },
      ],
    },
    {
      name: 'cap breach > 5% reserves 4,000 more tokens and lowers maxInitial',
      rows: () => ten(i => row({ actual: i === 0 ? { soft_cap_hit: true, peak_context: 121_000 } : {} })),
      trigger: 'CAP_BREACH_RATE',
      patch: [
        { op: 'replace', path: '/sonnet/extraReadBudget', from: 8_000, value: 12_000 },
        { op: 'replace', path: '/sonnet/dynamicReserve', from: 73_152, value: 77_152 },
        { op: 'replace', path: '/sonnet/maxInitial', from: 46_848, value: 42_848 },
      ],
    },
    {
      name: 'NEED_CONTEXT > 10% adds 2,000 extra-read tokens and recommends 1-hop imports',
      rows: () => ten(i => row({ actual: i < 2 ? { status: 'NEED_CONTEXT' } : {}, review: i < 2 ? { failure_category: 'NEED_CONTEXT' } : {} })),
      trigger: 'NEED_CONTEXT_RATE',
      patch: [
        { op: 'replace', path: '/sonnet/extraReadBudget', from: 8_000, value: 10_000 },
        { op: 'replace', path: '/sonnet/dynamicReserve', from: 73_152, value: 75_152 },
        { op: 'replace', path: '/sonnet/maxInitial', from: 46_848, value: 44_848 },
      ],
      recommend: 'unlisted_imports',
    },
    {
      name: 'Haiku review FAIL > 15% narrows Haiku routing in task-budgeting',
      rows: () => ten(i => row({ tier: 'haiku', actual: { peak_context: 40_000, verify_exit: null }, review: i < 2 ? { opus_verdict: 'FAIL', failure_category: 'OUTCOME_MISS' } : {} })),
      trigger: 'HAIKU_REVIEW_FAIL_RATE',
      target: 'skills/task-budgeting/SKILL.md',
      recommend: 'Sonnet',
    },
    {
      name: 'missing-spec escalation > 10% narrows intent-triage',
      rows: () => ten(i => row({ extra: i < 2 ? { escalated_for_missing_spec: true } : {} })),
      trigger: 'MISSING_SPEC_RATE',
      target: 'skills/intent-triage/SKILL.md',
      recommend: 'PR-*',
    },
  ]
  for (const item of cases) {
    it(item.name, () => {
      const report = analyze(telemetryFile(item.rows()))
      expect(report.groups).toHaveLength(1)
      expect(report.groups[0]?.sample_confidence).toBe('OK')
      expect(report.groups[0]?.triggers).toEqual([item.trigger])
      expect(report.proposals).toHaveLength(1)
      const proposal = report.proposals[0] as AnalyzeReport['proposals'][number]
      expect(proposal.trigger).toBe(item.trigger)
      if (item.patch !== undefined) {
        expect(proposal.patch).toEqual(item.patch)
        expect(proposal.candidate_policy_valid).toBe(true)
        expect(validateBudgetPolicy(applyPatch(policy, proposal.patch)).ok).toBe(true)
        expect(proposal.unified_diff).toMatch(/^--- a\/skills\/task-budgeting\/config\/budget-policy\.json\n\+\+\+ b\//)
      } else {
        expect(proposal).toMatchObject({ target: item.target, patch: [], candidate_policy_valid: null, unified_diff: '' })
      }
      if (item.recommend !== undefined) expect(proposal.recommendations.join(' ')).toContain(item.recommend)
      expect(readFileSync(POLICY_PATH)).toEqual(policyBytes)
    })
  }

  it('metrics: headroom waste, cache hit ratio, abort and missing-spec rates', () => {
    const rows = ten(i => row({ actual: { peak_context: 100_000 + i * 1_000 }, extra: i === 0 ? { user_aborted_after_dispatch: true, review: { opus_verdict: 'SKIPPED', fix_cycles: 0, failure_category: 'ABORTED' } } : {} }))
    const group = analyze(telemetryFile(rows)).groups[0]
    expect(group).toMatchObject({ n: 10, p50_headroom_waste: 15_000, abort_rate: 0.1, missing_spec_escalation_rate: 0, cache_hit_ratio: 0.75, haiku_review_fail_rate: null, haiku_over_95k_count: 0 })
    expect(group?.mean_headroom_waste).toBe(15_500)
  })

  it('--format markdown and --out write a report outside the skills, and refuse the policy path', async () => {
    const path = telemetryFile([row({ tier: 'haiku', actual: { peak_context: 97_000, verify_exit: null } })])
    const out = tempDir()
    const md = await runCli(ANALYZE, ['--repo', tempDir(), '--telemetry', path, '--format', 'both', '--out', out], PLUGIN_ROOT)
    expect(md.code).toBe(0)
    expect(readFileSync(join(out, 'telemetry-report.md'), 'utf8')).toContain('SAFETY_CLIFF')
    expect(JSON.parse(readFileSync(join(out, 'telemetry-report.json'), 'utf8'))).toMatchObject({ total_records: 1 })
    const text = await runCli(ANALYZE, ['--repo', tempDir(), '--telemetry', path, '--format', 'markdown'], PLUGIN_ROOT)
    expect(text.stdout).toContain('```diff')
    const refused = await runCli(ANALYZE, ['--repo', tempDir(), '--telemetry', path, '--out', POLICY_PATH], PLUGIN_ROOT)
    expect(refused.code).toBe(2)
    expect((await runCli(ANALYZE, ['--repo', tempDir(), '--min-samples', '0'], PLUGIN_ROOT)).code).toBe(2)
    expect(readFileSync(POLICY_PATH)).toEqual(policyBytes)
  })

  it('a unified line diff has context hunks', () => {
    expect(unifiedLineDiff('a\nb\nc\n', 'a\nB\nc\n', 'f.json')).toBe('--- a/f.json\n+++ b/f.json\n@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n \n')
  })
})

// ---------------------------------------------------------------------------------------------
// Step 4: promote-failure-to-eval

describe('promote-failure-to-eval', () => {
  const SECRETS = [
    'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
    'sk-proj1234567890abcdefXYZ',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'github_pat_11ABCDEFG0123456789_xyzXYZ',
    'AKIAIOSFODNN7EXAMPLE',
    'xoxb-1234-5678-abcdefghij',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX3Rlc3Q',
    'hunter2',
    'k-12345-apikey',
    'opaque.bearer.token',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
    'envsecretvalue',
  ]

  function stage(repo: TempRepo, item: TelemetryOutcome, contract: string, reason: string): void {
    const dir = join(repo.root, ...item.artifact_dir.split('/'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ task_id: item.task_id, manifest: { tier: item.tier, read_only_refs: ['src/z.ts:1-40', 'src/y.ts'], edit_targets: item.tier === 'haiku' ? [] : ['src/x.ts'], contract, verify_cmd: 'npm test' } }))
    writeFileSync(join(dir, 'failure.json'), JSON.stringify({ failure_category: item.review.failure_category, reason }))
  }

  it('scrubs secrets and paths, routes by cause, dedupes signatures, and emits validateEvalSuite-valid cases', { timeout: SLOW }, async () => {
    const repo = repoWith()
    mkdirSync(join(repo.root, '.swarm'), { recursive: true })
    const key = 'f'.repeat(16) + '0123456789abcdef'.repeat(3)
    writeFileSync(join(repo.root, '.swarm', 'receipt.key'), `${key}\n`)
    const real = realpathSync(repo.root)
    const contract = [
      `Edit ${repo.root}/src/x.ts and ${real}/src/y.ts; notes in ${homedir()}/notes.txt; log at /tmp/other-place/run.log.`,
      `Ask dev@example.com. ANTHROPIC_API_KEY=${SECRETS[0]} OPENAI=${SECRETS[1]} token ${SECRETS[2]} pat ${SECRETS[3]} aws ${SECRETS[4]} slack ${SECRETS[5]} jwt ${SECRETS[6]}`,
      `clone https://alice:${SECRETS[7]}@example.com/repo.git with x-api-key: ${SECRETS[8]} and Authorization: Bearer ${SECRETS[9]}`,
      `-----BEGIN RSA PRIVATE KEY-----\n${SECRETS[10]}\n-----END RSA PRIVATE KEY-----`,
      `DB_PASSWORD="${SECRETS[11]}" receipt ${key}`,
    ].join('\n')
    const hard = row({ tier: 'haiku', task: 'T-cap', actual: { peak_context: 96_000, hard_cap_hit: true, status: 'HARD_CAPPED', verify_exit: null }, review: { opus_verdict: 'SKIPPED', failure_category: 'CONTEXT_CAP' } })
    const hardAgain = { ...row({ tier: 'haiku', task: 'T-cap2', actual: { peak_context: 97_000, hard_cap_hit: true, status: 'HARD_CAPPED', verify_exit: null }, review: { opus_verdict: 'SKIPPED', failure_category: 'CONTEXT_CAP' } }) }
    const merge = row({ task: 'T-merge', actual: { status: 'FAILED' }, review: { opus_verdict: 'SKIPPED', failure_category: 'MERGE_CONFLICT' } })
    const spec = row({ task: 'T-spec', actual: { status: 'NEED_CONTEXT' }, review: { opus_verdict: 'SKIPPED', failure_category: 'NEED_CONTEXT' }, extra: { escalated_for_missing_spec: true } })
    const healthy = row({ task: 'T-ok' })
    for (const item of [hard, hardAgain, merge, spec, healthy]) stage(repo, item, contract, `HARD_CAP_BREACH at ${repo.root}/.swarm/logs/x.log Bearer ${SECRETS[9]}`)
    mkdirSync(join(repo.root, '.swarm', 'telemetry'), { recursive: true })
    writeFileSync(join(repo.root, '.swarm', 'telemetry', 'outcomes.jsonl'), [hard, hardAgain, merge, spec, healthy].map(item => canonicalJson(item)).join('\n') + '\n')
    const evalsBefore = fileModes(join(PLUGIN_ROOT, 'skills'))

    const ran = await runCli(PROMOTE, ['--repo', repo.root], repo.root)
    expect(ran.code).toBe(0)
    expect(ran.json).toMatchObject({ ok: true, scanned: 5, selected: 4, promoted: 3, duplicates_skipped: 1 })
    const suites = ran.json.suites as Record<string, EvalSuite>
    expect(Object.keys(suites).sort()).toEqual(['board-orchestration', 'intent-triage', 'task-budgeting'])
    for (const [name, suite] of Object.entries(suites)) {
      expect(suite.skill_name).toBe(name)
      expect(validateEvalSuite(suite).ok).toBe(true)
    }
    expect(suites['task-budgeting']?.evals[0]?.machine_checks.find(a => a.id === 'haiku-worst-case')).toMatchObject({ expected: 80_000 })
    for (const suite of Object.values(suites)) for (const item of suite.evals) expect(item.assertions.every(text => typeof text === 'string' && text.length >= 10)).toBe(true)

    const text = ran.stdout
    for (const secret of [...SECRETS, key]) expect(text).not.toContain(secret)
    for (const path of [repo.root, real, homedir(), '/tmp/other-place', 'dev@example.com']) expect(text).not.toContain(path)
    for (const marker of ['<REDACTED_SECRET>', '<REPO_ROOT>/src/x.ts', '<REPO_ROOT>/src/y.ts', '<HOME>/notes.txt', '<TMP_PATH>', '<EMAIL>', 'DB_PASSWORD=<REDACTED_SECRET>', 'Bearer <REDACTED_SECRET>', 'x-api-key: <REDACTED_SECRET>', 'https://<REDACTED_SECRET>@example.com']) {
      expect(text).toContain(marker)
    }

    const only = await runCli(PROMOTE, ['--repo', repo.root, '--skill', 'intent-triage', '--out', join(tempDir(), 'promoted.json')], repo.root)
    expect(only.json).toMatchObject({ promoted: 1, suites: { 'intent-triage': { skill_name: 'intent-triage' } } })
    expect(Object.keys(only.json.suites as object)).toEqual(['intent-triage'])
    expect(JSON.parse(readFileSync(String(only.json.written), 'utf8'))).toMatchObject({ promoted: 1 })
    expect((await runCli(PROMOTE, ['--repo', repo.root, '--out', join(PLUGIN_ROOT, 'skills', 'intent-triage', 'evals', 'evals.json')], repo.root)).code).toBe(2)
    expect((await runCli(PROMOTE, ['--repo', repo.root, '--skill', 'nope'], repo.root)).code).toBe(2)
    expect(fileModes(join(PLUGIN_ROOT, 'skills'))).toEqual(evalsBefore)
  })

  it('routing: intent-triage for specs and aborts, task-budgeting for Haiku review misses and caps, board-orchestration for merges and coverage', () => {
    expect(routeFailure(row({ extra: { escalated_for_missing_spec: true } }))).toBe('intent-triage')
    expect(routeFailure(row({ extra: { user_aborted_after_dispatch: true, review: { opus_verdict: 'SKIPPED', fix_cycles: 0, failure_category: 'ABORTED' } } }))).toBe('intent-triage')
    expect(routeFailure(row({ tier: 'haiku', review: { opus_verdict: 'FAIL', failure_category: 'OUTCOME_MISS' } }))).toBe('task-budgeting')
    expect(routeFailure(row({ review: { opus_verdict: 'FAIL', failure_category: 'OUTCOME_MISS' } }))).toBe('board-orchestration')
    expect(routeFailure(row({ review: { failure_category: 'MERGE_CONFLICT' } }))).toBe('board-orchestration')
    for (const category of ['CONTEXT_CAP', 'NEED_CONTEXT', 'VERIFY_FAIL'] as const) expect(routeFailure(row({ review: { failure_category: category } }))).toBe('task-budgeting')
  })

  it('scrubText: each pattern on its own', () => {
    const context = { repoRoots: ['/work/repo'], home: '/home/dev', secrets: [] }
    expect(scrubText('/work/repo/src/a.ts and /work/repository', context)).toBe('<REPO_ROOT>/src/a.ts and /work/repository')
    expect(scrubText('/home/dev/.ssh/id', context)).toBe('<HOME>/.ssh/id')
    expect(scrubText('see /tmp/x-1/y.log.', context)).toBe('see <TMP_PATH>')
    expect(scrubText('GITHUB_TOKEN=abc123 SECRET_thing=\'q w\'', context)).toBe('GITHUB_TOKEN=<REDACTED_SECRET> SECRET_thing=<REDACTED_SECRET>')
    expect(scrubText('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA', context)).toBe('<REDACTED_SECRET>')
    expect(scrubText('mail a.b+c@d.example.org', context)).toBe('mail <EMAIL>')
  })
})

// ---------------------------------------------------------------------------------------------
// Step 5: the committed eval suites

describe('committed skill-creator eval suites', () => {
  const expected: Record<string, number> = { 'task-budgeting': 7, 'board-orchestration': 6, 'intent-triage': 8, 'engineering-craft': 5 }

  it('all four validate: 7 + 6 + 8 + 5 = 26 unique cases with text assertions, machine checks and baseline metadata', () => {
    const names = new Set<string>()
    let total = 0
    for (const [skill, count] of Object.entries(expected)) {
      const suite = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'skills', skill, 'evals', 'evals.json'), 'utf8')) as EvalSuite
      const check = validateEvalSuite(suite)
      expect(check.ok ? [] : check.errors).toEqual([])
      expect(suite.skill_name).toBe(skill)
      const frontmatter = /^---\nname: ([a-z-]+)$/m.exec(readFileSync(join(PLUGIN_ROOT, 'skills', skill, 'SKILL.md'), 'utf8'))
      expect(frontmatter?.[1]).toBe(skill)
      expect(suite.metadata).toMatchObject({ skill_version: '0.1.0', baseline_score: expect.any(Number), target_score: expect.any(Number) })
      expect(suite.evals).toHaveLength(count)
      expect(suite.evals.map(item => item.id)).toEqual(Array.from({ length: count }, (_, i) => i + 1))
      for (const item of suite.evals) {
        names.add(`${skill}/${item.name}`)
        // skill-creator's reader: `assertions` are plain strings (one grader each); no `expectations` duplicate them.
        expect(item.assertions.length).toBeGreaterThan(0)
        for (const text of item.assertions) expect(typeof text).toBe('string')
        expect(item).not.toHaveProperty('expectations')
        expect(item.machine_checks.length).toBeGreaterThan(0)
      }
      total += suite.evals.length
    }
    expect(total).toBe(26)
    expect(names.size).toBe(26)
  })

  it('the pinned numbers in the suites match the budget policy', () => {
    const text = readFileSync(join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'evals', 'evals.json'), 'utf8')
    expect(text).toContain(String(policy.sonnet.maxInitial))
    expect(text).toContain(String(policy.haiku.maxInitial))
    expect(text).toContain(String(policy.haiku.softCap))
    const board = readFileSync(join(PLUGIN_ROOT, 'skills', 'board-orchestration', 'evals', 'evals.json'), 'utf8')
    expect(JSON.parse(board).evals[0].machine_checks.find((a: { id: string }) => a.id === 'closed-path').expected).toEqual(['T-01', 'T-02', 'T-03', 'T-01'])
  })

  it('validateEvalSuite fails closed', () => {
    const good = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'skills', 'board-orchestration', 'evals', 'evals.json'), 'utf8')) as EvalSuite
    const errors = (value: unknown) => (validateEvalSuite(value) as { errors?: string[] }).errors?.join(' ') ?? ''
    expect(errors({ ...good, evals: [good.evals[1], good.evals[0]] })).toContain('ids run 1..N')
    expect(errors({ ...good, evals: good.evals.map((item, i) => (i === 1 ? { ...item, name: good.evals[0]?.name } : item)) })).toContain('duplicate')
    expect(errors({ ...good, evals: [{ ...good.evals[0], assertions: [] }] })).toContain('must not be empty')
    expect(errors({ ...good, evals: [{ ...good.evals[0], machine_checks: [] }] })).toContain('must not be empty')
    expect(errors({ ...good, evals: [{ ...good.evals[0], assertions: [{ id: 'x', type: 'tool_called', target: 't', expected: true }] }] })).toContain('$.evals[0].assertions[0]')
    expect(errors({ ...good, evals: [{ ...good.evals[0], assertions: ['too short'] }] })).toContain('$.evals[0].assertions[0]')
    expect(errors({ ...good, evals: [{ ...good.evals[0], machine_checks: [{ id: 'x', type: 'vibes', target: 't', expected: true }] }] })).toContain('expected one of')
    expect(errors({ ...good, evals: [{ ...good.evals[0], expectations: ['The output includes X.'] }] })).toContain('unknown field')
    expect(errors({ ...good, metadata: { ...good.metadata, target_score: 0.1 } })).toContain('below baseline_score')
    expect(errors({ ...good, extra: true })).toContain('unknown field')
  })
})
