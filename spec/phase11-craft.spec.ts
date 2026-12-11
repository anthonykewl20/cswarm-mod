// Phase 11 (FEAT-30): the hidden engineering-craft skill, task_mode / test_seam on task packets,
// the dual-axis review gate and the mechanical anti-slacking checks. No model and no network.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { TEST_SEAM_MAX_CHARS, computeEffectiveReviewVerdict, reviewFailureReasons, taskModeOf, validateEvalSuite, validateReviewPacket, validateTaskPacket } from '../shared/schemas'
import type { ReviewPacket, TaskPacket } from '../shared/schemas'
import {
  EditVerifyTracker,
  addedLinesOfDiff,
  addedLinesOfNewFile,
  anchorPermitsPlaceholders,
  detectVacuousVerify,
  isTestRunnerCommand,
  isUnverifiedFinalEdit,
  scanStubMarkers,
} from '../supervisor/anti-slack'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { scanSkillMd } from '../supervisor/code-review-check'
import { parseCandidate } from '../supervisor/measure-task'
import { ORCHESTRATOR_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT, buildHaikuGruntPrompt, buildSonnetCoderPrompt, loadInjectedFiles } from '../supervisor/prompts'
import { applyMechanicalOverrides } from '../supervisor/swarm-engine'
import { ENGINEERING_CRAFT, TIER_SYSTEM_PROMPTS, engineeringCraftBlock, taskModeLine } from '../supervisor/tier-prompts'
import { SdkAgentTransport } from '../supervisor/transport'
import type { AgentTransportRequest, SdkQueryFn } from '../supervisor/transport'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, ofType, planVia, repoWith, reviewPacket, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, PLUGIN_ROOT, stripClock } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const SKILL = join(PLUGIN_ROOT, 'skills', 'engineering-craft')

// ---------------------------------------------------------------------------------------------
// The hidden skill

describe('engineering-craft skill', () => {
  const text = readFileSync(join(SKILL, 'SKILL.md'), 'utf8')

  it('is hidden from Main Chat, under 60 lines, and passes the SKILL.md audit', () => {
    expect(text.split('\n').length).toBeLessThan(60)
    expect(text).toMatch(/^---\nname: engineering-craft\n/)
    expect(text).toContain('\ndisable-model-invocation: true\n')
    expect(text).toContain('\nuser-invocable: false\n')
    expect(scanSkillMd('skills/engineering-craft/SKILL.md', text)).toEqual([])
    const visible = `---\nname: x\ndescription: Rules. Used by the cswarm supervisor only.\n---\n`
    expect(scanSkillMd('s.md', visible).map(item => item.message)).toEqual(['an orchestrator-only skill needs disable-model-invocation: true', 'an orchestrator-only skill needs user-invocable: false'])
  })

  it('ships 4 valid eval cases', () => {
    const suite = JSON.parse(readFileSync(join(SKILL, 'evals', 'evals.json'), 'utf8')) as { skill_name: string; evals: unknown[]; metadata: { skill_version: string } }
    const check = validateEvalSuite(suite)
    expect(check.ok ? [] : check.errors).toEqual([])
    expect(suite.skill_name).toBe('engineering-craft')
    expect(suite.metadata.skill_version).toBe('0.1.0')
    expect(suite.evals).toHaveLength(5)
  })

  it('is preloaded byte-identically into the coder and reviewer system prompts only', () => {
    expect(ENGINEERING_CRAFT).toBe(engineeringCraftBlock(text))
    expect(ENGINEERING_CRAFT.startsWith('<engineering-craft>\n# Engineering craft\n')).toBe(true)
    expect(ENGINEERING_CRAFT).not.toContain('disable-model-invocation')
    expect(engineeringCraftBlock(text.replace(/\n/g, '\r\n'))).toBe(ENGINEERING_CRAFT)
    expect(TIER_SYSTEM_PROMPTS.sonnet).toContain(ENGINEERING_CRAFT)
    expect(REVIEWER_SYSTEM_PROMPT).toContain(ENGINEERING_CRAFT)
    expect(TIER_SYSTEM_PROMPTS.haiku).not.toContain('<engineering-craft>')
    expect(ORCHESTRATOR_SYSTEM_PROMPT).not.toContain('<engineering-craft>')
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain('"task_mode"')
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain('"test_seam"')
  })
})

// ---------------------------------------------------------------------------------------------
// Task packets

