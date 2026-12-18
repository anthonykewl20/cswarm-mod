// #260 (E4.7): the engine runs its cheap gates (final edit, vacuous verify, slice lint, stub, task
// and wave tamper) through the gate modules in supervisor/gates/. Each module is wrapped so the spec
// sees every gate run the engine starts; each mission then ends on the Stop, lesson, gate repair or
// ledger row the engine always produced. No model and no network.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import type { Gate, GateTask } from '../supervisor/gates/gate'
import { readLessons } from '../supervisor/lessons-store'
import { proofLedgerPath } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, expectNames, forbidNetwork } from './helpers'

/** `<gate id>@<task id>:<outcome>` for every gate run, in order. */
const { runs, watched } = vi.hoisted(() => {
  const runs: string[] = []
  const watched = <F,>(gate: Gate<GateTask, F>): Gate<GateTask, F> => ({
    ...gate,
    run: async ctx => {
      const result = await gate.run(ctx)
      runs.push(`${gate.id}@${ctx.task.task_id}:${result.outcome}`)
      return result
    },
  })
  return { runs, watched }
})

vi.mock('../supervisor/gates/final-edit', async original => {
  const actual = await original<typeof import('../supervisor/gates/final-edit')>()
  return { ...actual, finalEditGate: () => watched(actual.finalEditGate()) }
})
vi.mock('../supervisor/gates/vacuous', async original => {
  const actual = await original<typeof import('../supervisor/gates/vacuous')>()
  return { ...actual, vacuousGate: () => watched(actual.vacuousGate()) }
})
vi.mock('../supervisor/gates/lint', async original => {
  const actual = await original<typeof import('../supervisor/gates/lint')>()
  return { ...actual, lintGate: () => watched(actual.lintGate()) }
})
vi.mock('../supervisor/gates/stub', async original => {
  const actual = await original<typeof import('../supervisor/gates/stub')>()
  return { ...actual, stubGate: () => watched(actual.stubGate()) }
})
vi.mock('../supervisor/gates/tamper', async original => {
  const actual = await original<typeof import('../supervisor/gates/tamper')>()
  return { ...actual, tamperGate: () => watched(actual.tamperGate()) }
})

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())
beforeEach(() => {
  runs.length = 0
})

const codeOf = (reason: string | undefined): string | undefined => reason?.split(':')[0]
const lessonCodes = (root: string): string[] => readLessons(root).lessons.map(lesson => lesson.trigger_code)
const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
const plan =
  (extra: Record<string, unknown> = {}) =>
  (req: AgentTransportRequest) =>
    planVia(req, [{ ...cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'], ...extra }), ...extra } as never])

/** A worker that writes `files` and reports DONE. */
const writes =
  (files: Record<string, string>) =>
  (req: AgentTransportRequest): Partial_ => {
    for (const [path, text] of Object.entries(files)) writeText(join(req.cwd, path), text)
    return doneWorker({ ...req, task: { ...(req.task as TaskPacket), edit_targets: [] } })
  }

describe('the engine stops through the cheap gate modules', () => {
  it('final-edit: a failing verify after an unverified edit is UNVERIFIED_FINAL_EDIT; a verified one is VERIFY_FAILED, and the module never runs', { timeout: SLOW }, async () => {
    const stale = { last_mutation_seq: 3, last_passing_verify_seq: 2 }
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const worker = (req: AgentTransportRequest): Partial_ => ({ ...doneWorker({ ...req, task: { ...(req.task as TaskPacket), edit_targets: [] } }), editVerify: stale })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan(), worker }))
    expect(codeOf(run.result.reason)).toBe('UNVERIFIED_FINAL_EDIT')
    expect(runs.filter(item => item.startsWith('final-edit@'))[0]).toBe('final-edit@T1:fail')
    expect(lessonCodes(repo.root)).toContain('UNVERIFIED_FINAL_EDIT')

    runs.length = 0
    const repo2 = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const verified = (req: AgentTransportRequest): Partial_ => ({ ...doneWorker({ ...req, task: { ...(req.task as TaskPacket), edit_targets: [] } }), editVerify: { last_mutation_seq: 3, last_passing_verify_seq: 4 } })
    const failed = await runMission(repo2, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan(), worker: verified }))
    expect(codeOf(failed.result.reason)).toBe('VERIFY_FAILED')
    expect(runs.filter(item => item.startsWith('final-edit@'))).toEqual([])
  })

  it('vacuous: a test verify that ran nothing is VACUOUS_VERIFY_NO_TESTS; a wiring task waives and merges', { timeout: SLOW }, async () => {
    const bin = { 'bin/vitest': "echo 'No test files found, exiting with code 0'\n" }
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', ...bin })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan({ verify_cmd: 'sh bin/vitest run' }) }))
    expect(codeOf(run.result.reason)).toBe('VACUOUS_VERIFY_NO_TESTS')
    expectNames(run.result.reason ?? '', 'T1', '`sh', 'w1-T1-gate-verify.log')
    expect(runs[0]).toBe('vacuous@T1:fail')
    expect(lessonCodes(repo.root)).toContain('VACUOUS_VERIFY_NO_TESTS')

    runs.length = 0
    const repo2 = repoWith({ 'src/a.ts': 'export const a = 0\n', ...bin })
    const wiring = await runMission(repo2, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan({ verify_cmd: 'sh bin/vitest run', task_mode: 'wiring', test_seam: 'sh bin/vitest run' }) }))
    expect(wiring.result.status).toBe('DONE')
    expect(runs).toContain('vacuous@T1:waive')
  })

  it('stub: an added TODO is UNFINISHED_STUB_MARKER after its gate repair, and the lesson names the code', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const worker = writes({ 'src/a.ts': 'export const a = 0\n// TODO: quote embedded commas\nexport const done = 1\n' })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan(), worker }))
    expect(codeOf(run.result.reason)).toBe('UNFINISHED_STUB_MARKER')
    expectNames(run.result.reason ?? '', 'src/a.ts:2', 'TODO:', 'w1-T1-gatefix')
    expect(runs.filter(item => item.startsWith('stub@'))).toEqual(['stub@T1:fail'])
    expect(lessonCodes(repo.root)).toContain('UNFINISHED_STUB_MARKER')

    runs.length = 0
    const repo2 = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const allowed = missionOf(anchorOf(['OC-1'], []), { constraints: ['Placeholders are allowed while the quoting rules are undecided'] })
    expect((await runMission(repo2, allowed, new ScriptedTransport({ orchestrator: plan(), worker }))).result.status).toBe('DONE')
    expect(runs).toContain('stub@T1:waive')
  })

  it('tamper: an added .only( in an owned test file is TEST_TAMPER_FOCUS_OR_SKIP for the task', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const worker = writes({ 'src/a.ts': 'export const a = 0\nexport const done = 1\n', 'test/a.test.mjs': "it.only('a', () => {})\n" })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan({ edit_targets: ['src/a.ts', 'test/a.test.mjs'], verify_cmd: 'grep -q done src/a.ts' }), worker }))
    expect(codeOf(run.result.reason)).toBe('TEST_TAMPER_FOCUS_OR_SKIP')
    expectNames(run.result.reason ?? '', 'test/a.test.mjs:1', '.only(')
    expect(runs.filter(item => item.startsWith('tamper@'))[0]).toBe('tamper@T1:fail')
  })

  it('wave tamper: a clean test file passes the task and the wave check, whose ledger row is PASS', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const worker = (req: AgentTransportRequest): Partial_ => {
      writeText(join(req.cwd, 'test/a.test.mjs'), "it('a', () => {})\n")
      return doneWorker({ ...req, task: { ...(req.task as TaskPacket), edit_targets: ['src/a.ts'] } })
    }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan({ edit_targets: ['src/a.ts', 'test/a.test.mjs'], verify_cmd: 'grep -q done src/a.ts' }), worker }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(runs.filter(item => item.startsWith('tamper@'))).toEqual(['tamper@T1:pass', 'tamper@wave-1:pass'])
    const rows = (ledgerOf(repo.root).integration_checks ?? []).filter(check => check.gate === 'TEST_TAMPER_FOCUS_OR_SKIP')
    expect(rows.map(row => [row.wave, row.cycle, row.status])).toEqual([[1, 1, 'PASS']])
  })
})

