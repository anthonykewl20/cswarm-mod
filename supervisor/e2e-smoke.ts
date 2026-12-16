// Sandbox end-to-end smoke for cswarm-mod, bundled to dist/e2e-smoke.mjs and run by
// scripts/e2e-smoke.mjs.
//
// --dry-run (default, also without any flag): zero model tokens and zero network (a fetch
// tripwire throws UNEXPECTED_NETWORK_IN_DRY_RUN; model credentials and CLAUDECODE / CLAUDE_CODE_*
// are removed from the environment; TZ=UTC). A real git repository at <realpath /tmp>/swarm-sandbox
// (branch `trunk`) goes through the whole pipeline: measure-task admission and splitting,
// plan-waves, SpawnGate rejection proofs, a 2-wave SwarmEngine run whose scripted agents make real
// edits (one silent review-fix cycle, one >450-char verify_cmd the gate clamps), real `npm test`
// gates, the ff-only merge_cmd, NDJSON -> UI state, telemetry with the turn-1 estimator fields,
// eval promotion, /swarm-reset and a second mission on the same repo, a two-repo telemetry harvest
// (idempotent second pass, leak quarantine) and the TUI geometry invariants.
//
// --repeat <N>: run the dry run N times from scratch and require equal scenario digests.
// --compact: print a <= 25-line summary unless an assertion fails (then the full log).
// --live-smoke: manual only. One real read-only Haiku scout (runScout) and one 2-turn Haiku worker
// through SdkAgentTransport against the same sandbox. Billed; never run by `npm run check`.
//
// --keep-sandbox: keep the sandbox afterwards. Otherwise the sandbox and every temp directory this
// run made are removed in a finally, pass or fail.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { canonicalJson } from '../shared/canonical'
import { NdjsonLineBuffer, parseNdjsonLine } from '../shared/ndjson'
import { anchorHashPreimage, validateEvalSuite, validateSwarmEvent } from '../shared/schemas'
import type {
  AgentTokenLedgerEntry,
  AgentUsageEvent,
  BoardState,
  BudgetReceipt,
  EvalSuite,
  LedgerTokenCounts,
  MissionPacket,
  OutcomeAnchor,
  ReviewPacket,
  SwarmEvent,
  TaskPacket,
  TelemetryOutcome,
} from '../shared/schemas'
import {
  LEDGER_REPORT_MAX_COLUMNS,
  PANE_TEXT_WIDTH,
  computeRunTokenSummary,
  formatProofsLine,
  displayAgentId,
  formatTokenLedgerReport,
  formatWakePrompt,
  WAKE_PROSE_COLUMNS,
  WAKE_TABLE_MAX_COLUMNS,
  initialUiState,
  paneFooterLines,
  paneHeaderLines,
  paneIdleLines,
  paneProgressLines,
  paneTokenLines,
  reduceUiState,
  shouldWakeMainChat,
} from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import type { HarvestReport } from './harvest-telemetry'
import { boardPath, readBoard } from './board-store'
import { loadVerifiedPackets, taskPacketsPath } from './packet-store'
import { measureTask } from './measure-task'
import { buildHaikuGruntPrompt, loadInjectedFiles, preInjectedOf } from './prompts'
import type { MissionContext } from './prompts'
import { runScout } from './scout-runner'
import { SpawnGate } from './spawn-gate'
import { CswarmError, PLUGIN_ROOT, RM_TREE_OPTIONS, isEntryPoint, loadPolicy, messageOf, removeTree, sha256Hex } from './support'
import { SwarmEngine } from './swarm-engine'
import { SdkAgentTransport, buildLedgerEntry } from './transport'
import { monolithAuditExpectations, runMonolithAuditScenario } from './monolith-audit-scenario'
import type { AgentTransport, AgentTransportRequest, AgentTransportResult } from './transport'
import { initStagingWorktree, stagingWorktreePath } from './worktree-manager'
import { compactVerifyOutput, swarmRelativeLogPath } from './deterministic-runner'
import { lessonsPath, readLessons } from './lessons-store'
import { REPORT_MAX_BYTES, reportPath } from './html-report'
import { commandSha256, proofLedgerPath, readProofLedgerFile, summarizeProofLedger } from './proof-ledger'
import { DIRECT_PLANNER_DECISION } from './direct-planner'
import { parsePropertyReceipts } from './property-checker'
import type { SdkQueryFn } from './transport'

export const SANDBOX_NAME = 'swarm-sandbox'
export const MISSION_ID = 'clamp-percent'
export const SECOND_MISSION_ID = 'service-labels'
export const THIRD_MISSION_ID = 'bank-withdraw'
export const E2E_USAGE = 'usage: e2e-smoke [--dry-run | --live-smoke] [--keep-sandbox] [--repeat <1..20>] [--compact]'

const MEASURE_CLI = join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'scripts', 'measure-task.mjs')
const PLAN_CLI = join(PLUGIN_ROOT, 'skills', 'board-orchestration', 'scripts', 'plan-waves.mjs')
const ANALYZE_CLI = join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'scripts', 'analyze-telemetry.mjs')
const PROMOTE_CLI = join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'scripts', 'promote-failure-to-eval.mjs')
const SUPERVISOR_CLI = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
const HARVEST_CLI = join(PLUGIN_ROOT, 'scripts', 'harvest-telemetry.mjs')
const PROPERTY_CLI = join(PLUGIN_ROOT, 'scripts', 'property-check.mjs')

/** Temp directories this process made (besides the sandbox): always removed in main's finally. */
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix))
  tempDirs.push(dir)
  return dir
}

/** `<realpath of /tmp>/swarm-sandbox`: realpath so git, worktrees and the scrubber all see one spelling. */
export function sandboxRoot(): string {
  return join(realpathSync('/tmp'), SANDBOX_NAME)
}

// ---------------------------------------------------------------------------------------------
// Assertions and reporting

class E2eAssertionError extends Error {}

let checks = 0

function expect(condition: unknown, message: string): asserts condition {
  checks++
  if (!condition) throw new E2eAssertionError(message)
}

function expectEqual<T>(actual: T, expected: T, message: string): void {
  const a = canonicalJson(actual)
  const b = canonicalJson(expected)
  expect(a === b, `${message}: expected ${b}, got ${a}`)
}

type StageLog = { title: string; lines: string[]; ms: number; checks: number }
const stages: StageLog[] = []

/** Where progress goes: stdout, or a buffer that --compact prints only when something fails. */
let verbose: string[] | undefined
function out(text: string): void {
  if (verbose === undefined) process.stdout.write(text)
  else verbose.push(text)
}

async function stage(title: string, body: (note: (line: string) => void) => Promise<void> | void): Promise<void> {
  const lines: string[] = []
  const started = Date.now()
  const before = checks
  out(`\n[${stages.length + 1}] ${title}\n`)
  await body(line => {
    lines.push(line)
    out(`    - ${line}\n`)
  })
  const ms = Date.now() - started
  stages.push({ title, lines, ms, checks: checks - before })
  out(`    ok: ${checks - before} assertions in ${(ms / 1000).toFixed(1)}s\n`)
}

/**
 * The run's scenario digest input: stage titles, notes and assertion counts with the parts that
 * may differ between equal runs (hashes, timestamps, temp names, the timing-dependent grand token
 * total) normalized. Wall-clock values (elapsed seconds, durations, pids) never enter a note.
 */
export function scenarioDigestInput(logs: readonly Pick<StageLog, 'title' | 'lines' | 'checks'>[]): string {
  const normalize = (text: string): string =>
    text
      .replace(/\br\d{8}T\d{6}Z-[0-9a-f]{6}\b/g, '<RUN_ID>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<TS>')
      .replace(/\b\d{8}T\d{6,9}Z?\b/g, '<TS>')
      .replace(/\b[0-9a-f]{7,64}\b/g, '<HEX>')
      .replace(/cswarm-e2e-[\w-]+?-[A-Za-z0-9]{6}\b/g, '<TMP>')
      // Reviewer prompts embed npm test proof logs whose node:test `duration_ms` lines vary in
      // length, so the run's grand total moves by a few tokens: timing, not ordering.
      .replace(/\b\d+ tokens \(cache hit [\d.]+%\)/g, '<N> tokens (cache hit <P>%)')
  return logs.map(log => [normalize(log.title), String(log.checks), ...log.lines.map(normalize)].join('\n')).join('\n--\n')
}

/** The run's scenario digest: the first 16 hex of sha256(scenarioDigestInput). Equal runs, equal digest. */
export function scenarioDigest(logs: readonly Pick<StageLog, 'title' | 'lines' | 'checks'>[]): string {
  return sha256Hex(scenarioDigestInput(logs)).slice(0, 16)
}

/**
 * Where two digest inputs first differ, as one line: `line N col C: <a> != <b>`, each side a
 * window of at most `width` chars around the first differing column. Undefined when equal.
 * A digest mismatch prints this, so it is never an opaque exit 1 under a truncated log.
 */
export function firstDivergence(a: string, b: string, width = 72): string | undefined {
  if (a === b) return undefined
  const left = a.split('\n')
  const right = b.split('\n')
  let line = 0
  while (line < left.length && line < right.length && left[line] === right[line]) line++
  const x = left[line] ?? '<end of input>'
  const y = right[line] ?? '<end of input>'
  let col = 0
  while (col < x.length && col < y.length && x[col] === y[col]) col++
  const from = Math.max(0, col - Math.floor(width / 3))
  const window = (text: string): string => JSON.stringify(`${from > 0 ? '…' : ''}${text.slice(from, from + width)}${text.length > from + width ? '…' : ''}`)
  return `line ${line + 1} col ${col + 1}: ${window(x)} != ${window(y)}`
}

// ---------------------------------------------------------------------------------------------
// Processes (no API key reaches any child: measure-task stays on its offline fallback)

function offlineEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) delete env[key]
  return env
}

type Run = { code: number; stdout: string; stderr: string; json: Record<string, unknown> }

function runNode(script: string, args: readonly string[], cwd: string): Run {
  const out = spawnSync(process.execPath, [script, ...args], { cwd, env: offlineEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(out.stdout) as Record<string, unknown>
  } catch {
    json = {}
  }
  return { code: out.status ?? -1, stdout: out.stdout, stderr: out.stderr, json }
}

function runShell(cmd: string, cwd: string): { code: number; output: string } {
  const out = spawnSync('sh', ['-c', cmd], { cwd, env: offlineEnv(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return { code: out.status ?? -1, output: `${out.stdout}${out.stderr}` }
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: offlineEnv() }).trim()
}

function writeFile(root: string, path: string, content: string): void {
  const abs = join(root, path)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}

/** Runs ESM `body` in a fresh node (type stripping on) with `mods` imported by file URL; returns its JSON. */
function probe(mods: Record<string, string>, body: string): Record<string, unknown> {
  const imports = Object.entries(mods)
    .map(([name, file]) => `const ${name} = await import(${JSON.stringify(pathToFileURL(file).href)}).catch(() => ({}))`)
    .join('\n')
  const script = `${imports}\nconst fn = (m, k) => (typeof m[k] === 'function' ? m[k] : null)\nconst out = {}\n${body}\nprocess.stdout.write(JSON.stringify(out))`
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: offlineEnv(), encoding: 'utf8' })
  try {
    return JSON.parse(run.stdout) as Record<string, unknown>
  } catch {
    return { probe_error: `${run.stdout}${run.stderr}`.slice(0, 400) }
  }
}

// ---------------------------------------------------------------------------------------------
// The sandbox repository

const MATH_CORE = `// Small numeric helpers shared across the service.
export function add(a: number, b: number): number {
  return a + b
}

export function ratio(part: number, whole: number): number {
  if (whole === 0) return 0
  return part / whole
}
`

const FORMATTER = `// Text formatting for reports.
export function formatNumber(value: number, digits = 2): string {
  return value.toFixed(digits)
}

export function formatLabel(label: string): string {
  return label.trim().toUpperCase()
}
`

const SERVICE = `import { add, ratio } from './math-core.ts'

export type Report = { done: number; total: number }

export function totals(reports: readonly Report[]): Report {
  return reports.reduce((sum, report) => ({ done: add(sum.done, report.done), total: add(sum.total, report.total) }), { done: 0, total: 0 })
}

export function completion(report: Report): number {
  return ratio(report.done, report.total)
}
`

const SERVICE_TEST = `import { test } from 'node:test'
import assert from 'node:assert/strict'

import { completion, totals } from '../src/service.ts'

test('totals sums done and total across reports', () => {
  assert.deepEqual(totals([{ done: 1, total: 2 }, { done: 3, total: 4 }]), { done: 4, total: 6 })
})

test('completion guards an empty report', () => {
  assert.equal(completion({ done: 0, total: 0 }), 0)
  assert.equal(completion({ done: 1, total: 4 }), 0.25)
})
`

/** ~270 KB, >3,000 lines of varied TypeScript: over both tiers' maxInitial by any token count. */
export function monolithSource(): string {
  const nouns = ['invoice', 'ledger', 'shipment', 'warehouse', 'coupon', 'tariff', 'voucher', 'pallet', 'refund', 'quota', 'carrier', 'bundle', 'supplier', 'batch', 'parcel', 'ticket', 'route', 'order', 'account', 'rebate']
  const adjectives = ['regional', 'priority', 'seasonal', 'bulk', 'legacy', 'express', 'partner', 'internal', 'retail', 'archived', 'overnight', 'wholesale']
  const verbs = ['normalize', 'score', 'rank', 'merge', 'price', 'audit', 'reserve', 'classify', 'settle', 'project', 'discount', 'forecast']
  const ops = ['+', '-', '*']
  let seed = 0x2f6b3c1d
  const pick = (n: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  const cap = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1)
  const lines = ['// Generated catalog of pricing and logistics rules: an intentionally oversized fixture.', '']
  let bytes = 0
  for (let i = 0; bytes < 270_000; i++) {
    const noun = nouns[pick(nouns.length)] as string
    const adjective = adjectives[pick(adjectives.length)] as string
    const verb = verbs[pick(verbs.length)] as string
    const name = `${cap(adjective)}${cap(noun)}${i.toString(36).toUpperCase()}`
    const block = [
      `export interface ${name}Rule {`,
      `  id: '${adjective}-${noun}-${i.toString(36)}'`,
      `  weight: ${(pick(90_000) / 1000).toFixed(3)}`,
      `  ceiling: ${100 + pick(9_000)}`,
      `  tags: readonly ['${noun}', '${adjective}', '${verb}']`,
      '}',
      `export function ${verb}${name}(input: number, factor = ${((pick(400) + 1) / 100).toFixed(2)}): number {`,
      `  const base = input ${ops[pick(3)]} factor * ${pick(1_000) + 1}`,
      `  return base > ${pick(50_000)} ? base - ${pick(3_000)} : base + ${pick(3_000)} // ${adjective} ${noun} rule ${i}`,
      '}',
      '',
    ]
    for (const line of block) {
      lines.push(line)
      bytes += Buffer.byteLength(line) + 1
    }
  }
  return `${lines.join('\n')}\n`
}

export function createSandbox(root: string): { baseCommit: string; monolithBytes: number; monolithLines: number } {
  rmSync(root, RM_TREE_OPTIONS)
  mkdirSync(root, { recursive: true })
  git(root, 'init', '-q', '-b', 'trunk')
  git(root, 'config', 'user.name', 'Sandbox Dev')
  git(root, 'config', 'user.email', 'sandbox@example.invalid')
  git(root, 'config', 'commit.gpgsign', 'false')
  const monolith = monolithSource()
  const files: Record<string, string> = {
    '.gitignore': 'node_modules/\n.swarm/\n',
    'package.json': `${JSON.stringify({ name: 'swarm-sandbox', version: '1.0.0', private: true, type: 'module', scripts: { test: 'node --test test/*.test.ts' } }, null, 2)}\n`,
    'src/math-core.ts': MATH_CORE,
    'src/formatter.ts': FORMATTER,
    'src/service.ts': SERVICE,
    'src/monolith-catalog.ts': monolith,
    'test/service.test.ts': SERVICE_TEST,
  }
  for (const [path, content] of Object.entries(files)) writeFile(root, path, content)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'baseline: math-core, formatter, service, monolith catalog')
  return { baseCommit: git(root, 'rev-parse', 'HEAD'), monolithBytes: Buffer.byteLength(monolith), monolithLines: monolith.split('\n').length - 1 }
}

