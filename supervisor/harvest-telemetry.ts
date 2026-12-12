// The $0 multi-repo telemetry and eval harvester: finds cswarm telemetry and repo lessons in several
// repos (or `.swarm` backups), anonymizes and double-scrubs them, and stages merged outcome and
// lesson corpora, eval candidates and a cross-repo calibration report under `.eval-staging/` (0700
// dirs, 0600 files). It never
// calls a model, never touches the network, and never edits a skill, a policy or a committed eval.
//
//   harvest-telemetry [--repo <path>]... [--scan-root <dir>]... [--max-depth 3] [--out-dir <path>]
//                     [--min-samples 5] [--ignore-candidate <candidate_id>]... [--dry-run] [--json] [--strict]
//
// Exit 0: harvested (or nothing found). Exit 1: --strict and a quarantined leak or a malformed
// line, or an I/O failure. Exit 2: bad flags.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { validateEvalSuite, validateTelemetryOutcome } from '../shared/schemas'
import type { EvalCase, EvalSuite, TelemetryOutcome, WorkerTier } from '../shared/schemas'
import { netCacheRatioOf, warmReuseRatioOf } from '../shared/ui-state'
import { CSWARM_MOD_VERSION } from '../shared/version'
import { analyzeRows, loadPolicyFile, renderEstimatorMarkdown } from './analyze-telemetry'
import type { EstimatorReport, GroupMetrics, Proposal } from './analyze-telemetry'
import { TARGET_SKILLS, collectPromotions, suitesOf } from './promote-failure-to-eval'
import type { Promotion, TargetSkill } from './promote-failure-to-eval'
import { isLessonRecord, lessonIdOf, oneLineRule, parseLessons } from './lessons-store'
import type { LessonRecord } from './lessons-store'
import { findLeaksDeep, scrubContextFor, scrubDeep } from './scrub'
import { CswarmError, PLUGIN_ROOT, POLICY_PATH, errnoOf, errorJson, isEntryPoint, messageOf, sha256Hex, writeFileAtomic } from './support'
import { readTelemetryOutcomes } from './telemetry'

export const HARVEST_USAGE =
  'usage: harvest-telemetry [--repo <path>]... [--scan-root <dir>]... [--max-depth 3] [--out-dir <path>] [--min-samples 5] [--ignore-candidate <id>]... [--dry-run] [--json] [--strict]'

export const MANIFEST_SCHEMA_VERSION = 1
export const DEFAULT_MAX_DEPTH = 3
export const DEFAULT_HARVEST_MIN_SAMPLES = 5
export const DEFAULT_OUT_DIR = join(PLUGIN_ROOT, '.eval-staging')
/** Directories a scan never enters (dependency trees, builds, worktrees, our own staging). */
export const SKIP_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules', '.eval-staging', 'dist', 'build', 'coverage', 'vendor', '.next', 'target', '.swarm'])

export type CandidateStatus = 'pending_review' | 'promoted' | 'ignored'

export type HarvestOptions = {
  repos: string[]
  scanRoots: string[]
  maxDepth: number
  outDir: string
  minSamples: number
  ignoreCandidates: string[]
  dryRun: boolean
  json: boolean
  strict: boolean
  policyPath?: string
  /** Committed suites are read from `<skillsRoot>/<skill>/evals/evals.json`. */
  skillsRoot?: string
  now?: () => Date
}

// ---------------------------------------------------------------------------------------------
// Discovery

export type HarvestSource = {
  kind: 'repo' | 'backup'
  /** Real path of the repo root (kind repo) or of the backup directory (kind backup). Never staged. */
  root: string
  /** The directory that plays `.swarm`: `<root>/.swarm`, or the backup itself. */
  swarmDir: string
  /** `<swarmDir>/telemetry/outcomes.jsonl`, when it exists. */
  telemetryPath?: string
  /** `<swarmDir>/lessons.jsonl`, when it exists. */
  lessonsPath?: string
  repo_tag: string
}

export type DiscoveryStats = { dirs_scanned: number; symlinks_skipped: number; unreadable_dirs: number; skipped_dirs: number; repos_without_telemetry: number }

