// v0.1.17 real monolith audit, failing-first. From the live #4150 + #4151 mightybox runs:
//   1. orch-w1 asked for ProbeSiteHealthJobTest.php:1-1310 (47,499 of 46,848 tokens) because its
//      <FILE_INDEX> held no symbol of that file: preflight's 8 KB map budget kept 28 of its 114
//      symbols and the prompt's 4,096-char cut dropped even those. Then it split T2 into T2a/T2b/T2c
//      that each kept the same half-file block (PLAN_NOT_WRITTEN, 6/6 turns).
//   2. the re-run died on STAGING_BRANCH_EXISTS for a swarm/<id> with 0 commits, and each run's
//      .swarm/logs overwrote the last one's.
//   3. outcomes.jsonl said orch_tokens 313,686 (130,443 + 183,243) where the wake-up said 183,243.
// Each block goes red when its fix is reverted.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { BudgetReceipt, MissionOutcome, SwarmEvent, TaskPacket } from '../shared/schemas'
import { SYMBOL_MAP_HEADER_MAX_LINES, buildSymbolMap, formatSymbolMap } from '../shared/symbol-index'
import { canRerun, computeRunTokenSummary, initialUiState, reduceUiState } from '../shared/ui-state'
import { archiveTerminalBoard, newestArchivedBoard } from '../supervisor/board-store'
import { CONTRACT_MAX_OUTCOME_RULES, CONTRACT_WORK_MAX_WORDS, CROWDED_SLICED_RATIO, countOutcomeRules, TASK_TOO_CROWDED, TASK_TOO_MANY_BEHAVIOURS, TASK_TOO_MUCH_WORK, measureTask } from '../supervisor/measure-task'
import { SLICE_WINDOW_MAX_LINES, SLICE_WINDOW_TOO_WIDE } from '../supervisor/plan-check'
import { FILE_INDEX_MONOLITH_MAX_BYTES, buildFileIndex } from '../supervisor/preflight'
import { ORCHESTRATOR_SYSTEM_PROMPT, fileIndexBlock, loadInjectedFiles } from '../supervisor/prompts'
import { calledSignatureWindows, slicedReadRanges } from '../shared/edit-slices'
import { CswarmError, git } from '../supervisor/support'
import { ONE_WAY_DOOR_SLOW_MUTANTS, ONE_WAY_DOOR_SLOW_VERIFY_MAX_MS, describeSplit, mutantCapFor, mutationTimingFor } from '../supervisor/swarm-engine'
import { REDCHECK_TIMEOUT_MS, findMutationSites, redCheckTimeoutMs, runMicroMutation } from '../supervisor/mutation-gate'
import { outcomesPath, readTelemetryOutcomes } from '../supervisor/telemetry'
import type { AgentTransport, AgentTransportRequest } from '../supervisor/transport'
import { formatPlanScaffoldDigest, missionCorpusOf, missionLiteralsOf, preparePlanScaffold } from '../supervisor/plan-prep'
import { buildSessionTools, orchestratorToolFrozen } from '../supervisor/transport'
import { ORCHESTRATOR_FREEZE_TURN, ORCHESTRATOR_MAX_TURNS } from '../shared/task-audit'
import { initStagingWorktree } from '../supervisor/worktree-manager'
import { planWaves } from '../supervisor/plan-waves'
import { PLAN_VERIFY_CMD_PREEXISTING_RED, failingTestCasesOf, failingTestsOf, probeVerifyCommands } from '../supervisor/verify-probe'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, engineFor, missionOf, planVia, repoWith, reviewPacket, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { phpFeatureTestMonolith, phpServiceMonolith, phpTestMonolith } from './fixtures/php-monolith'
import { cleanupTemp, forbidNetwork, oneShot, stripClock, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const SERVICE = 'backend/app/Services/SiteHealthService.php'
const FEATURE = 'backend/tests/Feature/Monitoring/ProbeSiteHealthJobTest.php'
const UNIT = 'backend/tests/Unit/Services/SiteHealthServiceTest.php'
const service = phpServiceMonolith(160_000) // ~80k tokens
const feature = phpFeatureTestMonolith(140_000) // ~70k tokens
const unit = phpTestMonolith(110_000) // ~55k tokens
const GOAL = 'Fix computeApplicationHealth and consecutiveProbeRounds (#4150); ProbeSiteHealthJob deleteWhenMissingModels (#4151)'
const linesOf = (text: string) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0)

function monolithRepo(): TempRepo {
  const repo = tempRepo()
  repo.write(SERVICE, service)
  repo.write(FEATURE, feature)
  repo.write(UNIT, unit)
  repo.commit('monoliths')
  return repo
}

// Readers: each turns one line (a symbol-map line, a refusal, a decision, a repair-prompt head) into its
// fields and throws on any other shape, so a test asserts ids, counts and codes, not the sentence.

/** The capture groups of `pattern` on `text`; throws when `text` is not in that format. */
function fieldsOf(pattern: RegExp, text: string | undefined): string[] {
  const match = pattern.exec(text ?? '')
  if (match === null) throw new Error(`not a ${String(pattern)} line: ${JSON.stringify(text)}`)
  return match.slice(1).map(field => field ?? '')
}

type MapLine = { start: number; end: number; name: string; tokens: number; tags: string[] }
/** One `L<a>-<b>: <name> (~<n> tok)[ [TAG]…]` symbol-map line; tags in printed order. */
function readMapLine(line: string | undefined): MapLine {
  const [start, end, name, tokens, tags] = fieldsOf(/^L(\d+)-(\d+): (.+) \(~(\d+) tok\)((?: \[[A-Z/]+\])*)$/, line)
  return { start: Number(start), end: Number(end), name: name as string, tokens: Number(tokens), tags: (tags as string).split(' ').filter(tag => tag !== '') }
}
/** The symbol-map line of the symbol called `name`. */
const mapLineOf = (text: string, name: string) => readMapLine(text.split('\n').find(line => line.includes(`: ${name} (~`)))

/** describeSplit's `<id> over by N tokens (A of B allowed), largest <spec>; <warning>`, numbers as printed. */
function readSplit(text: string | undefined): { task: string; overBy?: string; measured?: string; allowed?: string; largest?: string; warning?: string } {
  const [task, overBy, measured, allowed, largest, warning] = fieldsOf(/^([\w-]+) (?:over by ([\d,]+) tokens|over budget)(?: \(([\d,]+) of ([\d,]+) allowed\))?(?:, largest (\S+))?(?:; (.+))?$/, text)
  const present = Object.entries({ overBy, measured, allowed, largest, warning }).filter(([, value]) => value !== '')
  return { task: task as string, ...Object.fromEntries(present) }
}

/** The one board decision line that starts with `head` (a code and a run id); throws unless exactly one does. */
function decisionLine(decisions: string, head: string): string {
  const lines = decisions.split('\n').filter(line => line.startsWith(head))
  if (lines.length !== 1) throw new Error(`${lines.length} decisions start with ${JSON.stringify(head)}:\n${decisions}`)
  return lines[0] as string
}

/** The lines of the last `<TAG>` … `</TAG>` block of a prompt; throws when the prompt has none. */
function blockOf(prompt: string | undefined, tag: string): string[] {
  const lines = (prompt ?? '').split('\n')
  const open = lines.lastIndexOf(`<${tag}>`)
  const close = lines.indexOf(`</${tag}>`, open)
  if (open < 0 || close < 0) throw new Error(`no <${tag}> block in ${JSON.stringify(prompt)}`)
  return lines.slice(open + 1, close)
}

/** v0.2 E7.2 (#62): the message of the `code` advisory an ADMIT receipt carries in its warnings. */
async function advisoryOf(pending: Promise<{ verdict: string; warnings: readonly string[] }>, code: string): Promise<string> {
  const result = await pending
  const line = result.verdict === 'ADMIT' ? result.warnings.find(item => item.startsWith(`${code}: `)) : undefined
  if (line === undefined) throw new Error(`expected an ADMIT with a ${code} advisory`)
  return line.slice(code.length + 2)
}

/** v0.2 E7.2 (#62): the message of the `code` refusal a MUST_SPLIT measurement carries (never a throw). */
async function mustSplitOf(pending: Promise<{ verdict: string; refusals?: readonly { code: string; message: string }[] }>, code: string): Promise<string> {
  const result = await pending
  const refusal = result.verdict === 'MUST_SPLIT' ? result.refusals?.find(item => item.code === code) : undefined
  if (refusal === undefined) throw new Error(`expected a MUST_SPLIT with a ${code} refusal`)
  return refusal.message
}

/** The message a pending call is refused with; throws when it is not refused. */
async function refusalOf(pending: Promise<unknown>): Promise<string> {
  try {
    await pending
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected a refusal')
}

// 1.
describe('the orchestrator sees every symbol of every monolith (no blind 1-1310 slice)', () => {
  it('the fixtures have the live geometry: three monoliths over 55k tokens, the feature test over 2,000 lines', () => {
    expect(Math.ceil(Buffer.byteLength(service) / 2)).toBeGreaterThan(79_000)
    expect(Math.ceil(Buffer.byteLength(feature) / 2)).toBeGreaterThan(69_000)
    expect(linesOf(feature)).toBeGreaterThan(2_000)
  })

  it('the file index lists ALL symbols of all three monoliths in one L<a>-<b> line each, and the prompt carries it whole', () => {
    const repo = monolithRepo()
    const index = buildFileIndex(repo.root, 'health-flap', [SERVICE, FEATURE, UNIT], GOAL)
    expect(Buffer.byteLength(index.text)).toBeLessThanOrEqual(FILE_INDEX_MONOLITH_MAX_BYTES)
    for (const [path, text] of [[SERVICE, service], [FEATURE, feature], [UNIT, unit]] as const) {
      const map = buildSymbolMap(path, text)
      expect(map.symbols.length).toBeGreaterThan(60)
      for (const symbol of map.symbols) expect(index.text).toContain(`L${symbol.start}-${symbol.end}: `)
    }
    expect(index.text).not.toContain('more; grep_repo')
    expect(index.text).not.toContain('symbols ') // no collapsed range line was needed
    // The orchestrator's <FILE_INDEX> keeps the LAST symbol of the LAST map (the 4,096-char cut lost it).
    const block = fileIndexBlock(index.text)
    const last = buildSymbolMap(UNIT, unit).symbols.at(-1)
    expect(block).toContain(`L${last?.start}-${last?.end}: `)
    expect(block).not.toMatch(/…\n<\/FILE_INDEX>$/)
  })

  it('setUp and helpers are [FIXTURE/SETUP]; #[Test], @test and test_* methods are tests; mission symbols are [MATCH]', () => {
    const map = buildSymbolMap(FEATURE, feature)
    const kind = (name: string) => map.symbols.find(symbol => symbol.name === name)?.kind
    expect(kind('setUp')).toBe('fixture')
    expect(kind('setupSiteWithProbe')).toBe('fixture')
    expect(kind('makeAndRunJob')).toBe('fixture')
    expect(kind('subflagProvider')).toBe('fixture')
    expect(kind('fakeSignedEndpoints020')).toBe('fixture')
    expect(kind('a_probe_round_003_records_its_reading')).toBe('test') // #[Test]
    expect(kind('it_keeps_round_001_healthy_when_signals_pass')).toBe('test') // /** @test */
    expect(kind('test_round_002_reading_is_published_once')).toBe('test')
    const text = formatSymbolMap(map, 'setupSiteWithProbe and makeAndRunJob', 1e9)
    const setUp = map.symbols.find(symbol => symbol.name === 'setUp')
    expect(mapLineOf(text, 'setUp')).toEqual({ start: setUp?.start, end: setUp?.end, name: 'setUp', tokens: setUp?.tokens, tags: ['[FIXTURE/SETUP]'] })
    const probe = map.symbols.find(symbol => symbol.name === 'setupSiteWithProbe')
    expect(mapLineOf(text, 'setupSiteWithProbe')).toEqual({ start: probe?.start, end: probe?.end, name: 'setupSiteWithProbe', tokens: probe?.tokens, tags: ['[MATCH]', '[FIXTURE/SETUP]'] })
    expect(text).toMatch(/L\d+-\d+: a_probe_round_003_records_its_reading \(~\d+ tok\)\n/)
    // Pest closures in a PHP test file are tests too.
    const pest = buildSymbolMap('tests/Feature/ProbeTest.php', "<?php\n\nuses(Tests\\TestCase::class);\n\nbeforeEach(function () {\n    $this->site = 1;\n});\n\ntest('a probe records its reading', function () {\n    expect(1)->toBe(1);\n});\n\nit('keeps a site healthy', function () {\n    expect(2)->toBe(2);\n});\n")
    expect(pest.symbols.map(symbol => [symbol.name, symbol.kind])).toEqual([
      ['beforeEach', 'fixture'],
      ['test: a probe records its reading', 'test'],
      ['it: keeps a site healthy', 'test'],
    ])
  })

  it('the header is 1..firstSymbol-1 clamped to 140 lines, and eof_append is the last 60 lines', () => {
    const map = buildSymbolMap(FEATURE, feature)
    const setUp = map.symbols[0]
    expect(map.header).toEqual([1, (setUp?.start ?? 0) - 1])
    expect(map.eof).toEqual([linesOf(feature) - 60, linesOf(feature)])
    // A file whose first declaration is at line 1,300 never gets a 1,299-line header.
    const late = `<?php\n${'// generated fixture data\n'.repeat(1_298)}function late() {\n  return 1;\n}\n`
    const lateMap = buildSymbolMap('src/late.php', late)
    expect(lateMap.symbols[0]?.start).toBe(1_300)
    expect(lateMap.header).toEqual([1, SYMBOL_MAP_HEADER_MAX_LINES])
    // The map's second line: `header: L<a>-<b> · eof_append: L<c>-<d> · symbols: N (…)`.
    const windows = formatSymbolMap(lateMap, '', 1e9).split('\n')[1]
    expect(fieldsOf(/^header: L(\d+)-(\d+) · eof_append: L(\d+)-(\d+) · symbols: (\d+) \(/, windows)).toEqual(['1', '140', String(linesOf(late) - 60), String(linesOf(late)), '1'])
  })

  it('over its byte budget the map collapses untagged runs into range lines: every line stays mapped, [MATCH] and [FIXTURE/SETUP] stay', () => {
    const map = buildSymbolMap(FEATURE, feature)
    const text = formatSymbolMap(map, 'setupSiteWithProbe', 3_000)
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(3_000)
    expect(text).toContain('[MATCH] [FIXTURE/SETUP]')
    expect(text).toMatch(/L\d+-\d+: \d+ symbols /)
    const ranges = [...text.matchAll(/^L(\d+)-(\d+): /gm)].map(hit => [Number(hit[1]), Number(hit[2])] as const)
    expect(ranges[0]?.[0]).toBe(map.symbols[0]?.start)
    expect(ranges.at(-1)?.[1]).toBe(map.symbols.at(-1)?.end)
  })
})

// 1b.
describe('SLICE_WINDOW_TOO_WIDE: a half-file window is refused with the narrow-slices fix', () => {
  const candidate = (slices: Record<string, { start_line: number; end_line: number; label?: string }[]>) => ({
    task_id: 'T2',
    title: 'Discard ProbeSiteHealthJob when its site is gone',
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: [FEATURE],
    contract: 'ProbeSiteHealthJob declares deleteWhenMissingModels; the feature test proves a deleted site is discarded',
    verify_cmd: 'php artisan test --filter=ProbeSiteHealthJobTest',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    edit_slices: slices,
  })

  it('ProbeSiteHealthJobTest.php:1-1310 is SLICE_WINDOW_TOO_WIDE naming the window, its size, the symbols inside and the fix', async () => {
    const repo = monolithRepo()
    // v0.2 E7.2 (#62): a MUST_SPLIT verdict carrying the refusal, not a thrown error.
    const message = await mustSplitOf(measureTask({ manifest: candidate({ [FEATURE]: [{ start_line: 1, end_line: 1_270, label: 'half the file' }] }), repo: repo.root, offlineFallback: true }), SLICE_WINDOW_TOO_WIDE)
    // `<task>: <path>:<a>-<b> is N lines (~tokens; caps) holding K symbols (<name> L<a>-<b>, …). <advice>`
    const [task, path, from, to, size, held, inside, advice] = fieldsOf(/(T\w+): (\S+):(\d+)-(\d+) is (\d+) lines \([^)]*\) holding (\d+) symbols \(([^)]*)\)\. (.+)$/, message)
    expect([task, path, from, to, size]).toEqual(['T2', FEATURE, '1', '1310', '1310'])
    const map = buildSymbolMap(FEATURE, feature)
    expect(held).toBe(String(map.symbols.filter(symbol => symbol.start <= 1_310).length))
    const span = (name: string) => {
      const symbol = map.symbols.find(item => item.name === name)
      return [name, String(symbol?.start), String(symbol?.end)]
    }
    expect((inside as string).split(', ').slice(0, 2).map(item => fieldsOf(/^(\w+) L(\d+)-(\d+)$/, item))).toEqual([span('setUp'), span('setupSiteWithProbe')])
    // prose-pin-ok: the advice is the orchestrator's re-slicing instruction (live #4150: it split T2 three ways around one half-file block).
    expect(advice).toBe('Narrow `edit_slices` to disjoint surgical windows (`header` + specific `[FIXTURE/SETUP]` / target methods + `eof_append`, typically <= 300 combined lines) instead of splitting into T2a/T2b/T2c with the same half-file block.')
  })

  it('the same edit as disjoint windows (header + setUp/helpers + eof_append) is admitted, every window <= 400 lines', async () => {
    const repo = monolithRepo()
    const map = buildSymbolMap(FEATURE, feature)
    const fixture = map.symbols.filter(symbol => symbol.kind === 'fixture').slice(0, 3)
    const slices = [
      { start_line: 1, end_line: map.header?.[1] ?? 1, label: 'header' },
      ...fixture.map(symbol => ({ start_line: symbol.start, end_line: symbol.end, label: symbol.name })),
      { start_line: map.eof[0], end_line: map.eof[1] + 1, label: 'eof_append' },
    ]
    const receipt = (await measureTask({ manifest: candidate({ [FEATURE]: slices }), repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict).toBe('ADMIT')
    const windows = receipt.largest_first_breakdown.filter(piece => piece.kind === 'edit_slice' && piece.spec.startsWith(`${FEATURE}:`))
    expect(windows.length).toBeGreaterThan(0)
    for (const piece of windows) {
      const [, a, b] = /:(\d+)-(\d+)$/.exec(piece.spec) as RegExpExecArray
      expect(Number(b) - Number(a) + 1).toBeLessThanOrEqual(SLICE_WINDOW_MAX_LINES)
    }
  })

  it('a MUST_SPLIT refusal of a sliced task carries the SLICE_WINDOW_TOO_WIDE guidance to the orchestrator', () => {
    const warning = `${SLICE_WINDOW_TOO_WIDE}: T2c: ${FEATURE}:1-390 is 390 lines. Narrow \`edit_slices\` to disjoint surgical windows`
    const text = describeSplit('T2c', {
      over_by: 651,
      measured_initial: 47_499,
      max_initial_allowed: 46_848,
      largest_first_breakdown: [{ spec: `${FEATURE}:1-390` }],
      warnings: [warning],
    })
    expect(readSplit(text)).toEqual({ task: 'T2c', overBy: '651', measured: '47,499', allowed: '46,848', largest: `${FEATURE}:1-390`, warning })
  })
})

// ---- a two-run mission: run 1 stops NEEDS_USER PLAN_NEEDS_USER (#232) with 0 commits, run 2 plans and finishes.
const VERIFY = 'node --test test/*.test.js'
const BASE = ['export function createBucket(capacity = 10) {', '  return { capacity, tokens: capacity }', '}', ''].join('\n')
const TAKE = [BASE.trimEnd(), '', 'export function take(bucket, cost = 1) {', "  if (cost < 0) throw new RangeError('cost must be non-negative')", '  if (cost === 0) return true', '  if (bucket.tokens >= cost) {', '    bucket.tokens = bucket.tokens - cost', '    return true', '  }', '  return false', '}', ''].join('\n')
const TESTS = [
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
const limiterRepo = () =>
  repoWith({
    'package.json': '{ "name": "limiter", "private": true, "type": "module" }\n',
    'src/rate-limiter.js': BASE,
    'test/rate-limiter.test.js': ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { createBucket } from '../src/rate-limiter.js'", '', "test('createBucket defaults to 10', () => assert.equal(createBucket().capacity, 10))", ''].join('\n'),
  })
const mission = () => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]))
const plan = (req: AgentTransportRequest) => planVia(req, [{ ...cand('T1', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'take() exported from src/' } as never])
const worker = (req: AgentTransportRequest): Partial_ => {
  writeText(join(req.cwd, 'src/rate-limiter.js'), TAKE)
  writeText(join(req.cwd, 'test/take.test.js'), TESTS)
  return { packet: { status: 'DONE', files_changed: ['src/rate-limiter.js', 'test/take.test.js'], verify: { cmd: (req.task as TaskPacket).verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
const giveUp = () => new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'BLOCKED', reason: 'could not plan' } }) })
const missionLines = (root: string): MissionOutcome[] =>
  readFileSync(outcomesPath(root), 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.record_kind === 'mission') as unknown as MissionOutcome[]
