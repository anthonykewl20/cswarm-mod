// v0.1.17 real monolith audit: the one $0, deterministic scenario that scripts/e2e-smoke.mjs and the
// enterprise soak both run (each asserts the facts it returns), so the gates exercise edit_slices the
// way the live #4150 / #4151 mightybox run needed them:
//   - an ~80,000-token PHP service and a ~70,000-token Laravel Feature *Test.php admitted through
//     disjoint edit_slices (header + [FIXTURE/SETUP] helpers + target methods + eof_append), every
//     symbol of both listed in the file index;
//   - SLICE_WINDOW_TOO_WIDE on the live run's 1-1310 half-file window;
//   - MONOLITH_SLICE_GUARD on a whole-file read and LINT_EDIT_OUTSIDE_SLICE on an out-of-slice hunk;
//   - a re-run after a 0-commit PLAN_NEEDS_USER stop (#232: no planning attempt wrote a plan): no
//     STAGING_BRANCH_EXISTS, run 1 archived whole to .swarm/history, and per-run (never cumulative)
//     orch_tokens in outcomes.jsonl.
// No model, no network: the agents are scripted with fixed token counts.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { anchorHashPreimage } from '../shared/schemas'
import type { MissionOutcome, MissionPacket, OutcomeAnchor, ReviewPacket, TaskPacket } from '../shared/schemas'
import { buildSymbolMap } from '../shared/symbol-index'
import { runAgentLint } from './agent-lint'
import { readBoard } from './board-store'
import { measureTask } from './measure-task'
import { SLICE_WINDOW_MAX_LINES } from './plan-check'
import { PLANNER_MAX_ATTEMPTS } from './planner/activity'
import { buildFileIndex } from './preflight'
import { CswarmError, loadPolicy, messageOf, sha256Hex } from './support'
import { SwarmEngine } from './swarm-engine'
import { outcomesPath } from './telemetry'
import { buildLedgerEntry, monolithReadRefusal } from './transport'
import type { AgentTransport, AgentTransportRequest, AgentTransportResult } from './transport'

export const AUDIT_SERVICE = 'backend/app/Services/SiteHealthService.php'
export const AUDIT_FEATURE = 'backend/tests/Feature/Monitoring/ProbeSiteHealthJobTest.php'

const GIT_ENV = { GIT_AUTHOR_NAME: 'cswarm', GIT_AUTHOR_EMAIL: 'cswarm@example.invalid', GIT_COMMITTER_NAME: 'cswarm', GIT_COMMITTER_EMAIL: 'cswarm@example.invalid' }
const git = (root: string, ...args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV } }).trim()
const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
function initRepo(root: string, files: Record<string, string>): void {
  mkdirSync(root, { recursive: true })
  git(root, 'init', '-q', '-b', 'main')
  for (const [path, text] of Object.entries(files)) write(root, path, text)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'fixture')
}

// ---------------------------------------------------------------------------------------------
// The two monoliths (shaped like mightybox's SiteHealthService.php and ProbeSiteHealthJobTest.php)

function sibling(index: number): string {
  const name = `collectSignal${String(index).padStart(3, '0')}`
  return `    /**
     * Collects health signal #${index} for a site and normalises it into a score in 0..100.
     */
    public function ${name}(Site $site, array $probes): array
    {
        $weight = ${(index % 7) + 1};
        $samples = [];
        foreach ($probes as $probe) {
            if (!isset($probe['status'], $probe['latency_ms'])) {
                continue;
            }
            $latency = (int) $probe['latency_ms'];
            $ok = $probe['status'] === 'ok';
            $samples[] = ['ok' => $ok, 'latency' => $latency, 'score' => $ok ? max(0, 100 - intdiv($latency, 10 * $weight)) : 0];
        }
        if ($samples === []) {
            return ['signal' => '${name}', 'score' => null, 'samples' => 0];
        }
        $average = intdiv(array_sum(array_column($samples, 'score')), count($samples));
        $this->cache[$site->id]['${name}'] = $average;
        return ['signal' => '${name}', 'score' => $average, 'samples' => count($samples), 'weight' => $weight];
    }

`
}

