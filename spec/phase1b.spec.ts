import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { CanonicalJsonError, canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { DEFAULT_MAX_LINE_LENGTH, NdjsonLineBuffer, parseNdjsonLine } from '../shared/ndjson'
import type { NdjsonItem } from '../shared/ndjson'
import {
  computeEffectiveReviewVerdict,
  cumulativeBilledFromModelUsage,
  isGenericPlaceholder,
  requiredAnchorIds,
  reviewFailureReasons,
  stepContextTokens,
  validateAgentTokenLedgerEntry,
  validateBoardState,
  validateBudgetPolicy,
  validateBudgetMeasurement,
  validateBudgetReceipt,
  validateMissionForProposal,
  validateMissionPacket,
  validateOutcomeAnchor,
  validateResultPacket,
  validateReviewPacket,
  validateScoutReport,
  validateSwarmEvent,
  validateTaskPacket,
  validateTaskProgressRecord,
} from '../shared/schemas'
import type {
  AgentTokenLedgerEntry,
  AgentUsageEvent,
  BudgetPolicy,
  LedgerTokenCounts,
  ProgressEvent,
  ReviewPacket,
  SdkModelUsage,
  SwarmEvent,
  TaskProgressRecord,
  ValidationResult,
} from '../shared/schemas'
import {
  DEFAULT_CAPS,
  canApprove,
  computeContextZone,
  computeRunTokenSummary,
  formatStatusLine,
  formatTokenLedgerReport,
  formatTokens,
  initialUiState,
  reduceUiState,
  shouldWakeMainChat,
  upsertAgentLedgerUsage,
} from '../shared/ui-state'
import type { SwarmUiAction, SwarmUiState } from '../shared/ui-state'
import { CSWARM_MOD_VERSION } from '../shared/version'

// ---------------------------------------------------------------------------------------------
// Fixtures

const HASH = 'a'.repeat(64)
const HASH2 = 'b'.repeat(64)
const AT = '2026-12-09T10:00:00Z'
const AT2 = '2026-12-09T10:05:00Z'
const MISSION_ID = 'csv-export'

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function errorsOf<T>(verdict: ValidationResult<T>): string[] {
  return verdict.ok ? [] : verdict.errors
}

// ---------------------------------------------------------------------------------------------
// Readers (#126): a validator error is `<$.path>: <message>`. Each message form is read once here
// into a kind and its values; null for any other shape. The tests assert path, kind and values.
type Issue = Record<string, unknown>
const ISSUE_FORMS: [RegExp, (m: RegExpExecArray) => Issue][] = [
  [/^must not be empty$/, () => ({ kind: 'empty' })],
  [/^"(.*)" is not a valid 64-char lowercase hex hash$/, m => ({ kind: 'bad-hash', value: m[1] })],
  [/^generic placeholder "(.*)" is not allowed$/, m => ({ kind: 'placeholder', value: m[1] })],
  [/^needs at least (\d+) non-whitespace characters$/, m => ({ kind: 'too-short', min: Number(m[1]) })],
  [/^duplicate id "(.*)" \(also at (\S+)\)$/, m => ({ kind: 'duplicate-id', value: m[1], also: m[2] })],
  [/^"(.*)" is not a valid ([A-Z]+)-\* id$/, m => ({ kind: 'bad-id', value: m[1], prefix: m[2] })],
  [/^unknown field$/, () => ({ kind: 'unknown-field' })],
  [/^expected one of ("[^"]*"(?: \| "[^"]*")*), got "(.*)"$/, m => ({ kind: 'enum', allowed: (m[1] as string).split(' | ').map(item => item.slice(1, -1)), got: m[2] })],
  [/^expected (\w+), got (\w+)$/, m => ({ kind: 'type', expected: m[1], got: m[2] })],
  [/^"(.*)" is not a valid mission slug \(lowercase letters, digits, single hyphens\)$/, m => ({ kind: 'bad-slug', value: m[1] })],
  [/^line range is not allowed here$/, () => ({ kind: 'line-range' })],
  [/^path contains a parent traversal \(\.\.\)$/, () => ({ kind: 'parent-traversal' })],
  [/^path contains a glob character$/, () => ({ kind: 'glob' })],
  [/^not canonical, expected "(.*)"$/, m => ({ kind: 'not-canonical', expected: m[1] })],
  [/^path is absolute$/, () => ({ kind: 'absolute' })],
  [/^duplicate "(.*)" \(also at (\S+)\)$/, m => ({ kind: 'duplicate', value: m[1], also: m[2] })],
  [/^scout report is (\d+) chars \(~(\d+) tokens\), over the (\d+)-char \/ (\d+)-token budget$/, m => ({ kind: 'over-budget', chars: Number(m[1]), tokens: Number(m[2]), capChars: Number(m[3]), capTokens: Number(m[4]) })],
  [/^must not contain the task's own id "(.*)"$/, m => ({ kind: 'self-dependency', value: m[1] })],
  [/^verdict "(.*)" requires at least one fix$/, m => ({ kind: 'fix-required', verdict: m[1] })],
  [/^must be >= (-?\d+), got (-?\d+)$/, m => ({ kind: 'min', min: Number(m[1]), got: Number(m[2]) })],
  [/^"(.*)" is not a tier for role "(.*)"$/, m => ({ kind: 'tier-role', tier: m[1], role: m[2] })],
]
/** `$.a[0].b: <message>` as { path, kind, ...values }, or null. */
function issueOf(error: string | undefined): Issue | null {
  const head = /^(\$\S*): (.*)$/s.exec(error ?? '')
  if (head === null) return null
  for (const [form, read] of ISSUE_FORMS) {
    const m = form.exec(head[2] as string)
    if (m !== null) return { path: head[1], ...read(m) }
  }
  return null
}
const issuesOf = (errors: string[]): (Issue | null)[] => errors.map(issueOf)

const anchor = {
  anchor_hash: HASH,
  final_outcome_summary: 'Users can export invoices as CSV from the billing page.',
  must_be_true: [
    { id: 'OC-1', assertion: 'Export button downloads a CSV with one row per invoice.' },
    { id: 'OC-2', assertion: 'CSV columns match the documented header.' },
  ],
  must_not_break: [{ id: 'INV-1', invariant: 'Existing PDF export keeps working.' }],
  proof_contract: [
    { id: 'PR-1', type: 'automated_test', cmd: 'npm test -- export', expected: 'export tests pass' },
    { id: 'PR-2', type: 'manual_check', cmd: '', expected: 'A reviewer opens the CSV in a spreadsheet.' },
  ],
}

const mission = {
  mission_id: MISSION_ID,
  goal: 'Add CSV export to the billing page.',
  scope: ['src/billing', 'src/export/csv.ts'],
  non_goals: ['No XLSX export.'],
  constraints: ['No new runtime dependencies.'],
  acceptance: ['OC-1 and OC-2 proven.'],
  open_questions: [],
  outcome_anchor: anchor,
}

const sonnetTask = {
  task_id: 'T1',
  title: 'Implement the CSV exporter',
  worker_id: 'W1',
  tier: 'sonnet',
  worktree: '.swarm/worktrees/T1',
  read_only_refs: ['src/billing/page.tsx:10-40'],
  edit_targets: ['src/export/csv.ts'],
  depends_on: [],
  satisfies_outcomes: ['OC-1'],
  produces_proofs: ['PR-1'],
  contract: 'Implement toCsv(invoices) and wire the export button.',
  verify_cmd: 'npm test -- export',
  receipt_hash: HASH,
}

const doneResult = {
  task_id: 'T1',
  status: 'DONE',
  commit: 'abc1234',
  files_changed: ['src/export/csv.ts'],
  verify: { cmd: 'npm test -- export', exit_code: 0, passed: true, summary: '4 passed' },
  notes: 'Added toCsv with RFC 4180 quoting.',
  log_ref: '.swarm/logs/T1.ndjson',
}

const passingReview: ReviewPacket = {
  verdict: 'PASS',
  spec_verdict: 'PASS',
  standards_verdict: 'PASS',
  standards_findings: [],
  outcome_matrix: [
    { id: 'OC-1', status: 'PASS', evidence: 'test export.csv.spec' },
    { id: 'OC-2', status: 'PASS', evidence: 'header snapshot' },
  ],
  invariant_matrix: [{ id: 'INV-1', status: 'PASS', evidence: 'pdf tests green' }],
  proof_matrix: [
    { id: 'PR-1', status: 'PASS', evidence: 'exit 0' },
    { id: 'PR-2', status: 'PASS', evidence: 'checked by reviewer' },
  ],
  fixes: [],
  summary: 'All outcomes proven.',
}

const policy = JSON.parse(
  readFileSync(new URL('../skills/task-budgeting/config/budget-policy.json', import.meta.url), 'utf8'),
) as BudgetPolicy

function task(id: string, wave: number, extra: Partial<TaskProgressRecord> = {}): TaskProgressRecord {
  return {
    task_id: id,
    title: `Build the ${id} part of CSV export`,
    wave,
    worker_id: `W-${id}`,
    tier: 'haiku',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    measured_initial_tokens: 40_000,
    status: 'QUEUED',
    current_action: '',
    turn: 0,
    max_turns: 4,
    step_context_tokens: 0,
    peak_step_context_tokens: 0,
    ...extra,
  }
}

const counts = (fresh: number, read: number, write: number, out: number): LedgerTokenCounts => ({
  fresh_input_tokens: fresh,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
  output_tokens: out,
})

const sdk = (input: number, read: number, write: number, out: number): SdkModelUsage => ({
  inputTokens: input,
  cacheReadInputTokens: read,
  cacheCreationInputTokens: write,
  outputTokens: out,
})

/** A Haiku worker's live-stream usage event for T1, overridable field by field. */
function usage(over: Partial<AgentUsageEvent> = {}): AgentUsageEvent {
  const event: AgentUsageEvent = {
    type: 'AGENT_USAGE',
    at: AT,
    mission_id: MISSION_ID,
    agent_run_id: 'w1-T1',
    role: 'worker',
    tier: 'haiku',
    primary_model: 'claude-haiku-5-5',
    wave: 1,
    task_id: 'T1',
    task_title: 'Build the T1 part of CSV export',
    turn: 1,
    max_turns: 4,
    step_context_tokens: 40_000,
    soft_cap: 80_000,
    hard_cap: 95_000,
    accounting_source: 'LIVE_STREAM_ESTIMATE',
    lifecycle_status: 'ACTIVE',
    delta: counts(1_000, 0, 39_000, 200),
    ...over,
  }
  // Drop keys an override set to undefined, as JSON on the wire would.
  return JSON.parse(JSON.stringify(event)) as AgentUsageEvent
}

function reconciled(over: Partial<AgentUsageEvent>, modelUsage: Record<string, SdkModelUsage>): AgentUsageEvent {
  return usage({ accounting_source: 'RECONCILED_MODEL_USAGE', lifecycle_status: 'DONE', at: AT2, delta: undefined, model_usage: modelUsage, ...over })
}

function orchestrator(over: Partial<AgentUsageEvent> = {}): AgentUsageEvent {
  return usage({
    agent_run_id: 'o1',
    role: 'orchestrator',
    tier: 'opus_orchestrator',
    primary_model: 'claude-opus-5-5',
    task_id: undefined,
    task_title: 'Orchestrate wave 1',
    max_turns: undefined,
    soft_cap: 120_000,
    hard_cap: 150_000,
    ...over,
  })
}

const sumSdk = (modelUsage: Record<string, SdkModelUsage>): number =>
  Object.values(modelUsage).reduce((total, u) => total + u.inputTokens + u.outputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens, 0)

// UI helpers
const ev = (event: SwarmEvent): SwarmUiAction => ({ type: 'SWARM_EVENT', event })
const run = (actions: SwarmUiAction[], from: SwarmUiState = initialUiState(true)) => actions.reduce(reduceUiState, from)

function progress(over: Partial<ProgressEvent> & { wave_number: number }): SwarmUiAction {
  return ev({ type: 'PROGRESS', at: AT, mission_id: MISSION_ID, message: 'progress', ...over })
}

function plan(waves: string[][], tasks: TaskProgressRecord[]): NonNullable<ProgressEvent['plan']> {
  return {
    staging_branch: 'cswarm/csv-export',
    total_waves: waves.length,
    waves: waves.map((ids, index) => ({ wave_number: index + 1, task_ids: ids })),
    tasks,
  }
}

const approved = (): SwarmUiState =>
  run([
    { type: 'SCOUT_STARTED' },
    { type: 'MISSION_PROPOSED', missionId: MISSION_ID, anchorHash: HASH, missionHash: HASH, baseCommit: 'c'.repeat(40), proposedTurn: 1, anchorTotals: { oc: 2, inv: 1, pr: 2 } },
    { type: 'APPROVED_BY_COMMAND', missionHash: HASH },
    { type: 'LAUNCHED', missionHash: HASH },
  ])

/** A run in wave 1 with tasks T1 and T2 (wave 1) and T3 (wave 2), CODING. */
const running = (): SwarmUiState =>
  run(
    [
      progress({
        wave_number: 1,
        wave_phase: 'CODING',
        plan: plan([['T1', 'T2'], ['T3']], [task('T1', 1), task('T2', 1), task('T3', 2, { depends_on: ['T1'] })]),
      }),
    ],
    approved(),
  )

// Readers (#126) for the status line and the token ledger report: fields, or null on another shape.
/** `Swarm · Wave 2/3 · Coding · 3/5 tasks · 314.2k tokens`, or the abort latch line. */
function statusOf(line: string | undefined): Record<string, unknown> | null {
  if (line === 'Swarm · press Abort again to stop') return { kind: 'abort-confirm' }
  const m = /^Swarm · Wave (\d+)\/(\d+) · (\w+) · (\d+)\/(\d+) tasks · (\S+) tokens$/.exec(line ?? '')
  return m === null ? null : { kind: 'run', wave: Number(m[1]), waves: Number(m[2]), step: m[3], done: Number(m[4]), total: Number(m[5]), tokens: m[6] }
}
const tierOf = (m: RegExpExecArray, at: number) => ({ tokens: m[at], share: m[at + 1], agents: Number(m[at + 2]) })
const LEDGER_LINES: [string, RegExp, (m: RegExpExecArray) => unknown][] = [
  ['head', /^Token usage · (\S+) · (\w+)$/, m => ({ mission: m[1], phase: m[2] })],
  ['empty', /^No agent has run yet\.$/, () => true],
  ['whole', /^Whole run: (\S+) tok · in (\S+) · hit (\S+) · wr (\S+) · out (\S+)$/, m => ({ total: m[1], in: m[2], hit: m[3], wr: m[4], out: m[5] })],
  ['cache', /^Cache: warm (\S+)% · net (\S+)% · cap breaches (\d+) · zero-token steps (\d+)$/, m => ({ warm: m[1], net: m[2], capBreaches: Number(m[3]), zeroTokenSteps: Number(m[4]) })],
  ['tiers', /^Tiers: Opus (\S+) \((\S+)%, (\d+)\) · Sonnet (\S+) \((\S+)%, (\d+)\) · Haiku (\S+) \((\S+)%, (\d+)\)$/, m => ({ opus: tierOf(m, 1), sonnet: tierOf(m, 4), haiku: tierOf(m, 7) })],
  ['accounting', /^Accounting: (\d+) reconciled · (\d+) live estimate · (\d+) partial on abort$/, m => ({ reconciled: Number(m[1]), live: Number(m[2]), partial: Number(m[3]) })],
]
/** The ledger report's summary lines, by key (a key appears once its line is in the report). */
function ledgerOf(report: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const line of report.split('\n')) {
    for (const [key, form, read] of LEDGER_LINES) {
      const m = form.exec(line)
      if (m !== null) out[key] = read(m)
    }
  }
  return out
}
/** A `| a | b |` table row's trimmed cells. */
const cellsOf = (row: string | undefined): string[] => (row ?? '').split('|').slice(1, -1).map(cell => cell.trim())

