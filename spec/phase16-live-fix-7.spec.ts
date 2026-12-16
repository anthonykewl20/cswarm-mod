// FIX-LIVE-7 (v0.1.16): in torture Run 7 reviewer-w2 failed wave 2 with two fixes for one finding:
// the source (`audit-monolith.js`: a Date becomes {}, a '__proto__' key sets the prototype) and a
// regression test for it (`test/escrow.test.js`). The fix cycle made them two parallel fix tasks from
// the same staging commit. The test task could not see the source fix, so its new test failed on its
// own base (21/22; 22/22 with the sibling merged), the worker reported a contradictory spec and the
// mission BLOCKED. Telemetry filed that worker-declared blocker as TRANSPORT_ERROR.
//
// Now fixes to files that one task of waves 1..N edited together run as ONE fix task, whose edit
// targets are their union and whose contract lists every fix item; fixes to unrelated files stay
// parallel, one task per file. A WORKER_BLOCKER_* stop gets the gate category that fits, never
// TRANSPORT_ERROR. Every scenario runs a real git repo and the real gates; no model.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { ReviewPacket, TaskPacket } from '../shared/schemas'
import { coupledFixGroups } from '../supervisor/swarm-engine'
import { failureCategoryOfCode, outcomesPath, readTelemetryOutcomes } from '../supervisor/telemetry'
import type { AgentTransportRequest } from '../supervisor/transport'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, planVia, repoWith, reviewPacket, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

// ---------------------------------------------------------------------------------------------
// Fixtures: the R7 review replayed on a 2-file redaction module (real node:test, real gates).

const R7 = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'fix-live-7-review-r7.json'), 'utf8')) as { fixes: ReviewPacket['fixes'] }
const VERIFY = 'node --test test/*.test.js'
const PKG = { 'package.json': '{ "name": "audit", "private": true, "type": "module" }\n' }
const SRC = 'src/audit.js'
const TEST = 'test/audit.test.js'

/** T1's first pass: the R7 bug (every object recursed; `out[key] =` lets '__proto__' set the prototype). */
const AUDIT_BUGGY = [
  "const SENSITIVE = new Set(['token', 'password'])",
  'export function redact(value) {',
  "  if (value === null || typeof value !== 'object') return value",
  '  const out = {}',
  "  for (const [key, inner] of Object.entries(value)) out[key] = SENSITIVE.has(key.toLowerCase()) ? '[REDACTED]' : redact(inner)",
  '  return out',
  '}',
  '',
].join('\n')
/** The reviewer's required source fix, applied. */
const AUDIT_FIXED = [
  "const SENSITIVE = new Set(['token', 'password'])",
  'export function redact(value) {',
  "  if (value === null || typeof value !== 'object') return value",
  '  const proto = Object.getPrototypeOf(value)',
  '  if (proto !== Object.prototype && proto !== null) return value',
  '  const out = {}',
  '  for (const [key, inner] of Object.entries(value)) {',
  "    Object.defineProperty(out, key, { value: SENSITIVE.has(key.toLowerCase()) ? '[REDACTED]' : redact(inner), enumerable: true, writable: true, configurable: true })",
  '  }',
  '  return out',
  '}',
  '',
].join('\n')
const TEST_T1 = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { redact } from '../src/audit.js'",
  '',
  "test('redact hides sensitive keys at any depth and keeps the rest', () => {",
  "  assert.deepEqual(redact({ Token: 'x', nested: { password: 'p' }, safe: 1 }), { Token: '[REDACTED]', nested: { password: '[REDACTED]' }, safe: 1 })",
  '})',
  "test('a primitive or null passes through', () => {",
  '  assert.equal(redact(null), null)',
  "  assert.equal(redact('s'), 's')",
  '})',
  '',
].join('\n')
/** The reviewer's required regression test, appended: red on AUDIT_BUGGY, green on AUDIT_FIXED. */
const TEST_FIXED = [
  TEST_T1.trimEnd(),
  "test('a Date passes through and a __proto__ key stays an own property', () => {",
  '  assert.ok(redact({ at: new Date(0) }).at instanceof Date)',
  '  const out = redact(JSON.parse(\'{"__proto__":{"token":"t"}}\'))',
  '  assert.equal(Object.getPrototypeOf(out), Object.prototype)',
  "  assert.equal(Object.hasOwn(out, '__proto__'), true)",
  "  assert.equal(Object.getOwnPropertyDescriptor(out, '__proto__').value.token, '[REDACTED]')",
  '})',
  '',
].join('\n')

