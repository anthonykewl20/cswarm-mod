// v0.2 E2.6 (#14) · migrations of a stored board (design §3.2, audit F32).
//
// A board read from disk is validated strictly first. When that fails, the numbered steps below run
// in order on a copy, and the result is validated strictly again: a board that still fails is
// INVALID_BOARD as before, so a migration never loosens what a written board must hold. The writer
// is unchanged (board-store's `assertBoardValid` stays closed-world), so a migrated board's next
// write stores it in this version's shape.
//
// #205 adds the store's numbered steps: step 2 seeds the board event log from a pre-log board.json
// (board-store.ts does its I/O, crash-safely, under the board lock).
//
// Pure: no Node built-ins; it only reshapes values.

import { dropUnknownBoardFields, validateBoardState } from '../../shared/schemas'
import type { BoardState } from '../../shared/schemas'
import type { AppendInput } from './log'
import { BOARD_WRITE_KIND, boardFileText, boardWriteParts } from './project'
import type { JsonObject } from './project'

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

// ---------------------------------------------------------------------------------------------
// #205 · numbered steps of the store (design §3.2): a pre-log (v0.1) board.json into the board log

/** One numbered step of the store as a whole (the steps above reshape one board value). */
export type StoreMigrationStep = { readonly step: number; readonly name: string }

/**
 * Step 2: a store holding only `board.json` (written before v0.2 had a board event log) gets one,
 * seeded with a single BOARD_WRITE group that sets the board whole, so the legacy projection
 * rebuilds that board. The v1 file's bytes are archived in the log's directory as
 * V1_BOARD_ARCHIVE_FILE (never deleted: archiving or quarantining the store moves it with the log).
 * board-store.ts runs it under the board lock (`migratePreLogStore`).
 */
export const SEED_BOARD_LOG_STEP: StoreMigrationStep = { step: 2, name: 'seed-board-log' }

/** The v1 board's original bytes, kept in the board log's directory once the log is seeded from it. */
export const V1_BOARD_ARCHIVE_FILE = 'v1-board.json'

/** What seeds a fresh board log from a v1 board: the events to append (seq 1 on) and the board text they project to. */
export type BoardLogSeed = { data: string; events: AppendInput[] }

/**
 * The seed of a fresh board log for `board` (already read and migrated by `migrateBoard`): the
 * same BOARD_WRITE group board-store logs for a first write (keys `board:1:<part>`, write 1), so a
 * replay of the seeded log is this board exactly.
 */
export function boardLogSeed(board: BoardState): BoardLogSeed {
  const data = boardFileText(board as unknown as JsonObject)
  const parts = boardWriteParts(null, JSON.parse(data) as JsonObject)
  const write = 1
  const events = parts.map((ops, part) => ({ kind: BOARD_WRITE_KIND, key: `board:${write}:${part}`, data: { write, part, parts: parts.length, ops } }))
  return { data, events }
}
