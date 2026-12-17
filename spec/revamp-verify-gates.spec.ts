// #218 (E10.12): the verify-models and verify-rows gates on the E10.2 interface. Each gate is run
// side by side with the engine's inline copy (which stays until #41) on two byte-identical copies
// of one worktree: the same stop reason (code, task and detail), the same decisions, the same seam
// deferrals and inherited failure recorded, and the same verify/ledger.tsv left behind. The engine
// copy runs on a bare engine object whose board, ledger and progress writes are captured. No
// model, no network.
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { VERIFY_LEDGER_PATH } from '../shared/verify-paths'
import type * as BoardStore from '../supervisor/board-store'
import type { CoverageProof } from '../supervisor/gates/coverage'
import type { Gate, GateTask } from '../supervisor/gates/gate'
import { runGates } from '../supervisor/gates/pipeline'
import type { PipelineResult } from '../supervisor/gates/pipeline'
import { verifyModelsGate, VERIFY_MODELS_GATE_ID } from '../supervisor/gates/verify-models'
import type { InheritedFailure, VerifyModelsFacts } from '../supervisor/gates/verify-models'
import { verifyRowsGate } from '../supervisor/gates/verify-rows'
import type { VerifyRowsFacts } from '../supervisor/gates/verify-rows'
import { emptyProofLedger, recordSeamDeferral } from '../supervisor/proof-ledger'
import type { ProofLedger, SeamDeferral } from '../supervisor/proof-ledger'
import type { SeamPlanTask } from '../supervisor/seam-deferral'
import { SwarmEngine } from '../supervisor/swarm-engine'
import { BOUNDED_ADVICE, filesSha256, parseVerifyLedger, pinnedFiles, serializeVerifyLedger } from '../supervisor/verify-ledger'
import type * as VerifyLedger from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { SLOW } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'

const TASK: GateTask = { task_id: 'T7' }

// The engine reads its board for the seam plan and its abort check: a stub board for the fixtures.
const boards = vi.hoisted(() => new Set<string>())
vi.mock('../supervisor/board-store', async importOriginal => {
  const real = await importOriginal<typeof BoardStore>()
  return { ...real, readBoard: (root: string) => (boards.has(root) ? ({ status: 'RUNNING' } as never) : real.readBoard(root)) }
})
// The adaptive mutant cap follows the machine's load; both copies get the same fixed cap.
vi.mock('../supervisor/verify-ledger', async importOriginal => {
  const real = await importOriginal<typeof VerifyLedger>()
  return {
    ...real,
    verifyRun: (root: string, ids?: readonly string[], options: Parameters<typeof real.verifyRun>[2] = {}) => real.verifyRun(root, ids, { ...options, mutantCap: 6 }),
    verifyMutate: (root: string, ids?: readonly string[], options: Parameters<typeof real.verifyMutate>[2] = {}) => real.verifyMutate(root, ids, { ...options, mutantCap: 6 }),
  }
})
const { verifyRun } = await import('../supervisor/verify-ledger')

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

// ---------------------------------------------------------------------------------------------
// Fixtures: the escrow block and its model of spec/phase16-100x-engine.spec.ts.

