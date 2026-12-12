// v0.1.16 final fix block 3 (FIX-FINAL-3), after the final judge round 2 (F7-F12). The owner's P0-3
// contract, per file type: JS files need the JS proof (real kills on their own mutants, or their
// revert caught); non-JS files need the four non-JS gates, and their uncaught revert is advisory,
// beside JS as alone. The literal-spray check warns and never blocks. Exit 124 is a timeout.
// Temp git repos and scripted agents: zero live model or API calls.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SpecCard, TaskPacket } from '../shared/schemas'
import { judgeOneWayDoor, revertOutcome } from '../supervisor/one-way-proof'
import type { OneWayFile } from '../supervisor/one-way-proof'
import { planCheck, planCheckWarnings } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { repoImportsOf } from '../supervisor/plan-prep'
import { repoOneWaySignals } from '../supervisor/plan-waves'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const CARD: SpecCard = { why: 'Escrow fees must be exact.', playbook: 'refactor', door_type: 'one_way', verbatim_literals: [], boundary_matrix: [{ case: 'zero', input: 'n=0', expected: '0' }], error_partition: ['otherwise: 500'] }
const PKG = '{ "name": "shop", "private": true, "type": "module", "version": "1.0.0", "scripts": { "test": "node --test" } }\n'
const ESCROW_BASE = 'export function fee(n) {\n  return 0\n}\n'
const ESCROW = 'export function fee(n) {\n  return n > 100 ? 5 : 2\n}\n'
const ESCROW_TEST = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { fee } from '../src/escrow.js'\ntest('fee', () => { assert.equal(fee(100), 2); assert.equal(fee(101), 5) })\n"

type Files = Record<string, string>
const done = (req: AgentTransportRequest, files: Files): Partial_ => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
const oneWay = async (repo: ReturnType<typeof repoWith>, targets: string[], files: Files, verify: string) => {
  const transport = new ScriptedTransport({
    orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: targets, verify_cmd: verify, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'the module', spec_card: CARD } as never]),
    worker: req => done(req, files),
  })
  const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: verify }])), transport)
  return { run, gatefixes: transport.ids().filter(id => id === 'w1-T1-gatefix').length, decisions: run.board.decisions.map(item => item.decision).join('\n') }
}

const proofBase = { waivers: [], models: [], verifyCmd: 'node --test', mode: 'feature', testRunner: true, audit: { warnings: [], waivers: [] }, proofs: async () => ({ runs: [], shared: [] }), lint: () => [] }

// =============================================================================================
// F7 · mixed JS + non-JS: the proof follows each file's type

describe('FIX-FINAL-3 F7 · a mixed JS + non-JS one-way task: JS proof for JS, the four gates for non-JS', () => {
  it('escrow.js + package.json, `node --test`, a test that exercises escrow.js only: DONE with an advisory naming package.json', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/escrow.js': ESCROW_BASE })
    const { run, gatefixes, decisions } = await oneWay(repo, ['src/escrow.js', 'package.json', 'test/escrow.test.js'], { 'src/escrow.js': ESCROW, 'package.json': PKG.replace('1.0.0', '1.1.0'), 'test/escrow.test.js': ESCROW_TEST }, 'node --test')
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(gatefixes).toBe(0)
    expect(decisions).toMatch(/ONE_WAY_DOOR T1: proven; advisory: restoring package\.json to base leaves verify_cmd and the task's PR-\* passing/)
  })

  it('the same with no test target (the existing test kills the JS mutants): DONE, never a dead end', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/escrow.js': ESCROW_BASE, 'test/escrow.test.js': ESCROW_TEST })
    const { run, decisions } = await oneWay(repo, ['src/escrow.js', 'package.json'], { 'src/escrow.js': ESCROW, 'package.json': PKG.replace('1.0.0', '1.1.0') }, 'node --test')
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(decisions).toContain('advisory: restoring package.json to base')
  })

  it('judgeOneWayDoor: the JS file proven by its kills, the uncaught non-JS revert is an advisory note', async () => {
    const js: OneWayFile = { path: 'src/escrow.js', cls: 'js', sites: 3, mutants: { killed: 3, tested: 3, timedOut: 0 } }
    const pkg: OneWayFile = { path: 'package.json', cls: 'non-js', sites: 0, mutants: { killed: 0, tested: 0, timedOut: 0 } }
    const verdict = await judgeOneWayDoor({ ...proofBase, files: [js, pkg], revert: async () => ({ detected: false, by: '' }), tests: ['test/escrow.test.js'] })
    expect(verdict).toEqual({ ok: true, notes: ["advisory: restoring package.json to base leaves verify_cmd and the task's PR-* passing; test/escrow.test.js (an edit target) failing when package.json is restored to base would pin it"] })
    // The non-JS gates still bind beside JS: agent-lint on package.json, a failing PR-*.
    expect(await judgeOneWayDoor({ ...proofBase, files: [js, pkg], revert: async () => ({ detected: false, by: '' }), lint: () => [{ code: 'LINT_X', file: 'package.json' }] })).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
    // The JS proof still binds beside non-JS: a surviving JS mutant fails.
    expect(await judgeOneWayDoor({ ...proofBase, files: [{ ...js, mutants: { killed: 2, tested: 3, timedOut: 0 } }, pkg], revert: async () => ({ detected: false, by: '' }) })).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
  })
})