const isFix = (req: AgentTransportRequest): boolean => req.taskId?.startsWith('fix-') === true
const done = (req: AgentTransportRequest, files: Record<string, string>): Partial_ => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}

/**
 * The R7 fix worker, honestly scripted: it writes what its edit targets allow. Holding only the test
 * file it adds the test, sees it fail against the unfixed source and reports a contradictory spec,
 * exactly as w2-fix-w2-c1-2-retry1 did.
 */
const r7Worker = (req: AgentTransportRequest): Partial_ => {
  if (!isFix(req)) return done(req, { [SRC]: AUDIT_BUGGY, [TEST]: TEST_T1 })
  const targets = (req.task as TaskPacket).edit_targets
  if (targets.includes(SRC) && targets.includes(TEST)) return done(req, { [SRC]: AUDIT_FIXED, [TEST]: TEST_FIXED })
  if (targets.includes(SRC)) return done(req, { [SRC]: AUDIT_FIXED })
  writeText(join(req.cwd, TEST), TEST_FIXED)
  return {
    outcome: 'FAILED',
    blocker: { kind: 'contradictory_spec', summary: `I added the requested test to ${TEST}. It fails because ${SRC} still has the bug, and ${SRC} is read-only for this task.`, requested_paths: [] },
  }
}

const r7Transport = () =>
  new ScriptedTransport({
    orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [SRC, TEST], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'redact() exported from src/audit.js' } as never]),
    reviewer: (req, nth) => ({ packet: nth === 1 ? reviewPacket(req, 'FAIL', R7.fixes) : reviewPacket(req, 'PASS') }),
    worker: r7Worker,
  })

const fixCalls = (transport: ScriptedTransport) => transport.calls.filter(call => isFix(call))

// ---------------------------------------------------------------------------------------------

describe('FIX-LIVE-7: coupledFixGroups', () => {
  it('files one task edited together form one group; unrelated files stay one per file, in file order', () => {
    expect(coupledFixGroups([SRC, TEST], [[SRC, TEST]])).toEqual([[SRC, TEST]])
    expect(coupledFixGroups(['src/a.ts', 'src/b.ts'], [['src/a.ts'], ['src/b.ts']])).toEqual([['src/a.ts'], ['src/b.ts']])
    // transitive: a~t (task 1), b~t (task 2) -> one group; c stays alone
    expect(coupledFixGroups(['src/a.js', 'src/b.js', 'src/c.js', 't/x.test.js'], [['src/a.js', 't/x.test.js'], ['src/b.js', 't/x.test.js'], ['src/c.js']])).toEqual([['src/a.js', 'src/b.js', 't/x.test.js'], ['src/c.js']])
    // a task's other files that the review did not touch never join a group
    expect(coupledFixGroups(['src/a.js', 'src/c.js'], [['src/a.js', 't/x.test.js'], ['src/c.js', 't/x.test.js']])).toEqual([['src/a.js'], ['src/c.js']])
  })
})

