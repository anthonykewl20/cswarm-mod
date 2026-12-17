// v0.2 E10.7b (#147, design §3.8, D4): advisory precision telemetry.
//
// Every advisory plan_waves, measure and preflight emit is recorded in
// .swarm/telemetry/advisories.jsonl for the mission's run; `supervisor-cli stats` reads it against
// outcomes.jsonl and reports each rule's precision (hits / (hits + misses)) with its sample size.
// Offline: temp repos, no model, no gh, no network.

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { telemetryArtifactDir, telemetryRecordId } from '../shared/schemas'
import type { BudgetReceipt, MissionOutcome, SpecCard, TelemetryOutcome } from '../shared/schemas'
import { advisoriesPath, advisoryStats, recordAdvisories, taskAdvisories } from '../supervisor/advisory-stats'
import { main } from '../supervisor/cli'
import { measureTask } from '../supervisor/measure-task'
import { planWaves } from '../supervisor/plan-waves'
import { preflightAndHydrate } from '../supervisor/preflight'
import { buildOpusReviewerPrompt } from '../supervisor/prompts'
import { loadPolicy } from '../supervisor/support'
import { outcomesPath } from '../supervisor/telemetry'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const HEURISTIC = 'PLAN_CHECK_DROPPED_HEURISTIC_LITERAL'
const DOOR = 'PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'
const HEDGE = 'PREFLIGHT_HEDGED_PLAN'

const { policy, policyHash } = loadPolicy()

/** One worker attempt row of outcomes.jsonl ending in `status`. */
function attempt(mission: string, task: string, status: TelemetryOutcome['actual']['status']): TelemetryOutcome {
  return {
    record_id: telemetryRecordId(mission, 1, task, 0),
    mission_id: mission,
    wave: 1,
    task_id: task,
    attempt: 0,
    role: 'worker',
    ts: '2026-12-11T10:00:00.000Z',
    skill_version: policy.skill_version,
    policy_hash: policyHash,
    git_head: 'a'.repeat(40),
    tier: 'sonnet',
    model: 'claude-sonnet-5-5',
    prediction: { measured_initial: 30_000, dynamic_reserve: policy.sonnet.dynamicReserve, max_initial_allowed: policy.sonnet.maxInitial, splits_before_admit: 0, verdict: 'ADMIT', measurement_mode: 'exact_count_tokens' },
    actual: {
      peak_context: 60_000,
      turns: 2,
      max_turns: policy.sonnet.maxTurns,
      soft_cap_hit: false,
      hard_cap_hit: false,
      truncations: 0,
      blocked_reads: 0,
      status,
      verify_exit: status === 'DONE' ? 0 : 1,
      duration_ms: 1_000,
      fresh_input_tokens: 1_000,
      cache_read_input_tokens: 30_000,
      cache_creation_input_tokens: 9_000,
      output_tokens: 2_000,
      total_billed_tokens: 42_000,
      accounting_source: 'RECONCILED_MODEL_USAGE',
    },
    review: { opus_verdict: 'PASS', fix_cycles: 0, failure_category: 'NONE' },
    escalated_for_missing_spec: false,
    user_aborted_after_dispatch: false,
    artifact_dir: telemetryArtifactDir(mission, task),
  }
}

/** The terminal row of one run. */
function run(mission: string, seq: number, status: MissionOutcome['terminal_status']): MissionOutcome {
  return { record_kind: 'mission', mission_id: mission, recorded_at: '2026-12-11T11:00:00.000Z', run_seq: seq, terminal_status: status, failure_code: status === 'DONE' ? null : 'PLAN_NOT_WRITTEN', plan_check_rejections: 0, orch_tokens: 0, first_pass_yield: null, rework_tokens: 0 }
}

const advisory = (mission: string, seq: number, rule: string, task?: string) => ({ mission_id: mission, run_seq: seq, ...(task === undefined ? {} : { task_id: task }), rule_id: rule, at: '2026-12-11T09:00:00.000Z' })