export function repoTagOf(realPath: string): string {
  return `repo_${sha256Hex(realPath).slice(0, 10)}`
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** The telemetry and lessons files of a directory that plays `.swarm` (either may be absent). */
function swarmFilesOf(swarmDir: string): Pick<HarvestSource, 'telemetryPath' | 'lessonsPath'> {
  const telemetry = join(swarmDir, 'telemetry', 'outcomes.jsonl')
  const lessons = join(swarmDir, 'lessons.jsonl')
  return { ...(isFile(telemetry) ? { telemetryPath: telemetry } : {}), ...(isFile(lessons) ? { lessonsPath: lessons } : {}) }
}

/**
 * The source at `dir`, if any: a repo whose `.swarm/` holds `telemetry/outcomes.jsonl` or
 * `lessons.jsonl`, or a `.swarm` backup holding either. A bare `lessons.jsonl` only marks a backup
 * next to another `.swarm` marker (`telemetry/`, `receipt.key`, `archive/`, `board.json`).
 */
export function sourceAt(dir: string): HarvestSource | undefined {
  let root: string
  try {
    root = realpathSync(dir)
  } catch {
    return undefined
  }
  const repoFiles = swarmFilesOf(join(root, '.swarm'))
  if (repoFiles.telemetryPath !== undefined || repoFiles.lessonsPath !== undefined) return { kind: 'repo', root, swarmDir: join(root, '.swarm'), ...repoFiles, repo_tag: repoTagOf(root) }
  const backupFiles = swarmFilesOf(root)
  const looksLikeSwarm = isDir(join(root, 'telemetry')) || isFile(join(root, 'receipt.key')) || isDir(join(root, 'archive')) || isDir(join(root, 'history')) || isFile(join(root, 'board.json'))
  if (backupFiles.telemetryPath !== undefined || (backupFiles.lessonsPath !== undefined && looksLikeSwarm)) return { kind: 'backup', root, swarmDir: root, ...backupFiles, repo_tag: repoTagOf(root) }
  return undefined
}

/**
 * Explicit `--repo` paths plus a bounded walk of every `--scan-root` (depth 0 is the root itself).
 * Symlinks are never followed (lstat), unreadable directories are counted and skipped, and a
 * backup's own subtree (its worktrees included) is not entered.
 */
export function discoverSources(repos: readonly string[], scanRoots: readonly string[], maxDepth: number): { sources: HarvestSource[]; stats: DiscoveryStats } {
  const stats: DiscoveryStats = { dirs_scanned: 0, symlinks_skipped: 0, unreadable_dirs: 0, skipped_dirs: 0, repos_without_telemetry: 0 }
  const byRoot = new Map<string, HarvestSource>()
  const add = (source: HarvestSource): void => {
    if (!byRoot.has(source.root)) byRoot.set(source.root, source)
  }
  for (const repo of repos) {
    const source = sourceAt(resolve(repo))
    if (source === undefined) stats.repos_without_telemetry++
    else add(source)
  }
  for (const scanRoot of scanRoots) {
    let start: string
    try {
      start = realpathSync(resolve(scanRoot))
    } catch {
      stats.unreadable_dirs++
      continue
    }
    const queue: { dir: string; depth: number }[] = [{ dir: start, depth: 0 }]
    while (queue.length > 0) {
      const { dir, depth } = queue.shift() as { dir: string; depth: number }
      stats.dirs_scanned++
      const source = sourceAt(dir)
      if (source !== undefined) add(source)
      if (source?.kind === 'backup' || depth >= maxDepth) continue
      let entries: import('node:fs').Dirent[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        stats.unreadable_dirs++
        continue
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const path = join(dir, entry.name)
        let kind: import('node:fs').Stats
        try {
          kind = lstatSync(path)
        } catch {
          stats.unreadable_dirs++
          continue
        }
        if (kind.isSymbolicLink()) {
          stats.symlinks_skipped++
          continue
        }
        if (!kind.isDirectory()) continue
        if (SKIP_DIRS.has(entry.name)) {
          stats.skipped_dirs++
          continue
        }
        queue.push({ dir: path, depth: depth + 1 })
      }
    }
  }
  const sources = [...byRoot.values()].sort((a, b) => (a.repo_tag < b.repo_tag ? -1 : a.repo_tag > b.repo_tag ? 1 : 0))
  return { sources, stats }
}

// ---------------------------------------------------------------------------------------------
// Staging state

export type CandidateEntry = { status: CandidateStatus; skill: TargetSkill | null; eval_name: string | null; first_seen_at: string; updated_at: string }

export type RepoStats = { kind: 'repo' | 'backup'; outcomes_contributed: number; last_rows_read: number; last_malformed_lines: number; last_seen_at: string }

export type HarvestManifest = {
  schema_version: number
  generator: string
  last_harvest_at: string
  harvest_count: number
  repos: Record<string, RepoStats>
  outcome_ids: string[]
  candidate_status: Record<string, CandidateEntry>
  /**
   * Lesson occurrences already merged, per source lesson (`lk_` + sha256 of its raw signature and
   * first_seen_at: one lesson in a repo and in its `.swarm` backup is one key). A re-run adds only
   * the delta above the recorded count, so harvesting twice never double counts.
   */
  lesson_counts?: Record<string, number>
}

/** One merged, anonymized repo lesson in `corpus/lessons.merged.jsonl`. */
export type MergedLesson = Omit<LessonRecord, 'last_mission_id' | 'seen'> & { repo_tags: string[] }

export type CorpusLine = { outcome_id: string; repo_tag: string; outcome: TelemetryOutcome }

function emptyManifest(): HarvestManifest {
  return { schema_version: MANIFEST_SCHEMA_VERSION, generator: `cswarm-mod ${CSWARM_MOD_VERSION}`, last_harvest_at: '', harvest_count: 0, repos: {}, outcome_ids: [], candidate_status: {} }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined
    throw new CswarmError('IO_ERROR', `cannot read ${basename(path)} in the staging directory: ${messageOf(error)}`)
  }
}