function packetOf(extra: Partial<TaskPacket> = {}): TaskPacket {
  return { ...cand('T1', { edit_targets: ['src/a.ts'] }), worker_id: 'w1-T1', worktree: '.swarm/wt/w1-T1', receipt_hash: 'f'.repeat(64), ...extra }
}

describe('task_mode and test_seam', () => {
  it('are optional, default to feature, and are validated', () => {
    expect(validateTaskPacket(packetOf()).ok).toBe(true)
    expect(taskModeOf(packetOf())).toBe('feature')
    expect(validateTaskPacket(packetOf({ task_mode: 'bugfix', test_seam: 'GET /api/orders' })).ok).toBe(true)
    const errors = (packet: unknown) => {
      const check = validateTaskPacket(packet)
      return check.ok ? [] : check.errors
    }
    expect(errors(packetOf({ task_mode: 'spike' as never }))[0]).toContain('$.task_mode')
    expect(errors(packetOf({ test_seam: 'x'.repeat(TEST_SEAM_MAX_CHARS + 1) }))[0]).toContain(`${TEST_SEAM_MAX_CHARS}-char limit`)
    expect(errors(packetOf({ test_seam: 'a\nb' }))[0]).toContain('one line')
    expect(errors(packetOf({ test_seam: '' }))[0]).toContain('$.test_seam')
  })

  it('pass measure-task as candidate fields outside the budget manifest', () => {
    const c = { ...cand('T1'), task_mode: 'wiring', test_seam: 'npm run typecheck' }
    expect(parseCandidate(c).payload).toEqual(parseCandidate(cand('T1')).payload)
  })

  it('reach the Sonnet worker as one MODE line, never the Haiku worker', () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n' })
    const head = repo.git('rev-parse', 'HEAD')
    const mission = missionOf(anchorOf(['OC-1'], []))
    const task = packetOf({ task_mode: 'bugfix', test_seam: 'parse() exported from src/a.ts' })
    const sonnet = buildSonnetCoderPrompt({ mission, task, files: loadInjectedFiles(repo.root, head, task) })
    expect(sonnet.userMessage).toContain('\nMODE: bugfix | TEST_SEAM: parse() exported from src/a.ts\n<cswarm-task tier="sonnet">')
    const plain = buildSonnetCoderPrompt({ mission, task: packetOf(), files: loadInjectedFiles(repo.root, head, packetOf()) })
    expect(plain.userMessage).toContain('MODE: feature | TEST_SEAM: (none agreed')
    const haiku = { ...cand('H1', { tier: 'haiku' }), worker_id: 'w1-H1', worktree: '.swarm/wt/w1-H1', receipt_hash: 'f'.repeat(64) } as TaskPacket
    expect(buildHaikuGruntPrompt({ mission, task: haiku, files: [] }).userMessage).not.toContain('MODE:')
    expect(taskModeLine('refactor', 'x'.repeat(TEST_SEAM_MAX_CHARS)).length).toBeLessThanOrEqual(200)
  })
})

// ---------------------------------------------------------------------------------------------
// Dual-axis review

const required = ['OC-1', 'INV-1', 'PR-1']
const clean: ReviewPacket = {
  verdict: 'PASS',
  spec_verdict: 'PASS',
  standards_verdict: 'PASS',
  standards_findings: [],
  outcome_matrix: [{ id: 'OC-1', status: 'PASS', evidence: 'test csv.spec' }],
  invariant_matrix: [{ id: 'INV-1', status: 'PASS', evidence: 'json tests green' }],
  proof_matrix: [{ id: 'PR-1', status: 'PASS', evidence: 'exit 0' }],
  fixes: [],
  summary: 'ok',
}
const fix = { outcome_id: 'STD-1', file: 'src/a.test.ts', issue: 'mocks ./pricing', required_fix: 'test through checkout() with a literal total' }

