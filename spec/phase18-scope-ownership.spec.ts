// v0.1.18 billing run (#4251/#4255/#4254, 2026-12-15): the batch stopped WORKER_TURN_LIMIT with nothing
// merged. Three cswarm faults, each reproduced here and red when its fix is reverted:
//   1. Laravel `php artisan test` (Collision) output named no failing test, so every failing-test
//      feature (progress counting, the base-red probe, ownership) was blind on a Laravel repo.
//   2. T1's verify ran a test T3 (which builds on T1) was planned to update; T1's change flipped it,
//      T1 could not edit it, and spent its 8 turns and a 4-turn repair on a file it could never change.
//   3. T1's own test needed a log-context allowlist in a file outside the mission; the worker had no
//      way to say so, and the stop read "turn limit" instead of "add this file to the scope".
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { failingTestCasesOf, failingTestsOf } from '../supervisor/verify-probe'
import { stripVerifyNoise } from '../supervisor/deterministic-runner'
import { dependentsOf, failingOwnershipNote, hoistableTestFiles, splitFailingTests, testNameMatchesFile, testOwnershipOf } from '../supervisor/test-ownership'
import type { OwnershipTask } from '../supervisor/test-ownership'
import { buildSessionTools } from '../supervisor/transport'
import type { AgentTransportRequest } from '../supervisor/transport'
import { buildGateRepairPrompt } from '../supervisor/prompts'
import type { BuiltPrompt } from '../supervisor/prompts'
import { BLOCKER_KINDS, TIER_TOOLS } from '../supervisor/tier-prompts'
import { WORKER_BLOCKER_KINDS } from '../shared/schemas'
import { failureCategoryOfCode } from '../supervisor/telemetry'
import { WAKE_NEXT_STEP_SCOPE, wakeNextStepFor } from '../shared/ui-state'
import { workerBlockerLesson } from '../supervisor/lessons-store'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

// #130 (design §3.13): notes, refusals and stops are asserted by the fields they carry. Each reader is
// anchored: text of another shape reads as null (or no row), so the test fails.

/** One row per line of a run_verify ownership note: its code, the files it names, and the way out it gives. */
function ownershipNoteOf(note: string): { code: string; files: string[]; status: string | null; notes: string | null; blocker: string | null }[] {
  return note.split('\n').map(line => {
    const m = /^(NOT_YOUR_FILE|OUTSIDE_SCOPE): (.+?) fail\(s\)/.exec(line)
    if (m === null) return { code: `UNPARSED: ${line}`, files: [], status: null, notes: null, blocker: null }
    return {
      code: m[1] as string,
      files: (m[2] as string).split(', '),
      status: /\bwith status ([A-Z_]+)\b/.exec(line)?.[1] ?? null,
      notes: /\bnotes "([^"]+)"/.exec(line)?.[1] ?? null,
      blocker: /\breport_blocker kind (\w+)\b/.exec(line)?.[1] ?? null,
    }
  })
}
/** The out_of_scope refusal (first line of the tool answer) for paths that are already edit targets: the paths it names. */
function alreadyTargetsOf(text: string): string[] | null {
  const m = /^INVALID_BLOCKER: (\S+(?:, \S+)*) (?:is|are) already your edit target\(s\): edit (?:it|them); name only files outside your edit_targets$/m.exec(text)
  return m === null ? null : (m[1] as string).split(', ')
}
/** An UNAUTHORIZED_EDIT refusal (first line of the tool answer): the file, and the way out `report_blocker kind <kind> with requested_paths <json>`. */
function wayOutOf(text: string): { file: string; kind: string; requested_paths: unknown } | null {
  const m = /^UNAUTHORIZED_EDIT: (\S+) is not one of this task's edit_targets \([^)]*\); if the task cannot be done without changing it, report_blocker kind (\w+) with requested_paths (\[.*\])$/m.exec(text)
  return m === null ? null : { file: m[1] as string, kind: m[2] as string, requested_paths: JSON.parse(m[3] as string) }
}
/** The files a repair prompt hands over: `existing tests in <file> (planned for <owner>), ... fail; those files are now your edit targets`. */
function hoistedOf(text: string | undefined): { file: string; owner: string }[] | null {
  const m = /existing tests in (.+?) fail; those files are now your edit targets for this pass\./.exec(text ?? '')
  if (m === null) return null
  return (m[1] as string).split(', ').map(item => {
    const parts = /^(\S+) \(planned for (\S+)\)$/.exec(item)
    return { file: parts?.[1] ?? `UNPARSED: ${item}`, owner: parts?.[2] ?? '' }
  })
}
/** The stop `WORKER_BLOCKER_OUT_OF_SCOPE: <task>: needs <paths> (outside its edit_targets): <summary>`. */
function outOfScopeStopOf(reason: string | undefined): { task: string; paths: string[]; summary: string } | null {
  const m = /^WORKER_BLOCKER_OUT_OF_SCOPE: (\S+): needs (.+?) \(outside its edit_targets\): (.+)$/.exec(reason ?? '')
  return m === null ? null : { task: m[1] as string, paths: (m[2] as string).split(', '), summary: m[3] as string }
}

