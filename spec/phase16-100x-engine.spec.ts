// v0.1.16 "100x verification", the engine half, failing-first:
//   1. strict tier honesty: an example test never claims bounded; a receipt claims exhaustive only
//      for a complete search (not truncated, no frontier left, >= 2 states, >= 1 transition);
//   2. per-task mutant results: a task's counts replace (a gate repair re-runs, never double counts),
//      the summary is derived from them, sites and self-heals are counted, the cap adapts;
//   3. models in gates: the worker gate re-runs the verify-ledger models a task touched
//      (PROPERTY_VIOLATED with the counterexample), syncs its test:anchor rows, refuses a row that
//      does not hold (VERIFY_LEDGER_*); the integration gate re-runs every model on the merged tree
//      (PROPERTY_MODELS); DONE is refused while a changed file's row is STALE, FAIL or unproven;
//   4. ledger entries carry id / files_sha256 / details;
//   5. the DONE summary carries a check tally.
// Every end-to-end scenario runs a real git repo; no model.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import {
  assuranceOfLog,
  checkTally,
  deriveMutationSummary,
  emptyProofLedger,
  proofLedgerErrors,
  proofLedgerPath,
  recordMutantResult,
  recordProofRun,
  recordTaskCheck,
  summarizeProofLedger,
  taskAssurance,
} from '../supervisor/proof-ledger'
import type { MutantResult, ProofLedger } from '../supervisor/proof-ledger'
import { canonicalJson } from '../shared/canonical'
import { sha256Hex } from '../supervisor/support'
import { outcomesPath, readTelemetryOutcomes } from '../supervisor/telemetry'
import type { AgentTransportRequest } from '../supervisor/transport'
import { STALE_DETAIL, parseVerifyLedger, serializeVerifyLedger, verifyRun } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { modelRepairAdvice, reconcileMergedVerifyLedger } from '../supervisor/swarm-engine'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, missionOf, ofType, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

// ---------------------------------------------------------------------------------------------
// Fixtures

const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
const decisionsOf = (run: { board: { decisions: { decision: string }[] } }): string[] => run.board.decisions.map(item => item.decision)
const stagingRows = (repo: TempRepo): VerifyRow[] => parseVerifyLedger(repo.git('show', `swarm/${MISSION_ID}:verify/ledger.tsv`) + '\n').rows

const done = (req: AgentTransportRequest, files: Record<string, string>): Partial_ => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
const isGatefix = (req: AgentTransportRequest): boolean => req.agentRunId.endsWith('-gatefix')

// #129 (design §3.13): gate lines, stop reasons and decisions are asserted by the fields they carry.
// Each reader is anchored and strict: text of another shape reads as null, so the test fails.

/** A proof-ledger entry's `exit 0 in <n>ms, <tier>[ (property receipt: a, b)]` details. */
function entryDetailsOf(details: string | undefined): { exit: number; ms: number; tier: string; receipt: string[] | null } | null {
  const m = /^exit (\d+) in (\d+)ms, ([a-z_]+)(?: \(property receipt: (.+)\))?$/.exec(details ?? '')
  return m === null ? null : { exit: Number(m[1]), ms: Number(m[2]), tier: m[3] as string, receipt: m[4] === undefined ? null : m[4].split(', ') }
}
/** One `verify run` / `verify mutate` line: `<VERDICT> <id>. [<CODE>: ]<rest>`. */
function verifyLineOf(line: string | undefined): { verdict: string; id: string; code: string | null; rest: string } | null {
  const m = /^(pass|FAIL|NEVER_FAILED|STALE|BROKEN) ([\w.-]+?)\. (?:([A-Z][A-Z_]+): )?(.+)$/.exec(line ?? '')
  return m === null ? null : { verdict: m[1] as string, id: m[2] as string, code: m[3] ?? null, rest: m[4] as string }
}
/** A passing model line's rest: `<kind>, <tier>[ (not a proof)] (<n> states[, k/t mutants killed[; x timed out (counted killed)]])`. */
function passDetailOf(rest: string | undefined): { kind: string; tier: string; states: number; killed: number | null; tested: number | null; timedOut: number } | null {
  const m = /^(block|seam|test), (exhaustive|bounded \(not a proof\)|sampled) \((\d+) states(?:, (\d+)\/(\d+) mutants killed(?:; (\d+) timed out \(counted killed\))?)?\)$/.exec(rest ?? '')
  return m === null ? null : { kind: m[1] as string, tier: (m[2] as string).split(' ')[0] as string, states: Number(m[3]), killed: m[4] === undefined ? null : Number(m[4]), tested: m[5] === undefined ? null : Number(m[5]), timedOut: m[6] === undefined ? 0 : Number(m[6]) }
}
/** A decision `<KIND> <task>: line | line` read as its verify lines. */
function verifyDecisionOf(decision: string | undefined, kind: 'VERIFY_RUN' | 'VERIFY_MUTATE'): { task: string; lines: ReturnType<typeof verifyLineOf>[] } | null {
  const m = new RegExp(`^${kind} (\\S+): (.+)$`).exec(decision ?? '')
  return m === null ? null : { task: m[1] as string, lines: (m[2] as string).split(' | ').map(verifyLineOf) }
}
/** A counterexample line `FAIL <property> · Steps: a(..) -> b(..)`. */
function counterexampleOf(text: string | undefined): { property: string; steps: string[] } | null {
  const m = /^FAIL (\S+) · Steps: (.+)$/.exec(text ?? '')
  return m === null ? null : { property: m[1] as string, steps: (m[2] as string).split(' -> ') }
}
/** The two repair advices the engine can append, read from the engine itself (their wording is pinned once, below). */
const FIX_ADVICE = modelRepairAdvice('FAIL gate. INVARIANT_VIOLATED: x')
const STRENGTHEN_ADVICE = modelRepairAdvice('FAIL gate. SURVIVING_MODEL_MUTANT: x')
/**
 * `PROPERTY_VIOLATED: <task>: model <id> failed on the changed code: <line>.[ Counterexample: <cx>] <advice> until \`verify run <id>\` passes[ (<note>)]`;
 * the note is the gate repair's outcome when the stop comes after it.
 */
