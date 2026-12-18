// v0.2 E10.10 (#201) · exclusive verify calibration, free of sibling load.
//   1. the run gate: once a calibration asks for it, no new verify or mutation run starts until it is
//      done, and it waits for the runs already going to drain; a bounded wait that runs out lets it go
//      ahead, reported as loaded with the runs still going;
//   2. runDeterministicCommand (every verify, red-check, proof and mutant run, the workers' run_verify
//      included) holds the process-wide gate; a calibration's own runs do not (they would wait on it);
//   3. the calibration record and its VERIFY_BASELINE line say whether it ran exclusive;
//   4. time a mutant run spends waiting behind a calibration is left out of the mutation budget.
// Ordering is asserted by events and deferred promises; the bounded wait runs on fake timers.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { CALIBRATION_EXCLUSIVE_WAIT_MS, VerifyBaselineStore, calibrateVerifyBaseline, describeBaseline } from '../supervisor/gates/calibrate'
import type { CalibrationDeps } from '../supervisor/gates/calibrate'
import { runDeterministicCommand } from '../supervisor/deterministic-runner'
import { MUTANT_TIMEOUT_MIN_MS, runMicroMutation, wholeFileSites } from '../supervisor/mutation-gate'
import { VERIFY_RUN_GATE, VerifyRunGate } from '../supervisor/verify-run-gate'
import type { ExclusiveHold } from '../supervisor/verify-run-gate'
import { cleanupTemp, forbidNetwork, tempDir } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())
afterEach(() => {
  vi.useRealTimers()
})

const CMD = 'node --test test/*.test.js'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

/** Lets every queued promise job and immediate run (no timer is advanced). */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

/** A sibling run on `gate` that logs its start and end and lasts until `finish` is called. */
function sibling(gate: VerifyRunGate, name: string, log: string[]): { done: Promise<void>; finish: () => void } {
  const end = deferred()
  const done = gate.shared(async () => {
    log.push(`${name} start`)
    await end.promise
    log.push(`${name} end`)
  })
  return { done, finish: end.resolve }
}

/** Calibration deps whose runs log themselves and the gate's sibling runs at that moment. */
function loggingDeps(gate: VerifyRunGate, log: string[]): Partial<CalibrationDeps> {
  let n = 0
  return {
    createWorktree: async (_root, id) => `/nowhere/${id}`,
    removeWorktree: async () => undefined,
    runVerify: async () => {
      n += 1
      log.push(`calibrate ${n} beside ${gate.activeRuns}`)
      return { durationMs: 400, exitCode: 0, timedOut: false, aborted: false }
    },
    now: () => new Date('2026-12-19T00:00:00.000Z'),
  }
}

describe('the run gate: a calibration has it to itself, or waits a bounded time and says it was loaded', () => {
  it('waits for a running sibling to drain, and a run asked for meanwhile starts only after it', async () => {
    const gate = new VerifyRunGate()
    const log: string[] = []
    const first = sibling(gate, 'A', log)
    await settle()
    let hold: ExclusiveHold | undefined
    const calibration = gate.exclusive({ maxWaitMs: CALIBRATION_EXCLUSIVE_WAIT_MS }, async got => {
      hold = got
      log.push('calibrate')
    })
    const second = sibling(gate, 'B', log)
    await settle()
    // A is still going: the calibration waits, and B (asked after it) has not started.
    expect(log).toEqual(['A start'])
    first.finish()
    await calibration
    await settle()
    second.finish()
    await Promise.all([first.done, second.done])
    expect(log).toEqual(['A start', 'A end', 'calibrate', 'B start', 'B end'])
    expect(hold).toEqual({ exclusive: true, overlapping: 0 })
  })

  it('a bounded wait that runs out lets the calibration go ahead, loaded, and still holds new runs back', async () => {
    vi.useFakeTimers()
    const gate = new VerifyRunGate()
    const log: string[] = []
    const stuck = sibling(gate, 'A', log)
    let hold: ExclusiveHold | undefined
    const release = deferred()
    const calibration = gate.exclusive({ maxWaitMs: 1_000 }, async got => {
      hold = got
      log.push('calibrate')
      await release.promise
    })
    const late = sibling(gate, 'B', log)
    await vi.advanceTimersByTimeAsync(999)
    expect(hold).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(hold).toEqual({ exclusive: false, overlapping: 1 })
    expect(log).toEqual(['A start', 'calibrate'])
    release.resolve()
    await calibration
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toEqual(['A start', 'calibrate', 'B start'])
    stuck.finish()
    late.finish()
    await Promise.all([stuck.done, late.done])
  })

  it('a wait the timer ends drops its abort listener at once', async () => {
    vi.useFakeTimers()
    const gate = new VerifyRunGate()
    const stuck = sibling(gate, 'A', [])
    const controller = new AbortController()
    const removed: string[] = []
    const remove = controller.signal.removeEventListener.bind(controller.signal)
    controller.signal.removeEventListener = ((type: string, listener: EventListener) => {
      removed.push(type)
      remove(type, listener)
    }) as typeof controller.signal.removeEventListener
    const calibration = gate.exclusive({ maxWaitMs: 100, signal: controller.signal }, async hold => hold)
    await vi.advanceTimersByTimeAsync(100)
    expect(await calibration).toEqual({ exclusive: false, overlapping: 1 })
    expect(removed).toEqual(['abort'])
    stuck.finish()
    await stuck.done
  })

  it('an abort ends a queued run\'s wait (the runner then kills it at once)', async () => {
    const gate = new VerifyRunGate()
    const log: string[] = []
    const release = deferred()
    const calibration = gate.exclusive({ maxWaitMs: CALIBRATION_EXCLUSIVE_WAIT_MS }, () => release.promise)
    const controller = new AbortController()
    const queued = gate.shared(async () => {
      log.push('ran')
    }, controller.signal)
    await settle()
    expect(log).toEqual([])
    controller.abort()
    await queued
    expect(log).toEqual(['ran'])
    release.resolve()
    await calibration
  })
})

