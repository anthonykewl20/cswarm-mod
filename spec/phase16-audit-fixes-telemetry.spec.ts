// v0.1.16 audit block P1-9 (+ P1-9-fix): every terminal mission outcome reaches outcomes.jsonl as one
// mission-level row per run, the fields measure what their names say, and readers surface the rows.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { validateMissionOutcome, validateTelemetryOutcome } from '../shared/schemas'
import type { MissionOutcome, SpecCard, TaskPacket } from '../shared/schemas'
import { analyzeTelemetry, renderMarkdown } from '../supervisor/analyze-telemetry'
import { readBoard } from '../supervisor/board-store'
import { renderRunReport } from '../supervisor/html-report'
import { mineLintProposals } from '../supervisor/mine-lints'
import { SwarmEngine, failureCodeOf, requestAbort } from '../supervisor/swarm-engine'
import { appendMissionOutcome, outcomesPath, readTelemetryOutcomes, summarizeFpy } from '../supervisor/telemetry'
import type { AgentTransportRequest } from '../supervisor/transport'
import { PLANNER_MAX_ATTEMPTS } from '../supervisor/planner/activity'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, engineFor, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'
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
    // v0.1.17 audit: plus the run's id and its worker / all-agent tokens (orchestrator + worker + reviewer, 5,800 each)
    expect(rows[0]).toEqual({ record_kind: 'mission', mission_id: 'csv-export', recorded_at: rows[0]?.recorded_at, run_seq: 1, terminal_status: 'DONE', failure_code: null, plan_check_rejections: 0, orch_tokens: 5_800, first_pass_yield: 1, rework_tokens: 0, run_id: run.board.run_id, worker_tokens: 5_800, total_tokens: run.board.agent_ledger.reduce((sum, entry) => sum + entry.total_tokens, 0) })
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

  // #232: planning that wrote no plan runs K = 3 attempts, then ends NEEDS_USER PLAN_NEEDS_USER.
  it('P1-9b: plan_check_rejections counts PLAN_CHECK_* refusals only: 3 attempts x (2 plan-check refusals + 1 receipt refusal) => 6 (PLAN_NEEDS_USER)', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    expect(run.result.status).toBe('NEEDS_USER')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'NEEDS_USER', failure_code: 'PLAN_NEEDS_USER', first_pass_yield: null, plan_check_rejections: 2 * PLANNER_MAX_ATTEMPTS, rework_tokens: 0, run_seq: 1 })
    expect(rows[0]?.orch_tokens).toBe(orchLedger(run))
    expect(rows[0]?.orch_tokens).toBe(5_800 * PLANNER_MAX_ATTEMPTS)
    expect(readTelemetryOutcomes(outcomesPath(repo.root)).rows).toHaveLength(0)
    // Live Suite 2: each refusal is on the board with its codes, so a lost orch turn can be audited.
    const refusals = planRefusalDecisions(repo.root)
    expect(refusals).toHaveLength(2 * PLANNER_MAX_ATTEMPTS)
    for (const text of refusals) expect(text).toMatch(/^PLAN_CHECK_REFUSED: \S+ PLAN_CHECK_[A-Z_]+/)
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
    expect(missionRows(repo.root)[0]).toMatchObject({ terminal_status: 'NEEDS_USER', failure_code: 'PLAN_NEEDS_USER', plan_check_rejections: 0 })
    expect(planRefusalDecisions(repo.root)).toEqual([])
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
    expect(run.result.status).toBe('NEEDS_USER')
    expect(run.result.reason).toMatch(/^PLAN_NEEDS_USER/)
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
    expect(rows[0]?.failure_code).toBe('MANUAL_CHECKS')
  })
})

