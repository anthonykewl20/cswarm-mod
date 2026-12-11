// v0.1.16 INTEG-2: the W1-A one_way classifier (content-backed doors; tests, verify/**, .swarm/**
// and docs never signal) composes with P0-3's per-file proof gate. Temp git repos and scripted
// agents: zero live model or API calls.
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SpecCard, TaskPacket } from '../shared/schemas'
import { repoOneWaySignals } from '../supervisor/plan-prep'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const CARD: SpecCard = { why: 'Payouts must charge the agreed fee exactly once.', playbook: 'refactor', door_type: 'one_way', verbatim_literals: [], boundary_matrix: [{ case: 'zero', input: 'n=0', expected: '0' }], error_partition: ['otherwise: 500'] }
const RUNNER = 'node --test test/*.test.js'
const PKG = '{ "name": "shop", "private": true, "type": "module", "version": "1.0.0" }\n'
const MONEY = 'src/payments/fee.js'
const FEE_BASE = 'export function fee(amountCents, vip) {\n  return amountCents * 0\n}\n'
const FEE = 'export function fee(amountCents, vip) {\n  if (amountCents > 100 && vip) return amountCents - 5\n  return amountCents\n}\n'
const nodeTest = (imports: string[], body: string[]) => ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", ...imports, "test('it holds', () => {", ...body.map(line => `  ${line}`), '})', ''].join('\n')
const FEE_TEST = nodeTest(["import { fee } from '../src/payments/fee.js'"], ['assert.equal(fee(200, true), 195)', 'assert.equal(fee(200, false), 200)', 'assert.equal(fee(100, true), 100)', 'assert.equal(fee(101, true), 96)', 'assert.equal(fee(50, false), 50)'])

const done = (req: AgentTransportRequest, files: Record<string, string>): Partial_ => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
const run = async (base: Record<string, string>, targets: string[], files: Record<string, string>, verify: string, door: 'one_way' | 'two_way' = 'one_way') => {
  const repo = repoWith({ 'package.json': PKG, ...base })
  const transport = new ScriptedTransport({
    orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: targets, verify_cmd: verify, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'fee', spec_card: { ...CARD, door_type: door } } as never]),
    worker: req => done(req, files),
  })
  const result = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: verify }])), transport)
  rmSync(repo.root, { recursive: true, force: true })
  return result
}

describe('INTEG-2 · W1-A one_way classifier x P0-3 one-way proof', () => {
  it('the classifier sees the money file (not its test, verify/** or .swarm/**); a two_way plan of it is refused', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': PKG, [MONEY]: FEE_BASE, 'test/fee.test.js': FEE_BASE, 'verify/fee.js': FEE_BASE, '.swarm/fee.js': FEE_BASE })
    const signals = repoOneWaySignals(repo.root)
    expect(signals(MONEY)).toEqual(['money'])
    for (const path of ['test/fee.test.js', 'verify/fee.js', '.swarm/fee.js', 'package.json']) expect(signals(path), path).toEqual([])
    const downgraded = await run({ [MONEY]: FEE_BASE }, [MONEY, 'test/fee.test.js'], { [MONEY]: FEE, 'test/fee.test.js': FEE_TEST }, RUNNER, 'two_way')
    expect(downgraded.result.status).not.toBe('DONE')
    // planVia surfaces the plan_waves refusal text (PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR's message).
    expect(downgraded.result.reason).toContain(`T1: edits ${MONEY} (money) but its spec_card says two_way; mark it one_way`)
  })

  it('a one_way JS money change with a real test runner reaches DONE', { timeout: SLOW }, async () => {
    const { result } = await run({ [MONEY]: FEE_BASE }, [MONEY, 'test/fee.test.js'], { [MONEY]: FEE, 'test/fee.test.js': FEE_TEST }, RUNNER)
    expect(result.status, result.reason).toBe('DONE')
  })

  it('the same change with a grep verify ends ONE_WAY_DOOR_UNPROVEN', { timeout: SLOW }, async () => {
    const { result } = await run({ [MONEY]: FEE_BASE }, [MONEY, 'test/fee.test.js'], { [MONEY]: FEE, 'test/fee.test.js': FEE_TEST }, `grep -q vip ${MONEY}`)
    expect(result.status).toBe('FAILED')
    expect(result.reason).toMatch(/^ONE_WAY_DOOR_UNPROVEN: T1: /)
  })

  it('a package.json-only one_way change (with a test that reads it) reaches DONE', { timeout: SLOW }, async () => {
    const pkgTest = nodeTest(["import { readFileSync } from 'node:fs'"], ["assert.match(readFileSync('package.json', 'utf8'), /\"engines\"/)"])
    const { result } = await run({ 'test/pkg.test.js': pkgTest }, ['package.json'], { 'package.json': PKG.replace('"version"', '"engines": { "node": ">=24" }, "version"') }, RUNNER)
    expect(result.status, result.reason).toBe('DONE')
  })
})
