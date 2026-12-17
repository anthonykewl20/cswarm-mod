// v0.2 E10.3 (#26) · the vacuous-verify gate (design §3.8) on the gate interface. A test command that
// exited 0 on the task's final bytes but whose log says no test ran ("No test files found",
// "collected 0 items", ...) is VACUOUS_VERIFY_NO_TESTS, as in the engine. It applies only to the gate's
// own verify run (a reused worker run was already screened in the loop), with verification on, and
// to a command that runs a test runner. A wiring task waives (its vacuous_test waiver).

import type { TaskMode } from '../../shared/schemas'
import { detectVacuousVerify, isTestRunnerCommand, readLogForScan } from '../anti-slack'
import { fail, gateLine, pass, waive } from './gate'
import type { Gate, GateTask } from './gate'

export const VACUOUS_GATE_ID = 'vacuous'

export type VacuousFacts = {
  /** "no verification" in the brief: the check is skipped. */
  verificationDisabled?: boolean
  /** The effective task mode (a wiring label holding logic is already `feature`). */
  mode: TaskMode
  verifyCmd: string
  /** The worker's own passing run on identical bytes was reused: the gate ran no verify of its own. */
  reusedWorkerRun: boolean
  /** The log of the gate's verify run (it exited 0); undefined: there is no log to read. */
  logPath?: string
  /** The log as the stop reason names it (repo-relative), when known. */
  logRel?: string
}

export function vacuousGate<T extends GateTask = GateTask>(): Gate<T, VacuousFacts> {
  return {
    id: VACUOUS_GATE_ID,
    applies: (_task, facts) => facts.verificationDisabled !== true && !facts.reusedWorkerRun && facts.logPath !== undefined && isTestRunnerCommand(facts.verifyCmd),
    run({ facts }) {
      // Not the engine's ledger waiver: proofGates records vacuous_test/wiring_task for every wiring
      // task with a test command (reused run or not, not devops-only, not a fix_worker). This waive
      // only stands for the engine's check skipping a wiring task's own gate run; the verdict (never a
      // fail for wiring) is the engine's either way. A reused or log-less run does not apply.
      if (facts.mode === 'wiring') return waive('wiring_task')
      const verdict = detectVacuousVerify({ cmd: facts.verifyCmd, output: readLogForScan(facts.logPath ?? ''), taskMode: facts.mode })
      if (!verdict.vacuous) return pass()
      return fail('VACUOUS_VERIFY_NO_TESTS', `\`${facts.verifyCmd}\` exited 0 but ran no test ("${gateLine(verdict.marker, 80)}", log ${facts.logRel ?? ''})`)
    },
  }
}
