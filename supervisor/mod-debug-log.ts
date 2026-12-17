// #103 (audit F36): the Mod's bounded debug log, `.swarm/mod-debug.json`. The Mod has no fs, so it
// appends here through `supervisor-cli mod-log --repo <path> --entries-json <batch>`; `doctor` reads
// it. The file keeps every counter since it was created and only the newest MOD_DEBUG_LOG_MAX_LINES
// lines, so it never grows past about MOD_DEBUG_LOG_MAX_LINES x (MOD_DEBUG_TEXT_MAX + 80) bytes.
// Each write replaces the file atomically. The Mod sends one batch at a time; two sessions on one
// repo writing at the same instant can lose one batch's counts (a debug aid, not a ledger).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { MOD_DEBUG_BATCH_LINES_MAX, MOD_DEBUG_KINDS, flatDebugText, isModDebugKind, zeroModDebugCounters } from '../shared/mod-debug'
import type { ModDebugBatch, ModDebugCounters, ModDebugKind } from '../shared/mod-debug'
import { CswarmError, ensureSwarmRoot, writeFileAtomic } from './support'

export const MOD_DEBUG_FILE = 'mod-debug.json'
/** The most lines `.swarm/mod-debug.json` keeps; older lines go first. Counters are never trimmed. */
export const MOD_DEBUG_LOG_MAX_LINES = 200

export type ModDebugLine = { at: string; kind: ModDebugKind; text: string }
export type ModDebugLog = { counters: ModDebugCounters; lines: ModDebugLine[] }

export function modDebugLogPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', MOD_DEBUG_FILE)
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** A `mod-log` batch as the Mod sends it, checked; anything else is a USAGE error. */
export function parseModDebugBatch(value: unknown): ModDebugBatch {
  if (!isRecord(value) || !isRecord(value.counts) || !Array.isArray(value.lines)) throw new CswarmError('USAGE', '--entries-json must be {"counts": {...}, "lines": [...]}')
  const counts: Partial<ModDebugCounters> = {}
  for (const [kind, count] of Object.entries(value.counts)) {
    if (!isModDebugKind(kind) || !isCount(count)) throw new CswarmError('USAGE', `--entries-json counts: ${JSON.stringify(kind)} is not a debug kind with a count (${MOD_DEBUG_KINDS.join(', ')})`)
    counts[kind] = count
  }
  if (value.lines.length > MOD_DEBUG_BATCH_LINES_MAX) throw new CswarmError('USAGE', `--entries-json carries at most ${MOD_DEBUG_BATCH_LINES_MAX} lines`)
  const lines = value.lines.map(line => {
    if (!isRecord(line) || !isModDebugKind(line.kind) || typeof line.text !== 'string') throw new CswarmError('USAGE', '--entries-json lines are {"kind", "text"}')
    return { kind: line.kind, text: line.text }
  })
  return { counts, lines }
}

/** The log on disk, or null when there is none. A file that does not read as a log is an error. */
export function readModDebugLog(repoRoot: string): ModDebugLog | null {
  const path = modDebugLogPath(repoRoot)
  if (!existsSync(path)) return null
  const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
  if (!isRecord(value) || !isRecord(value.counters) || !Array.isArray(value.lines)) throw new CswarmError('IO_ERROR', `${MOD_DEBUG_FILE} is not a Mod debug log`)
  const counters = zeroModDebugCounters()
  for (const kind of MOD_DEBUG_KINDS) {
    const count = value.counters[kind]
    if (isCount(count)) counters[kind] = count
  }
  const lines = value.lines.filter((line): line is ModDebugLine => isRecord(line) && typeof line.at === 'string' && isModDebugKind(line.kind) && typeof line.text === 'string')
  return { counters, lines }
}

/**
 * Adds one batch: its counts to the counters, its lines (flattened, cut) to the tail, then keeps the
 * newest MOD_DEBUG_LOG_MAX_LINES lines. An unreadable log is started afresh rather than refusing the
 * batch. Returns the log as written.
 */
export function appendModDebugLog(repoRoot: string, batch: ModDebugBatch, now: Date = new Date()): ModDebugLog {
  let log: ModDebugLog
  try {
    log = readModDebugLog(repoRoot) ?? { counters: zeroModDebugCounters(), lines: [] }
  } catch {
    log = { counters: zeroModDebugCounters(), lines: [] }
  }
  for (const kind of MOD_DEBUG_KINDS) log.counters[kind] += batch.counts[kind] ?? 0
  const at = now.toISOString()
  log.lines = [...log.lines, ...batch.lines.map(line => ({ at, kind: line.kind, text: flatDebugText(line.text) }))].slice(-MOD_DEBUG_LOG_MAX_LINES)
  writeFileAtomic(join(ensureSwarmRoot(repoRoot), MOD_DEBUG_FILE), `${canonicalJson(log)}\n`)
  return log
}