function writeJsonl(path: string, rows: readonly unknown[]): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${rows.map(row => (typeof row === 'string' ? row : canonicalJson(row))).join('\n')}\n`)
}

function readRows(root: string): Record<string, unknown>[] {
  return readFileSync(advisoriesPath(root), 'utf8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => {
      const { at: _at, ...row } = JSON.parse(line) as Record<string, unknown>
      return row
    })
}

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  let out = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
  try {
    return { code: await main(args), out }
  } finally {
    vi.restoreAllMocks()
  }
}

describe('supervisor-cli stats: per-rule precision from advisories.jsonl against outcomes.jsonl', () => {
  /**
   * m1 run 1 FAILED (T1 failed, T2 done), m1 run 2 DONE (T1 done), m2 has no finished run, m3 run 1 ABORTED.
   * HEURISTIC: m1#1 T1 hit (recorded twice: counted once), m1#1 T2 miss, m1#2 T1 miss, m2#1 T1 pending.
   * HEDGE (mission-level): m1#1 hit, m1#2 miss, m3#1 void.
   */
  function fixtureRepo(): string {
    const repo = tempRepo()
    writeJsonl(outcomesPath(repo.root), [attempt('m1', 'T1', 'FAILED'), attempt('m1', 'T2', 'DONE'), run('m1', 1, 'FAILED'), attempt('m1', 'T1', 'DONE'), run('m1', 2, 'DONE'), attempt('m2', 'T1', 'FAILED'), run('m3', 1, 'ABORTED')])
    writeJsonl(advisoriesPath(repo.root), [
      advisory('m1', 1, HEURISTIC, 'T1'),
      advisory('m1', 1, HEURISTIC, 'T1'),
      advisory('m1', 1, HEURISTIC, 'T2'),
      advisory('m1', 2, HEURISTIC, 'T1'),
      advisory('m2', 1, HEURISTIC, 'T1'),
      advisory('m1', 1, HEDGE),
      advisory('m1', 2, HEDGE),
      advisory('m3', 1, HEDGE),
      '{"torn',
    ])
    return repo.root
  }

  it('--json reports hits, misses, pending, void, the sample and the precision of each rule', async () => {
    const { code, out } = await cli(['stats', '--repo', fixtureRepo(), '--json'])
    expect(code).toBe(0)
    const report = JSON.parse(out) as { ok: boolean; advisories: number; malformed_lines: number; rules: unknown[] }
    expect(report.ok).toBe(true)
    expect(report.advisories).toBe(7)
    expect(report.malformed_lines).toBe(1)
    expect(report.rules).toEqual([
      { rule_id: HEURISTIC, hits: 1, misses: 2, pending: 1, void: 0, sample: 3, precision: 1 / 3 },
      { rule_id: HEDGE, hits: 1, misses: 1, pending: 0, void: 1, sample: 2, precision: 0.5 },
    ])
  })

  it('the text report is one line per rule with its hits over its sample', async () => {
    const { code, out } = await cli(['stats', '--repo', fixtureRepo()])
    expect(code).toBe(0)
    const rows = out
      .split('\n')
      .map(line => /^([A-Z_]+) precision (\S+) \((\d+)\/(\d+)\) pending (\d+) void (\d+)$/.exec(line)?.slice(1))
      .filter(row => row !== undefined)
    expect(rows).toEqual([
      [HEURISTIC, '33.3%', '1', '3', '1', '0'],
      [HEDGE, '50.0%', '1', '2', '0', '1'],
    ])
  })

  it('a repo with no telemetry reports no rules; a missing --repo is a usage error', async () => {
    const empty = await cli(['stats', '--repo', tempRepo().root, '--json'])
    expect(empty.code).toBe(0)
    expect(JSON.parse(empty.out)).toMatchObject({ ok: true, advisories: 0, rules: [] })
    const usage = await cli(['stats'])
    expect(usage.code).not.toBe(0)
    expect(JSON.parse(usage.out)).toMatchObject({ ok: false, error: { code: 'USAGE' } })
  })
})

const HEDGE_MISSION = 'cache-hedges'
const noGh = () => {
  throw new Error('no ticket is cited: gh must not run')
}

/** A passing preflight with two hedged checks; `block` makes .swarm/telemetry a file, so nothing can be recorded. */
async function preflightCase(block: boolean, outcomes: readonly unknown[] = []) {
  const repo = tempRepo({ commit: false })
  repo.write('package.json', JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }))
  repo.write('src/cache.ts', 'export const cache = new Map()\n')
  repo.commit('init')
  if (block) repo.write('.swarm/telemetry', 'not a directory\n')
  else if (outcomes.length > 0) writeJsonl(outcomesPath(repo.root), outcomes)
  const checks = ['Serve stale data if the upstream is down', 'Return 429 if blocked by the rate limiter']
  const result = await preflightAndHydrate(repo.root, { id: HEDGE_MISSION, goal: 'Cache upstream reports', files: ['src/cache.ts'], checks, verify: ['npm test'] }, {}, { exec: noGh as never })
  return { root: repo.root, result }
}

/** An admitted two_way task on a money file, on a board naming mission ledger-fix. */
async function measureCase(block: boolean) {
  const repo = tempRepo({ commit: false })
  repo.write('packages/ledger/escrow.js', 'export function settle(a) { return a }\n')
  repo.commit('init')
  repo.write('.swarm/board.json', JSON.stringify({ mission: { mission_id: 'ledger-fix' } }))
  if (block) repo.write('.swarm/telemetry', 'not a directory\n')
  const card: SpecCard = { why: 'Escrow holds settle twice', playbook: 'bugfix', door_type: 'two_way', verbatim_literals: [], boundary_matrix: [], error_partition: ['otherwise: 500 INTERNAL'] }
  const manifest = { task_id: 'T1', title: 'Settle the escrow hold', tier: 'sonnet', read_only_refs: [], edit_targets: ['packages/ledger/escrow.js'], contract: 'Settle the escrow hold once', verify_cmd: 'npm test', spec_card: card }
  const receipt = (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as BudgetReceipt
  return { root: repo.root, receipt }
}

/** A one-task plan whose ticket context names an unquoted literal the card drops. */
async function planCase(block: boolean) {
  const repo = tempRepo()
  repo.write('src/a.ts', 'export const a = 1\n')
  repo.commit('src')
  repo.write(`.swarm/context/${MISSION_ID}-context.md`, 'Ticket prose: payouts read FEE_LEDGER_MODE at boot.\n')
  const card: SpecCard = {
    why: 'Payout responses drop the escrow fee header.',
    playbook: 'bugfix',
    door_type: 'two_way',
    verbatim_literals: ['X-Escrow-Fee-Cents'],
    boundary_matrix: [
      { case: 'off_point fee', input: 'amount=0', expected: 'header absent' },
      { case: 'on_point fee', input: 'amount=1', expected: 'X-Escrow-Fee-Cents: 1' },
    ],
    error_partition: ['negative amount: 400', 'otherwise: 500'],
  }
  const task = { task_id: 'T1', title: 'Send the fee header', tier: 'sonnet', read_only_refs: [], edit_targets: ['src/t1.ts'], depends_on: [], satisfies_outcomes: ['OC-1'], produces_proofs: ['PR-1'], contract: 'Send the X-Escrow-Fee-Cents header on payouts', verify_cmd: 'npm test', spec_card: card }
  const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'npm test' }])
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  writeFileSync(tasksPath, JSON.stringify({ tasks: [{ ...task, receipt_hash: receipt.receipt_hash }] }))
  writeFileSync(boardPath, JSON.stringify({ mission: { ...missionOf(anchor, { goal: "Payout responses carry the 'X-Escrow-Fee-Cents' header" }), merge_cmd: 'git merge --no-ff --no-edit' }, outcome_anchor: anchor, base_branch: 'main', status: 'APPROVED' }))
  if (block) repo.write('.swarm/telemetry', 'not a directory\n')
  const planned = await planWaves({ tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: new Date('2026-12-12T12:00:00Z'), maxPerWave: 3 })
  return { root: repo.root, planned }
}

describe('the gates record their advisories for the run in progress', () => {
  it('preflight records a hedged plan once, for the run after the last finished one, 0600', async () => {
    const { root, result } = await preflightCase(false, [run(HEDGE_MISSION, 1, 'FAILED'), run(HEDGE_MISSION, 2, 'BLOCKED'), run('other', 7, 'DONE')])
    expect(result.ok, JSON.stringify(result.failures)).toBe(true)
    expect(readRows(root)).toEqual([{ mission_id: HEDGE_MISSION, run_seq: 3, rule_id: HEDGE }])
    expect(statSync(advisoriesPath(root)).mode & 0o777).toBe(0o600)
  })

  it('measure records an admitted task\'s advisories under the board\'s mission and the task id', async () => {
    const { root, receipt } = await measureCase(false)
    expect(receipt.verdict).toBe('ADMIT')
    const fired = receipt.warnings.map(warning => warning.split(':')[0])
    expect(fired).toContain(DOOR)
    expect(readRows(root)).toEqual(fired.map(rule => ({ mission_id: 'ledger-fix', run_seq: 1, task_id: 'T1', rule_id: rule })))
  })

  it('plan_waves records each warning it returns under the board\'s mission', async () => {
    const { root, planned } = await planCase(false)
    const warnings = planned.warnings ?? []
    expect(warnings.map(warning => warning.code)).toContain(HEURISTIC)
    expect(readRows(root)).toEqual(warnings.map(warning => ({ mission_id: MISSION_ID, run_seq: 1, ...(warning.task_id === undefined ? {} : { task_id: warning.task_id }), rule_id: warning.code })))
  })

  it('a telemetry dir that cannot be written changes no gate\'s answer', { timeout: 30_000 }, async () => {
    const preflight = [await preflightCase(false), await preflightCase(true)]
    expect(preflight.map(({ result }) => [result.ok, result.failures, result.summary.notes])).toEqual([0, 1].map(() => [true, [], preflight[0]?.result.summary.notes]))
    const measured = [await measureCase(false), await measureCase(true)]
    expect(measured.map(({ receipt }) => [receipt.verdict, receipt.warnings, receipt.measured_initial])).toEqual([0, 1].map(() => ['ADMIT', measured[0]?.receipt.warnings, measured[0]?.receipt.measured_initial]))
    const plans = [await planCase(false), await planCase(true)]
    expect(plans.map(({ planned }) => [planned.total_waves, planned.waves, planned.warnings])).toEqual([0, 1].map(() => [1, plans[0]?.planned.waves, plans[0]?.planned.warnings]))
    // The unblocked runs did record, so the comparison is between a recording and a failed one.
    for (const root of [preflight[0]?.root, measured[0]?.root, plans[0]?.root]) expect(readRows(root as string).length).toBeGreaterThan(0)
  })
})

describe('stats: which runs judge an advisory', () => {
  function stats(outcomes: readonly unknown[], advisories: readonly unknown[]) {
    const root = tempRepo().root
    writeJsonl(outcomesPath(root), outcomes)
    writeJsonl(advisoriesPath(root), advisories)
    return advisoryStats(root).rules.map(({ rule_id, hits, misses, pending, void: voided }) => ({ rule_id, hits, misses, pending, void: voided }))
  }

  it('an ABORTED or NEEDS_USER run, an attempt aborted after dispatch and a task that never ran are void', () => {
    const userAborted: TelemetryOutcome = { ...attempt('m4', 'T1', 'FAILED'), user_aborted_after_dispatch: true, review: { opus_verdict: 'SKIPPED', fix_cycles: 0, failure_category: 'ABORTED' } }
    const rules = stats(
      [attempt('m1', 'T1', 'DONE'), run('m1', 1, 'ABORTED'), attempt('m2', 'T1', 'FAILED'), run('m2', 1, 'NEEDS_USER'), userAborted, run('m4', 1, 'FAILED'), attempt('m5', 'T1', 'FAILED'), run('m5', 1, 'FAILED')],
      [advisory('m1', 1, DOOR, 'T1'), advisory('m2', 1, DOOR, 'T1'), advisory('m2', 1, HEDGE), advisory('m4', 1, DOOR, 'T1'), advisory('m5', 1, DOOR, 'T3')],
    )
    expect(rules).toEqual([
      { rule_id: DOOR, hits: 0, misses: 0, pending: 0, void: 4 },
      { rule_id: HEDGE, hits: 0, misses: 0, pending: 0, void: 1 },
    ])
  })

  it('a resumed run is judged on the last recorded run\'s advisories; a re-plan supersedes them', () => {
    // Run 1 recorded and BLOCKED before T1 ran; run 2 resumed (nothing recorded) and T1 finished;
    // run 3 re-planned with another rule for T1 and finished it.
    const outcomes = [run('m1', 1, 'BLOCKED'), attempt('m1', 'T1', 'DONE'), run('m1', 2, 'DONE'), attempt('m1', 'T1', 'FAILED'), run('m1', 3, 'FAILED')]
    const advisories = [advisory('m1', 1, DOOR, 'T1'), advisory('m1', 1, HEDGE), advisory('m1', 3, HEURISTIC, 'T1')]
    expect(stats(outcomes, advisories)).toEqual([
      { rule_id: DOOR, hits: 0, misses: 1, pending: 0, void: 1 },
      { rule_id: HEURISTIC, hits: 1, misses: 0, pending: 0, void: 0 },
      { rule_id: HEDGE, hits: 1, misses: 1, pending: 0, void: 0 },
    ])
  })

  it('run numbers come from validated mission rows, as the engine numbers its runs', () => {
    const root = tempRepo().root
    // Runs 1 and 3 are valid (run 2's row was never written); T1 ran in run 4; the last line parses but fails validation.
    const invalid = { ...run('m1', 9, 'FAILED'), failure_code: 'not a code' }
    writeJsonl(outcomesPath(root), [run('m1', 1, 'FAILED'), run('m1', 3, 'FAILED'), attempt('m1', 'T1', 'FAILED'), run('m1', 4, 'FAILED'), invalid])
    writeJsonl(advisoriesPath(root), [advisory('m1', 4, DOOR, 'T1')])
    expect(advisoryStats(root).rules.map(rule => [rule.rule_id, rule.hits, rule.void])).toEqual([[DOOR, 1, 0]])
    expect(recordAdvisories(root, 'm1', [{ rule_id: HEDGE }]).map(row => row.run_seq)).toEqual([5])
  })
})

describe('the reviewer sees the advisories on its wave\'s tasks', () => {
  const anchor = anchorOf(['OC-1'], [])
  const task = (id: string) => ({ task_id: id, title: `Build ${id}`, edit_targets: [`src/${id.toLowerCase()}.ts`], satisfies_outcomes: ['OC-1'], produces_proofs: [] })
  const prompt = (advisories?: readonly { task_id: string; rule_id: string }[]) =>
    buildOpusReviewerPrompt({
      mission: missionOf(anchor),
      anchor,
      wave: { wave_number: 1, review_cycle: 1, tasks: [task('T1'), task('T2')], required_ids: ['OC-1'] },
      proofs: [],
      staging_branch: `swarm/${MISSION_ID}`,
      base_commit: 'a'.repeat(40),
      wave_base_head: 'b'.repeat(40),
      current_wave_diff: 'diff --git a/src/t1.ts b/src/t1.ts\n+x\n',
      cumulative_diff: '',
      ...(advisories === undefined ? {} : { advisories }),
    }).userMessage
  const advisoryRows = (text: string) => text.split('\n').filter(line => /^- T\d+: [A-Z_]+$/.test(line))

  it('lists one row per wave task and rule, and none for a task outside the wave', () => {
    const text = prompt([
      { task_id: 'T1', rule_id: DOOR },
      { task_id: 'T1', rule_id: DOOR },
      { task_id: 'T2', rule_id: HEURISTIC },
      { task_id: 'T9', rule_id: DOOR },
    ])
    expect(advisoryRows(text)).toEqual([`- T1: ${DOOR}`, `- T2: ${HEURISTIC}`])
    expect(text.split('\n').filter(line => line.startsWith('PLAN_ADVISORIES'))).toHaveLength(1)
    // Without an advisory on a wave task the prompt is unchanged.
    expect(prompt([])).toBe(prompt())
    expect(prompt([{ task_id: 'T9', rule_id: DOOR }])).toBe(prompt())
    expect(advisoryRows(prompt())).toEqual([])
  })

  it('taskAdvisories returns the governing run\'s rows for the wave\'s tasks only', () => {
    const root = tempRepo().root
    expect(recordAdvisories(root, MISSION_ID, [{ rule_id: DOOR, task_id: 'T1' }, { rule_id: HEDGE }, { rule_id: HEURISTIC, task_id: 'T3' }])).toHaveLength(3)
    expect(taskAdvisories(root, MISSION_ID, ['T1', 'T2'])).toEqual([{ task_id: 'T1', rule_id: DOOR }])
    // Run 1 BLOCKED: the resumed run 2 recorded nothing, so its reviewer still gets run 1's advisories.
    writeJsonl(outcomesPath(root), [run(MISSION_ID, 1, 'BLOCKED')])
    expect(taskAdvisories(root, MISSION_ID, ['T1', 'T2'])).toEqual([{ task_id: 'T1', rule_id: DOOR }])
    // A re-plan in run 2 supersedes them; the engine may pass its run number.
    recordAdvisories(root, MISSION_ID, [{ rule_id: HEURISTIC, task_id: 'T2' }])
    expect(taskAdvisories(root, MISSION_ID, ['T1', 'T2'])).toEqual([{ task_id: 'T2', rule_id: HEURISTIC }])
    expect(taskAdvisories(root, MISSION_ID, ['T1', 'T2'], 1)).toEqual([{ task_id: 'T1', rule_id: DOOR }])
  })

  it('the engine gives the reviewer the advisory rows recorded for its own run\'s wave tasks', { timeout: SLOW }, async () => {
    const repo = repoWith()
    // Run 1 BLOCKED, so this mission run is run 2; its plan replaced run 1's advisories.
    writeJsonl(outcomesPath(repo.root), [run(MISSION_ID, 1, 'BLOCKED')])
    writeJsonl(advisoriesPath(repo.root), [
      { mission_id: MISSION_ID, run_seq: 1, task_id: 'T1', rule_id: DOOR, at: '2026-01-01T00:00:00.000Z' },
      { mission_id: MISSION_ID, run_seq: 2, task_id: 'T1', rule_id: HEURISTIC, at: '2026-01-01T00:00:01.000Z' },
      { mission_id: MISSION_ID, run_seq: 2, task_id: 'T9', rule_id: DOOR, at: '2026-01-01T00:00:02.000Z' },
    ])
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { produces_proofs: ['PR-1'] })]) })
    const result = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.result.status, result.result.reason).toBe('DONE')
    const reviews = transport.calls.filter(call => call.role === 'opus_reviewer')
    expect(reviews).toHaveLength(1)
    expect(advisoryRows(reviews[0]?.prompt.userMessage ?? '')).toEqual([`- T1: ${HEURISTIC}`])
  })
})
