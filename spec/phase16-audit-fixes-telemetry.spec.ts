// v0.1.16 audit block P1-9 (+ P1-9-fix): every terminal mission outcome reaches outcomes.jsonl as one
// mission-level row per run, the fields measure what their names say, and readers surface the rows.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { validateMissionOutcome, validateTelemetryOutcome } from '../shared/schemas'
import type { MissionOutcome, SpecCard, TaskPacket } from '../shared/schemas'
import { analyzeTelemetry, renderMarkdown } from '../supervisor/analyze-telemetry'
import { readBoard } from '../supervisor/board-store'
import { renderRunReport } from '../supervisor/html-report'
import { mineLintProposals } from '../supervisor/mine-lints'
import { failureCodeOf } from '../supervisor/swarm-engine'
import { outcomesPath, readTelemetryOutcomes, summarizeFpy } from '../supervisor/telemetry'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, engineFor, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const setup = () => {
  const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
  const mission = missionOf(anchorOf(['OC-1'], []))
  const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]
  return { repo, mission, cands }
}
const missionRows = (root: string): MissionOutcome[] => readTelemetryOutcomes(outcomesPath(root)).missions
const allMissionLines = (root: string): MissionOutcome[] =>
  readFileSync(outcomesPath(root), 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.record_kind === 'mission') as unknown as MissionOutcome[]
/** The orchestrator share of the board ledger, on the attempt rows' total_billed_tokens basis (all four counts). */
const orchLedger = (run: { board: { agent_ledger: { role: string; fresh_input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; output_tokens: number }[] } }): number =>
  run.board.agent_ledger.filter(entry => entry.role === 'orchestrator').reduce((sum, e) => sum + e.fresh_input_tokens + e.cache_read_input_tokens + e.cache_creation_input_tokens + e.output_tokens, 0)

// ---- the limiter fixtures (copied from the Michelin spec): a one-way door that gatefixes or passes first time
// A one-way door that passes every gate: the limiter task, fully pinned by node:test.
const VERIFY = 'node --test test/*.test.js'
const LIMITER_BASE = ['export function createBucket(capacity = 10) {', '  return { capacity, tokens: capacity }', '}', ''].join('\n')
const LIMITER_TAKE = [
  LIMITER_BASE.trimEnd(),
  '',
  'export function take(bucket, cost = 1) {',
  "  if (cost < 0) throw new RangeError('cost must be non-negative')",
  '  if (cost === 0) return true',
  '  if (bucket.tokens >= cost) {',
  '    bucket.tokens = bucket.tokens - cost',
  '    return true',
  '  }',
  '  return false',
  '}',
  '',
].join('\n')
const testFile = (body: string[]): string =>
  ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { createBucket, take } from '../src/rate-limiter.js'", '', ...body, ''].join('\n')
const TAKE_BOUNDARY_ONLY = testFile([
  "test('take spends the last token exactly at capacity', () => {",
  '  const bucket = createBucket(3)',
  '  assert.equal(take(bucket, 3), true)',
  '  assert.equal(take(bucket, 1), false)',
  '})',
])
const TAKE_ALL_BRANCHES = testFile([
  "test('take spends the last token exactly at capacity', () => {",
  '  const bucket = createBucket(3)',
  '  assert.equal(take(bucket, 3), true)',
  '  assert.equal(bucket.tokens, 0)',
  '  assert.equal(take(bucket, 1), false)',
  '})',
  "test('a zero cost always passes, even on an empty bucket', () => {",
  '  const bucket = createBucket(0)',
  '  assert.equal(take(bucket, 0), true)',
  '})',
  "test('a negative cost is a RangeError', () => {",
  '  assert.throws(() => take(createBucket(), -1), RangeError)',
  '})',
])
const limiterRepo = () =>
  repoWith({
    'package.json': '{ "name": "limiter", "private": true, "type": "module" }\n',
    'src/rate-limiter.js': LIMITER_BASE,
    'test/rate-limiter.test.js': ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { createBucket } from '../src/rate-limiter.js'", '', "test('createBucket defaults to a capacity of 10', () => {", '  assert.equal(createBucket().capacity, 10)', '})', ''].join('\n'),
  })
const LIMITER_CARD: SpecCard = {
  why: 'Callers need take() to spend bucket tokens.',
  playbook: 'bugfix',
  door_type: 'one_way',
  verbatim_literals: [],
  boundary_matrix: [{ case: 'zero cost', input: 'cost=0', expected: 'true' }],
  error_partition: ['negative cost: RangeError', 'otherwise: false'],
}
const limiterPlan = (card?: SpecCard) => (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'take() exported from src/', ...(card === undefined ? {} : { spec_card: card }) } as never])
const limiterWorker = (assumptions: string[], fixedFirst: boolean) => (req: AgentTransportRequest): Partial_ => {
  const tests = fixedFirst || req.agentRunId.endsWith('-gatefix') ? TAKE_ALL_BRANCHES : TAKE_BOUNDARY_ONLY
  writeText(join(req.cwd, 'src/rate-limiter.js'), LIMITER_TAKE)
  writeText(join(req.cwd, 'test/take.test.js'), tests)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: ['src/rate-limiter.js', 'test/take.test.js'], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented', ...(assumptions.length === 0 ? {} : { assumptions }) } }
}

