// v0.1.16 final fix block (FIX-FINAL), after the final judge round 1 (F1-F6) and the phase-1 matrix
// rows 5a and Y2. The owner's P0-3 contract: a NON-JS-only one-way door is proven by 0 waivers, the
// strict workflow audit, agent-lint and its runnable PR-* exiting 0 (never a JS check, never a revert
// demand); JS/TS logic needs >= 1 real kill. Plan time asks for a check only where runtime needs one.
// Temp git repos and scripted agents: zero live model or API calls.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { isVerifyScratchPath } from '../shared/verify-paths'
import type { SpecCard, TaskPacket } from '../shared/schemas'
import { judgeOneWayDoor } from '../supervisor/one-way-proof'
import type { OneWayFile } from '../supervisor/one-way-proof'
import { planCheck, planCheckAdvisories, planCheckWarnings } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { oneWaySignalsOf, repoImportsOf } from '../supervisor/plan-prep'
import { repoOneWaySignals } from '../supervisor/plan-waves'
import { ORCHESTRATOR_SYSTEM_PROMPT } from '../supervisor/prompts'
import { buildSessionTools } from '../supervisor/transport'
import type { AgentTransportRequest } from '../supervisor/transport'
import { changedCodeFiles, restoreMutantBackup } from '../supervisor/verify-ledger'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, trimTortureLiterals, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const CARD: SpecCard = { why: 'Releases must ship the pinned build exactly once.', playbook: 'refactor', door_type: 'one_way', verbatim_literals: [], boundary_matrix: [{ case: 'zero', input: 'n=0', expected: '0' }], error_partition: ['otherwise: 500'] }
const PKG = '{ "name": "shop", "private": true, "type": "module", "version": "1.0.0", "scripts": { "test": "node --test" } }\n'
const SMOKE = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('smoke', () => { assert.equal(1 + 1, 2) })\n"
const SHA = 'b4ffde65f46336ab88eb53be808477a3936bae11'
const RELEASE = (extra: string[] = []) =>
  ['name: release', 'on: [push]', 'permissions:', '  contents: read', 'jobs:', '  ship:', '    runs-on: ubuntu-latest', '    timeout-minutes: 10', '    steps:', `      - uses: actions/checkout@${SHA} # v4.1.1`, ...extra, '      - run: ./scripts/deploy.sh', ''].join('\n')

type Files = Record<string, string>
const done = (req: AgentTransportRequest, files: Files): Partial_ => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
/** One one_way task T1 owning PR-1 (cmd = its verify_cmd unless given). */
const oneWay = async (repo: ReturnType<typeof repoWith>, targets: string[], files: Files, verify: string, pr = verify) => {
  const transport = new ScriptedTransport({
    orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: targets, verify_cmd: verify, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'the module', spec_card: CARD } as never]),
    worker: req => done(req, files),
  })
  const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: pr }])), transport)
  return { run, gatefixes: transport.ids().filter(id => id === 'w1-T1-gatefix').length, decisions: run.board.decisions.map(item => item.decision).join('\n') }
}

// =============================================================================================
// Y2 + F1: runtime and plan time agree on the owner's P0-3 contract

