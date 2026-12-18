// v0.2 E10.4 (#27) · the red-on-base proof gate (design §3.8) on the gate interface. A bugfix's changed
// or added test files are overlaid on a throwaway `_redcheck-<worker_id>` checkout of the base it forked
// from (runRedOnBaseCheck, created and removed through the git activity), where they must fail. The
// worker's worktree is only read. Verdicts and codes are the engine's: no test file is
// BUGFIX_MISSING_REGRESSION_TEST, a pass on base BUGFIX_TEST_PASSED_ON_BASE, a run that proves nothing
// BUGFIX_RED_CHECK_INCONCLUSIVE; a regression_test constraint waiver waives. #261: the engine runs this
// module (swarm-engine.ts proofGates); each Fail's digest is the engine's Stop detail.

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
  /** Files put back at `commit` before the tests are overlaid (#261: the task's tests are added to them). */
  restoreFromBase?: { commit: string; files: readonly string[] }
  /** #261: what the digest calls the base (default `the staging base`). */
  onBase?: string
  /** #261: the earlier tasks whose fix a test-only task proves (their files are in restoreFromBase). */
  fixedTaskIds?: readonly string[]
  signal?: AbortSignal
  onZeroTokenStep?: () => Promise<void> | void
  /** E10.9 (#32): the verify probe's quarantine of flaky base tests: a red only they explain is inconclusive. */
  quarantined?: ReadonlySet<string>
  /** #261: told the test files before the check runs (the engine shows its progress). */
  onRun?: (testFiles: readonly string[]) => Promise<void> | void
  /** Told the raw result (for the ledger and decisions) and its logs under repoRoot, before the verdict is returned. */
  onResult?: (result: RedCheckResult, testFiles: readonly string[], logRel: string) => void
}

/** `path` relative to `root` when it lies under it (the engine's log references). */
const underRoot = (root: string, path: string): string => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path)

/** #261 (was the engine's engineRedCheckFailure): the failure of a red-on-base result that proves nothing (passed on base, inconclusive); undefined for a RED. */
export function redCheckFailure(
  red: RedCheckResult,
  ctx: { verifyCmd: string; onBase: string; tests: readonly string[]; logRel: string; fixedTaskIds?: readonly string[] },
): { code: 'BUGFIX_TEST_PASSED_ON_BASE' | 'BUGFIX_RED_CHECK_INCONCLUSIVE'; detail: string } | undefined {
  const { verifyCmd, onBase, tests, logRel, fixedTaskIds } = ctx
  if (red.verdict === 'PASSED_ON_BASE') {
    const hint = fixedTaskIds === undefined ? '' : `; a task that only updates existing tests for ${fixedTaskIds.join(', ')}'s new behaviour is task_mode refactor`
    return { code: 'BUGFIX_TEST_PASSED_ON_BASE', detail: `\`${verifyCmd}\` exited 0 on ${onBase} with only ${tests.join(', ')} overlaid, so the test does not catch the bug: add the new tests your contract asks for, which must fail without the fix (re-seeding existing tests does not)${hint} (log ${logRel})` }
  }
  if (red.verdict !== 'INCONCLUSIVE') return undefined
  if (fixedTaskIds !== undefined && red.controlExitCode !== undefined && red.controlExitCode !== 0) {
    return { code: 'BUGFIX_RED_CHECK_INCONCLUSIVE', detail: `\`${verifyCmd}\` exited ${red.controlExitCode} on ${onBase} before ${tests.join(', ')} were overlaid, so a red would not be this task's tests': a test-only task's verify_cmd runs only test files that exist before ${fixedTaskIds.join(', ')} (log ${logRel})` }
  }
  if (red.quarantinedRed !== undefined) {
    return { code: 'BUGFIX_RED_CHECK_INCONCLUSIVE', detail: `\`${verifyCmd}\` failed on ${onBase} only on ${red.quarantinedRed.join(', ')}, which the verify probe found flaky on the clean base (quarantined), so the red is not ${tests.join(', ')}'s; narrow verify_cmd to the task's own tests (log ${logRel})` }
  }
  const why = red.timedOut ? `timed out after ${Math.round(red.durationMs)} ms` : `exited ${red.exitCode} (the command could not run)`
  return { code: 'BUGFIX_RED_CHECK_INCONCLUSIVE', detail: `\`${verifyCmd}\` ${why} on ${onBase} with only ${tests.join(', ')} overlaid, so it proves nothing about the fix; make the test fail fast on the bug (log ${logRel})` }
}

export function redOnBaseGate<T extends GateTask = GateTask>(): Gate<T, RedOnBaseFacts> {
  return {
    id: RED_ON_BASE_GATE_ID,
    applies: (_task, facts) => facts.mode === 'bugfix',
    async run({ facts }) {
      if (facts.waived === true) return waive('constraint_waiver')
      const tests = testFilesOf(changedEditTargets(facts.worktree, facts.base, facts.editTargets))
      if (tests.length === 0) return fail('BUGFIX_MISSING_REGRESSION_TEST', 'the bugfix changed or added no test file (*.test.*, *.spec.*, *_test.go, *Test.php, test/, tests/, spec/, __tests__/) among its edit targets')
      await facts.onRun?.(tests)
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
        ...(facts.restoreFromBase === undefined ? {} : { restoreFromBase: { commit: facts.restoreFromBase.commit, files: [...new Set([...facts.restoreFromBase.files, ...tests])].sort() } }),
        ...(facts.signal === undefined ? {} : { signal: facts.signal }),
        ...(facts.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: facts.onZeroTokenStep }),
        ...(facts.quarantined === undefined ? {} : { quarantined: facts.quarantined }),
      })
      if (red.aborted || facts.signal?.aborted === true) throw new CswarmError('ABORTED', 'the run was stopped during the red-on-base check')
      // E10.6 (#29): a retried check keeps both attempts' logs.
      const logRel = (red.attemptLogs ?? [red.logPath]).map(path => underRoot(facts.repoRoot, path)).join(', ')
      facts.onResult?.(red, tests, logRel)
      const refused = redCheckFailure(red, { verifyCmd: facts.verifyCmd, onBase: facts.onBase ?? 'the staging base', tests, logRel, ...(facts.fixedTaskIds === undefined ? {} : { fixedTaskIds: facts.fixedTaskIds }) })
      if (refused !== undefined) return fail(refused.code, refused.detail, tests)
      return pass()
    },
  }
}
