// The transcript-to-linter ratchet (v0.1.16, $0, no model, no network): reads
// `.swarm/telemetry/outcomes.jsonl` and `.swarm/lessons.jsonl` and turns recurring faults into
// proposed `verify/agent-lint.json` rules. Proposals only: it never writes a file, so tracked lint
// config changes only when a person pastes the snippet.
//
// Lessons are read leniently (any JSON object with a string `rule`): the proposals are shown to the
// person, never injected into a prompt. Each proposal is checked before it is offered: the id is
// lowercase `[a-z0-9-]`, every regex compiles, literals are regex-escaped, and a literal rule
// matches the paraphrase but never the spec literal itself.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { TelemetryOutcome } from '../shared/schemas'
import { errnoOf } from './support'
import { outcomesPath, readTelemetryOutcomes, summarizeFpy } from './telemetry'

/** One rule in the `verify/agent-lint.json` shape. */
export type LintRuleProposal = {
  id: string
  forbid_regex?: string
  require_regex_when?: { when: string; require: string }
  max_file_lines?: number
  paths?: string[]
  message: string
}

export type MineLintsResult = { proposals: LintRuleProposal[]; lines: string[] }

export const AGENT_LINT_CONFIG = 'verify/agent-lint.json'
export const MINE_LINTS_MAX_COLUMNS = 80
/** A paraphrased literal is a concrete, checkable fault: one sighting is enough. */
const LITERAL_MIN_SUPPORT = 1
/** Pattern faults (tautologies, stubs, forbidden calls) must recur. */
const PATTERN_MIN_SUPPORT = 2
const RULE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/
const MAX_LITERAL = 80

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const oneLine = (text: string): string => text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
const clip = (text: string, max = MINE_LINTS_MAX_COLUMNS): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

function slug(text: string, max = 40): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '')
}

function compiles(source: string): boolean {
  try {
    new RegExp(source)
    return true
  } catch {
    return false
  }
}

type Lesson = { rule: string; trigger: string; occurrences: number; extensions: string[]; missionId: string }

/** Every JSON line of `.swarm/lessons.jsonl` with a string `rule` (or `text`); the rest is counted as skipped. */
function readLessonTexts(repoRoot: string): { lessons: Lesson[]; skipped: number } {
  let text = ''
  try {
    text = readFileSync(join(repoRoot, '.swarm', 'lessons.jsonl'), 'utf8')
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') return { lessons: [], skipped: 1 }
  }
  const lessons: Lesson[] = []
  let skipped = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      skipped++
      continue
    }
    const record = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
    const rule = typeof record?.rule === 'string' ? record.rule : typeof record?.text === 'string' ? record.text : undefined
    if (record === undefined || rule === undefined || rule.trim() === '') {
      skipped++
      continue
    }
    const occurrences = Number.isSafeInteger(record.occurrences) && (record.occurrences as number) >= 1 ? (record.occurrences as number) : 1
    const extensions = Array.isArray(record.file_extensions) ? record.file_extensions.filter((ext): ext is string => typeof ext === 'string') : []
    const missionId = typeof record.last_mission_id === 'string' ? record.last_mission_id : ''
    lessons.push({ rule: oneLine(rule).slice(0, 400), trigger: typeof record.trigger_code === 'string' ? record.trigger_code : '', occurrences, extensions, missionId })
  }
  return { lessons, skipped }
}

// ---------------------------------------------------------------------------------------------
// Fault detectors: lesson text -> candidate rules