const STAGING = `swarm/${MISSION_ID}`

// 2.
describe('a 0-commit swarm/<id> never blocks a re-run, and every run keeps its own logs', () => {
  it('initStagingWorktree resets a 0-ahead swarm/<id> to the base; one with commits is STAGING_BRANCH_EXISTS naming the count', async () => {
    const repo = limiterRepo()
    const head = repo.git('rev-parse', 'HEAD')
    await initStagingWorktree(repo.root, MISSION_ID, head)
    const again = await initStagingWorktree(repo.root, MISSION_ID, head)
    expect(again).toMatchObject({ branchName: STAGING, head, reused: false, resetFromZeroAhead: true })
    // A real commit on the branch is protected.
    writeText(join(again.worktreePath, 'src/extra.js'), 'export const extra = 1\n')
    repo.git('-C', again.worktreePath, 'add', 'src/extra.js')
    repo.git('-C', again.worktreePath, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'work')
    let code = ''
    let message = ''
    try {
      await initStagingWorktree(repo.root, MISSION_ID, head)
    } catch (error) {
      code = (error as CswarmError).code
      message = (error as CswarmError).message
    }
    expect(code).toBe('STAGING_BRANCH_EXISTS')
    expect(fieldsOf(/ already exists with (\d+) (commits?) not on ([0-9a-f]+);/, message)).toEqual(['1', 'commit', head.slice(0, 12)])
  })

  it('a re-run after a 0-commit PLAN_NEEDS_USER stop succeeds (no STAGING_BRANCH_EXISTS) and run 1 is archived whole in .swarm/history', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const first = await runMission(repo, mission(), giveUp())
    expect(first.result.status).toBe('NEEDS_USER')
    expect(first.result.reason).toMatch(/^PLAN_NEEDS_USER: /)
    expect(repo.git('rev-list', '--count', `HEAD..${STAGING}`)).toBe('0')
    const run1 = first.board.run_id as string
    expect(run1).toMatch(/^r\d{8}T\d{6}Z-[0-9a-f]{6}$/)
    // Run 1's logs (the orchestrator's tool logs in the live run).
    mkdirSync(join(repo.root, '.swarm', 'logs'), { recursive: true })
    writeFileSync(join(repo.root, '.swarm', 'logs', 'orch-w1-turn-1-tool-1.log'), 'run 1 log\n')
    mkdirSync(join(repo.root, '.swarm', 'results'), { recursive: true })
    writeFileSync(join(repo.root, '.swarm', 'results', 'orch-w1.json'), '{"run":1}\n')

    const second = await runMission(repo, mission(), new ScriptedTransport({ orchestrator: plan, worker }))
    expect(second.result.reason).toBeUndefined()
    expect(second.result.status).toBe('DONE')
    expect(second.board.run_id).not.toBe(run1)
    expect(missionLines(repo.root).map(row => row.terminal_status)).toEqual(['NEEDS_USER', 'DONE'])
    expect(missionLines(repo.root).some(row => row.failure_code === 'STAGING_BRANCH_EXISTS')).toBe(false)

    const history = join(repo.root, '.swarm', 'history')
    const dirs = readdirSync(history)
    expect(dirs).toHaveLength(1)
    expect(dirs[0]).toMatch(new RegExp(`^\\d{8}T\\d{6}Z-${MISSION_ID}-${run1}$`))
    const dir = join(history, dirs[0] as string)
    expect(readFileSync(join(dir, 'logs', 'orch-w1-turn-1-tool-1.log'), 'utf8')).toBe('run 1 log\n')
    expect(readFileSync(join(dir, 'results', 'orch-w1.json'), 'utf8')).toBe('{"run":1}\n')
    expect((JSON.parse(readFileSync(join(dir, 'board.json'), 'utf8')) as { run_id: string }).run_id).toBe(run1)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'board.json')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(repo.root, '.swarm', 'logs', 'orch-w1-turn-1-tool-1.log'))).toBe(false)
  })

  it('/swarm-reset deletes a 0-ahead swarm/<id> and keeps (and counts) one with commits', { timeout: SLOW }, async () => {
    const blocked = limiterRepo()
    await runMission(blocked, mission(), giveUp())
    const reset = await archiveTerminalBoard(blocked.root)
    expect(reset).toMatchObject({ archived: true, staging_branch: STAGING, staging_branch_deleted: true, staging_branch_ahead: 0 })
    expect(blocked.git('branch', '--list', STAGING)).toBe('')
    expect((reset as { archive_dir: string }).archive_dir).toMatch(/^\.swarm\/history\//)
    expect(newestArchivedBoard(blocked.root)?.archive_dir).toBe((reset as { archive_dir: string }).archive_dir)

    const done = limiterRepo()
    const run = await runMission(done, mission(), new ScriptedTransport({ orchestrator: plan, worker }))
    expect(run.result.status).toBe('DONE')
    const kept = await archiveTerminalBoard(done.root)
    expect(kept).toMatchObject({ archived: true, staging_branch_deleted: false })
    expect((kept as { staging_branch_ahead: number }).staging_branch_ahead).toBeGreaterThan(0)
    expect(done.git('branch', '--list', STAGING)).toContain(STAGING)
  })
})

// 3.
describe('outcomes.jsonl tokens are per run (run_id) and match the wake-up token table', () => {
  it('run 2 reports its own orch_tokens / total_tokens, never run 1 + run 2; every ledger entry carries the run_id', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const first = await runMission(repo, mission(), giveUp())
    const second = await runMission(repo, mission(), new ScriptedTransport({ orchestrator: plan, worker }))
    expect(second.result.status).toBe('DONE')
    const rows = missionLines(repo.root)
    expect(rows).toHaveLength(2)
    const orchOf = (entries: typeof first.board.agent_ledger) => entries.filter(entry => entry.role === 'orchestrator').reduce((sum, entry) => sum + entry.total_tokens, 0)
    const one = orchOf(first.board.agent_ledger)
    const two = orchOf(second.board.agent_ledger)
    expect(one).toBeGreaterThan(0)
    expect(rows[0]).toMatchObject({ run_seq: 1, run_id: first.board.run_id, orch_tokens: one, total_tokens: computeRunTokenSummary(first.board.agent_ledger, 0).grandTotal })
    expect(rows[1]).toMatchObject({ run_seq: 2, run_id: second.board.run_id, orch_tokens: two, total_tokens: computeRunTokenSummary(second.board.agent_ledger, second.board.deterministic_zero_token_steps).grandTotal })
    expect(rows[1]?.orch_tokens).not.toBe(one + two)
    expect(rows[1]?.worker_tokens).toBe(second.board.agent_ledger.filter(entry => entry.role === 'worker' || entry.role === 'fix_worker').reduce((sum, entry) => sum + entry.total_tokens, 0))
    for (const entry of second.board.agent_ledger) expect(entry.run_id).toBe(second.board.run_id)
    const latest = readTelemetryOutcomes(outcomesPath(repo.root)).missions[0]
    expect(latest).toMatchObject({ run_seq: 2, orch_tokens: two })
  })
})

// 4. live gate run 1 (PLAN_NOT_WRITTEN).
describe('a card edited after measurement never voids the last-turn plan', () => {
  // Live #4150/#4151 run 1: T2 and T4 were ADMITted, then plan_waves (now submit_plan) on turn 6 of 6 resent their
  // spec_cards with an invented literal_note field -> INVALID_TASK, no turn left, 237k tokens, 0 code.
  const CARD = { why: 'Prove deleted-site jobs are discarded.', playbook: 'feature', door_type: 'one_way', data_shape: 'queued job rows', verbatim_literals: [], boundary_matrix: [], error_partition: ['missing model: deleted'] }
  const candidate = { task_id: 'T4', title: 'Discard jobs whose site is gone', tier: 'sonnet', read_only_refs: [], edit_targets: ['backend/app/Jobs/TrackableJob.php'], contract: 'deleteWhenMissingModels = true', verify_cmd: 'php vendor/bin/phpunit', depends_on: [], satisfies_outcomes: ['OC-1'], produces_proofs: ['PR-1'], spec_card: CARD }
  const sessionTools = () => {
    const planned: Record<string, unknown>[][] = []
    const session = {
      request: {
        role: 'opus_orchestrator',
        orchestrator: {
          measureTask: async () => ({ verdict: 'ADMIT', receipt_hash: 'a'.repeat(64), measured_initial: 1, max_initial_allowed: 2 }),
          planWaves: async (tasks: Record<string, unknown>[]) => {
            planned.push(tasks)
            return { waves: 1 }
          },
        },
      },
      breaker: { currentTurn: 6, checkTool: () => ({ allow: true }), boundToolOutput: (text: string) => ({ text }), isFastFailed: false },
      admitted: new Map(),
      reads: { record() {} },
      planned: false,
      startedMs: Date.now(),
    }
    const tools = buildSessionTools(session as never)
    const call = async (name: string, args: unknown) => {
      const tool = tools.find(item => item.name === name) as { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }
      const out = await tool.handler(args, {})
      return { text: out.content.map(piece => piece.text).join(''), isError: out.isError === true }
    }
    return { call, planned }
  }

  // v0.2 E7.3 (#63): the plan references receipts; an edit made after ADMIT is refused by name, never silently restored.
  it('submit_plan plans the measured card by reference and refuses a card edited after ADMIT, naming the field', async () => {
    const { call, planned } = sessionTools()
    const measured = await call('measure_task', { candidate })
    expect(measured.text).toContain('ADMIT')
    const edited = await call('submit_plan', { tasks: [{ task_id: 'T4', receipt_hash: 'a'.repeat(64), spec_card: { ...CARD, literal_note: 'cite queue.dlq.threshold_breached in the docblock' } }] })
    expect(edited.isError).toBe(false)
    const refusal = JSON.parse(stripClock(edited.text)) as { ok: boolean; error: { code: string; details: { issues: { code: string; task_id: string; field?: string }[] } } }
    expect(refusal.ok).toBe(false)
    expect(refusal.error.code).toBe('PLAN_REFS_REFUSED')
    expect(refusal.error.details.issues).toEqual([expect.objectContaining({ code: 'PLAN_REF_UNMEASURED_FIELD', task_id: 'T4', field: 'spec_card' })])
    expect(planned).toHaveLength(0)
    const byRef = await call('submit_plan', { tasks: [{ task_id: 'T4', receipt_hash: 'a'.repeat(64) }] })
    expect((JSON.parse(stripClock(byRef.text)) as { ok: boolean }).ok).toBe(true)
    expect(planned[0]?.[0]?.spec_card).toEqual(CARD)
  })

  it('a task with no admitted receipt is refused as unmeasured; nothing is planned', async () => {
    const { call, planned } = sessionTools()
    const out = JSON.parse(stripClock((await call('submit_plan', { tasks: [{ task_id: 'T4', receipt_hash: 'b'.repeat(64) }] })).text)) as { error: { details: { issues: { code: string; task_id: string }[] } } }
    expect(out.error.details.issues).toEqual([expect.objectContaining({ code: 'PLAN_REF_NOT_MEASURED', task_id: 'T4' })])
    expect(planned).toHaveLength(0)
  })
})