const TARGETS = `    public function computeApplicationHealth(Site $site, array $rounds): string
    {
        if ($rounds === []) {
            return self::HEALTHY;
        }
        return $this->consecutiveProbeRounds($rounds) >= self::CONFIRM_ROUNDS ? self::DOWN : self::HEALTHY;
    }

    public function consecutiveProbeRounds(array $rounds): int
    {
        $count = 0;
        for ($i = count($rounds) - 1; $i >= 0 && $rounds[$i]['status'] !== 'ok'; $i--) {
            $count++;
        }
        return $count;
    }

`

/** A SiteHealthService.php of at least `minBytes` bytes with the #4150 methods in the middle. */
export function auditServiceMonolith(minBytes: number): string {
  const parts = ["<?php\n\nnamespace App\\Services;\n\nuse App\\Models\\Site;\nuse Illuminate\\Support\\Collection;\n\nclass SiteHealthService\n{\n    public const HEALTHY = 'healthy';\n    public const DOWN = 'down';\n    public const CONFIRM_ROUNDS = 2;\n\n    private array $cache = [];\n\n"]
  let bytes = (parts[0] as string).length
  let placed = false
  for (let index = 1; bytes < minBytes || !placed; index++) {
    const body = !placed && bytes >= minBytes / 2 ? TARGETS : sibling(index)
    if (body === TARGETS) placed = true
    parts.push(body)
    bytes += body.length
  }
  parts.push('}\n')
  return parts.join('')
}

const FEATURE_HEAD = `<?php

namespace Tests\\Feature\\Monitoring;

use App\\Jobs\\Monitoring\\ProbeSiteHealthJob;
use App\\Models\\Site;
use Illuminate\\Foundation\\Testing\\RefreshDatabase;
use Illuminate\\Support\\Facades\\Http;
use PHPUnit\\Framework\\Attributes\\Test;
use Tests\\TestCase;

class ProbeSiteHealthJobTest extends TestCase
{
    use RefreshDatabase;

    private int $rounds = 0;

    protected function setUp(): void
    {
        parent::setUp();
        Http::preventStrayRequests();
    }

    private function setupSiteWithProbe(array $overrides = []): Site
    {
        return Site::factory()->create(array_merge(['status' => 'active'], $overrides));
    }

    private function makeAndRunJob(Site $site): void
    {
        $this->rounds++;
        (new ProbeSiteHealthJob($site))->handle();
    }

`

function featureTest(index: number): string {
  const n = String(index).padStart(3, '0')
  const body = `    {
        $site = $this->setupSiteWithProbe(['name' => 'site-${n}']);
        Http::fake(['*/wp-json/*' => Http::response(['ok' => true, 'round' => ${index}], 200), '*/wp-cron.php' => Http::response('', ${index % 3 === 0 ? 500 : 200})]);
        $this->makeAndRunJob($site);
        $probe = $site->healthProbes()->latest('id')->first();
        $this->assertNotNull($probe);
        $this->assertSame(${index % 3 === 0 ? "'warning'" : "'healthy'"}, $probe->status);
        $this->assertLessThanOrEqual(${1000 + index}, $probe->latency_ms);
    }

`
  if (index % 3 === 0) return `    #[Test]\n    public function a_probe_round_${n}_records_its_reading(): void\n${body}`
  if (index % 3 === 1) return `    /** @test */\n    public function it_keeps_round_${n}_healthy(): void\n${body}`
  return `    public function test_round_${n}_reading_is_published_once(): void\n${body}`
}

/** A Laravel Feature *Test.php of at least `minBytes` bytes: header, setUp, helpers, tests declared three ways. */
export function auditFeatureMonolith(minBytes: number): string {
  const parts = [FEATURE_HEAD]
  let bytes = FEATURE_HEAD.length
  for (let index = 1; bytes < minBytes; index++) {
    const helper = index % 20 === 0 ? `    private function fakeSignedEndpoints${String(index).padStart(3, '0')}(Site $site): void\n    {\n        Http::fake([$site->url => Http::response(['signed' => true], 200)]);\n    }\n\n` : ''
    const body = `${helper}${featureTest(index)}`
    parts.push(body)
    bytes += body.length
  }
  parts.push('}\n')
  return parts.join('')
}

