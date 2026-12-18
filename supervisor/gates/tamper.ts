// v0.2 E10.3 (#26) · the test-tamper gate (design §3.8) on the gate interface. A focus or skip marker
// (`.only(`, `.skip(`, `xit(`, `{ skip: true }`, ...) that a task added to one of its test-file edit
// targets hides tests: TEST_TAMPER_FOCUS_OR_SKIP, as in the engine. Comments and strings never count.
// It applies only when verification is on and the task owns a test file. The worktree is only read.

import { addedLinesOfTargets, isTestFilePath, readUnder } from '../anti-slack'
import { formatHits, scanTestTamper } from '../verification-hardening'
import type { LineHit } from '../verification-hardening'
import { fail, gateLine, pass } from './gate'
import type { Gate, GateTask } from './gate'

export const TAMPER_GATE_ID = 'tamper'

export type TamperFacts = {
  /** "no verification" in the brief: every proof gate, this one included, is skipped. */
  verificationDisabled?: boolean
  /** The worker's worktree: read, never written. */
  worktree: string
  /** The staging HEAD the worker forked from. */
  base: string
  editTargets: readonly string[]
  /** Told the hits (the engine's wave check names every one) before the verdict is returned. */
  onHits?: (hits: readonly LineHit[]) => void
}

const testTargetsOf = (facts: TamperFacts): string[] => facts.editTargets.filter(target => isTestFilePath(target))

export function tamperGate<T extends GateTask = GateTask>(): Gate<T, TamperFacts> {
  return {
    id: TAMPER_GATE_ID,
    applies: (_task, facts) => facts.verificationDisabled !== true && testTargetsOf(facts).length > 0,
    run({ facts }) {
      const hits = scanTestTamper(addedLinesOfTargets(facts.worktree, facts.base, testTargetsOf(facts)), readUnder(facts.worktree))
      if (hits.length === 0) return pass()
      facts.onHits?.(hits)
      const files = [...new Set(hits.map(hit => hit.file))]
      return fail('TEST_TAMPER_FOCUS_OR_SKIP', `added ${hits.length} focus/skip marker(s) that hide tests: ${gateLine(formatHits(hits), 300)}`, files)
    },
  }
}