// 5. live gate run 2 (PLAN_NOT_WRITTEN).
describe('quoted ticket evidence in the context file is not a deliverable literal', () => {
  // Live #4150/#4151 run 2: 8 of 9 refusals were PLAN_CHECK_DROPPED_LITERAL for DEV site names, a DB
  // table, alert codes and UI copy quoted in the ticket's "Found on live DEV" paragraph.
  const CONTEXT = [
    '# Mission context: health-confirm',
    '',
    'Found on live DEV on 2026-12-12 in `site_health_transitions` (last 24h). `rca3088x-d2` and `apm-woo-retained-1211` go healthy -> critical -> healthy with "Your WordPress admin area is not responding." (`application_health`, "Found in the last health check.").',
    'They fill `failed_jobs` and trip `queue.dlq.threshold_breached` / `queue.dlq.burst_detected`.',
    'A held payout fails with PAYOUT_LOCKED and the X-Health-Round header.',
    '',
  ].join('\n')
  const MISSION = { mission_id: 'health-confirm', goal: 'Confirm application_health over two rounds', acceptance: ["A single critical round gives status 'unknown', reason_key `application_unconfirmed`"], scope: ['backend'] }

  it('context quotes are not required; the mission texts and code-shaped context literals still are', () => {
    const repo = tempRepo()
    repo.write('.swarm/context/health-confirm-context.md', CONTEXT)
    const literals = missionLiteralsOf(repo.root, MISSION as never)
    for (const evidence of ['site_health_transitions', 'rca3088x-d2', 'apm-woo-retained-1211', 'Found in the last health check.', 'queue.dlq.threshold_breached', 'queue.dlq.burst_detected', 'failed_jobs']) expect(literals).not.toContain(evidence)
    for (const required of ['unknown', 'application_unconfirmed', 'PAYOUT_LOCKED', 'X-Health-Round']) expect(literals).toContain(required)
  })
})

// 6. live gate run 3 (PLAN_NOT_WRITTEN).
describe('a downgraded one_way door is refused at measure_task, not on the last plan_waves turn', () => {
  // Live #4150/#4151 run 3: T3 edits TrackableJob.php (authorizeExecution: auth) under a two_way card;
  // plan_waves refused it on turn 5 of 6, the re-measure took turn 6, plan_waves never ran again.
  const JOB = '<?php\nabstract class TrackableJob\n{\n    protected function authorizeExecution(): ?JobExecutionDenial\n    {\n        return $this->policy->authorize($this->site);\n    }\n}\n'
  const task = (door: 'one_way' | 'two_way') => ({
    task_id: 'T3',
    title: 'Discard jobs whose site is gone',
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: ['app/Jobs/TrackableJob.php'],
    contract: 'TrackableJob sets public bool $deleteWhenMissingModels = true',
    verify_cmd: 'php vendor/bin/phpunit',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    spec_card: { why: 'Deleted sites end quietly.', playbook: 'bugfix', door_type: door, verbatim_literals: [], boundary_matrix: [], error_partition: ['otherwise: unchanged'] },
  })

  it('measure_task admits the two_way card with the plan-check advisory (v0.2 #30), and admits it once marked one_way with none', async () => {
    const repo = repoWith({ 'app/Jobs/TrackableJob.php': JOB })
    const twoWay = await measureTask({ manifest: task('two_way'), repo: repo.root, offlineFallback: true })
    expect(twoWay.verdict).toBe('ADMIT')
    const advisory = twoWay.warnings.find(warning => warning.startsWith('PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR: '))
    // `<task>: edits <path> (<signals>) but its spec_card says <door>; mark it <door>`
    expect(fieldsOf(/(T\w+): edits (\S+) \(([^)]*)\) but its spec_card says (\w+); mark it (\w+)\b/, advisory)).toEqual(['T3', 'app/Jobs/TrackableJob.php', 'auth', 'two_way', 'one_way'])
    const oneWay = await measureTask({ manifest: task('one_way'), repo: repo.root, offlineFallback: true })
    expect(oneWay.verdict).toBe('ADMIT')
    expect(oneWay.warnings.filter(warning => warning.startsWith('PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'))).toEqual([])
  })
})

// 7. live gate run 4 (REPEATED_NEED_CONTEXT).
describe('a worker asking for another window of its own sliced monolith gets it', () => {
  // Live #4150/#4151 run 4: T1 edits SiteHealthServiceTest.php through edit_slices and asked for
  // SiteHealthServiceTest.php:900-975; the engine dropped every edit target from the request and
  // stopped with "asked for no file that exists at the staging head".
  it('the requested window joins edit_slices, the task is re-measured, the retry gets it, and the mission is DONE', { timeout: SLOW }, async () => {
    const BIG = 'src/big.js'
    const TESTS = 'test/big.test.js'
    const VERIFY = 'node --test test/*.test.js'
    const fn = (index: number) => `/** Signal ${index}: a scaled reading, kept stable for the dashboards that chart it. */\nexport function f${index}(x) {\n  return x + ${index}\n}\n`
    const big = Array.from({ length: 900 }, (_, index) => fn(index + 1)).join('\n')
    const at = big.split('\n').findIndex(line => line.startsWith('export function f450(')) + 2
    const testBase = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { f1 } from '../src/big.js'\n\ntest('f1 adds one', () => assert.equal(f1(1), 2))\n"
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: testBase })
    const doubled = big.replace('  return x + 450\n', '  return x * 2\n')
    const testT1 = `${testBase.replace('import { f1 }', 'import { f1, f450 }')}test('f450 doubles', () => assert.equal(f450(3), 6))\n`
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [BIG, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'f450() exported from src/big.js', edit_slices: { [BIG]: [{ start_line: at - 2, end_line: at + 1, label: 'f450' }] } } as never]),
      worker: (req, nth) => {
        if (nth === 1) return { outcome: 'NEED_CONTEXT', blocker: { kind: 'missing_slice', summary: 'need f30 for the pattern', requested_paths: [`${BIG}:117-125`] } }
        for (const [path, content] of Object.entries({ [BIG]: doubled, [TESTS]: testT1 })) writeText(join(req.cwd, path), content)
        return { packet: { status: 'DONE', files_changed: [BIG, TESTS], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(run.result.reason).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    expect(run.board.decisions.some(item => item.decision.startsWith(`NEED_CONTEXT T1: re-measured with ${BIG}:117-125`))).toBe(true)
    const retry = transport.calls.filter(call => call.taskId === 'T1').at(-1)?.task as TaskPacket
    expect(retry.edit_slices?.[BIG]?.some(slice => slice.start_line === 117 && slice.end_line === 125)).toBe(true)
    expect(retry.read_only_refs).not.toContain(`${BIG}:117-125`)
  })
})

// 8. live gate run 5 (WORKER_FAILED at 8/8 turns).
describe('a turn-limited worker with edits gets one bounded continuation', () => {
  // Live #4150/#4151 run 5: T1 implemented the change (95 tests, 5 failing) but the 5 failing tests
  // assert the old behaviour outside its edit_slices; it hit 8/8 turns and the task FAILED outright.
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  const BIG = 'src/big.js'
  const TESTS = 'test/big.test.js'
  const VERIFY = 'node --test test/*.test.js'
  const fn = (index: number) => `/** Signal ${index}: a scaled reading, kept stable for the dashboards that chart it. */\nexport function f${index}(x) {\n  return x + ${index}\n}\n`
  const big = Array.from({ length: 900 }, (_, index) => fn(index + 1)).join('\n')
  const at = big.split('\n').findIndex(line => line.startsWith('export function f450(')) + 2
  const head = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport * as m from '../src/big.js'\n\n"
  const tests = `${head}${Array.from({ length: 900 }, (_, index) => `test('f${index + 1} adds ${index + 1}', () => {\n  assert.equal(m.f${index + 1}(1), ${index + 2})\n})\n`).join('\n')}`
  const oldTest = "test('f450 adds 450', () => {\n  assert.equal(m.f450(1), 451)\n})\n"
  const newTest = "test('f450 adds 450', () => {\n  assert.equal(m.f450(3), 6)\n})\n"
  const doubled = big.replace('  return x + 450\n', '  return x * 2\n')
  const testLines = tests.split('\n').length - 1
  const oldAt = tests.split('\n').findIndex(line => line.startsWith("test('f450 adds 450'")) + 1

  class TurnLimited implements AgentTransport {
    readonly inner: ScriptedTransport
    constructor() {
      this.inner = new ScriptedTransport({
        orchestrator: req =>
          planVia(req, [
            {
              ...cand('T1', { edit_targets: [BIG, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }),
              task_mode: 'feature',
              test_seam: 'f450() exported from src/big.js',
              edit_slices: { [BIG]: [{ start_line: at - 2, end_line: at + 1, label: 'f450' }], [TESTS]: [{ start_line: 1, end_line: 4, label: 'header' }, { start_line: testLines - 20, end_line: testLines + 1, label: 'eof_append' }] },
            } as never,
          ]),
        worker: req => {
          if (req.agentRunId.endsWith('-gatefix')) {
            writeText(join(req.cwd, TESTS), readFileSync(join(req.cwd, TESTS), 'utf8').replace(oldTest, newTest))
            return { packet: { status: 'DONE', files_changed: [BIG, TESTS], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'finished the old f450 test' } }
          }
          writeText(join(req.cwd, BIG), doubled)
          writeText(join(req.cwd, TESTS), `${tests}\ntest('f450 doubles', () => assert.equal(m.f450(3), 6))\n`)
          return { outcome: 'FAILED', finalText: 'Now let me update the remaining tests.' }
        },
      })
    }
    async runAgent(request: AgentTransportRequest) {
      const result = await this.inner.runAgent(request)
      return request.role === 'sonnet_coder' && !request.agentRunId.endsWith('-gatefix') ? { ...result, error: MAX_TURNS } : result
    }
  }

  it('the failing test window joins edit_slices, one 4-turn continuation finishes it, every gate reruns, DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: tests })
    const transport = new TurnLimited()
    // As in the live mission: the behaviour change rewrites an existing test's expectation.
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]), { constraints: ['allow_breaking_test_edits: the user asked for a behaviour change that existing tests assert'] })
    const run = await runMission(repo, mission, transport)
    expect(run.result.reason, run.board.decisions.map(item => item.decision).join('\n')).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    expect(run.board.decisions.some(item => item.decision.startsWith('TURN_LIMIT_CONTINUATION w1-T1:') && item.decision.includes(`${TESTS}:${oldAt}-`))).toBe(true)
    const fix = transport.inner.calls.find(call => call.agentRunId.endsWith('-gatefix'))
    const repairHead = blockOf(fix?.prompt.userMessage, 'GATE_REPAIR')[0]
    expect(fieldsOf(/^Your previous pass for (\S+) ran out of turns .*?`([^`]+)` does not pass yet/, repairHead)).toEqual(['T1', VERIFY])
    expect(fix?.task?.edit_slices?.[TESTS]?.some(slice => slice.start_line <= oldAt && oldAt + 2 <= slice.end_line)).toBe(true)
    expect(repo.git('show', `swarm/${MISSION_ID}:${TESTS}`)).toContain('assert.equal(m.f450(3), 6)\n})')
  })

  it('a turn-limited worker that changed no edit target still fails WORKER_FAILED (no continuation)', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: tests })
    const idle = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [BIG, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'f450()', edit_slices: { [BIG]: [{ start_line: at - 2, end_line: at + 1, label: 'f450' }] } } as never]),
      worker: () => ({ outcome: 'FAILED', finalText: 'still reading' }),
    })
    const wrapped = { runAgent: async (request: AgentTransportRequest) => ({ ...(await idle.runAgent(request)), ...(request.role === 'sonnet_coder' ? { error: MAX_TURNS } : {}) }) }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), wrapped)
    expect(run.result.status).toBe('FAILED')
    expect(fieldsOf(/^([A-Z_]+): (\S+): .*Reached maximum number of turns \((\d+)\)/, run.result.reason)).toEqual(['WORKER_FAILED', 'w1-T1', '8'])
    expect(idle.calls.some(call => call.agentRunId.endsWith('-gatefix'))).toBe(false)
  })
})

// 9. live gate run 6 (gate repair changed nothing).
describe('a verify that selects no test is named, and the continuation is told to write the tests', () => {
  // Live #4150/#4151 run 6: T1a's verify filtered on tests it never wrote ("No tests executed!", exit 1);
  // the continuation summarised the failure as "-" and its 4-turn repair edited nothing.
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  const SRC = 'src/limit.js'
  const TEST = 'test/limit.test.js'
  const VERIFY = `grep -q "clamp keeps the cap" ${TEST} 2>/dev/null && node --test ${TEST} || { echo "No tests executed!"; exit 1; }`

  it('the WORKER_TURN_LIMIT reason and the repair prompt say the verify selects no test, and the written test finishes the task', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': '{ "name": "lim", "private": true, "type": "module" }\n', [SRC]: 'export const clamp = (x, cap) => x\n', [TEST]: "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { clamp } from '../src/limit.js'\n\ntest('clamp passes small values', () => assert.equal(clamp(1, 5), 1))\n" })
    const inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [SRC, TEST], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'clamp() exported from src/limit.js' } as never]),
      worker: req => {
        if (req.agentRunId.endsWith('-gatefix')) {
          writeText(join(req.cwd, TEST), `${readFileSync(join(req.cwd, TEST), 'utf8')}test('clamp keeps the cap', () => assert.equal(clamp(9, 5), 5))\n`)
          return { packet: { status: 'DONE', files_changed: [SRC, TEST], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'wrote the clamp test' } }
        }
        writeText(join(req.cwd, SRC), 'export const clamp = (x, cap) => Math.min(x, cap)\n')
        return { outcome: 'FAILED', finalText: 'Next I will write the test.' }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest) => ({ ...(await inner.runAgent(request)), ...(request.role === 'sonnet_coder' && !request.agentRunId.endsWith('-gatefix') ? { error: MAX_TURNS } : {}) }) }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(run.result.reason, run.board.decisions.map(item => item.decision).join('\n')).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    const fix = inner.calls.find(call => call.agentRunId.endsWith('-gatefix'))
    // `verify selects no test (<runner output>): write the tests your contract names so `<cmd>` selects …`
    const [output, cmd] = fieldsOf(/verify selects no test \(([^)]*)\): write the tests your contract names so `([^`]+)` selects/, fix?.prompt.userMessage)
    expect([output === '', cmd]).toEqual([false, VERIFY])
    expect(run.board.decisions.some(item => item.decision.includes('verify selects no test'))).toBe(true)
  })
})