// ---------------------------------------------------------------------------------------------
// Mission, anchor and tasks

function anchorOf(body: Omit<OutcomeAnchor, 'anchor_hash'>): OutcomeAnchor {
  return { anchor_hash: sha256Hex(anchorHashPreimage(body)), ...body }
}

export function missionOne(): MissionPacket {
  const anchor = anchorOf({
    final_outcome_summary: 'Report completion renders as a clamped 0..100 percentage label',
    must_be_true: [
      { id: 'OC-1', assertion: 'clampPercent(value) in src/math-core.ts rounds value and clamps it into 0..100 for every input, negative inputs included' },
      { id: 'OC-2', assertion: "Completion percentages render as '<n>%' text: formatPercent in src/formatter.ts and completionLabel in src/service.ts" },
    ],
    must_not_break: [{ id: 'INV-1', invariant: 'add() and ratio() in src/math-core.ts return what they returned before' }],
    proof_contract: [
      { id: 'PR-1', type: 'automated_test', cmd: 'npm test', expected: 'every node:test case passes' },
      { id: 'PR-2', type: 'automated_test', cmd: 'node --test test/service.test.ts', expected: 'the service tests, completionLabel included, pass' },
    ],
  })
  return {
    mission_id: MISSION_ID,
    goal: 'Add a clamped completion percentage label to the report service',
    scope: ['src', 'test'],
    non_goals: ['Changing src/monolith-catalog.ts'],
    constraints: ['No new dependencies', 'Tests run with node --test and no npm install'],
    acceptance: ['npm test passes on trunk after the merge'],
    open_questions: [],
    outcome_anchor: anchor,
    merge_cmd: `git merge --ff-only swarm/${MISSION_ID} && npm test`,
  }
}

function missionTwo(): MissionPacket {
  const anchor = anchorOf({
    final_outcome_summary: 'Service labels gain a localized percent sign option',
    must_be_true: [{ id: 'OC-1', assertion: 'completionLabel accepts an optional suffix that replaces the percent sign' }],
    must_not_break: [{ id: 'INV-1', invariant: 'completionLabel without a suffix returns the same text as before' }],
    proof_contract: [{ id: 'PR-1', type: 'automated_test', cmd: 'npm test', expected: 'every node:test case passes' }],
  })
  return {
    mission_id: SECOND_MISSION_ID,
    goal: 'Let completionLabel take a custom suffix',
    scope: ['src'],
    non_goals: ['Changing math-core'],
    constraints: ['No new dependencies'],
    acceptance: ['npm test passes'],
    open_questions: [],
    outcome_anchor: anchor,
  }
}

/**
 * T-02's gate command: over 450 characters, so `verifying: <cmd>` must be clamped (the 120-char
 * current_action limit) on every board write, never fail one. It still runs for real and exits 0.
 */
export const LONG_VERIFY_CMD = `npm test && node -e "const steps = [${Array.from({ length: 40 }, (_, i) => `'gate-step-${String(i + 1).padStart(2, '0')}'`).join(', ')}]; process.exit(steps.length === 40 ? 0 : 1)"`

/** Mission 2's one task: a custom label suffix in src/service.ts, after /swarm-reset. */
export function missionTwoCandidate(): Candidate {
  return {
    task_id: 'T-05',
    title: 'Let completionLabel take a custom suffix',
    tier: 'sonnet',
    read_only_refs: ['src/math-core.ts'],
    edit_targets: ['src/service.ts', 'test/service.test.ts'],
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    contract: "Give completionLabel(report, suffix = '%') in src/service.ts an optional suffix that replaces the percent sign; without it the label is unchanged. Add a node:test case for completionLabel({ done: 3, total: 4 }, ' pct') === '75 pct' to test/service.test.ts.",
    verify_cmd: 'npm test',
  }
}

type Candidate = {
  task_id: string
  title: string
  tier: 'haiku' | 'sonnet'
  read_only_refs: string[]
  edit_targets: string[]
  depends_on: string[]
  satisfies_outcomes: string[]
  produces_proofs: string[]
  contract: string
  verify_cmd: string
}

export function candidates(): Candidate[] {
  return [
    {
      task_id: 'T-01',
      title: 'Add clampPercent to math-core with table tests',
      tier: 'sonnet',
      read_only_refs: [],
      edit_targets: ['src/math-core.ts', 'test/math-core.test.ts'],
      depends_on: [],
      satisfies_outcomes: ['OC-1'],
      produces_proofs: ['PR-1'],
      contract: 'Export clampPercent(value: number): number from src/math-core.ts: Math.round(value) clamped into 0..100. Export clampCases ([input, expected] pairs) and create test/math-core.test.ts running every case plus add/ratio checks. Keep add() and ratio() unchanged.',
      verify_cmd: 'npm test',
    },
    {
      task_id: 'T-02',
      title: 'Add formatPercent to the formatter',
      tier: 'sonnet',
      read_only_refs: [],
      edit_targets: ['src/formatter.ts'],
      depends_on: [],
      satisfies_outcomes: ['OC-2'],
      produces_proofs: [],
      contract: "Export formatPercent(value: number): string from src/formatter.ts returning `${value}%`. Leave formatNumber and formatLabel unchanged.",
      verify_cmd: LONG_VERIFY_CMD,
    },
    {
      task_id: 'T-03',
      title: 'Audit the catalog head for percent helpers',
      tier: 'haiku',
      read_only_refs: ['src/monolith-catalog.ts:1-220'],
      edit_targets: [],
      depends_on: [],
      satisfies_outcomes: [],
      produces_proofs: [],
      contract: 'Read-only audit of src/monolith-catalog.ts lines 1-220: count the exported rules and functions and report whether any of them already clamps or formats percentages.',
      verify_cmd: '',
    },
    {
      task_id: 'T-04',
      title: 'Add completionLabel to the service',
      tier: 'sonnet',
      read_only_refs: ['src/math-core.ts:1-60'],
      edit_targets: ['src/service.ts', 'test/service.test.ts'],
      depends_on: ['T-01'],
      satisfies_outcomes: ['OC-2'],
      produces_proofs: ['PR-2'],
      contract: "Export completionLabel(report: Report): string from src/service.ts: `${clampPercent(completion(report) * 100)}%` using clampPercent from ./math-core.ts. Add node:test cases for 3/4 -> '75%', -1/4 -> '0%' and 5/4 -> '100%' to test/service.test.ts.",
      verify_cmd: 'npm test',
    },
  ]
}

// ---------------------------------------------------------------------------------------------
// The scripted transport: deterministic agents that edit real files and report real-shaped usage

const T01_MATH_CORE = `${MATH_CORE}
/** Rounds a percentage and caps it at 100. */
export function clampPercent(value: number): number {
  return Math.min(100, Math.round(value))
}

/** [input, expected] pairs that test/math-core.test.ts runs against clampPercent. */
export const clampCases: ReadonlyArray<readonly [number, number]> = [
  [42.4, 42],
  [42.6, 43],
  [150, 100],
]
`

const T01_TEST = `import { test } from 'node:test'
import assert from 'node:assert/strict'

import { add, clampCases, clampPercent, ratio } from '../src/math-core.ts'

test('add and ratio keep their results', () => {
  assert.equal(add(2, 3), 5)
  assert.equal(ratio(1, 4), 0.25)
  assert.equal(ratio(1, 0), 0)
})

test('clampPercent matches every case in clampCases', () => {
  for (const [input, expected] of clampCases) assert.equal(clampPercent(input), expected, \`clampPercent(\${input})\`)
})
`

const T04_SERVICE_ADDITION = `
/** The report's completion as a clamped '<n>%' label. */
export function completionLabel(report: Report): string {
  return \`\${clampPercent(completion(report) * 100)}%\`
}
`

const T04_TEST_ADDITION = `
test('completionLabel clamps into 0..100 percent', () => {
  assert.equal(completionLabel({ done: 3, total: 4 }), '75%')
  assert.equal(completionLabel({ done: -1, total: 4 }), '0%')
  assert.equal(completionLabel({ done: 5, total: 4 }), '100%')
})
`

type Usage = { counts: LedgerTokenCounts; turns: number; peak: number; promptTokens: number }

function capsOf(tier: string): { softCap: number; hardCap: number } {
  const { policy } = loadPolicy()
  const entry = policy[tier as 'haiku' | 'sonnet' | 'opus_reviewer' | 'opus_orchestrator']
  return { softCap: entry.softCap, hardCap: entry.hardCap }
}

export type TranscriptEntry = { agentRunId: string; role: string; ledgerRole: string; wave: number; taskId?: string; cwd: string; contract?: string; repoLessons?: string }

/** The `<REPO_LESSONS>` block a prompt carries, if any. */
function repoLessonsOf(userMessage: string): string | undefined {
  return /<REPO_LESSONS>\n[\s\S]*?<\/REPO_LESSONS>\n/.exec(userMessage)?.[0]
}

export class SandboxTransport implements AgentTransport {
  readonly transcript: TranscriptEntry[] = []
  /** What each reviewer run concluded, keyed by agent run id. */
  readonly verdicts = new Map<string, ReviewPacket>()

