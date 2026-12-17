// v0.2 E10.4 (#27) · the red-on-base proof gate (design §3.8) on the gate interface. A bugfix's changed
// or added test files are overlaid on a throwaway `_redcheck-<worker_id>` checkout of the base it forked
// from (runRedOnBaseCheck, created and removed through the git activity), where they must fail. The
// worker's worktree is only read. Verdicts and codes are the engine's: no test file is
// BUGFIX_MISSING_REGRESSION_TEST, a pass on base BUGFIX_TEST_PASSED_ON_BASE, a run that proves nothing
// BUGFIX_RED_CHECK_INCONCLUSIVE; a regression_test constraint waiver waives.

import type { TaskMode } from '../../shared/schemas'
import { changedEditTargets, runRedOnBaseCheck, testFilesOf } from '../mutation-gate'
import type { RedCheckResult } from '../mutation-gate'
import { CswarmError } from '../support'
import { fail, pass, waive } from './gate'
import type { Gate, GateTask } from './gate'

export const RED_ON_BASE_GATE_ID = 'red-on-base'

export type RedOnBaseFacts = {
  /** The effective task mode: the gate applies to bugfix tasks only. */
  mode: TaskMode
  /** The mission's constraints waive the regression test. */
  waived?: boolean
  repoRoot: string
  workerId: string
  /** The staging HEAD the worker forked from. */
  base: string
  /** The worker's worktree: read, never written. */
  worktree: string
  editTargets: readonly string[]
  verifyCmd: string
  logPath: string
  verifyTimeoutMs?: number
  timeoutMs?: number
  restoreFromBase?: { commit: string; files: readonly string[] }
  signal?: AbortSignal
  onZeroTokenStep?: () => Promise<void> | void
  /** E10.9 (#32): the verify probe's quarantine of flaky base tests: a red only they explain is inconclusive. */
  quarantined?: ReadonlySet<string>
  /** Told the raw result (for the ledger and decisions) before the verdict is returned. */
  onResult?: (result: RedCheckResult, testFiles: readonly string[]) => void
}

export function redOnBaseGate<T extends GateTask = GateTask>(): Gate<T, RedOnBaseFacts> {
  return {
    id: RED_ON_BASE_GATE_ID,
    applies: (_task, facts) => facts.mode === 'bugfix',
    async run({ facts }) {
      if (facts.waived === true) return waive('constraint_waiver')
      const tests = testFilesOf(changedEditTargets(facts.worktree, facts.base, facts.editTargets))
      if (tests.length === 0) return fail('BUGFIX_MISSING_REGRESSION_TEST', 'the bugfix changed or added no test file among its edit targets')
      const red = await runRedOnBaseCheck({
        repoRoot: facts.repoRoot,
        workerId: facts.workerId,
        base: facts.base,
        worktree: facts.worktree,
        testFiles: tests,
        verifyCmd: facts.verifyCmd,
        logPath: facts.logPath,
        ...(facts.verifyTimeoutMs === undefined ? {} : { verifyTimeoutMs: facts.verifyTimeoutMs }),
        ...(facts.timeoutMs === undefined ? {} : { timeoutMs: facts.timeoutMs }),
        ...(facts.restoreFromBase === undefined ? {} : { restoreFromBase: facts.restoreFromBase }),
        ...(facts.signal === undefined ? {} : { signal: facts.signal }),
        ...(facts.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: facts.onZeroTokenStep }),
        ...(facts.quarantined === undefined ? {} : { quarantined: facts.quarantined }),
      })
      if (red.aborted || facts.signal?.aborted === true) throw new CswarmError('ABORTED', 'the run was stopped during the red-on-base check')
      facts.onResult?.(red, tests)
      if (red.verdict === 'PASSED_ON_BASE') return fail('BUGFIX_TEST_PASSED_ON_BASE', `\`${facts.verifyCmd}\` exited 0 on the base with only ${tests.join(', ')} overlaid (log ${red.logPath})`, tests)
      if (red.verdict === 'INCONCLUSIVE') {
        const why = red.quarantinedRed !== undefined
          ? `failed only on ${red.quarantinedRed.join(', ')} (quarantined: flaky on the clean base)`
          : red.controlExitCode !== undefined && red.controlExitCode !== 0 ? `the control exited ${red.controlExitCode}` : red.timedOut ? `timed out after ${Math.round(red.durationMs)} ms` : `exited ${red.exitCode}`
        return fail('BUGFIX_RED_CHECK_INCONCLUSIVE', `\`${facts.verifyCmd}\` ${why} on the base with ${tests.join(', ')} overlaid (log ${red.logPath})`, tests)
      }
      return pass()
    },
  }
}
