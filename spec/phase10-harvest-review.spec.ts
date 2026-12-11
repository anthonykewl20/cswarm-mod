// Phase 10 (v0.1.11): production-calibration telemetry fields, the turn-1 estimator accuracy
// triggers, the multi-repo $0 harvester (discovery, idempotence, --ignore-candidate, leak
// quarantine, 0600 staging), the shared scrubber, the $0 mechanical review gate's static
// detectors, wake-up wrapping and the E2E smoke's repeat/compact plumbing. No model, no network.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { telemetryArtifactDir, telemetryRecordId, validateTelemetryOutcome } from '../shared/schemas'
import type { TelemetryOutcome } from '../shared/schemas'
import { LEDGER_REPORT_MAX_COLUMNS, wrapMarkdown } from '../shared/ui-state'
import { FALLBACK_OVERCONSERVATIVE_RATIO, analyzeTelemetry, computeEstimator, inflationRatioOf } from '../supervisor/analyze-telemetry'
import { scanCurrentAction, scanCurrentActionSinks, scanModSource, scanPackaging, scanSkillMd, specifiersOf, staticAudit, validatorCounts } from '../supervisor/code-review-check'
import { checkDist, DIST_BUNDLES } from '../supervisor/doctor'
import { installFetchTripwire, parseE2eArgs, sanitizeDryRunEnv, scenarioDigest } from '../supervisor/e2e-smoke'
import { candidateIdOf, discoverSources, harvest, outcomeIdOf, parseHarvestArgs, repoTagOf } from '../supervisor/harvest-telemetry'
import type { HarvestOptions, HarvestReport } from '../supervisor/harvest-telemetry'
import { findLeaks, findLeaksDeep, scrubText } from '../supervisor/scrub'
import { CswarmError, loadPolicy } from '../supervisor/support'
import { classifyNeedContext, estimateModeOf, fileExtensionsOf } from '../supervisor/telemetry'
import { ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, runCli, tempDir } from './helpers'

const HARVEST_CLI = join(PLUGIN_ROOT, 'scripts', 'harvest-telemetry.mjs')
const { policy, policyHash } = loadPolicy()

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

// ---------------------------------------------------------------------------------------------
// Fixtures

let seq = 0
function row(over: { mission?: string; task?: string; tier?: 'haiku' | 'sonnet'; review?: Partial<TelemetryOutcome['review']>; actual?: Partial<TelemetryOutcome['actual']>; extra?: Partial<TelemetryOutcome> } = {}): TelemetryOutcome {
  const tier = over.tier ?? 'sonnet'
  const mission = over.mission ?? 'calib'
  const task = over.task ?? `T${++seq}`
  const counts = { fresh_input_tokens: 1_000, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 9_000, output_tokens: 2_000 }
  return {
    record_id: telemetryRecordId(mission, 1, task, 0),
    mission_id: mission,
    wave: 1,
    task_id: task,
    attempt: 0,
    role: 'worker',
    ts: '2026-12-09T10:00:00.000Z',
    skill_version: policy.skill_version,
    policy_hash: policyHash,
    git_head: 'a'.repeat(40),
    tier,
    model: tier === 'haiku' ? 'claude-haiku-5-5' : 'claude-sonnet-5-5',
    prediction: { measured_initial: 30_000, dynamic_reserve: policy[tier].dynamicReserve, max_initial_allowed: policy[tier].maxInitial, splits_before_admit: 0, verdict: 'ADMIT', measurement_mode: 'pessimistic_fallback' },
    actual: {
      peak_context: 40_000,
      turns: 2,
      max_turns: policy[tier].maxTurns,
      soft_cap_hit: false,
      hard_cap_hit: false,
      truncations: 0,
      blocked_reads: 0,
      status: 'DONE',
      verify_exit: tier === 'haiku' ? null : 0,
      duration_ms: 1_000,
      accounting_source: 'RECONCILED_MODEL_USAGE',
      ...counts,
      total_billed_tokens: counts.fresh_input_tokens + counts.cache_read_input_tokens + counts.cache_creation_input_tokens + counts.output_tokens,
      ...over.actual,
    },
    review: { opus_verdict: 'PASS', fix_cycles: 0, failure_category: 'NONE', ...over.review },
    escalated_for_missing_spec: false,
    user_aborted_after_dispatch: false,
    artifact_dir: telemetryArtifactDir(mission, task),
    ...over.extra,
  }
}

/** A row with the v0.1.11 calibration fields: admitted / actual = ratio. */
function calibrated(ratio: number, extra: Partial<TelemetryOutcome> = {}, mode: 'count_tokens' | 'pessimistic_fallback' = 'pessimistic_fallback'): TelemetryOutcome {
  const actual = 10_000
  return row({ extra: { estimate_mode: mode, admitted_initial_tokens: Math.round(actual * ratio), admitted_slice_bytes: 4_000, turn1_actual_tokens: actual, verify_duration_ms: 120, need_context_category: null, file_extensions: ['.ts'], ...extra } })
}

