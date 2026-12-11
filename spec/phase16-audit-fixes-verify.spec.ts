// v0.1.16 audit fixes for the verify ledger (P1-4, P1-5, P1-7, P1-8): a model must be sensitive to
// planted mutants of the code it covers, exhaustive only on a full kill (re-mutated after STALE),
// constant checks and shadow models refused, a missing covered file BROKEN, and `verify cover`
// COVERED only for a row that passes now.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { checkPropertyModel, isConstantTrueCheck, PROPERTY_FAILURE_CODES } from '../supervisor/property-checker'
import { filesSha256, pinnedFiles, readVerifyLedger, serializeVerifyLedger, verifyCover, verifyMain, verifyMutate, verifyRun, verifyStatus } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeEach(() => forbidNetwork())
afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

// ---------------------------------------------------------------------------------------------
// Fixtures: a two-slot gate, a model that checks it, one that calls it and ignores the answer.

const GATE = `export function open(used, limit) {
  return used < limit
}
`
// The model never checks label: its mutants survive, so a full kill is no longer possible.
const LABEL = `export function label(used) {
  return used > 0 ? 'busy' : 'idle'
}
`

type GateParts = { step?: string; invariant?: string; postcondition?: string; liveness?: string; module?: string }

function gateModel(p: GateParts = {}): string {
  return `let g
export const gateModel = {
  targetExports: [{ modulePath: '${p.module ?? 'src/gate.mjs'}', symbols: ['open'] }],
  bind(e) { g = e['${p.module ?? 'src/gate.mjs'}'] },
  initialStates: [{ used: 0 }],
  actions: {
    take: {
      inputs: [1],
      precondition: s => s.used < 2,
      step: ${p.step ?? "(s, n) => (g.open(s.used, 2) ? { used: s.used + n } : { refused: true })"},
      postcondition: ${p.postcondition ?? '(b, n, a) => a.used === b.used + n'},
    },
  },
  invariants: { 'never-over': ${p.invariant ?? 's => s.used <= 2'} },
  liveness: { full: { isGoal: ${p.liveness ?? 's => s.used === 2'} } },
}
`
}
// Tautological: calls open, ignores what it returns, decides from its own copy of the rule.
const BLIND_STEP = '(s, n) => { g.open(s.used, 2); return s.used < 2 ? { used: s.used + n } : { refused: true } }'

const MODEL = 'verify/models/gate.model.mjs'

function gateRow(p: Partial<VerifyRow> = {}): VerifyRow {
  return {
    property_id: 'gate',
    kind: 'block',
    tier: 'unverified',
    status: 'never_run',
    covered_files: ['src/gate.mjs'],
    files_sha256: '-',
    model_export: `${MODEL}#gateModel`,
    red_proven: false,
    mutants: '-',
    updated_commit: '-',
    ...p,
  }
}

function gateRepo(rows: VerifyRow[] = [gateRow()], model = gateModel(), code = GATE): TempRepo {
  const repo = tempRepo()
  repo.write('src/gate.mjs', code)
  repo.write(MODEL, model)
  repo.write('verify/ledger.tsv', serializeVerifyLedger(rows))
  return repo
}

/** A row as `verify run` leaves it after a clean sync: pass, synced bytes, red proven unless told otherwise. */
function synced(repo: TempRepo, p: Partial<VerifyRow> = {}): VerifyRow {
  const draft = gateRow({ status: 'pass', tier: 'bounded', red_proven: true, mutants: '1/1/1', ...p })
  return { ...draft, files_sha256: filesSha256(repo.root, pinnedFiles(draft)) }
}

async function cli(repo: TempRepo, ...argv: string[]): Promise<{ code: number; out: string }> {
  let out = ''
  const code = await verifyMain(argv, text => (out += text), repo.root)
  return { code, out }
}

const ledgerRow = (repo: TempRepo, id = 'gate'): VerifyRow | undefined => readVerifyLedger(repo.root)?.rows.find(row => row.property_id === id)

// ---------------------------------------------------------------------------------------------