describe('FIX-FINAL Y2/F1 · a NON-JS-only one-way door is proven by the four gates; the revert is advisory', () => {
  it('Y2: a YAML-only one_way release.yml change with verify `npm test` (which never reads it) is DONE, no gatefix, an advisory note', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/smoke.test.js': SMOKE, '.github/workflows/release.yml': RELEASE(), 'scripts/deploy.sh': '#!/bin/sh\necho deploy\n' })
    const { run, gatefixes, decisions } = await oneWay(repo, ['.github/workflows/release.yml'], { '.github/workflows/release.yml': RELEASE(['      - run: echo pinned']) }, 'npm test')
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(gatefixes).toBe(0)
    expect(decisions).toContain("ONE_WAY_DOOR T1: proven; advisory: restoring .github/workflows/release.yml to base leaves verify_cmd and the task's PR-* passing; a check (test or PR-*) that fails when .github/workflows/release.yml is restored to base would pin it")
  })

  it('Y4: one_way release.yml + scripts/deploy.sh with verify `npm test` is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/smoke.test.js': SMOKE, '.github/workflows/release.yml': RELEASE(), 'scripts/deploy.sh': '#!/bin/sh\necho deploy\n' })
    const { run } = await oneWay(repo, ['.github/workflows/release.yml', 'scripts/deploy.sh'], { '.github/workflows/release.yml': RELEASE(['      - run: echo pinned']), 'scripts/deploy.sh': '#!/bin/sh\nset -eu\necho deploy\n' }, 'npm test')
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('no regression: a package.json-only, a SQL-only and a Dockerfile-only one_way task with verify `npm test` are DONE', { timeout: SLOW * 3 }, async () => {
    const rows: [string, string, string][] = [
      ['package.json', PKG, PKG.replace('1.0.0', '1.1.0')],
      ['db/migrations/001_init.sql', 'CREATE TABLE payments (id INTEGER);\n', 'CREATE TABLE payments (id INTEGER, cents INTEGER NOT NULL DEFAULT 0);\n'],
      ['Dockerfile', 'FROM node:22\n', 'FROM node:24\n'],
    ]
    for (const [path, base, next] of rows) {
      const repo = repoWith({ 'package.json': PKG, 'test/smoke.test.js': SMOKE, [path]: base })
      const { run } = await oneWay(repo, [path], { [path]: next }, 'npm test')
      expect([path, run.result.status, run.result.reason]).toEqual([path, 'DONE', undefined])
    }
  })

  it('no regression: a non-JS door still fails the strict workflow audit (0 findings needed)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/smoke.test.js': SMOKE, '.github/workflows/release.yml': RELEASE() })
    const { run } = await oneWay(repo, ['.github/workflows/release.yml'], { '.github/workflows/release.yml': RELEASE([`      - uses: someorg/notify@${SHA} # v1.0.0`, '      - run: echo production']) }, 'npm test')
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: non-JS one-way door: the strict workflow audit found 1 warning\(s\) on touched files: DEVOPS-07 /)
  })

  const FEE_BASE = 'export function fee(n) {\n  return 0\n}\n'
  const FEE = 'export function fee(n) {\n  return n > 100 ? 5 : 2\n}\n'
  it('no regression: a JS money change with a real runner and a killing test is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const test = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { fee } from '../src/fee.js'\ntest('fee', () => { assert.equal(fee(100), 2); assert.equal(fee(101), 5) })\n"
    const { run } = await oneWay(repo, ['src/fee.js', 'test/fee.test.js'], { 'src/fee.js': FEE, 'test/fee.test.js': test }, 'node --test')
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('no regression: a JS fee change with a `grep` verify is FAILED ONE_WAY_DOOR_UNPROVEN', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const { run } = await oneWay(repo, ['src/fee.js'], { 'src/fee.js': FEE }, 'grep -q 100 src/fee.js')
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: one-way door: src\/fee\.js \(\.js, \d+ mutable changed-line site\(s\), 0 own mutants tested\): make verify_cmd a test runner/)
  })

  it('FIX-FINAL-3 (F7): a JS file beside a NON-JS one: the NON-JS revert is advisory there too', async () => {
    const js: OneWayFile = { path: 'src/a.js', cls: 'js', sites: 3, mutants: { killed: 3, tested: 3, timedOut: 0 } }
    const nonjs: OneWayFile = { path: 'package.json', cls: 'non-js', sites: 0, mutants: { killed: 0, tested: 0, timedOut: 0 } }
    const base = { waivers: [], models: [], verifyCmd: 'node --test', mode: 'feature', audit: { warnings: [], waivers: [] }, proofs: async () => ({ runs: [], shared: [] }), lint: () => [], revert: async () => ({ detected: false, by: '' }) }
    expect((await judgeOneWayDoor({ ...base, files: [nonjs] })).ok).toBe(true)
    expect(await judgeOneWayDoor({ ...base, files: [js, nonjs] })).toMatchObject({ ok: true, notes: [expect.stringMatching(/^advisory: restoring package\.json to base/)] })
  })
})