function vrow(p: Partial<VerifyRow> & { property_id: string }): VerifyRow {
  return { kind: 'block', tier: 'unverified', status: 'never_run', covered_files: [], files_sha256: '-', model_export: 'test:anchor', red_proven: false, mutants: '-', updated_commit: '-', ...p }
}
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
const ESCROW_EDITED = ESCROW.replace("'bad amount'", "'amount must be a positive whole number of cents'")
const ESCROW_BUGGY = ESCROW_EDITED.replace('paid: escrow.held - refundCents,', 'paid: escrow.held,')
const ESCROW_MODEL = `let api
export const escrowModel = {
  name: 'escrow',
  targetExports: [{ modulePath: 'src/escrow.mjs', symbols: ['createEscrow', 'addFunds', 'settleEscrow'] }],
  bind(exports) { api = exports['src/escrow.mjs'] },
  initialStates: [{ escrow: null, deposited: 0 }],
  actions: {
    createEscrow: {
      inputs: [10000, 0],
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
const ESCROW_ROW = vrow({ property_id: 'escrow-conserves', covered_files: ['src/escrow.mjs'], model_export: 'verify/models/escrow.model.mjs#escrowModel' })
/** A bounded counter over code with no mutable site: its model passes, but no red is ever proven (NEVER_FAILED). */
const COUNTER = 'export function bump(n, by) {\n  return { next: Math.hypot(n, by) }\n}\n'
const COUNTER_MODEL = `let c
export const counterModel = {
  targetExports: [{ modulePath: 'src/counter.mjs', symbols: ['bump'] }],
  bind(e) { c = e['src/counter.mjs'] },
  initialStates: [0],
  actions: { bump: { inputs: [1, -1], precondition: (s, by) => by > 0, step: (s, by) => (by > 0 ? c.bump(s, by).next : { refused: true }), postcondition: (b, by, a) => a >= b } },
  invariants: { holds: s => s >= 0 },
  liveness: { counts: { isGoal: () => true } },
}
`
const COUNTER_ROW = vrow({ property_id: 'counter', covered_files: ['src/counter.mjs'], model_export: 'verify/models/counter.model.mjs#counterModel' })
const SUM = 'export const sum = (a, b) => a + b\n'
const SUM_TEST_ROW = vrow({ property_id: 'sum-test', kind: 'test', covered_files: ['src/sum.mjs', 'test/sum.test.mjs'] })

const CI = 'name: ci\non: [push]\n'
const CI_STEPS = `jobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11 # v4.1.1\n      - run: npm test\n`
/** The workflow fixtures of spec/revamp-model-gates.spec.ts: the loose one drops permissions and the timeout. */
const CI_GOOD = `${CI}permissions:\n  contents: read\n${CI_STEPS}`
const CI_LOOSE = CI + CI_STEPS.replace('    timeout-minutes: 10\n', '')
/** spec/phase16-audit-fixes-verify.spec.ts's gate: the model never checks `label`, so its mutants survive. */
const GATE = 'export function open(used, limit) {\n  return used < limit\n}\nexport function label(used) {\n  return used > 0 ? \'busy\' : \'idle\'\n}\n'
const GATE_MODEL = `let g
export const gateModel = {
  targetExports: [{ modulePath: 'src/gate.mjs', symbols: ['open'] }],
  bind(e) { g = e['src/gate.mjs'] },
  initialStates: [{ used: 0 }],
  actions: { take: { inputs: [1], precondition: s => s.used < 2, step: (s, n) => (g.open(s.used, 2) ? { used: s.used + n } : { refused: true }), postcondition: (b, n, a) => a.used === b.used + n } },
  invariants: { 'never-over': s => s.used <= 2 },
  liveness: { full: { isGoal: s => s.used === 2 } },
}
`

/** A worktree: `files` committed (synced by `verify run` first when `sync`), then `edits` left uncommitted. */
async function worktreeOf(files: Record<string, string>, edits: Record<string, string>, sync = false): Promise<{ root: string; base: string }> {
  const repo = tempRepo()
  for (const [path, text] of Object.entries(files)) repo.write(path, text)
  if (sync) {
    const run = await verifyRun(repo.root)
    expect(run.ok, run.lines.map(line => line.line).join('\n')).toBe(true)
  }
  const base = repo.commit('base')
  for (const [path, text] of Object.entries(edits)) repo.write(path, text)
  return { root: repo.root, base }
}
const escrowFiles = (rows: VerifyRow[] = [ESCROW_ROW]): Record<string, string> => ({ 'src/escrow.mjs': ESCROW, 'verify/models/escrow.model.mjs': ESCROW_MODEL, [VERIFY_LEDGER_PATH]: serializeVerifyLedger(rows) })

// ---------------------------------------------------------------------------------------------
// The two sides. The engine side is SwarmEngine's own inline gate on a bare engine object.

type Side = { root: string; ledger: ProofLedger; decisions: string[]; inherited: InheritedFailure | undefined; outside: boolean; reason: string | undefined }
type Scenario = { plan?: SeamPlanTask[]; deferrals?: SeamDeferral[]; wave?: number; editTargets: string[] }

function ledgerOf(scenario: Scenario): ProofLedger {
  const ledger = emptyProofLedger('m', 'a')
  for (const row of scenario.deferrals ?? []) recordSeamDeferral(ledger, row)
  return ledger
}

