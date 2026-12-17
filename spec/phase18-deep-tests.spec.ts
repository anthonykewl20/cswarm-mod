// v0.1.18 deep tests, failing-first. Each block reproduces a bug a user hits, from a real artifact
// (the v0.1.17 run-27 .swarm/ of /tmp/mightybox-v0117-live) or from a spec, and goes red when its
// fix is reverted.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

// Block 17 interleaves lock contenders between fs calls; every other block passes straight through.
const fsHooks = vi.hoisted(() => ({
  read: undefined as ((path: string) => string | undefined) | undefined,
  beforeRemove: undefined as ((path: string) => void) | undefined,
  afterRename: undefined as ((from: string) => void) | undefined,
  original: undefined as ((path: string) => string) | undefined,
}))
vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>()
  fsHooks.original = path => original.readFileSync(path, 'utf8')
  return {
    ...original,
    readFileSync: ((path: unknown, ...rest: unknown[]) => {
      const hooked = typeof path === 'string' ? fsHooks.read?.(path) : undefined
      return hooked ?? (original.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)
    }) as typeof original.readFileSync,
    renameSync: ((from: string, to: string) => {
      fsHooks.beforeRemove?.(from)
      original.renameSync(from, to)
      fsHooks.afterRename?.(from)
    }) as typeof original.renameSync,
    unlinkSync: ((path: string) => {
      fsHooks.beforeRemove?.(path)
      original.unlinkSync(path)
    }) as typeof original.unlinkSync,
  }
})

import type { AgentTransport, AgentTransportRequest } from '../supervisor/transport'
import { isPreInjected } from '../supervisor/transport'
import { LIVE, applyT1, decisionsOf, repairGood, replay } from './seam-live-replay'
import type { BudgetReceipt, TaskPacket } from '../shared/schemas'
import { measureTask } from '../supervisor/measure-task'
import { main } from '../supervisor/cli'
import { runDoctor } from '../supervisor/doctor'
import { acquireBoardLock, archiveTerminalBoard, boardExists, boardLockPath, readBoard, updateBoard } from '../supervisor/board-store'
import { commitWorkerEditTargets, createWorkerWorktree, initStagingWorktree, mergeWorkerIntoStaging, stagingWorktreePath, workerBranchName, workerWorktreePath } from '../supervisor/worktree-manager'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { loadInjectedFiles, preInjectedOf } from '../supervisor/prompts'
import { calledSignatureWindows } from '../shared/edit-slices'
import { buildSymbolMap } from '../shared/symbol-index'
import { reanchorEditSlices } from '../supervisor/seam-check'
import { parseHunks } from '../supervisor/slice-drift'
import { formatChecksHeadline, formatProofsLine, proofGapLines, WAKE_PROSE_COLUMNS } from '../shared/ui-state'
import { summarizeProofLedger } from '../supervisor/proof-ledger'
import { runDeterministicCommand, stripVerifyNoise, toolchainEnv } from '../supervisor/deterministic-runner'
import { PLUGIN_ROOT, tempDir } from './helpers'
import { failingTestCasesOf, failingTestsOf, probeVerifyCommands } from '../supervisor/verify-probe'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { SLOW, ScriptedTransport, anchorOf, cand, engineFor, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'

describe('1. run 27 (turn-limit DONE claim): files_changed keeps the first path whole', () => {
  // Run 27, .swarm/results/w1-T1-missing-model-jobs.json and w1-T2a-app-health-confirm.json: the
  // supervisor's claim listed "ackend/app/Jobs/Monitoring/SyncSiteCronLastRunJob.php". The whole
  // `git status --porcelain` output was trimmed, so the first " M path" lost its leading space and
  // slice(3) ate the path's first character. The engine keeps these paths for the seam check.
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  const A = 'src/alpha.js'
  const B = 'src/beta.js'
  const VERIFY = `grep -q done ${A} && grep -q done ${B}`

  class TurnLimited implements AgentTransport {
    readonly inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [A, B], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'alpha' } as never]),
      worker: req => {
        for (const path of [A, B]) writeText(join(req.cwd, path), `${readFileSync(join(req.cwd, path), 'utf8')}export const done = 1\n`)
        return { outcome: 'FAILED', finalText: 'Now let me run verify.' }
      },
    })
    async runAgent(request: AgentTransportRequest) {
      const result = await this.inner.runAgent(request)
      return request.role === 'sonnet_coder' ? { ...result, error: MAX_TURNS } : result
    }
  }

  it('two tracked files modified, verify green at the turn limit: both paths are recorded exactly', { timeout: SLOW }, async () => {
    const repo = repoWith({ [A]: 'export const a = 1\n', [B]: 'export const b = 1\n' })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), new TurnLimited())
    expect(run.board.decisions.some(item => item.decision.startsWith('TURN_LIMIT_CONTINUATION w1-T1:')), run.board.decisions.map(d => d.decision).join('\n')).toBe(true)
    const saved = JSON.parse(readFileSync(join(repo.root, '.swarm', 'results', 'w1-T1.json'), 'utf8')) as { packet: { files_changed: string[] } }
    expect([...saved.packet.files_changed].sort()).toEqual([A, B])
  })
})

describe('2. run 27 wake-up: every count says what it counts, and no gate gap is left unsaid', () => {
  // /tmp/mightybox-v0117-live/.swarm/proof-ledger.json, verbatim. The wake-up said "2/2 checks passed
  // (2 sampled · 0 waivers)" while the panel said "5/5 checks · 2/2 guards"; "red-on-base 1" with no
  // denominator (Main Chat: "The new proof failed on the base branch before the change, so it does
  // catch the bug", for both tickets; T2a-app-health-confirm had no red check); "mutants 9/9 killed
  // (9/10 sites · 2 self-healed)" read as "2 needed a retry"; BASE_REGRESSION_BROKEN SKIPPED in
  // waves 1-3 was not on any line.
  const RUN27 = JSON.parse(String.raw`{"anchor_hash":"5d7904f7fe7b85a8b6f72660936523e03657fafea32831bdf368ee4b92d8f0b5","cached_reuse_count":0,"coverage":{"checked_files":4,"uncovered":[]},"dispositions":[],"entries":[{"assurance_level":"sampled","command_sha256":"35cf6dcd336f86fe8ac9f2184ebbff25a44ad4734e9bc18eebce40415fbb76ea","commit":"0d3a18b72a8e81b163cda0ef72015c5113c08088","covered_tree_or_files_hash":"files:dfea6efeaecef47f65a8ae1e200674fc81903078b17d2f2993bfb3910cfbdb67","details":"exit 0 in 92158ms, sampled","duration_ms":92158,"exit_code":0,"files_sha256":"dfea6efeaecef47f65a8ae1e200674fc81903078b17d2f2993bfb3910cfbdb67","id":"PR-1","last_verified_wave":3,"log_path":".swarm/proofs/health-confirm-missing-site-jobs/wave-3/PR-1.log","proof_id":"PR-1","status":"VERIFIED"}],"gate_repairs_succeeded":2,"integration_checks":[{"cycle":1,"detail":"2 test file(s) clean","gate":"TEST_TAMPER_FOCUS_OR_SKIP","status":"PASS","wave":1},{"cycle":1,"detail":"the mission allows breaking test edits","gate":"BASE_REGRESSION_BROKEN","status":"SKIPPED","wave":1},{"cycle":1,"detail":"1 test file(s) clean","gate":"TEST_TAMPER_FOCUS_OR_SKIP","status":"PASS","wave":2},{"cycle":1,"detail":"the mission allows breaking test edits","gate":"BASE_REGRESSION_BROKEN","status":"SKIPPED","wave":2},{"cycle":1,"detail":"1 PR-* command(s) exit 0","gate":"PR_COMMANDS","status":"PASS","wave":3},{"cycle":1,"detail":"1 test file(s) clean","gate":"TEST_TAMPER_FOCUS_OR_SKIP","status":"PASS","wave":3},{"cycle":1,"detail":"the mission allows breaking test edits","gate":"BASE_REGRESSION_BROKEN","status":"SKIPPED","wave":3}],"mission_id":"health-confirm-missing-site-jobs","mutant_results":[{"killed":3,"red_on_base":true,"scope_id":"T1-missing-model-jobs","self_healed":true,"tested":3,"total_sites":3},{"killed":6,"red_on_base":false,"scope_id":"T2a-app-health-confirm","self_healed":false,"tested":6,"total_sites":7}],"mutation_summary":{"mutants_killed":9,"mutants_tested":9,"red_on_base_verified":1,"tasks_checked":2,"total_mutable_sites":10},"schema_version":1,"task_checks":[{"assurance_level":"sampled","files":["backend/app/Jobs/Monitoring/SyncSiteCronLastRunJob.php","backend/app/Jobs/Monitoring/SyncSiteMetadataJob.php","backend/app/Jobs/TrackableJob.php"],"mutants":{"killed":3,"self_healed":true,"tested":3,"total_sites":3},"mutants_killed":3,"red_on_base":true,"task_id":"T1-missing-model-jobs"},{"assurance_level":"sampled","files":["backend/app/Services/SiteHealthService.php"],"mutants":{"killed":6,"self_healed":false,"tested":6,"total_sites":7},"mutants_killed":6,"red_on_base":false,"task_id":"T2a-app-health-confirm"}],"waivers":[]}`) as ProofLedger
  const summary = summarizeProofLedger(RUN27, [{ id: 'PR-1' }])
  const text = [formatChecksHeadline(summary.checks, summary.waivers), formatProofsLine(summary, WAKE_PROSE_COLUMNS), ...proofGapLines(summary)].join('\n')

  it('the headline counts gate checks, not the plan checks the panel counts', () => {
    expect(formatChecksHeadline(summary.checks, summary.waivers)).toBe('2/2 gate checks passed (2 sampled · 0 waivers)')
  })
  it('red-on-base has its denominator and names the task without one', () => {
    expect(text).toContain('red-on-base 1/2 tasks')
    expect(text).toContain('No red-on-base proof (tests never shown failing without the change): T2a-app-health-confirm')
  })
  it('gate repairs are not read as mutants', () => {
    expect(text).toContain('mutants 9/9 killed (9/10 sites) · 2 gate repairs passed')
    expect(text).not.toContain('self-healed')
  })
  it('a skipped gate is named with its waves and reason', () => {
    expect(text).toContain('Skipped gates: BASE_REGRESSION_BROKEN in waves 1, 2, 3 (the mission allows breaking test edits)')
  })
})