  constructor(private readonly root: string) {}

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    if (request.role === 'opus_orchestrator') throw new CswarmError('E2E_UNEXPECTED_AGENT', 'the board is planned with plan-waves; no orchestrator may run')
    this.transcript.push({
      agentRunId: request.agentRunId,
      role: request.role,
      ledgerRole: request.ledgerRole,
      wave: request.wave,
      ...(request.taskId === undefined ? {} : { taskId: request.taskId }),
      cwd: request.cwd,
      ...(request.task === undefined ? {} : { contract: request.task.contract }),
      ...(repoLessonsOf(request.prompt.userMessage) === undefined ? {} : { repoLessons: repoLessonsOf(request.prompt.userMessage) }),
    })
    const startedAt = new Date().toISOString()
    const usage = this.usageOf(request)
    this.streamUsage(request, usage)
    const packet = request.role === 'opus_reviewer' ? this.review(request) : this.work(request)
    const { softCap, hardCap } = capsOf(request.prompt.tier)
    const modelUsage = {
      [request.prompt.model]: {
        inputTokens: usage.counts.fresh_input_tokens,
        outputTokens: usage.counts.output_tokens,
        cacheReadInputTokens: usage.counts.cache_read_input_tokens,
        cacheCreationInputTokens: usage.counts.cache_creation_input_tokens,
      },
    }
    this.emitUsage(request, usage, usage.turns, usage.peak, { accounting_source: 'RECONCILED_MODEL_USAGE', lifecycle_status: 'DONE', model_usage: modelUsage })
    const ledgerEntry = buildLedgerEntry({
      request,
      counts: usage.counts,
      source: 'RECONCILED_MODEL_USAGE',
      lifecycle: 'DONE',
      turns: usage.turns,
      peak: usage.peak,
      softCap,
      hardCap,
      ...(request.maxTurns === undefined ? {} : { maxTurns: request.maxTurns }),
      startedAt,
      finishedAt: new Date().toISOString(),
    })
    return { outcome: 'COMPLETED', finalText: JSON.stringify(packet), packet, ledgerEntry, ...(request.role === 'sonnet_coder' ? { verifyRuns: [] } : {}) }
  }

  /** Token usage from the real prompt size: the prompt is cached on turn 1 and re-read after. */
  private usageOf(request: AgentTransportRequest): Usage {
    const promptTokens = Math.ceil((request.prompt.systemPrompt.length + request.prompt.userMessage.length) / 4)
    const turns = request.role === 'sonnet_coder' ? 3 : 2
    const fresh = 350
    const output = 450
    return {
      promptTokens,
      turns,
      peak: promptTokens + fresh * turns + output * (turns - 1),
      counts: { fresh_input_tokens: fresh * turns, cache_read_input_tokens: promptTokens * (turns - 1), cache_creation_input_tokens: promptTokens, output_tokens: output * turns },
    }
  }

  private streamUsage(request: AgentTransportRequest, usage: Usage): void {
    for (let turn = 1; turn <= usage.turns; turn++) {
      const step = usage.promptTokens + 350 * turn + 450 * (turn - 1)
      const delta: LedgerTokenCounts = { fresh_input_tokens: 350, cache_read_input_tokens: turn === 1 ? 0 : usage.promptTokens, cache_creation_input_tokens: turn === 1 ? usage.promptTokens : 0, output_tokens: 450 }
      this.emitUsage(request, usage, turn, step, { accounting_source: 'LIVE_STREAM_ESTIMATE', lifecycle_status: 'ACTIVE', delta })
      const file = request.task?.edit_targets[0] ?? request.task?.read_only_refs[0]
      request.onProgress?.({ turn, step_context_tokens: step, peak_step_context_tokens: step, current_action: turn === 1 ? 'reading the injected files' : `editing ${file ?? 'the answer'}`, ...(file === undefined ? {} : { current_file: file }) })
    }
  }

  private emitUsage(request: AgentTransportRequest, usage: Usage, turn: number, step: number, tail: Pick<AgentUsageEvent, 'accounting_source' | 'lifecycle_status'> & Partial<AgentUsageEvent>): void {
    const { softCap, hardCap } = capsOf(request.prompt.tier)
    const event: AgentUsageEvent = {
      type: 'AGENT_USAGE',
      at: new Date().toISOString(),
      mission_id: request.missionId,
      agent_run_id: request.agentRunId,
      role: request.ledgerRole,
      tier: request.prompt.tier,
      primary_model: request.prompt.model,
      wave: request.wave,
      ...(request.taskId === undefined ? {} : { task_id: request.taskId }),
      task_title: request.taskTitle,
      turn: Math.min(turn, usage.turns),
      ...(request.maxTurns === undefined ? {} : { max_turns: request.maxTurns }),
      step_context_tokens: step,
      soft_cap: softCap,
      hard_cap: hardCap,
      ...tail,
    }
    request.onUsage?.(event)
  }

  // Workers ---------------------------------------------------------------------------------

  private work(request: AgentTransportRequest): Record<string, unknown> {
    const task = request.task as TaskPacket
    const at = (path: string): string => join(request.cwd, path)
    const done = (notes: string): Record<string, unknown> => ({
      status: 'DONE',
      files_changed: task.edit_targets,
      verify: task.verify_cmd === '' ? { cmd: '', exit_code: null, passed: true, summary: 'read-only' } : { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'tests pass' },
      notes,
    })
    if (task.task_id === 'T-01') {
      // Pass 1 deliberately misses OC-1's negative inputs; its own table has no negative case, so tests pass.
      writeFileSync(at('src/math-core.ts'), T01_MATH_CORE)
      mkdirSync(at('test'), { recursive: true })
      writeFileSync(at('test/math-core.test.ts'), T01_TEST)
      return done('Added clampPercent and clampCases; test/math-core.test.ts runs every case.')
    }
    if (task.task_id === 'T-02') {
      writeFileSync(at('src/formatter.ts'), `${readFileSync(at('src/formatter.ts'), 'utf8')}\nexport function formatPercent(value: number): string {\n  return \`\${value}%\`\n}\n`)
      return done('Added formatPercent.')
    }
    if (task.task_id === 'T-03') {
      const head = readFileSync(at('src/monolith-catalog.ts'), 'utf8').split('\n').slice(0, 220)
      const fns = head.filter(line => line.startsWith('export function ')).length
      const rules = head.filter(line => line.startsWith('export interface ')).length
      const percent = head.filter(line => /percent|clamp/i.test(line)).length
      return done(`Lines 1-220 of src/monolith-catalog.ts export ${rules} rule interfaces and ${fns} functions; ${percent === 0 ? 'none clamps or formats percentages' : `${percent} lines mention percentages`}.`)
    }
    if (task.task_id === 'T-04') {
      const service = readFileSync(at('src/service.ts'), 'utf8').replace("import { add, ratio } from './math-core.ts'", "import { add, clampPercent, ratio } from './math-core.ts'")
      writeFileSync(at('src/service.ts'), `${service}${T04_SERVICE_ADDITION}`)
      const tests = readFileSync(at('test/service.test.ts'), 'utf8').replace("import { completion, totals } from '../src/service.ts'", "import { completion, completionLabel, totals } from '../src/service.ts'")
      writeFileSync(at('test/service.test.ts'), `${tests}${T04_TEST_ADDITION}`)
      return done('Added completionLabel and its tests.')
    }
    if (task.task_id === 'T-05') {
      const service = readFileSync(at('src/service.ts'), 'utf8')
        .replace('export function completionLabel(report: Report): string {', "export function completionLabel(report: Report, suffix = '%'): string {")
        .replace('return `${clampPercent(completion(report) * 100)}%`', 'return `${clampPercent(completion(report) * 100)}${suffix}`')
      writeFileSync(at('src/service.ts'), service)
      writeFileSync(at('test/service.test.ts'), `${readFileSync(at('test/service.test.ts'), 'utf8')}\ntest('completionLabel takes a custom suffix', () => {\n  assert.equal(completionLabel({ done: 3, total: 4 }, ' pct'), '75 pct')\n})\n`)
      return done('completionLabel takes an optional suffix (default %), with a node:test case.')
    }
    if (task.task_id.startsWith('fix-') && task.edit_targets.length === 1 && task.edit_targets[0] === 'src/math-core.ts') {
      // The reviewer's fix: clamp the lower bound and add the negative case to the table the tests run.
      const before = readFileSync(at('src/math-core.ts'), 'utf8')
      const after = before
        .replace('/** Rounds a percentage and caps it at 100. */', '/** Rounds a percentage and clamps it into 0..100. */')
        .replace('return Math.min(100, Math.round(value))', 'return Math.max(0, Math.min(100, Math.round(value)))')
        .replace('  [150, 100],\n]', '  [150, 100],\n  [-5, 0],\n  [-0.4, 0],\n]')
      if (after === before) return { status: 'BLOCKED', files_changed: [], verify: { cmd: '', exit_code: null, passed: false, summary: '' }, notes: 'nothing to fix' }
      writeFileSync(at('src/math-core.ts'), after)
      return done('Clamped negative inputs to 0 and added [-5, 0] and [-0.4, 0] regression cases to clampCases.')
    }
    throw new CswarmError('E2E_UNEXPECTED_AGENT', `no scripted worker for ${task.task_id}`)
  }

  // Reviewers: real behavioral probes of the staging worktree ---------------------------------

  private review(request: AgentTransportRequest): ReviewPacket {
    const match = /"required_ids":(\[[^\]]*\])/.exec(request.prompt.userMessage)
    const required = match === null ? [] : (JSON.parse(match[1] as string) as string[])
    const src = (file: string): string => join(request.cwd, 'src', file)
    const facts = probe(
      { core: src('math-core.ts'), fmt: src('formatter.ts'), svc: src('service.ts') },
      [
        "out.add = fn(core, 'add')?.(2, 3) ?? null",
        "out.ratio = fn(core, 'ratio')?.(1, 4) ?? null",
        "out.ratioZero = fn(core, 'ratio')?.(1, 0) ?? null",
        "out.clampNeg = fn(core, 'clampPercent')?.(-5) ?? null",
        "out.clampHigh = fn(core, 'clampPercent')?.(150) ?? null",
        "out.clampMid = fn(core, 'clampPercent')?.(42.4) ?? null",
        "out.pct = fn(fmt, 'formatPercent')?.(42) ?? null",
        "out.label = fn(svc, 'completionLabel')?.({ done: 3, total: 4 }) ?? null",
        "out.labelNeg = fn(svc, 'completionLabel')?.({ done: -1, total: 4 }) ?? null",
        "out.labelPct = fn(svc, 'completionLabel')?.({ done: 3, total: 4 }, ' pct') ?? null",
      ].join('\n'),
    )
    const second = request.missionId === SECOND_MISSION_ID
    const verdictOf: Record<string, { pass: boolean; evidence: string }> = second
      ? {
          'OC-1': { pass: facts.labelPct === '75 pct', evidence: `completionLabel(3/4, ' pct')=${JSON.stringify(facts.labelPct)}` },
          'INV-1': { pass: facts.label === '75%' && facts.labelNeg === '0%', evidence: `completionLabel(3/4)=${JSON.stringify(facts.label)}, completionLabel(-1/4)=${JSON.stringify(facts.labelNeg)}` },
        }
      : {
          'OC-1': {
            pass: facts.clampNeg === 0 && facts.clampHigh === 100 && facts.clampMid === 42,
            evidence: `clampPercent(-5)=${String(facts.clampNeg)}, clampPercent(150)=${String(facts.clampHigh)}, clampPercent(42.4)=${String(facts.clampMid)}`,
          },
          'OC-2':
            request.wave === 1
              ? { pass: facts.pct === '42%', evidence: `formatPercent(42)=${JSON.stringify(facts.pct)}` }
              : { pass: facts.label === '75%' && facts.labelNeg === '0%', evidence: `completionLabel(3/4)=${JSON.stringify(facts.label)}, completionLabel(-1/4)=${JSON.stringify(facts.labelNeg)}` },
          'INV-1': { pass: facts.add === 5 && facts.ratio === 0.25 && facts.ratioZero === 0, evidence: `add(2,3)=${String(facts.add)}, ratio(1,4)=${String(facts.ratio)}, ratio(1,0)=${String(facts.ratioZero)}` },
        }
    const entry = (id: string): { id: string; status: 'PASS' | 'FAIL'; evidence: string } => {
      if (id.startsWith('PR-')) return { id, status: 'PASS', evidence: `${id} proof log read (the supervisor enforces its exit code)` }
      const known = verdictOf[id]
      return known === undefined ? { id, status: 'FAIL', evidence: 'no probe for this id' } : { id, status: known.pass ? 'PASS' : 'FAIL', evidence: known.evidence }
    }
    const outcome = required.filter(id => id.startsWith('OC-')).map(entry)
    const invariant = required.filter(id => id.startsWith('INV-')).map(entry)
    const proof = required.filter(id => id.startsWith('PR-')).map(entry)
    const failed = [...outcome, ...invariant].filter(item => item.status === 'FAIL')
    const lineOf = readFileSync(src('math-core.ts'), 'utf8').split('\n').findIndex(line => line.includes('Math.min(100, Math.round(value))')) + 1
    const fixes: ReviewPacket['fixes'] =
      failed.some(item => item.id === 'OC-1') && lineOf > 0
        ? [
            {
              outcome_id: 'OC-1',
              file: 'src/math-core.ts',
              line: lineOf,
              issue: `clampPercent(-5) returns ${String(facts.clampNeg)}: negative inputs are not clamped to 0`,
              required_fix: 'Clamp the lower bound with Math.max(0, ...) and add a negative-input regression case to clampCases so the tests cover it',
            },
          ]
        : []
    const packet: ReviewPacket = {
      verdict: failed.length === 0 ? 'PASS' : 'FAIL',
      spec_verdict: failed.length === 0 ? 'PASS' : 'FAIL',
      standards_verdict: 'PASS',
      standards_findings: [],
      outcome_matrix: outcome,
      invariant_matrix: invariant,
      proof_matrix: proof,
      fixes,
      summary: failed.length === 0 ? `Wave ${request.wave} meets ${required.join(', ')}.` : `Wave ${request.wave} misses ${failed.map(item => item.id).join(', ')}.`,
    }
    this.verdicts.set(request.agentRunId, packet)
    return packet
  }
}

// ---------------------------------------------------------------------------------------------
// The dry run

type Measured = Record<string, unknown> & { verdict?: string; receipt_hash?: string; measured_initial?: number; max_initial_allowed?: number; over_by?: number }

function receiptsIn(root: string): string[] {
  const dir = join(root, '.swarm', 'receipts')
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.json')).sort() : []
}

function measureCli(root: string, name: string, candidate: Candidate): Measured {
  const path = `.swarm/candidates/${name}.json`
  writeFile(root, path, `${JSON.stringify(candidate, null, 2)}\n`)
  const run = runNode(MEASURE_CLI, ['--manifest', path, '--repo', '.', '--offline-fallback'], root)
  expect(run.code === 0, `measure-task ${name} exited ${run.code}: ${run.stdout}${run.stderr}`)
  expectEqual(run.json.measurement_mode, 'pessimistic_fallback', `measure-task ${name} stays offline`)
  return run.json as Measured
}

async function expectRejected(promise: Promise<unknown>, code: string, what: string): Promise<string> {
  try {
    await promise
  } catch (error) {
    const actual = error instanceof CswarmError ? error.code : messageOf(error)
    expectEqual(actual, code, `${what} is rejected`)
    return messageOf(error)
  }
  expect(false, `${what} was admitted; it must be rejected with ${code}`)
  return ''
}

/** v0.1.16: per-attempt rows only; mission-level terminal rows (`record_kind: 'mission'`) are skipped. */
function readAttemptRows(path: string): TelemetryOutcome[] {
  return (readJsonl(path) as { record_kind?: unknown }[]).filter(row => row.record_kind !== 'mission') as unknown as TelemetryOutcome[]
}

function readJsonl(path: string): unknown[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as unknown)
}

/** Removes model credentials and Claude Code session markers from the environment, and pins TZ. */
export function sanitizeDryRunEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (key === 'ANTHROPIC_API_KEY' || key === 'ANTHROPIC_AUTH_TOKEN' || key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_')) delete env[key]
  }
  env.TZ = 'UTC'
}