/** A repo-shaped directory with `.swarm/telemetry/outcomes.jsonl` (and optional artifacts). */
function telemetryRepo(rows: readonly (TelemetryOutcome | string)[], artifacts: Record<string, unknown> = {}, base = tempDir()): string {
  mkdirSync(join(base, '.swarm', 'telemetry'), { recursive: true })
  writeFileSync(join(base, '.swarm', 'telemetry', 'outcomes.jsonl'), `${rows.map(item => (typeof item === 'string' ? item : canonicalJson(item))).join('\n')}\n`)
  for (const [path, body] of Object.entries(artifacts)) {
    mkdirSync(join(base, path, '..'), { recursive: true })
    writeFileSync(join(base, path), `${JSON.stringify(body)}\n`)
  }
  return base
}

function failed(mission: string, task: string, file: string, contract: string, base?: string): { row: TelemetryOutcome; artifacts: Record<string, unknown> } {
  const r = row({ mission, task, review: { opus_verdict: 'FAIL', fix_cycles: 1, failure_category: 'OUTCOME_MISS' } })
  return {
    row: r,
    artifacts: {
      [`${r.artifact_dir}/manifest.json`]: { manifest: { tier: 'sonnet', edit_targets: [file], read_only_refs: [], contract, verify_cmd: 'npm test' } },
      [`${r.artifact_dir}/failure.json`]: { reason: `review FAIL; see ${base ?? '/tmp/somewhere'}/.swarm/logs/${task}.log` },
    },
  }
}

const options = (over: Partial<HarvestOptions>): HarvestOptions => ({ repos: [], scanRoots: [], maxDepth: 3, outDir: join(tempDir(), '.eval-staging'), minSamples: 5, ignoreCandidates: [], dryRun: false, json: true, strict: false, now: () => new Date('2026-12-09T12:00:00.000Z'), ...over })

function stagedFiles(dir: string): { path: string; mode: number; dir: boolean; text: string }[] {
  const out = [{ path: dir, mode: statSync(dir).mode & 0o777, dir: true, text: '' }]
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...stagedFiles(path))
    else out.push({ path, mode: statSync(path).mode & 0o777, dir: false, text: readFileSync(path, 'utf8') })
  }
  return out
}

// ---------------------------------------------------------------------------------------------

describe('telemetry calibration fields (backwards compatible)', () => {
  it('a v0.1.10 row (no new fields) still validates; v0.1.11 fields validate and are checked', () => {
    const legacy = row()
    expect(validateTelemetryOutcome(legacy).ok).toBe(true)
    expect(validateTelemetryOutcome(calibrated(1.2)).ok).toBe(true)
    expect(validateTelemetryOutcome(calibrated(1.2, { turn1_actual_tokens: null, verify_duration_ms: null, need_context_category: 'barrel_or_reexport' })).ok).toBe(true)
    const errors = (value: unknown) => {
      const check = validateTelemetryOutcome(value)
      return check.ok ? [] : check.errors
    }
    expect(errors({ ...legacy, estimate_mode: 'exact_count_tokens' }).join(' ')).toContain('$.estimate_mode')
    expect(errors({ ...legacy, file_extensions: ['.a', '.b', '.c', '.d', '.e', '.f', '.g', '.h', '.i'] }).join(' ')).toContain('at most 8')
    expect(errors({ ...legacy, file_extensions: ['src/a.ts'] }).join(' ')).toContain('file_extensions[0]')
    expect(errors({ ...legacy, need_context_category: 'path:/home/x' }).join(' ')).toContain('need_context_category')
    expect(errors({ ...legacy, turn1_actual_tokens: -1 }).join(' ')).toContain('turn1_actual_tokens')
  })

  it('classifies NEED_CONTEXT by specifier shape only, and lists edit-target extensions without names', () => {
    expect(classifyNeedContext(['@/lib/util'])).toBe('alias_or_config')
    expect(classifyNeedContext(['tsconfig.json'])).toBe('alias_or_config')
    expect(classifyNeedContext(['vite.config.ts'])).toBe('alias_or_config')
    expect(classifyNeedContext(['src/components/index.ts'])).toBe('barrel_or_reexport')
    expect(classifyNeedContext(['test/fixtures/users.json'])).toBe('test_fixture')
    expect(classifyNeedContext(['src/a.spec.ts'])).toBe('test_fixture')
    expect(classifyNeedContext(['../shared/util'])).toBe('relative_import')
    expect(classifyNeedContext(['src/util.ts:10-40'])).toBe('relative_import')
    expect(classifyNeedContext(['docs/notes.txt'])).toBe('other')
    expect(classifyNeedContext([])).toBe('other')
    // The most specific category wins over a plain import.
    expect(classifyNeedContext(['src/util.ts', 'src/index.ts'])).toBe('barrel_or_reexport')
    expect(fileExtensionsOf(['src/A.TS', 'src/b.tsx', 'src/c.ts:1-20', 'Makefile', 'x.ts'])).toEqual(['.ts', '.tsx'])
    expect(fileExtensionsOf(Array.from({ length: 12 }, (_, i) => `f.e${i}`))).toHaveLength(8)
    expect([estimateModeOf('exact_count_tokens'), estimateModeOf('pessimistic_fallback')]).toEqual(['count_tokens', 'pessimistic_fallback'])
  })

  it('the engine records the fields on a real NEED_CONTEXT attempt (category, extensions, no verify)', { timeout: 60_000 }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const needs = { status: 'NEED_CONTEXT', files_changed: [], verify: { cmd: '', exit_code: null, passed: false, summary: '' }, notes: 'need the barrel', missing_files: ['src/index.ts'] }
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]), worker: () => ({ packet: needs }) })
    const { result } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('BLOCKED')
    const rows = readFileSync(join(repo.root, '.swarm', 'telemetry', 'outcomes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as TelemetryOutcome)
    const first = rows.find(item => item.record_id.endsWith(':T1:a0')) as TelemetryOutcome
    expect(validateTelemetryOutcome(first).ok).toBe(true)
    expect(first).toMatchObject({ estimate_mode: 'pessimistic_fallback', need_context_category: 'barrel_or_reexport', file_extensions: ['.ts'], verify_duration_ms: null })
    expect(first.admitted_initial_tokens).toBe(first.prediction.measured_initial)
    expect(first.admitted_slice_bytes).toBeGreaterThan(0)
    expect(first.turn1_actual_tokens === null || (typeof first.turn1_actual_tokens === 'number' && first.turn1_actual_tokens > 0)).toBe(true)
  })
})