// ---------------------------------------------------------------------------------------------
// The re-run mission (a tiny JS repo, so the scripted run 2 really merges and verifies)

const VERIFY = 'node --test test/*.test.js'
const LIMITER = ['export function createBucket(capacity = 10) {', '  return { capacity, tokens: capacity }', '}', ''].join('\n')
const LIMITER_TAKE = [LIMITER.trimEnd(), '', 'export function take(bucket, cost = 1) {', "  if (cost < 0) throw new RangeError('cost must be non-negative')", '  if (cost === 0) return true', '  if (bucket.tokens >= cost) {', '    bucket.tokens = bucket.tokens - cost', '    return true', '  }', '  return false', '}', ''].join('\n')
const TAKE_TESTS = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { createBucket, take } from '../src/rate-limiter.js'",
  '',
  "test('take spends the last token exactly at capacity', () => {",
  '  const bucket = createBucket(3)',
  '  assert.equal(take(bucket, 3), true)',
  '  assert.equal(bucket.tokens, 0)',
  '  assert.equal(take(bucket, 1), false)',
  '})',
  "test('a zero cost always passes, even on an empty bucket', () => assert.equal(take(createBucket(0), 0), true))",
  "test('a negative cost is a RangeError', () => assert.throws(() => take(createBucket(), -1), RangeError))",
  '',
].join('\n')

export const AUDIT_RERUN_MISSION_ID = 'rate-limiter-take'

function rerunMission(): MissionPacket {
  const body = {
    final_outcome_summary: 'take() spends bucket tokens and refuses a negative cost',
    must_be_true: [{ id: 'OC-1', assertion: 'take() spends tokens and refuses a negative cost' }],
    must_not_break: [{ id: 'INV-1', invariant: 'createBucket() keeps its default capacity of 10' }],
    proof_contract: [{ id: 'PR-1', type: 'automated_test' as const, cmd: VERIFY, expected: 'PR-1 passes' }],
  }
  const anchor: OutcomeAnchor = { anchor_hash: sha256Hex(anchorHashPreimage(body)), ...body }
  return { mission_id: AUDIT_RERUN_MISSION_ID, goal: 'Add take() to the rate limiter', scope: ['src', 'test'], non_goals: ['Refill over time'], constraints: ['No new dependencies'], acceptance: ['take() spends tokens'], open_questions: [], outcome_anchor: anchor }
}

