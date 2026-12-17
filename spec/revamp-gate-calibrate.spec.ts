// v0.2 E10.6 (#29, design §3.8, audit §2.5) · deterministic gate strength.
//   1. calibration: the median of 3 runs on a throwaway checkout (an outlier never moves it), recorded
//      once per batch and reused;
//   2. the gate derives its mutant cap and timeouts from the recorded baseline, never from its own
//      run's timing: a slow (loaded) clock during the gate run leaves the cap unchanged, and the same
//      task gets the same cap on a loaded and an idle machine (end to end, a simulated clock);
//   3. an INCONCLUSIVE red-on-base check is retried once, then it fails; one that could not run is not.
// Calibration runners and clocks are injected: no wall-clock timing is asserted.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import { CALIBRATION_RUNS, CALIBRATION_SINGLE_RUN_MS, calibrateVerifyBaseline, calibrationId, gateBaselineMs, medianOf } from '../supervisor/gates/calibrate'
import type { CalibrationDeps, CalibrationRun, VerifyBaseline, VerifyBaselineStore } from '../supervisor/gates/calibrate'
import { REDCHECK_MAX_ATTEMPTS, adaptiveMutantCap, redCheckTimeoutMs, runRedOnBaseCheck } from '../supervisor/mutation-gate'
import { proofLedgerPath } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { SwarmEngine, mutantCapFor, mutationTimingFor } from '../supervisor/swarm-engine'
import type { AgentTransportRequest } from '../supervisor/transport'
import { redCheckWorktreePath } from '../supervisor/worktree-manager'
import { validateSwarmEvent } from '../shared/schemas'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const CMD = 'node --test test/*.test.js'

/** Fake calibration deps: each run takes the next scripted duration; worktree calls are logged. */
function fakeDeps(durations: readonly number[], over: Partial<CalibrationRun> = {}) {
  const calls: string[] = []
  let n = 0
  const deps: Partial<CalibrationDeps> = {
    createWorktree: async (_root, id, base) => {
      calls.push(`create ${id} ${base}`)
      return `/nowhere/${id}`
    },
    removeWorktree: async (_root, id) => {
      calls.push(`remove ${id}`)
    },
    runVerify: async input => {
      calls.push(`run ${input.cwd}`)
      const durationMs = durations[n++] ?? 0
      return { durationMs, exitCode: 0, timedOut: false, aborted: false, ...over }
    },
    now: () => new Date('2026-12-17T00:00:00.000Z'),
  }
  return { deps, calls, runs: () => n }
}

const calibrate = (store: VerifyBaselineStore, deps: Partial<CalibrationDeps>, onRecord?: (record: VerifyBaseline) => unknown) =>
  calibrateVerifyBaseline({ repoRoot: '/repo', base: 'abc123', cmd: CMD, store, logDir: tempDir(), deps, ...(onRecord === undefined ? {} : { onRecord }) })

