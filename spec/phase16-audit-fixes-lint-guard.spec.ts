// v0.1.16 audit fixes (lint guard): agent-lint fails closed on a bad verify/agent-lint.json (P1-6),
// never lints its own config or .swarm/** (P2-14), and mine-lints counts distinct tasks with one
// tautology proposal (P2-13), counted from the production lessons writer (W1-C r2). The Main Chat blocked-scope guard (P1-10) is in tests/mod-shell.test.ts.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { estimateTokens, telemetryArtifactDir, telemetryRecordId } from '../shared/schemas'
import { ROUTING_HINT_MAX_TOKENS, formatRoutingHint, initialUiState } from '../shared/ui-state'
import type { SpecCard, TaskPacket, TelemetryOutcome } from '../shared/schemas'
import { AGENT_LINT_FILE, loadAgentLintRules, runAgentLint } from '../supervisor/agent-lint'
import type { AgentLintRule, ChangedFile } from '../supervisor/agent-lint'
import { lessonRecordErrors, readLessons, recordLesson } from '../supervisor/lessons-store'
import { mineLintProposals } from '../supervisor/mine-lints'
import { buildSonnetCoderPrompt, loadInjectedFiles } from '../supervisor/prompts'
import { loadPolicy } from '../supervisor/support'
import { outcomesPath } from '../supervisor/telemetry'
import { SdkAgentTransport } from '../supervisor/transport'
import type { AgentTransportRequest, SdkQueryFn } from '../supervisor/transport'
import { reviewLessonTaskId } from '../supervisor/swarm-engine'
import { CLI, MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, reviewPacket, runMission } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, runCli, stripClock, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const codesOf = (issues: readonly { code: string }[]) => issues.map(issue => issue.code)
const added = (path: string, after: string, before = ''): ChangedFile => ({ path, before, after })