describe('P1-9-fix F2/F5: setup-time BLOCKED outcomes and re-runs', () => {
  const giveUp = () => new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'BLOCKED', reason: 'no plan' } }) })

  it('P1-9i: re-running a NEEDS_USER planning-stop 0-commit mission (v0.1.17 audit: no STAGING_BRANCH_EXISTS) writes a second row, run_seq 2, rejections carried, its own tokens only', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const first = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    expect(first.result.status).toBe('NEEDS_USER')
    const second = await runMission(repo, limiterMission(), giveUp())
    expect(second.result.status).toBe('NEEDS_USER')
    const lines = allMissionLines(repo.root)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ run_seq: 1, failure_code: 'PLAN_NEEDS_USER', plan_check_rejections: 2 * PLANNER_MAX_ATTEMPTS })
    expect(lines[1]).toMatchObject({ run_seq: 2, terminal_status: 'NEEDS_USER', failure_code: 'PLAN_NEEDS_USER', plan_check_rejections: 2 * PLANNER_MAX_ATTEMPTS, orch_tokens: 5_800 * PLANNER_MAX_ATTEMPTS, run_id: second.board.run_id })
    // readers keep the latest run per mission
    const read = readTelemetryOutcomes(outcomesPath(repo.root))
    expect(read.missions).toHaveLength(1)
    expect(read.missions[0]?.run_seq).toBe(2)
    expect(read.mission_runs).toHaveLength(2)
  })

  it('P1-9j: a setup error after the board exists (EEXIST at .swarm/wt) writes a BLOCKED row and ends the board BLOCKED; the next mission archives it and starts', { timeout: SLOW }, async () => {
    const { repo, mission } = setup()
    repo.write('.swarm/wt', 'a file where the worktree dir should be\n')
    await expect(runMission(repo, mission, giveUp())).rejects.toBeDefined()
    const rows = allMissionLines(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'BLOCKED', failure_code: 'INTERNAL_ERROR', run_seq: 1, first_pass_yield: null, orch_tokens: 0 })
    // v0.1.17 live (run 17): the board ends BLOCKED, never an APPROVED orphan; the next mission
    // archives it and starts (here it meets the same planted file and writes its own BLOCKED row).
    expect(JSON.parse(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')).status).toBe('BLOCKED')
    await expect(runMission(repo, missionOf(anchorOf(['OC-1'], []), { mission_id: 'second-mission' }), giveUp())).rejects.not.toMatchObject({ code: 'BOARD_EXISTS' })
    expect(allMissionLines(repo.root)).toHaveLength(2)
    expect(existsSync(outcomesPath(repo.root))).toBe(true)
  })
})

describe('P1-9-fix F1/F7: readers surface mission rows', () => {
  const blockedRepo = async (): Promise<TempRepo> => {
    const repo = limiterRepo()
    await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    return repo
  }

  it('P1-9k: analyze-telemetry reports a planning-stop-only (NEEDS_USER) mission (never "No telemetry yet") and the line accounting adds up', { timeout: SLOW }, async () => {
    const repo = await blockedRepo()
    const report = analyzeTelemetry({ repo: repo.root })
    expect(report.total_records).toBe(0)
    expect(report.missions).toMatchObject({ total: 1, by_status: { NEEDS_USER: 1 }, by_failure_code: { PLAN_NEEDS_USER: 1 }, plan_check_rejections: 2 * PLANNER_MAX_ATTEMPTS, first_pass_yield: null })
    expect(report.mission_rows).toBe(1)
    const md = renderMarkdown(report)
    expect(md).not.toContain('No telemetry yet')
    expect(md).toContain('PLAN_NEEDS_USER')
    expect(md).toContain('1 mission row(s)')
    expect(report.raw_lines).toBe((report.total_records ?? 0) + (report.duplicates_dropped ?? 0) + (report.mission_rows ?? 0) + report.malformed_lines)
  })

  it('P1-9l: analyze-telemetry mission FPY and counts cover DONE and NEEDS_USER missions together', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    await runMission(repo, limiterMission('m-clean'), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    await runMission(repo, limiterMission('m-blocked'), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    const report = analyzeTelemetry({ repo: repo.root })
    expect(report.missions).toMatchObject({ total: 2, by_status: { DONE: 1, NEEDS_USER: 1 }, plan_check_rejections: 2 * PLANNER_MAX_ATTEMPTS, first_pass_yield: 1 })
    expect(report.raw_lines).toBe(report.total_records + (report.duplicates_dropped ?? 0) + (report.mission_rows ?? 0) + report.malformed_lines)
  })

  it('P1-9m: the HTML report shows the mission outcome counts for a NEEDS_USER planning-stop mission with no attempt rows', { timeout: SLOW }, async () => {
    const repo = await blockedRepo()
    const rows = readTelemetryOutcomes(outcomesPath(repo.root)).missions
    const html = renderRunReport(readBoard(repo.root), [], null, undefined, [], rows)
    expect(html).toContain('First-pass yield')
    expect(html).toContain('PLAN_NEEDS_USER')
    expect(html).toContain('plan-check rejections')
  })
})

// ---- P1-9 fix2: row before report, abort row, all-run FPY, real stop code, validator cross-checks, torn line

const reportOf = (root: string): string => readFileSync(join(root, '.swarm', 'report.html'), 'utf8')
const freshRun = (repo: TempRepo, id = 'csv-export'): void => {
  // The first run leaves its staging branch; a re-run of the same mission id needs it gone.
  repo.git('branch', '-D', `swarm/${id}`)
}
const MANUAL = async (): Promise<{ repo: TempRepo; run: Awaited<ReturnType<typeof runMission>> }> => {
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
  return { repo, run }
}
const goodRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ record_kind: 'mission', mission_id: 'csv-export', recorded_at: '2026-12-12T10:00:00.000Z', run_seq: 1, terminal_status: 'BLOCKED', failure_code: 'PLAN_NOT_WRITTEN', plan_check_rejections: 0, orch_tokens: 0, first_pass_yield: null, rework_tokens: 0, ...over })