function propertyViolatedOf(text: string | undefined): { task: string; model: string; line: string; counterexample: string | null; advice: string; rerun: string; note: string | null } | null {
  const m = /^PROPERTY_VIOLATED: (\S+): model (\S+) failed on the changed code: (.+) until `verify run (\S+)` passes(?: \((gate repair \S+ .+)\))?$/.exec(text ?? '')
  if (m === null) return null
  const body = m[3] as string
  const advice = [FIX_ADVICE, STRENGTHEN_ADVICE].find(item => body.endsWith(` ${item}`))
  if (advice === undefined) return null
  const head = body.slice(0, body.length - advice.length - 1)
  const at = head.indexOf('. Counterexample: ')
  if (at === -1 && !head.endsWith('.')) return null
  return { task: m[1] as string, model: m[2] as string, line: at === -1 ? head.slice(0, -1) : head.slice(0, at), counterexample: at === -1 ? null : head.slice(at + '. Counterexample: '.length), advice, rerun: m[4] as string, note: m[5] ?? null }
}
/** The pre-DONE refusal `<CODE>: VERDICT id (detail), ... on the final <branch>; run \`verify run\` (and \`verify mutate\`) there`. */
function finalLedgerRefusalOf(reason: string | undefined): { code: string; problems: { verdict: string; id: string; detail: string }[]; branch: string } | null {
  const m = /^(VERIFY_LEDGER_[A-Z_]+): (.+) on the final (\S+); run `verify run` \(and `verify mutate`\) there$/.exec(reason ?? '')
  if (m === null) return null
  const problems = (m[2] as string).split(', ').map(item => /^([A-Z_]+) (\S+) \((.+)\)$/.exec(item))
  return problems.some(item => item === null) ? null : { code: m[1] as string, problems: problems.map(item => ({ verdict: item?.[1] as string, id: item?.[2] as string, detail: item?.[3] as string })), branch: m[3] as string }
}
/** The verify-ledger sync commits `cswarm(<mission>) verify-ledger sync (wave n)` among commit subjects. */
const ledgerSyncsOf = (subjects: string[]): { mission: string; wave: number }[] =>
  subjects.flatMap(subject => {
    const m = /^cswarm\((\S+)\) verify-ledger sync \(wave (\d+)\)$/.exec(subject)
    return m === null ? [] : [{ mission: m[1] as string, wave: Number(m[2]) }]
  })
/** The merged-tree failure `n verify-ledger row(s) fail on the merged tree (id: CODE, ...)` inside an INTEGRATION_MERGE_VERIFY_FAILED decision. */
function mergedRowFailuresOf(decision: string | undefined): { wave: number; count: number; rows: string[][] } | null {
  const head = /^INTEGRATION_MERGE_VERIFY_FAILED wave (\d+) cycle \d+: (.+)$/.exec(decision ?? '')
  const m = head === null ? null : /(?:^|; )(\d+) verify-ledger row\(s\) fail on the merged tree \(([^)]+)\)(?:;|$)/.exec(head[2] as string)
  return head === null || m === null ? null : { wave: Number(head[1]), count: Number(m[1]), rows: (m[2] as string).split(', ').map(item => item.split(': ')) }
}

// A token-bucket limiter under `node --test` (as in the torture-fix scenarios).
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

function vrow(p: Partial<VerifyRow> & { property_id: string }): VerifyRow {
  return { kind: 'block', tier: 'unverified', status: 'never_run', covered_files: [], files_sha256: '-', model_export: 'test:anchor', red_proven: false, mutants: '-', updated_commit: '-', ...p }
}
const TAKE_ROW = vrow({ property_id: 'take-test', kind: 'test', covered_files: ['src/rate-limiter.js', 'test/take.test.js'], model_export: 'test:anchor' })

const limiterRepo = (rows: VerifyRow[] = []) =>
  repoWith({ ...PKG, 'src/rate-limiter.js': LIMITER_BASE, 'test/rate-limiter.test.js': LIMITER_TEST_BASE, ...(rows.length > 0 ? { 'verify/ledger.tsv': serializeVerifyLedger(rows) } : {}) })
const limiterMission = () => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]))
const limiterPlan = (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'take() exported from src/' } as never])

// An escrow block in cents and its six-question model (as in the verify-ledger spec).
const ESCROW = `export function createEscrow(amountCents) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('bad amount')
  return { held: amountCents, paid: 0, refunded: 0, settled: false }
}
export function addFunds(escrow, cents) {
  if (escrow.settled || !Number.isInteger(cents) || cents <= 0) throw new Error('bad top-up')
  return { ...escrow, held: escrow.held + cents }
}
export function settleEscrow(escrow, refundCents) {
  if (escrow.settled) throw new Error('already settled')
  if (!Number.isInteger(refundCents) || refundCents < 0 || refundCents > escrow.held) throw new Error('bad refund')
  return { held: 0, paid: escrow.held - refundCents, refunded: refundCents, settled: true }
}
`
/** The task's edit: a clearer error message (no behaviour change). */
const ESCROW_EDITED = ESCROW.replace("'bad amount'", "'amount must be a positive whole number of cents'")
/** The same edit plus a bug: the refund is paid out to the seller as well. */
const ESCROW_BUGGY = ESCROW_EDITED.replace('paid: escrow.held - refundCents,', 'paid: escrow.held,')