// A Collision log in the billing run's shape (ANSI colours included), with neutral names.
const E = '\u001b['
const COLLISION_LOG = [
  `  ${E}30;42;1m PASS ${E}39;49;22m${E}39m Tests\\Feature\\Billing\\WebhookTest${E}39m`,
  `  ${E}32;1m✓${E}39;22m${E}90m accepts a signed event${E}39m ${E}90m0.04s${E}39m  `,
  '',
  `  ${E}39;41;1m FAIL ${E}39;49;22m${E}39m Tests\\Unit\\Providers\\PaymentBindingGuardTest${E}39m`,
  `  ${E}32;1m✓${E}39;22m${E}90m binds the live service${E}39m ${E}90m0.03s${E}39m  `,
  `  ${E}31;1m⨯${E}39;22m${E}90m the alert names the reason and never the secret${E}39m${E}90m        ${E}39m ${E}90m0.05s${E}39m  `,
  `  ${E}31;1m⨯${E}39;22m${E}90m the missing secret alert carries its reason code without a key clas${E}39m${E}90m…${E}39m ${E}90m0.03s${E}39m  `,
  '',
  `  ${E}39;41;1m FAIL ${E}39;49;22m${E}39m Tests\\Feature\\Health\\HealthPaymentsTest${E}39m`,
  `  ${E}31;1m⨯${E}39;22m${E}90m a configured binding is healthy${E}39m${E}90m                        ${E}39m ${E}90m0.04s${E}39m  `,
  `  ${E}33;1m!${E}39;22m${E}90m a risky case is not a failure${E}39m ${E}90m0.01s${E}39m  `,
  `  ${E}31m────────────────────────────────────────────────────────────${E}39m  `,
  `  ${E}41;1m FAILED ${E}49;22m ${E}1mTests\\Unit\\Providers\\PaymentBindingGuardTest${E}22m ${E}90m>${E}39m the… ${E}41;1m ErrorException ${E}49;22m  `,
  `${E}39;1m  Undefined array key "reason_code"${E}39;22m`,
  '',
  `  at ${E}32mtests/Unit/Providers/PaymentBindingGuardTest.php${E}39m:${E}32m272${E}39m`,
  `  ${E}41;1m FAILED ${E}49;22m ${E}1mTests\\Feature\\Health\\HealthPaymentsTest${E}22m ${E}90m>${E}39m a confi…   `,
  '',
  `  ${E}90mTests:${E}39m    ${E}31;1m3 failed${E}39;22m${E}90m,${E}39m ${E}32;1m292 passed${E}39;22m${E}90m (2173 assertions)${E}39m`,
].join('\n')