function writeTree(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

// =============================================================================================
// P1-6 · agent-lint fails closed on a malformed verify/agent-lint.json

const BAD_CONFIGS: Record<string, string> = {
  'invalid JSON': '{ "rules": [',
  'schema error': JSON.stringify({ rules: [{ id: 'x', message: 'm', forbid_regex: 'debugger', eval: true }] }),
  'not a rules object': JSON.stringify(['debugger']),
  'regex compile failure': JSON.stringify({ rules: [{ id: 'x', message: 'm', forbid_regex: '(((' }] }),
  'catastrophic regex': JSON.stringify({ rules: [{ id: 'x', message: 'm', forbid_regex: '(a+)+$' }] }),
}

describe('P1-6 · a bad verify/agent-lint.json is a blocking LINT_CONFIG_INVALID finding', () => {
  for (const [label, body] of Object.entries(BAD_CONFIGS)) {
    it(`P1-6a: ${label} blocks the lint (never a throw, never "clean")`, () => {
      const root = tempDir()
      writeTree(root, { [AGENT_LINT_FILE]: body })
      const findings = runAgentLint({ repoRoot: root, cwd: root, specLiterals: [], changedFiles: [added('src/a.js', 'export const a = 1\n')] })
      expect(codesOf(findings)).toContain('LINT_CONFIG_INVALID')
      const config = findings.find(finding => finding.code === 'LINT_CONFIG_INVALID')
      expect(config?.file).toBe(AGENT_LINT_FILE)
      expect(config?.message).toMatch(/fix verify\/agent-lint\.json/)
    })
  }

  it('P1-6a: an unreadable rules file (a directory) fails closed; an absent one stays clean', () => {
    const root = tempDir()
    mkdirSync(join(root, AGENT_LINT_FILE), { recursive: true })
    expect(loadAgentLintRules(root).errors).toHaveLength(1)
    expect(codesOf(runAgentLint({ repoRoot: root, cwd: root, specLiterals: [], changedFiles: [added('src/a.js', 'x\n')] }))).toEqual(['LINT_CONFIG_INVALID'])
    const empty = tempDir()
    expect(runAgentLint({ repoRoot: empty, cwd: empty, specLiterals: [], changedFiles: [added('src/a.js', 'x\n')] })).toEqual([])
  })

  it('P1-6a: explicit rules plus ruleErrors report the load errors as LINT_CONFIG_INVALID', () => {
    const findings = runAgentLint({ cwd: '/nonexistent', specLiterals: [], rules: [], ruleErrors: ['rules[0].forbid_regex: invalid regex: x'], changedFiles: [added('src/a.js', 'x\n')] })
    expect(findings).toEqual([{ code: 'LINT_CONFIG_INVALID', file: AGENT_LINT_FILE, message: 'rules[0].forbid_regex: invalid regex: x; fix verify/agent-lint.json (it fails closed)' }])
  })

  it('P1-6b: `supervisor-cli lint` with only a malformed committed rule exits 1 (was "clean ... 0 rule(s)", exit 0)', { timeout: 30_000 }, async () => {
    const repo = tempRepo()
    repo.write(AGENT_LINT_FILE, JSON.stringify({ rules: [{ id: 'no-console', message: 'no console.log', forbid_regex: '(((' }] }))
    repo.write('src/a.js', 'export const a = 1\n')
    repo.commit('rules')
    repo.write('src/a.js', 'export const a = 1\nconsole.log(a)\n')
    const human = await runCli(CLI, ['lint', '--repo', repo.root], repo.root)
    expect(human.code).toBe(1)
    expect(human.stdout).toMatch(/^LINT_CONFIG_INVALID verify\/agent-lint\.json rules\[0\]\.forbid_regex: invalid regex/m)
    expect(human.stdout).not.toContain('clean')
    const json = await runCli(CLI, ['lint', '--repo', repo.root, '--json'], repo.root)
    expect(json.code).toBe(1)
    expect(json.json.ok).toBe(false)
    expect(codesOf(json.json.findings as { code: string }[])).toEqual(['LINT_CONFIG_INVALID'])
  })

  it('P1-6c: in-loop run_verify fails on a malformed rules file even when verify_cmd exits 0', async () => {
    const repo = repoWith({ 'src/fee.ts': 'export const headers: Record<string, number> = {}\n', 'spec/fee.spec.ts': "import { test } from 'vitest'\n", [AGENT_LINT_FILE]: '{ "rules": [' })
    const answers: string[] = []
    const result = await runWorker(repo, feePacket(), async call => {
      await call('write_target', { path: 'src/fee.ts', content: "export const headers: Record<string, number> = { 'X-Escrow-Fee-Cents': 1 }\n" })
      answers.push(await call('run_verify', {}))
    })
    expect(result.verifyRuns?.[0]).toMatchObject({ exitCode: 0, passed: false, lintCodes: ['LINT_CONFIG_INVALID'] })
    expect(answers[0]).toContain('LINT_CONFIG_INVALID verify/agent-lint.json')
  })
})

// =============================================================================================
// P2-14 · agent-lint never lints its own config or .swarm/**

const TODO_RULES: AgentLintRule[] = [{ id: 'no-todo', message: 'finish the TODO', forbid_regex: 'TODO' }]

describe('P2-14 · no self-lint', () => {
  it('P2-14a: rules never fire on verify/agent-lint.json or .swarm/** (they still fire on code)', () => {
    const findings = runAgentLint({
      cwd: '/nonexistent',
      specLiterals: [],
      rules: TODO_RULES,
      changedFiles: [
        added(AGENT_LINT_FILE, JSON.stringify({ rules: [{ id: 'no-todo', message: 'finish the TODO', forbid_regex: 'TODO' }] })),
        added('.swarm/plan/orch-w1-tasks.json', '{"note": "TODO"}\n'),
        added('.swarm/lessons.jsonl', '{"rule": "TODO"}\n'),
        added('src/a.js', '// TODO\n'),
      ],
    })
    expect(findings).toEqual([{ code: 'LINT_RULE_NO_TODO', file: 'src/a.js', line: 1, message: 'finish the TODO' }])
  })

  it('P2-14b: `supervisor-cli lint` after adding a TODO rule is clean (was LINT_RULE_* on agent-lint.json)', { timeout: 30_000 }, async () => {
    const repo = tempRepo()
    repo.write('src/a.js', 'export const a = 1\n')
    repo.commit('code')
    repo.write(AGENT_LINT_FILE, JSON.stringify({ rules: [{ id: 'no-todo', message: 'no TODO stubs', forbid_regex: 'TODO' }] }))
    const run = await runCli(CLI, ['lint', '--repo', repo.root], repo.root)
    expect(run.stdout).toMatch(/^agent-lint: clean/)
    expect(run.code).toBe(0)
  })
})

// =============================================================================================
// P2-13 · mine-lints: distinct-task support, one unified tautology proposal

const { policy, policyHash } = loadPolicy()

function outcome(task: string, fault: TelemetryOutcome['fault_attribution'], extra: Partial<TelemetryOutcome> = {}, mission = 'mine-probe', attempt = 0): TelemetryOutcome {
  return {
    record_id: telemetryRecordId(mission, 1, task, attempt),
    mission_id: mission,
    wave: 1,
    task_id: task,
    attempt,
    role: 'worker',
    ts: '2026-12-11T10:00:00.000Z',
    skill_version: policy.skill_version,
    policy_hash: policyHash,
    git_head: 'a'.repeat(40),
    tier: 'sonnet',
    model: 'claude-sonnet-5-5',
    prediction: { measured_initial: 30_000, dynamic_reserve: policy.sonnet.dynamicReserve, max_initial_allowed: policy.sonnet.maxInitial, splits_before_admit: 0, verdict: 'ADMIT', measurement_mode: 'exact_count_tokens' },
    actual: {
      peak_context: 60_000,
      turns: 2,
      max_turns: policy.sonnet.maxTurns,
      soft_cap_hit: false,
      hard_cap_hit: false,
      truncations: 0,
      blocked_reads: 0,
      status: 'DONE',
      verify_exit: 0,
      duration_ms: 1_000,
      fresh_input_tokens: 1_000,
      cache_read_input_tokens: 30_000,
      cache_creation_input_tokens: 9_000,
      output_tokens: 2_000,
      total_billed_tokens: 42_000,
      accounting_source: 'RECONCILED_MODEL_USAGE',
    },
    review: { opus_verdict: 'PASS', fix_cycles: 0, failure_category: 'NONE' },
    escalated_for_missing_spec: false,
    user_aborted_after_dispatch: false,
    artifact_dir: telemetryArtifactDir(mission, task),
    first_pass_yield: fault === 'NONE',
    rework_tokens: fault === 'NONE' ? 0 : 4_000,
    rework_ratio: fault === 'NONE' ? 0 : 0.7,
    fault_attribution: fault,
    file_extensions: ['.js'],
    ...extra,
  }
}

function minedRepo(lessons: readonly unknown[], rows: readonly TelemetryOutcome[]): TempRepo {
  const repo = tempRepo()
  const jsonl = (path: string, items: readonly unknown[]) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, items.map(item => canonicalJson(item)).join('\n') + '\n')
  }
  jsonl(join(repo.root, '.swarm', 'lessons.jsonl'), lessons)
  if (rows.length > 0) jsonl(outcomesPath(repo.root), rows)
  return repo
}

