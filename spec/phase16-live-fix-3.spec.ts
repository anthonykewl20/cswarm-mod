// FIX-LIVE-3 (v0.1.16): a live run asked for an intentional contract change (checkQuota returns
// { allowed, remaining }, its test updated). propose_mission had no way to declare it, so the
// base-test replay failed T1 with BASE_REGRESSION_BROKEN, telemetry called it TRANSPORT_ERROR, and
// the stop reason named a lever Main Chat did not have. Now `allow_breaking_test_edits` is a
// declared flat-plan field: it becomes a mission constraint the strict gate already reads.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ACCEPTED_RUNTIME_BLOCKER_CONSTRAINT, BREAKING_TEST_EDITS_CONSTRAINT, DEFAULT_GUARD, flatMissionToPacket } from '../shared/flat-mission'
import type { FlatMission } from '../shared/flat-mission'
import { preflightPlanOf, preflightText } from '../shared/preflight'
import type { MissionPacket, TaskPacket } from '../shared/schemas'
import { BREAKING_TEST_EDITS_LINE, NO_VERIFICATION_LINE, PANE_TEXT_WIDTH, PROPOSAL_REPLY_MAX_COLUMNS, formatProposalStaged, initialUiState, paneFrameLines, panePlanLines, paneTextWidth, planPreviewOf, reduceUiState, showsPlanButtons } from '../shared/ui-state'
import type { PaneLine } from '../shared/ui-state'
import { SWEEP_COLUMNS, allTabCases, sweepCases, sweepFrame, sweepState } from './pane-warning-sweep'
import type { SweepCase } from './pane-warning-sweep'
import { ANTI_SLACK_CODES, constraintsWaiveGate } from '../supervisor/anti-slack'
import { normalizeMissionInput, validateMission } from '../supervisor/mission-validate'
import { proofLedgerPath } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { failureCategoryOfCode, outcomesPath, readTelemetryOutcomes } from '../supervisor/telemetry'
import type { AgentTransportRequest } from '../supervisor/transport'
import { PROOF_GATE_CODES, VERIFY_LEDGER_GATE_CODES } from '../supervisor/swarm-engine'
import { breakingTestEditsAllowed } from '../supervisor/verification-hardening'
import { breakingTestEditsAllowed as sharedBreakingTestEditsAllowed, missionAnchorTexts } from '../shared/breaking-edits'
import { MISSION_ID, SLOW, ScriptedTransport, cand, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const read = (path: string) => readFileSync(join(PLUGIN_ROOT, path), 'utf8')

const GOAL = 'createBucket defaults to a capacity of 5 instead of 10, and its test asserts the new default'
const flat = (extra: Partial<FlatMission> = {}): FlatMission => ({
  id: MISSION_ID,
  goal: GOAL,
  files: ['src/rate-limiter.js', 'test/rate-limiter.test.js'],
  checks: ['createBucket() has a capacity of 5'],
  verify: ['node --test test/*.test.js'],
  ...extra,
})
const built = (input: FlatMission): MissionPacket => {
  const out = flatMissionToPacket(input)
  if (!out.ok) throw new Error(out.errors.join('; '))
  return out.mission
}
/** What the engine's gates read (swarm-engine anchorTexts): summary, OCs, INVs, constraints. */
const anchorTexts = (mission: MissionPacket): string[] => [
  mission.outcome_anchor.final_outcome_summary,
  ...mission.outcome_anchor.must_be_true.map(item => item.assertion),
  ...mission.outcome_anchor.must_not_break.map(item => item.invariant),
  ...mission.constraints,
]

describe('FIX-LIVE-3 A: allow_breaking_test_edits is a declared flat-plan field', () => {
  it('with the flag: a fixed constraint (no goal text) and the default guard no longer contradicts it', () => {
    const mission = built(flat({ allow_breaking_test_edits: true }))
    expect(BREAKING_TEST_EDITS_CONSTRAINT).toBe('allow_breaking_test_edits: the user asked for a behaviour change that existing tests assert')
    expect(mission.constraints).toEqual([BREAKING_TEST_EDITS_CONSTRAINT])
    expect(mission.outcome_anchor.must_not_break).toEqual([{ id: 'INV-1', invariant: 'Behavior outside the listed files is unchanged; existing tests keep passing except assertions the requested change replaces' }])
    // Combines with no_verification.
    expect(built(flat({ allow_breaking_test_edits: true, no_verification: true })).constraints).toEqual(['no verification', BREAKING_TEST_EDITS_CONSTRAINT])
  })

  it('without the flag (or false) nothing changes; user guards are never rewritten', () => {
    for (const input of [flat(), flat({ allow_breaking_test_edits: false })]) {
      const mission = built(input)
      expect(mission.constraints).toEqual([])
      expect(mission.outcome_anchor.must_not_break).toEqual([{ id: 'INV-1', invariant: DEFAULT_GUARD }])
    }
    expect(DEFAULT_GUARD).toBe('Behavior outside the listed files is unchanged; existing tests keep passing')
    const guarded = built(flat({ allow_breaking_test_edits: true, guards: ['Existing tests keep passing'] }))
    expect(guarded.outcome_anchor.must_not_break).toEqual([{ id: 'INV-1', invariant: 'Existing tests keep passing' }])
  })

  it('breakingTestEditsAllowed fires on the built mission only with the flag', () => {
    expect(breakingTestEditsAllowed(anchorTexts(built(flat({ allow_breaking_test_edits: true }))))).toBe(true)
    expect(breakingTestEditsAllowed(anchorTexts(built(flat())))).toBe(false)
  })

  it('the propose_mission schema declares it (short), the receipt keeps it per turn small, and validation accepts it', () => {
    const register = read('hooks/register.ts')
    const line = register.split('\n').find(text => /^\s*allow_breaking_test_edits: \{ type: 'boolean'/.test(text))
    expect(line, 'PROPOSE_TOOL.inputSchema.properties.allow_breaking_test_edits').toBeDefined()
    expect(line).toContain('BASE_REGRESSION_BROKEN')
    expect((line ?? '').length).toBeLessThan(400)
    const repo = repoWith({ 'src/rate-limiter.js': 'export {}\n', 'test/rate-limiter.test.js': '\n' })
    const input = flat({ allow_breaking_test_edits: true })
    expect(preflightText(preflightPlanOf(input))).toEqual([])
    const checked = validateMission(repo.root, normalizeMissionInput(repo.root, input))
    expect(checked.errors ?? []).toEqual([])
    expect(checked.ok).toBe(true)
  })

  it('Main Chat is taught when to set it (intent-triage), and every SKILL.md stays under 60 lines', () => {
    const skill = read('skills/intent-triage/SKILL.md')
    expect(skill).toContain('allow_breaking_test_edits: true')
    for (const name of ['board-orchestration', 'engineering-craft', 'github-devops', 'intent-triage', 'task-budgeting']) {
      expect(read(`skills/${name}/SKILL.md`).split('\n').length, name).toBeLessThan(60)
    }
  })
})

describe('live Suite 3: accept_runtime_blocker carries the user\'s accepted live-env risk to the planner', () => {
  it('becomes one fixed constraint the orchestrator rule names, and waives no gate', async () => {
    const { ORCHESTRATOR_SYSTEM_PROMPT } = await import('../supervisor/prompts')
    expect(built(flat({ accept_runtime_blocker: true })).constraints).toEqual([ACCEPTED_RUNTIME_BLOCKER_CONSTRAINT])
    expect(built(flat({ accept_runtime_blocker: true, allow_breaking_test_edits: true })).constraints).toEqual([BREAKING_TEST_EDITS_CONSTRAINT, ACCEPTED_RUNTIME_BLOCKER_CONSTRAINT])
    expect(built(flat({ accept_runtime_blocker: false })).constraints).toEqual([])
    expect(ACCEPTED_RUNTIME_BLOCKER_CONSTRAINT.startsWith('accepted_runtime_blocker: ')).toBe(true)
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain('when a constraint starts with accepted_runtime_blocker, plan the live-env work anyway in its own task')
    for (const gate of ['regression_test', 'mutation'] as const) expect(constraintsWaiveGate([ACCEPTED_RUNTIME_BLOCKER_CONSTRAINT], gate)).toBe(false)
  })
})

describe('FIX-LIVE-3b M2: the flag never lets goal text waive another gate', () => {
  it('goal waiver phrases stay inert with the flag on, while breaking test edits are allowed', () => {
    const goal = 'createBucket defaults to a capacity of 5; skip mutation testing; No new unit tests required. Regression tests are waived'
    const on = built(flat({ goal, allow_breaking_test_edits: true }))
    expect(on.constraints).toEqual([BREAKING_TEST_EDITS_CONSTRAINT])
    expect(on.constraints.join('\n')).not.toContain('skip mutation')
    expect(constraintsWaiveGate(on.constraints, 'mutation')).toBe(false)
    expect(constraintsWaiveGate(on.constraints, 'regression_test')).toBe(false)
    expect(breakingTestEditsAllowed(on.constraints)).toBe(true)
    expect(breakingTestEditsAllowed(anchorTexts(on))).toBe(true)
  })
})

describe('FIX-LIVE-3b M1: the user sees breaking test edits allowed before /approve', () => {
  const on = planPreviewOf(built(flat({ allow_breaking_test_edits: true, guards: ['dispatcher keeps working'] })))
  const off = planPreviewOf(built(flat({ guards: ['dispatcher keeps working'] })))

  it('the Plan Preview carries the flag (only with it) and shows one warning row', () => {
    expect(on.breakingTestEdits).toBe(true)
    expect(off.breakingTestEdits ?? false).toBe(false)
    // FIX-LIVE-3d m1: short enough to keep whole on one row from 31 text columns up.
    expect(BREAKING_TEST_EDITS_LINE).toBe('Breaking test edits: replay off')
    const rows = panePlanLines({ ...initialUiState(), planPreview: on })
    const hits = rows.filter(row => row.text === BREAKING_TEST_EDITS_LINE)
    expect(hits).toHaveLength(1)
    expect(hits[0]?.tone).toBe('warning')
    expect(panePlanLines({ ...initialUiState(), planPreview: off }).some(row => /Breaking test edits/.test(row.text))).toBe(false)
  })

  it('the row is never clipped: it fits the pane width and survives a tight row budget beside the no-verification row', () => {
    expect(BREAKING_TEST_EDITS_LINE.length).toBeLessThanOrEqual(PANE_TEXT_WIDTH)
    // One row from 31 text columns up; narrower panes wrap it (the FIX-LIVE-3d sweep below).
    expect(BREAKING_TEST_EDITS_LINE.length).toBeLessThanOrEqual(31)
    const long = (n: number) => `${'word '.repeat(40)}${n}`.trim()
    const busy = { ...on, goal: long(0), files: ['a', 'b', 'c', 'd', 'e'], checks: [1, 2, 3, 4, 5].map(long), verify: ['a', 'b', 'c', 'd'], guards: [1, 2, 3].map(long), verificationDisabled: true }
    for (const budget of [3, 6, 9, 14]) {
      const rows = panePlanLines({ ...initialUiState(), planPreview: busy }, budget)
      expect(rows.length, `budget ${budget}`).toBeLessThanOrEqual(budget)
      expect(rows.some(row => row.text === BREAKING_TEST_EDITS_LINE), `budget ${budget}`).toBe(true)
      expect(rows.some(row => row.key === 'no-verify'), `budget ${budget}`).toBe(true)
    }
  })

  it('the staged propose_mission reply says so in one plain line', () => {
    const reply = formatProposalStaged({ ...on, notes: [] }).split('\n')
    expect(reply.filter(line => line === BREAKING_TEST_EDITS_LINE)).toHaveLength(1)
    expect(reply[0]).toBe(`Staged plan "${MISSION_ID}".`)
    for (const line of reply.slice(0, -1)) expect(line.length).toBeLessThanOrEqual(PROPOSAL_REPLY_MAX_COLUMNS)
    expect(formatProposalStaged({ ...off, notes: [] })).not.toMatch(/Breaking test edits/)
  })
})

// FIX-LIVE-3c: the engine skips the base replay when breakingTestEditsAllowed(anchorTexts(board))
// holds, and that reads the summary, OCs, INVs and constraints, not only the literal flag. The
// live v2 plan's goal "Intentional breaking change: ..." would have skipped it with no row.
describe('FIX-LIVE-3c: the warning shows exactly when the base replay will be skipped', () => {
  const rowsOf = (mission: MissionPacket) => panePlanLines({ ...initialUiState(), planPreview: planPreviewOf(mission) }).filter(row => row.text === BREAKING_TEST_EDITS_LINE)
  const replyOf = (mission: MissionPacket) => formatProposalStaged({ ...planPreviewOf(mission), notes: [] }).split('\n').filter(line => line === BREAKING_TEST_EDITS_LINE)
  const breakingGoal = 'Intentional breaking change: checkQuota returns { allowed, remaining } and its test asserts it'

  it('a goal announcing a breaking change, with no flag, shows the row in the preview and the staged reply', () => {
    const mission = built(flat({ goal: breakingGoal }))
    expect(mission.constraints).toEqual([])
    expect(breakingTestEditsAllowed(anchorTexts(mission))).toBe(true)
    expect(planPreviewOf(mission).breakingTestEdits).toBe(true)
    expect(rowsOf(mission)).toHaveLength(1)
    expect(replyOf(mission)).toHaveLength(1)
  })

  it('a goal saying "no breaking change" shows no row; the flag alone shows it', () => {
    const none = built(flat({ goal: 'Refactor checkQuota with no breaking change to its callers' }))
    expect(planPreviewOf(none).breakingTestEdits ?? false).toBe(false)
    expect(rowsOf(none)).toHaveLength(0)
    expect(replyOf(none)).toHaveLength(0)
    const flagged = built(flat({ allow_breaking_test_edits: true }))
    expect(rowsOf(flagged)).toHaveLength(1)
    expect(replyOf(flagged)).toHaveLength(1)
  })

  it('the shared helper reads the same fields the engine reads, and the engine uses it', () => {
    const mission = { ...built(flat({ guards: ['g1', 'g2'] })), constraints: ['c1'] }
    expect(missionAnchorTexts(mission.outcome_anchor, mission.constraints)).toEqual(anchorTexts(mission))
    // mission.goal is not an anchor text: the engine reads final_outcome_summary, so the preview does too.
    const goalOnly = { ...mission, goal: breakingGoal }
    expect(breakingTestEditsAllowed(anchorTexts(goalOnly))).toBe(false)
    expect(planPreviewOf(goalOnly).breakingTestEdits ?? false).toBe(false)
    expect(sharedBreakingTestEditsAllowed).toBe(breakingTestEditsAllowed)
    const engine = read('supervisor/swarm-engine.ts')
    const body = /function anchorTexts\(board: BoardState\): string\[\] \{\n([\s\S]*?)\n\}/.exec(engine)?.[1] ?? ''
    expect(body.trim()).toBe('return missionAnchorTexts(board.outcome_anchor, board.mission.constraints)')
  })

  it('table: in every anchor field, the preview row agrees with the engine decision', () => {
    const texts: Array<[string, boolean]> = [
      ['Intentional breaking change: capacity defaults to 5', true],
      ['This is a breaking-change to the bucket API', true],
      ['Deprecate take(); callers move to consume()', true],
      ['take() is deprecated in favour of consume()', true],
      ['allow_breaking_test_edits', true],
      ['No breaking change to the public API', false],
      ["We don't deprecate anything", false],
      ['Avoid breaking changes; keep take() working', false],
      ['Keep every test green', false],
      ['Fix the off-by-one. Never deprecate take()', false],
      ['Rename the helper. This is a breaking change', true],
    ]
    for (const [text, expected] of texts) {
      const base = built(flat({ guards: ['dispatcher keeps working'] }))
      const variants: Record<string, MissionPacket> = {
        goal: built(flat({ goal: `${text} (rate limiter)`, guards: ['dispatcher keeps working'] })),
        check: built(flat({ checks: [text], guards: ['dispatcher keeps working'] })),
        guard: built(flat({ guards: [text] })),
        constraint: { ...base, constraints: [text] },
      }
      for (const [field, mission] of Object.entries(variants)) {
        const engine = breakingTestEditsAllowed(anchorTexts(mission))
        expect(engine, `${field}: ${text}`).toBe(expected)
        expect(planPreviewOf(mission).breakingTestEdits ?? false, `${field}: ${text}`).toBe(engine)
        expect(rowsOf(mission).length, `${field}: ${text}`).toBe(engine ? 1 : 0)
        expect(replyOf(mission).length, `${field}: ${text}`).toBe(engine ? 1 : 0)
      }
    }
  })
})

describe('FIX-LIVE-3 telemetry: base-replay and sibling code-gate stops are not transport errors', () => {
  it('BASE_REGRESSION_BROKEN is an INVARIANT_BREAK (an existing test pinned the old behaviour)', () => {
    expect(failureCategoryOfCode('BASE_REGRESSION_BROKEN')).toBe('INVARIANT_BREAK')
  })

  it.each(['SURVIVING_MUTANT', 'WEAK_TESTS_SURVIVED_ALL_MUTANTS', 'TEST_TAMPER_FOCUS_OR_SKIP', 'DEVOPS-3', 'WORKFLOW_AUDIT_FAILED', 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', 'BUGFIX_TEST_PASSED_ON_BASE', 'UNCOVERED_CODE_NO_RULE', 'INTEGRATION_MERGE_VERIFY_FAILED', 'PROOF_LEDGER_UNVERIFIED', 'PROPERTY_VIOLATED', 'VERIFY_LEDGER_STALE', 'MODEL_SIX_QUESTIONS_INCOMPLETE', 'ONE_WAY_DOOR_UNPROVEN'])('%s is a gate category, not TRANSPORT_ERROR', code => {
    expect(['PROOF_FAIL', 'VERIFY_FAIL', 'INVARIANT_BREAK']).toContain(failureCategoryOfCode(code))
  })

  it('FIX-LIVE-3b: every engine VERIFY_GATE_CODES member (PROPERTY_VIOLATED too) is VERIFY_FAIL, as on the per-attempt row', () => {
    for (const code of ['VERIFY_FAILED', ...ANTI_SLACK_CODES, ...PROOF_GATE_CODES, ...VERIFY_LEDGER_GATE_CODES]) expect(failureCategoryOfCode(code), code).toBe('VERIFY_FAIL')
    expect(failureCategoryOfCode('PROPERTY_VIOLATED')).toBe('VERIFY_FAIL')
  })

  it('an unknown code is still TRANSPORT_ERROR', () => {
    expect(failureCategoryOfCode('SPAWN_FAILED')).toBe('TRANSPORT_ERROR')
  })
})

// ---------------------------------------------------------------------------------------------
// End to end, modelled on phase16-verification-hardening "Cheat D" / "Cheat D control".

const VERIFY = 'node --test test/*.test.js'
const PKG = { 'package.json': '{ "name": "limiter", "private": true, "type": "module" }\n' }
const LIMITER_BASE = ['export function createBucket(capacity = 10) {', '  return { capacity, tokens: capacity }', '}', ''].join('\n')
const LIMITER_TEST_BASE = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { createBucket } from '../src/rate-limiter.js'",
  '',
  "test('createBucket defaults to a capacity of 10', () => {",
  '  assert.equal(createBucket().capacity, 10)',
  '})',
  '',
].join('\n')
const SHRUNK = LIMITER_BASE.replace('capacity = 10', 'capacity = 5')
const EDITED_TEST = LIMITER_TEST_BASE.replace('a capacity of 10', 'a capacity of 5').replace('.capacity, 10)', '.capacity, 5)')

const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
const decisionsOf = (run: { board: { decisions: { decision: string }[] } }): string[] => run.board.decisions.map(item => item.decision)
const writes =
  (files: Record<string, string>) =>
  (req: AgentTransportRequest): Partial_ => {
    for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
    const task = req.task as TaskPacket
    return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
  }
const onePlan = (targets: string[]) => (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: targets, verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'createBucket() exported from src/' } as never])
const limiterRepo = () => repoWith({ ...PKG, 'src/rate-limiter.js': LIMITER_BASE, 'test/rate-limiter.test.js': LIMITER_TEST_BASE })