describe('1. Collision / Pest output names its failing classes and cases', () => {
  const clean = stripVerifyNoise(COLLISION_LOG)

  it('failingTestsOf: each FAIL class once, never a PASS class', () => {
    expect(failingTestsOf(clean)).toEqual(['PaymentBindingGuardTest', 'HealthPaymentsTest'])
  })

  it('failingTestCasesOf: each ⨯ case under its class; ✓, ! and the FAILED summary lines are not cases', () => {
    expect(failingTestCasesOf(clean)).toEqual([
      'Tests\\Unit\\Providers\\PaymentBindingGuardTest > the alert names the reason and never the secret',
      'Tests\\Unit\\Providers\\PaymentBindingGuardTest > the missing secret alert carries its reason code without a key clas…',
      'Tests\\Feature\\Health\\HealthPaymentsTest > a configured binding is healthy',
    ])
  })

  it('a green Collision run names nothing; Jest FAIL lines and python unittest FAIL: lines keep their old reading', () => {
    expect(failingTestsOf('   PASS  Tests\\Feature\\ExampleTest\n  ✓ it works 0.01s\n')).toEqual([])
    expect(failingTestsOf(' FAIL  src/csv.test.ts\n')).toEqual(['src/csv.test.ts'])
    expect(failingTestsOf('FAIL: test_x (pkg.mod.Case)\n')).toEqual([])
    expect(failingTestsOf('FAIL\tgithub.com/acme/app/pkg\t0.01s\n')).toEqual([])
  })

  it('a WARN header ends the class, so its cases are not failures', () => {
    expect(failingTestCasesOf('   WARN  Tests\\Unit\\FooTest\n  ! risky 0.01s\n  ⨯ looks failed 0.01s\n')).toEqual([])
  })
})

const PLAN: OwnershipTask[] = [
  { task_id: 'T1', edit_targets: ['backend/app/Providers/AppServiceProvider.php', 'backend/tests/Unit/Providers/PaymentBindingGuardTest.php'], depends_on: [] },
  { task_id: 'T2', edit_targets: ['backend/app/Http/WebhookController.php', 'backend/tests/Feature/Billing/LiveModeTest.php'], depends_on: [] },
  { task_id: 'T3', edit_targets: ['backend/app/Health/Snapshot.php', 'backend/tests/Feature/Health/HealthPaymentsTest.php'], depends_on: ['T1'] },
  { task_id: 'T4', edit_targets: ['backend/app/Console/EnforceCommand.php', 'backend/tests/Feature/Billing/HoldTest.php'], depends_on: ['T3'] },
]

