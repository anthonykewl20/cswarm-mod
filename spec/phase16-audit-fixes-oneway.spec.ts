// v0.1.16 audit fix P0-3 · no ONE_WAY_DOOR_WAIVER_REFUSED deadlock. A one-way door is proven by the
// file types it touched: a config-only task (package.json, *.sql, yml + *.sh) by the workflow audit,
// agent-lint and its PR-* commands; a JS logic task by a passing verify model row, or by its PR-*
// suites plus every sampled changed-line mutant killed. Replays of the audit's Y4-Y7 shapes.
// Temp git repos and scripted agents: zero live model or API calls.
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SpecCard, TaskPacket } from '../shared/schemas'
import { serializeVerifyLedger, verifyRun } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import type { AgentTransportRequest } from '../supervisor/transport'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const CARD: SpecCard = {
  why: 'Releases must ship the pinned build exactly once.',
  playbook: 'refactor',
  door_type: 'one_way',
  verbatim_literals: [],
  boundary_matrix: [{ case: 'zero rate', input: 'rateBps=0', expected: '0' }],
  error_partition: ['otherwise: 500'],
}
const VERIFY = 'node --test test/*.test.js'
const PKG = '{ "name": "shop", "private": true, "type": "module", "version": "1.0.0" }\n'
const SHA = 'b4ffde65f46336ab88eb53be808477a3936bae11'
const RELEASE = (extra: string[] = []) =>
  ['name: release', 'on: [push]', 'permissions:', '  contents: read', 'jobs:', '  ship:', '    runs-on: ubuntu-latest', '    timeout-minutes: 10', '    steps:', `      - uses: actions/checkout@${SHA} # v4.1.1`, '      - run: ./scripts/deploy.sh', ...extra, ''].join('\n')
/** DEVOPS-05: a touched job without timeout-minutes: is blocking. */
const RELEASE_NO_TIMEOUT = RELEASE().replace('    timeout-minutes: 10\n', '')
const DEPLOY = '#!/bin/sh\nset -eu\necho "deploying $1"\n'
/** A node:test file that reads the config files the task edits (the task's test-runner verify). */
const configTest = (checks: string[]) =>
  ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { readFileSync } from 'node:fs'", '', "test('the release config holds', () => {", ...checks.map(line => `  ${line}`), '})', ''].join('\n')

const done = (req: AgentTransportRequest, files: Record<string, string>): Partial_ => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
const oneWay = (targets: string[], verify = VERIFY, mode = 'feature') => (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: targets, verify_cmd: verify, produces_proofs: ['PR-1'] }), task_mode: mode, test_seam: 'the release config', spec_card: CARD } as never])
const mission = (pr = VERIFY) => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: pr }]))