describe('turn-1 estimator accuracy', () => {
  it('FALLBACK_OVERCONSERVATIVE needs n >= minSamples, p50 > 1.45 and 0 cap breaches, and names a safe divisor', () => {
    const rows = [1.6, 1.7, 1.8, 1.9, 2.0].map(ratio => calibrated(ratio))
    const report = computeEstimator(rows, 5)
    expect(report.ratio_samples).toBe(5)
    const group = report.groups[0]
    expect(group).toMatchObject({ estimate_mode: 'pessimistic_fallback', primary_extension: '.ts', n: 5, sample_confidence: 'OK', p50_inflation_ratio: 1.8, min_inflation_ratio: 1.6, max_inflation_ratio: 2, triggers: ['FALLBACK_OVERCONSERVATIVE'] })
    expect(group?.p50_inflation_ratio).toBeGreaterThan(FALLBACK_OVERCONSERVATIVE_RATIO)
    // 2 bytes/token x 1.6 / 1.1, floored to 0.05.
    expect(group?.safe_bytes_per_token).toBe(2.9)
    expect(report.findings[0]?.message).toContain('bytes/2.9')
    // Too few samples: suppressed, not fired.
    expect(computeEstimator(rows.slice(0, 4), 5).groups[0]).toMatchObject({ triggers: [], suppressed_triggers: ['FALLBACK_OVERCONSERVATIVE'] })
    // A cap breach blocks the loosening advice.
    const breached = [...rows.slice(0, 4), calibrated(1.9, {}, 'pessimistic_fallback')].map((item, i) => (i === 4 ? { ...item, actual: { ...item.actual, soft_cap_hit: true } } : item))
    expect(computeEstimator(breached, 5).groups[0]?.triggers).toEqual([])
  })

  it('FALLBACK_UNDERESTIMATING fires on a single ratio < 0.90', () => {
    const report = computeEstimator([calibrated(0.8)], 5)
    expect(report.groups[0]).toMatchObject({ n: 1, sample_confidence: 'INSUFFICIENT_SAMPLES', triggers: ['FALLBACK_UNDERESTIMATING'] })
    expect(report.findings[0]?.message).toContain('exceeded the pessimistic_fallback estimate')
    // count_tokens rows are exact by construction: no fallback trigger.
    expect(computeEstimator([calibrated(0.8, {}, 'count_tokens')], 5).findings).toEqual([])
  })

  it('legacy v0.1.10 rows are skipped (ratio_samples 0) and --strict analysis still passes', async () => {
    expect(inflationRatioOf(row())).toBeUndefined()
    expect(inflationRatioOf(calibrated(1.5, { turn1_actual_tokens: null }))).toBeUndefined()
    const repo = telemetryRepo([row(), row(), calibrated(1.2, { turn1_actual_tokens: 0 })])
    const report = analyzeTelemetry({ repo, strict: true })
    expect(report.estimator).toMatchObject({ ratio_samples: 0, legacy_rows: 2, groups: [], findings: [] })
    const cli = await runCli(join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'scripts', 'analyze-telemetry.mjs'), ['--repo', repo, '--strict'], repo)
    expect(cli.code).toBe(0)
    expect((cli.json.estimator as { ratio_samples: number }).ratio_samples).toBe(0)
  })
})

