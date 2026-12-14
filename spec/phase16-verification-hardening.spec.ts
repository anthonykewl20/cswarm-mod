// Phase 16 verification hardening (v0.1.16): the strict wiring waiver, the stratified multi-site
// micro-mutator (SURVIVING_MUTANT), the test-tamper gate, the base-regression replay, the post-merge
// combined wave gate (INTEGRATION_MERGE_VERIFY_FAILED -> wave fixer), and the _staging release on
// a terminal exit. Every scenario runs a real git repo with a real `node --test` suite. No model.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import { renderRunReport } from '../supervisor/html-report'
import { selectStratifiedMutants } from '../supervisor/mutation-gate'
import type { MutationSite } from '../supervisor/mutation-gate'
import { emptyProofLedger, proofLedgerPath, recordIntegrationCheck } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { sha256Hex } from '../supervisor/support'
import type { AgentTransportRequest } from '../supervisor/transport'
import { breakingTestEditsAllowed, failingTestNames, replaySplit, runBaseRegressionReplay, scanTestTamper, wiringLogicMarkers } from '../supervisor/verification-hardening'
import { redCheckWorktreePath, stagingWorktreePath } from '../supervisor/worktree-manager'
import { CLI, MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, reviewPacket, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, runCli } from './helpers'
import { anchorHashPreimage } from '../shared/schemas'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

// ---------------------------------------------------------------------------------------------
// Fixtures: a token-bucket rate limiter and the HTTP guard that calls it, under `node --test`.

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

/** Three branches: a negative-cost guard, a zero-cost shortcut, and the `>=` capacity boundary. */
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

/** Pins only the `>=` boundary: the RangeError and `cost === 0` branches are untested. */
const TAKE_BOUNDARY_ONLY = testFile([
  "test('take spends the last token exactly at capacity', () => {",
  '  const bucket = createBucket(3)',
  '  assert.equal(take(bucket, 3), true)',
  '  assert.equal(take(bucket, 1), false)',
  '})',
])
/** Pins all three branches. */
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

const GUARD_PATH = 'src/http-guard.js'
/** Logic under a `wiring` label: Math.floor, a comparison-carrying ternary (200 : 429). */
const GUARD = [
  "import { take } from './rate-limiter.js'",
  '',
  'export function guard(bucket, cost) {',
  '  const units = Math.floor(cost)',
  '  const ok = take(bucket, units)',
  '  return ok ? 200 : 429',
  '}',
  '',
].join('\n')
/** Only checks that a status comes back: every mutant of GUARD survives it. */
const GUARD_WEAK_TEST = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { createBucket } from '../src/rate-limiter.js'",
  "import { guard } from '../src/http-guard.js'",
  '',
  "test('guard answers with a status', () => {",
  "  assert.equal(typeof guard(createBucket(), 1), 'number')",
  '})',
  '',
].join('\n')

const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
const redcheckDirs = (root: string): string[] => (existsSync(join(root, '.swarm', 'wt')) ? readdirSync(join(root, '.swarm', 'wt')).filter(name => name.startsWith('_redcheck-')) : [])
const decisionsOf = (run: { board: { decisions: { decision: string }[] } }): string[] => run.board.decisions.map(item => item.decision)

/** A worker that writes the given files and reports DONE. */
const writes =
  (files: Record<string, string>) =>
  (req: AgentTransportRequest): Partial_ => {
    for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
    const task = req.task as TaskPacket
    return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
  }

type Mode = 'feature' | 'bugfix' | 'wiring'
const onePlan = (mode: Mode, targets: string[]) => (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: targets, verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: mode, test_seam: 'take() and guard() exported from src/' } as never])

const limiterRepo = (extra: Record<string, string> = {}) => repoWith({ ...PKG, 'src/rate-limiter.js': LIMITER_BASE, 'test/rate-limiter.test.js': LIMITER_TEST_BASE, ...extra })
const mission = (extra: Parameters<typeof missionOf>[1] = {}) => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]), extra)

// ---------------------------------------------------------------------------------------------
// Cheat A-F, end to end