describe('3. test-runner parsing: a risky test is not a failure, and each runner names its failing cases', () => {
  // Real PHPUnit output (run 27, .swarm/logs/verify-w2-T2b-unit-tests-two-rounds-1.log) has a numbered
  // "There was 1 risky test:" section after the failures; 15 run logs carry one. failingTestCasesOf
  // counted every numbered "N) Class::method" line, so a risky (passing) test read as failing. The
  // turn-limit progress check needs every failing case after the continuation to have failed before:
  // a new risky test written by the worker vetoed real progress (5 -> 2 failing became "no progress").
  const phpunit = [
    'PHPUnit 11.5.1 by Sebastian Bergmann and contributors.',
    '',
    'F.R.FF                                                              6 / 6 (100%)',
    '',
    'There were 3 failures:',
    '',
    '1) Tests\\Unit\\FooTest::test_a',
    'Failed asserting that false is true.',
    '',
    '2) Tests\\Unit\\FooTest::test_rounds with data set "standard" (false, true)',
    'Failed asserting that two strings are identical.',
    '',
    '3) Tests\\Unit\\FooTest::test_rounds with data set "apex" (false, true)',
    'Failed asserting that two strings are identical.',
    '',
    '--',
    '',
    'There was 1 risky test:',
    '',
    '1) Tests\\Unit\\BarTest::test_new_helper',
    'This test did not perform any assertions',
    '',
    '/app/tests/Unit/BarTest.php:20',
    '',
    'FAILURES!',
    'Tests: 6, Assertions: 5, Failures: 3, Risky: 1.',
  ].join('\n')

  it('PHPUnit: risky tests are not failing; data sets stay distinct cases, as the docstring promises', () => {
    expect(failingTestCasesOf(phpunit)).toEqual(['Tests\\Unit\\FooTest::test_a', 'Tests\\Unit\\FooTest::test_rounds with data set "standard"', 'Tests\\Unit\\FooTest::test_rounds with data set "apex"'])
    // PLAN_VERIFY_CMD_PREEXISTING_RED would name BarTest as red on the base.
    expect(failingTestsOf(phpunit)).toEqual(['FooTest'])
  })

  it('PHPUnit errors count, warnings / deprecations / skipped / incomplete do not', () => {
    const out = ['There was 1 error:', '', '1) Tests\\A\\ErrTest::test_boom', 'Error: boom', '', 'There was 1 warning:', '', '1) Tests\\A\\WarnTest::test_w', 'warn', '', 'There was 1 skipped test:', '', '1) Tests\\A\\SkipTest::test_s', '', 'There was 1 incomplete test:', '', '1) Tests\\A\\IncTest::test_i', '', '1 test triggered 1 deprecation:', '', '1) Tests\\A\\DepTest::test_d', ''].join('\n')
    expect(failingTestCasesOf(out)).toEqual(['Tests\\A\\ErrTest::test_boom'])
    expect(failingTestsOf(out)).toEqual(['ErrTest'])
  })

  it('pytest: FAILED and ERROR lines, parametrized ids with spaces, xfail not counted', () => {
    const out = [
      '=========================== short test summary info ============================',
      'FAILED tests/test_calc.py::test_add[1 + 1] - assert 3 == 2',
      'FAILED tests/test_calc.py::TestDiv::test_zero - ZeroDivisionError',
      'ERROR tests/test_db.py::test_query - fixture \'db\' not found',
      'ERROR tests/test_broken.py - ModuleNotFoundError: No module named \'x\'',
      'XFAIL tests/test_calc.py::test_known - reason: bug 12',
      '============ 2 failed, 5 passed, 1 xfailed, 2 errors in 0.12s =============',
    ].join('\n')
    expect(failingTestCasesOf(out)).toEqual(['tests/test_calc.py::test_add[1 + 1]', 'tests/test_calc.py::TestDiv::test_zero', 'tests/test_db.py::test_query', 'tests/test_broken.py'])
    expect(failingTestsOf(out)).toEqual(['tests/test_calc.py', 'tests/test_db.py', 'tests/test_broken.py'])
  })

  it('go test, cargo test and node:test TAP name their failing cases', () => {
    const go = ['=== RUN   TestParse', '--- FAIL: TestParse (0.00s)', '    --- FAIL: TestParse/empty_input (0.00s)', '        parse_test.go:12: got 1', '--- PASS: TestOk (0.00s)', 'FAIL', 'FAIL\texample.com/x/parse\t0.004s'].join('\n')
    expect(failingTestCasesOf(go)).toEqual(['TestParse', 'TestParse/empty_input'])
    const cargo = ['running 3 tests', 'test tests::adds ... ok', 'test tests::divides ... FAILED', 'test parser::tests::empty ... FAILED', '', 'failures:', '', 'failures:', '    tests::divides', '    parser::tests::empty', '', 'test result: FAILED. 1 passed; 2 failed; 0 ignored'].join('\n')
    expect(failingTestCasesOf(cargo)).toEqual(['tests::divides', 'parser::tests::empty'])
    const tap = ['TAP version 13', '# Subtest: adds', 'ok 1 - adds', '# Subtest: divides', 'not ok 2 - divides', '  ---', '  duration_ms: 0.4', '  ...', 'not ok 3 - parses # TODO later', '1..3'].join('\n')
    expect(failingTestCasesOf(tap)).toEqual(['divides'])
  })

  it('jest names each failing case by its ● header', () => {
    const jest = [' FAIL  src/sum.test.js', '  sum', '    ✕ adds (3 ms)', '    ✓ subtracts', '', '  ● sum › adds', '', '    expect(received).toBe(expected)', '', 'Tests:       1 failed, 1 passed, 2 total'].join('\n')
    expect(failingTestCasesOf(jest)).toEqual(['sum › adds'])
    expect(failingTestsOf(jest)).toEqual(['src/sum.test.js'])
  })

  it('the noise filter keeps every failing-case line of an ANSI-coloured PHPUnit log', () => {
    const coloured = phpunit.replace('FAILURES!', '\u001b[37;41mFAILURES!\u001b[0m').replace('There were 3 failures:', '\u001b[1mThere were 3 failures:\u001b[22m')
    expect(failingTestCasesOf(stripVerifyNoise(coloured))).toHaveLength(3)
  })
})

describe('4. a continuation pass is prompted with the windows it was measured with', () => {
  // runGateRepair built the repair prompt from the FIRST pass's input (its packet and injected files),
  // while turnLimitContinuation had widened edit_slices with turn_limit:* windows and re-measured.
  // The prompt then said "the failing tests are now inside your edit_slices" without injecting or
  // listing them; the worker spent its 4 turns reading them, unmetered (they were marked pre-injected).
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  const BIG = 'src/big.js'
  const TESTS = 'test/big.test.js'
  const VERIFY = 'node --test test/*.test.js'
  const fn = (index: number) => `/** Signal ${index}: a scaled reading, kept stable for the dashboards that chart it. */\nexport function f${index}(x) {\n  return x + ${index}\n}\n`
  const big = Array.from({ length: 900 }, (_, index) => fn(index + 1)).join('\n')
  const at = big.split('\n').findIndex(line => line.startsWith('export function f450(')) + 2
  const head = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport * as m from '../src/big.js'\n\n"
  const tests = `${head}${Array.from({ length: 900 }, (_, index) => `test('f${index + 1} adds ${index + 1}', () => {\n  assert.equal(m.f${index + 1}(1), ${index + 2})\n})\n`).join('\n')}`
  const oldTest = "test('f450 adds 450', () => {\n  assert.equal(m.f450(1), 451)\n})\n"
  const newTest = "test('f450 adds 450', () => {\n  assert.equal(m.f450(3), 6)\n})\n"
  const doubled = big.replace('  return x + 450\n', '  return x * 2\n')
  const testLines = tests.split('\n').length - 1
  const oldAt = tests.split('\n').findIndex(line => line.startsWith("test('f450 adds 450'")) + 1

  it('the gatefix prompt injects and lists the turn_limit window', { timeout: SLOW }, async () => {
    const inner = new ScriptedTransport({
      orchestrator: req =>
        planVia(req, [
          {
            ...cand('T1', { edit_targets: [BIG, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }),
            task_mode: 'feature',
            test_seam: 'f450() exported from src/big.js',
            edit_slices: { [BIG]: [{ start_line: at - 2, end_line: at + 1, label: 'f450' }], [TESTS]: [{ start_line: 1, end_line: 4, label: 'header' }, { start_line: testLines - 20, end_line: testLines + 1, label: 'eof_append' }] },
          } as never,
        ]),
      worker: req => {
        if (req.agentRunId.endsWith('-gatefix')) {
          writeText(join(req.cwd, TESTS), readFileSync(join(req.cwd, TESTS), 'utf8').replace(oldTest, newTest))
          return { packet: { status: 'DONE', files_changed: [BIG, TESTS], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'finished the old f450 test' } }
        }
        writeText(join(req.cwd, BIG), doubled)
        writeText(join(req.cwd, TESTS), `${tests}\ntest('f450 doubles', () => assert.equal(m.f450(3), 6))\n`)
        return { outcome: 'FAILED', finalText: 'Now let me update the remaining tests.' }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest) => {
      const result = await inner.runAgent(request)
      return request.role === 'sonnet_coder' && !request.agentRunId.endsWith('-gatefix') ? { ...result, error: MAX_TURNS } : result
    } }
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: tests })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]), { constraints: ['allow_breaking_test_edits: the user asked for a behaviour change that existing tests assert'] })
    const run = await runMission(repo, mission, transport)
    expect(run.result.status, run.board.decisions.map(item => item.decision).join('\n')).toBe('DONE')
    const first = inner.calls.find(call => call.agentRunId === 'w1-T1')
    const fix = inner.calls.find(call => call.agentRunId.endsWith('-gatefix'))
    // The first pass never saw the old f450 test (outside its slices); the repair pass must.
    expect(first?.prompt.userMessage).not.toContain('assert.equal(m.f450(1), 451)')
    expect(fix?.task?.edit_slices?.[TESTS]?.some(slice => slice.start_line <= oldAt && oldAt + 2 <= slice.end_line)).toBe(true)
    expect(fix?.prompt.userMessage).toContain('assert.equal(m.f450(1), 451)')
    expect(fix?.prompt.userMessage).toContain('turn_limit:')
  })
})

