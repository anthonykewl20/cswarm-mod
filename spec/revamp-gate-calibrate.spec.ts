// v0.2 E10.6 (#29, design §3.8, audit §2.5) · deterministic gate strength.
//   1. calibration: the median of 3 runs on a throwaway checkout (an outlier never moves it), recorded
//      once per batch and reused, every calibration under one lock; a run that fails, selects no test
//      or times out is reported and never a baseline;
//   2. the gate takes its mutant cap from the calibrated baseline, never from its own run's timing,
//      and sizes its timeouts from the longer of the two (a loaded run past the 8 s mutant cap sizes
//      each mutant's timeout and the budget); a gate whose every mutant timed out proved nothing and
//      takes the slow_verify_suite waiver; a command whose test file is new is calibrated at gate time
//      in a copy of the worker's tree, and its decision says exclusive or loaded (#201);
//   3. only tasks whose gate reads a baseline are calibrated;
//   4. an INCONCLUSIVE red-on-base check that a second try may settle is retried once, then it fails;
//      each attempt keeps its own log.
// Calibration runners and clocks are injected: no wall-clock timing is asserted.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TaskMode, TaskPacket } from '../shared/schemas'
import { CALIBRATION_RUNS, CALIBRATION_SINGLE_RUN_MS, DEFAULT_CALIBRATION_DEPS, VerifyBaselineStore, calibrateVerifyBaseline, calibrationId, gateBaselineMs, gateTimeoutBaselineMs, medianOf } from '../supervisor/gates/calibrate'
import type { CalibrationDeps, CalibrationRun, CalibrationSource, VerifyBaseline } from '../supervisor/gates/calibrate'
import { REDCHECK_MAX_ATTEMPTS, runRedOnBaseCheck } from '../supervisor/mutation-gate'
import type { RedCheckInput } from '../supervisor/mutation-gate'
import { proofLedgerPath } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { VERIFY_RUN_GATE } from '../supervisor/verify-run-gate'
import { ONE_WAY_DOOR_SLOW_MUTANTS, SwarmEngine, gateUsesVerifyBaseline, mutationTimingFor } from '../supervisor/swarm-engine'
import type { SwarmEngineOptions } from '../supervisor/swarm-engine'
import type { AgentTransportRequest } from '../supervisor/transport'
import { validateSwarmEvent } from '../shared/schemas'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const CMD = 'node --test test/*.test.js'
const BASE: CalibrationSource = { base: 'abc123' }

/** Fake calibration deps: each run takes the next scripted duration; checkout calls and overlap are logged. */
function fakeDeps(durations: readonly number[], over: Partial<CalibrationRun> | ((n: number) => Partial<CalibrationRun>) = {}) {
  const calls: string[] = []
  let n = 0
  let active = 0
  let maxActive = 0
  const deps: Partial<CalibrationDeps> = {
    createWorktree: async (_root, id, base) => {
      calls.push(`create ${id} ${base}`)
      return `/nowhere/${id}`
    },
    removeWorktree: async (_root, id) => {
      calls.push(`remove ${id}`)
    },
    copyWorktree: async (_root, id, worktree, fn) => {
      calls.push(`copy ${id} ${worktree}`)
      return fn(`/copy/${id}`)
    },
    runVerify: async input => {
      calls.push(`run ${input.cwd}`)
      active += 1
      maxActive = Math.max(maxActive, active)
      // Yield, so a second calibration started meanwhile could overlap if nothing serialised them.
      await new Promise(resolve => setTimeout(resolve, 5))
      active -= 1
      const durationMs = durations[n] ?? 0
      const extra = typeof over === 'function' ? over(n) : over
      n += 1
      return { durationMs, exitCode: 0, timedOut: false, aborted: false, ...extra }
    },
    now: () => new Date('2026-12-17T00:00:00.000Z'),
  }
  return { deps, calls, runs: () => n, maxActive: () => maxActive }
}