function escrowModel(createInputs = '[10000, 0]'): string {
  return `let api
export const escrowModel = {
  name: 'escrow',
  targetExports: [{ modulePath: 'src/escrow.mjs', symbols: ['createEscrow', 'addFunds', 'settleEscrow'] }],
  bind(exports) { api = exports['src/escrow.mjs'] },
  initialStates: [{ escrow: null, deposited: 0 }],
  actions: {
    createEscrow: {
      inputs: ${createInputs},
      precondition: (s, cents) => s.escrow === null && Number.isInteger(cents) && cents > 0,
      step: (s, cents) => (s.escrow !== null ? { refused: true } : { escrow: api.createEscrow(cents), deposited: cents }),
      postcondition: (before, cents, after) => after.escrow.held === cents,
    },
    addFunds: {
      inputs: [5000],
      precondition: (s, cents) => s.escrow !== null && !s.escrow.settled && s.deposited + cents <= 15000,
      step: (s, cents) => (s.escrow === null || s.deposited + cents > 15000 ? { refused: true } : { escrow: api.addFunds(s.escrow, cents), deposited: s.deposited + cents }),
    },
    settleEscrow: {
      inputs: [{ refund: 2500 }, { refund: 99999 }],
      precondition: (s, i) => s.escrow !== null && !s.escrow.settled && i.refund <= s.escrow.held,
      step: (s, i) => (s.escrow === null ? { refused: true } : { escrow: api.settleEscrow(s.escrow, i.refund), deposited: s.deposited }),
      postcondition: (before, i, after) => after.escrow.settled === true && after.escrow.refunded === i.refund,
    },
  },
  invariants: {
    'conserves-cents': s => s.escrow === null || s.escrow.held + s.escrow.paid + s.escrow.refunded === s.deposited,
  },
  liveness: { settles: { isGoal: s => s.escrow !== null && s.escrow.settled } },
}
`
}
const ESCROW_ROW = vrow({ property_id: 'escrow-conserves', covered_files: ['src/escrow.mjs'], model_export: 'verify/models/escrow.model.mjs#escrowModel' })

/** An escrow repo whose ledger row was synced by `verify run` (exhaustive, red proven) and committed. */
async function escrowRepo(createInputs = '[10000, 0]'): Promise<TempRepo> {
  const repo = repoWith({ 'src/escrow.mjs': ESCROW, 'verify/models/escrow.model.mjs': escrowModel(createInputs), 'verify/ledger.tsv': serializeVerifyLedger([ESCROW_ROW]) })
  const run = await verifyRun(repo.root)
  expect(run.ok, run.lines.map(line => line.line).join('\n')).toBe(true)
  repo.commit('verify run')
  return repo
}
/** Red-on-base and the micro-mutator waived by an approved constraint: only the models gate decides. */
const escrowMission = () => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }]), { constraints: ['Regression tests are waived; mutation testing is waived for this mission'] })
const escrowTask = (id: string, targets: string[]) => ({ ...cand(id, { edit_targets: targets, verify_cmd: 'true', produces_proofs: ['PR-1'] }), task_mode: 'bugfix' })

// ---------------------------------------------------------------------------------------------
// 1. Strict tier honesty

// Header item 1.
describe('strict tier honesty', () => {
  const receipt = (fields: Record<string, unknown>) =>
    `[CSWARM_PROPERTY_RECEIPT] ${canonicalJson({
      assurance_level: 'exhaustive',
      code: null,
      frontier_remaining: 0,
      liveness_verdict: 'proved',
      model: 'bank',
      ok: true,
      refusals_checked: 4,
      schema: 1,
      states_visited: 7,
      target_calls: { 'src/bank.mjs#withdraw': 9 },
      target_files: ['src/bank.mjs'],
      transitions_checked: 12,
      truncated: false,
      ...fields,
    })}`

  it('an example test that went red on base or killed a mutant stays sampled: it never claims bounded', () => {
    const sampled = { level: 'sampled' as const, target_files: [], receipt: false }
    expect([taskAssurance(sampled, true, 0), taskAssurance(sampled, false, 3), taskAssurance(sampled, true, 3)]).toEqual(['sampled', 'sampled', 'sampled'])
  })

  it('an "exhaustive" receipt over an incomplete search reads as bounded, its proved liveness as undecided', () => {
    expect(assuranceOfLog(receipt({})).level).toBe('exhaustive')
    for (const incomplete of [{ states_visited: 1 }, { frontier_remaining: 2 }, { transitions_checked: 0 }]) {
      const read = assuranceOfLog(receipt(incomplete))
      expect([read.level, read.liveness_verdict], JSON.stringify(incomplete)).toEqual(['bounded', 'undecided_on_bounded'])
    }
  })
})

// ---------------------------------------------------------------------------------------------
// 2. Per-task mutant results

