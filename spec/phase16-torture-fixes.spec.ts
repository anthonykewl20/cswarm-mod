// v0.1.16 torture fixes, failing-first, from a live 3-wave run (escrow-four-fixes):
//   1. a bounded one-pass in-worktree gate repair (`wN-<task>-gatefix`) after a post-turn gate;
//   2. `.swarm/wt/_staging` is always released, so `git checkout swarm/<id>` works from the root;
//   3. an intermediate wave is reviewed on the outcomes it covers (later ones are DEFERRED);
//   4. a devops/config-only task records a static_audit check; PR-* rows carry the wave's commit;
//   5. a stopped run's wake-up never says "nothing was merged" next to earlier merged commits;
//   6. 280-char (now 450-char) goals, a wrapped red error in the pane, and `Wave N · Failed` rows.
// Every scenario runs a real git repo; no model.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { FLAT_CHECK_MAX, FLAT_GOAL_MAX } from '../shared/flat-mission'
import type { StagingFacts, SwarmEvent, TaskPacket, TaskProgressRecord } from '../shared/schemas'
import { PANE_TEXT_WIDTH, WAKE_NEXT_STEP, WAKE_NEXT_STEP_FOLLOW_UP, formatStoppedStagingLine, formatWakePrompt, initialUiState, paneAsciiFrame, phaseBadge, reduceUiState, wrapAtBreaks } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { emptyProofLedger, proofLedgerErrors, proofLedgerPath, stampVerifiedCommit } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { GATE_REPAIR_MAX_TURNS } from '../supervisor/prompts'
import type { AgentTransportRequest } from '../supervisor/transport'
import { isDevopsConfigPath } from '../supervisor/workflow-audit'
import { stagingWorktreePath } from '../supervisor/worktree-manager'
import { CLI, MISSION_ID, SLOW, ScriptedTransport, anchorOf, capsOf, cand, missionOf, planVia, repoWith, requiredIdsOf, reviewPacket, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, runCli, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const AT = '2026-12-11T10:00:00.000Z'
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
/** Leaves the `cost < 0` RangeError unpinned: `src/rate-limiter.js:6 <-><=` survives. */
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

const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
const decisionsOf = (run: { board: { decisions: { decision: string }[] } }): string[] => run.board.decisions.map(item => item.decision)
const limiterRepo = () => repoWith({ ...PKG, 'src/rate-limiter.js': LIMITER_BASE, 'test/rate-limiter.test.js': LIMITER_TEST_BASE })
const mission = () => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]))

const done = (req: AgentTransportRequest, files: Record<string, string>, extra: Partial_ = {}): Partial_ => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' }, ...extra }
}
const featurePlan = (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'take() exported from src/' } as never])

// ---------------------------------------------------------------------------------------------
// 1. One bounded gate repair in the same worktree

describe('fix 1: a post-turn gate failure gets one bounded in-worktree repair pass', () => {
  it('SURVIVING_MUTANT after a passing verify: w1-T1-gatefix (4 turns) gets the exact failure and the checks, adds the test and merges', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new ScriptedTransport({
      orchestrator: featurePlan,
      worker: req => done(req, { 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': req.agentRunId.endsWith('-gatefix') ? TAKE_ALL_BRANCHES : TAKE_BOUNDARY_ONLY }),
    })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.ids().filter(id => id.startsWith('w1-T1'))).toEqual(['w1-T1', 'w1-T1-gatefix'])
    const repair = transport.calls.find(call => call.agentRunId === 'w1-T1-gatefix') as AgentTransportRequest
    expect(repair.cwd).toBe(transport.calls.find(call => call.agentRunId === 'w1-T1')?.cwd)
    expect(repair.maxTurns).toBe(GATE_REPAIR_MAX_TURNS)
    expect(GATE_REPAIR_MAX_TURNS).toBe(4)
    const prompt = repair.prompt.userMessage
    expect(prompt).toContain('<GATE_REPAIR>')
    expect(prompt).toContain('SURVIVING_MUTANT')
    expect(prompt).toContain('src/rate-limiter.js:6 <-><=')
    expect(prompt).toContain('OC-1:')
    expect(run.board.agent_ledger.map(entry => entry.agent_run_id)).toContain('w1-T1-gatefix')
    expect(repo.git('show', `swarm/${MISSION_ID}:test/take.test.js`)).toBe(TAKE_ALL_BRANCHES.trimEnd())
  })

  it('a worker that already reached its soft cap gets no repair pass and fails SURVIVING_MUTANT', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new ScriptedTransport({
      orchestrator: featurePlan,
      worker: req => done(req, { 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': req.agentRunId.endsWith('-gatefix') ? TAKE_ALL_BRANCHES : TAKE_BOUNDARY_ONLY }, { peak: capsOf('sonnet').softCap }),
    })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^SURVIVING_MUTANT: T1: /)
    expect(transport.ids()).not.toContain('w1-T1-gatefix')
  })
})