describe('P1-9 fix2 F1: the mission row is written before report.html', () => {
  it('P1-9n: report.html of a NEEDS_USER planning-stop run shows its mission row; of a DONE re-run shows the DONE run 2, not the stale NEEDS_USER one', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const first = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    expect(first.result.status).toBe('NEEDS_USER')
    expect(reportOf(repo.root)).toContain('Mission outcome: <b>NEEDS_USER</b> (<code>PLAN_NEEDS_USER</code>) · run 1 · 6 plan-check rejections')
    freshRun(repo)
    const second = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    expect(second.result.status, second.result.reason).toBe('DONE')
    const html = reportOf(repo.root)
    expect(html).toContain('Mission outcome: <b>DONE</b> · run 2 · 6 plan-check rejections')
    expect(html).not.toContain('<b>NEEDS_USER</b>')
  })

  it('P1-9n2: a DONE run and a NEEDS_USER run show their own mission line in the file; another mission\'s row never appears', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    await appendMissionOutcome(repo.root, goodRow({ mission_id: 'other-mission', failure_code: 'OTHER_MISSION_CODE' }) as unknown as MissionOutcome)
    const run = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const html = reportOf(repo.root)
    expect(html).toContain('Mission outcome: <b>DONE</b> · run 1 · 0 plan-check rejections · orchestrator 5.8k · mission FPY (this run) 100.0%')
    expect(html).toContain('First-pass yield')
    expect(html).not.toContain('OTHER_MISSION_CODE')
    const manual = await MANUAL()
    expect(manual.run.result.status).toBe('NEEDS_USER')
    expect(reportOf(manual.repo.root)).toContain('Mission outcome: <b>NEEDS_USER</b> (<code>MANUAL_CHECKS</code>) · run 1')
  })
})

describe('P1-9 fix2 F2: an abort outside supervise() writes one ABORTED row', () => {
  it('P1-9o: NEEDS_USER then requestAbort => refused (#4, audit F17): no ABORTED row, the board keeps NEEDS_USER', { timeout: SLOW }, async () => {
    const { repo, run } = await MANUAL()
    expect(run.result.status).toBe('NEEDS_USER')
    expect(allMissionLines(repo.root)).toHaveLength(1)
    const before = allMissionLines(repo.root)
    await expect(requestAbort(repo.root)).rejects.toMatchObject({ code: 'ABORT_REFUSED', message: expect.stringContaining('NEEDS_USER') })
    expect(allMissionLines(repo.root)).toEqual(before)
    expect(missionRows(repo.root)[0]?.terminal_status).toBe('NEEDS_USER')
    expect(readBoard(repo.root).status).toBe('NEEDS_USER')
  })

  it('P1-9o2: an orphaned ACTIVE board (no row yet) aborted from outside writes its first ABORTED row with the board\'s orchestrator tokens added', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) })
    const engine = engineFor(repo, transport, [])
    ;(engine as unknown as { runWaves: () => Promise<void> }).runWaves = async () => undefined
    await engine.runMission(limiterMission())
    expect(readBoard(repo.root).status).toBe('APPROVED')
    expect(existsSync(outcomesPath(repo.root))).toBe(false)
    await requestAbort(repo.root)
    const lines = allMissionLines(repo.root)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ terminal_status: 'ABORTED', failure_code: 'ABORTED', run_seq: 1, orch_tokens: 5_800 })
  })
})