const calibrate = (store: VerifyBaselineStore, deps: Partial<CalibrationDeps>, opts: { onRecord?: (record: VerifyBaseline) => unknown; source?: CalibrationSource; cmd?: string; timeoutMs?: number } = {}) =>
  calibrateVerifyBaseline({
    repoRoot: '/repo',
    source: opts.source ?? BASE,
    cmd: opts.cmd ?? CMD,
    store,
    logDir: tempDir(),
    deps,
    ...(opts.onRecord === undefined ? {} : { onRecord: opts.onRecord }),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  })

describe('calibration: median of 3 on a throwaway checkout, once per batch, one at a time', () => {
  it('the median of 3 is the baseline: one slow outlier, wherever it falls, never moves it', async () => {
    expect([medianOf([400, 9_000, 420]), medianOf([9_000, 400, 420]), medianOf([420, 400, 9_000])]).toEqual([420, 420, 420])
    const first = fakeDeps([400, 9_000, 420])
    const record = await calibrate(new VerifyBaselineStore(), first.deps)
    expect(first.runs()).toBe(CALIBRATION_RUNS)
    expect(record).toMatchObject({ cmd: CMD, on: 'abc123', median_ms: 420, samples_ms: [400, 9_000, 420], timed_out: 0 })
    expect(record?.unusable).toBeUndefined()
  })

  it('runs in a throwaway checkout of the base, removed afterwards, even when a run throws', async () => {
    const ok = fakeDeps([100, 100, 100])
    await calibrate(new VerifyBaselineStore(), ok.deps)
    const id = calibrationId(CMD)
    expect(ok.calls).toEqual([`create ${id} abc123`, ...Array(3).fill(`run /nowhere/${id}`), `remove ${id}`])
    const broken = fakeDeps([])
    const store = new VerifyBaselineStore()
    await expect(calibrate(store, { ...broken.deps, runVerify: async () => Promise.reject(new Error('spawn failed')) })).rejects.toThrow()
    expect(broken.calls).toEqual([`create ${id} abc123`, `remove ${id}`])
    expect(store.records.size).toBe(0)
  })

  it('a worker-tree source runs in a throwaway copy of that tree', async () => {
    const copy = fakeDeps([100, 100, 100])
    const record = await calibrate(new VerifyBaselineStore(), copy.deps, { source: { worktree: '/repo/.swarm/wt/w1-T1', label: 'w1-T1' } })
    const id = calibrationId(CMD)
    expect(copy.calls).toEqual([`copy ${id} /repo/.swarm/wt/w1-T1`, ...Array(3).fill(`run /copy/${id}`)])
    expect(record?.on).toBe('w1-T1')
  })

  it('the baseline is recorded once per batch and reused: no second calibration, one record', async () => {
    const store = new VerifyBaselineStore()
    const records: VerifyBaseline[] = []
    const first = fakeDeps([300, 310, 320, 5_000, 5_000, 5_000])
    const a = await calibrate(store, first.deps, { onRecord: record => records.push(record) })
    const b = await calibrate(store, first.deps, { onRecord: record => records.push(record) })
    expect(first.runs()).toBe(CALIBRATION_RUNS)
    expect(records).toHaveLength(1)
    expect(b).toBe(a)
    expect(store.get(CMD)?.median_ms).toBe(310)
  })

  it('calibrations hold one lock: two at once never overlap, and the same command is run once', async () => {
    const two = fakeDeps([100, 100, 100, 200, 200, 200])
    const store = new VerifyBaselineStore()
    await Promise.all([calibrate(store, two.deps), calibrate(store, two.deps, { cmd: 'npx vitest run' })])
    expect([two.runs(), two.maxActive()]).toEqual([2 * CALIBRATION_RUNS, 1])
    const same = fakeDeps([100, 100, 100, 200, 200, 200])
    const shared = new VerifyBaselineStore()
    const [a, b] = await Promise.all([calibrate(shared, same.deps), calibrate(shared, same.deps)])
    expect([same.runs(), a === b]).toEqual([CALIBRATION_RUNS, true])
  })

  it('a first sample past CALIBRATION_SINGLE_RUN_MS is taken alone (no mutants either way)', async () => {
    const slow = fakeDeps([CALIBRATION_SINGLE_RUN_MS + 1, 10, 10])
    const record = await calibrate(new VerifyBaselineStore(), slow.deps)
    expect([slow.runs(), record?.median_ms]).toEqual([1, CALIBRATION_SINGLE_RUN_MS + 1])
  })

  it('a timed-out calibration stops at once, is recorded, is no baseline, and is not run again', async () => {
    const hung = fakeDeps([50, 50, 50, 50], { timedOut: true })
    const store = new VerifyBaselineStore()
    const record = await calibrate(store, hung.deps, { timeoutMs: 7_000 })
    expect([hung.runs(), record?.median_ms, record?.timed_out, record?.unusable?.reason]).toEqual([1, 7_000, 1, 'timed_out'])
    // The control run (same floor) decides such a verify, typed; a timed-out record never forces cap 0.
    expect([gateBaselineMs(store, CMD, 150), gateTimeoutBaselineMs(store, CMD, 150), gateBaselineMs(store, CMD, undefined)]).toEqual([150, 150, undefined])
    expect(await calibrate(store, hung.deps, { source: { worktree: '/wt', label: 'w1-T1' } })).toBe(record)
    expect(hung.runs()).toBe(1)
  })
})