describe('5. repair chains: never a third repair pass', () => {
  // swarm-engine runGateRepair: gatefix (the turn-limit continuation) -> gatefix2 (CONTINUATION_PROGRESS)
  // -> testfix (BUGFIX_TEST_PASSED_ON_BASE) was possible: the testfix guard checked pass !== 'testfix'
  // and the incoming code, which after gatefix2 is CONTINUATION_PROGRESS. The comments say "Never a
  // third pass".
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  const SRC = 'src/calc.js'
  const TESTS = 'test/calc.test.js'
  const VERIFY = 'node --test test/*.test.js'
  const head = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add, mul } from '../src/calc.js'\n\n"
  const mulTest = "test('mul', () => assert.equal(mul(2, 3), 6))\n"
  const failingBoth = `${head}${mulTest}test('add two', () => assert.equal(add(2, 2), 4))\ntest('add three', () => assert.equal(add(3, 1), 4))\n`
  const failingOne = `${head}${mulTest}test('add two', () => assert.equal(add(2, 0), 2))\ntest('add three', () => assert.equal(add(3, 1), 4))\n`
  const greenOnBase = `${head}${mulTest}test('add two', () => assert.equal(add(2, 0), 2))\ntest('add three', () => assert.equal(add(3, 0), 3))\n`
  const done = { status: 'DONE', files_changed: [SRC, TESTS], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'done' }

  it('gatefix -> gatefix2 -> (no testfix): the bugfix stops on BUGFIX_TEST_PASSED_ON_BASE', { timeout: SLOW }, async () => {
    const inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [SRC, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'bugfix', test_seam: 'add() exported from src/calc.js' } as never]),
      worker: req => {
        const id = req.agentRunId
        if (id.endsWith('-gatefix')) writeText(join(req.cwd, TESTS), failingOne)
        else if (id.endsWith('-gatefix2')) writeText(join(req.cwd, TESTS), greenOnBase)
        else if (id.endsWith('-testfix')) writeText(join(req.cwd, TESTS), greenOnBase)
        else {
          writeText(join(req.cwd, SRC), 'export function add(a, b) { return a - b }\nexport function mul(a, b) { return a * b }\n// touched\n')
          writeText(join(req.cwd, TESTS), failingBoth)
          return { outcome: 'FAILED', finalText: 'Now let me fix add.' }
        }
        return { packet: done }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest) => {
      const result = await inner.runAgent(request)
      return request.role === 'sonnet_coder' && request.agentRunId === 'w1-T1' ? { ...result, error: MAX_TURNS } : result
    } }
    const repo = repoWith({ 'package.json': '{ "name": "calc", "private": true, "type": "module" }\n', [SRC]: 'export function add(a, b) { return a - b }\nexport function mul(a, b) { return a * b }\n', [TESTS]: `${head}${mulTest}` })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    const decisions = run.board.decisions.map(item => item.decision).join('\n')
    expect(decisions).toContain('CONTINUATION_PROGRESS w1-T1-gatefix:')
    const ids = inner.calls.filter(call => call.role === 'sonnet_coder').map(call => call.agentRunId)
    expect(ids).toEqual(['w1-T1', 'w1-T1-gatefix', 'w1-T1-gatefix2'])
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^BUGFIX_TEST_PASSED_ON_BASE: T1:/)
  })
})