// 10. live gate run 8 (#4058).
describe('a verify_cmd that is already red on a test the mission never asked to fix is refused at plan time', () => {
  // Live run 8: T1's filter included ServerErrorEventCatalogTest, red on base (ticket #4146, not this
  // mission); the worker did its task, verify stayed red, WORKER_REPORTED_FAILED. The probe had seen it.
  const PHPUNIT_RED = '#!/bin/sh\nprintf "PHPUnit 12.5.20\\n\\nThere was 1 failure:\\n\\n1) Tests\\\\Unit\\\\Logging\\\\ServerErrorEventCatalogTest::test_the_catalog_matches\\nfixed event issued but not catalogued\\n\\nFAILURES!\\nTests: 37, Assertions: 90, Failures: 1.\\n"\nexit 1\n'
  const task = (task_id: string, edit_targets: string[]) => ({ task_id, verify_cmd: 'sh bin/phpunit-red', contract: 'c', edit_targets })
  function redRepo(): TempRepo {
    const repo = tempRepo()
    repo.write('bin/phpunit-red', PHPUNIT_RED)
    repo.write('backend/app/Logging/ServerErrorEventPolicy.php', '<?php\n')
    repo.commit('base')
    return repo
  }

  it('failingTestsOf reads PHPUnit, pytest and Jest/Vitest failure lines', () => {
    expect(failingTestsOf('1) Tests\\Unit\\Logging\\ServerErrorEventCatalogTest::test_x\nfoo\n2) Tests\\Feature\\AlphaTest::test_y with data set #1')).toEqual(['ServerErrorEventCatalogTest', 'AlphaTest'])
    expect(failingTestsOf('FAILED tests/test_rate.py::test_take - AssertionError\n FAIL  src/limit.test.ts > clamp')).toEqual(['tests/test_rate.py', 'src/limit.test.ts'])
  })

  it('an unrelated red test is refused with its name; the same red test is accepted when the mission names it or the task edits its file', async () => {
    const repo = redRepo()
    const run = (tasks: object[], missionCorpus: string) => probeVerifyCommands(tasks, { cwd: repo.root, cache: new Map(), logDir: tempDirOf(repo), missionCorpus })
    const refused = await run([task('T1', ['backend/app/Logging/ServerErrorEventPolicy.php'])], 'approve exception_class and user_id for alert.notification_failed')
    expect(refused.map(issue => [issue.code, issue.task_id])).toEqual([[PLAN_VERIFY_CMD_PREEXISTING_RED, 'T1']])
    expect(refused[0]?.message).toContain('ServerErrorEventCatalogTest')
    expect(await run([task('T1', ['backend/app/Logging/ServerErrorEventPolicy.php'])], '#4146 ServerErrorEventCatalogTest red on development')).toEqual([])
    expect(await run([task('T1', ['backend/tests/Unit/Logging/ServerErrorEventCatalogTest.php'])], 'unrelated')).toEqual([])
  })

  it('plan_waves reads the mission from the board and refuses before taking the lock', async () => {
    const repo = redRepo()
    const dir = tempDirOf(repo)
    const tasksPath = join(dir, 'tasks.json')
    const boardPath = join(dir, 'board.json')
    writeFileSync(tasksPath, JSON.stringify({ tasks: [{ ...task('T1', ['backend/app/Logging/ServerErrorEventPolicy.php']), title: 't', tier: 'sonnet', read_only_refs: [], depends_on: [] }] }))
    writeFileSync(boardPath, JSON.stringify({ mission: { mission_id: 'notification-failed-context', goal: 'approve exception_class for alert.notification_failed' } }))
    await expect(planWaves({ repo: repo.root, tasksPath, boardPath, probe: { cwd: repo.root, cache: new Map(), logDir: dir } } as never)).rejects.toMatchObject({ code: PLAN_VERIFY_CMD_PREEXISTING_RED })
  })

  // live run 9.
  it('a red test named only inside the mission\'s own verify command (and its "exits 0" proof text) is still not asked for', async () => {
    const repo = redRepo()
    const cmd = "cd backend && php vendor/bin/phpunit --filter='AlertNotificationFailedPolicyTest|ServerErrorEventCatalogTest'"
    const mission = { mission_id: 'notification-failed-context', goal: 'approve exception_class for alert.notification_failed', verify: [cmd], outcome_anchor: { proof_contract: [{ id: 'PR-1', cmd, expected: `${cmd} exits 0` }] } }
    const corpus = missionCorpusOf(repo.root, mission as never)
    expect(corpus).not.toContain('ServerErrorEventCatalogTest')
    expect(corpus).toContain('alert.notification_failed')
    const issues = await probeVerifyCommands([{ task_id: 'T1', verify_cmd: 'sh bin/phpunit-red', contract: 'c', edit_targets: ['backend/app/Logging/ServerErrorEventPolicy.php'] }], { cwd: repo.root, cache: new Map(), logDir: tempDirOf(repo), missionCorpus: corpus, missionCommands: ['sh bin/phpunit-red'] })
    // `task <id>: verify_cmd `<cmd>` is the mission's own verify command and is already red … on <tests>, …; call report_plan_blocker …`
    expect(fieldsOf(/^task (\S+): verify_cmd `([^`]+)` is the mission's own verify command and is already red on the clean base on (.+?), which .*; call (\w+) /, issues[0]?.message)).toEqual(['T1', 'sh bin/phpunit-red', 'ServerErrorEventCatalogTest', 'report_plan_blocker'])
  })
})

function tempDirOf(repo: TempRepo): string {
  // Inside the temp repo (cleaned with it); .git/ keeps the probe's logs out of the work tree.
  const dir = join(repo.root, '.git', 'probe-logs')
  mkdirSync(dir, { recursive: true })
  return dir
}

// 11. live gate run 10 (#4058, 102k orchestrator tokens, PLAN_NOT_WRITTEN).
describe('the mission\'s own proof red on an unnamed test stops before planning', () => {
  // Live run 10: PR-2 (a regression set) held ServerErrorEventCatalogTest, red on base and named nowhere
  // in the mission; the orchestrator was told to narrow a task's verify, which PR-2 coverage forbade.
  const RED = '#!/bin/sh\nprintf "1) Tests\\\\Unit\\\\Logging\\\\ServerErrorEventCatalogTest::test_the_catalog_matches\\nfixed event issued but not catalogued\\nFAILURES!\\n"\nexit 1\n'

  it('NEEDS_USER MISSION_PROOF_PREEXISTING_RED names the test and the proof, and no agent runs', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'bin/phpunit-red': RED, 'src/policy.js': 'export const keep = []\n' })
    let agents = 0
    const transport = { runAgent: async () => { agents++; throw new Error('no agent may run') } }
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }, { id: 'PR-2', cmd: 'sh bin/phpunit-red' }])
    const run = await runMission(repo, missionOf(anchor, { goal: 'approve exception_class for alert.notification_failed', scope: ['src/policy.js'] }), transport as never)
    expect(agents).toBe(0)
    expect(run.result.status).toBe('NEEDS_USER')
    // `MISSION_PROOF_PREEXISTING_RED: <proof> `<cmd>` is red on the base on <tests>, which the mission …`
    expect(fieldsOf(/^([A-Z_]+): (PR-\d+) `([^`]+)` is red on the base on (.+?), which the mission /, run.result.reason)).toEqual(['MISSION_PROOF_PREEXISTING_RED', 'PR-2', 'sh bin/phpunit-red', 'ServerErrorEventCatalogTest'])
  })

  it('the same red proof is fine when the mission names the test as its work', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'bin/phpunit-red': RED, 'src/policy.js': 'export const keep = []\n' })
    const inner = new ScriptedTransport({ orchestrator: () => ({ outcome: 'FAILED', finalText: 'stop here' }) })
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'sh bin/phpunit-red' }])
    const run = await runMission(repo, missionOf(anchor, { goal: 'Make ServerErrorEventCatalogTest pass by cataloguing the events', scope: ['src/policy.js'] }), inner)
    expect(inner.calls.length).toBeGreaterThan(0)
    expect(run.result.reason ?? '').not.toContain('MISSION_PROOF_PREEXISTING_RED')
  })
})

// 12. live gate run 12 (#4150/#4151, PLAN_NOT_WRITTEN on turn 5).
describe('the mission\'s own one-way doors lead the plan scaffold', () => {
  // Live: 40 repo-wide auth doors filled the scaffold; TrackableJob.php, the mission's own edit target,
  // sat in "(+31 more)", so the planner wrote two_way and learned otherwise from measure_task on turn 5.
  it('a scoped door sorted last is collected and named in the 1,500-char digest', () => {
    const files: Record<string, string> = { 'backend/app/Jobs/ZTrackableJob.php': '<?php\nclass ZTrackableJob { public function authorizeExecution(): bool { return $this->user->can("run"); } }\n' }
    for (let index = 0; index < 60; index++) files[`backend/app/Jobs/Apex/Job${String(index).padStart(2, '0')}.php`] = `<?php\nclass Job${index} { public function authorizeExecution(): bool { return $this->user->can("run"); } }\n`
    const repo = repoWith(files)
    const scaffold = preparePlanScaffold(repo.root, { mission_id: 'm', goal: 'discard jobs whose site is gone', scope: ['backend/app/Jobs/Apex', 'backend/app/Jobs/ZTrackableJob.php'] } as never)
    expect(scaffold.oneWayDoors[0]?.path).toBe('backend/app/Jobs/ZTrackableJob.php')
    const digest = formatPlanScaffoldDigest(scaffold)
    expect(digest).toContain('backend/app/Jobs/ZTrackableJob.php [auth')
  })
})

// 13. fail-fast waves (user rule, live run 6: T3 spent 119k tokens after T1a had failed).
describe('the first stop cancels every running sibling, edits or not', () => {
  for (const [label, failing] of [
    ['a FAILED verify', { outcome: 'FAILED', finalText: 'verify still red' }],
    ['a systemic blocker', { outcome: 'FAILED', blocker: { kind: 'broken_toolchain', summary: 'php cannot load the autoloader in this worktree', requested_paths: [] } }],
  ] as const) {
    // #211: ordered on events (was: T1 failed after a 150 ms sleep, which raced T2's start, and the run had
    // to end within 7 s of the mission's start, planning and git included; it took 10-15 s under load).
    // T1 fails once T2 has edited its file; T2 then holds its run open until it is aborted, or 20 s.
    // "At once" is timed from T1's worker return to T2's abort only (48-81 ms solo): under 5 s.
    it(`${label}: the sibling that already edited a file is aborted at once and nothing merges`, { timeout: SLOW }, async () => {
      const repo = repoWith({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n' })
      const HOLD_MS = 20_000
      const edited = oneShot()
      let sibling: 'aborted' | 'ran' = 'ran'
      let t1Returned = Infinity
      let cancelGapMs = Infinity
      const inner = new ScriptedTransport({
        orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.js'] })]),
        worker: async req => {
          if ((req.task as TaskPacket).task_id === 'T1') {
            await edited.within(HOLD_MS)
            t1Returned = performance.now()
            return failing as never
          }
          const aborted = oneShot()
          const onAbort = () => {
            cancelGapMs = performance.now() - t1Returned
            aborted.fire()
          }
          req.signal?.addEventListener('abort', onAbort, { once: true })
          if (req.signal?.aborted === true) onAbort()
          writeText(join(req.cwd, 'src/b.js'), 'export const b = 2\n')
          edited.fire()
          if (await aborted.within(HOLD_MS)) sibling = 'aborted'
          return sibling === 'aborted' ? ({ outcome: 'ABORTED' } as never) : ({ packet: { status: 'DONE', files_changed: ['src/b.js'], verify: { cmd: 'true', exit_code: 0, passed: true, summary: 'ok' }, notes: '' } } as never)
        },
      })
      const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), inner)
      expect(sibling).toBe('aborted')
      expect(cancelGapMs).toBeLessThan(5_000)
      expect(run.board.tasks.T2?.status).toBe('ABORTED')
      expect(run.board.completed_commits).toHaveLength(0)
    })
  }
})

// 14. live gate run 13 (142k-token repair that changed nothing).
describe('a turn-limited worker whose verify is green goes to the gates as DONE', () => {
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  it('no repair agent runs, the mechanical gates pass, the task merges', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': '{ "name": "lim", "private": true, "type": "module" }\n', 'src/limit.js': 'export const clamp = (x, cap) => x\n' })
    const TEST = 'test/limit.test.js'
    const VERIFY = `node --test ${TEST}`
    const inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['src/limit.js', TEST], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'clamp() exported from src/limit.js' } as never]),
      worker: req => {
        writeText(join(req.cwd, 'src/limit.js'), 'export const clamp = (x, cap) => Math.min(x, cap)\n')
        writeText(join(req.cwd, TEST), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { clamp } from '../src/limit.js'\n\ntest('clamp keeps the cap', () => assert.equal(clamp(9, 5), 5))\n")
        return { outcome: 'FAILED', finalText: 'about to report' }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest) => ({ ...(await inner.runAgent(request)), ...(request.role === 'sonnet_coder' ? { error: MAX_TURNS } : {}) }) }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(run.result.reason, run.board.decisions.map(item => item.decision).join('\n')).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    expect(inner.calls.some(call => call.agentRunId.endsWith('-gatefix'))).toBe(false)
    expect(run.board.decisions.some(item => item.decision.includes('verify exits 0') && item.decision.includes('submitted to the gates as DONE'))).toBe(true)
  })
})

// 15. re-run (user choice "Auto re-run").
describe('after a fail-fast stop, one re-run of the failed and cancelled tasks from the staging branch', () => {
  it('rerunFailed() rewinds the stopped wave, runs only its unfinished tasks once (new -rerun1 ids, the failed attempt kept in the ledger), and a second re-run is refused', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n' })
    const done = (path: string) => ({ packet: { status: 'DONE', files_changed: [path], verify: { cmd: 'true', exit_code: 0, passed: true, summary: 'ok' }, notes: '' } })
    let failFirst = true
    // #211: T1's first attempt fails once T2's has started (was: a race against T2's start). T2 holds until
    // it is aborted, or 20 s; ranOut records the fallback, and the cancel is timed from T1's worker return
    // to T2's abort only (was: the first run had to end within 7 s of its start, planning and git
    // included; it took 19 s under load).
    let ranOut = false
    const t2Started = oneShot()
    let t1Returned = Infinity
    let cancelGapMs = Infinity
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.js'] })]),
      worker: async req => {
        const id = (req.task as TaskPacket).task_id
        const path = id === 'T1' ? 'src/a.js' : 'src/b.js'
        if (id === 'T1' && failFirst) {
          await t2Started.within(20_000)
          t1Returned = performance.now()
          return { outcome: 'FAILED', finalText: 'verify still red' } as never
        }
        if (id === 'T2' && failFirst) {
          const aborted = oneShot()
          const onAbort = () => {
            cancelGapMs = performance.now() - t1Returned
            aborted.fire()
          }
          req.signal?.addEventListener('abort', onAbort, { once: true })
          if (req.signal?.aborted === true) onAbort()
          t2Started.fire()
          if (!(await aborted.within(20_000))) ranOut = true
          return { outcome: 'ABORTED' } as never
        }
        writeText(join(req.cwd, path), `export const ${id === 'T1' ? 'a' : 'b'} = 'done'\n`)
        return done(path) as never
      },
    })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }]))
    const first = await runMission(repo, mission, transport)
    // T1 fails while T2 runs: T2 is cancelled within 5 s of T1's stop, never left to run out its own time.
    expect(ranOut).toBe(false)
    expect(cancelGapMs).toBeLessThan(5_000)
    expect(first.result.status).toBe('FAILED')
    failFirst = false
    const events: SwarmEvent[] = []
    const second = await engineFor(repo, transport, events).rerunFailed()
    expect(second.status, second.board.escalation?.reason).toBe('DONE')
    expect(second.board.tasks.T1?.status).toBe('DONE')
    expect(second.board.tasks.T2?.status).toBe('DONE')
    const ids = second.board.agent_ledger.map(entry => entry.agent_run_id)
    expect(ids).toEqual(expect.arrayContaining(['w1-T1', 'w1-T1-rerun1', 'w1-T2-rerun1']))
    expect(second.board.decisions.some(item => /^RERUN r\d{8}T\d{6}Z-[0-9a-f]{6}: T1, T2 /.test(item.decision))).toBe(true)
    await expect(engineFor(repo, transport, []).rerunFailed()).rejects.toMatchObject({ code: 'RERUN_NOT_ALLOWED' })
  })
})