/** Any fetch in a dry run is a bug: it throws UNEXPECTED_NETWORK_IN_DRY_RUN. Returns the restorer. */
export function installFetchTripwire(): () => void {
  const original = globalThis.fetch
  globalThis.fetch = ((input: unknown) => {
    throw new CswarmError('UNEXPECTED_NETWORK_IN_DRY_RUN', `the --dry-run E2E smoke tried to reach the network (${String(input).slice(0, 80)})`)
  }) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

export async function dryRun(root: string): Promise<void> {
  // Belt and braces: nothing in this process may reach the network or a model.
  sanitizeDryRunEnv()

  const mission = missionOne()
  const cands = candidates()
  let baseCommit = ''
  const admitted = new Map<string, string>()

  await stage(`Sandbox repo at ${root} (branch trunk, offline npm test)`, note => {
    const made = createSandbox(root)
    baseCommit = made.baseCommit
    expectEqual(git(root, 'symbolic-ref', '--short', 'HEAD'), 'trunk', 'the sandbox is on trunk')
    expect(made.monolithLines > 1_500, `monolith has ${made.monolithLines} lines (> 1,500)`)
    expect(made.monolithBytes >= 260_000, `monolith is ${made.monolithBytes} bytes (~260 KB)`)
    const { policy } = loadPolicy()
    // Even an optimistic 4 bytes/token count is over both caps; the offline fallback uses 2 bytes/token.
    expect(made.monolithBytes / 4 > policy.haiku.maxInitial && made.monolithBytes / 4 > policy.sonnet.maxInitial, 'the monolith exceeds both maxInitial caps at 4 bytes/token')
    expect(!existsSync(join(root, 'node_modules')), 'no npm install happened')
    const tested = runShell('npm test', root)
    expect(tested.code === 0, `baseline npm test exited ${tested.code}: ${tested.output.slice(-800)}`)
    note(`baseline ${baseCommit.slice(0, 12)} on trunk; src/monolith-catalog.ts ${made.monolithBytes} bytes / ${made.monolithLines} lines; npm test exit 0 with no node_modules`)
  })

  await stage('Admission control, import detection and line-range splitting (measure-task.mjs --offline-fallback)', note => {
    const { policy } = loadPolicy()
    const before = receiptsIn(root)
    for (const tier of ['sonnet', 'haiku'] as const) {
      const whole: Candidate = {
        task_id: `T-MONO-${tier.toUpperCase()}`,
        title: `Audit the whole catalog on ${tier}`,
        tier,
        read_only_refs: ['src/monolith-catalog.ts'],
        edit_targets: tier === 'sonnet' ? ['src/formatter.ts'] : [],
        depends_on: [],
        satisfies_outcomes: [],
        produces_proofs: [],
        contract: 'Review every rule in src/monolith-catalog.ts at once.',
        verify_cmd: tier === 'sonnet' ? 'npm test' : '',
      }
      const result = measureCli(root, `mono-${tier}`, whole)
      expectEqual(result.verdict, 'MUST_SPLIT', `the whole monolith on ${tier}`)
      expect(typeof result.over_by === 'number' && result.over_by > 0, `${tier} over_by > 0 (got ${String(result.over_by)})`)
      expectEqual(result.max_initial_allowed, policy[tier].maxInitial, `${tier} cap is the policy maxInitial`)
      const breakdown = result.largest_first_breakdown as { spec: string; tokens: number }[]
      expect(breakdown.length > 0 && breakdown.every((piece, i) => i === 0 || (breakdown[i - 1] as { tokens: number }).tokens >= piece.tokens), `${tier} largest_first_breakdown is descending`)
      expectEqual(breakdown[0]?.spec, 'src/monolith-catalog.ts', `${tier} largest piece`)
      expect(!('receipt_hash' in result), `${tier} MUST_SPLIT carries no receipt_hash`)
      note(`${tier}: MUST_SPLIT, measured ${String(result.measured_initial)} > ${policy[tier].maxInitial} (over by ${String(result.over_by)})`)
    }
    expectEqual(receiptsIn(root), before, 'MUST_SPLIT wrote zero receipts')

    const t04 = cands.find(c => c.task_id === 'T-04') as Candidate
    const unlisted = measureCli(root, 'service-unlisted', { ...t04, task_id: 'T-04-PROBE', read_only_refs: [] })
    const imports = JSON.stringify(unlisted.unlisted_imports)
    expect(imports.includes('src/math-core.ts'), `unlisted_imports names src/math-core.ts (got ${imports})`)
    note(`src/service.ts without its import listed: unlisted_imports ${imports}`)

    for (const cand of cands) {
      const result = measureCli(root, cand.task_id, cand)
      expectEqual(result.verdict, 'ADMIT', `${cand.task_id} (${cand.tier})`)
      const hash = result.receipt_hash as string
      expect(typeof hash === 'string' && existsSync(join(root, '.swarm', 'receipts', `${hash}.json`)), `${cand.task_id} has a signed receipt in .swarm/receipts/`)
      admitted.set(cand.task_id, hash)
      note(`${cand.task_id} ${cand.tier}: ADMIT ${String(result.measured_initial)}/${String(result.max_initial_allowed)} receipt ${hash.slice(0, 12)}`)
    }
  })

  const gateResults: string[] = []
  await stage('Wave planning (plan-waves.mjs --max-per-wave 3) and SpawnGate rejection proofs', async note => {
    const tasks = cands.map(cand => ({ ...cand, receipt_hash: admitted.get(cand.task_id) as string }))
    writeFile(root, '.swarm/tasks.json', `${JSON.stringify({ tasks }, null, 2)}\n`)
    writeFile(root, '.swarm/board.json', `${JSON.stringify({ mission, outcome_anchor: mission.outcome_anchor, base_branch: 'trunk', status: 'APPROVED' }, null, 2)}\n`)
    const plan = runNode(PLAN_CLI, ['--tasks', '.swarm/tasks.json', '--board', '.swarm/board.json', '--out', '.swarm/execution-plan.md', '--max-per-wave', '3'], root)
    expect(plan.code === 0, `plan-waves exited ${plan.code}: ${plan.stdout}${plan.stderr}`)
    const waves = (plan.json.waves as { task_ids: string[]; reviewer_id: string }[]).map(wave => wave.task_ids)
    expectEqual(waves, [['T-01', 'T-02', 'T-03'], ['T-04']], 'waves')
    const board = readBoard(root)
    expectEqual([board.base_branch, board.base_commit, board.staging_branch, board.status], ['trunk', baseCommit, `swarm/${MISSION_ID}`, 'APPROVED'], 'board base_branch, base_commit, staging, status')
    const planText = readFileSync(join(root, '.swarm', 'execution-plan.md'), 'utf8')
    for (const id of ['OC-1', 'OC-2', 'INV-1', 'PR-1', 'PR-2']) expect(planText.includes(id), `execution-plan.md covers ${id}`)
    const covered = new Set(tasks.flatMap(task => [...task.satisfies_outcomes, ...task.produces_proofs]))
    for (const id of ['OC-1', 'OC-2', 'PR-1', 'PR-2']) expect(covered.has(id), `a task covers ${id}`)
    note(`wave 1 [T-01, T-02, T-03], wave 2 [T-04]; execution-plan.md covers OC-1, OC-2, INV-1, PR-1, PR-2`)

    const staging = await initStagingWorktree(root, MISSION_ID, board.base_commit)
    expectEqual(staging.head, baseCommit, 'the staging worktree starts at base_commit')

    // Put the board at wave 1 (as runWave would) so the gate reaches its receipt checks, then restore it byte for byte.
    const boardBytes = readFileSync(boardPath(root))
    const packetBytes = readFileSync(taskPacketsPath(root))
    const receiptsBefore = receiptsIn(root)
    const atWave1 = JSON.parse(boardBytes.toString('utf8')) as BoardState
    atWave1.wave_number = 1
    atWave1.status = 'RUNNING'
    ;(atWave1.waves[0] as { phase: string }).phase = 'CODING'
    writeFileSync(boardPath(root), `${JSON.stringify(atWave1, null, 2)}\n`)
    const packets = JSON.parse(packetBytes.toString('utf8')) as { packets: Record<string, unknown>[] }
    const withPackets = (edit: (list: Record<string, unknown>[]) => void): void => {
      const copy = structuredClone(packets)
      edit(copy.packets)
      writeFileSync(taskPacketsPath(root), `${JSON.stringify(copy, null, 2)}\n`)
    }
    try {
      const gate = new SpawnGate({ repoRoot: root })
      withPackets(list => {
        delete (list.find(p => p.task_id === 'T-02') as Record<string, unknown>).receipt_hash
      })
      gateResults.push(`unreceipted T-02 (receipt_hash removed): ${await expectRejected(gate.admit({ taskId: 'T-02', waveNumber: 1 }), 'INVALID_TASK_PACKETS', 'an unreceipted task')}`)
      withPackets(list => {
        ;(list.find(p => p.task_id === 'T-02') as Record<string, unknown>).receipt_hash = sha256Hex('no receipt was ever measured for this')
      })
      gateResults.push(`T-02 naming a receipt that was never written: ${await expectRejected(gate.admit({ taskId: 'T-02', waveNumber: 1 }), 'MISSING_RECEIPT', 'a task with no receipt file')}`)
      withPackets(list => {
        const t01 = list.find(p => p.task_id === 'T-01') as { edit_targets: string[] }
        t01.edit_targets = [...t01.edit_targets, 'src/service.ts']
      })
      gateResults.push(`T-01 with edit_targets grown after measuring: ${await expectRejected(gate.admit({ taskId: 'T-01', waveNumber: 1 }), 'MANIFEST_RECEIPT_MISMATCH', 'a task mutated after measurement')}`)
      expectEqual(gate.activeCount, 0, 'rejected spawns hold no worker slot')
      // Control: the untouched packet passes the same gate, so the rejections above are specific.
      writeFileSync(taskPacketsPath(root), packetBytes)
      const lease = await gate.admit({ taskId: 'T-01', waveNumber: 1 })
      expectEqual([lease.model, lease.effort, lease.stagingHead], ['claude-sonnet-5-5', 'high', baseCommit], 'the untouched T-01 is admitted with its pinned model at base_commit')
      lease.release()
    } finally {
      writeFileSync(boardPath(root), boardBytes)
      writeFileSync(taskPacketsPath(root), packetBytes)
    }
    expectEqual(receiptsIn(root), receiptsBefore, 'the gate wrote no receipts')
    const worktrees = git(root, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
    expectEqual(worktrees, [root, stagingWorktreePath(root)], 'no worker worktree was created by a rejected spawn')
    for (const line of gateResults) note(line)
    note('control: the untouched T-01 packet is admitted (claude-sonnet-5-5 / effort high), then released; board and packets restored byte for byte')
  })

  const events: SwarmEvent[] = []
  const lines: string[] = []
  const transport = new SandboxTransport(root)
  const trunkAfterWave1: { head?: string; dirty?: string; mathCore?: string; stagingHead?: string } = {}
  let originalT04Hash = ''
  await stage('SwarmEngine --from-board: 2 waves, real edits, silent review-fix cycle, real npm test, ff-only merge_cmd', async note => {
    originalT04Hash = admitted.get('T-04') as string
    const engine = new SwarmEngine({
      repoRoot: root,
      transport,
      cacheStaggerMs: 0,
      measure: { offlineFallback: true },
      onEvent: event => {
        const check = validateSwarmEvent(event)
        if (!check.ok) throw new Error(`invalid event: ${check.errors.join('; ')}`)
        events.push(event)
        lines.push(canonicalJson(event))
        if (event.type === 'WAVE_ROLLOVER' && event.to_wave === 2) {
          trunkAfterWave1.head = git(root, 'rev-parse', 'refs/heads/trunk')
          trunkAfterWave1.dirty = git(root, 'status', '--porcelain')
          trunkAfterWave1.mathCore = readFileSync(join(root, 'src', 'math-core.ts'), 'utf8')
          trunkAfterWave1.stagingHead = git(root, 'rev-parse', `refs/heads/swarm/${MISSION_ID}`)
        }
      },
    })
    const result = await engine.runFromBoard()
    expect(result.status === 'DONE', `the run ends DONE (got ${result.status}${result.reason === undefined ? '' : `: ${result.reason}`})`)
    // T-02's >450-char verify_cmd went through postWorkerGate: every `verifying: ...` write was clamped.
    expect(LONG_VERIFY_CMD.length > 450, `T-02's verify_cmd is ${LONG_VERIFY_CMD.length} chars (> 450)`)
    const verifying = events.flatMap(event => (event.type === 'PROGRESS' && event.task?.task_id === 'T-02' && event.task.current_action.startsWith('verifying: ') ? [event.task.current_action] : []))
    expect(verifying.length >= 1, 'T-02 reported a verifying: action')
    expect(verifying.every(action => action.length <= 120 && action.endsWith('…')), `every T-02 verifying action is clamped to 120 chars with an ellipsis (${verifying.map(action => action.length).join(', ')})`)
    const board = readBoard(root)
    const wave1 = board.waves[0] as BoardState['waves'][number]
    const wave2 = board.waves[1] as BoardState['waves'][number]

    // Wave 1 and its silent fix cycle.
    // The three wave-1 workers start concurrently; board-lock backoff may reorder their first transport
    // call, so they compare as a set (sorted). Everything after them is strictly sequential.
    const runs = transport.transcript.map(item => item.agentRunId)
    const runOrder = [...runs.slice(0, 3).sort(), ...runs.slice(3)]
    expectEqual(runOrder, ['w1-T-01', 'w1-T-02', 'w1-T-03', 'reviewer-w1', 'w1-fix-w1-c1-1', 'reviewer-w1-c2', 'w2-T-04', 'reviewer-w2'], 'agent runs in order (concurrent wave-1 workers as a set)')
    const first = transport.verdicts.get('reviewer-w1')
    expect(first?.verdict === 'FAIL' && first.outcome_matrix.some(item => item.id === 'OC-1' && item.status === 'FAIL'), 'reviewer-w1 fails OC-1')
    expect(first?.fixes.length === 1 && first.fixes[0]?.file === 'src/math-core.ts', 'reviewer-w1 asks for one fix in src/math-core.ts')
    const fixRun = transport.transcript.find(item => item.agentRunId === 'w1-fix-w1-c1-1')
    expectEqual([fixRun?.role, fixRun?.ledgerRole, fixRun?.cwd], ['sonnet_coder', 'fix_worker', join(root, '.swarm', 'wt', 'w1-fix-w1-c1-1')], 'the fix worker runs on Sonnet in its own worktree')
    expect(fixRun?.contract?.includes('[OC-1]') === true, 'the fix contract carries the reviewer fix for OC-1')
    const fixTask = board.tasks['fix-w1-c1-1']
    expectEqual([fixTask?.tier, fixTask?.status, fixTask?.wave], ['sonnet', 'DONE', 1], 'the fix task on the board')
    const fixPacket = loadVerifiedPackets(root).packets.find(item => item.task_id === 'fix-w1-c1-1') as TaskPacket
    const fixReceipt = JSON.parse(readFileSync(join(root, '.swarm', 'receipts', `${fixPacket.receipt_hash}.json`), 'utf8')) as BudgetReceipt
    expectEqual([fixReceipt.verdict, fixReceipt.tier, fixPacket.edit_targets], ['ADMIT', 'sonnet', ['src/math-core.ts']], 'the fix task was measured and admitted before it spawned')
    expect(transport.verdicts.get('reviewer-w1-c2')?.verdict === 'PASS', 'the fresh reviewer-w1-c2 passes')
    expectEqual([wave1.phase, wave1.review_cycles, wave1.review_verdict, wave1.verify_passed], ['MERGED', 2, 'PASS', true], 'wave 1 merged after 2 review cycles with proofs passing')
    const verifies = events.filter(e => e.type === 'PROGRESS' && e.wave_number === 1 && e.wave_phase === 'VERIFYING').length
    expect(verifies >= 2, `npm test (PR-1) ran in _staging before each wave-1 review (${verifies} runs)`)
    expect(existsSync(join(root, '.swarm', 'proofs', MISSION_ID, 'wave-1', 'PR-1.log')), 'the wave-1 PR-1 proof log exists')
    const wakesBeforeDone = events.slice(0, -1).filter(event => shouldWakeMainChat(event)).length
    expectEqual(wakesBeforeDone, 0, 'Main Chat wake-ups before the final event (fix cycle included)')

    // The person's trunk did not move while wave 1 merged into swarm/<mission_id>.
    expectEqual(trunkAfterWave1.head, baseCommit, 'trunk after wave 1')
    expectEqual(trunkAfterWave1.dirty, '', 'trunk working tree after wave 1')
    expectEqual(trunkAfterWave1.mathCore, MATH_CORE, 'trunk src/math-core.ts after wave 1')
    expectEqual(trunkAfterWave1.stagingHead, wave1.merged_commit, 'swarm/<mission_id> holds wave 1')

    // Wave 2: T-04's receipt refreshed at the advanced staging head.
    const t04 = loadVerifiedPackets(root).packets.find(item => item.task_id === 'T-04') as TaskPacket
    expect(t04.receipt_hash !== originalT04Hash, 'T-04 has a fresh receipt for wave 2')
    const oldReceipt = JSON.parse(readFileSync(join(root, '.swarm', 'receipts', `${originalT04Hash}.json`), 'utf8')) as BudgetReceipt
    const newReceipt = JSON.parse(readFileSync(join(root, '.swarm', 'receipts', `${t04.receipt_hash}.json`), 'utf8')) as BudgetReceipt
    expectEqual([oldReceipt.git_head, newReceipt.git_head], [baseCommit, wave1.merged_commit], 'T-04 receipt git_head before and after the refresh')
    expect(newReceipt.measured_initial > oldReceipt.measured_initial, `the refreshed T-04 measures the grown math-core (${oldReceipt.measured_initial} -> ${newReceipt.measured_initial})`)
    expect(transport.transcript.find(item => item.agentRunId === 'w2-T-04')?.cwd === join(root, '.swarm', 'wt', 'w2-T-04'), 'T-04 edits inside .swarm/wt/w2-T-04')
    expect(transport.verdicts.get('reviewer-w2')?.verdict === 'PASS', 'the fresh reviewer-w2 passes')
    expectEqual([wave2.phase, wave2.review_cycles, wave2.verify_passed], ['MERGED', 1, true], 'wave 2 merged on its first review')

    // Repo lessons: reviewer-w1's OC-1 miss was recorded at $0 and reached every wave-2 prompt (not wave 1's: one snapshot per wave).
    const lessons = readLessons(root).lessons
    const ocLesson = lessons.find(item => item.category === 'spec_review' && item.trigger_code === 'OC-1')
    expect(ocLesson !== undefined, `reviewer-w1's OC-1 FAIL became a lesson (${lessons.map(item => item.trigger_code).join(', ') || 'none'})`)
    expectEqual([ocLesson.occurrences, ocLesson.file_extensions, statSync(lessonsPath(root)).mode & 0o777], [1, ['.ts'], 0o600], 'the OC-1 lesson: occurrences, extensions, 0600')
    for (const id of ['w1-T-01', 'w1-T-02', 'w1-T-03', 'reviewer-w1', 'w1-fix-w1-c1-1', 'reviewer-w1-c2']) expect(transport.transcript.find(item => item.agentRunId === id)?.repoLessons === undefined, `${id} prompt has no <REPO_LESSONS> (wave 1 snapshot was empty)`)
    const injected = transport.transcript.find(item => item.agentRunId === 'w2-T-04')?.repoLessons ?? ''
    expect(injected.includes(`- [OC-1 x1] ${ocLesson.rule}\n`), `w2-T-04 sees the OC-1 lesson (${JSON.stringify(injected)})`)
    expect(transport.transcript.find(item => item.agentRunId === 'reviewer-w2')?.repoLessons === injected, 'reviewer-w2 sees the same wave-2 block, byte for byte')
    expect(Buffer.byteLength(injected, 'utf8') <= 700, `the block is ${Buffer.byteLength(injected, 'utf8')} <= 700 bytes`)

    // run_verify compaction over T-04's real gate log: a one-line receipt, the raw log kept whole.
    const gateLog = join(root, '.swarm', 'logs', 'w2-T-04-gate-verify.log')
    const rawGate = readFileSync(gateLog, 'utf8')
    const receipt = compactVerifyOutput({ exitCode: 0, durationMs: 0, raw: rawGate, logPath: swarmRelativeLogPath(gateLog) })
    expect(/^EXIT 0 \(0ms\) \| pass \d+, fail 0 \| raw_log: \.swarm\/logs\/w2-T-04-gate-verify\.log$/.test(receipt), `T-04's pass receipt (${receipt})`)
    expect(Buffer.byteLength(receipt, 'utf8') <= 160 && Buffer.byteLength(rawGate, 'utf8') > Buffer.byteLength(receipt, 'utf8') * 4, 'the receipt is <= 160 bytes and far smaller than the raw log')
    const digest = compactVerifyOutput({ exitCode: 1, durationMs: 0, raw: rawGate, logPath: swarmRelativeLogPath(gateLog) })
    expect(digest.startsWith('EXIT 1 (0ms) | raw_log: .swarm/logs/w2-T-04-gate-verify.log\n') && Buffer.byteLength(digest, 'utf8') <= 1_000, 'the failure digest form leads with its exit line and stays <= 1,000 bytes')

    // The ff-only merge_cmd landed everything on trunk and npm test passed there.
    const doneEvents = events.filter(event => event.type === 'DONE')
    expectEqual(doneEvents.length, 1, 'DONE events')
    expectEqual(events[events.length - 1]?.type, 'DONE', 'the last event')
    expectEqual(git(root, 'rev-parse', 'refs/heads/trunk'), git(root, 'rev-parse', `refs/heads/swarm/${MISSION_ID}`), 'trunk fast-forwarded to swarm/<mission_id>')
    expectEqual(git(root, 'status', '--porcelain'), '', 'trunk working tree after the merge')
    expect(readFileSync(join(root, '.swarm', 'logs', 'merge-cmd.log'), 'utf8').length > 0, 'merge_cmd wrote its log')
    const onTrunk = probe(
      { core: join(root, 'src', 'math-core.ts'), svc: join(root, 'src', 'service.ts') },
      "out.clampNeg = fn(core, 'clampPercent')?.(-5) ?? null\nout.labelNeg = fn(svc, 'completionLabel')?.({ done: -1, total: 4 }) ?? null\nout.add = fn(core, 'add')?.(2, 3) ?? null",
    )
    expectEqual(onTrunk, { add: 5, clampNeg: 0, labelNeg: '0%' }, 'behavior on trunk after the merge')
    const tested = runShell('npm test', root)
    expect(tested.code === 0, `npm test on trunk after the merge exited ${tested.code}`)
    note(`8 agent runs: ${runOrder.join(', ')}`)
    note(`reviewer-w1 FAIL on OC-1 (${first?.outcome_matrix.find(item => item.id === 'OC-1')?.evidence ?? ''}) -> silent fix-w1-c1-1 admitted (receipt ${fixPacket.receipt_hash.slice(0, 12)}) -> reviewer-w1-c2 PASS`)
    note(`trunk stayed at ${baseCommit.slice(0, 12)} while wave 1 merged at ${(wave1.merged_commit ?? '').slice(0, 12)}`)
    note(`T-04 receipt refreshed ${originalT04Hash.slice(0, 12)} -> ${t04.receipt_hash.slice(0, 12)} (git_head ${(wave1.merged_commit ?? '').slice(0, 12)}, ${oldReceipt.measured_initial} -> ${newReceipt.measured_initial} tokens)`)
    note(`merge_cmd \`${mission.merge_cmd ?? ''}\` fast-forwarded trunk to ${git(root, 'rev-parse', '--short=12', 'refs/heads/trunk')}; exactly 1 DONE`)
    note(`lesson ${ocLesson.lesson_id} [OC-1 x1] recorded in wave 1, injected into w2-T-04 and reviewer-w2 only (${Buffer.byteLength(injected, 'utf8')} bytes)`)
    note(`T-04 gate log compacted to \`${receipt.replace(/^EXIT 0 \(0ms\) \| /, '').replace(/ \| raw_log: .*$/, '')}\` (${Buffer.byteLength(receipt, 'utf8')}-byte receipt; failure digest <= 1,000 bytes)`)
    note(`T-02 verify_cmd ${LONG_VERIFY_CMD.length} chars: ${verifying.length} verifying action(s) clamped to <= 120 chars; the gate ran it for real (exit 0)`)
  })

  let finalUi = initialUiState(true)
  await stage('NDJSON -> UI state, token ledger, telemetry (turn-1 estimator fields), eval promotion, /swarm-reset', note => {
    // The raw stream in uneven chunks, as $.process.spawn delivers it.
    const text = `${lines.join('\n')}\n`
    const buffer = new NdjsonLineBuffer()
    let ui = initialUiState(true)
    let wakes = 0
    let woke: string[] = []
    let parsed = 0
    for (let i = 0, size = 1; i < text.length; i += size, size = (size * 7 + 13) % 997 + 1) {
      for (const item of buffer.push(text.slice(i, i + size))) {
        expect(item.kind === 'line', `NDJSON item ${item.lineNumber} is a whole line (got ${item.kind})`)
        if (item.kind !== 'line') continue
        const line = parseNdjsonLine(item.line)
        expect(line.ok, `NDJSON line ${item.lineNumber} parses`)
        if (!line.ok) continue
        const event = line.value as SwarmEvent
        parsed++
        if (shouldWakeMainChat(event)) {
          wakes++
          woke = [...woke, event.type]
        }
        ui = reduceUiState(ui, { type: 'SWARM_EVENT', event })
      }
    }
    expectEqual(buffer.flush(), [], 'nothing left in the NDJSON buffer')
    finalUi = ui
    expectEqual(parsed, events.length, 'every event crossed the NDJSON stream')
    expectEqual([wakes, woke], [1, ['DONE']], 'shouldWakeMainChat fired once, for DONE')
    const counts = (type: SwarmEvent['type']) => events.filter(event => event.type === type).length
    expectEqual([ui.phase, ui.overallProgress.percent, ui.waves.map(wave => wave.phase)], ['DONE', 100, ['MERGED', 'MERGED']], 'UI phase, progress and waves')
    const ids = ui.agentLedger.map(entry => entry.agent_run_id).sort()
    expectEqual(ids, ['reviewer-w1', 'reviewer-w1-c2', 'reviewer-w2', 'w1-T-01', 'w1-T-02', 'w1-T-03', 'w1-fix-w1-c1-1', 'w2-T-04'].sort(), 'UI ledger rows')
    const boardLedger = new Map(readBoard(root).agent_ledger.map(entry => [entry.agent_run_id, entry] as const))
    for (const entry of ui.agentLedger) {
      expectEqual(entry.total_tokens, entry.fresh_input_tokens + entry.cache_read_input_tokens + entry.cache_creation_input_tokens + entry.output_tokens, `${entry.agent_run_id} total_tokens`)
      expectEqual([entry.accounting_source, entry.lifecycle_status, entry.total_tokens], [boardLedger.get(entry.agent_run_id)?.accounting_source, boardLedger.get(entry.agent_run_id)?.lifecycle_status, boardLedger.get(entry.agent_run_id)?.total_tokens], `${entry.agent_run_id} UI row matches the board`)
    }
    const haiku = ui.agentLedger.filter((entry: AgentTokenLedgerEntry) => entry.tier === 'haiku')
    expect(haiku.length === 1 && haiku.every(entry => entry.peak_step_context_tokens < 80_000 && entry.cap_status === 'OK'), 'Haiku stays under 80k (no soft or 95k hard breach)')
    expectEqual(ui.agentLedger.filter(entry => entry.role === 'fix_worker').length, 1, 'fix_worker rows')
    const summary = computeRunTokenSummary(ui.agentLedger, ui.deterministicSteps)
    const report = formatTokenLedgerReport(ui)
    // v0.1.16: the report names reviewers `rev-wN` (displayAgentId), as the pane does.
    expect(report.trim() !== '' && ids.every(id => report.includes(displayAgentId(id, ui.agentLedger))) && report.includes('| rev-w1 '), 'formatTokenLedgerReport lists every agent run (reviewers as rev-wN)')
    note(`${events.length} events (${counts('PROGRESS')} PROGRESS, ${counts('AGENT_USAGE')} AGENT_USAGE, ${counts('WAVE_ROLLOVER')} WAVE_ROLLOVER, ${counts('DONE')} DONE) streamed in uneven chunks; wake-ups: 1 (DONE)`)
    expectEqual([summary.agents, summary.capBreaches], [8, 0], 'run summary agents and cap breaches')
    note(`UI: ${ui.overallProgress.completedTasks}/${ui.overallProgress.totalTasks} tasks (100%), 8 ledger rows, ${summary.grandTotal} tokens (cache hit ${(summary.cacheHitRatio * 100).toFixed(1)}%), 0 cap breaches; Haiku peak ${haiku[0]?.peak_step_context_tokens ?? 0} < 80,000`)

    // Telemetry: outside skills/, one finalized row per worker attempt.
    const outcomes = join(root, '.swarm', 'telemetry', 'outcomes.jsonl')
    expect(existsSync(outcomes) && !outcomes.startsWith(join(PLUGIN_ROOT, 'skills')), 'outcomes.jsonl lives in the sandbox, not in skills/')
    const rows = new Map<string, TelemetryOutcome>()
    for (const row of readAttemptRows(outcomes)) rows.set(row.record_id, row)
    const byTask = new Map([...rows.values()].map(row => [row.task_id, row] as const))
    expectEqual([...byTask.keys()].sort(), ['T-01', 'T-02', 'T-03', 'T-04', 'fix-w1-c1-1'], 'telemetry rows')
    for (const id of ['T-01', 'T-02', 'T-03', 'fix-w1-c1-1']) expectEqual(byTask.get(id)?.review.fix_cycles, 1, `${id} fix_cycles`)
    expectEqual([byTask.get('fix-w1-c1-1')?.role, byTask.get('T-04')?.review.fix_cycles, byTask.get('T-04')?.review.opus_verdict], ['fix_worker', 0, 'PASS'], 'fix row role and wave-2 review')
    for (const row of rows.values()) expect(row.review.opus_verdict !== 'SKIPPED', `${row.task_id} row is finalized with a review verdict`)
    // v0.1.11 production-calibration fields, at 0 tokens.
    for (const row of rows.values()) {
      const sonnet = row.tier === 'sonnet'
      expectEqual([row.estimate_mode, row.admitted_initial_tokens, row.need_context_category], ['pessimistic_fallback', row.prediction.measured_initial, null], `${row.task_id} estimate_mode / admitted_initial_tokens / need_context_category`)
      expect(typeof row.turn1_actual_tokens === 'number' && row.turn1_actual_tokens > 0, `${row.task_id} turn1_actual_tokens > 0 (got ${String(row.turn1_actual_tokens)})`)
      expect(typeof row.admitted_slice_bytes === 'number' && row.admitted_slice_bytes > 0, `${row.task_id} admitted_slice_bytes > 0 (got ${String(row.admitted_slice_bytes)})`)
      expectEqual(row.file_extensions, sonnet ? ['.ts'] : [], `${row.task_id} file_extensions`)
      expect(sonnet ? typeof row.verify_duration_ms === 'number' && row.verify_duration_ms >= 0 : row.verify_duration_ms === null, `${row.task_id} verify_duration_ms (got ${String(row.verify_duration_ms)})`)
    }
    const analyzed = runNode(ANALYZE_CLI, ['--repo', root, '--strict'], root)
    expect(analyzed.code === 0, `analyze-telemetry --strict exited ${analyzed.code}: ${analyzed.stdout.slice(0, 400)}${analyzed.stderr}`)
    expectEqual(analyzed.json.malformed_lines, 0, 'analyze-telemetry malformed_lines')
    const estimator = analyzed.json.estimator as { ratio_samples: number; legacy_rows: number; groups: { estimate_mode: string; p50_inflation_ratio: number }[] }
    expectEqual([estimator.ratio_samples, estimator.legacy_rows], [rows.size, 0], 'analyze-telemetry estimator ratio_samples / legacy_rows')
    const ratios = estimator.groups.map(group => `${group.estimate_mode} p50 ${group.p50_inflation_ratio}`)
    note(`telemetry: ${rows.size} rows (wave-1 fix_cycles 1) with turn-1 estimator fields; analyze-telemetry --strict exit 0, ratio_samples ${estimator.ratio_samples} (${ratios.join('; ')})`)

    // Promotion: candidates are scrubbed of the sandbox path and valid as eval suites.
    const promoted = runNode(PROMOTE_CLI, ['--repo', root], root)
    expect(promoted.code === 0, `promote-failure-to-eval exited ${promoted.code}: ${promoted.stdout.slice(0, 400)}${promoted.stderr}`)
    for (const raw of [root, '/tmp/']) expect(!promoted.stdout.includes(raw), `promoted output never shows ${raw}`)
    const suites = (promoted.json.suites ?? {}) as Record<string, EvalSuite>
    for (const [name, suite] of Object.entries(suites)) {
      const check = validateEvalSuite(suite)
      expect(check.ok, `promoted ${name} suite validates: ${check.ok ? '' : check.errors.join('; ')}`)
      for (const item of suite.evals) expect(item.assertions.every(text => typeof text === 'string'), `${name}/${item.name} assertions are text`)
    }
    const promotedCount = Number(promoted.json.promoted ?? 0)
    expect(promotedCount >= 1, 'the wave-1 review FAIL promotes at least one candidate')
    // Any machine path left in a candidate must be a placeholder; a raw absolute path is a leak.
    const rawPaths = promoted.stdout.match(/(?:^|[\s"'(=])\/(?:tmp|home|Users|private|var)\/[^\s"']*/g) ?? []
    expectEqual(rawPaths, [], 'raw absolute paths in promoted candidates')
    const placeholders = (promoted.stdout.match(/<REPO_ROOT>|<TMP_PATH>/g) ?? []).length
    note(`promote-failure-to-eval: scanned ${String(promoted.json.scanned)}, promoted ${promotedCount} (${Object.keys(suites).join(', ') || 'none'}); 0 raw absolute paths, ${placeholders} <REPO_ROOT>/<TMP_PATH> placeholders; every suite validates`)

    // v0.1.13 proof ledger: every automated PR-* freshly VERIFIED against the final staging tree, 0600.
    const ledger = readProofLedgerFile(root, MISSION_ID, readBoard(root).outcome_anchor.anchor_hash)
    expect(ledger !== null, 'the proof ledger was written and validates')
    const anchorProofs = readBoard(root).outcome_anchor.proof_contract.filter(proof => proof.type !== 'manual_check')
    expectEqual([ledger.mission_id, ledger.anchor_hash, statSync(proofLedgerPath(root)).mode & 0o777], [MISSION_ID, readBoard(root).outcome_anchor.anchor_hash, 0o600], 'proof ledger mission, anchor hash and mode')
    for (const proof of anchorProofs) {
      const row = ledger.entries.find(item => item.proof_id === proof.id)
      expectEqual([row?.status, row?.command_sha256, row?.exit_code], ['VERIFIED', commandSha256(proof.cmd), 0], `${proof.id} ledger row (command from the anchor, VERIFIED at DONE)`)
    }
    expectEqual(ledger.entries.filter(item => item.status !== 'VERIFIED').length, 0, 'STALE or FAILED ledger rows at DONE')
    const doneEvent = events.find(event => event.type === 'DONE')
    const proofSummary = summarizeProofLedger(ledger, anchorProofs)
    expectEqual(doneEvent?.type === 'DONE' ? doneEvent.proof_summary : undefined, proofSummary, 'the DONE event carries the ledger summary')
    const proofsLine = formatProofsLine(proofSummary, WAKE_PROSE_COLUMNS)
    for (const part of proofsLine.split('\n')) expect(part.length <= WAKE_PROSE_COLUMNS, `the Proofs wake-up line is ${part.length} <= ${WAKE_PROSE_COLUMNS} columns`)
    const ms = ledger.mutation_summary
    note(`proof ledger: ${proofsLine}; ${ms.tasks_checked} task(s) mutation-checked, ${ms.mutants_killed}/${ms.mutants_tested} mutants killed, ${ledger.cached_reuse_count} cached reuse(s); waivers ${ledger.waivers.map(item => `${item.scope_id}:${item.gate}:${item.reason}`).join(', ') || 'none'}`)

    // report.html: self-contained, escaped, 0600, < 45 KB.
    const html = readFileSync(reportPath(root), 'utf8')
    expectEqual(statSync(reportPath(root)).mode & 0o777, 0o600, 'report.html mode')
    expect(Buffer.byteLength(html, 'utf8') < REPORT_MAX_BYTES, `report.html is ${Buffer.byteLength(html, 'utf8')} < 45 KB`)
    expect(!/https?:\/\/|<script\b|<link\b|\bsrc=/i.test(html), 'report.html loads nothing external')
    for (const section of ['Mission &amp; Outcome Anchor', 'Waves &amp; Tasks', 'Dual-Axis Review &amp; Dispositions', 'Proof Ledger', 'Whole-Run Token &amp; Cache Ledger', 'Warm %', 'Net %', 'unlocks']) expect(html.includes(section), `report.html has ${section}`)

    // supervisor-cli doctor --repo: $0, offline, one line for the Mod.
    const doctor = runNode(SUPERVISOR_CLI, ['doctor', '--repo', root, '--json'], root)
    const doctorChecks = (doctor.json.checks ?? []) as { id: string; status: string }[]
    expect(doctor.code === 0 && doctor.json.ok === true, `doctor exited ${doctor.code}: ${doctor.stdout.slice(0, 400)}`)
    expect(Number(doctor.json.elapsed_ms) < 500, `doctor ran its checks in ${String(doctor.json.elapsed_ms)} < 500 ms`)
    expectEqual(doctorChecks.map(check => check.id), ['dist', 'node', 'git', 'version', 'measurement', 'policy', 'repo', 'board_lock', 'board', 'lessons', 'toolchains', 'devops_tools'], 'doctor check ids')
    expectEqual(doctorChecks.filter(check => ['dist', 'node', 'version', 'policy', 'repo', 'board_lock', 'lessons'].includes(check.id)).map(check => check.status), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS'], 'doctor install and repo checks')
    expect(typeof doctor.json.line === 'string' && !String(doctor.json.line).includes('\n'), 'doctor --json carries the Mod one-liner')
    note(`doctor --repo: ${doctorChecks.length} checks, ${doctorChecks.filter(check => check.status === 'PASS').length} PASS (dist, node, version, policy, repo, lock, lessons PASS), < 500 ms, 0 network`)

    // /swarm-reset (the supervisor's `reset`) archives the finished board; mission 2 then validates on the same repo.
    const outcomesBefore = sha256Hex(readFileSync(outcomes, 'utf8'))
    const reset = runNode(SUPERVISOR_CLI, ['reset', '--repo', root, '--json'], root)
    expect(reset.code === 0 && reset.json.ok === true && reset.json.archived === true, `reset exited ${reset.code}: ${reset.stdout}`)
    const archived = String(reset.json.archive_dir ?? '')
    // v0.1.17 audit: the whole run (board, proof ledger, logs/, results/) moves to .swarm/history/<ts>-<mission>-<run_id>.
    expect(new RegExp(`^\\.swarm/history/\\d{8}T\\d{6}Z-${MISSION_ID}-r\\d{8}T\\d{6}Z-[0-9a-f]{6}$`).test(archived), `mission 1 archived by reset (got ${archived || 'nothing'})`)
    expect(existsSync(join(root, archived, 'logs')) && !existsSync(join(root, '.swarm', 'logs')), 'mission 1 logs/ moved into its history dir (never overwritten by mission 2)')
    // Mission 1 was merged into trunk: swarm/<id> has 0 commits over its base branch, so reset deletes it.
    expect(reset.json.staging_branch_deleted === true && reset.json.staging_branch_ahead === 0 && git(root, 'branch', '--list', `swarm/${MISSION_ID}`) === '', `swarm/${MISSION_ID} (merged, 0 ahead) deleted by reset (ahead ${String(reset.json.staging_branch_ahead)})`)
    const archivedBoard = JSON.parse(readFileSync(join(root, archived, 'board.json'), 'utf8')) as BoardState
    expectEqual([archivedBoard.mission.mission_id, archivedBoard.status], [MISSION_ID, 'DONE'], 'the archived board')
    expect(!existsSync(boardPath(root)) && !existsSync(stagingWorktreePath(root)), 'the live board and _staging are gone')
    for (const file of ['proof-ledger.json', 'report.html']) {
      expect(existsSync(join(root, archived, file)) && !existsSync(join(root, '.swarm', file)), `${file} moved into the archive`)
    }
    expectEqual(sha256Hex(readFileSync(outcomes, 'utf8')), outcomesBefore, 'outcomes.jsonl after reset')
    writeFile(root, '.swarm/inbox/mission-2.json', `${JSON.stringify(missionTwo(), null, 2)}\n`)
    const validated = runNode(SUPERVISOR_CLI, ['validate-mission', '--repo', root, '--mission', '.swarm/inbox/mission-2.json'], root)
    expect(validated.code === 0 && validated.json.ok === true, `validate-mission for mission 2 exited ${validated.code}: ${validated.stdout}`)
    expect(!validated.stdout.includes('BOARD_EXISTS'), 'no BOARD_EXISTS')
    note(`/swarm-reset archived ${MISSION_ID} (board, proof ledger, logs/) as .swarm/history/<ts>-${MISSION_ID}-<run_id>; swarm/${MISSION_ID} deleted (merged, 0 commits ahead); validate-mission (mission ${SECOND_MISSION_ID}) ok; telemetry intact`)
  })

  await stage(`Mission 2 (${SECOND_MISSION_ID}) on the same repo after /swarm-reset: measure, plan-waves, SwarmEngine, telemetry appended`, async note => {
    const outcomes = join(root, '.swarm', 'telemetry', 'outcomes.jsonl')
    const rowsBefore = new Set((readAttemptRows(outcomes)).map(row => row.record_id))
    const trunkHead = git(root, 'rev-parse', 'refs/heads/trunk')
    const cand = missionTwoCandidate()
    const measured = measureCli(root, cand.task_id, cand)
    expectEqual(measured.verdict, 'ADMIT', `${cand.task_id} (mission 2)`)
    const mission2 = missionTwo()
    writeFile(root, '.swarm/tasks.json', `${JSON.stringify({ tasks: [{ ...cand, receipt_hash: measured.receipt_hash as string }] }, null, 2)}\n`)
    writeFile(root, '.swarm/board.json', `${JSON.stringify({ mission: mission2, outcome_anchor: mission2.outcome_anchor, base_branch: 'trunk', status: 'APPROVED' }, null, 2)}\n`)
    const plan = runNode(PLAN_CLI, ['--tasks', '.swarm/tasks.json', '--board', '.swarm/board.json', '--out', '.swarm/execution-plan.md', '--max-per-wave', '3'], root)
    expect(plan.code === 0, `plan-waves (mission 2) exited ${plan.code}: ${plan.stdout}${plan.stderr}`)
    expectEqual((plan.json.waves as { task_ids: string[] }[]).map(wave => wave.task_ids), [['T-05']], 'mission 2 waves')
    const board = readBoard(root)
    expectEqual([board.mission.mission_id, board.base_commit, board.staging_branch], [SECOND_MISSION_ID, trunkHead, `swarm/${SECOND_MISSION_ID}`], 'mission 2 board starts at the merged trunk')
    await initStagingWorktree(root, SECOND_MISSION_ID, board.base_commit)
    const transport2 = new SandboxTransport(root)
    const engine = new SwarmEngine({
      repoRoot: root,
      transport: transport2,
      cacheStaggerMs: 0,
      measure: { offlineFallback: true },
      onEvent: event => {
        const check = validateSwarmEvent(event)
        if (!check.ok) throw new Error(`invalid event: ${check.errors.join('; ')}`)
      },
    })
    const result = await engine.runFromBoard()
    expect(result.status === 'DONE', `mission 2 ends DONE (got ${result.status}${result.reason === undefined ? '' : `: ${result.reason}`})`)
    expectEqual(transport2.transcript.map(item => item.agentRunId), ['w1-T-05', 'reviewer-w1'], 'mission 2 agent runs')
    expect(transport2.verdicts.get('reviewer-w1')?.verdict === 'PASS', 'the mission 2 reviewer passes OC-1 and INV-1')
    const staged = git(root, 'show', `refs/heads/swarm/${SECOND_MISSION_ID}:src/service.ts`)
    expect(staged.includes("suffix = '%'"), 'swarm/service-labels holds the suffix change')
    const rows = new Map((readAttemptRows(outcomes)).map(row => [row.record_id, row] as const))
    const added = [...rows.keys()].filter(id => !rowsBefore.has(id))
    expectEqual(added, [`${SECOND_MISSION_ID}:w1:T-05:a0`], 'telemetry rows mission 2 appended')
    const t05 = rows.get(`${SECOND_MISSION_ID}:w1:T-05:a0`) as TelemetryOutcome
    expectEqual([t05.review.opus_verdict, t05.estimate_mode, t05.file_extensions], ['PASS', 'pessimistic_fallback', ['.ts']], 'mission 2 row')
    const reset = runNode(SUPERVISOR_CLI, ['reset', '--repo', root, '--json'], root)
    expect(reset.code === 0 && String(reset.json.archive_dir ?? '').startsWith('.swarm/history/') && String(reset.json.archive_dir ?? '').includes(`-${SECOND_MISSION_ID}-r`), `second reset exited ${reset.code}: ${reset.stdout}`)
    expect(!existsSync(boardPath(root)), 'no live board after the second reset')
    note(`mission 2: T-05 ADMIT ${String(measured.measured_initial)}/${String(measured.max_initial_allowed)}, 1 wave, reviewer PASS, DONE on swarm/${SECOND_MISSION_ID}; telemetry ${rowsBefore.size} -> ${rows.size} rows; reset archived it`)
  })

  await directPlannerStage(root)
  await harvestStage(root)
  await geometryStage(finalUi, events)
  await monolithAuditStage()
}

/**
 * v0.1.17 real monolith audit: an ~80k-token PHP service + ~70k-token Feature *Test.php admitted by
 * disjoint edit_slices, SLICE_WINDOW_TOO_WIDE on 1-1310, MONOLITH_SLICE_GUARD, LINT_EDIT_OUTSIDE_SLICE,
 * and a re-run after a 0-commit PLAN_NOT_WRITTEN (no STAGING_BRANCH_EXISTS, history, per-run tokens).
 */
export async function monolithAuditStage(): Promise<void> {
  await stage('v0.1.17 audit: monolith edit_slices, SLICE_WINDOW_TOO_WIDE, guard + lint, 0-commit re-run, history, per-run tokens', async note => {
    const facts = await runMonolithAuditScenario(makeTempDir('cswarm-e2e-monolith-'))
    for (const [label, actual, expected] of monolithAuditExpectations(facts)) expectEqual(actual, expected, label)
    note(`service ${facts.service.lines} lines ~${facts.service.tokens} tok (${facts.service.symbols} symbols); feature test ${facts.feature.lines} lines ~${facts.feature.tokens} tok (${facts.feature.fixtures} [FIXTURE/SETUP], ${facts.feature.tests} tests)`)
    note(`file index: ${facts.index.listed}/${facts.index.total} symbols listed, ${facts.index.bytes} bytes; disjoint slices ADMIT ${facts.admit.measured_initial}/${facts.admit.max_initial_allowed} in ${facts.admit.windows} windows (widest ${facts.admit.widest_lines} lines)`)
    note(`1-1310: ${facts.too_wide.code}; whole read: ${facts.guard.whole_read}; out-of-slice hunk: ${facts.lint.outside.join(',')}`)
    note(`re-run: run 1 ${facts.rerun.run1.status} ${String(facts.rerun.run1.failure_code)} (0 commits), run 2 ${facts.rerun.run2.status}; ${facts.rerun.staging_branch_exists} STAGING_BRANCH_EXISTS; ${facts.rerun.history_dirs} history dir with logs/; orch_tokens per run ${facts.rerun.orch_tokens.join(', ')} (never cumulative)`)
  })
}


// ---------------------------------------------------------------------------------------------
// Mission 3 (v0.1.14): the $0 direct planner, the real worker tools (clock footer, diff_worktree)
// through SdkAgentTransport with a scripted SDK, a property-check receipt and a real mutant kill.

/** The fixed withdraw: refuses a non-positive or overdrawn amount, else returns the new balance. */
export const BANK_FIXED = 'export function withdraw(balance, amount) {\n  if (amount < 1 || amount > balance) return { refused: true }\n  return balance - amount\n}\n'
const BANK_BASE = 'export function withdraw(balance, amount) {\n  if (amount > balance) return { refused: true }\n  return balance - amount\n}\n'
/** A BFS model of withdraw: every transition is a real call of the export in src/bank.mjs. */
export const BANK_MODEL = [
  'let bank',
  'export default {',
  "  name: 'bank-withdraw',",
  "  targetExports: [{ modulePath: 'src/bank.mjs', symbols: ['withdraw'] }],",
  "  bind(e) { bank = e['src/bank.mjs'] },",
  '  initialStates: [6],',
  '  actions: {',
  '    withdraw: {',
  "      inputs: { kind: 'integer', values: [2, 3], min: 1, max: 6 },",
  '      precondition: (b, a) => Number.isInteger(a) && a >= 1 && a <= b,',
  '      step: (b, a) => bank.withdraw(b, a),',
  '      postcondition: (before, a, after) => after === before - a,',
  '    },',
  '  },',
  '  invariants: { nonNegative: b => b >= 0 },',
  '}',
  '',
].join('\n')
const PROPERTY_CMD = `node ${PROPERTY_CLI} --model proofs/bank.model.mjs --repo .`
const CLOCK_FOOTER = /\n\[clock: \d+s\/\d+s \| turn \d+\/\d+\]$/

export function missionThree(): MissionPacket {
  const anchor = anchorOf({
    final_outcome_summary: 'withdraw refuses every non-positive or overdrawn amount and never goes negative',
    must_be_true: [{ id: 'OC-1', assertion: 'withdraw(balance, amount) in src/bank.mjs refuses amount < 1 or amount > balance and otherwise returns balance - amount' }],
    must_not_break: [{ id: 'INV-1', invariant: 'A valid withdrawal returns the same balance as before' }],
    proof_contract: [{ id: 'PR-1', type: 'automated_test', cmd: PROPERTY_CMD, expected: 'the bank-withdraw model is proved exhaustively against the real export' }],
  })
  return {
    mission_id: THIRD_MISSION_ID,
    goal: 'Make withdraw refuse non-positive amounts',
    scope: ['src/bank.mjs'],
    non_goals: ['Deposits'],
    constraints: ['No new dependencies'],
    acceptance: ['The bank-withdraw property model passes exhaustively'],
    open_questions: [],
    outcome_anchor: anchor,
  }
}

type ToolCall = { name: string; text: string }

/**
 * Mission 3's transport: no orchestrator may run (the direct planner plans at $0), the worker is the
 * real SdkAgentTransport whose scripted SDK calls the real cswarm tools, and the reviewer probes
 * withdraw in the staging worktree.
 */
export class DirectPlannerTransport implements AgentTransport {
  orchestratorCalls = 0
  readonly roles: string[] = []
  readonly toolCalls: ToolCall[] = []
  readonly verdicts = new Map<string, ReviewPacket>()

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    this.roles.push(request.agentRunId)
    if (request.role === 'opus_orchestrator') {
      this.orchestratorCalls += 1
      throw new CswarmError('E2E_UNEXPECTED_AGENT', 'the direct planner must not spawn opus_orchestrator')
    }
    if (request.role === 'opus_reviewer') return this.review(request)
    return new SdkAgentTransport({ sdkQueryFn: this.scriptedSdk(request), mcpServerFactory: (_name, list) => ((this.tools = list as typeof this.tools), { type: 'sdk', name: 'cswarm-tools', instance: {} }) as never }).runAgent(request)
  }

  private tools: { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[] }> }[] = []

  private scriptedSdk(request: AgentTransportRequest): SdkQueryFn {
    const task = request.task as TaskPacket
    const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const tool = this.tools.find(item => item.name === name)
      if (tool === undefined) throw new CswarmError('E2E_UNEXPECTED_AGENT', `the worker has no ${name} tool`)
      const text = (await tool.handler(args, {})).content.map(part => part.text).join('')
      this.toolCalls.push({ name, text })
      return text
    }
    const final = JSON.stringify({ status: 'DONE', files_changed: task.edit_targets, verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'property receipt ok' }, notes: 'withdraw refuses amount < 1' })
    return ((args: { prompt: AsyncIterable<unknown> }) =>
      (async function* () {
        await args.prompt[Symbol.asyncIterator]().next()
        await call('read_slice', { path: 'src/bank.mjs' })
        await call('write_target', { path: 'src/bank.mjs', content: BANK_FIXED })
        await call('diff_worktree', {})
        await call('run_verify', {})
        yield { type: 'result', subtype: 'success', is_error: false, result: final, num_turns: 4, modelUsage: {} }
      })()) as unknown as SdkQueryFn
  }

  private review(request: AgentTransportRequest): AgentTransportResult {
    const match = /"required_ids":(\[[^\]]*\])/.exec(request.prompt.userMessage)
    const required = match === null ? [] : (JSON.parse(match[1] as string) as string[])
    const facts = probe({ bank: join(request.cwd, 'src', 'bank.mjs') }, ["out.zero = JSON.stringify(fn(bank, 'withdraw')?.(6, 0))", "out.over = JSON.stringify(fn(bank, 'withdraw')?.(6, 7))", "out.ok = fn(bank, 'withdraw')?.(6, 2) ?? null"].join('\n'))
    const pass = facts.zero === '{"refused":true}' && facts.over === '{"refused":true}' && facts.ok === 4
    const evidence = `withdraw(6,0)=${String(facts.zero)}, withdraw(6,7)=${String(facts.over)}, withdraw(6,2)=${String(facts.ok)}`
    const entry = (id: string) => ({ id, status: pass ? ('PASS' as const) : ('FAIL' as const), evidence: id.startsWith('PR-') ? `${id} receipt read (the supervisor enforces its exit code)` : evidence })
    const packet: ReviewPacket = {
      verdict: pass ? 'PASS' : 'FAIL',
      spec_verdict: pass ? 'PASS' : 'FAIL',
      standards_verdict: 'PASS',
      standards_findings: [],
      outcome_matrix: required.filter(id => id.startsWith('OC-')).map(entry),
      invariant_matrix: required.filter(id => id.startsWith('INV-')).map(entry),
      proof_matrix: required.filter(id => id.startsWith('PR-')).map(entry),
      fixes: [],
      summary: pass ? `Wave ${request.wave} meets ${required.join(', ')}.` : `Wave ${request.wave} misses OC-1.`,
    }
    this.verdicts.set(request.agentRunId, packet)
    const usage = { fresh_input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
    const { softCap, hardCap } = capsOf(request.prompt.tier)
    const at = new Date().toISOString()
    const ledgerEntry = buildLedgerEntry({ request, counts: usage, source: 'RECONCILED_MODEL_USAGE', lifecycle: 'DONE', turns: 1, peak: 0, softCap, hardCap, startedAt: at, finishedAt: at })
    return { outcome: 'COMPLETED', finalText: JSON.stringify(packet), packet, ledgerEntry }
  }
}

export async function directPlannerStage(root: string): Promise<void> {
  await stage(`Mission 3 (${THIRD_MISSION_ID}): $0 direct planner, real worker tools, property receipt and a mutant kill`, async note => {
    writeFile(root, 'src/bank.mjs', BANK_BASE)
    writeFile(root, 'proofs/bank.model.mjs', BANK_MODEL)
    git(root, 'add', 'src/bank.mjs', 'proofs/bank.model.mjs')
    git(root, 'commit', '-q', '-m', 'Add the bank module and its property model')
    // On the base, the model already catches the bug: a refused amount of 0 silently withdrew nothing.
    const red = runShell(PROPERTY_CMD, root)
    expect(red.code === 1 && red.output.includes('SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION'), `the base fails the model with a refusal violation (exit ${red.code})`)
    const transport = new DirectPlannerTransport()
    const events: SwarmEvent[] = []
    const engine = new SwarmEngine({
      repoRoot: root,
      transport,
      cacheStaggerMs: 0,
      measure: { offlineFallback: true },
      onEvent: event => {
        const check = validateSwarmEvent(event)
        if (!check.ok) throw new Error(`invalid event: ${check.errors.join('; ')}`)
        events.push(event)
      },
    })
    const result = await engine.runMission(missionThree())
    expect(result.status === 'DONE', `mission 3 ends DONE (got ${result.status}${result.reason === undefined ? '' : `: ${result.reason}`})`)
    expectEqual(transport.orchestratorCalls, 0, 'opus_orchestrator calls (direct planner)')
    expectEqual(transport.roles, ['w1-T-01', 'reviewer-w1'], 'mission 3 agent runs')
    const board = readBoard(root)
    expectEqual(board.total_waves, 1, 'mission 3 waves')
    expect(board.decisions.some(item => item.decision.startsWith(DIRECT_PLANNER_DECISION)), 'the board records the direct-planner decision')
    expect(!board.agent_ledger.some(entry => entry.role === 'orchestrator'), 'no orchestrator row in the agent ledger')

    // The real tools: every executed result ends with the clock footer; diff_worktree shows the edit.
    expectEqual(transport.toolCalls.map(item => item.name), ['read_slice', 'write_target', 'diff_worktree', 'run_verify'], 'worker tool calls')
    for (const item of transport.toolCalls) expect(CLOCK_FOOTER.test(item.text), `${item.name} result ends with [clock: ...]`)
    const diff = transport.toolCalls.find(item => item.name === 'diff_worktree')?.text ?? ''
    expect(diff.includes(' M src/bank.mjs') && diff.includes('+  if (amount < 1 || amount > balance)'), 'diff_worktree shows the uncommitted withdraw edit')
    const verify = transport.toolCalls.find(item => item.name === 'run_verify')?.text ?? ''
    expect(/exit 0|passed|ok/i.test(verify), 'run_verify passes')

    // The ledger: PR-1 exhaustive from its receipt, a real kill by the property-vs-mutant check.
    const ledger = readProofLedgerFile(root, THIRD_MISSION_ID, board.outcome_anchor.anchor_hash)
    expect(ledger !== null, 'mission 3 proof ledger validates')
    const row = ledger.entries.find(item => item.proof_id === 'PR-1')
    expectEqual([row?.status, row?.assurance_level, row?.target_files], ['VERIFIED', 'exhaustive', ['src/bank.mjs']], 'PR-1 ledger row')
    const log = readFileSync(join(root, row?.log_path ?? ''), 'utf8')
    const receipt = parsePropertyReceipts(log)[0]
    expect(receipt !== undefined && receipt.ok && receipt.assurance_level === 'exhaustive' && receipt.truncated === false, 'PR-1 log holds an exhaustive [CSWARM_PROPERTY_RECEIPT]')
    const calls = Object.values(receipt.target_calls).reduce((a, b) => a + b, 0)
    expect(calls >= 1, `the receipt counts ${calls} real withdraw calls`)
    expect(ledger.mutation_summary.mutants_killed >= 1, `the property model killed ${ledger.mutation_summary.mutants_killed} >= 1 mutant`)
    expectEqual(ledger.coverage, { checked_files: 1, uncovered: [] }, 'mission 3 coverage')
    const done = events.find(event => event.type === 'DONE')
    const summary = done?.type === 'DONE' ? done.proof_summary : undefined
    expect(summary !== undefined && summary.tiers?.exhaustive === 1, 'the DONE summary counts 1 exhaustive proof')
    const line = formatProofsLine(summary, WAKE_PROSE_COLUMNS)
    for (const part of line.split('\n')) expect(part.length <= WAKE_PROSE_COLUMNS, `the Proofs line is ${part.length} <= ${WAKE_PROSE_COLUMNS} columns`)
    expect(readFileSync(reportPath(root), 'utf8').includes('<h2>Assurance Tiers</h2>'), 'report.html has Assurance Tiers')
    const reset = runNode(SUPERVISOR_CLI, ['reset', '--repo', root, '--json'], root)
    expect(reset.code === 0 && reset.json.archived === true, `third reset exited ${reset.code}: ${reset.stdout}`)
    note(`mission 3: direct planner, 0 orchestrator calls, 1 wave, ${transport.toolCalls.length} real tool results with [clock: ...], diff_worktree shows the edit`)
    note(`receipt: exhaustive, ${receipt.states_visited} states, ${receipt.transitions_checked} transitions, ${calls} real calls; ${ledger.mutation_summary.mutants_killed}/${ledger.mutation_summary.mutants_tested} mutants killed`)
    note(`E2E ${line}`)
  })
}

// ---------------------------------------------------------------------------------------------
// Multi-repo harvest and TUI geometry (dry run)

/** Every file under `dir` with its mode, recursively (no symlinks are created here). */
function filesUnder(dir: string): { path: string; mode: number; dir: boolean }[] {
  const out: { path: string; mode: number; dir: boolean }[] = [{ path: dir, mode: statSync(dir).mode & 0o777, dir: true }]
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...filesUnder(path))
    else out.push({ path, mode: statSync(path).mode & 0o777, dir: false })
  }
  return out
}