// The audit's mine-lints fixture: 1 literal sighting, 1 tautology sighting, 3 fault tasks on .js.
const AUDIT_LESSONS = [
  { rule: "found 'X-Fee-Cents'; the spec says 'X-Escrow-Fee-Cents'", trigger_code: 'DROPPED_LITERAL', occurrences: 1, file_extensions: ['.js'] },
  { rule: 'Tests were tautological: expect(x).toBe(x) proves nothing', occurrences: 1, file_extensions: ['.js'] },
  { rule: "Never call 'eval' anywhere", occurrences: 2 },
]
const AUDIT_ROWS = [outcome('T1', 'MODEL_DRIFT'), outcome('T2', 'MODEL_DRIFT'), outcome('T3', 'PLAN_OMISSION'), outcome('T4', 'NONE')]
const seenOf = (lines: readonly string[], id: string) => /\(seen (\d+)x\)/.exec(lines.find(line => line.startsWith(`  ${id} `)) ?? '')?.[1]

describe('P2-13 · mine-lints support counts distinct tasks', () => {
  it('P2-13a: a 1-sighting literal shows "seen 1x", not one per unrelated drift task (was "seen 4x")', () => {
    const { lines } = mineLintProposals(minedRepo(AUDIT_LESSONS, AUDIT_ROWS).root)
    expect(seenOf(lines, 'literal-x-fee-cents')).toBe('1')
    // F3: a lesson with occurrences 2 is one lesson line, one sighting (the old '2' counted retries).
    expect(seenOf(lines, 'no-call-eval')).toBeUndefined()
  })

  it('P2-13b: every tautological-test lesson variant is ONE proposal with one key; two missions are "seen 2x"', () => {
    const lessons = [taut({ last_mission_id: 'm1' }), { rule: 'Standards (tautology) on .js edits: compute expected values independently of the code under test.', trigger_code: 'STD', occurrences: 1, file_extensions: ['.js', '.ts'], last_mission_id: 'm2' }]
    const { proposals, lines } = mineLintProposals(minedRepo(lessons, [outcome('T1', 'MODEL_DRIFT'), outcome('T2', 'MODEL_DRIFT')]).root)
    expect(proposals.map(item => item.id)).toEqual(['no-tautological-assertion'])
    expect(seenOf(lines, 'no-tautological-assertion')).toBe('2')
    const re = tautRegexOf(proposals)
    for (const hit of ['expect(total.cents).toBe(total.cents)', 'expect(x).toEqual(x)', 'assert.strictEqual(fee, fee)', 'assert.equal(v,v)']) expect(re.test(hit), hit).toBe(true)
    for (const miss of ['expect(total.cents).toBe(500)', 'assert.equal(fee, 5)']) expect(re.test(miss), miss).toBe(false)
  })

  it('P2-13b: the one tautology rule loads clean in agent-lint (both lines <= 80 cols), flags both styles, and a config holding its id dedupes it', () => {
    const repo = minedRepo([taut({ last_mission_id: 'm1' }), taut({ last_mission_id: 'm2' })], [])
    const { proposals, lines } = mineLintProposals(repo.root)
    expect(proposals.map(item => item.id)).toEqual(['no-tautological-assertion'])
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(80)
    const adopted = tempDir()
    writeTree(adopted, { [AGENT_LINT_FILE]: JSON.stringify({ rules: proposals }) })
    const loaded = loadAgentLintRules(adopted)
    expect(loaded.errors).toEqual([])
    const find = (after: string) => runAgentLint({ cwd: adopted, specLiterals: [], rules: loaded.rules, changedFiles: [added('src/a.test.js', after)] }).map(item => item.code)
    expect(find('expect(a).toBe(a)\n')).toContain('LINT_RULE_NO_TAUTOLOGICAL_ASSERTION')
    expect(find('assert.equal(a, a)\n')).toContain('LINT_RULE_NO_TAUTOLOGICAL_ASSERTION')
    expect(find('expect(a).toBe(b)\n')).toEqual([])
    repo.write(AGENT_LINT_FILE, JSON.stringify({ rules: [{ id: 'no-tautological-assertion', forbid_regex: 'x', message: 'm' }] }))
    const again = mineLintProposals(repo.root)
    expect(again.proposals).toEqual([])
    expect(again.lines).toContain('1 already in verify/agent-lint.json')
  })
})

