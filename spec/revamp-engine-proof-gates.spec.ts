// #261 (E4.8): the engine runs its proof gates (base replay, red-on-base, micro-mutation) through the
// gate modules in supervisor/gates/. Each module is wrapped so the spec sees every gate run the engine
// starts; each mission then ends on the Stop, lesson, decision and proof-ledger rows the engine always
// produced (the vacuous_test/wiring_task waiver row included). No model and no network.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SwarmEvent, TaskPacket } from '../shared/schemas'
import type { Gate, GateTask } from '../supervisor/gates/gate'
import { readLessons } from '../supervisor/lessons-store'
import { proofLedgerPath } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, engineFor, missionOf, ofType, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, expectNames, forbidNetwork } from './helpers'

/** `<gate id>@<task id>:<outcome>` for every gate run, in order. */
const { runs, watched, stopAt } = vi.hoisted(() => {
  const runs: string[] = []
  /** When `gate` is set, that gate's run first calls `stop` (the engine's abort) and then runs. */
  const stopAt: { gate?: string; stop?: () => void } = {}
  const watched = <F,>(gate: Gate<GateTask, F>): Gate<GateTask, F> => ({
    ...gate,
    run: async ctx => {
      if (stopAt.gate === gate.id) stopAt.stop?.()
      const result = await gate.run(ctx)
      runs.push(`${gate.id}@${ctx.task.task_id}:${result.outcome}`)
      return result
    },
  })
  return { runs, watched, stopAt }
})

vi.mock('../supervisor/gates/red-on-base', async original => {
  const actual = await original<typeof import('../supervisor/gates/red-on-base')>()
  return { ...actual, redOnBaseGate: () => watched(actual.redOnBaseGate()) }
})
vi.mock('../supervisor/gates/mutants', async original => {
  const actual = await original<typeof import('../supervisor/gates/mutants')>()
  return { ...actual, mutantsGate: () => watched(actual.mutantsGate()) }
})
vi.mock('../supervisor/gates/base-replay', async original => {
  const actual = await original<typeof import('../supervisor/gates/base-replay')>()
  return { ...actual, baseReplayGate: () => watched(actual.baseReplayGate()) }
})

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())
beforeEach(() => {
  runs.length = 0
  delete stopAt.gate
  delete stopAt.stop
})

const codeOf = (reason: string | undefined): string | undefined => reason?.split(':')[0]
const lessonCodes = (root: string): string[] => readLessons(root).lessons.map(lesson => lesson.trigger_code)
const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
/** The first word of each board decision (its kind). */
const decisionKinds = (decisions: readonly { decision: string }[]): string[] => decisions.map(item => item.decision.split(' ')[0] ?? '')
/** The runs of one gate, in order. */
const runsOf = (gate: string): string[] => runs.filter(item => item.startsWith(`${gate}@`))

// A vitest-shaped runner (the proof gates need a test-runner verify): imports every test/*.test.mjs.
const RUNNER = {
  'bin/vitest': 'node test/run.mjs\n',
  'test/run.mjs': [
    "import { readdirSync } from 'node:fs'",
    'let n = 0',
    "for (const file of readdirSync('test').filter(name => name.endsWith('.test.mjs')).sort()) {",
    '  await import(`./${file}`)',
    '  n++',
    '}',
    'console.log(`Tests ${n} passed (${n})`)',
    '',
  ].join('\n'),
}
const VERIFY = 'sh bin/vitest run'
const BUGGY = 'export function canVote(age, citizen) {\n  return true\n}\n'
const FIXED = 'export function canVote(age, citizen) {\n  return age >= 18 && citizen === true\n}\n'
const ONE_SITE = 'export function canVote(age, citizen) {\n  return age >= 18\n}\n'
const WEAK_TEST = "import { canVote } from '../src/vote.mjs'\nif (typeof canVote(20, true) !== 'boolean') throw new Error('not boolean')\n"
const STRONG_TEST = [
  "import { canVote } from '../src/vote.mjs'",
  "const eq = (got, want, what) => { if (got !== want) throw new Error(what) }",
  "eq(canVote(18, true), true, 'adult at 18')",
  "eq(canVote(17, true), false, 'minor')",
  "eq(canVote(30, false), false, 'non-citizen')",
  '',
].join('\n')