describe('every supervisor run holds the gate; a calibration\'s own runs do not', () => {
  it('runDeterministicCommand starts no command while a calibration holds the process-wide gate', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'gate-verify.log')
    const release = deferred()
    const calibration = VERIFY_RUN_GATE.exclusive({ maxWaitMs: 0 }, () => release.promise)
    const run = runDeterministicCommand({ cmd: 'exit 0', cwd: dir, logPath })
    await settle()
    // The runner opens its log as it starts: no log, no run.
    expect(existsSync(logPath)).toBe(false)
    expect(VERIFY_RUN_GATE.activeRuns).toBe(0)
    release.resolve()
    await calibration
    const result = await run
    expect(result.exitCode).toBe(0)
    expect(existsSync(logPath)).toBe(true)
  })

  it('a calibration with the default runner samples under its own exclusive hold (no self-wait)', async () => {
    const root = tempDir()
    const store = new VerifyBaselineStore()
    expect(store.runGate).toBe(VERIFY_RUN_GATE)
    const record = await calibrateVerifyBaseline({
      repoRoot: root,
      source: { base: 'abc123' },
      cmd: 'exit 0',
      store,
      logDir: tempDir(),
      deps: { createWorktree: async () => root, removeWorktree: async () => undefined },
    })
    expect(record?.samples_ms.length).toBeGreaterThan(0)
    expect(record?.exclusive).toBe(true)
  })
})

describe('the calibration record and its VERIFY_BASELINE line say whether it was exclusive', () => {
  it('a calibration never overlaps a sibling run: it waits for the running one, the next starts after it', async () => {
    const gate = new VerifyRunGate()
    const log: string[] = []
    const first = sibling(gate, 'A', log)
    await settle()
    const records: string[] = []
    const calibration = calibrateVerifyBaseline({ repoRoot: '/repo', source: { base: 'abc123' }, cmd: CMD, store: new VerifyBaselineStore(gate), logDir: tempDir(), deps: loggingDeps(gate, log), onRecord: record => records.push(describeBaseline(record)) })
    await settle()
    const second = sibling(gate, 'B', log)
    await settle()
    expect(log).toEqual(['A start'])
    first.finish()
    const record = await calibration
    await settle()
    second.finish()
    await second.done
    expect(log).toEqual(['A start', 'A end', 'calibrate 1 beside 0', 'calibrate 2 beside 0', 'calibrate 3 beside 0', 'B start', 'B end'])
    expect(record).toMatchObject({ median_ms: 400, exclusive: true })
    expect(record?.overlapping).toBeUndefined()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatch(/, exclusive$/)
  })

  it('a wait that runs out is recorded as loaded, with the runs it overlapped', async () => {
    vi.useFakeTimers()
    const gate = new VerifyRunGate()
    const log: string[] = []
    const stuck = sibling(gate, 'A', log)
    const calibration = calibrateVerifyBaseline({ repoRoot: '/repo', source: { worktree: '/repo/.swarm/wt/w1-T1', label: 'w1-T1' }, cmd: CMD, store: new VerifyBaselineStore(gate), logDir: tempDir(), exclusiveWaitMs: 5_000, deps: { ...loggingDeps(gate, log), copyWorktree: async (_root, id, _tree, fn) => fn(`/copy/${id}`) } })
    await vi.advanceTimersByTimeAsync(4_999)
    expect(log).toEqual(['A start'])
    await vi.advanceTimersByTimeAsync(1)
    const record = await calibration
    expect(log).toEqual(['A start', 'calibrate 1 beside 1', 'calibrate 2 beside 1', 'calibrate 3 beside 1'])
    expect(record).toMatchObject({ exclusive: false, overlapping: 1 })
    expect(record === undefined ? '' : describeBaseline(record)).toMatch(/, loaded \(1 /)
    stuck.finish()
    await stuck.done
  })
})

describe('the mutation budget leaves out time spent waiting behind a calibration', () => {
  it('a mutant run that waits on the gate past the whole budget still leaves the next mutant its run', { timeout: 60_000 }, async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'a.js'), 'export const f = (a, b) => a === b && a >= 1 && b <= 9\n')
    const sites = wholeFileSites(dir, ['src/a.js'])
    expect(sites.length).toBeGreaterThanOrEqual(2)
    // Only Date is faked: the budget clock and the runner's gate wait read it; processes run for real.
    vi.useFakeTimers({ toFake: ['Date'] })
    const release = deferred()
    const calibration = VERIFY_RUN_GATE.exclusive({ maxWaitMs: 0 }, () => release.promise)
    const budgetMs = 4 * MUTANT_TIMEOUT_MIN_MS
    const mutation = runMicroMutation({ repoRoot: dir, worktree: dir, sites, verifyCmd: 'exit 0', baselineMs: 10, logPathOf: n => join(dir, `m${n}.log`), maxMutants: 2, budgetMs, mutantTimeoutMs: 20_000 })
    await settle()
    // The first mutant waits behind the calibration while the clock passes the whole budget.
    vi.setSystemTime(Date.now() + 2 * budgetMs)
    release.resolve()
    await calibration
    const report = await mutation
    expect([report.tested, report.budgetExhausted]).toEqual([2, false])
  })
})
