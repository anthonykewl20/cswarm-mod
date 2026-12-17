// #28 (E10.5): the workflow-audit and coverage gates on the E10.2 interface, and the property-receipt
// check (confirmReceipt) the engine and the coverage gate now share. Each gate decides what the
// engine's inline check decides today, with the same code; every verdict branch (pass, fail, waive,
// applies=false) is pinned here. No model, no network.
import { execSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { coverageGate } from '../supervisor/gates/coverage'
import type { CoverageFacts, CoverageProof } from '../supervisor/gates/coverage'
import type { Gate, GateTask } from '../supervisor/gates/gate'
import { runGates } from '../supervisor/gates/pipeline'
import type { GateEvent, PipelineResult } from '../supervisor/gates/pipeline'
import { workflowAuditGate } from '../supervisor/gates/workflow-audit'
import type { WorkflowAuditFacts } from '../supervisor/gates/workflow-audit'
import { PROPERTY_MUTANT_MAX } from '../supervisor/mutation-gate'
import type * as MutationGate from '../supervisor/mutation-gate'
import type { TaskCheck } from '../supervisor/proof-ledger'
import { SAMPLED_ONLY } from '../supervisor/proof-ledger'
import { confirmReceipt } from '../supervisor/property-receipt'
import type { SensitivityMutants } from '../supervisor/property-receipt'
import { PLUGIN_ROOT } from '../supervisor/support'
import type { AuditReport } from '../supervisor/workflow-audit'
import { SLOW, writeText } from './engine-fixtures'
import { cleanupTemp, expectNames, forbidNetwork, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

const TASK: GateTask = { task_id: 'T7' }

// The real property cross-check runs unless a test sets `sensitivity.fake`: it plants at most
// PROPERTY_MUTANT_MAX mutants on distinct sites, so a result with more mutants than sites needs a fake.
const sensitivity = vi.hoisted(() => ({ fake: undefined as ((input: unknown) => unknown) | undefined }))
vi.mock('../supervisor/mutation-gate', async importOriginal => {
  const real = await importOriginal<typeof MutationGate>()
  return {
    ...real,
    runPropertySensitivityCheck: (input: Parameters<typeof real.runPropertySensitivityCheck>[0]) =>
      sensitivity.fake === undefined ? real.runPropertySensitivityCheck(input) : Promise.resolve(sensitivity.fake(input)),
  }
})
afterEach(() => {
  sensitivity.fake = undefined
})

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

function runOne<F>(gate: Gate<GateTask, F>, facts: F): Promise<PipelineResult> {
  const events: GateEvent[] = []
  return runGates([gate], { task: TASK, facts, journal: { record: event => void events.push(event) }, keyPrefix: 'task:T7:attempt:1' })
}

/** The failing gate's code, class and files, or the outcome of every gate that ran ([] when none applied). */
const verdictOf = (result: PipelineResult): unknown => (result.ok ? result.ran.map(run => run.outcome) : { code: result.digest.code, class: result.digest.class, files: result.digest.files })
const detailOf = (result: PipelineResult): string => (result.ok ? '' : result.digest.detail)

/** A repo with `files` committed as the base, then `edits` left uncommitted (a worker's worktree). */
function worktreeOf(files: Record<string, string>, edits: Record<string, string>): { repo: TempRepo; base: string } {
  const repo = tempRepo()
  for (const [path, text] of Object.entries(files)) repo.write(path, text)
  const base = repo.commit('base')
  for (const [path, text] of Object.entries(edits)) repo.write(path, text)
  return { repo, base }
}

// ---------------------------------------------------------------------------------------------

describe('the workflow-audit gate: WORKFLOW_AUDIT_FAILED', () => {
  // The fixtures of spec/phase16-torture-fixes.spec.ts, whose engine run fails CI_LOOSE with
  // `WORKFLOW_AUDIT_FAILED: T1: 2 blocking finding(s): DEVOPS-03 .github/workflows/ci.yml:1, DEVOPS-05 .github/workflows/ci.yml:4`.
  const SHA = 'b4ffde65f46336ab88eb53be808477a3936bae11'
  const CI_GOOD = ['name: ci', 'on: [push]', 'permissions:', '  contents: read', 'jobs:', '  test:', '    runs-on: ubuntu-latest', '    timeout-minutes: 10', '    steps:', `      - uses: actions/checkout@${SHA} # v4.1.1`, '      - run: npm test', ''].join('\n')
  const CI_LOOSE = ['name: ci', 'on: [push]', 'jobs:', '  test:', '    runs-on: ubuntu-latest', '    steps:', `      - uses: actions/checkout@${SHA} # v4.1.1`, '      - run: npm test', ''].join('\n')
  const CI = '.github/workflows/ci.yml'
  const facts = (repo: TempRepo, editTargets: readonly string[], seen?: AuditReport[]): WorkflowAuditFacts => ({ worktree: repo.root, editTargets, ...(seen === undefined ? {} : { onAudit: report => void seen.push(report) }) })

  it('does not apply to a task that edits no workflow, action, dependabot or CODEOWNERS file', async () => {
    const { repo } = worktreeOf({ [CI]: CI_GOOD }, { [CI]: CI_LOOSE, 'src/ci.yml': CI_LOOSE })
    const result = await runOne(workflowAuditGate(), facts(repo, ['src/ci.yml', 'README.md']))
    expect(result.skipped).toEqual(['workflow-audit'])
    expect(verdictOf(result)).toEqual([])
  })

  it('fails the blocking findings of a touched workflow, naming at most 3, as the engine does', async () => {
    const { repo } = worktreeOf({ [CI]: CI_GOOD }, { [CI]: CI_LOOSE })
    const seen: AuditReport[] = []
    const result = await runOne(workflowAuditGate(), facts(repo, [CI, 'src/a.mjs'], seen))
    expect(verdictOf(result)).toEqual({ code: 'WORKFLOW_AUDIT_FAILED', class: ErrorClass.TASK_FAULT, files: [CI] })
    expectNames(detailOf(result), 'DEVOPS-03', 'DEVOPS-05', `${CI}:1`, `${CI}:4`)
    // prose-pin-ok: #28: the digest is the engine's stop reason minus its `CODE: taskId: ` prefix
    expect(detailOf(result)).toBe(`2 blocking finding(s): DEVOPS-03 ${CI}:1, DEVOPS-05 ${CI}:4`)
    expect(seen.map(report => [report.files, report.blocking])).toEqual([[[CI], 2]])
  })

  it('passes a touched workflow with no blocking finding and hands over the report', async () => {
    const { repo } = worktreeOf({ [CI]: CI_LOOSE }, { [CI]: CI_GOOD })
    const seen: AuditReport[] = []
    const result = await runOne(workflowAuditGate(), facts(repo, [CI], seen))
    expect(verdictOf(result)).toEqual(['pass'])
    expect(seen.map(report => [report.files, report.blocking])).toEqual([[[CI], 0]])
  })
})

// ---------------------------------------------------------------------------------------------
// A bank module and two property models of it (spec/phase13-epistemic-unhobbled.spec.ts): one checks
// what the real export returns, the mutant-blind one trusts its own arithmetic.

const BANK = 'export function withdraw(balance, amount) {\n  if (amount < 1 || amount > balance) return { refused: true }\n  return balance - amount\n}\n'
const model = (blind: boolean): string =>
  [
    'let bank',
    'export default {',
    `  name: '${blind ? 'blind-bank' : 'bank'}',`,
    "  targetExports: [{ modulePath: 'src/bank.mjs', symbols: ['withdraw'] }],",
    "  bind(e) { bank = e['src/bank.mjs'] },",
    '  initialStates: [6],',
    '  actions: {',
    '    withdraw: {',
    "      inputs: { kind: 'integer', values: [2, 3], min: 1, max: 6 },",
    '      precondition: (b, a) => Number.isInteger(a) && a >= 1 && a <= b,',
    blind ? '      step: (b, a) => { bank.withdraw(b, a); return a >= 1 && a <= b ? b - a : { refused: true } },' : '      step: (b, a) => bank.withdraw(b, a),',
    '      postcondition: (before, a, after) => after === before - a,',
    '    },',
    '  },',
    '  invariants: { nonNegative: b => b >= 0 },',
    '}',
    '',
  ].join('\n')
const propCmd = (blind: boolean): string => `node ${join(PLUGIN_ROOT, 'dist', 'property-check.mjs')} --model proofs/${blind ? 'blind' : 'bank'}.model.mjs --repo .`

/** The bank worktree: the base lacks `amount < 1 ||`, the worker's BANK adds it; `log` holds the passing property run. */
function bankWorktree(blind: boolean): { repo: TempRepo; base: string; log: string } {
  const { repo, base } = worktreeOf({ 'src/bank.mjs': BANK.replace('amount < 1 || ', ''), 'proofs/bank.model.mjs': model(false), 'proofs/blind.model.mjs': model(true) }, { 'src/bank.mjs': BANK })
  const log = join(repo.root, '.swarm', 'logs', 'verify.log')
  writeText(log, execSync(propCmd(blind), { cwd: repo.root, encoding: 'utf8' }))
  return { repo, base, log }
}

type Seen = { waivers: [string, string, string[]][]; mutants: SensitivityMutants[]; checks: TaskCheck[]; decisions: string[] }

function coverageFacts(repo: TempRepo, base: string, over: Partial<CoverageFacts> = {}): { facts: CoverageFacts; seen: Seen; proof: CoverageProof } {
  const seen: Seen = { waivers: [], mutants: [], checks: [], decisions: [] }
  const proof: CoverageProof = { red: false, killed: 0, tested: 0, sites: 0 }
  const facts: CoverageFacts = {
    repoRoot: repo.root,
    mode: 'feature',
    worktree: repo.root,
    base,
    editTargets: ['src/bank.mjs'],
    verifyCmd: 'true',
    runId: 'w-T7',
    baselineMs: 300,
    proof,
    onWaiver: (gate, reason, files) => void seen.waivers.push([gate, reason, [...files]]),
    onMutants: mutants => void seen.mutants.push(mutants),
    onCheck: check => void seen.checks.push(check),
    onDecision: decision => void seen.decisions.push(decision),
    ...over,
  }
  return { facts, seen, proof: facts.proof }
}

describe('the coverage gate: per-file coverage and PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', () => {
  it('does not apply with verification off or to a devops-only task', async () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': 'x\n' }, { 'src/a.mjs': 'y\n' })
    for (const over of [{ verificationDisabled: true }, { devopsOnly: true }]) {
      const { facts, seen } = coverageFacts(repo, base, { editTargets: ['src/a.mjs'], ...over })
      const result = await runOne(coverageGate(), facts)
      expect(result.skipped).toEqual(['coverage'])
      expect(seen).toEqual({ waivers: [], mutants: [], checks: [], decisions: [] })
    }
  })

  it('a wiring task waives with its wiring waiver over the changed non-test files and records no check', async () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': 'x\n', 'src/same.mjs': 'x\n' }, { 'src/a.mjs': 'y\n', 'test/a.test.mjs': 't\n' })
    const { facts, seen } = coverageFacts(repo, base, { mode: 'wiring', editTargets: ['src/a.mjs', 'src/same.mjs', 'test/a.test.mjs'] })
    const result = await runOne(coverageGate(), facts)
    expect(verdictOf(result)).toEqual(['waive'])
    expect(result.waived).toEqual([{ gate: 'coverage', reason: 'wiring_task' }])
    expect(seen.waivers).toEqual([['wiring', 'wiring_task', ['src/a.mjs']]])
    expect(seen.checks).toEqual([])
  })

  it('without a receipt the logic files are covered as sampled; layout and copy files are waived', async () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': 'x\n' }, { 'src/a.mjs': 'y\n', 'docs/a.md': '# a\n', 'web/a.html': '<script>x</script>\n', 'test/a.test.mjs': 't\n' })
    const { facts, seen, proof } = coverageFacts(repo, base, { editTargets: ['src/a.mjs', 'docs/a.md', 'web/a.html', 'test/a.test.mjs'], runId: 'w-T7-gatefix' })
    Object.assign(proof, { red: true, killed: 2, tested: 5, sites: 3 })
    const result = await runOne(coverageGate(), facts)
    expect(verdictOf(result)).toEqual(['pass'])
    expect(seen.waivers).toEqual([['layout_or_copy', 'layout_or_copy_target', ['docs/a.md']]])
    expect(seen.checks).toEqual([{ task_id: 'T7', assurance_level: 'sampled', files: ['src/a.mjs', 'web/a.html'], red_on_base: true, mutants_killed: 2, mutants: { killed: 2, tested: 5, total_sites: 5, self_healed: true } }])
    expect(seen.mutants).toEqual([])
  })

  it('a non-wiring task that changes only layout and copy files waives them and records no check', async () => {
    const { repo, base } = worktreeOf({ 'docs/a.md': '# a\n' }, { 'docs/a.md': '# b\n', 'web/a.css': 'a {}\n' })
    const { facts, seen } = coverageFacts(repo, base, { editTargets: ['docs/a.md', 'web/a.css'] })
    const result = await runOne(coverageGate(), facts)
    expect(verdictOf(result)).toEqual(['pass'])
    expect(seen.waivers).toEqual([['layout_or_copy', 'layout_or_copy_target', ['docs/a.md', 'web/a.css']]])
    expect(seen.checks).toEqual([])
  })

  it('reads at most 512 KiB of the verify log: a receipt in the unread middle is no receipt', async () => {
    const { repo, base, log } = bankWorktree(false)
    const filler = `${'x'.repeat(1023)}\n`.repeat(300)
    writeText(log, `${filler}${readFileSync(log, 'utf8')}${filler}`)
    const { facts, seen } = coverageFacts(repo, base, { logPath: log, verifyCmd: propCmd(false) })
    const result = await runOne(coverageGate(), facts)
    expect(verdictOf(result)).toEqual(['pass'])
    expect(seen.checks.map(check => check.assurance_level)).toEqual(['sampled'])
    expect(seen.mutants).toEqual([])
  })

  it('adds the larger of the mutants tested and the sites to the proof facts', async () => {
    const { repo, base, log } = bankWorktree(false)
    sensitivity.fake = () => ({ ran: true, scoped: true, confirmed: true, insensitive: false, killed: 1, tested: 2, sites: 1, timedOut: 0, survivors: [] })
    const { facts, seen, proof } = coverageFacts(repo, base, { logPath: log, verifyCmd: propCmd(false) })
    const result = await runOne(coverageGate(), facts)
    expect(verdictOf(result)).toEqual(['pass'])
    expect(proof).toEqual({ red: false, killed: 1, tested: 2, sites: 2 })
    expect(seen.checks.map(check => [check.assurance_level, check.mutants])).toEqual([['exhaustive', { killed: 1, tested: 2, total_sites: 2, self_healed: false }]])
  })

  it('an exhaustive receipt that kills a property mutant covers its file exhaustively and adds the mutant to the proof facts', { timeout: SLOW }, async () => {
    const { repo, base, log } = bankWorktree(false)
    const { facts, seen, proof } = coverageFacts(repo, base, { logPath: log, verifyCmd: propCmd(false) })
    const result = await runOne(coverageGate(), facts)
    expect(verdictOf(result)).toEqual(['pass'])
    expect(seen.mutants).toEqual([{ killed: 1, tested: 1, sites: 3 }])
    expect(proof).toEqual({ red: false, killed: 1, tested: 1, sites: 3 })
    expect(seen.checks).toEqual([{ task_id: 'T7', assurance_level: 'exhaustive', files: ['src/bank.mjs'], red_on_base: false, mutants_killed: 1, mutants: { killed: 1, tested: 1, total_sites: 3, self_healed: false } }])
    expect(seen.decisions.map(line => line.split(':')[0])).toEqual(['PROPERTY_MUTANTS T7'])
    expectNames(seen.decisions[0] ?? '', 'src/bank.mjs', 'changed-line')
    // The mutants ran in a throwaway checkout: the worker's bytes are untouched.
    expect(execSync('git status --porcelain -- src', { cwd: repo.root, encoding: 'utf8' })).toBe(' M src/bank.mjs\n')
  })

  it('a mutant-blind exhaustive receipt fails PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS and records no check', { timeout: SLOW }, async () => {
    const { repo, base, log } = bankWorktree(true)
    const { facts, seen, proof } = coverageFacts(repo, base, { logPath: log, verifyCmd: propCmd(true) })
    const result = await runOne(coverageGate(), facts)
    expect(verdictOf(result)).toEqual({ code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', class: ErrorClass.TASK_FAULT, files: ['src/bank.mjs'] })
    expect(seen.mutants.map(item => [item.killed, item.tested])).toEqual([[0, PROPERTY_MUTANT_MAX]])
    expect([proof.killed, proof.tested]).toEqual([0, PROPERTY_MUTANT_MAX])
    expect(seen.checks).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------

describe('confirmReceipt: the receipt check the engine and the coverage gate share', () => {
  it('a run with no receipt is returned as is; a receipt for no allowed file is sampled; neither runs a mutant', async () => {
    const { repo, base, log } = bankWorktree(false)
    const decisions: string[] = []
    const env = { repoRoot: repo.root, onDecision: (line: string) => void decisions.push(line) }
    const input = { scope: 'T7', cwd: repo.root, base, allowed: ['src/bank.mjs'], restore: [], cmd: propCmd(false), baselineMs: 300, logPrefix: 'w-T7' }
    const bounded = { level: 'bounded' as const, target_files: ['src/bank.mjs'], receipt: true }
    expect(await confirmReceipt({ ...input, run: bounded }, env)).toEqual({ run: bounded })
    expect(await confirmReceipt({ ...input, run: { ...bounded, level: 'exhaustive' }, allowed: [] }, env)).toEqual({ run: SAMPLED_ONLY })
    expect(await confirmReceipt({ ...input, run: SAMPLED_ONLY }, env)).toEqual({ run: SAMPLED_ONLY })
    expect(decisions).toEqual([])
    expect(readdirSync(join(repo.root, '.swarm', 'logs'))).toEqual(['verify.log'])
  })

  it('an exhaustive receipt whose whole-file mutants all survive is bounded, and a proved liveness becomes undecided_on_bounded', { timeout: SLOW }, async () => {
    // The worker changed nothing in the bank, so there is no changed-line site: the mutants are
    // planted over the whole file, and their survival is inconclusive (bounded, not a stop).
    const { repo, base } = worktreeOf({ 'src/bank.mjs': BANK, 'proofs/blind.model.mjs': model(true) }, {})
    const decisions: string[] = []
    const run = { level: 'exhaustive' as const, liveness_verdict: 'proved' as const, target_files: ['src/bank.mjs'], receipt: true, models: ['blind-bank'] }
    const verdict = await confirmReceipt(
      { scope: 'T7', cwd: repo.root, base, run, allowed: ['src/bank.mjs'], restore: [], cmd: propCmd(true), baselineMs: 300, logPrefix: 'w-T7' },
      { repoRoot: repo.root, onDecision: line => void decisions.push(line) },
    )
    expect(verdict.stopped).toBeUndefined()
    expect(verdict.run).toEqual({ ...run, level: 'bounded', liveness_verdict: 'undecided_on_bounded' })
    expect(verdict.mutants?.killed).toBe(0)
    expect(decisions.length).toBe(1)
    expectNames(decisions[0] ?? '', 'PROPERTY_MUTANTS', 'T7', 'whole-file', 'src/bank.mjs')
  })

  it("calls the caller's abort check after the mutants, and an aborted signal stops it with ABORTED, never a verdict", { timeout: SLOW }, async () => {
    const { repo, base } = bankWorktree(false)
    const controller = new AbortController()
    controller.abort()
    let checked = 0
    const decisions: string[] = []
    const run = { level: 'exhaustive' as const, target_files: ['src/bank.mjs'], receipt: true, models: ['bank'] }
    const input = { scope: 'T7', cwd: repo.root, base, run, allowed: ['src/bank.mjs'], restore: [], cmd: propCmd(false), baselineMs: 300, logPrefix: 'w-T7' }
    await expect(confirmReceipt(input, { repoRoot: repo.root, signal: controller.signal, afterCheck: () => void (checked += 1), onDecision: line => void decisions.push(line) })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(checked).toBe(1)
    expect(decisions).toEqual([])
  })
})
