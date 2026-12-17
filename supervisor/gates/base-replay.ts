// v0.2 E10.4 (#27) · the base-replay proof gate (design §3.8) on the gate interface. When a task changes
// production code and pre-existing tests together, the base versions of those tests must still pass
// against the new code: they run in a throwaway `_redcheck-<id>` checkout (runBaseRegressionReplay,
// created and removed through the git activity) with the task's changes overlaid. The worker's
// worktree is only read. A replay that fails or cannot complete is BASE_REGRESSION_BROKEN, as in the
// engine; a mission that allows breaking test edits waives.

import { changedEditTargets } from '../mutation-gate'
import { CswarmError } from '../support'
import { replaySplit, runBaseRegressionReplay } from '../verification-hardening'
import type { BaseReplayResult } from '../verification-hardening'
import { fail, pass, waive } from './gate'
import type { Gate, GateTask } from './gate'

export const BASE_REPLAY_GATE_ID = 'base-replay'

export type BaseReplayFacts = {
  repoRoot: string
  /** Names the throwaway checkout `_redcheck-<id>` (a worker-id-shaped string, e.g. `<worker>-br`). */
  checkoutId: string
  /** The staging HEAD the worker forked from: the checkout's commit and the tests' base. */
  base: string
  /** The worker's worktree: read, never written. */
  worktree: string
  editTargets: readonly string[]
  verifyCmd: string
  logPath: string
  timeoutMs: number
  /** The mission allows breaking test edits (allow_breaking_test_edits or a named deprecation). */
  breakingTestEditsAllowed?: boolean
  signal?: AbortSignal
  onZeroTokenStep?: () => Promise<void> | void
  /** Told the raw result (for decisions) before the verdict is returned. */
  onResult?: (result: BaseReplayResult) => void
}

const split = (facts: BaseReplayFacts): { sources: string[]; legacyTests: string[]; changed: string[] } => {
  const changed = changedEditTargets(facts.worktree, facts.base, facts.editTargets)
  return { ...replaySplit(changed), changed: changed.map(item => item.path) }
}

export function baseReplayGate<T extends GateTask = GateTask>(): Gate<T, BaseReplayFacts> {
  return {
    id: BASE_REPLAY_GATE_ID,
    applies: (_task, facts) => {
      const { sources, legacyTests } = split(facts)
      return sources.length > 0 && legacyTests.length > 0
    },
    async run({ facts }) {
      const { sources, legacyTests, changed } = split(facts)
      if (facts.breakingTestEditsAllowed === true) return waive(`the mission allows breaking test edits (${legacyTests.join(', ')})`)
      const replay = await runBaseRegressionReplay({
        repoRoot: facts.repoRoot,
        id: facts.checkoutId.slice(0, 60),
        commit: facts.base,
        testBase: facts.base,
        worktree: facts.worktree,
        overlay: changed,
        legacyTests,
        verifyCmd: facts.verifyCmd,
        logPath: facts.logPath,
        timeoutMs: facts.timeoutMs,
        ...(facts.signal === undefined ? {} : { signal: facts.signal }),
        ...(facts.onZeroTokenStep === undefined ? {} : { onZeroTokenStep: facts.onZeroTokenStep }),
      })
      if (replay.aborted || facts.signal?.aborted === true) throw new CswarmError('ABORTED', 'the run was stopped during the base replay')
      facts.onResult?.(replay)
      if (replay.verdict === 'PASS') return pass()
      const broken = replay.failing.length > 0 ? `failing: ${replay.failing.join('; ')}` : replay.verdict === 'INCONCLUSIVE' ? 'the replay could not complete' : `exit ${replay.exitCode}`
      return fail('BASE_REGRESSION_BROKEN', `the base version of ${legacyTests.join(', ')} fails against the new ${sources.join(', ')} (${broken}, log ${replay.logPath})`, legacyTests)
    },
  }
}