describe('6. a re-run\'s repair passes keep their own ledger ids', () => {
  // runGateRepair named every repair `${workerId}-${pass}`, dropping the re-run suffix the first pass
  // carries (`w1-T1-rerun1`). A re-run's `w1-T1-gatefix` then replaced the failed attempt's ledger entry
  // of the same id (upsertLedgerEntry keeps the old run_id), so the first run's repair tokens vanished
  // and the re-run's were filed under the old run.
  it('w1-T1-gatefix and w1-T1-rerun1-gatefix are two entries', { timeout: SLOW }, async () => {
    const TEST = 'test/a.test.js'
    const VERIFY = `node --test ${TEST}`
    const repo = repoWith({ 'package.json': '{ "name": "a", "private": true, "type": "module" }\n', 'src/a.js': 'export const a = 1\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['src/a.js', TEST], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'bugfix', test_seam: 'a exported from src/a.js' } as never]),
      worker: req => {
        writeText(join(req.cwd, 'src/a.js'), `export const a = 1 // ${req.agentRunId}\n`)
        writeText(join(req.cwd, TEST), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { a } from '../src/a.js'\n\ntest('a is one', () => assert.equal(a, 1))\n")
        return { packet: { status: 'DONE', files_changed: ['src/a.js', TEST], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: '' } }
      },
    })
    const first = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(first.result.reason).toMatch(/^BUGFIX_TEST_PASSED_ON_BASE: T1:/)
    const second = await engineFor(repo, transport, []).rerunFailed()
    expect(second.status).toBe('FAILED')
    const ids = second.board.agent_ledger.map(entry => entry.agent_run_id)
    expect(ids).toEqual(expect.arrayContaining(['w1-T1', 'w1-T1-gatefix', 'w1-T1-rerun1', 'w1-T1-rerun1-gatefix']))
    const runOf = new Map(second.board.agent_ledger.map(entry => [entry.agent_run_id, entry.run_id]))
    expect(runOf.get('w1-T1-rerun1-gatefix')).toBe(runOf.get('w1-T1-rerun1'))
    expect(runOf.get('w1-T1-gatefix')).toBe(runOf.get('w1-T1'))
  })
})

describe('7. fail-fast: a task cancelled by a sibling stop starts no repair pass', () => {
  // Fail-fast aborts only the sibling's slot controller; every repair guard checked the run's own
  // controller. A sibling still in its post-worker gates when another task failed went on into a
  // 4-turn gate repair after the wave had already stopped.
  it('T1 fails while T2 is in its slow verify: T2 gets no -gatefix', { timeout: SLOW }, async () => {
    const TEST = 'test/b.test.js'
    const VERIFY = `sleep 2 && node --test ${TEST}`
    const repo = repoWith({ 'package.json': '{ "name": "ab", "private": true, "type": "module" }\n', 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [
        cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }),
        { ...cand('T2', { edit_targets: ['src/b.js', TEST], verify_cmd: VERIFY }), task_mode: 'bugfix', test_seam: 'b exported from src/b.js' } as never,
      ]),
      worker: async req => {
        const id = (req.task as TaskPacket).task_id
        if (id === 'T1') {
          await new Promise(resolve => setTimeout(resolve, 800))
          return { outcome: 'FAILED', finalText: 'cannot do it' }
        }
        writeText(join(req.cwd, 'src/b.js'), `export const b = 1 // ${req.agentRunId}\n`)
        writeText(join(req.cwd, TEST), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { b } from '../src/b.js'\n\ntest('b is one', () => assert.equal(b, 1))\n")
        return { packet: { status: 'DONE', files_changed: ['src/b.js', TEST], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: '' } }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason, `${transport.calls.map(call => call.agentRunId).join(',')}\n${run.board.decisions.map(item => item.decision).join('\n')}`).toMatch(/^WORKER_FAILED: w1-T1/)
    expect(transport.calls.map(call => call.agentRunId)).not.toContain('w1-T2-gatefix')
  })
})

describe('8. calledSignatureWindows: the whole signature of every callable declaration form', () => {
  // v0.1.17 run 25 added these windows so a test sees computeHealth($site, $disabledSignals). The
  // window ended at the first line holding any ')', so a default value like `new Site()` cut it before
  // the parameter it exists for; `static public` / `final public` / `abstract public`, Python methods
  // and `async def`, and `export default` / `export const f = (` were never found.
  const lines = (text: string, window: { start: number; end: number }) => text.split('\n').slice(window.start - 1, window.end).join('\n')
  const far = Array.from({ length: 200 }, (_, index) => `    // filler ${index}`).join('\n')

  it('PHP: a default value with parentheses does not end the window; modifiers in any order', () => {
    const php = ['<?php', 'class SiteHealthService', '{', far, '    public function computeHealth(', '        Site $site = new Site(),', '        array $disabledSignals = []', '    ): array {', '        return [];', '    }', far, '    final public static function make(int $a): self { return new self(); }', '    abstract public function probe(Site $site): array;', '    static public function legacy(', '        $a,', '    ) {}', '}'].join('\n')
    const tests = '$svc->computeHealth($site, ["application_health"]); SiteHealthService::make(1); $svc->probe($site); SiteHealthService::legacy(2);'
    const windows = calledSignatureWindows('app/Services/SiteHealthService.php', php, [{ start: 1, end: 3 }], [tests])
    const texts = windows.map(window => lines(php, window))
    expect(texts.find(text => text.includes('computeHealth'))).toContain('array $disabledSignals = []')
    expect(texts.find(text => text.includes('computeHealth'))).toContain('): array {')
    expect(texts.some(text => text.includes('function make('))).toBe(true)
    expect(texts.some(text => text.includes('function probe('))).toBe(true)
    expect(texts.find(text => text.includes('function legacy('))).toContain('    ) {}')
  })

  it('Python: methods and async def, a multi-line signature up to its closing parenthesis', () => {
    const py = ['class Health:', far.replace(/\/\//g, '#'), '    async def compute(', '        self,', '        site: Site = Site(),', '        disabled: list[str] | None = None,', '    ) -> dict:', '        return {}', ''].join('\n')
    const windows = calledSignatureWindows('app/health.py', py, [{ start: 1, end: 1 }], ['await health.compute(site, ["x"])'])
    expect(windows).toHaveLength(1)
    expect(lines(py, windows[0] as { start: number; end: number })).toContain('    ) -> dict:')
  })

  it('TS/JS: export default function and exported arrow functions', () => {
    const ts = [far, 'export default function render(opts: Opts = defaults()): string {', '  return ""', '}', 'export const clamp = (x: number, cap: number = max()): number => Math.min(x, cap)', ''].join('\n')
    const windows = calledSignatureWindows('src/render.ts', ts, [{ start: 1, end: 1 }], ['render({}); clamp(9, 5)'])
    const texts = windows.map(window => lines(ts, window))
    expect(texts.some(text => text.includes('function render('))).toBe(true)
    expect(texts.some(text => text.includes('const clamp = ('))).toBe(true)
  })
})

describe('9. re-anchoring: a slice no hunk touched keeps its exact range, label or not', () => {
  // reanchorEditSlices replaced any slice whose label names one declaration with that declaration's
  // whole span whenever the file had any hunk, even one far below the slice: a 21-line slice inside a
  // 400-line method became 400 lines (charged and injected), a slice over a method plus its helpers
  // shrank to the method.
  const body = Array.from({ length: 398 }, (_, index) => `  const v${index} = x + ${index}`).join('\n')
  const text = ['// header', ...Array.from({ length: 298 }, (_, index) => `// filler ${index}`), 'export function computeHealth(x) {', body, '}', ...Array.from({ length: 1400 }, (_, index) => `// tail ${index}`), ''].join('\n')
  const at = text.split('\n').indexOf('export function computeHealth(x) {') + 1
  const slice = { start_line: at + 220, end_line: at + 240, label: 'computeHealth' }

  it('a hunk 1,300 lines below: the slice stays put', () => {
    const hunks = parseHunks('@@ -2000,0 +2001,2 @@\n+a\n+b\n')
    const after = reanchorEditSlices({ 'src/health.js': [slice] }, () => hunks, () => text.replace('// tail 1300\n', '// tail 1300\na\nb\n'), () => text.split('\n').length - 1)
    expect(after.slices['src/health.js']).toEqual([slice])
    expect(after.drift).toEqual([])
  })

  it('a hunk above: the slice shifts by its delta, keeping its length', () => {
    const hunks = parseHunks('@@ -10,0 +11,3 @@\n+a\n+b\n+c\n')
    const after = reanchorEditSlices({ 'src/health.js': [slice] }, () => hunks, () => text, () => text.split('\n').length - 1)
    expect(after.slices['src/health.js']).toEqual([{ ...slice, start_line: slice.start_line + 3, end_line: slice.end_line + 3 }])
  })
})

describe('10. Python editable installs: verify imports the worktree\'s source, not the main checkout\'s', () => {
  // Reproduced with pip 26 + setuptools (scratch repo, src layout, `pip install -e .`): a worktree
  // borrowing the main checkout's .venv by symlink ran `.venv/bin/pytest` against the MAIN checkout's
  // src/ (the __editable__.*.pth holds its absolute path): a correct fix still failed `assert 0 == 4`,
  // a red check proves nothing, and no mutant in the worktree can ever be killed. `uv sync` and
  // `poetry install` make the same editable install by default.
  function venvRepo(): { repo: string; wt: string } {
    const root = tempDir()
    const repo = join(root, 'repo')
    const wt = join(root, 'wt')
    const site = join(repo, '.venv', 'lib', 'python3.12', 'site-packages')
    mkdirSync(site, { recursive: true })
    mkdirSync(join(repo, 'src', 'calc'), { recursive: true })
    mkdirSync(join(repo, 'libs', 'shared', 'shared'), { recursive: true })
    writeFileSync(join(repo, 'pyproject.toml'), '[project]\nname = "calc"\n')
    writeFileSync(join(site, '__editable__.calc-0.1.0.pth'), `${join(repo, 'src')}\n`)
    writeFileSync(join(site, 'distutils-precedence.pth'), "import os; var = 'SETUPTOOLS_USE_DISTUTILS'\n")
    writeFileSync(join(site, 'outside.pth'), '/usr/lib/python3/dist-packages\n')
    writeFileSync(join(site, '__editable___shared_0_1_finder.py'), `MAPPING: dict[str, str] = {'shared': '${join(repo, 'libs', 'shared', 'shared')}'}\nNAMESPACES = {}\n`)
    for (const dir of ['src/calc', 'libs/shared/shared']) mkdirSync(join(wt, ...dir.split('/')), { recursive: true })
    symlinkSync(join(repo, '.venv'), join(wt, '.venv'), 'dir')
    return { repo, wt }
  }

  it('maps each editable path under the repo to the worktree, ignoring import lines and outside paths', () => {
    const { repo, wt } = venvRepo()
    expect(toolchainEnv(wt, repo).pythonPath).toEqual([join(wt, 'src'), join(wt, 'libs', 'shared')])
    expect(toolchainEnv(repo, repo).pythonPath).toEqual([])
  })

  it('a verify command sees them first on PYTHONPATH', async () => {
    const { repo, wt } = venvRepo()
    const logPath = join(tempDir(), 'py.log')
    const run = await runDeterministicCommand({ cmd: 'printf %s "$PYTHONPATH"', cwd: wt, logPath, env: { ...process.env, PYTHONPATH: '/already/there' }, ...toolchainEnv(wt, repo) })
    expect(run.exitCode).toBe(0)
    expect(readFileSync(logPath, 'utf8')).toContain(`${join(wt, 'src')}:${join(wt, 'libs', 'shared')}:/already/there`)
  })
})

describe('11. a supervisor whose session died finishes its run instead of crashing on the next event write', () => {
  // supervisor/cli.ts write() is process.stdout.write with no 'error' handler. When Claude Code dies
  // hard (no SIGTERM: a crash, a killed terminal) the event pipe's reader is gone and the next event
  // raises an unhandled EPIPE: the supervisor exits wherever it is, e.g. between a staging merge and
  // the board write that records it, leaving an orphaned board for /swarm-reset.
  const BUNDLE = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
  async function child(guard: boolean): Promise<{ code: number | null; survived: boolean; stderr: string }> {
    const marker = join(tempDir(), 'survived')
    const script = `
      const cli = await import(${JSON.stringify(BUNDLE)})
      if (${guard}) cli.guardStdoutPipe()
      const { writeFileSync } = await import('node:fs')
      await new Promise(resolve => setTimeout(resolve, 300))
      for (let i = 0; i < 50; i++) { process.stdout.write('{"type":"PROGRESS"}\\n'); await new Promise(resolve => setTimeout(resolve, 10)) }
      writeFileSync(${JSON.stringify(marker)}, 'yes')`
    const proc = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    proc.stderr.on('data', chunk => (stderr += String(chunk)))
    proc.stdout.destroy()
    const code = await new Promise<number | null>(resolve => proc.on('exit', resolve))
    return { code, survived: existsSync(marker), stderr }
  }

  it('without the guard the child dies of EPIPE (the reproduction)', { timeout: SLOW }, async () => {
    const bare = await child(false)
    expect(bare.survived).toBe(false)
    expect(bare.stderr).toMatch(/EPIPE/)
  })

  it('guardStdoutPipe: writes after the reader is gone are dropped and the process finishes', { timeout: SLOW }, async () => {
    const guarded = await child(true)
    expect(guarded.stderr).toBe('')
    expect(guarded.survived).toBe(true)
    expect(guarded.code).toBe(0)
  })
})

describe('12. Python symbol spans: a black-formatted signature and a column-0 comment do not end a function', () => {
  // buildSymbolMap ended a Python symbol at the first non-blank line indented at or below its def:
  // black puts a multi-line signature's `) -> int:` at the def's indent, so the body was lost, and a
  // column-0 comment inside a top-level function cut it too. These spans size turn-limit windows and
  // the Symbol Map.
  it('def foo(\\n    a,\\n) -> int: keeps its body; a # comment at column 0 does not end it', () => {
    const py = ['import os', '', 'def foo(', '    a,', '    b: int = len(""),', ') -> int:', '    x = a + b', '# a note at column 0', '    return x', '', '', 'def bar():', '    return 1', ''].join('\n')
    const map = buildSymbolMap('app/calc.py', py)
    expect(map.symbols.find(symbol => symbol.name === 'foo')).toMatchObject({ start: 3, end: 9 })
    expect(map.symbols.find(symbol => symbol.name === 'bar')).toMatchObject({ start: 12, end: 13 })
  })
})

describe('13. a turn-limit continuation never starts above 65,000 tokens of context', () => {
  // The 4-turn re-measure admits up to 120,000 - (4 x 8,144 + 8,000) = 79,424 tokens of starting
  // context, so a continuation could start past 65k before its first turn. Observed 4-turn repair
  // passes (10, mightybox history) measured 29.4k-46.5k and peaked 25.3k-37.4k, each below its start.
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  const BIG = 'src/big.js'
  const TESTS = 'test/big.test.js'
  const VERIFY = 'node --test test/*.test.js'
  const big = "export function f450(x) {\n  return x + 450\n}\n"
  const pad = (n: number) => Array.from({ length: 260 }, (_, index) => `  assert.ok(true, 'a long padding assertion line that keeps test ${n} large enough ${index}')`).join('\n')
  const head = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport * as m from '../src/big.js'\n\n"
  const gap = (n: number) => Array.from({ length: 100 }, (_, index) => `test('gap ${n}.${index}', () => { assert.ok(true) })\n`).join('')
  const tests = `${head}${Array.from({ length: 5 }, (_, n) => `test('f450 case ${n}', () => {\n${pad(n)}\n  assert.equal(m.f450(1), 451)\n})\n${gap(n)}`).join('\n')}${gap(5)}${gap(6)}`
  const testLines = tests.split('\n').length - 1

  it('the oversized window is refused with a reason, not admitted at up to 79,424', { timeout: SLOW }, async () => {
    const inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [BIG, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'f450()', edit_slices: { [TESTS]: [{ start_line: 1, end_line: 4, label: 'header' }, { start_line: testLines - 20, end_line: testLines + 1, label: 'eof' }] } } as never]),
      worker: req => {
        writeText(join(req.cwd, BIG), big.replace('x + 450', 'x * 2'))
        return { outcome: 'FAILED', finalText: 'Now let me update the old test.' }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest) => ({ ...(await inner.runAgent(request)), ...(request.role === 'sonnet_coder' ? { error: MAX_TURNS } : {}) }) }
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: tests })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]), { constraints: ['allow_breaking_test_edits: the user asked for this behaviour change'] })
    const run = await runMission(repo, mission, transport)
    const decisions = run.board.decisions.map(item => item.decision).join('\n')
    expect(inner.calls.some(call => call.agentRunId.endsWith('-gatefix')), `measured ${run.board.tasks.T1?.measured_initial_tokens}\n${decisions}`).toBe(false)
    expect(decisions).toMatch(/TURN_LIMIT_CONTINUATION w1-T1: .*do not fit one worker \(.*65,000/)
  })
})