// Header item 2.
describe('per-task mutant results replace, the summary is derived', () => {
  const result = (scope_id: string, killed: number, tested: number, total_sites: number, extra: Partial<MutantResult> = {}): MutantResult => ({ scope_id, killed, tested, total_sites, red_on_base: false, self_healed: false, ...extra })

  it("a scope's second result replaces its first; PR-* scopes count mutants but are no task", () => {
    const ledger = emptyProofLedger('m', 'a'.repeat(64))
    recordMutantResult(ledger, result('T1', 5, 7, 7, { red_on_base: true }))
    recordMutantResult(ledger, result('T1', 7, 7, 7, { red_on_base: true, self_healed: true }))
    recordMutantResult(ledger, result('PR-1', 1, 1, 3))
    expect(ledger.mutant_results).toEqual([result('PR-1', 1, 1, 3), result('T1', 7, 7, 7, { red_on_base: true, self_healed: true })])
    expect(ledger.mutation_summary).toEqual({ tasks_checked: 1, mutants_tested: 8, mutants_killed: 8, red_on_base_verified: 1, total_mutable_sites: 10 })
    expect(deriveMutationSummary(ledger.mutant_results ?? [])).toEqual(ledger.mutation_summary)
    expect(proofLedgerErrors(ledger)).toEqual([])
    // killed <= tested <= total_sites, or the ledger is not trusted.
    expect(proofLedgerErrors({ ...ledger, mutant_results: [result('T1', 3, 2, 7)] })).toHaveLength(1)
    expect(proofLedgerErrors({ ...ledger, mutant_results: [result('T1', 1, 8, 7)] })).toHaveLength(1)
  })

  it('end to end: a gate repair re-runs the mutants and replaces the first pass (7 tested, never 14); the self-heal is counted', { timeout: SLOW }, async () => {
    const repo = limiterRepo([TAKE_ROW])
    const transport = new ScriptedTransport({
      orchestrator: limiterPlan,
      worker: req => done(req, { 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': isGatefix(req) ? TAKE_ALL_BRANCHES : TAKE_BOUNDARY_ONLY }),
    })
    // v0.1.18: the fast-suite cap (12) is fixed: the adaptive cap read the measured verify time, 6 under load.
    const run = await runMission(repo, limiterMission(), transport, { mutantCap: 12 })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.ids().filter(id => id.startsWith('w1-T1'))).toEqual(['w1-T1', 'w1-T1-gatefix'])
    const ledger = ledgerOf(repo.root)
    // The first pass (5 of 7 killed) is replaced by the repair's 7 of 7: the adaptive cap ran all 7 sites.
    expect(ledger.mutant_results).toEqual([{ scope_id: 'T1', killed: 7, tested: 7, total_sites: 7, red_on_base: false, self_healed: true }])
    expect(ledger.mutation_summary).toEqual({ tasks_checked: 1, mutants_tested: 7, mutants_killed: 7, red_on_base_verified: 0, total_mutable_sites: 7 })
    expect(ledger.gate_repairs_succeeded).toBe(1)
    expect(ledger.task_checks).toEqual([{ task_id: 'T1', assurance_level: 'sampled', files: ['src/rate-limiter.js'], red_on_base: false, mutants_killed: 7, mutants: { killed: 7, tested: 7, total_sites: 7, self_healed: true } }])
    const summary = ofType(run.events, 'DONE')[0]?.proof_summary
    expect(summary).toMatchObject({ killed: 7, mutants_tested: 7, mutant_sites: 7, self_healed: 1 })
    // 4. The PR-1 row names itself, pins the covered bytes and says what ran.
    const [entry] = ledger.entries
    expect(entry).toMatchObject({ id: 'PR-1', proof_id: 'PR-1', files_sha256: entry?.covered_tree_or_files_hash.replace(/^files:/, '') })
    expect(entryDetailsOf(entry?.details)).toMatchObject({ exit: 0, tier: 'sampled', receipt: null })
    // 3. The task's test:anchor row was synced to the run that passed: sampled, red proven by a kill.
    expect(stagingRows(repo)).toEqual([
      { ...TAKE_ROW, tier: 'sampled', status: 'pass', files_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), red_proven: true, mutants: '7/7/7', updated_commit: expect.stringMatching(/^[0-9a-f]{40}$/) },
    ])
  })
})


// ---------------------------------------------------------------------------------------------
// 4 + 5. Entry fields and the check tally (unit)

// Header items 4 + 5.
describe('ledger entry fields and the DONE check tally', () => {
  const base = { command_sha256: 'c'.repeat(64), status: 'VERIFIED' as const, last_verified_wave: 1, exit_code: 0, duration_ms: 5, log_path: '.swarm/proofs/m/wave-1/PR-1.log' }

  it('recordProofRun stamps id and files_sha256 and keeps details to one safe line; the validator holds them to it', () => {
    const ledger = emptyProofLedger('m', 'a'.repeat(64))
    recordProofRun(ledger, { ...base, proof_id: 'PR-1', covered_tree_or_files_hash: `files:${'d'.repeat(64)}`, details: 'exit 1:\n<b>boom</b>' })
    recordProofRun(ledger, { ...base, proof_id: 'PR-2', covered_tree_or_files_hash: `tree:${'e'.repeat(40)}` })
    expect(ledger.entries.map(entry => [entry.id, entry.files_sha256, entry.details])).toEqual([
      ['PR-1', 'd'.repeat(64), 'exit 1:  b boom /b '],
      ['PR-2', sha256Hex(`tree:${'e'.repeat(40)}`), undefined],
    ])
    expect(proofLedgerErrors(ledger)).toEqual([])
    const [first] = ledger.entries
    expect(proofLedgerErrors({ ...ledger, entries: [{ ...first!, id: 'PR-9' }] })).toHaveLength(1)
    expect(proofLedgerErrors({ ...ledger, entries: [{ ...first!, files_sha256: 'xyz' }] })).toHaveLength(1)
  })

  it('the tally counts task checks by tier, block / seam rows by tier and status, and excused-file waivers', () => {
    const ledger = emptyProofLedger('m', 'a'.repeat(64))
    recordTaskCheck(ledger, { task_id: 'T1', assurance_level: 'sampled', files: ['src/a.mjs'], red_on_base: true, mutants_killed: 2 })
    recordTaskCheck(ledger, { task_id: 'T2', assurance_level: 'static_audit', files: ['.github/workflows/ci.yml'], red_on_base: false, mutants_killed: 0 })
    ledger.waivers.push({ scope_id: 'T3', gate: 'wiring', reason: 'wiring_task', excused_files: ['src/index.mjs'] }, { scope_id: 'T1', gate: 'micro_mutation', reason: 'slow_verify_suite' })
    recordMutantResult(ledger, { scope_id: 'T1', killed: 2, tested: 3, total_sites: 9, red_on_base: true, self_healed: false })
    ledger.gate_repairs_succeeded = 2
    const rows = [
      vrow({ property_id: 'b1', tier: 'exhaustive', status: 'pass' }),
      vrow({ property_id: 'b2', tier: 'bounded', status: 'fail' }),
      vrow({ property_id: 's1', kind: 'seam', tier: 'exhaustive', status: 'pass' }),
      vrow({ property_id: 't1', kind: 'test', tier: 'sampled', status: 'pass' }),
    ]
    const tally = { total: 6, passed: 4, exhaustive: 1, seam_exhaustive: 1, bounded: 1, sampled: 1, static_audit: 1, waived: 1, unverified: 0 }
    expect(checkTally(ledger, rows)).toEqual(tally)
    expect(summarizeProofLedger(ledger, [], rows)).toMatchObject({ checks: tally, red: 1, killed: 2, mutants_tested: 3, mutant_sites: 9, self_healed: 2 })
  })
})

