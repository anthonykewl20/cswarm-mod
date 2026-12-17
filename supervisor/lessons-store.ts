// The repo mistake ratchet ($0, no model): every gate stop, NEED_CONTEXT escalation and failed
// review axis leaves one deterministic, scrubbed, single-line lesson in `<repo>/.swarm/lessons.jsonl`
// (0600, rewritten atomically under `lessons.jsonl.lock`). A lesson seen again bumps its
// `occurrences` instead of adding a line. At the start of each wave the supervisor snapshots the
// best-matching lessons into one `<REPO_LESSONS>` block (<= 6 lessons, <= 700 bytes) that the
// orchestrator, every Sonnet worker and fixer of the wave, and the reviewer receive verbatim.
// /swarm-reset never archives the file: lessons outlive missions, like telemetry and the cache.
import { chmodSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { stripLineRange } from '../shared/schemas'
import { findLeaks, scrubContextFor, scrubText } from './scrub'
import { ensureSwarmRoot, errnoOf, git, sha256Hex, writeFileAtomic } from './support'
import { withAppendLock } from './telemetry'
import { REPO_LESSONS_MAX_BYTES, REPO_LESSONS_MAX_TOKENS } from './tier-prompts'

export { REPO_LESSONS_MAX_BYTES, REPO_LESSONS_MAX_TOKENS }

export const LESSONS_FILE = 'lessons.jsonl'
export const LESSON_RULE_MAX_CHARS = 140
export const LESSON_MAX_EXTENSIONS = 6
/** The most lessons one `<REPO_LESSONS>` block carries. */
export const REPO_LESSONS_MAX = 6
const RULE_KEY_MAX_CHARS = 60
const TRIGGER_MAX_CHARS = 40

export type LessonCategory = 'verify_failure' | 'anti_slack' | 'need_context' | 'spec_review' | 'standards_review' | 'worker_blocker'
export const LESSON_CATEGORIES: readonly LessonCategory[] = ['verify_failure', 'anti_slack', 'need_context', 'spec_review', 'standards_review', 'worker_blocker']

export type LessonRecord = {
  /** `L-` + the first 8 hex of sha256(signature). */
  lesson_id: string
  /** `${category}:${trigger_code}:${extKey}:${normalizedRuleKey}`. */
  signature: string
  category: LessonCategory
  /** `UNVERIFIED_FINAL_EDIT`, `VACUOUS_VERIFY_NO_TESTS`, `UNFINISHED_STUB_MARKER`, `VERIFY_EXIT_NONZERO`, `NEED_CONTEXT`, `OC-1`, `PR-2`, `STD-1`, ... */
  trigger_code: string
  /** Sorted, deduplicated, lowercase extensions of the task's edit targets (<= 6). */
  file_extensions: string[]
  /** One scrubbed, actionable line of <= 140 chars. */
  rule: string
  occurrences: number
  first_seen_at: string
  last_seen_at: string
  last_mission_id: string
  /** v0.1.16: the newest <= 20 distinct `mission_id/task_id` pairs that hit this lesson (a retry adds none); legacy lines have none. */
  seen?: string[]
}

/** The most `seen` pairs a lesson keeps. */
export const LESSON_SEEN_MAX = 20

export function lessonsPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', LESSONS_FILE)
}

// ---------------------------------------------------------------------------------------------
// Validation

const LESSON_FIELDS = ['lesson_id', 'signature', 'category', 'trigger_code', 'file_extensions', 'rule', 'occurrences', 'first_seen_at', 'last_seen_at', 'last_mission_id', 'seen'] as const
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