// =============================================================================================
// F2 + F3 plan time: NEEDS_CHECK only for mixed tasks; the literal-spray check (a warning since FIX-FINAL-3 F8)

const TORTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'phase16-audit-torture.json'), 'utf8')) as { files: Record<string, string>; tasks: PlanCheckTask[] }
const SEAM_LIVE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'phase16-audit-seam-live.json'), 'utf8')) as { files: Record<string, string>; tasks: PlanCheckTask[] }
const dirOf = (files: Record<string, string>): string => {
  const repo = tempRepo()
  for (const [path, text] of Object.entries(files)) repo.write(path, text)
  return repo.root
}
const checkOf = (draft: { files: Record<string, string>; tasks: PlanCheckTask[] }, tasks = draft.tasks) => {
  const root = dirOf(draft.files)
  return planCheck({ tasks, missionLiterals: [], importsOf: repoImportsOf(root), oneWaySignals: repoOneWaySignals(root) }).map(issue => `${issue.task_id ?? '-'}:${issue.code}`)
}
const task = (id: string, literals: string[], over: Partial<PlanCheckTask> = {}): PlanCheckTask => ({
  task_id: id,
  contract: `Wire ${id}`,
  edit_targets: [`src/${id}.js`],
  read_only_refs: [],
  depends_on: [],
  spec_card: { ...CARD, door_type: 'two_way', verbatim_literals: literals },
  ...over,
})

describe('FIX-FINAL F1/F3 · the replayed drafts: T4 needs no test target, the sprayed literals warn', () => {
  it('torture: the YAML-only one_way T4 (no test target, no owned PR-*) raises no issue; the sprayed literals only warn', () => {
    expect(checkOf(TORTURE)).toEqual([])
    expect(planCheckWarnings({ tasks: TORTURE.tasks }).map(item => item.code)).toEqual(['PLAN_CHECK_SPRAYED_LITERALS'])
    expect(planCheckWarnings({ tasks: trimTortureLiterals(TORTURE.tasks) })).toEqual([])
    const t4 = trimTortureLiterals(TORTURE.tasks).find(item => item.task_id === 'T4') as PlanCheckTask & { produces_proofs?: string[] }
    expect([t4.edit_targets, t4.produces_proofs, t4.spec_card?.door_type]).toEqual([['.github/workflows/release.yml'], [], 'one_way'])
    expect(checkOf(TORTURE, trimTortureLiterals(TORTURE.tasks))).toEqual([])
    expect(checkOf(SEAM_LIVE)).toEqual([])
  })

  it('the spray warning names the count, the literals, the tasks and the fix; it is never an issue', () => {
    const tasks = [task('a', ['A1', 'B2', 'C3', 'D4']), task('b', ['A1', 'B2', 'C3', 'D4']), task('c', ['A1', 'B2', 'C3', 'D4'])]
    expect(planCheck({ tasks, missionLiterals: [] })).toEqual([])
    expect(planCheckWarnings({ tasks })).toEqual([{ code: 'PLAN_CHECK_SPRAYED_LITERALS', message: '4 literals ("A1", "B2", "C3", "D4") are each in the spec_card.verbatim_literals of 3 or more tasks (a, b, c); keep in each task\'s verbatim_literals only the literals its own edit_targets must contain (agent-lint fails a task whose files lack one)' }])
  })

  it('no warning: shared producer/consumer literals, two tasks, two shared literals, an uncarded task', () => {
    const ok = (tasks: PlanCheckTask[]) => {
      expect(planCheck({ tasks, missionLiterals: [] })).toEqual([])
      expect(planCheckWarnings({ tasks })).toEqual([])
    }
    ok([task('a', ['X-Fee', 'X-Payout', 'E1']), task('b', ['X-Fee', 'X-Payout', 'E2'])])
    ok([task('a', ['X-Fee', 'X-Payout', 'E1']), task('b', ['X-Fee', 'X-Payout', 'E2']), task('c', ['X-Fee', 'X-Payout'])])
    ok([task('a', ['A1', 'B2', 'C3']), task('b', ['A1', 'B2', 'C3']), task('c', ['A1', 'B2'])])
    ok([task('a', ['A1', 'B2', 'C3']), task('b', ['A1', 'B2', 'C3']), { ...task('c', []), spec_card: undefined }])
  })
})