describe('P0-3: one-way doors are proven by the file types they touched', () => {
  it('P0-3a: Y7 a one_way package.json-only task is DONE (the no-operators micro_mutation waiver is inherent)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/pkg.test.js': configTest(["assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).version, '1.1.0')"]) })
    const transport = new ScriptedTransport({ orchestrator: oneWay(['package.json']), worker: req => done(req, { 'package.json': PKG.replace('1.0.0', '1.1.0') }) })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(run.board.tasks.T1?.status).toBe('DONE')
  })

  it('P0-3a: a one_way package.json-only task with a non-test verify is DONE too (micro_mutation can never apply to JSON)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG })
    const verify = 'grep -q 1.1.0 package.json'
    const transport = new ScriptedTransport({ orchestrator: oneWay(['package.json'], verify), worker: req => done(req, { 'package.json': PKG.replace('1.0.0', '1.1.0') }) })
    const run = await runMission(repo, mission(verify), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('P0-3b: Y6 a one_way *.sql migration task is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'migrations/001_init.sql': 'CREATE TABLE orders (id INTEGER PRIMARY KEY);\n', 'test/sql.test.js': configTest(["assert.match(readFileSync('migrations/002_total.sql', 'utf8'), /ALTER TABLE orders ADD COLUMN total_cents/)"]) })
    const transport = new ScriptedTransport({ orchestrator: oneWay(['migrations/002_total.sql']), worker: req => done(req, { 'migrations/002_total.sql': 'ALTER TABLE orders ADD COLUMN total_cents INTEGER NOT NULL DEFAULT 0;\n' }) })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('P0-3c: Y4 release.yml + scripts/deploy.sh is DONE when the workflow audit is clean', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, '.github/workflows/release.yml': RELEASE(), 'scripts/deploy.sh': '#!/bin/sh\necho todo\n', 'test/release.test.js': configTest(["assert.match(readFileSync('scripts/deploy.sh', 'utf8'), /set -eu/)", "assert.match(readFileSync('.github/workflows/release.yml', 'utf8'), /production/)"]) })
    const transport = new ScriptedTransport({
      orchestrator: oneWay(['.github/workflows/release.yml', 'scripts/deploy.sh']),
      worker: req => done(req, { '.github/workflows/release.yml': RELEASE(['      - run: echo production']), 'scripts/deploy.sh': DEPLOY }),
    })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('P0-3c: Y5 release.yml + package.json is DONE when the workflow audit is clean', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, '.github/workflows/release.yml': RELEASE(), 'test/release.test.js': configTest(["assert.match(readFileSync('package.json', 'utf8'), /1\\.1\\.0/)", "assert.match(readFileSync('.github/workflows/release.yml', 'utf8'), /production/)"]) })
    const transport = new ScriptedTransport({
      orchestrator: oneWay(['.github/workflows/release.yml', 'package.json']),
      worker: req => done(req, { '.github/workflows/release.yml': RELEASE(['      - run: echo production']), 'package.json': PKG.replace('1.0.0', '1.1.0') }),
    })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('P0-3c: release.yml + scripts/deploy.sh FAILS WORKFLOW_AUDIT_FAILED on a blocking audit finding', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, '.github/workflows/release.yml': RELEASE(), 'scripts/deploy.sh': '#!/bin/sh\necho todo\n', 'test/release.test.js': configTest(["assert.match(readFileSync('scripts/deploy.sh', 'utf8'), /set -eu/)"]) })
    const transport = new ScriptedTransport({
      orchestrator: oneWay(['.github/workflows/release.yml', 'scripts/deploy.sh']),
      worker: req => done(req, { '.github/workflows/release.yml': RELEASE_NO_TIMEOUT, 'scripts/deploy.sh': DEPLOY }),
    })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^WORKFLOW_AUDIT_FAILED: T1: 1 blocking finding\(s\): DEVOPS-05 \.github\/workflows\/release\.yml:/)
  })

  it('P0-3d: a config-only one_way task whose PR-* command fails names that command', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'test/pkg.test.js': configTest(["assert.ok(readFileSync('package.json', 'utf8'))"]) })
    const transport = new ScriptedTransport({ orchestrator: oneWay(['package.json']), worker: req => done(req, { 'package.json': PKG.replace('1.0.0', '1.1.0') }) })
    const run = await runMission(repo, mission('grep -q 2.0.0 package.json'), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: non-JS one-way door: PR-1 `grep -q 2\.0\.0 package\.json` exited 1/)
  })

  it('P0-3d: a config-only one_way task that breaks an agent-lint rule names the finding', { timeout: SLOW }, async () => {
    const lint = JSON.stringify({ rules: [{ id: 'no-latest', forbid_regex: '"latest"', message: 'pin dependency versions' }] })
    const repo = repoWith({ 'package.json': PKG, 'verify/agent-lint.json': lint, 'test/pkg.test.js': configTest(["assert.ok(readFileSync('package.json', 'utf8'))"]) })
    const transport = new ScriptedTransport({ orchestrator: oneWay(['package.json']), worker: req => done(req, { 'package.json': PKG.replace('"version"', '"dependencies": { "left-pad": "latest" }, "version"') }) })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: non-JS one-way door: agent-lint found 1 finding\(s\): LINT_\w+ package\.json:1; fix them/)
  })
})

// A JS fee rule with exactly three mutable operators (>, &&, ===); the test pins two of them.
const FEE_BASE = 'export function fee(n, vip) {\n  return 0\n}\n'
const FEE = 'export function fee(n, vip) {\n  if (n > 100 && vip) return 5\n  return n === 0 ? 1 : 2\n}\n'
const FEE_TEST = (pinBoundary: boolean) =>
  [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { fee } from '../src/fee.js'",
    "test('fee', () => {",
    '  assert.equal(fee(200, true), 5)',
    '  assert.equal(fee(200, false), 2)',
    '  assert.equal(fee(50, true), 2)',
    '  assert.equal(fee(0, false), 1)',
    ...(pinBoundary ? ['  assert.equal(fee(100, true), 2)', '  assert.equal(fee(101, true), 5)'] : []),
    '})',
    '',
  ].join('\n')