describe('dual-axis review gate', () => {
  it('passes only when both axes and every required id pass', () => {
    expect(computeEffectiveReviewVerdict(clean, required)).toBe('PASS')
  })

  it('a standards FAIL is never masked by a spec PASS or a reviewer PASS', () => {
    const packet = { ...clean, standards_verdict: 'FAIL' as const, standards_findings: ['src/a.test.ts mocks the internal ./pricing module'], fixes: [fix] }
    expect(validateReviewPacket(packet).ok).toBe(true)
    expect(computeEffectiveReviewVerdict(packet, required)).toBe('FAIL')
    expect(reviewFailureReasons(packet, required)).toEqual(['standards axis: standards_verdict is FAIL (src/a.test.ts mocks the internal ./pricing module)'])
  })

  it('a spec FAIL is never masked by a standards PASS', () => {
    const packet = { ...clean, spec_verdict: 'FAIL' as const, fixes: [{ ...fix, outcome_id: 'OC-1' }] }
    expect(reviewFailureReasons(packet, required)).toEqual(['spec axis: spec_verdict is FAIL'])
  })

  it('a packet without the axes never passes, yet still parses', () => {
    const { spec_verdict: _s, standards_verdict: _v, standards_findings: _f, ...legacy } = clean
    expect(validateReviewPacket(legacy).ok).toBe(true)
    expect(reviewFailureReasons(legacy, required)).toEqual(['spec axis: spec_verdict missing', 'standards axis: standards_verdict missing'])
  })

  it('validates the axes, their findings and STD-<n> fixes', () => {
    const errors = (packet: unknown) => {
      const check = validateReviewPacket(packet)
      return check.ok ? [] : check.errors
    }
    expect(errors({ ...clean, standards_findings: undefined })).toContain('$.standards_findings: standards_verdict and standards_findings come together')
    expect(errors({ ...clean, standards_verdict: 'FAIL', fixes: [fix] })).toContain('$.standards_findings: standards_verdict "FAIL" requires at least one finding')
    expect(errors({ ...clean, standards_verdict: 'FAIL', standards_findings: ['x'] })).toContain('$.fixes: standards_verdict "FAIL" requires at least one fix')
    expect(errors({ ...clean, spec_verdict: 'MAYBE' })[0]).toContain('$.spec_verdict')
    expect(errors({ ...clean, fixes: [{ ...fix, outcome_id: 'STD-2' }] })).toContain('$.fixes[0].outcome_id: STD-2 names no standards_findings entry')
    expect(errors({ ...clean, fixes: [{ ...fix, outcome_id: 'STD-0' }] })[0]).toContain('STD-<n>')
  })

  it('a failed proof forces the spec axis to FAIL; the standards axis stays the reviewer\'s', () => {
    const forced = applyMechanicalOverrides(clean, [{ id: 'PR-1', type: 'automated_test', cmd: 'exit 2', exit_code: 2, excerpt: '', log: 'x.log' }])
    expect(forced).toMatchObject({ verdict: 'FAIL', spec_verdict: 'FAIL', standards_verdict: 'PASS' })
    expect(applyMechanicalOverrides(clean, [])).toEqual(clean)
  })
})

// ---------------------------------------------------------------------------------------------
// Anti-slacking: pure checks

describe('edit / verify ordering', () => {
  it('flags an edit after the last passing verify', () => {
    const tracker = new EditVerifyTracker()
    expect(isUnverifiedFinalEdit(tracker.ledger())).toBe(false)
    tracker.noteMutation()
    expect(isUnverifiedFinalEdit(tracker.ledger())).toBe(true)
    tracker.noteVerify(false)
    expect(isUnverifiedFinalEdit(tracker.ledger())).toBe(true)
    tracker.noteVerify(true)
    expect(tracker.ledger()).toEqual({ last_mutation_seq: 1, last_passing_verify_seq: 3 })
    expect(isUnverifiedFinalEdit(tracker.ledger())).toBe(false)
    tracker.noteMutation()
    expect(isUnverifiedFinalEdit(tracker.ledger())).toBe(true)
    expect(isUnverifiedFinalEdit(undefined)).toBe(false)
  })
})

