// v0.1.16 verify ledger (verify/ledger.tsv + verify/models/*.model.mjs): zero-RCE model exports,
// strict tiers, STALE / BROKEN pins, the shortest BFS counterexample line, six-question block
// models, fresh-instance imports, the adaptive mutant cap, the swarm's touched-row gate, the
// union-merge attribute and the `verify` CLI.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { adaptiveMutantCap, wholeFileSites } from '../supervisor/mutation-gate'
import { checkPropertyModel, formatCounterexampleLine, sixQuestionGaps, SIX_QUESTIONS } from '../supervisor/property-checker'
import {
  ensureLedgerUnionMerge,
  filesSha256,
  modelExportErrors,
  modelTier,
  parseVerifyLedger,
  pinnedFiles,
  readVerifyLedger,
  runRowModel,
  serializeVerifyLedger,
  STALE_DETAIL,
  tierLabel,
  touchedRowProblems,
  VERIFY_LEDGER_HEADER,
  verifyCover,
  verifyMain,
  verifyMutate,
  verifyRun,
  verifyStatus,
} from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { cleanupTemp, expectFailure, fastestOf, forbidNetwork, PLUGIN_ROOT, runCli, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeEach(() => forbidNetwork())
afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

// ---------------------------------------------------------------------------------------------
// Fixtures: an escrow block in cents, its six-question model, a bounded counter, a shadow model.

const ESCROW = `export function createEscrow(amountCents) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('bad amount')
  return { held: amountCents, paid: 0, refunded: 0, settled: false }
}
export function addFunds(escrow, cents) {
  if (escrow.settled || !Number.isInteger(cents) || cents <= 0) throw new Error('bad top-up')
  return { ...escrow, held: escrow.held + cents }
}
export function settleEscrow(escrow, refundCents) {
  if (escrow.settled) throw new Error('already settled')
  if (!Number.isInteger(refundCents) || refundCents < 0 || refundCents > escrow.held) throw new Error('bad refund')
  return { held: 0, paid: escrow.held - refundCents, refunded: refundCents, settled: true }
}
// Not bound by the model: its mutants survive, so the tally is honest about what the model checks.
export function feeCents(amountCents) {
  return amountCents > 100000 ? 0 : amountCents >= 5000 ? 25 : 10
}
export function isRefundable(escrow) {
  return !escrow.settled && escrow.held > 0 && escrow.held <= 1000000
}
`
// Bug: the refund is paid out to the seller as well, so held + paid + refunded > deposited.
const BUGGY_ESCROW = ESCROW.replace('paid: escrow.held - refundCents,', 'paid: escrow.held,')
// Bug: a 1% fee on escrows of 100.00 or more vanishes, so only a held >= 10000 breaks conservation.
const FEE_BUG_ESCROW = ESCROW.replace('paid: escrow.held - refundCents,', 'paid: escrow.held - refundCents - (escrow.held >= 10000 ? escrow.held / 100 : 0),')

type ModelParts = { liveness?: string; createInputs?: string; countTopUps?: boolean }

function escrowModel(p: ModelParts = {}): string {
  return `let api
export const escrowModel = {
  name: 'escrow',
  targetExports: [{ modulePath: 'src/escrow.mjs', symbols: ['createEscrow', 'addFunds', 'settleEscrow'] }],
  bind(exports) { api = exports['src/escrow.mjs'] },
  initialStates: [{ escrow: null, deposited: 0 }],
  actions: {
    createEscrow: {
      inputs: ${p.createInputs ?? '[10000, 0]'},
      precondition: (s, cents) => s.escrow === null && Number.isInteger(cents) && cents > 0,
      step: (s, cents) => (s.escrow !== null ? { refused: true } : { escrow: api.createEscrow(cents), deposited: cents }),
      postcondition: (before, cents, after) => after.escrow.held === cents,
    },
    addFunds: {
      inputs: [5000],
      precondition: (s, cents) => s.escrow !== null && !s.escrow.settled && s.deposited + cents <= 15000,
      step: (s, cents) => (s.escrow === null || s.deposited + cents > 15000 ? { refused: true } : { escrow: api.addFunds(s.escrow, cents), deposited: s.deposited + cents${p.countTopUps === true ? ', topUps: (s.topUps ?? 0) + 1' : ''} }),
    },
    settleEscrow: {
      inputs: [{ refund: 2500 }, { refund: 99999 }],
      precondition: (s, i) => s.escrow !== null && !s.escrow.settled && i.refund <= s.escrow.held,
      step: (s, i) => (s.escrow === null ? { refused: true } : { escrow: api.settleEscrow(s.escrow, i.refund), deposited: s.deposited }),
      postcondition: (before, i, after) => after.escrow.settled === true && after.escrow.refunded === i.refund,
    },
  },
  invariants: {
    'conserves-cents': s => s.escrow === null || s.escrow.held + s.escrow.paid + s.escrow.refunded === s.deposited,
  },
  ${p.liveness ?? "liveness: { settles: { isGoal: s => s.escrow !== null && s.escrow.settled } },"}
}
`
}

const COUNTER = `export function bump(n, by) {
  if (!Number.isInteger(by) || by <= 0) throw new Error('bad step')
  return n + by
}
`
// Never bounded: every bump reaches a new state, so the BFS stops at its depth bound.
const COUNTER_MODEL = `let c
export const counterModel = {
  targetExports: [{ modulePath: 'src/counter.mjs', symbols: ['bump'] }],
  bind(e) { c = e['src/counter.mjs'] },
  initialStates: [0],
  actions: { bump: { inputs: [1, 0], precondition: (n, by) => by > 0, step: (n, by) => c.bump(n, by), postcondition: (b, by, a) => a === b + by } },
  invariants: { nonNegative: n => n >= 0 },
  liveness: { positive: { isGoal: n => n > 0 } },
}
`

const MODEL_PATH = 'verify/models/escrow.model.mjs'
const ESCROW_EXPORT = `${MODEL_PATH}#escrowModel`

// #128 (design §3.13): ledger errors, status, counterexample and mutate lines are read into their
// fields. Every reader is strict: a line of another shape reads as null, so the test still fails.

/** A ledger parse error: the header refusal, or `line N: …` with a column count or a `row <id>: …` problem. */
function ledgerErrorOf(error: string | undefined): Record<string, unknown> | null {
  if (/^the first line must be the header: \S/.test(error ?? '')) return { kind: 'header' }
  const head = /^line (\d+): (.*)$/.exec(error ?? '')
  if (head === null) return null
  const at = Number(head[1])
  const body = head[2] as string
  const columns = /^(\d+) columns, need (\d+)$/.exec(body)
  if (columns !== null) return { line: at, kind: 'columns', got: Number(columns[1]), need: Number(columns[2]) }
  const r = /^row (\S+): (.*)$/.exec(body)
  if (r === null) return null
  const problem = r[2] as string
  const rowAt = { line: at, row: r[1] }
  let m: RegExpExecArray | null
  if ((m = /^model_export "(.*)" holds a shell metacharacter$/.exec(problem)) !== null) return { ...rowAt, kind: 'shell-meta', value: m[1] }
  if ((m = /^model_export "(.*)" is a shell command; /.exec(problem)) !== null) return { ...rowAt, kind: 'shell-command', value: m[1] }
  if (problem === 'duplicate property_id') return { ...rowAt, kind: 'duplicate' }
  if ((m = /^a (\w+) row's tier is one of (.+) \(got (\w+)\)$/.exec(problem)) !== null) return { ...rowAt, kind: 'tier', rowKind: m[1], allowed: (m[2] as string).split(', '), got: m[3] }
  if (/^exhaustive needs red_proven=true(?: \(.+\))?$/.test(problem)) return { ...rowAt, kind: 'exhaustive-needs-red' }
  if (problem === 'red_proven is true or false') return { ...rowAt, kind: 'red-not-boolean' }
  return null
}
/** A status line `<VERDICT> <id>. <detail>`. */
function statusLineOf(line: string | undefined): { verdict: string; id: string; detail: string } | null {
  const m = /^(\S+) (\S+)\. (.+)$/.exec(line ?? '')
  return m === null ? null : { verdict: m[1] as string, id: m[2] as string, detail: m[3] as string }
}
/** The status footer `verify status: 2 NEVER_RUN, 1 pass · 17ms` as ordered [verdict, n] pairs and ms. */
function statusFooterOf(line: string | undefined): { counts: [string, number][]; ms: number } | null {
  const m = /^verify status: (.+) · (\d+)ms$/.exec(line ?? '')
  if (m === null) return null
  const counts = (m[1] as string).split(', ').map(part => /^(\d+) ([A-Za-z_]+)$/.exec(part))
  return counts.some(count => count === null) ? null : { counts: counts.map(count => [count?.[2] as string, Number(count?.[1])]), ms: Number(m[2]) }
}
/** A counterexample `FAIL <kind>:<name> · Steps: a -> b` (steps in order) or `FAIL <kind>:<name> · <message>`. */
function counterexampleOf(line: string | undefined): { prop: string; steps?: string[]; message?: string } | null {
  const m = /^FAIL ((?:inv|post|live):\S+) · (.+)$/.exec(line ?? '')
  if (m === null) return null
  const steps = /^Steps: (.+)$/.exec(m[2] as string)
  return steps === null ? { prop: m[1] as string, message: m[2] as string } : { prop: m[1] as string, steps: (steps[1] as string).split(' -> ') }
}
/** A failed run line `FAIL <id>. <CODE>: <counterexample>`. */
function runFailOf(line: string | undefined): { id: string; code: string; counterexample: ReturnType<typeof counterexampleOf> } | null {
  const m = /^FAIL (\S+)\. ([A-Z_]+): (.+)$/.exec(line ?? '')
  if (m === null) return null
  const counterexample = counterexampleOf(`FAIL ${m[3]}`)
  return counterexample === null ? null : { id: m[1] as string, code: m[2] as string, counterexample }
}
/** A mutate line `pass <id>. mutants k/t killed (t/s sites, cap c); survived: a, b`. */
function mutateLineOf(line: string | undefined): Record<string, unknown> | null {
  const m = /^(pass|FAIL) (\S+)\. mutants (\d+)\/(\d+) killed \((\d+)\/(\d+) sites, cap (\d+)\)(?:; survived: (.+))?$/.exec(line ?? '')
  if (m === null) return null
  return { verdict: m[1], id: m[2], killed: Number(m[3]), tested: Number(m[4]), sitesTested: Number(m[5]), sites: Number(m[6]), cap: Number(m[7]), survived: m[8] === undefined ? [] : m[8].split(', ') }
}

function row(p: Partial<VerifyRow> & { property_id: string }): VerifyRow {
  return {
    kind: 'block',
    tier: 'unverified',
    status: 'never_run',
    covered_files: ['src/escrow.mjs'],
    files_sha256: '-',
    model_export: ESCROW_EXPORT,
    red_proven: false,
    mutants: '-',
    updated_commit: '-',
    ...p,
  }
}

/** The shortest BFS counterexample of BUGGY_ESCROW: two steps, in order. */
const SHORTEST = { prop: 'inv:conserves-cents', steps: ['createEscrow(10000)', 'settleEscrow(refund=2500)'] }
const line = (r: VerifyRow): string =>
  [r.property_id, r.kind, r.tier, r.status, r.covered_files.join(','), r.files_sha256, r.model_export, String(r.red_proven), r.mutants, r.updated_commit].join('\t')

function escrowRepo(files: Record<string, string> = {}, rows: VerifyRow[] = [row({ property_id: 'escrow-conserves' })]): TempRepo {
  const repo = tempRepo()
  repo.write('src/escrow.mjs', ESCROW)
  repo.write(MODEL_PATH, escrowModel())
  for (const [path, text] of Object.entries(files)) repo.write(path, text)
  repo.write('verify/ledger.tsv', serializeVerifyLedger(rows))
  repo.commit('escrow')
  return repo
}

const ledgerRow = (repo: TempRepo, id: string): VerifyRow | undefined => readVerifyLedger(repo.root)?.rows.find(r => r.property_id === id)

// ---------------------------------------------------------------------------------------------

describe('verify ledger: zero-RCE model_export and strict parsing', () => {
  it('accepts exactly the three closed forms', () => {
    expect(modelExportErrors('verify/models/escrow.model.mjs#escrowModel')).toEqual([])
    expect(modelExportErrors('static:workflow-audit')).toEqual([])
    expect(modelExportErrors('test:anchor')).toEqual([])
    // A model whose file name happens to be a shell's name is still a model (no false positive).
    expect(modelExportErrors('verify/models/bash.model.mjs#m')).toEqual([])
  })

  it.each([
    ["sh -c 'x'", 'is a shell command'],
    ['verify/models/a.model.mjs#x;rm -rf /', 'holds a shell metacharacter'],
    ['$(id)', 'holds a shell metacharacter'],
    ['/etc/passwd#x', 'points outside verify/models/'],
    ['../x.model.mjs#m', 'points outside verify/models/'],
    ['verify/models/../../x.model.mjs#m', 'points outside verify/models/'],
    ['node -e process.exit(0)', 'is a shell command'],
    ['verify/models/escrow.model.mjs', 'needs #<export>'],
    ['src/escrow.mjs#createEscrow', 'is not verify/models/<name>.model.mjs#<export>'],
  ])('refuses %s', (value, reason) => {
    const errors = modelExportErrors(value)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain(reason)
  })

  it('parseVerifyLedger keeps valid rows and names every malformed one', () => {
    const good = row({ property_id: 'a-good' })
    const text = [
      VERIFY_LEDGER_HEADER,
      line(good),
      line(row({ property_id: 'b-rce', model_export: 'verify/models/a.model.mjs#x;rm -rf /' })),
      line(row({ property_id: 'c-sh', model_export: "sh -c 'x'" })),
      ['d-short', 'block', 'unverified'].join('\t'),
      line(good),
      line(row({ property_id: 'e-test-bounded', kind: 'test', tier: 'bounded', model_export: 'test:anchor' })),
      line(row({ property_id: 'f-exh', tier: 'exhaustive', status: 'pass', red_proven: false })),
      line(row({ property_id: 'g-red' })).replace('\tfalse\t', '\tyes\t'),
      line(row({ property_id: 'h-test-sampled', kind: 'test', tier: 'sampled', status: 'pass', model_export: 'test:anchor' })),
    ].join('\n')
    const parsed = parseVerifyLedger(text)
    expect(parsed.rows.map(r => r.property_id)).toEqual(['a-good', 'h-test-sampled'])
    const errors = parsed.errors.map(ledgerErrorOf)
    expect(errors).toContainEqual({ line: 3, row: 'b-rce', kind: 'shell-meta', value: 'verify/models/a.model.mjs#x;rm -rf /' })
    expect(errors).toContainEqual({ line: 4, row: 'c-sh', kind: 'shell-command', value: "sh -c 'x'" })
    expect(errors).toContainEqual({ line: 5, kind: 'columns', got: 3, need: 10 })
    expect(errors).toContainEqual({ line: 6, row: 'a-good', kind: 'duplicate' })
    expect(errors).toContainEqual({ line: 7, row: 'e-test-bounded', kind: 'tier', rowKind: 'test', allowed: ['sampled', 'waived', 'unverified'], got: 'bounded' })
    expect(errors).toContainEqual({ line: 8, row: 'f-exh', kind: 'exhaustive-needs-red' })
    expect(errors).toContainEqual({ line: 9, row: 'g-red', kind: 'red-not-boolean' })
  })

  it('refuses a wrong header outright and caps the rows at 500', () => {
    const wrong = parseVerifyLedger(`${VERIFY_LEDGER_HEADER.replace('tier', 'level')}\n${line(row({ property_id: 'x' }))}\n`)
    expect(wrong.rows).toEqual([])
    expect(ledgerErrorOf(wrong.errors[0])).toEqual({ kind: 'header' })
    const many = Array.from({ length: 501 }, (_, i) => line(row({ property_id: `p${String(i).padStart(3, '0')}` })))
    const capped = parseVerifyLedger([VERIFY_LEDGER_HEADER, ...many].join('\n'))
    expect(capped.rows).toHaveLength(500)
    expect(capped.errors).toEqual(['more than 500 rows'])
  })

  it('serialize/parse round-trips, sorted by property_id with deduped, sorted covered files', () => {
    const rows = [
      row({ property_id: 'zeta', covered_files: ['src/b.mjs', 'src/a.mjs', 'src/b.mjs'] }),
      row({ property_id: 'alpha', kind: 'static', tier: 'static_audit', status: 'pass', model_export: 'static:workflow-audit', covered_files: ['.github/workflows/ci.yml'] }),
      row({ property_id: 'mid', kind: 'test', tier: 'waived', status: 'waived:legacy_code', model_export: 'test:anchor', red_proven: true, mutants: '3/4/9' }),
    ]
    const text = serializeVerifyLedger(rows)
    expect(text.split('\n')[0]).toBe(VERIFY_LEDGER_HEADER)
    expect(text.split('\n').slice(1, 4).map(l => l.split('\t')[0])).toEqual(['alpha', 'mid', 'zeta'])
    const parsed = parseVerifyLedger(text)
    expect(parsed.errors).toEqual([])
    expect(parsed.rows.find(r => r.property_id === 'zeta')?.covered_files).toEqual(['src/a.mjs', 'src/b.mjs'])
    expect(serializeVerifyLedger(parsed.rows)).toBe(text)
  })
})

describe('verify run / status: exhaustive, STALE, BROKEN, the counterexample line', () => {
  // v0.1.16 P1-4: was 'exhaustive' after 1 kill; feeCents / isRefundable mutants survive, so a partial kill is bounded.
  it('a real escrow block and its six-question model pass bounded: its unbound exports leave surviving mutants (P1-4)', { timeout: 30_000 }, async () => {
    const repo = escrowRepo()
    // v0.1.18: the cap is fixed at 12 (the adaptive cap read the measured baseline: 6 under load).
    const run = await verifyRun(repo.root, [], { mutantCap: 12 })
    expect(run.errors).toEqual([])
    expect(run.lines.map(l => l.line)).toEqual(['pass escrow-conserves. block, bounded (not a proof) (5 states, 3/12 mutants killed; survived: src/escrow.mjs:6 <=-><, src/escrow.mjs:11 <-><=, src/escrow.mjs:16 >->>=)'])
    expect(run.ok).toBe(true)
    const synced = ledgerRow(repo, 'escrow-conserves')
    expect(synced?.tier).toBe('bounded')
    expect(synced?.mutants).toBe('3/12/15')
    expect(synced?.status).toBe('pass')
    expect(synced?.red_proven).toBe(true)
    expect(synced?.updated_commit).toBe(repo.git('rev-parse', 'HEAD'))
    expect(synced?.files_sha256).toBe(filesSha256(repo.root, ['src/escrow.mjs', MODEL_PATH]))
    // Every planted mutant was put back.
    expect(readFileSync(join(repo.root, 'src/escrow.mjs'), 'utf8')).toBe(ESCROW)

    const status = verifyStatus(repo.root)
    expect(status.rows).toEqual([{ id: 'escrow-conserves', verdict: 'pass', detail: 'block, bounded (not a proof)' }])
    expect(status.ok).toBe(true)
    // v0.1.18: the fastest of 3 status calls: its own cost, not a loaded machine's scheduling noise.
    expect(Math.min(status.elapsed_ms, verifyStatus(repo.root).elapsed_ms, verifyStatus(repo.root).elapsed_ms)).toBeLessThan(150)

    // One byte appended to the covered code: STALE until the next `verify run`.
    appendFileSync(join(repo.root, 'src/escrow.mjs'), ' ')
    const stale = verifyStatus(repo.root)
    expect(stale.rows).toEqual([{ id: 'escrow-conserves', verdict: 'STALE', detail: STALE_DETAIL }])
    // prose-pin-ok: STALE_DETAIL is the documented status detail every STALE row shows; its wording is the contract.
    expect(STALE_DETAIL).toBe('the covered code changed after the last sync')
    expect(stale.ok).toBe(false)
    expect(statusLineOf(stale.lines[0])).toEqual({ verdict: 'STALE', id: 'escrow-conserves', detail: STALE_DETAIL })

    // The model is gone: BROKEN.
    rmSync(join(repo.root, MODEL_PATH))
    const broken = verifyStatus(repo.root)
    expect(broken.rows).toEqual([{ id: 'escrow-conserves', verdict: 'BROKEN', detail: `${MODEL_PATH} is missing` }])
  })

  it('a model weakened after the last sync makes its row STALE (the model file is pinned too)', { timeout: 30_000 }, async () => {
    const repo = escrowRepo()
    await verifyRun(repo.root)
    expect(verifyStatus(repo.root).rows[0]?.verdict).toBe('pass')
    expect(pinnedFiles(ledgerRow(repo, 'escrow-conserves') as VerifyRow)).toEqual(['src/escrow.mjs', MODEL_PATH])
    writeFileSync(join(repo.root, MODEL_PATH), escrowModel().replace("'conserves-cents': s =>", "'conserves-cents': () => true || "))
    expect(verifyStatus(repo.root).rows).toEqual([{ id: 'escrow-conserves', verdict: 'STALE', detail: STALE_DETAIL }])
    // ...and the swarm gate sees it when only the model was touched.
    expect(touchedRowProblems(repo.root, [MODEL_PATH]).map(r => r.verdict)).toEqual(['STALE'])
  })

  it('status time is measured, not echoed, and stays under 150 ms (2 rows and 500 rows)', () => {
    const repo = escrowRepo({}, [
      row({ property_id: 'escrow-conserves' }),
      row({ property_id: 'escrow-t', kind: 'test', tier: 'sampled', status: 'pass', model_export: 'test:anchor' }),
    ])
    const ticks = [100, 117]
    const fake = verifyStatus(repo.root, () => ticks.shift() as number)
    expect(fake.elapsed_ms).toBe(17)
    expect(statusFooterOf(fake.lines.at(-1))).toEqual({ counts: [['NEVER_RUN', 2]], ms: 17 })
    // v0.1.18: the fastest of 3 calls: its own cost, not a loaded machine's scheduling noise.
    const { value: real, ms: wall } = fastestOf(() => verifyStatus(repo.root))
    expect(real.elapsed_ms).toBeGreaterThanOrEqual(0)
    expect(wall).toBeLessThan(150)
    const big = escrowRepo({}, Array.from({ length: 500 }, (_, i) => row({ property_id: `r${i}`, files_sha256: '0'.repeat(64), status: 'pass', tier: 'bounded' })))
    // A full 500-row ledger over one shared file: each file's realpath and hash are taken once.
    const bigStatus = verifyStatus(big.root)
    expect(bigStatus.rows).toHaveLength(500)
    expect(bigStatus.rows.every(r => r.verdict === 'STALE')).toBe(true)
    expect(Math.min(bigStatus.elapsed_ms, verifyStatus(big.root).elapsed_ms, verifyStatus(big.root).elapsed_ms)).toBeLessThan(150)
  })

  it('a buggy refund fails with the shortest BFS counterexample', async () => {
    const repo = escrowRepo({ 'src/escrow.mjs': BUGGY_ESCROW })
    const run = await verifyRun(repo.root)
    expect(run.ok).toBe(false)
    const [fail] = run.lines
    expect(counterexampleOf(fail?.counterexample)).toEqual(SHORTEST)
    expect(runFailOf(fail?.line)).toEqual({ id: 'escrow-conserves', code: 'INVARIANT_VIOLATED', counterexample: SHORTEST })
    expect(ledgerRow(repo, 'escrow-conserves')).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
    expect(verifyStatus(repo.root).rows[0]).toEqual({ id: 'escrow-conserves', verdict: 'FAIL', detail: 'the last run failed' })

    const direct = await runRowModel(repo.root, ledgerRow(repo, 'escrow-conserves') as VerifyRow)
    expect(direct.counterexample?.trace).toEqual([
      { action: 'createEscrow', input: '10000' },
      { action: 'settleEscrow', input: '{"refund":2500}' },
    ])
  })

  it('the counterexample is depth-minimal: BFS beats the deeper 5000 -> addFunds -> settle path', async () => {
    // Only held >= 10000 breaks conservation. Two distinct states reach it (the model counts
    // top-ups, so they do not merge): createEscrow(10000) -> settleEscrow (2 steps) and
    // createEscrow(5000) -> addFunds(5000) -> settleEscrow (3 steps). A last-in-first-out search
    // expands the 5000 branch first and reports the 3-step trace.
    const repo = escrowRepo({ 'src/escrow.mjs': FEE_BUG_ESCROW, [MODEL_PATH]: escrowModel({ createInputs: '[10000, 5000, 0]', countTopUps: true }) })
    const run = await verifyRun(repo.root)
    expect(counterexampleOf(run.lines[0]?.counterexample)).toEqual(SHORTEST)
  })

  it('formats every failure kind as one line', () => {
    const base = { ok: false, counterexample: undefined }
    const message = 'postcondition of settleEscrow({"refund":1}) is false; after = x'
    expect(counterexampleOf(formatCounterexampleLine({ ...base, code: 'POSTCONDITION_FAILED', message }))).toEqual({ prop: 'post:settleEscrow', message })
    expect(
      counterexampleOf(formatCounterexampleLine({
        ok: false,
        code: 'LIVENESS_DEAD_END_OR_TRAP_SCC',
        message: 'liveness settles (weak): a reachable dead end that is not a goal',
        counterexample: { initial: '0', trace: [{ action: 'createEscrow', input: '[1,"a"]' }], state: 's', dead_end: true },
      })),
    ).toEqual({ prop: 'live:settles', steps: ['createEscrow(1, "a")', 'dead end'] })
    expect(counterexampleOf(formatCounterexampleLine({ ok: false, code: 'INVARIANT_VIOLATED', message: 'invariant x is false on an initial state', counterexample: { initial: '0', trace: [], state: '0' } }))).toEqual({
      prop: 'inv:x',
      steps: ['(initial state)'],
    })
    expect(formatCounterexampleLine({ ok: true, code: null, message: '', counterexample: undefined })).toBeUndefined()
  })

  it('an unbounded counter is bounded (not a proof), never exhaustive', { timeout: 30_000 }, async () => {
    const repo = tempRepo()
    repo.write('src/counter.mjs', COUNTER)
    repo.write('verify/models/counter.model.mjs', COUNTER_MODEL)
    repo.write('verify/ledger.tsv', serializeVerifyLedger([row({ property_id: 'counter', covered_files: ['src/counter.mjs'], model_export: 'verify/models/counter.model.mjs#counterModel' })]))
    repo.commit('counter')
    const run = await verifyRun(repo.root)
    expect(run.lines.map(l => l.line)).toEqual(['pass counter. block, bounded (not a proof) (31 states, liveness undecided_on_bounded)'])
    expect(ledgerRow(repo, 'counter')?.tier).toBe('bounded')
    // prose-pin-ok: the bounded tier's label is the documented "not a proof" wording users read.
    expect(tierLabel('bounded')).toBe('bounded (not a proof)')

    // A truncated BFS never earns exhaustive, even with a killed mutant.
    const tiny = await runRowModel(escrowRepo().root, row({ property_id: 'escrow' }), { maxStates: 2 })
    expect(tiny.ok).toBe(true)
    expect(tiny.truncated).toBe(true)
    expect(modelTier(tiny, true)).toBe('bounded')
    expect(modelTier({ ok: true, assurance_level: 'exhaustive', truncated: false, states_visited: 5 }, true)).toBe('exhaustive')
    expect(modelTier({ ok: true, assurance_level: 'exhaustive', truncated: false, states_visited: 5 }, false)).toBe('bounded')
  })
})

describe('verify cover', () => {
  // v0.1.16 P1-8: was COVERED for never-run rows; only a row that passes now covers a file.
  it('names the covering rows, the waiver reason, or NO RULE for each explicit file', () => {
    const repo = escrowRepo({ 'src/legacy.mjs': 'export const x = 1\n', 'src/other.mjs': 'export const y = 2\n', 'web/site.css': 'a{}\n' }, [
      row({ property_id: 'escrow-conserves' }),
      row({ property_id: 'escrow-refund', covered_files: ['src/escrow.mjs'] }),
      row({ property_id: 'legacy', kind: 'test', tier: 'waived', status: 'waived:legacy_code', model_export: 'test:anchor', covered_files: ['src/legacy.mjs'] }),
    ])
    const cover = verifyCover(repo.root, ['src/escrow.mjs', './src/legacy.mjs', 'src/other.mjs', 'web/site.css'])
    expect(cover.lines).toEqual([
      'BROKEN (escrow-conserves, escrow-refund) src/escrow.mjs',
      'WAIVED (legacy_code) src/legacy.mjs',
      'NO RULE (src/other.mjs)',
      'WAIVED (layout_or_copy) web/site.css',
    ])
    expect(cover.ok).toBe(false)
    expect(verifyCover(repo.root, ['src/escrow.mjs', 'src/legacy.mjs']).ok).toBe(false)
    expect(verifyCover(repo.root, ['src/legacy.mjs', 'web/site.css']).ok).toBe(true)
  })
})

describe('property checker v0.1.16 options', () => {
  it('requireSixQuestions refuses a block model without liveness; sixQuestionGaps names exactly the gaps', async () => {
    const repo = escrowRepo()
    writeFileSync(join(repo.root, MODEL_PATH), escrowModel({ liveness: '' }))
    const block = await runRowModel(repo.root, row({ property_id: 'b' }))
    expect(block.code).toBe('MODEL_SIX_QUESTIONS_INCOMPLETE')
    expect(/^the block model leaves (.+) unanswered \(/.exec(block.message ?? '')?.[1]?.split(', ')).toEqual(['liveness'])
    // A seam row is not held to the six questions.
    expect((await runRowModel(repo.root, row({ property_id: 's', kind: 'seam' }))).ok).toBe(true)

    const mod = (await import(`${pathToFileURL(join(repo.root, MODEL_PATH)).href}?gaps`)) as { escrowModel: Record<string, unknown> }
    expect(sixQuestionGaps(mod.escrowModel)).toEqual(['liveness'])
    const { liveness: _l, ...noLive } = mod.escrowModel
    const actions = mod.escrowModel.actions as Record<string, Record<string, unknown>>
    const stripped = Object.fromEntries(Object.entries(actions).map(([k, v]) => [k, { ...v, postcondition: undefined, precondition: k === 'addFunds' ? undefined : v.precondition }]))
    expect(sixQuestionGaps({ ...noLive, actions: stripped })).toEqual(['preconditions', 'postconditions', 'liveness'])
    expect(sixQuestionGaps({ ...mod.escrowModel, invariants: {}, initialStates: [] })).toEqual(['state', 'invariants', 'liveness'])
    expect(sixQuestionGaps(null)).toEqual([...SIX_QUESTIONS])
    expect(sixQuestionGaps({ seam: { handoffInvariant: () => true }, actions: { a: { precondition: () => true } }, initialStates: () => [0], invariants: { i: () => true }, liveness: { l: {} } })).toEqual([])
  })

  it('asks the six questions of the bound model (bind may supply liveness)', async () => {
    const repo = escrowRepo()
    const viaBind = escrowModel({ liveness: '' }).replace("bind(exports) { api = exports['src/escrow.mjs'] },", "bind(exports) { api = exports['src/escrow.mjs']; return { liveness: { settles: { isGoal: s => s.escrow !== null && s.escrow.settled } } } },")
    writeFileSync(join(repo.root, MODEL_PATH), viaBind)
    const r = await runRowModel(repo.root, row({ property_id: 'b' }))
    expect(r.code).toBeNull()
    expect(r.liveness_verdict).toBe('proved')
  })

  it('exportName picks the named export; a missing one is MODEL_INVALID', async () => {
    const repo = escrowRepo()
    // The default export is a broken model: the named export must win over it.
    writeFileSync(join(repo.root, MODEL_PATH), `${escrowModel()}\nexport default { targetExports: [] }\n`)
    const named = await checkPropertyModel({ modelPath: join(repo.root, MODEL_PATH), repo: repo.root, exportName: 'escrowModel' })
    expect(named.ok).toBe(true)
    const missing = await checkPropertyModel({ modelPath: join(repo.root, MODEL_PATH), repo: repo.root, exportName: 'nope' })
    expect(missing.code).toBe('MODEL_INVALID')
    expect(/^the model file has no export named (\S+)$/.exec(missing.message ?? '')?.[1]).toBe('nope')
  })

  it('each model run is its own process (W1-B r3), so a file mutated on disk is seen, and so is its restore', async () => {
    const repo = escrowRepo()
    const r = row({ property_id: 'escrow-conserves' })
    expect((await runRowModel(repo.root, r)).ok).toBe(true)
    writeFileSync(join(repo.root, 'src/escrow.mjs'), BUGGY_ESCROW)
    const fresh = await runRowModel(repo.root, r)
    expect(fresh.code).toBe('INVARIANT_VIOLATED')
    // No module cache survives between runs: the restored bytes pass again.
    writeFileSync(join(repo.root, 'src/escrow.mjs'), ESCROW)
    expect((await runRowModel(repo.root, r)).ok).toBe(true)
  })

  it('a shadow model that never calls the target is SHADOW_MODEL_NO_TARGET_CALL', async () => {
    const repo = escrowRepo()
    const shadow = escrowModel().replace(
      "(s, cents) => (s.escrow !== null ? { refused: true } : { escrow: api.createEscrow(cents), deposited: cents })",
      "(s, cents) => (s.escrow !== null || cents <= 0 ? { refused: true } : { escrow: { held: cents, paid: 0, refunded: 0, settled: false }, deposited: cents })",
    ).replace(
      "(s, i) => (s.escrow === null ? { refused: true } : { escrow: api.settleEscrow(s.escrow, i.refund), deposited: s.deposited })",
      "(s, i) => (s.escrow === null || s.escrow.settled || i.refund > s.escrow.held ? { refused: true } : { escrow: { held: 0, paid: s.escrow.held - i.refund, refunded: i.refund, settled: true }, deposited: s.deposited })",
    ).replace(
      '(s.escrow === null || s.deposited + cents > 15000 ? { refused: true } : { escrow: api.addFunds(s.escrow, cents), deposited: s.deposited + cents })',
      '(s.escrow === null || s.escrow.settled || s.deposited + cents > 15000 ? { refused: true } : { escrow: { ...s.escrow, held: s.escrow.held + cents }, deposited: s.deposited + cents })',
    )
    expect(shadow).not.toContain('api.')
    writeFileSync(join(repo.root, MODEL_PATH), shadow)
    const r = await runRowModel(repo.root, row({ property_id: 'b' }))
    expect(r.code).toBe('SHADOW_MODEL_NO_TARGET_CALL')
    expect(r.ok).toBe(false)
  })
})

describe('verify mutate and the adaptive cap', () => {
  // v0.1.18: measured ~0.95 s solo (3 runs: 924-973 ms); it hit the 5 s default under the parallel suite. 30 s is ~30x solo.
  it('records mutants=<killed>/<tested>/<total_sites> and red_proven', { timeout: 30_000 }, async () => {
    const repo = escrowRepo()
    const sites = wholeFileSites(repo.root, ['src/escrow.mjs']).length
    expect(sites).toBe(15)
    // W1-B r3 F5: mutate never upgrades, so the row is synced (pass, red proven) by `verify run` first.
    // v0.1.18: the cap is fixed at 12 (the adaptive cap read the measured baseline: 6 under load).
    await verifyRun(repo.root, [], { mutantCap: 12 })
    const mutate = await verifyMutate(repo.root, [], { mutantCap: 12 })
    expect(mutate.errors).toEqual([])
    const r = ledgerRow(repo, 'escrow-conserves')
    expect(r?.mutants).toBe('3/12/15')
    expect(r?.red_proven).toBe(true)
    // W1-B r2 F3: was FAIL + ok false while the row stayed pass; a bounded partial kill with a kill in every covered file is a pass now, as in `verify run`.
    expect(mutateLineOf(mutate.lines[0])).toEqual({ verdict: 'pass', id: 'escrow-conserves', killed: 3, tested: 12, sitesTested: 12, sites: 15, cap: 12, survived: ['src/escrow.mjs:6 <=-><', 'src/escrow.mjs:11 <-><=', 'src/escrow.mjs:16 >->>='] })
    expect(mutate.ok).toBe(true)
    expect(r?.tier).not.toBe('exhaustive')
    expect(readFileSync(join(repo.root, 'src/escrow.mjs'), 'utf8')).toBe(ESCROW)
  })

  it('zero planted mutants is never a pass', async () => {
    const plain = row({ property_id: 'escrow-conserves', covered_files: ['src/plain.mjs'], status: 'pass', tier: 'bounded', red_proven: true })
    const repo = escrowRepo({ 'src/plain.mjs': 'export const plain = 1\n' }, [plain])
    // W1-B r3 F5 / r4 F4: mutate judges only a row that passes now (NEVER_FAILED included out), so the row is hand-pinned pass with a red.
    writeFileSync(join(repo.root, 'verify/ledger.tsv'), serializeVerifyLedger([{ ...plain, files_sha256: filesSha256(repo.root, pinnedFiles(plain)) }]))
    const mutate = await verifyMutate(repo.root)
    expect(mutate.ok).toBe(false)
    expect(mutate.lines).toEqual(['FAIL escrow-conserves. no mutant could be planted (0 site(s) in the covered files)'])
    expect(ledgerRow(repo, 'escrow-conserves')?.status).toBe('fail')
    expect(ledgerRow(repo, 'escrow-conserves')?.mutants).toBe('0/0/0')
  })

  it.each([
    [0, 12],
    [499, 12],
    [500, 6],
    [2500, 6],
    [2501, 3],
    [5000, 3],
    [5001, 0],
  ])('adaptiveMutantCap(%i) = %i', (ms, cap) => {
    expect(adaptiveMutantCap(ms)).toBe(cap)
  })
})

describe('the swarm gate, union merge and unknown ids', () => {
  it('touchedRowProblems reports STALE / FAIL / NEVER_FAILED rows of touched files only', () => {
    const repo = tempRepo()
    for (const f of ['a', 'b', 'c', 'd']) repo.write(`src/${f}.mjs`, `export const ${f} = 1\n`)
    const pin = (file: string): string => filesSha256(repo.root, [file])
    const t = (id: string, file: string, p: Partial<VerifyRow>): VerifyRow =>
      row({ property_id: id, kind: 'test', tier: 'sampled', status: 'pass', model_export: 'test:anchor', covered_files: [file], files_sha256: pin(file), red_proven: true, ...p })
    repo.write(
      'verify/ledger.tsv',
      serializeVerifyLedger([
        t('a-stale', 'src/a.mjs', { files_sha256: '0'.repeat(64) }),
        t('b-fail', 'src/b.mjs', { status: 'fail' }),
        t('c-never-failed', 'src/c.mjs', { red_proven: false }),
        t('d-pass', 'src/d.mjs', {}),
      ]),
    )
    expect(touchedRowProblems(repo.root, ['src/d.mjs', 'README.md'])).toEqual([])
    expect(touchedRowProblems(repo.root, ['src/a.mjs', 'src/d.mjs'])).toEqual([{ id: 'a-stale', verdict: 'STALE', detail: STALE_DETAIL }])
    expect(touchedRowProblems(repo.root, ['src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs']).map(r => `${r.id}:${r.verdict}`)).toEqual(['a-stale:STALE', 'b-fail:FAIL', 'c-never-failed:NEVER_FAILED'])
  })

  it('ensureLedgerUnionMerge writes the attribute once, and creates .git/info when absent', () => {
    const repo = tempRepo()
    const attributes = join(repo.root, '.git', 'info', 'attributes')
    writeFileSync(attributes, '*.png binary')
    ensureLedgerUnionMerge(repo.root)
    ensureLedgerUnionMerge(repo.root)
    expect(readFileSync(attributes, 'utf8').split('\n')).toEqual(['*.png binary', 'verify/ledger.tsv merge=union', ''])

    const bare = tempRepo()
    rmSync(join(bare.root, '.git', 'info'), { recursive: true, force: true })
    ensureLedgerUnionMerge(bare.root)
    expect(readFileSync(join(bare.root, '.git', 'info', 'attributes'), 'utf8')).toBe('verify/ledger.tsv merge=union\n')
  })

  it('a typo\'d id is an error, never "nothing to run"', async () => {
    const repo = escrowRepo()
    const run = await verifyRun(repo.root, ['escrow-conserve'])
    expect(run.ok).toBe(false)
    expect(run.errors).toEqual(['no row "escrow-conserve" in verify/ledger.tsv'])
    const mutate = await verifyMutate(repo.root, ['nope'])
    expect(mutate.ok).toBe(false)
    expect(mutate.errors).toEqual(['no row "nope" in verify/ledger.tsv'])
  })
})

describe('verify CLI', () => {
  // v0.1.18: 613 ms solo, it hit or neared the 5 s default under the parallel suite; 30 s explicit.
  it('verifyMain: JSON status, exit 0 when clean, exit 1 on a FAIL run', { timeout: 30_000 }, async () => {
    const good = escrowRepo()
    const out: string[] = []
    expect(await verifyMain(['run', '--json'], text => out.push(text), good.root)).toBe(0)
    expect(await verifyMain(['status', '--json'], text => out.push(text), good.root)).toBe(0)
    const status = JSON.parse(out[1] as string) as { ok: boolean; rows: unknown[]; elapsed_ms: number }
    expect(status.ok).toBe(true)
    expect(status.rows).toEqual([{ id: 'escrow-conserves', verdict: 'pass', detail: 'block, bounded (not a proof)' }])
    // v0.1.18: the fastest of 3 status runs: its own cost, not a loaded machine's scheduling noise.
    const again: string[] = []
    for (let round = 0; round < 2; round++) await verifyMain(['status', '--json'], text => again.push(text), good.root)
    expect(Math.min(status.elapsed_ms, ...again.map(text => (JSON.parse(text) as { elapsed_ms: number }).elapsed_ms))).toBeLessThan(150)

    const bad = escrowRepo({ 'src/escrow.mjs': BUGGY_ESCROW })
    const lines: string[] = []
    expect(await verifyMain(['run', '--repo', bad.root], text => lines.push(text), good.root)).toBe(1)
    expect(lines.map(runFailOf)).toEqual([{ id: 'escrow-conserves', code: 'INVARIANT_VIOLATED', counterexample: SHORTEST }])
    expect(await verifyMain(['status'], () => {}, bad.root)).toBe(1)
    const usage = await expectFailure(verifyMain(['frobnicate'], () => {}, bad.root), 'USAGE', 'PREREQUISITE')
    // The separators are part of the list: "a, b, c or d".
    expect(/^verify needs (\w+), (\w+), (\w+) or (\w+) \(/.exec(usage.message)?.slice(1)).toEqual(['status', 'cover', 'run', 'mutate'])
  })

  // v0.1.18: 904 ms solo, it hit or neared the 5 s default under the parallel suite; 30 s explicit.
  it('dist/supervisor-cli.mjs verify: status JSON exit 0, run exit 1 on FAIL', { timeout: 30_000 }, async () => {
    const cli = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
    expect(existsSync(cli)).toBe(true)
    const good = escrowRepo()
    expect((await runCli(cli, ['verify', 'run', '--repo', good.root], good.root)).code).toBe(0)
    const status = await runCli(cli, ['verify', 'status', '--json'], good.root)
    expect(status.code).toBe(0)
    expect(status.json.ok).toBe(true)
    expect(status.json.rows).toEqual([{ id: 'escrow-conserves', verdict: 'pass', detail: 'block, bounded (not a proof)' }])
    const bad = escrowRepo({ 'src/escrow.mjs': BUGGY_ESCROW })
    const run = await runCli(cli, ['verify', 'run', '--repo', bad.root], bad.root)
    expect(run.code).toBe(1)
    expect(run.stdout.split('\n').map(runFailOf)).toContainEqual({ id: 'escrow-conserves', code: 'INVARIANT_VIOLATED', counterexample: SHORTEST })
    const usage = await runCli(cli, ['verify'], bad.root)
    expect(usage.code).toBe(2)
  })
})
