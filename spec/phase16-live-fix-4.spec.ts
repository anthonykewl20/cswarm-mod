// FIX-LIVE-4: a declared seam defers the downstream task's models and tests to its wave.
//
// Live run: T1 (wave 1) changed checkQuota from a boolean to { allowed, remaining }; T2 (wave 2,
// seam_contract.upstream_files [src/quota.ts]) was to update the dispatcher. The per-task models
// gate re-ran the `quota-block` row (quota + dispatcher) on T1's worktree alone, the old
// `if (checkQuota(...))` saw a truthy object and T1 FAILED PROPERTY_VIOLATED: a fix T1 may not make.
// Now a row (and a wave check) over the downstream task's files is DEFERRED to that task's wave,
// recorded, run there (and at the end), and an unresolved deferral never reaches DONE.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SpecCard, TaskPacket } from '../shared/schemas'
import { isCodeGateFailure } from '../shared/ui-state'
import { emptyProofLedger, proofLedgerErrors, proofLedgerPath, recordSeamDeferral, saveProofLedger, unresolvedSeamDeferrals } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { ORCHESTRATOR_SYSTEM_PROMPT, buildOpusReviewerPrompt } from '../supervisor/prompts'
import { rowSeamDeferral, seamDeferredFiles, seamDownstreamOf, waveSeamTargets } from '../supervisor/seam-deferral'
import type { SeamPlanTask } from '../supervisor/seam-deferral'
import { SwarmEngine } from '../supervisor/swarm-engine'
import { attributeFault } from '../supervisor/telemetry'
import type { AgentTransportRequest } from '../supervisor/transport'
import { parseVerifyLedger, serializeVerifyLedger, verifyRun } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

// ---------------------------------------------------------------------------------------------
// Fixtures: a quota check (boolean) and a dispatcher that branches on it.

const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
const decisionsOf = (run: { board: { decisions: { decision: string }[] } }): string[] => run.board.decisions.map(item => item.decision)
const stagingRows = (repo: TempRepo): VerifyRow[] => parseVerifyLedger(repo.git('show', `swarm/${MISSION_ID}:verify/ledger.tsv`) + '\n').rows
const isGatefix = (req: AgentTransportRequest): boolean => req.agentRunId.endsWith('-gatefix')
const done = (req: AgentTransportRequest, files: Record<string, string>): Partial_ => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}

const SUITE = 'node --test test/*.test.js'
const PKG = { 'package.json': '{ "name": "quota", "private": true, "type": "module" }\n' }
const QUOTA_BOOL = 'export function checkQuota(used, limit) {\n  return used < limit\n}\n'
const QUOTA_OBJECT = 'export function checkQuota(used, limit) {\n  return { allowed: used < limit, remaining: Math.max(0, limit - used) }\n}\n'
/** A quota-only break: one send over the limit is allowed. */
const QUOTA_OBJECT_OFF_BY_ONE = QUOTA_OBJECT.replace('allowed: used < limit', 'allowed: used <= limit')
const DISPATCH_TRUTHY = [
  "import { checkQuota } from './quota.js'",
  'export function dispatch(used, limit) {',
  "  if (checkQuota(used, limit)) return { status: 'sent', used: used + 1 }",
  "  return { status: 'throttled', used }",
  '}',
  '',
].join('\n')
const DISPATCH_ALLOWED = DISPATCH_TRUTHY.replace('if (checkQuota(used, limit))', 'if (checkQuota(used, limit).allowed)')
/** T2 touches the dispatcher but keeps the truthy branch (a comment only). */
const DISPATCH_TRUTHY_TOUCHED = `// dispatcher: sends while the quota allows\n${DISPATCH_TRUTHY}`