const voteRepo = (test = WEAK_TEST) => repoWith({ ...RUNNER, 'src/vote.mjs': BUGGY, 'test/vote.test.mjs': test })
const votePlan =
  (mode: 'feature' | 'bugfix' | 'wiring', editTargets: string[] = ['src/vote.mjs']) =>
  (req: AgentTransportRequest) =>
    planVia(req, [{ ...cand('T1', { edit_targets: editTargets, verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: mode, test_seam: 'canVote() exported from src/vote.mjs' } as never])

/** A worker that writes the given files and reports DONE. */
const writes =
  (files: Record<string, string>) =>
  (req: AgentTransportRequest): Partial_ => {
    for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
    const task = req.task as TaskPacket
    return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
  }

describe('the engine runs its proof gates through the gate modules', () => {
  it('a proven bugfix: base replay, red-on-base and the mutants each pass in that order, with their decisions and no waiver', { timeout: SLOW }, async () => {
    const repo = voteRepo()
    const transport = new ScriptedTransport({ orchestrator: votePlan('bugfix', ['src/vote.mjs', 'test/vote.test.mjs']), worker: writes({ 'src/vote.mjs': FIXED, 'test/vote.test.mjs': STRONG_TEST }) })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(runs).toEqual(['base-replay@T1:pass', 'red-on-base@T1:pass', 'mutants@T1:pass'])
    const kinds = decisionKinds(run.board.decisions)
    expect(kinds.filter(kind => ['BASE_REGRESSION_REPLAY', 'RED_ON_BASE', 'MICRO_MUTATION'].includes(kind))).toEqual(['BASE_REGRESSION_REPLAY', 'RED_ON_BASE', 'MICRO_MUTATION'])
    const ledger = ledgerOf(repo.root)
    expect(ledger.waivers).toEqual([])
    expect(ledger.mutation_summary).toEqual({ tasks_checked: 1, mutants_tested: 3, mutants_killed: 3, red_on_base_verified: 1, total_mutable_sites: 3 })
  })

  it('red-on-base: a bugfix with no test file is BUGFIX_MISSING_REGRESSION_TEST from the module, with its lesson', { timeout: SLOW }, async () => {
    const repo = voteRepo()
    const transport = new ScriptedTransport({ orchestrator: votePlan('bugfix', ['src/vote.mjs', 'test/vote.test.mjs']), worker: writes({ 'src/vote.mjs': FIXED }) })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(codeOf(run.result.reason)).toBe('BUGFIX_MISSING_REGRESSION_TEST')
    expectNames(run.result.reason ?? '', 'T1', '__tests__/)')
    expect(runsOf('red-on-base')[0]).toBe('red-on-base@T1:fail')
    expect(runsOf('mutants')).toEqual([])
    expect(lessonCodes(repo.root)).toContain('BUGFIX_MISSING_REGRESSION_TEST')
  })

  it('red-on-base: a test green on the base is BUGFIX_TEST_PASSED_ON_BASE, naming the overlaid test and its log', { timeout: SLOW }, async () => {
    const repo = voteRepo()
    const green = "import { canVote } from '../src/vote.mjs'\nif (canVote(40, true) !== true) throw new Error('adult')\n"
    const transport = new ScriptedTransport({ orchestrator: votePlan('bugfix', ['src/vote.mjs', 'test/vote.test.mjs']), worker: writes({ 'src/vote.mjs': FIXED, 'test/vote.test.mjs': green }) })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(codeOf(run.result.reason)).toBe('BUGFIX_TEST_PASSED_ON_BASE')
    // The engine's log reference: relative to the repo, never the absolute path.
    expectNames(run.result.reason ?? '', 'test/vote.test.mjs', '.swarm/logs/w1-T1-redcheck.log)')
    expect(run.result.reason).not.toContain(repo.root)
    expect(runsOf('red-on-base')[0]).toBe('red-on-base@T1:fail')
    expect(lessonCodes(repo.root)).toContain('BUGFIX_TEST_PASSED_ON_BASE')
  })

  it('mutants: a single site is waived insufficient_mutable_operators before it runs, and its survivor still fails SURVIVING_MUTANT', { timeout: SLOW }, async () => {
    const repo = voteRepo()
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: votePlan('feature'), worker: writes({ 'src/vote.mjs': ONE_SITE }) }))
    expect(codeOf(run.result.reason)).toBe('SURVIVING_MUTANT')
    expectNames(run.result.reason ?? '', 'T1', 'src/vote.mjs:2', 'boundary')
    expect(runsOf('mutants')[0]).toBe('mutants@T1:fail')
    expect(ledgerOf(repo.root).waivers).toEqual([{ scope_id: 'T1', gate: 'micro_mutation', reason: 'insufficient_mutable_operators' }])
  })

  it('mutants: a wiring task waives through the module, and the engine keeps the vacuous_test/wiring_task ledger row', { timeout: SLOW }, async () => {
    const repo = voteRepo()
    const wired = `${BUGGY}export { canVote as isEligible }\nexport const VOTE_MODULE = 'vote'\n`
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: votePlan('wiring'), worker: writes({ 'src/vote.mjs': wired }) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(runsOf('mutants')).toEqual(['mutants@T1:waive'])
    expect(runsOf('red-on-base')).toEqual([])
    expect(ledgerOf(repo.root).waivers).toEqual([
      { scope_id: 'T1', gate: 'vacuous_test', reason: 'wiring_task' },
      { scope_id: 'T1', gate: 'micro_mutation', reason: 'wiring_task' },
      { scope_id: 'T1', gate: 'wiring', reason: 'wiring_task', excused_files: ['src/vote.mjs'] },
    ])
  })

  it('base replay: the base test failing on the new source is BASE_REGRESSION_BROKEN with the engine repair advice', { timeout: SLOW }, async () => {
    const repo = voteRepo("import { canVote } from '../src/vote.mjs'\nif (canVote(40, true) !== true) throw new Error('adult')\n")
    const raised = 'export function canVote(age, citizen) {\n  return age >= 50 && citizen === true\n}\n'
    const retest = "import { canVote } from '../src/vote.mjs'\nif (canVote(50, true) !== true) throw new Error('adult at 50')\nif (canVote(49, true) !== false) throw new Error('under 50')\n"
    const transport = new ScriptedTransport({ orchestrator: votePlan('feature', ['src/vote.mjs', 'test/vote.test.mjs']), worker: writes({ 'src/vote.mjs': raised, 'test/vote.test.mjs': retest }) })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(codeOf(run.result.reason)).toBe('BASE_REGRESSION_BROKEN')
    expectNames(run.result.reason ?? '', 'T1', 'test/vote.test.mjs', 'src/vote.mjs', '.swarm/logs/w1-T1-base-replay.log);', 'allow_breaking_test_edits:')
    expect(run.result.reason).not.toContain(repo.root)
    expect(runsOf('base-replay')[0]).toBe('base-replay@T1:fail')
    expect(runsOf('red-on-base')).toEqual([])
    expect(runsOf('mutants')).toEqual([])
  })
})

