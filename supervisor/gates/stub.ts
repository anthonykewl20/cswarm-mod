// v0.2 E10.3 (#26) · the unfinished-stub gate (design §3.8) on the gate interface. A line a task added
// to its edit targets that still holds an unfinished marker (`TODO:`, `FIXME:`, `XXX:`, a
// not-implemented throw or panic) is UNFINISHED_STUB_MARKER, as in the engine; a test's description
// line is data, never a marker. It runs with verification on or off. A mission anchor that permits
// placeholders waives. The worktree is only read.

import { addedLinesOfTargets, anchorPermitsPlaceholders, scanStubMarkers } from '../anti-slack'
import type { StubHit } from '../anti-slack'
import { fail, gateLine, pass, waive } from './gate'
import type { Gate, GateTask } from './gate'

export const STUB_GATE_ID = 'stub'

export type StubFacts = {
  /** The mission's outcome anchor and constraints (the engine's anchorTexts). */
  anchorTexts: readonly string[]
  /** The worker's worktree: read, never written. */
  worktree: string
  /** The staging HEAD the worker forked from. */
  base: string
  editTargets: readonly string[]
  /** Told the hits (for the lesson the engine learns) before the verdict is returned. */
  onHits?: (hits: readonly StubHit[]) => void
}

export function stubGate<T extends GateTask = GateTask>(): Gate<T, StubFacts> {
  return {
    id: STUB_GATE_ID,
    applies: (_task, facts) => facts.editTargets.length > 0,
    run({ facts }) {
      if (anchorPermitsPlaceholders(facts.anchorTexts)) return waive('the mission anchor permits placeholders')
      const stubs = scanStubMarkers(addedLinesOfTargets(facts.worktree, facts.base, facts.editTargets))
      if (stubs.length === 0) return pass()
      facts.onHits?.(stubs)
      const where = stubs.slice(0, 3).map(hit => `${hit.file}:${hit.line} ${hit.marker}`).join(', ')
      const files = [...new Set(stubs.map(hit => hit.file))]
      return fail('UNFINISHED_STUB_MARKER', `added lines still hold ${stubs.length} unfinished marker(s): ${gateLine(where, 300)}`, files)
    },
  }
}