describe('FIX-FINAL F3 · prompt and tool text: verbatim_literals holds only the task\'s own literals; the prompt stays < 6,000 tokens', () => {
  const tools = buildSessionTools({ request: { role: 'opus_orchestrator' } } as never)
  const schemas = tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: z.toJSONSchema(z.object(tool.inputSchema as never)) }))
  it('rule 2c, submit_plan and the candidate spec_card say it', () => {
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain('verbatim_literals: ONLY the mission literals the files this task edits must contain, copied exactly;')
    expect(tools.find(item => item.name === 'submit_plan')?.description).toContain('Each spec_card.verbatim_literals holds only the literals the files of that task must contain.')
    expect(JSON.stringify(schemas.find(item => item.name === 'measure_task'))).toContain("verbatim_literals: only the mission literals this task's own edited files must contain.")
  })

  it('the orchestrator system prompt plus its tool schemas is < 6,000 tokens (bytes / 3)', () => {
    const tokens = Math.ceil((Buffer.byteLength(ORCHESTRATOR_SYSTEM_PROMPT) + Buffer.byteLength(JSON.stringify(schemas))) / 3)
    expect(tokens).toBeLessThan(6_000)
  })
})

// =============================================================================================
// F4: a revert mutant whose check crashes is never a catch (one classifier, the engine path)

describe('FIX-FINAL F4 · an engine one-way revert whose check is killed by a signal or cannot run is not detected', () => {
  it('a no-site JS change whose base bytes make the runner die by SIGKILL is UNPROVEN, naming the crashed check', { timeout: SLOW }, async () => {
    const VERIFY = 'node --test --test-isolation=none'
    const BASE = "export const MODE = 'off'\nif (MODE === 'off') process.kill(process.pid, 'SIGKILL')\n"
    const NEXT = "export const MODE = 'on'\nif (MODE === 'off') process.kill(process.pid, 'SIGKILL')\n"
    const TEST = "import { test } from 'node:test'\nimport { MODE } from '../src/mode.js'\ntest('loads', () => { void MODE })\n"
    const repo = repoWith({ 'package.json': PKG, 'src/mode.js': BASE, 'test/mode.test.js': TEST })
    const { run } = await oneWay(repo, ['src/mode.js'], { 'src/mode.js': NEXT }, VERIFY)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: one-way door: restoring src\/mode\.js \(\.js, no mutable changed line\) .*\(\d+ check\(s\) crashed or timed out on it: no real kill\)/)
  })

  it('a mocha-style verify_cmd that exits 3 on the revert mutant is a real kill: the one-way task is DONE', { timeout: SLOW }, async () => {
    const VERIFY = "sh -c 'node --test --test-isolation=none || exit 3'"
    const BASE = "export const MODE = 'off'\n"
    const NEXT = "export const MODE = 'on'\n"
    const TEST = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { MODE } from '../src/mode.js'\ntest('mode is on', () => { assert.equal(MODE, 'on') })\n"
    const repo = repoWith({ 'package.json': PKG, 'src/mode.js': BASE, 'test/mode.test.js': TEST })
    const { run } = await oneWay(repo, ['src/mode.js'], { 'src/mode.js': NEXT }, VERIFY)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })
})

// =============================================================================================
// 5a: strong money path words make production code a money door by path alone

