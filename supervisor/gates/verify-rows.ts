// v0.2 E10.12 (#218) · the verify-rows gate (design §3.8) on the gate interface, as the engine's
// verifyRowsGate decides it (0 model tokens). After the task's verify and proof gates passed, its
// touched test:anchor rows are synced to that run (status pass, tier sampled, files_sha256 of the
// bytes verified, red_proven when red-on-base went red or a mutant was killed); then every touched
// row must hold (touchedRowProblems): FAIL / STALE -> VERIFY_LEDGER_STALE, BROKEN / never run ->
// VERIFY_LEDGER_BROKEN, a red never proven -> VERIFY_LEDGER_RED_UNPROVEN. A test row of a task whose
// micro-mutation gate was waived (no mutant could run) is excused from the red check only.
//
// FIX-LIVE-4: rows a declared seam defers are neither synced nor held here; rows deferred to this
// task are held here (their files join the touched set), and their result is recorded. The gate
// records nothing itself: seam deferrals go to the caller's callback (the engine's proof ledger).

import { VERIFY_LEDGER_PATH } from '../../shared/verify-paths'
import type { ProofWaiver, SeamDeferral } from '../proof-ledger'
import type { SeamPlanTask } from '../seam-deferral'
import { messageOf } from '../support'
import {
  baseLedgerRows,
  filesSha256,
  formatRowProblems,
  pinnedFiles,
  readVerifyLedger,
  seamCheckOf,
  seamDeferralNotes,
  seamRowsOf,
  touchedFiles,
  touchedRowProblems,
  touchedRows,
  verifyLedgerCodeOf,
  writeVerifyLedger,
} from '../verify-ledger'
import type { VerifyRow } from '../verify-ledger'
import type { CoverageProof } from './coverage'
import { fail, gateLine, pass } from './gate'
import type { Gate, GateTask } from './gate'
import { noteSeamDeferrals } from './verify-models'
import type { SeamDeferralSink } from './verify-models'

export const VERIFY_ROWS_GATE_ID = 'verify-rows'

export type VerifyRowsFacts = {
  /** "no verification" in the brief: the gate is skipped. */
  verificationDisabled?: boolean
  /** The worker's worktree: its touched test rows are synced into verify/ledger.tsv. */
  worktree: string
  /** The staging HEAD the worker forked from. */
  base: string
  wave: number
  editTargets: readonly string[]
  /** The plan as seam deferral sees it (the engine's seamPlan). */
  plan: readonly SeamPlanTask[]
  /** The proof ledger's seam_deferrals now. */
  deferrals: () => readonly SeamDeferral[]
  /** The proof ledger's waivers now (a `micro_mutation` waiver of this task excuses a test row's red). */
  waivers: () => readonly Pick<ProofWaiver, 'scope_id' | 'gate'>[]
  /** The earlier gates' proof facts for this pass, as they stand when this gate runs. */
  proof: CoverageProof
  /** Told the seam-deferral rows and decisions to record (the engine's noteSeamDeferrals). */
  onSeamDeferrals?: SeamDeferralSink
}

export function verifyRowsGate<T extends GateTask = GateTask>(): Gate<T, VerifyRowsFacts> {
  return {
    id: VERIFY_ROWS_GATE_ID,
    applies: (_task, facts) => facts.verificationDisabled !== true && readVerifyLedger(facts.worktree) !== undefined,
    async run({ task, facts }) {
      const taskId = task.task_id
      const { worktree, base, wave, proof } = facts
      const parsed = readVerifyLedger(worktree)
      if (parsed === undefined) return pass()
      const ok = parsed.errors.length === 0
      const seam = ok ? seamRowsOf({ plan: facts.plan, deferrals: facts.deferrals(), wave, task_id: taskId, edit_targets: facts.editTargets }, parsed.rows) : undefined
      const waits = (id: string): boolean => seam !== undefined && (seam.own.has(id) || seam.pending.has(id))
      const touched = ok ? [...new Set([...touchedFiles(worktree, base, facts.editTargets, parsed.rows), ...(seam?.inherited ?? []).flatMap(row => pinnedFiles(row))])] : []
      if (ok) {
        const touchedTests = touchedRows(parsed.rows, touched, baseLedgerRows(worktree, base)).filter(row => row.kind === 'test')
        const notes = seamDeferralNotes(wave, taskId, touchedTests, seam?.own ?? new Map())
        await noteSeamDeferrals(facts, notes.rows, notes.decisions)
        const tests = new Set(touchedTests.filter(row => row.tier !== 'waived' && !waits(row.property_id)).map(row => row.property_id))
        if (tests.size > 0) {
          const red = proof.red || proof.killed > 0
          const rows = parsed.rows.map(row =>
            tests.has(row.property_id)
              ? {
                  ...row,
                  status: 'pass',
                  tier: 'sampled' as const,
                  files_sha256: filesSha256(worktree, pinnedFiles(row)),
                  red_proven: row.red_proven || red,
                  ...(proof.tested > 0 ? { mutants: `${proof.killed}/${proof.tested}/${Math.max(proof.sites, proof.tested)}` } : {}),
                  updated_commit: /^[0-9a-f]{40,64}$/.test(base) ? base : '-',
                }
              : row,
          )
          try {
            writeVerifyLedger(worktree, rows)
          } catch (error) {
            return fail('VERIFY_LEDGER_BROKEN', gateLine(messageOf(error), 400), [VERIFY_LEDGER_PATH])
          }
        }
      }
      const waivedMutation = proof.tested === 0 && facts.waivers().some(waiver => waiver.scope_id === taskId && waiver.gate === 'micro_mutation')
      const after = readVerifyLedger(worktree)?.rows ?? []
      const kinds = new Map(after.map(row => [row.property_id, row.kind]))
      const problems = touchedRowProblems(worktree, ok ? touched : [VERIFY_LEDGER_PATH]).filter(
        problem => !(problem.verdict === 'NEVER_FAILED' && waivedMutation && kinds.get(problem.id) === 'test') && !waits(problem.id),
      )
      const failedIds = new Set(problems.map(problem => problem.id))
      await noteSeamDeferrals(
        facts,
        (seam?.inherited ?? []).map(row => ({ wave, scope_id: taskId, check: seamCheckOf(row), status: failedIds.has(row.property_id) ? 'FAIL' : 'PASS', deferred_to: '-', detail: failedIds.has(row.property_id) ? `${row.property_id} does not hold on ${taskId}` : `${row.property_id} holds on ${taskId}` })),
        [],
      )
      if (problems.length === 0) return pass()
      return fail(verifyLedgerCodeOf(problems), gateLine(formatRowProblems(problems), 500), problemFiles(problems.map(problem => problem.id), after))
    },
  }
}

/** The files a failure points at: each problem row's pinned files (the ledger itself when it is the problem). */
function problemFiles(ids: readonly string[], rows: readonly VerifyRow[]): string[] {
  return [...new Set(ids.flatMap(id => (id === VERIFY_LEDGER_PATH ? [VERIFY_LEDGER_PATH] : pinnedFiles(rows.find(row => row.property_id === id) ?? { covered_files: [], model_export: '' }))))]
}