// =============================================================================================
// W1-C r2 F1 · recurrence counted from the production writer (recordLesson), distinct mission/task pairs

const NOW = new Date('2026-12-11T10:00:00.000Z')
async function record(repo: TempRepo, mission_id: string, task_id: string, template: 'std_tautology' = 'std_tautology') {
  return recordLesson(repo.root, { category: 'standards_review', trigger_code: 'STD', edit_targets: ['src/a.js'], template, params: {}, mission_id, task_id } as never, { now: NOW })
}

describe('W1-C r2 F1 · mine-lints counts distinct mission/task pairs written by recordLesson', () => {
  it('2 and 5 missions give "seen 2x" and "seen 5x" from one real lessons line', async () => {
    for (const count of [2, 5]) {
      const repo = tempRepo()
      for (let n = 1; n <= count; n++) await record(repo, `m${n}`, 'T1')
      expect(readLessons(repo.root).lessons).toHaveLength(1)
      const { proposals, lines } = mineLintProposals(repo.root)
      expect(proposals.map(item => item.id)).toEqual(['no-tautological-assertion'])
      expect(seenOf(lines, 'no-tautological-assertion')).toBe(String(count))
    }
  })

  it('the same mission and task retried 3x counts once (no proposal); a second task of that mission counts', async () => {
    const repo = tempRepo()
    for (let n = 0; n < 3; n++) await record(repo, 'm1', 'T1')
    expect(readLessons(repo.root).lessons[0]?.occurrences).toBe(3)
    expect((readLessons(repo.root).lessons[0] as unknown as { seen: string[] }).seen).toEqual(['m1/T1'])
    expect(mineLintProposals(repo.root).proposals).toEqual([])
    await record(repo, 'm1', 'T2')
    expect(seenOf(mineLintProposals(repo.root).lines, 'no-tautological-assertion')).toBe('2')
  })

  it('the seen list is bounded at 20 distinct pairs, keeps the newest, and a line with an invalid seen fails validation', async () => {
    const repo = tempRepo()
    for (let n = 1; n <= 25; n++) await record(repo, `m${n}`, 'T1')
    const lesson = readLessons(repo.root).lessons[0] as unknown as { seen: string[]; occurrences: number }
    expect(lesson.occurrences).toBe(25)
    expect(lesson.seen).toHaveLength(20)
    expect(lesson.seen[19]).toBe('m25/T1')
    expect(lesson.seen).not.toContain('m1/T1')
    expect(lessonRecordErrors({ ...lesson, seen: 'm1/T1' } as never).length).toBeGreaterThan(0)
    expect(lessonRecordErrors({ ...lesson, seen: Array.from({ length: 21 }, (_, i) => `m/${i}`) } as never).length).toBeGreaterThan(0)
  })

  it('legacy lessons without a seen list count one each, per mission', () => {
    expect(mineLintProposals(minedRepo([taut({ last_mission_id: 'm1', occurrences: 9 })], []).root).proposals).toEqual([])
    expect(mineLintProposals(minedRepo([taut({ last_mission_id: 'm1' }), taut({ last_mission_id: 'm2' })], []).root).proposals).toHaveLength(1)
  })

  it('legacy lines of one mission count once even when their rule texts differ; a hand-written seen list is read at most 20 deep', () => {
    const variants = [taut({ last_mission_id: 'm1' }), taut({ rule: 'Tautology in tests', last_mission_id: 'm1' })]
    expect(mineLintProposals(minedRepo(variants, []).root).proposals).toEqual([])
    const seen = Array.from({ length: 30 }, (_, i) => `m${i}/T1`)
    expect(seenOf(mineLintProposals(minedRepo([taut({ seen })], []).root).lines, 'no-tautological-assertion')).toBe('20')
  })

  it('mixed expect-style and assert-style lessons give exactly one tautology proposal', () => {
    const lessons = [taut({ rule: 'Tests were tautological: assert.equal(a, a) proves nothing', last_mission_id: 'm1' }), taut({ last_mission_id: 'm2' }), taut({ rule: 'Standards (tautology) on .js edits: compute expected values independently.', last_mission_id: 'm3' })]
    const { proposals, lines } = mineLintProposals(minedRepo(lessons, []).root)
    expect(proposals.filter(item => item.id.includes('tautolog')).map(item => item.id)).toEqual(['no-tautological-assertion'])
    expect(lines.filter(line => line.includes('tautolog') && line.includes('seen'))).toHaveLength(1)
    expect(seenOf(lines, 'no-tautological-assertion')).toBe('3')
  })
})

