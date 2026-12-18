// #26 (E10.3): lint, tamper, stub markers, vacuous verify and unverified final edit as gates on the
// E10.2 interface. Each gate decides what the engine's inline check decides today, with the same
// code; every verdict branch (pass, fail, waive, applies=false) is pinned here. No model, no network.
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { EditSlices } from '../shared/edit-slices'
import { addedLinesOfTargets } from '../supervisor/anti-slack'
import type { StubHit } from '../supervisor/anti-slack'
import { finalEditGate } from '../supervisor/gates/final-edit'
import type { FinalEditFacts } from '../supervisor/gates/final-edit'
import { gateLine } from '../supervisor/gates/gate'
import type { Gate, GateTask } from '../supervisor/gates/gate'
import { lintGate, sliceOutsideFindings } from '../supervisor/gates/lint'
import type { LintFacts } from '../supervisor/gates/lint'
import { runGates } from '../supervisor/gates/pipeline'
import type { GateEvent, PipelineResult } from '../supervisor/gates/pipeline'
import { stubGate } from '../supervisor/gates/stub'
import type { StubFacts } from '../supervisor/gates/stub'
import { tamperGate } from '../supervisor/gates/tamper'
import type { TamperFacts } from '../supervisor/gates/tamper'
import { vacuousGate } from '../supervisor/gates/vacuous'
import type { VacuousFacts } from '../supervisor/gates/vacuous'
import { cleanupTemp, expectNames, forbidNetwork, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

const TASK: GateTask = { task_id: 'T7' }

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

function journal(): { events: GateEvent[]; record: (event: GateEvent) => void } {
  const events: GateEvent[] = []
  return { events, record: event => events.push(event) }
}

function runOne<F>(gate: Gate<GateTask, F>, facts: F): Promise<PipelineResult> {
  return runGates([gate], { task: TASK, facts, journal: journal(), keyPrefix: 'task:T7:attempt:1' })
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

describe('the lint gate: LINT_EDIT_OUTSIDE_SLICE', () => {
  const LINES = 1000
  const MONO = Array.from({ length: LINES }, (_, i) => `export const v${i + 1} = ${i + 1}`).join('\n') + '\n'
  const SLICES: EditSlices = { 'src/mono.mjs': [{ start_line: 500, end_line: 510 }] }
  const edit = (...lines: number[]): string =>
    MONO.split('\n')
      .map((text, i) => (lines.includes(i + 1) ? `${text} + 0` : text))
      .join('\n')

  const lintFacts = (repo: TempRepo, base: string, editSlices: EditSlices | null = SLICES): LintFacts => ({ worktree: repo.root, base, ...(editSlices === null ? {} : { editSlices }) })

  it('does not apply to a task with no sliced monolith', async () => {
    const { repo, base } = worktreeOf({ 'src/mono.mjs': MONO }, { 'src/mono.mjs': edit(900) })
    for (const editSlices of [null, {}]) {
      const result = await runOne(lintGate(), lintFacts(repo, base, editSlices))
      expect(result.skipped).toEqual(['lint'])
      expect(verdictOf(result)).toEqual([])
    }
  })

  it('passes an edit inside the padded slice or the header lines, and a sliced path absent on base', async () => {
    const { repo, base } = worktreeOf({ 'src/mono.mjs': MONO }, { 'src/mono.mjs': edit(505, 560, 50), 'src/new.mjs': 'export const n = 1\n' })
    const result = await runOne(lintGate(), lintFacts(repo, base, { ...SLICES, 'src/new.mjs': [{ start_line: 1, end_line: 1 }] }))
    expect(verdictOf(result)).toEqual(['pass'])
  })

  it('fails a hunk outside the slice, names at most 3 a file, and decides as the engine does', async () => {
    // src/inside.mjs, sliced too, changes only inside its slice: the failure does not name it.
    const both: EditSlices = { ...SLICES, 'src/inside.mjs': [{ start_line: 500, end_line: 510 }] }
    const { repo, base } = worktreeOf({ 'src/mono.mjs': MONO, 'src/inside.mjs': MONO }, { 'src/mono.mjs': edit(505, 200, 300, 700, 900), 'src/inside.mjs': edit(505) })
    const facts = lintFacts(repo, base, both)
    const result = await runOne(lintGate(), facts)
    expect(verdictOf(result)).toEqual({ code: 'LINT_EDIT_OUTSIDE_SLICE', class: ErrorClass.TASK_FAULT, files: ['src/mono.mjs'] })
    expectNames(detailOf(result), 'src/mono.mjs:200..200', 'src/mono.mjs:300..300', 'src/mono.mjs:700..700')
    // prose-pin-ok: #26 review: the digest is the engine's stop reason minus its `CODE: taskId: ` prefix
    expect(detailOf(result)).toBe('src/mono.mjs:200..200 outside 500..510; src/mono.mjs:300..300 outside 500..510; src/mono.mjs:700..700 outside 500..510')
    expect(detailOf(result)).not.toContain('900..900')
    // #260: the engine runs this module; its spans (span, then the slice ranges) are pinned, not compared with a copy.
    const found = sliceOutsideFindings(facts)
    expect(found.findings.map(finding => finding.split(' outside '))).toEqual([
      ['src/mono.mjs:200..200', '500..510'],
      ['src/mono.mjs:300..300', '500..510'],
      ['src/mono.mjs:700..700', '500..510'],
    ])
    expect(found.files).toEqual(['src/mono.mjs'])
  })

  it('a deleted sliced file is a hunk outside the slice, never a pass', async () => {
    const { repo, base } = worktreeOf({ 'src/mono.mjs': MONO }, {})
    rmSync(join(repo.root, 'src/mono.mjs'))
    const result = await runOne(lintGate(), lintFacts(repo, base))
    expect(verdictOf(result)).toEqual({ code: 'LINT_EDIT_OUTSIDE_SLICE', class: ErrorClass.TASK_FAULT, files: ['src/mono.mjs'] })
  })
})

// ---------------------------------------------------------------------------------------------

describe('the tamper gate: TEST_TAMPER_FOCUS_OR_SKIP', () => {
  const BASE_TEST = "import { it } from 'vitest'\nit('a', () => {})\n"
  const tamperFacts = (repo: TempRepo, base: string, editTargets: readonly string[], verificationDisabled?: boolean): TamperFacts => ({ worktree: repo.root, base, editTargets, ...(verificationDisabled === undefined ? {} : { verificationDisabled }) })

  it('does not apply with verification off, or to a task that owns no test file', async () => {
    const { repo, base } = worktreeOf({ 'test/a.test.mjs': BASE_TEST, 'src/a.mjs': 'x\n' }, { 'test/a.test.mjs': `${BASE_TEST}it.only('b', () => {})\n` })
    for (const facts of [tamperFacts(repo, base, ['test/a.test.mjs'], true), tamperFacts(repo, base, ['src/a.mjs'])]) {
      const result = await runOne(tamperGate(), facts)
      expect(result.skipped).toEqual(['tamper'])
      expect(verdictOf(result)).toEqual([])
    }
  })

  it('fails an added focus or skip marker in an owned test file', async () => {
    const { repo, base } = worktreeOf({ 'test/a.test.mjs': BASE_TEST }, { 'test/a.test.mjs': `${BASE_TEST}it.only('b', () => {})\nit.skip('b2', () => {})\n`, 'test/b.test.mjs': "it.skip('c', () => {})\n" })
    const result = await runOne(tamperGate(), tamperFacts(repo, base, ['src/a.mjs', 'test/a.test.mjs', 'test/b.test.mjs']))
    expect(verdictOf(result)).toEqual({ code: 'TEST_TAMPER_FOCUS_OR_SKIP', class: ErrorClass.TASK_FAULT, files: ['test/a.test.mjs', 'test/b.test.mjs'] })
    expectNames(detailOf(result), 'test/a.test.mjs:3', 'test/a.test.mjs:4', 'test/b.test.mjs:1')
    // prose-pin-ok: #26 review: the digest is the engine's stop reason minus its `CODE: taskId: ` prefix
    expect(detailOf(result)).toBe('added 3 focus/skip marker(s) that hide tests: test/a.test.mjs:3 .only(, test/a.test.mjs:4 .skip(, test/b.test.mjs:1 .skip(')
  })

  it('passes a marker already on base, in a comment, or inside a multi-line string of the file', async () => {
    const tampered = `${BASE_TEST}it.only('b', () => {})\n`
    const added = ['// it.only(x) is banned here', 'const doc = `', "it.only('in a template', () => {})", '`', "it('c', () => {})", ''].join('\n')
    const { repo, base } = worktreeOf({ 'test/a.test.mjs': tampered }, { 'test/a.test.mjs': `${tampered}${added}` })
    const result = await runOne(tamperGate(), tamperFacts(repo, base, ['test/a.test.mjs']))
    expect(verdictOf(result)).toEqual(['pass'])
  })
})

// ---------------------------------------------------------------------------------------------

describe('the stub gate: UNFINISHED_STUB_MARKER', () => {
  const stubFacts = (repo: TempRepo, base: string, editTargets: readonly string[], anchorTexts: readonly string[] = [], onHits?: (hits: readonly StubHit[]) => void): StubFacts => ({
    worktree: repo.root,
    base,
    editTargets,
    anchorTexts,
    ...(onHits === undefined ? {} : { onHits }),
  })

  it('does not apply to a task with no edit target', async () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': 'x\n' }, { 'src/a.mjs': 'x\n// TODO: later\n' })
    const result = await runOne(stubGate(), stubFacts(repo, base, []))
    expect(result.skipped).toEqual(['stub'])
    expect(verdictOf(result)).toEqual([])
  })

  it('fails an added unfinished marker, in source or test files, and tells the caller the hits', async () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': 'export const a = 1\n' }, { 'src/a.mjs': "export const a = 1\nexport function b() { throw new Error('not implemented') }\n// TODO: one\n// XXX: two\n", 'test/b.test.mjs': '// FIXME: assert more\n' })
    const seen: StubHit[] = []
    const result = await runOne(stubGate(), stubFacts(repo, base, ['src/a.mjs', 'test/b.test.mjs'], ['no placeholders are allowed'], hits => seen.push(...hits)))
    expect(verdictOf(result)).toEqual({ code: 'UNFINISHED_STUB_MARKER', class: ErrorClass.TASK_FAULT, files: ['src/a.mjs', 'test/b.test.mjs'] })
    expect(seen.map(hit => [hit.file, hit.line])).toEqual([
      ['src/a.mjs', 2],
      ['src/a.mjs', 3],
      ['src/a.mjs', 4],
      ['test/b.test.mjs', 1],
    ])
    expect(seen[3]?.marker).toBe('FIXME:')
    // The engine names the first 3 hits and counts them all.
    // prose-pin-ok: #26 review: the digest is the engine's stop reason minus its `CODE: taskId: ` prefix
    expect(detailOf(result)).toBe("added lines still hold 4 unfinished marker(s): src/a.mjs:2 throw new Error('not implemented'), src/a.mjs:3 TODO:, src/a.mjs:4 XXX:")
  })

  it('passes a marker already on base and a test description that names one', async () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': '// TODO: old\n' }, { 'src/a.mjs': "// TODO: old\nexport const a = 1\n", 'test/a.test.mjs': "it('drops the TODO: marker', () => {})\n" })
    const result = await runOne(stubGate(), stubFacts(repo, base, ['src/a.mjs', 'test/a.test.mjs']))
    expect(verdictOf(result)).toEqual(['pass'])
  })

  it('waives when the mission anchor permits placeholders', async () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': 'x\n' }, { 'src/a.mjs': 'x\n// TODO: later\n' })
    const result = await runOne(stubGate(), stubFacts(repo, base, ['src/a.mjs'], ['placeholders are allowed for now']))
    expect(verdictOf(result)).toEqual(['waive'])
    expect(result.waived.map(item => item.gate)).toEqual(['stub'])
  })
})