// ---------------------------------------------------------------------------------------------
// 3. Models in gates

const COUNTER = 'export function bump(n, by) {\n  const next = n + by\n  return { next, crossedTen: next >= 10 }\n}\n'
const counterModel = (state: { initial: string; step: string; postcondition: string; invariant: string }): string => `let c
export const counterModel = {
  targetExports: [{ modulePath: 'src/counter.mjs', symbols: ['bump'] }],
  bind(e) { c = e['src/counter.mjs'] },
  initialStates: [${state.initial}],
  actions: { bump: { inputs: [1, -1], precondition: (s, by) => by > 0, step: (s, by) => (by > 0 ? ${state.step} : { refused: true }), postcondition: ${state.postcondition} } },
  invariants: { holds: ${state.invariant} },
  liveness: { counts: { isGoal: () => true } },
}
`
/** Bounded (the counter never stops growing) and blind: it keeps the count and ignores `crossedTen`, so no planted mutant can fail it. */
const BLIND_COUNTER_MODEL = counterModel({ initial: '0', step: 'c.bump(s, by).next', postcondition: '(b, by, a) => a === b + by', invariant: 's => s >= 0' })
/** Also bounded, but it keeps `crossedTen` and pins it. */
const PINNED_COUNTER_MODEL = counterModel({
  initial: '{ n: 0, crossed: false }',
  step: '(r => ({ n: r.next, crossed: r.crossedTen }))(c.bump(s.n, by))',
  postcondition: '(b, by, a) => a.n === b.n + by',
  invariant: 's => s.crossed === (s.n >= 10)',
})
const COUNTER_ROW = vrow({ property_id: 'counter', covered_files: ['src/counter.mjs'], model_export: 'verify/models/counter.model.mjs#counterModel' })