/** Every reason `value` is not a LessonRecord ([] when it is). */
export function lessonRecordErrors(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['not a JSON object']
  const record = value as Record<string, unknown>
  const errors: string[] = []
  for (const key of Object.keys(record)) if (!(LESSON_FIELDS as readonly string[]).includes(key)) errors.push(`unknown field ${key}`)
  const text = (key: string, max: number): string | undefined => {
    const item = record[key]
    if (typeof item !== 'string' || item === '' || item.length > max || /[\x00-\x1f\x7f]/.test(item)) {
      errors.push(`${key}: a one-line string of 1..${max} chars`)
      return undefined
    }
    return item
  }
  const signature = text('signature', 400)
  const id = text('lesson_id', 10)
  if (id !== undefined && signature !== undefined && id !== lessonIdOf(signature)) errors.push('lesson_id: must be L- + sha256(signature)[0..8]')
  if (!LESSON_CATEGORIES.includes(record.category as LessonCategory)) errors.push(`category: one of ${LESSON_CATEGORIES.join(', ')}`)
  const trigger = text('trigger_code', TRIGGER_MAX_CHARS)
  if (trigger !== undefined && !/^[A-Za-z0-9_-]+$/.test(trigger)) errors.push('trigger_code: letters, digits, _ and - only')
  // The write-side rule shape, enforced on read too: a hand-edited or harvested line can never
  // carry tag characters or a second line into a prompt.
  const rule = text('rule', LESSON_RULE_MAX_CHARS)
  if (rule !== undefined && (/[<>]/.test(rule) || rule !== oneLineRule(rule))) errors.push('rule: one normalized line without < or >')
  // v0.1.13: a rule must be one of the closed template sentences for its category and trigger.
  else if (rule !== undefined && trigger !== undefined && !isTemplateRule(String(record.category), trigger, rule)) errors.push('rule: not a closed lesson template')
  text('last_mission_id', 64)
  const seen = record.seen
  if (seen !== undefined && (!Array.isArray(seen) || seen.length > LESSON_SEEN_MAX || seen.some(pair => typeof pair !== 'string' || pair.length > 130 || !/^[A-Za-z0-9._\/-]+$/.test(pair)))) errors.push(`seen: at most ${LESSON_SEEN_MAX} mission/task pairs`)
  const exts = record.file_extensions
  if (!Array.isArray(exts) || exts.length > LESSON_MAX_EXTENSIONS || exts.some(ext => typeof ext !== 'string' || !/^\.[a-z0-9]{1,16}$/.test(ext))) {
    errors.push(`file_extensions: at most ${LESSON_MAX_EXTENSIONS} lowercase extensions`)
  } else if (canonicalJson(exts) !== canonicalJson([...new Set(exts as string[])].sort())) {
    errors.push('file_extensions: sorted and deduplicated')
  }
  if (!Number.isSafeInteger(record.occurrences) || (record.occurrences as number) < 1) errors.push('occurrences: an integer >= 1')
  for (const key of ['first_seen_at', 'last_seen_at']) if (typeof record[key] !== 'string' || !ISO_TIME.test(record[key] as string)) errors.push(`${key}: an ISO-8601 time`)
  return errors
}

export function isLessonRecord(value: unknown): value is LessonRecord {
  return lessonRecordErrors(value).length === 0
}

export type LessonRead = { ok: true; lesson: LessonRecord; dropped: string[] } | { ok: false; errors: string[] }

/**
 * #206 (as #14 for the board): a stored lesson line as this version reads it. A field it does not
 * know (written by a newer Mod, or by hand) is dropped (`dropped`: `$.<field>`), never a reason to
 * skip the line; every known field is still validated strictly, so an invalid value is still
 * refused (then `errors` are the strict errors of the line as stored, unknown fields included).
 */
export function readLessonRecord(value: unknown): LessonRead {
  const strict = lessonRecordErrors(value)
  if (strict.length === 0) return { ok: true, lesson: value as LessonRecord, dropped: [] }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, errors: strict }
  const known = (key: string): boolean => (LESSON_FIELDS as readonly string[]).includes(key)
  const kept = Object.fromEntries(Object.entries(value).filter(([key]) => known(key)))
  if (lessonRecordErrors(kept).length > 0) return { ok: false, errors: strict }
  return { ok: true, lesson: kept as LessonRecord, dropped: Object.keys(value).filter(key => !known(key)).map(key => `$.${key}`) }
}

// ---------------------------------------------------------------------------------------------
// Deterministic synthesis

export function lessonIdOf(signature: string): string {
  return `L-${sha256Hex(signature).slice(0, 8)}`
}

/** Sorted, deduplicated, lowercase extensions of edit targets, at most 6. */
export function lessonExtensionsOf(editTargets: readonly string[]): string[] {
  const out = new Set<string>()
  for (const target of editTargets) {
    const base = stripLineRange(target).split('/').pop() ?? ''
    const dot = base.lastIndexOf('.')
    const ext = dot <= 0 ? '' : base.slice(dot).toLowerCase()
    if (/^\.[a-z0-9]{1,16}$/.test(ext)) out.add(ext)
  }
  return [...out].sort().slice(0, LESSON_MAX_EXTENSIONS)
}

