// #219 (E10.13): the one-way door gate on the E10.2 interface. Each scenario runs the gate side by
// side with the engine's inline oneWayWaiverGate (which stays until #41) on two byte-identical
// copies of one worktree: the same stop reason (code, task and detail), the same plan-fault flag,
// the same decisions, seam deferrals and progress notes, the same check logs, and the same bytes
// and git status left behind (reverts and fenced PR-* output undone). The door half the verify-models
// gate calls (resolveDoorDeferrals) is compared the same way. The engine copy runs on a bare engine
// object whose board, ledger and progress writes are captured. No model, no network.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { TaskMode } from '../shared/schemas'
import { VERIFY_LEDGER_PATH } from '../shared/verify-paths'
import type * as BoardStore from '../supervisor/board-store'
import { runDeterministicCommand, toolchainEnv } from '../supervisor/deterministic-runner'
import type { GateTask } from '../supervisor/gates/gate'
import { agentLintRunner, oneWayDoorResolver, oneWayGate, ONE_WAY_GATE_ID } from '../supervisor/gates/one-way'
import type { OneWayFacts } from '../supervisor/gates/one-way'
import { runGates } from '../supervisor/gates/pipeline'
import type { PipelineResult } from '../supervisor/gates/pipeline'
import { oneWayOwnProofs } from '../supervisor/one-way-proof'
import type { OneWayContractProof, OneWayLint, OneWayMutants } from '../supervisor/one-way-proof'
import { emptyProofLedger, recordSeamDeferral } from '../supervisor/proof-ledger'
import type { ProofLedger, SeamDeferral } from '../supervisor/proof-ledger'
import type { SeamPlanTask } from '../supervisor/seam-deferral'
import { git } from '../supervisor/support'
import { SwarmEngine } from '../supervisor/swarm-engine'
import { serializeVerifyLedger } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'

const TASK: GateTask = { task_id: 'T7' }

// The engine's abort check reads its board; its zero-token step writes it: stubs for the fixtures.
const boards = vi.hoisted(() => new Set<string>())
vi.mock('../supervisor/board-store', async importOriginal => {
  const real = await importOriginal<typeof BoardStore>()
  return {
    ...real,
    readBoard: (root: string) => (boards.has(root) ? ({ status: 'RUNNING' } as never) : real.readBoard(root)),
    recordZeroTokenStep: async (root: string, options?: never) => (boards.has(root) ? ({} as never) : real.recordZeroTokenStep(root, options)),
  }
})

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

// ---------------------------------------------------------------------------------------------
// Fixtures

const CI = '.github/workflows/ci.yml'
const CI_STEPS = `jobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11 # v4.1.1\n      - run: npm test\n`
const CI_GOOD = `name: ci\non: [push]\npermissions:\n  contents: read\n${CI_STEPS}`
/** A third-party action beside a checkout that keeps its token: a DEVOPS-07 warning, not a blocker. */
const CI_LOOSE = CI_GOOD.replace('      - run: npm test\n', '      - uses: someorg/act@0123456789abcdef0123456789abcdef01234567 # v1.0.0\n      - run: npm test\n')
const CI_WAIVED = CI_GOOD.replace('      - run: npm test\n', '      - run: npm test # cswarm-waive: DEVOPS-05 trusted\n')

const MSG = "export const greeting = 'hello'\n"
const MSG_NEW = "export const greeting = 'bye'\n"
const CMP = 'export const over = (a, b) => a > b\n'
const CMP_NEW = 'export const over = (a, b) => a >= b\n'

function vrow(p: Partial<VerifyRow> & { property_id: string }): VerifyRow {
  return { kind: 'block', tier: 'unverified', status: 'never_run', covered_files: [], files_sha256: '-', model_export: 'verify/models/vault.model.mjs#vaultModel', red_proven: false, mutants: '-', updated_commit: '-', ...p }
}

/** A worktree: `files` committed, then `edits` left uncommitted (null: deleted). */
function worktreeOf(files: Record<string, string>, edits: Record<string, string | null> = {}): { root: string; base: string } {
  const repo = tempRepo()
  for (const [path, text] of Object.entries(files)) repo.write(path, text)
  const base = repo.commit('base')
  for (const [path, text] of Object.entries(edits)) {
    if (text === null) rmSync(join(repo.root, path))
    else repo.write(path, text)
  }
  return { root: repo.root, base }
}