// ---------------------------------------------------------------------------------------------

describe('the vacuous gate: VACUOUS_VERIFY_NO_TESTS', () => {
  const logWith = (text: string): string => {
    const path = join(tempDir(), 'gate-verify.log')
    writeFileSync(path, text)
    return path
  }
  const vacuousFacts = (over: Partial<VacuousFacts> = {}): VacuousFacts => ({ mode: 'feature', verifyCmd: 'npx vitest run', reusedWorkerRun: false, logPath: logWith('No test files found, exiting with code 0\n'), logRel: '.swarm/logs/w1-gate-verify.log', ...over })

  it('does not apply with verification off, to a reused worker run, without a log, or to a non-test command', async () => {
    for (const facts of [vacuousFacts({ verificationDisabled: true }), vacuousFacts({ reusedWorkerRun: true }), { ...vacuousFacts(), logPath: undefined }, vacuousFacts({ verifyCmd: 'node build.mjs' })]) {
      const result = await runOne(vacuousGate(), facts)
      expect(result.skipped).toEqual(['vacuous'])
      expect(verdictOf(result)).toEqual([])
    }
  })

  it('fails a test command whose log says no test ran, naming the log', async () => {
    const result = await runOne(vacuousGate(), vacuousFacts())
    expect(verdictOf(result)).toEqual({ code: 'VACUOUS_VERIFY_NO_TESTS', class: ErrorClass.TASK_FAULT, files: [] })
    expectNames(detailOf(result), '.swarm/logs/w1-gate-verify.log')
    // prose-pin-ok: #26 review: the digest is the engine's stop reason minus its `CODE: taskId: ` prefix
    expect(detailOf(result)).toBe('`npx vitest run` exited 0 but ran no test ("No test files found", log .swarm/logs/w1-gate-verify.log)')
  })

  it('passes a log that shows tests ran, even beside an empty package', async () => {
    for (const text of ['Tests  3 passed (3)\n', 'No test files found in pkg/a\nTests  1 passed (1)\n']) {
      expect(verdictOf(await runOne(vacuousGate(), vacuousFacts({ logPath: logWith(text) })))).toEqual(['pass'])
    }
  })

  it('a wiring task whose worker run was reused does not apply: never a fail, as in the engine', async () => {
    const result = await runOne(vacuousGate(), vacuousFacts({ mode: 'wiring', reusedWorkerRun: true }))
    expect(result.skipped).toEqual(['vacuous'])
    expect(verdictOf(result)).toEqual([])
  })

  it('waives a wiring task, and a refactor or bugfix is judged like a feature', async () => {
    expect(verdictOf(await runOne(vacuousGate(), vacuousFacts({ mode: 'wiring' })))).toEqual(['waive'])
    for (const mode of ['refactor', 'bugfix'] as const) expect(verdictOf(await runOne(vacuousGate(), vacuousFacts({ mode })))).toMatchObject({ code: 'VACUOUS_VERIFY_NO_TESTS' })
  })
})

