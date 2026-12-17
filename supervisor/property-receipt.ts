// v0.2 E10.5 (#28) · what a passing command's property receipt really proves, moved out of the engine
// so the engine (a task's coverage and a PR-* proof run) and the coverage gate (./gates/coverage.ts)
// call the same code. An exhaustive receipt is cross-checked against production mutants of the files
// it bound to, run in a throwaway `_redcheck-<scope>-pm` checkout (#27, never the caller's tree).
//
// The caller supplies what the engine used to read from itself: the repo root, the abort signal, the
// zero-token step hook, where the PROPERTY_MUTANTS decision goes, and its own abort check.

import { join } from 'node:path'

import { addedLinesOfTargets } from './anti-slack'
import { gateLine } from './gates/gate'
import { findMutationSites, opaqueLinesOf, runPropertySensitivityCheck } from './mutation-gate'
import { propertyTargets, SAMPLED_ONLY } from './proof-ledger'
import type { RunAssurance } from './proof-ledger'
import { CswarmError } from './support'

/** The property cross-check's planted mutants for one scope (a task or a PR-* id). */
export type SensitivityMutants = { killed: number; tested: number; sites: number }

export type ReceiptCheckInput = {
  /** The task or PR-* id: names the throwaway checkout and the decision. */
  scope: string
  /** The tree the command passed in (a worker worktree or `_staging`): read, never written. */
  cwd: string
  /** The commit `cwd`'s changes are measured from. */
  base: string
  /** What the passing command's log claims (assuranceOfLog). */
  run: RunAssurance
  /** The changed non-test code the receipt may speak for. */
  allowed: readonly string[]
  /** More files to snapshot and put back (the task's edit targets). */
  restore: readonly string[]
  cmd: string
  baselineMs: number
  /** Mutant logs go to `.swarm/logs/<logPrefix>-property-mutant-<n>.log`. */
  logPrefix: string
}

export type ReceiptCheckEnv = {
  repoRoot: string
  signal?: AbortSignal
  onZeroTokenStep?: () => Promise<void> | void
  /** Told the PROPERTY_MUTANTS decision line (one line, at most 600 characters) when mutants ran. */
  onDecision?: (decision: string) => Promise<void> | void
  /** Called once the mutants ran, before anything is recorded (the engine's own abort check). */
  afterCheck?: () => void
}

export type ReceiptVerdict = {
  run: RunAssurance
  /** Why the exhaustive receipt is refused (PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS). */
  stopped?: string
  mutants?: SensitivityMutants
}

/**
 * What a passing command's receipt really proves. Its target files count only when they are
 * `allowed` changed code inside `cwd` (else the receipt is no evidence: sampled). An exhaustive
 * receipt stays exhaustive only when a mutant of those files makes the same model fail; with no
 * such kill it is bounded, and a conclusive survivor stops the task (PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS).
 */
export async function confirmReceipt(input: ReceiptCheckInput, env: ReceiptCheckEnv): Promise<ReceiptVerdict> {
  if (!input.run.receipt) return { run: input.run }
  const targets = propertyTargets(input.cwd, input.run.target_files, input.allowed)
  if (targets.length === 0) return { run: SAMPLED_ONLY }
  const run: RunAssurance = { ...input.run, target_files: targets }
  if (run.level !== 'exhaustive') return { run }
  const check = await checkPropertySensitivity({ ...input, files: targets, models: run.models ?? [] }, env)
  const mutants = check.mutants
  if (check.stopped !== undefined) return { run, stopped: check.stopped, ...(mutants === undefined ? {} : { mutants }) }
  if (check.confirmed) return { run, ...(mutants === undefined ? {} : { mutants }) }
  return { run: { ...run, level: 'bounded', ...(run.liveness_verdict === 'proved' ? { liveness_verdict: 'undecided_on_bounded' as const } : {}) }, ...(mutants === undefined ? {} : { mutants }) }
}

/** The property-vs-mutant cross-check of an exhaustive receipt over `files` in `cwd`. */
async function checkPropertySensitivity(
  input: ReceiptCheckInput & { files: readonly string[]; models: readonly string[] },
  env: ReceiptCheckEnv,
): Promise<{ confirmed: boolean; stopped?: string; mutants?: SensitivityMutants }> {
  const changedSites = findMutationSites(addedLinesOfTargets(input.cwd, input.base, input.files), opaqueLinesOf(input.cwd, input.files))
  const check = await runPropertySensitivityCheck({
    repoRoot: env.repoRoot,
    worktree: input.cwd,
    files: input.files,
    models: input.models,
    changedSites,
    restoreTargets: input.restore,
    cmd: input.cmd,
    baselineMs: input.baselineMs,
    logPathOf: n => join(env.repoRoot, '.swarm', 'logs', `${input.logPrefix}-property-mutant-${n}.log`),
    // #27 (M5): never in the worker's or the staging worktree.
    checkout: { id: `${input.scope}-pm` },
    ...(env.signal === undefined ? {} : { signal: env.signal }),
    ...(env.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: env.onZeroTokenStep }),
  })
  env.afterCheck?.()
  if (env.signal?.aborted === true) throw new CswarmError('ABORTED', 'the run was stopped during the property mutant check')
  if (!check.ran) return { confirmed: false }
  // v0.1.16 (100x): the caller records these per scope (replaced on a re-run, never added up).
  const mutants: SensitivityMutants = { killed: check.killed, tested: check.tested, sites: check.sites }
  await env.onDecision?.(gateLine(`PROPERTY_MUTANTS ${input.scope}: ${check.killed} killed of ${check.tested} tested (${check.sites} ${check.scoped ? 'changed-line' : 'whole-file'} site(s) in ${input.files.join(', ')})`, 600))
  if (check.insensitive) return { confirmed: false, mutants, stopped: `the exhaustive property check \`${gateLine(input.cmd, 120)}\` still passed with ${check.survivors.join(', ')} mutated in the files it claims to prove` }
  return { confirmed: check.confirmed, mutants }
}
