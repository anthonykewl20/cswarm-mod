// v0.2 E10.12 (#218) · the verify-models gate (design §3.8) on the gate interface, as the engine's
// verifyModelsGate decides it (0 model tokens). When the worktree has verify/ledger.tsv, every
// block / seam / static row the task touched is re-run (`verify run <ids>`, synced in the worktree
// and committed with the task). A failing model is PROPERTY_VIOLATED with its counterexample, a
// failing static row WORKFLOW_AUDIT_FAILED, an unreadable ledger VERIFY_LEDGER_BROKEN.
//
// FIX-LIVE-4: a row over a declared seam consumer's files waits for the consumer (recorded
// DEFERRED); a row deferred to this task runs here, touched or not, and gates it. A one-way door
// deferred to this task resolves after its rows ran, through the caller's `resolveDoors` (the
// one-way door gate's half, #219), as ONE_WAY_DOOR_UNPROVEN.
//
// The gate records nothing itself: seam deferrals, decisions and the inherited failure go to the
// caller's callbacks (the engine's proof ledger and board), in the engine's order.

import { VERIFY_LEDGER_PATH } from '../../shared/verify-paths'
import type { SeamDeferral } from '../proof-ledger'
import { messageOf } from '../support'
import { BOUNDED_ADVICE, modelRepairAdvice, pinnedFiles, readVerifyLedger, seamDeferralNotes, seamRowsOf, touchedFiles, touchedRows, baseLedgerRows, verifyMutate, verifyRun } from '../verify-ledger'
import type { SeamPlanTask } from '../seam-deferral'
import type { VerifyRow } from '../verify-ledger'
import { fail, gateLine, pass } from './gate'
import type { Gate, GateTask } from './gate'

export const VERIFY_MODELS_GATE_ID = 'verify-models'

/** A one-way door deferred to this task that its rows did not prove (FIX-LIVE-4b). */
export type DoorFailure = { file: string; from: string; rows: VerifyRow[] }
/** An upstream task's deferred check that failed here (the engine's inheritedFailures entry). */
export type InheritedFailure = { check: string; from: string; rows: VerifyRow[] }

export type SeamDeferralSink = (rows: readonly SeamDeferral[], decisions: readonly string[]) => Promise<void> | void

export type VerifyModelsFacts = {
  /** "no verification" in the brief: the gate is skipped. */
  verificationDisabled?: boolean
  /** The worker's worktree: its verify/ledger.tsv is synced by `verify run`. */
  worktree: string
  /** The staging HEAD the worker forked from. */
  base: string
  wave: number
  editTargets: readonly string[]
  /** The plan as seam deferral sees it (the engine's seamPlan). */
  plan: readonly SeamPlanTask[]
  /** The proof ledger's seam_deferrals now (read again after each record, as the engine does). */
  deferrals: () => readonly SeamDeferral[]
  /** Told the seam-deferral rows and decisions to record (the engine's noteSeamDeferrals). */
  onSeamDeferrals?: SeamDeferralSink
  /** Told the row ids before `verify run` starts (the engine's VERIFYING progress). */
  onVerifyRun?: (ids: readonly string[]) => Promise<void> | void
  /** Told each decision line (VERIFY_RUN, VERIFY_MUTATE), one line of at most 600 characters. */
  onDecision?: (decision: string) => Promise<void> | void
  /**
   * The one-way doors deferred to this task, resolved after its rows ran (the engine's
   * resolveDoorDeferrals): `violated` is the failing model row, `ran` the rows that passed, `own`
   * the rows this task defers again. undefined, or no callback: no door fails.
   */
  resolveDoors?: (violated: string | undefined, ran: ReadonlySet<string>, own: ReadonlyMap<string, { to: string }>) => Promise<DoorFailure | undefined>
  /** Told the inherited failure that stops this task (an upstream row or door). */
  onInheritedFailure?: (failure: InheritedFailure) => void
  /** Told when the violated model covers a file outside the edit targets: a plan fault, not the worker's. */
  onOutsideTargets?: () => void
  /** Called after each verify step (the engine's own abort check). */
  afterRun?: () => void
}