type BareEngine = Record<string, unknown> & { decisions: string[]; proofLedger: ProofLedger; inheritedFailures: Map<string, InheritedFailure>; qualityFacts: Map<string, { fixOutsideTargets?: boolean }> }
function bareEngine(root: string, scenario: Scenario, ledger: ProofLedger): BareEngine {
  boards.add(root)
  const engine = Object.create(SwarmEngine.prototype) as BareEngine
  const decisions: string[] = []
  Object.assign(engine, {
    repoRoot: root,
    proofLedger: ledger,
    decisions,
    now: () => new Date(0),
    controller: new AbortController(),
    inheritedFailures: new Map(),
    qualityFacts: new Map(),
    seamPlan: () => scenario.plan ?? [],
    saveLedger: () => undefined,
    setTask: async () => undefined,
    transact: async (mutate: (draft: { decisions: { decision: string }[] }) => void) => {
      const draft = { decisions: [] as { decision: string }[] }
      mutate(draft)
      decisions.push(...draft.decisions.map(item => item.decision))
    },
  })
  return engine
}
type EngineGate = (this: BareEngine, ...args: unknown[]) => Promise<{ stop: { reason: string } } | undefined>
const engineMethod = (name: 'verifyModelsGate' | 'verifyRowsGate'): EngineGate => (SwarmEngine.prototype as unknown as Record<typeof name, EngineGate>)[name]

async function engineSide(name: 'verifyModelsGate' | 'verifyRowsGate', root: string, base: string, scenario: Scenario, proof?: CoverageProof): Promise<Side> {
  const engine = bareEngine(root, scenario, ledgerOf(scenario))
  const packet = { task_id: TASK.task_id, edit_targets: scenario.editTargets }
  const wave = scenario.wave ?? 1
  const out = name === 'verifyModelsGate' ? await engineMethod(name).call(engine, wave, TASK.task_id, packet, root, base, undefined) : await engineMethod(name).call(engine, wave, TASK.task_id, packet, root, base, proof, undefined)
  return { root, ledger: engine.proofLedger, decisions: engine.decisions, inherited: engine.inheritedFailures.get(TASK.task_id), outside: engine.qualityFacts.get(TASK.task_id)?.fixOutsideTargets === true, reason: out?.stop.reason }
}

/** The gate side: its callbacks write what the engine writes (ledger rows, decisions, inherited failure). */
function gateSink(root: string, scenario: Scenario): { side: Side; facts: VerifyModelsFacts } {
  const ledger = ledgerOf(scenario)
  // The one-way door half is #219's (the engine's resolveDoorDeferrals), handed in as a callback.
  const doors = bareEngine(root, scenario, ledger)
  const side: Side = { root, ledger, decisions: doors.decisions, inherited: undefined, outside: false, reason: undefined }
  const resolve = (SwarmEngine.prototype as unknown as { resolveDoorDeferrals: (this: BareEngine, ...args: unknown[]) => Promise<never> }).resolveDoorDeferrals
  const facts: VerifyModelsFacts = {
    worktree: root,
    base: '',
    wave: scenario.wave ?? 1,
    editTargets: scenario.editTargets,
    plan: scenario.plan ?? [],
    deferrals: () => ledger.seam_deferrals ?? [],
    onSeamDeferrals: (rows, decisions) => {
      for (const row of rows) recordSeamDeferral(ledger, row)
      side.decisions.push(...decisions)
    },
    onDecision: decision => void side.decisions.push(decision),
    resolveDoors: (violated, ran, own) => resolve.call(doors, scenario.wave ?? 1, TASK.task_id, root, violated, ran, own),
    onInheritedFailure: failure => void (side.inherited = failure),
    onOutsideTargets: () => void (side.outside = true),
  }
  return { side, facts }
}

async function runOne<F>(gate: Gate<GateTask, F>, facts: F): Promise<PipelineResult> {
  return runGates([gate], { task: TASK, facts, journal: { record: () => undefined }, keyPrefix: 'task:T7:attempt:1' })
}
const reasonOf = (result: PipelineResult): string | undefined => (result.ok ? undefined : `${result.digest.code}: ${TASK.task_id}: ${result.digest.detail}`)
/** The failing gate's code, class and files, or the outcome of every gate that ran ([] when none applied). */
const verdictOf = (result: PipelineResult): unknown => (result.ok ? result.ran.map(run => run.outcome) : { code: result.digest.code, class: result.digest.class, files: result.digest.files })

/** A second, byte-identical copy of the worktree (same objects, same base SHA). */
function copyOf(root: string): string {
  const copy = join(tempDir(), 'wt')
  cpSync(root, copy, { recursive: true })
  return copy
}