/** `Expected 3 to be 4 in src/a.ts` -> `expected-#-to-be-#-in-src-a-ts`: case, digits and punctuation never split a lesson. */
export function normalizeRuleKey(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/\d+/g, '#')
    .split(/[^a-z#_]+/)
    .filter(word => word !== '')
    .slice(0, 10)
  return (words.join('-') || 'none').slice(0, RULE_KEY_MAX_CHARS).replace(/-+$/, '')
}

/** One line, no tag characters, at most 140 chars (cut on a word with `…`). */
export function oneLineRule(text: string): string {
  const flat = text.replace(/[<>]/g, '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (flat.length <= LESSON_RULE_MAX_CHARS) return flat
  const cut = flat.slice(0, LESSON_RULE_MAX_CHARS - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > LESSON_RULE_MAX_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`
}

// ---------------------------------------------------------------------------------------------
// The closed template table (v0.1.13): a rule is NEVER built from reviewer prose, a worker's notes
// or raw test output. It is one of the fixed sentences below, keyed by (category, template), whose
// only parameters are the validated trigger code, sanitized file extensions and strict code tokens
// (`/^[A-Za-z0-9_.:/-]{1,40}$/`, `<` and `>` stripped) or a value from a closed list. The same
// table checks every stored rule on read, so a hand-edited or harvested line that is not one of
// these sentences is malformed and never reaches a prompt.

/** A strict identifier / code token: letters, digits and `_ . : / -`, 1..40 chars. */
export const LESSON_TOKEN = /^[A-Za-z0-9_.:/-]{1,40}$/

/** Test-runner tokens a verify_cmd may name (a closed list), else `verify_cmd`. */
const RUNNER_TOKENS: readonly [RegExp, string][] = [
  [/\bvitest\b/, 'vitest'],
  [/\bjest\b/, 'jest'],
  [/\bmocha\b/, 'mocha'],
  [/\bava\b/, 'ava'],
  [/\bpy\.?test\b/, 'pytest'],
  [/\bphpunit\b/, 'phpunit'],
  [/\bpest\b/, 'pest'],
  [/\brspec\b/, 'rspec'],
  [/\bgo\s+test\b/, 'go-test'],
  [/\bcargo\s+(?:test|nextest)\b/, 'cargo-test'],
  [/\bnode\s+(?:[^;&|]*\s)?--test\b/, 'node-test'],
  [/\bartisan\s+test\b/, 'artisan-test'],
  [/\bdotnet\s+test\b/, 'dotnet-test'],
  [/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/, 'npm-test'],
]
const RUNNER_SLOT = ['verify_cmd', ...new Set(RUNNER_TOKENS.map(([, token]) => token))]
const MARKER_SLOT = ['TODO', 'FIXME', 'XXX', 'not-implemented']
const NEED_SLOT: Readonly<Record<string, string>> = {
  alias_or_config: 'alias-or-config',
  barrel_or_reexport: 'barrel-or-reexport',
  test_fixture: 'test-fixture',
  relative_import: 'relative-import',
  other: 'other',
}
export const MUTATION_OPERATORS = ['equality', 'boundary', 'boolean', 'logical'] as const
/** report_blocker kinds that halt a wave (v0.1.14), as lesson slot values. */
const BLOCKER_SLOT = ['broken-toolchain', 'missing-env-or-cred', 'contradictory-spec', 'out-of-scope'] as const
export type MutationOperatorName = (typeof MUTATION_OPERATORS)[number]

type SlotSpec = { pattern: RegExp; max: number } | { values: readonly string[] }
const token = (max: number): SlotSpec => ({ pattern: LESSON_TOKEN, max })
const SLOTS: Readonly<Record<string, SlotSpec>> = {
  ext: token(20),
  runner: { values: RUNNER_SLOT },
  kind: token(24),
  marker: { values: MARKER_SLOT },
  need: { values: Object.values(NEED_SLOT) },
  dir: token(30),
  id: token(40),
  op: { values: MUTATION_OPERATORS },
  blocker: { values: BLOCKER_SLOT },
}

/** Every sentence a lesson's rule may be. `{slot}` is filled from SLOTS only. */
export const LESSON_TEMPLATES = {
  unverified_final_edit: { category: 'anti_slack', trigger: /^UNVERIFIED_FINAL_EDIT$/, text: 'Call run_verify after your LAST edit; DONE needs a passing verify on the final bytes.' },
  vacuous_verify: { category: 'anti_slack', trigger: /^VACUOUS_VERIFY_NO_TESTS$/, text: "{runner} ran 0 tests: add a test at the task's test_seam that verify_cmd really runs before DONE." },
  stub_marker: { category: 'anti_slack', trigger: /^UNFINISHED_STUB_MARKER$/, text: 'Never deliver {marker} stubs in {ext} files: finish the code or report NEED_CONTEXT.' },
  bugfix_missing_test: { category: 'anti_slack', trigger: /^BUGFIX_MISSING_REGRESSION_TEST$/, text: 'Bugfix tasks on {ext} files must add a regression test to edit_targets that fails before the fix.' },
  bugfix_passed_on_base: { category: 'anti_slack', trigger: /^BUGFIX_TEST_PASSED_ON_BASE$/, text: 'The {ext} bugfix test passed without the fix: assert the buggy behavior so the test fails on base.' },
  weak_tests: { category: 'anti_slack', trigger: /^WEAK_TESTS_SURVIVED_ALL_MUTANTS$/, text: 'Tests on {ext} code survived {op} mutants: assert exact results and boundaries, not only that code runs.' },
  property_insensitive: { category: 'anti_slack', trigger: /^PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS$/, text: 'A property model of {ext} code passed with the code mutated: bind it to the real exports and assert results.' },
  worker_blocker: { category: 'worker_blocker', trigger: /^WORKER_BLOCKER_[A-Z_]{1,40}$/, text: '{ext} tasks stopped on a {blocker} blocker: fix it in the repo or brief before the next run.' },
  planner_verify_cmd: { category: 'worker_blocker', trigger: /^WORKER_BLOCKER_BROKEN_TOOLCHAIN$/, text: '{ext} tasks: a planner-written verify_cmd outside mission.verify broke ({blocker}); use the probed mission.verify commands.' },
  verify_failed: { category: 'verify_failure', trigger: /^VERIFY_EXIT_NONZERO$/, text: '{runner} failed ({kind}) on {ext} edits: run_verify after each edit, fix every failure before DONE.' },
  need_context: { category: 'need_context', trigger: /^NEED_CONTEXT$/, text: '{ext} tasks needed {need} files under {dir}: list them in read_only_refs when planning.' },
  spec_miss: { category: 'spec_review', trigger: /^(?:OC|INV|PR)-[A-Za-z0-9][A-Za-z0-9_-]*$/, text: 'Spec miss on {id} in {ext} edits: prove it with a test at the test_seam before DONE.' },
  std_mocks: { category: 'standards_review', trigger: /^STD$/, text: "Standards (mocks) on {ext} edits: mock only external boundaries, never the repo's own modules." },
  std_tautology: { category: 'standards_review', trigger: /^STD$/, text: 'Standards (tautology) on {ext} edits: compute expected values independently of the code under test.' },
  std_seam: { category: 'standards_review', trigger: /^STD$/, text: 'Standards (test_seam) on {ext} edits: tests cross only the agreed test_seam.' },
  std_errors: { category: 'standards_review', trigger: /^STD$/, text: 'Standards (errors) on {ext} edits: never swallow an error; handle it or rethrow it.' },
  std_shallow: { category: 'standards_review', trigger: /^STD$/, text: 'Standards (shallow) on {ext} edits: no pass-through wrappers or speculative extras.' },
  std_dead_code: { category: 'standards_review', trigger: /^STD$/, text: 'Standards (dead-code) on {ext} edits: delete dead or unused code.' },
  std_general: { category: 'standards_review', trigger: /^STD$/, text: 'Standards on {ext} edits: follow engineering-craft; the reviewer flagged a violation.' },
} as const satisfies Record<string, { category: LessonCategory; trigger: RegExp; text: string }>

export type LessonTemplateKey = keyof typeof LESSON_TEMPLATES
export const LESSON_TEMPLATE_KEYS = Object.keys(LESSON_TEMPLATES) as LessonTemplateKey[]

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The template's rule as an anchored regex (each slot as its allowed values). */
function templatePattern(key: LessonTemplateKey): RegExp {
  const text = LESSON_TEMPLATES[key].text
  let source = ''
  let at = 0
  for (const match of text.matchAll(/\{([a-z]+)\}/g)) {
    source += escapeRegExp(text.slice(at, match.index))
    const slot = SLOTS[match[1] as string]
    if (slot === undefined) throw new Error(`template ${key} names an unknown slot {${match[1]}}`)
    source += 'values' in slot ? `(?:${slot.values.map(escapeRegExp).join('|')})` : `[A-Za-z0-9_.:/-]{1,${slot.max}}`
    at = (match.index ?? 0) + match[0].length
  }
  return new RegExp(`^${source}${escapeRegExp(text.slice(at))}$`)
}
const TEMPLATE_PATTERNS = new Map(LESSON_TEMPLATE_KEYS.map(key => [key, templatePattern(key)] as const))

/** Is `rule` exactly one of the closed sentences for this category and trigger? */
export function isTemplateRule(category: string, triggerCode: string, rule: string): boolean {
  return LESSON_TEMPLATE_KEYS.some(key => {
    const template = LESSON_TEMPLATES[key]
    return template.category === category && template.trigger.test(triggerCode) && (TEMPLATE_PATTERNS.get(key) as RegExp).test(rule)
  })
}

/**
 * A value fit for a slot, or the slot's fallback: closed slots keep only listed values; token
 * slots keep a strict code token (tag characters stripped first) within the slot's length.
 */
export function slotValue(slot: string, raw: string | undefined, fallback: string): string {
  const spec = SLOTS[slot]
  if (spec === undefined) return fallback
  if ('values' in spec) return raw !== undefined && spec.values.includes(raw) ? raw : fallback
  const cleaned = (raw ?? '').replace(/[<>]/g, '').trim()
  return LESSON_TOKEN.test(cleaned) && cleaned.length <= spec.max ? cleaned : fallback
}

/** Renders a template; every slot value is re-checked here, so a caller can never widen a slot. */
export function renderLessonTemplate(key: LessonTemplateKey, params: Readonly<Record<string, string>>): string {
  const fallbacks: Record<string, string> = { ext: 'these', runner: 'verify_cmd', kind: 'error', marker: 'TODO', need: 'other', dir: 'repo', id: 'OC-1', op: 'equality' }
  return LESSON_TEMPLATES[key].text.replace(/\{([a-z]+)\}/g, (_, slot: string) => slotValue(slot, params[slot], fallbacks[slot] ?? 'x'))
}

export type LessonInput = {
  category: LessonCategory
  trigger_code: string
  edit_targets: readonly string[]
  /** Which closed sentence the rule is; its slots come from `params` only. */
  template: LessonTemplateKey
  params: Readonly<Record<string, string>>
  mission_id: string
  /** v0.1.16: the task the lesson came from; with mission_id it is one distinct sighting. */
  task_id?: string
}

/** The `{ext}` slot: the edit targets' extensions joined by `/`, or `mixed` when they do not fit. */
export function extSlotOf(editTargets: readonly string[], none = 'these'): string {
  const joined = lessonExtensionsOf(editTargets).join('/')
  if (joined === '') return none
  return slotValue('ext', joined, 'mixed')
}

/**
 * The signature, rule and extensions a lesson input yields. The rule is the rendered template,
 * the signature keys on (category, trigger, extensions, template, params): no prose reaches
 * either. Undefined when the trigger or the template does not fit the category, or something
 * still leaks after scrubbing (the lesson is dropped).
 */
export function synthesizeLesson(input: LessonInput, scrub: (text: string) => string): Pick<LessonRecord, 'lesson_id' | 'signature' | 'category' | 'trigger_code' | 'file_extensions' | 'rule'> | undefined {
  const template = LESSON_TEMPLATES[input.template]
  if (template === undefined || template.category !== input.category) return undefined
  const trigger = input.trigger_code.replace(/[^A-Za-z0-9_-]/g, '').slice(0, TRIGGER_MAX_CHARS)
  if (trigger === '' || !template.trigger.test(trigger)) return undefined
  const extensions = lessonExtensionsOf(input.edit_targets)
  const rule = oneLineRule(scrub(renderLessonTemplate(input.template, input.params)))
  if (rule === '' || !isTemplateRule(input.category, trigger, rule) || findLeaks(rule).length > 0) return undefined
  const params = Object.keys(input.params)
    .sort()
    .map(slot => slotValue(slot, input.params[slot], '-'))
  const key = normalizeRuleKey(scrub([input.template, ...params].join(' ')))
  if (findLeaks(key).length > 0) return undefined
  const signature = `${input.category}:${trigger}:${extensions.length === 0 ? '-' : extensions.join(',')}:${key}`
  return { lesson_id: lessonIdOf(signature), signature, category: input.category, trigger_code: trigger, file_extensions: extensions, rule }
}

// ---------------------------------------------------------------------------------------------
// The store

/** Valid records of `.swarm/lessons.jsonl` (one per signature: the last line wins), plus the malformed count. */
export function readLessons(repoRoot: string): { lessons: LessonRecord[]; malformed: number } {
  return parseLessons(readText(lessonsPath(repoRoot)))
}

export function parseLessons(text: string): { lessons: LessonRecord[]; malformed: number } {
  const bySignature = new Map<string, LessonRecord>()
  let malformed = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const read = readLessonRecord(JSON.parse(line) as unknown)
      if (read.ok) bySignature.set(read.lesson.signature, read.lesson)
      else malformed++
    } catch {
      malformed++
    }
  }
  return { lessons: [...bySignature.values()].sort((a, b) => compareText(a.lesson_id, b.lesson_id)), malformed }
}

/** Each content line of a lessons.jsonl text, 1-based (blank lines skipped), as readLessonRecord reads it. */
function lessonsLineReads(text: string): { line: number; read: LessonRead }[] {
  const out: { line: number; read: LessonRead }[] = []
  text.split('\n').forEach((raw, index) => {
    if (raw.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      out.push({ line: index + 1, read: { ok: false, errors: ['not valid JSON'] } })
      return
    }
    out.push({ line: index + 1, read: readLessonRecord(parsed) })
  })
  return out
}

/**
 * Every invalid content line of a lessons.jsonl text, 1-based (blank lines skipped): not JSON, or
 * not a LessonRecord once unknown fields are dropped (a rule outside the closed templates, tag
 * characters, ...). `/swarm-doctor` reports these as INVALID_REPO_LESSONS; the injector skips them.
 */
export function lessonsLineErrors(text: string): { line: number; errors: string[] }[] {
  return lessonsLineReads(text).flatMap(({ line, read }) => (read.ok ? [] : [{ line, errors: read.errors }]))
}

/** lessonsLineErrors of the repo's `.swarm/lessons.jsonl` ([] when there is none). */
export function lessonsFileLineErrors(repoRoot: string): { line: number; errors: string[] }[] {
  return lessonsLineErrors(readText(lessonsPath(repoRoot)))
}

/**
 * #206: each line of the repo's `.swarm/lessons.jsonl` that loads only by dropping fields this
 * version does not know, with those fields (`$.x`); the next recorded lesson rewrites it without them.
 */
export function lessonsFileDroppedFields(repoRoot: string): { line: number; dropped: string[] }[] {
  return lessonsLineReads(readText(lessonsPath(repoRoot))).flatMap(({ line, read }) => (read.ok && read.dropped.length > 0 ? [{ line, dropped: read.dropped }] : []))
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return ''
    throw error
  }
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function renderLessonsFile(lessons: readonly LessonRecord[]): string {
  return [...lessons]
    .sort((a, b) => compareText(a.lesson_id, b.lesson_id))
    .map(lesson => `${canonicalJson(lesson)}\n`)
    .join('')
}

/** Folds one occurrence into the records: a known signature counts up, a new one is added. Pure. */
export function mergeLesson(
  lessons: readonly LessonRecord[],
  lesson: Pick<LessonRecord, 'lesson_id' | 'signature' | 'category' | 'trigger_code' | 'file_extensions' | 'rule'>,
  at: string,
  missionId: string,
  taskId = '',
): LessonRecord[] {
  const out = lessons.map(item => ({ ...item, file_extensions: [...item.file_extensions] }))
  const pair = `${missionId}/${taskId}`
  const known = out.find(item => item.signature === lesson.signature)
  if (known !== undefined) {
    known.occurrences += 1
    if (at > known.last_seen_at) known.last_seen_at = at
    known.last_mission_id = missionId
    if (pair.length <= 130 && !(known.seen ?? []).includes(pair)) known.seen = [...(known.seen ?? []), pair].slice(-LESSON_SEEN_MAX)
    return out
  }
  out.push({ ...lesson, file_extensions: [...lesson.file_extensions], occurrences: 1, first_seen_at: at, last_seen_at: at, last_mission_id: missionId, ...(pair.length <= 130 ? { seen: [pair] } : {}) })
  return out
}

/**
 * Records one lesson at $0. Never throws: a lesson is advice, never a gate, so an I/O error, a
 * held lock or a record that still leaks after scrubbing just means no lesson. Returns the record
 * as stored, or undefined.
 */
export async function recordLesson(repoRoot: string, input: LessonInput, options: { now?: Date } = {}): Promise<LessonRecord | undefined> {
  try {
    const context = scrubContextFor(repoRoot, { username: true })
    const lesson = synthesizeLesson(input, text => scrubText(text, context))
    if (lesson === undefined) return undefined
    const missionId = /^[A-Za-z0-9._-]{1,64}$/.test(input.mission_id) ? input.mission_id : 'unknown'
    const at = (options.now ?? new Date()).toISOString()
    ensureSwarmRoot(repoRoot)
    const path = lessonsPath(repoRoot)
    return await withAppendLock(`${path}.lock`, () => {
      const merged = mergeLesson(readLessons(repoRoot).lessons, lesson, at, missionId, /^[A-Za-z0-9._-]{1,64}$/.test(input.task_id ?? '') ? input.task_id : undefined)
      writeFileAtomic(path, renderLessonsFile(merged), 0o600)
      if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
      return merged.find(item => item.signature === lesson.signature)
    })
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------------------------
// Selection and the <REPO_LESSONS> block

/**
 * The lessons a wave should see, best first: those sharing an extension with the wave's edit
 * targets, or tied to no extension (with no wave extension at all, every lesson is eligible),
 * ranked by extension overlap DESC, occurrences DESC, last_seen_at DESC, lesson_id ASC; at most 6.
 */
export function selectRepoLessons(lessons: readonly LessonRecord[], waveExtensions: readonly string[], max = REPO_LESSONS_MAX): LessonRecord[] {
  const wave = new Set(waveExtensions.map(ext => ext.toLowerCase()))
  const overlap = (lesson: LessonRecord): number => lesson.file_extensions.filter(ext => wave.has(ext)).length
  return lessons
    .filter(lesson => wave.size === 0 || lesson.file_extensions.length === 0 || overlap(lesson) > 0)
    .sort((a, b) => overlap(b) - overlap(a) || b.occurrences - a.occurrences || compareText(b.last_seen_at, a.last_seen_at) || compareText(a.lesson_id, b.lesson_id))
    .slice(0, max)
}

const OPEN_TAG = '<REPO_LESSONS>\n'
const CLOSE_TAG = '</REPO_LESSONS>\n'

/** `- [<trigger> x<n>] <rule>` lines inside the tags, in rank order, cut before the 700-byte cap. '' for no lesson. */
export function renderRepoLessons(lessons: readonly LessonRecord[]): string {
  let body = ''
  for (const lesson of lessons) {
    // Re-normalized at render time as well (defense in depth behind lessonRecordErrors).
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(lesson.trigger_code) || !Number.isSafeInteger(lesson.occurrences)) continue
    const rule = oneLineRule(lesson.rule)
    if (rule === '') continue
    const line = `- [${lesson.trigger_code} x${lesson.occurrences}] ${rule}\n`
    if (Buffer.byteLength(OPEN_TAG + body + line + CLOSE_TAG, 'utf8') > REPO_LESSONS_MAX_BYTES) break
    body += line
  }
  return body === '' ? '' : `${OPEN_TAG}${body}${CLOSE_TAG}`
}

/**
 * Is `.swarm/lessons.jsonl` tracked by git? A committed store came from whoever wrote the commit,
 * not from this machine's own runs, so it is never injected into a prompt.
 */
export function lessonsFileTracked(repoRoot: string): boolean {
  const out = git(repoRoot, ['ls-files', '--cached', '--', `.swarm/${LESSONS_FILE}`])
  return out.status !== 0 || out.stdout.toString('utf8').trim() !== ''
}

/** The wave's `<REPO_LESSONS>` block from the repo's store; '' when there is none, it cannot be read, or git tracks it. */
export function repoLessonsBlock(repoRoot: string, waveExtensions: readonly string[]): string {
  try {
    if (lessonsFileTracked(repoRoot)) return ''
    return renderRepoLessons(selectRepoLessons(readLessons(repoRoot).lessons, waveExtensions))
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------------------------
// Rules for each capture point (pure, deterministic, template-only)

/** The closed runner token a verify_cmd names, else `verify_cmd`. */
export function runnerTokenOf(verifyCmd: string): string {
  return RUNNER_TOKENS.find(([pattern]) => pattern.test(verifyCmd))?.[1] ?? 'verify_cmd'
}

/** The anti-slack, verify and v0.1.13 proof-gate stops, as lesson inputs. */
export function gateStopLesson(
  code: string,
  input: { verify_cmd: string; edit_targets: readonly string[]; mission_id: string; marker?: string; log_text?: string; exit_code?: number; operator?: string },
): LessonInput | undefined {
  const ext = extSlotOf(input.edit_targets)
  const runner = runnerTokenOf(input.verify_cmd)
  const base = { edit_targets: input.edit_targets, mission_id: input.mission_id }
  switch (code) {
    case 'UNVERIFIED_FINAL_EDIT':
      return { ...base, category: 'anti_slack', trigger_code: code, template: 'unverified_final_edit', params: {} }
    case 'VACUOUS_VERIFY_NO_TESTS':
      return { ...base, category: 'anti_slack', trigger_code: code, template: 'vacuous_verify', params: { runner } }
    case 'UNFINISHED_STUB_MARKER': {
      const raw = (input.marker ?? 'TODO').toUpperCase()
      const marker = /NOT.?IMPLEMENTED/.test(raw) ? 'not-implemented' : (MARKER_SLOT.find(item => raw.includes(item)) ?? 'TODO')
      return { ...base, category: 'anti_slack', trigger_code: code, template: 'stub_marker', params: { marker, ext } }
    }
    case 'BUGFIX_MISSING_REGRESSION_TEST':
      return { ...base, category: 'anti_slack', trigger_code: code, template: 'bugfix_missing_test', params: { ext } }
    case 'BUGFIX_TEST_PASSED_ON_BASE':
      return { ...base, category: 'anti_slack', trigger_code: code, template: 'bugfix_passed_on_base', params: { ext } }
    case 'WEAK_TESTS_SURVIVED_ALL_MUTANTS':
      return { ...base, category: 'anti_slack', trigger_code: code, template: 'weak_tests', params: { ext, op: slotValue('op', input.operator, 'equality') } }
    case 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS':
      return { ...base, category: 'anti_slack', trigger_code: code, template: 'property_insensitive', params: { ext } }
    case 'VERIFY_FAILED': {
      const kind = slotValue('kind', (errorKindOf(input.log_text ?? '') ?? `exit-${input.exit_code ?? 1}`).replace(/\s+/g, '-'), 'error')
      return { ...base, category: 'verify_failure', trigger_code: 'VERIFY_EXIT_NONZERO', template: 'verify_failed', params: { runner, kind, ext } }
    }
    default:
      return undefined
  }
}

/** A worker's report_blocker that halted the wave (v0.1.14): the kind only, never the worker's summary. */
export function workerBlockerLesson(input: { kind: 'broken_toolchain' | 'missing_env_or_cred' | 'contradictory_spec' | 'out_of_scope'; edit_targets: readonly string[]; mission_id: string; offMissionVerify?: boolean }): LessonInput {
  // v0.1.16: a toolchain that broke on a verify_cmd the planner wrote (not one of mission.verify) is
  // the planner's lesson: the repo is fine, the invented command was not.
  const planner = input.kind === 'broken_toolchain' && input.offMissionVerify === true
  return {
    category: 'worker_blocker',
    trigger_code: `WORKER_BLOCKER_${input.kind.toUpperCase()}`,
    edit_targets: input.edit_targets,
    mission_id: input.mission_id,
    template: planner ? 'planner_verify_cmd' : 'worker_blocker',
    params: { ext: extSlotOf(input.edit_targets), blocker: input.kind.replace(/_/g, '-') },
  }
}

/** The first error kind a log names (`TS2322`, `AssertionError`, `ParseError`, `undefined:`), if any. */
export function errorKindOf(text: string): string | undefined {
  const hit = /\b(TS\d{4,5}|E\d{4}|[A-Z][A-Za-z]*(?:Error|Exception)|undefined: \w+|cannot find (?:module|name|symbol)|syntax error)\b/.exec(text)
  return hit?.[1]?.replace(/^undefined: \w+$/, 'undefined name')
}

/** A NEED_CONTEXT escalation: which kind of file the plan left out, and the directory it lives in. */
export function needContextLesson(input: { category: string; missing: readonly string[]; edit_targets: readonly string[]; mission_id: string }): LessonInput {
  const first = input.missing.map(spec => stripLineRange(spec.trim())).find(spec => spec !== '')
  return {
    category: 'need_context',
    trigger_code: 'NEED_CONTEXT',
    edit_targets: input.edit_targets,
    mission_id: input.mission_id,
    template: 'need_context',
    params: { ext: extSlotOf(input.edit_targets, 'such'), need: NEED_SLOT[input.category] ?? 'other', dir: dirSlotOf(first) },
  }
}

/** `src/types/user.ts` -> `src/types`; a root file -> `.`; anything that is not a short code token -> `repo`. */
function dirSlotOf(path: string | undefined): string {
  if (path === undefined) return 'repo'
  const parts = path.split('/').filter(part => part !== '' && part !== '.')
  parts.pop()
  if (parts.length === 0) return '.'
  for (let keep = Math.min(2, parts.length); keep >= 1; keep--) {
    const dir = parts.slice(-keep).join('/')
    if (slotValue('dir', dir, '') !== '') return dir
  }
  return 'repo'
}

/** One failed spec id (OC-*, INV-*, PR-*) of a review. The reviewer's issue text is never used. */
export function specReviewLesson(input: { id: string; edit_targets: readonly string[]; mission_id: string }): LessonInput {
  return {
    category: 'spec_review',
    trigger_code: input.id,
    edit_targets: input.edit_targets,
    mission_id: input.mission_id,
    template: 'spec_miss',
    params: { id: slotValue('id', input.id, 'OC-1'), ext: extSlotOf(input.edit_targets) },
  }
}

/** Closed keyword table: a standards finding only selects which fixed sentence applies. */
const STANDARDS_TOPICS: readonly [RegExp, LessonTemplateKey][] = [
  [/\bmock(?:s|ed|ing)?\b|\bstub(?:s|bed)?\b|\bspy\b/i, 'std_mocks'],
  [/tautolog|computed by the code under test|same (?:function|code) (?:to|as)/i, 'std_tautology'],
  [/test[_ ]?seam|internal|private (?:function|method)/i, 'std_seam'],
  [/swallow|silent(?:ly)? (?:catch|ignore)|empty catch|ignor(?:es|ed|ing) (?:the )?error/i, 'std_errors'],
  [/pass-?through|shallow|wrapper|speculative|over-?engineer/i, 'std_shallow'],
  [/dead code|unused|unreachable/i, 'std_dead_code'],
]

/** The fixed sentence a standards finding selects (the finding's own words never reach the rule). */
export function standardsTemplateOf(finding: string): LessonTemplateKey {
  return STANDARDS_TOPICS.find(([pattern]) => pattern.test(finding))?.[1] ?? 'std_general'
}

/** One standards finding of a review (`STD-<n>`), recorded under the trigger `STD`. */
export function standardsReviewLesson(input: { finding: string; edit_targets: readonly string[]; mission_id: string }): LessonInput {
  return {
    category: 'standards_review',
    trigger_code: 'STD',
    edit_targets: input.edit_targets,
    mission_id: input.mission_id,
    template: standardsTemplateOf(input.finding),
    params: { ext: extSlotOf(input.edit_targets) },
  }
}