describe('vacuous test runs', () => {
  it('recognizes test runners across stacks, and nothing else', () => {
    for (const cmd of ['npx vitest run src/a.test.ts', 'npm test', 'npm run test:unit', 'pnpm test', 'tsc && jest --ci', 'node --test', 'pytest -q', 'python3 -m pytest', 'python -m unittest', 'go test ./...', 'cargo test', 'cargo nextest run', 'dotnet test', 'mvn -q test', './gradlew test', 'bundle exec rspec', 'vendor/bin/phpunit', 'mix test', 'node_modules/.bin/vitest run', 'make test']) {
      expect(isTestRunnerCommand(cmd), cmd).toBe(true)
    }
    for (const cmd of ['npm run build', 'tsc --noEmit', 'grep -q done src/a.ts', 'cargo build', 'go vet ./...', 'echo contest', 'java -jar app.jar']) {
      expect(isTestRunnerCommand(cmd), cmd).toBe(false)
    }
  })

  const vacuous = (cmd: string, output: string, taskMode: 'feature' | 'wiring' = 'feature') => detectVacuousVerify({ cmd, output, taskMode }).vacuous

  it('catches runners that ran no test', () => {
    expect(vacuous('npx vitest run', '\x1b[33mNo test files found, exiting with code 0\x1b[39m\n')).toBe(true)
    expect(vacuous('npx jest', 'No tests found, exiting with code 0\n')).toBe(true)
    expect(vacuous('npx mocha', '\n  0 passing (1ms)\n')).toBe(true)
    expect(vacuous('node --test', 'ℹ tests 0\nℹ suites 0\nℹ pass 0\n')).toBe(true)
    expect(vacuous('python -m unittest', '\n----\nRan 0 tests in 0.000s\n\nOK\n')).toBe(true)
    expect(vacuous('go test ./...', '?   \texample.com/a\t[no test files]\n?   \texample.com/b\t[no test files]\n')).toBe(true)
    expect(vacuous('go test -run TestNope ./...', 'ok  \texample.com/a\t0.002s [no tests to run]\n')).toBe(true)
    expect(vacuous('cargo test', 'running 0 tests\n\ntest result: ok. 0 passed; 0 failed\n')).toBe(true)
    expect(vacuous('mvn test', 'Tests run: 0, Failures: 0, Errors: 0, Skipped: 0\n')).toBe(true)
  })

  it('never fires on a multi-package run where any package ran tests', () => {
    const goMixed = ['?   \texample.com/cmd\t[no test files]', 'ok  \texample.com/core\t0.012s', '?   \texample.com/internal/gen\t[no test files]'].join('\n')
    expect(vacuous('go test ./...', goMixed)).toBe(false)
    expect(vacuous('go test ./...', '?   \texample.com/cmd\t[no test files]\nok  \texample.com/core\t(cached)\n')).toBe(false)
    expect(vacuous('cargo test', 'running 3 tests\n...\ntest result: ok. 3 passed\n   Doc-tests x\nrunning 0 tests\n')).toBe(false)
    expect(vacuous('npx vitest run', ' Test Files  2 passed (2)\n      Tests  9 passed (9)\n')).toBe(false)
    expect(vacuous('pytest', '============ 4 passed in 0.10s ============\n')).toBe(false)
  })

  it('never fires for wiring tasks or non-test commands', () => {
    expect(vacuous('npx vitest run', 'No test files found, exiting with code 0\n', 'wiring')).toBe(false)
    expect(vacuous('npm run build', 'No tests found\n')).toBe(false)
  })
})

describe('unfinished-stub markers', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -3,0 +4,4 @@ export const a = 1',
    "+export function total(): number { throw new Error('not implemented') }",
    '+// TODO: handle negative totals',
    "+it('reports TODO: markers', () => {})",
    '+export const ok = 1',
    '@@ -9 +13 @@',
    '+  // FIXME: quadratic',
  ].join('\n')

  it('reads added lines with their new line numbers, headers excluded', () => {
    expect(addedLinesOfDiff(diff).map(line => `${line.file}:${line.line}`)).toEqual(['src/a.ts:4', 'src/a.ts:5', 'src/a.ts:6', 'src/a.ts:7', 'src/a.ts:13'])
    expect(addedLinesOfNewFile('src/n.ts', 'a\nb\n').map(line => line.line)).toEqual([1, 2])
  })

  it('flags stubs and markers, skipping test description strings', () => {
    expect(scanStubMarkers(addedLinesOfDiff(diff)).map(hit => `${hit.line} ${hit.marker}`)).toEqual(["4 throw new Error('not implemented')", '5 TODO:', '13 FIXME:'])
    const polyglot = addedLinesOfNewFile('x', ['panic("not implemented")', "throw new BadMethodCallException('Not implemented');", '// XXX: later', 'const todo = 1', '// TODO later, no colon'].join('\n'))
    expect(scanStubMarkers(polyglot).map(hit => hit.line)).toEqual([1, 2, 3])
  })

  it('honors only an explicit, un-negated permission in the anchor', () => {
    expect(anchorPermitsPlaceholders(['Placeholders are allowed for the export formats not built yet'])).toBe(true)
    expect(anchorPermitsPlaceholders(['This spike may leave TODO stubs in the adapters'])).toBe(true)
    expect(anchorPermitsPlaceholders(['No placeholders are allowed'])).toBe(false)
    expect(anchorPermitsPlaceholders(['Stubs are not acceptable'])).toBe(false)
    expect(anchorPermitsPlaceholders(['Users can export any report as a valid CSV file'])).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// Anti-slacking: the transport's run_verify and the post-worker gate

/** `sh bin/vitest run` prints the runner's no-test banner and exits 0. */
const VACUOUS_VITEST = { 'bin/vitest': "echo 'No test files found, exiting with code 0'\n" }
const VACUOUS_CMD = 'sh bin/vitest run'

type FakeTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[] }> }

