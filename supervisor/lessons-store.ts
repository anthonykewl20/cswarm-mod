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

export type LessonCategory = 'verify_failure' | 'anti_slack' | 'need_context' | 'spec_review' | 'standards_review'
export const LESSON_CATEGORIES: readonly LessonCategory[] = ['verify_failure', 'anti_slack', 'need_context', 'spec_review', 'standards_review']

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
}

export function lessonsPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', LESSONS_FILE)
}

// ---------------------------------------------------------------------------------------------
// Validation

const LESSON_FIELDS = ['lesson_id', 'signature', 'category', 'trigger_code', 'file_extensions', 'rule', 'occurrences', 'first_seen_at', 'last_seen_at', 'last_mission_id'] as const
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
  text('last_mission_id', 64)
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
    .split(/[^a-z#]+/)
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

export type LessonInput = {
  category: LessonCategory
  trigger_code: string
  edit_targets: readonly string[]
  /** What identifies this kind of mistake (a runner, a marker, an error kind, the issue text): normalized into the signature. */
  rule_key: string
  /** The directive, before scrubbing and the 140-char cut. */
  rule: string
  mission_id: string
}

/**
 * The signature, rule and extensions a lesson input yields, scrubbed of secrets, paths, emails and
 * the username. Undefined when something still leaks after scrubbing (the lesson is dropped).
 */
export function synthesizeLesson(input: LessonInput, scrub: (text: string) => string): Pick<LessonRecord, 'lesson_id' | 'signature' | 'category' | 'trigger_code' | 'file_extensions' | 'rule'> | undefined {
  const trigger = input.trigger_code.replace(/[^A-Za-z0-9_-]/g, '').slice(0, TRIGGER_MAX_CHARS) || 'UNKNOWN'
  const extensions = lessonExtensionsOf(input.edit_targets)
  const rule = oneLineRule(scrub(input.rule))
  const key = normalizeRuleKey(scrub(input.rule_key))
  if (rule === '' || findLeaks(rule).length > 0 || findLeaks(key).length > 0) return undefined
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
      const parsed = JSON.parse(line) as unknown
      if (isLessonRecord(parsed)) bySignature.set(parsed.signature, parsed)
      else malformed++
    } catch {
      malformed++
    }
  }
  return { lessons: [...bySignature.values()].sort((a, b) => compareText(a.lesson_id, b.lesson_id)), malformed }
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
): LessonRecord[] {
  const out = lessons.map(item => ({ ...item, file_extensions: [...item.file_extensions] }))
  const known = out.find(item => item.signature === lesson.signature)
  if (known !== undefined) {
    known.occurrences += 1
    if (at > known.last_seen_at) known.last_seen_at = at
    known.last_mission_id = missionId
    return out
  }
  out.push({ ...lesson, file_extensions: [...lesson.file_extensions], occurrences: 1, first_seen_at: at, last_seen_at: at, last_mission_id: missionId })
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
      const merged = mergeLesson(readLessons(repoRoot).lessons, lesson, at, missionId)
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
// Rules for each capture point (pure, deterministic)

const RUNNER = /\b(vitest|jest|mocha|ava|pytest|phpunit|pest|rspec|go test|cargo test|node --test|npm (?:run )?test|artisan test|dotnet test)\b/

/** The anti-slack and verify stops, as lesson inputs. */
export function gateStopLesson(code: string, input: { verify_cmd: string; edit_targets: readonly string[]; mission_id: string; marker?: string; log_text?: string; exit_code?: number }): LessonInput | undefined {
  const ext = lessonExtensionsOf(input.edit_targets).join('/') || 'these'
  const runner = RUNNER.exec(input.verify_cmd)?.[1] ?? 'verify_cmd'
  const base = { edit_targets: input.edit_targets, mission_id: input.mission_id }
  switch (code) {
    case 'UNVERIFIED_FINAL_EDIT':
      return { ...base, category: 'anti_slack', trigger_code: code, rule_key: 'edit-after-verify', rule: 'Call run_verify after your LAST edit; DONE needs a passing verify on the final bytes.' }
    case 'VACUOUS_VERIFY_NO_TESTS':
      return { ...base, category: 'anti_slack', trigger_code: code, rule_key: runner, rule: `${runner} ran 0 tests: add a test at the task's test_seam that verify_cmd really runs before DONE.` }
    case 'UNFINISHED_STUB_MARKER': {
      const marker = (input.marker ?? 'TODO').replace(/[^A-Za-z ]/g, '').trim() || 'TODO'
      return { ...base, category: 'anti_slack', trigger_code: code, rule_key: marker, rule: `Never deliver ${marker} stubs in ${ext} files: finish the code or report NEED_CONTEXT.` }
    }
    case 'VERIFY_FAILED': {
      const kind = errorKindOf(input.log_text ?? '') ?? `exit ${input.exit_code ?? 1}`
      return { ...base, category: 'verify_failure', trigger_code: 'VERIFY_EXIT_NONZERO', rule_key: `${runner} ${kind}`, rule: `${runner} failed (${kind}) on ${ext} edits: run_verify after each edit and fix every failure before DONE.` }
    }
    default:
      return undefined
  }
}

/** The first error kind a log names (`TS2322`, `AssertionError`, `ParseError`, `undefined:`), if any. */
export function errorKindOf(text: string): string | undefined {
  const hit = /\b(TS\d{4,5}|E\d{4}|[A-Z][A-Za-z]*(?:Error|Exception)|undefined: \w+|cannot find (?:module|name|symbol)|syntax error)\b/.exec(text)
  return hit?.[1]?.replace(/^undefined: \w+$/, 'undefined name')
}

/** A NEED_CONTEXT escalation: which kind of file the plan left out, and where such files live. */
export function needContextLesson(input: { category: string; missing: readonly string[]; edit_targets: readonly string[]; mission_id: string }): LessonInput {
  const first = input.missing.map(spec => stripLineRange(spec.trim())).find(spec => spec !== '')
  const pattern = first === undefined ? 'unnamed files' : globOf(first)
  const ext = lessonExtensionsOf(input.edit_targets).join('/') || 'such'
  return {
    category: 'need_context',
    trigger_code: 'NEED_CONTEXT',
    edit_targets: input.edit_targets,
    mission_id: input.mission_id,
    rule_key: `${input.category} ${pattern}`,
    rule: `Workers on ${ext} tasks needed ${input.category.replace(/_/g, ' ')} files (${pattern}): list them in read_only_refs when planning.`,
  }
}

/** `src/types/user.ts` -> `src/types/*.ts`; `config.json` -> `*.json`. */
function globOf(path: string): string {
  const parts = path.split('/')
  const base = parts.pop() ?? path
  const dot = base.lastIndexOf('.')
  const ext = dot <= 0 ? '' : base.slice(dot)
  return `${parts.length === 0 ? '' : `${parts.slice(-2).join('/')}/`}*${ext}`
}

/** One failed spec id (OC-*, INV-*, PR-*) of a review, from its fix (or matrix evidence). */
export function specReviewLesson(input: { id: string; issue: string; edit_targets: readonly string[]; mission_id: string }): LessonInput {
  return {
    category: 'spec_review',
    trigger_code: input.id,
    edit_targets: input.edit_targets,
    mission_id: input.mission_id,
    rule_key: input.issue,
    rule: `Spec miss: ${input.issue.replace(/\s+/g, ' ').trim()}`,
  }
}

/** One standards finding of a review (`STD-<n>`). */
export function standardsReviewLesson(input: { index: number; finding: string; edit_targets: readonly string[]; mission_id: string }): LessonInput {
  return {
    category: 'standards_review',
    trigger_code: `STD-${input.index}`,
    edit_targets: input.edit_targets,
    mission_id: input.mission_id,
    rule_key: input.finding,
    rule: `Standards: ${input.finding.replace(/\s+/g, ' ').trim()}`,
  }
}