describe('a run stopped during a proof gate is the engine ABORTED stop', () => {
  // The gate module sees the stopped run and throws ABORTED; the engine maps it to its ABORTED Stop.
  const cases: { gate: string; mode: 'feature' | 'bugfix'; files: Record<string, string>; targets: string[]; text: string }[] = [
    { gate: 'base-replay', mode: 'feature', files: { 'src/vote.mjs': FIXED, 'test/vote.test.mjs': STRONG_TEST }, targets: ['src/vote.mjs', 'test/vote.test.mjs'], text: 'T1: aborted during base replay' },
    { gate: 'red-on-base', mode: 'bugfix', files: { 'src/vote.mjs': FIXED, 'test/new.test.mjs': STRONG_TEST }, targets: ['src/vote.mjs', 'test/new.test.mjs'], text: 'T1: aborted during a proof gate' },
    { gate: 'mutants', mode: 'feature', files: { 'src/vote.mjs': FIXED }, targets: ['src/vote.mjs'], text: 'T1: aborted during a proof gate' },
  ]
  it.each(cases)('$gate: the task is ABORTED with its status text and the run stops ABORTED, never FAILED', { timeout: SLOW }, async ({ gate, mode, files, targets, text }) => {
    const repo = voteRepo()
    const events: SwarmEvent[] = []
    const transport = new ScriptedTransport({ orchestrator: votePlan(mode, targets), worker: writes(files) })
    const engine = engineFor(repo, transport, events)
    stopAt.gate = gate
    stopAt.stop = () => engine.abort()
    const result = await engine.runMission(missionOf(anchorOf(['OC-1'], [])))
    expect(runsOf(gate)).toEqual([])
    expect(codeOf(result.reason)).toBe('ABORTED')
    expect(result.status).toBe('ABORTED')
    const aborted = ofType(events, 'PROGRESS').filter(event => event.task?.task_id === 'T1' && event.task.status === 'ABORTED')
    expect(aborted.map(event => event.message)).toContain(text)
  })
})
