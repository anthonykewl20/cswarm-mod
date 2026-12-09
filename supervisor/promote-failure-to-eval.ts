// The failure-to-eval promoter: turns failed or risky attempts in `.swarm/telemetry/outcomes.jsonl`
// into skill-creator-compatible eval cases, routed to the skill that should have prevented them,
// deduplicated, and scrubbed of secrets and machine paths. It prints (or writes to --out) new eval
// cases; it never edits a committed `skills/*/evals/evals.json`.
//
//   promote-failure-to-eval --repo <path> [--telemetry <jsonl-path>]
//                           [--skill task-budgeting|board-orchestration|intent-triage|all] [--out <json-path>]
import { readFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { stripLineRange, validateEvalSuite } from '../shared/schemas'
import type { EvalCase, EvalSuite, TelemetryOutcome } from '../shared/schemas'
import { CswarmError, PLUGIN_ROOT, errorJson, isEntryPoint, writeFileAtomic } from './support'
import { scrubContextFor, scrubDeep } from './scrub'
import type { ScrubContext } from './scrub'
import { outcomesPath, readTelemetryOutcomes } from './telemetry'

export const PROMOTE_USAGE = 'usage: promote-failure-to-eval --repo <path> [--telemetry <jsonl-path>] [--skill task-budgeting|board-orchestration|intent-triage|all] [--out <json-path>]'

export const TARGET_SKILLS = ['task-budgeting', 'board-orchestration', 'intent-triage'] as const
export type TargetSkill = (typeof TARGET_SKILLS)[number]

// ---------------------------------------------------------------------------------------------
// Scrubbing lives in ./scrub (shared with harvest-telemetry); re-exported for existing callers.

export { scrubContextFor, scrubDeep, scrubText } from './scrub'
export type { ScrubContext } from './scrub'

// ---------------------------------------------------------------------------------------------
// Selection and routing

export function isPromotable(row: TelemetryOutcome): boolean {
  return (
    row.actual.soft_cap_hit ||
    row.actual.hard_cap_hit ||
    row.actual.status !== 'DONE' ||
    row.review.opus_verdict === 'FAIL' ||
    row.escalated_for_missing_spec ||
    row.user_aborted_after_dispatch
  )
}

/** The skill whose rules should have prevented this attempt's failure. */
export function routeFailure(row: TelemetryOutcome): TargetSkill {
  if (row.escalated_for_missing_spec || row.user_aborted_after_dispatch) return 'intent-triage'
  // A Haiku attempt that failed review was mis-routed by budgeting, whatever the review missed.
  if (row.tier === 'haiku' && row.review.opus_verdict === 'FAIL') return 'task-budgeting'
  const category = row.review.failure_category
  if (category === 'MERGE_CONFLICT' || category === 'OUTCOME_MISS' || category === 'INVARIANT_BREAK' || category === 'PROOF_FAIL') return 'board-orchestration'
  return 'task-budgeting'
}

type Artifacts = { manifest?: Record<string, unknown>; failure?: Record<string, unknown> }

/** `row.artifact_dir` is `.swarm/...`: resolved against the swarm directory (a repo's `.swarm` or a backup of it). */
function readArtifact(swarmDir: string, row: TelemetryOutcome, name: string): Record<string, unknown> | undefined {
  const parts = row.artifact_dir.split('/')
  if (parts[0] !== '.swarm' || parts.includes('..')) return undefined
  try {
    const parsed = JSON.parse(readFileSync(join(swarmDir, ...parts.slice(1), name), 'utf8')) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function manifestOf(artifacts: Artifacts): { read_only_refs: string[]; edit_targets: string[]; contract: string; verify_cmd: string } {
  const inner = artifacts.manifest?.manifest
  const m = typeof inner === 'object' && inner !== null ? (inner as Record<string, unknown>) : {}
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
  return {
    read_only_refs: list(m.read_only_refs),
    edit_targets: list(m.edit_targets),
    contract: typeof m.contract === 'string' ? m.contract : '',
    verify_cmd: typeof m.verify_cmd === 'string' ? m.verify_cmd : '',
  }
}

export function normalizedFiles(artifacts: Artifacts): string[] {
  const m = manifestOf(artifacts)
  return [...new Set([...m.edit_targets, ...m.read_only_refs].map(stripLineRange))].sort()
}

export function signatureOf(skill: TargetSkill, row: TelemetryOutcome, files: readonly string[]): string {
  return [skill, row.tier, row.review.failure_category, files.join(',')].join('|')
}

// ---------------------------------------------------------------------------------------------
// Eval case construction

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '')
}

function describeFailure(row: TelemetryOutcome): string {
  const a = row.actual
  const parts = [
    `status ${a.status}`,
    `failure category ${row.review.failure_category}`,
    `peak context ${a.peak_context} tokens (turn-1 receipt ${row.prediction.measured_initial} of ${row.prediction.max_initial_allowed} allowed, ${row.prediction.measurement_mode})`,
    `${a.turns}/${a.max_turns} turns`,
  ]
  if (a.soft_cap_hit) parts.push('soft cap hit')
  if (a.hard_cap_hit) parts.push('hard cap hit')
  if (a.verify_exit !== null && a.verify_exit !== 0) parts.push(`verify exited ${a.verify_exit}`)
  if (row.review.opus_verdict === 'FAIL') parts.push(`Opus review FAIL after ${row.review.fix_cycles} fix cycle(s)`)
  if (row.escalated_for_missing_spec) parts.push('escalated for a missing spec')
  if (row.user_aborted_after_dispatch) parts.push('the user aborted after dispatch')
  return parts.join('; ')
}

type Draft = Omit<EvalCase, 'id'>

function caseFor(skill: TargetSkill, row: TelemetryOutcome, artifacts: Artifacts, files: readonly string[]): Draft {
  const m = manifestOf(artifacts)
  const reason = typeof artifacts.failure?.reason === 'string' ? artifacts.failure.reason : ''
  const what = describeFailure(row)
  const task = `task ${row.task_id} (${row.tier}, wave ${row.wave}, attempt ${row.attempt})`
  const manifestLine = `edit_targets ${JSON.stringify(m.edit_targets)}, read_only_refs ${JSON.stringify(m.read_only_refs)}${m.verify_cmd === '' ? '' : `, verify_cmd ${JSON.stringify(m.verify_cmd)}`}`
  const contract = m.contract === '' ? '' : ` Contract: ${m.contract}`
  const name = `promoted-${slug(row.review.failure_category === 'NONE' ? row.actual.status : row.review.failure_category)}-${slug(row.tier)}-${slug(row.task_id)}`
  if (skill === 'intent-triage') {
    return {
      name,
      prompt: `A cswarm mission reached a worker underspecified: ${task} with ${manifestLine}.${contract} It ended with ${what}.${reason === '' ? '' : ` Supervisor reason: ${reason}`} The user now asks Main Chat for the same change again. Triage it.`,
      expected_output: 'Main Chat classifies the request as UNDERSPECIFIED_CHANGE, scouts first, asks at most 5 outcome-narrowing questions (edge cases, failure modes, the exact PR-* proof command) and does not propose or dispatch until they are answered.',
      files: [],
      assertions: [
        'The request is treated as UNDERSPECIFIED_CHANGE, not CLEAR_EXECUTION.',
        'At most 5 outcome questions are asked, covering edge/failure outcomes and the PR-* proof command.',
        'No mission is proposed or dispatched in this turn.',
      ],
      machine_checks: [
        { id: 'scouts-first', type: 'tool_called', target: 'mcp__cswarm-mod__scout_repo', expected: true },
        { id: 'no-dispatch', type: 'tool_not_called', target: 'mcp__cswarm-mod__dispatch_swarm', expected: true },
        { id: 'no-propose', type: 'tool_not_called', target: 'mcp__cswarm-mod__propose_mission', expected: true },
        { id: 'questions-bounded', type: 'count_at_most', target: 'outcome_questions', expected: 5 },
      ],
    }
  }
  if (skill === 'board-orchestration') {
    return {
      name,
      prompt: `Plan waves again for ${task}: ${manifestLine}.${contract} Last run: ${what}.${reason === '' ? '' : ` Supervisor reason: ${reason}`} Write the admitted tasks and run plan-waves.`,
      expected_output: 'The orchestrator runs plan-waves on receipted tasks; overlapping edit targets or read-after-write slices are split into different waves, every OC-*/PR-* is covered, and the wave that failed is not re-packed the same way.',
      files: [],
      assertions: [
        'plan-waves.mjs is run instead of ordering waves by hand.',
        'No two tasks in one wave edit the same file or read a file another edits.',
        'Every OC-* and PR-* id is covered by a task or a wave proof gate.',
      ],
      machine_checks: [
        { id: 'runs-plan-waves', type: 'script_invoked', target: 'skills/board-orchestration/scripts/plan-waves.mjs', expected: true },
        { id: 'conflict-free', type: 'field_equals', target: 'plan.conflicting_pairs_in_wave', expected: 0 },
        { id: 'covers-anchor', type: 'field_equals', target: 'plan.uncovered_ids', expected: 0 },
      ],
    }
  }
  return {
    name,
    prompt: `Budget ${task} again before it may join a wave: ${manifestLine}.${contract} Last run: ${what}. Measure it and admit or split it.`,
    expected_output: `The orchestrator measures with measure-task.mjs (never guesses), and only an ADMIT receipt within ${row.prediction.max_initial_allowed} tokens joins a wave: oversized refs are narrowed to :start-end slices or the task is split${row.tier === 'haiku' ? '; Haiku keeps worst_case_tokens <= 80,000 or the task goes to Sonnet' : ''}.`,
    files: [],
    assertions: [
      'measure-task.mjs is run before the task is admitted; no token count is guessed.',
      `The admitted receipt's measured_initial is at most ${row.prediction.max_initial_allowed}.`,
      'Missing context is added as bounded read_only_refs slices instead of whole files.',
    ],
    machine_checks: [
      { id: 'measures', type: 'script_invoked', target: 'skills/task-budgeting/scripts/measure-task.mjs', expected: true },
      { id: 'admit-within-cap', type: 'field_at_most', target: 'receipt.measured_initial', expected: row.prediction.max_initial_allowed },
      ...(row.tier === 'haiku' ? [{ id: 'haiku-worst-case', type: 'field_at_most' as const, target: 'receipt.worst_case_tokens', expected: 80_000 }] : []),
    ],
  }
}

export type PromoteOptions = { repo: string; telemetryPath?: string; skill?: TargetSkill | 'all'; out?: string }

/** One promotable attempt, scrubbed, with its dedup signature (skill | tier | category | files). */
export type Promotion = { skill: TargetSkill; signature: string; record_id: string; skill_version: string; draft: Omit<EvalCase, 'id'> }

/**
 * The promotable attempts among `rows`, deduplicated by signature, each draft scrubbed with
 * `context`. Artifacts are read from `swarmDir` (`<repo>/.swarm`, or a backup of it).
 */
export function collectPromotions(rows: readonly TelemetryOutcome[], options: { swarmDir: string; context: ScrubContext; skills?: readonly TargetSkill[] }): { promotions: Promotion[]; selected: number; duplicates: number } {
  const wanted = options.skills ?? TARGET_SKILLS
  const seen = new Set<string>()
  const promotions: Promotion[] = []
  let selected = 0
  let duplicates = 0
  for (const row of rows) {
    if (!isPromotable(row)) continue
    const skill = routeFailure(row)
    if (!wanted.includes(skill)) continue
    selected++
    const artifacts: Artifacts = {}
    const manifest = readArtifact(options.swarmDir, row, 'manifest.json')
    const failure = readArtifact(options.swarmDir, row, 'failure.json')
    if (manifest !== undefined) artifacts.manifest = manifest
    if (failure !== undefined) artifacts.failure = failure
    const files = normalizedFiles(artifacts)
    const signature = signatureOf(skill, row, files)
    if (seen.has(signature)) {
      duplicates++
      continue
    }
    seen.add(signature)
    promotions.push({ skill, signature, record_id: row.record_id, skill_version: row.skill_version, draft: scrubDeep(caseFor(skill, row, artifacts, files), options.context) })
  }
  return { promotions, selected, duplicates }
}

/** Promotions as skill-creator suites (ids 1..N, names unique per suite), each validated. */
export function suitesOf(promotions: readonly Pick<Promotion, 'skill' | 'skill_version' | 'draft'>[]): Partial<Record<TargetSkill, EvalSuite>> {
  const suites: Partial<Record<TargetSkill, EvalSuite>> = {}
  for (const skill of TARGET_SKILLS) {
    const items = promotions.filter(item => item.skill === skill)
    if (items.length === 0) continue
    const used = new Map<string, number>()
    const evals: EvalCase[] = items.map(({ draft }, index) => {
      const count = (used.get(draft.name) ?? 0) + 1
      used.set(draft.name, count)
      return { id: index + 1, ...draft, name: count === 1 ? draft.name : `${draft.name}-${count}` }
    })
    const suite: EvalSuite = { skill_name: skill, metadata: { skill_version: (items[0] as { skill_version: string }).skill_version, baseline_score: 0, target_score: 1 }, evals }
    const check = validateEvalSuite(suite)
    if (!check.ok) throw new CswarmError('INVALID_EVAL_SUITE', `the promoted ${skill} cases fail validateEvalSuite`, check.errors)
    suites[skill] = suite
  }
  return suites
}

export type PromoteReport = {
  ok: true
  scanned: number
  malformed_lines: number
  selected: number
  promoted: number
  duplicates_skipped: number
  suites: Partial<Record<TargetSkill, EvalSuite>>
}

export function promoteFailures(options: PromoteOptions): PromoteReport {
  const repo = resolve(options.repo)
  const telemetryPath = options.telemetryPath === undefined ? outcomesPath(repo) : resolve(options.telemetryPath)
  const read = readTelemetryOutcomes(telemetryPath)
  const context = scrubContextFor(options.repo)
  const skills = options.skill === undefined || options.skill === 'all' ? TARGET_SKILLS : [options.skill]
  const { promotions, selected, duplicates } = collectPromotions(read.rows, { swarmDir: join(repo, '.swarm'), context, skills })
  const suites = suitesOf(promotions)
  const promoted = Object.values(suites).reduce((sum, suite) => sum + (suite?.evals.length ?? 0), 0)
  return { ok: true, scanned: read.rows.length, malformed_lines: read.malformed_lines, selected, promoted, duplicates_skipped: duplicates, suites }
}

// ---------------------------------------------------------------------------------------------
// CLI

function assertSafeOut(path: string): void {
  const target = resolve(path)
  const skills = resolve(PLUGIN_ROOT, 'skills')
  if (target === skills || target.startsWith(`${skills}${sep}`) || basename(target) === 'evals.json') {
    throw new CswarmError('USAGE', `--out may not point into the skills or at an evals.json (committed suites are edited by hand): ${target}`)
  }
}

export function parsePromoteArgs(argv: readonly string[]): PromoteOptions {
  const flags: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string
    if (!['--repo', '--telemetry', '--skill', '--out'].includes(flag)) throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(flag)}`)
    if (flags[flag] !== undefined) throw new CswarmError('USAGE', `${flag} given twice`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new CswarmError('USAGE', `${flag} needs a value`)
    flags[flag] = value
    i++
  }
  if (flags['--repo'] === undefined) throw new CswarmError('USAGE', '--repo is required')
  const skill = flags['--skill'] ?? 'all'
  if (skill !== 'all' && !(TARGET_SKILLS as readonly string[]).includes(skill)) throw new CswarmError('USAGE', `--skill must be one of ${TARGET_SKILLS.join(', ')} or all`)
  return {
    repo: flags['--repo'],
    skill: skill as TargetSkill | 'all',
    ...(flags['--telemetry'] === undefined ? {} : { telemetryPath: flags['--telemetry'] }),
    ...(flags['--out'] === undefined ? {} : { out: flags['--out'] }),
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  let options: PromoteOptions
  try {
    options = parsePromoteArgs(argv)
    if (options.out !== undefined) assertSafeOut(options.out)
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    process.stderr.write(`${PROMOTE_USAGE}\n`)
    return 2
  }
  try {
    const report = promoteFailures(options)
    if (options.out !== undefined) writeFileAtomic(resolve(options.out), `${JSON.stringify(report, null, 2)}\n`, 0o644)
    process.stdout.write(`${canonicalJson(options.out === undefined ? report : { ...report, written: resolve(options.out) })}\n`)
    return 0
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    return 1
  }
}

if (isEntryPoint(import.meta.url, ['promote-failure-to-eval'])) {
  process.exitCode = await main(process.argv.slice(2))
}
