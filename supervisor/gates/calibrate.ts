// v0.2 E10.6 (#29, design §3.8, audit §2.5) · deterministic gate strength. The adaptive mutant cap
// (12 / 6 / 3 / 0) and the red-check and mutant timeouts used to come from the verify time measured
// at gate time, while sibling workers and their mutants loaded the machine: the same task got 12
// mutants on an idle box and 0 on a busy one. Now each verify_cmd is calibrated: CALIBRATION_RUNS runs
// in a throwaway checkout, and the MEDIAN duration is the baseline (one slow outlier never moves it).
//
// Where: first before its wave's workers start, in a checkout of the staging head. A command that has
// no usable baseline there (a task adding the test file it runs) is calibrated lazily at gate time, in
// a throwaway copy of the worker's tree. Every calibration of the mission holds the store's lock, so
// two calibrations never overlap. #201: its runs also hold the supervisor's verify run gate
// exclusively (supervisor/verify-run-gate.ts): from the moment it asks, no new verify, red-check,
// proof or mutant run starts, and the runs already going get CALIBRATION_EXCLUSIVE_WAIT_MS to finish.
// When that wait runs out the calibration goes ahead beside them and its record says it was loaded
// (`exclusive: false`, `overlapping` runs); the VERIFY_BASELINE decision says which. The record is
// kept in a mission-scoped store next to the verify-probe cache and reported once (the engine writes
// a VERIFY_BASELINE board decision).
//
// Only a calibration whose every run passed is a baseline. A run that failed, selected no test, or
// timed out is reported but never used: a fast failing run (a missing test file exits in 0.4 s) would
// otherwise set a fast-suite cap and a short timeout for a slow suite. A failed record is calibrated
// again later (the test may exist by then); a timed-out one is not (it would cost the floor again).
// Calibration is bounded by the red-check control's floor (REDCHECK_TIMEOUT_MS): a verify that cannot
// finish idle within it is the control run's case to decide (typed PROOF_CONTROL_TIMEOUT).
//
// From the record, the gate takes its mutant CAP (gateBaselineMs: the calibrated median, never its own
// run's timing) and its TIMEOUTS (gateTimeoutBaselineMs: the longer of the calibrated median and the
// run it just observed; a longer timeout never weakens the gate).
//
// The runner and the checkout helpers are injectable (tests use fakes); the defaults are the
// deterministic runner and the red-check / proof checkouts.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { runDeterministicCommand, toolchainEnv } from '../deterministic-runner'
import { REDCHECK_TIMEOUT_MS, withProofCheckout } from '../mutation-gate'
import { NO_TESTS_SELECTED } from '../verification-hardening'
import { VERIFY_RUN_GATE } from '../verify-run-gate'
import type { ExclusiveHold, VerifyRunGate } from '../verify-run-gate'
import { createRedCheckWorktreeAsync, removeRedCheckWorktreeAsync } from '../worktree-manager'

/** Runs per calibration; the median is the baseline. */
export const CALIBRATION_RUNS = 3
/**
 * A first sample at least this slow is taken alone: such a suite gets no mutants whatever the median
 * (cap 0 above MUTATION_SLOW_VERIFY_MS, twice over), so two more runs of it would only stall the wave.
 */
export const CALIBRATION_SINGLE_RUN_MS = 10_000
/**
 * #201: how long a calibration waits for the verify and mutation runs already going to finish (no new
 * one starts meanwhile) before it runs beside them and records itself as loaded.
 */
export const CALIBRATION_EXCLUSIVE_WAIT_MS = 30_000

/** Where a calibration runs: a detached checkout of a commit, or a throwaway copy of a worker's tree. */
export type CalibrationSource = { base: string } | { worktree: string; label: string }

/** One verify_cmd's calibration. */
export type VerifyBaseline = {
  cmd: string
  /** The commit, or the worker tree's label, the throwaway checkout was made from. */
  on: string
  /** The median of `samples_ms`: the cap baseline, when the record is usable. */
  median_ms: number
  samples_ms: number[]
  /** Samples that hit the run timeout (their duration is the timeout). */
  timed_out: number
  /** Why the record is no baseline: a run timed out, or one failed / selected no test (its exit). */
  unusable?: { reason: 'timed_out' } | { reason: 'failed'; exit: number; no_tests: boolean }
  /** #201: whether its runs had the run gate to themselves (no other verify or mutation run going). */
  exclusive: boolean
  /** #201: when not exclusive, the runs still going when the bounded wait ran out. */
  overlapping?: number
  at: string
}

/**
 * The mission's calibrations by verify_cmd, and the lock every calibration holds: two never run at
 * the same time (a wave-start one and a gate-time one, or two gates').
 */