/** The flat propose path: the same normalize + strict validation the CLI runs; the Cheat D control's mutation waiver added. */
function proposed(root: string, input: FlatMission): MissionPacket {
  const normalized = normalizeMissionInput(root, input) as MissionPacket
  const checked = validateMission(root, normalized)
  if (!checked.ok) throw new Error((checked.errors ?? []).join('; '))
  return { ...normalized, constraints: [...normalized.constraints, 'mutation testing is waived for this mission'] }
}

describe('FIX-LIVE-3 end to end through the flat propose path', () => {
  it('allow_breaking_test_edits: true merges the intended contract change and records BASE_REGRESSION_BROKEN SKIPPED', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(
      repo,
      proposed(repo.root, flat({ allow_breaking_test_edits: true })),
      new ScriptedTransport({ orchestrator: onePlan(['src/rate-limiter.js', 'test/rate-limiter.test.js']), worker: writes({ 'src/rate-limiter.js': SHRUNK, 'test/rate-limiter.test.js': EDITED_TEST }) }),
    )
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(repo.git('show', `swarm/${MISSION_ID}:src/rate-limiter.js`)).toBe(SHRUNK.trimEnd())
    // The engine numbers the task T1 or T-01 (task-id normalization); either names the same task.
    expect(decisionsOf(run).some(text => /^BASE_REGRESSION_REPLAY T-?0?1: skipped, the mission allows breaking test edits \(test\/rate-limiter\.test\.js\)$/.test(text))).toBe(true)
    expect(ledgerOf(repo.root).integration_checks).toContainEqual({ wave: 1, cycle: 1, gate: 'BASE_REGRESSION_BROKEN', status: 'SKIPPED', detail: 'the mission allows breaking test edits' })
  })

  it('without the flag: BASE_REGRESSION_BROKEN names the real lever and telemetry files it as INVARIANT_BREAK', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(
      repo,
      proposed(repo.root, flat()),
      new ScriptedTransport({ orchestrator: onePlan(['src/rate-limiter.js', 'test/rate-limiter.test.js']), worker: writes({ 'src/rate-limiter.js': SHRUNK, 'test/rate-limiter.test.js': EDITED_TEST }) }),
    )
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^BASE_REGRESSION_BROKEN: T-?0?1: /)
    expect(run.result.reason).toContain('keep the old assertions, or re-propose with allow_breaking_test_edits: true')
    const rows = readTelemetryOutcomes(outcomesPath(repo.root)).rows.filter(row => /^T-?0?1$/.test(row.task_id) && row.actual.status === 'FAILED')
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row.review.failure_category).toBe('INVARIANT_BREAK')
  })
})