// 16.
describe('re-run in the Mod: /approve with no staged plan re-runs a FAILED (or rate-limited) run once', () => {
  const stopped = (boardStatus: 'FAILED' | 'BLOCKED', code: string) => ({ ...initialUiState(), phase: 'BLOCKED' as const, missionId: 'm', pendingApproval: null, blocker: { code, reason: `${code}: x`, taskId: 'T1', logPath: null, partialDiffPath: null, boardStatus } })
  it('canRerun: a FAILED board or a rate limit, never a prerequisite blocker or a staged plan; RERUN_LAUNCHED starts it', () => {
    expect(canRerun(stopped('FAILED', 'WORKER_TURN_LIMIT') as never)).toBe(true)
    expect(canRerun(stopped('BLOCKED', 'RATE_LIMITED') as never)).toBe(true)
    expect(canRerun(stopped('BLOCKED', 'WORKER_BLOCKER_MISSING_ENV_OR_CRED') as never)).toBe(false)
    expect(canRerun({ ...stopped('FAILED', 'VERIFY_FAILED'), pendingApproval: { status: 'PENDING_APPROVAL' } } as never)).toBe(false)
    expect(reduceUiState(stopped('FAILED', 'VERIFY_FAILED') as never, { type: 'RERUN_LAUNCHED' }).phase).toBe('STARTING')
    expect(reduceUiState(stopped('BLOCKED', 'WORKER_BLOCKER_MISSING_ENV_OR_CRED') as never, { type: 'RERUN_LAUNCHED' }).phase).toBe('BLOCKED')
  })
})

// 17. live gate #4150/#4151 (T1 failed 3 times at 46,511 of 46,848).
describe('a task over two sliced monoliths with no room to work is advised at measure time', () => {
  it(`ADMIT up to ${Math.round(CROWDED_SLICED_RATIO * 100)}% of the cap; above it a ${TASK_TOO_CROWDED} advisory names each file's cost and how to split`, { timeout: SLOW }, async () => {
    const SVC = 'app/Services/SiteHealthService.php'
    const TEST = 'tests/Unit/Services/SiteHealthServiceTest.php'
    const repo = repoWith({ [SVC]: phpServiceMonolith(160_000), [TEST]: phpTestMonolith(110_000) })
    const manifest = (lines: number) => ({
      task_id: 'T1', title: 'confirm application_health', tier: 'sonnet', edit_targets: [SVC, TEST], read_only_refs: [], depends_on: [],
      verify_cmd: 'true', contract: 'c',
      edit_slices: { [SVC]: windows(lines, 'svc'), [TEST]: windows(lines, 'tests') },
    })
    // Disjoint 250-line windows 150 lines apart (the per-window cap is 400; close windows merge).
    // v0.1.17 live run 25: the last window is partial, so the context grows ~40 lines a step (signature
    // windows of the called public methods add ~1k tokens; whole 250-line steps jumped past the 85% band).
    const windows = (lines: number, label: string) => Array.from({ length: Math.ceil(lines / 250) }, (_, index) => ({ start_line: index * 400 + 1, end_line: index * 400 + Math.min(250, lines - index * 250), label: `${label}${index}` }))
    // v0.2 E7.2 (#62): TASK_TOO_CROWDED is an advisory: the crowded task is admitted with it in its warnings.
    let admitted = 0
    let crowded: { message: string } | undefined
    for (let lines = 100; lines <= 4000 && crowded === undefined; lines += 40) {
      const result = await measureTask({ manifest: manifest(lines), repo: repo.root, offlineFallback: true })
      if (result.verdict === 'MUST_SPLIT') break
      const line = result.warnings.find(item => item.startsWith(`${TASK_TOO_CROWDED}: `))
      if (line !== undefined) {
        expect(result.measured_initial).toBeGreaterThan(Math.floor(result.max_initial_allowed * CROWDED_SLICED_RATIO))
        crowded = { message: line }
        continue
      }
      expect(result.measured_initial).toBeLessThanOrEqual(Math.floor(result.max_initial_allowed * CROWDED_SLICED_RATIO))
      admitted++
    }
    expect(admitted).toBeGreaterThan(0)
    expect(crowded?.message).toMatch(new RegExp(`T1 edits 2 sliced monoliths \\(${SVC.replace(/\//g, '\\/')} ~\\d+ tokens, ${TEST.replace(/\//g, '\\/')} ~\\d+ tokens\\) and its starting context measures \\d+ of the \\d+-token context window allowance`))
    expect(crowded?.message).toContain('split it')
  })
})

// 18. live gate run 15 (T1 at 35,008 tokens, a 401-word contract, out of turns).
describe('a sonnet contract over the live work limit is advised at measure time', () => {
  // Live runs: every sonnet task that finished had a contract of <= 243 words; every one that ran out
  // of its 8 turns had >= 320 (320, 391, 401). Size in tokens did not separate them; contract work did.
  const task = (words: number) => ({
    task_id: 'T1', title: 'confirm application_health', tier: 'sonnet', edit_targets: ['src/a.js'], read_only_refs: [], depends_on: [],
    verify_cmd: 'true', contract: Array.from({ length: words }, (_, index) => `word${index}`).join(' '),
  })
  it(`ADMIT at ${CONTRACT_WORK_MAX_WORDS} words; a ${TASK_TOO_MUCH_WORK} advisory above it, asking for a split, not shorter prose`, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const at = await measureTask({ manifest: task(CONTRACT_WORK_MAX_WORDS), repo: repo.root, offlineFallback: true })
    expect([at.verdict, at.warnings.filter(item => item.startsWith(`${TASK_TOO_MUCH_WORK}: `))]).toEqual(['ADMIT', []])
    // v0.2 E7.2 (#62): over the limit the task is admitted with the advisory.
    const message = await advisoryOf(measureTask({ manifest: task(CONTRACT_WORK_MAX_WORDS + 1), repo: repo.root, offlineFallback: true }), TASK_TOO_MUCH_WORK)
    expect(fieldsOf(/(T\w+)'s contract is (\d+) words \(over (\d+)\): more work than one (\d+)-turn worker/, message)).toEqual(['T1', String(CONTRACT_WORK_MAX_WORDS + 1), String(CONTRACT_WORK_MAX_WORDS), '8'])
    // prose-pin-ok: the advice is the planner's instruction (live run 15: split the work, never shorten the contract).
    expect(message).toMatch(/split the work .* do not shorten the contract/)
  })
})

// 19. live (user paste).
describe('a mission proposed after a BLOCKED or NEEDS_USER run reports only its own agents', () => {
  for (const phase of ['BLOCKED', 'NEEDS_USER'] as const) {
    it(`after ${phase}: the new proposal starts a fresh cycle (no rows, tasks or waves of health-a1-jobs-cache-domains)`, () => {
      const old = {
        ...initialUiState(), phase, missionId: 'health-a1-jobs-cache-domains', totalWaves: 1, currentWave: 1,
        agentLedger: [{ agent_run_id: 'w1-T1-jobs-discard', tier: 'sonnet', model: 'claude-sonnet-5-5', lifecycle_status: 'FAILED' }],
        tasksByWave: { 1: [{ task_id: 'T1-jobs-discard', status: 'FAILED' }] },
        blocker: { code: 'WORKER_BLOCKER_BROKEN_TOOLCHAIN', reason: 'x', taskId: 'T1-jobs-discard', logPath: null, partialDiffPath: null, boardStatus: 'BLOCKED' },
      }
      const next = reduceUiState(old as never, { type: 'MISSION_PROPOSED', missionId: 'apex-core-update', anchorHash: 'a', missionHash: 'h', baseCommit: 'c', proposedTurn: 1, anchorTotals: { oc: 1, inv: 1, pr: 1 } } as never)
      expect(next.missionId).toBe('apex-core-update')
      expect(next.agentLedger).toEqual([])
      expect(next.tasksByWave).toEqual({})
      expect(next.totalWaves).toBe(0)
      expect(next.blocker).toBeNull()
    })
  }
})

// 20. live (user paste: PLAN_NOT_WRITTEN, MUST_SPLIT 63,104 of 46,848 on turn 5 of 6).
describe('MUST_SPLIT hands the planner a grouping that fits', () => {
  it('[SPLIT_SUGGESTION] groups the edit targets into tasks that each fit, largest first, every target placed once', async () => {
    const big = (name: string) => `<?php\nclass ${name} {\n${Array.from({ length: 700 }, (_, index) => `    public function m${index}(): int { return ${index}; } // ${'x'.repeat(10)}`).join('\n')}\n}\n`
    const files = { 'app/UpdateController.php': big('UpdateController'), 'app/ApexWordPressReads.php': big('ApexWordPressReads'), 'app/ApexCapacityExecution.php': big('ApexCapacityExecution') }
    const repo = repoWith(files)
    const result = await measureTask({ manifest: { task_id: 'T1', title: 'core update', tier: 'sonnet', edit_targets: Object.keys(files), read_only_refs: [], depends_on: [], verify_cmd: 'true', contract: 'c' }, repo: repo.root, offlineFallback: true })
    expect(result.verdict).toBe('MUST_SPLIT')
    const line = result.warnings.find(item => item.startsWith('[SPLIT_SUGGESTION]'))
    expect(line, result.warnings.join('\n')).toBeDefined()
    const groups = [...(line as string).matchAll(/T1([a-z]): \[([^\]]+)\] ~(\d+) tokens/g)]
    expect(groups.length).toBeGreaterThanOrEqual(2)
    const placed = groups.flatMap(group => (group[2] as string).split(', '))
    expect(placed.sort()).toEqual(Object.keys(files).sort())
    for (const group of groups) expect(Number(group[3])).toBeLessThanOrEqual(result.max_initial_allowed)
  })
})

// 21. live run 16 (T3: first pass out of turns red, repair turned verify green then ran out of turns, task FAILED).
describe('the supervisor runs verify and gates the repair as DONE', () => {
  const MAX_TURNS = (n: number) => `Claude Code returned an error result: Reached maximum number of turns (${n})`
  it('neither pass wrote a packet; verify is green after the repair, so the gates judge its bytes and the task merges', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': '{ "name": "lim", "private": true, "type": "module" }\n', 'src/limit.js': 'export const clamp = (x, cap) => x\n' })
    const TEST = 'test/limit.test.js'
    const VERIFY = `node --test ${TEST}`
    const inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['src/limit.js', TEST], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'clamp() exported from src/limit.js' } as never]),
      worker: req => {
        writeText(join(req.cwd, TEST), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { clamp } from '../src/limit.js'\n\ntest('clamp keeps the cap', () => assert.equal(clamp(9, 5), 5))\n")
        if (req.agentRunId.endsWith('-gatefix')) writeText(join(req.cwd, 'src/limit.js'), 'export const clamp = (x, cap) => Math.min(x, cap)\n')
        return { outcome: 'FAILED', finalText: 'about to report' }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest) => ({ ...(await inner.runAgent(request)), ...(request.role === 'sonnet_coder' || request.agentRunId.endsWith('-gatefix') ? { error: MAX_TURNS(request.agentRunId.endsWith('-gatefix') ? 4 : 8) } : {}) }) }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    const decisions = run.board.decisions.map(item => item.decision).join('\n')
    expect(inner.calls.some(call => call.agentRunId.endsWith('-gatefix')), decisions).toBe(true)
    expect(run.result.reason, decisions).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    // `GATE_REPAIR <run> ended at max turns without a packet; the supervisor ran verify (exit N, <summary>); submitted to the gates as DONE`
    const [repairRun, exit, , verdict] = fieldsOf(/^GATE_REPAIR (\S+) ended at max turns without a packet; the supervisor ran verify \(exit (\d+), (.*)\); submitted to the gates as (\w+)$/, decisionLine(decisions, 'GATE_REPAIR w1-T1-gatefix ended '))
    expect([repairRun, exit, verdict]).toEqual(['w1-T1-gatefix', '0', 'DONE'])
  })
})

// 22. live run 16 re-run (REVIEW_INVALID: reviewer-w1 answered with no JSON; its repair, asked for rows only, sent no verdict, fixes or summary).
describe('a review answer with no JSON object gets a whole-packet repair, not a rows-only one', () => {
  const NO_JSON = 'Both tasks look right; the tests prove the discard.'
  it('a first answer with no JSON object asks the repair for the complete packet, and the complete packet passes', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { produces_proofs: ['PR-1'] })]),
      reviewer: (req, nth) => (nth === 1 ? { finalText: NO_JSON } : { packet: reviewPacket(req, 'PASS') }),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/t1.ts' }])), transport)
    const ask = transport.calls.find(call => call.agentRunId === 'reviewer-w1-repair')?.prompt.userMessage ?? ''
    // The whole-packet repair is one instruction line naming every top-level field; the rows-only
    // repair is several lines (instruction, rules, missing/malformed ids).
    const repair = blockOf(ask, 'SCHEMA_REPAIR')
    // prose-pin-ok: the reviewer agent reads this instruction verbatim; its cause and its ask for the whole packet are the contract.
    expect(repair).toEqual(['Your answer held no JSON review packet. Reply with the complete review packet as exactly one JSON object, in the shape the review instructions above give: verdict, spec_verdict, standards_verdict, fixes, summary and the outcome_matrix, invariant_matrix and proof_matrix rows for every required id. Prose outside it is ignored.'])
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(readFileSync(join(repo.root, '.swarm', 'logs', 'reviewer-w1-answer.log'), 'utf8')).toContain(NO_JSON)
  })
})

