// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// FIX-LIVE-3c: one decision for the engine's base-test replay and the Plan Preview's warning row.
import type { OutcomeAnchor } from './schemas'

/**
 * The texts the engine's gates read: the anchor's final_outcome_summary, must_be_true assertions,
 * must_not_break invariants, and the mission's constraints (mission.goal is not one of them).
 */
export function missionAnchorTexts(anchor: Pick<OutcomeAnchor, 'final_outcome_summary' | 'must_be_true' | 'must_not_break'>, constraints: readonly string[]): string[] {
  return [anchor.final_outcome_summary, ...anchor.must_be_true.map(item => item.assertion), ...anchor.must_not_break.map(item => item.invariant), ...constraints]
}

/**
 * Does the mission explicitly allow edits that break pre-existing tests? Only the literal
 * `allow_breaking_test_edits`, or an OC statement / constraint that announces an intentional
 * breaking change or deprecation, in a clause with no negation ("no breaking change" never counts).
 */
export function breakingTestEditsAllowed(texts: readonly string[]): boolean {
  for (const text of texts) {
    if (/\ballow_breaking_test_edits\b/.test(text)) return true
    for (const clause of text.split(/[.;!?\n]/)) {
      if (!/\b(?:breaking[- ]change|deprecat\w*)\b/i.test(clause)) continue
      if (/\b(?:no|not|never|without|avoid\w*|nothing)\b|n't\b/i.test(clause)) continue
      return true
    }
  }
  return false
}