const Q = `['"\`‘’“”]([^'"\`‘’“”\\n]{1,${MAX_LITERAL}})['"\`‘’“”]`
/** [pattern, index of the paraphrase, index of the spec literal]. */
const PARAPHRASE: readonly [RegExp, 1 | 2, 1 | 2][] = [
  [new RegExp(`found\\s+${Q}\\s*[;,.:]?\\s*(?:but\\s+|while\\s+)?the\\s+spec(?:\\s+literal)?\\s+(?:says|is|reads|names)\\s+${Q}`, 'i'), 1, 2],
  [new RegExp(`${Q}\\s+(?:(?:was|were|is)\\s+)?(?:used|written|emitted|sent|returned|named)?\\s*instead\\s+of\\s+(?:the\\s+spec(?:'s)?\\s+(?:literal\\s+)?)?${Q}`, 'i'), 1, 2],
  [new RegExp(`expected\\s+${Q}\\s*[,;]?\\s*(?:but\\s+)?(?:got|found|saw)\\s+${Q}`, 'i'), 2, 1],
  [new RegExp(`paraphras\\w*\\s+${Q}\\s+(?:as|into|to)\\s+${Q}`, 'i'), 2, 1],
  [new RegExp(`\\buse\\s+${Q}\\s*[,;]?\\s*not\\s+${Q}`, 'i'), 2, 1],
]
const FORBIDDEN_CALL = new RegExp(`(?:(?:forbidden|banned|disallowed)\\s+calls?\\s*(?:to\\s+)?|(?:never|do\\s+not|don't)\\s+call\\s+)${Q}`, 'gi')
const CALL_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/
const STUB_MARKERS: Readonly<Record<string, string>> = { TODO: '\\bTODO\\b', FIXME: '\\bFIXME\\b', XXX: '\\bXXX\\b', 'not-implemented': '[Nn]ot[- ][Ii]mplemented' }

/**
 * A candidate rule. `hits` holds one key per distinct sighting, `mission\0task\0rule` (v0.1.16
 * audit), so a task counts once however many lessons, extensions or attempts point at it.
 * `corroborate`: whether MODEL_DRIFT / PLAN_OMISSION tasks on the lesson's extensions count as
 * sightings (pattern rules); a literal is concrete, so only its own sightings count.
 */
type Candidate = { rule: LintRuleProposal; min: number; corroborate: boolean; hits: Set<string>; check?: { matches: string; misses: string } }

/** v0.1.16 audit: every tautological-test variant is one rule (assert or expect on identical operands). */
const TAUTOLOGY_RULE: LintRuleProposal = {
  id: 'no-tautological-test',
  // `expect(a).toX(a)` or `xEqual(a, a)`; terse so the snippet stays within 80 columns.
  forbid_regex: '(expect|qual)\\(([\\w$.]+)(\\)\\.to\\w*\\(|, ?)\\2[,)]',
  message: 'Tautology: compute the expected value independently.',
}
/** Ids an earlier mine-lints proposed for the same fault: a config holding one already has the rule. */
const TAUTOLOGY_LEGACY_IDS = ['no-tautological-expect', 'no-tautological-assert']

function literalRule(wrong: string, right: string): Candidate | undefined {
  if (wrong === right || wrong.trim() !== wrong || right.trim() !== right) return undefined
  const base = slug(wrong) === '' ? `x${[...wrong].reduce((h, ch) => (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0, 7).toString(36)}` : slug(wrong)
  const forbid = `(?<![\\w-])${escapeRegExp(wrong)}(?![\\w-])`
  return {
    rule: { id: `literal-${base}`, forbid_regex: forbid, message: `Spec literal is '${right}', not '${wrong}'.` },
    min: LITERAL_MIN_SUPPORT,
    corroborate: false,
    hits: new Set(),
    check: { matches: wrong, misses: right },
  }
}

function candidatesOf(lesson: Lesson): Candidate[] {
  const out: Candidate[] = []
  for (const [pattern, wrongAt, rightAt] of PARAPHRASE) {
    const match = pattern.exec(lesson.rule)
    if (match === null) continue
    const made = literalRule(match[wrongAt] as string, match[rightAt] as string)
    if (made !== undefined) out.push(made)
    break
  }
  if (/tautolog/i.test(lesson.rule)) {
    out.push({ rule: TAUTOLOGY_RULE, min: PATTERN_MIN_SUPPORT, corroborate: true, hits: new Set(), check: { matches: 'expect(x).toBe(x)', misses: 'expect(x).toBe(1)' } })
  }
  for (const match of lesson.rule.matchAll(FORBIDDEN_CALL)) {
    const path = CALL_PATH.exec((match[1] as string).trim())?.[0]
    if (path === undefined) continue
    out.push({ rule: { id: `no-call-${slug(path)}`, forbid_regex: `(?<![\\w$.])${escapeRegExp(path)}\\s*\\(`, message: `Forbidden call: ${path}().` }, min: PATTERN_MIN_SUPPORT, corroborate: true, hits: new Set(), check: { matches: `${path}(x)`, misses: `${path}Safe(x)` } })
  }
  if (lesson.trigger === 'UNFINISHED_STUB_MARKER') {
    const marker = Object.keys(STUB_MARKERS).find(key => lesson.rule.includes(` ${key} `)) ?? 'TODO'
    out.push({ rule: { id: `no-${slug(marker)}-stub`, forbid_regex: STUB_MARKERS[marker] as string, message: `Finish the code: no ${marker} stubs in delivered files.` }, min: PATTERN_MIN_SUPPORT, corroborate: true, hits: new Set() })
  }
  return out
}