describe('2. test ownership: own, downstream, foreign, outside', () => {
  it('dependents are transitive and never include the task itself', () => {
    expect([...dependentsOf(PLAN, 'T1')].sort()).toEqual(['T3', 'T4'])
    expect([...dependentsOf(PLAN, 'T2')]).toEqual([])
    expect([...dependentsOf([{ task_id: 'A', edit_targets: [], depends_on: ['B'] }, { task_id: 'B', edit_targets: [], depends_on: ['A'] }], 'A')]).toEqual(['B'])
  })

  it('a runner name matches its file by path, suffix, absolute path or stem', () => {
    expect(testNameMatchesFile('HealthPaymentsTest', 'backend/tests/Feature/Health/HealthPaymentsTest.php')).toBe(true)
    expect(testNameMatchesFile('tests/Feature/Health/HealthPaymentsTest.php', 'backend/tests/Feature/Health/HealthPaymentsTest.php')).toBe(true)
    expect(testNameMatchesFile('/tmp/wt/backend/tests/Feature/Health/HealthPaymentsTest.php', 'backend/tests/Feature/Health/HealthPaymentsTest.php')).toBe(true)
    expect(testNameMatchesFile('file:///tmp/wt/test/a.test.js', 'test/a.test.js')).toBe(true)
    expect(testNameMatchesFile('HealthTest', 'backend/tests/Feature/Health/HealthPaymentsTest.php')).toBe(false)
  })

  it('the billing run: T1 own, T3 downstream, T2 foreign, an unplanned test outside', () => {
    const ownership = testOwnershipOf(PLAN, 'T1', PLAN[0]?.edit_targets ?? [])
    const split = splitFailingTests(['PaymentBindingGuardTest', 'HealthPaymentsTest', 'LiveModeTest', 'AccountLifecycleTest'], ownership)
    expect(split.own).toEqual(['PaymentBindingGuardTest'])
    expect(split.downstream).toEqual([{ name: 'HealthPaymentsTest', file: 'backend/tests/Feature/Health/HealthPaymentsTest.php', owner: 'T3' }])
    expect(split.foreign).toEqual([{ name: 'LiveModeTest', file: 'backend/tests/Feature/Billing/LiveModeTest.php', owner: 'T2' }])
    expect(split.outside).toEqual(['AccountLifecycleTest'])
  })

  it('hoist: an existing downstream test file only dependents edit; never a new file, a source file, or one a sibling shares', () => {
    const ownership = testOwnershipOf(PLAN, 'T1', PLAN[0]?.edit_targets ?? [])
    const split = splitFailingTests(['HealthPaymentsTest', 'HoldTest'], ownership)
    const exists = (file: string) => file !== 'backend/tests/Feature/Billing/HoldTest.php'
    expect(hoistableTestFiles(split, ownership, exists).map(item => item.file)).toEqual(['backend/tests/Feature/Health/HealthPaymentsTest.php'])
    const shared = testOwnershipOf([...PLAN, { task_id: 'T5', edit_targets: ['backend/tests/Feature/Health/HealthPaymentsTest.php'], depends_on: [] }], 'T1', PLAN[0]?.edit_targets ?? [])
    expect(hoistableTestFiles(splitFailingTests(['HealthPaymentsTest'], shared), shared, () => true)).toEqual([])
    const source = testOwnershipOf([...PLAN.slice(0, 2), { task_id: 'T3', edit_targets: ['backend/app/Health/Snapshot.php'], depends_on: ['T1'] }], 'T1', PLAN[0]?.edit_targets ?? [])
    expect(hoistableTestFiles(splitFailingTests(['Snapshot'], source), source, () => true)).toEqual([])
    // T2 runs beside T1 and reads the file: T1 must not change it under T2.
    const read = testOwnershipOf(PLAN.map(task => (task.task_id === 'T2' ? { ...task, read_only_refs: ['backend/tests/Feature/Health/HealthPaymentsTest.php:1-40'] } : task)), 'T1', PLAN[0]?.edit_targets ?? [])
    expect(hoistableTestFiles(splitFailingTests(['HealthPaymentsTest'], read), read, () => true)).toEqual([])
    // A dependent's read does not block it.
    const later = testOwnershipOf(PLAN.map(task => (task.task_id === 'T4' ? { ...task, read_only_refs: ['backend/tests/Feature/Health/HealthPaymentsTest.php'] } : task)), 'T1', PLAN[0]?.edit_targets ?? [])
    expect(hoistableTestFiles(splitFailingTests(['HealthPaymentsTest'], later), later, () => true)).toHaveLength(1)
  })

  it('the run_verify note names each kind once, and says nothing when every failure is the worker\'s own', () => {
    const ownership = testOwnershipOf(PLAN, 'T1', PLAN[0]?.edit_targets ?? [])
    expect(failingOwnershipNote(splitFailingTests(['PaymentBindingGuardTest'], ownership))).toBe('')
    const note = failingOwnershipNote(splitFailingTests(['HealthPaymentsTest', 'LiveModeTest', 'AccountLifecycleTest'], ownership))
    expect(note).toContain('NOT_YOUR_FILE: backend/tests/Feature/Health/HealthPaymentsTest.php (T3)')
    expect(note).toContain('NOT_YOUR_FILE: backend/tests/Feature/Billing/LiveModeTest.php (T2)')
    expect(note).toContain('OUTSIDE_SCOPE: AccountLifecycleTest')
    // The downstream file is handed over on a FAILED packet noting it; the others name their blocker kind.
    expect(ownershipNoteOf(note)).toEqual([
      { code: 'NOT_YOUR_FILE', files: ['backend/tests/Feature/Health/HealthPaymentsTest.php (T3)'], status: 'FAILED', notes: 'downstream: <file>', blocker: null },
      { code: 'NOT_YOUR_FILE', files: ['backend/tests/Feature/Billing/LiveModeTest.php (T2)'], status: null, notes: null, blocker: 'contradictory_spec' },
      { code: 'OUTSIDE_SCOPE', files: ['AccountLifecycleTest'], status: null, notes: null, blocker: 'out_of_scope' },
    ])
    // Without allow_breaking_test_edits nothing is handed over, so the worker is not told to wait for it.
    const strict = failingOwnershipNote(splitFailingTests(['HealthPaymentsTest'], ownership), false)
    expect(ownershipNoteOf(strict)).toEqual([{ code: 'NOT_YOUR_FILE', files: ['backend/tests/Feature/Health/HealthPaymentsTest.php (T3)'], status: null, notes: null, blocker: 'contradictory_spec' }])
    expect(strict).toContain('does not allow breaking existing tests') // prose-pin-ok: the strict note's reason is wording the worker reads
    expect(strict).not.toContain('downstream: <file>')
  })
})