export class VerifyBaselineStore {
  readonly records = new Map<string, VerifyBaseline>()
  private tail: Promise<void> = Promise.resolve()

  /** #201: the run gate each calibration holds exclusively while it runs (the process-wide one by default). */
  constructor(readonly runGate: VerifyRunGate = VERIFY_RUN_GATE) {}

  get(cmd: string): VerifyBaseline | undefined {
    return this.records.get(cmd)
  }

  /** Runs `fn` once every earlier holder of the lock has finished. */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.tail
    let release = (): void => undefined
    this.tail = new Promise<void>(resolve => {
      release = resolve
    })
    await before
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

export type CalibrationRun = { durationMs: number; exitCode: number; timedOut: boolean; aborted: boolean; noTests?: boolean }
export type CalibrationDeps = {
  /** Opens the throwaway checkout of `base`; returns its path. */
  createWorktree: (repoRoot: string, id: string, base: string) => Promise<string>
  removeWorktree: (repoRoot: string, id: string) => Promise<unknown>
  /** Runs `fn` in a throwaway copy of `worktree` (its changes and new files included), removed afterwards. */
  copyWorktree: <T>(repoRoot: string, id: string, worktree: string, fn: (cwd: string) => Promise<T>) => Promise<T>
  runVerify: (input: { cmd: string; cwd: string; repoRoot: string; logPath: string; timeoutMs: number; signal?: AbortSignal }) => Promise<CalibrationRun>
  now: () => Date
}

export const DEFAULT_CALIBRATION_DEPS: CalibrationDeps = {
  createWorktree: (repoRoot, id, base) => createRedCheckWorktreeAsync(repoRoot, id, base),
  removeWorktree: (repoRoot, id) => removeRedCheckWorktreeAsync(repoRoot, id),
  copyWorktree: (repoRoot, id, worktree, fn) => withProofCheckout({ repoRoot, worktree, id, files: [] }, fn),
  runVerify: async input => {
    const run = await runDeterministicCommand({
      cmd: input.cmd,
      cwd: input.cwd,
      logPath: input.logPath,
      timeoutMs: input.timeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...toolchainEnv(input.cwd, input.repoRoot),
      // It runs under the calibration's exclusive hold on the run gate: a shared hold would wait on itself.
      runGate: false,
    })
    let output = run.excerpt
    try {
      output = readFileSync(input.logPath, 'utf8').slice(0, 512 * 1024)
    } catch {
      // The excerpt stands in.
    }
    return { durationMs: run.durationMs, exitCode: run.exitCode, timedOut: run.timedOut, aborted: run.aborted, noTests: NO_TESTS_SELECTED.test(output) }
  },
  now: () => new Date(),
}

/** The median of the samples (the lower middle of an even count); NaN for none. */
export function medianOf(samples: readonly number[]): number {
  if (samples.length === 0) return Number.NaN
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)] as number
}

/** The checkout id of a command's calibration (a safe worker id). */
export function calibrationId(cmd: string): string {
  return `calib-${createHash('sha256').update(cmd).digest('hex').slice(0, 12)}`
}

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/** A record the store answers with, no new run: a baseline, or a timeout (which would only cost the floor again). */
const settled = (record: VerifyBaseline | undefined): record is VerifyBaseline => record !== undefined && record.unusable?.reason !== 'failed'

/**
 * The mission's calibration of `cmd`: the store's settled record when it has one (no run), else up to
 * CALIBRATION_RUNS runs in a throwaway checkout of `source`, removed afterwards whatever happened,
 * under the store's lock. A run that fails, selects no test or times out ends the calibration and
 * makes the record unusable. The new record is put in the store and given to `onRecord` once.
 * Undefined when the run was aborted.
 */
