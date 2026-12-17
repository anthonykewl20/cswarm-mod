// v0.2 E10.5 (#28) · the per-file coverage gate (design §3.8) on the gate interface, as the engine's
// recordTaskCoverage decides it (0 model tokens). A passing task's changed non-test edit targets are
// covered by its verify (sampled; exhaustive / bounded from a property receipt), excused as layout or
// copy files, or, for a wiring task, excused by its wiring waiver. An exhaustive receipt must first
// kill a production mutant of the files it bound to (property-receipt.ts, the engine's own code); a
// conclusive survivor is PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS. The gate does not apply with
// verification off or to a devops-only task (the static audit proves that one).
//
// The gate records nothing itself: the waivers, the property mutants and the task check go to the
// caller's callbacks (the engine's proof ledger), in the engine's order.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { TaskMode } from '../../shared/schemas'
import { isTestFilePath, readLogForScan } from '../anti-slack'
import { changedEditTargets } from '../mutation-gate'
import { assuranceOfLog, isLayoutOrCopyFile, SAMPLED_ONLY, taskAssurance } from '../proof-ledger'
import type { RunAssurance, TaskCheck } from '../proof-ledger'
import { confirmReceipt } from '../property-receipt'
import type { ReceiptCheckEnv, SensitivityMutants } from '../property-receipt'
import { fail, pass, waive } from './gate'
import type { Gate, GateTask } from './gate'

export const COVERAGE_GATE_ID = 'coverage'

/** The proof facts the earlier gates gathered for this pass (the engine's GateFacts). */
export type CoverageProof = { red: boolean; killed: number; tested: number; sites: number }

/**
 * Callers must pass `afterCheck` (their own abort check, e.g. the engine's throwIfAborted): without
 * it, an abort during the property mutants surfaces as CswarmError('ABORTED'), which the pipeline
 * keeps as that code and turns into a Fail of this gate.
 */
export type CoverageFacts = ReceiptCheckEnv & {
  /** "no verification" in the brief: the gate is skipped. */
  verificationDisabled?: boolean
  /** The task's edit targets are all devops/config paths: the static audit proved it instead. */
  devopsOnly?: boolean
  /** The effective task mode (a wiring label holding logic is already `feature`). */
  mode: TaskMode
  /** The worker's worktree: read, never written (the property mutants run in a throwaway copy). */
  worktree: string
  /** The staging HEAD the worker forked from. */
  base: string
  editTargets: readonly string[]
  verifyCmd: string
  /** The gate's passing verify log; undefined: no log, the run is sampled. */
  logPath?: string
  /** The attempt's run id: the property mutant logs' prefix; a `-gatefix` run is self-healed. */
  runId: string
  /** The verify timeout baseline for the property mutants (0 when unknown). */
  baselineMs?: number
  /**
   * The earlier gates' proof facts. The property mutants are added to them in place, as the engine
   * does, so the gates after this one (one-way door, verify rows) see them.
   */
  proof: CoverageProof
  /** Told each waiver to record (`gate`, `reason`, the files it excuses). */
  onWaiver?: (gate: string, reason: string, files: readonly string[]) => void
  /** Told the property mutants once they are added to `proof` (the engine's per-task mutant row). */
  onMutants?: (mutants: SensitivityMutants) => void
  /** Told the task check (the covered files and their tier) to record. */
  onCheck?: (check: TaskCheck) => void
}

const changedCode = (facts: CoverageFacts): string[] =>
  changedEditTargets(facts.worktree, facts.base, facts.editTargets)
    .map(item => item.path)
    .filter(path => !isTestFilePath(path))

export function coverageGate<T extends GateTask = GateTask>(): Gate<T, CoverageFacts> {
  return {
    id: COVERAGE_GATE_ID,
    applies: (_task, facts) => facts.verificationDisabled !== true && facts.devopsOnly !== true,
    async run({ task, facts }) {
      const changed = changedCode(facts)
      if (facts.mode === 'wiring') {
        facts.onWaiver?.('wiring', 'wiring_task', changed)
        return waive('wiring_task')
      }
      const read = (path: string): string | undefined => {
        try {
          return readFileSync(join(facts.worktree, ...path.split('/')), 'utf8')
        } catch {
          return undefined
        }
      }
      const layout = changed.filter(path => isLayoutOrCopyFile(path, read))
      if (layout.length > 0) facts.onWaiver?.('layout_or_copy', 'layout_or_copy_target', layout)
      const logic = changed.filter(path => !layout.includes(path))
      const claimed: RunAssurance = facts.logPath === undefined ? SAMPLED_ONLY : assuranceOfLog(readLogForScan(facts.logPath, 512 * 1024))
      const { run, stopped, mutants } = await confirmReceipt(
        { scope: task.task_id, cwd: facts.worktree, base: facts.base, run: claimed, allowed: logic, restore: facts.editTargets, cmd: facts.verifyCmd, baselineMs: facts.baselineMs ?? 0, logPrefix: facts.runId },
        facts,
      )
      const proof = facts.proof
      if (mutants !== undefined) {
        // The property cross-check's planted mutants are this task's too (exhaustive needs one killed).
        proof.killed += mutants.killed
        proof.tested += mutants.tested
        proof.sites += Math.max(mutants.sites, mutants.tested)
        facts.onMutants?.(mutants)
      }
      if (stopped !== undefined) return fail('PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', stopped, run.target_files)
      // run.target_files is a subset of logic (propertyTargets), so logic is the covered set.
      if (logic.length > 0) {
        facts.onCheck?.({
          task_id: task.task_id,
          assurance_level: taskAssurance(run, proof.red, mutants?.killed ?? 0),
          files: logic,
          red_on_base: proof.red,
          mutants_killed: proof.killed,
          mutants: { killed: proof.killed, tested: proof.tested, total_sites: Math.max(proof.sites, proof.tested), self_healed: facts.runId.endsWith('-gatefix') },
        })
      }
      return pass()
    },
  }
}