describe('3. report_blocker kind out_of_scope, and the worker is told about it', () => {
  const TARGET = 'backend/app/Providers/AppServiceProvider.php'
  const POLICY = 'backend/app/Logging/ServerErrorEventPolicy.php'
  const sessionTools = (cwd: string, repoRoot: string, testOwnership?: ReturnType<typeof testOwnershipOf>, verify = 'true') => {
    const session = {
      request: {
        role: 'sonnet_coder',
        agentRunId: 'w1-T1',
        repoRoot,
        cwd,
        task: { task_id: 'T1', edit_targets: [TARGET], verify_cmd: verify, tier: 'sonnet', contract: 'x' },
        ...(testOwnership === undefined ? {} : { testOwnership }),
      },
      breaker: { currentTurn: 2, checkTool: () => ({ allow: true }), boundToolOutput: (text: string) => ({ text }), isFastFailed: false },
      abortController: new AbortController(),
      verifyRuns: [] as unknown[],
      editVerify: { noteVerify() {}, noteEdit() {} },
      reads: { record() {} },
      admitted: new Map(),
      planned: false,
      startedMs: Date.now(),
    }
    const tools = buildSessionTools(session as never)
    const call = async (name: string, args: unknown) => {
      const tool = tools.find(item => item.name === name) as { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }
      const out = await tool.handler(args, {})
      return { text: out.content.map(piece => piece.text).join(''), isError: out.isError === true }
    }
    return { call, session: session as unknown as { blocker?: { kind: string; requested_paths: string[]; summary: string }; abortController: AbortController } }
  }

  it('the kind is offered to the model through the tool schema (the static prompt has no room to spare)', () => {
    expect(BLOCKER_KINDS).toContain('out_of_scope')
    expect(WORKER_BLOCKER_KINDS).toContain('out_of_scope')
    const blocker = TIER_TOOLS.sonnet.find(tool => tool.name.endsWith('report_blocker'))
    expect(JSON.stringify(blocker?.input_schema)).toContain('"out_of_scope"')
  })

  it('needs requested_paths outside the edit targets; records only those; ends the run', async () => {
    const repo = tempRepo()
    const { call, session } = sessionTools(repo.root, repo.root)
    const none = await call('report_blocker', { kind: 'out_of_scope', summary: 'the log policy drops reason_code' })
    expect(none.isError).toBe(true)
    expect(none.text).toContain('needs requested_paths')
    const own = await call('report_blocker', { kind: 'out_of_scope', summary: 'x', requested_paths: [TARGET] })
    expect(own.isError).toBe(true)
    expect(alreadyTargetsOf(own.text)).toEqual([TARGET])
    expect(session.blocker).toBeUndefined()
    const ok = await call('report_blocker', { kind: 'out_of_scope', summary: 'ServerErrorEventPolicy projects billing.stripe.unavailable to environment and role only, so reason_code never reaches the log', requested_paths: [TARGET, POLICY] })
    expect(ok.isError).toBe(false)
    expect(session.blocker).toMatchObject({ kind: 'out_of_scope', requested_paths: [POLICY] })
    await new Promise(resolve => setImmediate(resolve))
    expect(session.abortController.signal.aborted).toBe(true)
  })

  it('an edit outside the targets is refused with the way out', async () => {
    const repo = tempRepo()
    repo.write(POLICY, '<?php\n')
    repo.commit('policy')
    const { call } = sessionTools(repo.root, repo.root)
    const out = await call('surgical_edit', { path: POLICY, old_text: '<?php', new_text: '<?php // x' })
    expect(out.isError).toBe(true)
    expect(wayOutOf(out.text)).toEqual({ file: POLICY, kind: 'out_of_scope', requested_paths: [POLICY] })
  })

  it('a failing run_verify names a later task\'s file and an unplanned one, so no turn goes to them', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write(TARGET, '<?php\n')
    repo.write('collision.log', COLLISION_LOG)
    repo.commit('fixture')
    const ownership = testOwnershipOf([...PLAN.map(task => (task.task_id === 'T1' ? { ...task, edit_targets: [TARGET] } : task))], 'T1', [TARGET])
    const { call } = sessionTools(repo.root, repo.root, ownership, 'cat collision.log; exit 2')
    const out = await call('run_verify', {})
    expect(out.text).toContain('NOT_YOUR_FILE: backend/tests/Feature/Health/HealthPaymentsTest.php (T3)')
    expect(out.text).toContain('OUTSIDE_SCOPE: PaymentBindingGuardTest')
    // Green, or no ownership known: the answer is as before.
    const green = sessionTools(repo.root, repo.root, ownership, 'cat collision.log; exit 0')
    expect((await green.call('run_verify', {})).text).not.toContain('NOT_YOUR_FILE')
    const blind = sessionTools(repo.root, repo.root, undefined, 'cat collision.log; exit 2')
    expect((await blind.call('run_verify', {})).text).not.toContain('NOT_YOUR_FILE')
  })

  it('the stop is a scope stop: its own wake-up step, lesson slot and telemetry category', () => {
    expect(wakeNextStepFor('WORKER_BLOCKER_OUT_OF_SCOPE')).toBe(WAKE_NEXT_STEP_SCOPE)
    expect(failureCategoryOfCode('WORKER_BLOCKER_OUT_OF_SCOPE')).toBe('OUTCOME_MISS')
    expect(workerBlockerLesson({ kind: 'out_of_scope', edit_targets: [TARGET], mission_id: 'm' }).params?.blocker).toBe('out-of-scope')
    // The billing run's T1 was recorded TRANSPORT_ERROR: a red verify at the turn limit is a verify failure.
    for (const code of ['WORKER_TURN_LIMIT', 'WORKER_OUTSIDE_SLICES', 'WORKER_DOWNSTREAM_TESTS', 'CONTINUATION_PROGRESS']) expect(failureCategoryOfCode(code), code).toBe('VERIFY_FAIL')
  })
})