describe('P1-9 fix2 F3 (v0.1.17 audit: per run): FPY, rework and tokens are the run\'s own', () => {
  it('P1-9p: a gatefix run then a clean re-run: run 2 reports its own FPY 1/1, no rework and its own tokens', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const first = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], false) }))
    expect(first.result.status, first.result.reason).toBe('DONE')
    freshRun(repo)
    const second = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    expect(second.result.status, second.result.reason).toBe('DONE')
    const lines = allMissionLines(repo.root)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ run_seq: 1, first_pass_yield: 0, rework_tokens: 5_800, orch_tokens: 5_800 })
    expect(lines[1]).toMatchObject({ run_seq: 2, first_pass_yield: 1, rework_tokens: 0, orch_tokens: 5_800 })
    // the reader's per-run attempts keep both runs' task rows apart (the same record id is reused by a re-run)
    const read = readTelemetryOutcomes(outcomesPath(repo.root))
    expect(read.rows).toHaveLength(1)
  })
})

describe('P1-9 fix2 F4/F5/F6: stop code, validator cross-checks, torn line', () => {
  it('P1-9q: a NEEDS_USER run on manual checks records failure_code MANUAL_CHECKS, never BLOCKED', { timeout: SLOW }, async () => {
    const { repo, run } = await MANUAL()
    expect(run.result.status).toBe('NEEDS_USER')
    expect(missionRows(repo.root)[0]).toMatchObject({ terminal_status: 'NEEDS_USER', failure_code: 'MANUAL_CHECKS' })
    const report = analyzeTelemetry({ repo: repo.root })
    expect(report.missions?.by_failure_code).toEqual({ MANUAL_CHECKS: 1 })
  })

  it('P1-9r: validateMissionOutcome cross-checks fields: DONE needs a null code, any other status a code, FPY only with a task, run_seq >= 1, ISO recorded_at', () => {
    const ok = (over: Record<string, unknown>) => validateMissionOutcome(goodRow(over)).ok
    expect(ok({})).toBe(true)
    expect(ok({ terminal_status: 'DONE', failure_code: null, first_pass_yield: 1 })).toBe(true)
    expect(ok({ terminal_status: 'DONE', failure_code: 'PLAN_NOT_WRITTEN' })).toBe(false)
    for (const status of ['FAILED', 'BLOCKED', 'NEEDS_USER', 'ABORTED']) expect(ok({ terminal_status: status, failure_code: null }), status).toBe(false)
    expect(ok({ failure_code: 'bad code' })).toBe(false)
    for (const seq of [0, -1, -5, 1.5, '1']) expect(ok({ run_seq: seq }), String(seq)).toBe(false)
    expect(ok({ run_seq: 1 })).toBe(true)
    expect(ok({ recorded_at: 'yesterday' })).toBe(false)
    expect(ok({ orch_tokens: -1 })).toBe(false)
    expect(ok({ rework_tokens: 0.5 })).toBe(false)
    expect(ok({ plan_check_rejections: -1 })).toBe(false)
    expect(ok({ first_pass_yield: 1.5 })).toBe(false)
    expect(ok({ first_pass_yield: null, rework_tokens: 10 })).toBe(false)
  })

  it('P1-9s: a torn last line never swallows the next mission row: 1 malformed line, the row survives', async () => {
    const repo = tempRepoForRows()
    const path = outcomesPath(repo)
    await appendMissionOutcome(repo, goodRow({ mission_id: 'first-one' }) as unknown as MissionOutcome)
    appendFileSync(path, '{"record_kind":"mission","mission_id":"to')
    await appendMissionOutcome(repo, goodRow({ mission_id: 'second-one' }) as unknown as MissionOutcome)
    const read = readTelemetryOutcomes(path)
    expect(read.malformed_lines).toBe(1)
    expect(read.missions.map(row => row.mission_id)).toEqual(['first-one', 'second-one'])
    expect(readFileSync(path, 'utf8').endsWith('\n')).toBe(true)
    // a clean file gets no blank line
    await appendMissionOutcome(repo, goodRow({ mission_id: 'third-one' }) as unknown as MissionOutcome)
    expect(readFileSync(path, 'utf8').split('\n').filter(line => line === '')).toHaveLength(1)
  })
})