describe('a failed calibration run is never a baseline', () => {
  it('a fast non-zero exit (the test file is not on the base yet) is reported, not used, and calibrated again later', async () => {
    const store = new VerifyBaselineStore()
    // On the staging head: vitest exits 1 in 0.4 s (no such spec); in the worker's tree: a 9 s suite.
    const runs = fakeDeps([400, 9_000, 9_200, 8_900], n => (n === 0 ? { exitCode: 1 } : {}))
    const records: VerifyBaseline[] = []
    const missing = await calibrate(store, runs.deps, { onRecord: record => records.push(record) })
    expect([runs.runs(), missing?.unusable]).toEqual([1, { reason: 'failed', exit: 1, no_tests: false }])
    // The gate keeps its own (slow) timing: cap 0 and a 27 s red-check timeout, never 0.4 s's.
    expect([gateBaselineMs(store, CMD, 11_000), gateTimeoutBaselineMs(store, CMD, 11_000)]).toEqual([11_000, 11_000])
    // A later calibration (the gate's, in the worker's tree) runs again and is the baseline.
    const later = await calibrate(store, runs.deps, { source: { worktree: '/wt', label: 'w1-T1' }, onRecord: record => records.push(record) })
    expect([runs.runs(), later?.median_ms, later?.unusable, records.length]).toEqual([4, 9_000, undefined, 2])
    expect(gateBaselineMs(store, CMD, 150)).toBe(9_000)
  })

  it('a run that exits 0 but selects no test is no baseline either', async () => {
    const store = new VerifyBaselineStore()
    const none = fakeDeps([300, 300, 300], { noTests: true })
    const record = await calibrate(store, none.deps)
    expect([none.runs(), record?.unusable, gateBaselineMs(store, CMD, 9_000)]).toEqual([1, { reason: 'failed', exit: 0, no_tests: true }, 9_000])
  })
})