export function verifyModelsGate<T extends GateTask = GateTask>(): Gate<T, VerifyModelsFacts> {
  return {
    id: VERIFY_MODELS_GATE_ID,
    applies: (_task, facts) => facts.verificationDisabled !== true && readVerifyLedger(facts.worktree) !== undefined,
    async run({ task, facts }) {
      const taskId = task.task_id
      const { worktree, base, wave } = facts
      const parsed = readVerifyLedger(worktree)
      if (parsed === undefined) return pass()
      const broken = (detail: string) => fail('VERIFY_LEDGER_BROKEN', gateLine(detail, 600), [VERIFY_LEDGER_PATH])
      if (parsed.errors.length > 0) return broken(`${VERIFY_LEDGER_PATH} does not parse: ${parsed.errors.slice(0, 2).join('; ')}`)
      const touched = touchedFiles(worktree, base, facts.editTargets, parsed.rows)
      const seam = seamRowsOf({ plan: facts.plan, deferrals: facts.deferrals(), wave, task_id: taskId, edit_targets: facts.editTargets }, parsed.rows)
      const touchedModels = touchedRows(parsed.rows, touched, baseLedgerRows(worktree, base)).filter(row => row.kind !== 'test')
      const inherited = new Set(seam.inherited.filter(row => row.kind !== 'test').map(row => row.property_id))
      const ids = [...new Set([...touchedModels.map(row => row.property_id).filter(id => !seam.own.has(id) && !seam.pending.has(id)), ...inherited])]
      const notes = seamDeferralNotes(wave, taskId, touchedModels, seam.own)
      await noteSeamDeferrals(facts, notes.rows, notes.decisions)
      // FIX-LIVE-4b: a one-way door deferred to this task with its row resolves here, after the row ran.
      const doorFail = async (violated: string | undefined, ran: ReadonlySet<string> = new Set()) => {
        const door = await facts.resolveDoors?.(violated, ran, seam.own)
        if (door === undefined || violated !== undefined) return undefined
        facts.onInheritedFailure?.({ check: `one-way:${door.file}`, from: door.from, rows: door.rows })
        const why = door.rows.length === 0 ? 'none is left in verify/ledger.tsv' : `${door.rows.map(row => `${row.property_id} is ${row.status} ${row.tier}`).join(', ')}`
        return fail(
          'ONE_WAY_DOOR_UNPROVEN',
          gateLine(`the one-way door on ${door.file} (deferred by ${door.from}) needs a passing block/seam verify model row pinning it that proves it (exhaustive, or bounded with every model mutant killed); ${why}`, 600),
          [door.file],
        )
      }
      if (ids.length === 0) return (await doorFail(undefined)) ?? pass()
      await facts.onVerifyRun?.(ids)
      let run: Awaited<ReturnType<typeof verifyRun>>
      try {
        run = await verifyRun(worktree, ids, { write: true })
      } catch (error) {
        return broken(`verify run ${ids.join(' ')} could not run: ${messageOf(error)}`)
      }
      facts.afterRun?.()
      if (run.errors.length > 0) return broken(run.errors.slice(0, 2).join('; '))
      const failed = run.lines.filter(line => !line.ok)
      await facts.onDecision?.(gateLine(`VERIFY_RUN ${taskId}: ${run.lines.map(line => line.line).join(' | ')}`, 600))
      await noteSeamDeferrals(
        facts,
        run.lines.filter(line => inherited.has(line.id)).map(line => ({ wave, scope_id: taskId, check: `model:${line.id}`, status: line.ok ? 'PASS' : 'FAIL', deferred_to: '-', detail: line.line })),
        [],
      )
      const rowOf = (id: string): VerifyRow | undefined => parsed.rows.find(row => row.property_id === id)
      const violated = failed.find(line => rowOf(line.id)?.kind !== 'static')
      const door = await doorFail(violated?.id, new Set(run.lines.filter(line => line.ok).map(line => line.id)))
      if (door !== undefined) return door
      if (violated !== undefined) {
        // FIX-LIVE-4: a model over files this task may not edit is a plan fault, not the worker's.
        const row = rowOf(violated.id)
        const covered = row?.covered_files ?? []
        if (covered.some(file => !facts.editTargets.some(target => target === file || target.startsWith(`${file}:`)))) facts.onOutsideTargets?.()
        const from = facts.deferrals().find(item => item.status === 'DEFERRED' && item.deferred_to === taskId && item.check === `model:${violated.id}`)?.scope_id
        const upstream = inherited.has(violated.id) && row !== undefined && from !== undefined
        if (upstream) facts.onInheritedFailure?.({ check: `model:${violated.id}`, from, rows: [row] })
        const cx = violated.counterexample === undefined ? '' : ` Counterexample: ${violated.counterexample}`
        const advice = modelRepairAdvice(violated.line, upstream)
        const line = upstream ? violated.line.replace(BOUNDED_ADVICE, '') : violated.line
        return fail('PROPERTY_VIOLATED', gateLine(`model ${violated.id} failed on the changed code: ${line}.${cx} ${advice} until \`verify run ${violated.id}\` passes`, 600), row === undefined ? [] : pinnedFiles(row))
      }
      if (failed.length > 0) return fail('WORKFLOW_AUDIT_FAILED', gateLine(failed.map(line => line.line).join('; '), 600), [...new Set(failed.flatMap(line => rowOf(line.id)?.covered_files ?? []))])
      // A passing model whose red was never proven (NEVER_FAILED: `verify run` above already mutated it
      // and nothing died) is logged with `verify mutate`'s view of it. mutate never raises a row, so it
      // prints NEVER_FAILED and the verify-rows gate stops VERIFY_LEDGER_RED_UNPROVEN; only `verify run` earns red_proven.
      const unproven = (readVerifyLedger(worktree)?.rows ?? []).filter(row => ids.includes(row.property_id) && (row.kind === 'block' || row.kind === 'seam') && row.status === 'pass' && !row.red_proven).map(row => row.property_id)
      if (unproven.length > 0) {
        const mutate = await verifyMutate(worktree, unproven).catch((error: unknown) => ({ ok: false, lines: [`verify mutate could not run: ${messageOf(error)}`], errors: [] as string[] }))
        facts.afterRun?.()
        await facts.onDecision?.(gateLine(`VERIFY_MUTATE ${taskId}: ${[...mutate.errors, ...mutate.lines].join(' | ')}`, 600))
      }
      return pass()
    },
  }
}

/** The engine's noteSeamDeferrals: nothing to record, nothing told. */
export async function noteSeamDeferrals(facts: { onSeamDeferrals?: SeamDeferralSink }, rows: readonly SeamDeferral[], decisions: readonly string[]): Promise<void> {
  if (rows.length === 0 && decisions.length === 0) return
  await facts.onSeamDeferrals?.(rows, decisions)
}