describe('the shared scrubber and the post-scrub leak verifier', () => {
  const context = { repoRoots: ['/work/repo'], home: '/home/dev', secrets: [], username: 'devuser' }
  const secrets = [
    `-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----`,
    `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl`,
    `sk-ant-api03-${'a'.repeat(30)}`,
    `sk-proj-${'b'.repeat(30)}`,
    `github_pat_${'C'.repeat(30)}`,
    `ghp_${'d'.repeat(36)}`,
    `AKIA${'E'.repeat(16)}`,
    `xoxb-123-456-${'f'.repeat(20)}`,
    `Bearer ${'g'.repeat(30)}`,
    `x-api-key: ${'h'.repeat(30)}`,
    `https://user:${'i'.repeat(12)}@example.com/x`,
    `DB_PASSWORD=${'j'.repeat(20)}`,
  ]

  it('each of the 12 secret formats is caught raw and gone after scrubbing', () => {
    expect(secrets).toHaveLength(12)
    for (const secret of secrets) {
      const raw = `config: ${secret} end`
      const scrubbed = scrubText(raw, context)
      expect(scrubbed, secret).toContain('<REDACTED_SECRET>')
      expect(findLeaks(scrubbed), scrubbed).toEqual([])
    }
    for (const secret of secrets.slice(0, 9)) expect(findLeaks(secret).length, secret).toBeGreaterThan(0)
  })

  it('host paths, other users\' homes, emails and the username become placeholders', () => {
    const raw = 'see /work/repo/src/a.ts, /home/dev/.ssh/id, /home/alice/x, /Users/bob/y, C:\\Users\\carol\\z, /tmp/run-1/log and me@corp.example (devuser)'
    const scrubbed = scrubText(raw, context)
    expect(scrubbed).toBe('see <REPO_ROOT>/src/a.ts, <HOME>/.ssh/id, <HOME>/x, <HOME>/y, <HOME>\\z, <TMP_PATH> and <EMAIL> (<USER>)')
    expect(findLeaks(scrubbed, { username: 'devuser' })).toEqual([])
    expect(findLeaks(raw, { username: 'devuser' })).toEqual(expect.arrayContaining(['/home/', '/Users/', '/tmp/', 'C:\\Users\\', 'email', 'username']))
    // A redacted bearer is fine; one the scrubber cannot parse is a leak.
    expect(findLeaks('Bearer <REDACTED_SECRET>')).toEqual([])
    expect(findLeaks('curl -H "Authorization: Bearer $(cat ~/.token)"')).toEqual(['Bearer'])
    expect(findLeaksDeep({ ok: ['fine'], [`/tmp/key`]: 1 })).toEqual(['/tmp/'])
  })
})

describe('harvest-telemetry: discovery', () => {
  it('finds repos and .swarm backups, skips symlinks, excluded dirs and depth overflow, survives unreadable dirs and malformed lines', () => {
    const root = tempDir()
    telemetryRepo([row(), '{not json', row({ extra: { ts: 'yesterday' } as Partial<TelemetryOutcome> })], {}, join(root, 'team', 'repo-a'))
    // A `.swarm` backup (telemetry/ at its top) whose own worktrees are never entered.
    mkdirSync(join(root, 'backups', 'pre-run', 'telemetry'), { recursive: true })
    writeFileSync(join(root, 'backups', 'pre-run', 'telemetry', 'outcomes.jsonl'), `${canonicalJson(row())}\n`)
    telemetryRepo([row()], {}, join(root, 'backups', 'pre-run', 'wt', 'nested'))
    telemetryRepo([row()], {}, join(root, 'node_modules', 'pkg'))
    telemetryRepo([row()], {}, join(root, 'dist', 'copy'))
    telemetryRepo([row()], {}, join(root, 'a', 'b', 'c', 'too-deep'))
    symlinkSync(join(root, 'team', 'repo-a'), join(root, 'link-to-a'))
    mkdirSync(join(root, 'locked'))
    chmodSync(join(root, 'locked'), 0o000)
    try {
      const { sources, stats } = discoverSources([], [root], 3)
      const tags = sources.map(source => [source.kind, source.root.slice(root.length)])
      expect(tags).toEqual(expect.arrayContaining([['repo', '/team/repo-a'], ['backup', '/backups/pre-run']]))
      expect(sources).toHaveLength(2)
      expect(stats.symlinks_skipped).toBe(1)
      expect(stats.skipped_dirs).toBeGreaterThanOrEqual(2)
      if (process.getuid?.() !== 0) expect(stats.unreadable_dirs).toBe(1)
      // An explicit --repo of the same place is one source; a --repo with no telemetry is counted.
      const again = discoverSources([join(root, 'team', 'repo-a'), join(root, 'link-to-a'), root], [root], 3)
      expect(again.sources).toHaveLength(2)
      expect(again.stats.repos_without_telemetry).toBe(1)
      expect(repoTagOf(join(root, 'team', 'repo-a'))).toMatch(/^repo_[0-9a-f]{10}$/)
    } finally {
      chmodSync(join(root, 'locked'), 0o700)
    }
    const report = harvest(options({ scanRoots: [root], dryRun: true }))
    expect(report.outcomes.malformed_lines).toBe(2)
    expect(report.outcomes.new).toBe(2)
    expect(report.written).toEqual([])
  })
})