// FIX-LIVE-3d (judge M1r, m1): an inline box shorter than 20 rows folded body rows top first, so
// the warning rows (the last body rows) went first while [ Approve ] stayed drawn. Warning rows
// are now pinned and wrapped (never clipped), and the frame draws no button row at all, so no
// Approve, unless every warning row fits beside it.
describe('FIX-LIVE-3d: no approve affordance without every warning visible', () => {
  const b = { initialUiState, paneFrameLines, paneTextWidth }
  const WARNING_KEY = /^(no-verify|breaking-edits)(-\d+)?$/
  const expected = (c: SweepCase) => [
    ...(c.flags === 'no-verify' || c.flags === 'both' ? [NO_VERIFICATION_LINE] : []),
    ...(c.flags === 'breaking' || c.flags === 'both' ? [BREAKING_TEST_EDITS_LINE] : []),
  ]
  const warningText = (frame: PaneLine[], key: string) =>
    frame
      .filter(line => line.key === key || line.key.startsWith(`${key}-`))
      .map(line => line.text)
      .join(' ')

  it('(a) whenever [ Approve ] is drawn, every warning row is fully visible and unclipped; a frame without room draws no Approve', () => {
    let drawn = 0
    let withheld = 0
    const failures: string[] = []
    for (const c of sweepCases(b, ['breaking', 'no-verify', 'both'])) {
      const frame = paneFrameLines(c.state, c.rows, 'auto', c.width)
      const id = `${c.plan}/${c.flags} ${c.rows}x${c.columns}`
      if (frame.length > c.rows) failures.push(`${id}: ${frame.length} rows`)
      const buttons = frame.find(line => line.key === 'buttons')
      const approve = buttons !== undefined && buttons.text.includes('[ Approve ]')
      if (buttons !== undefined && !approve) failures.push(`${id}: a button row without Approve`)
      const warnings = frame.filter(line => WARNING_KEY.test(line.key))
      for (const line of warnings) if (line.text.length > c.width || line.text.includes('…') || line.tone !== 'warning') failures.push(`${id}: ${JSON.stringify(line)}`)
      if (approve) {
        drawn++
        const keys: Record<string, string> = { [NO_VERIFICATION_LINE]: 'no-verify', [BREAKING_TEST_EDITS_LINE]: 'breaking-edits' }
        for (const text of expected(c)) if (warningText(frame, keys[text] as string) !== text) failures.push(`${id}: Approve without "${text}"`)
      } else withheld++
    }
    expect(failures.slice(0, 10)).toEqual([])
    // Not vacuous: Approve still shows in every roomy frame, and is withheld in the tightest.
    expect(drawn).toBeGreaterThan(withheld)
    expect(withheld).toBeGreaterThan(0)
  }, 15_000)

  it('the 96x24 fallback box (6 rows, 92 columns) keeps the warning above [ Approve ]; too tight for both says how to approve', () => {
    const at = (flags: SweepCase['flags'], plan: SweepCase['plan'], rows: number, columns: number) =>
      [...sweepCases(b, [flags])].find(c => c.plan === plan && c.rows === rows && c.columns === columns) as SweepCase
    for (const plan of ['small', 'busy'] as const) {
      const fallback = paneFrameLines(at('breaking', plan, 6, 92).state, 6, 'auto', paneTextWidth(92)).map(line => line.text)
      expect(fallback).toContain(BREAKING_TEST_EDITS_LINE)
      expect(fallback.at(-1)).toMatch(/^\[ Approve \]/)
    }
    // Both warnings wrap to 5 rows at 24 text columns: a 5-row box has no room for Approve, so it
    // draws no button row; its last row says how to approve instead.
    const tight = paneFrameLines(at('both', 'busy', 5, SWEEP_COLUMNS[0] as number).state, 5, 'auto', 24)
    expect(tight.some(line => line.key === 'buttons')).toBe(false)
    expect(tight.map(line => line.text)).toEqual(['Verification is off for', 'this plan: nothing will', 'be verified.', 'Breaking test edits:', 'Enlarge pane or /approve'])
    // A 6-row box at 24 columns holds both warnings (5 rows) and Approve.
    const six = paneFrameLines(at('both', 'busy', 6, SWEEP_COLUMNS[0] as number).state, 6, 'auto', 24).map(line => line.text)
    expect(six).toEqual(['Verification is off for', 'this plan: nothing will', 'be verified.', 'Breaking test edits:', 'replay off', '[ Approve ]  [ Dismiss ]  [ Hide (Esc) ]'])
  })

  it('(b) plans with no warnings render byte-identically to 58f2307 (rows 3..24 x columns 26..96 x small/busy)', () => {
    const baseline = JSON.parse(read('spec/fixtures/fix-live-3d-pane-baseline.json')) as Record<string, string>
    const hashes = new Map<string, ReturnType<typeof createHash>>()
    for (const c of sweepCases(b, ['none'])) {
      const key = `${c.plan}/${c.rows}`
      if (!hashes.has(key)) hashes.set(key, createHash('sha256'))
      hashes.get(key)?.update(`${c.columns}:${sweepFrame(b, c)}\n`)
    }
    const now = Object.fromEntries([...hashes].map(([key, hash]) => [key, hash.digest('hex')]))
    expect(Object.keys(baseline)).toHaveLength(44)
    expect(now).toEqual(baseline)
  }, 15_000)

  it('the staged reply carries the same warning line', () => {
    const on = planPreviewOf(built(flat({ allow_breaking_test_edits: true })))
    expect(formatProposalStaged({ ...on, notes: [] }).split('\n')).toContain(BREAKING_TEST_EDITS_LINE)
  })
})