const BAD_CARD: SpecCard = { ...LIMITER_CARD, error_partition: ['negative cost: RangeError'] }
const limiterMission = (id = 'csv-export') => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]), { mission_id: id })

/** Refuses plan_waves twice with a PLAN_CHECK_* card, once with a bad receipt, then plans (or gives up). */
const refusedThenPlan =
  (finish: 'plan' | 'give-up') =>
  async (req: AgentTransportRequest): Promise<Partial_> => {
    const tools = req.orchestrator
    if (tools === undefined) throw new Error('no orchestrator tools')
    const attempt = async (card: SpecCard): Promise<void> => {
      try {
        await planVia(req, [{ ...cand('T1', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'take() exported from src/', spec_card: card } as never])
      } catch {
        // refused, as the engine reports it to the model
      }
    }
    await attempt(BAD_CARD)
    await attempt(BAD_CARD)
    try {
      await tools.planWaves([{ ...cand('T1'), receipt_hash: 'not-a-receipt' }])
    } catch {
      // a receipt refusal is not a plan-check refusal
    }
    if (finish === 'give-up') return { packet: { status: 'BLOCKED', reason: 'could not plan' } }
    return limiterPlan(LIMITER_CARD)(req)
  }

const fpyOf = (root: string, id: string) => summarizeFpy(readTelemetryOutcomes(outcomesPath(root)).rows.filter(row => row.mission_id === id))

describe('P1-9: mission-level terminal rows in outcomes.jsonl', () => {
  it('P1-9a: a clean DONE mission writes exactly 1 row; every field is pinned (fpy 1, rework 0, orch_tokens = ledger, run_seq 1)', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const rows = missionRows(repo.root)
    expect(allMissionLines(repo.root)).toHaveLength(1)
    expect(rows).toHaveLength(1)
    // the orchestrator's one run bills 1,000 + 4,000 + 500 + 300 (all four counts, as total_billed_tokens does)
    expect(rows[0]).toEqual({ record_kind: 'mission', mission_id: 'csv-export', recorded_at: rows[0]?.recorded_at, run_seq: 1, terminal_status: 'DONE', failure_code: null, plan_check_rejections: 0, orch_tokens: 5_800, first_pass_yield: 1, rework_tokens: 0 })
    expect(orchLedger(run)).toBe(5_800)
    const read = readTelemetryOutcomes(outcomesPath(repo.root))
    expect([read.malformed_lines, read.rows.length]).toEqual([0, 1])
  })

  it('P1-9a2: a gatefix DONE mission records first_pass_yield 0 and the gatefix tokens as rework_tokens', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], false) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'DONE', first_pass_yield: 0, rework_tokens: 5_800, run_seq: 1 })
    expect(rows[0]?.rework_tokens).toBe(Math.round(fpyOf(repo.root, 'csv-export').rework_tokens))
  })

  it("P1-9a3: the FPY and rework fields cover this mission's task rows only, never another mission's", { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const first = await runMission(repo, limiterMission('other-mission'), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], false) }))
    expect(first.result.status, first.result.reason).toBe('DONE')
    const second = await runMission(repo, limiterMission('csv-export'), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    expect(second.result.status, second.result.reason).toBe('DONE')
    const mine = missionRows(repo.root).find(row => row.mission_id === 'csv-export')
    expect(mine).toMatchObject({ first_pass_yield: 1, rework_tokens: 0, run_seq: 1 })
    expect(missionRows(repo.root).find(row => row.mission_id === 'other-mission')).toMatchObject({ first_pass_yield: 0, rework_tokens: 5_800 })
  })

  it('P1-9b: plan_check_rejections counts PLAN_CHECK_* refusals only: 2 plan-check refusals + 1 receipt refusal => 2 (PLAN_NOT_WRITTEN)', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    expect(run.result.status).toBe('BLOCKED')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'BLOCKED', failure_code: 'PLAN_NOT_WRITTEN', first_pass_yield: null, plan_check_rejections: 2, rework_tokens: 0, run_seq: 1 })
    expect(rows[0]?.orch_tokens).toBe(orchLedger(run))
    expect(readTelemetryOutcomes(outcomesPath(repo.root)).rows).toHaveLength(0)
  })

  it('P1-9b2: a receipt refusal alone is not a plan-check rejection (0)', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        try {
          await req.orchestrator?.planWaves([{ ...cands[0], receipt_hash: 'not-a-receipt' }])
        } catch {
          // refused
        }
        return { packet: { status: 'BLOCKED', reason: 'could not plan' } }
      },
    })
    await runMission(repo, mission, transport)
    expect(missionRows(repo.root)[0]).toMatchObject({ terminal_status: 'BLOCKED', plan_check_rejections: 0 })
  })

  it('P1-9c: a mission whose task FAILED writes 1 mission row matching the engine result', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    const run = await runMission(repo, mission, new ScriptedTransport({ orchestrator: req => planVia(req, cands), worker: () => ({ outcome: 'FAILED' }) }))
    expect(['FAILED', 'BLOCKED']).toContain(run.result.status)
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.terminal_status).toBe(run.result.status)
    expect(rows[0]?.failure_code).toBe(failureCodeOf(run.result.reason ?? ''))
    expect(rows[0]?.first_pass_yield).not.toBeNull()
    expect(rows[0]?.orch_tokens).toBe(orchLedger(run))
  })

  it('P1-9d: a thrown engine error still writes 1 mission row and never changes the mission result', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands) })
    const events: never[] = []
    const engine = engineFor(repo, transport, events)
    ;(engine as unknown as { runWaves: () => Promise<void> }).runWaves = async () => {
      throw new Error('boom')
    }
    const result = await engine.runMission(mission)
    expect(result.status).toBe('BLOCKED')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'BLOCKED', failure_code: 'INTERNAL_ERROR' })
  })

  it('P1-9e: an unwritable telemetry dir does not change the mission result', { timeout: SLOW }, async () => {
    const { repo, mission } = setup()
    repo.write('.swarm/telemetry', 'a file where the telemetry dir should be\n')
    const transport = new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'BLOCKED', reason: 'no plan' } }) })
    const run = await runMission(repo, mission, transport)
    expect(run.result.status).toBe('BLOCKED')
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN/)
  })

  it('P1-9f: readers treat mission rows as neither malformed nor attempts', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    const path = outcomesPath(repo.root)
    const lines = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(lines.filter(line => line.record_kind === 'mission')).toHaveLength(1)
    for (const line of lines) {
      if (line.record_kind === 'mission') {
        expect(validateMissionOutcome(line).ok).toBe(true)
        expect(validateTelemetryOutcome(line).ok).toBe(false)
      } else expect(validateTelemetryOutcome(line).ok).toBe(true)
    }
    const read = readTelemetryOutcomes(path)
    expect([read.malformed_lines, read.rows.length, read.missions.length]).toEqual([0, 1, 1])
    expect(() => mineLintProposals(repo.root)).not.toThrow()
    // A corrupt mission row is still reported as malformed.
    writeFileSync(path, `${readFileSync(path, 'utf8')}${JSON.stringify({ record_kind: 'mission', mission_id: 'x' })}\n`)
    expect(readTelemetryOutcomes(path).malformed_lines).toBe(1)
  })

  it('P1-9g: an ABORTED mission writes 1 ABORTED row with failure_code ABORTED', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    let engine: ReturnType<typeof engineFor> | undefined
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, cands),
      worker: async req => {
        writeText(join(req.cwd, 'src/a.ts'), 'export const a = "half done"\n')
        engine?.abort()
        await new Promise(resolve => (req.signal?.aborted === true ? resolve(undefined) : req.signal?.addEventListener('abort', resolve)))
        return { outcome: 'ABORTED' }
      },
    })
    engine = engineFor(repo, transport, [])
    const result = await engine.runMission(mission)
    expect(result.status).toBe('ABORTED')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'ABORTED', failure_code: 'ABORTED', run_seq: 1 })
  })

  it('P1-9h: a NEEDS_USER mission writes 1 NEEDS_USER row', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/vote.mjs': 'export function canVote(age) {\n  return true\n}\n' })
    const t1 = { ...cand('T1', { edit_targets: ['src/vote.mjs'], verify_cmd: 'true', produces_proofs: ['PR-1', 'PR-2'] }), task_mode: 'refactor' }
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }, { id: 'PR-2', cmd: 'git diff src/vote.mjs', type: 'manual_check' }])
    const mission = missionOf(anchor, { goal: 'Add a comment to canVote, no verification', verification_mode: 'disabled' })
    const worker = (req: AgentTransportRequest): Partial_ => {
      writeText(join(req.cwd, 'src/vote.mjs'), '// Everyone may vote.\nexport function canVote(age) {\n  return true\n}\n')
      const task = req.task as TaskPacket
      return { packet: { status: 'DONE', files_changed: ['src/vote.mjs'], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
    }
    const run = await runMission(repo, mission, new ScriptedTransport({ orchestrator: req => planVia(req, [t1] as never), worker }))
    expect(run.result.status, run.result.reason).toBe('NEEDS_USER')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'NEEDS_USER', run_seq: 1 })
    expect(rows[0]?.failure_code).toBe(failureCodeOf(run.result.reason ?? ''))
  })
})