describe('the gate: cap from the calibration, timeouts from the longer of calibration and its own run', () => {
  it('a slow clock during the gate run leaves the cap baseline unchanged and lengthens only the timeouts', async () => {
    const store = new VerifyBaselineStore()
    await calibrate(store, fakeDeps([400, 9_000, 420]).deps)
    // The gate timed its own verify under load at 9 s (a slow clock), or idle at 150 ms.
    expect([gateBaselineMs(store, CMD, 9_000), gateBaselineMs(store, CMD, 150)]).toEqual([420, 420])
    expect([gateTimeoutBaselineMs(store, CMD, 9_000), gateTimeoutBaselineMs(store, CMD, 150), gateTimeoutBaselineMs(store, CMD, undefined)]).toEqual([9_000, 420, 420])
    // A command never calibrated keeps the gate's own timing for both.
    expect([gateBaselineMs(store, 'npx vitest run other', 9_000), gateTimeoutBaselineMs(store, 'npx vitest run other', 9_000)]).toEqual([9_000, 9_000])
  })

  it('a slow-floor mutant timeout is sized from the longer baseline; the cap baseline still decides whether the floor applies', () => {
    const packet = { spec_card: undefined } as unknown as Pick<TaskPacket, 'spec_card'>
    // A test-only task proving a fix on a 6 s suite gets the slow floor; the gate just saw a 20 s run.
    expect(mutationTimingFor(packet, 6_000, true, 20_000)).toEqual({ mutantTimeoutMs: 45_000, budgetMs: ONE_WAY_DOOR_SLOW_MUTANTS * 45_000 })
    // A fast calibration (cap 12) is no slow floor: a 20 s gate run sizes each of its 12 mutants instead.
    expect(mutationTimingFor(packet, 400, true, 20_000, 12)).toEqual({ mutantTimeoutMs: 45_000, budgetMs: 12 * 45_000 })
  })

  it('a gate run slower than the calibration, past the 8 s default cap, sizes every capped mutant from that run', () => {
    const packet = { spec_card: undefined } as unknown as Pick<TaskPacket, 'spec_card'>
    // Calibrated 3 s (cap 3), the loaded gate run 9 s: 8 s mutants would all time out.
    expect(mutationTimingFor(packet, 3_000, false, 9_000, 3)).toEqual({ mutantTimeoutMs: 23_000, budgetMs: 69_000 })
    // Contrast: an unloaded gate, or a load the default timeout still covers, keeps the defaults.
    expect([mutationTimingFor(packet, 3_000, false, 3_000, 3), mutationTimingFor(packet, 400, false, 2_000, 12)]).toEqual([{}, {}])
  })

  it('the sized budget stays within MUTATION_SIZED_WALL_MS: fewer mutants, each with its full timeout, or none', () => {
    const packet = { spec_card: undefined } as unknown as Pick<TaskPacket, 'spec_card'>
    // Calibrated 400 ms (cap 12), a 90 s gate run: 12 x 185 s would be 37 minutes of serial mutants.
    expect(mutationTimingFor(packet, 400, false, 90_000, 12)).toEqual({ mutantTimeoutMs: 185_000, budgetMs: 3 * 185_000, maxMutants: 3 })
    expect(mutationTimingFor(packet, 400, false, 300_000, 12)).toEqual({ mutantTimeoutMs: 605_000, budgetMs: 0, maxMutants: 0 })
  })
})

describe('only tasks whose gate reads a baseline are calibrated', () => {
  const packet = (verify_cmd = CMD) => ({ verify_cmd, edit_targets: ['src/a.js', 'test/a.test.js'], spec_card: undefined }) as unknown as Pick<TaskPacket, 'verify_cmd' | 'edit_targets' | 'spec_card'>
  const uses = (mode: TaskMode, constraints: string[] = [], fixedMutantCap?: number, cmd?: string) => gateUsesVerifyBaseline({ packet: packet(cmd), mode, constraints, fixedMutantCap })
  const NO_MUTATION = 'Mutation testing is waived.'
  const NO_REGRESSION = 'Regression tests are waived.'

  it('feature and bugfix tasks do; wiring, waived, fixed-cap and non-test-runner ones do not (bar a bugfix red check)', () => {
    expect([uses('feature'), uses('bugfix'), uses('wiring'), uses('refactor')]).toEqual([true, true, false, false])
    expect([uses('feature', [NO_MUTATION]), uses('feature', [], 4), uses('feature', [], undefined, 'npm run lint')]).toEqual([false, false, false])
    // The bugfix red check still reads it (its timeout) unless regression_test is waived too.
    expect([uses('bugfix', [NO_MUTATION]), uses('bugfix', [], 4), uses('bugfix', [NO_MUTATION, NO_REGRESSION])]).toEqual([true, true, false])
  })
})

// ---------------------------------------------------------------------------------------------
// End to end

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