// ---------------------------------------------------------------------------------------------

describe('the final-edit gate: UNVERIFIED_FINAL_EDIT', () => {
  const finalFacts = (editVerify: FinalEditFacts['editVerify'], exitCode: number): FinalEditFacts => ({ editVerify, exitCode, verifyCmd: 'npm test', logRel: '.swarm/logs/w1-gate-verify.log' })

  it('does not apply when the run kept no ledger, made no edit, or verified its last edit', async () => {
    for (const ledger of [undefined, { last_mutation_seq: 0, last_passing_verify_seq: 0 }, { last_mutation_seq: 3, last_passing_verify_seq: 4 }]) {
      const result = await runOne(finalEditGate(), finalFacts(ledger, 1))
      expect(result.skipped).toEqual(['final-edit'])
    }
  })

  it('fails an unverified last edit whose final bytes now fail the verify', async () => {
    for (const ledger of [{ last_mutation_seq: 5, last_passing_verify_seq: 4 }, { last_mutation_seq: 2, last_passing_verify_seq: 0 }]) {
      const result = await runOne(finalEditGate(), finalFacts(ledger, 2))
      expect(verdictOf(result)).toEqual({ code: 'UNVERIFIED_FINAL_EDIT', class: ErrorClass.TASK_FAULT, files: [] })
      expectNames(detailOf(result), 'npm', '2', '.swarm/logs/w1-gate-verify.log')
      // prose-pin-ok: #26 review: the digest is the engine's stop reason minus its `CODE: taskId: ` prefix
      expect(detailOf(result)).toBe('the worker edited after its last passing run_verify and `npm test` now exits 2 (log .swarm/logs/w1-gate-verify.log)')
    }
  })

  it('fails the no-run sentinel (exit -1) as the engine does, never a pass', async () => {
    const result = await runOne(finalEditGate(), finalFacts({ last_mutation_seq: 5, last_passing_verify_seq: 4 }, -1))
    expect(verdictOf(result)).toEqual({ code: 'UNVERIFIED_FINAL_EDIT', class: ErrorClass.TASK_FAULT, files: [] })
  })

  it('passes an unverified last edit whose final bytes pass the verify', async () => {
    expect(verdictOf(await runOne(finalEditGate(), finalFacts({ last_mutation_seq: 5, last_passing_verify_seq: 4 }, 0)))).toEqual(['pass'])
  })
})

