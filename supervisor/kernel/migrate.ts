// v0.2 E2.6 (#14) · migrations of a stored board (design §3.2, audit F32).
//
// A board read from disk is validated strictly first. When that fails, the numbered steps below run
// in order on a copy, and the result is validated strictly again: a board that still fails is
// INVALID_BOARD as before, so a migration never loosens what a written board must hold. The writer
// is unchanged (board-store's `assertBoardValid` stays closed-world), so a migrated board's next
// write stores it in this version's shape.
//
// Pure: no Node built-ins; it only reshapes values.

import { dropUnknownBoardFields, validateBoardState } from '../../shared/schemas'
import type { BoardState } from '../../shared/schemas'

/** One numbered step: reshapes a stored board toward this version's schema, naming what it changed. */
export type BoardMigrationStep = {
  readonly step: number
  readonly name: string
  run(value: unknown): { value: unknown; changes: string[] }
}

/** A step that changed the board, with what it changed (paths for a dropped field). */
export type AppliedMigration = { step: number; name: string; changes: string[] }

export type BoardMigration = { ok: true; board: BoardState; applied: AppliedMigration[] } | { ok: false; errors: string[] }

/**
 * In step order. Step 1: fields this version does not know (written by a newer Mod or supervisor
 * after a plugin update, or by hand) are dropped, at any depth, instead of failing every read.
 */
export const BOARD_MIGRATIONS: readonly BoardMigrationStep[] = [
  {
    step: 1,
    name: 'drop-unknown-fields',
    run(value) {
      const { value: next, dropped } = dropUnknownBoardFields(value)
      return { value: next, changes: dropped }
    },
  },
]

/**
 * The stored board as this version reads it: valid as stored (no step applied), or valid once the
 * numbered steps ran on a copy (`applied` names each step that changed it); else the errors of the
 * migrated copy. The input is never changed.
 */
export function migrateBoard(value: unknown, steps: readonly BoardMigrationStep[] = BOARD_MIGRATIONS): BoardMigration {
  const stored = validateBoardState(value)
  if (stored.ok) return { ok: true, board: stored.value, applied: [] }
  let current = value
  const applied: AppliedMigration[] = []
  for (const step of [...steps].sort((a, b) => a.step - b.step)) {
    const out = step.run(current)
    current = out.value
    if (out.changes.length > 0) applied.push({ step: step.step, name: step.name, changes: out.changes })
  }
  const migrated = validateBoardState(current)
  if (migrated.ok) return { ok: true, board: migrated.value, applied }
  // The fields a step dropped are named too: a reader sees all a hand edit or newer writer changed.
  return { ok: false, errors: [...migrated.errors, ...droppedFieldsOf(applied).map(path => `${path}: unknown field (dropped by migration)`)] }
}

/** Every path a migration dropped, for a reader to report (`$.a.b`). */
export function droppedFieldsOf(applied: readonly AppliedMigration[]): string[] {
  return applied.filter(item => item.name === 'drop-unknown-fields').flatMap(item => item.changes)
}