describe('W1-C r3 F1/F2 (integration): the engine keys review lessons by task; forbid_regex_also fails closed', () => {
  it('F1/F2: one wave, two tasks, two tautology findings: the engine records two mission/task sightings and mine-lints proposes', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.ts'] })]),
      reviewer: (req, nth) =>
        nth === 1
          ? {
              packet: {
                ...reviewPacket(req, 'PASS', [
                  { outcome_id: 'STD-1', file: 'src/a.ts', issue: 'tautology', required_fix: 'compute the expected value' },
                  { outcome_id: 'STD-2', file: 'src/b.ts', issue: 'tautology', required_fix: 'compute the expected value' },
                ]),
                standards_verdict: 'FAIL',
                standards_findings: ['the test of a is a tautology', 'the test of b is a tautology'],
              },
            }
          : { packet: reviewPacket(req, 'PASS') },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    const lesson = readLessons(repo.root).lessons.find(item => item.trigger_code === 'STD') as unknown as { seen: string[]; occurrences: number }
    expect(lesson.occurrences).toBe(2)
    expect(lesson.seen).toEqual([`${MISSION_ID}/T1`, `${MISSION_ID}/T2`])
    const { proposals, lines } = mineLintProposals(repo.root)
    expect(proposals.map(item => item.id)).toEqual(['no-tautological-assertion'])
    expect(seenOf(lines, 'no-tautological-assertion')).toBe('2')
  })

  it('F1: a lesson is keyed to the one task that owns all its files, else to the mission only', () => {
    const wave = [{ task_id: 'T1', edit_targets: ['src/a.ts', 'test/a.test.ts'] }, { task_id: 'T2', edit_targets: ['src/b.ts'] }]
    expect(reviewLessonTaskId(['src/a.ts'], wave)).toBe('T1')
    expect(reviewLessonTaskId(['src/a.ts', 'test/a.test.ts'], wave)).toBe('T1')
    expect(reviewLessonTaskId(['src/a.ts', 'src/b.ts'], wave)).toBeUndefined()
    expect(reviewLessonTaskId(['src/c.ts'], wave)).toBeUndefined()
    expect(reviewLessonTaskId([], wave)).toBeUndefined()
    // INTEG-1 F3: two wave tasks that both own every named file: no single owner, mission only.
    const shared = [{ task_id: 'T1', edit_targets: ['CHANGELOG.md', 'src/a.ts'] }, { task_id: 'T2', edit_targets: ['CHANGELOG.md', 'src/b.ts'] }]
    expect(reviewLessonTaskId(['CHANGELOG.md'], shared)).toBeUndefined()
    expect(reviewLessonTaskId(['CHANGELOG.md', 'src/b.ts'], shared)).toBe('T2')
  })

  it.each([
    ['an empty string', ''],
    ['a number', 7],
    ['an array', ['BBB']],
    ['a regex that does not compile', '('],
    ['a catastrophic regex', '(a+)+$'],
    ['a regex over the length cap', 'a'.repeat(501)],
  ])('F2: forbid_regex_also as %s is a load error and the rule is not loaded', (_label, also) => {
    const root = tempDir()
    writeTree(root, { [AGENT_LINT_FILE]: JSON.stringify({ rules: [{ id: 'x', message: 'm', forbid_regex: 'debugger', forbid_regex_also: also }] }) })
    const loaded = loadAgentLintRules(root)
    expect(loaded.errors.join('\n')).toMatch(/rules\[0\]\.forbid_regex_also: /)
    expect(loaded.rules.find(rule => rule.id === 'x')?.forbid_regex_also).toBeUndefined()
    expect(codesOf(runAgentLint({ repoRoot: root, cwd: root, specLiterals: [], changedFiles: [added('src/a.js', 'export const a = 1\n')] }))).toContain('LINT_CONFIG_INVALID')
  })
})