describe('harvest-telemetry: staging, idempotence, ignore, quarantine', () => {
  it('stages anonymized 0600 files, re-harvests with 0 duplicates, and persists --ignore-candidate', () => {
    const a = tempDir()
    const one = failed('mission-a', 'A1', 'src/one.ts', `Fix it; key sk-ant-api03-${'z'.repeat(24)} lives in ${a}/notes`, a)
    const two = failed('mission-a', 'A2', 'src/two.ts', 'Second failure in another file', a)
    telemetryRepo([one.row, two.row, row({ mission: 'mission-a', task: 'A3' })], { ...one.artifacts, ...two.artifacts }, a)
    writeFileSync(join(a, '.swarm', 'receipt.key'), `${'cd'.repeat(32)}\n`)
    const b = tempDir()
    // Repo B holds a copy of A's first attempt (one outcome, seen twice) and one of its own.
    telemetryRepo([one.row, row({ mission: 'mission-b', task: 'B1', extra: { estimate_mode: 'pessimistic_fallback', admitted_initial_tokens: 8_000, turn1_actual_tokens: 10_000, file_extensions: ['.py'] } })], one.artifacts, b)
    const out = join(tempDir(), '.eval-staging')
    const base = options({ repos: [a, b], outDir: out })

    const first = harvest(base)
    expect(first.ok).toBe(true)
    expect(first.outcomes).toMatchObject({ read: 5, new: 4, duplicates: 1, malformed_lines: 0, corpus_total: 4 })
    expect(first.candidates).toMatchObject({ new: 2, pending_total: 2 })
    expect(first.quarantined_leak_count).toBe(0)
    expect(first.calibration.findings).toEqual(['FALLBACK_UNDERESTIMATING pessimistic_fallback|.py'])
    expect([...first.written].sort()).toEqual(['calibration/calibration-report.json', 'calibration/calibration-report.md', 'candidates/board-orchestration.candidates.json', 'corpus/lessons.merged.jsonl', 'corpus/outcomes.merged.jsonl', 'manifest.json'])

    const files = stagedFiles(out)
    for (const item of files) {
      expect(item.mode, item.path).toBe(item.dir ? 0o700 : 0o600)
      for (const raw of [a, b, '/tmp/', '/home/', 'sk-ant-', 'cdcdcdcd']) expect(item.text.includes(raw), `${item.path} contains ${raw}`).toBe(false)
    }
    const corpus = readFileSync(join(out, 'corpus', 'outcomes.merged.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { outcome_id: string; repo_tag: string; outcome: TelemetryOutcome })
    expect(corpus).toHaveLength(4)
    for (const line of corpus) {
      expect(validateTelemetryOutcome(line.outcome).ok).toBe(true)
      expect(line.outcome.git_head).not.toBe('a'.repeat(40))
      expect(line.outcome_id).toBe(outcomeIdOf({ ...line.outcome, git_head: 'a'.repeat(40) }))
    }
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as { outcome_ids: string[]; candidate_status: Record<string, { status: string; eval_name: string }>; harvest_count: number }
    expect(manifest.outcome_ids).toHaveLength(4)
    const ids = Object.keys(manifest.candidate_status)
    expect(ids).toHaveLength(2)
    for (const id of ids) expect(id).toMatch(/^cand_[0-9a-f]{16}$/)

    // Pass 2: nothing new, nothing duplicated, files unchanged.
    const bytes = (path: string) => readFileSync(join(out, path), 'utf8')
    const corpusBefore = bytes('corpus/outcomes.merged.jsonl')
    const suiteBefore = bytes('candidates/board-orchestration.candidates.json')
    const second = harvest(base)
    expect(second.outcomes).toMatchObject({ new: 0, updated: 0, duplicates: 5, corpus_total: 4 })
    // Three promotable attempts (A1, A2, and B's copy of A1) map to the two staged candidates.
    expect(first.candidates.duplicates).toBe(1)
    expect(second.candidates).toMatchObject({ new: 0, duplicates: 3, pending_total: 2 })
    expect([bytes('corpus/outcomes.merged.jsonl'), bytes('candidates/board-orchestration.candidates.json')]).toEqual([corpusBefore, suiteBefore])

    // --ignore-candidate: dropped from the staged suite now, and never re-staged later.
    const ignored = ids[0] as string
    const third = harvest({ ...base, ignoreCandidates: [ignored] })
    expect(third.candidates).toMatchObject({ new: 0, pending_total: 1, newly_ignored: [ignored] })
    expect(third.candidates.ignored_skipped).toBeGreaterThanOrEqual(1)
    const fourth = harvest(base)
    expect(fourth.candidates).toMatchObject({ new: 0, pending_total: 1, newly_ignored: [] })
    expect(fourth.candidates.ignored_skipped + fourth.candidates.duplicates).toBe(3)
    expect(fourth.candidates.ignored_skipped).toBe(third.candidates.ignored_skipped)
    const status = (JSON.parse(bytes('manifest.json')) as typeof manifest).candidate_status
    expect(status[ignored]?.status).toBe('ignored')
    const suite = JSON.parse(bytes('candidates/board-orchestration.candidates.json')) as { evals: { id: number; name: string }[] }
    expect(suite.evals.map(item => item.id)).toEqual([1])
    expect(suite.evals[0]?.name).not.toBe(status[ignored]?.eval_name)
    // An ignored id that was never staged still sticks.
    const unknown = candidateIdOf('never-seen')
    expect(harvest({ ...base, ignoreCandidates: [unknown] }).candidates.newly_ignored).toEqual([unknown])
    expect(harvest(base).candidates.newly_ignored).toEqual([])
  })

  it('quarantines a record that still leaks after scrubbing; --strict fails the CLI', async () => {
    const repo = tempDir()
    const leaky = failed('leak', 'L1', 'src/leak.ts', 'Call the API with curl -H "Authorization: Bearer $(cat ~/.token)"', repo)
    const clean = failed('leak', 'L2', 'src/clean.ts', 'A clean contract', repo)
    telemetryRepo([leaky.row, clean.row], { ...leaky.artifacts, ...clean.artifacts }, repo)
    const out = join(tempDir(), '.eval-staging')
    const report = harvest(options({ repos: [repo], outDir: out }))
    expect(report.quarantined_leak_count).toBe(1)
    expect(report.quarantined_leak_kinds).toEqual(['Bearer'])
    expect(report.candidates.new).toBe(1)
    expect(report.ok).toBe(true)
    expect(stagedFiles(out).some(item => item.text.includes('Bearer $'))).toBe(false)
    expect(harvest(options({ repos: [repo], outDir: out, strict: true, dryRun: true })).ok).toBe(false)

    const strict = await runCli(HARVEST_CLI, ['--repo', repo, '--out-dir', join(tempDir(), '.eval-staging'), '--strict', '--json'], repo)
    expect(strict.code).toBe(1)
    expect((strict.json as unknown as HarvestReport).quarantined_leak_count).toBe(1)
    const dry = await runCli(HARVEST_CLI, ['--repo', repo, '--out-dir', join(tempDir(), 'never-written'), '--dry-run'], repo)
    expect(dry.code).toBe(0)
    expect(dry.stdout).toContain('dry run: nothing written')
    expect(dry.stdout.split('\n').length).toBeLessThanOrEqual(12)
  })

  it('parses flags strictly and refuses a staging dir inside the skills', () => {
    expect(parseHarvestArgs(['--repo', 'a', '--repo', 'b', '--scan-root', 'c', '--max-depth', '2', '--dry-run'])).toMatchObject({ repos: ['a', 'b'], scanRoots: ['c'], maxDepth: 2, dryRun: true })
    for (const bad of [[], ['--repo'], ['--max-depth', '-1', '--repo', 'a'], ['--ignore-candidate', 'nope'], ['--repo', 'a', '--json', '--json'], ['--wat']]) {
      expect(() => parseHarvestArgs(bad), JSON.stringify(bad)).toThrow(CswarmError)
    }
    expect(() => harvest(options({ repos: [tempDir()], outDir: join(PLUGIN_ROOT, 'skills', 'x') }))).toThrow(/skills/)
  })
})

describe('code-review-check: static detectors', () => {
  it('flags Node/npm imports, import suffixes, h/Fragment, theme writes, backgroundColor and an unguarded .catch', () => {
    const bad = [
      "import { readFileSync } from 'node:fs'",
      "import path from 'path'",
      "import _ from 'lodash'",
      "import { a } from './a.ts'",
      "export { b } from '../b.js'",
      "import { h, Fragment } from './jsx'",
      'const x = require("child_process")',
      '$.theme.set({ accent: 1 })',
      "const style = { backgroundColor: 'red' }",
      "on('tool.call', handler).catch(($, e, next) => {\n  return { deny: 'x' }\n})",
    ].join('\n')
    const findings = scanModSource('hooks/bad.ts', bad)
    const checks = findings.map(item => `${item.check}:${item.line}`)
    expect(checks).toEqual(expect.arrayContaining(['mod-imports:1', 'mod-imports:2', 'mod-imports:3', 'mod-imports:4', 'mod-imports:5', 'mod-jsx:6', 'mod-imports:7', 'mod-theme:8', 'mod-style:9', 'mod-catch-guard:10']))
    const good = [
      "import type { On } from 'claude-code'",
      "import { describe } from 'claude-code/testing'",
      "import { a } from '../shared/a'",
      "on('x', h).catch(($, e, next) => next(e))",
      "on('y', h).catch(($, e, next) => {\n  if (next.called) return next(e)\n  return { deny: 'z' }\n})",
    ].join('\n')
    expect(scanModSource('hooks/good.ts', good)).toEqual([])
    expect(specifiersOf("import('./lazy')\nimport './side'").map(item => item.spec)).toEqual(['./side', './lazy'])
  })

  it('checks SKILL.md length, frontmatter and visibility flags', () => {
    const orchestratorOnly = (flags: string) => `---\nname: x\ndescription: Do a thing. Used by the cswarm orchestrator only.\n${flags}---\n\n# X\n`
    expect(scanSkillMd('s.md', orchestratorOnly('disable-model-invocation: true\nuser-invocable: false\n'))).toEqual([])
    expect(scanSkillMd('s.md', orchestratorOnly('')).map(item => item.message)).toEqual(['an orchestrator-only skill needs disable-model-invocation: true', 'an orchestrator-only skill needs user-invocable: false'])
    expect(scanSkillMd('s.md', `---\nname: y\ndescription: Main Chat routing.\ndisable-model-invocation: true\n---\n`)[0]?.message).toContain('model-invocable')
    expect(scanSkillMd('s.md', `---\nname: z\ndescription: d\n---\n${'line\n'.repeat(60)}`)[0]?.message).toContain('must stay under 60')
    expect(scanSkillMd('s.md', '# no frontmatter\n')[0]?.message).toBe('no YAML frontmatter')
  })

  it('checks current_action clamping, its sinks, and .eval-staging packaging', () => {
    const code = "task.current_action = ''\ntask.current_action = clampCurrentAction(x)\n// task.current_action = raw in a comment\ntask.current_action = `verifying: ${cmd}`\n"
    const scanned = scanCurrentAction('supervisor/x.ts', code)
    expect(scanned.findings.map(item => item.line)).toEqual([4])
    const sinks = Object.fromEntries(['supervisor/swarm-engine.ts', 'supervisor/transport.ts'].map(file => [file, readFileSync(join(PLUGIN_ROOT, file), 'utf8')]))
    expect(scanCurrentActionSinks(sinks)).toEqual([])
    expect(scanCurrentActionSinks({})).toHaveLength(3)
    const pkg = (files: unknown) => JSON.stringify({ files })
    expect(scanPackaging('node_modules/\n.eval-staging/\n', pkg(['dist/a.mjs']))).toEqual([])
    expect(scanPackaging('node_modules/\n', pkg(['dist/a.mjs']))[0]?.message).toContain('not gitignored')
    expect(scanPackaging('.eval-staging/\n', pkg(['.eval-staging/']))[0]?.message).toContain('would ship')
    expect(scanPackaging('.eval-staging/\n', pkg(['*']))[0]?.message).toContain('would ship')
    expect(scanPackaging('.eval-staging/\n', pkg(undefined))[0]?.message).toContain('allowlist')
  })

  it('the repo itself passes every static check, and validator JSON is counted', () => {
    const audit = staticAudit(PLUGIN_ROOT)
    for (const row of audit.rows) expect(row.findings, row.label).toEqual([])
    expect(validatorCounts(JSON.stringify({ success: true, manifest: { errors: [], warnings: ['w'] }, contents: [{ errors: ['e'], warnings: [] }], advice: ['a'], directory: { findings: ['f'] } }))).toEqual({ success: true, errors: 1, warnings: 1, advice: 2 })
    expect(validatorCounts('not json')).toBeUndefined()
  })
})

describe('wake-up Markdown and E2E plumbing', () => {
  it('wrapMarkdown keeps prose within 97 columns, and tables and code fences intact', () => {
    const table = `| ${'x'.repeat(120)} |`
    const text = ['cswarm supervisor: mission clamp-percent is DONE on swarm/clamp-percent (2/2 outcomes proven, 4 commit(s)).', '- a list item that goes on and on '.repeat(5), table, '```', 'y'.repeat(130), '```', 'z'.repeat(200)].join('\n')
    const lines = wrapMarkdown(text).split('\n')
    for (const line of lines) if (line !== table && line !== 'y'.repeat(130)) expect(line.length, line).toBeLessThanOrEqual(LEDGER_REPORT_MAX_COLUMNS)
    expect(lines).toContain(table)
    expect(lines).toContain('y'.repeat(130))
    // A wrapped list item continues under its text, two spaces in.
    const item = lines.findIndex(line => line.startsWith('- a list item'))
    expect(lines[item + 1]).toMatch(/^ {2}\S/)
    expect(wrapMarkdown('short\n\n| a |')).toBe('short\n\n| a |')
  })

  it('parses --repeat / --compact, sanitizes the env, trips on fetch, and digests deterministically', () => {
    expect(parseE2eArgs([])).toEqual({ mode: 'dry-run', keepSandbox: false, repeat: 1, compact: false })
    expect(parseE2eArgs(['--repeat', '2', '--compact'])).toEqual({ mode: 'dry-run', keepSandbox: false, repeat: 2, compact: true })
    for (const bad of [['--repeat'], ['--repeat', '0'], ['--repeat', '21'], ['--live-smoke', '--repeat', '2'], ['--compact', '--compact']]) expect(() => parseE2eArgs(bad), bad.join(' ')).toThrow(CswarmError)
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_OAUTH_TOKEN: 't', PATH: '/bin', TZ: 'Europe/Paris' }
    sanitizeDryRunEnv(env)
    expect(env).toEqual({ PATH: '/bin', TZ: 'UTC' })
    const restore = installFetchTripwire()
    try {
      expect(() => fetch('https://example.invalid')).toThrow(expect.objectContaining({ code: 'UNEXPECTED_NETWORK_IN_DRY_RUN' }))
    } finally {
      restore()
    }
    const log = (hash: string, ts: string, tmp: string) => [{ title: 'stage', checks: 3, lines: [`receipt ${hash} at ${ts} in /tmp/cswarm-e2e-repo-b-${tmp}; UI: 42722 tokens (cache hit 44.6%)`] }]
    expect(scenarioDigest(log('abcdef123456', '2026-12-09T10:00:00.000Z', 'Ab12Cd'))).toBe(scenarioDigest(log('0123456789ab', '2026-12-10T11:11:11.111Z', 'Zz99Yy')))
    expect(scenarioDigest([{ title: 'stage', checks: 3, lines: ['a'] }])).not.toBe(scenarioDigest([{ title: 'stage', checks: 4, lines: ['a'] }]))
  })
})

describe('packaging', () => {
  it('.eval-staging is gitignored and never in the package files; the review protocol stays repo-local', () => {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')) as { files: string[]; scripts: Record<string, string>; version: string; private: boolean; engines: { node: string } }
    expect(readFileSync(join(PLUGIN_ROOT, '.gitignore'), 'utf8').split('\n')).toContain('.eval-staging/')
    expect(pkg.files.some(entry => entry.includes('.eval-staging') || entry.startsWith('.claude/'))).toBe(false)
    expect(pkg.files).toEqual(expect.arrayContaining(['dist/harvest-telemetry.mjs', 'scripts/harvest-telemetry.mjs', 'dist/verify-row-runner.mjs']))
    expect(pkg.files).not.toContain('dist/code-review-check.mjs')
    expect(pkg.scripts).toMatchObject({ 'telemetry:harvest': 'node scripts/harvest-telemetry.mjs', 'review:check': 'node scripts/code-review-check.mjs', 'test:e2e:idempotent': 'node scripts/e2e-smoke.mjs --dry-run --repeat 2 --compact' })
    expect([pkg.private, pkg.engines.node]).toEqual([true, '>=24'])
    expect(existsSync(join(PLUGIN_ROOT, '.claude', 'commands', 'code-review.md'))).toBe(true)
  })

  it('K15: an installed plugin missing dist/verify-row-runner.mjs fails the doctor (it is a shipped bundle)', () => {
    const root = tempDir()
    mkdirSync(join(root, 'dist'))
    for (const name of DIST_BUNDLES) if (name !== 'verify-row-runner') writeFileSync(join(root, 'dist', `${name}.mjs`), '')
    expect(checkDist(root)).toMatchObject({ status: 'FAIL', detail: expect.stringContaining('dist/verify-row-runner.mjs missing') })
  })
})