// 23. live run 17 (stopped before any agent: STAGING_BRANCH_EXISTS from run 16).
describe('/swarm-reset of a stopped run frees swarm/<id>, keeping its commits under a per-run name', () => {
  it('reset renames a stopped run\'s staging branch with commits to swarm/<id>-<run_id>; the same mission stages again', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.js'], depends_on: ['T1'] })]),
      worker: req => {
        if ((req.task as TaskPacket).task_id === 'T2') return { outcome: 'FAILED', finalText: 'verify still red' } as never
        writeText(join(req.cwd, 'src/a.js'), "export const a = 'done'\n")
        return { packet: { status: 'DONE', files_changed: ['src/a.js'], verify: { cmd: 'true', exit_code: 0, passed: true, summary: 'ok' }, notes: '' } } as never
      },
    })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }]))
    const run = await runMission(repo, mission, transport)
    expect(run.result.status, run.result.reason).toBe('FAILED')
    const branch = `swarm/${MISSION_ID}`
    const tip = git(repo.root, ['rev-parse', `refs/heads/${branch}`]).stdout.toString('utf8').trim()
    const reset = await archiveTerminalBoard(repo.root, { allowOrphaned: true })
    expect(reset.archived).toBe(true)
    const keptAs = `${branch}-${run.board.run_id}`
    expect((reset as { staging_branch_kept_as?: string }).staging_branch_kept_as).toBe(keptAs)
    expect(git(repo.root, ['rev-parse', `refs/heads/${keptAs}`]).stdout.toString('utf8').trim()).toBe(tip)
    expect(git(repo.root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status).not.toBe(0)
    await expect(initStagingWorktree(repo.root, MISSION_ID, git(repo.root, ['rev-parse', 'HEAD']).stdout.toString('utf8').trim())).resolves.toBeDefined()
  })
})

// 24. live run 17 (setup stop STAGING_BRANCH_EXISTS left the new board APPROVED with no supervisor: an orphan).
describe('a setup stop after the board exists ends that board BLOCKED, never an orphan APPROVED board', () => {
  it('a setup stop after the board exists ends the board BLOCKED with the reason', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const head = git(repo.root, ['rev-parse', 'HEAD']).stdout.toString('utf8').trim()
    git(repo.root, ['branch', `swarm/${MISSION_ID}`, head])
    git(repo.root, ['worktree', 'add', '--quiet', join(repo.root, '..', `wt-${Date.now()}`), `swarm/${MISSION_ID}`])
    const side = git(repo.root, ['worktree', 'list', '--porcelain']).stdout.toString('utf8').split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9)).find(path => path !== repo.root) as string
    writeText(join(side, 'src/a.js'), 'export const a = 2\n')
    git(side, ['commit', '-qam', 'left over'])
    git(repo.root, ['worktree', 'remove', '--force', side])
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'] })]) })
    await expect(runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)).rejects.toMatchObject({ code: 'STAGING_BRANCH_EXISTS' })
    const board = JSON.parse(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')) as { status: string; escalation?: { reason: string } }
    expect(board.status).toBe('BLOCKED')
    expect(board.escalation?.reason).toMatch(/^STAGING_BRANCH_EXISTS: /)
  })
})