// W1-B r2 P9.
describe('a weak model gets "strengthen the model" advice for every model-weakness code', () => {
  it('SURVIVING_MODEL_MUTANT, VACUOUS_CONSTANT_CHECK and PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS say strengthen the model; a real violation says fix the code', () => {
    const fix = modelRepairAdvice('FAIL gate. INVARIANT_VIOLATED: never-over')
    // prose-pin-ok: the repair advice is prompt wording sent to the worker model; this sentence is the contract.
    expect(fix).toBe('Fix the code (never weaken the model)')
    for (const code of ['SURVIVING_MODEL_MUTANT', 'VACUOUS_CONSTANT_CHECK', 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS']) {
      const advice = modelRepairAdvice(`FAIL gate. ${code}: no mutant of src/quota.mjs was detected by the model`)
      // prose-pin-ok: the strengthen advice is prompt wording sent to the worker model; this sentence is the contract.
      expect(advice, code).toBe('Strengthen the model, not the code: make it fail when any covered file returns a wrong answer, asserting the real postconditions and invariants of what it returns')
      expect(advice, code).not.toContain(fix.slice(0, fix.indexOf(' (')))
    }
  })
})

// Header item 3.
describe('the verify-ledger models run in the gates', () => {
  it('PROPERTY_VIOLATED: a task that breaks a touched model gets the counterexample in its repair pass, fixes the code, and the row is synced', { timeout: SLOW }, async () => {
    const repo = await escrowRepo()
    const before = parseVerifyLedger(readFileSync(join(repo.root, 'verify', 'ledger.tsv'), 'utf8')).rows[0]
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [escrowTask('T1', ['src/escrow.mjs']) as never]),
      worker: req => done(req, { 'src/escrow.mjs': isGatefix(req) ? ESCROW_EDITED : ESCROW_BUGGY }),
    })
    const run = await runMission(repo, escrowMission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.ids().filter(id => id.startsWith('w1-T1'))).toEqual(['w1-T1', 'w1-T1-gatefix'])
    const repair = transport.calls.find(call => call.agentRunId === 'w1-T1-gatefix')?.prompt.userMessage ?? ''
    const violated = repair.split('\n').flatMap(text => (text.startsWith('failure: ') ? (propertyViolatedOf(text.slice('failure: '.length)) ?? []) : []))
    expect(violated).toMatchObject([{ task: 'T1', model: 'escrow-conserves', advice: FIX_ADVICE, rerun: 'escrow-conserves', note: null }])
    expect(verifyLineOf(violated[0]?.line)).toMatchObject({ verdict: 'FAIL', id: 'escrow-conserves', code: 'INVARIANT_VIOLATED' })
    const cx = counterexampleOf(violated[0]?.counterexample ?? undefined)
    expect(cx?.property).toBe('inv:conserves-cents')
    expect(cx?.steps[0]).toMatch(/^createEscrow\(/)
    expect(decisionsOf(run).filter(text => text.startsWith('VERIFY_RUN T1'))).toHaveLength(2)
    // The row was re-run on the repaired bytes and committed with the task.
    const [row] = stagingRows(repo)
    // v0.1.16 P1-4: was tier 'exhaustive'; the escrow's unbound exports leave surviving mutants, so bounded.
    expect(row).toMatchObject({ property_id: 'escrow-conserves', status: 'pass', tier: 'bounded', red_proven: true })
    expect(row?.files_sha256).not.toBe(before?.files_sha256)
  })

  // v0.1.16 P1-5: `verify run` used to pass this blind model (bounded, red unproven) and only the gate's
  // later mutate refused it; now verify run itself fails PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS.
  it('PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS: a touched model no planted mutant can fail stops the task (and is a verify failure)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/counter.mjs': COUNTER, 'verify/models/counter.model.mjs': BLIND_COUNTER_MODEL, 'verify/ledger.tsv': serializeVerifyLedger([COUNTER_ROW]) })
    const first = await verifyRun(repo.root)
    expect(first.ok).toBe(false)
    expect(first.lines.map(line => line.line)).toEqual(['FAIL counter. PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS: 0/1 planted mutants made the model fail an assertion (1/1 sites); survived: src/counter.mjs:3 >=->>; the model never checks what the code returns'])
    repo.commit('verify run')
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [escrowTask('T1', ['src/counter.mjs']) as never]),
      worker: req => done(req, { 'src/counter.mjs': '// Steps up by a positive amount.\n' + COUNTER }),
    })
    const run = await runMission(repo, escrowMission(), transport)
    expect(run.result.status).toBe('FAILED')
    // The same verify line as above, one line lower: the worker added a comment line on top.
    const violated = propertyViolatedOf(run.result.reason)
    expect(violated).toMatchObject({ task: 'T1', model: 'counter', line: first.lines[0]?.line.replace('src/counter.mjs:3 ', 'src/counter.mjs:4 '), counterexample: null, rerun: 'counter', note: 'gate repair w1-T1-gatefix changed no edit target' })
    // F9: the model is the defect here, so the repair prompt says strengthen the model, not "fix the code".
    expect(violated?.advice).toBe(STRENGTHEN_ADVICE)
    expect(run.result.reason).not.toContain(FIX_ADVICE)
    // A repair pass was offered before refusing.
    expect(transport.ids()).toContain('w1-T1-gatefix')
    // Telemetry files the stop as a verify failure, not a transport error.
    const rows = readTelemetryOutcomes(outcomesPath(repo.root)).rows.filter(row => row.task_id === 'T1')
    expect(rows.at(-1)?.review.failure_category).toBe('VERIFY_FAIL')
    expect(verifyDecisionOf(decisionsOf(run).find(text => text.startsWith('VERIFY_RUN T1')), 'VERIFY_RUN')).toMatchObject({ task: 'T1', lines: [{ verdict: 'FAIL', id: 'counter', code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS' }] })
  })

  // F9: the decision line the engine writes when the gate's own mutate tally runs (a row `verify run` left red-unproven).
  it('VERIFY_MUTATE: a passing bounded model over code with no mutable site is tried by the gate and stops VERIFY_LEDGER_RED_UNPROVEN', { timeout: SLOW }, async () => {
    const flat = 'export function bump(n, by) {\n  return { next: Math.hypot(n, by) }\n}\n'
    const model = counterModel({ initial: '0', step: 'c.bump(s, by).next', postcondition: '(b, by, a) => a >= b', invariant: 's => s >= 0' })
    const repo = repoWith({ 'src/counter.mjs': flat, 'verify/models/counter.model.mjs': model, 'verify/ledger.tsv': serializeVerifyLedger([COUNTER_ROW]) })
    const first = await verifyRun(repo.root)
    // W1-B r2 F4: the row passes its model but no red is proven (NEVER_FAILED), so run's exit is 1 like status; was ok true.
    expect(first.lines.map(line => line.ok), JSON.stringify(first.lines)).toEqual([true])
    expect(first.ok).toBe(false)
    expect(first.unsettled?.map(state => state.verdict)).toEqual(['NEVER_FAILED'])
    repo.commit('verify run')
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [escrowTask('T1', ['src/counter.mjs']) as never]),
      worker: req => done(req, { 'src/counter.mjs': '// Euclidean step.\n' + flat }),
    })
    const run = await runMission(repo, escrowMission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(verifyDecisionOf(decisionsOf(run).find(text => text.startsWith('VERIFY_MUTATE T1')), 'VERIFY_MUTATE')).toMatchObject({ task: 'T1', lines: [{ verdict: 'NEVER_FAILED', id: 'counter' }] })
  })

  it('a bounded model that really pins the code earns red_proven from the gate\'s mutant tally and the task merges', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/counter.mjs': COUNTER, 'verify/models/counter.model.mjs': PINNED_COUNTER_MODEL, 'verify/ledger.tsv': serializeVerifyLedger([COUNTER_ROW]) })
    expect((await verifyRun(repo.root)).ok).toBe(true)
    repo.commit('verify run')
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [escrowTask('T1', ['src/counter.mjs']) as never]),
      worker: req => done(req, { 'src/counter.mjs': '// Steps up by a positive amount.\n' + COUNTER }),
    })
    const run = await runMission(repo, escrowMission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(stagingRows(repo)[0]).toMatchObject({ property_id: 'counter', tier: 'bounded', status: 'pass', red_proven: true, mutants: expect.stringMatching(/^[1-9]\d*\/\d+\/\d+$/) })
  })
})

// ---------------------------------------------------------------------------------------------
// 3. The merged tree: union-merged rows, PROPERTY_MODELS, and the pre-DONE refusal