export function readManifest(outDir: string): HarvestManifest {
  const raw = readJson(join(outDir, 'manifest.json'))
  if (raw === undefined) return emptyManifest()
  const m = raw as Partial<HarvestManifest>
  if (m.schema_version !== MANIFEST_SCHEMA_VERSION || !Array.isArray(m.outcome_ids) || typeof m.candidate_status !== 'object' || m.candidate_status === null) {
    throw new CswarmError('INVALID_STAGING', `manifest.json is not a schema ${MANIFEST_SCHEMA_VERSION} harvest manifest; move the staging directory aside`)
  }
  return { ...emptyManifest(), ...m, repos: m.repos ?? {}, outcome_ids: m.outcome_ids, candidate_status: m.candidate_status } as HarvestManifest
}

export function readLessonCorpus(outDir: string): Map<string, MergedLesson> {
  let text: string
  try {
    text = readFileSync(join(outDir, 'corpus', 'lessons.merged.jsonl'), 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return new Map()
    throw new CswarmError('IO_ERROR', `cannot read the staged lessons corpus: ${messageOf(error)}`)
  }
  const out = new Map<string, MergedLesson>()
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as MergedLesson
      const { repo_tags: tags, ...rest } = parsed
      if (Array.isArray(tags) && tags.every(tag => typeof tag === 'string') && isLessonRecord({ ...rest, last_mission_id: 'merged' })) out.set(parsed.signature, parsed)
    } catch {
      // A malformed staged line is rebuilt from the next source that still has it.
    }
  }
  return out
}

/** A lesson as it may leave the repo: every string scrubbed, its id re-derived from the scrubbed signature, no mission id. */
export function anonymizeLesson(lesson: LessonRecord, context: ReturnType<typeof scrubContextFor>, repoTag: string): MergedLesson {
  const scrubbed = scrubDeep(lesson, context)
  const signature = scrubbed.signature
  return {
    lesson_id: lessonIdOf(signature),
    signature,
    category: lesson.category,
    trigger_code: scrubbed.trigger_code,
    file_extensions: [...lesson.file_extensions],
    rule: oneLineRule(scrubbed.rule),
    occurrences: lesson.occurrences,
    first_seen_at: lesson.first_seen_at,
    last_seen_at: lesson.last_seen_at,
    repo_tags: [repoTag],
  }
}

export function lessonKeyOf(lesson: Pick<LessonRecord, 'signature' | 'first_seen_at'>): string {
  return `lk_${sha256Hex(`${lesson.signature}|${lesson.first_seen_at}`).slice(0, 24)}`
}

export function readCorpus(outDir: string): { lines: CorpusLine[]; malformed: number } {
  let text: string
  try {
    text = readFileSync(join(outDir, 'corpus', 'outcomes.merged.jsonl'), 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return { lines: [], malformed: 0 }
    throw new CswarmError('IO_ERROR', `cannot read the staged corpus: ${messageOf(error)}`)
  }
  const lines: CorpusLine[] = []
  let malformed = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as CorpusLine
      if (typeof parsed.outcome_id === 'string' && typeof parsed.repo_tag === 'string' && validateTelemetryOutcome(parsed.outcome).ok) lines.push(parsed)
      else malformed++
    } catch {
      malformed++
    }
  }
  return { lines, malformed }
}

function readStagedSuite(outDir: string, skill: TargetSkill): EvalSuite | undefined {
  const raw = readJson(join(outDir, 'candidates', `${skill}.candidates.json`))
  if (raw === undefined) return undefined
  const check = validateEvalSuite(raw)
  return check.ok ? check.value : undefined
}