// =============================================================================================
// F8 + F12 · the spray check warns, never blocks; the threshold is exactly 3

const CARD2: SpecCard = { ...CARD, door_type: 'two_way' }
const task = (id: string, literals: string[]): PlanCheckTask => ({ task_id: id, contract: `Wire ${id}`, edit_targets: [`src/${id}.js`], read_only_refs: [], depends_on: [], spec_card: { ...CARD2, verbatim_literals: literals } })
const TORTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'phase16-audit-torture.json'), 'utf8')) as { files: Record<string, string>; tasks: PlanCheckTask[] }

describe('FIX-FINAL-3 F8 · literal spray is a non-blocking warning', () => {
  it('the torture draft (10 literals in all 4 cards) has no blocking issue and one warning naming literals, tasks and the fix', () => {
    const repo = tempRepo()
    for (const [path, text] of Object.entries(TORTURE.files)) repo.write(path, text)
    const input = { tasks: TORTURE.tasks, missionLiterals: [], importsOf: repoImportsOf(repo.root), oneWaySignals: repoOneWaySignals(repo.root) }
    expect(planCheck(input)).toEqual([])
    const warnings = planCheckWarnings(input)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.code).toBe('PLAN_CHECK_SPRAYED_LITERALS')
    expect(warnings[0]?.message).toContain('"ESCROW_ALREADY_TERMINAL"')
    expect(warnings[0]?.message).toContain('T1, T2, T3, T4')
    expect(warnings[0]?.message).toContain("keep in each task's verbatim_literals only the literals its own edit_targets must contain")
  })

  it('the threshold is exactly 3 literals in 3 cards (F12 L3); a half-trim (3 of 4 cards) still warns', () => {
    const three = ['A1', 'B2', 'C3']
    expect(planCheckWarnings({ tasks: [task('a', three), task('b', three), task('c', three)], missionLiterals: [] })).toHaveLength(1)
    expect(planCheckWarnings({ tasks: [task('a', three.slice(0, 2)), task('b', three.slice(0, 2)), task('c', three.slice(0, 2))], missionLiterals: [] })).toEqual([])
    expect(planCheckWarnings({ tasks: [task('a', three), task('b', three)], missionLiterals: [] })).toEqual([])
    const half = planCheckWarnings({ tasks: [task('a', three), task('b', three), task('c', three), task('d', [])], missionLiterals: [] })
    expect(half.map(item => item.message)).toEqual([`3 literals ("A1", "B2", "C3") are each in the spec_card.verbatim_literals of 3 or more tasks (a, b, c); keep in each task's verbatim_literals only the literals its own edit_targets must contain (agent-lint fails a task whose files lack one)`])
    // Never a blocking issue.
    expect(planCheck({ tasks: [task('a', three), task('b', three), task('c', three)], missionLiterals: [] })).toEqual([])
  })
})

// =============================================================================================
// F10 · exit 124 is a timeout; F12 L6 · crashed kills never make the mutation gate "ran"

describe('FIX-FINAL-3 F10/F12 · timeouts and crashes are never real kills', () => {
  it('exit 124 (the `timeout` utility) is timed_out on the shell-check path; 1 and 125 stay real kills', () => {
    expect(revertOutcome({ exitCode: 124, timedOut: false })).toBe('timed_out')
    expect(revertOutcome({ exitCode: 1, timedOut: false })).toBe('killed')
    expect(revertOutcome({ exitCode: 125, timedOut: false })).toBe('killed')
    expect(revertOutcome({ exitCode: 137, timedOut: false })).toBe('crashed')
  })

  it('a revert caught only by an exit-124 check is no proof', async () => {
    const js: OneWayFile = { path: 'src/a.js', cls: 'js', sites: 0, mutants: { killed: 0, tested: 0, timedOut: 0 } }
    const verdict = await judgeOneWayDoor({ ...proofBase, files: [js], revert: async () => ({ detected: false, by: '', timedOut: 1 }) })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
  })

  it('crashed kills do not count as the mutation gate having run (gateRan, F12 L6)', async () => {
    // a.js is proven by a model row; its only kill crashed. b.js has sites and 0 tested mutants.
    const a: OneWayFile = { path: 'src/a.js', cls: 'js', sites: 2, mutants: { killed: 1, tested: 1, timedOut: 0, crashed: 1 } }
    const b: OneWayFile = { path: 'src/b.js', cls: 'js', sites: 2, mutants: { killed: 0, tested: 0, timedOut: 0 } }
    const models = [{ id: 'BLK-a', tier: 'exhaustive', mutants: undefined, files: ['src/a.js'] }]
    const verdict = await judgeOneWayDoor({ ...proofBase, models, files: [a, b], revert: async () => ({ detected: true, by: 'verify_cmd' }) })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
    expect(verdict.ok ? '' : verdict.detail).toContain('the test-runner verify_cmd tested none of its mutants')
    // Control: the same kill, not crashed, makes the gate "ran" and the caught revert proves b.js.
    expect((await judgeOneWayDoor({ ...proofBase, models, files: [{ ...a, mutants: { killed: 1, tested: 1, timedOut: 0 } }, b], revert: async () => ({ detected: true, by: 'verify_cmd' }) })).ok).toBe(true)
  })
})