describe('4. the repair prompt says what was handed over, and claims no slices it did not add', () => {
  const base: BuiltPrompt = { role: 'sonnet_coder', tier: 'sonnet', systemPrompt: 's', userMessage: 'u', effort: 'medium' } as BuiltPrompt
  const facts = { task_id: 'T1', code: 'WORKER_TURN_LIMIT', failure: 'f', verify_cmd: 'v', checks: [] }

  it('a turn-limit repair with no new window does not say the tests are inside its edit_slices', () => {
    // The edit_slices claim is repair prompt wording (a model reads it), so it is pinned.
    expect(buildGateRepairPrompt(base, facts).userMessage).toContain('now inside your edit_slices') // prose-pin-ok: repair prompt wording
    expect(buildGateRepairPrompt(base, { ...facts, windows_added: false }).userMessage).not.toContain('now inside your edit_slices') // prose-pin-ok: repair prompt wording
  })

  it('a hoisted file is named with its planned owner and the update-only-what-flips rule', () => {
    const text = buildGateRepairPrompt(base, { ...facts, code: 'WORKER_DOWNSTREAM_TESTS', hoisted: [{ file: 'backend/tests/Feature/Health/HealthPaymentsTest.php', owner: 'T3' }] }).userMessage
    expect(hoistedOf(text)).toEqual([{ file: 'backend/tests/Feature/Health/HealthPaymentsTest.php', owner: 'T3' }])
    // The head and the update-only-what-flips rule are repair prompt wording (a model reads them).
    expect(text).toContain('fails in an existing test file a later task was planned to edit') // prose-pin-ok: repair prompt wording
    expect(text).toContain('Update only the assertions your change flips') // prose-pin-ok: repair prompt wording
    expect(text).toContain('Never delete or skip a test.') // prose-pin-ok: repair prompt wording
  })
})