export async function calibrateVerifyBaseline(input: {
  repoRoot: string
  source: CalibrationSource
  cmd: string
  store: VerifyBaselineStore
  logDir: string
  timeoutMs?: number
  /** #201: the bounded wait for running verify and mutation runs (default CALIBRATION_EXCLUSIVE_WAIT_MS). */
  exclusiveWaitMs?: number
  signal?: AbortSignal
  deps?: Partial<CalibrationDeps>
  onRecord?: (record: VerifyBaseline) => unknown
}): Promise<VerifyBaseline | undefined> {
  const known = input.store.get(input.cmd)
  if (settled(known)) return known
  return input.store.exclusive(async () => {
    // Another holder may have calibrated it while this one waited.
    const again = input.store.get(input.cmd)
    if (settled(again)) return again
    if (input.signal?.aborted === true) return undefined
    const deps = { ...DEFAULT_CALIBRATION_DEPS, ...input.deps }
    const id = calibrationId(input.cmd)
    const timeoutMs = input.timeoutMs ?? REDCHECK_TIMEOUT_MS
    const samples: number[] = []
    let timedOut = 0
    let unusable: VerifyBaseline['unusable']
    let hold: ExclusiveHold = { exclusive: false, overlapping: 0 }
    const sample = (cwd: string): Promise<boolean> =>
      input.store.runGate.exclusive({ maxWaitMs: input.exclusiveWaitMs ?? CALIBRATION_EXCLUSIVE_WAIT_MS, ...(input.signal === undefined ? {} : { signal: input.signal }) }, async got => {
        hold = got
        return sampleRuns(cwd)
      })
    const sampleRuns = async (cwd: string): Promise<boolean> => {
      // An abort that ended the gate wait runs nothing (read afresh: the wait may have seen one).
      if (isAborted(input.signal)) return false
      while (samples.length < CALIBRATION_RUNS) {
        const run = await deps.runVerify({ cmd: input.cmd, cwd, repoRoot: input.repoRoot, logPath: join(input.logDir, `${id}-${samples.length + 1}.log`), timeoutMs, ...(input.signal === undefined ? {} : { signal: input.signal }) })
        if (run.aborted || input.signal?.aborted === true) return false
        samples.push(Math.max(0, run.timedOut ? Math.max(run.durationMs, timeoutMs) : run.durationMs))
        if (run.timedOut) {
          timedOut += 1
          unusable = { reason: 'timed_out' }
          break
        }
        if (run.exitCode !== 0 || run.noTests === true) {
          unusable = { reason: 'failed', exit: run.exitCode, no_tests: run.noTests === true }
          break
        }
        if (samples.length === 1 && (samples[0] as number) >= CALIBRATION_SINGLE_RUN_MS) break
      }
      return true
    }
    let completed: boolean
    if ('worktree' in input.source) {
      completed = await deps.copyWorktree(input.repoRoot, id, input.source.worktree, sample)
    } else {
      try {
        completed = await sample(await deps.createWorktree(input.repoRoot, id, input.source.base))
      } finally {
        await deps.removeWorktree(input.repoRoot, id)
      }
    }
    if (!completed) return undefined
    const on = 'worktree' in input.source ? input.source.label : input.source.base
    const record: VerifyBaseline = {
      cmd: input.cmd,
      on,
      median_ms: Math.round(medianOf(samples)),
      samples_ms: samples.map(ms => Math.round(ms)),
      timed_out: timedOut,
      ...(unusable === undefined ? {} : { unusable }),
      exclusive: hold.exclusive,
      ...(hold.exclusive ? {} : { overlapping: hold.overlapping }),
      at: deps.now().toISOString(),
    }
    input.store.records.set(input.cmd, record)
    try {
      await input.onRecord?.(record)
    } catch {
      // The record is telemetry: its sink never fails the calibration.
    }
    return record
  })
}

/** The calibrated median of `cmd` when its record is a baseline (every run passed); else undefined. */
export function calibratedMs(store: VerifyBaselineStore, cmd: string): number | undefined {
  const record = store.get(cmd)
  return record === undefined || record.unusable !== undefined ? undefined : record.median_ms
}

/**
 * The baseline a gate derives its mutant CAP from: the calibrated median for the command when it has
 * one, never the gate run's own timing; `measuredMs` (the gate's timing) stands in only for a command
 * with no usable calibration.
 */
export function gateBaselineMs(store: VerifyBaselineStore, cmd: string, measuredMs: number | undefined): number | undefined {
  return calibratedMs(store, cmd) ?? measuredMs
}

/**
 * The baseline a gate sizes its red-check and mutant TIMEOUTS from: the longer of the calibrated
 * median and the run the gate just observed. A timeout shorter than a run just seen would time out
 * a sound check; a longer one never weakens the gate.
 */
export function gateTimeoutBaselineMs(store: VerifyBaselineStore, cmd: string, measuredMs: number | undefined): number | undefined {
  const calibrated = calibratedMs(store, cmd)
  if (calibrated === undefined) return measuredMs
  return measuredMs === undefined ? calibrated : Math.max(calibrated, measuredMs)
}

/** One line for the VERIFY_BASELINE decision: it says whether the calibration ran exclusive or loaded. */
export function describeBaseline(record: VerifyBaseline): string {
  const why = record.unusable === undefined ? '' : record.unusable.reason === 'timed_out' ? ' (timed out: not a baseline)' : ` (exited ${record.unusable.exit}${record.unusable.no_tests ? ', no test selected' : ''}: not a baseline)`
  const load = record.exclusive ? ', exclusive' : `, loaded (${record.overlapping ?? 0} verify/mutation run(s) still going when the wait ran out)`
  return `VERIFY_BASELINE \`${record.cmd}\`: median ${record.median_ms} ms of [${record.samples_ms.join(', ')}] ms on ${record.on.slice(0, 40)}${why}${load}`
}