describe('P1-5: verify run re-mutates every passing model (mutant sensitivity)', () => {
  it('P1-5: a model that checks the gate kills every mutant and earns exhaustive', async () => {
    const repo = gateRepo()
    const report = await verifyRun(repo.root)
    expect(report.lines.map(line => line.line)).toEqual(['pass gate. block, exhaustive (3 states)'])
    const row = ledgerRow(repo)
    expect(row).toMatchObject({ status: 'pass', tier: 'exhaustive', red_proven: true })
    const [killed, tested] = (row?.mutants ?? '-').split('/').map(Number)
    expect(tested).toBeGreaterThan(0)
    expect(killed).toBe(tested)
  })

  it('P1-5: a tautological model (calls the target, ignores it) fails PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS, exit 1', async () => {
    const repo = gateRepo([gateRow()], gateModel({ step: BLIND_STEP }))
    const { code, out } = await cli(repo, 'run')
    expect(out).toMatch(/^FAIL gate\. PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS: 0\/\d+ planted mutants made the model fail/)
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
    expect(PROPERTY_FAILURE_CODES).toContain('PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS')
  })

  it('P1-5: a model whose covered file it never calls is SHADOW_MODEL_NO_TARGET_CALL', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/other.mjs'] })])
    repo.write('src/other.mjs', 'export function other(n) {\n  return n + 1\n}\n')
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(false)
    expect(report.lines[0]?.line).toMatch(/^FAIL gate\. SHADOW_MODEL_NO_TARGET_CALL: .*covered file \(src\/other\.mjs\)/)
  })
})