// =============================================================================================
// W1-C fix round (F3 F4 F5 F6 F9 F10)

const taut = (lessonExtra: Record<string, unknown> = {}) => ({ rule: 'Tests were tautological: expect(x).toBe(x) proves nothing', occurrences: 1, file_extensions: ['.js'], last_mission_id: 'mine-probe', ...lessonExtra })
/** Each proposed regex on its own (their capture groups are numbered separately). */
const anyOf = (sources: readonly string[]) => ({ test: (text: string) => sources.some(source => new RegExp(source).test(text)) })
const tautRegexOf = (proposals: readonly AgentLintRule[]) => anyOf(proposals.flatMap(item => [item.forbid_regex ?? '(?!)', item.forbid_regex_also ?? '(?!)']))
const tautRegex = () => tautRegexOf(mineLintProposals(minedRepo([taut({ last_mission_id: 'm1' }), taut({ rule: 'Tautology in tests', last_mission_id: 'm2' })], []).root).proposals)

describe('W1-C fix · F3/F4 mine-lints counts distinct tasks, never one task alone', () => {
  it('F3: one lesson plus the telemetry row of the same task is one sighting (no proposal)', () => {
    const { proposals, lines } = mineLintProposals(minedRepo([taut()], [outcome('T1', 'MODEL_DRIFT')]).root)
    expect(proposals).toEqual([])
    expect(seenOf(lines, 'no-tautological-assertion')).toBeUndefined()
  })

  it('F3: lesson occurrences (retries) never add sightings; the same lesson line twice is one sighting per mission', () => {
    expect(mineLintProposals(minedRepo([taut({ occurrences: 3 })], []).root).proposals).toEqual([])
    expect(mineLintProposals(minedRepo([taut(), taut()], []).root).proposals).toEqual([])
  })

  it('F3/M8: two missions with the same task id stay two sightings', () => {
    const rows = [outcome('T1', 'MODEL_DRIFT', {}, 'm1'), outcome('T1', 'MODEL_DRIFT', {}, 'm2')]
    const { proposals, lines } = mineLintProposals(minedRepo([taut({ last_mission_id: 'm1' }), taut({ rule: 'Standards (tautology) on .js edits: compute expected values independently.', last_mission_id: 'm2' })], rows).root)
    expect(proposals.map(item => item.id)).toEqual(['no-tautological-assertion'])
    expect(seenOf(lines, 'no-tautological-assertion')).toBe('2')
  })

  it('F3/M8: the same lesson text in two missions is two sightings; a lesson merges only with its own mission', () => {
    expect(mineLintProposals(minedRepo([taut({ last_mission_id: 'm1' }), taut({ last_mission_id: 'm2' })], []).root).proposals.map(item => item.id)).toContain('no-tautological-assertion')
    const rows = [outcome('T1', 'MODEL_DRIFT', {}, 'm1')]
    expect(mineLintProposals(minedRepo([taut({ last_mission_id: 'm1' }), taut({ last_mission_id: 'm2' })], rows).root).proposals.map(item => item.id)).toContain('no-tautological-assertion')
  })

  it('F4: unrelated drift tasks on a shared extension add nothing to a pattern rule', () => {
    const rows = [outcome('T1', 'MODEL_DRIFT'), outcome('T2', 'MODEL_DRIFT'), outcome('T3', 'PLAN_OMISSION')]
    expect(mineLintProposals(minedRepo([taut()], rows).root).proposals).toEqual([])
  })
})