function readCommittedSuite(skillsRoot: string, skill: TargetSkill): EvalSuite | undefined {
  try {
    const check = validateEvalSuite(JSON.parse(readFileSync(join(skillsRoot, skill, 'evals', 'evals.json'), 'utf8')) as unknown)
    return check.ok ? check.value : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------------------------
// Anonymization

/** Stable across sources: one attempt in a repo and in its `.swarm` backup is one outcome. */
export function outcomeIdOf(row: Pick<TelemetryOutcome, 'record_id' | 'git_head' | 'ts'>): string {
  return `out_${sha256Hex(`${row.record_id}|${row.git_head}|${row.ts}`).slice(0, 24)}`
}

export function candidateIdOf(signature: string): string {
  return `cand_${sha256Hex(signature).slice(0, 16)}`
}

/** A scrubbed copy of a row whose git_head is replaced by its sha256 (still a valid 64-hex commit id). */
export function anonymizeRow(row: TelemetryOutcome, context: ReturnType<typeof scrubContextFor>): TelemetryOutcome {
  const scrubbed = scrubDeep(row, context)
  return { ...scrubbed, git_head: sha256Hex(`cswarm-harvest:${row.git_head}`) }
}

/** Later flushes of one attempt carry the review verdict: they replace an earlier SKIPPED copy. */
function finality(row: TelemetryOutcome): number {
  return (row.review.opus_verdict === 'SKIPPED' ? 0 : 2) + (row.turn1_actual_tokens === undefined ? 0 : 1)
}

// ---------------------------------------------------------------------------------------------
// Calibration

export type TierCache = { tier: WorkerTier; attempts: number; fresh_input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; warm_reuse_pct: number; net_cache_pct: number }

export type CalibrationReport = {
  schema_version: number
  generated_at: string
  outcomes: number
  repos: number
  min_samples: number
  policy_hash: string
  groups: GroupMetrics[]
  estimator: EstimatorReport
  tier_cache: TierCache[]
  /** Read-only recommendations: never applied to budget-policy.json. */
  proposals: Proposal[]
}

const pct1 = (ratio: number): number => Math.round(ratio * 1000) / 10

export function tierCacheOf(rows: readonly TelemetryOutcome[]): TierCache[] {
  const out: TierCache[] = []
  for (const tier of ['haiku', 'sonnet'] as const) {
    const list = rows.filter(row => row.tier === tier)
    if (list.length === 0) continue
    const freshInput = list.reduce((sum, row) => sum + row.actual.fresh_input_tokens, 0)
    const cacheRead = list.reduce((sum, row) => sum + row.actual.cache_read_input_tokens, 0)
    const cacheWrite = list.reduce((sum, row) => sum + row.actual.cache_creation_input_tokens, 0)
    out.push({
      tier,
      attempts: list.length,
      fresh_input_tokens: freshInput,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
      warm_reuse_pct: pct1(warmReuseRatioOf({ freshInput, cacheRead })),
      net_cache_pct: pct1(netCacheRatioOf({ freshInput, cacheRead, cacheWrite })),
    })
  }
  return out
}

export function calibrate(lines: readonly CorpusLine[], policyPath: string, minSamples: number, generatedAt: string): CalibrationReport {
  const rows = lines.map(line => line.outcome)
  const { policy, hash } = loadPolicyFile(policyPath)
  const { groups, proposals, estimator } = analyzeRows(rows, policy, hash, minSamples)
  return {
    schema_version: 1,
    generated_at: generatedAt,
    outcomes: rows.length,
    repos: new Set(lines.map(line => line.repo_tag)).size,
    min_samples: minSamples,
    policy_hash: hash,
    groups,
    estimator,
    tier_cache: tierCacheOf(rows),
    proposals,
  }
}

export function renderCalibrationMarkdown(report: CalibrationReport): string {
  const lines = ['# cswarm cross-repo calibration', '', `Generated ${report.generated_at}: ${report.outcomes} outcome(s) from ${report.repos} anonymous repo(s); min samples ${report.min_samples}; policy ${report.policy_hash.slice(0, 12)}.`, '']
  lines.push('## Groups', '', '| skill | tier | n | confidence | p50 peak | p95 peak | soft breach | NEED_CONTEXT | >95k | triggers |', '|---|---|---|---|---|---|---|---|---|---|')
  for (const g of report.groups) {
    const triggers = [...g.triggers, ...g.suppressed_triggers.map(id => `(${id})`)].join(' ') || '-'
    lines.push(`| ${g.skill_version} | ${g.tier} | ${g.n} | ${g.sample_confidence} | ${g.p50_peak_context} | ${g.p95_peak_context} | ${pct1(g.soft_cap_breach_rate)}% | ${pct1(g.need_context_rate)}% | ${g.haiku_over_95k_count} | ${triggers} |`)
  }
  lines.push('', ...renderEstimatorMarkdown(report.estimator), '', '## Tier cache (Warm Reuse % / Net Cache %)', '')
  if (report.tier_cache.length === 0) lines.push('No worker attempts.')
  for (const t of report.tier_cache) lines.push(`- ${t.tier}: ${t.attempts} attempt(s), Warm ${t.warm_reuse_pct}% / Net ${t.net_cache_pct}% (fresh ${t.fresh_input_tokens}, read ${t.cache_read_input_tokens}, write ${t.cache_creation_input_tokens})`)
  lines.push('', '## budget-policy.json recommendations (read-only: review, then edit by hand)', '')
  if (report.proposals.length === 0) lines.push('None.')
  for (const p of report.proposals) {
    lines.push(`### ${p.trigger} · ${p.tier} · ${p.target}`, '', p.rationale, '', ...p.recommendations.map(item => `- ${item}`), '')
    if (p.unified_diff !== '') lines.push('```diff', p.unified_diff.trimEnd(), '```', '')
  }
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------------------------
// The harvest

export type SourceReport = {
  repo_tag: string
  kind: 'repo' | 'backup'
  rows_read: number
  malformed_lines: number
  new_outcomes: number
  updated_outcomes: number
  duplicate_outcomes: number
  lessons_read: number
  lessons_malformed: number
  unreadable: boolean
}

export type HarvestReport = {
  ok: boolean
  dry_run: boolean
  out_dir: string
  sources: SourceReport[]
  discovery: DiscoveryStats
  outcomes: { read: number; new: number; updated: number; duplicates: number; malformed_lines: number; invalid_after_scrub: number; corpus_total: number }
  /** new: signatures first merged; updated: occurrences added to a merged one; duplicates: nothing new. */
  lessons: { read: number; new: number; updated: number; duplicates: number; occurrences_added: number; malformed_lines: number; corpus_total: number }
  candidates: { new: number; duplicates: number; already_committed: number; ignored_skipped: number; pending_total: number; newly_ignored: string[]; by_skill: Partial<Record<TargetSkill, number>> }
  quarantined_leak_count: number
  quarantined_leak_kinds: string[]
  calibration: { outcomes: number; groups: number; ratio_samples: number; legacy_rows: number; findings: string[]; proposals: number; tier_cache: string[] }
  written: string[]
}

function mkdirPrivate(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if ((statSync(dir).mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
}

function assertSafeOutDir(outDir: string): void {
  const target = resolve(outDir)
  const skills = resolve(PLUGIN_ROOT, 'skills')
  if (target === skills || target.startsWith(`${skills}${sep}`) || target === resolve(PLUGIN_ROOT)) {
    throw new CswarmError('USAGE', `--out-dir may not be the plugin root or point into its skills: ${target}`)
  }
}

export function harvest(options: HarvestOptions): HarvestReport {
  const outDir = resolve(options.outDir)
  assertSafeOutDir(outDir)
  const now = (options.now ?? (() => new Date()))().toISOString()
  const skillsRoot = options.skillsRoot ?? join(PLUGIN_ROOT, 'skills')
  const manifest = readManifest(outDir)
  const corpus = readCorpus(outDir)
  const byId = new Map(corpus.lines.map(line => [line.outcome_id, line] as const))
  const knownIds = new Set([...manifest.outcome_ids, ...byId.keys()])
  const mergedLessons = readLessonCorpus(outDir)
  const lessonCounts: Record<string, number> = { ...(manifest.lesson_counts ?? {}) }
  const lessonTally = { new: 0, updated: 0, duplicates: 0, occurrences_added: 0 }
  const { sources, stats } = discoverSources(options.repos, options.scanRoots, options.maxDepth)

  let quarantined = 0
  const leakKinds = new Set<string>()
  let invalidAfterScrub = 0
  const sourceReports: SourceReport[] = []
  const promotions: (Promotion & { repo_tag: string })[] = []

  for (const source of sources) {
    const report: SourceReport = {
      repo_tag: source.repo_tag,
      kind: source.kind,
      rows_read: 0,
      malformed_lines: 0,
      new_outcomes: 0,
      updated_outcomes: 0,
      duplicate_outcomes: 0,
      lessons_read: 0,
      lessons_malformed: 0,
      unreadable: false,
    }
    sourceReports.push(report)
    const context = scrubContextFor(source.root, { swarmDir: source.swarmDir, username: true, extraRoots: source.kind === 'backup' ? [dirname(source.root)] : [] })
    const extras = { ...(context.username === undefined ? {} : { username: context.username }), literals: [source.root] }
    if (source.lessonsPath !== undefined) {
      let parsed: ReturnType<typeof parseLessons> | undefined
      try {
        parsed = parseLessons(readFileSync(source.lessonsPath, 'utf8'))
      } catch {
        report.unreadable = true
      }
      report.lessons_read = parsed?.lessons.length ?? 0
      report.lessons_malformed = parsed?.malformed ?? 0
      for (const lesson of parsed?.lessons ?? []) {
        const line = anonymizeLesson(lesson, context, source.repo_tag)
        const leaks = findLeaksDeep(line, extras)
        if (leaks.length > 0) {
          quarantined++
          for (const kind of leaks) leakKinds.add(`lesson:${kind}`)
          continue
        }
        const key = lessonKeyOf(lesson)
        const before = lessonCounts[key] ?? 0
        const delta = Math.max(0, lesson.occurrences - before)
        lessonCounts[key] = Math.max(before, lesson.occurrences)
        const merged = mergedLessons.get(line.signature)
        if (merged === undefined) {
          mergedLessons.set(line.signature, { ...line, occurrences: Math.max(1, delta) })
          lessonTally.new++
          lessonTally.occurrences_added += delta
          continue
        }
        if (delta === 0) {
          lessonTally.duplicates++
          continue
        }
        merged.occurrences += delta
        if (line.first_seen_at < merged.first_seen_at) merged.first_seen_at = line.first_seen_at
        if (line.last_seen_at > merged.last_seen_at) {
          merged.last_seen_at = line.last_seen_at
          merged.rule = line.rule
        }
        if (!merged.repo_tags.includes(source.repo_tag)) merged.repo_tags = [...merged.repo_tags, source.repo_tag].sort()
        lessonTally.updated++
        lessonTally.occurrences_added += delta
      }
    }
    if (source.telemetryPath === undefined) continue
    let read: ReturnType<typeof readTelemetryOutcomes>
    try {
      read = readTelemetryOutcomes(source.telemetryPath)
    } catch {
      report.unreadable = true
      continue
    }
    report.rows_read = read.rows.length
    report.malformed_lines = read.malformed_lines
    for (const row of read.rows) {
      const id = outcomeIdOf(row)
      const outcome = anonymizeRow(row, context)
      const line: CorpusLine = { outcome_id: id, repo_tag: source.repo_tag, outcome }
      const leaks = findLeaksDeep(line, extras)
      if (leaks.length > 0) {
        quarantined++
        for (const kind of leaks) leakKinds.add(kind)
        continue
      }
      if (!validateTelemetryOutcome(outcome).ok) {
        invalidAfterScrub++
        continue
      }
      const existing = byId.get(id)
      if (existing === undefined && !knownIds.has(id)) {
        byId.set(id, line)
        knownIds.add(id)
        report.new_outcomes++
      } else if (existing !== undefined && finality(outcome) > finality(existing.outcome)) {
        byId.set(id, { ...line, repo_tag: existing.repo_tag })
        report.updated_outcomes++
      } else {
        report.duplicate_outcomes++
      }
    }
    const collected = collectPromotions(read.rows, { swarmDir: source.swarmDir, context })
    for (const promotion of collected.promotions) {
      const leaks = findLeaksDeep(promotion.draft, extras)
      if (leaks.length > 0) {
        quarantined++
        for (const kind of leaks) leakKinds.add(kind)
        continue
      }
      promotions.push({ ...promotion, repo_tag: source.repo_tag })
    }
  }

  // Candidates: dedup against this pass, the manifest (pending, promoted or ignored) and the committed suites.
  const status = structuredClone(manifest.candidate_status)
  const newlyIgnored: string[] = []
  for (const id of options.ignoreCandidates) {
    const entry = status[id]
    if (entry?.status === 'ignored') continue
    status[id] = entry === undefined ? { status: 'ignored', skill: null, eval_name: null, first_seen_at: now, updated_at: now } : { ...entry, status: 'ignored', updated_at: now }
    newlyIgnored.push(id)
  }
  const committed = new Map<TargetSkill, { names: Set<string>; prompts: Set<string> }>()
  for (const skill of TARGET_SKILLS) {
    const suite = readCommittedSuite(skillsRoot, skill)
    committed.set(skill, { names: new Set(suite?.evals.map(item => item.name) ?? []), prompts: new Set(suite?.evals.map(item => item.prompt) ?? []) })
  }
  type Pending = { id: string; skill: TargetSkill; skill_version: string; draft: Omit<EvalCase, 'id'> }
  const pending = new Map<TargetSkill, Pending[]>()
  for (const skill of TARGET_SKILLS) {
    const staged = readStagedSuite(outDir, skill)
    const list: Pending[] = []
    for (const item of staged?.evals ?? []) {
      const found = Object.entries(status).find(([, entry]) => entry.skill === skill && entry.eval_name === item.name && entry.status === 'pending_review')
      if (found === undefined) continue
      const { id: _id, ...draft } = item
      list.push({ id: found[0], skill, skill_version: staged?.metadata.skill_version ?? '0.1.0', draft })
    }
    pending.set(skill, list)
  }
  let candNew = 0
  let candDup = 0
  let candCommitted = 0
  let candIgnored = 0
  for (const promotion of promotions) {
    const id = candidateIdOf(promotion.signature)
    const entry = status[id]
    if (entry !== undefined) {
      if (entry.status === 'ignored') candIgnored++
      else candDup++
      continue
    }
    const known = committed.get(promotion.skill)
    if (known !== undefined && (known.names.has(promotion.draft.name) || known.prompts.has(promotion.draft.prompt))) {
      status[id] = { status: 'promoted', skill: promotion.skill, eval_name: promotion.draft.name, first_seen_at: now, updated_at: now }
      candCommitted++
      continue
    }
    const list = pending.get(promotion.skill) as Pending[]
    let name = promotion.draft.name
    if (list.some(item => item.draft.name === name)) name = `${name}-${id.slice(5, 11)}`
    list.push({ id, skill: promotion.skill, skill_version: promotion.skill_version, draft: { ...promotion.draft, name } })
    status[id] = { status: 'pending_review', skill: promotion.skill, eval_name: name, first_seen_at: now, updated_at: now }
    candNew++
  }
  // Ignored candidates leave the staged suites.
  for (const [skill, list] of pending) pending.set(skill, list.filter(item => status[item.id]?.status === 'pending_review'))

  const lines = [...byId.values()].sort((a, b) => (a.outcome.ts < b.outcome.ts ? -1 : a.outcome.ts > b.outcome.ts ? 1 : a.outcome_id < b.outcome_id ? -1 : a.outcome_id > b.outcome_id ? 1 : 0))
  const calibration = calibrate(lines, options.policyPath ?? POLICY_PATH, options.minSamples, now)
  const suites = suitesOf([...pending.values()].flat())
  const nextManifest: HarvestManifest = {
    schema_version: MANIFEST_SCHEMA_VERSION,
    generator: `cswarm-mod ${CSWARM_MOD_VERSION}`,
    last_harvest_at: now,
    harvest_count: manifest.harvest_count + 1,
    repos: { ...manifest.repos },
    outcome_ids: [...knownIds].sort(),
    candidate_status: Object.fromEntries(Object.entries(status).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    lesson_counts: Object.fromEntries(Object.entries(lessonCounts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  }
  const lessonLines = [...mergedLessons.values()].sort((a, b) => (a.lesson_id < b.lesson_id ? -1 : a.lesson_id > b.lesson_id ? 1 : a.signature < b.signature ? -1 : 1))
  for (const source of sourceReports) {
    const before = nextManifest.repos[source.repo_tag]
    nextManifest.repos[source.repo_tag] = {
      kind: source.kind,
      outcomes_contributed: (before?.outcomes_contributed ?? 0) + source.new_outcomes,
      last_rows_read: source.rows_read,
      last_malformed_lines: source.malformed_lines,
      last_seen_at: now,
    }
  }

  // Pass 2 over everything about to be staged: one leak and that file is not written.
  const files: [string, string][] = [
    ['manifest.json', `${JSON.stringify(nextManifest, null, 2)}\n`],
    [join('corpus', 'outcomes.merged.jsonl'), lines.map(line => `${canonicalJson(line)}\n`).join('')],
    [join('corpus', 'lessons.merged.jsonl'), lessonLines.map(line => `${canonicalJson(line)}\n`).join('')],
    [join('calibration', 'calibration-report.json'), `${JSON.stringify(calibration, null, 2)}\n`],
    [join('calibration', 'calibration-report.md'), renderCalibrationMarkdown(calibration)],
    ...TARGET_SKILLS.filter(skill => suites[skill] !== undefined).map(skill => [join('candidates', `${skill}.candidates.json`), `${JSON.stringify(suites[skill], null, 2)}\n`] as [string, string]),
  ]
  const verified: [string, string][] = []
  const username = scrubContextFor(PLUGIN_ROOT, { username: true }).username
  for (const [path, text] of files) {
    const leaks = findLeaksDeep(text, { ...(username === undefined ? {} : { username }), literals: sources.map(source => source.root) })
    if (leaks.length > 0) {
      quarantined++
      for (const kind of leaks) leakKinds.add(`${path}:${kind}`)
      continue
    }
    verified.push([path, text])
  }

  // Any file-level leak stops every write: the staging directory is never left half updated.
  const blocked = verified.length !== files.length
  const written: string[] = []
  if (!options.dryRun && !blocked) {
    mkdirPrivate(outDir)
    for (const sub of ['corpus', 'candidates', 'calibration']) mkdirPrivate(join(outDir, sub))
    for (const [path, text] of verified) {
      writeFileAtomic(join(outDir, path), text, 0o600)
      written.push(path)
    }
    // A skill with no pending candidate left keeps no stale file.
    for (const skill of TARGET_SKILLS) {
      if (suites[skill] !== undefined) continue
      const stale = join(outDir, 'candidates', `${skill}.candidates.json`)
      if (existsSync(stale)) rmSync(stale)
    }
  }

  const totalMalformed = sourceReports.reduce((sum, item) => sum + item.malformed_lines + item.lessons_malformed, 0)
  const sum = (key: 'rows_read' | 'new_outcomes' | 'updated_outcomes' | 'duplicate_outcomes' | 'lessons_read' | 'lessons_malformed') => sourceReports.reduce((acc, item) => acc + item[key], 0)
  const byPending = Object.fromEntries(TARGET_SKILLS.filter(skill => suites[skill] !== undefined).map(skill => [skill, suites[skill]?.evals.length ?? 0])) as Partial<Record<TargetSkill, number>>
  return {
    ok: !(options.strict && (quarantined > 0 || totalMalformed > 0)),
    dry_run: options.dryRun,
    out_dir: outDir,
    sources: sourceReports,
    discovery: stats,
    outcomes: {
      read: sum('rows_read'),
      new: sum('new_outcomes'),
      updated: sum('updated_outcomes'),
      duplicates: sum('duplicate_outcomes'),
      malformed_lines: sourceReports.reduce((acc, item) => acc + item.malformed_lines, 0),
      invalid_after_scrub: invalidAfterScrub,
      corpus_total: lines.length,
    },
    lessons: { read: sum('lessons_read'), ...lessonTally, malformed_lines: sum('lessons_malformed'), corpus_total: lessonLines.length },
    candidates: { new: candNew, duplicates: candDup, already_committed: candCommitted, ignored_skipped: candIgnored, pending_total: Object.values(byPending).reduce((a, b) => a + (b ?? 0), 0), newly_ignored: newlyIgnored, by_skill: byPending },
    quarantined_leak_count: quarantined,
    quarantined_leak_kinds: [...leakKinds].sort(),
    calibration: {
      outcomes: calibration.outcomes,
      groups: calibration.groups.length,
      ratio_samples: calibration.estimator.ratio_samples,
      legacy_rows: calibration.estimator.legacy_rows,
      findings: calibration.estimator.findings.map(finding => `${finding.trigger} ${finding.group}`),
      proposals: calibration.proposals.length,
      tier_cache: calibration.tier_cache.map(t => `${t.tier} Warm ${t.warm_reuse_pct}% / Net ${t.net_cache_pct}%`),
    },
    written,
  }
}

export function renderHarvestSummary(report: HarvestReport, cwd = process.cwd()): string {
  const shown = relative(cwd, report.out_dir) || '.'
  const o = report.outcomes
  const c = report.candidates
  const k = report.calibration
  const lines = [
    `cswarm telemetry harvest${report.dry_run ? ' (dry run: nothing written)' : ''} -> ${shown.startsWith('..') ? report.out_dir : shown}`,
    `sources: ${report.sources.length} (${report.sources.map(s => `${s.repo_tag} ${s.kind} ${s.rows_read} rows ${s.lessons_read} lessons${s.unreadable ? ' UNREADABLE' : ''}`).join(', ') || 'none'})`,
    `discovery: ${report.discovery.dirs_scanned} dirs scanned, ${report.discovery.symlinks_skipped} symlinks skipped, ${report.discovery.skipped_dirs} excluded, ${report.discovery.unreadable_dirs} unreadable, ${report.discovery.repos_without_telemetry} --repo without telemetry`,
    `outcomes: read ${o.read}, new ${o.new}, updated ${o.updated}, duplicates ${o.duplicates}, malformed ${o.malformed_lines}, invalid after scrub ${o.invalid_after_scrub}; corpus ${o.corpus_total}`,
    `lessons: read ${report.lessons.read}, new ${report.lessons.new}, updated ${report.lessons.updated} (+${report.lessons.occurrences_added} occurrences), duplicates ${report.lessons.duplicates}, malformed ${report.lessons.malformed_lines}; corpus ${report.lessons.corpus_total}`,
    `candidates: new ${c.new}, duplicates ${c.duplicates}, already committed ${c.already_committed}, ignored ${c.ignored_skipped}; pending ${c.pending_total}${c.newly_ignored.length === 0 ? '' : `; newly ignored ${c.newly_ignored.join(', ')}`}`,
    `leaks quarantined: ${report.quarantined_leak_count}${report.quarantined_leak_kinds.length === 0 ? '' : ` (${report.quarantined_leak_kinds.join(', ')})`}`,
    `calibration: ${k.outcomes} outcomes, ${k.groups} groups, ratio_samples ${k.ratio_samples} (${k.legacy_rows} legacy), ${k.proposals} policy proposals${k.findings.length === 0 ? '' : `; ${k.findings.join('; ')}`}`,
    `tier cache: ${k.tier_cache.join('; ') || 'none'}`,
    `written: ${report.written.length === 0 ? 'nothing' : report.written.join(', ')}`,
    report.ok ? 'harvest ok' : 'harvest FAILED (--strict: leaks quarantined or malformed lines)',
  ]
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------------------------
// CLI

export function parseHarvestArgs(argv: readonly string[]): HarvestOptions {
  const options: HarvestOptions = { repos: [], scanRoots: [], maxDepth: DEFAULT_MAX_DEPTH, outDir: DEFAULT_OUT_DIR, minSamples: DEFAULT_HARVEST_MIN_SAMPLES, ignoreCandidates: [], dryRun: false, json: false, strict: false }
  const single = new Set<string>()
  const intOf = (flag: string, value: string, min: number): number => {
    const n = Number(value)
    if (!Number.isSafeInteger(n) || n < min) throw new CswarmError('USAGE', `${flag} must be an integer >= ${min}`)
    return n
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string
    if (flag === '--dry-run' || flag === '--json' || flag === '--strict') {
      if (single.has(flag)) throw new CswarmError('USAGE', `${flag} given twice`)
      single.add(flag)
      if (flag === '--dry-run') options.dryRun = true
      else if (flag === '--json') options.json = true
      else options.strict = true
      continue
    }
    if (!['--repo', '--scan-root', '--max-depth', '--out-dir', '--min-samples', '--ignore-candidate', '--policy'].includes(flag)) throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(flag)}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new CswarmError('USAGE', `${flag} needs a value`)
    i++
    if (flag === '--repo') options.repos.push(value)
    else if (flag === '--scan-root') options.scanRoots.push(value)
    else if (flag === '--ignore-candidate') {
      if (!/^cand_[0-9a-f]{16}$/.test(value)) throw new CswarmError('USAGE', `--ignore-candidate takes a candidate id (cand_ + 16 hex), got ${JSON.stringify(value)}`)
      options.ignoreCandidates.push(value)
    } else {
      if (single.has(flag)) throw new CswarmError('USAGE', `${flag} given twice`)
      single.add(flag)
      if (flag === '--max-depth') options.maxDepth = intOf(flag, value, 0)
      else if (flag === '--min-samples') options.minSamples = intOf(flag, value, 1)
      else if (flag === '--out-dir') options.outDir = value
      else options.policyPath = value
    }
  }
  if (options.repos.length === 0 && options.scanRoots.length === 0 && options.ignoreCandidates.length === 0) throw new CswarmError('USAGE', 'give at least one --repo or --scan-root (or --ignore-candidate)')
  return options
}

export async function main(argv: readonly string[]): Promise<number> {
  let options: HarvestOptions
  try {
    options = parseHarvestArgs(argv)
    assertSafeOutDir(options.outDir)
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    process.stderr.write(`${HARVEST_USAGE}\n`)
    return 2
  }
  try {
    const report = harvest(options)
    process.stdout.write(options.json ? `${canonicalJson(report)}\n` : renderHarvestSummary(report))
    return report.ok ? 0 : 1
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    return 1
  }
}

if (isEntryPoint(import.meta.url, ['harvest-telemetry'])) {
  process.exitCode = await main(process.argv.slice(2))
}