// FIX-LIVE-3e (judge-3d M1): the Usage tab drew [ Approve ] with no warning row in every geometry,
// and the tab was sticky across MISSION_PROPOSED. Now a staged plan opens on Progress, and the
// Usage tab draws no button row (so no Approve) while the staged plan has warnings.
describe('FIX-LIVE-3e: no tab draws Approve without every warning visible', () => {
  const b = { initialUiState, paneFrameLines, paneTextWidth }
  const WARNING_KEY = /^(no-verify|breaking-edits)(-\d+)?$/
  const textOf = (frame: PaneLine[], key: string) =>
    frame
      .filter(line => line.key === key || line.key.startsWith(`${key}-`))
      .map(line => line.text)
      .join(' ')
  // The pane draws the Approve Button exactly when the frame has a `buttons` row and
  // showsPlanButtons(state) holds (hooks/pane-view.tsx, the `buttons` row).
  const drawsApprove = (frame: PaneLine[], state: Parameters<typeof showsPlanButtons>[0]) => showsPlanButtons(state) && frame.some(line => line.key === 'buttons')

  // v0.1.18: 1875 ms solo, it hit or neared the 5 s default under the parallel suite; 30 s explicit.
  it('every tab x plan state x flags x rows 0..30 x widths 24..64: Approve only with every warning in full', { timeout: 30_000 }, () => {
    const counts: Record<string, { drawn: number; withheld: number }> = {}
    const failures: string[] = []
    let frames = 0
    for (const c of allTabCases(b)) {
      frames++
      const frame = paneFrameLines(c.state, c.rows, 'auto', c.width)
      const id = `${c.tab}/${c.planState}/${c.plan}/${c.flags} ${c.rows}x${c.columns}`
      if (frame.length > Math.max(1, c.rows)) failures.push(`${id}: ${frame.length} rows`)
      if (new Set(frame.map(line => line.key)).size !== frame.length) failures.push(`${id}: a row drawn twice`)
      const buttons = frame.find(line => line.key === 'buttons')
      if (buttons !== undefined && showsPlanButtons(c.state) !== buttons.text.includes('[ Approve ]')) failures.push(`${id}: button text disagrees with the view`)
      for (const line of frame.filter(line => WARNING_KEY.test(line.key))) if (line.text.length > c.width || line.text.includes('…')) failures.push(`${id}: clipped ${JSON.stringify(line)}`)
      const expected: Array<[string, string]> = [
        ...(c.state.planPreview?.verificationDisabled === true ? [['no-verify', NO_VERIFICATION_LINE] as [string, string]] : []),
        ...(c.state.planPreview?.breakingTestEdits === true ? [['breaking-edits', BREAKING_TEST_EDITS_LINE] as [string, string]] : []),
      ]
      const bucket = (counts[`${c.tab}/${expected.length > 0 ? 'warn' : 'none'}`] ??= { drawn: 0, withheld: 0 })
      if (drawsApprove(frame, c.state)) {
        bucket.drawn++
        for (const [key, text] of expected) if (textOf(frame, key) !== text) failures.push(`${id}: Approve without "${text}"`)
      } else if (showsPlanButtons(c.state)) bucket.withheld++
    }
    expect(failures.slice(0, 10)).toEqual([])
    expect(frames).toBe(2 * 4 * 2 * 4 * 31 * 41)
    // Not vacuous: Approve is still drawn on both tabs for plans with no warning, and on Progress
    // for plans with warnings; the Usage tab never draws it while the plan has warnings.
    expect(counts['PROGRESS/warn']?.drawn).toBeGreaterThan(0)
    expect(counts['PROGRESS/none']?.drawn).toBeGreaterThan(0)
    expect(counts['TOKENS/none']?.drawn).toBeGreaterThan(0)
    // Pending plans only (small/busy x 3 warning sets): no-preview plans have no warning.
    expect(counts['TOKENS/warn']).toEqual({ drawn: 0, withheld: 2 * 3 * 31 * 41 })
  })

  it('the Usage tab with a warned plan says where the warnings are, in 24 columns, on its last row', () => {
    const state = { ...sweepState(b, 'busy', 'both'), activeTab: 'TOKENS' as const }
    for (const [rows, width] of [[20, 64], [6, 24], [1, 24], [0, 40]] as const) {
      const frame = paneFrameLines(state, rows, 'auto', width)
      expect(frame.some(line => line.key === 'buttons'), `${rows}x${width}`).toBe(false)
      expect(frame.at(-1), `${rows}x${width}`).toEqual({ key: 'approve-hint', text: 'Warnings on Progress tab', tone: 'warning' })
    }
    expect(paneFrameLines(state, 20, 'auto', 64)).toHaveLength(20)
  })

  it('MISSION_PROPOSED from the Usage tab lands on Progress, where Approve sits under both warnings', () => {
    const preview = { ...(sweepState(b, 'small', 'both').planPreview as NonNullable<ReturnType<typeof sweepState>['planPreview']>) }
    const onUsage = reduceUiState(initialUiState(), { type: 'TAB_SELECTED', tab: 'TOKENS' })
    expect(onUsage.activeTab).toBe('TOKENS')
    const staged = reduceUiState(onUsage, { type: 'MISSION_PROPOSED', missionId: 'm', anchorHash: 'a'.repeat(64), missionHash: 'b'.repeat(64), baseCommit: 'c'.repeat(40), proposedTurn: 1, anchorTotals: { oc: 1, inv: 1, pr: 1 }, preview })
    expect(staged.activeTab).toBe('PROGRESS')
    const frame = paneFrameLines(staged)
    expect(drawsApprove(frame, staged)).toBe(true)
    expect(textOf(frame, 'no-verify')).toBe(NO_VERIFICATION_LINE)
    expect(textOf(frame, 'breaking-edits')).toBe(BREAKING_TEST_EDITS_LINE)
    // The `2` hotkey back to Usage withholds Approve again.
    const back = reduceUiState(staged, { type: 'TAB_SELECTED', tab: 'TOKENS' })
    expect(drawsApprove(paneFrameLines(back), back)).toBe(false)
  })

  it('Usage-tab frames of plans with no warning are byte-identical to 470ac42 (every plan state, rows 0..30, widths 24..64)', () => {
    const baseline = JSON.parse(read('spec/fixtures/fix-live-3e-usage-baseline.json')) as Record<string, string>
    const hashes = new Map<string, ReturnType<typeof createHash>>()
    for (const c of allTabCases(b, ['none'], ['TOKENS'])) {
      const key = `${c.plan}/${c.planState}/${c.rows}`
      if (!hashes.has(key)) hashes.set(key, createHash('sha256'))
      hashes.get(key)?.update(`${c.columns}:${JSON.stringify(paneFrameLines(c.state, c.rows, 'auto', c.width))}\n`)
    }
    expect(Object.keys(baseline)).toHaveLength(248)
    expect(Object.fromEntries([...hashes].map(([key, hash]) => [key, hash.digest('hex')]))).toEqual(baseline)
  })
})