describe('W1-C fix · F5 a present but unloadable rules file fails closed', () => {
  it('F5: a dangling symlink is LINT_CONFIG_INVALID, an absent file stays clean', () => {
    const root = tempDir()
    mkdirSync(join(root, 'verify'), { recursive: true })
    symlinkSync(join(root, 'nowhere.json'), join(root, AGENT_LINT_FILE))
    expect(loadAgentLintRules(root).errors).toHaveLength(1)
    expect(codesOf(runAgentLint({ repoRoot: root, cwd: root, specLiterals: [], changedFiles: [added('src/a.js', 'x\n')] }))).toEqual(['LINT_CONFIG_INVALID'])
  })
})

describe('W1-C fix · F6 mutant killers (M7 M14)', () => {
  it('F6/M7 F10: every spelling of the config and .swarm/** is excluded, nested .swarm/ too; lookalikes are linted', () => {
    const files = ['./verify/agent-lint.json', '././verify/agent-lint.json', 'verify//agent-lint.json', 'src/../verify/agent-lint.json', './.swarm/x.js', 'src/../.swarm/x.js', 'pkg/.swarm/x.js', '.swarm\\x.js', 'verify\\agent-lint.json']
    const findings = runAgentLint({ cwd: '/nonexistent', specLiterals: [], rules: TODO_RULES, changedFiles: [...files.map(path => added(path, 'TODO\n')), added('verify/agent-lint.jsonx', 'TODO\n'), added('a.swarm/x.js', 'TODO\n'), added('.swarmx/y.js', 'TODO\n')] })
    expect(findings.map(finding => finding.file).sort()).toEqual(['.swarmx/y.js', 'a.swarm/x.js', 'verify/agent-lint.jsonx'])
  })

  it('F6/M14: run_verify tells the worker a broken rules file is a broken_toolchain blocker', async () => {
    const repo = repoWith({ 'src/fee.ts': 'export const headers: Record<string, number> = {}\n', 'spec/fee.spec.ts': "import { test } from 'vitest'\n", [AGENT_LINT_FILE]: '{ "rules": [' })
    const answers: string[] = []
    await runWorker(repo, feePacket(), async call => {
      await call('write_target', { path: 'src/fee.ts', content: "export const headers: Record<string, number> = { 'X-Escrow-Fee-Cents': 1 }\n" })
      answers.push(await call('run_verify', {}))
    })
    expect(answers[0]).toContain('report_blocker kind broken_toolchain')
  })
})

describe('W1-C fix · F9 the tautology regexes', () => {
  const rule = tautRegex
  it('F9: catches spaced and assert-style tautologies', () => {
    const re = rule()
    for (const hit of ['expect(x).toBe(x)', 'expect( x ).toBe( x )', 'expect(a.b).toStrictEqual(a.b)', 'expect(a).toEqual(a)', 'expect(f(x)).toBe(f(x))', 'assert.equal(a,  a)', 'assert.strictEqual(a, a)', 'assert.deepEqual(a, a)', 'assert.deepStrictEqual(a,a)', 'assertEquals(a, a)', 'assert.equal(v,v)']) expect(re.test(hit), hit).toBe(true)
  })
  it('F9: no false positives on look-alikes', () => {
    const re = rule()
    for (const miss of ['expect(fn).toHaveBeenCalledWith(fn)', 'expect(list).toContain(list)', 'expect(x).toBeGreaterThanOrEqual(x)', 'setEqual(key, key)', 'isEqual(a, a)', 'expect(a).toEqual(b)', 'assert.equal(a, a.length)', 'expect(x).toBe(x + 1)', 'expect(n).toEqual(n * 2)', 'assert.equal(a, a + 1)', 'assert.equal(total, total - fee)', 'expect(a).toBe(a.b)', 'expect(1).toBe(10)', 'deepEqual(obj.a, obj.ab)']) expect(re.test(miss), miss).toBe(false)
  })
})