describe('14. an inherited seam-scope repair is measured, and its scoped files are not free reads', () => {
  // runGateRepair's inheritedRepairScope added the seam check's upstream file (src/quota.ts) to the
  // repair's edit_targets with no measure call, and preInjectedSpecs listed it as a bare path, so every
  // read of it was free (isPreInjected). Here T2 does not list src/quota.ts as a read-only ref, so the
  // first pass never injected it: the repair must meter its reads and count it against the 65,000 cap.
  const t2NoQuotaRef = () => LIVE.packets.map(packet => (packet.task_id === 'T2' ? { ...packet, read_only_refs: (packet.read_only_refs as string[]).filter(ref => ref !== 'src/quota.ts') } : packet))

  it('a scope that fits: the repair runs, and src/quota.ts (never injected) is a metered read', { timeout: SLOW * 6 }, async () => {
    const { run, transport } = await replay({ packets: t2NoQuotaRef(), repair: repairGood })
    const fix = transport.calls.find(call => call.agentRunId.endsWith('T2-gatefix'))
    expect(fix, `${transport.ids().join(' ')}\n${decisionsOf(run).join('\n')}`).toBeDefined()
    expect((fix?.task as TaskPacket).edit_targets).toContain('src/quota.ts')
    expect(fix?.prompt.userMessage).not.toContain('<file path="src/quota.ts"')
    expect(isPreInjected(fix?.preInjected ?? [], 'src/quota.ts', 1, 3)).toBe(false)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('a scope whose files push the repair past 65,000 tokens is refused with a reason, and no repair pass runs', { timeout: SLOW * 6 }, async () => {
    // T1 leaves src/quota.ts at ~70,000 pessimistic tokens (a long header comment): T2 never reads it,
    // so T2 fits; the scoped repair would start above the cap.
    const pad = `// ${'quota policy notes, kept for the auditors who read this file line by line. '.repeat(25)}\n`.repeat(70)
    const t1 = (req: AgentTransportRequest) => {
      const done = applyT1(req)
      const path = join(req.cwd, 'src/quota.ts')
      writeText(path, `${pad}${readFileSync(path, 'utf8')}`)
      return done
    }
    const { run, transport } = await replay({ packets: t2NoQuotaRef(), t1, repair: repairGood })
    const decisions = decisionsOf(run)
    expect(transport.ids().some(id => id.endsWith('T2-gatefix')), decisions.join('\n')).toBe(false)
    expect(decisions.join('\n')).toMatch(/GATE_REPAIR w2-T2-gatefix: refused: the repair scope .*src\/quota\.ts.* (65,000|MUST_SPLIT)/)
    expect(run.result.status).toBe('FAILED')
  })
})

describe('15. the free-read list is exactly what turn 1 injected, as measure-task charged it', () => {
  // preInjectedSpecs (prompts.ts) rebuilt the list from the packet: it dropped a ranged read-only ref on
  // a sliced edit target (slicedReadRanges) and the called-signature windows (calledSignatureWindows),
  // both injected and charged by measure-task, so a read_slice of them was metered again as unplanned.
  const BIG = 'src/big.js'
  const TESTS = 'test/big.test.js'
  const fn = (index: number) => `/** Signal ${index}: a scaled reading. */\nexport function f${index}(x) {\n  return x + ${index}\n}\n`
  const big = Array.from({ length: 900 }, (_, index) => fn(index + 1)).join('\n')
  const lineOfFn = (name: string) => big.split('\n').findIndex(line => line.startsWith(`export function ${name}(`)) + 1
  const tests = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport * as m from '../src/big.js'\n\ntest('f450', () => assert.equal(m.f450(1), 451))\ntest('f700', () => assert.equal(m.f700(1), 701))\n"

  it('read ranges and signature windows on a sliced target are free reads; nothing else is', async () => {
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: tests })
    const at = lineOfFn('f450')
    const manifest = { ...cand('T1', { edit_targets: [BIG, TESTS], read_only_refs: [`${BIG}:100-110`], verify_cmd: 'node --test test/*.test.js' }), edit_slices: { [BIG]: [{ start_line: at - 1, end_line: at + 2, label: 'f450' }] } }
    const receipt = (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict).toBe('ADMIT')
    const charged = receipt.largest_first_breakdown.filter(piece => ['edit_target', 'edit_slice', 'read_only_ref'].includes(piece.kind) && !piece.spec.startsWith('(') && !piece.spec.startsWith('<')).map(piece => piece.spec).sort()
    const files = loadInjectedFiles(repo.root, repo.git('rev-parse', 'HEAD'), manifest as never)
    const free = preInjectedOf(files)
    expect([...free].sort()).toEqual(charged)
    // The signature window of f700 (called by the test, far from the slice) and the 100-110 read range.
    const f700 = lineOfFn('f700')
    expect(free.some(spec => spec.startsWith(`${BIG}:`) && Number(spec.split(':')[1]?.split('-')[0]) <= f700 && f700 <= Number(spec.split('-')[1]))).toBe(true)
    expect(isPreInjected(free, BIG, 100, 110)).toBe(true)
    expect(isPreInjected(free, BIG, f700, f700)).toBe(true)
    expect(isPreInjected(free, BIG, 2_000, 2_010)).toBe(false)
  })
})

describe('16. a run saves its terminal event, so a session restarted under it wakes Main Chat with the real event', () => {
  // A restarted session reattaches to a live supervisor (hooks/register.ts reattach, tests/mod-shell
  // "v0.1.18 a session restarted ..."). The terminal event (proof summary, commits, staging line) only
  // went down the event pipe of the session that died; the new one could only guess it from the board.
  it('the CLI run writes .swarm/terminal-event.json with the board run_id and the DONE event it emitted', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/a.ts' }]))
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]) })
    const file = join(tempDir(), 'mission.json')
    writeFileSync(file, JSON.stringify(mission))
    const lines: string[] = []
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => (lines.push(String(chunk)), true))
    let code: number
    try {
      code = await main(['run', '--repo', repo.root, '--mission', file, '--offline-fallback'], { transport, cacheStaggerMs: 0, handleSignals: false })
    } finally {
      out.mockRestore()
    }
    expect(code, lines.join('')).toBe(0)
    const emitted = lines.join('').split('\n').filter(line => line.startsWith('{"')).map(line => JSON.parse(line) as { type?: string }).filter(event => event.type === 'DONE')
    expect(emitted).toHaveLength(1)
    const saved = JSON.parse(readFileSync(join(repo.root, '.swarm', 'terminal-event.json'), 'utf8')) as { run_id: string | null; event: unknown }
    expect(saved.run_id).toBe(readBoard(repo.root).run_id)
    expect(saved.run_id).not.toBeNull()
    expect(saved.event).toEqual(emitted[0])
  })
})