// ---------------------------------------------------------------------------------------------
// 2 + 4. A Wave-3 failure after two merged waves: staging released, commits checkpointed

const INDEX_REEXPORT = "export { createBucket } from './rate-limiter.js'\n"
const VERSION = "export const LIMITER_VERSION = '2.0.0'\n"

describe('fixes 2 and 4: a Wave-3 SURVIVING_MUTANT after waves 1-2 merged', () => {
  it('releases _staging so the root repo can check out swarm/<id>, and PR-1 carries the wave-2 commit', { timeout: SLOW * 2 }, async () => {
    const repo = repoWith({ ...PKG, 'src/rate-limiter.js': LIMITER_BASE, 'src/index.js': '', 'src/version.js': '', 'test/rate-limiter.test.js': LIMITER_TEST_BASE })
    const transport = new ScriptedTransport({
      orchestrator: req =>
        planVia(req, [
          { ...cand('T1', { edit_targets: ['src/index.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'wiring', test_seam: 'src/index.js re-export' } as never,
          { ...cand('T2', { edit_targets: ['src/version.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'], depends_on: ['T1'] }), task_mode: 'wiring', test_seam: 'src/version.js constant' } as never,
          { ...cand('T3', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'], depends_on: ['T2'] }), task_mode: 'feature', test_seam: 'take() exported from src/' } as never,
        ]),
      worker: req => {
        const task = req.task as TaskPacket
        if (task.task_id === 'T1') return done(req, { 'src/index.js': INDEX_REEXPORT })
        if (task.task_id === 'T2') return done(req, { 'src/version.js': VERSION })
        return done(req, { 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': TAKE_BOUNDARY_ONLY })
      },
    })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^SURVIVING_MUTANT: T3: /)
    expect(run.board.waves.map(wave => wave.phase)).toEqual(['MERGED', 'MERGED', expect.not.stringMatching(/^MERGED$/)])
    const wave2 = run.board.waves[1]?.merged_commit as string
    expect(wave2).toMatch(/^[0-9a-f]{40}$/)
    // The preserved branch keeps waves 1-2; the worktree that held it is gone.
    expect(repo.git('rev-parse', `swarm/${MISSION_ID}`)).toBe(wave2)
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(false)
    const checkout = spawnSync('git', ['checkout', `swarm/${MISSION_ID}`], { cwd: repo.root, encoding: 'utf8' })
    expect(checkout.status, checkout.stderr).toBe(0)
    expect(readFileSync(join(repo.root, 'src/version.js'), 'utf8')).toBe(VERSION)
    // The ledger on disk names the commit PR-1 last held at.
    const pr1 = ledgerOf(repo.root).entries.find(entry => entry.proof_id === 'PR-1')
    expect(pr1?.status).toBe('VERIFIED')
    expect(pr1?.commit).toBe(wave2)
  })
})

// ---------------------------------------------------------------------------------------------
// 3. Wave-scoped intermediate review

describe('fix 3: an intermediate wave is judged on the outcomes it covers', () => {
  const anchor = anchorOf(['OC-1', 'OC-2', 'OC-3', 'OC-4', 'OC-5'], [{ id: 'PR-1', cmd: 'true' }])
  const plan = (req: AgentTransportRequest) =>
    planVia(req, [
      cand('T1', { satisfies_outcomes: ['OC-1', 'OC-5'], produces_proofs: ['PR-1'] }),
      cand('T2', { satisfies_outcomes: ['OC-2', 'OC-3'], depends_on: ['T1'] }),
      cand('T3', { satisfies_outcomes: ['OC-4'], depends_on: ['T2'] }),
    ])
  /** Always the same rows: PASS for OC-1/OC-5, INV-1 and PR-1; later outcomes labelled DEFERRED or PENDING. */
  const fixedRows = (label: 'DEFERRED' | 'PENDING') => {
    const pass = (id: string) => ({ id, status: 'PASS' as const, evidence: `${id} checked in the diff` })
    return {
      verdict: 'PASS' as const,
      spec_verdict: 'PASS' as const,
      standards_verdict: 'PASS' as const,
      standards_findings: [],
      outcome_matrix: [pass('OC-1'), pass('OC-5'), ...['OC-2', 'OC-3', 'OC-4'].map(id => ({ id, status: label, evidence: 'later wave' }))],
      invariant_matrix: [pass('INV-1')],
      proof_matrix: [pass('PR-1')],
      fixes: [],
      summary: 'Wave 1 meets its contracts.',
    }
  }

  for (const label of ['DEFERRED', 'PENDING'] as const) {
    it(`wave 1 (OC-1, OC-5) passes in one review turn with OC-2..4 labelled ${label}: no reviewer-w1-repair`, { timeout: SLOW }, async () => {
      const repo = repoWith()
      const transport = new ScriptedTransport({ orchestrator: plan, reviewer: (req, nth) => ({ packet: nth === 1 ? fixedRows(label) : reviewPacket(req, 'PASS') }) })
      const run = await runMission(repo, missionOf(anchor), transport)
      expect(run.result.status, run.result.reason).toBe('DONE')
      expect(transport.ids()).toContain('reviewer-w1')
      expect(transport.ids()).not.toContain('reviewer-w1-repair')
      const first = transport.calls.find(call => call.agentRunId === 'reviewer-w1') as AgentTransportRequest
      expect(requiredIdsOf(first)).toEqual(['OC-1', 'OC-5', 'INV-1', 'PR-1'])
      expect(first.prompt.userMessage).toContain('DEFERRED_OUTCOMES: OC-2, OC-3, OC-4')
    })
  }

  it('wave 1 may omit OC-2..4 entirely; the final wave must still PASS every OC explicitly', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const omitting = (req: AgentTransportRequest) => {
      const packet = reviewPacket(req, 'PASS')
      return { packet: { ...packet, outcome_matrix: packet.outcome_matrix.filter(row => row.id !== 'OC-3') } }
    }
    const transport = new ScriptedTransport({ orchestrator: plan, reviewer: req => (req.agentRunId === 'reviewer-w3' ? omitting(req) : { packet: reviewPacket(req, 'PASS') }) })
    const run = await runMission(repo, missionOf(anchor), transport)
    const first = transport.calls.find(call => call.agentRunId === 'reviewer-w1') as AgentTransportRequest
    expect(requiredIdsOf(first).filter(id => id.startsWith('OC-'))).toEqual(['OC-1', 'OC-5'])
    expect(transport.ids()).not.toContain('reviewer-w1-repair')
    const final = transport.calls.find(call => call.agentRunId === 'reviewer-w3') as AgentTransportRequest
    expect(requiredIdsOf(final).filter(id => !id.startsWith('PR-'))).toEqual(['OC-1', 'OC-2', 'OC-3', 'OC-4', 'OC-5', 'INV-1'])
    expect(final.prompt.userMessage).not.toContain('DEFERRED_OUTCOMES')
    expect(transport.ids()).toContain('reviewer-w3-repair')
    expect(run.result.status, run.result.reason).toBe('DONE')
  })
})

// ---------------------------------------------------------------------------------------------
// 4. DEVOPS blocking and an honest ledger

const SHA = 'b4ffde65f46336ab88eb53be808477a3936bae11'
const CI_GOOD = ['name: ci', 'on: [push]', 'permissions:', '  contents: read', 'jobs:', '  test:', '    runs-on: ubuntu-latest', '    timeout-minutes: 10', '    steps:', `      - uses: actions/checkout@${SHA} # v4.1.1`, '      - run: npm test', ''].join('\n')
const CI_LOOSE = ['name: ci', 'on: [push]', 'jobs:', '  test:', '    runs-on: ubuntu-latest', '    steps:', `      - uses: actions/checkout@${SHA} # v4.1.1`, '      - run: npm test', ''].join('\n')

describe('fix 4: devops blocking and a static_audit task check', () => {
  it('isDevopsConfigPath knows .github/, Dockerfiles, dependabot and CODEOWNERS, and nothing else', () => {
    for (const path of ['.github/workflows/ci.yml', '.github/actions/setup/action.yml', 'Dockerfile', 'docker/Dockerfile.prod', 'Dockerfile-dev', '.github/dependabot.yml', 'dependabot.yaml', 'CODEOWNERS', 'docs/CODEOWNERS']) expect(isDevopsConfigPath(path), path).toBe(true)
    for (const path of ['src/ci.yml', 'src/Dockerfiles.ts', 'README.md', 'package.json', 'test/github.test.js']) expect(isDevopsConfigPath(path), path).toBe(false)
  })

  it('a workflow-only task records {static_audit, workflow_audit: pass, findings: 0} and no wiring waivers', { timeout: SLOW }, async () => {
    const repo = repoWith({ '.github/workflows/ci.yml': CI_GOOD.replace('timeout-minutes: 10', 'timeout-minutes: 30') })
    const verify = 'grep -q "timeout-minutes: 10" .github/workflows/ci.yml'
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['.github/workflows/ci.yml'], verify_cmd: verify, produces_proofs: ['PR-1'] }), task_mode: 'wiring', test_seam: 'the workflow file' } as never]),
      worker: req => done(req, { '.github/workflows/ci.yml': CI_GOOD }),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: verify }])), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    const ledger = ledgerOf(repo.root)
    expect(ledger.task_checks).toContainEqual({ task_id: 'T1', assurance_level: 'static_audit', files: ['.github/workflows/ci.yml'], red_on_base: false, mutants_killed: 0, workflow_audit: 'pass', findings: 0 })
    expect(ledger.waivers.filter(item => item.scope_id === 'T1')).toEqual([])
    expect(proofLedgerErrors(ledger)).toEqual([])
  })

  it('a task that edits a workflow without permissions: or timeout-minutes: fails DEVOPS-03 and DEVOPS-05', { timeout: SLOW }, async () => {
    const repo = repoWith({ '.github/workflows/ci.yml': CI_GOOD })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['.github/workflows/ci.yml'], verify_cmd: 'true', produces_proofs: ['PR-1'] }), task_mode: 'wiring', test_seam: 'the workflow file' } as never]),
      worker: req => done(req, { '.github/workflows/ci.yml': CI_LOOSE }),
    })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^WORKFLOW_AUDIT_FAILED: T1: 2 blocking finding\(s\): DEVOPS-03 \.github\/workflows\/ci\.yml:1, DEVOPS-05 \.github\/workflows\/ci\.yml:4/)
  })

  it('`audit-workflows --strict` exits 1 on DEVOPS-03/05 in an untouched workflow; without --strict they are warnings', async () => {
    const repo = tempRepo()
    repo.write('.github/workflows/ci.yml', CI_LOOSE)
    repo.commit('loose workflow')
    const loose = await runCli(CLI, ['audit-workflows', '--repo', repo.root, '--json', '--no-linters'], repo.root)
    const strict = await runCli(CLI, ['audit-workflows', '--repo', repo.root, '--json', '--no-linters', '--strict'], repo.root)
    expect(loose.code, loose.stderr).toBe(0)
    expect(strict.code, strict.stderr).toBe(1)
    const rules = (out: string) => (JSON.parse(out) as { findings: { rule: string; severity: string }[] }).findings.filter(item => item.severity === 'blocking').map(item => item.rule)
    expect(rules(loose.stdout)).toEqual([])
    expect(rules(strict.stdout).sort()).toEqual(['DEVOPS-03', 'DEVOPS-05'])
  })

  it('the proof ledger accepts static_audit and a commit OID, and rejects a static_audit without its audit or a short OID', () => {
    const ledger = emptyProofLedger(MISSION_ID, 'a'.repeat(64))
    ledger.task_checks = [{ task_id: 'T1', assurance_level: 'static_audit', files: ['.github/workflows/ci.yml'], red_on_base: false, mutants_killed: 0, workflow_audit: 'pass', findings: 0 }]
    ledger.entries = [
      { proof_id: 'PR-1', command_sha256: 'c'.repeat(64), status: 'VERIFIED', covered_tree_or_files_hash: `files:${'d'.repeat(64)}`, last_verified_wave: 1, exit_code: 0, duration_ms: 5, log_path: '.swarm/logs/PR-1.log' },
      { proof_id: 'PR-2', command_sha256: 'e'.repeat(64), status: 'FAILED', covered_tree_or_files_hash: `files:${'d'.repeat(64)}`, last_verified_wave: 1, exit_code: 1, duration_ms: 5, log_path: '.swarm/logs/PR-2.log' },
    ]
    expect(stampVerifiedCommit(ledger, 'f'.repeat(40))).toBe(1)
    expect(ledger.entries.map(entry => entry.commit)).toEqual(['f'.repeat(40), undefined])
    expect(proofLedgerErrors(ledger)).toEqual([])
    const check = ledger.task_checks[0] as NonNullable<ProofLedger['task_checks']>[number]
    expect(proofLedgerErrors({ ...ledger, task_checks: [{ ...check, workflow_audit: undefined }] }).length).toBeGreaterThan(0)
    expect(proofLedgerErrors({ ...ledger, entries: [{ ...(ledger.entries[0] as ProofLedger['entries'][number]), commit: 'abc123' }] }).length).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------------------------
// 5 + 6. Wake-ups, titles and the pane

const staging = (ahead: number): StagingFacts => ({ branch: `swarm/${MISSION_ID}`, base_branch: 'main', base_commit: 'a'.repeat(40), head_commit: 'b'.repeat(40), commits_ahead: ahead, staged: [], base_untouched: true })
const LONG_REASON =
  'SURVIVING_MUTANT: T3: `node --test test/*.test.js` still passed with 1 of 6 mutant(s) applied: src/escrow/release-funds.js:42 <-><= (operator boundary); add a test that fails on src/escrow/release-funds.js:42 <-><='

/** Needs all 5 pane lines at 64 columns. */
const LONGER_REASON = `${LONG_REASON} and on src/escrow/settle.js:17 ===->!== (equality flip) in settle()`

const stopped = (code: string, reason: string, ahead: number): Extract<SwarmEvent, { type: 'BLOCKED' }> =>
  ({ type: 'BLOCKED', at: AT, mission_id: MISSION_ID, reason, code, task_id: 'T3', board_status: code.startsWith('WORKER_') ? 'BLOCKED' : 'FAILED', staging: staging(ahead) }) as Extract<SwarmEvent, { type: 'BLOCKED' }>

function progressTask(id: string, wave: number): TaskProgressRecord {
  return {
    task_id: id,
    title: `Build the ${id} part of escrow release`,
    wave,
    worker_id: `W-${id}`,
    tier: 'sonnet',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    measured_initial_tokens: 40_000,
    status: 'QUEUED',
    current_action: '',
    turn: 0,
    max_turns: 4,
    step_context_tokens: 0,
    peak_step_context_tokens: 0,
  } as TaskProgressRecord
}

function runningState(): SwarmUiState {
  let state: SwarmUiState = { ...initialUiState(false), phase: 'STARTING' }
  const plan: SwarmEvent = {
    type: 'PROGRESS',
    at: AT,
    mission_id: MISSION_ID,
    wave_number: 0,
    message: 'plan ready: 3 task(s) in 3 wave(s)',
    plan: { staging_branch: `swarm/${MISSION_ID}`, total_waves: 3, waves: [1, 2, 3].map(n => ({ wave_number: n, task_ids: [`T${n}`] })), tasks: [1, 2, 3].map(n => progressTask(`T${n}`, n)) },
  }
  state = reduceUiState(state, { type: 'SWARM_EVENT', event: plan })
  for (const [from, to] of [[1, 2], [2, 3]] as const) state = reduceUiState(state, { type: 'SWARM_EVENT', event: { type: 'WAVE_ROLLOVER', at: AT, mission_id: MISSION_ID, from_wave: from, to_wave: to, total_waves: 3 } })
  return state
}

describe('fix 5: a stopped run states its branch without contradiction', () => {
  it('commits ahead: "Wave 3 (T3) did not merge; 2 earlier commits remain"; none: "No commits merged onto"', () => {
    expect(formatStoppedStagingLine(staging(2), `swarm/${MISSION_ID}`, 3, 'T3')).toBe(`Wave 3 (T3) did not merge; 2 earlier commits remain on swarm/${MISSION_ID} (main untouched).`)
    expect(formatStoppedStagingLine(staging(1), `swarm/${MISSION_ID}`, 2, 'T2')).toBe(`Wave 2 (T2) did not merge; 1 earlier commit remains on swarm/${MISSION_ID} (main untouched).`)
    expect(formatStoppedStagingLine(staging(0), `swarm/${MISSION_ID}`, 1, 'T1')).toBe(`No commits merged onto swarm/${MISSION_ID} (main untouched).`)
  })

  it('a code gate wakes as failed with the follow-up Next step; an env blocker keeps the prerequisite Next step', () => {
    const gate = stopped('SURVIVING_MUTANT', LONG_REASON, 2)
    const gateState = reduceUiState(runningState(), { type: 'SWARM_EVENT', event: gate })
    const wake = formatWakePrompt(gate, gateState, 'n0nce')
    const flat = wake.replace(/\s+/g, ' ')
    expect(wake.split('\n')[1]).toBe(`Swarm stopped ${MISSION_ID}: failed.`)
    expect(flat).toContain(`Wave 3 (T3) did not merge; 2 earlier commits remain on swarm/${MISSION_ID} (main untouched).`)
    expect(flat).toContain(WAKE_NEXT_STEP_FOLLOW_UP)
    expect(flat).not.toContain(WAKE_NEXT_STEP)
    expect(wake).not.toContain('nothing was merged')
    expect(phaseBadge(gateState)).toBe('Failed')

    const env = stopped('WORKER_BLOCKER_MISSING_ENV_OR_CRED', 'WORKER_BLOCKER_MISSING_ENV_OR_CRED: T3: STRIPE_KEY is unset', 0)
    const envState = reduceUiState(runningState(), { type: 'SWARM_EVENT', event: env })
    const envFlat = formatWakePrompt(env, envState, 'n0nce').replace(/\s+/g, ' ')
    expect(envFlat).toContain(`No commits merged onto swarm/${MISSION_ID} (main untouched).`)
    expect(envFlat).toContain(WAKE_NEXT_STEP)
    expect(envFlat).not.toContain(WAKE_NEXT_STEP_FOLLOW_UP)
    expect(phaseBadge(envState)).toBe('Blocked')
  })

  it('REVIEW_REJECTED is a blocker title but a follow-up mission', () => {
    const review = stopped('REVIEW_REJECTED', 'REVIEW_REJECTED: rev-w3 failed OC-4', 2)
    const state = reduceUiState(runningState(), { type: 'SWARM_EVENT', event: { ...review, board_status: 'BLOCKED' } })
    expect(formatWakePrompt(review, state, 'n').replace(/\s+/g, ' ')).toContain(WAKE_NEXT_STEP_FOLLOW_UP)
    expect(phaseBadge(state)).toBe('Blocked')
  })
})

describe('fix 6: caps, a wrapped red error and a failed wave row', () => {
  it('goal, checks and guards take 450 characters (v0.1.16 100x planning raised 280)', () => {
    expect(FLAT_GOAL_MAX).toBe(450)
    expect(FLAT_CHECK_MAX).toBe(450)
  })

  it('wrapAtBreaks keeps every character in <= 64 columns, breaks after spaces, colons, commas and slashes, and never adds an ellipsis', () => {
    const lines = wrapAtBreaks(LONG_REASON, PANE_TEXT_WIDTH, 5)
    expect(lines.length).toBeGreaterThanOrEqual(4)
    expect(lines.length).toBeLessThanOrEqual(5)
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(64)
    expect(lines.join('')).not.toMatch(/…|\.\.\./)
    expect(lines.map(line => line.trim()).join(' ').replace(/\s+/g, '')).toBe(LONG_REASON.replace(/\s+/g, ''))
    for (const line of lines.slice(0, -1)) expect(line.trimEnd(), line).toMatch(/[^\s]*[ :,/]?$/)
    expect(lines.slice(0, -1).some(line => /[:/,]$/.test(line.trimEnd()))).toBe(true)
  })

  it('the stopped pane shows `Wave 3 · Failed · 0/1` and the whole red error, every line <= 64 columns', () => {
    const state = reduceUiState(runningState(), { type: 'SWARM_EVENT', event: stopped('SURVIVING_MUTANT', LONGER_REASON, 2) })
    const text = paneAsciiFrame(state)
    const flat = text.join('\n')
    expect(flat).toMatch(/Wave 3 · Failed · 0\/1/)
    expect(flat).not.toMatch(/Wave 3 · Verifying/)
    expect(flat).not.toMatch(/…|\.\.\./)
    // The tail of a 5-line error survives whole: 4 lines and an ellipsis would cut it.
    expect(text.join(' ').replace(/\s+/g, '')).toContain('and on src/escrow/settle.js:17 ===->!== (equality flip) in settle()'.replace(/\s+/g, ''))
  })
})