const ledgerText = (root: string): string => readFileSync(join(root, VERIFY_LEDGER_PATH), 'utf8')

/** Both sides on copies of one worktree: they must agree on everything they write. */
function expectParity(engine: Side, gate: Side): void {
  expect(gate.reason).toBe(engine.reason)
  expect(gate.decisions).toEqual(engine.decisions)
  expect(gate.ledger.seam_deferrals ?? []).toEqual(engine.ledger.seam_deferrals ?? [])
  expect(gate.inherited).toEqual(engine.inherited)
  expect(gate.outside).toBe(engine.outside)
  expect(ledgerText(gate.root)).toBe(ledgerText(engine.root))
}

async function modelsParity(wt: { root: string; base: string }, scenario: Scenario): Promise<{ result: PipelineResult; engine: Side; gate: Side }> {
  const copy = copyOf(wt.root)
  const engine = await engineSide('verifyModelsGate', wt.root, wt.base, scenario)
  const { side: gate, facts } = gateSink(copy, scenario)
  const result = await runOne(verifyModelsGate(), { ...facts, base: wt.base })
  gate.reason = reasonOf(result)
  expectParity(engine, gate)
  return { result, engine, gate }
}

async function rowsParity(wt: { root: string; base: string }, scenario: Scenario, proof: CoverageProof, waived = false): Promise<{ result: PipelineResult; engine: Side; gate: Side }> {
  const copy = copyOf(wt.root)
  const waive = (ledger: ProofLedger): void => {
    if (waived) ledger.waivers.push({ scope_id: TASK.task_id, gate: 'micro_mutation', reason: 'no mutant could run' } as never)
  }
  const engineLedger = ledgerOf(scenario)
  waive(engineLedger)
  const engineObj = bareEngine(wt.root, scenario, engineLedger)
  const out = await engineMethod('verifyRowsGate').call(engineObj, scenario.wave ?? 1, TASK.task_id, { task_id: TASK.task_id, edit_targets: scenario.editTargets }, wt.root, wt.base, proof, undefined)
  const engine: Side = { root: wt.root, ledger: engineObj.proofLedger, decisions: engineObj.decisions, inherited: undefined, outside: false, reason: out?.stop.reason }
  const { side: gate, facts } = gateSink(copy, scenario)
  waive(gate.ledger)
  const rowsFacts: VerifyRowsFacts = { ...facts, base: wt.base, proof, waivers: () => gate.ledger.waivers }
  const result = await runOne(verifyRowsGate(), rowsFacts)
  gate.reason = reasonOf(result)
  expectParity(engine, gate)
  return { result, engine, gate }
}

const PROOF_NONE: CoverageProof = { red: false, killed: 0, tested: 0, sites: 0, timedOut: 0, perFile: {} } as CoverageProof
const PROOF_RED: CoverageProof = { red: true, killed: 2, tested: 3, sites: 5, timedOut: 0, perFile: {} } as CoverageProof
const rowOf = (root: string, id: string): VerifyRow | undefined => parseVerifyLedger(ledgerText(root)).rows.find(row => row.property_id === id)

// ---------------------------------------------------------------------------------------------