// An escrow block in cents pinned by an exhaustive verify model (as in the 100x engine spec).
const ESCROW = `export function createEscrow(amountCents) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('bad amount')
  return { held: amountCents, paid: 0, refunded: 0, settled: false }
}
export function settleEscrow(escrow, refundCents) {
  if (escrow.settled) throw new Error('already settled')
  if (!Number.isInteger(refundCents) || refundCents < 0 || refundCents > escrow.held) throw new Error('bad refund')
  return { held: 0, paid: escrow.held - refundCents, refunded: refundCents, settled: true }
}
`
const ESCROW_MODEL = `let api
export const escrowModel = {
  name: 'escrow',
  targetExports: [{ modulePath: 'src/escrow.mjs', symbols: ['createEscrow', 'settleEscrow'] }],
  bind(exports) { api = exports['src/escrow.mjs'] },
  initialStates: [{ escrow: null, deposited: 0 }],
  actions: {
    createEscrow: {
      inputs: [10000, 0],
      precondition: (s, cents) => s.escrow === null && Number.isInteger(cents) && cents > 0,
      step: (s, cents) => (s.escrow !== null ? { refused: true } : { escrow: api.createEscrow(cents), deposited: cents }),
      postcondition: (before, cents, after) => after.escrow.held === cents,
    },
    settleEscrow: {
      // W1-B real-kill rule: every refund bound is asserted, so each mutant of the bounds check fails an assertion.
      inputs: [{ refund: 2500 }, { refund: 0 }, { refund: 10000 }, { refund: -1 }, { refund: 10001 }],
      precondition: (s, i) => s.escrow !== null && !s.escrow.settled,
      step: (s, i) => {
        if (s.escrow === null || s.escrow.settled) return { refused: true }
        try {
          return { escrow: api.settleEscrow(s.escrow, i.refund), deposited: s.deposited }
        } catch {
          return { escrow: s.escrow, deposited: s.deposited, rejected: i.refund }
        }
      },
      postcondition: (before, i, after) => (i.refund >= 0 && i.refund <= before.escrow.held ? after.escrow.settled === true && after.escrow.refunded === i.refund : after.rejected === i.refund && after.escrow.settled === false),
    },
  },
  invariants: {
    'conserves-cents': s => s.escrow === null || s.escrow.held + s.escrow.paid + s.escrow.refunded === s.deposited,
  },
  liveness: { settles: { isGoal: s => s.escrow !== null && s.escrow.settled } },
}
`
const ESCROW_ROW: VerifyRow = { property_id: 'escrow-conserves', kind: 'block', tier: 'unverified', status: 'never_run', covered_files: ['src/escrow.mjs'], files_sha256: '-', model_export: 'verify/models/escrow.model.mjs#escrowModel', red_proven: false, mutants: '-', updated_commit: '-' }

describe('P0-3: JS logic one-way doors keep the strict proof', () => {
  it('P0-3e: a JS logic one_way task with 2/3 changed-line mutants killed FAILS with guidance naming the ratio', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const transport = new ScriptedTransport({ orchestrator: oneWay(['src/fee.js', 'test/fee.test.js']), worker: req => done(req, { 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST(false) }) })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status).toBe('FAILED')
        expect(run.result.reason).toMatch(/^SURVIVING_MUTANT: T1: one-way door: 2 killed \+ 0 timed out of 3 sampled changed-line mutant\(s\); needs every sampled mutant killed or timed out, or a passing block\/seam verify model row pinning src\/fee\.js/)
  })

  it('P0-3e: the same task whose test pins every operator is DONE (PR-* pass, 3/3 killed, 0 waivers)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, 'src/fee.js': FEE_BASE })
    const transport = new ScriptedTransport({ orchestrator: oneWay(['src/fee.js', 'test/fee.test.js']), worker: req => done(req, { 'src/fee.js': FEE, 'test/fee.test.js': FEE_TEST(true) }) })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('P0-3f: a JS one_way task proven by a passing exhaustive verify model row is DONE (its micro_mutation waiver tolerated)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/escrow.mjs': ESCROW, 'verify/models/escrow.model.mjs': ESCROW_MODEL, 'verify/ledger.tsv': serializeVerifyLedger([ESCROW_ROW]) })
    expect((await verifyRun(repo.root)).ok).toBe(true)
    repo.commit('verify run')
    const transport = new ScriptedTransport({
      orchestrator: oneWay(['src/escrow.mjs'], 'true'),
      worker: req => done(req, { 'src/escrow.mjs': ESCROW.replace("'bad amount'", "'amount must be a positive whole number of cents'") }),
    })
    const run = await runMission(repo, mission('true'), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('P0-3f: the same JS task without the model row FAILS ONE_WAY_DOOR_UNPROVEN, naming its own untested sites and the model row it needs', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/escrow.mjs': ESCROW })
    const transport = new ScriptedTransport({
      orchestrator: oneWay(['src/escrow.mjs'], 'true'),
      worker: req => done(req, { 'src/escrow.mjs': ESCROW.replace("'bad amount'", "'amount must be a positive whole number of cents'") }),
    })
    const run = await runMission(repo, mission('true'), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: one-way door: src\/escrow\.mjs \(\.mjs, \d+ mutable changed-line site\(s\), 0 own mutants tested\): make verify_cmd a test runner that kills its changed-line mutants, or add a passing block\/seam verify model row pinning it/)
  })
})