function fakeSdk(script: (call: (name: string, args: Record<string, unknown>) => Promise<string>) => Promise<void>): { query: SdkQueryFn; factory: (name: string, list: unknown[]) => never } {
  let tools: FakeTool[] = []
  const factory = (_name: string, list: unknown[]) => {
    tools = list as FakeTool[]
    return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
  }
  const query = ((args: { prompt: AsyncIterable<unknown> }) =>
    (async function* () {
      const iterator = args.prompt[Symbol.asyncIterator]()
      await iterator.next()
      const call = async (name: string, input: Record<string, unknown>) => {
        const tool = tools.find(item => item.name === name) as FakeTool
        return stripClock((await tool.handler(input, {})).content.map(part => part.text).join(''))
      }
      await script(call)
      yield { type: 'result', subtype: 'success', is_error: false, result: '{"status":"DONE","files_changed":["src/a.ts"],"verify":{"cmd":"x","exit_code":0,"passed":true,"summary":"ok"},"notes":"n"}', modelUsage: {} }
    })()) as unknown as SdkQueryFn
  return { query, factory }
}

function workerRequest(repo: TempRepo, task: TaskPacket): AgentTransportRequest {
  const head = repo.git('rev-parse', 'HEAD')
  const prompt = buildSonnetCoderPrompt({ mission: missionOf(anchorOf(['OC-1'], [])), task, files: loadInjectedFiles(repo.root, head, task) })
  return { role: 'sonnet_coder', agentRunId: 'w1-T1', ledgerRole: 'worker', missionId: MISSION_ID, wave: 1, taskId: task.task_id, taskTitle: task.title, prompt, repoRoot: repo.root, cwd: repo.root, task, preInjected: task.edit_targets, maxTurns: 8 }
}

describe('run_verify', () => {
  it('reports a vacuous run, never counts it as passing, and records the edit / verify order', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', ...VACUOUS_VITEST })
    const outputs: string[] = []
    const fake = fakeSdk(async call => {
      outputs.push(await call('surgical_edit', { path: 'src/a.ts', old_text: 'a = 1', new_text: 'a = 2' }))
      outputs.push(await call('run_verify', {}))
    })
    const transport = new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory })
    const result = await transport.runAgent(workerRequest(repo, packetOf({ verify_cmd: VACUOUS_CMD })))
    expect(outputs[1]).toMatch(/^EXIT 0 \(\d+ms\) \| raw_log: \.swarm\/logs\/verify-w1-T1-1\.log\nVACUOUS_VERIFY_NO_TESTS: the command exited 0 but ran no test \("No test files found"\)/)
    expect(result.verifyRuns?.[0]).toMatchObject({ exitCode: 0, passed: false, vacuous: true })
    expect(result.editVerify).toEqual({ last_mutation_seq: 1, last_passing_verify_seq: 0 })
  })

  it('a wiring task\'s exit 0 passes and closes the edit', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', ...VACUOUS_VITEST })
    const fake = fakeSdk(async call => {
      await call('write_target', { path: 'src/a.ts', content: 'export const a = 3\n' })
      await call('run_verify', {})
    })
    const transport = new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory })
    const result = await transport.runAgent(workerRequest(repo, packetOf({ verify_cmd: VACUOUS_CMD, task_mode: 'wiring' })))
    expect(result.verifyRuns?.[0]).toMatchObject({ exitCode: 0, passed: true })
    expect(result.editVerify).toEqual({ last_mutation_seq: 1, last_passing_verify_seq: 2 })
  })
})