const testOf = (imports: string, body: string[]): string => [`import { test } from 'node:test'`, `import assert from 'node:assert/strict'`, imports, '', ...body, ''].join('\n')
/** Shape-agnostic: holds for the boolean and the object alike. */
const QUOTA_TEST_BASE = testOf("import { checkQuota } from '../src/quota.js'", ["test('a fresh quota allows', () => {", '  assert.ok(checkQuota(0, 2))', '})'])
const QUOTA_TEST_OBJECT = testOf("import { checkQuota } from '../src/quota.js'", [
  "test('allowed below the limit', () => {",
  '  assert.deepEqual(checkQuota(0, 2), { allowed: true, remaining: 2 })',
  '})',
  "test('refused at the limit', () => {",
  '  assert.deepEqual(checkQuota(2, 2), { allowed: false, remaining: 0 })',
  '})',
])
/** Weak: the off-by-one at the limit goes unseen by the tests (only the model sees it). */
const QUOTA_TEST_WEAK = testOf("import { checkQuota } from '../src/quota.js'", ["test('a fresh quota allows', () => {", '  assert.equal(checkQuota(0, 2).allowed, true)', '})'])
const DISPATCH_TEST_STRONG = testOf("import { dispatch } from '../src/dispatcher.js'", [
  "test('sends twice, then throttles at limit 2', () => {",
  "  assert.equal(dispatch(0, 2).status, 'sent')",
  "  assert.equal(dispatch(1, 2).status, 'sent')",
  "  assert.equal(dispatch(2, 2).status, 'throttled')",
  '})',
])
const DISPATCH_TEST_WEAK = testOf("import { dispatch } from '../src/dispatcher.js'", ["test('the first send goes out', () => {", "  assert.equal(dispatch(0, 2).status, 'sent')", '})'])

/** The live `quota-block` model (quota + dispatcher), its probe reading a boolean or `.allowed`. */
const blockModel = (probe: string): string => `let q, d
export const quotaModel = {
  name: 'quota',
  targetExports: [{ modulePath: 'src/quota.js', symbols: ['checkQuota'] }, { modulePath: 'src/dispatcher.js', symbols: ['dispatch'] }],
  bind(x) { q = x['src/quota.js']; d = x['src/dispatcher.js'] },
  initialStates: [{ used: 0, limit: 2, last: null }],
  actions: {
    send: { inputs: [1], allowTotalPrecondition: true, precondition: s => s.used <= s.limit,
      step: s => { const r = d.dispatch(s.used, s.limit); return { used: r.used, limit: s.limit, last: r.status } },
      postcondition: (before, _i, after) => (before.used < before.limit ? after.last === 'sent' && after.used === before.used + 1 : after.last === 'throttled' && after.used === before.used) },
    probe: { inputs: [0], allowTotalPrecondition: true, precondition: s => s.used <= s.limit,
      step: s => ({ ...s, last: ${probe} ? 'open' : 'closed' }),
      postcondition: (before, _i, after) => (after.last === 'open') === (before.used < before.limit) },
  },
  invariants: { 'never-over-limit': s => s.used <= s.limit },
  liveness: { 'reaches-throttle': { isGoal: s => s.last === 'throttled' } },
}
`
const BLOCK_MODEL_BOOL = blockModel('q.checkQuota(s.used, s.limit)')
const BLOCK_MODEL_OBJECT = blockModel('q.checkQuota(s.used, s.limit).allowed')
/** A quota-only rule, shape-agnostic: it holds on either side of the seam. */
const RULE_MODEL = `let q
const allowed = r => (typeof r === 'object' && r !== null ? r.allowed : r)
export const ruleModel = {
  name: 'quota-rule',
  targetExports: [{ modulePath: 'src/quota.js', symbols: ['checkQuota'] }],
  bind(x) { q = x['src/quota.js'] },
  initialStates: [{ used: 0, limit: 2, open: null }],
  actions: {
    use: { inputs: [1], allowTotalPrecondition: true, precondition: s => s.used <= s.limit,
      step: s => { const open = Boolean(allowed(q.checkQuota(s.used, s.limit))); return open ? { used: s.used + 1, limit: s.limit, open } : { ...s, open } },
      postcondition: (before, _i, after) => after.open === (before.used < before.limit) },
  },
  invariants: { 'never-over-limit': s => s.used <= s.limit },
  liveness: { 'reaches-refusal': { isGoal: s => s.open === false } },
}
`
const row = (p: Partial<VerifyRow> & { property_id: string }): VerifyRow => ({ kind: 'block', tier: 'unverified', status: 'never_run', covered_files: [], files_sha256: '-', model_export: 'test:anchor', red_proven: false, mutants: '-', updated_commit: '-', ...p })
const BLOCK_ROW = row({ property_id: 'quota-block', covered_files: ['src/dispatcher.js', 'src/quota.js'], model_export: 'verify/models/quota.model.mjs#quotaModel' })
const RULE_ROW = row({ property_id: 'quota-rule', covered_files: ['src/quota.js'], model_export: 'verify/models/rule.model.mjs#ruleModel' })