type Scenario = {
  editTargets: string[]
  verifyCmd: string
  mode?: TaskMode
  oneWay?: boolean
  perFile?: Record<string, OneWayMutants>
  waivers?: { gate: string; reason: string }[]
  /** This task's PR-*; `siblings`: the PR-* other board tasks list. */
  produces?: string[]
  siblings?: string[]
  contract?: OneWayContractProof[]
  specLiterals?: string[]
  plan?: SeamPlanTask[]
  deferrals?: SeamDeferral[]
  wave?: number
  revertTimeoutMs?: number
  /** Gate side only: these findings in place of agent-lint (the engine has no lint seam). */
  lintFindings?: OneWayLint[]
}

function ledgerOf(scenario: Scenario): ProofLedger {
  const ledger = emptyProofLedger('m', 'a')
  for (const row of scenario.deferrals ?? []) recordSeamDeferral(ledger, row)
  for (const waiver of scenario.waivers ?? []) ledger.waivers.push({ scope_id: TASK.task_id, ...waiver } as never)
  return ledger
}
const boardOf = (scenario: Scenario) => ({
  tasks: { [TASK.task_id]: { produces_proofs: scenario.produces ?? [] }, T8: { produces_proofs: scenario.siblings ?? [] } },
  outcome_anchor: { proof_contract: scenario.contract ?? [] },
})
const cardOf = (scenario: Scenario) => (scenario.oneWay === false ? { door_type: 'two_way', verbatim_literals: [] } : { door_type: 'one_way', verbatim_literals: scenario.specLiterals ?? [] })

/** What a side leaves behind: its verdict, its writes and the worktree's bytes and status. */
type Side = { reason: string | undefined; planFault: boolean; decisions: string[]; deferrals: SeamDeferral[]; progress: string[]; logs: string[]; tree: Record<string, string | null>; status: string }

