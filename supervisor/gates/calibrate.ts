// v0.2 E10.6 (#29, design §3.8, audit §2.5) · deterministic gate strength. The adaptive mutant cap
// (12 / 6 / 3 / 0) and the red-check and mutant timeouts used to come from the verify time measured
// at gate time, while sibling workers and their mutants loaded the machine: the same task got 12
// mutants on an idle box and 0 on a busy one. Now each verify_cmd is calibrated ONCE per batch
// (mission), before its wave's workers start: CALIBRATION_RUNS runs in a throwaway
// `_redcheck-calib-<hash>` checkout of the staging head, and the MEDIAN duration is the baseline (one
// slow outlier never moves it). The record is kept in a mission-scoped store next to the verify-probe
// cache and reported once (the engine writes it as a VERIFY_BASELINE board decision). The gate then
// derives its cap and timeouts from that record, never from its own run's timing.
//
// A calibration is bounded by the red-check control's floor (REDCHECK_TIMEOUT_MS) and stops at its
// first timed-out sample. A timed-out record is reported but is NOT a baseline: a verify that cannot
// finish idle in a throwaway checkout within the control's floor is the control run's case to decide
// (typed PROOF_CONTROL_TIMEOUT / PROOF_CHECKOUT_DIVERGED), never a silent cap of 0 that skips it.
//
// The runner and the worktree helpers are injectable (tests use fakes); the defaults are the
// deterministic runner and the red-check worktree helpers of worktree-manager.ts.

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { runDeterministicCommand, toolchainEnv } from '../deterministic-runner'
import { REDCHECK_TIMEOUT_MS } from '../mutation-gate'
import { createRedCheckWorktreeAsync, removeRedCheckWorktreeAsync } from '../worktree-manager'

/** Runs per calibration; the median is the baseline. */
export const CALIBRATION_RUNS = 3
/**
 * A first sample at least this slow is taken alone: such a suite gets no mutants whatever the median
 * (cap 0 above MUTATION_SLOW_VERIFY_MS, twice over), so two more runs of it would only stall the wave.
 */
export const CALIBRATION_SINGLE_RUN_MS = 10_000

/** One verify_cmd's calibrated baseline. */
export type VerifyBaseline = {
  cmd: string
  /** The commit the throwaway checkout was detached at. */
  base: string
  /** The median of `samples_ms`: what the gate derives its mutant cap and timeouts from. */
  median_ms: number
  samples_ms: number[]
  /** Samples that hit the run timeout (their duration is the timeout); a record with any is no baseline. */
  timed_out: number
  at: string
}

/** The batch's calibrations by verify_cmd: each command is calibrated at most once per mission. */
export type VerifyBaselineStore = Map<string, VerifyBaseline>

export type CalibrationRun = { durationMs: number; exitCode: number; timedOut: boolean; aborted: boolean }
export type CalibrationDeps = {
  /** Opens the throwaway checkout of `base`; returns its path. */
  createWorktree: (repoRoot: string, id: string, base: string) => Promise<string>
  removeWorktree: (repoRoot: string, id: string) => Promise<unknown>
  runVerify: (input: { cmd: string; cwd: string; repoRoot: string; logPath: string; timeoutMs: number; signal?: AbortSignal }) => Promise<CalibrationRun>
  now: () => Date
}

export const DEFAULT_CALIBRATION_DEPS: CalibrationDeps = {
  createWorktree: (repoRoot, id, base) => createRedCheckWorktreeAsync(repoRoot, id, base),
  removeWorktree: (repoRoot, id) => removeRedCheckWorktreeAsync(repoRoot, id),
  runVerify: async input => {
    const run = await runDeterministicCommand({
      cmd: input.cmd,
      cwd: input.cwd,
      logPath: input.logPath,
      timeoutMs: input.timeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...toolchainEnv(input.cwd, input.repoRoot),
    })
    return { durationMs: run.durationMs, exitCode: run.exitCode, timedOut: run.timedOut, aborted: run.aborted }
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

/**
 * The batch's baseline for `cmd`: the store's record when it has one (no run), else CALIBRATION_RUNS
 * runs in a throwaway checkout of `base`, removed afterwards whatever happened. A new record is put in
 * the store and given to `onRecord` once. Undefined when the run was aborted.
 */
export async function calibrateVerifyBaseline(input: {
  repoRoot: string
  base: string
  cmd: string
  store: VerifyBaselineStore
  logDir: string
  timeoutMs?: number
  signal?: AbortSignal
  deps?: Partial<CalibrationDeps>
  onRecord?: (record: VerifyBaseline) => unknown
}): Promise<VerifyBaseline | undefined> {
  const known = input.store.get(input.cmd)
  if (known !== undefined) return known
  const deps = { ...DEFAULT_CALIBRATION_DEPS, ...input.deps }
  const id = calibrationId(input.cmd)
  const timeoutMs = input.timeoutMs ?? REDCHECK_TIMEOUT_MS
  const samples: number[] = []
  let timedOut = 0
  try {
    const cwd = await deps.createWorktree(input.repoRoot, id, input.base)
    while (samples.length < CALIBRATION_RUNS) {
      const run = await deps.runVerify({ cmd: input.cmd, cwd, repoRoot: input.repoRoot, logPath: join(input.logDir, `${id}-${samples.length + 1}.log`), timeoutMs, ...(input.signal === undefined ? {} : { signal: input.signal }) })
      if (run.aborted || input.signal?.aborted === true) return undefined
      samples.push(Math.max(0, run.timedOut ? Math.max(run.durationMs, timeoutMs) : run.durationMs))
      if (run.timedOut) {
        timedOut += 1
        break
      }
      if (samples.length === 1 && (samples[0] as number) >= CALIBRATION_SINGLE_RUN_MS) break
    }
  } finally {
    await deps.removeWorktree(input.repoRoot, id)
  }
  const record: VerifyBaseline = { cmd: input.cmd, base: input.base, median_ms: Math.round(medianOf(samples)), samples_ms: samples.map(ms => Math.round(ms)), timed_out: timedOut, at: deps.now().toISOString() }
  input.store.set(input.cmd, record)
  try {
    await input.onRecord?.(record)
  } catch {
    // The record is telemetry: its sink never fails the calibration.
  }
  return record
}

/**
 * The baseline a gate derives its mutant cap and timeouts from: the batch's calibrated median for the
 * command when one is recorded, never the gate run's own timing; `measuredMs` (the gate's timing)
 * stands in only for a command that was never calibrated or whose calibration timed out.
 */
export function gateBaselineMs(store: VerifyBaselineStore, cmd: string, measuredMs: number | undefined): number | undefined {
  const record = store.get(cmd)
  return record !== undefined && record.timed_out === 0 ? record.median_ms : measuredMs
}