// Header item 3.
describe('the merged verify ledger', () => {
  const header = serializeVerifyLedger([]).trimEnd()
  const line = (r: VerifyRow): string => serializeVerifyLedger([r]).trimEnd().split('\n')[1] as string

  it('collapses two synced copies of one row (red proven if either proved it); never merges copies that check different things', () => {
    const a = vrow({ property_id: 'r', kind: 'test', tier: 'sampled', status: 'pass', covered_files: ['src/a.mjs', 'src/b.mjs'], files_sha256: 'a'.repeat(64), red_proven: false })
    const b = { ...a, files_sha256: 'b'.repeat(64), red_proven: true }
    const other = vrow({ property_id: 'q', kind: 'test', tier: 'sampled', status: 'pass', covered_files: ['src/q.mjs'], files_sha256: 'c'.repeat(64), red_proven: true })
    const merged = [header, line(a), line(other), line(b), ''].join('\n')
    expect(parseVerifyLedger(merged).errors).toEqual(['line 4: row r: duplicate property_id'])
    const reconciled = reconcileMergedVerifyLedger(merged)
    expect(parseVerifyLedger(reconciled)).toEqual({ rows: [other, { ...a, red_proven: true }], errors: [] })
    // One copy failed: the row must be re-proven, never silently pass.
    expect(parseVerifyLedger(reconcileMergedVerifyLedger([header, line(a), line({ ...b, status: 'fail' }), ''].join('\n'))).rows).toEqual([{ ...a, status: 'never_run', tier: 'unverified', files_sha256: '-', red_proven: true }])
    // Different covered files: a real conflict, left for the parser (and the fixer).
    const conflict = [header, line(a), line({ ...b, covered_files: ['src/a.mjs'] }), ''].join('\n')
    expect(reconcileMergedVerifyLedger(conflict)).toBe(conflict)
  })

  const NODE_VERIFY = 'node --test test/*.test.mjs'
  const AGE = (op: string) => `export function isAdult(age) {\n  return age ${op} 18\n}\n`
  const LIMIT = (op: string) => `export function underLimit(n) {\n  return n ${op} 100\n}\n`
  const AGE_TEST = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { isAdult } from '../src/a.mjs'\ntest('18 is adult, 17 is not', () => {\n  assert.equal(isAdult(18), true)\n  assert.equal(isAdult(17), false)\n})\n"
  const LIMIT_TEST = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { underLimit } from '../src/b.mjs'\ntest('99 is under, 100 is not', () => {\n  assert.equal(underLimit(99), true)\n  assert.equal(underLimit(100), false)\n})\n"
  const SHARED_ROW = vrow({ property_id: 'ab-tests', kind: 'test', covered_files: ['src/a.mjs', 'src/b.mjs'], model_export: 'test:anchor' })
  const twoTaskRepo = () =>
    repoWith({
      'src/a.mjs': 'export function isAdult(age) {\n  return false\n}\n',
      'src/b.mjs': 'export function underLimit(n) {\n  return false\n}\n',
      'test/base.test.mjs': "import { test } from 'node:test'\ntest('base', () => {})\n",
      'verify/ledger.tsv': serializeVerifyLedger([SHARED_ROW]),
    })
  const twoTasks = (req: AgentTransportRequest) =>
    planVia(req, [
      { ...cand('T1', { edit_targets: ['src/a.mjs', 'test/a.test.mjs'], verify_cmd: NODE_VERIFY }), task_mode: 'feature', test_seam: 'isAdult() exported from src/a.mjs' },
      { ...cand('T2', { edit_targets: ['src/b.mjs', 'test/b.test.mjs'], verify_cmd: NODE_VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'underLimit() exported from src/b.mjs' },
    ] as never)
  const twoWorkers = (req: AgentTransportRequest) =>
    (req.task as TaskPacket).task_id === 'T1' ? done(req, { 'src/a.mjs': AGE('>='), 'test/a.test.mjs': AGE_TEST }) : done(req, { 'src/b.mjs': LIMIT('<'), 'test/b.test.mjs': LIMIT_TEST })

  it('two workers that both synced one test row merge: the copies collapse and the row is re-pinned to the merged bytes once PR-1 passes', { timeout: SLOW }, async () => {
    const repo = twoTaskRepo()
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: NODE_VERIFY }])), new ScriptedTransport({ orchestrator: twoTasks, worker: twoWorkers }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const [row] = stagingRows(repo)
    expect(row).toMatchObject({ property_id: 'ab-tests', status: 'pass', tier: 'sampled', red_proven: true })
    expect(ledgerSyncsOf(repo.git('log', '--format=%s', `swarm/${MISSION_ID}`).split('\n'))).toEqual([{ mission: MISSION_ID, wave: 1 }])
  })

  it('DONE is refused while a changed file\'s row is STALE on the final tree (no PR-* command re-proved the merged bytes)', { timeout: SLOW }, async () => {
    const repo = twoTaskRepo()
    // PR-1 is a manual check: nothing runs on the merged tree, so the row is never re-pinned.
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: NODE_VERIFY, type: 'manual_check' }])), new ScriptedTransport({ orchestrator: twoTasks, worker: twoWorkers }))
    expect(run.result.status).toBe('BLOCKED')
    expect(finalLedgerRefusalOf(run.result.reason)).toEqual({ code: 'VERIFY_LEDGER_STALE', problems: [{ verdict: 'STALE', id: 'ab-tests', detail: STALE_DETAIL }], branch: `swarm/${MISSION_ID}` })
  })

  it('PROPERTY_MODELS: a model added by one worker fails on another worker\'s merged code; the fixer gets the counterexample and the wave merges once it holds', { timeout: SLOW }, async () => {
    // The original row never holds more than 1000 + 2 x 5000 cents, so it cannot see a fee taken above 11000.
    const repo = await escrowRepo('[1000]')
    const FEE_BUG = ESCROW_EDITED.replace('paid: escrow.held - refundCents,', 'paid: escrow.held - refundCents - (escrow.held > 11000 ? escrow.held / 100 : 0),')
    const BIG_ROW = vrow({ property_id: 'escrow-big', covered_files: ['src/escrow.mjs'], model_export: 'verify/models/escrow-big.model.mjs#escrowModel' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [escrowTask('T1', ['src/escrow.mjs']), escrowTask('T2', ['verify/models/escrow-big.model.mjs'])] as never),
      worker: req => {
        const id = (req.task as TaskPacket).task_id
        if (id === 'T1') return done(req, { 'src/escrow.mjs': FEE_BUG })
        if (id === 'T2') {
          const rows = parseVerifyLedger(readFileSync(join(req.cwd, 'verify', 'ledger.tsv'), 'utf8')).rows
          return done(req, { 'verify/models/escrow-big.model.mjs': escrowModel('[10000]'), 'verify/ledger.tsv': serializeVerifyLedger([...rows, BIG_ROW]) })
        }
        return done(req, { 'src/escrow.mjs': ESCROW_EDITED })
      },
    })
    const run = await runMission(repo, escrowMission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    const checks = (ledgerOf(repo.root).integration_checks ?? []).filter(check => check.gate === 'PROPERTY_MODELS')
    expect(checks.map(check => [check.cycle, check.status])).toEqual([
      [1, 'FAIL'],
      [2, 'PASS'],
    ])
    expect(verifyLineOf(checks[0]?.detail)).toMatchObject({ verdict: 'FAIL', id: 'escrow-big', code: 'INVARIANT_VIOLATED' })
    const fixer = transport.calls.find(call => (call.task as TaskPacket | undefined)?.task_id.startsWith('fix-'))
    // W1-B r3 F2: the wave failure names each failing row with its code.
    expect(mergedRowFailuresOf(decisionsOf(run).find(text => text.startsWith('INTEGRATION_MERGE_VERIFY_FAILED')))).toEqual({ wave: 1, count: 1, rows: [['escrow-big', 'INVARIANT_VIOLATED']] })
    const prompt = fixer?.prompt.userMessage ?? ''
    const afterGate = prompt.indexOf('PROPERTY_MODELS') === -1 ? '' : prompt.slice(prompt.indexOf('PROPERTY_MODELS'))
    expect([...afterGate.matchAll(/Counterexample: (FAIL \S+ · Steps: [^\n]+?)(?=\. |\n|$)/g)].map(m => counterexampleOf(m[1])?.property)).toContain('inv:conserves-cents')
    expect(stagingRows(repo).map(row => [row.property_id, row.status, row.red_proven])).toEqual([
      ['escrow-big', 'pass', true],
      ['escrow-conserves', 'pass', true],
    ])
  })
})