const writes =
  (files: Record<string, string>) =>
  (req: AgentTransportRequest): Partial_ => {
    for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
    const task = req.task as TaskPacket
    return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
  }
const redcheckDirs = (root: string): string[] => (existsSync(join(root, '.swarm', 'wt')) ? readdirSync(join(root, '.swarm', 'wt')).filter(name => name.startsWith('_redcheck-')) : [])

type Outcome = { status: string; reason: string | undefined; tested: number | undefined; killed: number | undefined; waivers: string[]; calibrationRuns: number; baselines: string[]; leftover: string[] }

/**
 * One mission whose gate verify is timed by a clock advancing `stepMs` per call (9 s: a loaded
 * machine), and whose calibration runs are scripted by `calibration(cwd, n)` (load-free durations).
 */
async function mission(input: {
  files: Record<string, string>
  task: { verify_cmd: string; edit_targets: string[]; task_mode: TaskMode }
  worker: Record<string, string>
  stepMs: number
  calibration: (cwd: string, n: number) => Partial<CalibrationRun>
  constraints?: string[]
  engine?: Partial<SwarmEngineOptions>
  calibrationMs?: number
  /** #201: more calibration deps (beside the scripted runner), and a sink for the VERIFY_BASELINE lines. */
  calibrationDeps?: Partial<CalibrationDeps>
  decisions?: string[]
}): Promise<Outcome> {
  const repo = repoWith(input.files)
  let t = 0
  let calibrationRuns = 0
  const plan = (req: AgentTransportRequest) => planVia(req, [{ ...cand('T1', { edit_targets: input.task.edit_targets, verify_cmd: input.task.verify_cmd, produces_proofs: ['PR-1'] }), task_mode: input.task.task_mode, test_seam: 'exported from src/' } as never])
  const engine = new SwarmEngine({
    repoRoot: repo.root,
    transport: new ScriptedTransport({ orchestrator: plan, worker: writes(input.worker) }),
    cacheWarmupTimeoutMs: 0,
    measure: { offlineFallback: true },
    verifyCalibration: {
      runVerify: async run => {
        calibrationRuns += 1
        return { durationMs: input.calibrationMs ?? 300, exitCode: 0, timedOut: false, aborted: false, ...input.calibration(run.cwd, calibrationRuns) }
      },
      ...input.calibrationDeps,
    },
    verifyClock: () => (t += input.stepMs),
    onEvent: event => {
      const check = validateSwarmEvent(event)
      if (!check.ok) throw new Error(`invalid event: ${check.errors.join('; ')}`)
    },
    ...input.engine,
  })
  const result = await engine.runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: input.task.verify_cmd }]), input.constraints === undefined ? {} : { constraints: input.constraints }))
  const ledger = JSON.parse(readFileSync(proofLedgerPath(repo.root), 'utf8')) as ProofLedger
  const decisions = result.board.decisions.map(item => item.decision).filter(text => text.startsWith('VERIFY_BASELINE '))
  input.decisions?.push(...decisions)
  const row = ledger.mutant_results?.find(item => item.scope_id === 'T1')
  return {
    status: result.status,
    reason: result.reason,
    tested: row?.tested,
    killed: row?.killed,
    waivers: ledger.waivers.filter(item => item.scope_id === 'T1' && item.gate === 'micro_mutation').map(item => item.reason),
    calibrationRuns,
    // `!`: reported, not a baseline; `@`: calibrated at gate time (in a copy of the worker's tree).
    baselines: decisions.map(text => `${/median (\d+) ms/.exec(text)?.[1] ?? '?'}${/not a baseline/.test(text) ? '!' : ''}${/at gate time/.test(text) ? '@' : ''}`),
    leftover: redcheckDirs(repo.root),
  }
}

const LIMITER = { ...PKG, 'src/rate-limiter.js': LIMITER_BASE, 'test/rate-limiter.test.js': LIMITER_TEST_BASE }
const TAKE_WORK = { 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': TAKE_ALL_BRANCHES }
const featureTask = (verify_cmd: string) => ({ verify_cmd, edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], task_mode: 'feature' as const })