describe('P1-9 fix2 plants: resume, no-row refusals, analyze sums, run accounting', () => {
  it('P1-9t: runFromBoard resumes a planned board: run_seq 2 after a prior row, a new run_id, only its own tokens (the plan was run 1), DONE row written', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) })
    const first = engineFor(repo, transport, [])
    ;(first as unknown as { runWaves: () => Promise<void> }).runWaves = async () => undefined
    await first.runMission(limiterMission())
    expect(readBoard(repo.root).status).toBe('APPROVED')
    // an earlier run of this mission recorded a BLOCKED row that covered this board's 5,800 orchestrator tokens
    await appendMissionOutcome(repo.root, goodRow({ orch_tokens: 5_800, plan_check_rejections: 3 }) as unknown as MissionOutcome)
    const events: never[] = []
    const result = await engineFor(repo, transport, events).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    const lines = allMissionLines(repo.root)
    expect(lines).toHaveLength(2)
    const board = readBoard(repo.root)
    const planRun = board.agent_ledger.find(entry => entry.role === 'orchestrator')?.run_id
    expect(planRun).toBeDefined()
    expect(board.run_id).not.toBe(planRun)
    expect(lines[1]).toMatchObject({ run_seq: 2, terminal_status: 'DONE', failure_code: null, plan_check_rejections: 3, orch_tokens: 0, first_pass_yield: 1, rework_tokens: 0, run_id: board.run_id, worker_tokens: 5_800 })
  })

  it('P1-9u: BOARD_NOT_PLANNED and BOARD_NOT_RESUMABLE write no mission row', { timeout: SLOW }, async () => {
    const { repo, mission } = setup()
    repo.write('.swarm/wt', 'a file where the worktree dir should be\n')
    await expect(runMission(repo, mission, new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'BLOCKED', reason: 'x' } }) }))).rejects.toBeDefined()
    const before = allMissionLines(repo.root).length
    expect(before).toBe(1)
    // the left-behind board has no waves
    await expect(new SwarmEngine({ repoRoot: repo.root, transport: new ScriptedTransport({}) }).runFromBoard()).rejects.toMatchObject({ code: 'BOARD_NOT_PLANNED' })
    expect(allMissionLines(repo.root)).toHaveLength(before)
    const done = limiterRepo()
    const ran = await runMission(done, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    expect(ran.result.status).toBe('DONE')
    const rows = allMissionLines(done.root).length
    await expect(new SwarmEngine({ repoRoot: done.root, transport: new ScriptedTransport({}) }).runFromBoard()).rejects.toMatchObject({ code: 'BOARD_NOT_RESUMABLE' })
    expect(allMissionLines(done.root)).toHaveLength(rows)
  })

  it('P1-9v: analyze-telemetry sums orch_tokens and rework_tokens over the latest run of each mission; mission_rows counts every run', { timeout: 180_000 }, async () => {
    const repo = limiterRepo()
    await runMission(repo, limiterMission('m-gatefix'), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], false) }))
    await runMission(repo, limiterMission('m-clean'), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    freshRun(repo, 'm-clean')
    await runMission(repo, limiterMission('m-clean'), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    const report = analyzeTelemetry({ repo: repo.root })
    expect(report.mission_rows).toBe(3)
    // v0.1.17 audit: each mission's latest row carries that run's own 5,800 orchestrator tokens.
    expect(report.missions).toMatchObject({ total: 2, orch_tokens: 5_800 + 5_800, rework_tokens: 5_800, plan_check_rejections: 0, first_pass_yield: 0.5 })
    expect(report.raw_lines).toBe(report.total_records + (report.duplicates_dropped ?? 0) + (report.mission_rows ?? 0) + report.malformed_lines)
    expect(renderMarkdown(report)).toContain('Orchestrator tokens: 11600. Rework tokens: 5800.')
    expect(renderMarkdown(report)).toContain('Mission first-pass yield (latest run): 50%')
  })

  it('P1-9w: an unreadable run_seq order and a tie: the reader keeps the highest run_seq, a tie goes to the later line', () => {
    const repo = tempRepoForRows()
    const path = outcomesPath(repo)
    const lines = [goodRow({ run_seq: 3, failure_code: 'THREE_CODE' }), goodRow({ run_seq: 1, failure_code: 'ONE_CODE' }), goodRow({ run_seq: 3, failure_code: 'LATER_THREE' })]
    mkdirSyncFor(path)
    writeFileSync(path, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`)
    const read = readTelemetryOutcomes(path)
    expect(read.missions).toHaveLength(1)
    expect(read.missions[0]).toMatchObject({ run_seq: 3, failure_code: 'LATER_THREE' })
    expect(read.mission_runs).toHaveLength(3)
  })
})

describe('P1-9 fix3: abort token coverage, three runs, FPY labels', () => {
  it('P1-9x: NEEDS_USER (PLAN_NEEDS_USER, #232) then requestAbort => refused (#4, audit F17): the NEEDS_USER row stays the only one; a FAILED board\'s abort adds no row', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    expect(run.result.status).toBe('NEEDS_USER')
    const before = allMissionLines(repo.root)
    expect((before[0] as MissionOutcome).orch_tokens).toBeGreaterThan(0)
    await expect(requestAbort(repo.root)).rejects.toMatchObject({ code: 'ABORT_REFUSED', message: expect.stringContaining('NEEDS_USER') })
    expect(allMissionLines(repo.root)).toEqual(before)
    expect(readBoard(repo.root).status).toBe('NEEDS_USER')

    // An already-terminal FAILED board: the abort is a no-op that writes no second outcome row.
    const failed = setup()
    const failedRun = await runMission(failed.repo, failed.mission, new ScriptedTransport({ orchestrator: req => planVia(req, failed.cands), worker: () => ({ outcome: 'FAILED' }) }))
    expect(failedRun.result.status).toBe('FAILED')
    const failedRows = allMissionLines(failed.repo.root)
    expect(failedRows).toHaveLength(1)
    expect(await requestAbort(failed.repo.root)).toMatchObject({ status: 'FAILED', signalled: false })
    expect(allMissionLines(failed.repo.root)).toEqual(failedRows)
    expect(readBoard(failed.repo.root).status).toBe('FAILED')
  })

  it('P1-9y: a planned APPROVED board whose runFromBoard fails in setup (BLOCKED row, 5,800) then requestAbort => no double count', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) })
    const first = engineFor(repo, transport, [])
    ;(first as unknown as { runWaves: () => Promise<void> }).runWaves = async () => undefined
    await first.runMission(limiterMission())
    rmSync(join(repo.root, '.swarm', 'wt'), { recursive: true, force: true })
    repo.write('.swarm/wt', 'a file where the worktree dir should be\n')
    await expect(engineFor(repo, transport, []).runFromBoard()).rejects.toBeDefined()
    const lines = allMissionLines(repo.root)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ terminal_status: 'BLOCKED', orch_tokens: 5_800 })
    rmSync(join(repo.root, '.swarm', 'wt'), { force: true })
    await requestAbort(repo.root)
    const after = allMissionLines(repo.root)
    expect(after).toHaveLength(2)
    expect(after[1]).toMatchObject({ terminal_status: 'ABORTED', run_seq: 2, orch_tokens: 5_800 })
  })

  it('P1-9z: three runs of one mission: run_seq 1, 2, 3 (the base is the highest prior run_seq)', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: refusedThenPlan('give-up') }))
    freshRun(repo)
    const second = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], false) }))
    expect(second.result.status, second.result.reason).toBe('DONE')
    freshRun(repo)
    const third = await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    expect(third.result.status, third.result.reason).toBe('DONE')
    const lines = allMissionLines(repo.root)
    expect(lines.map(line => line.run_seq)).toEqual([1, 2, 3])
    expect(reportOf(repo.root)).toContain('· run 3 ·')
  })

  it('P1-9aa: report.html labels the mission FPY "this run" and the per-task FPY "latest run"', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], false) }))
    freshRun(repo)
    await runMission(repo, limiterMission(), new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) }))
    const html = reportOf(repo.root)
    expect(html).toContain('mission FPY (this run) 100.0%')
    expect(html).toContain('FPY <b>100.0%</b> (1 of 1 task(s) done with no gatefix, no fix cycle and a first-cycle review PASS; latest run)')
  })
})

describe('P1-9 r4 F4 (v0.1.17 audit: per run): an outside abort reports the board run\'s own tokens, whatever the prior rows say (K1, K4, K5)', () => {
  /** An orphaned APPROVED board (5,800 orchestrator tokens, no row) plus one seeded prior row of the mission, dated `at(board)`. */
  const orphanWithPrior = async (orchTokens: number, at: (boardUpdatedAt: string) => string): Promise<TempRepo> => {
    const repo = limiterRepo()
    const transport = new ScriptedTransport({ orchestrator: limiterPlan(LIMITER_CARD), worker: limiterWorker([], true) })
    const engine = engineFor(repo, transport, [])
    ;(engine as unknown as { runWaves: () => Promise<void> }).runWaves = async () => undefined
    await engine.runMission(limiterMission())
    const board = readBoard(repo.root)
    expect(existsSync(outcomesPath(repo.root))).toBe(false)
    await appendMissionOutcome(repo.root, {
      record_kind: 'mission',
      mission_id: board.mission.mission_id,
      recorded_at: at(board.updated_at),
      run_seq: 1,
      terminal_status: 'BLOCKED',
      failure_code: 'PLAN_NOT_WRITTEN',
      plan_check_rejections: 0,
      orch_tokens: orchTokens,
      first_pass_yield: null,
      rework_tokens: 0,
    })
    return repo
  }
  const shift = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString()
  const abortedRow = async (repo: TempRepo): Promise<MissionOutcome> => {
    await requestAbort(repo.root)
    const lines = allMissionLines(repo.root)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toMatchObject({ terminal_status: 'ABORTED', run_seq: 2 })
    return lines[1] as MissionOutcome
  }

  it('K1: a prior row stamped at exactly board.updated_at: the ABORTED row is the board run\'s 5,800 (never 7,000 or 12,800)', { timeout: SLOW }, async () => {
    const repo = await orphanWithPrior(7_000, updatedAt => updatedAt)
    expect((await abortedRow(repo)).orch_tokens).toBe(5_800)
  })

  it('K4: a prior row stamped BEFORE the board\'s last update: 5,800, never prior 1,000 + board 5,800', { timeout: SLOW }, async () => {
    const repo = await orphanWithPrior(1_000, updatedAt => shift(updatedAt, -1))
    expect((await abortedRow(repo)).orch_tokens).toBe(5_800)
  })

  it('K5: a two-run prior of 7,000: still the board run\'s 5,800 with its run_id', { timeout: SLOW }, async () => {
    const repo = await orphanWithPrior(7_000, updatedAt => shift(updatedAt, 1))
    const row = await abortedRow(repo)
    expect(row).toMatchObject({ orch_tokens: 5_800, run_id: readBoard(repo.root).run_id })
  })
})

function tempRepoForRows(): string {
  return tempRepo({ commit: false }).root
}
function mkdirSyncFor(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
}

/** The supervisor's PLAN_CHECK_REFUSED board decisions, oldest first. */
function planRefusalDecisions(root: string): string[] {
  const board = JSON.parse(readFileSync(join(root, '.swarm', 'board.json'), 'utf8')) as { decisions: { decision: string }[] }
  return board.decisions.map(item => item.decision).filter(text => text.startsWith('PLAN_CHECK_REFUSED'))
}