/** Is the candidate a well-formed rule whose regexes compile (and, for a literal, hit only the paraphrase)? */
function sound(candidate: Candidate): boolean {
  const rule = candidate.rule
  if (!RULE_ID.test(rule.id) || rule.message.trim() === '') return false
  const sources = [rule.forbid_regex, rule.require_regex_when?.when, rule.require_regex_when?.require].filter((item): item is string => item !== undefined)
  if (sources.length === 0 || !sources.every(compiles)) return false
  if (candidate.check !== undefined && rule.forbid_regex !== undefined) {
    const re = new RegExp(rule.forbid_regex)
    if (!re.test(candidate.check.matches) || re.test(candidate.check.misses)) return false
  }
  return true
}

/** Ids and regexes already in `verify/agent-lint.json` ({rules: [...]}); a missing or unreadable file is empty. */
function existingRules(repoRoot: string): { ids: Set<string>; regexes: Set<string>; note?: string } {
  const ids = new Set<string>()
  const regexes = new Set<string>()
  let text: string
  try {
    text = readFileSync(join(repoRoot, ...AGENT_LINT_CONFIG.split('/')), 'utf8')
  } catch {
    return { ids, regexes }
  }
  try {
    const parsed = JSON.parse(text) as { rules?: unknown }
    for (const rule of Array.isArray(parsed?.rules) ? parsed.rules : []) {
      if (typeof rule !== 'object' || rule === null) continue
      const item = rule as Record<string, unknown>
      if (typeof item.id === 'string') ids.add(item.id.toLowerCase())
      if (typeof item.forbid_regex === 'string') regexes.add(item.forbid_regex)
      const when = item.require_regex_when as Record<string, unknown> | undefined
      if (typeof when?.when === 'string' && typeof when.require === 'string') regexes.add(`${when.when}\u0000${when.require}`)
    }
    return { ids, regexes }
  } catch {
    return { ids, regexes, note: `${AGENT_LINT_CONFIG} is not valid JSON: deduped by nothing` }
  }
}

/** The `mission\0task` keys of tasks whose final row blames MODEL_DRIFT or PLAN_OMISSION, by file extension. */
function faultTasksByExtension(rows: readonly TelemetryOutcome[]): Map<string, Set<string>> {
  const last = new Map<string, TelemetryOutcome>()
  for (const row of rows) if (row.fault_attribution !== undefined) last.set(`${row.mission_id}\u0000${row.task_id}`, row)
  const out = new Map<string, Set<string>>()
  for (const [task, row] of last) {
    if (row.fault_attribution !== 'MODEL_DRIFT' && row.fault_attribution !== 'PLAN_OMISSION') continue
    for (const ext of row.file_extensions ?? []) out.set(ext, (out.get(ext) ?? new Set()).add(task))
  }
  return out
}

/** The snippet lines of one rule inside `{"rules": [ ... ]}` (6-space keys). */
function ruleLines(rule: LintRuleProposal): string[] {
  return JSON.stringify(rule, null, 2)
    .split('\n')
    .map(line => `    ${line}`)
}

function variants(candidate: Candidate): LintRuleProposal[] {
  const rule = candidate.rule
  if (candidate.check === undefined || !rule.id.startsWith('literal-')) return [rule]
  const { matches: wrong, misses: right } = candidate.check
  return [rule, { ...rule, message: `Use the spec literal '${right}'.` }, { ...rule, message: `Paraphrased spec literal: '${wrong}'.` }, { ...rule, message: 'Use the exact spec literal.' }]
}