describe('FIX-FINAL 5a · a strong money word in a path is a money door alone; weak words need content', () => {
  it('the original fixture packages/ledger/escrow.js `settle(a){return a}` is money, and a two_way card on it is DOWNGRADED', () => {
    const STUB = 'export function settle(a) { return a }\n'
    expect(oneWaySignalsOf('packages/ledger/escrow.js', STUB)).toEqual(['money'])
    const root = dirOf({ 'packages/ledger/escrow.js': STUB })
    const input = { tasks: [task('t1', [], { edit_targets: ['packages/ledger/escrow.js'] })], missionLiterals: [], oneWaySignals: repoOneWaySignals(root) }
    // v0.2 #30 (D4): the downgraded door is an advisory, not a refusal.
    expect(planCheck(input)).toEqual([])
    expect(planCheckAdvisories(input).map(issue => issue.code)).toEqual(['PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'])
  })

  it('every strong word, at a path-word boundary; weak words, camelCase parts, tests, verify/** and .swarm/** are not', () => {
    for (const path of ['src/escrow.ts', 'src/payment/x.js', 'src/payments/x.js', 'lib/billing.mjs', 'src/payout-job.ts', 'src/refund_handler.js', 'src/wallets/index.tsx', 'apps/invoice/v.vue']) {
      expect([path, oneWaySignalsOf(path, 'export const x = 1\n')]).toEqual([path, ['money']])
    }
    for (const path of ['src/ledger/store.js', 'src/accounts/x.ts', 'src/balance.js', 'src/components/PaymentIcon.tsx', 'src/escrowed.js', 'test/escrow.test.js', 'verify/models/escrow.model.mjs', '.swarm/escrow.js', 'src/payments/types.d.ts', 'docs/billing.md', 'assets/invoice.svg']) {
      expect([path, oneWaySignalsOf(path, 'export const x = 1\n')]).toEqual([path, []])
    }
  })
})

// =============================================================================================
// F6: the two surviving plants (L3, L4)

describe('FIX-FINAL F6 · multi-digit pid backups are verify scratch; the changedCodeFiles clause is pinned', () => {
  it('L3: a multi-digit pid backup name is scratch, and a dead one is restored by the sweep', () => {
    expect(['.cswarm-mutant-backup', '.cswarm-mutant-backup.7', '.cswarm-mutant-backup.12345', './.cswarm-mutant-backup.4194304'].map(isVerifyScratchPath)).toEqual([true, true, true, true])
    expect(['.cswarm-mutant-backup.', '.cswarm-mutant-backup.12a', 'src/.cswarm-mutant-backup.12'].map(isVerifyScratchPath)).toEqual([false, false, false])
    const repo = tempRepo()
    repo.write('src/a.js', 'export const a = 2\n')
    repo.commit('a')
    const sha = (text: string) => createHash('sha256').update(text).digest('hex')
    const backup = JSON.stringify({ file: 'src/a.js', bytes: Buffer.from('export const a = 1\n').toString('base64'), original_sha256: sha('export const a = 1\n'), mutant_sha256: sha('export const a = 2\n') })
    writeFileSync(join(repo.root, '.cswarm-mutant-backup.99999999'), backup)
    const sweep = restoreMutantBackup(repo.root)
    expect(sweep.error, JSON.stringify(sweep)).toBeUndefined()
    expect(sweep.restored).toEqual(['src/a.js'])
    expect(readFileSync(join(repo.root, 'src/a.js'), 'utf8')).toBe('export const a = 1\n')
  })

  it('L4: a backup left in a repo whose info/exclude lost the line is never a changed code file', () => {
    const repo = tempRepo()
    repo.write('src/a.js', 'export const a = 1\n')
    repo.commit('a')
    repo.write('src/a.js', 'export const a = 2\n')
    writeFileSync(join(repo.root, '.cswarm-mutant-backup.12345'), '{}')
    expect(changedCodeFiles(repo.root)).toEqual(['src/a.js'])
  })
})