// ---------------------------------------------------------------------------------------------

describe('the five gates in one pipeline', () => {
  it('runs in order, journals each result and stops at the first failure', async () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': 'x\n', 'test/a.test.mjs': "it('a', () => {})\n" }, { 'src/a.mjs': 'x\ny\n', 'test/a.test.mjs': "it('a', () => {})\nit.only('b', () => {})\n" })
    const log = join(tempDir(), 'v.log')
    writeFileSync(log, 'Tests  2 passed (2)\n')
    type Facts = FinalEditFacts & VacuousFacts & LintFacts & StubFacts & TamperFacts
    const facts: Facts = {
      editVerify: { last_mutation_seq: 2, last_passing_verify_seq: 1 },
      exitCode: 0,
      verifyCmd: 'npx vitest run',
      mode: 'feature',
      reusedWorkerRun: false,
      logPath: log,
      worktree: repo.root,
      base,
      anchorTexts: [],
      editTargets: ['src/a.mjs', 'test/a.test.mjs'],
    }
    const record = journal()
    const gates = [finalEditGate(), vacuousGate(), lintGate(), stubGate(), tamperGate()] as Gate<GateTask, Facts>[]
    const result = await runGates(gates, { task: TASK, facts, journal: record, keyPrefix: 'task:T7:attempt:1' })
    expect(result.ran).toEqual([
      { gate: 'final-edit', outcome: 'pass' },
      { gate: 'vacuous', outcome: 'pass' },
      { gate: 'stub', outcome: 'pass' },
      { gate: 'tamper', outcome: 'fail' },
    ])
    expect(result.skipped).toEqual(['lint'])
    expect(verdictOf(result)).toEqual({ code: 'TEST_TAMPER_FOCUS_OR_SKIP', class: ErrorClass.TASK_FAULT, files: ['test/a.test.mjs'] })
    expect(record.events.map(event => [event.key, event.data.outcome])).toEqual([
      ['task:T7:attempt:1:gate:final-edit', 'pass'],
      ['task:T7:attempt:1:gate:vacuous', 'pass'],
      ['task:T7:attempt:1:gate:stub', 'pass'],
      ['task:T7:attempt:1:gate:tamper', 'fail'],
    ])
  })
})

