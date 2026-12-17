// v0.2 E10.3 (#26) · the unverified-final-edit gate (design §3.8) on the gate interface. A worker that
// edited after its last passing run_verify (or never verified an edit) has its final bytes verified
// by the gate itself; a non-zero exit there is UNVERIFIED_FINAL_EDIT, charged to the unverified edit,
// as in the engine. A worker whose last edit was verified is not this gate's concern (the verify gate
// judges its run: VERIFY_FAILED). A Haiku answer never reaches it.

import { isUnverifiedFinalEdit } from '../anti-slack'
import type { EditVerifyLedger } from '../anti-slack'
import { fail, pass } from './gate'
import type { Gate, GateTask } from './gate'

export const FINAL_EDIT_GATE_ID = 'final-edit'

export type FinalEditFacts = {
  /** The worker run's edit/verify sequence numbers (undefined: the transport kept none). */
  editVerify: EditVerifyLedger | undefined
  verifyCmd: string
  /** The exit code of the gate's own verify on the final bytes. */
  exitCode: number
  /** The log as the stop reason names it (repo-relative), when known. */
  logRel?: string
}

export function finalEditGate<T extends GateTask = GateTask>(): Gate<T, FinalEditFacts> {
  return {
    id: FINAL_EDIT_GATE_ID,
    applies: (_task, facts) => isUnverifiedFinalEdit(facts.editVerify),
    run({ facts }) {
      if (facts.exitCode === 0) return pass()
      return fail('UNVERIFIED_FINAL_EDIT', `the worker edited after its last passing run_verify and \`${facts.verifyCmd}\` now exits ${facts.exitCode} (log ${facts.logRel ?? ''})`)
    },
  }
}