describe('17. board lock liveness: a reused pid does not keep a dead lock held; a contender never removes a live lock', () => {
  // board-store judgeLock was a bare kill(pid, 0): once a dead holder's pid is reused by another
  // process, the lock reads "held" for ever (BOARD_LOCK_TIMEOUT on every write). breakStaleLock
  // renamed the lock aside to check it: while it was aside, a third contender could create a fresh
  // lock, the link-back then failed, and the live lock it had renamed was deleted.
  const startTicksOf = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.split(' ')[19])
  const sleeper = async () => {
    const proc = spawn('sleep', ['30'], { stdio: 'ignore' })
    await new Promise(resolve => setTimeout(resolve, 50))
    return proc
  }
  const deadPid = async () => {
    const proc = spawn('true', [], { stdio: 'ignore' })
    await new Promise(resolve => proc.on('exit', resolve))
    return proc.pid as number
  }
  const lockText = (pid: number, token: string, extra: Record<string, unknown> = {}) => `${JSON.stringify({ pid, token, acquired_at_ms: Date.now(), ...extra })}\n`

  it.runIf(existsSync('/proc/self/stat'))('a lock whose pid now runs another process (a different start time) is stale; the same process keeps it held', async () => {
    const repo = repoWith()
    const proc = await sleeper()
    try {
      const pid = proc.pid as number
      mkdirSync(join(repo.root, '.swarm'), { recursive: true })
      writeFileSync(boardLockPath(repo.root), lockText(pid, 'a'.repeat(32), { start_ticks: startTicksOf(pid) - 1 }))
      const lock = await acquireBoardLock(repo.root, { lockTimeoutMs: 300 })
      expect(lock.release()).toBe(true)
      writeFileSync(boardLockPath(repo.root), lockText(pid, 'a'.repeat(32), { start_ticks: startTicksOf(pid) }))
      await expect(acquireBoardLock(repo.root, { lockTimeoutMs: 300 })).rejects.toMatchObject({ code: 'BOARD_LOCK_TIMEOUT' })
    } finally {
      proc.kill()
    }
  })

  it('three contenders: one that judged an older lock stale never deletes the live lock that replaced it', async () => {
    const repo = repoWith()
    mkdirSync(join(repo.root, '.swarm'), { recursive: true })
    const path = boardLockPath(repo.root)
    const stale = lockText(await deadPid(), 'b'.repeat(32))
    const live = lockText(process.pid, 'c'.repeat(32))
    const third = lockText(process.pid, 'd'.repeat(32))
    writeFileSync(path, live)
    // B read the dead holder's lock (stale) just before C replaced it with C's live lock.
    let first = true
    fsHooks.read = file => (file === path && first ? ((first = false), stale) : undefined)
    const removed: string[] = []
    fsHooks.beforeRemove = file => {
      if (file === path) removed.push(fsHooks.original?.(path) ?? '')
    }
    // A third contender D creates the lock whenever the path is empty.
    fsHooks.afterRename = from => {
      if (from === path) writeFileSync(path, third, { flag: 'wx' })
    }
    try {
      await expect(acquireBoardLock(repo.root, { lockTimeoutMs: 200 })).rejects.toMatchObject({ code: 'BOARD_LOCK_TIMEOUT' })
    } finally {
      fsHooks.read = undefined
      fsHooks.beforeRemove = undefined
      fsHooks.afterRename = undefined
    }
    expect(removed.filter(text => text !== stale)).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(live)
  })
})

describe('18. a reset never archives under a supervisor that is still finishing', () => {
  // archiveTerminalBoard skipped the liveness check once the board status was terminal. The engine
  // writes that status in finish/finishStopped, then still saves its ledger, writes report.html and
  // removes _staging (supervise's finally). A /swarm-reset, or a new run from another session, in
  // that window archived under it, and its teardownStagingWorktree could remove the NEW run's _staging.
  it('a terminal board whose supervisor (pid and start time) still runs is refused SUPERVISOR_FINISHING; a reused pid is not', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/a.ts' }]))
    const run = await runMission(repo, mission, new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]) }))
    expect(run.result.status).toBe('DONE')
    // The run's very last step released the board: nothing names its (finished) supervisor.
    expect(readBoard(repo.root).supervisor_pid).toBeUndefined()
    const proc = spawn('sleep', ['30'], { stdio: 'ignore' })
    await new Promise(resolve => setTimeout(resolve, 50))
    try {
      const pid = proc.pid as number
      const ticks = existsSync('/proc/self/stat') ? Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.split(' ')[19]) : undefined
      // The supervisor wrote DONE and is still in its finally (ledger, report, staging teardown).
      await updateBoard(repo.root, draft => {
        draft.supervisor_pid = pid
        if (ticks !== undefined) draft.supervisor_start_ticks = ticks
      })
      mkdirSync(stagingWorktreePath(repo.root), { recursive: true })
      await expect(archiveTerminalBoard(repo.root)).rejects.toMatchObject({ code: 'SUPERVISOR_FINISHING' })
      expect(boardExists(repo.root)).toBe(true)
      expect(existsSync(stagingWorktreePath(repo.root))).toBe(true)
      if (ticks !== undefined) {
        // The pid now runs another process (a different start time): the board is archived.
        await updateBoard(repo.root, draft => {
          draft.supervisor_start_ticks = ticks - 1
        })
        expect((await archiveTerminalBoard(repo.root)).archived).toBe(true)
      }
    } finally {
      proc.kill()
    }
  })
})

describe('19. re-runs and resumes: one re-run at a time, and never a second supervisor on a live board', () => {
  // rerunFailed checked the status and "already re-run" on a readBoard outside the lock, then rewound
  // under it: two /approve re-runs at once both passed the check and both rewound and ran. runFromBoard
  // accepted an APPROVED / WAVE_ROLLOVER board with no liveness check, so a resume from another session
  // between waves ran a second supervisor over a live one.
  const failedOnce = async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    let fail = true
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
      worker: req => {
        if (fail) return { outcome: 'FAILED', finalText: 'verify still red' } as never
        writeText(join(req.cwd, 'src/a.js'), "export const a = 'done'\n")
        return { packet: { status: 'DONE', files_changed: ['src/a.js'], verify: { cmd: 'true', exit_code: 0, passed: true, summary: 'ok' }, notes: '' } }
      },
    })
    const first = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)
    expect(first.result.status).toBe('FAILED')
    fail = false
    return { repo, transport }
  }

  it('two re-runs started together: exactly one rewinds and runs, the other is refused RERUN_NOT_ALLOWED', { timeout: SLOW * 2 }, async () => {
    const { repo, transport } = await failedOnce()
    const outcomes = await Promise.allSettled([engineFor(repo, transport, []).rerunFailed(), engineFor(repo, transport, []).rerunFailed()])
    const board = readBoard(repo.root)
    expect(board.decisions.filter(item => item.decision.startsWith('RERUN ')).length, board.decisions.map(item => item.decision).join('\n')).toBe(1)
    expect(outcomes.filter(item => item.status === 'rejected').map(item => (item as PromiseRejectedResult).reason?.code)).toEqual(['RERUN_NOT_ALLOWED'])
  })

  it('a resume of a board whose supervisor is alive in another process is refused ALREADY_RUNNING', { timeout: SLOW }, async () => {
    const { repo, transport } = await failedOnce()
    const proc = spawn('sleep', ['30'], { stdio: 'ignore' })
    await new Promise(resolve => setTimeout(resolve, 50))
    try {
      // Between waves, as a live supervisor leaves it: APPROVED, wave 0, its pid on the board.
      await updateBoard(repo.root, draft => {
        draft.status = 'APPROVED'
        draft.wave_number = 0
        const wave = draft.waves[0]
        if (wave !== undefined) wave.phase = 'QUEUED'
        delete draft.escalation
        draft.supervisor_pid = proc.pid as number
        delete draft.supervisor_start_ticks
      })
      await expect(engineFor(repo, transport, []).runFromBoard()).rejects.toMatchObject({ code: 'ALREADY_RUNNING' })
      expect(readBoard(repo.root).supervisor_pid).toBe(proc.pid)
    } finally {
      proc.kill()
    }
  })
})