// ---------------------------------------------------------------------------------------------

describe('the gates read added lines as the engine does', () => {
  it('addedLinesOfTargets matches the engine: modified, new and missing targets', () => {
    const { repo, base } = worktreeOf({ 'src/a.mjs': 'a\nb\nc\n' }, { 'src/a.mjs': 'a\nB\nc\nd\n', 'src/new.mjs': 'n1\nn2\n' })
    const targets = ['src/a.mjs', 'src/new.mjs', 'src/gone.mjs']
    const ours = addedLinesOfTargets(repo.root, base, targets)
    expect(ours.map(line => `${line.file}:${line.line}:${line.text}`)).toEqual(['src/a.mjs:2:B', 'src/a.mjs:4:d', 'src/new.mjs:1:n1', 'src/new.mjs:2:n2'])
    // #260: the engine reads added lines through this function; every field is pinned, not compared with a copy.
    expect(ours).toEqual([
      { file: 'src/a.mjs', line: 2, text: 'B' },
      { file: 'src/a.mjs', line: 4, text: 'd' },
      { file: 'src/new.mjs', line: 1, text: 'n1' },
      { file: 'src/new.mjs', line: 2, text: 'n2' },
    ])
  })
})

describe('gateLine bounds a digest line as the engine bounds its stop reasons', () => {
  it('flattens control characters, cuts to the bound and never returns empty', () => {
    expect(gateLine('a\n\u202eb', 10)).toBe('a b')
    const cut = gateLine('x'.repeat(50), 10)
    expect([cut.length, cut.endsWith('…')]).toEqual([10, true])
    expect(gateLine(' \n ', 5)).toBe('-')
  })
})