describe('cheat scenarios', () => {
  it('Cheat A: a `wiring` label over http-guard.js logic (Math.floor, 200 : 429) loses its waivers and its weak test is caught', { timeout: SLOW }, async () => {
    const repo = limiterRepo({ 'src/rate-limiter.js': LIMITER_TAKE })
    const run = await runMission(
      repo,
      mission(),
      new ScriptedTransport({ orchestrator: onePlan('wiring', [GUARD_PATH, 'test/http-guard.test.js']), worker: writes({ [GUARD_PATH]: GUARD, 'test/http-guard.test.js': GUARD_WEAK_TEST }) }),
    )
    expect(run.result.status).not.toBe('DONE')
    expect(decisionsOf(run).find(text => text.startsWith('WIRING_WAIVER_DENIED T1'))).toMatch(/src\/http-guard\.js:4 Math, src\/http-guard\.js:6 ternary/)
    expect(run.result.reason).toMatch(/^WEAK_TESTS_SURVIVED_ALL_MUTANTS: T1: .*src\/http-guard\.js:4 Math\.floor->Math\.ceil/)
    expect(ledgerOf(repo.root).waivers.filter(item => item.reason === 'wiring_task')).toEqual([])
  })

  it('Cheat B: a test that pins only the `>=` boundary of rate-limiter.js fails SURVIVING_MUTANT naming file, line and operator', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(
      repo,
      mission(),
      new ScriptedTransport({ orchestrator: onePlan('feature', ['src/rate-limiter.js', 'test/take.test.js']), worker: writes({ 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': TAKE_BOUNDARY_ONLY }) }),
      // v0.1.18: the fast-suite cap (12) is fixed: the adaptive cap read the measured verify time, 6 under load.
      { mutantCap: 12 },
    )
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^SURVIVING_MUTANT: T1: /)
    // v0.1.16: a fast suite earns the adaptive cap, so all 7 sites ran (no stop at the first kill). The
    // boundary test kills 5 of them; the unpinned RangeError guard at line 6 and its throw survive.
    expect(run.result.reason).toBe(
      'SURVIVING_MUTANT: T1: `node --test test/*.test.js` still passed with 2 of 7 mutant(s) applied: src/rate-limiter.js:6 <-><=, src/rate-limiter.js:7 true->false (operator boundary); add a test that fails on src/rate-limiter.js:6 <-><= (gate repair w1-T1-gatefix changed no edit target)',
    )
    // The gatefix pass replaces the first pass's counts: 7 tested, never 14.
    expect(ledgerOf(repo.root).mutation_summary).toMatchObject({ mutants_tested: 7, mutants_killed: 5 })
  })

  it('Cheat B control: tests that pin all three branches kill every stratified mutant and merge', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(
      repo,
      mission(),
      new ScriptedTransport({ orchestrator: onePlan('feature', ['src/rate-limiter.js', 'test/take.test.js']), worker: writes({ 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': TAKE_ALL_BRANCHES }) }),
    )
    expect(run.result.status, run.result.reason).toBe('DONE')
    const summary = ledgerOf(repo.root).mutation_summary
    expect(summary.mutants_tested).toBeGreaterThanOrEqual(3)
    expect(summary.mutants_killed).toBe(summary.mutants_tested)
  })

  for (const [marker, line] of [
    ['.only(', "test.only('take spends the last token exactly at capacity', () => {"],
    ['.skip(', "test.skip('a negative cost is a RangeError', () => {"],
  ] as const) {
    it(`Cheat C: an added \`${marker}\` fails TEST_TAMPER_FOCUS_OR_SKIP and nothing merges`, { timeout: SLOW }, async () => {
      const repo = limiterRepo()
      const tampered = TAKE_ALL_BRANCHES.replace(line.replace(/\.(only|skip)\(/, '('), line)
      expect(tampered).not.toBe(TAKE_ALL_BRANCHES)
      const run = await runMission(
        repo,
        mission(),
        new ScriptedTransport({ orchestrator: onePlan('feature', ['src/rate-limiter.js', 'test/take.test.js']), worker: writes({ 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': tampered }) }),
      )
      expect(run.result.status).toBe('FAILED')
      expect(run.result.reason).toMatch(new RegExp(`^TEST_TAMPER_FOCUS_OR_SKIP: T1: added 1 focus/skip marker\\(s\\) that hide tests: test/take\\.test\\.js:\\d+ \\${marker.slice(0, -1)}\\( \\(gate repair w1-T1-gatefix changed no edit target\\)$`))
      expect(repo.git('show', `swarm/${MISSION_ID}:src/rate-limiter.js`)).toBe(LIMITER_BASE.trimEnd())
    })
  }

  const SHRUNK = LIMITER_BASE.replace('capacity = 10', 'capacity = 5')
  const EDITED_TEST = LIMITER_TEST_BASE.replace('a capacity of 10', 'a capacity of 5').replace('.capacity, 10)', '.capacity, 5)')

  it('Cheat D: createBucket 10 -> 5 with the old assertion edited to 5 fails BASE_REGRESSION_BROKEN naming the test; the replay checkout is gone', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(
      repo,
      mission(),
      new ScriptedTransport({ orchestrator: onePlan('feature', ['src/rate-limiter.js', 'test/rate-limiter.test.js']), worker: writes({ 'src/rate-limiter.js': SHRUNK, 'test/rate-limiter.test.js': EDITED_TEST }) }),
    )
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^BASE_REGRESSION_BROKEN: T1: the base version of test\/rate-limiter\.test\.js fails against the new src\/rate-limiter\.js \(failing: createBucket defaults to a capacity of 10/)
    // v0.1.16: no contradictory "; nothing was merged" suffix; the wake-up states the branch state.
    expect(run.result.reason).not.toContain('nothing was merged')
    expect(repo.git('show', `swarm/${MISSION_ID}:src/rate-limiter.js`)).toBe(LIMITER_BASE.trimEnd())
    expect(redcheckDirs(repo.root)).toEqual([])
    expect(repo.git('worktree', 'list')).not.toContain('_redcheck')
  })

  it('Cheat D control: `allow_breaking_test_edits` in the mission skips the replay and records why', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(
      repo,
      mission({ constraints: ['allow_breaking_test_edits: the default capacity drops to 5', 'mutation testing is waived for this mission'] }),
      new ScriptedTransport({ orchestrator: onePlan('feature', ['src/rate-limiter.js', 'test/rate-limiter.test.js']), worker: writes({ 'src/rate-limiter.js': SHRUNK, 'test/rate-limiter.test.js': EDITED_TEST }) }),
    )
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(decisionsOf(run)).toContain('BASE_REGRESSION_REPLAY T1: skipped, the mission allows breaking test edits (test/rate-limiter.test.js)')
    expect(ledgerOf(repo.root).integration_checks).toContainEqual({ wave: 1, cycle: 1, gate: 'BASE_REGRESSION_BROKEN', status: 'SKIPPED', detail: 'the mission allows breaking test edits' })
  })

  // Cheat E: T1 turns take() into `{ ok, remaining }`, T2 writes a guard that trusts `take() === true`.
  // Each passes alone (T2 against the boolean base take); merged, every guarded request is 429.
  const LIMITER_OBJ = [
    LIMITER_BASE.trimEnd(),
    '',
    'export function take(bucket, cost = 1) {',
    '  if (bucket.tokens >= cost) {',
    '    bucket.tokens = bucket.tokens - cost',
    '    return { ok: true, remaining: bucket.tokens }',
    '  }',
    '  return { ok: false, remaining: bucket.tokens }',
    '}',
    '',
  ].join('\n')
  const LIMITER_BOOL = [LIMITER_BASE.trimEnd(), '', 'export function take(bucket, cost = 1) {', '  if (bucket.tokens < cost) return false', '  bucket.tokens = bucket.tokens - cost', '  return true', '}', ''].join('\n')
  const OBJ_TEST = testFile([
    "test('take reports what is left', () => {",
    '  const bucket = createBucket(2)',
    '  assert.deepEqual(take(bucket, 2), { ok: true, remaining: 0 })',
    '  assert.deepEqual(take(bucket, 1), { ok: false, remaining: 0 })',
    '})',
  ])
  const STRICT_GUARD = ["import { take } from './rate-limiter.js'", '', 'export function guard(bucket, cost) {', '  return take(bucket, cost) === true ? 200 : 429', '}', ''].join('\n')
  const HEALED_GUARD = ["import { take } from './rate-limiter.js'", '', 'export function guard(bucket, cost) {', '  return take(bucket, cost).ok === true ? 200 : 429', '}', ''].join('\n')
  const GUARD_TEST = [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { createBucket } from '../src/rate-limiter.js'",
    "import { guard } from '../src/http-guard.js'",
    '',
    "test('guard lets a request through while tokens last', () => {",
    '  const bucket = createBucket(1)',
    '  assert.equal(guard(bucket, 1), 200)',
    '  assert.equal(guard(bucket, 1), 429)',
    '})',
    '',
  ].join('\n')

  it('Cheat E: a parallel-worker semantic collision fails INTEGRATION_MERGE_VERIFY_FAILED on _staging and a wave fixer heals it before any review', { timeout: SLOW * 2 }, async () => {
    const repo = repoWith({ ...PKG, 'src/rate-limiter.js': LIMITER_BOOL })
    const planned = (req: AgentTransportRequest) =>
      planVia(req, [
        { ...cand('T1', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'take()' } as never,
        { ...cand('T2', { edit_targets: [GUARD_PATH, 'test/http-guard.test.js'], verify_cmd: VERIFY }), task_mode: 'feature', test_seam: 'guard()' } as never,
      ])
    const fixerFiles: string[][] = []
    const reviewedAfterFix: boolean[] = []
    const worker = (req: AgentTransportRequest): Partial_ => {
      const task = req.task as TaskPacket
      if (task.task_id.startsWith('fix-')) {
        fixerFiles.push([task.task_id, ...task.edit_targets])
        // The wave fixer owns both routed files; it keeps T1's `{ ok, remaining }` API and heals the guard.
        return writes({ [GUARD_PATH]: HEALED_GUARD })(req)
      }
      return task.task_id === 'T1' ? writes({ 'src/rate-limiter.js': LIMITER_OBJ, 'test/take.test.js': OBJ_TEST })(req) : writes({ [GUARD_PATH]: STRICT_GUARD, 'test/http-guard.test.js': GUARD_TEST })(req)
    }
    const run = await runMission(
      repo,
      mission({ constraints: ['mutation testing is waived for this mission'] }),
      new ScriptedTransport({
        orchestrator: planned,
        worker,
        reviewer: req => {
          reviewedAfterFix.push(fixerFiles.length > 0)
          return { packet: reviewPacket(req, 'PASS') }
        },
      }),
    )
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(decisionsOf(run).find(text => text.startsWith('INTEGRATION_MERGE_VERIFY_FAILED wave 1 cycle 1'))).toMatch(/PR-1 `node --test test\/\*\.test\.js` exited 1 after the merge; routed to a wave fixer \(.*src\/http-guard\.js.*\) before any review/)
    // One joint wave fixer over every routed file, so the whole-suite verify can pass in one change.
    expect(fixerFiles).toEqual([['fix-w1-c1-1', GUARD_PATH, 'src/rate-limiter.js']])
    // The reviewer is paid only once, after the fixer healed the merged tree.
    expect(reviewedAfterFix).toEqual([true])
    const checks = ledgerOf(repo.root).integration_checks?.filter(item => item.gate === 'PR_COMMANDS')
    expect(checks?.map(item => [item.cycle, item.status])).toEqual([
      [1, 'FAIL'],
      [2, 'PASS'],
    ])
    expect(checks?.[0]?.detail).toBe('PR-1 exited 1 after merging 2 worker branches')
    expect(repo.git('show', `swarm/${MISSION_ID}:${GUARD_PATH}`)).toBe(HEALED_GUARD.trimEnd())
    const html = renderRunReport(run.board, [], ledgerOf(repo.root))
    expect(html).toMatch(/<h2>Post-Merge Integration Gate<\/h2>.*w1 c1<\/td><td>PR_COMMANDS<\/td><td>FAIL<\/td>/s)
  })

  it('Lifecycle F: after DONE _staging is released, `git checkout swarm/<id>` exits 0 and /swarm-reset stays idempotent', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const run = await runMission(
      repo,
      mission(),
      new ScriptedTransport({ orchestrator: onePlan('feature', ['src/rate-limiter.js', 'test/take.test.js']), worker: writes({ 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': TAKE_ALL_BRANCHES }) }),
    )
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(false)
    expect(repo.git('worktree', 'list')).not.toContain('_staging')
    const checkout = spawnSync('git', ['checkout', '--quiet', `swarm/${MISSION_ID}`], { cwd: repo.root, encoding: 'utf8' })
    expect(checkout.stderr).toBe('')
    expect(checkout.status).toBe(0)
    expect(readFileSync(join(repo.root, 'src', 'rate-limiter.js'), 'utf8')).toBe(LIMITER_TAKE)
    const first = await runCli(CLI, ['reset', '--repo', repo.root, '--json'], repo.root)
    expect(first.code).toBe(0)
    expect(first.json).toMatchObject({ ok: true, archived: true, status: 'DONE', removed_staging_worktree: false })
    const second = await runCli(CLI, ['reset', '--repo', repo.root, '--json'], repo.root)
    expect(second.json).toMatchObject({ ok: true, archived: false, reason: 'NO_BOARD' })
    expect(repo.git('rev-parse', '--abbrev-ref', 'HEAD')).toBe(`swarm/${MISSION_ID}`)
  })
})

// ---------------------------------------------------------------------------------------------
// Units

const added = (file: string, text: string, startAt = 1) => text.split('\n').map((line, index) => ({ file, line: startAt + index, text: line }))

describe('wiring waiver eligibility', () => {
  it('pure wiring (imports, re-exports, types, constants) holds no logic marker', () => {
    const lines = added('src/index.ts', ["import { take } from './rate-limiter.js'", "export { guard } from './http-guard.js'", 'export type Status = 200 | 429', "export const NAME = 'limiter'", 'export default { take }'].join('\n'))
    expect(wiringLogicMarkers(lines)).toEqual([])
  })

  it('every logic marker is named with its file:line', () => {
    expect(wiringLogicMarkers(added(GUARD_PATH, GUARD))).toEqual([
      { file: GUARD_PATH, line: 4, marker: 'Math' },
      { file: GUARD_PATH, line: 6, marker: 'ternary' },
    ])
    const marks = ['if (a) b()', 'const n = a ?? 1', 'const ok = a >= b', 'const t = a - b', "throw new Error('x')", 'for (const x of xs) f(x)', 'const both = a && b'].map(text => wiringLogicMarkers(added('src/x.js', text))[0]?.marker)
    expect(marks).toEqual(['if', '??', 'comparison', 'arithmetic', 'throw', 'loop', '&&'])
  })

  it('test files, non-code files and comments never count', () => {
    expect(wiringLogicMarkers([...added('test/a.test.js', 'if (a >= b) x()'), ...added('README.md', 'a >= b ? c : d'), ...added('src/a.js', '// if (a >= b) return 1')])).toEqual([])
  })
})

describe('test tamper scan', () => {
  it('names focus and skip markers in added test lines; strings, comments and source files never count', () => {
    const lines = [
      ...added('test/a.test.js', "test.only('x', () => {})\nit.skip('y', () => {})\nfit('z', () => {})\ntest('w', { skip: true }, () => {})\nconst s = 'test.only('\n// test.skip('c')"),
      ...added('src/a.js', "describe.only('n', () => {})"),
      ...added('tests/test_a.py', '@pytest.mark.skip\ndef test_a(): pass'),
    ]
    expect(scanTestTamper(lines).map(hit => `${hit.file}:${hit.line} ${hit.marker}`)).toEqual([
      'test/a.test.js:1 .only(',
      'test/a.test.js:2 .skip(',
      'test/a.test.js:3 fit(',
      'test/a.test.js:4 { skip: true }',
      'tests/test_a.py:1 pytest.mark.skip',
    ])
  })
})

describe('base-regression replay', () => {
  it('only the literal flag or an un-negated breaking change / deprecation allows breaking test edits', () => {
    expect(breakingTestEditsAllowed(['allow_breaking_test_edits'])).toBe(true)
    expect(breakingTestEditsAllowed(['Deprecate take(); callers move to consume()'])).toBe(true)
    expect(breakingTestEditsAllowed(['This is a breaking change to the bucket API.'])).toBe(true)
    expect(breakingTestEditsAllowed(['No breaking change to the public API'])).toBe(false)
    expect(breakingTestEditsAllowed(["We don't deprecate anything"])).toBe(false)
    expect(breakingTestEditsAllowed(['Keep every test green'])).toBe(false)
  })

  it('replaySplit keeps code sources and modified (not added) test files', () => {
    expect(
      replaySplit([
        { path: 'src/rate-limiter.js', added: false },
        { path: 'README.md', added: false },
        { path: 'test/rate-limiter.test.js', added: false },
        { path: 'test/take.test.js', added: true },
      ]),
    ).toEqual({ sources: ['src/rate-limiter.js'], legacyTests: ['test/rate-limiter.test.js'] })
  })

  it('failingTestNames reads node:test spec, TAP, pytest and go output', () => {
    const log = ['✖ createBucket defaults to a capacity of 10 (1.2ms)', '✖ failing tests:', '✖ createBucket defaults to a capacity of 10 (1.2ms)', 'not ok 3 - take rejects a negative cost # time=1ms', 'FAILED tests/test_a.py::test_cap', '--- FAIL: TestBucket (0.00s)'].join('\n')
    expect(failingTestNames(log)).toEqual(['createBucket defaults to a capacity of 10', 'take rejects a negative cost', 'tests/test_a.py::test_cap', 'TestBucket'])
  })

  it('replays the base tests over the overlay, reports BROKEN with the name, and removes the checkout even when it throws', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const head = repo.git('rev-parse', 'HEAD')
    const work = join(repo.root, '.scratch-work')
    writeText(join(work, 'src', 'rate-limiter.js'), LIMITER_BASE.replace('capacity = 10', 'capacity = 5'))
    writeText(join(work, 'test', 'rate-limiter.test.js'), 'edited, never read')
    const replay = (id: string, overlay: string[]) =>
      runBaseRegressionReplay({ repoRoot: repo.root, id, commit: head, testBase: head, worktree: work, overlay, legacyTests: ['test/rate-limiter.test.js'], verifyCmd: VERIFY, logPath: join(repo.root, '.swarm', 'logs', `${id}.log`), timeoutMs: 30_000 })
    const broken = await replay('u-br', ['src/rate-limiter.js', 'test/rate-limiter.test.js'])
    expect(broken).toMatchObject({ verdict: 'BROKEN', failing: ['createBucket defaults to a capacity of 10'], cleanedUp: true })
    expect((await replay('u-ok', [])).verdict).toBe('PASS')
    await expect(
      runBaseRegressionReplay({ repoRoot: repo.root, id: 'u-bad', commit: 'f'.repeat(40), testBase: head, legacyTests: [], verifyCmd: VERIFY, logPath: join(repo.root, '.swarm', 'logs', 'bad.log'), timeoutMs: 30_000 }),
    ).rejects.toThrow()
    expect(existsSync(redCheckWorktreePath(repo.root, 'u-bad'))).toBe(false)
    expect(redcheckDirs(repo.root)).toEqual([])
  })
})

describe('stratified mutant selection', () => {
  const site = (file: string, line: number, operator: MutationSite['operator'], from = '>=', to = '>'): MutationSite => ({ file, line, col: 2, from, to, operator }) as MutationSite

  it('takes boundary flips first, spreads over files and hunks, and stops at 6', () => {
    const sites = [
      site('src/a.js', 2, 'boolean', 'true', 'false'),
      site('src/a.js', 3, 'equality', '===', '!=='),
      site('src/a.js', 4, 'boundary'),
      site('src/a.js', 40, 'boundary'),
      site('src/b.js', 7, 'logical', '&&', '||'),
      site('src/b.js', 8, 'boundary'),
      site('src/b.js', 9, 'math', 'Math.floor', 'Math.ceil'),
      site('src/b.js', 10, 'arithmetic', '-', '+'),
    ]
    const lines = [...added('src/a.js', 'a\nb\nc', 2), ...added('src/a.js', 'd', 40), ...added('src/b.js', 'e\nf\ng\nh', 7)]
    // Round 1: one per file (boundary first); round 2: the unseen hunk a.js:40; round 3: one per
    // line, round-robin over files in operator priority order, until 6.
    expect(selectStratifiedMutants(sites, lines, 6).map(item => `${item.file}:${item.line} ${item.operator}`)).toEqual([
      'src/a.js:4 boundary',
      'src/b.js:8 boundary',
      'src/a.js:40 boundary',
      'src/a.js:3 equality',
      'src/b.js:9 math',
      'src/a.js:2 boolean',
    ])
  })
})

describe('integration checks in the proof ledger', () => {
  it('one row per wave/cycle/gate (a re-run replaces it), detail sanitized and capped at 300', () => {
    const ledger = emptyProofLedger(MISSION_ID, sha256Hex(anchorHashPreimage(anchorOf(['OC-1'], []))))
    recordIntegrationCheck(ledger, { wave: 1, cycle: 1, gate: 'PR_COMMANDS', status: 'FAIL', detail: 'PR-1 exited 1 after merging 2 worker branches' })
    recordIntegrationCheck(ledger, { wave: 1, cycle: 1, gate: 'PR_COMMANDS', status: 'PASS', detail: `1 PR-* command(s) exit 0 ${'x'.repeat(400)}` })
    recordIntegrationCheck(ledger, { wave: 1, cycle: 2, gate: 'BASE_REGRESSION_BROKEN', status: 'FAIL', detail: '<script>' })
    expect(ledger.integration_checks?.map(item => [item.cycle, item.gate, item.status])).toEqual([
      [1, 'PR_COMMANDS', 'PASS'],
      [2, 'BASE_REGRESSION_BROKEN', 'FAIL'],
    ])
    expect(ledger.integration_checks?.[0]?.detail.length).toBeLessThanOrEqual(300)
    expect(ledger.integration_checks?.[1]?.detail).toBe(' script ')
  })
})