// ---------------------------------------------------------------------------------------------

describe('canonicalJson', () => {
  it('is invariant to key order at every depth', () => {
    const a = { b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x' } }
    const b = { a: { c: 'x', d: [3, { y: 2, z: 1 }] }, b: 1 }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(canonicalJson(a)).toBe('{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}')
  })

  it('keeps array order and nested arrays, and encodes primitives as JSON does', () => {
    expect(canonicalJson([[2, 1], [], [null, true, false, 'q"']])).toBe('[[2,1],[],[null,true,false,"q\\""]]')
    expect(canonicalJson(-0)).toBe('0')
    expect(canonicalJson('é\n')).toBe(JSON.stringify('é\n'))
  })

  it('omits undefined object members like JSON.stringify', () => {
    expect(canonicalJson({ a: undefined, b: 2 })).toBe('{"b":2}')
  })

  it('allows repeated non-circular references', () => {
    const shared = { x: 1 }
    expect(canonicalJson({ a: shared, b: [shared] })).toBe('{"a":{"x":1},"b":[{"x":1}]}')
  })

  it.each([
    ['NaN', { a: Number.NaN }, '$.a'],
    ['Infinity', [1, Number.POSITIVE_INFINITY], '$[1]'],
    ['-Infinity', Number.NEGATIVE_INFINITY, '$'],
    ['BigInt', { n: 1n }, '$.n'],
    ['function', { f: () => 1 }, '$.f'],
    ['symbol', { s: Symbol('s') }, '$.s'],
    ['top-level undefined', undefined, '$'],
    ['undefined in array', [1, undefined], '$[1]'],
    // eslint-disable-next-line no-sparse-arrays
    ['array hole', [1, , 3], '$[1]'],
    ['Date', { d: new Date(0) }, '$.d'],
    ['Map', new Map(), '$'],
  ])('rejects %s with the offending path', (_name, value, path) => {
    let caught: unknown
    try {
      canonicalJson(value)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CanonicalJsonError)
    expect((caught as CanonicalJsonError).path).toBe(path)
  })

  it('rejects circular references', () => {
    const loop: Record<string, unknown> = { a: 1 }
    loop.self = loop
    let caught: unknown
    try {
      canonicalJson(loop)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CanonicalJsonError)
    expect((caught as CanonicalJsonError).path).toBe('$.self')
    expect((caught as Error).message).toMatch(/circular reference/)
    const arr: unknown[] = []
    arr.push({ back: arr })
    expect(() => canonicalJson(arr)).toThrow(/circular reference/)
  })
})

describe('normalizeRepoPath', () => {
  it('normalizes ./ and duplicate slashes', () => {
    expect(normalizeRepoPath('./a//b.ts')).toEqual({ ok: true, filePath: 'a/b.ts', canonicalSpec: 'a/b.ts' })
    expect(normalizeRepoPath('src/./x/')).toMatchObject({ ok: true, filePath: 'src/x' })
  })

  it('parses a valid line range', () => {
    expect(normalizeRepoPath('src/a.ts:10-20')).toEqual({
      ok: true,
      filePath: 'src/a.ts',
      startLine: 10,
      endLine: 20,
      canonicalSpec: 'src/a.ts:10-20',
    })
    expect(normalizeRepoPath('src/a.ts:7-7')).toMatchObject({ ok: true, startLine: 7, endLine: 7 })
  })

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    [' a.ts', 'whitespace'],
    ['a\0b.ts', 'NUL'],
    ['a\tb.ts', 'control'],
    ['src\\a.ts', 'backslash'],
    ['/etc/passwd', 'absolute'],
    ['C:/foo', 'Windows'],
    ['c:foo', 'Windows'],
    ['~/x', '~'],
    ['..', 'parent'],
    ['../a', 'parent'],
    ['a/../b', 'parent'],
    ['a/b/..', 'parent'],
    ['.', 'root'],
    ['./', 'root'],
    ['.git/config', '.git'],
    ['src/*.ts', 'glob'],
    ['src/a?.ts', 'glob'],
    ['src/[ab].ts', 'glob'],
    ['src/a.ts:', 'trailing colon'],
    ['src/a.ts:1:2', 'more than one colon'],
    ['src/a.ts:0-5', 'invalid line range'],
    ['src/a.ts:-1-5', 'invalid line range'],
    ['src/a.ts:abc', 'invalid line range'],
    ['src/a.ts:5', 'invalid line range'],
    ['src/a.ts:1.5-3', 'invalid line range'],
    ['src/a.ts:05-9', 'invalid line range'],
    ['src/a.ts:50-10', 'reversed'],
    [':1-2', 'empty'],
  ])('rejects %j (%s)', (spec, reason) => {
    const parsed = normalizeRepoPath(spec)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.error.toLowerCase()).toContain(reason.toLowerCase())
  })

  it('rejects a line range when allowLineRange is false, and non-strings', () => {
    expect(normalizeRepoPath('src/a.ts:1-2', { allowLineRange: false })).toEqual({
      ok: false,
      error: 'line range is not allowed here',
    })
    expect(normalizeRepoPath(42).ok).toBe(false)
  })

  it('accepts globs only with allowGlobs', () => {
    expect(normalizeRepoPath('src/**/*.ts', { allowGlobs: true })).toMatchObject({ ok: true, filePath: 'src/**/*.ts' })
  })
})