describe('the verify-models gate decides what the engine decides', () => {
  it('does not apply without verify/ledger.tsv, or when verification is off', async () => {
    const bare = await worktreeOf({ 'src/escrow.mjs': ESCROW }, { 'src/escrow.mjs': ESCROW_EDITED })
    const { facts } = gateSink(bare.root, { editTargets: ['src/escrow.mjs'] })
    expect(verdictOf(await runOne(verifyModelsGate(), { ...facts, base: bare.base }))).toEqual([])
    expect(await engineSide('verifyModelsGate', bare.root, bare.base, { editTargets: ['src/escrow.mjs'] })).toMatchObject({ reason: undefined, decisions: [] })
    const wt = await worktreeOf(escrowFiles(), { 'src/escrow.mjs': ESCROW_BUGGY }, true)
    const off = gateSink(wt.root, { editTargets: ['src/escrow.mjs'] })
    expect(verdictOf(await runOne(verifyModelsGate(), { ...off.facts, base: wt.base, verificationDisabled: true }))).toEqual([])
    expect(off.side.decisions).toEqual([])
  })

  it('VERIFY_LEDGER_BROKEN: a ledger that does not parse stops the task on the ledger', async () => {
    const wt = await worktreeOf(escrowFiles(), { [VERIFY_LEDGER_PATH]: 'property_id\tnope\n' })
    const { result, engine } = await modelsParity(wt, { editTargets: ['src/escrow.mjs'] })
    expect(verdictOf(result)).toEqual({ code: 'VERIFY_LEDGER_BROKEN', class: ErrorClass.TASK_FAULT, files: [VERIFY_LEDGER_PATH] })
    expect(engine.reason?.startsWith('VERIFY_LEDGER_BROKEN: T7: ')).toBe(true)
  })

  it('passes with no decision when the task touched no row', async () => {
    const wt = await worktreeOf(escrowFiles(), { 'src/other.mjs': SUM }, true)
    const { result, engine } = await modelsParity(wt, { editTargets: ['src/other.mjs'] })
    expect(result.ok && result.ran).toEqual([{ gate: VERIFY_MODELS_GATE_ID, outcome: 'pass' }])
    expect(engine.decisions).toEqual([])
  })

  it('a touched model that still holds passes and logs VERIFY_RUN; the row is synced in the worktree', { timeout: SLOW }, async () => {
    const wt = await worktreeOf(escrowFiles(), { 'src/escrow.mjs': ESCROW_EDITED }, true)
    const before = rowOf(wt.root, ESCROW_ROW.property_id)
    const { result, engine } = await modelsParity(wt, { editTargets: ['src/escrow.mjs'] })
    expect(result.ok).toBe(true)
    expect(engine.decisions.map(line => line.split(' ')[0])).toEqual(['VERIFY_RUN'])
    expect(rowOf(wt.root, ESCROW_ROW.property_id)?.files_sha256).not.toBe(before?.files_sha256)
  })

  it('PROPERTY_VIOLATED: a touched model that fails stops the task on its pinned files with the counterexample', { timeout: SLOW }, async () => {
    const wt = await worktreeOf(escrowFiles(), { 'src/escrow.mjs': ESCROW_BUGGY }, true)
    const { result, engine } = await modelsParity(wt, { editTargets: ['src/escrow.mjs'] })
    expect(verdictOf(result)).toEqual({ code: 'PROPERTY_VIOLATED', class: ErrorClass.TASK_FAULT, files: pinnedFiles(ESCROW_ROW) })
    expect(engine.reason?.includes('Counterexample: ')).toBe(true)
    expect(engine.outside).toBe(false)
    expect(engine.inherited).toBeUndefined()
  })

  it('an inherited row deferred to this task runs here untouched; its failure is the upstream task\'s, outside this task\'s targets', { timeout: SLOW }, async () => {
    const wt = await worktreeOf(escrowFiles(), { 'src/escrow.mjs': ESCROW_BUGGY }, true)
    const deferrals: SeamDeferral[] = [{ wave: 1, scope_id: 'T3', check: `model:${ESCROW_ROW.property_id}`, status: 'DEFERRED', deferred_to: 'T7', detail: 'deferred to T7 (seam on src/escrow.mjs)' }]
    const { result, engine } = await modelsParity(wt, { wave: 2, deferrals, editTargets: ['src/glue.mjs'] })
    expect(verdictOf(result)).toMatchObject({ code: 'PROPERTY_VIOLATED' })
    expect(engine.inherited).toMatchObject({ check: `model:${ESCROW_ROW.property_id}`, from: 'T3' })
    expect(engine.outside).toBe(true)
    expect((engine.ledger.seam_deferrals ?? []).map(row => [row.scope_id, row.check, row.status])).toEqual([
      ['T3', `model:${ESCROW_ROW.property_id}`, 'DEFERRED'],
      ['T7', `model:${ESCROW_ROW.property_id}`, 'FAIL'],
    ])
  })

  it('a row over a declared seam consumer\'s files is deferred to it (SEAM_DEFERRED), not run', async () => {
    const row = { ...ESCROW_ROW, covered_files: ['src/escrow.mjs', 'src/consumer.mjs'] }
    const wt = await worktreeOf({ ...escrowFiles([row]), 'src/consumer.mjs': SUM }, { 'src/escrow.mjs': ESCROW_EDITED })
    const plan: SeamPlanTask[] = [
      { task_id: 'T7', wave: 1, edit_targets: ['src/escrow.mjs'] },
      { task_id: 'T9', wave: 2, edit_targets: ['src/consumer.mjs'], spec_card: { seam_contract: { upstream_files: ['src/escrow.mjs'] } } } as SeamPlanTask,
    ]
    const { result, engine } = await modelsParity(wt, { plan, editTargets: ['src/escrow.mjs'] })
    expect(result.ok).toBe(true)
    expect(engine.decisions.map(line => line.split(' ').slice(0, 3))).toEqual([['SEAM_DEFERRED', 'T7:', row.property_id]])
    expect((engine.ledger.seam_deferrals ?? []).map(item => [item.check, item.status, item.deferred_to])).toEqual([[`model:${row.property_id}`, 'DEFERRED', 'T9']])
  })

  it('ONE_WAY_DOOR_UNPROVEN: a one-way door deferred to this task with no row pinning it stops on the door file', async () => {
    const wt = await worktreeOf(escrowFiles(), {}, true)
    const deferrals: SeamDeferral[] = [{ wave: 1, scope_id: 'T3', check: 'one-way:src/vault.mjs', status: 'DEFERRED', deferred_to: 'T7', detail: 'one-way door' }]
    const { result, engine } = await modelsParity(wt, { wave: 2, deferrals, editTargets: ['src/glue.mjs'] })
    expect(verdictOf(result)).toEqual({ code: 'ONE_WAY_DOOR_UNPROVEN', class: ErrorClass.TASK_FAULT, files: ['src/vault.mjs'] })
    expect(engine.inherited).toEqual({ check: 'one-way:src/vault.mjs', from: 'T3', rows: [] })
  })

  it('a passing model whose red was never proven is logged with VERIFY_MUTATE', { timeout: SLOW }, async () => {
    const files = { 'src/counter.mjs': COUNTER, 'verify/models/counter.model.mjs': COUNTER_MODEL, [VERIFY_LEDGER_PATH]: serializeVerifyLedger([COUNTER_ROW]) }
    const wt = await worktreeOf(files, { 'src/counter.mjs': `${COUNTER}// touched\n` })
    const { result, engine } = await modelsParity(wt, { editTargets: ['src/counter.mjs'] })
    expect(result.ok).toBe(true)
    expect(engine.decisions.map(line => line.split(' ')[0])).toEqual(['VERIFY_RUN', 'VERIFY_MUTATE'])
  })
  // A DEFERRED row whose consumer runs in a later wave than this task's: neither run nor held here.
  const pendingPlan: SeamPlanTask[] = [
    { task_id: 'T7', wave: 2, edit_targets: ['src/escrow.mjs'] },
    { task_id: 'T9', wave: 3, edit_targets: ['src/consumer.mjs'] },
  ]
  const pendingDeferral: SeamDeferral[] = [{ wave: 1, scope_id: 'T3', check: `model:${ESCROW_ROW.property_id}`, status: 'DEFERRED', deferred_to: 'T9', detail: 'deferred to T9' }]

  it('a row deferred to a later wave (pending) is not run here, even when this task breaks it', { timeout: SLOW }, async () => {
    const wt = await worktreeOf(escrowFiles(), { 'src/escrow.mjs': ESCROW_BUGGY }, true)
    const { result, engine } = await modelsParity(wt, { wave: 2, plan: pendingPlan, deferrals: pendingDeferral, editTargets: ['src/escrow.mjs'] })
    expect(result.ok).toBe(true)
    expect(engine.decisions).toEqual([])
  })

  it('a row edited only in verify/ledger.tsv (no pinned file changed) is touched and runs', { timeout: SLOW }, async () => {
    const wt = await worktreeOf(escrowFiles(), {}, true)
    const synced = rowOf(wt.root, ESCROW_ROW.property_id) as VerifyRow
    writeFileSync(join(wt.root, VERIFY_LEDGER_PATH), serializeVerifyLedger([{ ...synced, mutants: '-' }]))
    const { result, engine } = await modelsParity(wt, { editTargets: [VERIFY_LEDGER_PATH] })
    expect(result.ok).toBe(true)
    expect(engine.decisions.map(line => line.split(' ').slice(0, 2))).toEqual([['VERIFY_RUN', 'T7:']])
  })

  it('WORKFLOW_AUDIT_FAILED: a failing static row stops the task on its covered files, not as a model', async () => {
    const ci = '.github/workflows/ci.yml'
    const row = vrow({ property_id: 'ci-audit', kind: 'static', covered_files: [ci], model_export: 'static:workflow-audit' })
    const wt = await worktreeOf({ [ci]: CI_GOOD, [VERIFY_LEDGER_PATH]: serializeVerifyLedger([row]) }, { [ci]: CI_LOOSE })
    const { result } = await modelsParity(wt, { editTargets: [ci] })
    expect(verdictOf(result)).toEqual({ code: 'WORKFLOW_AUDIT_FAILED', class: ErrorClass.TASK_FAULT, files: [ci] })
  })

  // A row whose model file is missing is a failing line (FAIL, PROPERTY_VIOLATED), not a run error: `verify run`
  // reports errors only before any row runs, e.g. for an interrupted mutant's backup it cannot restore.
  it('VERIFY_LEDGER_BROKEN: verify run refuses to run (an unrestorable mutant backup)', async () => {
    const wt = await worktreeOf(escrowFiles(), { 'src/escrow.mjs': ESCROW_EDITED, '.cswarm-mutant-backup': '{' }, true)
    const { result } = await modelsParity(wt, { editTargets: ['src/escrow.mjs'] })
    expect(verdictOf(result)).toEqual({ code: 'VERIFY_LEDGER_BROKEN', class: ErrorClass.TASK_FAULT, files: [VERIFY_LEDGER_PATH] })
  })

  it('an inherited exhaustive row whose mutant survives drops verify\'s lower-the-tier advice from the stop', { timeout: SLOW }, async () => {
    const draft = vrow({ property_id: 'gate', covered_files: ['src/gate.mjs'], model_export: 'verify/models/gate.model.mjs#gateModel', status: 'pass', tier: 'exhaustive', red_proven: true, mutants: '1/1/1' })
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE)
    repo.write('verify/models/gate.model.mjs', GATE_MODEL)
    const row = { ...draft, files_sha256: filesSha256(repo.root, pinnedFiles(draft)) }
    repo.write(VERIFY_LEDGER_PATH, serializeVerifyLedger([row]))
    const base = repo.commit('base')
    const deferrals: SeamDeferral[] = [{ wave: 1, scope_id: 'T3', check: 'model:gate', status: 'DEFERRED', deferred_to: 'T7', detail: 'deferred to T7' }]
    const { result, engine } = await modelsParity({ root: repo.root, base }, { wave: 2, deferrals, editTargets: ['src/glue.mjs'] })
    const raw = (engine.decisions[0] ?? '').slice('VERIFY_RUN T7: '.length)
    expect(BOUNDED_ADVICE.test(raw)).toBe(true)
    expect(verdictOf(result)).toMatchObject({ code: 'PROPERTY_VIOLATED' })
    const detail = result.ok ? '' : result.digest.detail
    expect(detail.includes(raw)).toBe(false)
    expect(detail.includes(raw.replace(BOUNDED_ADVICE, ''))).toBe(true)
  })
})