/** Scripted agents with fixed token counts (1,000 fresh + 4,000 cache read + 500 cache write + 300 output each). */
class AuditTransport implements AgentTransport {
  constructor(private readonly plan: boolean) {}

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    let packet: unknown
    let planned = false
    if (request.role === 'opus_orchestrator') {
      if (!this.plan) packet = { status: 'BLOCKED', reason: 'could not plan' }
      else {
        const tools = request.orchestrator
        if (tools === undefined) throw new CswarmError('E2E_NO_TOOLS', 'no orchestrator tools')
        const candidate = { task_id: 'T1', title: 'Add take() to the rate limiter bucket', tier: 'sonnet', read_only_refs: [], edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], contract: 'take(bucket, cost) spends tokens; a negative cost is a RangeError', verify_cmd: VERIFY, depends_on: [], satisfies_outcomes: ['OC-1'], produces_proofs: ['PR-1'], task_mode: 'feature', test_seam: 'take() exported from src/' }
        const measured = (await tools.measureTask({ ...candidate })) as { verdict: string; receipt_hash?: string }
        if (measured.verdict !== 'ADMIT') throw new CswarmError('E2E_MUST_SPLIT', 'T1 must split')
        await tools.planWaves([{ ...candidate, receipt_hash: measured.receipt_hash }])
        packet = { status: 'PLANNED', total_waves: 1, task_ids: ['T1'] }
        planned = true
      }
    } else if (request.role === 'opus_reviewer') {
      const ids = JSON.parse(/"required_ids":(\[[^\]]*\])/.exec(request.prompt.userMessage)?.[1] ?? '[]') as string[]
      const entry = (id: string) => ({ id, status: 'PASS' as const, evidence: `${id} checked in the diff` })
      const review: ReviewPacket = {
        verdict: 'PASS',
        spec_verdict: 'PASS',
        standards_verdict: 'PASS',
        standards_findings: [],
        outcome_matrix: ids.filter(id => id.startsWith('OC-')).map(entry),
        invariant_matrix: ids.filter(id => id.startsWith('INV-')).map(entry),
        proof_matrix: ids.filter(id => id.startsWith('PR-')).map(entry),
        fixes: [],
        summary: 'The wave meets its contracts.',
      }
      packet = review
    } else {
      write(request.cwd, 'src/rate-limiter.js', LIMITER_TAKE)
      write(request.cwd, 'test/take.test.js', TAKE_TESTS)
      packet = { status: 'DONE', files_changed: ['src/rate-limiter.js', 'test/take.test.js'], verify: { cmd: (request.task as TaskPacket).verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' }
    }
    const caps = loadPolicy().policy[request.prompt.tier as 'haiku' | 'sonnet' | 'opus_orchestrator' | 'opus_reviewer']
    const ledgerEntry = buildLedgerEntry({
      request,
      counts: { fresh_input_tokens: 1_000, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 500, output_tokens: 300 },
      source: 'RECONCILED_MODEL_USAGE',
      lifecycle: 'DONE',
      turns: 1,
      peak: 5_500,
      softCap: caps.softCap,
      hardCap: caps.hardCap,
      ...(request.maxTurns === undefined ? {} : { maxTurns: request.maxTurns }),
      startedAt: new Date().toISOString(),
    })
    return {
      outcome: 'COMPLETED',
      finalText: JSON.stringify(packet),
      packet,
      ledgerEntry,
      ...(request.role === 'sonnet_coder' ? { verifyRuns: [] } : {}),
      ...(request.role === 'opus_orchestrator' ? { admitted: [], planned } : {}),
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The scenario

export type MonolithAuditFacts = {
  service: { lines: number; tokens: number; symbols: number }
  feature: { lines: number; tokens: number; symbols: number; fixtures: number; tests: number }
  index: { bytes: number; listed: number; total: number; collapsed: boolean }
  admit: { verdict: string; measured_initial: number; max_initial_allowed: number; windows: number; widest_lines: number }
  too_wide: { code: string; names_window: boolean; advice: boolean }
  guard: { whole_read: string; slice_read_allowed: boolean }
  lint: { outside: string[]; inside: string[] }
  rerun: {
    run1: { status: string; failure_code: string | null; ahead: number }
    run2: { status: string; failure_code: string | null }
    staging_branch_exists: number
    history_dirs: number
    history_has_run1_log: boolean
    history_has_board: boolean
    orch_tokens: number[]
    total_tokens: number[]
    run_ids_match: boolean
    cumulative: boolean
  }
}

/** Runs the whole audit scenario under `dir` (created; an empty temp dir) and returns its deterministic facts. */
export async function runMonolithAuditScenario(dir: string): Promise<MonolithAuditFacts> {
  const service = auditServiceMonolith(160_000)
  const feature = auditFeatureMonolith(140_000)
  const mono = join(dir, 'monolith')
  initRepo(mono, { [AUDIT_SERVICE]: service, [AUDIT_FEATURE]: feature })
  const serviceMap = buildSymbolMap(AUDIT_SERVICE, service)
  const featureMap = buildSymbolMap(AUDIT_FEATURE, feature)

  // 1. Every symbol of both monoliths in the file index.
  const index = buildFileIndex(mono, 'health-flap', [AUDIT_SERVICE, AUDIT_FEATURE], 'computeApplicationHealth consecutiveProbeRounds setupSiteWithProbe makeAndRunJob')
  const all = [...serviceMap.symbols, ...featureMap.symbols]
  const listed = all.filter(symbol => index.text.includes(`L${symbol.start}-${symbol.end}: `)).length

  // 2. Disjoint windows: header + [FIXTURE/SETUP] helpers + target methods + eof_append.
  const named = (map: typeof serviceMap, name: string) => map.symbols.find(symbol => symbol.name === name)
  const span = (symbol: { start: number; end: number; name: string } | undefined) => ({ start_line: symbol?.start ?? 1, end_line: symbol?.end ?? 1, label: symbol?.name ?? '?' })
  const slices = {
    [AUDIT_SERVICE]: [span(named(serviceMap, 'computeApplicationHealth')), span(named(serviceMap, 'consecutiveProbeRounds'))],
    [AUDIT_FEATURE]: [
      { start_line: 1, end_line: featureMap.header?.[1] ?? 1, label: 'header' },
      span(named(featureMap, 'setUp')),
      span(named(featureMap, 'setupSiteWithProbe')),
      span(named(featureMap, 'makeAndRunJob')),
      { start_line: featureMap.eof[0], end_line: featureMap.eof[1] + 1, label: 'eof_append' },
    ],
  }
  const candidate = (editSlices: unknown) => ({
    task_id: 'T4150',
    title: 'Confirm failed probe rounds before flapping health',
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: [AUDIT_SERVICE, AUDIT_FEATURE],
    contract: 'computeApplicationHealth returns down only after consecutiveProbeRounds() >= CONFIRM_ROUNDS; the feature test proves it',
    verify_cmd: 'php artisan test --filter=ProbeSiteHealthJobTest',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    edit_slices: editSlices,
  })
  const admitted = (await measureTask({ manifest: candidate(slices), repo: mono, offlineFallback: true })) as unknown as { verdict: string; measured_initial: number; max_initial_allowed: number; largest_first_breakdown: { kind: string; spec: string }[] }
  const windows = admitted.largest_first_breakdown.filter(piece => piece.kind === 'edit_slice' && /:\d+-\d+$/.test(piece.spec))
  const widest = Math.max(...windows.map(piece => {
    const [, a, b] = /:(\d+)-(\d+)$/.exec(piece.spec) as RegExpExecArray
    return Number(b) - Number(a) + 1
  }))

  // 3. The live run's half-file window.
  // v0.2 E7.2 (#62): the refusal is a MUST_SPLIT verdict carrying it, not a thrown error.
  let tooWide = { code: 'ADMITTED', names_window: false, advice: false }
  try {
    const wide = (await measureTask({ manifest: candidate({ [AUDIT_FEATURE]: [{ start_line: 1, end_line: 1_270, label: 'half the file' }] }), repo: mono, offlineFallback: true })) as { verdict: string; refusals?: { code: string; message: string }[] }
    const refusal = wide.refusals?.[0]
    if (wide.verdict === 'MUST_SPLIT' && refusal !== undefined) tooWide = { code: refusal.code, names_window: refusal.message.includes(`${AUDIT_FEATURE}:1-1310 is 1310 lines`), advice: refusal.message.includes('instead of splitting into T2a/T2b/T2c with the same half-file block') }
  } catch (error) {
    const message = messageOf(error)
    tooWide = { code: error instanceof CswarmError ? error.code : 'ERROR', names_window: message.includes(`${AUDIT_FEATURE}:1-1310 is 1310 lines`), advice: message.includes('instead of splitting into T2a/T2b/T2c with the same half-file block') }
  }

  // 4. MONOLITH_SLICE_GUARD and LINT_EDIT_OUTSIDE_SLICE.
  const bytes = Buffer.byteLength(service)
  const guard = { whole_read: (monolithReadRefusal(AUDIT_SERVICE, { bytes, totalLines: serviceMap.totalLines, slices: slices[AUDIT_SERVICE] }, undefined, undefined) ?? '').split(':')[0] as string, slice_read_allowed: monolithReadRefusal(AUDIT_SERVICE, { bytes, totalLines: serviceMap.totalLines }, 1, 300) === undefined }
  const base = service.split('\n')
  const target = named(serviceMap, 'consecutiveProbeRounds')?.start ?? 1
  const inside = [...base]
  inside.splice(target + 3, 1, '        for ($i = count($rounds) - 1; $i >= 0 && ($rounds[$i]["status"] ?? "fail") !== "ok"; $i--) {')
  const outside = [...base]
  outside.splice(400, 1, '        $weight = 99;')
  const lint = (after: string) => runAgentLint({ cwd: mono, changedFiles: [{ path: AUDIT_SERVICE, before: service, after }], specLiterals: [], rules: [], editSlices: { [AUDIT_SERVICE]: slices[AUDIT_SERVICE] } }).map(finding => finding.code)

  // 5. A 0-commit PLAN_NEEDS_USER stop (#232), then a re-run of the same mission.
  const rerun = join(dir, 'rerun')
  initRepo(rerun, {
    'package.json': '{ "name": "limiter", "private": true, "type": "module" }\n',
    'src/rate-limiter.js': LIMITER,
    'test/rate-limiter.test.js': ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { createBucket } from '../src/rate-limiter.js'", '', "test('createBucket defaults to 10', () => assert.equal(createBucket().capacity, 10))", ''].join('\n'),
  })
  const engine = (plan: boolean) => new SwarmEngine({ repoRoot: rerun, transport: new AuditTransport(plan), cacheStaggerMs: 0, measure: { offlineFallback: true } })
  const run1 = await engine(false).runMission(rerunMission())
  const run1Board = readBoard(rerun)
  const ahead = Number(git(rerun, 'rev-list', '--count', `main..swarm/${AUDIT_RERUN_MISSION_ID}`))
  mkdirSync(join(rerun, '.swarm', 'logs'), { recursive: true })
  writeFileSync(join(rerun, '.swarm', 'logs', 'orch-w1-turn-1-tool-1.log'), 'run 1 orchestrator log\n')
  let run2Status = 'ERROR'
  let run2Code: string | null = null
  try {
    const run2 = await engine(true).runMission(rerunMission())
    run2Status = run2.status
    run2Code = run2.status === 'DONE' ? null : (run2.reason ?? null)
  } catch (error) {
    run2Code = error instanceof CswarmError ? error.code : messageOf(error)
  }
  const run2Board = readBoard(rerun)
  const rows = readFileSync(outcomesPath(rerun), 'utf8')
    .split('\n')
    .filter(line => line.includes('"record_kind":"mission"'))
    .map(line => JSON.parse(line) as MissionOutcome)
  const historyRoot = join(rerun, '.swarm', 'history')
  const historyDirs = existsSync(historyRoot) ? readdirSync(historyRoot) : []
  const first = historyDirs[0] === undefined ? '' : join(historyRoot, historyDirs[0])
  const orchOf = (entries: typeof run1Board.agent_ledger) => entries.filter(entry => entry.role === 'orchestrator').reduce((sum, entry) => sum + entry.total_tokens, 0)

  return {
    service: { lines: serviceMap.totalLines, tokens: serviceMap.tokens, symbols: serviceMap.symbols.length },
    feature: { lines: featureMap.totalLines, tokens: featureMap.tokens, symbols: featureMap.symbols.length, fixtures: featureMap.symbols.filter(symbol => symbol.kind === 'fixture').length, tests: featureMap.symbols.filter(symbol => symbol.kind === 'test').length },
    index: { bytes: Buffer.byteLength(index.text), listed, total: all.length, collapsed: /^L\d+-\d+: \d+ symbols /m.test(index.text) },
    admit: { verdict: admitted.verdict, measured_initial: admitted.measured_initial, max_initial_allowed: admitted.max_initial_allowed, windows: windows.length, widest_lines: widest },
    too_wide: tooWide,
    guard,
    lint: { outside: lint(outside.join('\n')), inside: lint(inside.join('\n')) },
    rerun: {
      run1: { status: run1.status, failure_code: rows[0]?.failure_code ?? null, ahead },
      run2: { status: run2Status, failure_code: run2Code },
      staging_branch_exists: rows.filter(row => row.failure_code === 'STAGING_BRANCH_EXISTS').length + (run2Code === 'STAGING_BRANCH_EXISTS' ? 1 : 0),
      history_dirs: historyDirs.length,
      history_has_run1_log: first !== '' && existsSync(join(first, 'logs', 'orch-w1-turn-1-tool-1.log')),
      history_has_board: first !== '' && existsSync(join(first, 'board.json')),
      orch_tokens: rows.map(row => row.orch_tokens),
      total_tokens: rows.map(row => row.total_tokens ?? -1),
      run_ids_match: rows[0]?.run_id === run1Board.run_id && rows[1]?.run_id === run2Board.run_id && run1Board.run_id !== run2Board.run_id,
      cumulative: rows.length === 2 && (rows[1] as MissionOutcome).orch_tokens === orchOf(run1Board.agent_ledger) + orchOf(run2Board.agent_ledger),
    },
  }
}

/** The facts' fixed expectations, as [label, actual, expected] rows both gates assert one by one. */
export function monolithAuditExpectations(facts: MonolithAuditFacts): Array<[string, unknown, unknown]> {
  return [
    ['service is an ~80k-token monolith', facts.service.tokens >= 80_000, true],
    ['feature test is an ~70k-token monolith', facts.feature.tokens >= 70_000, true],
    ['feature test: setUp + helpers are [FIXTURE/SETUP]', facts.feature.fixtures >= 4, true],
    ['feature test: #[Test] / @test / test_* methods are tests', facts.feature.fixtures + facts.feature.tests, facts.feature.symbols],
    ['file index lists every symbol', facts.index.listed, facts.index.total],
    ['file index needed no collapsed range', facts.index.collapsed, false],
    ['disjoint edit_slices admit both monoliths', facts.admit.verdict, 'ADMIT'],
    ['every admitted window is narrow', facts.admit.widest_lines <= SLICE_WINDOW_MAX_LINES, true],
    ['the 1-1310 window is refused', facts.too_wide.code, 'SLICE_WINDOW_TOO_WIDE'],
    ['the refusal names the window and the fix', [facts.too_wide.names_window, facts.too_wide.advice], [true, true]],
    ['a whole-file read is MONOLITH_SLICE_GUARD', facts.guard.whole_read, 'MONOLITH_SLICE_GUARD'],
    ['a <= 300-line read_slice passes', facts.guard.slice_read_allowed, true],
    ['an out-of-slice hunk is LINT_EDIT_OUTSIDE_SLICE', facts.lint.outside, ['LINT_EDIT_OUTSIDE_SLICE']],
    ['an in-slice hunk passes lint', facts.lint.inside, []],
    ['run 1 stops PLAN_NEEDS_USER with 0 commits', [facts.rerun.run1.status, facts.rerun.run1.failure_code, facts.rerun.run1.ahead], ['NEEDS_USER', 'PLAN_NEEDS_USER', 0]],
    ['the re-run is DONE', [facts.rerun.run2.status, facts.rerun.run2.failure_code], ['DONE', null]],
    ['no STAGING_BRANCH_EXISTS', facts.rerun.staging_branch_exists, 0],
    ['run 1 archived whole to .swarm/history (board + logs)', [facts.rerun.history_dirs, facts.rerun.history_has_board, facts.rerun.history_has_run1_log], [1, true, true]],
    // #232: run 1 is PLANNER_MAX_ATTEMPTS orchestrator sessions of 5,800 tokens each; run 2 plans on its first.
    ['orch_tokens per run, stamped with each run_id', [facts.rerun.orch_tokens, facts.rerun.run_ids_match, facts.rerun.cumulative], [[PLANNER_MAX_ATTEMPTS * 5_800, 5_800], true, false]],
  ]
}