describe('W1-C r2 · the blocked hint never replaces an APPROVED / running / staged hint (plain flag)', () => {
  it('keeps the pending-approval and running hints and adds nothing', () => {
    const blocked = { missionId: 'm1', status: 'BLOCKED' }
    const approved = formatRoutingHint({ ...initialUiState(), pendingApproval: { missionId: 'p1', missionHash: 'h'.repeat(64), status: 'APPROVED' } } as never, 'auto', blocked)
    expect(approved).toContain('dispatch_swarm')
    expect(approved).not.toContain('never edit its files')
    const staged = formatRoutingHint({ ...initialUiState(), pendingApproval: { missionId: 'p1', missionHash: 'h'.repeat(64), status: 'PENDING_APPROVAL' } } as never, 'auto', blocked)
    expect(staged).toContain('staged for /approve')
    expect(staged).not.toContain('never edit its files')
    expect(formatRoutingHint(initialUiState(), 'auto', blocked)).toContain('never edit its files')
  })
})

describe('W1-C fix · F8 the blocked hint stays within the per-turn cap', () => {
  it('F8: a 64-char mission id in strict and auto stays under ROUTING_HINT_MAX_TOKENS, untruncated, strict guidance kept', () => {
    const blocked = { missionId: 'm'.repeat(64), status: 'BLOCKED' }
    for (const mode of ['auto', 'strict'] as const) {
      const hint = formatRoutingHint(initialUiState(), mode, blocked)
      expect(estimateTokens(hint), mode).toBeLessThan(ROUTING_HINT_MAX_TOKENS)
      expect(hint, mode).toContain('/swarm-reset')
    }
    expect(formatRoutingHint(initialUiState(), 'strict', blocked)).toContain('scout_repo')
    expect(formatRoutingHint(initialUiState(), 'off', blocked)).toContain('cswarm (off)')
  })
})

// =============================================================================================
// The in-loop worker harness (a fake SDK driving the real SdkAgentTransport tools)

type FakeTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[] }> }
type Call = (name: string, args: Record<string, unknown>) => Promise<string>

const FEE_RESULT = '{"status":"DONE","files_changed":["src/fee.ts"],"verify":{"cmd":"x","exit_code":0,"passed":true,"summary":"ok"},"notes":"n"}'

function fakeSdk(script: (call: Call) => Promise<void>): { query: SdkQueryFn; factory: (name: string, list: unknown[]) => never } {
  let tools: FakeTool[] = []
  const factory = (_name: string, list: unknown[]) => {
    tools = list as FakeTool[]
    return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
  }
  const query = ((args: { prompt: AsyncIterable<unknown> }) =>
    (async function* () {
      await args.prompt[Symbol.asyncIterator]().next()
      const call: Call = async (name, input) => {
        const tool = tools.find(item => item.name === name) as FakeTool
        return stripClock((await tool.handler(input, {})).content.map(part => part.text).join(''))
      }
      await script(call)
      yield { type: 'result', subtype: 'success', is_error: false, result: FEE_RESULT, modelUsage: {} }
    })()) as unknown as SdkQueryFn
  return { query, factory }
}

function feePacket(card?: SpecCard): TaskPacket {
  return {
    ...cand('T1', { edit_targets: ['src/fee.ts', 'spec/fee.spec.ts'], verify_cmd: 'grep -q Cents src/fee.ts' }),
    worker_id: 'w1-T1',
    worktree: '.swarm/wt/w1-T1',
    receipt_hash: 'f'.repeat(64),
    task_mode: 'wiring',
    ...(card === undefined ? {} : { spec_card: card }),
  }
}

async function runWorker(repo: TempRepo, task: TaskPacket, script: (call: Call) => Promise<void>) {
  const head = repo.git('rev-parse', 'HEAD')
  const prompt = buildSonnetCoderPrompt({ mission: missionOf(anchorOf(['OC-1'], [])), task, files: loadInjectedFiles(repo.root, head, task) })
  const request: AgentTransportRequest = { role: 'sonnet_coder', agentRunId: 'w1-T1', ledgerRole: 'worker', missionId: MISSION_ID, wave: 1, taskId: 'T1', taskTitle: task.title, prompt, repoRoot: repo.root, cwd: repo.root, task, preInjected: task.edit_targets, maxTurns: 8 }
  const fake = fakeSdk(script)
  return new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(request)
}