describe('calibration: median of 3 on a throwaway checkout, once per batch', () => {
  it('the median of 3 is the baseline: one slow outlier, wherever it falls, never moves it', async () => {
    expect([medianOf([400, 9_000, 420]), medianOf([9_000, 400, 420]), medianOf([420, 400, 9_000])]).toEqual([420, 420, 420])
    const first = fakeDeps([400, 9_000, 420])
    const record = await calibrate(new Map(), first.deps)
    expect(first.runs()).toBe(CALIBRATION_RUNS)
    expect(record).toMatchObject({ cmd: CMD, base: 'abc123', median_ms: 420, samples_ms: [400, 9_000, 420], timed_out: 0 })
    // The outlier alone (as a mean would) would have meant no mutants at all.
    expect([adaptiveMutantCap(record?.median_ms ?? Number.NaN), adaptiveMutantCap((400 + 9_000 + 420) / 3)]).toEqual([12, 3])
  })

  it('runs in a throwaway checkout of the base, removed afterwards, even when a run throws', async () => {
    const ok = fakeDeps([100, 100, 100])
    await calibrate(new Map(), ok.deps)
    const id = calibrationId(CMD)
    expect(ok.calls).toEqual([`create ${id} abc123`, ...Array(3).fill(`run /nowhere/${id}`), `remove ${id}`])
    const broken = fakeDeps([])
    const store: VerifyBaselineStore = new Map()
    await expect(calibrate(store, { ...broken.deps, runVerify: async () => Promise.reject(new Error('spawn failed')) })).rejects.toThrow()
    expect(broken.calls).toEqual([`create ${id} abc123`, `remove ${id}`])
    expect(store.size).toBe(0)
  })

  it('the baseline is recorded once per batch and reused: no second calibration, one record', async () => {
    const store: VerifyBaselineStore = new Map()
    const records: VerifyBaseline[] = []
    const first = fakeDeps([300, 310, 320, 5_000, 5_000, 5_000])
    const a = await calibrate(store, first.deps, record => records.push(record))
    const b = await calibrate(store, first.deps, record => records.push(record))
    expect(first.runs()).toBe(CALIBRATION_RUNS)
    expect(records).toHaveLength(1)
    expect(b).toBe(a)
    expect(store.get(CMD)?.median_ms).toBe(310)
  })

  it('a first sample past CALIBRATION_SINGLE_RUN_MS is taken alone (no mutants either way)', async () => {
    const slow = fakeDeps([CALIBRATION_SINGLE_RUN_MS + 1, 10, 10])
    const record = await calibrate(new Map(), slow.deps)
    expect([slow.runs(), record?.median_ms, adaptiveMutantCap(record?.median_ms ?? 0)]).toEqual([1, CALIBRATION_SINGLE_RUN_MS + 1, 0])
  })

  it('a timed-out calibration stops at once, is recorded, and is no baseline: the gate keeps its own timing', async () => {
    const hung = fakeDeps([50, 50, 50], { timedOut: true })
    const store: VerifyBaselineStore = new Map()
    const record = await calibrateVerifyBaseline({ repoRoot: '/repo', base: 'abc123', cmd: CMD, store, logDir: tempDir(), deps: hung.deps, timeoutMs: 7_000 })
    expect([hung.runs(), record?.median_ms, record?.timed_out, store.get(CMD) === record]).toEqual([1, 7_000, 1, true])
    // The control run (same floor) decides such a verify, typed; a timed-out record never forces cap 0.
    expect([gateBaselineMs(store, CMD, 150), gateBaselineMs(store, CMD, undefined)]).toEqual([150, undefined])
  })
})

describe('the gate derives cap and timeouts from the recorded baseline', () => {
  const packet = { spec_card: undefined } as unknown as Pick<TaskPacket, 'spec_card'>

  it('a slow clock during the gate run leaves the cap and timeouts unchanged: the recorded baseline wins', async () => {
    const store: VerifyBaselineStore = new Map()
    await calibrate(store, fakeDeps([400, 9_000, 420]).deps)
    // The gate timed its own verify under load at 9 s (a slow clock): cap 0 if that were used.
    const loaded = gateBaselineMs(store, CMD, 9_000)
    const idle = gateBaselineMs(store, CMD, 150)
    expect([loaded, idle]).toEqual([420, 420])
    expect([mutantCapFor(packet, loaded ?? 0), redCheckTimeoutMs(loaded ?? 0), mutationTimingFor(packet, loaded ?? 0)]).toEqual([12, redCheckTimeoutMs(420), {}])
    expect(mutantCapFor(packet, 9_000)).toBe(0)
    // A command never calibrated keeps the gate's own timing.
    expect(gateBaselineMs(store, 'npx vitest run other', 9_000)).toBe(9_000)
  })
})

// ---------------------------------------------------------------------------------------------
// End to end: the same task on a loaded and an idle machine