describe("end to end: the cap follows the calibration, not the gate's own timing", () => {
  // Load-free calibration: 3000, an outlier, 2900 -> 3000 ms, cap 3. The gate's own clock says 9 s
  // (cap 0) on the loaded machine and 1 ms (cap 12) on the idle one: either would change `tested`.
  const SCRIPT = [3_000, 9_000, 2_900]

  it('the same task tests the same 3 mutants on a loaded (9 s) and an idle (1 ms) machine', { timeout: 3 * SLOW }, async () => {
    const run = (stepMs: number) => mission({ files: LIMITER, task: featureTask(CMD), worker: TAKE_WORK, stepMs, calibration: (_cwd, n) => ({ durationMs: SCRIPT[n - 1] ?? 3_000 }) })
    const loaded = await run(9_000)
    const idle = await run(1)
    expect(loaded).toEqual({ status: 'DONE', reason: undefined, tested: 3, killed: 3, waivers: [], calibrationRuns: CALIBRATION_RUNS, baselines: ['3000'], leftover: [] })
    expect(idle).toEqual(loaded)
  })

  it('a verify_cmd whose test file is new: the base calibration fails fast and is not used; the gate calibrates in a copy of the worker tree', { timeout: 3 * SLOW }, async () => {
    // Exit 1 in 0.4 s where test/take.test.js is missing (the staging head); the scripted durations where it exists.
    let inTree = 0
    const outcome = await mission({
      files: LIMITER,
      task: featureTask('node --test test/take.test.js'),
      worker: TAKE_WORK,
      stepMs: 9_000,
      calibration: cwd => (existsSync(join(cwd, 'test', 'take.test.js')) ? { durationMs: SCRIPT[inTree++] ?? 3_000 } : { durationMs: 400, exitCode: 1 }),
    })
    // 0.4 s as the baseline would test 7 (cap 12); the loaded gate timing would test 0 (cap 0).
    expect(outcome).toEqual({ status: 'DONE', reason: undefined, tested: 3, killed: 3, waivers: [], calibrationRuns: 1 + CALIBRATION_RUNS, baselines: ['400!', '3000@'], leftover: [] })
  })

  it('#201: a gate-time VERIFY_BASELINE says exclusive when it drained, loaded when a sibling run outlived the wait', { timeout: 3 * SLOW }, async () => {
    const gateTime = async (sibling: boolean): Promise<string[]> => {
      const decisions: string[] = []
      await mission({
        files: LIMITER,
        task: featureTask('node --test test/take.test.js'),
        worker: TAKE_WORK,
        stepMs: 9_000,
        calibration: cwd => (existsSync(join(cwd, 'test', 'take.test.js')) ? { durationMs: 3_000 } : { durationMs: 400, exitCode: 1 }),
        engine: { verifyCalibrationWaitMs: 0 },
        decisions,
        // A sibling's verify run is going on the run gate while the gate-time calibration asks for it.
        ...(sibling
          ? {
              calibrationDeps: {
                copyWorktree: async (root, id, tree, fn) => {
                  let finish = (): void => undefined
                  const going = VERIFY_RUN_GATE.shared(() => new Promise<void>(resolve => (finish = resolve)))
                  try {
                    return await DEFAULT_CALIBRATION_DEPS.copyWorktree(root, id, tree, fn)
                  } finally {
                    finish()
                    await going
                  }
                },
              } satisfies Partial<CalibrationDeps>,
            }
          : {}),
      })
      // Per line: at gate time, exclusive, loaded beside 1 run, the old blanket load note.
      return decisions.map(text => [/\(at gate time\)$/.test(text), /, exclusive\b/.test(text), /, loaded \(1 /.test(text), /sibling load/.test(text)].map(Number).join(''))
    }
    expect(await gateTime(false)).toEqual(['0100', '1100'])
    expect(await gateTime(true)).toEqual(['0100', '1010'])
  })

  it('a mission whose gate never reads a baseline runs no calibration and records none', { timeout: 3 * SLOW }, async () => {
    const quiet = { files: LIMITER, task: featureTask(CMD), worker: TAKE_WORK, stepMs: 1, calibration: () => ({}) }
    const fixedCap = await mission({ ...quiet, engine: { mutantCap: 4 } })
    const waived = await mission({ ...quiet, constraints: ['No new dependencies', 'Mutation testing is waived.'] })
    expect([fixedCap.status, fixedCap.calibrationRuns, fixedCap.baselines]).toEqual(['DONE', 0, []])
    expect([waived.status, waived.calibrationRuns, waived.baselines]).toEqual(['DONE', 0, []])
  })

  it('a loaded gate whose mutant runs exceed the 8 s default cap still runs its capped mutants to a verdict', { timeout: 180_000 }, async () => {
    // Calibrated 3 s (cap 3); the gate saw 9 s; each run in the mutants' checkout takes 8.5 s.
    const outcome = await mission({
      files: LIMITER,
      task: featureTask(`case "$PWD" in *-mt-*) sleep 8.5;; esac; ${CMD}`),
      worker: TAKE_WORK,
      stepMs: 9_000,
      calibrationMs: 3_000,
      calibration: () => ({}),
    })
    // Without the sizing: 8 s mutants each time out (tested 3, killed 0) and nothing was proven.
    expect([outcome.status, outcome.tested, outcome.killed, outcome.waivers]).toEqual(['DONE', 3, 3, []])
  })

  it('a gate run so slow that the sized budget fits fewer mutants tests fewer, and none fitting is the recorded slow_verify_suite waiver', { timeout: 3 * SLOW }, async () => {
    // Calibrated 300 ms (cap 12). A 90 s gate run fits 3 mutants of 185 s in the wall; a 300 s one fits none.
    const run = (stepMs: number) => mission({ files: LIMITER, task: featureTask(CMD), worker: TAKE_WORK, stepMs, calibration: () => ({}) })
    const slow = await run(90_000)
    const slower = await run(300_000)
    expect([slow.status, slow.tested, slow.waivers]).toEqual(['DONE', 3, []])
    expect([slower.status, slower.tested ?? 0, slower.waivers]).toEqual(['DONE', 0, ['slow_verify_suite']])
  })

  it('a gate whose every mutant timed out proved nothing: it takes the slow_verify_suite waiver', { timeout: 3 * SLOW }, async () => {
    // Fast and idle (cap 12), but each mutant hangs: only the unmutated source is quick.
    const good = createHash('sha1').update(LIMITER_TAKE).digest('hex')
    const outcome = await mission({
      files: LIMITER,
      task: featureTask(`case "$PWD" in *-mt-*) [ "$(sha1sum src/rate-limiter.js | cut -c1-40)" = "${good}" ] || sleep 30;; esac; ${CMD}`),
      worker: TAKE_WORK,
      stepMs: 1,
      calibration: () => ({}),
      engine: { mutationBudgetMs: 4_000 },
    })
    expect([outcome.status, outcome.killed, outcome.waivers]).toEqual(['DONE', 0, ['slow_verify_suite']])
    expect(outcome.tested).toBeGreaterThan(0)
  })

  it('the red-check timeout is sized from the longer of the calibration and the gate run just seen', { timeout: 120_000 }, async () => {
    // On the base (the red check's throwaway checkout) the bugfix's test takes 17 s to fail: past the
    // 15 s floor a 300 ms calibration alone gives, inside the 23 s the gate's 9 s run calls for.
    const BUG = 'export const cap = n => n // BUGGY\n'
    const FIX = 'export const cap = n => Math.min(n, 10)\n'
    const TEST = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { cap } from '../src/cap.js'\n\ntest('caps at 10', () => {\n  assert.equal(cap(11), 10)\n})\n"
    const verify = 'case "$PWD" in *_redcheck-*) if grep -q BUGGY src/cap.js; then sleep 17; fi;; esac; node --test test/*.test.js'
    const outcome = await mission({
      files: { ...PKG, 'src/cap.js': BUG, 'test/base.test.js': "import { test } from 'node:test'\ntest('base', () => {})\n" },
      task: { verify_cmd: verify, edit_targets: ['src/cap.js', 'test/cap.test.js'], task_mode: 'bugfix' },
      worker: { 'src/cap.js': FIX, 'test/cap.test.js': TEST },
      stepMs: 9_000,
      calibration: () => ({ durationMs: 300 }),
      constraints: ['No new dependencies', 'Mutation testing is waived.'],
    })
    expect([outcome.status, outcome.reason, outcome.baselines, outcome.leftover]).toEqual(['DONE', undefined, ['300'], []])
  })
})

// ---------------------------------------------------------------------------------------------
// Red-on-base: an INCONCLUSIVE check that a second try may settle is retried once

describe('an INCONCLUSIVE red-on-base check is retried once, then it fails', () => {
  function redRepo() {
    const repo = tempRepo()
    repo.write('test/a.test.mjs', 'export {}\n')
    const head = repo.commit('base')
    // Untracked in the worker's tree, absent at `head`: a test-only task's new test.
    repo.write('test/new.test.mjs', 'export {}\n')
    const counter = join(tempDir(), 'count')
    writeFileSync(counter, '0')
    // Counts its runs outside the tree.
    const cmd = (body: string) => `n=$(cat ${counter}); echo $((n+1)) > ${counter}; ${body}`
    const check = (verifyCmd: string, over: Partial<RedCheckInput> = {}) =>
      runRedOnBaseCheck({ repoRoot: repo.root, workerId: 'w1-T1', base: head, worktree: repo.root, testFiles: ['test/a.test.mjs'], verifyCmd, logPath: join(tempDir(), 'red.log'), timeoutMs: 2_000, ...over })
    return { head, cmd, check, runs: () => Number(readFileSync(counter, 'utf8').trim()) }
  }

  it('a timeout then a red: the retry decides (RED after 2 attempts), and both attempts keep their log', { timeout: SLOW }, async () => {
    const r = redRepo()
    const red = await r.check(r.cmd('if [ "$n" = 0 ]; then sleep 30; fi; exit 1'))
    expect([red.verdict, red.attempts, r.runs()]).toEqual(['RED', 2, 2])
    const logs = red.attemptLogs ?? []
    expect([logs.length, new Set(logs).size, logs.every(path => existsSync(path)), red.logPath === logs[1], red.attemptsMs?.length]).toEqual([2, 2, true, true, 2])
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

  it('a control that timed out is retried; one that failed (tests absent before the fix) is final', { timeout: SLOW }, async () => {
    const restore = (r: ReturnType<typeof redRepo>) => ({ testFiles: ['test/new.test.mjs'], restoreFromBase: { commit: r.head, files: ['test/new.test.mjs'] } })
    // Control (no new test): hangs on the very first run, then passes; with the test overlaid: red.
    const slow = redRepo()
    const retried = await slow.check(slow.cmd('if [ -f test/new.test.mjs ]; then exit 1; fi; if [ "$n" = 0 ]; then sleep 30; fi; exit 0'), restore(slow))
    expect([retried.verdict, retried.attempts, slow.runs()]).toEqual(['RED', 2, 4])
    // Control exits 1 without the new test: a second try would only repeat it.
    const absent = redRepo()
    const final = await absent.check(absent.cmd('exit 1'), restore(absent))
    expect([final.verdict, final.controlExitCode, final.attempts, absent.runs()]).toEqual(['INCONCLUSIVE', 1, 1, 2])
  })

  it('a red only a quarantined flaky test explains is retried: the second run decides', { timeout: SLOW }, async () => {
    const r = redRepo()
    const red = await r.check(r.cmd('if [ "$n" = 0 ]; then echo " FAIL  test/flaky.test.js"; else echo " FAIL  test/a.test.mjs"; fi; exit 1'), { quarantined: new Set(['test/flaky.test.js']) })
    expect([red.verdict, red.quarantinedRed, red.attempts, r.runs()]).toEqual(['RED', undefined, 2, 2])
  })
})