describe('P1-9-fix F2/F5: setup-time BLOCKED outcomes and re-runs', () => {
  const giveUp = () => new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'BLOCKED', reason: 'no plan' } }) })

  it('P1-9i: re-running a BLOCKED mission (STAGING_BRANCH_EXISTS) writes a second row, run_seq 2, with the earlier rejections carried', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const first = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    expect(first.result.status).toBe('BLOCKED')
    await expect(runMission(repo, limiterMission(), giveUp())).rejects.toMatchObject({ code: 'STAGING_BRANCH_EXISTS' })
    const lines = allMissionLines(repo.root)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ run_seq: 1, failure_code: 'PLAN_NOT_WRITTEN', plan_check_rejections: 2 })
    expect(lines[1]).toMatchObject({ run_seq: 2, terminal_status: 'BLOCKED', failure_code: 'STAGING_BRANCH_EXISTS', plan_check_rejections: 2, orch_tokens: lines[0]?.orch_tokens })
    // readers keep the latest run per mission
    const read = readTelemetryOutcomes(outcomesPath(repo.root))
    expect(read.missions).toHaveLength(1)
    expect(read.missions[0]?.run_seq).toBe(2)
    expect(read.mission_runs).toHaveLength(2)
  })

  it('P1-9j: a setup error after the board exists (EEXIST at .swarm/wt) writes a BLOCKED row; BOARD_EXISTS for the next mission writes none', { timeout: SLOW }, async () => {
    const { repo, mission } = setup()
    repo.write('.swarm/wt', 'a file where the worktree dir should be\n')
    await expect(runMission(repo, mission, giveUp())).rejects.toBeDefined()
    const rows = allMissionLines(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'BLOCKED', failure_code: 'INTERNAL_ERROR', run_seq: 1, first_pass_yield: null, orch_tokens: 0 })
    // the board is left behind (APPROVED): a second mission is refused before it starts, and writes no row
    await expect(runMission(repo, missionOf(anchorOf(['OC-1'], []), { mission_id: 'second-mission' }), giveUp())).rejects.toMatchObject({ code: 'BOARD_EXISTS' })
    expect(allMissionLines(repo.root)).toHaveLength(1)
    expect(existsSync(outcomesPath(repo.root))).toBe(true)
  })
})