describe('5. engine: a change that flips a later task\'s existing test hands that test file over', () => {
  // T1 triples the price (src/price.js + its own test); T3 (depends on T1) was planned to update the
  // legacy test that pins doubling. T1's verify runs every test, so it cannot pass on its own tree.
  const VERIFY = 'node --test test/*.test.js'
  const SRC = 'src/price.js'
  const OWN = 'test/price.test.js'
  const LEGACY = 'test/legacy.test.js'
  const REPORT = 'src/report.js'
  const head = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { price } from '../src/price.js'\n"
  const files = {
    'package.json': '{ "name": "shop", "private": true, "type": "module" }\n',
    [SRC]: 'export function price(x) {\n  return x * 2\n}\n',
    [OWN]: `${head}test('price doubles', () => {\n  assert.equal(price(2), 4)\n})\n`,
    [LEGACY]: `${head}test('legacy price doubles', () => {\n  assert.equal(price(5), 10)\n})\n`,
    [REPORT]: "export const header = 'price'\n",
  }
  const tripled = 'export function price(x) {\n  return x * 3\n}\n'
  const ownTripled = `${head}test('price triples', () => {\n  assert.equal(price(2), 6)\n})\n\ntest('price of zero', () => {\n  assert.equal(price(0), 0)\n})\n`
  const legacyTripled = files[LEGACY].replace('legacy price doubles', 'legacy price triples').replace('price(5), 10', 'price(5), 15')
  const plan = (req: AgentTransportRequest) =>
    planVia(req, [
      { ...cand('T1', { edit_targets: [SRC, OWN], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'price() exported from src/price.js' } as never,
      { ...cand('T3', { edit_targets: [REPORT, LEGACY], verify_cmd: VERIFY, depends_on: ['T1'] }), task_mode: 'feature', test_seam: 'header exported from src/report.js' } as never,
    ])
  const worker = (calls: { legacyAtFirst?: string }) => (req: AgentTransportRequest) => {
    const task = req.task
    if (task?.task_id === 'T1' && req.agentRunId.endsWith('-gatefix')) {
      writeText(join(req.cwd, LEGACY), legacyTripled)
      return { packet: { status: 'DONE', files_changed: [SRC, OWN, LEGACY], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'updated the legacy assertion the change flips' } }
    }
    if (task?.task_id === 'T1') {
      writeText(join(req.cwd, SRC), tripled)
      writeText(join(req.cwd, OWN), ownTripled)
      calls.legacyAtFirst = JSON.stringify(req.testOwnership)
      return { packet: { status: 'FAILED', files_changed: [SRC, OWN], verify: { cmd: VERIFY, exit_code: 1, passed: false, summary: 'legacy test fails' }, notes: `downstream: ${LEGACY}` } }
    }
    if (task?.task_id === 'T3') {
      writeText(join(req.cwd, REPORT), "export const header = 'unit price'\n")
      return { packet: { status: 'DONE', files_changed: [REPORT], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: `${LEGACY} already pins tripling` } }
    }
    return doneWorker(req)
  }

  it('allowed breaking test edits: T1 gets the legacy test for one repair pass, and the mission finishes', { timeout: SLOW }, async () => {
    const calls: { legacyAtFirst?: string } = {}
    const inner = new ScriptedTransport({ orchestrator: plan, worker: worker(calls) })
    const repo = repoWith(files)
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]), { constraints: ['allow_breaking_test_edits: the user asked for prices to triple, which the legacy test pins'] })
    const run = await runMission(repo, mission, inner)
    const decisions = run.board.decisions.map(item => item.decision)
    expect(run.result.status, decisions.join('\n')).toBe('DONE')
    // The first pass was told who owns what.
    expect(calls.legacyAtFirst).toContain(LEGACY)
    expect(JSON.parse(calls.legacyAtFirst ?? '{}').others).toContainEqual({ task_id: 'T3', files: [REPORT, LEGACY], downstream: true })
    expect(JSON.parse(calls.legacyAtFirst ?? '{}').hoist_allowed).toBe(true)
    expect(decisions.some(item => item.startsWith('DOWNSTREAM_TEST_CONTINUATION w1-T1') && item.includes(`TEST_OWNERSHIP_HOIST: ${LEGACY} (planned for T3, which builds on T1) joined its edit_targets`))).toBe(true)
    const fix = inner.calls.find(call => call.agentRunId === 'w1-T1-gatefix')
    expect(fix?.task?.edit_targets).toEqual([SRC, OWN, LEGACY])
    expect(hoistedOf(fix?.prompt.userMessage)).toEqual([{ file: LEGACY, owner: 'T3' }])
    expect(fix?.prompt.userMessage).toContain("assert.equal(price(5), 10)")
    // T1's commit carries the updated legacy test; T3 builds on it.
    const commits = repo.git('log', '--format=%H%x09%s', `swarm/${mission.mission_id}`).split('\n').map(line => line.split('\t'))
    const t1 = commits.find(([, subject]) => (subject ?? '').includes(': T1 '))?.[0] ?? ''
    expect(repo.git('show', '--name-only', '--format=', t1).split('\n')).toContain(LEGACY)
    expect(repo.git('show', `swarm/${mission.mission_id}:${LEGACY}`)).toContain('price(5), 15')
  })

  // The billing run's own path: T1 ran out of turns (no packet). And a worker that claims DONE on a red verify.
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  for (const ending of ['turn limit', 'red DONE claim'] as const) {
    it(`${ending}: the same hand-over, through the continuation`, { timeout: SLOW }, async () => {
      const base = worker({})
      const inner = new ScriptedTransport({
        orchestrator: plan,
        worker: req => {
          const out = base(req)
          if (req.task?.task_id !== 'T1' || req.agentRunId.endsWith('-gatefix')) return out
          return ending === 'turn limit'
            ? { outcome: 'FAILED' as const, finalText: 'Now let me look at the legacy test.' }
            : { packet: { status: 'DONE', files_changed: [SRC, OWN], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'done' } }
        },
      })
      const transport = {
        runAgent: async (request: AgentTransportRequest) => {
          const result = await inner.runAgent(request)
          return ending === 'turn limit' && request.task?.task_id === 'T1' && !request.agentRunId.endsWith('-gatefix') ? { ...result, error: MAX_TURNS } : result
        },
      }
      const repo = repoWith(files)
      const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]), { constraints: ['allow_breaking_test_edits: the user asked for prices to triple, which the legacy test pins'] })
      const run = await runMission(repo, mission, transport)
      const decisions = run.board.decisions.map(item => item.decision)
      expect(run.result.status, decisions.join('\n')).toBe('DONE')
      expect(decisions.some(item => item.includes(`TEST_OWNERSHIP_HOIST: ${LEGACY} (planned for T3, which builds on T1)`))).toBe(true)
      const fix = inner.calls.find(call => call.agentRunId === 'w1-T1-gatefix')
      expect(fix?.task?.edit_targets).toContain(LEGACY)
      // No edit_slices window was added, so the prompt does not claim one.
      expect(fix?.prompt.userMessage).not.toContain('now inside your edit_slices') // prose-pin-ok: repair prompt wording
    })
  }

  it('without allow_breaking_test_edits nothing is handed over: the FAILED report stands', { timeout: SLOW }, async () => {
    const inner = new ScriptedTransport({ orchestrator: plan, worker: worker({}) })
    const repo = repoWith(files)
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), inner)
    expect(run.result.status).not.toBe('DONE')
    expect(inner.ids()).not.toContain('w1-T1-gatefix')
    expect(run.board.decisions.some(item => item.decision.includes('TEST_OWNERSHIP_HOIST'))).toBe(false)
  })

  it('a worker that names an out-of-scope file stops the run with that file in the reason and the scope step', { timeout: SLOW }, async () => {
    const POLICY = 'src/log-policy.js'
    const summary = 'the log policy keeps only environment and role, so reason_code never reaches the log'
    const inner = new ScriptedTransport({
      orchestrator: plan,
      worker: req =>
        req.task?.task_id === 'T1'
          ? { outcome: 'FAILED', finalText: '', blocker: { kind: 'out_of_scope', summary, requested_paths: [POLICY] } }
          : doneWorker(req),
    })
    const repo = repoWith(files)
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), inner)
    expect(run.result.status).toBe('BLOCKED')
    expect(outOfScopeStopOf(run.result.reason)).toEqual({ task: 'T1', paths: [POLICY], summary })
    expect(inner.ids()).not.toContain('w1-T1-gatefix')
  })
})