describe('P1-4: exhaustive only on a full kill', () => {
  it('P1-4: a partial kill on an unclaimed row is bounded, never exhaustive', async () => {
    const repo = gateRepo([gateRow()], gateModel(), GATE + LABEL)
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(true)
    expect(report.lines[0]?.line).toMatch(/^pass gate\. block, bounded \(not a proof\) \(3 states, \d+\/\d+ mutants killed; survived: src\/gate\.mjs:5 /)
    const row = ledgerRow(repo)
    expect(row?.tier).toBe('bounded')
    const [killed, tested] = (row?.mutants ?? '-').split('/').map(Number)
    expect(killed).toBeGreaterThan(0)
    expect(killed).toBeLessThan(tested as number)
    expect(verifyStatus(repo.root).rows).toEqual([{ id: 'gate', verdict: 'pass', detail: 'block, bounded (not a proof)' }])
  })

  it('P1-4: a row claiming exhaustive with a surviving mutant fails SURVIVING_MODEL_MUTANT naming the site, exit 1', async () => {
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE + LABEL)
    repo.write(MODEL, gateModel())
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { tier: 'exhaustive' })]))
    const { code, out } = await cli(repo, 'run')
    expect(out).toMatch(/^FAIL gate\. SURVIVING_MODEL_MUTANT: \d+\/\d+ mutants killed; survived: src\/gate\.mjs:5 .*; strengthen the model or set the row's tier to bounded$/)
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'exhaustive', red_proven: true })
    expect(verifyStatus(repo.root).rows[0]?.verdict).toBe('FAIL')
  })

  it('P1-4: verify mutate never leaves a survivor-bearing row "pass exhaustive"', async () => {
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE + LABEL)
    repo.write(MODEL, gateModel())
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { tier: 'exhaustive' })]))
    const report = await verifyMutate(repo.root)
    expect(report.ok).toBe(false)
    expect(report.lines[0]).toMatch(/^FAIL gate\. mutants \d+\/\d+ killed .*; survived: src\/gate\.mjs:5 /)
    expect(ledgerRow(repo)?.status).toBe('fail')
    expect(verifyStatus(repo.root).ok).toBe(false)
  })

  it('P1-4: verify mutate with 0 kills clears red_proven and fails the row', async () => {
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE)
    repo.write(MODEL, gateModel({ step: BLIND_STEP }))
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    expect((await verifyMutate(repo.root)).ok).toBe(false)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
  })

  it('P1-4: STALE then run re-mutates before exhaustive comes back', async () => {
    const repo = gateRepo()
    expect((await verifyRun(repo.root)).ok).toBe(true)
    expect(ledgerRow(repo)?.tier).toBe('exhaustive')
    repo.write('src/gate.mjs', GATE + LABEL)
    expect(verifyStatus(repo.root).rows[0]?.verdict).toBe('STALE')
    const { code, out } = await cli(repo, 'run')
    expect(out).toMatch(/^FAIL gate\. SURVIVING_MODEL_MUTANT: .*survived: src\/gate\.mjs:5 /)
    expect(code).toBe(1)
    expect(ledgerRow(repo)?.status).toBe('fail')
  })

  it('P1-4: the live seam replay (quota-block claimed exhaustive, survivors) fails instead of passing', async () => {
    const repo = tempRepo()
    repo.write('src/quota.mjs', "export function checkQuota(used, limit) {\n  if (!Number.isInteger(used) || !Number.isInteger(limit) || used < 0 || limit < 0) return false\n  return used < limit\n}\n")
    repo.write('src/dispatcher.mjs', "import { checkQuota } from './quota.mjs'\nexport function dispatch(used, limit) {\n  if (checkQuota(used, limit)) return { status: 'sent', used: used + 1 }\n  return { status: 'throttled', used }\n}\n")
    repo.write('verify/models/quota.model.mjs', `let q, d
export const quotaModel = {
  targetExports: [{ modulePath: 'src/quota.mjs', symbols: ['checkQuota'] }, { modulePath: 'src/dispatcher.mjs', symbols: ['dispatch'] }],
  bind(x) { q = x['src/quota.mjs']; d = x['src/dispatcher.mjs'] },
  initialStates: [{ used: 0, limit: 2, last: null }],
  actions: {
    send: { inputs: [1], allowTotalPrecondition: true, precondition: s => s.used <= s.limit, step: s => { const r = d.dispatch(s.used, s.limit); return { used: r.used, limit: s.limit, last: r.status } }, postcondition: (b, _i, a) => (b.used < b.limit ? a.last === 'sent' && a.used === b.used + 1 : a.last === 'throttled' && a.used === b.used) },
    probe: { inputs: [0], allowTotalPrecondition: true, precondition: s => s.used <= s.limit, step: s => ({ ...s, last: q.checkQuota(s.used, s.limit) ? 'open' : 'closed' }), postcondition: (b, _i, a) => (a.last === 'open') === (b.used < b.limit) },
  },
  invariants: { 'never-over-limit': s => s.used <= s.limit },
  liveness: { 'reaches-throttle': { isGoal: s => s.last === 'throttled' } },
}
`)
    const draft = gateRow({ property_id: 'quota-block', tier: 'exhaustive', status: 'pass', red_proven: true, covered_files: ['src/dispatcher.mjs', 'src/quota.mjs'], model_export: 'verify/models/quota.model.mjs#quotaModel' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([{ ...draft, files_sha256: filesSha256(repo.root, pinnedFiles(draft)) }]))
    const { code, out } = await cli(repo, 'run')
    expect(out).toMatch(/^FAIL quota-block\. SURVIVING_MODEL_MUTANT: \d+\/\d+ mutants killed; survived: src\/quota\.mjs:/)
    expect(code).toBe(1)
  })
})

describe('P1-5: anti-tautology checks in the property checker', () => {
  it('P1-5: a constant-true invariant is VACUOUS_CONSTANT_CHECK', async () => {
    const repo = gateRepo([gateRow()], gateModel({ invariant: '() => true' }))
    const result = await checkPropertyModel({ modelPath: join(repo.root, MODEL), repo: repo.root, exportName: 'gateModel', requireSixQuestions: true })
    expect(result).toMatchObject({ ok: false, code: 'VACUOUS_CONSTANT_CHECK' })
    expect(result.message).toContain('invariant never-over')
    expect(PROPERTY_FAILURE_CODES).toContain('VACUOUS_CONSTANT_CHECK')
  })

  it('P1-5: a constant-true postcondition is VACUOUS_CONSTANT_CHECK', async () => {
    const repo = gateRepo([gateRow()], gateModel({ postcondition: '(b, n, a) => 1 === 1' }))
    const result = await checkPropertyModel({ modelPath: join(repo.root, MODEL), repo: repo.root, exportName: 'gateModel' })
    expect(result).toMatchObject({ ok: false, code: 'VACUOUS_CONSTANT_CHECK' })
    expect(result.message).toContain('postcondition of take')
  })

  it('P1-5: isConstantTrueCheck tells a real check from a constant one', () => {
    expect(isConstantTrueCheck(() => true, 1)).toBe(true)
    expect(isConstantTrueCheck((s: unknown) => s !== undefined, 1)).toBe(true)
    expect(isConstantTrueCheck((s: { used: number }) => s.used <= 2, 1)).toBe(false)
    expect(isConstantTrueCheck((n: number) => n >= 0, 1)).toBe(false)
    expect(isConstantTrueCheck(() => false, 1)).toBe(false)
  })

  it('P1-5 regression: one reachable state is still VACUOUS (state space / dead transition)', async () => {
    const repo = gateRepo([gateRow()], gateModel({ step: '(s, n) => (g.open(s.used, 0) ? { used: s.used + n } : { refused: true })' }).replace('precondition: s => s.used < 2', 'precondition: s => s.used < 0'))
    const result = await checkPropertyModel({ modelPath: join(repo.root, MODEL), repo: repo.root, exportName: 'gateModel' })
    expect(result.ok).toBe(false)
    expect(result.code).toMatch(/^VACUOUS_(STATE_SPACE|DEAD_TRANSITION)$/)
  })
})