describe('P1-9-fix F1/F7: readers surface mission rows', () => {
  const blockedRepo = async (): Promise<TempRepo> => {
    const repo = limiterRepo()
    await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    return repo
  }

  it('P1-9k: analyze-telemetry reports a blocked-only mission (never "No telemetry yet") and the line accounting adds up', { timeout: SLOW }, async () => {
    const repo = await blockedRepo()
    const report = analyzeTelemetry({ repo: repo.root })
    expect(report.total_records).toBe(0)
    expect(report.missions).toMatchObject({ total: 1, by_status: { BLOCKED: 1 }, by_failure_code: { PLAN_NOT_WRITTEN: 1 }, plan_check_rejections: 2, first_pass_yield: null })
    expect(report.mission_rows).toBe(1)
    const md = renderMarkdown(report)
    expect(md).not.toContain('No telemetry yet')
    expect(md).toContain('PLAN_NOT_WRITTEN')
    expect(md).toContain('1 mission row(s)')
    expect(report.raw_lines).toBe((report.total_records ?? 0) + (report.duplicates_dropped ?? 0) + (report.mission_rows ?? 0) + report.malformed_lines)
  })

  it('P1-9l: analyze-telemetry mission FPY and counts cover DONE and BLOCKED missions together', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    await runMission(repo, limiterMission('m-clean'), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    await runMission(repo, limiterMission('m-blocked'), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    const report = analyzeTelemetry({ repo: repo.root })
    expect(report.missions).toMatchObject({ total: 2, by_status: { DONE: 1, BLOCKED: 1 }, plan_check_rejections: 2, first_pass_yield: 1 })
    expect(report.raw_lines).toBe(report.total_records + (report.duplicates_dropped ?? 0) + (report.mission_rows ?? 0) + report.malformed_lines)
  })

  it('P1-9m: the HTML report shows the mission outcome counts for a blocked mission with no attempt rows', { timeout: SLOW }, async () => {
    const repo = await blockedRepo()
    const rows = readTelemetryOutcomes(outcomesPath(repo.root)).missions
    const html = renderRunReport(readBoard(repo.root), [], null, undefined, [], rows)
    expect(html).toContain('First-pass yield')
    expect(html).toContain('PLAN_NOT_WRITTEN')
    expect(html).toContain('plan-check rejections')
  })
})