describe('post-worker gate', () => {
  const plan = (extra: Record<string, unknown> = {}) => (req: AgentTransportRequest) => planVia(req, [{ ...cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'], ...extra }), ...extra } as never])

  it('UNVERIFIED_FINAL_EDIT: the gate verifies for the worker and charges a failure to the unverified edit', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const stale = { last_mutation_seq: 3, last_passing_verify_seq: 2 }
    const failing = new ScriptedTransport({ orchestrator: plan(), worker: () => ({ ...doneWorker({ task: { edit_targets: [] } } as never), editVerify: stale }) })
    const failed = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), failing)
    expect(failed.result.reason).toMatch(/^UNVERIFIED_FINAL_EDIT: T1: the worker edited after its last passing run_verify and `grep -q done src\/a.ts` now exits 1/)

    const repo2 = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const passing = new ScriptedTransport({ orchestrator: plan(), worker: req => ({ ...doneWorker(req), editVerify: stale }) })
    const run = await runMission(repo2, missionOf(anchorOf(['OC-1'], [])), passing)
    expect(run.result.status).toBe('DONE')
    expect(run.board.decisions.some(item => item.decision.startsWith('UNVERIFIED_FINAL_EDIT: w1-T1 edited after its last passing run_verify'))).toBe(true)
  })

  it('VACUOUS_VERIFY_NO_TESTS: a test verify that ran nothing fails; a wiring task with the same command merges', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', ...VACUOUS_VITEST })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan({ verify_cmd: VACUOUS_CMD }) }))
    expect(run.result.reason).toMatch(/^VACUOUS_VERIFY_NO_TESTS: T1: `sh bin\/vitest run` exited 0 but ran no test \("No test files found"/)
    expect(ofType(run.events, 'DONE')).toHaveLength(0)

    const repo2 = repoWith({ 'src/a.ts': 'export const a = 0\n', ...VACUOUS_VITEST })
    const wiring = await runMission(repo2, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan({ verify_cmd: VACUOUS_CMD, task_mode: 'wiring', test_seam: 'sh bin/vitest run' }) }))
    expect(wiring.result.status).toBe('DONE')
    expect(loadVerifiedPackets(repo2.root).packets[0]).toMatchObject({ task_mode: 'wiring', test_seam: 'sh bin/vitest run' })
  })

  it('UNFINISHED_STUB_MARKER: a TODO in an added line fails the gate unless the anchor allows placeholders', { timeout: SLOW }, async () => {
    const stubWorker = (req: AgentTransportRequest) => {
      writeText(join(req.cwd, 'src/a.ts'), 'export const a = 0\n// TODO: quote embedded commas\nexport const done = 1\n')
      return doneWorker({ ...req, task: { ...(req.task as TaskPacket), edit_targets: [] } })
    }
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan(), worker: stubWorker }))
    expect(run.result.reason).toBe('UNFINISHED_STUB_MARKER: T1: added lines still hold 1 unfinished marker(s): src/a.ts:2 TODO: (gate repair w1-T1-gatefix changed no edit target)')

    const repo2 = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const allowed = missionOf(anchorOf(['OC-1'], []), { constraints: ['Placeholders are allowed while the quoting rules are undecided'] })
    expect((await runMission(repo2, allowed, new ScriptedTransport({ orchestrator: plan(), worker: stubWorker }))).result.status).toBe('DONE')
  })
})

describe('dual-axis review in the engine', () => {
  it('a reviewer PASS with a standards FAIL runs a silent fix cycle whose task keeps the seam', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }), task_mode: 'refactor', test_seam: 'toCsv() exported from src/a.ts' } as never]),
      reviewer: (req, nth) =>
        nth === 1
          ? { packet: { ...reviewPacket(req, 'PASS', [{ outcome_id: 'STD-1', file: 'src/a.ts', issue: 'pass-through wrapper', required_fix: 'inline the wrapper into toCsv' }]), standards_verdict: 'FAIL', standards_findings: ['src/a.ts adds a pass-through wrapper around toCsv'] } }
          : { packet: reviewPacket(req, 'PASS') },
    })
    const { result, board } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('DONE')
    expect(transport.ids()).toEqual(['orch-w1', 'w1-T1', 'reviewer-w1', 'w1-fix-w1-c1-1', 'reviewer-w1-c2'])
    expect(board.decisions.find(item => item.decision.startsWith('REVIEW reviewer-w1: FAIL'))?.decision).toContain('standards axis: standards_verdict is FAIL (src/a.ts adds a pass-through wrapper around toCsv)')
    const fixTask = transport.calls.find(call => call.taskId === 'fix-w1-c1-1')?.task
    expect(fixTask).toMatchObject({ task_mode: 'refactor', test_seam: 'toCsv() exported from src/a.ts' })
    expect(fixTask?.contract).toContain('[STD-1]')
    const reviewer = transport.calls.find(call => call.agentRunId === 'reviewer-w1')
    expect(reviewer?.prompt.userMessage).toContain('"task_mode":"refactor"')
    expect(reviewer?.prompt.userMessage).toContain('"test_seam":"toCsv() exported from src/a.ts"')
  })
})