describe('P1-7: verify run refuses a row whose covered file is gone', () => {
  it('P1-7: a missing covered file is BROKEN, exit 1, and the row is marked broken', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/gate.mjs', 'src/gone.mjs'] })])
    const { code, out } = await cli(repo, 'run')
    expect(out).toBe('BROKEN (missing covered file: src/gone.mjs) gate')
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified' })
  })

  it('P1-7: a covered file that is a symlink out of the repo, or a directory, is BROKEN', async () => {
    const outside = join(tmpdir(), `cswarm-outside-${process.pid}.mjs`)
    writeFileSync(outside, 'export const x = 1\n')
    const repo = gateRepo([gateRow({ covered_files: ['src/gate.mjs', 'src/link.mjs'] }), gateRow({ property_id: 'gate-dir', covered_files: ['src/gate.mjs', 'src/dir'] })])
    symlinkSync(outside, join(repo.root, 'src/link.mjs'))
    mkdirSync(join(repo.root, 'src/dir'))
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(false)
    expect(report.lines.map(line => line.line)).toEqual(['BROKEN (missing covered file: src/link.mjs) gate', 'BROKEN (missing covered file: src/dir) gate-dir'])
  })

  it('P1-7: a test row with a missing covered file is BROKEN too (not skipped)', async () => {
    const repo = gateRepo([gateRow({ property_id: 'gate-test', kind: 'test', tier: 'sampled', model_export: 'test:anchor', covered_files: ['src/gone.mjs'] })])
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(false)
    expect(report.lines[0]?.line).toBe('BROKEN (missing covered file: src/gone.mjs) gate-test')
  })
})

describe('P1-8: verify cover is COVERED only for a row that passes now', () => {
  it('P1-8: a passing, synced, red-proven row is COVERED (exit 0)', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    expect(await cli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 0, out: 'COVERED (gate) src/gate.mjs' })
  })

  it('P1-8: a stale row is STALE (exit 1)', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    repo.write('src/gate.mjs', GATE + LABEL)
    expect(await cli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 1, out: 'STALE (gate) src/gate.mjs' })
  })

  it('P1-8: never-red, failing and never-run rows are BROKEN (exit 1)', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { red_proven: false })]))
    expect(await cli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 1, out: 'BROKEN (gate) src/gate.mjs' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { status: 'fail', tier: 'unverified' })]))
    expect(await cli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 1, out: 'BROKEN (gate) src/gate.mjs' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([gateRow()]))
    const report = verifyCover(repo.root, ['src/gate.mjs'])
    expect(report.ok).toBe(false)
    expect(report.verdicts).toEqual([{ file: 'src/gate.mjs', verdict: 'BROKEN', detail: 'gate' }])
  })

  it('P1-8: an uncovered file stays NO RULE (exit 1)', async () => {
    const repo = gateRepo()
    repo.write('src/free.mjs', 'export const free = 1\n')
    expect(await cli(repo, 'cover', 'src/free.mjs')).toEqual({ code: 1, out: 'NO RULE (src/free.mjs)' })
  })
})
