// v0.2 E10.7b (#147, design §3.8, D4, ADR-0005): advisory precision telemetry ($0, no model call).
//
// Every advisory that plan_waves, measure or preflight emits is recorded in
// `<repo>/.swarm/telemetry/advisories.jsonl` (0600) as `{mission_id, run_seq, task_id?, rule_id, at}`.
// `run_seq` is the run the advisory belongs to: the mission's highest validated run_seq in
// outcomes.jsonl plus one (the run in progress, or the next one for a staged plan), the base
// swarm-engine's missionRunBase gives the run.
//
// Which advisories a run is judged on: those of the most recent run_seq <= that run which recorded
// any for the mission. A resumed run (run N+1 with no re-plan) is judged on run N's advisories; a
// re-plan records again and supersedes the earlier set. A resumed run counts as a run of its own.
//
// Correlation, read back by `supervisor-cli stats` against outcomes.jsonl, per finished run:
// - void: the run ended other than DONE, FAILED or BLOCKED (ABORTED, NEEDS_USER), or the task's last
//   attempt in it was aborted (ABORTED, user_aborted_after_dispatch), or the task never ran in it;
// - hit: the task the advisory names (the mission, for a plan-wide or preflight advisory) ends
//   FAILED or BLOCKED in the run (a task's last attempt ending other than DONE);
// - miss: it ends DONE;
// - pending: no finished run is judged on the advisory yet.
// Precision per rule = hits / (hits + misses), reported with that sample size. One advisory counts
// once per (mission, run, task, rule), however often the planner re-measured or re-planned.
//
// Like outcomes.jsonl, advisories.jsonl is neither capped nor rotated. A measure-time advisory stays
// recorded even if a later re-measure of the task no longer fires it.
//
// Recording is telemetry: a write that fails never fails the plan, the measure or the preflight.
import { chmodSync, closeSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import type { MissionOutcome, TelemetryOutcome } from '../shared/schemas'
import { ADVISORY_RULE_ID } from './gates/rules'
import { errnoOf, messageOf, CswarmError } from './support'
import { ensureTelemetryDir, outcomesPath, readTelemetryOutcomes, telemetryDir } from './telemetry'
import type { TelemetryReadResult } from './telemetry'

export const ADVISORIES_FILE = 'advisories.jsonl'

export function advisoriesPath(repoRoot: string): string {
  return join(telemetryDir(repoRoot), ADVISORIES_FILE)
}

export type AdvisoryRecord = { mission_id: string; run_seq: number; task_id?: string; rule_id: string; at: string }
/** What a gate emitted: the rule's id (its code) and the task it names, if any. */
export type EmittedAdvisory = { rule_id: string; task_id?: string }

function isRecord(value: unknown): value is AdvisoryRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    typeof row.mission_id === 'string' &&
    row.mission_id !== '' &&
    typeof row.run_seq === 'number' &&
    Number.isSafeInteger(row.run_seq) &&
    row.run_seq >= 1 &&
    (row.task_id === undefined || (typeof row.task_id === 'string' && row.task_id !== '')) &&
    typeof row.rule_id === 'string' &&
    ADVISORY_RULE_ID.test(row.rule_id) &&
    typeof row.at === 'string'
  )
}