describe('20. a terminal reset leaves no worker worktree or branch for the next run of the same mission', () => {
  // worktree-manager createWorkerWorktree refuses WORKER_BRANCH_EXISTS / WORKER_WORKTREE_EXISTS. A
  // worker the run left behind (a supervisor killed after writing its terminal status) survived
  // archiveTerminalBoard, which removed only _staging, so the same mission's next run stopped on it.
  it('a FAILED run, archived, then the same mission again: the next run starts its worker', { timeout: SLOW * 2 }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    let fail = true
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
      worker: req => {
        if (fail) return { outcome: 'FAILED', finalText: 'verify still red' } as never
        writeText(join(req.cwd, 'src/a.js'), "export const a = 'done'\n")
        return { packet: { status: 'DONE', files_changed: ['src/a.js'], verify: { cmd: 'true', exit_code: 0, passed: true, summary: 'ok' }, notes: '' } }
      },
    })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }]))
    const first = await runMission(repo, mission, transport)
    expect(first.result.status).toBe('FAILED')
    const left = { branches: repo.git('branch', '--list', 'swarm-wt/*').trim(), worktrees: existsSync(join(repo.root, '.swarm', 'wt')) ? readdirSync(join(repo.root, '.swarm', 'wt')) : [] }
    // A supervisor killed after it wrote FAILED leaves its worker: recreate one the way the engine does.
    repo.git('worktree', 'add', '--quiet', '-b', workerBranchName(first.board.mission.mission_id, 'w1-T1'), workerWorktreePath(repo.root, 'w1-T1'), 'HEAD')
    expect((await archiveTerminalBoard(repo.root)).archived).toBe(true)
    fail = false
    const second = await runMission(repo, mission, transport)
    expect(second.result.status, `${second.result.reason} (left by the FAILED run itself: ${JSON.stringify(left)})`).toBe('DONE')
    expect(repo.git('branch', '--list', 'swarm-wt/*').trim()).toBe('')
  })
})

describe('21. calledSignatureWindows: TS/JS class methods, and the class the test uses', () => {
  // SIGNATURE_DECLARATIONS knew PHP `public function`, exported JS/TS functions and Python `def`, but
  // no TS/JS class method, so a test calling `service.computeHealth(site, disabled)` saw no signature.
  // And a method name declared in two classes of one file injected both, the wrong class's included.
  const lineOf = (text: string, needle: string) => text.split('\n').findIndex(line => line.includes(needle)) + 1
  const far = (n: number) => Array.from({ length: n }, (_, index) => `  // filler ${index}`).join('\n')

  it('a TS class method: the implementation (parens closed, then `{` or `: Type {`), never an overload ending in `;`', () => {
    const src = [
      'export class HealthService {',
      far(40),
      '  computeHealth(site: Site): Health;',
      '  computeHealth(site: Site, disabled: string[]): Health;',
      '  async computeHealth(',
      '    site: Site,',
      '    disabled: string[] = [],',
      '  ): Promise<Health> {',
      '    if (disabled.length > 0) {',
      '      return this.partial(site)',
      '    }',
      '    return this.full(site)',
      '  }',
      far(40),
      '  private partial(site: Site) {',
      '    return {}',
      '  }',
      '}',
      '',
    ].join('\n')
    const test = "import { HealthService } from '../src/health'\ntest('x', () => { new HealthService().computeHealth(site, ['app']) })\n"
    const windows = calledSignatureWindows('src/health.ts', src, [{ start: 1, end: 3 }], [test])
    const impl = lineOf(src, 'async computeHealth(')
    expect(windows).toEqual([{ start: impl, end: impl + 3 }])
    // A method the test never calls, and the `if (` / `return this.` lines, are no declaration.
    expect(calledSignatureWindows('src/health.ts', src, [{ start: 1, end: 3 }], ["test('y', () => partial())\n"])).toEqual([])
  })

  it('a JS class method ending `) {` is found; its body statements are not', () => {
    const src = `export class Repo {\n${far(30)}\n  save(record, options = { force: false }) {\n    validate(record)\n    return this.store.put(record)\n  }\n}\n`
    const windows = calledSignatureWindows('src/repo.js', src, [{ start: 1, end: 2 }], ["repo.save(row)\nvalidate(x)\n"])
    expect(windows).toEqual([{ start: lineOf(src, 'save(record'), end: lineOf(src, 'save(record') }])
  })

  it('two classes declare run(): only the class the test uses is injected (PHP and TS)', () => {
    const php = `<?php\nclass Alpha\n{\n${far(30)}\n    public function run($x)\n    {\n        return $x;\n    }\n}\n\nclass Beta\n{\n${far(30)}\n    public function run($y, $z = null)\n    {\n        return $y;\n    }\n}\n`
    const phpTest = "<?php\n$beta = new Beta();\n$beta->run(1, 2);\n"
    expect(calledSignatureWindows('src/Jobs.php', php, [{ start: 1, end: 1 }], [phpTest])).toEqual([{ start: lineOf(php, 'function run($y'), end: lineOf(php, 'function run($y') }])
    const ts = `export class Alpha {\n${far(30)}\n  run(x: number): number {\n    return x\n  }\n}\n\nexport class Beta {\n${far(30)}\n  run(y: number, z?: number): number {\n    return y\n  }\n}\n`
    const tsTest = "import { Beta } from '../src/jobs'\nnew Beta().run(1, 2)\n"
    expect(calledSignatureWindows('src/jobs.ts', ts, [{ start: 1, end: 1 }], [tsTest])).toEqual([{ start: lineOf(ts, 'run(y'), end: lineOf(ts, 'run(y') }])
    // A test that names neither class keeps every declaration (no guess).
    expect(calledSignatureWindows('src/jobs.ts', ts, [{ start: 1, end: 1 }], ['factory().run(1)\n'])).toHaveLength(2)
  })
})

describe('22. doctor names Python venvs worktrees cannot borrow', () => {
  // dependency-roots MANIFEST_DEPS maps a venv only next to a pyproject.toml, inside the repo. A
  // setup.py-only package's .venv and poetry's venv in its cache dir (virtualenvs.in-project false)
  // are never linked into worktrees, and their editable installs point at the main checkout: verify
  // in a worktree runs without them, or imports the main checkout's source. Doctor said nothing.
  const pythonCheck = (root: string) => runDoctor({ repo: root }).checks.find(check => check.id === 'python_venv')

  it('a setup.py-only package with a .venv, and a poetry project with no in-repo venv, are WARN lines; a pyproject .venv is silent', () => {
    const repo = repoWith({ 'legacy/setup.py': 'from setuptools import setup\nsetup(name="legacy")\n', 'svc/pyproject.toml': '[tool.poetry]\nname = "svc"\n', 'svc/poetry.lock': '# lock\n', 'ok/pyproject.toml': '[project]\nname = "ok"\n' })
    mkdirSync(join(repo.root, 'legacy', '.venv', 'lib'), { recursive: true })
    mkdirSync(join(repo.root, 'ok', '.venv', 'lib'), { recursive: true })
    const check = pythonCheck(repo.root)
    expect(check?.status).toBe('WARN')
    const text = [check?.detail ?? '', ...(check?.issues ?? [])].join('\n')
    expect(text).toMatch(/legacy\/\.venv \(setup\.py, no pyproject\.toml\): not linked into worktrees/)
    expect(text).toMatch(/svc\/pyproject\.toml \(poetry\): no in-repo \.venv/)
    expect(text).not.toContain('ok/')
    const clean = repoWith({ 'pyproject.toml': '[project]\nname = "ok"\n' })
    mkdirSync(join(clean.root, '.venv', 'lib'), { recursive: true })
    expect(pythonCheck(clean.root)).toBeUndefined()
  })
})

describe('23. PLAN_VERIFY_CMD_PREEXISTING_RED names node:test and go failures it can tie to the task', () => {
  // failingTestsOf named PHPUnit classes, pytest files and Jest/Vitest files only. A node:test or go
  // verify already red on the base, on a test the task does not touch, failed open: no plan issue,
  // and the worker spent its turns on a red it could never turn green. Cargo stays unnamed (a failing
  // crate is named only by its "to rerun pass -p" hint, with no tie to a directory without its manifests).
  const probe = (root: string, cmd: string, edit_targets: string[]) => probeVerifyCommands([{ task_id: 'T1', verify_cmd: cmd, contract: 'c', edit_targets }], { cwd: root, cache: new Map(), logDir: tempDir(), missionCorpus: 'Add mul() to the calculator' })

  it('node --test: a red test file the task does not edit is PREEXISTING_RED; editing it is the work', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': '{ "name": "nt", "private": true, "type": "module" }\n', 'src/calc.js': 'export const add = (a, b) => a + b\n', 'test/legacy.test.js': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('legacy', () => assert.equal(1, 2))\n" })
    const red = await probe(repo.root, 'node --test', ['src/calc.js', 'test/calc.test.js'])
    expect(red.map(issue => issue.code)).toEqual(['PLAN_VERIFY_CMD_PREEXISTING_RED'])
    expect(red[0]?.message).toContain('test/legacy.test.js')
    expect(await probe(repo.root, 'node --test', ['src/calc.js', 'test/legacy.test.js'])).toEqual([])
  })

  it.runIf(spawnSync('go', ['version']).status === 0)('go test ./...: a red package the task does not edit is PREEXISTING_RED; a package it edits is the work', { timeout: SLOW }, async () => {
    const repo = repoWith({
      'go.mod': 'module example.com/m\n\ngo 1.21\n',
      'pkg/calc/calc.go': 'package calc\n\nfunc Add(a, b int) int { return a + b }\n',
      'pkg/legacy/legacy_test.go': 'package legacy\n\nimport "testing"\n\nfunc TestLegacy(t *testing.T) { t.Fatal("red on base") }\n',
    })
    const red = await probe(repo.root, 'go test ./...', ['pkg/calc/calc.go', 'pkg/calc/calc_test.go'])
    expect(red.map(issue => issue.code)).toEqual(['PLAN_VERIFY_CMD_PREEXISTING_RED'])
    expect(red[0]?.message).toContain('pkg/legacy/')
    expect(await probe(repo.root, 'go test ./...', ['pkg/legacy/legacy.go', 'pkg/legacy/legacy_test.go'])).toEqual([])
  })
})