describe('the tamper module tells its caller every hit', () => {
  it('onHits names each added focus or skip marker before the Fail (the wave check records them all)', async () => {
    const { tamperGate } = await import('../supervisor/gates/tamper')
    const repo = repoWith({ 'test/a.test.mjs': "it('a', () => {})\n" })
    const base = repo.git('rev-parse', 'HEAD')
    writeText(join(repo.root, 'test/a.test.mjs'), "it('a', () => {})\nit.only('b', () => {})\nit.skip('c', () => {})\n")
    const seen: { file: string; line: number; marker: string }[] = []
    const result = await tamperGate().run({ task: { task_id: 'wave-1' }, facts: { worktree: repo.root, base, editTargets: ['test/a.test.mjs'], onHits: hits => seen.push(...hits) } })
    expect(result).toMatchObject({ outcome: 'fail', code: 'TEST_TAMPER_FOCUS_OR_SKIP' })
    expect(seen.map(hit => [hit.file, hit.line, hit.marker])).toEqual([
      ['test/a.test.mjs', 2, '.only('],
      ['test/a.test.mjs', 3, '.skip('],
    ])
  })
})

describe('the engine lints sliced monoliths through the lint module', () => {
  it('lint: a hunk outside the admitted slice is LINT_EDIT_OUTSIDE_SLICE', { timeout: SLOW }, async () => {
    const BIG = 'src/big.js'
    const TESTS = 'test/big.test.js'
    const VERIFY = 'node --test test/*.test.js'
    const fn = (index: number) => `/** Signal ${index}: a scaled reading, kept stable for the dashboards that chart it. */\nexport function f${index}(x) {\n  return x + ${index}\n}\n`
    const big = Array.from({ length: 900 }, (_, index) => fn(index + 1)).join('\n')
    const at = big.split('\n').findIndex(line => line.startsWith('export function f450(')) + 2 // the `return` line
    const testBase = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { f1 } from '../src/big.js'\n\ntest('f1 adds one', () => assert.equal(f1(1), 2))\n"
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: testBase })
    const outside = big.replace('  return x + 450\n', '  return x * 2\n').replace('  return x + 700\n', '  return x + 701\n')
    const testT1 = `${testBase.replace('import { f1 }', 'import { f1, f450 }')}test('f450 doubles', () => assert.equal(f450(3), 6))\n`
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [BIG, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'f450() exported from src/big.js', edit_slices: { [BIG]: [{ start_line: at - 2, end_line: at + 1, label: 'f450' }] } } as never]),
      worker: writes({ [BIG]: outside, [TESTS]: testT1 }),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(codeOf(run.result.reason)).toBe('LINT_EDIT_OUTSIDE_SLICE')
    expectNames(run.result.reason ?? '', 'T1', `${BIG}:${big.split('\n').indexOf('  return x + 700') + 1}..`)
    expect(runs.filter(item => item.startsWith('lint@'))[0]).toBe('lint@T1:fail')
  })
})