describe('the verify-rows gate decides what the engine decides', () => {
  const sumFiles = (row: VerifyRow = SUM_TEST_ROW): Record<string, string> => ({ 'src/sum.mjs': SUM, 'test/sum.test.mjs': '// sum\n', [VERIFY_LEDGER_PATH]: serializeVerifyLedger([row]) })
  const edited = { 'src/sum.mjs': `${SUM}export const twice = a => sum(a, a)\n` }

  it('does not apply without verify/ledger.tsv', async () => {
    const wt = await worktreeOf({ 'src/sum.mjs': SUM }, edited)
    const { facts } = gateSink(wt.root, { editTargets: ['src/sum.mjs'] })
    expect(verdictOf(await runOne(verifyRowsGate(), { ...facts, base: wt.base, proof: PROOF_RED, waivers: () => [] }))).toEqual([])
  })

  it('a touched test row is synced to the run (pass, sampled, red proven, mutants) and holds', async () => {
    const wt = await worktreeOf(sumFiles(), edited)
    const { result } = await rowsParity(wt, { editTargets: ['src/sum.mjs'] }, PROOF_RED)
    expect(result.ok).toBe(true)
    expect(rowOf(wt.root, SUM_TEST_ROW.property_id)).toMatchObject({ status: 'pass', tier: 'sampled', red_proven: true, mutants: '2/3/5', updated_commit: wt.base })
  })

  it('VERIFY_LEDGER_RED_UNPROVEN: a test row whose red never went red; a micro_mutation waiver excuses it', async () => {
    const wt = await worktreeOf(sumFiles(), edited)
    const { result } = await rowsParity(wt, { editTargets: ['src/sum.mjs'] }, PROOF_NONE)
    expect(verdictOf(result)).toEqual({ code: 'VERIFY_LEDGER_RED_UNPROVEN', class: ErrorClass.TASK_FAULT, files: SUM_TEST_ROW.covered_files })
    const again = await worktreeOf(sumFiles(), edited)
    expect((await rowsParity(again, { editTargets: ['src/sum.mjs'] }, PROOF_NONE, true)).result.ok).toBe(true)
  })

  it('VERIFY_LEDGER_STALE: a touched model row the task did not re-run', { timeout: SLOW }, async () => {
    const wt = await worktreeOf(escrowFiles(), { 'src/escrow.mjs': ESCROW_EDITED }, true)
    const { result } = await rowsParity(wt, { editTargets: ['src/escrow.mjs'] }, PROOF_RED)
    expect(verdictOf(result)).toEqual({ code: 'VERIFY_LEDGER_STALE', class: ErrorClass.TASK_FAULT, files: pinnedFiles(ESCROW_ROW) })
  })

  it('VERIFY_LEDGER_BROKEN: a ledger that does not parse is the problem itself', async () => {
    const wt = await worktreeOf(sumFiles(), { [VERIFY_LEDGER_PATH]: 'property_id\tnope\n' })
    const { result } = await rowsParity(wt, { editTargets: ['src/sum.mjs'] }, PROOF_RED)
    expect(verdictOf(result)).toEqual({ code: 'VERIFY_LEDGER_BROKEN', class: ErrorClass.TASK_FAULT, files: [VERIFY_LEDGER_PATH] })
  })

  it('a test row a declared seam defers is neither synced nor held; one deferred to this task is held and recorded', async () => {
    const row = { ...SUM_TEST_ROW, covered_files: ['src/sum.mjs', 'src/consumer.mjs'] }
    const plan: SeamPlanTask[] = [
      { task_id: 'T7', wave: 1, edit_targets: ['src/sum.mjs'] },
      { task_id: 'T9', wave: 2, edit_targets: ['src/consumer.mjs'], spec_card: { seam_contract: { upstream_files: ['src/sum.mjs'] } } } as SeamPlanTask,
    ]
    const wt = await worktreeOf({ ...sumFiles(row), 'src/consumer.mjs': SUM }, edited)
    const deferred = await rowsParity(wt, { plan, editTargets: ['src/sum.mjs'] }, PROOF_NONE)
    expect(deferred.result.ok).toBe(true)
    expect(rowOf(wt.root, row.property_id)?.status).toBe('never_run')
    expect((deferred.engine.ledger.seam_deferrals ?? []).map(item => [item.check, item.status, item.deferred_to])).toEqual([[`test:${row.property_id}`, 'DEFERRED', 'T9']])

    const inheritedWt = await worktreeOf(sumFiles(), {})
    const deferrals: SeamDeferral[] = [{ wave: 1, scope_id: 'T3', check: `test:${SUM_TEST_ROW.property_id}`, status: 'DEFERRED', deferred_to: 'T7', detail: 'deferred to T7' }]
    const inherited = await rowsParity(inheritedWt, { wave: 2, deferrals, editTargets: ['src/glue.mjs'] }, PROOF_RED)
    expect(inherited.result.ok).toBe(true)
    expect((inherited.engine.ledger.seam_deferrals ?? []).map(item => [item.scope_id, item.status])).toEqual([
      ['T3', 'DEFERRED'],
      ['T7', 'PASS'],
    ])
  })

  it('a block row deferred to a later wave (pending) is not held here, stale or not', { timeout: SLOW }, async () => {
    const wt = await worktreeOf(escrowFiles(), { 'src/escrow.mjs': ESCROW_EDITED }, true)
    const plan: SeamPlanTask[] = [
      { task_id: 'T7', wave: 2, edit_targets: ['src/escrow.mjs'] },
      { task_id: 'T9', wave: 3, edit_targets: ['src/consumer.mjs'] },
    ]
    const deferrals: SeamDeferral[] = [{ wave: 1, scope_id: 'T3', check: `model:${ESCROW_ROW.property_id}`, status: 'DEFERRED', deferred_to: 'T9', detail: 'deferred to T9' }]
    const { result } = await rowsParity(wt, { wave: 2, plan, deferrals, editTargets: ['src/escrow.mjs'] }, PROOF_RED)
    expect(result.ok).toBe(true)
  })
})