describe('NdjsonLineBuffer', () => {
  const lines = (items: NdjsonItem[]) => items.flatMap(item => (item.kind === 'line' ? [item.line] : []))

  it('reassembles 1-byte drip chunks', () => {
    const buffer = new NdjsonLineBuffer()
    const text = '{"a":1}\n{"b":"x y"}\n'
    const out: NdjsonItem[] = []
    for (const char of text) out.push(...buffer.push(char))
    expect(lines(out)).toEqual(['{"a":1}', '{"b":"x y"}'])
    expect(buffer.flush()).toEqual([])
  })

  it('handles \\r\\n, including a \\r and \\n split across chunks', () => {
    const buffer = new NdjsonLineBuffer()
    const out = [...buffer.push('{"a":1}\r'), ...buffer.push('\n{"b":2}\r\n')]
    expect(lines(out)).toEqual(['{"a":1}', '{"b":2}'])
  })

  it('splits multi-line chunks, skips blank and whitespace-only lines, and numbers physical lines', () => {
    const buffer = new NdjsonLineBuffer()
    expect(buffer.push('{"a":1}\n\n   \n\t\r\n{"b":2}\n')).toEqual([
      { kind: 'line', lineNumber: 1, line: '{"a":1}' },
      { kind: 'line', lineNumber: 5, line: '{"b":2}' },
    ])
  })

  it('reports a >256KB corrupt line once, keeps memory bounded, and recovers at the next newline', () => {
    const buffer = new NdjsonLineBuffer()
    expect(buffer.maxLineLength).toBe(DEFAULT_MAX_LINE_LENGTH)
    const out: NdjsonItem[] = [...buffer.push('{"ok":1}\n')]
    const piece = 'x'.repeat(65_536)
    for (let i = 0; i < 6; i++) {
      out.push(...buffer.push(piece))
      expect(buffer.pendingLength).toBeLessThanOrEqual(DEFAULT_MAX_LINE_LENGTH + 1)
    }
    out.push(...buffer.push('tail\r\n{"ok":2}\n'))
    expect(out).toEqual([
      { kind: 'line', lineNumber: 1, line: '{"ok":1}' },
      { kind: 'overflow', lineNumber: 2, length: 6 * 65_536 + 4, maxLineLength: DEFAULT_MAX_LINE_LENGTH, isTerminated: true },
      { kind: 'line', lineNumber: 3, line: '{"ok":2}' },
    ])
  })

  it('accepts a line of exactly maxLineLength and overflows at one more', () => {
    const buffer = new NdjsonLineBuffer({ maxLineLength: 5 })
    expect(buffer.push('12345\r\n123456\nab\n')).toEqual([
      { kind: 'line', lineNumber: 1, line: '12345' },
      { kind: 'overflow', lineNumber: 2, length: 6, maxLineLength: 5, isTerminated: true },
      { kind: 'line', lineNumber: 3, line: 'ab' },
    ])
  })

  it('flush reports truncated trailing data and an unterminated overflow', () => {
    const buffer = new NdjsonLineBuffer({ maxLineLength: 8 })
    expect(buffer.push('{"a":1}\n{"b":')).toHaveLength(1)
    expect(buffer.flush()).toEqual([{ kind: 'truncated', lineNumber: 2, partial: '{"b":' }])
    expect(buffer.flush()).toEqual([])
    buffer.push('0123456789abc')
    expect(buffer.flush()).toEqual([{ kind: 'overflow', lineNumber: 3, length: 13, maxLineLength: 8, isTerminated: false }])
  })

  it('rejects a bad maxLineLength, and parseNdjsonLine never throws', () => {
    expect(() => new NdjsonLineBuffer({ maxLineLength: 0 })).toThrow(RangeError)
    expect(parseNdjsonLine('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseNdjsonLine('{"a":').ok).toBe(false)
  })
})

describe('OutcomeAnchor', () => {
  it('accepts a complete anchor and lists its required ids', () => {
    expect(validateOutcomeAnchor(anchor)).toEqual({ ok: true, value: anchor })
    expect(requiredAnchorIds(anchor as never)).toEqual(['OC-1', 'OC-2', 'INV-1', 'PR-1', 'PR-2'])
  })

  it('rejects a bad hash, a short or generic summary, and empty lists', () => {
    const bad = { ...clone(anchor), anchor_hash: 'ABC', final_outcome_summary: 'TODO', must_be_true: [], must_not_break: [], proof_contract: [] }
    const errors = errorsOf(validateOutcomeAnchor(bad))
    expect(issuesOf(errors)).toContainEqual({ path: '$.anchor_hash', kind: 'bad-hash', value: 'ABC' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.final_outcome_summary', kind: 'placeholder', value: 'TODO' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.final_outcome_summary', kind: 'too-short', min: 15 })
    expect(issuesOf(errors)).toContainEqual({ path: '$.must_be_true', kind: 'empty' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.must_not_break', kind: 'empty' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.proof_contract', kind: 'empty' })
  })

  it('detects generic placeholders loosely', () => {
    for (const text of ['todo', 'TBD.', 'Fix it!', '  fix   it ', '...', 'N/A']) expect(isGenericPlaceholder(text)).toBe(true)
    expect(isGenericPlaceholder('Fix the CSV quoting bug in export')).toBe(false)
  })

  it('rejects duplicate and mis-prefixed ids', () => {
    const bad = clone(anchor)
    bad.must_be_true[1]!.id = 'OC-1'
    bad.must_not_break[0]!.id = 'OC-9'
    const errors = errorsOf(validateOutcomeAnchor(bad))
    expect(issuesOf(errors)).toContainEqual({ path: '$.must_be_true[1].id', kind: 'duplicate-id', value: 'OC-1', also: '$.must_be_true[0].id' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.must_not_break[0].id', kind: 'bad-id', value: 'OC-9', prefix: 'INV' })
  })

  it('requires cmd for every proof type but manual_check', () => {
    const bad = clone(anchor)
    bad.proof_contract[0]!.cmd = '  '
    expect(errorsOf(validateOutcomeAnchor(bad))).toEqual(['$.proof_contract[0].cmd: must not be empty when type is "automated_test"'])
    expect(validateOutcomeAnchor(anchor).ok).toBe(true) // PR-2 is manual_check with cmd ""
  })

  it('rejects unknown fields and wrong types', () => {
    const errors = errorsOf(validateOutcomeAnchor({ ...clone(anchor), extra: 1, must_be_true: 'x' }))
    expect(issuesOf(errors)).toContainEqual({ path: '$.extra', kind: 'unknown-field' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.must_be_true', kind: 'type', expected: 'array', got: 'string' })
    expect(errorsOf(validateOutcomeAnchor(null))).toEqual(['$: expected object, got null'])
  })
})

describe('MissionPacket', () => {
  it('accepts a proposal-ready mission', () => {
    expect(validateMissionForProposal(mission).ok).toBe(true)
  })

  it('lets a draft carry open questions, but not a proposal', () => {
    const draft = { ...clone(mission), open_questions: ['Which date format?'] }
    expect(validateMissionPacket(draft).ok).toBe(true)
    expect(errorsOf(validateMissionForProposal(draft))).toEqual(['$.open_questions: 1 open question(s) must be resolved before proposal'])
  })

  it('rejects every proposal sad path with exact paths', () => {
    const bad = {
      ...clone(mission),
      mission_id: 'CSV Export',
      goal: 'fix it',
      scope: ['src/a.ts:1-5', '../etc', 'src/*.ts', './src//x.ts'],
      non_goals: [],
    }
    const errors = errorsOf(validateMissionForProposal(bad))
    expect(issuesOf(errors)).toContainEqual({ path: '$.mission_id', kind: 'bad-slug', value: 'CSV Export' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.goal', kind: 'placeholder', value: 'fix it' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.scope[0]', kind: 'line-range' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.scope[1]', kind: 'parent-traversal' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.scope[2]', kind: 'glob' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.scope[3]', kind: 'not-canonical', expected: 'src/x.ts' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.non_goals', kind: 'empty' })
  })

  it('rejects an empty goal and empty scope', () => {
    const errors = errorsOf(validateMissionForProposal({ ...clone(mission), goal: '', scope: [] }))
    expect(issuesOf(errors)).toContainEqual({ path: '$.goal', kind: 'empty' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.scope', kind: 'empty' })
  })

  it('rejects duplicate ids across OC/INV/PR', () => {
    const bad = clone(mission)
    bad.outcome_anchor.proof_contract[1]!.id = 'pr-1'
    expect(issuesOf(errorsOf(validateMissionForProposal(bad)))).toContainEqual({ path: '$.outcome_anchor.proof_contract[1].id', kind: 'bad-id', value: 'pr-1', prefix: 'PR' })
    bad.outcome_anchor.proof_contract[1]!.id = 'PR-1'
    expect(issuesOf(errorsOf(validateMissionForProposal(bad)))).toContainEqual({ path: '$.outcome_anchor.proof_contract[1].id', kind: 'duplicate-id', value: 'PR-1', also: '$.outcome_anchor.proof_contract[0].id' })
  })
})

describe('ScoutReport', () => {
  const report = {
    answer: 'Billing export lives in src/billing; PDF export uses a renderer pattern.',
    relevant_files: ['src/billing/page.tsx:1-80', 'src/export/pdf.ts'],
    existing_patterns: ['Exporters implement Exporter<T>.'],
    unknowns: [],
  }

  it('accepts a compact report', () => {
    expect(validateScoutReport(report).ok).toBe(true)
  })

  it('enforces normalized relevant_files', () => {
    const errors = errorsOf(validateScoutReport({ ...report, relevant_files: ['./src//a.ts', '/abs', 'src/a.ts', 'src/a.ts'] }))
    expect(issuesOf(errors)).toContainEqual({ path: '$.relevant_files[0]', kind: 'not-canonical', expected: 'src/a.ts' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.relevant_files[1]', kind: 'absolute' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.relevant_files[3]', kind: 'duplicate', value: 'src/a.ts', also: '$.relevant_files[2]' })
  })

  it('enforces the 3,600-char / 900-token budget (v0.1.16)', () => {
    const errors = errorsOf(validateScoutReport({ ...report, answer: 'x'.repeat(3_600) }))
    expect(issueOf(errors[0])).toEqual({ path: '$', kind: 'over-budget', chars: expect.any(Number), tokens: expect.any(Number), capChars: 3600, capTokens: 900 })
    expect(issueOf(errors[0])?.chars).toBeGreaterThan(3600)
  })
})

describe('TaskPacket', () => {
  it('accepts a sonnet task with a readable title', () => {
    expect(validateTaskPacket(sonnetTask).ok).toBe(true)
  })

  it('requires a title', () => {
    const { title: _title, ...untitled } = sonnetTask
    expect(errorsOf(validateTaskPacket(untitled))).toEqual(['$.title: required field missing'])
  })

  it('rejects generic, short, long, multi-line and padded titles', () => {
    const titleErrors = (title: unknown) => errorsOf(validateTaskPacket({ ...sonnetTask, title }))
    expect(titleErrors('todo')).toEqual([
      '$.title: generic placeholder "todo" is not allowed',
      '$.title: needs at least 5 non-whitespace characters',
    ])
    expect(titleErrors('Fix it!')).toEqual(['$.title: generic placeholder "Fix it!" is not allowed'])
    expect(titleErrors('a b c')).toEqual(['$.title: needs at least 5 non-whitespace characters'])
    expect(titleErrors('')).toEqual(['$.title: must not be empty'])
    expect(titleErrors('x'.repeat(91))).toEqual(['$.title: 91 chars exceeds the 90-char limit'])
    expect(titleErrors('x'.repeat(90))).toEqual([])
    expect(titleErrors('Add CSV\nexport')).toEqual(['$.title: must be one line with no control characters'])
    expect(titleErrors(' Add CSV export')).toEqual(['$.title: has leading or trailing whitespace'])
    expect(titleErrors(7)).toEqual(['$.title: expected string, got number'])
  })

  it('rejects a haiku task with edit_targets', () => {
    expect(errorsOf(validateTaskPacket({ ...sonnetTask, tier: 'haiku' }))).toEqual(['$.edit_targets: must be empty for tier "haiku" (read-only), got 1'])
    expect(validateTaskPacket({ ...sonnetTask, tier: 'haiku', edit_targets: [], verify_cmd: '' }).ok).toBe(true)
  })

  it('requires verify_cmd for sonnet', () => {
    expect(errorsOf(validateTaskPacket({ ...sonnetTask, verify_cmd: ' ' }))).toEqual(['$.verify_cmd: must not be empty for tier "sonnet"'])
  })

  it('allows ranges in read_only_refs but not in edit_targets', () => {
    expect(errorsOf(validateTaskPacket({ ...sonnetTask, edit_targets: ['src/export/csv.ts:1-9'] }))).toEqual([
      '$.edit_targets[0]: line range is not allowed here',
    ])
  })

  it('rejects a self-dependency, bad ids and unknown tiers', () => {
    const errors = errorsOf(
      validateTaskPacket({ ...sonnetTask, depends_on: ['T1'], satisfies_outcomes: ['INV-1'], tier: 'opus', receipt_hash: 'x' }),
    )
    expect(issuesOf(errors)).toContainEqual({ path: '$.depends_on', kind: 'self-dependency', value: 'T1' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.satisfies_outcomes[0]', kind: 'bad-id', value: 'INV-1', prefix: 'OC' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.tier', kind: 'enum', allowed: ['haiku', 'sonnet'], got: 'opus' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.receipt_hash', kind: 'bad-hash', value: 'x' })
  })
})

describe('ResultPacket', () => {
  const notRun = { cmd: '', exit_code: null, passed: false, summary: 'not run' }

  it('accepts a DONE result', () => {
    expect(validateResultPacket(doneResult).ok).toBe(true)
  })

  it('rejects NEED_CONTEXT without missing_files', () => {
    expect(errorsOf(validateResultPacket({ ...doneResult, status: 'NEED_CONTEXT', verify: notRun }))).toEqual([
      '$.missing_files: must be a non-empty list when status is "NEED_CONTEXT"',
    ])
    expect(validateResultPacket({ ...doneResult, status: 'NEED_CONTEXT', missing_files: ['src/billing/api.ts:1-30'], verify: notRun }).ok).toBe(true)
  })

  it('rejects DONE with a failed verify, and DONE with changes but no commit', () => {
    expect(errorsOf(validateResultPacket({ ...doneResult, verify: { ...doneResult.verify, exit_code: 1, passed: false } }))).toEqual([
      '$.verify.passed: must be true when status is "DONE"',
    ])
    const { commit: _commit, ...noCommit } = doneResult
    expect(errorsOf(validateResultPacket(noCommit))).toEqual(['$.commit: required when status is "DONE" and files_changed is non-empty'])
  })

  it('rejects a passed verify that contradicts its exit code', () => {
    expect(errorsOf(validateResultPacket({ ...doneResult, verify: { ...doneResult.verify, exit_code: 2 } }))).toEqual([
      '$.verify.passed: true contradicts exit_code 2',
    ])
  })

  it('caps notes at 600 chars / 150 tokens', () => {
    expect(validateResultPacket({ ...doneResult, notes: 'n'.repeat(600) }).ok).toBe(true)
    expect(errorsOf(validateResultPacket({ ...doneResult, notes: 'n'.repeat(601) }))).toEqual([
      '$.notes: 601 chars (~151 tokens) exceeds the 600-char / 150-token cap',
    ])
  })
})

describe('ReviewPacket and computeEffectiveReviewVerdict', () => {
  const required = requiredAnchorIds(anchor as never)

  it('passes a clean review', () => {
    expect(validateReviewPacket(passingReview).ok).toBe(true)
    expect(computeEffectiveReviewVerdict(passingReview, required)).toBe('PASS')
  })

  it('overrides a PASS when a required id is UNPROVEN', () => {
    const review = clone(passingReview)
    review.proof_matrix[1]!.status = 'UNPROVEN'
    expect(review.verdict).toBe('PASS')
    expect(computeEffectiveReviewVerdict(review, required)).toBe('FAIL')
    expect(reviewFailureReasons(review, required)).toEqual(['PR-2: UNPROVEN in proof_matrix'])
  })

  it('overrides a PASS when a required id is missing or FAIL', () => {
    const review = clone(passingReview)
    review.invariant_matrix = []
    review.outcome_matrix[1]!.status = 'FAIL'
    expect(computeEffectiveReviewVerdict(review, required)).toBe('FAIL')
    expect(reviewFailureReasons(review, required)).toEqual(['OC-2: FAIL in outcome_matrix', 'INV-1: missing from invariant_matrix'])
  })

  it('fails on the reviewer FAIL, on no required ids, and on a non-required FAIL entry', () => {
    expect(computeEffectiveReviewVerdict({ ...passingReview, verdict: 'FAIL' }, required)).toBe('FAIL')
    expect(computeEffectiveReviewVerdict(passingReview, [])).toBe('FAIL')
    const extra = clone(passingReview)
    extra.outcome_matrix.push({ id: 'OC-9', status: 'FAIL', evidence: 'regressed' })
    expect(computeEffectiveReviewVerdict(extra, required)).toBe('FAIL')
  })

  it('validates matrices and fixes', () => {
    const errors = errorsOf(
      validateReviewPacket({ ...passingReview, verdict: 'FAIL', outcome_matrix: [{ id: 'INV-1', status: 'MAYBE', evidence: '' }], fixes: [] }),
    )
    expect(issuesOf(errors)).toContainEqual({ path: '$.outcome_matrix[0].id', kind: 'bad-id', value: 'INV-1', prefix: 'OC' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.outcome_matrix[0].status', kind: 'enum', allowed: ['PASS', 'FAIL', 'UNPROVEN'], got: 'MAYBE' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.outcome_matrix[0].evidence', kind: 'empty' })
    expect(issuesOf(errors)).toContainEqual({ path: '$.fixes', kind: 'fix-required', verdict: 'FAIL' })
    expect(
      errorsOf(validateReviewPacket({ ...passingReview, fixes: [{ outcome_id: 'OC-1', file: '../x.ts', line: 0, issue: 'quoting', required_fix: 'todo' }] })),
    ).toEqual([
      '$.fixes[0].file: path contains a parent traversal (..)',
      '$.fixes[0].line: must be >= 1, got 0',
      '$.fixes[0].required_fix: generic placeholder "todo" is not allowed',
    ])
  })
})

describe('TaskProgressRecord', () => {
  it('accepts a live record', () => {
    expect(
      errorsOf(validateTaskProgressRecord(task('T1', 1, { status: 'ACTIVE', current_action: 'editing', current_file: 'src/export/csv.ts:1-40', turn: 2, step_context_tokens: 50_000, peak_step_context_tokens: 61_000 }))),
    ).toEqual([])
  })

  it('rejects broken progress invariants', () => {
    const errors = errorsOf(
      validateTaskProgressRecord({
        ...task('T1', 0, { title: 'tbd', turn: 5, step_context_tokens: 9, peak_step_context_tokens: 8, depends_on: ['T1'], status: 'RUNNING' as never }),
        current_file: '/abs.ts',
      }),
    )
    expect(errors).toEqual([
      '$.title: generic placeholder "tbd" is not allowed',
      '$.title: needs at least 5 non-whitespace characters',
      '$.wave: must be >= 1, got 0',
      '$.depends_on: must not contain the task\'s own id "T1"',
      '$.status: expected one of "QUEUED" | "ACTIVE" | "VERIFYING" | "DONE" | "FIXING" | "SOFT_CAPPED" | "HARD_CAPPED" | "NEED_CONTEXT" | "FAILED" | "ABORTED", got "RUNNING"',
      '$.current_file: path is absolute',
      '$.turn: 5 exceeds max_turns 4',
      '$.peak_step_context_tokens: 8 is below step_context_tokens 9',
    ])
  })
})

describe('AgentTokenLedgerEntry', () => {
  const entry = (): AgentTokenLedgerEntry =>
    upsertAgentLedgerUsage([], reconciled({ step_context_tokens: 66_000, turn: 3 }, { 'claude-haiku-5-5': sdk(1_600, 39_000, 40_500, 520) }))[0]!

  it('accepts an entry the ledger produced', () => {
    expect(entry()).toMatchObject({ total_tokens: 81_620, cap_status: 'WARN', accounting_source: 'RECONCILED_MODEL_USAGE' })
    expect(errorsOf(validateAgentTokenLedgerEntry(entry()))).toEqual([])
  })

  it('rejects a total that is not the sum of its four token fields', () => {
    expect(errorsOf(validateAgentTokenLedgerEntry({ ...entry(), total_tokens: 81_621 }))).toEqual([
      '$.total_tokens: 81621 != fresh_input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens = 81620',
    ])
  })

  it('rejects negative, fractional and unsafe token counts', () => {
    expect(issuesOf(errorsOf(validateAgentTokenLedgerEntry({ ...entry(), output_tokens: -1 })))).toContainEqual({ path: '$.output_tokens', kind: 'min', min: 0, got: -1 })
    expect(issuesOf(errorsOf(validateAgentTokenLedgerEntry({ ...entry(), output_tokens: 1.5 })))).toContainEqual({ path: '$.output_tokens', kind: 'type', expected: 'integer', got: 'number' })
    expect(issuesOf(errorsOf(validateAgentTokenLedgerEntry({ ...entry(), total_tokens: Number.MAX_SAFE_INTEGER + 2 })))).toContainEqual({ path: '$.total_tokens', kind: 'type', expected: 'integer', got: 'number' })
  })

  it('rejects inconsistent cap status, role/tier, accounting and lifecycle', () => {
    expect(errorsOf(validateAgentTokenLedgerEntry({ ...entry(), cap_status: 'OK' }))).toEqual([
      '$.cap_status: "OK" contradicts peak 66000 (expected "WARN")',
    ])
    expect(issuesOf(errorsOf(validateAgentTokenLedgerEntry({ ...entry(), tier: 'opus_reviewer' })))).toContainEqual({ path: '$.tier', kind: 'tier-role', tier: 'opus_reviewer', role: 'worker' })
    expect(errorsOf(validateAgentTokenLedgerEntry({ ...entry(), accounting_source: 'LIVE_STREAM_ESTIMATE' }))).toEqual([
      '$.accounting_source: "LIVE_STREAM_ESTIMATE" cannot carry lifecycle_status "DONE"',
    ])
    const { finished_at: _finished, ...open } = entry()
    expect(errorsOf(validateAgentTokenLedgerEntry(open))).toEqual(['$.finished_at: required once lifecycle_status is "DONE"'])
    const { task_id: _task, ...noTask } = entry()
    expect(errorsOf(validateAgentTokenLedgerEntry(noTask))).toEqual(['$.task_id: required for role "worker"'])
  })

  it('rejects auxiliary buckets that name the primary model or exceed the totals', () => {
    const bad = { ...entry(), auxiliary_by_model: { 'claude-haiku-5-5': counts(1, 0, 0, 0), 'claude-sonnet-5-5': counts(5_000, 0, 0, 0) } }
    expect(errorsOf(validateAgentTokenLedgerEntry(bad))).toEqual([
      '$.auxiliary_by_model["claude-haiku-5-5"]: the primary model is not auxiliary',
      '$.auxiliary_by_model: auxiliary fresh_input_tokens 5001 exceeds the entry\'s 1600',
    ])
  })
})

describe('BoardState', () => {
  const ledger = upsertAgentLedgerUsage(
    upsertAgentLedgerUsage([], reconciled({ step_context_tokens: 41_000, turn: 3 }, { 'claude-haiku-5-5': sdk(1_600, 39_000, 40_500, 520) })),
    usage({ agent_run_id: 'w2-T2', task_id: 'T2', wave: 2, task_title: 'Build the T2 part of CSV export' }),
  )
  const board = {
    schema_version: 1,
    mission,
    base_branch: 'main',
    base_commit: 'abc1234',
    staging_branch: 'cswarm/csv-export',
    supervisor_pid: 4242,
    started_at: AT,
    updated_at: '2026-12-09T10:05:00.123Z',
    outcome_anchor: anchor,
    wave_number: 2,
    total_waves: 2,
    status: 'RUNNING',
    waves: [
      { wave_number: 1, phase: 'MERGED', task_ids: ['T1'], review_cycles: 1, reviewer_id: 'r1', review_verdict: 'PASS', verify_passed: true, merged_commit: 'abc1234' },
      { wave_number: 2, phase: 'CODING', task_ids: ['T2'], review_cycles: 0, reviewer_id: 'r2' },
    ],
    tasks: {
      T1: task('T1', 1, { status: 'DONE', turn: 3, step_context_tokens: 41_000, peak_step_context_tokens: 66_000 }),
      T2: task('T2', 2, { status: 'ACTIVE', depends_on: ['T1'], turn: 1, current_action: 'reading', step_context_tokens: 40_000, peak_step_context_tokens: 40_000 }),
    },
    agent_ledger: ledger,
    deterministic_zero_token_steps: 3,
    completed_commits: ['abc1234'],
    decisions: [{ at: AT, by: 'user', decision: 'approved csv-export' }],
    review_cycles: 1,
  }

  it('accepts a consistent board with progress and the ledger', () => {
    expect(errorsOf(validateBoardState(board))).toEqual([])
  })

  it('rejects broken cross-references and invariants', () => {
    const bad = clone(board) as Record<string, unknown>
    bad.schema_version = 2
    bad.staging_branch = 'main'
    bad.updated_at = '2026-12-09T09:00:00Z'
    bad.outcome_anchor = { ...anchor, anchor_hash: HASH2 }
    bad.deterministic_zero_token_steps = -1
    const errors = errorsOf(validateBoardState(bad))
    expect(errors).toEqual(
      expect.arrayContaining([
        '$.schema_version: expected 1, got 2',
        '$.staging_branch: must differ from base_branch',
        '$.updated_at: is earlier than started_at',
        '$.outcome_anchor.anchor_hash: differs from $.mission.outcome_anchor.anchor_hash',
        '$.deterministic_zero_token_steps: must be >= 0, got -1',
      ]),
    )
  })

  it('rejects wave and task plans that do not line up', () => {
    const bad = clone(board)
    bad.waves[0] = { wave_number: 1, phase: 'REVIEWING', task_ids: ['T1', 'T2', 'T9'], review_cycles: 1, reviewer_id: 'r1', merged_commit: 'abc1234' } as never
    bad.tasks.T2 = { ...bad.tasks.T2, wave: 1 }
    expect(errorsOf(validateBoardState(bad))).toEqual([
      '$.waves[0].merged_commit: only a MERGED wave has one',
      '$.waves[0].phase: wave 1 precedes current wave 2 and must be "MERGED", got "REVIEWING"',
      '$.waves[0].task_ids[2]: unknown task "T9"',
      '$.waves[1].task_ids[0]: task "T2" is already in $.waves[0]',
      '$.tasks["T2"].depends_on[0]: "T1" is in wave 1, not before wave 1',
    ])
  })

  it('refuses a MERGED wave without a PASS review, passed proofs and a merge commit', () => {
    const bad = clone(board)
    bad.waves[0] = { wave_number: 1, phase: 'MERGED', task_ids: ['T1'], review_cycles: 2, reviewer_id: 'r1', review_verdict: 'FAIL' } as never
    expect(errorsOf(validateBoardState(bad))).toEqual([
      '$.waves[0].review_verdict: must be "PASS" when phase is "MERGED"',
      '$.waves[0].verify_passed: must be true when phase is "MERGED"',
      '$.waves[0].merged_commit: required when phase is "MERGED"',
    ])
  })

  it('rejects ledger duplicates, unknown tasks and a task stored under the wrong key', () => {
    const bad = clone(board)
    bad.agent_ledger = [ledger[0]!, ledger[0]!, { ...ledger[1]!, task_id: 'T7' }]
    bad.tasks = { T1: bad.tasks.T1, T2: { ...bad.tasks.T2, task_id: 'T3' } } as never
    expect(errorsOf(validateBoardState(bad))).toEqual([
      '$.tasks["T2"].task_id: "T3" differs from its key',
      '$.agent_ledger[1].agent_run_id: duplicate "w1-T1" (also at $.agent_ledger[0])',
      '$.agent_ledger[2].task_id: unknown task "T7"',
    ])
  })
})

describe('BudgetPolicy and BudgetReceipt', () => {
  it('validates the shipped budget-policy.json and its exact reserve math', () => {
    expect(errorsOf(validateBudgetPolicy(policy))).toEqual([])
    expect(policy.haiku.dynamicReserve).toBe(4 * (2048 + 2000) + 4000)
    expect(policy.haiku.dynamicReserve).toBe(20_192)
    expect(policy.haiku.maxInitial).toBe(59_808)
    expect(policy.sonnet.dynamicReserve).toBe(8 * (6144 + 2000) + 8000)
    expect(policy.sonnet.dynamicReserve).toBe(73_152)
    expect(policy.sonnet.maxInitial).toBe(46_848)
    expect([policy.haiku.model, policy.sonnet.model, policy.opus_orchestrator.model, policy.opus_reviewer.model, policy.scout.model]).toEqual([
      'claude-haiku-5-5',
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-opus-5-5',
      'claude-haiku-5-5',
    ])
    expect(policy.opus_reviewer.maxReviewCycles).toBe(2)
    expect(policy.scout).toMatchObject({ hardCap: 40_000, maxTurns: 2, maxOutputTokens: 300 })
  })

  it('keeps the UI default caps in step with the policy', () => {
    expect(DEFAULT_CAPS.haiku).toEqual({ softCap: policy.haiku.softCap, hardCap: policy.haiku.hardCap })
    expect(DEFAULT_CAPS.sonnet).toEqual({ softCap: policy.sonnet.softCap, hardCap: policy.sonnet.hardCap })
    expect(DEFAULT_CAPS.opus).toEqual({ softCap: policy.opus_orchestrator.softCap, hardCap: policy.opus_orchestrator.hardCap })
  })

  it('rejects broken invariants', () => {
    const bad = clone(policy)
    bad.haiku.softCap = 96_000
    bad.haiku.hardCap = 100_000
    bad.sonnet.dynamicReserve = 70_000
    const errors = errorsOf(validateBudgetPolicy(bad))
    expect(errors).toEqual(
      expect.arrayContaining([
        '$.haiku.hardCap: 100000 must be < 100000',
        '$.haiku.maxInitial: 59808 != softCap - dynamicReserve = 75808',
        '$.sonnet.dynamicReserve: 70000 - extraReadBudget must be n * (maxTurnOutput + maxToolResultPerTurn) for a whole n in 1..maxTurns (40)',
        '$.sonnet.maxInitial: 46848 != softCap - dynamicReserve = 50000',
      ]),
    )
    const capped = clone(policy)
    capped.opus_reviewer.softCap = 150_000
    expect(errorsOf(validateBudgetPolicy(capped))).toEqual(['$.opus_reviewer.softCap: 150000 must be < hardCap 150000'])
  })

  it('checks receipt arithmetic against the policy', () => {
    const measurement = {
      receipt_version: 1,
      spec_card_sha256: 'none',
      verdict: 'ADMIT',
      tier: 'haiku',
      model: 'claude-haiku-5-5',
      git_head: 'a'.repeat(40),
      source: 'working_tree',
      policy_hash: HASH,
      manifest: { tier: 'haiku', read_only_refs: ['src/a.ts'], edit_targets: [], contract: 'Summarize the parser', verify_cmd: '' },
      measurement_mode: 'pessimistic_fallback',
      fallback_reason: '--offline-fallback was passed',
      base_prompt_tokens: 4_000,
      injected_bytes: 111_616,
      measured_initial: 59_808,
      dynamic_reserve: 20_192,
      max_initial_allowed: 59_808,
      worst_case_tokens: 80_000,
      soft_cap: 80_000,
      hard_cap: 95_000,
      largest_first_breakdown: [{ kind: 'read_only_ref', spec: 'src/a.ts', bytes: 111_616, tokens: 55_808 }],
      new_edit_targets: [],
      assumed_upstream_creations: [],
      unlisted_imports: [],
      warnings: [],
    }
    expect(errorsOf(validateBudgetReceipt({ ...measurement, receipt_hash: HASH }, policy))).toEqual([])
    expect(errorsOf(validateBudgetMeasurement(measurement, policy))).toEqual([])
    const over = { ...measurement, injected_bytes: 111_618, measured_initial: 59_809, worst_case_tokens: 80_001, largest_first_breakdown: [{ kind: 'read_only_ref', spec: 'src/a.ts', bytes: 111_618, tokens: 55_809 }] }
    expect(errorsOf(validateBudgetMeasurement(over))).toEqual(['$.verdict: "ADMIT" contradicts 59809 > 59808'])
    expect(errorsOf(validateBudgetMeasurement({ ...over, verdict: 'MUST_SPLIT', over_by: 1 }))).toEqual([])
    expect(errorsOf(validateBudgetReceipt({ ...over, verdict: 'MUST_SPLIT', over_by: 1, receipt_hash: HASH }))).toEqual(
      expect.arrayContaining(['$.over_by: unknown field', '$.verdict: a receipt must be "ADMIT", got "MUST_SPLIT"']),
    )
    expect(errorsOf(validateBudgetReceipt({ ...measurement, model: 'claude-sonnet-5-5', receipt_hash: HASH }, policy))).toEqual([
      '$.model: "claude-sonnet-5-5" differs from the haiku policy\'s "claude-haiku-5-5"',
    ])
  })
})

describe('SwarmEvent and telemetry', () => {
  it('keeps step context (gating) apart from cumulative billing', () => {
    expect(stepContextTokens({ input_tokens: 2, cache_read_input_tokens: 11_877, cache_creation_input_tokens: 6_721 })).toBe(18_600)
    expect(cumulativeBilledFromModelUsage({ 'claude-haiku-5-5': { ...sdk(1_178, 0, 17_951, 24), costUSD: 0.00372 } })).toEqual({
      cumulative_billed_input_tokens: 1_178,
      cumulative_billed_output_tokens: 24,
      cumulative_cache_read_input_tokens: 0,
      cumulative_cache_creation_input_tokens: 17_951,
      cost_usd: 0.00372,
    })
  })

  it('accepts each event type, and each AGENT_USAGE accounting source', () => {
    const ok: unknown[] = [
      { type: 'PROGRESS', at: AT, mission_id: MISSION_ID, wave_number: 1, message: 'T1 running', wave_phase: 'CODING', task: task('T1', 1, { status: 'ACTIVE' }) },
      {
        type: 'PROGRESS',
        at: AT,
        mission_id: MISSION_ID,
        wave_number: 0,
        message: 'plan',
        plan: plan([['T1'], ['T2']], [task('T1', 1), task('T2', 2, { depends_on: ['T1'] })]),
        anchor_progress: { oc: { done: 0, total: 2 }, inv: { done: 0, total: 1 }, pr: { done: 0, total: 2 } },
        deterministic_steps: 4,
      },
      { type: 'WAVE_ROLLOVER', at: AT, mission_id: MISSION_ID, from_wave: 1, to_wave: 2, total_waves: 3 },
      usage(),
      reconciled({}, { 'claude-haiku-5-5': sdk(1, 2, 3, 4) }),
      usage({ accounting_source: 'PARTIAL_ON_ABORT', lifecycle_status: 'HARD_CAPPED', step_context_tokens: 95_500 }),
      orchestrator(),
      { type: 'BLOCKED', at: AT, mission_id: MISSION_ID, reason: 'merge conflict in csv.ts' },
      { type: 'NEEDS_USER', at: AT, mission_id: MISSION_ID, question: 'Keep the old export?' },
      { type: 'DONE', at: AT, mission_id: MISSION_ID, staging_branch: 'cswarm/csv-export', commits: ['abc1234'], summary: 'Done.', outcomes_proven: 2, outcomes_total: 2 },
    ]
    for (const event of ok) expect(errorsOf(validateSwarmEvent(event))).toEqual([])
  })

  it('rejects AGENT_USAGE payloads that would double-count or mislabel tokens', () => {
    const { delta: _delta, ...noDelta } = usage()
    expect(errorsOf(validateSwarmEvent(noDelta))).toEqual(['$.delta: required when accounting_source is "LIVE_STREAM_ESTIMATE"'])
    expect(errorsOf(validateSwarmEvent({ ...reconciled({}, { 'claude-sonnet-5-5': sdk(1, 2, 3, 4) }), delta: counts(1, 0, 0, 0) }))).toEqual([
      '$.model_usage: has no entry for primary_model "claude-haiku-5-5"',
      '$.delta: "RECONCILED_MODEL_USAGE" replaces estimates and carries no delta',
    ])
    expect(errorsOf(validateSwarmEvent(usage({ accounting_source: 'PARTIAL_ON_ABORT', lifecycle_status: 'DONE' })))).toEqual([
      '$.accounting_source: "PARTIAL_ON_ABORT" cannot carry lifecycle_status "DONE"',
    ])
    expect(errorsOf(validateSwarmEvent(usage({ lifecycle_status: 'DONE' })))).toEqual([
      '$.accounting_source: "LIVE_STREAM_ESTIMATE" cannot carry lifecycle_status "DONE"',
    ])
    expect(errorsOf(validateSwarmEvent(usage({ task_id: undefined })))).toEqual(['$.task_id: required for role "worker"'])
    expect(errorsOf(validateSwarmEvent(usage({ tier: 'opus_orchestrator' })))).toEqual(['$.tier: "opus_orchestrator" is not a tier for role "worker"'])
    expect(errorsOf(validateSwarmEvent(usage({ delta: counts(-1, 0, 0, 0) })))).toEqual(['$.delta.fresh_input_tokens: must be >= 0, got -1'])
  })

  it('rejects PROGRESS sad paths', () => {
    expect(errorsOf(validateSwarmEvent({ type: 'PROGRESS', at: AT, mission_id: MISSION_ID, wave_number: 2, message: 'x', task: task('T1', 1) }))).toEqual([
      '$.task.wave: 1 differs from wave_number 2',
    ])
    expect(errorsOf(validateSwarmEvent({ type: 'PROGRESS', at: AT, mission_id: MISSION_ID, wave_number: 0, message: 'x', wave_phase: 'CODING' }))).toEqual([
      '$.wave_phase: needs a wave_number of at least 1',
    ])
    const samewave = plan([['T1', 'T2']], [task('T1', 1), task('T2', 1, { depends_on: ['T1'] })])
    expect(errorsOf(validateSwarmEvent({ type: 'PROGRESS', at: AT, mission_id: MISSION_ID, wave_number: 0, message: 'x', plan: samewave }))).toEqual([
      '$.plan.tasks[1].depends_on[0]: "T1" is in wave 1, not before wave 1',
    ])
  })

  it('rejects other event sad paths', () => {
    expect(errorsOf(validateSwarmEvent({ type: 'NOPE' }))).toEqual([
      '$.type: expected one of "PROGRESS" | "WAVE_ROLLOVER" | "AGENT_USAGE" | "BLOCKED" | "NEEDS_USER" | "DONE", got "NOPE"',
    ])
    expect(errorsOf(validateSwarmEvent({ type: 'WAVE_ROLLOVER', at: AT, mission_id: MISSION_ID, from_wave: 1, to_wave: 3, total_waves: 2 }))).toEqual([
      '$.to_wave: expected 2, got 3',
      '$.to_wave: 3 exceeds total_waves 2',
    ])
    expect(errorsOf(validateSwarmEvent({ type: 'BLOCKED', at: 'yesterday', mission_id: MISSION_ID, reason: 'x', extra: 1 }))).toEqual([
      '$.extra: unknown field',
      '$.at: "yesterday" is not a valid ISO-8601 timestamp',
    ])
  })
})

// ---------------------------------------------------------------------------------------------

describe('whole-run token ledger', () => {
  it('reconciles LIVE_STREAM_ESTIMATE into RECONCILED_MODEL_USAGE with zero double-counting, keeping the peak', () => {
    let ledger = upsertAgentLedgerUsage([], usage({ turn: 1, step_context_tokens: 40_000, delta: counts(1_000, 0, 39_000, 200) }))
    ledger = upsertAgentLedgerUsage(ledger, usage({ turn: 2, step_context_tokens: 66_000, delta: counts(500, 39_000, 1_500, 300) }))
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toMatchObject({
      fresh_input_tokens: 1_500,
      cache_read_input_tokens: 39_000,
      cache_creation_input_tokens: 40_500,
      output_tokens: 500,
      total_tokens: 81_500,
      peak_step_context_tokens: 66_000,
      cap_status: 'WARN',
      accounting_source: 'LIVE_STREAM_ESTIMATE',
      lifecycle_status: 'ACTIVE',
    })
    expect(ledger[0]?.finished_at).toBeUndefined()

    const modelUsage = { 'claude-haiku-5-5': sdk(1_600, 39_000, 40_500, 520) }
    ledger = upsertAgentLedgerUsage(ledger, reconciled({ turn: 3, step_context_tokens: 41_000 }, modelUsage))
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toEqual({
      agent_run_id: 'w1-T1',
      role: 'worker',
      wave: 1,
      task_id: 'T1',
      task_title: 'Build the T1 part of CSV export',
      tier: 'haiku',
      primary_model: 'claude-haiku-5-5',
      turns_completed: 3,
      max_turns: 4,
      peak_step_context_tokens: 66_000,
      soft_cap: 80_000,
      hard_cap: 95_000,
      cap_status: 'WARN',
      fresh_input_tokens: 1_600,
      cache_read_input_tokens: 39_000,
      cache_creation_input_tokens: 40_500,
      output_tokens: 520,
      total_tokens: sumSdk(modelUsage),
      accounting_source: 'RECONCILED_MODEL_USAGE',
      lifecycle_status: 'DONE',
      started_at: AT,
      finished_at: AT2,
    })
    expect(ledger[0]?.total_tokens).toBe(81_620) // not 81,500 + 81,620
    expect(errorsOf(validateAgentTokenLedgerEntry(ledger[0]))).toEqual([])

    // A late estimate after the reconcile is stale: nothing changes. A repeated reconcile is idempotent.
    expect(upsertAgentLedgerUsage(ledger, usage({ turn: 3, delta: counts(100, 0, 0, 10) }))).toEqual(ledger)
    expect(upsertAgentLedgerUsage(ledger, reconciled({ turn: 3, step_context_tokens: 41_000 }, modelUsage))).toEqual(ledger)
  })

  it('keeps PARTIAL_ON_ABORT tokens when a worker hits the 95k hard cap', () => {
    let ledger = upsertAgentLedgerUsage([], usage({ turn: 3, step_context_tokens: 90_000, delta: counts(2_000, 60_000, 28_000, 900) }))
    ledger = upsertAgentLedgerUsage(
      ledger,
      usage({ turn: 3, step_context_tokens: 95_500, accounting_source: 'PARTIAL_ON_ABORT', lifecycle_status: 'HARD_CAPPED', at: AT2, delta: counts(0, 0, 0, 150) }),
    )
    expect(ledger[0]).toMatchObject({
      total_tokens: 2_000 + 60_000 + 28_000 + 900 + 150,
      output_tokens: 1_050,
      peak_step_context_tokens: 95_500,
      cap_status: 'HARD_CAPPED',
      accounting_source: 'PARTIAL_ON_ABORT',
      lifecycle_status: 'HARD_CAPPED',
      finished_at: AT2,
    })
    expect(errorsOf(validateAgentTokenLedgerEntry(ledger[0]))).toEqual([])
    // Stragglers from the killed stream are dropped; a later authoritative result still replaces.
    expect(upsertAgentLedgerUsage(ledger, usage({ delta: counts(5, 5, 5, 5) }))).toEqual(ledger)
    const fixed = upsertAgentLedgerUsage(ledger, reconciled({ lifecycle_status: 'HARD_CAPPED', step_context_tokens: 95_500 }, { 'claude-haiku-5-5': sdk(2_010, 60_000, 28_000, 1_100) }))
    expect(fixed[0]).toMatchObject({ total_tokens: 91_110, accounting_source: 'RECONCILED_MODEL_USAGE', peak_step_context_tokens: 95_500 })
  })

  it('keeps PARTIAL_ON_ABORT tokens for agents still live at /swarm-abort', () => {
    let state = run([ev(usage({ delta: counts(3_000, 0, 37_000, 400) })), ev(orchestrator({ delta: counts(5_000, 0, 20_000, 800) }))], running())
    expect(state.activeAgents.map(agent => agent.agentRunId)).toEqual(['w1-T1', 'o1'])
    state = run([{ type: 'ABORT_COMMAND' }, { type: 'ABORT_COMPLETED', at: AT2 }], state)
    expect(state.phase).toBe('ABORTED')
    expect(state.activeAgents).toEqual([])
    expect(state.agentLedger.map(entry => [entry.agent_run_id, entry.total_tokens, entry.accounting_source, entry.lifecycle_status, entry.finished_at])).toEqual([
      ['w1-T1', 40_400, 'PARTIAL_ON_ABORT', 'ABORTED', AT2],
      ['o1', 25_800, 'PARTIAL_ON_ABORT', 'ABORTED', AT2],
    ])
    for (const entry of state.agentLedger) expect(errorsOf(validateAgentTokenLedgerEntry(entry))).toEqual([])
    expect(state.tasksByWave['1']?.map(item => item.status)).toEqual(['ABORTED', 'ABORTED'])
    // v0.1.16: ABORTED is the person's move: no status line (only the fixture's open scout would show).
    expect(formatStatusLine({ ...state, scouting: false })).toBeUndefined()
  })

  it('sums 100% of a multi-model modelUsage (Sonnet worker + auxiliary Haiku call)', () => {
    const modelUsage = {
      'claude-sonnet-5-5': sdk(3_000, 50_000, 20_000, 4_000),
      'claude-haiku-5-5': sdk(1_178, 0, 17_951, 24),
    }
    const ledger = upsertAgentLedgerUsage(
      [],
      reconciled(
        { agent_run_id: 'w-s1', tier: 'sonnet', primary_model: 'claude-sonnet-5-5', soft_cap: 120_000, hard_cap: 150_000, max_turns: 8, step_context_tokens: 73_000 },
        modelUsage,
      ),
    )
    const entry = ledger[0]!
    expect(entry).toMatchObject({
      fresh_input_tokens: 4_178,
      cache_read_input_tokens: 50_000,
      cache_creation_input_tokens: 37_951,
      output_tokens: 4_024,
      total_tokens: sumSdk(modelUsage),
      auxiliary_by_model: { 'claude-haiku-5-5': counts(1_178, 0, 17_951, 24) },
      cap_status: 'OK',
    })
    expect(entry.total_tokens).toBe(96_153)
    expect(errorsOf(validateAgentTokenLedgerEntry(entry))).toEqual([])
    const summary = computeRunTokenSummary(ledger, 0)
    expect(summary.grandTotal).toBe(sumSdk(modelUsage))
    expect(summary.byTier.sonnet).toMatchObject({ agents: 1, total: 96_153, sharePercent: 100 })
    expect(summary.byTier.haiku).toMatchObject({ agents: 0, total: 0, sharePercent: 0 })
  })

  it('preserves every wave-1 worker, reviewer and rolled-over orchestrator across the rollover', () => {
    let state = run(
      [
        ev(orchestrator()),
        ev(usage()),
        ev(usage({ agent_run_id: 'w2-T2', task_id: 'T2', task_title: 'Build the T2 part of CSV export' })),
      ],
      running(),
    )
    expect(state.activeAgents).toHaveLength(3)
    state = run(
      [
        ev(reconciled({}, { 'claude-haiku-5-5': sdk(1_000, 0, 39_000, 200) })),
        ev(reconciled({ agent_run_id: 'w2-T2', task_id: 'T2', task_title: 'Build the T2 part of CSV export' }, { 'claude-haiku-5-5': sdk(900, 0, 30_000, 100) })),
        ev(usage({ agent_run_id: 'r1', role: 'reviewer', tier: 'opus_reviewer', primary_model: 'claude-opus-5-5', task_id: undefined, task_title: 'Review wave 1', max_turns: undefined, soft_cap: 120_000, hard_cap: 150_000 })),
        ev(reconciled({ agent_run_id: 'r1', role: 'reviewer', tier: 'opus_reviewer', primary_model: 'claude-opus-5-5', task_id: undefined, task_title: 'Review wave 1', max_turns: undefined, soft_cap: 120_000, hard_cap: 150_000 }, { 'claude-opus-5-5': sdk(2_000, 30_000, 10_000, 1_500) })),
        ev(reconciled({ agent_run_id: 'o1', role: 'orchestrator', tier: 'opus_orchestrator', primary_model: 'claude-opus-5-5', task_id: undefined, task_title: 'Orchestrate wave 1', max_turns: undefined, soft_cap: 120_000, hard_cap: 150_000, lifecycle_status: 'RETIRED' }, { 'claude-opus-5-5': sdk(6_000, 80_000, 20_000, 3_000) })),
      ],
      state,
    )
    const waveOne = clone(state.agentLedger)
    expect(waveOne.map(entry => [entry.agent_run_id, entry.lifecycle_status])).toEqual([
      ['o1', 'RETIRED'],
      ['w1-T1', 'DONE'],
      ['w2-T2', 'DONE'],
      ['r1', 'DONE'],
    ])

    state = run([ev({ type: 'WAVE_ROLLOVER', at: AT2, mission_id: MISSION_ID, from_wave: 1, to_wave: 2, total_waves: 2 })], state)
    expect(state).toMatchObject({ phase: 'WAVE_ROLLOVER', currentWave: 2, activeAgents: [] })
    expect(state.agentLedger).toEqual(waveOne)

    state = run(
      [
        ev(orchestrator({ agent_run_id: 'o2', wave: 2, task_title: 'Orchestrate wave 2' })),
        ev(usage({ agent_run_id: 'w3-T3', wave: 2, task_id: 'T3', task_title: 'Build the T3 part of CSV export' })),
      ],
      state,
    )
    expect(state.agentLedger).toHaveLength(6)
    expect(state.agentLedger.slice(0, 4)).toEqual(waveOne)
    expect(state.agentLedger.map(entry => entry.agent_run_id)).toEqual(['o1', 'w1-T1', 'w2-T2', 'r1', 'o2', 'w3-T3'])
    expect(state.activeAgents.map(agent => agent.agentRunId)).toEqual(['o2', 'w3-T3'])
    for (const entry of state.agentLedger) expect(errorsOf(validateAgentTokenLedgerEntry(entry))).toEqual([])
    const summary = computeRunTokenSummary(state.agentLedger, 0)
    expect(summary.agents).toBe(6)
    expect(summary.byTier.opus.agents).toBe(3)
    expect(summary.byTier.haiku.agents).toBe(3)
    expect(summary.grandTotal).toBe(state.agentLedger.reduce((total, entry) => total + entry.total_tokens, 0))
  })

  it('refuses an event that contradicts an agent run\'s identity', () => {
    const ledger = upsertAgentLedgerUsage([], usage())
    expect(upsertAgentLedgerUsage(ledger, usage({ tier: 'sonnet' }))).toEqual(ledger)
  })

  it('is zero-safe at a zero-token startup', () => {
    const empty = computeRunTokenSummary([], 0)
    expect(empty).toEqual({
      agents: 0,
      freshInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      grandTotal: 0,
      cacheHitRatio: 0,
      netCacheRatio: 0,
      warmReuseRatio: 0,
      capBreaches: 0,
      deterministicSteps: 0,
      byTier: {
        opus: { agents: 0, freshInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, sharePercent: 0 },
        sonnet: { agents: 0, freshInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, sharePercent: 0 },
        haiku: { agents: 0, freshInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, sharePercent: 0 },
      },
    })
    const zeroed = computeRunTokenSummary(upsertAgentLedgerUsage([], usage({ step_context_tokens: 0, delta: counts(0, 0, 0, 0) })), Number.NaN)
    expect(Number.isNaN(zeroed.cacheHitRatio)).toBe(false)
    expect(zeroed).toMatchObject({ agents: 1, grandTotal: 0, cacheHitRatio: 0, deterministicSteps: 0 })
    expect(zeroed.byTier.haiku.sharePercent).toBe(0)

    const report = formatTokenLedgerReport(initialUiState())
    const none = { tokens: '0', share: '0.0', agents: 0 }
    expect(ledgerOf(report)).toMatchObject({ empty: true, whole: { total: '0', in: '0', hit: '0', wr: '0', out: '0' }, cache: { warm: '0.0', net: '0.0', capBreaches: 0, zeroTokenSteps: 0 }, tiers: { opus: none, sonnet: none, haiku: none } })
    expect(report).not.toMatch(/NaN|Infinity/)
    expect(formatStatusLine(approved())).toBe('Swarm · Planning')
  })

  it('formats a deterministic, aligned ledger report', () => {
    const state = run(
      [
        ev(reconciled({ step_context_tokens: 66_000, turn: 3 }, { 'claude-haiku-5-5': sdk(1_600, 39_000, 40_500, 520) })),
        ev(usage({ agent_run_id: 'w2-T2', task_id: 'T2', task_title: 'Build the T2 part of CSV export', step_context_tokens: 82_000, delta: counts(1_000, 0, 81_000, 50) })),
        progress({ wave_number: 1, deterministic_steps: 7 }),
      ],
      running(),
    )
    const report = formatTokenLedgerReport(state)
    expect(report).toBe(formatTokenLedgerReport(clone(state)))
    const lines = report.split('\n')
    expect(ledgerOf(lines[0] as string)).toEqual({ head: { mission: 'csv-export', phase: 'RUNNING' } })
    const table = lines.filter(line => line.startsWith('|'))
    expect(table).toHaveLength(4)
    expect(new Set(table.map(line => line.length)).size).toBe(1)
    expect(table[0]).toMatch(/\|$/)
    expect(cellsOf(table[0])).toEqual(['Agent', 'Tier', 'Trn', 'Peak/Cap', 'In', 'Hit', 'Wr', 'Out', 'Total'])
    // The header is padded like the data: text columns (Agent, Tier) left-aligned, numeric columns right-aligned.
    const widths = (table[2] ?? '').split('|').slice(1, -1).map(cell => cell.length - 2)
    const header = ['Agent', 'Tier', 'Trn', 'Peak/Cap', 'In', 'Hit', 'Wr', 'Out', 'Total'].map((name, index) => (index < 2 ? name.padEnd(widths[index] ?? 0) : name.padStart(widths[index] ?? 0)))
    expect(table[0]).toBe(`| ${header.join(' | ')} |`)
    expect(table[2]).toMatch(/^\| w1-T1 \| haiku \| 3\/4 \| 66\.0k\/80k! \|/)
    expect(table[2]).toMatch(/\| +81\.6k \|$/)
    // A peak at or past the soft cap is flagged.
    expect(table[3]).toContain('82.0k/80k!')
    const none = { tokens: '0', share: '0.0', agents: 0 }
    expect(ledgerOf(report)).toMatchObject({
      tiers: { opus: none, sonnet: none, haiku: { tokens: '163.7k', share: '100.0', agents: 2 } },
      whole: { total: '163.7k', in: '2.6k', hit: '39.0k', wr: '121.5k', out: '0.6k' },
      cache: { warm: '93.8', net: '23.9', capBreaches: 1, zeroTokenSteps: 7 },
      accounting: { reconciled: 1, live: 1, partial: 0 },
    })
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(97)
  })
})

describe('ui-state', () => {
  it('keeps the status bar silent while IDLE', () => {
    expect(formatStatusLine(initialUiState(true))).toBeUndefined()
    expect(formatStatusLine(run([{ type: 'RESET' }], running()))).toBeUndefined()
  })

  it('formats the run line: progress, wave step and billed tokens', () => {
    const state = run(
      [
        progress({
          wave_number: 2,
          wave_phase: 'CODING',
          plan: plan(
            [['T1', 'T2'], ['T3', 'T4'], ['T5']],
            [
              task('T1', 1, { status: 'DONE' }),
              task('T2', 1, { status: 'DONE' }),
              task('T3', 2, { status: 'DONE' }),
              task('T4', 2, { status: 'ACTIVE' }),
              task('T5', 3, { depends_on: ['T4'] }),
            ],
          ),
        }),
        ev(orchestrator({ wave: 2, turn: 3, step_context_tokens: 60_000, accounting_source: 'RECONCILED_MODEL_USAGE', lifecycle_status: 'RETIRED', delta: undefined, model_usage: { 'claude-opus-5-5': sdk(4_200, 250_000, 50_000, 10_000) } })),
      ],
      approved(),
    )
    expect(state.overallProgress).toEqual({ completedTasks: 3, totalTasks: 5, percent: 60 })
    expect(statusOf(formatStatusLine(state))).toEqual({ kind: 'run', wave: 2, waves: 3, step: 'Coding', done: 3, total: 5, tokens: '314.2k' })
    expect(formatTokens(314_200)).toBe('314.2k')
    expect(formatTokens(1_250_000)).toBe('1.25M')
    expect(formatTokens(Number.NaN)).toBe('?')
  })

  it('falls back to UNPLACED_FALLBACK when the pane cannot be placed, and Esc keeps the run going', () => {
    const unplaced = run([{ type: 'PANE_OPEN_RESULT', isPlaced: false }], running())
    expect(unplaced.paneMode).toBe('UNPLACED_FALLBACK')
    expect(statusOf(formatStatusLine(unplaced))).toEqual({ kind: 'run', wave: 1, waves: 2, step: 'Coding', done: 0, total: 3, tokens: '0' })
    const open = run([{ type: 'PANE_OPEN_RESULT', isPlaced: true }, { type: 'ABORT_PRESSED', atMs: 1_000 }], running())
    expect(open).toMatchObject({ paneMode: 'OPEN', confirmingAbort: true })
    const closed = reduceUiState(open, { type: 'PANE_CLOSED', origin: 'person' })
    expect(closed).toMatchObject({ phase: 'RUNNING', paneMode: 'HIDDEN', confirmingAbort: false, currentWave: 1 })
    expect(formatStatusLine(closed)).toBe(formatStatusLine(running()))
  })

  it('switches tabs between PROGRESS and TOKENS', () => {
    const tokens = reduceUiState(running(), { type: 'TAB_SELECTED', tab: 'TOKENS' })
    expect(tokens.activeTab).toBe('TOKENS')
    expect(reduceUiState(tokens, { type: 'TAB_SELECTED', tab: 'TOKENS' })).toBe(tokens)
    expect(reduceUiState(tokens, { type: 'TAB_SELECTED', tab: 'PROGRESS' }).activeTab).toBe('PROGRESS')
    const armed = reduceUiState(tokens, { type: 'ABORT_PRESSED', atMs: 1_000 })
    expect(reduceUiState(armed, { type: 'TAB_SELECTED', tab: 'PROGRESS' })).toMatchObject({ activeTab: 'PROGRESS', confirmingAbort: false })
    expect(run([{ type: 'TAB_SELECTED', tab: 'TOKENS' }, { type: 'SCOUT_STARTED' }]).activeTab).toBe('TOKENS')
  })

  it('auto-collapses MERGED waves only when the run has more than 6 tasks, and honours the person\'s toggles', () => {
    const seven = plan(
      [['T1', 'T2', 'T3', 'T4'], ['T5', 'T6', 'T7']],
      ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].map((id, index) => task(id, index < 4 ? 1 : 2)),
    )
    let state = run([progress({ wave_number: 1, wave_phase: 'CODING', plan: seven })], approved())
    expect(state.expandedWaves).toEqual([1, 2])
    state = run([progress({ wave_number: 1, wave_phase: 'MERGED' })], state)
    expect(state.expandedWaves).toEqual([2])
    state = reduceUiState(state, { type: 'WAVE_TOGGLED', waveNumber: 1 })
    expect(state.expandedWaves).toEqual([1, 2])
    state = run([progress({ wave_number: 1, wave_phase: 'MERGED' })], state)
    expect(state.expandedWaves).toEqual([1, 2])
    state = reduceUiState(state, { type: 'WAVE_TOGGLED', waveNumber: 2 })
    expect(state.expandedWaves).toEqual([1])
    expect(reduceUiState(state, { type: 'WAVE_TOGGLED', waveNumber: 9 })).toBe(state)

    const small = run([progress({ wave_number: 1, wave_phase: 'MERGED' })], running())
    expect(small.overallProgress.totalTasks).toBe(3)
    expect(small.expandedWaves).toEqual([1, 2])
  })

  it('tracks the 4-phase stepper, task records and active-agent cards', () => {
    let state = run(
      [
        ev(usage({ current_action: 'reading src/billing/page.tsx', current_file: 'src/billing/page.tsx' })),
        progress({ wave_number: 1, task: task('T1', 1, { status: 'VERIFYING', current_action: 'running npm test', turn: 2 }) }),
        progress({ wave_number: 1, wave_phase: 'REVIEWING', review_cycle: 1, anchor_progress: { oc: { done: 1, total: 2 }, inv: { done: 1, total: 1 }, pr: { done: 1, total: 2 } } }),
      ],
      running(),
    )
    expect(state.phase).toBe('REVIEWING')
    expect(state.waves[0]).toMatchObject({ phase: 'REVIEWING', reviewCycles: 1 })
    expect(state.reviewCycle.current).toBe(1)
    expect(state.anchorProgress.oc).toEqual({ done: 1, total: 2 })
    expect(state.activeAgents[0]).toMatchObject({
      agentRunId: 'w1-T1',
      title: 'Build the T1 part of CSV export',
      currentAction: 'running npm test',
      currentFile: 'src/billing/page.tsx',
      turn: 2,
      gauge: { zone: 'HEALTHY', color: 'success', stepContextTokens: 40_000, softCap: 80_000, hardCap: 95_000 },
    })
    expect(state.tasksByWave['1']?.[0]).toMatchObject({ status: 'VERIFYING', step_context_tokens: 0, peak_step_context_tokens: 40_000 })
    state = run([progress({ wave_number: 1, wave_phase: 'FIXING' }), progress({ wave_number: 1, wave_phase: 'MERGING' })], state)
    expect(state.phase).toBe('RUNNING')
    expect(statusOf(formatStatusLine(state))).toEqual({ kind: 'run', wave: 1, waves: 2, step: 'Merging', done: 0, total: 3, tokens: '40.2k' })
  })

  it('needs two presses of the UI Abort, but /swarm-abort aborts at once', () => {
    const once = reduceUiState(running(), { type: 'ABORT_PRESSED', atMs: 1_000 })
    expect(once).toMatchObject({ phase: 'RUNNING', confirmingAbort: true })
    expect(statusOf(formatStatusLine(once))).toEqual({ kind: 'abort-confirm' })
    expect(reduceUiState(once, { type: 'ABORT_CANCELLED' })).toMatchObject({ phase: 'RUNNING', confirmingAbort: false })
    expect(reduceUiState(once, { type: 'USER_MESSAGE', verdict: 'INVALIDATE_ON_EDIT', turn: 2 }).confirmingAbort).toBe(false)
    expect(reduceUiState(once, { type: 'ABORT_PRESSED', atMs: 1_000 })).toMatchObject({ phase: 'ABORTING', confirmingAbort: false })
    // An unconfirmed latch disarms after 4 s; a press after that arms it again instead of aborting.
    expect(reduceUiState(once, { type: 'ABORT_EXPIRED', armedAtMs: 1_000 })).toMatchObject({ phase: 'RUNNING', confirmingAbort: false, abortArmedAtMs: null })
    expect(reduceUiState(once, { type: 'ABORT_EXPIRED', armedAtMs: 999 })).toBe(once)
    expect(reduceUiState(once, { type: 'ABORT_PRESSED', atMs: 5_001 })).toMatchObject({ phase: 'RUNNING', confirmingAbort: true, abortArmedAtMs: 5_001 })
    expect(reduceUiState(once, { type: 'ABORT_PRESSED', atMs: 5_000 })).toMatchObject({ phase: 'ABORTING' })
    expect(reduceUiState(running(), { type: 'ABORT_COMMAND' })).toMatchObject({ phase: 'ABORTING' })
    expect(reduceUiState(initialUiState(), { type: 'ABORT_COMMAND' }).phase).toBe('IDLE')
    expect(reduceUiState(initialUiState(), { type: 'ABORT_PRESSED', atMs: 1_000 }).confirmingAbort).toBe(false)
  })

  it('invalidates a pending approval when the person sends a modification', () => {
    const propose = (hash: string) => ({ type: 'MISSION_PROPOSED' as const, missionId: MISSION_ID, anchorHash: hash, missionHash: hash, baseCommit: 'c'.repeat(40), proposedTurn: 1, anchorTotals: { oc: 2, inv: 1, pr: 2 } })
    const proposed = run([{ type: 'SCOUT_STARTED' }, propose(HASH)])
    expect(canApprove(proposed, HASH)).toBe(true)
    // Awaiting /approve is the person's move: no status line once the scout is done.
    expect(formatStatusLine({ ...proposed, scouting: false })).toBeUndefined()
    // A reply in the proposal's own turn answers nothing; a later unambiguous one approves.
    expect(reduceUiState(proposed, { type: 'USER_MESSAGE', verdict: 'APPROVE', turn: 1 })).toBe(proposed)
    expect(reduceUiState(proposed, { type: 'USER_MESSAGE', verdict: 'APPROVE', turn: 2 }).pendingApproval).toMatchObject({ status: 'APPROVED', approvedVia: 'reply' })
    const stale = reduceUiState(proposed, { type: 'USER_MESSAGE', verdict: 'INVALIDATE_ON_EDIT', turn: 2 })
    expect(stale.pendingApproval?.status).toBe('STALE_ON_EDIT')
    expect(canApprove(stale, HASH)).toBe(false)
    expect(reduceUiState(stale, { type: 'APPROVED_BY_COMMAND', missionHash: HASH })).toBe(stale)
    expect(reduceUiState(stale, { type: 'LAUNCHED', missionHash: HASH })).toBe(stale)
    expect(reduceUiState(proposed, { type: 'APPROVED_BY_COMMAND', missionHash: HASH2 })).toBe(proposed)
    // Not approved yet: nothing launches.
    expect(reduceUiState(proposed, { type: 'LAUNCHED', missionHash: HASH })).toBe(proposed)
    expect(formatStatusLine({ ...stale, scouting: false })).toBeUndefined()
    // No events move an unapproved proposal.
    expect(reduceUiState(proposed, progress({ wave_number: 1, wave_phase: 'CODING' }))).toBe(proposed)
    const reproposed = reduceUiState(stale, propose(HASH2))
    const launched = run([{ type: 'APPROVED_BY_COMMAND', missionHash: HASH2 }, { type: 'LAUNCHED', missionHash: HASH2 }], reproposed)
    expect(launched).toMatchObject({ phase: 'STARTING', pendingApproval: null })
  })

  it('colors Haiku zones at 65k / 80k / 95k, Sonnet and Opus at 100k', () => {
    const zone = (tokens: number) => computeContextZone('haiku', tokens, 80_000, 95_000)
    expect(zone(64_999)).toEqual({ zone: 'HEALTHY', color: 'success' })
    expect(zone(65_000)).toEqual({ zone: 'WARN', color: 'warning' })
    expect(zone(79_999)).toEqual({ zone: 'WARN', color: 'warning' })
    expect(zone(80_000)).toEqual({ zone: 'WRAP_UP', color: 'error' })
    expect(zone(94_999)).toEqual({ zone: 'WRAP_UP', color: 'error' })
    expect(zone(95_000)).toEqual({ zone: 'CAPPED', color: 'error' })
    expect(computeContextZone('sonnet', 99_999, 120_000, 150_000).zone).toBe('HEALTHY')
    expect(computeContextZone('opus', 100_000, 120_000, 150_000).zone).toBe('WARN')
    expect(zone(Number.NaN).zone).toBe('CAPPED')
    expect(zone(-1).zone).toBe('CAPPED')
    expect(computeContextZone('haiku', 10, 95_000, 80_000).zone).toBe('CAPPED')
    // A hard-cap-only tier (the 40k scout) has no warn or wrap-up band below its cap.
    expect(computeContextZone('haiku', 39_999, 40_000, 40_000).zone).toBe('HEALTHY')
    expect(computeContextZone('haiku', 40_000, 40_000, 40_000).zone).toBe('CAPPED')
  })

  it('moves through BLOCKED, NEEDS_USER and DONE, and ignores other missions', () => {
    const blocked = run([ev({ type: 'BLOCKED', at: AT, mission_id: MISSION_ID, reason: 'merge conflict' })], running())
    expect(formatStatusLine({ ...blocked, scouting: false })).toBeUndefined()
    expect(blocked.attention).toBe('merge conflict')
    const long = run([ev({ type: 'BLOCKED', at: AT, mission_id: MISSION_ID, reason: 'x'.repeat(300) })], running())
    // A long reason never reaches the status line (cleared while BLOCKED); the pane wraps it.
    expect(formatStatusLine({ ...long, scouting: false })).toBeUndefined()
    expect(formatStatusLine({ ...running(), scouting: false, phase: 'RUNNING', attention: 'x'.repeat(300) })?.length ?? 0).toBeLessThanOrEqual(120)
    expect(run([progress({ wave_number: 1 })], blocked)).toMatchObject({ phase: 'RUNNING', attention: null })
    const needs = run([ev({ type: 'NEEDS_USER', at: AT, mission_id: MISSION_ID, question: 'Keep PDF?' })], running())
    expect(needs).toMatchObject({ phase: 'NEEDS_USER', attention: 'Keep PDF?' })
    const done = run(
      [ev({ type: 'DONE', at: AT, mission_id: MISSION_ID, staging_branch: 'cswarm/csv-export', commits: [], summary: 'ok', outcomes_proven: 2, outcomes_total: 2 })],
      running(),
    )
    expect(formatStatusLine({ ...done, scouting: false })).toBeUndefined()
    expect(done.phase).toBe('DONE')
    const foreign = reduceUiState(running(), ev({ type: 'BLOCKED', at: AT, mission_id: 'other', reason: 'x' }))
    expect(foreign.phase).toBe('RUNNING')
  })

  it('wakes Main Chat only for BLOCKED, NEEDS_USER and DONE', () => {
    expect(shouldWakeMainChat({ type: 'BLOCKED' })).toBe(true)
    expect(shouldWakeMainChat({ type: 'NEEDS_USER' })).toBe(true)
    expect(shouldWakeMainChat({ type: 'DONE' })).toBe(true)
    expect(shouldWakeMainChat({ type: 'PROGRESS' })).toBe(false)
    expect(shouldWakeMainChat({ type: 'WAVE_ROLLOVER' })).toBe(false)
    expect(shouldWakeMainChat({ type: 'AGENT_USAGE' })).toBe(false)
  })
})

describe('package metadata', () => {
  it('keeps one name and version across package.json, plugin.json and shared/version.ts', () => {
    const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as { name: string; version: string }
    const pkg = read('../package.json')
    const plugin = read('../.claude-plugin/plugin.json')
    expect(plugin.name).toBe('cswarm-mod')
    expect(pkg.name).toBe('cswarm-mod')
    expect(pkg.version).toBe(CSWARM_MOD_VERSION)
    expect(plugin.version).toBe(CSWARM_MOD_VERSION)
  })
})