const PKG = { 'package.json': '{ "name": "limiter", "private": true, "type": "module" }\n' }
const LIMITER_BASE = ['export function createBucket(capacity = 10) {', '  return { capacity, tokens: capacity }', '}', ''].join('\n')
const LIMITER_TEST_BASE = ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { createBucket } from '../src/rate-limiter.js'", '', "test('capacity 10', () => {", '  assert.equal(createBucket().capacity, 10)', '})', ''].join('\n')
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
const TAKE_ALL_BRANCHES = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { createBucket, take } from '../src/rate-limiter.js'",
  '',
  "test('last token', () => {",
  '  const bucket = createBucket(3)',
  '  assert.equal(take(bucket, 3), true)',
  '  assert.equal(bucket.tokens, 0)',
  '  assert.equal(take(bucket, 1), false)',
  '})',
  "test('zero cost', () => {",
  '  assert.equal(take(createBucket(0), 0), true)',
  '})',
  "test('negative cost', () => {",
  '  assert.throws(() => take(createBucket(), -1), RangeError)',
  '})',
  '',
].join('\n')

const done = (req: AgentTransportRequest): Partial_ => {
  const files = { 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': TAKE_ALL_BRANCHES }
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
const plan = (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: CMD, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'take() exported from src/' } as never])

/** One mission whose gate verify is timed by `clock` (each call advances it by `stepMs`). */
async function missionWithClock(stepMs: number): Promise<{ status: string; tested: number | undefined; calibrationRuns: number; baselines: string[]; leftover: boolean }> {
  const repo = repoWith({ ...PKG, 'src/rate-limiter.js': LIMITER_BASE, 'test/rate-limiter.test.js': LIMITER_TEST_BASE })
  let t = 0
  let calibrationRuns = 0
  const engine = new SwarmEngine({
    repoRoot: repo.root,
    transport: new ScriptedTransport({ orchestrator: plan, worker: done }),
    cacheWarmupTimeoutMs: 0,
    measure: { offlineFallback: true },
    // The idle calibration (scripted): 300, an outlier, 320 -> 320 ms, the fast-suite cap.
    verifyCalibration: {
      runVerify: async () => {
        calibrationRuns += 1
        return { durationMs: [300, 9_000, 320][calibrationRuns - 1] ?? 300, exitCode: 0, timedOut: false, aborted: false }
      },
    },
    verifyClock: () => (t += stepMs),
    onEvent: event => {
      const check = validateSwarmEvent(event)
      if (!check.ok) throw new Error(`invalid event: ${check.errors.join('; ')}`)
    },
  })
  const result = await engine.runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: CMD }])))
  const ledger = JSON.parse(readFileSync(proofLedgerPath(repo.root), 'utf8')) as ProofLedger
  const decisions = result.board.decisions.map(item => item.decision).filter(text => text.startsWith('VERIFY_BASELINE '))
  return {
    status: result.status,
    tested: ledger.mutant_results?.find(item => item.scope_id === 'T1')?.tested,
    calibrationRuns,
    baselines: decisions.map(text => /median (\d+) ms/.exec(text)?.[1] ?? '?'),
    leftover: existsSync(redCheckWorktreePath(repo.root, calibrationId(CMD))),
  }
}

describe('end to end: the cap does not depend on the machine load', () => {
  it('the same task gets the same mutant cap on a loaded (9 s verify) and an idle (1 ms) machine', { timeout: 3 * SLOW }, async () => {
    const loaded = await missionWithClock(9_000)
    const idle = await missionWithClock(1)
    // Cap 12 from the recorded 320 ms: all 7 sites of take() are tested on both machines.
    expect(loaded).toEqual({ status: 'DONE', tested: 7, calibrationRuns: CALIBRATION_RUNS, baselines: ['320'], leftover: false })
    expect(idle).toEqual(loaded)
  })
})

// ---------------------------------------------------------------------------------------------
// Red-on-base: an INCONCLUSIVE check is retried once

describe('an INCONCLUSIVE red-on-base check is retried once, then it fails', () => {
  function redRepo() {
    const repo = tempRepo()
    repo.write('test/a.test.mjs', 'export {}\n')
    const head = repo.commit('base')
    const counter = join(tempDir(), 'count')
    writeFileSync(counter, '0')
    // Counts its runs outside the tree; `hangOn(n)` sleeps (and times out) on runs < n.
    const cmd = (body: string) => `n=$(cat ${counter}); echo $((n+1)) > ${counter}; ${body}`
    const check = (verifyCmd: string) =>
      runRedOnBaseCheck({ repoRoot: repo.root, workerId: 'w1-T1', base: head, worktree: repo.root, testFiles: ['test/a.test.mjs'], verifyCmd, logPath: join(tempDir(), 'red.log'), timeoutMs: 2_000 })
    return { cmd, check, runs: () => Number(readFileSync(counter, 'utf8').trim()) }
  }

  it('a timeout then a red: the retry decides (RED after 2 attempts)', { timeout: SLOW }, async () => {
    const r = redRepo()
    const red = await r.check(r.cmd('if [ "$n" = 0 ]; then sleep 30; fi; exit 1'))
    expect([red.verdict, red.attempts, r.runs()]).toEqual(['RED', 2, 2])
  })

  it('a check that times out twice is INCONCLUSIVE after exactly REDCHECK_MAX_ATTEMPTS runs (never a third)', { timeout: SLOW }, async () => {
    const r = redRepo()
    const red = await r.check(r.cmd('sleep 30; exit 1'))
    expect([red.verdict, red.timedOut, red.attempts, r.runs()]).toEqual(['INCONCLUSIVE', true, REDCHECK_MAX_ATTEMPTS, 2])
  })

  it('a command that could not run (127) is final: no retry', { timeout: SLOW }, async () => {
    const r = redRepo()
    const red = await r.check(r.cmd('exit 127'))
    expect([red.verdict, red.attempts, r.runs()]).toEqual(['INCONCLUSIVE', 1, 1])
  })
})