describe('23b. the mission-proof check keeps allowing a node:test or go test written first (user decision)', () => {
  it('nameNodeAndGo: false names no node:test file and no go package', () => {
    expect(failingTestsOf('✖ failing tests:\n\ntest at test/a.test.js:3:1\n✖ a (1ms)\n', false)).toEqual([])
    expect(failingTestsOf('✖ failing tests:\n\ntest at test/a.test.js:3:1\n✖ a (1ms)\n')).toEqual(['test/a.test.js'])
  })
})

describe('24. `uv run` in a worker worktree leaves the main checkout\'s venv alone (A9 uv; user decision: UV_NO_SYNC=1)', () => {
  // A worktree borrows the main checkout's .venv (linkWorktreeDependencies symlinks it). `uv run`
  // syncs the project into the venv it uses, so a verify `uv run pytest` in .swarm/wt/<worker>
  // rewrote the main venv's editable __editable__.*.pth from <repo>/src to <worktree>/src: the user's
  // own checkout then imported the worker's code (reproduced by hand with uv 0.11.26).
  const envOf = async (cwd: string) => {
    const logPath = join(tempDir(), 'env.log')
    const run = await runDeterministicCommand({ cmd: 'printf %s "${UV_NO_SYNC:-unset}"', cwd, logPath, env: { ...process.env, UV_NO_SYNC: undefined } })
    expect(run.exitCode).toBe(0)
    return readFileSync(logPath, 'utf8')
  }

  it('a command run in .swarm/wt/* gets UV_NO_SYNC=1; one run in the main checkout keeps its env', async () => {
    const repo = tempDir()
    const wt = join(repo, '.swarm', 'wt', 'w1')
    mkdirSync(wt, { recursive: true })
    expect(await envOf(wt)).toContain('1')
    expect(await envOf(wt)).not.toContain('unset')
    expect(await envOf(repo)).toContain('unset')
  })

  const uvSynced = (() => {
    if (spawnSync('uv', ['--version']).status !== 0) return undefined
    const repo = tempDir()
    writeFileSync(join(repo, 'pyproject.toml'), '[project]\nname = "pkg"\nversion = "0.1.0"\nrequires-python = ">=3.8"\n\n[build-system]\nrequires = ["setuptools>=61"]\nbuild-backend = "setuptools.build_meta"\n\n[tool.setuptools.packages.find]\nwhere = ["src"]\n')
    mkdirSync(join(repo, 'src', 'pkg'), { recursive: true })
    writeFileSync(join(repo, 'src', 'pkg', '__init__.py'), 'X = 1\n')
    // Offline: the spec never downloads; without a cached setuptools it is skipped.
    return spawnSync('uv', ['sync', '--offline', '-q'], { cwd: repo }).status === 0 ? repo : undefined
  })()

  it.runIf(uvSynced !== undefined)('real uv: `uv run` in a worktree sharing the venv leaves the editable .pth pointing at the main checkout', { timeout: SLOW }, async () => {
    const repo = uvSynced as string
    const site = readdirSync(join(repo, '.venv', 'lib'))[0] as string
    const sitePackages = join(repo, '.venv', 'lib', site, 'site-packages')
    const pth = readdirSync(sitePackages).find(name => name.startsWith('__editable__') && name.endsWith('.pth')) as string
    const before = readFileSync(join(sitePackages, pth), 'utf8')
    expect(before).toContain(join(repo, 'src'))
    const wt = join(repo, '.swarm', 'wt', 'w1')
    mkdirSync(join(wt, 'src', 'pkg'), { recursive: true })
    for (const file of ['pyproject.toml', 'uv.lock', 'src/pkg/__init__.py']) writeFileSync(join(wt, file), readFileSync(join(repo, file)))
    symlinkSync(join(repo, '.venv'), join(wt, '.venv'))
    const run = await runDeterministicCommand({ cmd: 'uv run --offline python -c "import pkg"', cwd: wt, logPath: join(tempDir(), 'uv.log'), env: { ...process.env, UV_NO_SYNC: undefined, VIRTUAL_ENV: undefined } })
    expect(run.exitCode).toBe(0)
    expect(readFileSync(join(sitePackages, pth), 'utf8')).toBe(before)
  })
})

describe('25. resume and re-run refuse a staging branch holding a merge the board never recorded (A5c; user decision: refuse)', () => {
  // A supervisor killed between mergeWorkerIntoStaging and the board write leaves a
  // `cswarm(<id>): merge <task>` commit on swarm/<id> whose task is not DONE and whose commit is not
  // in completed_commits. A resume or re-run ran that task again on top of its own unrecorded merge.
  const plantUnrecordedMerge = (repo: ReturnType<typeof repoWith>, taskId: string): string => {
    const board = readBoard(repo.root)
    const ref = `refs/heads/${board.staging_branch}`
    const tip = repo.git('rev-parse', ref)
    const tree = repo.git('rev-parse', `${tip}^{tree}`)
    const side = repo.git('commit-tree', tree, '-p', tip, '-m', 'worker edit')
    const merge = repo.git('commit-tree', tree, '-p', tip, '-p', side, '-m', `cswarm(${board.mission.mission_id}): merge ${taskId} (w1-${taskId})`)
    repo.git('update-ref', ref, merge)
    return merge
  }
  const failedOnce = async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
      worker: () => ({ outcome: 'FAILED', finalText: 'verify still red' }) as never,
    })
    expect((await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)).result.status).toBe('FAILED')
    return { repo, transport }
  }

  it('re-run: refused STAGING_UNRECORDED_MERGE, the board is not rewound', { timeout: SLOW }, async () => {
    const { repo, transport } = await failedOnce()
    const merge = plantUnrecordedMerge(repo, 'T1')
    const refusal = engineFor(repo, transport, []).rerunFailed()
    await expect(refusal).rejects.toMatchObject({ code: 'STAGING_UNRECORDED_MERGE' })
    await expect(refusal).rejects.toThrow(new RegExp(`T1 at ${merge.slice(0, 12)}`))
    const board = readBoard(repo.root)
    expect(board.status).toBe('FAILED')
    expect(board.decisions.some(item => item.decision.startsWith('RERUN '))).toBe(false)
  })

  it('resume: refused STAGING_UNRECORDED_MERGE before any agent; a recorded merge resumes as before', { timeout: SLOW }, async () => {
    const { repo, transport } = await failedOnce()
    const between = async () => updateBoard(repo.root, draft => {
      draft.status = 'APPROVED'
      draft.wave_number = 0
      const wave = draft.waves[0]
      if (wave !== undefined) wave.phase = 'QUEUED'
      delete draft.escalation
      delete draft.supervisor_pid
      delete draft.supervisor_start_ticks
    })
    await between()
    const merge = plantUnrecordedMerge(repo, 'T1')
    const calls = transport.calls.length
    await expect(engineFor(repo, transport, []).runFromBoard()).rejects.toMatchObject({ code: 'STAGING_UNRECORDED_MERGE' })
    expect(transport.calls.length).toBe(calls)
    // Recorded (the board write landed): no refusal on that account.
    await updateBoard(repo.root, draft => {
      draft.completed_commits.push(merge)
    })
    await expect(engineFor(repo, transport, []).runFromBoard()).resolves.toBeDefined()
  })

  // #12 (design §3.2): the merges above are refused because nothing proves them (a side commit by
  // another author). The engine's own merge of the task's own commit is adopted on resume instead.
  it('resume: the engine\'s own unrecorded merge of T1 is adopted; T1 is not run again and the review sees it', { timeout: SLOW }, async () => {
    const { repo, transport } = await failedOnce()
    await updateBoard(repo.root, draft => {
      draft.status = 'APPROVED'
      draft.wave_number = 0
      const wave = draft.waves[0]
      if (wave !== undefined) wave.phase = 'QUEUED'
      delete draft.escalation
      delete draft.supervisor_pid
      delete draft.supervisor_start_ticks
    })
    const board = readBoard(repo.root)
    const missionId = board.mission.mission_id
    const task = loadVerifiedPackets(repo.root, board).packets.find(packet => packet.task_id === 'T1') as TaskPacket
    await initStagingWorktree(repo.root, missionId, board.base_commit, { reuseExisting: true })
    const worker = await createWorkerWorktree(repo.root, missionId, task.worker_id)
    writeText(join(worker.worktreePath, 'src/a.js'), "export const a = 'adopted7x'\n")
    await commitWorkerEditTargets(repo.root, missionId, task)
    const merged = await mergeWorkerIntoStaging(repo.root, missionId, task)
    const merge = merged.ok ? merged.mergedCommit : ''
    const calls = transport.calls.length
    await expect(engineFor(repo, transport, []).runFromBoard()).resolves.toBeDefined()
    const after = readBoard(repo.root)
    expect(after.tasks.T1?.status).toBe('DONE')
    expect(after.completed_commits).toContain(merge)
    const resumed = transport.calls.slice(calls)
    expect(resumed.filter(call => call.role !== 'opus_reviewer' && call.role !== 'opus_orchestrator')).toEqual([])
    const reviews = resumed.filter(call => call.role === 'opus_reviewer')
    expect(reviews.length).toBeGreaterThan(0)
    // Its wave diff (not only the cumulative one) holds the adopted merge: the wave is reviewed from its start.
    const waveDiffBytes = Number(/current_wave_diff_bytes\\*":(\d+)/.exec(JSON.stringify(reviews[0]?.prompt))?.[1])
    expect(waveDiffBytes).toBeGreaterThan(0)
  })
})
