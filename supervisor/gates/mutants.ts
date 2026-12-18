// v0.2 E10.4 (#27) · the micro-mutation proof gate (design §3.8) on the gate interface. The selected
// single-token mutants of the task's added lines run ALWAYS in a throwaway `_redcheck-<id>-<hex>`
// checkout holding the worktree's exact bytes (runMicroMutation's `checkout`, created and removed
// through the git activity), never in the worker, queue or staging worktree (audit engine M5). Verdicts
// and codes are the engine's: all completed mutants surviving is WEAK_TESTS_SURVIVED_ALL_MUTANTS, any
// survivor outside a seam-deferred file SURVIVING_MUTANT; fewer than 2 sites waive
// (insufficient_mutable_operators), as do a wiring task and the caller's waiver reason. #261: the engine
// runs this module (swarm-engine.ts proofGates): every waiver it decides is told through onWaiver as the
// engine's ledger records it (a single site is waived before it runs and may still fail; every tested
// mutant timing out is slow_verify_suite), and each Fail's digest is the engine's Stop detail.

import type { TaskMode } from '../../shared/schemas'
import { runMicroMutation, siteLabel } from '../mutation-gate'
import type { MutantRecord, MutationReport, MutationSite } from '../mutation-gate'
import { CswarmError } from '../support'
import { fail, pass, waive } from './gate'
import type { Gate, GateTask } from './gate'

export const MUTANTS_GATE_ID = 'mutants'

export type MutantsFacts = {
  /** The effective task mode: feature and bugfix run, wiring waives, refactor skips. */
  mode: TaskMode
  /** A one-way door with a JS target runs the mutants in every mode. */
  oneWayLogic?: boolean
  /** A waiver the caller decided (constraint_waiver, non_test_verify_cmd, no_baseline_duration, slow_verify_suite). */
  waiver?: string
  repoRoot: string
  /** Names the throwaway checkout (`<worker_id>-mt`, made unique). */
  checkoutId: string
  /** The worktree whose bytes the mutants are taken from: read, never written. */
  worktree: string
  /** The selected sites, in run order (#261: or how to select them, asked only when no waiver applies). */
  sites: readonly MutationSite[] | (() => readonly MutationSite[])
  verifyCmd: string
  baselineMs: number
  logPathOf: (n: number) => string
  maxMutants: number
  budgetMs?: number
  mutantTimeoutMs?: number
  /** More paths copied into the checkout (the task's edit targets). */
  restoreTargets?: readonly string[]
  /** Files whose survivors wait for a seam-deferred model row (a one-way door): not a SURVIVING_MUTANT (#261: or how to find them, asked only when the tests are not weak). */
  deferredFiles?: ReadonlySet<string> | (() => ReadonlySet<string>)
  signal?: AbortSignal
  onZeroTokenStep?: () => Promise<void> | void
  /** #261: told each waiver when the gate decides it (the engine records it in the proof ledger). */
  onWaiver?: (reason: string) => void
  /** #261: told the selected sites before the mutants run (the engine shows its progress). */
  onRun?: (sites: readonly MutationSite[]) => Promise<void> | void
  /** Told the raw report (for the ledger and decisions) before the verdict is returned; awaited. */
  onReport?: (report: MutationReport) => Promise<void> | void
  /** #261: told the mutant a SURVIVING_MUTANT names (its operator is the engine's lesson). */
  onSurvivor?: (survivor: MutantRecord) => void
}

export function mutantsGate<T extends GateTask = GateTask>(): Gate<T, MutantsFacts> {
  return {
    id: MUTANTS_GATE_ID,
    applies: (_task, facts) => facts.mode !== 'refactor' || facts.oneWayLogic === true,
    async run({ facts }) {
      const waived = (reason: string) => {
        facts.onWaiver?.(reason)
        return waive(reason)
      }
      if (facts.mode === 'wiring' && facts.oneWayLogic !== true) return waived('wiring_task')
      if (facts.waiver !== undefined) return waived(facts.waiver)
      const sites = typeof facts.sites === 'function' ? facts.sites() : facts.sites
      if (sites.length === 0) return waived('insufficient_mutable_operators')
      // A single site is waived before its mutant runs; that mutant may still fail the gate.
      if (sites.length < 2) facts.onWaiver?.('insufficient_mutable_operators')
      await facts.onRun?.(sites)
      const report = await runMicroMutation({
        repoRoot: facts.repoRoot,
        worktree: facts.worktree,
        sites,
        verifyCmd: facts.verifyCmd,
        baselineMs: facts.baselineMs,
        logPathOf: facts.logPathOf,
        restoreTargets: facts.restoreTargets ?? [],
        stratified: true,
        maxMutants: facts.maxMutants,
        ...(facts.budgetMs === undefined ? {} : { budgetMs: facts.budgetMs }),
        ...(facts.mutantTimeoutMs === undefined ? {} : { mutantTimeoutMs: facts.mutantTimeoutMs }),
        ...(facts.signal === undefined ? {} : { signal: facts.signal }),
        ...(facts.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: facts.onZeroTokenStep }),
        // The restore targets are copied into the checkout too.
        checkout: { id: facts.checkoutId },
      })
      if (facts.signal?.aborted === true) throw new CswarmError('ABORTED', 'the run was stopped during the micro-mutation check')
      // E10.6 (#29) backstop: every tested mutant timed out, so none ran to a verdict and the gate proved
      // nothing: the slow_verify_suite waiver a cap of 0 takes.
      const inconclusive = report.tested > 0 && report.timedOut === report.tested
      if (inconclusive) facts.onWaiver?.('slow_verify_suite')
      await facts.onReport?.(report)
      const files = [...new Set(sites.map(site => site.file))]
      if (report.weak) return fail('WEAK_TESTS_SURVIVED_ALL_MUTANTS', `\`${facts.verifyCmd}\` still passed with each of ${report.tested} single-token mutants: ${report.survivors.join(', ')}`, files)
      const deferred = typeof facts.deferredFiles === 'function' ? facts.deferredFiles() : facts.deferredFiles
      const fileOf = new Map(sites.map(site => [siteLabel(site), site.file]))
      const survivor = report.mutants.find(item => !item.killed && !item.timedOut && deferred?.has(fileOf.get(item.site) ?? '') !== true)
      if (survivor !== undefined) {
        facts.onSurvivor?.(survivor)
        return fail('SURVIVING_MUTANT', `\`${facts.verifyCmd}\` still passed with ${report.survivors.length} of ${report.tested} mutant(s) applied: ${report.survivors.slice(0, 3).join(', ')} (operator ${survivor.operator}); add a test that fails on ${survivor.site}`, [fileOf.get(survivor.site) ?? ''].filter(file => file !== ''))
      }
      if (inconclusive) return waive('slow_verify_suite')
      if (sites.length < 2) return waive('insufficient_mutable_operators')
      return pass()
    },
  }
}