// 25. live run 17 (T1a: a source-only bugfix split from its test, per the crowded-split advice, stopped at BUGFIX_MISSING_REGRESSION_TEST after 7 turns).
describe('a bugfix split from its test is refused at plan time, and the crowded-split advice keeps tests with their fix', () => {
  it(`plan_waves refuses a bugfix task with no test file (${'PLAN_BUGFIX_WITHOUT_TEST'}) before any worker; the same task with its test is planned`, { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const seen: string[] = []
    const transport = new ScriptedTransport({
      orchestrator: async (req, nth) => {
        const fix = { ...cand('T1', { edit_targets: nth === 1 ? ['src/a.js'] : ['src/a.js', 'test/a.test.js'], produces_proofs: ['PR-1'] }), task_mode: 'bugfix' } as never
        try {
          return await planVia(req, [fix])
        } catch (error) {
          seen.push(String((error as { code?: string }).code) + ': ' + (error as Error).message)
          return { finalText: 'refused' } as never
        }
      },
    })
    await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport).catch(() => undefined)
    expect(fieldsOf(/^([A-Z_]+): (T\w+) is a bugfix with no test file among its (\w+): /, seen[0])).toEqual(['PLAN_BUGFIX_WITHOUT_TEST', 'T1', 'edit_targets'])
    // prose-pin-ok: the rule the planner must follow (live run 17 split a fix from its test on the crowded-split advice).
    expect(seen[0]).toContain('never split a fix from its test')
    // #232: the refused attempt is a planning attempt, not a stop: no worker runs on it, and the next attempt (the same
    // task with its test) is planned and run.
    expect(seen).toHaveLength(1)
    expect(transport.calls.map(call => call.agentRunId)).toEqual(['orch-w1', 'orch-w1-cont', 'w1-T1', 'reviewer-w1'])
    // v0.1.17 live run 20: every planning call is kept, refused or not, for diagnosis.
    const attempts = readFileSync(join(repo.root, '.swarm', 'logs', 'orch-w1-attempts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { tool: string; refused: boolean; answer: string; tasks: { task_id: string; edit_targets: string[] }[] })
    expect(attempts.map(item => item.tool)).toEqual(expect.arrayContaining(['measure_task', 'submit_plan']))
    const refusedPlan = attempts.find(item => item.tool === 'submit_plan' && item.refused)
    expect(refusedPlan?.answer).toMatch(/^PLAN_BUGFIX_WITHOUT_TEST: /)
    expect(refusedPlan?.tasks[0]).toMatchObject({ task_id: 'T1', edit_targets: ['src/a.js'] })
  })
  it('TASK_TOO_CROWDED advises a split by behavior with new tests in a new file, never source first and tests after', async () => {
    const source = readFileSync(join(__dirname, '..', 'supervisor', 'measure-task.ts'), 'utf8')
    // prose-pin-ok: the TASK_TOO_CROWDED advice wording is what this test pins (live run 17 followed the old one).
    expect(source).toContain('split it by behavior, each task keeping its source slice and the test that proves it')
    // prose-pin-ok: the old advice that split source from its tests must stay gone.
    expect(source).not.toContain('the source change first; the task that updates its existing tests depends_on it')
  })
})

// 26. live run 18 (T1a reported FAILED: 8 of 9 pass; the failing existing test is outside its edit_slices, "outside my slices").
describe('a FAILED report whose failing test is outside its edit_slices gets that window and one repair pass', () => {
  const BIG = 'src/big.js'
  const TESTS = 'test/big.test.js'
  const VERIFY = 'node --test test/*.test.js'
  const fn = (index: number) => `/** Signal ${index}: a scaled reading, kept stable for the dashboards that chart it. */\nexport function f${index}(x) {\n  return x + ${index}\n}\n`
  const big = Array.from({ length: 900 }, (_, index) => fn(index + 1)).join('\n')
  const at = big.split('\n').findIndex(line => line.startsWith('export function f450(')) + 2
  const head = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport * as m from '../src/big.js'\n\n"
  const tests = `${head}${Array.from({ length: 900 }, (_, index) => `test('f${index + 1} adds ${index + 1}', () => {\n  assert.equal(m.f${index + 1}(1), ${index + 2})\n})\n`).join('\n')}`
  const oldTest = "test('f450 adds 450', () => {\n  assert.equal(m.f450(1), 451)\n})\n"
  const newTest = "test('f450 adds 450', () => {\n  assert.equal(m.f450(3), 6)\n})\n"
  const doubled = big.replace('  return x + 450\n', '  return x * 2\n')
  const testLines = tests.split('\n').length - 1
  const oldAt = tests.split('\n').findIndex(line => line.startsWith("test('f450 adds 450'")) + 1
  const plan = (req: AgentTransportRequest) =>
    planVia(req, [{ ...cand('T1', { edit_targets: [BIG, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'f450() exported from src/big.js', edit_slices: { [BIG]: [{ start_line: at - 2, end_line: at + 1, label: 'f450' }], [TESTS]: [{ start_line: 1, end_line: 4, label: 'header' }, { start_line: testLines - 20, end_line: testLines + 1, label: 'eof_append' }] } } as never])
  const failed = { packet: { status: 'FAILED', files_changed: [BIG, TESTS], verify: { cmd: VERIFY, exit_code: 1, passed: false, summary: "8 of 9 pass; 'f450 adds 450' fails" }, notes: 'the failing test is outside my slices', friction_signals: ['f450 adds 450 is outside my slices'] } }
  const mission = () => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]), { constraints: ['allow_breaking_test_edits: the user asked for a behaviour change that existing tests assert'] })

  it('the failing test window joins edit_slices and one repair pass finishes it: DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: tests })
    const transport = new ScriptedTransport({
      orchestrator: plan,
      worker: req => {
        if (req.agentRunId.endsWith('-gatefix')) {
          writeText(join(req.cwd, TESTS), readFileSync(join(req.cwd, TESTS), 'utf8').replace(oldTest, newTest))
          return { packet: { status: 'DONE', files_changed: [BIG, TESTS], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'updated the old f450 test' } }
        }
        writeText(join(req.cwd, BIG), doubled)
        writeText(join(req.cwd, TESTS), `${tests}\ntest('f450 doubles', () => assert.equal(m.f450(3), 6))\n`)
        return failed as never
      },
    })
    const run = await runMission(repo, mission(), transport)
    const decisions = run.board.decisions.map(item => item.decision).join('\n')
    expect(run.result.reason, decisions).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    expect(decisions).toMatch(new RegExp(`SLICE_CONTINUATION w1-T1: reported FAILED; verify fails outside its edit_slices; windows added: ${TESTS}:${oldAt}-`))
    const fix = transport.calls.find(call => call.agentRunId.endsWith('-gatefix'))
    const repairHead = blockOf(fix?.prompt.userMessage, 'GATE_REPAIR')[0]
    expect(fieldsOf(/^Your previous pass for (\S+) reported FAILED because `([^`]+)` fails in tests that were outside your (edit_slices)\b/, repairHead)).toEqual(['T1', VERIFY, 'edit_slices'])
    expect(fix?.task?.edit_slices?.[TESTS]?.some(slice => slice.start_line <= oldAt && oldAt + 2 <= slice.end_line)).toBe(true)
  })

  it('a FAILED report whose verify fails inside its own slices gets no continuation: the report stands', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: tests })
    const transport = new ScriptedTransport({
      orchestrator: plan,
      worker: req => {
        writeText(join(req.cwd, TESTS), `${tests}\ntest('f450 doubles', () => assert.equal(m.f450(3), 6))\n`)
        return { ...failed, packet: { ...failed.packet, files_changed: [TESTS], notes: 'could not make f450 double' } } as never
      },
    })
    const run = await runMission(repo, mission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^WORKER_REPORTED_FAILED: /)
    expect(transport.calls.some(call => call.agentRunId.endsWith('-gatefix'))).toBe(false)
  })
})

// 27. live run 19 (continuation refused: MUST_SPLIT 47,329 of 46,848, measured for 8 turns though the repair pass has 4).
describe('a repair pass is measured for its own turns, never more than the tier allows', () => {
  it('measureTask({ maxTurns }) reserves room for that many turns only, never more than the tier allows', async () => {
    const SVC = 'app/Services/SiteHealthService.php'
    const repo = repoWith({ [SVC]: phpServiceMonolith(400_000) })
    const manifest = (end: number) => ({ task_id: 'T1', title: 't', tier: 'sonnet', edit_targets: [SVC], read_only_refs: [], depends_on: [], verify_cmd: 'true', contract: 'c', edit_slices: { [SVC]: Array.from({ length: Math.ceil(end / 400) }, (_, index) => ({ start_line: index * 600 + 1, end_line: index * 600 + 300, label: `w${index}` })) } })
    let lines = 4000
    let eight = await measureTask({ manifest: manifest(lines), repo: repo.root, offlineFallback: true })
    while (eight.measured_initial <= 50_000 && lines < 9000) {
      lines += 400
      eight = await measureTask({ manifest: manifest(lines), repo: repo.root, offlineFallback: true })
    }
    expect(eight.verdict).toBe('MUST_SPLIT')
    expect(eight.max_initial_allowed).toBe(46_848)
    const four = await measureTask({ manifest: manifest(lines), repo: repo.root, offlineFallback: true, maxTurns: 4 })
    expect(four.max_initial_allowed).toBe(120_000 - (4 * (6_144 + 2_000) + 8_000))
    expect(four.verdict).toBe('ADMIT')
    expect((await measureTask({ manifest: manifest(lines), repo: repo.root, offlineFallback: true, maxTurns: 20 })).max_initial_allowed).toBe(46_848)
  })
})

// 28. live runs 13/15/19/21 (#4150 T1 out of turns at 220-401 words).
describe('a sonnet contract with more input->outcome rules than any finished task is advised', () => {
  // Live data: every finished sonnet task had <= 5 "X -> Y" rules; every #4150 task that ran out of
  // turns had 8-10. Words did not separate them (run 21 T1: 220 words, 8 rules).
  const task = (rules: number) => ({
    task_id: 'T1', title: 'confirm', tier: 'sonnet', edit_targets: ['src/a.js'], read_only_refs: [], depends_on: [], verify_cmd: 'true',
    contract: `Change a. ${Array.from({ length: rules }, (_, index) => `case ${index} -> result ${index}`).join('; ')}.`,
  })
  it(`ADMIT at ${CONTRACT_MAX_OUTCOME_RULES} rules; a ${TASK_TOO_MANY_BEHAVIOURS} advisory above, naming the count and asking for tasks chained by depends_on`, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const at = await measureTask({ manifest: task(CONTRACT_MAX_OUTCOME_RULES), repo: repo.root, offlineFallback: true })
    expect([at.verdict, at.warnings.filter(item => item.startsWith(`${TASK_TOO_MANY_BEHAVIOURS}: `))]).toEqual(['ADMIT', []])
    await advisoryOf(measureTask({ manifest: task(CONTRACT_MAX_OUTCOME_RULES + 1), repo: repo.root, offlineFallback: true }), TASK_TOO_MANY_BEHAVIOURS)
    const message = await advisoryOf(measureTask({ manifest: task(8), repo: repo.root, offlineFallback: true }), TASK_TOO_MANY_BEHAVIOURS)
    expect(fieldsOf(/(T\w+)'s contract specifies (\d+) input->outcome rules \(over (\d+)\): no (\d+)-turn worker .*each later task (depends_on) /, message)).toEqual(['T1', '8', '6', '8', 'depends_on'])
    // A haiku or opus contract is not limited by this rule.
    expect((await measureTask({ manifest: { ...task(8), tier: 'haiku', edit_targets: [], read_only_refs: ['src/a.js'] }, repo: repo.root, offlineFallback: true })).verdict).toBe('ADMIT')
  })
})

// 29. live runs 16-22 (planner 6/6 turns in 6 of 7 runs, PLAN_NOT_WRITTEN twice; user choice "8 turns, freeze at 7").
describe('the orchestrator has 8 turns and freezes its survey tools from turn 7', () => {
  it('the orchestrator has 8 turns; survey tools close from turn 7, finishing tools answer through turn 8; the prompt says so', () => {
    expect([ORCHESTRATOR_MAX_TURNS, ORCHESTRATOR_FREEZE_TURN]).toEqual([8, 7])
    expect(orchestratorToolFrozen('opus_orchestrator', 6, 'read_slice')).toBe(false)
    expect(orchestratorToolFrozen('opus_orchestrator', 7, 'read_slice')).toBe(true)
    expect(orchestratorToolFrozen('opus_orchestrator', 8, 'measure_task')).toBe(false)
    const [turns, freeze, open] = fieldsOf(/Plan in at most (\d+) turns: survey, .*?; from turn (\d+) only (\w+(?:, \w+)* and \w+) answer/, ORCHESTRATOR_SYSTEM_PROMPT)
    expect([turns, freeze, (open as string).split(/, | and /)]).toEqual(['8', '7', ['measure_task', 'submit_plan', 'report_plan_blocker']])
  })
})

// 30. live run 23 (wave 1 review FAIL, 4 findings: BLOCKED INTERNAL_ERROR "task's contract specifies 8 input->outcome rules").
describe('the engine-built review fix task is not held to the planner\'s split gates', () => {
  it('a review FAIL whose findings hold more than 6 "->" and over 280 words still spawns its fix task, which runs and re-review passes', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q header src/a.ts || true' }]))
    const wordy = Array.from({ length: 40 }, (_, index) => `word${index}`).join(' ')
    // Live: the reviewer's findings quote seeded rounds ("['critical','ok','ok'] -> ...") and each fix line adds its own "->".
    const fixes = Array.from({ length: 4 }, (_, index) => ({ outcome_id: 'OC-1', file: 'src/a.ts', line: index + 1, issue: `seeds critical -> ok -> ok ${wordy}`, required_fix: `seed critical -> critical first ${wordy}` }))
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      reviewer: (req, nth) => (nth === 1 ? { packet: reviewPacket(req, 'FAIL', fixes) } : { packet: reviewPacket(req, 'PASS') }),
      worker: req => doneWorker(req, req.taskId?.startsWith('fix-') === true ? 'done header' : 'done'),
    })
    const { result, board } = await runMission(repo, mission, transport)
    expect(result.reason).toBeUndefined()
    expect(result.status).toBe('DONE')
    const fix = transport.calls.find(call => call.taskId === 'fix-w1-c1-1')
    expect((fix?.task?.contract.match(/->/g) ?? []).length).toBeGreaterThan(CONTRACT_MAX_OUTCOME_RULES)
    expect(fix?.task?.contract.split(/\s+/).length).toBeGreaterThan(CONTRACT_WORK_MAX_WORDS)
    expect(board.tasks['fix-w1-c1-1']).toMatchObject({ status: 'DONE' })
  })

  it('measureTask({ engineAuthored: true }) skips only the planner\'s split advice; the context-window verdict still applies', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const manifest = { task_id: 'fix-w1-c1-1', title: 'fix', tier: 'sonnet', edit_targets: ['src/a.js'], read_only_refs: [], depends_on: [], verify_cmd: 'true', contract: Array.from({ length: 9 }, (_, index) => `case ${index} -> result ${index}`).join('; ') }
    await advisoryOf(measureTask({ manifest, repo: repo.root, offlineFallback: true }), TASK_TOO_MANY_BEHAVIOURS)
    const fix = await measureTask({ manifest, repo: repo.root, offlineFallback: true, engineAuthored: true })
    expect([fix.verdict, fix.warnings.filter(item => item.startsWith(`${TASK_TOO_MANY_BEHAVIOURS}: `))]).toEqual(['ADMIT', []])
  })
})

// 31. live run 23 (the fix contract's "8 rules" were 3 rules and 5 PHP calls: $site->forceDelete(), DB::table('jobs')->count()).
describe('a member access is code, not an input->outcome rule', () => {
  it('counts "X -> Y" and "X → Y" rules, not PHP member access; a planner contract over 6 real rules is still advised', async () => {
    expect(countOutcomeRules("calls $site->forceDelete(), runs runWorker(), asserts DB::table('jobs')->count() === 0 and $this->app->make(X)")).toBe(0)
    expect(countOutcomeRules('newest critical -> unknown; two critical -> critical; ok → keep; seeds critical -> ok')).toBe(4)
    // Known limit: an unspaced word->word reads as member access (no live contract wrote a rule that way).
    expect(countOutcomeRules('critical->critical')).toBe(0)
    expect(countOutcomeRules("Remove $tracking->delete(): stale -> ignored")).toBe(1)
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const contract = (rules: number, calls: number) => `${Array.from({ length: rules }, (_, index) => `case ${index} -> result ${index}`).join('; ')}. ${Array.from({ length: calls }, (_, index) => `$site->call${index}()`).join(', ')}`
    const manifest = (c: string) => ({ task_id: 'T3', title: 't', tier: 'sonnet', edit_targets: ['src/a.js'], read_only_refs: [], depends_on: [], verify_cmd: 'true', contract: c })
    expect((await measureTask({ manifest: manifest(contract(3, 5)), repo: repo.root, offlineFallback: true })).verdict).toBe('ADMIT')
    await advisoryOf(measureTask({ manifest: manifest(contract(7, 0)), repo: repo.root, offlineFallback: true }), TASK_TOO_MANY_BEHAVIOURS)
  })
})

// 32. live runs 17-23 (#4151 T3 waived micro_mutation in every run that reached the gates: insufficient_mutable_operators x9, slow_verify_suite in run 23 at 13.1 s; user choice "real mutants").
describe('a one-way door gets real mutants: boolean literals are mutation sites and a slow suite gets a sized timeout', () => {
  const DOOR = { spec_card: { door_type: 'one_way' } } as Pick<TaskPacket, 'spec_card'>
  const TWO = { spec_card: { door_type: 'two_way' } } as Pick<TaskPacket, 'spec_card'>

  it('a boolean literal assigned to a property or variable is a mutation site (true <-> false); comparisons and array arrows are not', () => {
    const lines = [
      { file: 'backend/app/Jobs/TrackableJob.php', line: 12, text: '    public bool $deleteWhenMissingModels = true;' },
      { file: 'src/a.ts', line: 3, text: '  let open = false' },
      { file: 'src/b.php', line: 4, text: "  if ($x == true || $y === false) { $z = ['a' => true]; }" },
    ]
    const sites = findMutationSites(lines, new Map(), { extended: true }).filter(site => site.operator === 'boolean')
    expect(sites.map(site => `${site.file}:${site.from}->${site.to}`)).toEqual(['backend/app/Jobs/TrackableJob.php:true->false', 'src/a.ts:false->true'])
    // The classic (non-extended) family is unchanged.
    expect(findMutationSites(lines).filter(site => site.operator === 'boolean')).toEqual([])
  })

  it(`a one-way door whose verify takes 5-${ONE_WAY_DOOR_SLOW_VERIFY_MAX_MS / 1000} s gets ${ONE_WAY_DOOR_SLOW_MUTANTS} real mutants with a timeout sized to its suite; a two-way task or a slower door still waives`, () => {
    expect(mutantCapFor(DOOR, 13_100)).toBe(ONE_WAY_DOOR_SLOW_MUTANTS)
    expect([mutantCapFor(TWO, 13_100), mutantCapFor(DOOR, ONE_WAY_DOOR_SLOW_VERIFY_MAX_MS + 1)]).toEqual([0, 0])
    const timing = mutationTimingFor(DOOR, 13_100)
    expect(timing.mutantTimeoutMs).toBeGreaterThanOrEqual(2 * 13_100)
    expect(timing.budgetMs).toBe(ONE_WAY_DOOR_SLOW_MUTANTS * (timing.mutantTimeoutMs as number))
    // A fast suite keeps the default timing.
    expect(mutationTimingFor(DOOR, 1_000)).toEqual({})
  })

  it('a slow verify (8.5 s, over the 8 s default mutant timeout) kills its mutant with that timing instead of timing out', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/Job.php': '<?php\nclass Job {\n    public bool $deleteWhenMissingModels = true;\n}\n' })
    const sites = findMutationSites([{ file: 'src/Job.php', line: 3, text: '    public bool $deleteWhenMissingModels = true;' }], new Map(), { extended: true })
    expect(sites).toHaveLength(1)
    const timing = mutationTimingFor(DOOR, 8_500)
    const report = await runMicroMutation({ repoRoot: repo.root, worktree: repo.root, sites, verifyCmd: "sleep 8.5; grep -q 'Models = true' src/Job.php", baselineMs: 8_500, logPathOf: n => join(repo.root, `m${n}.log`), stratified: true, maxMutants: mutantCapFor(DOOR, 8_500), ...timing })
    expect(report).toMatchObject({ tested: 1, killed: 1, timedOut: 0 })
    expect(readFileSync(join(repo.root, 'src/Job.php'), 'utf8')).toContain('Models = true;')
  })
})

// 33. live run 23 (T1b/T2: test-only bugfix tasks after T1's fix; red-on-base overlays them on a staging head that already holds the fix; user choice "prove vs the fix's base").
describe('a test-only bugfix after a fix proves its red against the fix\'s base', () => {
  const RUNNER = {
    'bin/vitest': 'node test/run.mjs\n',
    'test/run.mjs': ["import { readdirSync } from 'node:fs'", 'let n = 0', "for (const file of readdirSync('test').filter(name => name.endsWith('.test.mjs')).sort()) {", '  await import(`./${file}`)', '  n++', '}', 'console.log(`Tests ${n} passed (${n})`)', ''].join('\n'),
  }
  const BUGGY = 'export function canVote(age, citizen) {\n  return true\n}\n'
  const FIXED = 'export function canVote(age, citizen) {\n  return age >= 18 && citizen === true\n}\n'
  const AGE_TEST = "import { canVote } from '../src/vote.mjs'\nif (canVote(18, true) !== true) throw new Error('adult at 18')\nif (canVote(17, true) !== false) throw new Error('minor')\n"
  const CITIZEN_TEST = "import { canVote } from '../src/vote.mjs'\nif (canVote(30, false) !== false) throw new Error('non-citizen')\nif (canVote(30, true) !== true) throw new Error('citizen')\n"
  const FIXTURE_ONLY = "import { canVote } from '../src/vote.mjs'\nif (canVote(40, true) !== true) throw new Error('adult')\n"
  const VERIFY = 'sh bin/vitest run'
  const writes = (files: Record<string, string>) => (req: AgentTransportRequest): Partial_ => {
    for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
    return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
  }
  const plan = (t2Mode: string, t2Test: string) => (req: AgentTransportRequest) =>
    planVia(req, [
      { ...cand('T1', { edit_targets: ['src/vote.mjs', 'test/age.test.mjs'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'bugfix', test_seam: 'canVote()' } as never,
      { ...cand('T2', { edit_targets: [t2Test], verify_cmd: VERIFY, depends_on: ['T1'] }), task_mode: t2Mode, test_seam: 'canVote()' } as never,
    ])
  const workers = (t2Test: string, t2Body: string) => (req: AgentTransportRequest): Partial_ => (req.taskId === 'T1' ? writes({ 'src/vote.mjs': FIXED, 'test/age.test.mjs': AGE_TEST })(req) : writes({ [t2Test]: t2Body })(req))
  const ledger = (root: string) => JSON.parse(readFileSync(join(root, '.swarm', 'proof-ledger.json'), 'utf8')) as { waivers: unknown[]; mutant_results: { scope_id: string; tested: number; killed: number; red_on_base: boolean }[] }

  it('a test-only bugfix after a fix is red against the staging head with that fix\'s sources at the mission base, and its mutants run over the fix\'s lines: DONE, no waiver', { timeout: SLOW }, async () => {
    const repo = repoWith({ ...RUNNER, 'src/vote.mjs': BUGGY })
    const transport = new ScriptedTransport({ orchestrator: plan('bugfix', 'test/citizen.test.mjs'), worker: workers('test/citizen.test.mjs', CITIZEN_TEST) })
    const { result, board } = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)
    expect(result.reason).toBeUndefined()
    expect(result.status).toBe('DONE')
    const red = board.decisions.find(item => item.decision.startsWith('RED_ON_BASE') && item.decision.includes('citizen'))
    // `RED_ON_BASE <run>: <tests> exited N on the staging base with <fix targets> at the mission base (before <fix tasks>) without the fix`
    const [redRun, tests, , targets, before] = fieldsOf(/^RED_ON_BASE (\S+): (.+) exited (\d+) on the staging base with (.+) at the mission base \(before (.+)\) without the fix/, red?.decision)
    expect([redRun, tests, (targets as string).split(', '), before]).toEqual(['w2-T2', 'test/citizen.test.mjs', ['src/vote.mjs', 'test/age.test.mjs'], 'T1'])
    const t2 = ledger(repo.root).mutant_results.find(item => item.scope_id === 'T2')
    expect(t2).toMatchObject({ red_on_base: true })
    expect(t2?.tested).toBeGreaterThanOrEqual(2)
    expect(ledger(repo.root).waivers).toEqual([])
  })

  it('a test-only bugfix whose tests also pass before the fix (fixture updates) stops BUGFIX_TEST_PASSED_ON_BASE, naming task_mode refactor', { timeout: SLOW }, async () => {
    const repo = repoWith({ ...RUNNER, 'src/vote.mjs': BUGGY })
    const transport = new ScriptedTransport({ orchestrator: plan('bugfix', 'test/adult.test.mjs'), worker: workers('test/adult.test.mjs', FIXTURE_ONLY) })
    const { result } = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)
    expect(result.reason).toMatch(/BUGFIX_TEST_PASSED_ON_BASE: T2: /)
    expect(result.reason).toContain('task_mode refactor')
  })

  it('a red that is not the task\'s own (verify fails on the base before the fix without its tests) is INCONCLUSIVE, never a proof', { timeout: SLOW }, async () => {
    const repo = repoWith({ ...RUNNER, 'src/vote.mjs': BUGGY })
    const t2Verify = `${VERIFY} && test -f test/age.test.mjs`
    const orchestrator = (req: AgentTransportRequest) =>
      planVia(req, [
        { ...cand('T1', { edit_targets: ['src/vote.mjs', 'test/age.test.mjs'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'bugfix', test_seam: 'canVote()' } as never,
        { ...cand('T2', { edit_targets: ['test/citizen.test.mjs'], verify_cmd: t2Verify, depends_on: ['T1'] }), task_mode: 'bugfix', test_seam: 'canVote()' } as never,
      ])
    const transport = new ScriptedTransport({ orchestrator, worker: workers('test/citizen.test.mjs', CITIZEN_TEST) })
    const { result } = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)
    // `BUGFIX_RED_CHECK_INCONCLUSIVE: <task>: `<cmd>` exited N on <base> before <tests> were overlaid, …: … exist before <fix tasks> (log …)`
    const [code, redTask, cmd, exit, tests, before] = fieldsOf(/([A-Z_]+): (T\w+): `([^`]+)` exited (\d+) on .* before (.+) were overlaid, .*runs only test files that exist before (.+) \(log /, result.reason)
    expect([code, redTask, cmd, exit === '0', tests, before]).toEqual(['BUGFIX_RED_CHECK_INCONCLUSIVE', 'T2', t2Verify, false, 'test/citizen.test.mjs', 'T1'])
  })

  it('the red check of a slow suite gets twice its baseline plus 5 s (T3: 13.1 s against the old 15 s cap)', () => {
    expect(redCheckTimeoutMs(1_000)).toBe(REDCHECK_TIMEOUT_MS)
    expect(redCheckTimeoutMs(13_139)).toBe(31_278)
  })

  it(`plan_waves refuses a test-only feature task after a fix (${'PLAN_TEST_ONLY_FEATURE_AFTER_FIX'}): bugfix if it adds tests that fail without the fix, refactor if it only updates tests`, { timeout: SLOW }, async () => {
    const repo = repoWith({ ...RUNNER, 'src/vote.mjs': BUGGY })
    const seen: string[] = []
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        try {
          return await plan('feature', 'test/citizen.test.mjs')(req)
        } catch (error) {
          seen.push(String((error as { code?: string }).code) + ': ' + (error as Error).message)
          return { finalText: 'refused' } as never
        }
      },
    })
    await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport).catch(() => undefined)
    expect(seen[0]).toMatch(/PLAN_TEST_ONLY_FEATURE_AFTER_FIX: T2 /)
    expect(seen[0]).toContain('refactor')
    expect(fieldsOf(/A test-only task after a source task is (\w+) if its tests must fail without that fix .*?, else (\w+)/, ORCHESTRATOR_SYSTEM_PROMPT)).toEqual(['bugfix', 'refactor'])
  })
})