describe('FIX-LIVE-7: a failed review\'s dependent fixes run as one fix task', () => {
  it('(a) the R7 review (source fix + its test) is one fix task holding both files; it passes every gate and the mission is DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ ...PKG, [SRC]: 'export {}\n' })
    const transport = r7Transport()
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(run.result.reason).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    const fixes = fixCalls(transport)
    expect(fixes.map(call => call.taskId)).toEqual(['fix-w1-c1-1'])
    const task = fixes[0]?.task as TaskPacket
    expect(task.edit_targets).toEqual([SRC, TEST])
    for (const fix of R7.fixes) {
      expect(task.contract).toContain(fix.issue)
      expect(task.contract).toContain(fix.required_fix)
    }
    expect(task.test_seam).toBe('redact() exported from src/audit.js')
    expect(task.contract).toContain('a test you add must pass with your own source fix')
    expect(JSON.stringify(transport.calls.find(call => call.role === 'opus_reviewer')?.prompt)).toContain('one per file (files one task edited together, such as a source and its test, share one)')
    expect(fixes[0]?.maxTurns).toBe(transport.calls.find(call => call.taskId === 'T1')?.maxTurns)
    expect(run.board.waves[0]).toMatchObject({ task_ids: ['T1', 'fix-w1-c1-1'], review_cycles: 2, phase: 'MERGED' })
    expect(transport.ids().filter(id => id.startsWith('reviewer'))).toEqual(['reviewer-w1', 'reviewer-w1-c2'])
    expect(repo.git('show', `swarm/${MISSION_ID}:${SRC}`).trim()).toBe(AUDIT_FIXED.trim())
    expect(repo.git('show', `swarm/${MISSION_ID}:${TEST}`).trim()).toBe(TEST_FIXED.trim())
    // the gates ran on the merged fix task's edits, as on any fix task
    expect(run.board.decisions.some(item => item.decision.startsWith(`BASE_REGRESSION_REPLAY fix-w1-c1-1: the base versions of ${TEST} still pass`))).toBe(true)
  })

  it('(b) fixes on files that no task edited together stay parallel, one task per file', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.ts'] })]),
      reviewer: (req, nth) =>
        nth === 1
          ? {
              packet: reviewPacket(req, 'FAIL', [
                { outcome_id: 'OC-1', file: 'src/a.ts', issue: 'no header row', required_fix: 'export a header row constant' },
                { outcome_id: 'OC-1', file: 'src/b.ts', issue: 'no footer row', required_fix: 'export a footer row constant' },
              ]),
            }
          : { packet: reviewPacket(req, 'PASS') },
      worker: req => doneWorker(req, isFix(req) ? 'done fixed' : 'done'),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status).toBe('DONE')
    // The two fixes run in parallel: which starts first is not part of the contract (#21: worktree setup is async).
    const fixes = [...fixCalls(transport)].sort((x, y) => String(x.taskId).localeCompare(String(y.taskId)))
    expect(fixes.map(call => [call.taskId, (call.task as TaskPacket).edit_targets])).toEqual([
      ['fix-w1-c1-1', ['src/a.ts']],
      ['fix-w1-c1-2', ['src/b.ts']],
    ])
    expect((fixes[0]?.task as TaskPacket).contract).not.toContain('footer')
    expect((fixes[1]?.task as TaskPacket).contract).not.toContain('header')
  })
})

describe('FIX-LIVE-7: a worker-declared blocker is not a transport error', () => {
  it('(c) each WORKER_BLOCKER_* code maps to its gate category', () => {
    expect(failureCategoryOfCode('WORKER_BLOCKER_CONTRADICTORY_SPEC')).toBe('OUTCOME_MISS')
    expect(failureCategoryOfCode('WORKER_BLOCKER_BROKEN_TOOLCHAIN')).toBe('VERIFY_FAIL')
    expect(failureCategoryOfCode('WORKER_BLOCKER_MISSING_ENV_OR_CRED')).toBe('VERIFY_FAIL')
    expect(failureCategoryOfCode('SPAWN_FAILED')).toBe('TRANSPORT_ERROR')
  })

  it('(c) the telemetry row of a contradictory-spec stop says OUTCOME_MISS, the mission row keeps its code', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      worker: () => ({ outcome: 'FAILED', blocker: { kind: 'contradictory_spec', summary: 'the contract asks for two incompatible header orders', requested_paths: [] } }),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status).toBe('BLOCKED')
    expect(run.result.reason).toMatch(/^WORKER_BLOCKER_CONTRADICTORY_SPEC: T1:/)
    const rows = readTelemetryOutcomes(outcomesPath(repo.root)).rows.filter(row => row.task_id === 'T1' && row.mission_id === MISSION_ID)
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.blocker_kind).toBe('contradictory_spec')
      expect(row.review.failure_category).toBe('OUTCOME_MISS')
    }
  })
})