// ---------------------------------------------------------------------------------------------
// W1-B r3: the wave gate fails only on fail / BROKEN / STALE rows; a looping mutant cannot hang a mission

// W1-B r3.
describe('verify-ledger gates in a mission', () => {
  // W1-B r3 F2.
  it('an untouched 0-site row whose red was never proven (NEVER_FAILED) does not block the wave: the mission is DONE', { timeout: SLOW }, async () => {
    const FLAT = 'export function bump(n, by) {\n  return { next: Math.hypot(n, by) }\n}\n'
    const flatModel = counterModel({ initial: '0', step: 'c.bump(s, by).next', postcondition: '(b, by, a) => a >= b', invariant: 's => s >= 0' }).replaceAll('src/counter.mjs', 'src/flat.mjs')
    const FLAT_ROW = vrow({ property_id: 'flat', covered_files: ['src/flat.mjs'], model_export: 'verify/models/flat.model.mjs#counterModel' })
    const repo = repoWith({
      'src/counter.mjs': COUNTER,
      'src/flat.mjs': FLAT,
      'verify/models/counter.model.mjs': PINNED_COUNTER_MODEL,
      'verify/models/flat.model.mjs': flatModel,
      'verify/ledger.tsv': serializeVerifyLedger([COUNTER_ROW, FLAT_ROW]),
    })
    const first = await verifyRun(repo.root)
    expect(first.lines.map(line => line.ok)).toEqual([true, true])
    expect(first.unsettled?.map(state => `${state.id} ${state.verdict}`)).toEqual(['flat NEVER_FAILED'])
    repo.commit('verify run')
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [escrowTask('T1', ['src/counter.mjs']) as never]),
      worker: req => done(req, { 'src/counter.mjs': '// Steps up by a positive amount.\n' + COUNTER }),
    })
    const run = await runMission(repo, escrowMission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.ids().filter(id => id.includes('fix-'))).toEqual([])
    const checks = (ledgerOf(repo.root).integration_checks ?? []).filter(check => check.gate === 'PROPERTY_MODELS')
    expect(checks.map(check => check.status)).toEqual(['PASS'])
  })

  // W1-B r3 F1.
  it('a task whose covered file has a looping mutant finishes the gates (timeout = killed) and the mission is DONE', { timeout: 150_000 }, async () => {
    const HANG = 'export function dispatch(used, limit) {\n  let n = 0\n  let full = false\n  while (n < limit && !full) {\n    n += 1\n  }\n  return used >= 0 && used < n ? used + 1 : -1\n}\n'
    const MODEL = `let d
export const gateModel = {
  targetExports: [{ modulePath: 'src/dispatcher.mjs', symbols: ['dispatch'] }],
  bind(e) { d = e['src/dispatcher.mjs'] },
  initialStates: [{ used: 0 }],
  actions: { take: { inputs: [1], precondition: s => s.used < 2,
      step: (s, n) => { const r = d.dispatch(s.used, 2); return r === -1 ? { refused: true } : { used: r } },
      postcondition: (b, n, a) => a.used === b.used + n } },
  invariants: { 'never-over': s => s.used <= 2 },
  liveness: { full: { isGoal: s => s.used === 2 } },
}
`
    const ROW = vrow({ property_id: 'gate', covered_files: ['src/dispatcher.mjs'], model_export: 'verify/models/gate.model.mjs#gateModel' })
    const repo = repoWith({ 'src/dispatcher.mjs': HANG, 'verify/models/gate.model.mjs': MODEL, 'verify/ledger.tsv': serializeVerifyLedger([ROW]) })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [escrowTask('T1', ['src/dispatcher.mjs']) as never]),
      worker: req => done(req, { 'src/dispatcher.mjs': '// Hands out the next slot.\n' + HANG }),
    })
    const run = await runMission(repo, escrowMission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    const gateRun = verifyDecisionOf(decisionsOf(run).find(text => text.startsWith('VERIFY_RUN T1')), 'VERIFY_RUN')
    expect(gateRun).toMatchObject({ task: 'T1', lines: [{ verdict: 'pass', id: 'gate', code: null }] })
    expect(passDetailOf(gateRun?.lines[0]?.rest)).toEqual({ kind: 'block', tier: 'bounded', states: 3, killed: 5, tested: 5, timedOut: 1 })
    // W1-B r4 F3: a timed-out mutant counts beside real kills, but keeps the row bounded.
    expect(stagingRows(repo)[0]).toMatchObject({ property_id: 'gate', status: 'pass', tier: 'bounded', red_proven: true })
  })
})