// 34. live run 24 (#4150 T1: 8/8 turns + 4/4 repair re-seeded existing tests and changed the service, never appended its new tests; BUGFIX_TEST_PASSED_ON_BASE; user choice "repair for the missing test").
describe('a fix with no catching test gets one -testfix pass that adds it', () => {
  const MAX_TURNS = (n: number) => `Claude Code returned an error result: Reached maximum number of turns (${n})`
  const SRC = 'src/limit.js'
  const TEST = 'test/limit.test.js'
  const VERIFY = `node --test ${TEST}`
  const BUGGY = 'export const clamp = (x, cap) => x\n'
  const FIXED = 'export const clamp = (x, cap) => Math.min(x, cap)\n'
  const RESEEDED = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { clamp } from '../src/limit.js'\n\ntest('clamp keeps small values', () => assert.equal(clamp(2, 5), 2))\n"
  const CATCHING = `${RESEEDED}test('clamp keeps the cap', () => assert.equal(clamp(9, 5), 5))\n`
  const repoOf = () => repoWith({ 'package.json': '{ "name": "lim", "private": true, "type": "module" }\n', [SRC]: BUGGY, [TEST]: RESEEDED })
  const planT1 = (req: AgentTransportRequest) => planVia(req, [{ ...cand('T1', { edit_targets: [SRC, TEST], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'bugfix', test_seam: 'clamp()' } as never])

  it('first pass and continuation run out of turns with the fix but no catching test: one -testfix pass adds it and the task merges', { timeout: SLOW }, async () => {
    const repo = repoOf()
    const inner = new ScriptedTransport({
      orchestrator: planT1,
      worker: req => {
        if (req.agentRunId.endsWith('-gatefix')) writeText(join(req.cwd, SRC), FIXED)
        else if (req.agentRunId.endsWith('-testfix')) writeText(join(req.cwd, TEST), CATCHING)
        else {
          // Live: the first pass re-seeded existing cases (still green on the base) and broke the source.
          writeText(join(req.cwd, TEST), `${RESEEDED}test('clamp keeps zero', () => assert.equal(clamp(0, 5), 0))\n`)
          writeText(join(req.cwd, SRC), 'export const clamp = (x, cap) => x > cap ? cap : x + 0 * \n')
        }
        return req.agentRunId.endsWith('-testfix') ? doneWorker(req) : { outcome: 'FAILED', finalText: 'about to report' }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest) => ({ ...(await inner.runAgent(request)), ...(request.agentRunId.endsWith('-testfix') ? {} : request.agentRunId.endsWith('-gatefix') ? { error: MAX_TURNS(4) } : request.role === 'sonnet_coder' ? { error: MAX_TURNS(8) } : {}) }) }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    const decisions = run.board.decisions.map(item => item.decision).join('\n')
    expect(inner.calls.map(call => call.agentRunId).filter(id => id.startsWith('w1-T1')), decisions).toEqual(['w1-T1', 'w1-T1-gatefix', 'w1-T1-testfix'])
    const testfix = inner.calls.find(call => call.agentRunId === 'w1-T1-testfix')
    const repairHead = blockOf(testfix?.prompt.userMessage, 'GATE_REPAIR')[0]
    expect(fieldsOf(/^Your edits for (\S+) passed `([^`]+)` but a mechanical gate rejected them \((\w+)\)/, repairHead)).toEqual(['T1', VERIFY, 'BUGFIX_TEST_PASSED_ON_BASE'])
    // prose-pin-ok: the instruction the -testfix pass acts on (live run 24 re-seeded existing tests instead).
    expect(testfix?.prompt.userMessage).toContain('add the new tests your contract asks for')
    expect(run.result.reason, decisions).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    expect(fieldsOf(/^GATE_REPAIR (\S+): one (\d+)-turn pass in the same worktree after (\w+)$/, decisionLine(decisions, 'GATE_REPAIR w1-T1-testfix'))).toEqual(['w1-T1-testfix', '4', 'BUGFIX_TEST_PASSED_ON_BASE'])
  })

  it('a first pass that reports DONE with a green verify but no catching test gets the ordinary gate repair for it', { timeout: SLOW }, async () => {
    const repo = repoOf()
    const transport = new ScriptedTransport({
      orchestrator: planT1,
      worker: req => {
        writeText(join(req.cwd, SRC), FIXED)
        if (req.agentRunId.endsWith('-gatefix')) writeText(join(req.cwd, TEST), CATCHING)
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(transport.ids().filter(id => id.startsWith('w1-T1'))).toEqual(['w1-T1', 'w1-T1-gatefix'])
    expect(run.result.status).toBe('DONE')
  })
})

// 35. live run 25 (#4150 T1a: its tests called computeHealth($site, ['application_health']); the second parameter is $disabledSignals, declared outside every slice; all 10 new tests got 'disabled').
describe('the worker gets the declarations of the public methods its tests call', () => {
  const SVC = 'app/Services/HealthService.php'
  const TEST = 'tests/Unit/Services/HealthServiceTest.php'
  const filler = (n: number, from: number) => Array.from({ length: n }, (_, index) => `    // line ${from + index}`)
  const service = [
    '<?php', 'namespace App\\Services;', 'class HealthService', '{',
    ...filler(40, 5),
    '    public function computeHealth(Site $site, array $disabledSignals = []): array',
    '    {', '        return [];', '    }',
    ...filler(40, 49),
    '    public function unusedByTests(Site $site): array', '    {', '        return [];', '    }',
    ...filler(40, 93),
    '    private function computeApplicationHealth(Site $site): array', '    {', "        return ['status' => 'ok'];", '    }',
    '}', '',
  ].join('\n')
  const test = "<?php\nclass HealthServiceTest\n{\n    public function test_a(): void\n    {\n        $r = app(HealthService::class)->computeHealth($site);\n    }\n}\n"
  const declLine = service.split('\n').findIndex(line => line.includes('public function computeHealth')) + 1

  it('the declarations of the public methods the tests call, outside the windows, and nothing else', () => {
    expect(calledSignatureWindows(SVC, service, [{ start: 130, end: 140 }], [test])).toEqual([{ start: declLine, end: declLine }])
    expect(calledSignatureWindows(SVC, service, [{ start: declLine - 2, end: declLine + 2 }], [test])).toEqual([])
    expect(calledSignatureWindows(TEST, service, [], [test])).toEqual([])
    expect(calledSignatureWindows(SVC, service, [], [])).toEqual([])
  })

  it('measure-task charges the declaration as a read window and the worker gets it, byte for byte the same spec and content', async () => {
    const repo = repoWith({ [SVC]: service, [TEST]: test })
    const slices = { [SVC]: [{ start_line: 130, end_line: 136, label: 'computeApplicationHealth' }], [TEST]: [{ start_line: 1, end_line: 8, label: 'all' }] }
    const manifest = { task_id: 'T1a', title: 't', tier: 'sonnet', edit_targets: [SVC, TEST], read_only_refs: [], depends_on: [], verify_cmd: 'true', contract: 'c', edit_slices: slices }
    const measured = (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as unknown as { largest_first_breakdown: { spec: string }[] }
    const spec = `${SVC}:${declLine}-${declLine}`
    expect(measured.largest_first_breakdown.map(piece => piece.spec)).toContain(spec)
    const injected = loadInjectedFiles(repo.root, 'HEAD', { edit_targets: [SVC, TEST], read_only_refs: [], edit_slices: slices }).find(file => file.spec === spec)
    expect(injected).toMatchObject({ mode: 'read', lines: { start: declLine, end: declLine } })
    expect(injected?.content).toContain('array $disabledSignals = []')
  })
})

// 36. live run 25 (#4150 T1a: the planner's read_only_refs SiteHealthService.php:1060-1100 and :3228-3315 were dropped, the file being a sliced edit target; the worker never saw computeHealth's $disabledSignals or consecutiveProbeRounds).
describe('a ranged read_only_ref inside a sliced edit target reaches the worker read-only', () => {
  const SVC = 'app/Services/HealthService.php'
  const TEST = 'tests/Unit/Services/HealthServiceTest.php'
  const service = ['<?php', 'class HealthService', '{', ...Array.from({ length: 200 }, (_, index) => `    // line ${index + 4}`), '}', ''].join('\n')

  it('a ranged ref becomes the lines its slices do not already hold; a whole-file ref and other files are ignored', () => {
    const refs = [`${SVC}:50-80`, `${SVC}:70-120`, SVC, 'other.php:1-9', `${SVC}:190-400`]
    expect(slicedReadRanges(SVC, refs, [{ start: 60, end: 65 }, { start: 100, end: 110 }], 205)).toEqual([{ start: 50, end: 59 }, { start: 66, end: 99 }, { start: 111, end: 120 }, { start: 190, end: 205 }])
  })

  it('measure-task charges it and the worker gets it read-only, same spec and content', async () => {
    const repo = repoWith({ [SVC]: service, [TEST]: '<?php\nclass HealthServiceTest {}\n' })
    const slices = { [SVC]: [{ start_line: 10, end_line: 20, label: 'target' }] }
    const manifest = { task_id: 'T1a', title: 't', tier: 'sonnet', edit_targets: [SVC, TEST], read_only_refs: [`${SVC}:150-160`], depends_on: [], verify_cmd: 'true', contract: 'c', edit_slices: slices }
    const measured = (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as unknown as { largest_first_breakdown: { spec: string; kind: string; bytes: number }[] }
    expect(measured.largest_first_breakdown.find(piece => piece.spec === `${SVC}:150-160`)).toMatchObject({ kind: 'read_only_ref' })
    expect(measured.largest_first_breakdown.find(piece => piece.spec === `${SVC}:150-160`)?.bytes).toBeGreaterThan(0)
    const injected = loadInjectedFiles(repo.root, 'HEAD', { edit_targets: [SVC, TEST], read_only_refs: [`${SVC}:150-160`], edit_slices: slices }).find(file => file.spec === `${SVC}:150-160`)
    expect(injected).toMatchObject({ mode: 'read', lines: { start: 150, end: 160 } })
    expect(injected?.content).toContain('// line 150')
  })
})

// 37. live run 26 (#4150 T2: 8/8 turns, then the 4/4 continuation took verify from 5 failing tests to 2, both old tests asserting the old behaviour; WORKER_FAILED; user choice "progress-gated 2nd pass").
describe('a continuation that cut the failing tests gets one more, progress-gated pass', () => {
  const MAX_TURNS = (n: number) => `Claude Code returned an error result: Reached maximum number of turns (${n})`
  const SRC = 'src/rank.js'
  const TEST = 'test/rank.test.js'
  const VERIFY = `node --test ${TEST}`
  const TESTS = ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { rank } from '../src/rank.js'", "test('a', () => assert.equal(rank('a'), 1))", "test('b', () => assert.equal(rank('b'), 2))", "test('c', () => assert.equal(rank('c'), 3))", "test('d', () => assert.equal(rank('d'), 4))", ''].join('\n')
  const source = (known: string) => `export const rank = name => (${JSON.stringify(known)}.indexOf(name) + 1) || 0\n`
  const repoOf = () => repoWith({ 'package.json': '{ "name": "rank", "private": true, "type": "module" }\n', [SRC]: source(''), [TEST]: TESTS })
  const planT1 = (req: AgentTransportRequest) => planVia(req, [{ ...cand('T1', { edit_targets: [SRC, TEST], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'rank()' } as never])
  const run = async (repairWrites: string) => {
    const repo = repoOf()
    const inner = new ScriptedTransport({
      orchestrator: planT1,
      worker: req => {
        // first pass: 1 of 4 right (3 failing); gatefix: repairWrites; gatefix2: all four.
        writeText(join(req.cwd, SRC), source(req.agentRunId.endsWith('-gatefix2') ? 'abcd' : req.agentRunId.endsWith('-gatefix') ? repairWrites : 'a'))
        return req.agentRunId.endsWith('-gatefix2') ? doneWorker(req) : { outcome: 'FAILED', finalText: 'about to report' }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest) => ({ ...(await inner.runAgent(request)), ...(request.agentRunId.endsWith('-gatefix2') ? {} : request.agentRunId.endsWith('-gatefix') ? { error: MAX_TURNS(4) } : request.role === 'sonnet_coder' ? { error: MAX_TURNS(8) } : {}) }) }
    const out = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    return { ...out, inner, decisions: out.board.decisions.map(item => item.decision).join('\n') }
  }

  it('counts failing test cases, not files (PHPUnit Class::method, node:test, pytest)', () => {
    expect(failingTestCasesOf('1) Tests\\Unit\\SiteHealthServiceTest::test_a\n2) Tests\\Unit\\SiteHealthServiceTest::test_b@apex with data (true)\n')).toEqual(['Tests\\Unit\\SiteHealthServiceTest::test_a', 'Tests\\Unit\\SiteHealthServiceTest::test_b@apex'])
    expect(failingTestCasesOf('✖ b (1.2ms)\n✖ failing tests:\n✖ b (1.2ms)\n✖ c (0.4ms)\n')).toEqual(['b', 'c'])
    expect(failingTestCasesOf('FAILED tests/test_x.py::test_one - AssertionError\n')).toEqual(['tests/test_x.py::test_one'])
  })

  it('a continuation that cut the failing tests (3 -> 1) and broke nothing new gets one more pass naming what is left; the task merges', { timeout: SLOW }, async () => {
    const out = await run('abc')
    expect(out.inner.calls.map(call => call.agentRunId).filter(id => id.startsWith('w1-T1')), out.decisions).toEqual(['w1-T1', 'w1-T1-gatefix', 'w1-T1-gatefix2'])
    // `CONTINUATION_PROGRESS <run>: verify failed B test(s) before the repair and A after (<left>); one more N-turn pass`
    const progress = fieldsOf(/^CONTINUATION_PROGRESS (\S+): verify failed (\d+) test\(s\) before the repair and (\d+) after \(([^)]*)\); one more (\d+)-turn pass$/, decisionLine(out.decisions, 'CONTINUATION_PROGRESS '))
    expect(progress).toEqual(['w1-T1-gatefix', '3', '1', 'd', '4'])
    // The second pass is told `<cmd>` still fails A of the B tests, and which.
    const told = fieldsOf(/`([^`]+)` still fails (\d+) of the (\d+) tests it failed before your last pass: (.+?)\. /, out.inner.calls.find(call => call.agentRunId === 'w1-T1-gatefix2')?.prompt.userMessage)
    expect(told).toEqual([VERIFY, '1', '3', 'd'])
    expect(out.result.reason, out.decisions).toBeUndefined()
    expect(out.result.status).toBe('DONE')
  })

  it('no progress (still 3 failing) or a new failure: no extra pass, the task stops as before', { timeout: SLOW }, async () => {
    const none = await run('a')
    expect(none.inner.calls.some(call => call.agentRunId.endsWith('-gatefix2'))).toBe(false)
    expect(none.result.status).toBe('FAILED')
    const broke = await run('xbcd') // b, c, d now right, a newly broken: 1 failing, fewer than 3, not a subset
    expect(broke.inner.calls.some(call => call.agentRunId.endsWith('-gatefix2'))).toBe(false)
    expect(broke.result.status).toBe('FAILED')
  })
})