/** The repo with both rows synced by `verify run` (pass, red proven) and committed. */
async function quotaRepo(dispatchTest: string): Promise<TempRepo> {
  const repo = repoWith({
    ...PKG,
    'src/quota.js': QUOTA_BOOL,
    'src/dispatcher.js': DISPATCH_TRUTHY,
    'test/quota.test.js': QUOTA_TEST_BASE,
    'test/dispatcher.test.js': dispatchTest,
    'verify/models/quota.model.mjs': BLOCK_MODEL_BOOL,
    'verify/models/rule.model.mjs': RULE_MODEL,
    'verify/ledger.tsv': serializeVerifyLedger([BLOCK_ROW, RULE_ROW]),
  })
  const run = await verifyRun(repo.root)
  expect(run.ok, run.lines.map(line => line.line).join('\n')).toBe(true)
  repo.commit('verify run')
  return repo
}

const CARD: SpecCard = { why: 'checkQuota reports how much quota is left', playbook: 'refactor', door_type: 'two_way', verbatim_literals: [], boundary_matrix: [{ case: 'at limit', input: 'used=2 limit=2', expected: 'refused' }], error_partition: ['otherwise: refused'] }
const SEAM = { upstream_files: ['src/quota.js'], invariant: 'dispatch sends only while checkQuota(used, limit).allowed' }
const T1_TARGETS = ['src/quota.js', 'test/quota.test.js', 'verify/models/quota.model.mjs']
/** Mutation testing waived: only the models (and the wave gates) decide. */
const quotaMission = () => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: SUITE }]), { constraints: ['mutation testing is waived for this mission'] })
const t1 = () => ({ ...cand('T1', { edit_targets: T1_TARGETS, verify_cmd: 'node --test test/quota.test.js', produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'checkQuota exported from src/quota.js', spec_card: CARD })
const t2 = (seam: boolean) => ({
  ...cand('T2', { edit_targets: ['src/dispatcher.js', 'test/dispatcher.test.js'], verify_cmd: SUITE, depends_on: ['T1'], produces_proofs: ['PR-1'] }),
  task_mode: 'feature',
  test_seam: 'dispatch exported from src/dispatcher.js',
  spec_card: seam ? { ...CARD, seam_contract: SEAM } : CARD,
})
const twoWave = (req: AgentTransportRequest) => planVia(req, [t1() as never, t2(true) as never])
const t1Writes = (quota: string, test: string) => ({ 'src/quota.js': quota, 'test/quota.test.js': test, 'verify/models/quota.model.mjs': BLOCK_MODEL_OBJECT })

// ---------------------------------------------------------------------------------------------
// The predicate (pure)

const plan: SeamPlanTask[] = [
  { task_id: 'T1', wave: 1, edit_targets: T1_TARGETS },
  { task_id: 'T2', wave: 2, edit_targets: ['src/dispatcher.js', 'test/dispatcher.test.js', 'verify/ledger.tsv'], spec_card: { seam_contract: { upstream_files: ['src/quota.js:1-3'], invariant: 'x' } } },
  { task_id: 'T3', wave: 2, edit_targets: ['src/other.js'], spec_card: { seam_contract: { upstream_files: ['src/elsewhere.js'], invariant: 'x' } } },
  { task_id: 'T4', wave: 1, edit_targets: ['src/peer.js'], spec_card: { seam_contract: { upstream_files: ['src/quota.js'], invariant: 'x' } } },
]

describe('seamDeferredFiles: only a declared seam on a later wave defers', () => {
  it("names the later-wave tasks whose seam_contract.upstream_files meet this task's edit_targets (ranges stripped, verify outputs dropped)", () => {
    expect(seamDownstreamOf(plan, plan[0] as SeamPlanTask)).toEqual([{ task_id: 'T2', wave: 2, files: ['src/dispatcher.js', 'test/dispatcher.test.js'], upstream: ['src/quota.js'] }])
    expect(seamDeferredFiles(plan, plan[0] as SeamPlanTask)).toEqual(['src/dispatcher.js', 'test/dispatcher.test.js'])
  })
  it('no seam, a seam on another file, or a same-wave seam defers nothing', () => {
    expect(seamDeferredFiles(plan.map(task => ({ ...task, spec_card: undefined })), plan[0] as SeamPlanTask)).toEqual([])
    expect(seamDeferredFiles(plan, plan[2] as SeamPlanTask)).toEqual([])
    expect(seamDeferredFiles([plan[0] as SeamPlanTask, plan[3] as SeamPlanTask], plan[0] as SeamPlanTask)).toEqual([])
  })
  it('a row over a deferred file goes to the downstream task; a row over upstream files only is never deferred', () => {
    expect(rowSeamDeferral(plan, plan[0] as SeamPlanTask, ['src/dispatcher.js', 'src/quota.js'])).toEqual({ task_id: 'T2', wave: 2, upstream: ['src/quota.js'] })
    expect(rowSeamDeferral(plan, plan[0] as SeamPlanTask, ['src/quota.js'])).toBeUndefined()
  })
  it("a wave defers to its tasks' latest downstream wave; a wave with no upstream seam defers nothing", () => {
    expect(waveSeamTargets(plan, 1)).toEqual({ wave: 2, files: ['src/dispatcher.js', 'test/dispatcher.test.js'], tasks: ['T1'] })
    expect(waveSeamTargets(plan, 2)).toBeUndefined()
  })
})

describe('seam deferrals in the proof ledger', () => {
  it('a DEFERRED check stays unresolved until a later PASS; the validator holds the rows to their shape', () => {
    const ledger = emptyProofLedger('quota', 'a'.repeat(64))
    recordSeamDeferral(ledger, { wave: 1, scope_id: 'T1', check: 'model:quota-block', status: 'DEFERRED', deferred_to: 'T2', detail: 'deferred to T2 (seam on src/quota.js)' })
    // The downstream task never ran: the check is unverified and the mission cannot reach DONE.
    expect(unresolvedSeamDeferrals(ledger).map(item => item.check)).toEqual(['model:quota-block'])
    recordSeamDeferral(ledger, { wave: 2, scope_id: 'T2', check: 'model:quota-block', status: 'FAIL', deferred_to: '-', detail: 'FAIL quota-block' })
    expect(unresolvedSeamDeferrals(ledger)).toHaveLength(1)
    recordSeamDeferral(ledger, { wave: 2, scope_id: 'T2', check: 'model:quota-block', status: 'PASS', deferred_to: '-', detail: 'pass quota-block' })
    expect(ledger.seam_deferrals).toHaveLength(2)
    expect(unresolvedSeamDeferrals(ledger)).toEqual([])
    expect(proofLedgerErrors(ledger)).toEqual([])
    expect(proofLedgerErrors({ ...ledger, seam_deferrals: [{ wave: 0, scope_id: 'T1', check: 'x', status: 'MAYBE', deferred_to: 'T2', detail: 'd' }] })).toEqual(['seam_deferrals[0]: { wave, scope_id, check, status, deferred_to, detail }'])
  })
})

describe('telemetry: a gate failure whose fix lies outside the task is a plan fault', () => {
  it('fixOutsideTargets reads PLAN_OMISSION, a gate failure inside the task stays MODEL_DRIFT', () => {
    expect(attributeFault({ gateFailed: true, fixOutsideTargets: true })).toBe('PLAN_OMISSION')
    expect(attributeFault({ gateFailed: true })).toBe('MODEL_DRIFT')
  })
})

describe('prompts: the seam deferral is stated to the orchestrator and the wave reviewer', () => {
  it('rule 2c says checks over a seam consumer run in its wave; the reviewer is told not to fail the wave for that mismatch', () => {
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain('checks over its files then run in its wave, not the earlier one')
    const anchor = anchorOf(['OC-1'], [])
    const review = (seam?: { wave: number; files: string[] }) =>
      buildOpusReviewerPrompt({
        mission: missionOf(anchor),
        anchor,
        wave: { wave_number: 1, review_cycle: 1, tasks: [{ ...cand('T1', { edit_targets: ['src/quota.js'] }), worker_id: 'w', worktree: 'w', receipt_hash: 'f'.repeat(64) } as TaskPacket], required_ids: ['OC-1'], ...(seam === undefined ? {} : { seam_deferred: seam }) },
        proofs: [],
        staging_branch: 'swarm/x',
        base_commit: 'a'.repeat(40),
        wave_base_head: 'a'.repeat(40),
        current_wave_diff: '',
        cumulative_diff: '',
      }).userMessage
    expect(review({ wave: 2, files: ['src/dispatcher.js'] })).toContain("SEAM_DEFERRED: a declared seam's consumer (src/dispatcher.js) is updated in wave 2")
    expect(review()).not.toContain('SEAM_DEFERRED')
  })
})

// ---------------------------------------------------------------------------------------------
// End to end (real git, real `node --test`, real models)

describe('the live seam: checkQuota boolean -> { allowed, remaining }, consumer in wave 2', () => {
  it('(a) T1 changes the shape, T2 updates the dispatcher: DONE; quota-block DEFERRED at T1, PASS at T2 and at the end', { timeout: SLOW * 3 }, async () => {
    const repo = await quotaRepo(DISPATCH_TEST_STRONG)
    const transport = new ScriptedTransport({
      orchestrator: twoWave,
      worker: req => (req.agentRunId.includes('T1') ? done(req, t1Writes(QUOTA_OBJECT, QUOTA_TEST_OBJECT)) : done(req, { 'src/dispatcher.js': DISPATCH_ALLOWED, 'test/dispatcher.test.js': DISPATCH_TEST_STRONG })),
    })
    const run = await runMission(repo, quotaMission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.ids().filter(id => id.endsWith('-gatefix'))).toEqual([])
    const decisions = decisionsOf(run)
    expect(decisions).toContain('SEAM_DEFERRED T1: quota-block deferred to T2 (seam on src/quota.js)')
    // T1's own gate ran the quota-only rule and not the row over the dispatcher.
    const t1Run = decisions.find(text => text.startsWith('VERIFY_RUN T1')) ?? ''
    expect(t1Run).toMatch(/quota-rule/)
    expect(t1Run).not.toMatch(/quota-block/)
    expect(decisions.find(text => text.startsWith('VERIFY_RUN T2'))).toMatch(/pass quota-block/)
    const ledger = ledgerOf(repo.root)
    const deferrals = ledger.seam_deferrals ?? []
    expect(deferrals).toContainEqual(expect.objectContaining({ wave: 1, scope_id: 'T1', check: 'model:quota-block', status: 'DEFERRED', deferred_to: 'T2', detail: expect.stringMatching(/^deferred to T2 \(seam on src\/quota\.js\)/) }))
    expect(deferrals).toContainEqual(expect.objectContaining({ wave: 2, scope_id: 'T2', check: 'model:quota-block', status: 'PASS' }))
    // The wave checks over the dispatcher: deferred at wave 1, run and passed at wave 2.
    for (const check of ['model:quota-block', 'replay:BASE_REGRESSION_BROKEN', 'proof:PR-1']) {
      expect(deferrals, check).toContainEqual(expect.objectContaining({ wave: 1, scope_id: 'wave-1', check, status: 'DEFERRED', deferred_to: 'wave-2' }))
      expect(deferrals, check).toContainEqual(expect.objectContaining({ wave: 2, scope_id: 'wave-2', check, status: 'PASS' }))
    }
    expect(unresolvedSeamDeferrals(ledger)).toEqual([])
    const checks = ledger.integration_checks ?? []
    expect(checks).toContainEqual(expect.objectContaining({ wave: 1, gate: 'BASE_REGRESSION_BROKEN', status: 'DEFERRED' }))
    expect(checks).toContainEqual(expect.objectContaining({ wave: 2, gate: 'BASE_REGRESSION_BROKEN', status: 'PASS' }))
    expect(checks).toContainEqual(expect.objectContaining({ wave: 2, gate: 'PROPERTY_MODELS', status: 'PASS' }))
    expect(checks.filter(check => check.status === 'FAIL')).toEqual([])
    // PR-1 ran at wave 2 (not on the half-done wave 1 tree) and holds at the end.
    expect(ledger.entries.find(entry => entry.proof_id === 'PR-1')).toMatchObject({ status: 'VERIFIED', last_verified_wave: 2 })
    expect(stagingRows(repo).find(item => item.property_id === 'quota-block')).toMatchObject({ status: 'pass' })
    // Had the downstream task never run (no later PASS), the final gate refuses DONE.
    const finalGate = (): void => (new SwarmEngine({ repoRoot: repo.root, transport: new ScriptedTransport({}) }) as unknown as { seamDeferralFinalGate(): void }).seamDeferralFinalGate()
    expect(finalGate).not.toThrow()
    saveProofLedger(repo.root, { ...ledger, seam_deferrals: deferrals.filter(row => row.status === 'DEFERRED') })
    expect(finalGate).toThrow(expect.objectContaining({ kind: 'BLOCKED', reason: expect.stringMatching(/^SEAM_DEFERRED_UNVERIFIED: model:quota-block \(deferred by .*proof:PR-1 .*replay:BASE_REGRESSION_BROKEN .*never passed/) }))
    expect(isCodeGateFailure('SEAM_DEFERRED_UNVERIFIED')).toBe(true)
  })

  it('(b) T2 keeps the truthy branch: the deferred row gates T2, FAILED PROPERTY_VIOLATED at T2 (never DONE)', { timeout: SLOW * 3 }, async () => {
    const repo = await quotaRepo(DISPATCH_TEST_WEAK)
    const transport = new ScriptedTransport({
      orchestrator: twoWave,
      worker: req => (req.agentRunId.includes('T1') ? done(req, t1Writes(QUOTA_OBJECT, QUOTA_TEST_OBJECT)) : done(req, { 'src/dispatcher.js': DISPATCH_TRUTHY_TOUCHED })),
    })
    const run = await runMission(repo, quotaMission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^PROPERTY_VIOLATED: T2: model quota-block failed on the changed code/)
    expect(run.board.tasks.T1?.status).toBe('DONE')
    expect(transport.ids()).toContain('w2-T2-gatefix')
    const deferrals = ledgerOf(repo.root).seam_deferrals ?? []
    expect(deferrals).toContainEqual(expect.objectContaining({ scope_id: 'T2', check: 'model:quota-block', status: 'FAIL' }))
    expect(unresolvedSeamDeferrals(ledgerOf(repo.root)).map(item => item.check)).toContain('model:quota-block')
  })

  it('(c) no seam declared: nothing is deferred, T1 fails PROPERTY_VIOLATED as before', { timeout: SLOW * 2 }, async () => {
    const repo = await quotaRepo(DISPATCH_TEST_WEAK)
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [t1() as never]),
      worker: req => done(req, t1Writes(QUOTA_OBJECT, QUOTA_TEST_OBJECT)),
    })
    const run = await runMission(repo, quotaMission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^PROPERTY_VIOLATED: T1: model quota-block failed on the changed code/)
    expect(decisionsOf(run).filter(text => text.startsWith('SEAM_DEFERRED'))).toEqual([])
    expect(ledgerOf(repo.root).seam_deferrals ?? []).toEqual([])
  })

  it('(d) a quota-only break is still caught at T1 by the row that is not deferred', { timeout: SLOW * 2 }, async () => {
    const repo = await quotaRepo(DISPATCH_TEST_WEAK)
    const transport = new ScriptedTransport({
      orchestrator: twoWave,
      worker: req => done(req, t1Writes(QUOTA_OBJECT_OFF_BY_ONE, QUOTA_TEST_WEAK)),
    })
    const run = await runMission(repo, quotaMission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^PROPERTY_VIOLATED: T1: model quota-rule failed on the changed code/)
    expect(decisionsOf(run)).toContain('SEAM_DEFERRED T1: quota-block deferred to T2 (seam on src/quota.js)')
    expect(transport.ids().some(id => id.startsWith('w2-'))).toBe(false)
  })
})