/** The mission id of `.swarm/board.json` (a draft or a full board), or undefined. */
export function boardMissionId(repoRoot: string): string | undefined {
  try {
    const board = JSON.parse(readFileSync(join(repoRoot, '.swarm', 'board.json'), 'utf8')) as { mission?: { mission_id?: unknown } }
    const id = board?.mission?.mission_id
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}

/** The mission's highest validated run_seq among these mission rows; 0 when it has none. */
function lastRunSeq(runs: readonly MissionOutcome[], missionId: string): number {
  let last = 0
  for (const run of runs) if (run.mission_id === missionId && run.run_seq > last) last = run.run_seq
  return last
}

/** The run an advisory recorded now belongs to: the mission's highest validated run_seq in outcomes.jsonl, plus one. */
export function currentRunSeq(repoRoot: string, missionId: string): number {
  try {
    return lastRunSeq(readTelemetryOutcomes(outcomesPath(repoRoot)).mission_runs, missionId) + 1
  } catch {
    return 1
  }
}

/**
 * Appends one row per distinct advisory (one write, 0600). Returns the rows written; [] when there
 * is nothing to record, no mission id, or the write failed (telemetry never fails its caller).
 */
export function recordAdvisories(repoRoot: string, missionId: string | undefined, emitted: readonly EmittedAdvisory[], now: () => Date = () => new Date()): AdvisoryRecord[] {
  if (missionId === undefined || missionId === '' || emitted.length === 0) return []
  try {
    const runSeq = currentRunSeq(repoRoot, missionId)
    const at = now().toISOString()
    const seen = new Set<string>()
    const rows: AdvisoryRecord[] = []
    for (const item of emitted) {
      const key = `${item.task_id ?? ''}\u0000${item.rule_id}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ mission_id: missionId, run_seq: runSeq, ...(item.task_id === undefined ? {} : { task_id: item.task_id }), rule_id: item.rule_id, at })
    }
    const valid = rows.filter(isRecord)
    if (valid.length === 0) return []
    ensureTelemetryDir(repoRoot)
    const path = advisoriesPath(repoRoot)
    const fd = openSync(path, 'a', 0o600)
    try {
      writeSync(fd, valid.map(row => `${canonicalJson(row)}\n`).join(''))
    } finally {
      closeSync(fd)
    }
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
    return valid
  } catch {
    return []
  }
}

export type AdvisoryReadResult = { rows: AdvisoryRecord[]; malformed_lines: number; missing: boolean }

/** Every valid row of advisories.jsonl, file order; a corrupt or invalid line is counted, never fatal. */
export function readAdvisories(path: string): AdvisoryReadResult {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return { rows: [], malformed_lines: 0, missing: true }
    throw new CswarmError('IO_ERROR', `cannot read ${path}: ${messageOf(error)}`)
  }
  const rows: AdvisoryRecord[] = []
  let malformed = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) rows.push(parsed)
      else malformed++
    } catch {
      malformed++
    }
  }
  return { rows, malformed_lines: malformed, missing: false }
}

export type AdvisoryOutcome = 'hit' | 'miss' | 'pending' | 'void'

/** True when a finished run can judge advisories: it ended DONE, FAILED or BLOCKED. */
function judgesAdvisories(status: MissionOutcome['terminal_status']): boolean {
  switch (status) {
    case 'DONE':
    case 'FAILED':
    case 'BLOCKED':
      return true
    default:
      return false
  }
}

/** A task's last attempt in a judging run: DONE a miss, an aborted attempt void, every other end (failed, capped, stuck on context) a hit. */
function taskOutcomeOf(row: TelemetryOutcome): AdvisoryOutcome {
  if (row.user_aborted_after_dispatch) return 'void'
  switch (row.actual.status) {
    case 'DONE':
      return 'miss'
    case 'ABORTED':
      return 'void'
    default:
      return 'hit'
  }
}

/**
 * The engine's run_seq of every attempt row: the mission's highest validated run_seq among the
 * mission rows written before it, plus one (missionRunBase at that run's start).
 */
function attemptRunSeqs(outcomes: Pick<TelemetryReadResult, 'mission_runs' | 'attempt_runs'>): { seq: number; row: TelemetryOutcome }[] {
  // prefix[m][k] = the highest run_seq among mission m's first k mission rows (file order).
  const prefix = new Map<string, number[]>()
  for (const run of outcomes.mission_runs) {
    const list = prefix.get(run.mission_id) ?? [0]
    list.push(Math.max(list[list.length - 1] as number, run.run_seq))
    prefix.set(run.mission_id, list)
  }
  return outcomes.attempt_runs.map(({ run, row }) => {
    const list = prefix.get(row.mission_id) ?? [0]
    return { seq: (list[Math.min(run, list.length - 1)] as number) + 1, row }
  })
}

export type RulePrecision = {
  rule_id: string
  hits: number
  misses: number
  pending: number
  void: number
  /** hits + misses: the advisories whose outcome is known. */
  sample: number
  /** hits / sample; null while the sample is 0. */
  precision: number | null
}

export type AdvisoryStats = { rules: RulePrecision[]; advisories: number; malformed_lines: number }

/** The advisories a run is judged on: those of the mission's most recent recorded run_seq <= runSeq. */
function governingSeq(recorded: readonly number[], runSeq: number): number | undefined {
  let best: number | undefined
  for (const seq of recorded) if (seq <= runSeq && (best === undefined || seq > best)) best = seq
  return best
}

/** Each distinct advisory's outcome in every finished run judged on it, then per-rule precision (rules sorted by id). */
export function advisoryPrecision(advisories: readonly AdvisoryRecord[], outcomes: Pick<TelemetryReadResult, 'mission_runs' | 'attempt_runs'>): AdvisoryStats {
  // The last mission row of each (mission, run_seq).
  const runs = new Map<string, MissionOutcome>()
  for (const run of outcomes.mission_runs) runs.set(`${run.mission_id}\u0000${run.run_seq}`, run)
  // Later rows of a task in a run replace earlier ones (its last attempt is its end).
  const lastAttempt = new Map<string, TelemetryOutcome>()
  for (const { seq, row } of attemptRunSeqs(outcomes)) lastAttempt.set(`${row.mission_id}\u0000${seq}\u0000${row.task_id}`, row)

  // Distinct advisories, grouped by mission and recorded run.
  const unique = new Map<string, AdvisoryRecord>()
  for (const row of advisories) unique.set(`${row.mission_id}\u0000${row.run_seq}\u0000${row.task_id ?? ''}\u0000${row.rule_id}`, row)
  const sets = new Map<string, AdvisoryRecord[]>()
  const recorded = new Map<string, number[]>()
  for (const row of unique.values()) {
    const key = `${row.mission_id}\u0000${row.run_seq}`
    const list = sets.get(key)
    if (list === undefined) {
      sets.set(key, [row])
      recorded.set(row.mission_id, [...(recorded.get(row.mission_id) ?? []), row.run_seq])
    } else list.push(row)
  }

  const byRule = new Map<string, RulePrecision>()
  const count = (rule: string, outcome: AdvisoryOutcome) => {
    const entry = byRule.get(rule) ?? { rule_id: rule, hits: 0, misses: 0, pending: 0, void: 0, sample: 0, precision: null }
    if (outcome === 'hit') entry.hits++
    else if (outcome === 'miss') entry.misses++
    else if (outcome === 'pending') entry.pending++
    else entry.void++
    byRule.set(rule, entry)
  }
  const judged = new Set<string>()
  for (const run of runs.values()) {
    const seq = governingSeq(recorded.get(run.mission_id) ?? [], run.run_seq)
    if (seq === undefined) continue
    judged.add(`${run.mission_id}\u0000${seq}`)
    for (const row of sets.get(`${run.mission_id}\u0000${seq}`) ?? []) {
      let outcome: AdvisoryOutcome
      if (!judgesAdvisories(run.terminal_status)) outcome = 'void'
      else if (row.task_id === undefined) outcome = run.terminal_status === 'DONE' ? 'miss' : 'hit'
      else {
        const attempt = lastAttempt.get(`${run.mission_id}\u0000${run.run_seq}\u0000${row.task_id}`)
        outcome = attempt === undefined ? 'void' : taskOutcomeOf(attempt)
      }
      count(row.rule_id, outcome)
    }
  }
  for (const [key, rows] of sets) if (!judged.has(key)) for (const row of rows) count(row.rule_id, 'pending')

  const rules = [...byRule.values()]
    .map(entry => {
      const sample = entry.hits + entry.misses
      return { ...entry, sample, precision: sample === 0 ? null : entry.hits / sample }
    })
    .sort((a, b) => (a.rule_id < b.rule_id ? -1 : a.rule_id > b.rule_id ? 1 : 0))
  return { rules, advisories: unique.size, malformed_lines: 0 }
}

/** The repo's advisory precision: advisories.jsonl against outcomes.jsonl. */
export function advisoryStats(repoRoot: string): AdvisoryStats {
  const read = readAdvisories(advisoriesPath(repoRoot))
  const stats = advisoryPrecision(read.rows, readTelemetryOutcomes(outcomesPath(repoRoot)))
  return { ...stats, malformed_lines: read.malformed_lines }
}

/** One line per rule: `RULE precision 66.7% (2/3) pending 1 void 0`; `n/a (0/0)` while nothing is known. */
export function formatAdvisoryStats(stats: AdvisoryStats): string[] {
  if (stats.rules.length === 0) return ['advisory precision: no advisories recorded']
  const lines = stats.rules.map(rule => {
    const precision = rule.precision === null ? 'n/a' : `${(rule.precision * 100).toFixed(1)}%`
    return `${rule.rule_id} precision ${precision} (${rule.hits}/${rule.sample}) pending ${rule.pending} void ${rule.void}`
  })
  return [`advisory precision over ${stats.advisories} advisories (hits / (hits + misses))`, ...lines, ...(stats.malformed_lines > 0 ? [`${stats.malformed_lines} malformed line(s) skipped`] : [])]
}

/**
 * The advisories run `runSeq` (default: the mission's current run) is judged on, for these tasks,
 * one per (task, rule), for the reviewer prompt: a resumed run gets its last plan's advisories.
 */
export function taskAdvisories(repoRoot: string, missionId: string, taskIds: readonly string[], runSeq?: number): { task_id: string; rule_id: string }[] {
  let rows: AdvisoryRecord[]
  try {
    rows = readAdvisories(advisoriesPath(repoRoot)).rows.filter(row => row.mission_id === missionId)
  } catch {
    return []
  }
  const seq = governingSeq(
    rows.map(row => row.run_seq),
    runSeq ?? currentRunSeq(repoRoot, missionId),
  )
  if (seq === undefined) return []
  const ids = new Set(taskIds)
  const seen = new Set<string>()
  const out: { task_id: string; rule_id: string }[] = []
  for (const row of rows) {
    if (row.run_seq !== seq || row.task_id === undefined || !ids.has(row.task_id)) continue
    const key = `${row.task_id}\u0000${row.rule_id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ task_id: row.task_id, rule_id: row.rule_id })
  }
  return out
}