/**
 * Proposed `verify/agent-lint.json` rules for the repo's recurring faults, plus human-readable lines
 * (each <= 80 columns) ending in a ready-to-paste JSON snippet. Reads only; writes nothing.
 * A rule's support ("seen Nx") counts distinct (mission, task, rule) hits (v0.1.16 audit): each
 * lesson sighting, plus, for a pattern rule, each MODEL_DRIFT / PLAN_OMISSION task sharing one of
 * its lessons' file extensions, once however many lessons or attempts name it. A literal counts its
 * own sightings only. A proposal already in agent-lint.json (same id or regex) is dropped.
 */
export function mineLintProposals(repoRoot: string): MineLintsResult {
  const outcomes = readTelemetryOutcomes(outcomesPath(repoRoot))
  const { lessons, skipped } = readLessonTexts(repoRoot)
  const faultExts = faultTasksByExtension(outcomes.rows)
  const existing = existingRules(repoRoot)
  const byId = new Map<string, Candidate>()
  lessons.forEach((lesson, index) => {
    for (const made of candidatesOf(lesson)) {
      const key = made.rule.id
      const candidate = byId.get(key) ?? made
      byId.set(key, candidate)
      // A lesson line carries no task ids: each of its occurrences is one sighting of its own.
      for (let n = 0; n < Math.min(lesson.occurrences, 10_000); n++) candidate.hits.add(`${lesson.missionId}\u0000lesson-${index}-${n}\u0000${key}`)
      if (!candidate.corroborate) continue
      for (const ext of lesson.extensions) for (const task of faultExts.get(ext) ?? []) candidate.hits.add(`${task}\u0000${key}`)
    }
  })
  const proposals: LintRuleProposal[] = []
  const notes: string[] = []
  const supportOf = new Map<string, number>()
  let duplicates = 0
  for (const candidate of [...byId.values()].sort((a, b) => b.hits.size - a.hits.size || (a.rule.id < b.rule.id ? -1 : 1))) {
    if (candidate.hits.size < candidate.min || !sound(candidate)) continue
    const rule = candidate.rule
    const key = rule.forbid_regex ?? `${rule.require_regex_when?.when}\u0000${rule.require_regex_when?.require}`
    const aliases = rule.id === TAUTOLOGY_RULE.id ? TAUTOLOGY_LEGACY_IDS : []
    if (existing.ids.has(rule.id) || existing.regexes.has(key) || aliases.some(id => existing.ids.has(id))) {
      duplicates++
      continue
    }
    const fitted = variants(candidate).find(item => ruleLines(item).every(line => line.length <= MINE_LINTS_MAX_COLUMNS))
    if (fitted === undefined) {
      notes.push(clip(`skipped ${rule.id}: its rule does not fit ${MINE_LINTS_MAX_COLUMNS} columns`))
      continue
    }
    proposals.push(fitted)
    supportOf.set(fitted.id, candidate.hits.size)
  }
  const fpy = summarizeFpy(outcomes.rows)
  const lines = [clip(`mine-lints: ${proposals.length} proposal(s) from ${lessons.length} lesson(s), ${outcomes.rows.length} outcome row(s)`)]
  if (fpy.attempts > 0) {
    lines.push(clip(`FPY ${(fpy.fpy * 100).toFixed(1)}% of ${fpy.attempts} task(s) · MODEL_DRIFT ${fpy.by_fault.MODEL_DRIFT} · PLAN_OMISSION ${fpy.by_fault.PLAN_OMISSION}`))
  }
  if (duplicates > 0) lines.push(clip(`${duplicates} already in ${AGENT_LINT_CONFIG}`))
  if (skipped > 0 || outcomes.malformed_lines > 0) lines.push(clip(`ignored: ${skipped} lesson line(s), ${outcomes.malformed_lines} outcome line(s)`))
  if (existing.note !== undefined) lines.push(clip(existing.note))
  lines.push(...notes)
  if (proposals.length === 0) {
    lines.push('No recurring fault maps to a new lint rule yet.')
    return { proposals, lines }
  }
  for (const rule of proposals) lines.push(clip(`  ${rule.id} (seen ${supportOf.get(rule.id) ?? 0}x): ${rule.message}`))
  lines.push(clip(`Paste into ${AGENT_LINT_CONFIG} "rules" (nothing was written):`))
  lines.push('{', '  "rules": [')
  proposals.forEach((rule, index) => {
    const body = ruleLines(rule)
    if (index < proposals.length - 1) body[body.length - 1] += ','
    lines.push(...body)
  })
  lines.push('  ]', '}')
  return { proposals, lines }
}