export async function harvestStage(root: string): Promise<void> {
  await stage('Multi-repo $0 harvest: 2 temp repos, idempotent 2nd pass, lessons export, secret/path leak quarantine, 0600/0700 staging', note => {
    const other = makeTempDir('cswarm-e2e-repo-b-')
    const out = join(makeTempDir('cswarm-e2e-staging-'), '.eval-staging')
    const sandboxRows = readAttemptRows(join(root, '.swarm', 'telemetry', 'outcomes.jsonl'))
    const template = sandboxRows.find(row => row.task_id === 'T-02') as TelemetryOutcome
    const probeMission = 'harvest-probe'
    // Repo B: two failed attempts. One carries secrets and paths the scrubber knows; one a token it cannot recognize.
    const crafted = (taskId: string, file: string, contract: string): TelemetryOutcome => {
      const artifactDir = `.swarm/telemetry/artifacts/${probeMission}/${taskId}`
      writeFile(other, `${artifactDir}/manifest.json`, `${JSON.stringify({ manifest: { tier: 'sonnet', edit_targets: [file], read_only_refs: [], contract, verify_cmd: 'npm test' } })}\n`)
      writeFile(other, `${artifactDir}/failure.json`, `${JSON.stringify({ reason: `review FAIL; log at ${other}/.swarm/logs/${taskId}.log` })}\n`)
      return { ...template, mission_id: probeMission, task_id: taskId, record_id: `${probeMission}:w1:${taskId}:a0`, wave: 1, attempt: 0, artifact_dir: artifactDir, review: { opus_verdict: 'FAIL', fix_cycles: 1, failure_category: 'OUTCOME_MISS' } }
    }
    const clean = crafted('H-01', 'src/clean.ts', `Use ANTHROPIC_API_KEY=sk-ant-api03-${'q'.repeat(24)} from ${other}/notes.txt and mail ops@example.invalid; never ghp_${'Z'.repeat(36)}.`)
    const leaky = crafted('H-02', 'src/leaky.ts', 'Call the API with curl -H "Authorization: Bearer $(cat ~/.token)" against the staging host.')
    writeFile(other, '.swarm/telemetry/outcomes.jsonl', `${canonicalJson(clean)}\n${canonicalJson(leaky)}\n`)
    writeFile(other, '.swarm/receipt.key', `${'ab'.repeat(32)}\n`)

    const args = ['--repo', root, '--repo', other, '--out-dir', out, '--json']
    const first = runNode(HARVEST_CLI, args, root)
    expect(first.code === 0, `harvest pass 1 exited ${first.code}: ${first.stdout.slice(0, 600)}${first.stderr}`)
    const p1 = first.json as unknown as HarvestReport
    expectEqual(p1.sources.length, 2, 'harvest sources')
    expectEqual([p1.outcomes.new, p1.outcomes.duplicates, p1.outcomes.malformed_lines], [sandboxRows.length === 0 ? 0 : new Set(sandboxRows.map(row => row.record_id)).size + 2, 0, 0], 'pass 1 outcomes new / duplicates / malformed')
    expectEqual(p1.quarantined_leak_count, 1, 'pass 1 quarantined the one unscrubbable candidate')
    expect(p1.quarantined_leak_kinds.includes('Bearer'), `the quarantined leak is the raw Bearer token (${p1.quarantined_leak_kinds.join(', ')})`)
    expect(p1.candidates.new >= 2 && p1.candidates.pending_total === p1.candidates.new, `pass 1 staged ${p1.candidates.new} candidates (>= 2), all pending`)
    const sandboxLessons = readLessons(root).lessons.length
    expect(sandboxLessons >= 1, `the sandbox kept its lessons across /swarm-reset (${sandboxLessons})`)
    expectEqual([p1.lessons.read, p1.lessons.new, p1.lessons.corpus_total], [sandboxLessons, sandboxLessons, sandboxLessons], 'pass 1 lessons read / new / corpus')
    const mergedLessons = readFileSync(join(out, 'corpus', 'lessons.merged.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { trigger_code: string; repo_tags: string[]; last_mission_id?: string })
    expect(mergedLessons.some(item => item.trigger_code === 'OC-1') && mergedLessons.every(item => item.repo_tags.length === 1 && item.last_mission_id === undefined), 'the lessons corpus holds the OC-1 lesson, repo-tagged, without mission ids')

    // Byte-identical except the report's own generated-at stamp (the manifest is compared by its outcome_ids).
    const snapshot = (): Record<string, string> =>
      Object.fromEntries(filesUnder(out).filter(item => !item.dir && !item.path.endsWith('manifest.json')).map(item => [item.path.slice(out.length), readFileSync(item.path, 'utf8').replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<TS>')]))
    const manifestIds = (): string[] => (JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as { outcome_ids: string[] }).outcome_ids
    const before = snapshot()
    const idsBefore = manifestIds()
    const second = runNode(HARVEST_CLI, args, root)
    expect(second.code === 0, `harvest pass 2 exited ${second.code}: ${second.stdout.slice(0, 600)}`)
    const p2 = second.json as unknown as HarvestReport
    expectEqual([p2.outcomes.new, p2.outcomes.updated, p2.outcomes.duplicates, p2.candidates.new, p2.candidates.duplicates], [0, 0, p1.outcomes.read, 0, p1.candidates.new], 'pass 2 new / updated / duplicate outcomes, new / duplicate candidates')
    expectEqual(snapshot(), before, 'pass 2 left the corpus, candidates and calibration identical (generated-at aside)')
    expectEqual(manifestIds(), idsBefore, 'pass 2 manifest outcome_ids')
    expectEqual([p2.lessons.new, p2.lessons.updated, p2.lessons.duplicates, p2.lessons.occurrences_added], [0, 0, p1.lessons.read, 0], 'pass 2 lessons new / updated / duplicates / occurrences added')

    const strict = runNode(HARVEST_CLI, [...args, '--strict', '--dry-run'], root)
    expect(strict.code === 1 && strict.json.ok === false, `--strict exits 1 on a quarantined leak (got ${strict.code})`)

    const username = userInfo().username
    const staged = filesUnder(out)
    for (const item of staged) {
      expectEqual(item.mode, item.dir ? 0o700 : 0o600, `${item.path.slice(out.length) || '.eval-staging'} mode`)
      if (item.dir) continue
      const text = readFileSync(item.path, 'utf8')
      for (const raw of ['/tmp/', '/home/', '/Users/', root, other, 'sk-ant-', 'ghp_', 'Bearer $', '@example.invalid']) expect(!text.includes(raw), `${item.path.slice(out.length)} never contains ${raw}`)
      expect(username.length < 3 || !new RegExp(`\\b${username}\\b`).test(text), `${item.path.slice(out.length)} never contains the local username`)
    }
    note(`lessons: pass 1 merged ${p1.lessons.new} into corpus/lessons.merged.jsonl; pass 2 0 new, ${p2.lessons.duplicates} duplicates`)
    note(`pass 1: 2 sources, ${p1.outcomes.new} outcomes, ${p1.candidates.new} candidates, 1 leak quarantined (${p1.quarantined_leak_kinds.join(', ')}); pass 2: 0 new outcomes, 0 new candidates, files identical`)
    note(`--strict exits 1 on the leak; ${staged.length} staged entries: dirs 0700, files 0600, 0 raw paths / secrets / username`)
  })
}

export async function geometryStage(ui: SwarmUiState, events: readonly SwarmEvent[]): Promise<void> {
  await stage('TUI geometry invariants: 64-col pane, 97-col ledger, 74-col wake-up (58-col table), 95-char lockdown refusal', note => {
    const texts: string[] = []
    let paneLines = 0
    for (const state of [ui, { ...ui, activeTab: 'TOKENS' as const }, { ...ui, activeTab: 'PROGRESS' as const }]) {
      for (const line of [...paneHeaderLines(state), ...paneProgressLines(state), ...paneTokenLines(state), ...paneFooterLines(state)]) {
        expect(line.text.length <= PANE_TEXT_WIDTH, `pane line is ${line.text.length} > ${PANE_TEXT_WIDTH} cols: ${line.text}`)
        texts.push(line.text)
        paneLines++
      }
    }
    const idle = paneIdleLines(initialUiState(true))
    for (const line of [...idle.head, ...idle.body]) {
      expect(line.text.length <= PANE_TEXT_WIDTH, `idle pane line is ${line.text.length} cols`)
      texts.push(line.text)
    }
    const ledger = formatTokenLedgerReport(ui).split('\n')
    for (const line of ledger) expect(line.length <= LEDGER_REPORT_MAX_COLUMNS, `ledger line is ${line.length} > ${LEDGER_REPORT_MAX_COLUMNS} cols`)
    const done = events.find(event => event.type === 'DONE') as Extract<SwarmEvent, { type: 'DONE' }>
    const wake = formatWakePrompt(done, ui, 'e2e-nonce').split('\n')
    for (const line of wake) expect(line.length <= WAKE_PROSE_COLUMNS, `wake-up line is ${line.length} > ${WAKE_PROSE_COLUMNS} cols: ${line}`)
    for (const line of wake.filter(item => item.startsWith('|'))) expect(line.length <= WAKE_TABLE_MAX_COLUMNS, `wake-up table line is ${line.length} > ${WAKE_TABLE_MAX_COLUMNS} cols`)
    const register = readFileSync(join(PLUGIN_ROOT, 'hooks', 'register.ts'), 'utf8')
    const lockdown = /export const LOCKDOWN_MESSAGE = '([^']*)'/.exec(register)?.[1] ?? ''
    expect(lockdown.length > 0 && lockdown.length <= 95, `LOCKDOWN_MESSAGE is ${lockdown.length} chars (1..95)`)
    texts.push(...ledger, ...wake, lockdown)
    expectEqual(texts.filter(text => text.includes('\uFFFD')).length, 0, 'lines with U+FFFD')
    expectEqual(texts.filter(text => text.includes('[[')).length, 0, 'lines with a double bracket')
    note(`${paneLines} pane lines <= ${PANE_TEXT_WIDTH} cols, ${ledger.length} ledger lines <= ${LEDGER_REPORT_MAX_COLUMNS} cols, ${wake.length} wake-up lines <= ${WAKE_PROSE_COLUMNS}, lockdown refusal ${lockdown.length} <= 95 chars; 0 U+FFFD, 0 [[`)
  })
}

// ---------------------------------------------------------------------------------------------
// The live smoke (manual only: billed)

export async function liveSmoke(root: string): Promise<void> {
  const mission = missionOne()
  await stage(`Sandbox repo at ${root}`, note => {
    const made = createSandbox(root)
    note(`baseline ${made.baseCommit.slice(0, 12)} on trunk`)
  })
  await stage('LIVE: one read-only Haiku scout through runScout', async note => {
    const result = await runScout({ repoRoot: root, question: 'Which file defines ratio(), and what does it return when the denominator is 0?', hints: ['src/math-core.ts'] })
    note(`ok=${String(result.ok)} ${result.ok ? `summary: ${JSON.stringify(result.report).slice(0, 300)}` : `${result.code}: ${result.message}`}`)
    note(`ledger: ${result.ledgerEntry.total_tokens} tokens, peak ${result.ledgerEntry.peak_step_context_tokens}, ${result.ledgerEntry.accounting_source}`)
    expect(result.ok, `the scout answered (${result.ok ? '' : result.code})`)
    expect(result.ledgerEntry.peak_step_context_tokens < 40_000, 'the scout stayed under its 40k cap')
  })
  await stage('LIVE: one 2-turn Haiku worker through SdkAgentTransport, forced to call mcp__cswarm-tools__read_slice once', async note => {
    const cand = candidates().find(c => c.task_id === 'T-03') as Candidate
    const receipt = (await measureTask({ manifest: cand, repo: root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict === 'ADMIT', 'T-03 is admitted offline first')
    const packet: TaskPacket = { ...cand, worker_id: 'live-T-03', worktree: '.swarm/wt/live-T-03', receipt_hash: receipt.receipt_hash }
    const head = git(root, 'rev-parse', 'HEAD')
    const context: MissionContext = { mission_id: mission.mission_id, goal: mission.goal, scope: mission.scope, non_goals: mission.non_goals, constraints: mission.constraints, acceptance: mission.acceptance }
    const injected = loadInjectedFiles(root, head, packet)
    const built = buildHaikuGruntPrompt({ mission: context, task: packet, files: injected })
    // Proves a live in-process SDK MCP tool call end to end (schema, handler, MCP text result).
    const prompt = {
      ...built,
      userMessage: `${built.userMessage}\n\nLIVE SMOKE: before anything else, call mcp__cswarm-tools__read_slice exactly once with {"path":"src/monolith-catalog.ts","start_line":1,"end_line":5}. Then give your final JSON answer at once, with no other tool call.`,
    }
    const reads: string[] = []
    const result = await new SdkAgentTransport().runAgent({
      role: 'haiku_grunt',
      agentRunId: 'live-T-03',
      ledgerRole: 'worker',
      missionId: mission.mission_id,
      wave: 1,
      taskId: packet.task_id,
      taskTitle: packet.title,
      prompt,
      repoRoot: root,
      cwd: root,
      task: packet,
      preInjected: preInjectedOf(injected),
      maxTurns: 2,
      onProgress: patch => {
        if (patch.current_action?.startsWith('reading ') === true) reads.push(patch.current_action)
      },
    })
    note(`read_slice calls: ${reads.length} (${reads.join('; ')})`)
    note(`outcome ${result.outcome}; packet ${JSON.stringify(result.packet ?? null).slice(0, 300)}`)
    note(`ledger: ${result.ledgerEntry.total_tokens} tokens, peak ${result.ledgerEntry.peak_step_context_tokens}, ${result.ledgerEntry.accounting_source}, cap ${result.ledgerEntry.cap_status}`)
    expect(result.ledgerEntry.peak_step_context_tokens < 80_000, 'the Haiku worker stayed under 80k')
    expect(result.outcome !== 'HARD_CAPPED', 'no hard cap')
    expect(reads.length >= 1 && reads.every(action => action.includes('src/monolith-catalog.ts')), 'Haiku called mcp__cswarm-tools__read_slice live and it answered')
  })
}

// ---------------------------------------------------------------------------------------------
// CLI

export type E2eOptions = { mode: 'dry-run' | 'live-smoke'; keepSandbox: boolean; repeat: number; compact: boolean }

export function parseE2eArgs(argv: readonly string[]): E2eOptions {
  let mode: E2eOptions['mode'] | undefined
  let keepSandbox = false
  let compact = false
  let repeat: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--dry-run' || arg === '--live-smoke') {
      const next = arg === '--dry-run' ? 'dry-run' : 'live-smoke'
      if (mode !== undefined) throw new CswarmError('USAGE', mode === next ? `${arg} given twice` : '--dry-run and --live-smoke are mutually exclusive')
      mode = next
    } else if (arg === '--keep-sandbox') {
      if (keepSandbox) throw new CswarmError('USAGE', '--keep-sandbox given twice')
      keepSandbox = true
    } else if (arg === '--compact') {
      if (compact) throw new CswarmError('USAGE', '--compact given twice')
      compact = true
    } else if (arg === '--repeat') {
      if (repeat !== undefined) throw new CswarmError('USAGE', '--repeat given twice')
      const value = Number(argv[i + 1])
      if (!Number.isSafeInteger(value) || value < 1 || value > 20) throw new CswarmError('USAGE', '--repeat needs an integer 1..20')
      repeat = value
      i++
    } else {
      throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(arg)}`)
    }
  }
  if (mode === 'live-smoke' && repeat !== undefined && repeat > 1) throw new CswarmError('USAGE', '--repeat is for --dry-run only (--live-smoke is billed)')
  return { mode: mode ?? 'dry-run', keepSandbox, repeat: repeat ?? 1, compact }
}

/** Removes the sandbox (unless kept) and every temp dir, retrying; returns what could not be removed. */
function cleanup(root: string, keepSandbox: boolean): string[] {
  return [...(keepSandbox ? [] : [root]), ...tempDirs.splice(0)].map(removeTree).filter((problem): problem is string => problem !== undefined)
}

/** The failure when repeat digests differ: every digest, plus where the first differing run's input leaves run 1's. */
export function digestMismatch(label: string, digests: readonly string[], inputs: readonly string[]): string | undefined {
  if (new Set(digests).size <= 1) return undefined
  const other = digests.findIndex(digest => digest !== digests[0])
  const where = firstDivergence(inputs[0] ?? '', inputs[other] ?? '')
  return `ASSERTION FAILED: ${label} digests differ across repeats (${digests.join(' != ')}); run 1 vs run ${other + 1} first differ at ${where ?? 'an unrecorded input'}`
}

export const COMPACT_MAX_LINES = 25

/**
 * Per-run lines for --compact within `room` lines: all of them when they fit, else the first ones,
 * one `… N more run(s)` line and the last run. The digest-equality and PASSED verdict lines are
 * placed after these by the caller and never cut (a --repeat 20 run once lost both to a slice(0, 25)).
 */
export function compactRunLines(runLines: readonly string[], room: number): string[] {
  if (runLines.length <= room) return [...runLines]
  if (room < 3) return [`… ${runLines.length} run(s)`]
  const head = runLines.slice(0, room - 2)
  return [...head, `… ${runLines.length - head.length - 1} more run(s)`, runLines[runLines.length - 1] as string]
}

const fit = (text: string, width = 96): string => (text.length <= width ? text : `${text.slice(0, width - 1)}…`)

export async function main(argv: readonly string[]): Promise<number> {
  let options: E2eOptions
  try {
    options = parseE2eArgs(argv)
  } catch (error) {
    process.stderr.write(`${messageOf(error)}\n${E2E_USAGE}\n`)
    return 2
  }
  const root = sandboxRoot()
  const started = Date.now()
  const digests: string[] = []
  const digestInputs: string[] = []
  const runs: { checks: number; ms: number; stages: StageLog[] }[] = []
  let failure: string | undefined
  verbose = options.compact ? [] : undefined
  let restoreFetch = (): void => undefined
  if (options.mode === 'dry-run') {
    sanitizeDryRunEnv()
    restoreFetch = installFetchTripwire()
  }
  const header = `cswarm-mod E2E smoke (${options.mode}${options.mode === 'dry-run' ? ': 0 model tokens, no network' : ': LIVE, billed'})${options.repeat > 1 ? ` x${options.repeat}` : ''}`
  out(`${header}\n`)
  try {
    for (let run = 1; run <= options.repeat && failure === undefined; run++) {
      checks = 0
      stages.length = 0
      const runStarted = Date.now()
      if (options.repeat > 1) out(`\n=== run ${run}/${options.repeat} ===\n`)
      try {
        if (options.mode === 'dry-run') await dryRun(root)
        else await liveSmoke(root)
      } catch (error) {
        const kind = error instanceof E2eAssertionError ? 'ASSERTION FAILED' : 'ERROR'
        failure = `${kind}: ${messageOf(error)}`
        out(`\n${failure}\n`)
        if (!(error instanceof E2eAssertionError) && error instanceof Error && error.stack !== undefined) out(`${error.stack}\n`)
        if (error instanceof CswarmError && error.details !== undefined) out(`details: ${JSON.stringify(error.details)}\n`)
      }
      runs.push({ checks, ms: Date.now() - runStarted, stages: [...stages] })
      if (failure !== undefined) break
      digestInputs.push(scenarioDigestInput(stages))
      digests.push(scenarioDigest(stages))
      out(`run ${run}: digest ${digests[digests.length - 1] as string}\n`)
      // Each repeat starts from nothing: a fresh sandbox, no leftover temp dirs.
      if (run < options.repeat) {
        const problems = cleanup(root, false)
        if (problems.length > 0) failure = problems.join('; ')
      }
    }
    if (failure === undefined) failure = digestMismatch('scenario', digests, digestInputs)
  } finally {
    restoreFetch()
    const problems = cleanup(root, options.keepSandbox)
    if (problems.length > 0 && failure === undefined) failure = problems.join('; ')
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const total = runs.reduce((sum, run) => sum + run.checks, 0)
  if (failure !== undefined && verbose !== undefined) {
    // --compact hides progress only while everything passes.
    process.stdout.write(verbose.join(''))
    verbose = undefined
  }
  if (verbose !== undefined) {
    verbose = undefined
    const first = runs[0]
    const lines = [header]
    for (const [i, item] of (first?.stages ?? []).entries()) lines.push(fit(`[${i + 1}] ok ${String(item.checks).padStart(3)} checks ${(item.ms / 1000).toFixed(1).padStart(5)}s  ${item.title}`))
    const runLines = runs.map((run, i) => `run ${i + 1}/${options.repeat}: ${run.stages.length} stages, ${run.checks} assertions, ${(run.ms / 1000).toFixed(1)}s, digest ${digests[i] ?? '-'}`)
    const verdict = [
      ...(options.repeat > 1 ? [`digest equality: ${digests.length} runs, ${new Set(digests).size === 1 ? 'all equal' : 'DIFFER'} (${digests[0] ?? '-'})`] : []),
      `E2E ${options.mode} PASSED: ${options.repeat} run(s), ${total} assertions, ${seconds}s; sandbox and temp dirs ${options.keepSandbox ? 'kept (sandbox) / removed (temp)' : 'removed'}`,
    ]
    lines.push(...compactRunLines(runLines, COMPACT_MAX_LINES - lines.length - verdict.length), ...verdict)
    process.stdout.write(`${lines.join('\n')}\n`)
    return 0
  }
  process.stdout.write(
    failure !== undefined
      ? `\nE2E ${options.mode} FAILED after ${total} assertions (${seconds}s); sandbox ${options.keepSandbox ? `kept at ${root}` : 'removed (rerun with --keep-sandbox to inspect)'}\nE2E FAILURE: ${failure}\n`
      : `\nE2E ${options.mode} PASSED: ${options.repeat > 1 ? `${options.repeat} runs (digests ${new Set(digests).size === 1 ? 'equal' : 'DIFFER'}: ${digests[0] ?? '-'}), ` : ''}${stages.length} stages, ${total} assertions, ${seconds}s${options.keepSandbox ? '' : `; ${root} removed`}\n`,
  )
  return failure !== undefined ? 1 : 0
}

if (isEntryPoint(import.meta.url, ['e2e-smoke'])) {
  process.exitCode = await main(process.argv.slice(2))
}