function treeOf(root: string, paths: readonly string[]): Record<string, string | null> {
  return Object.fromEntries(paths.map(path => [path, existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null]))
}
const statusOf = (root: string): string => git(root, ['status', '--porcelain', '-uall']).stdout.toString('utf8')
const logsOf = (logRoot: string): string[] => {
  const dir = join(logRoot, '.swarm', 'logs')
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

type BareEngine = Record<string, unknown> & { decisions: string[]; progress: string[]; proofLedger: ProofLedger }
function bareEngine(logRoot: string, scenario: Scenario, ledger: ProofLedger): BareEngine {
  boards.add(logRoot)
  const engine = Object.create(SwarmEngine.prototype) as BareEngine
  const decisions: string[] = []
  const progress: string[] = []
  Object.assign(engine, {
    repoRoot: logRoot,
    proofLedger: ledger,
    decisions,
    progress,
    now: () => new Date(0),
    controller: new AbortController(),
    gitOptions: {},
    revertTimeoutMs: scenario.revertTimeoutMs,
    inheritedFailures: new Map(),
    seamPlan: () => scenario.plan ?? [],
    saveLedger: () => undefined,
    setTask: async (_id: string, fields: { current_action?: string }, note: string) => void progress.push(`${fields.current_action ?? ''} | ${note}`),
    transact: async (mutate: (draft: { decisions: { decision: string }[] }) => void) => {
      const draft = { decisions: [] as { decision: string }[] }
      mutate(draft)
      decisions.push(...draft.decisions.map(item => item.decision))
    },
  })
  return engine
}
type EngineFn = (this: BareEngine, ...args: unknown[]) => Promise<unknown>
const engineMethod = (name: string): EngineFn => (SwarmEngine.prototype as unknown as Record<string, EngineFn>)[name] as EngineFn

async function engineSide(root: string, base: string, scenario: Scenario): Promise<Side> {
  const logRoot = tempDir()
  const engine = bareEngine(logRoot, scenario, ledgerOf(scenario))
  const packet = { task_id: TASK.task_id, title: 't', edit_targets: scenario.editTargets, verify_cmd: scenario.verifyCmd, produces_proofs: scenario.produces ?? [], spec_card: cardOf(scenario) }
  const gateFacts = { red: false, killed: 0, tested: 0, sites: 0, timedOut: 0, perFile: scenario.perFile ?? {} }
  const out = (await engineMethod('oneWayWaiverGate').call(engine, scenario.wave ?? 1, TASK.task_id, packet, root, base, undefined, gateFacts, boardOf(scenario), scenario.mode ?? 'feature')) as { stop: { reason: string; planFault: boolean } } | undefined
  return {
    reason: out?.stop.reason,
    planFault: out?.stop.planFault === true,
    decisions: engine.decisions,
    deferrals: engine.proofLedger.seam_deferrals ?? [],
    progress: engine.progress.filter(line => !line.startsWith(' | ')),
    logs: logsOf(logRoot),
    tree: treeOf(root, scenario.editTargets),
    status: statusOf(root),
  }
}

/** The gate side: the production runners on the copy, its callbacks writing what the engine writes. */
async function gateSide(root: string, base: string, scenario: Scenario): Promise<{ side: Side; result: PipelineResult }> {
  const logRoot = tempDir()
  const ledger = ledgerOf(scenario)
  const side: Side = { reason: undefined, planFault: false, decisions: [], deferrals: [], progress: [], logs: [], tree: {}, status: '' }
  const board = boardOf(scenario)
  const facts: OneWayFacts = {
    oneWayDoor: scenario.oneWay !== false,
    worktree: root,
    base,
    wave: scenario.wave ?? 1,
    editTargets: scenario.editTargets,
    verifyCmd: scenario.verifyCmd,
    mode: scenario.mode ?? 'feature',
    perFile: scenario.perFile ?? {},
    waivers: ledger.waivers.filter(waiver => waiver.scope_id === TASK.task_id),
    proofs: oneWayOwnProofs({ taskId: TASK.task_id, producesProofs: scenario.produces ?? [], tasks: board.tasks, contract: board.outcome_anchor.proof_contract }),
    plan: scenario.plan ?? [],
    deferrals: () => ledger.seam_deferrals ?? [],
    ...(scenario.revertTimeoutMs === undefined ? {} : { revertTimeoutMs: scenario.revertTimeoutMs }),
    runners: {
      run: async (cmd, log, timeoutMs) => runDeterministicCommand({ cmd, cwd: root, ...(timeoutMs === undefined ? {} : { timeoutMs }), logPath: join(logRoot, '.swarm', 'logs', `${log}.log`), ...toolchainEnv(root, logRoot) }),
      checkout: async paths => {
        for (const path of paths) git(root, ['checkout', '--', path])
      },
      lint: scenario.lintFindings !== undefined ? () => scenario.lintFindings ?? [] : agentLintRunner({ repoRoot: logRoot, worktree: root, specLiterals: scenario.specLiterals ?? [], allowLargeFile: false }),
    },
    onProgress: (action, note) => void side.progress.push(`${action} | ${note}`),
    onSeamDeferrals: (rows, decisions) => {
      for (const row of rows) recordSeamDeferral(ledger, row)
      side.decisions.push(...decisions)
    },
    onDecision: decision => void side.decisions.push(decision),
    onRefused: async refusal => {
      await Promise.resolve()
      side.planFault = refusal.planFault
    },
  }
  const result = await runGates([oneWayGate()], { task: TASK, facts, journal: { record: () => undefined }, keyPrefix: 'task:T7:attempt:1' })
  side.reason = result.ok ? undefined : `${result.digest.code}: ${TASK.task_id}: ${result.digest.detail}`
  side.deferrals = ledger.seam_deferrals ?? []
  side.logs = logsOf(logRoot)
  side.tree = treeOf(root, scenario.editTargets)
  side.status = statusOf(root)
  return { side, result }
}

/** Both sides on byte-identical copies of one worktree: they must agree on everything. */
async function parity(wt: { root: string; base: string }, scenario: Scenario): Promise<{ result: PipelineResult; engine: Side }> {
  const copy = join(tempDir(), 'wt')
  cpSync(wt.root, copy, { recursive: true })
  const engine = await engineSide(wt.root, wt.base, scenario)
  const { side: gate, result } = await gateSide(copy, wt.base, scenario)
  expect(gate).toEqual(engine)
  return { result, engine }
}

/** The failing gate's code, class and files, or the outcome of every gate that ran ([] when none applied). */
const verdictOf = (result: PipelineResult): unknown => (result.ok ? result.ran.map(run => run.outcome) : { code: result.digest.code, class: result.digest.class, files: result.digest.files })
const PASSED = [{ gate: ONE_WAY_GATE_ID, outcome: 'pass' }]
/** The ONE_WAY_DOOR decision's notes, split. */
const notesOf = (decisions: readonly string[]): string[] => (decisions.find(line => line.startsWith('ONE_WAY_DOOR T7: proven')) ?? '').split('; ').slice(1)

// ---------------------------------------------------------------------------------------------

describe('the one-way door gate decides what the engine decides', () => {
  it('does not apply to a two-way task; the engine records nothing for one', async () => {
    const wt = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
    const { result, engine } = await parity(wt, { editTargets: ['src/msg.mjs'], verifyCmd: 'true', oneWay: false })
    expect(verdictOf(result)).toEqual([])
    expect(engine).toMatchObject({ reason: undefined, decisions: [] })
  })

  it('a docs-only change needs no proof and runs no check', async () => {
    const wt = worktreeOf({ 'docs/guide.md': '# a\n' }, { 'docs/guide.md': '# b\n' })
    const { result, engine } = await parity(wt, { editTargets: ['docs/guide.md'], verifyCmd: 'false' })
    expect(result.ok && result.ran).toEqual(PASSED)
    expect(engine.decisions.map(line => line.split(' ').slice(0, 3))).toEqual([['ONE_WAY_DOOR', 'T7:', 'proven;']])
    expect(engine.logs).toEqual([])
  })

  it('ONE_WAY_DOOR_WAIVER_REFUSED: a counted waiver is a plan fault; a replaced gate\'s waiver is not counted', async () => {
    const wt = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
    const scenario: Scenario = { editTargets: ['src/msg.mjs'], verifyCmd: 'grep -q bye src/msg.mjs', waivers: [{ gate: 'coverage', reason: 'slow suite' }] }
    const { result, engine } = await parity(wt, scenario)
    expect(verdictOf(result)).toEqual({ code: 'ONE_WAY_DOOR_WAIVER_REFUSED', class: ErrorClass.TASK_FAULT, files: ['src/msg.mjs'] })
    expect(engine.planFault).toBe(true)
    const again = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
    expect((await parity(again, { ...scenario, waivers: [{ gate: 'micro_mutation', reason: 'no mutant' }] })).result.ok).toBe(true)
  })

  it('a cswarm-waive line in a touched workflow is refused and repairable; audit warnings are ONE_WAY_DOOR_UNPROVEN', async () => {
    const waived = worktreeOf({ [CI]: CI_GOOD }, { [CI]: CI_WAIVED })
    const refused = await parity(waived, { editTargets: [CI], verifyCmd: 'true' })
    expect(verdictOf(refused.result)).toEqual({ code: 'ONE_WAY_DOOR_WAIVER_REFUSED', class: ErrorClass.TASK_FAULT, files: [CI] })
    expect(refused.engine.planFault).toBe(false)
    const loose = worktreeOf({ [CI]: CI_GOOD }, { [CI]: CI_LOOSE })
    expect(verdictOf((await parity(loose, { editTargets: [CI], verifyCmd: 'true' })).result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN' })
  })

  it('a cswarm-waive line the base already held is still refused, as predating the task', async () => {
    const wt = worktreeOf({ [CI]: CI_WAIVED }, { [CI]: CI_WAIVED.replace('timeout-minutes: 10', 'timeout-minutes: 15') })
    const { result } = await parity(wt, { editTargets: [CI], verifyCmd: 'true' })
    expect(verdictOf(result)).toEqual({ code: 'ONE_WAY_DOOR_WAIVER_REFUSED', class: ErrorClass.TASK_FAULT, files: [CI] })
  })

  it('a JS file with no mutable changed line rests on its revert mutant, which verify_cmd detects; the worker\'s bytes come back', async () => {
    const wt = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
    const { result, engine } = await parity(wt, { editTargets: ['src/msg.mjs'], verifyCmd: 'grep -q bye src/msg.mjs' })
    expect(result.ok).toBe(true)
    expect(engine.logs).toEqual(['T7-oneway-revert-1.log'])
    expect(engine.tree).toEqual({ 'src/msg.mjs': MSG_NEW })
    expect(engine.progress.map(line => line.split(' | ')[1])).toEqual(['T7: one-way revert'])
  })

  it('a revert check past the revert timeout is no kill: the revert survives', async () => {
    const wt = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
    const { result } = await parity(wt, { editTargets: ['src/msg.mjs'], verifyCmd: 'sleep 3', revertTimeoutMs: 200 })
    expect(verdictOf(result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN' })
  })

  it('a surviving revert is ONE_WAY_DOOR_UNPROVEN in feature mode and a labelled note in refactor mode', async () => {
    const scenario: Scenario = { editTargets: ['src/msg.mjs'], verifyCmd: 'true' }
    const feature = await parity(worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW }), scenario)
    expect(verdictOf(feature.result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', files: ['src/msg.mjs'] })
    expect(feature.engine.planFault).toBe(false)
    const refactor = await parity(worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW }), { ...scenario, mode: 'refactor' })
    expect(refactor.result.ok).toBe(true)
    expect(notesOf(refactor.engine.decisions).map(note => note.split(': ')[1])).toEqual(['src/msg.mjs'])
  })

  it('a revert check that exits 124 (timed out) or 127 (crashed) is no kill: the revert survives', async () => {
    for (const verifyCmd of ['exit 124', 'exit 127']) {
      const { result } = await parity(worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW }), { editTargets: ['src/msg.mjs'], verifyCmd })
      expect(verdictOf(result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN' })
    }
  })

  it('a JS file with a mutable site is proven by its own killed mutants, unproven with none tested under a non-runner verify', async () => {
    const killed = await parity(worktreeOf({ 'src/cmp.mjs': CMP }, { 'src/cmp.mjs': CMP_NEW }), { editTargets: ['src/cmp.mjs'], verifyCmd: 'true', perFile: { 'src/cmp.mjs': { killed: 1, tested: 1, timedOut: 0 } } })
    expect(killed.result.ok).toBe(true)
    expect(killed.engine.logs).toEqual([])
    const untested = await parity(worktreeOf({ 'src/cmp.mjs': CMP }, { 'src/cmp.mjs': CMP_NEW }), { editTargets: ['src/cmp.mjs'], verifyCmd: 'true' })
    expect(verdictOf(untested.result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', files: ['src/cmp.mjs'] })
  })

  it('an unsampled JS file rests on its revert when the test-runner verify made a real kill elsewhere', async () => {
    const files = { 'src/cmp.mjs': CMP, 'src/msg.mjs': MSG, 'test.sh': 'grep -q ">=" src/cmp.mjs\n' }
    const wt = worktreeOf(files, { 'src/cmp.mjs': CMP_NEW, 'src/msg.mjs': MSG_NEW })
    const scenario: Scenario = { editTargets: ['src/cmp.mjs', 'src/msg.mjs'], verifyCmd: 'sh test.sh', perFile: { 'src/msg.mjs': { killed: 1, tested: 1, timedOut: 0 } } }
    const { result, engine } = await parity(wt, scenario)
    expect(result.ok).toBe(true)
    expect(engine.logs).toEqual(['T7-oneway-revert-1.log'])
  })

  it('a task-owned PR-* runs fenced: untracked output is removed and noted; a shared PR-* is left to the wave gate', async () => {
    const contract = [
      { id: 'PR-1', type: 'command', cmd: 'mkdir -p out && echo built > out/app.txt' },
      { id: 'PR-2', type: 'command', cmd: 'exit 9' },
    ]
    const wt = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
    const { result, engine } = await parity(wt, { editTargets: ['src/msg.mjs'], verifyCmd: 'grep -q bye src/msg.mjs', produces: ['PR-1', 'PR-2'], siblings: ['PR-2'], contract })
    expect(result.ok).toBe(true)
    expect(engine.logs).toEqual(['T7-oneway-PR-1.log', 'T7-oneway-revert-1.log'])
    expect(engine.status).toBe(' M src/msg.mjs\n')
    expect(notesOf(engine.decisions).map(note => note.split(' ')[0])).toEqual(['PR-1'])
  })

  it('a revert verify_cmd misses runs the task-owned PR-* next, which can catch it', async () => {
    const wt = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
    const contract = [{ id: 'PR-1', type: 'command', cmd: 'grep -q bye src/msg.mjs' }]
    const { result, engine } = await parity(wt, { editTargets: ['src/msg.mjs'], verifyCmd: 'true', produces: ['PR-1'], contract })
    expect(result.ok).toBe(true)
    expect(engine.logs).toEqual(['T7-oneway-PR-1.log', 'T7-oneway-revert-1.log', 'T7-oneway-revert-2.log'])
  })

  it('a task-owned PR-* whose command is verify_cmd runs once as a proof, not again on the revert', async () => {
    const wt = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
    const { result, engine } = await parity(wt, { editTargets: ['src/msg.mjs'], verifyCmd: 'true', produces: ['PR-1'], contract: [{ id: 'PR-1', type: 'command', cmd: ' true ' }] })
    expect(verdictOf(result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN' })
    expect(engine.logs).toEqual(['T7-oneway-PR-1.log', 'T7-oneway-revert-1.log'])
  })

  it('a PR-* that writes an edit target or a tracked file is a plan fault, its bytes restored; a failing one is repairable', async () => {
    const writes = [
      { id: 'PR-1', type: 'command', cmd: 'echo gone > src/msg.mjs' },
      { id: 'PR-1', type: 'command', cmd: 'echo gone > README.md' },
    ]
    for (const proof of writes) {
      const wt = worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW })
      const { result, engine } = await parity(wt, { editTargets: ['src/msg.mjs'], verifyCmd: 'grep -q bye src/msg.mjs', produces: ['PR-1'], contract: [proof] })
      expect(verdictOf(result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN' })
      expect([engine.planFault, engine.status, engine.tree]).toEqual([true, ' M src/msg.mjs\n', { 'src/msg.mjs': MSG_NEW }])
    }
    const failing = await parity(worktreeOf({ 'src/msg.mjs': MSG }, { 'src/msg.mjs': MSG_NEW }), { editTargets: ['src/msg.mjs'], verifyCmd: 'true', produces: ['PR-1'], contract: [{ id: 'PR-1', type: 'command', cmd: 'exit 3' }] })
    expect(verdictOf(failing.result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN' })
    expect(failing.engine.planFault).toBe(false)
  })

  it('a non-JS change rests on agent-lint (a missing spec literal refuses it) and an advisory revert note', async () => {
    const wt = worktreeOf({ 'deploy/app.yml': 'replicas: 1\n' }, { 'deploy/app.yml': 'replicas: 2\n' })
    const advisory = await parity(wt, { editTargets: ['deploy/app.yml', 'test/app.test.mjs'], verifyCmd: 'true' })
    expect(advisory.result.ok).toBe(true)
    expect(notesOf(advisory.engine.decisions).map(note => note.split(/:? /)[0])).toEqual(['advisory', 'test/app.test.mjs'])
    const lint = await parity(worktreeOf({ 'deploy/app.yml': 'replicas: 1\n' }, { 'deploy/app.yml': 'replicas: 2\n' }), { editTargets: ['deploy/app.yml'], verifyCmd: 'true', specLiterals: ['maxSurge'] })
    expect(verdictOf(lint.result)).toEqual({ code: 'ONE_WAY_DOOR_UNPROVEN', class: ErrorClass.TASK_FAULT, files: ['deploy/app.yml'] })
    expect(lint.engine.logs).toEqual([])
  })

  // agent-lint reports only on files whose bytes changed, so the engine cannot reach this: gate side only.
  it('an injected lint finding counts on a changed file, not on a file the task left alone', async () => {
    const run = async (file: string): Promise<PipelineResult> => {
      const wt = worktreeOf({ 'deploy/app.yml': 'replicas: 1\n' }, { 'deploy/app.yml': 'replicas: 2\n' })
      return (await gateSide(wt.root, wt.base, { editTargets: ['deploy/app.yml', 'test/app.test.mjs'], verifyCmd: 'true', lintFindings: [{ code: 'LINT_RULE_X', file }] })).result
    }
    expect((await run('deploy/other.yml')).ok).toBe(true)
    expect(verdictOf(await run('deploy/app.yml'))).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN' })
  })

  it('a deleted file is neutral; a deletion beside a JS change still proves the JS file', async () => {
    const wt = worktreeOf({ 'src/old.mjs': CMP, 'src/msg.mjs': MSG }, { 'src/old.mjs': null, 'src/msg.mjs': MSG_NEW })
    const { result, engine } = await parity(wt, { editTargets: ['src/old.mjs', 'src/msg.mjs'], verifyCmd: 'grep -q bye src/msg.mjs' })
    expect(result.ok).toBe(true)
    expect(engine.tree).toEqual({ 'src/old.mjs': null, 'src/msg.mjs': MSG_NEW })
  })

  // FIX-LIVE-4b: a block row over the seam consumer's files is deferred to it, and the door with it.
  const seamRow = vrow({ property_id: 'cmp-model', covered_files: ['src/cmp.mjs', 'src/consumer.mjs'] })
  const seamPlan: SeamPlanTask[] = [
    { task_id: 'T7', wave: 1, edit_targets: ['src/cmp.mjs'] },
    { task_id: 'T9', wave: 2, edit_targets: ['src/consumer.mjs'], spec_card: { seam_contract: { upstream_files: ['src/cmp.mjs'] } } } as SeamPlanTask,
  ]
  const seamFiles = { 'src/cmp.mjs': CMP, 'src/consumer.mjs': MSG, [VERIFY_LEDGER_PATH]: serializeVerifyLedger([seamRow]) }

  it('a door only a seam-deferred row can prove waits with it (DEFERRED one-way:<file>, SEAM_DEFERRED)', async () => {
    const wt = worktreeOf(seamFiles, { 'src/cmp.mjs': CMP_NEW })
    const { result, engine } = await parity(wt, { editTargets: ['src/cmp.mjs'], verifyCmd: 'true', plan: seamPlan })
    expect(result.ok).toBe(true)
    expect(engine.deferrals.map(row => [row.scope_id, row.check, row.status, row.deferred_to])).toEqual([['T7', 'one-way:src/cmp.mjs', 'DEFERRED', 'T9']])
    expect(engine.decisions.map(line => line.split(' ')[0])).toEqual(['SEAM_DEFERRED', 'ONE_WAY_DOOR'])
  })

  it('a deferred door the same task proves on a later pass is recorded PASS', async () => {
    const wt = worktreeOf(seamFiles, { 'src/cmp.mjs': CMP_NEW })
    const deferrals: SeamDeferral[] = [{ wave: 1, scope_id: 'T7', check: 'one-way:src/cmp.mjs', status: 'DEFERRED', deferred_to: 'T9', detail: 'one-way door' }]
    const { result, engine } = await parity(wt, { editTargets: ['src/cmp.mjs'], verifyCmd: 'true', plan: seamPlan, deferrals, perFile: { 'src/cmp.mjs': { killed: 1, tested: 1, timedOut: 0 } } })
    expect(result.ok).toBe(true)
    expect(engine.deferrals.map(row => [row.check, row.status])).toEqual([['one-way:src/cmp.mjs', 'PASS']])
  })

  it('a passing seam-deferred row still proves nothing here: the door waits with it', async () => {
    const passing = vrow({ ...seamRow, status: 'pass', tier: 'exhaustive', red_proven: true })
    const wt = worktreeOf({ ...seamFiles, [VERIFY_LEDGER_PATH]: serializeVerifyLedger([passing]) }, { 'src/cmp.mjs': CMP_NEW })
    const { result, engine } = await parity(wt, { editTargets: ['src/cmp.mjs'], verifyCmd: 'true', plan: seamPlan })
    expect(result.ok).toBe(true)
    expect(engine.deferrals.map(row => [row.check, row.status])).toEqual([['one-way:src/cmp.mjs', 'DEFERRED']])
  })

  it('a door also pinned by a row that is not deferred does not wait: it is judged here', async () => {
    const local = vrow({ property_id: 'local-cmp', covered_files: ['src/cmp.mjs'] })
    const wt = worktreeOf({ ...seamFiles, [VERIFY_LEDGER_PATH]: serializeVerifyLedger([seamRow, local]) }, { 'src/cmp.mjs': CMP_NEW })
    const { result, engine } = await parity(wt, { editTargets: ['src/cmp.mjs'], verifyCmd: 'true', plan: seamPlan })
    expect(verdictOf(result)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', files: ['src/cmp.mjs'] })
    expect(engine.deferrals).toEqual([])
  })
})

describe('the door half of the verify-models gate resolves what the engine resolves', () => {
  const door: SeamDeferral = { wave: 1, scope_id: 'T3', check: 'one-way:src/vault.mjs', status: 'DEFERRED', deferred_to: 'T7', detail: 'one-way door' }
  const pinning = (p: Partial<VerifyRow>): VerifyRow => vrow({ property_id: 'vault', covered_files: ['src/vault.mjs'], red_proven: p.tier === 'exhaustive' || p.tier === 'bounded', ...p })

  /** Both resolvers on one worktree, each with its own copy of the ledger. */
  async function resolveParity(rows: VerifyRow[], deferrals: SeamDeferral[], violated: string | undefined, ran: string[], own: Map<string, { to: string }> = new Map()) {
    const wt = worktreeOf({ 'src/vault.mjs': CMP, [VERIFY_LEDGER_PATH]: serializeVerifyLedger(rows) })
    const scenario: Scenario = { editTargets: [], verifyCmd: 'true', deferrals, wave: 2 }
    const engine = bareEngine(tempDir(), scenario, ledgerOf(scenario))
    const engineFailed = await engineMethod('resolveDoorDeferrals').call(engine, 2, TASK.task_id, wt.root, violated, new Set(ran), own)
    const ledger = ledgerOf(scenario)
    const decisions: string[] = []
    const resolve = oneWayDoorResolver({
      wave: 2,
      taskId: TASK.task_id,
      worktree: wt.root,
      deferrals: () => ledger.seam_deferrals ?? [],
      onSeamDeferrals: (records, notes) => {
        for (const row of records) recordSeamDeferral(ledger, row)
        decisions.push(...notes)
      },
    })
    const gateFailed = await resolve(violated, new Set(ran), own)
    expect({ failed: gateFailed, deferrals: ledger.seam_deferrals, decisions }).toEqual({ failed: engineFailed, deferrals: engine.proofLedger.seam_deferrals, decisions: engine.decisions })
    return { failed: gateFailed, deferrals: (ledger.seam_deferrals ?? []).filter(row => row.scope_id === TASK.task_id) }
  }

  it('no row pinning the door file fails it, from the task that deferred it', async () => {
    const { failed, deferrals } = await resolveParity([], [door], undefined, [])
    expect(failed).toEqual({ file: 'src/vault.mjs', from: 'T3', rows: [] })
    expect(deferrals.map(row => row.status)).toEqual(['FAIL'])
  })

  it('a passing exhaustive row that ran here proves it; one that did not run, or a violated model, does not', async () => {
    const proven = pinning({ status: 'pass', tier: 'exhaustive' })
    expect((await resolveParity([proven], [door], undefined, ['vault'])).failed).toBeUndefined()
    expect((await resolveParity([proven], [door], undefined, [])).failed).toEqual({ file: 'src/vault.mjs', from: 'T3', rows: [proven] })
    expect((await resolveParity([proven], [door], 'vault', ['vault'])).deferrals.map(row => row.status)).toEqual(['FAIL'])
  })

  it('a bounded row proves it only with every model mutant killed', async () => {
    expect((await resolveParity([pinning({ status: 'pass', tier: 'bounded', mutants: '3/3/4' })], [door], undefined, ['vault'])).failed).toBeUndefined()
    expect((await resolveParity([pinning({ status: 'pass', tier: 'bounded', mutants: '2/3/4' })], [door], undefined, ['vault'])).failed).toMatchObject({ file: 'src/vault.mjs' })
  })

  it('a door whose every pinning row this task defers again goes with them (DEFERRED to the consumer)', async () => {
    const { failed, deferrals } = await resolveParity([pinning({})], [door], undefined, [], new Map([['vault', { to: 'T9' }]]))
    expect(failed).toBeUndefined()
    expect(deferrals.map(row => [row.status, row.deferred_to])).toEqual([['DEFERRED', 'T9']])
  })

  it('no door deferred to this task: nothing resolved, nothing recorded', async () => {
    const elsewhere = { ...door, deferred_to: 'T8' }
    expect(await resolveParity([], [elsewhere], undefined, [])).toEqual({ failed: undefined, deferrals: [] })
  })
})
