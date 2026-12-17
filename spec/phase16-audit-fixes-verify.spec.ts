// v0.1.16 audit fixes for the verify ledger (P1-4, P1-5, P1-7, P1-8): a model must be sensitive to
// planted mutants of the code it covers, exhaustive only on a full kill (re-mutated after STALE),
// constant checks and shadow models refused, a missing covered file BROKEN, and `verify cover`
// COVERED only for a row that passes now.
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { checkPropertyModel, isConstantTrueCheck, PROPERTY_FAILURE_CODES } from '../supervisor/property-checker'
import { filesSha256, MUTANTS_PER_FILE_BEFORE_UNDETECTED, mutantVerdict, mutateRow, pinnedFiles, readVerifyLedger, runRowModel, serializeVerifyLedger, verifyCover, verifyMain, verifyMutate, verifyRun, verifyStatus } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { wholeFileSites } from '../supervisor/mutation-gate'
import { PLUGIN_ROOT } from '../supervisor/support'
import { cleanupTemp, expectNames, failureOf, forbidNetwork, tempDir, tempRepo } from './helpers'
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
// #127: readers. A verify line is asserted as the fields it carries (verdict, row id, code, tier,
// counts, and the sites, files and commands it names), never as a pinned sentence. Each reader
// throws on a line of any other shape, so a changed format still fails the test.

type VerifyLine = {
  verdict: string
  id: string
  /** Everything after `<id>. `. */
  detail: string
  /** A run pass line's `<kind>, <tier> (<n> states[, <note>])`; `bounded` only with its `(not a proof)` caveat; note '' when there is none. */
  kind?: string
  tier?: string
  states?: number
  note: string
  /** The first `CODE:` in the detail. */
  code?: string
  /** K/T of `K/T mutants killed`, `mutants K/T killed` or `0/T planted mutants`. */
  killed?: number
  tested?: number
  /** A mutate line's `(T/S sites, cap C)`: S and C. */
  totalSites?: number
  cap?: number
  /** The `file:line` of each site listed (`, `-separated) after the first `; survived: `. */
  survived: string[]
  /** `N timed out|crashed (counted killed)` and `N timed out|crashed not counted` as [kind, N] pairs in line order (kind timed_out / crashed). */
  counted: Array<[string, number]>
  uncounted: Array<[string, number]>
  /** The files of `no mutant of <files> was detected` and of `the mutants of <files> ... only crashed or timed out`. */
  undetected: string[]
  crashOnly: string[]
  /** Each backticked command the line tells the person to run. */
  commands: string[]
}

const fileList = (list: string | undefined): string[] => (list === undefined ? [] : list.split(', '))
const tallyOfKind = (detail: string, pattern: RegExp): Array<[string, number]> =>
  [...detail.matchAll(pattern)].map(match => [(match[2] as string).replace(' ', '_'), Number(match[1])])

/** The failure code: at the start of the detail, after `; ` (a mutate line's counts) or inside `(` (a thrown error). */
const CODE_AT = /(?:^|; |\()([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+): /
/** `K/T mutants killed` or `0/T planted mutants made …`: at the start of the detail or a note, after `CODE: ` or `, `. */
const KILLS_AT = /(?:^|: |, )(\d+)\/(\d+) (?:mutants killed(?=$|[;,)])|planted mutants made )/
/** A mutate line's `mutants K/T killed (T/S sites, cap C…)`, always at the start of the detail. */
const MUTATE_KILLS_AT = /^mutants (\d+)\/(\d+) killed \(/

/** One `verify run|mutate|status` row line (`<verdict> <id>. <detail>`) as fields. */
function readVerifyLine(line: string): VerifyLine {
  const row = /^(pass|FAIL|STALE|NEVER_RUN|NEVER_FAILED|skip|WAIVED) ([\w.-]+)\. ([^\n]+)$/.exec(line)
  if (row === null) throw new Error(`not a verify row line: ${JSON.stringify(line)}`)
  const [, verdict, id, detail] = row as unknown as [string, string, string, string]
  const head = /^(\w+), (exhaustive|bounded \(not a proof\)|sampled) \((\d+) states(?:, (.*))?\)$/.exec(detail)
  const kills = KILLS_AT.exec(detail) ?? MUTATE_KILLS_AT.exec(detail)
  const code = CODE_AT.exec(detail)
  const sites = /\(\d+\/(\d+) sites, cap (\d+)/.exec(detail)
  const survived = fileList(/; survived: ([^;]*)/.exec(detail)?.[1]).map(label => {
    const site = /^([^\s:]+:\d+)\b/.exec(label)
    if (site === null) throw new Error(`not a survivor site: ${JSON.stringify(label)} in ${JSON.stringify(line)}`)
    return site[1] as string
  })
  return {
    verdict,
    id,
    detail,
    ...(head === null ? {} : { kind: head[1], tier: (head[2] as string).split(' ')[0], states: Number(head[3]) }),
    note: head?.[4] ?? '',
    ...(code === null ? {} : { code: code[1] }),
    ...(kills === null ? {} : { killed: Number(kills[1]), tested: Number(kills[2]) }),
    ...(sites === null ? {} : { totalSites: Number(sites[1]), cap: Number(sites[2]) }),
    survived,
    counted: tallyOfKind(detail, /(\d+) (timed out|crashed) \(counted killed\)/g),
    uncounted: tallyOfKind(detail, /(\d+) (timed out|crashed) not counted/g),
    undetected: fileList(/no mutant of (.+?)(?: \(\+\d+ more\))? was detected/.exec(detail)?.[1]),
    crashOnly: fileList(/the mutants of (.+?)(?: \(\+\d+ more\))? the model detected only crashed or timed out/.exec(detail)?.[1]),
    commands: [...detail.matchAll(/`([^`]+)`/g)].map(match => match[1] as string),
  }
}

/** The whole line of a gate row that passed exhaustive on the 3-state model, with no note. */
function expectExhaustive(line: string | undefined): void {
  expect(readVerifyLine(line ?? '')).toMatchObject({ verdict: 'pass', id: 'gate', kind: 'block', tier: 'exhaustive', states: 3, note: '' })
}

/** `BROKEN (missing covered file: <file>) <id>` as its file and row id. */
function readMissingCovered(line: string | undefined): { file: string; id: string } {
  const match = /^BROKEN \(missing covered file: (\S+)\) ([\w.-]+)$/.exec(line ?? '')
  if (match === null) throw new Error(`not a missing-covered-file line: ${JSON.stringify(line)}`)
  return { file: match[1] as string, id: match[2] as string }
}

/** `BROKEN <subject>: <detail>` as its subject (a code or a path), the detail, and the pid it names. */
function readBroken(line: string | undefined): { subject: string; detail: string; pid?: number } {
  const match = /^BROKEN (\S+?): ([^\n]+)$/.exec(line ?? '')
  if (match === null) throw new Error(`not a BROKEN line: ${JSON.stringify(line)}`)
  const pid = /\(pid (\d+)\)/.exec(match[2] as string)
  return { subject: match[1] as string, detail: match[2] as string, ...(pid === null ? {} : { pid: Number(pid[1]) }) }
}

/** `warning <subject>: <detail>` as its subject (a lock or backup file), the detail, and the pid it names. */
function readWarning(line: string | undefined): { subject: string; detail: string; pid?: number } {
  const match = /^warning (\S+?): ([^\n]+)$/.exec(line ?? '')
  if (match === null) throw new Error(`not a warning line: ${JSON.stringify(line)}`)
  const pid = /\bpid (\d+)\b/.exec(match[2] as string)
  return { subject: match[1] as string, detail: match[2] as string, ...(pid === null ? {} : { pid: Number(pid[1]) }) }
}

/** `broke a stale lock of pid <pid> (not alive|never written)`: the broken lock's pid and why it was stale. */
function staleLockOf(detail: string): { pid: number; why: string } {
  const match = /^broke a stale lock of pid (\d+) \((not alive|never written)\)$/.exec(detail)
  if (match === null) throw new Error(`not a stale-lock warning: ${JSON.stringify(detail)}`)
  return { pid: Number(match[1]), why: match[2] as string }
}

/** VERIFY_LOCKED's `<path> is not a readable lock file (<kinds>); waited <N> ms; <advice>`: the path and the wait. */
function unusableLockOf(detail: string): { path: string; waitedMs: number } {
  const match = /^(\S+) is not a readable lock file \(a directory, a dangling symlink or an unreadable file\); waited (\d+) ms; remove it by hand once no verify run is using this tree$/.exec(detail)
  if (match === null) throw new Error(`not an unusable-lock refusal: ${JSON.stringify(detail)}`)
  return { path: match[1] as string, waitedMs: Number(match[2]) }
}

/** `VERIFY_MODEL_TIMEOUT: the model did not finish within <N> ms` as N. */
function timeoutOf(detail: string): number {
  const match = /^VERIFY_MODEL_TIMEOUT: the model did not finish within (\d+) ms$/.exec(detail)
  if (match === null) throw new Error(`not a model-timeout line: ${JSON.stringify(detail)}`)
  return Number(match[1])
}

/** `restored <file> from an interrupted mutant run` as the file restored. */
function readRestored(line: string | undefined): string {
  const match = /^restored (\S+) from an interrupted mutant run$/.exec(line ?? '')
  if (match === null) throw new Error(`not a restored line: ${JSON.stringify(line)}`)
  return match[1] as string
}

// ---------------------------------------------------------------------------------------------

// P1-5.
describe('verify run re-mutates every passing model (mutant sensitivity)', () => {
  // P1-5.
  it('a model that checks the gate kills every mutant and earns exhaustive', async () => {
    const repo = gateRepo()
    const report = await verifyRun(repo.root)
    expect(report.lines.map(line => line.line)).toEqual(['pass gate. block, exhaustive (3 states)'])
    const row = ledgerRow(repo)
    expect(row).toMatchObject({ status: 'pass', tier: 'exhaustive', red_proven: true })
    const [killed, tested] = (row?.mutants ?? '-').split('/').map(Number)
    expect(tested).toBeGreaterThan(0)
    expect(killed).toBe(tested)
  })

  // P1-5.
  it('a tautological model (calls the target, ignores it) fails PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS, exit 1', async () => {
    const repo = gateRepo([gateRow()], gateModel({ step: BLIND_STEP }))
    const { code, out } = await cli(repo, 'run')
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', killed: 0 })
    expect(line.tested).toBeGreaterThan(0)
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
    expect(PROPERTY_FAILURE_CODES).toContain('PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS')
  })

  // P1-5.
  it('a model whose covered file it never calls is SHADOW_MODEL_NO_TARGET_CALL', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/other.mjs'] })])
    repo.write('src/other.mjs', 'export function other(n) {\n  return n + 1\n}\n')
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(false)
    const line = readVerifyLine(report.lines[0]?.line ?? '')
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SHADOW_MODEL_NO_TARGET_CALL' })
    expectNames(line.detail, '(src/other.mjs)')
  })
})

// P1-4.
describe('exhaustive only on a full kill', () => {
  // P1-4.
  it('a partial kill on an unclaimed row is bounded, never exhaustive', async () => {
    const repo = gateRepo([gateRow()], gateModel(), GATE + LABEL)
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(true)
    const line = readVerifyLine(report.lines[0]?.line ?? '')
    expect(line).toMatchObject({ verdict: 'pass', id: 'gate', kind: 'block', tier: 'bounded', states: 3 })
    expect(line.tested).toBeGreaterThan(0)
    expect(line.survived[0]).toBe('src/gate.mjs:5')
    const row = ledgerRow(repo)
    expect(row?.tier).toBe('bounded')
    const [killed, tested] = (row?.mutants ?? '-').split('/').map(Number)
    expect(killed).toBeGreaterThan(0)
    expect(killed).toBeLessThan(tested as number)
    expect(verifyStatus(repo.root).rows).toEqual([{ id: 'gate', verdict: 'pass', detail: 'block, bounded (not a proof)' }])
  })

  // P1-4.
  it('a row claiming exhaustive with a surviving mutant fails SURVIVING_MODEL_MUTANT naming the site, exit 1', async () => {
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE + LABEL)
    repo.write(MODEL, gateModel())
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { tier: 'exhaustive' })]))
    const { code, out } = await cli(repo, 'run')
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT' })
    expect(line.tested).toBeGreaterThan(0)
    expect(line.survived[0]).toBe('src/gate.mjs:5')
    // The way out, exactly the suffix swarm-engine.ts's BOUNDED_ADVICE strips from an upstream row's line.
    // prose-pin-ok: this advice is the contract swarm-engine's BOUNDED_ADVICE regex matches; a reworded one goes unstripped.
    expect(line.detail).toMatch(/; strengthen the model or set the row's tier to bounded$/)
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'exhaustive', red_proven: true })
    expect(verifyStatus(repo.root).rows[0]?.verdict).toBe('FAIL')
  })

  // P1-4.
  it('verify mutate never leaves a survivor-bearing row "pass exhaustive"', async () => {
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE + LABEL)
    repo.write(MODEL, gateModel())
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { tier: 'exhaustive' })]))
    const report = await verifyMutate(repo.root)
    expect(report.ok).toBe(false)
    const line = readVerifyLine(report.lines[0] ?? '')
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate' })
    expect(line.tested).toBeGreaterThan(0)
    expect(line.survived[0]).toBe('src/gate.mjs:5')
    expect(ledgerRow(repo)?.status).toBe('fail')
    expect(verifyStatus(repo.root).ok).toBe(false)
  })

  // P1-4.
  it('verify mutate with 0 kills clears red_proven and fails the row', async () => {
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE)
    repo.write(MODEL, gateModel({ step: BLIND_STEP }))
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    expect((await verifyMutate(repo.root)).ok).toBe(false)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
  })

  // P1-4.
  it('STALE then run re-mutates before exhaustive comes back', async () => {
    const repo = gateRepo()
    expect((await verifyRun(repo.root)).ok).toBe(true)
    expect(ledgerRow(repo)?.tier).toBe('exhaustive')
    repo.write('src/gate.mjs', GATE + LABEL)
    expect(verifyStatus(repo.root).rows[0]?.verdict).toBe('STALE')
    const { code, out } = await cli(repo, 'run')
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT' })
    expect(line.survived[0]).toBe('src/gate.mjs:5')
    expect(code).toBe(1)
    expect(ledgerRow(repo)?.status).toBe('fail')
  })

  // P1-4.
  it('the live seam replay (quota-block claimed exhaustive, survivors) fails instead of passing', { timeout: 30_000 }, async () => {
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
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'quota-block', code: 'SURVIVING_MODEL_MUTANT' })
    expect(line.tested).toBeGreaterThan(0)
    expect(line.survived[0]).toMatch(/^src\/quota\.mjs:\d+$/)
    expect(code).toBe(1)
  })
})

// P1-5.
describe('anti-tautology checks in the property checker', () => {
  // P1-5.
  it('a constant-true invariant is VACUOUS_CONSTANT_CHECK', async () => {
    const repo = gateRepo([gateRow()], gateModel({ invariant: '() => true' }))
    const result = await checkPropertyModel({ modelPath: join(repo.root, MODEL), repo: repo.root, exportName: 'gateModel', requireSixQuestions: true })
    expect(result).toMatchObject({ ok: false, code: 'VACUOUS_CONSTANT_CHECK' })
    expect(result.message).toContain('invariant never-over')
    expect(PROPERTY_FAILURE_CODES).toContain('VACUOUS_CONSTANT_CHECK')
  })

  // P1-5.
  it('a constant-true postcondition is VACUOUS_CONSTANT_CHECK', async () => {
    const repo = gateRepo([gateRow()], gateModel({ postcondition: '(b, n, a) => 1 === 1' }))
    const result = await checkPropertyModel({ modelPath: join(repo.root, MODEL), repo: repo.root, exportName: 'gateModel' })
    expect(result).toMatchObject({ ok: false, code: 'VACUOUS_CONSTANT_CHECK' })
    expectNames(result.message, 'postcondition', 'take')
  })

  // P1-5.
  it('isConstantTrueCheck tells a real check from a constant one', () => {
    expect(isConstantTrueCheck(() => true, 1)).toBe(true)
    expect(isConstantTrueCheck((s: unknown) => s !== undefined, 1)).toBe(true)
    expect(isConstantTrueCheck((s: { used: number }) => s.used <= 2, 1)).toBe(false)
    expect(isConstantTrueCheck((n: number) => n >= 0, 1)).toBe(false)
    expect(isConstantTrueCheck(() => false, 1)).toBe(false)
  })

  // P1-5 regression.
  it('one reachable state is still VACUOUS (state space / dead transition)', async () => {
    const repo = gateRepo([gateRow()], gateModel({ step: '(s, n) => (g.open(s.used, 0) ? { used: s.used + n } : { refused: true })' }).replace('precondition: s => s.used < 2', 'precondition: s => s.used < 0'))
    const result = await checkPropertyModel({ modelPath: join(repo.root, MODEL), repo: repo.root, exportName: 'gateModel' })
    expect(result.ok).toBe(false)
    expect(result.code).toMatch(/^VACUOUS_(STATE_SPACE|DEAD_TRANSITION)$/)
  })
})

// P1-7.
describe('verify run refuses a row whose covered file is gone', () => {
  // P1-7.
  it('a missing covered file is BROKEN, exit 1, and the row is marked broken', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/gate.mjs', 'src/gone.mjs'] })])
    const { code, out } = await cli(repo, 'run')
    expect(readMissingCovered(out)).toEqual({ file: 'src/gone.mjs', id: 'gate' })
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified' })
  })

  // P1-7.
  it('a covered file that is a symlink out of the repo, or a directory, is BROKEN', async () => {
    // v0.1.17: outside the repo but inside a tracked temp dir (removed with it), never a bare /tmp file.
    const outside = join(tempDir(), `cswarm-outside-${process.pid}.mjs`)
    writeFileSync(outside, 'export const x = 1\n')
    const repo = gateRepo([gateRow({ covered_files: ['src/gate.mjs', 'src/link.mjs'] }), gateRow({ property_id: 'gate-dir', covered_files: ['src/gate.mjs', 'src/dir'] })])
    symlinkSync(outside, join(repo.root, 'src/link.mjs'))
    mkdirSync(join(repo.root, 'src/dir'))
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(false)
    expect(report.lines.map(line => line.line)).toEqual(['BROKEN (missing covered file: src/link.mjs) gate', 'BROKEN (missing covered file: src/dir) gate-dir'])
  })

  // P1-7.
  it('a test row with a missing covered file is BROKEN too (not skipped)', async () => {
    const repo = gateRepo([gateRow({ property_id: 'gate-test', kind: 'test', tier: 'sampled', model_export: 'test:anchor', covered_files: ['src/gone.mjs'] })])
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(false)
    expect(report.lines).toHaveLength(1)
    expect(readMissingCovered(report.lines[0]?.line)).toEqual({ file: 'src/gone.mjs', id: 'gate-test' })
  })
})

// P1-8.
describe('verify cover is COVERED only for a row that passes now', () => {
  // P1-8.
  it('a passing, synced, red-proven row is COVERED (exit 0)', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    expect(await cli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 0, out: 'COVERED (gate) src/gate.mjs' })
  })

  // P1-8.
  it('a stale row is STALE (exit 1)', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    repo.write('src/gate.mjs', GATE + LABEL)
    expect(await cli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 1, out: 'STALE (gate) src/gate.mjs' })
  })

  // P1-8.
  it('never-red, failing and never-run rows are BROKEN (exit 1)', async () => {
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

  // P1-8.
  it('an uncovered file stays NO RULE (exit 1)', async () => {
    const repo = gateRepo()
    repo.write('src/free.mjs', 'export const free = 1\n')
    expect(await cli(repo, 'cover', 'src/free.mjs')).toEqual({ code: 1, out: 'NO RULE (src/free.mjs)' })
  })
})

// ---------------------------------------------------------------------------------------------
// Judge round 1 (W1-B-fix): F1 F2 F3 F4 F7 F8

const FULL = { ok: true, assurance_level: 'exhaustive', truncated: false, states_visited: 5, liveness_verdict: 'holds' } as never
const tallyOf = (p: Partial<Parameters<typeof mutantVerdict>[2]>): Parameters<typeof mutantVerdict>[2] => ({ killed: 0, tested: 0, total_sites: 0, survivors: [], baseline_ms: 1, cap: 12, ...p })

// F1.
describe('every covered file with mutable sites must be bound by the model', () => {
  // F1.
  it('a covered file the model never calls keeps the row from exhaustive, and cover is not COVERED', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/gate.mjs', 'src/label.mjs'] })])
    repo.write('src/label.mjs', LABEL)
    const run = await cli(repo, 'run')
    expect(run.code).toBe(1)
    const line = readVerifyLine(run.out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT' })
    expectNames(line.detail, 'src/label.mjs')
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail' })
    expect(ledgerRow(repo)?.tier).not.toBe('exhaustive')
    const cover = await cli(repo, 'cover', 'src/label.mjs')
    expect(cover.code).toBe(1)
    expect(cover.out).not.toContain('COVERED')
  })

  // F1.
  it('verify mutate also fails a row whose covered file the model does not bind', async () => {
    const passing = gateRow({ covered_files: ['src/gate.mjs', 'src/label.mjs'], status: 'pass', tier: 'bounded', red_proven: true, mutants: '1/1/1' })
    const repo = gateRepo([passing])
    repo.write('src/label.mjs', LABEL)
    // W1-B r3 F5: mutate re-judges only a row that passes now (a hand-pinned pass here); a fail / never-run row prints its status.
    repo.write('verify/ledger.tsv', serializeVerifyLedger([{ ...passing, files_sha256: filesSha256(repo.root, pinnedFiles(passing)) }]))
    const { code, out } = await cli(repo, 'mutate')
    expect(code).toBe(1)
    expect(out).toMatch(/src\/label\.mjs/)
    expect(ledgerRow(repo)?.status).toBe('fail')
  })
})

// F2.
describe('a covered path that is a symlink is BROKEN, in-repo or not', () => {
  // F2.
  it('a symlink to another repo file, or into .git, is BROKEN (missing covered file), cover exit 1', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/gate.mjs', 'src/link.mjs'] }), gateRow({ property_id: 'gate-git', covered_files: ['src/gate.mjs', 'src/cfg'] })])
    symlinkSync(join(repo.root, 'src/gate.mjs'), join(repo.root, 'src/link.mjs'))
    symlinkSync(join(repo.root, '.git/HEAD'), join(repo.root, 'src/cfg'))
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(false)
    expect(report.lines.map(line => line.line)).toEqual(['BROKEN (missing covered file: src/link.mjs) gate', 'BROKEN (missing covered file: src/cfg) gate-git'])
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { covered_files: ['src/gate.mjs', 'src/link.mjs'] })]))
    const cover = await cli(repo, 'cover', 'src/link.mjs')
    expect(cover.code).toBe(1)
    expect(cover.out).not.toContain('COVERED')
  })
})

// F3.
describe('a row with 0 mutable sites never earns exhaustive from a ledger flag', () => {
  // F3.
  it('a hand-written red_proven on a never-run 0-site row ends bounded', async () => {
    const table = 'export function open(used, limit) {\n  return [true, true, false][used]\n}\n'
    const repo = gateRepo([gateRow({ red_proven: true })], gateModel(), table)
    const report = await verifyRun(repo.root)
    expect(report.ok).toBe(true)
    expect(ledgerRow(repo)?.tier).toBe('bounded')
    expect(mutantVerdict({ tier: 'unverified', red_proven: true }, FULL, tallyOf({}))).toMatchObject({ ok: true, tier: 'bounded' })
  })
})

// F4.
describe('exhaustive needs hit_bound false and killed === tested === total_sites > 0', () => {
  // F4.
  it('a capped full kill of a sample is bounded (hit bound), a full kill of all sites is exhaustive', async () => {
    expect(mutantVerdict({ tier: 'unverified', red_proven: false }, FULL, tallyOf({ killed: 12, tested: 12, total_sites: 40 }))).toMatchObject({ ok: true, tier: 'bounded' })
    expect(mutantVerdict({ tier: 'exhaustive', red_proven: true }, FULL, tallyOf({ killed: 12, tested: 12, total_sites: 40 }))).toMatchObject({ tier: 'bounded' })
    expect(mutantVerdict({ tier: 'unverified', red_proven: false }, FULL, tallyOf({ killed: 3, tested: 3, total_sites: 3 }))).toMatchObject({ ok: true, tier: 'exhaustive' })
    const repo = gateRepo([gateRow()], gateModel(), GATE + LABEL)
    const row = gateRow()
    const baseline = await runRowModel(repo.root, row)
    const capped = await mutateRow(repo.root, row, baseline, 1, 1)
    expect(capped).toMatchObject({ tested: 1, killed: 1 })
    expect(capped.total_sites).toBeGreaterThan(1)
    expect(mutantVerdict(row, baseline, capped).tier).toBe('bounded')
  })

  // F4.
  it('a skipped (slow suite) tally keeps no exhaustive claim', async () => {
    const claimed = { tier: 'exhaustive', red_proven: true } as const
    expect(mutantVerdict(claimed, FULL, tallyOf({ skipped: 'slow_verify_suite', total_sites: 3 }))).toMatchObject({ ok: true, tier: 'bounded' })
    const repo = gateRepo()
    const row = gateRow()
    const baseline = await runRowModel(repo.root, row)
    expect(await mutateRow(repo.root, row, baseline, 6000)).toMatchObject({ skipped: 'slow_verify_suite', tested: 0 })
  })
})

// F7.
describe('verify cover fails when the ledger does not parse', () => {
  // F7.
  it('a garbage ledger line makes cover BROKEN, exit 1', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]) + 'garbage\tline\n')
    expect((await cli(repo, 'status')).code).toBe(1)
    const cover = await cli(repo, 'cover', 'src/gate.mjs')
    expect(cover.code).toBe(1)
    expect(cover.out).toMatch(/^BROKEN verify\/ledger\.tsv/)
    expect(cover.out).not.toContain('COVERED')
  })
})

// F8.
describe('guards the planted defects D8, D14, D16 used to slip past', () => {
  // F8/D8.
  it('0 sites + complete BFS + red_proven flag is bounded, never exhaustive', () => {
    expect(mutantVerdict({ tier: 'exhaustive', red_proven: true }, FULL, tallyOf({ tested: 0, total_sites: 0 }))).toMatchObject({ ok: true, tier: 'bounded' })
  })

  // F8/D14.
  it('a model with no invariant, postcondition or goal checks nothing: VACUOUS_CONSTANT_CHECK', async () => {
    const model = gateModel().replace(/  invariants: .*\n/, '  invariants: {},\n').replace(/  liveness: .*\n/, '').replace(/      postcondition: .*\n/, '')
    const repo = gateRepo([gateRow()], model)
    const result = await checkPropertyModel({ modelPath: join(repo.root, MODEL), repo: repo.root, exportName: 'gateModel' })
    expect(result).toMatchObject({ ok: false, code: 'VACUOUS_CONSTANT_CHECK' })
    expect(result.message).toContain('checks nothing')
  })

  // F8/D16.
  it('slow-suite skip downgrades a claimed exhaustive row to bounded', () => {
    expect(mutantVerdict({ tier: 'exhaustive', red_proven: true }, FULL, tallyOf({ skipped: 'slow_verify_suite' })).tier).toBe('bounded')
  })
})

// ---------------------------------------------------------------------------------------------
// Judge round 2 (W1-B-fix2): per-file mutant accounting on a fresh module graph

const QUOTA = 'export function hasQuota(used, limit) {\n  return used < limit\n}\n'
const DISP = "import { hasQuota } from './quota.mjs'\nexport function dispatch(used, limit) {\n  if (used >= 0 && hasQuota(used, limit)) return used + 1\n  return -1\n}\n"
const DISP_LIMITS = "import { LIMITS } from './limits.mjs'\nexport function dispatch(used, limit) {\n  if (LIMITS.on && used >= 0 && used < LIMITS.max) return used + 1\n  return -1\n}\n"
// No function export, one mutable site (=== -> !==) that turns dispatching off.
const LIMITS = "const MODE = 'on'\nexport const LIMITS = { max: 2, on: MODE === 'on' }\n"
const target = (path: string, symbol: string): string => `{ modulePath: '${path}', symbols: ['${symbol}'] }`
const T_DISP = target('src/dispatcher.mjs', 'dispatch')
/** Calls dispatch only: helpers it imports are reached through dispatcher.mjs, never bound. */
function dispatchModel(targets = T_DISP, extraStep = ''): string {
  return `let d, all
export const gateModel = {
  targetExports: [${targets}],
  bind(e) { d = e['src/dispatcher.mjs']; all = e },
  initialStates: [{ used: 0 }],
  actions: { take: { inputs: [1], precondition: s => s.used < 2,
      step: (s, n) => { ${extraStep} const r = d.dispatch(s.used, 2); return r === -1 ? { refused: true } : { used: r } },
      postcondition: (b, n, a) => a.used === b.used + n } },
  invariants: { 'never-over': s => s.used <= 2 },
  liveness: { full: { isGoal: s => s.used === 2 } },
}
`
}
function dispatchRepo(covered: string[], files: Record<string, string>, model = dispatchModel(), p: Partial<VerifyRow> = {}): TempRepo {
  const repo = tempRepo()
  for (const [path, text] of Object.entries(files)) repo.write(path, text)
  repo.write(MODEL, model)
  repo.write('verify/ledger.tsv', serializeVerifyLedger([gateRow({ covered_files: covered, ...p })]))
  return repo
}

// W1-B r2 F1.
describe('every covered file is mutated on a fresh module graph and counted per file', () => {
  // F1a.
  it('a dispatcher model kills the mutants of the helper it imports: exhaustive, mutants 3/3/3', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/quota.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA })
    const { code, out } = await cli(repo, 'run')
    expectExhaustive(out)
    expect(code).toBe(0)
    expect(ledgerRow(repo)).toMatchObject({ status: 'pass', tier: 'exhaustive', red_proven: true, mutants: '3/3/3' })
    expect(await cli(repo, 'cover', 'src/quota.mjs')).toEqual({ code: 0, out: 'COVERED (gate) src/quota.mjs' })
  })

  // F1d.
  it('a constants-only helper (no function export) in covered_files is mutated and killed through the dispatcher', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/limits.mjs'], { 'src/dispatcher.mjs': DISP_LIMITS, 'src/limits.mjs': LIMITS })
    expect(wholeFileSites(repo.root, ['src/limits.mjs']).length).toBeGreaterThan(0)
    const { code, out } = await cli(repo, 'run')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'pass', id: 'gate', kind: 'block' })
    expect(code).toBe(0)
    const [killed, tested] = (ledgerRow(repo)?.mutants ?? '-').split('/').map(Number)
    expect(killed).toBe(tested)
    expect((await cli(repo, 'cover', 'src/limits.mjs')).code).toBe(0)
  })

  // F1a/T8.
  it('a helper broken on disk after a clean run in the same process is seen by the next run (no stale module cache)', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA })
    expect((await cli(repo, 'run')).code).toBe(0)
    repo.write('src/quota.mjs', QUOTA.replace('used < limit', 'used <= limit'))
    const again = await cli(repo, 'run')
    expect(again.out).toMatch(/^FAIL gate\. /)
    expect(again.code).toBe(1)
  })

  // F1c/F2.
  it('a covered file declared in targetExports but never called fails SURVIVING_MODEL_MUTANT naming it, exit 1, not COVERED', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/label.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA, 'src/label.mjs': LABEL }, dispatchModel(`${T_DISP}, ${target('src/label.mjs', 'label')}`))
    const run = await cli(repo, 'run')
    expect(readVerifyLine(run.out)).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT', undetected: ['src/label.mjs'] })
    expect(run.out).not.toContain('never calls')
    expect(run.code).toBe(1)
    expect(ledgerRow(repo)?.status).toBe('fail')
    const cover = await cli(repo, 'cover', 'src/label.mjs')
    expect(cover.code).toBe(1)
    expect(cover.out).not.toContain('COVERED')
  })

  // v0.1.18: 1317 ms solo, it hit or neared the 5 s default under the parallel suite; 30 s explicit.
  // F1b/F2.
  it('a capped many-file row samples every covered file, so uncalled files h11..h13 fail the row', { timeout: 30_000 }, async () => {
    const files: Record<string, string> = { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA }
    const names: string[] = []
    for (let i = 0; i < 14; i++) {
      const name = `src/h${String(i).padStart(2, '0')}.mjs`
      files[name] = `export function h(x) {\n  return x < ${i + 1}\n}\n`
      names.push(name)
    }
    const step = "for (let i = 0; i < 11; i++) { if (all['src/h' + String(i).padStart(2, '0') + '.mjs'].h(i + 1) !== false) return { used: 99 } }"
    const repo = dispatchRepo(['src/dispatcher.mjs', ...names], files, dispatchModel([T_DISP, ...names.map(name => target(name, 'h'))].join(', '), step))
    const run = await cli(repo, 'run')
    const line = readVerifyLine(run.out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT' })
    // The uncalled files, in covered-file order, `, `-separated.
    expect(line.undetected).toEqual(['src/h11.mjs', 'src/h12.mjs', 'src/h13.mjs'])
    expect(run.code).toBe(1)
    // 15 covered files with sites outnumber the adaptive cap of 12: the cap rises to 15, one mutant each.
    // W1-B r3 F5: mutate re-judges only a passing row, so the row is hand-pinned pass first.
    const passing = { ...(ledgerRow(repo) as VerifyRow), status: 'pass', tier: 'bounded' as const, red_proven: true }
    repo.write('verify/ledger.tsv', serializeVerifyLedger([{ ...passing, files_sha256: filesSha256(repo.root, pinnedFiles(passing)) }]))
    const mutated = readVerifyLine((await cli(repo, 'mutate')).out)
    expect(mutated).toMatchObject({ verdict: 'FAIL', id: 'gate', cap: 15 })
    expect(mutated.tested).toBeGreaterThan(0)
    const cover = await cli(repo, 'cover', 'src/h12.mjs', 'src/h13.mjs')
    expect(cover.code).toBe(1)
    expect(cover.out).not.toContain('COVERED')
  })

  // F1c.
  it('a file whose first sampled mutant is equivalent gets another try before it is called undetected', async () => {
    // Boundary first: >= -> > at x = 0 still returns 0 (equivalent); the equality flip is caught.
    const H = 'export function h(x) {\n  if (x === 7) return 0\n  return x >= 0 ? x : 0\n}\n'
    const step = "if (all['src/h.mjs'].h(3) !== 3 || all['src/h.mjs'].h(7) !== 0) return { used: 99 };"
    const covered = ['src/dispatcher.mjs', 'src/quota.mjs', 'src/h.mjs']
    const repo = dispatchRepo(covered, { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA, 'src/h.mjs': H }, dispatchModel(`${T_DISP}, ${target('src/h.mjs', 'h')}`, step))
    const row = gateRow({ covered_files: covered })
    const baseline = await runRowModel(repo.root, row)
    const tally = await mutateRow(repo.root, row, baseline, 1, 1)
    expect(baseline.ok).toBe(true)
    expect(tally).toMatchObject({ cap: 3, tested: 4, killed: 3, undetected: [] })
    expect(tally.survivors).toEqual([expect.stringContaining('src/h.mjs')])
  })
})

// W1-B r2 F3.
describe('mutate, status and cover agree', () => {
  // F3.
  it('mutate FAIL on a declared-but-uncalled file sets the row fail; status and cover follow (exit 1)', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/label.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA, 'src/label.mjs': LABEL }, dispatchModel(`${T_DISP}, ${target('src/label.mjs', 'label')}`))
    const draft = gateRow({ covered_files: ['src/dispatcher.mjs', 'src/label.mjs'], status: 'pass', tier: 'bounded', red_proven: true, mutants: '2/3/3' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([{ ...draft, files_sha256: filesSha256(repo.root, pinnedFiles(draft)) }]))
    const mutate = await cli(repo, 'mutate')
    expect(readVerifyLine(mutate.out)).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT', undetected: ['src/label.mjs'] })
    expect(mutate.code).toBe(1)
    expect(ledgerRow(repo)?.status).toBe('fail')
    expect((await cli(repo, 'status')).code).toBe(1)
    expect((await cli(repo, 'cover', 'src/label.mjs')).code).toBe(1)
  })

  // F3.
  it('a bounded partial kill where every file has a kill is pass bounded with survivors listed (exit 0)', async () => {
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE + LABEL)
    repo.write(MODEL, gateModel())
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    const mutate = await cli(repo, 'mutate')
    const line = readVerifyLine(mutate.out)
    expect(line).toMatchObject({ verdict: 'pass', id: 'gate' })
    expect(line.tested).toBeGreaterThan(0)
    expect(line.survived[0]).toBe('src/gate.mjs:5')
    expect(mutate.code).toBe(0)
    expect(ledgerRow(repo)).toMatchObject({ status: 'pass', tier: 'bounded', red_proven: true })
    expect((await cli(repo, 'status')).code).toBe(0)
  })
})

// W1-B r2 F4.
describe('verify run exits 1 when a row it synced is not pass for status', () => {
  // F4.
  it('a 0-site row with no red proven: run exit 1 (NEVER_FAILED), like status', async () => {
    const table = 'export function open(used, limit) {\n  return [true, true, false][used]\n}\n'
    const repo = gateRepo([gateRow()], gateModel(), table)
    const run = await cli(repo, 'run')
    expect(run.out).toContain('NEVER_FAILED gate.')
    expect(run.code).toBe(1)
    expect((await cli(repo, 'status')).code).toBe(1)
  })
})

// W1-B r2 F5.
describe('a ledger path that is not a regular file is BROKEN, never "no ledger"', () => {
  // F5.
  it('ledger.tsv is a directory: status, cover, run and mutate are BROKEN, exit 1', async () => {
    const repo = gateRepo()
    rmSync(join(repo.root, 'verify/ledger.tsv'))
    mkdirSync(join(repo.root, 'verify/ledger.tsv'))
    for (const argv of [['status'], ['cover', 'src/gate.mjs'], ['run'], ['mutate']]) {
      const { code, out } = await cli(repo, ...argv)
      expect(out, argv.join(' ')).toMatch(/^BROKEN verify\/ledger\.tsv: /)
      expect(code, argv.join(' ')).toBe(1)
    }
  })

  // F5.
  it('ledger.tsv is a symlink to a file elsewhere in the repo: BROKEN, exit 1', async () => {
    const repo = gateRepo()
    repo.write('docs/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    rmSync(join(repo.root, 'verify/ledger.tsv'))
    symlinkSync(join(repo.root, 'docs/ledger.tsv'), join(repo.root, 'verify/ledger.tsv'))
    const status = await cli(repo, 'status')
    expect(status.out).toMatch(/^BROKEN verify\/ledger\.tsv: /)
    expect(status.code).toBe(1)
    expect((await cli(repo, 'cover', 'src/gate.mjs')).code).toBe(1)
  })

  // F5.
  it('a missing ledger is still "nothing is tracked" (exit 0)', async () => {
    const repo = gateRepo()
    rmSync(join(repo.root, 'verify/ledger.tsv'))
    expect(await cli(repo, 'status')).toEqual({ code: 0, out: 'no verify/ledger.tsv: nothing is tracked' })
  })
})

// W1-B r2 F6: spec gaps P1, P10, P11, P18.
describe('symlinked components, sampled full kills and unparsable ledgers', () => {
  // P1.
  it('a covered path through a symlinked directory component is BROKEN, cover exit 1', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/link/gate.mjs'] })], gateModel({ module: 'src/real/gate.mjs' }))
    repo.write('src/real/gate.mjs', GATE)
    symlinkSync(join(repo.root, 'src/real'), join(repo.root, 'src/link'))
    const run = await cli(repo, 'run')
    expect(run).toEqual({ code: 1, out: 'BROKEN (missing covered file: src/link/gate.mjs) gate' })
    expect((await cli(repo, 'cover', 'src/link/gate.mjs')).code).toBe(1)
  })

  // v0.1.18: 779 ms solo, it hit or neared the 5 s default under the parallel suite; 30 s explicit.
  // P10.
  it('verify mutate lowers a sampled full kill claimed exhaustive to bounded', { timeout: 30_000 }, async () => {
    const many = Array.from({ length: 13 }, (_, i) => `export function f${i}(x) {\n  return x < ${i + 1}\n}\n`).join('')
    const step = 'for (let i = 0; i < 13; i++) { if (all[\'src/many.mjs\'][\'f\' + i](i + 1) !== false || all[\'src/many.mjs\'][\'f\' + i](i) !== true) return { used: 99 } }'
    const targets = `${T_DISP}, { modulePath: 'src/many.mjs', symbols: [${Array.from({ length: 13 }, (_, i) => `'f${i}'`).join(', ')}] }`
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/quota.mjs', 'src/many.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA, 'src/many.mjs': many }, dispatchModel(targets, step))
    const draft = gateRow({ covered_files: ['src/dispatcher.mjs', 'src/many.mjs', 'src/quota.mjs'], status: 'pass', tier: 'exhaustive', red_proven: true, mutants: '3/3/3' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([{ ...draft, files_sha256: filesSha256(repo.root, pinnedFiles(draft)) }]))
    const mutate = await cli(repo, 'mutate')
    // v0.1.18: the CLI's cap is adaptive (12 under 500 ms of baseline, 6 under load): any full kill
    // of fewer mutants than the 16 sites is sampled, so it is lowered to bounded.
    const sampled = /^pass gate\. mutants (\d+)\/\1 killed \(\1\/16 sites, cap \1\)/.exec(mutate.out)
    expect(sampled, mutate.out).not.toBeNull()
    expect(Number(sampled?.[1])).toBeLessThan(16)
    expect(mutate.code).toBe(0)
    expect(ledgerRow(repo)).toMatchObject({ status: 'pass', tier: 'bounded', mutants: `${sampled?.[1]}/${sampled?.[1]}/16` })
  })

  // P11/P18.
  it('cover on an unparsable ledger, with or without a file, is BROKEN (verdicts[].verdict), exit 1', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]) + 'garbage\tline\n')
    const bare = await cli(repo, 'cover')
    expect(bare.out).toMatch(/^BROKEN verify\/ledger\.tsv: /)
    expect(bare.code).toBe(1)
    repo.commit('clean tree: no changed file to ask about')
    expect(verifyCover(repo.root).verdicts).toEqual([])
    expect((await cli(repo, 'cover')).code).toBe(1)
    expect(verifyCover(repo.root, ['src/gate.mjs']).verdicts).toEqual([{ file: 'src/gate.mjs', verdict: 'BROKEN', detail: 'verify/ledger.tsv' }])
    const json = await cli(repo, 'cover', 'src/gate.mjs', '--json')
    expect(json.code).toBe(1)
    expect((JSON.parse(json.out) as { verdicts: { verdict: string }[] }).verdicts.map(item => item.verdict)).toEqual(['BROKEN'])
  })
})

// ---------------------------------------------------------------------------------------------
// Judge round 3 (W1-B-fix3): every model run and every mutant in its own process, with a hard timeout

const CLI_BIN = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
const BACKUP = '.cswarm-mutant-backup'
// `&&` -> `||` on line 4 never returns; the other four sites finish.
const HANG_DISP = 'export function dispatch(used, limit) {\n  let n = 0\n  let full = false\n  while (n < limit && !full) {\n    n += 1\n  }\n  return used >= 0 && used < n ? used + 1 : -1\n}\n'
const HANG_SITE = 'src/dispatcher.mjs:4 &&->||'
const hangRepo = (): TempRepo => {
  const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': HANG_DISP })
  repo.commit('fixture')
  return repo
}

// W1-B r3 F1.
describe('a mutant that never returns is detected within the timeout and its file restored', () => {
  // F1.
  it('the bundled `verify run` finishes; the looping mutant counts as killed and the tree is clean', { timeout: 150_000 }, () => {
    const repo = hangRepo()
    const out = spawnSync(process.execPath, [CLI_BIN, 'verify', 'run', '--repo', repo.root], { encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL' })
    expect(out.error?.message, 'verify run did not finish within 120 s').toBeUndefined()
    expect(out.stdout.endsWith('\n')).toBe(true)
    expect(readVerifyLine(out.stdout.slice(0, -1))).toMatchObject({ verdict: 'pass', id: 'gate', kind: 'block', tier: 'bounded', states: 3, counted: [['timed_out', 1]] })
    expect(out.stdout).not.toContain(HANG_SITE)
    expect(out.status).toBe(0)
    expect(repo.git('status', '--porcelain', '--', 'src')).toBe('')
    expect(readdirSync(repo.root).filter(name => name.startsWith(BACKUP))).toEqual([])
  })

  // F1.
  it('in-process verifyRun (the engine gate path) keeps the event loop alive while the looping mutant runs', { timeout: 150_000 }, async () => {
    const repo = hangRepo()
    let ticks = 0
    const timer = setInterval(() => (ticks += 1), 50)
    const report = await verifyRun(repo.root, [], { write: true }).finally(() => clearInterval(timer))
    expect(report.lines).toHaveLength(1)
    expect(readVerifyLine(report.lines[0]?.line ?? '')).toMatchObject({ verdict: 'pass', id: 'gate', kind: 'block', tier: 'bounded', states: 3, counted: [['timed_out', 1]] })
    expect(ticks).toBeGreaterThan(10)
    expect(readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8')).toBe(HANG_DISP)
    const hangRow = ledgerRow(repo) as VerifyRow
    const tally = await mutateRow(repo.root, hangRow, await runRowModel(repo.root, hangRow), 1, 50)
    expect(tally).toMatchObject({ tested: 5, total_sites: 5 })
    expect(tally.survivors).not.toContain(HANG_SITE)
    expect(tally.timed_out).toBe(1)
  })

  // F1.
  it('verify mutate also finishes and restores the file', { timeout: 150_000 }, async () => {
    const repo = hangRepo()
    expect((await cli(repo, 'run')).code).toBe(0)
    const mutate = await cli(repo, 'mutate')
    const line = readVerifyLine(mutate.out)
    expect(line).toMatchObject({ verdict: 'pass', id: 'gate', tested: 5, totalSites: 5, counted: [['timed_out', 1]] })
    // Every one of the 5 mutants dies; the hang counts as a kill by timeout.
    expect([line.killed, line.tested]).toEqual([5, 5])
    expect(readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8')).toBe(HANG_DISP)
  })

  // F1.
  it('a model that loops on the unmutated code fails VERIFY_MODEL_TIMEOUT, exit 1, never hangs', { timeout: 60_000 }, async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': HANG_DISP.replace('n < limit && !full', 'n < limit || !full') })
    const report = await verifyRun(repo.root, [], { modelTimeoutMs: 1_500 })
    expect(report.lines).toHaveLength(1)
    const line = readVerifyLine(report.lines[0]?.line ?? '')
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'VERIFY_MODEL_TIMEOUT' })
    expect(timeoutOf(line.detail)).toBe(1500)
    expect(report.lines[0]?.code).toBe('VERIFY_MODEL_TIMEOUT')
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified' })
  })

  // F1.
  it('a backup naming a path outside the repo is refused, never written (exit 1)', async () => {
    const repo = gateRepo()
    writeFileSync(join(repo.root, `${BACKUP}.${deadPid()}`), JSON.stringify({ file: '../escape.mjs', bytes: Buffer.from('x').toString('base64'), mutant_sha256: '0'.repeat(64) }))
    const { code, out } = await cli(repo, 'run')
    expect(out).toMatch(/^BROKEN \.cswarm-mutant-backup\.\d+: /)
    expect(code).toBe(1)
    expect(existsSync(join(repo.root, '..', 'escape.mjs'))).toBe(false)
  })
})

// W1-B r3 F3/F6.
describe('CommonJS and query-string helpers are fresh in every mutant process', () => {
  const GATE_CJS = 'function open(used, limit) {\n  return used < limit\n}\nmodule.exports = { open }\n'
  const QUOTA_CJS = 'function hasQuota(used, limit) {\n  return used < limit\n}\nmodule.exports = { hasQuota }\n'

  // F3/G7.
  it('a single covered .cjs file with a correct model is exhaustive and COVERED', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/gate.cjs'] })], gateModel({ module: 'src/gate.cjs' }))
    repo.write('src/gate.cjs', GATE_CJS)
    const { code, out } = await cli(repo, 'run')
    expectExhaustive(out)
    expect(code).toBe(0)
    expect(await cli(repo, 'cover', 'src/gate.cjs')).toEqual({ code: 0, out: 'COVERED (gate) src/gate.cjs' })
  })

  // F3/G6.
  it('an ESM dispatcher importing a covered .cjs helper kills its mutants: exhaustive 3/3/3', { timeout: 30_000 }, async () => {
    const disp = DISP.replace("import { hasQuota } from './quota.mjs'", "import quota from './quota.cjs'\nconst { hasQuota } = quota")
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/quota.cjs'], { 'src/dispatcher.mjs': disp, 'src/quota.cjs': QUOTA_CJS })
    const { code, out } = await cli(repo, 'run')
    expectExhaustive(out)
    expect(code).toBe(0)
    expect(ledgerRow(repo)?.mutants).toBe('3/3/3')
  })

  // F3/T8-CJS.
  it('a CommonJS helper broken on disk after a clean run in the same process is seen by the next run', async () => {
    const disp = DISP.replace("import { hasQuota } from './quota.mjs'", "import { createRequire } from 'node:module'\nconst { hasQuota } = createRequire(import.meta.url)('./quota.cjs')")
    const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': disp, 'src/quota.cjs': QUOTA_CJS })
    expect((await cli(repo, 'run')).code).toBe(0)
    repo.write('src/quota.cjs', QUOTA_CJS.replace('used < limit', 'used <= limit'))
    const again = await cli(repo, 'run')
    expect(again.out).toMatch(/^FAIL gate\. /)
    expect(again.code).toBe(1)
  })

  // F6.
  it('a helper imported with a query string (./quota.mjs?v=1) is re-read per mutant: exhaustive 3/3/3', async () => {
    const disp = DISP.replace("'./quota.mjs'", "'./quota.mjs?v=1'")
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/quota.mjs'], { 'src/dispatcher.mjs': disp, 'src/quota.mjs': QUOTA })
    const { code, out } = await cli(repo, 'run')
    expectExhaustive(out)
    expect(code).toBe(0)
    expect(ledgerRow(repo)?.mutants).toBe('3/3/3')
  })
})

// W1-B r3 F4.
describe('mutants do not accumulate in the parent process', () => {
  // F4.
  it('50 mutants over a 200-module graph keep the parent heap growth under 100 MB', { timeout: 240_000 }, async () => {
    const files: Record<string, string> = {}
    const pad = `// ${'x'.repeat(20_000)}\n`
    for (let i = 0; i < 200; i++) files[`src/lib/m${i}.mjs`] = `${pad}export const v${i} = ${i}\n`
    files['src/lib/hub.mjs'] = `${Array.from({ length: 200 }, (_, i) => `import { v${i} } from './m${i}.mjs'`).join('\n')}\nexport const total = ${Array.from({ length: 200 }, (_, i) => `v${i}`).join(' + ')}\n`
    files['src/gate.mjs'] = `import { total } from './lib/hub.mjs'\nexport function open(used, limit) {\n  return used < limit && total >= 0\n}\n${Array.from({ length: 60 }, (_, i) => `export function f${i}(x) {\n  return x < ${i}\n}\n`).join('')}`
    const repo = tempRepo()
    for (const [path, text] of Object.entries(files)) repo.write(path, text)
    repo.write(MODEL, gateModel())
    repo.write('verify/ledger.tsv', serializeVerifyLedger([gateRow()]))
    const baseline = await runRowModel(repo.root, gateRow())
    const gc = (globalThis as { gc?: () => void }).gc
    gc?.()
    const before = process.memoryUsage().heapUsed
    const tally = await mutateRow(repo.root, gateRow(), baseline, 1, 50)
    gc?.()
    const growth = (process.memoryUsage().heapUsed - before) / 1024 / 1024
    expect(tally.tested).toBe(50)
    expect(growth, `${growth.toFixed(1)} MB`).toBeLessThan(100)
  })
})

// W1-B r3 F5.
describe('verify mutate never upgrades a row', () => {
  const draft = (repo: TempRepo, p: Partial<VerifyRow>): void => repo.write('verify/ledger.tsv', serializeVerifyLedger([p.files_sha256 === undefined ? { ...gateRow(p), files_sha256: filesSha256(repo.root, pinnedFiles(gateRow(p))) } : gateRow(p)]))

  // F5/R1.
  it('a never_run row: mutate prints NEVER_RUN, exit 1, and writes no tier', async () => {
    const repo = gateRepo()
    const { code, out } = await cli(repo, 'mutate')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'NEVER_RUN', id: 'gate', commands: ['verify run'] })
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'never_run', tier: 'unverified', red_proven: false, mutants: '-' })
  })

  // F5/R2.
  it('a fail row whose code was since fixed: mutate prints FAIL, exit 1, row stays fail', async () => {
    const repo = gateRepo()
    draft(repo, { status: 'fail', tier: 'unverified', red_proven: true, mutants: '1/1/1' })
    const { code, out } = await cli(repo, 'mutate')
    // The row's own status, not a re-judged result: no mutant count, no failure code.
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', commands: ['verify run'] })
    expect([line.tested, line.code]).toEqual([undefined, undefined])
    // prose-pin-ok: the cause tells a stale fail row (fix the code, re-run) from a model that fails unmutated (J5).
    expect(out).toBe('FAIL gate. the last run failed; run `verify run` first')
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified' })
  })

  // F5/R3.
  it('a STALE row: mutate prints STALE, exit 1, the row keeps its old pin', async () => {
    const repo = gateRepo()
    draft(repo, { status: 'pass', tier: 'bounded', red_proven: true, mutants: '1/1/1' })
    const pin = ledgerRow(repo)?.files_sha256
    repo.write('src/gate.mjs', `// edited\n${GATE}`)
    const { code, out } = await cli(repo, 'mutate')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'STALE', id: 'gate', commands: ['verify run'] })
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'pass', tier: 'bounded', files_sha256: pin })
  })

  // F5.
  it('a passing bounded row whose mutants now all die is not raised to exhaustive by mutate', { timeout: 30_000 }, async () => {
    const repo = gateRepo()
    draft(repo, { status: 'pass', tier: 'bounded', red_proven: true, mutants: '1/1/1' })
    const { code, out } = await cli(repo, 'mutate')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'pass', id: 'gate', killed: 1, tested: 1 })
    expect(code).toBe(0)
    expect(ledgerRow(repo)?.tier).toBe('bounded')
  })
})

// W1-B r3 F9: spec gaps J3, J4, J5, J6, J10.
describe('red_proven, tier lowering, ENOTDIR ledgers and the retry cap', () => {
  // J3.
  it('a row failing SURVIVING_MODEL_MUTANT on an undetected file has red_proven false', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/label.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA, 'src/label.mjs': LABEL }, dispatchModel(`${T_DISP}, ${target('src/label.mjs', 'label')}`), { red_proven: true, status: 'pass', tier: 'bounded' })
    const run = await verifyRun(repo.root)
    expect(readVerifyLine(run.lines[0]?.line ?? '')).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT' })
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
  })

  // J4.
  it('verify mutate on a slow suite (skip) lowers a claimed exhaustive tier to bounded', async () => {
    const repo = gateRepo()
    const draftRow = gateRow({ status: 'pass', tier: 'exhaustive', red_proven: true, mutants: '1/1/1' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([{ ...draftRow, files_sha256: filesSha256(repo.root, pinnedFiles(draftRow)) }]))
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 6_000))
    const { code, out } = await cli(repo, 'mutate')
    vi.restoreAllMocks()
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'skip', id: 'gate' })
    const slow = /^(slow_verify_suite) \(baseline (\d+)ms > (5000)ms\)$/.exec(line.detail)
    if (slow === null) throw new Error(`not a slow-suite skip: ${JSON.stringify(line.detail)}`)
    // The clock steps 6000 ms per read, so the measured baseline is a whole number of steps over the 5000 ms cap.
    const baselineMs = Number(slow[2])
    expect([slow[1], baselineMs % 6_000, baselineMs > Number(slow[3])]).toEqual(['slow_verify_suite', 0, true])
    expect(code).toBe(0)
    expect(ledgerRow(repo)?.tier).toBe('bounded')
  })

  // J5.
  it('verify mutate on a model that fails unmutated sets the row fail', { timeout: 30_000 }, async () => {
    const repo = gateRepo()
    const draftRow = gateRow({ status: 'pass', tier: 'bounded', red_proven: true, mutants: '1/1/1' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([{ ...draftRow, files_sha256: filesSha256(repo.root, pinnedFiles(draftRow)) }]))
    // The model now fails on the code, but its pinned bytes still match (a ledger hand-edit or a flaky model).
    repo.write(MODEL, gateModel({ invariant: 's => s.used <= 1' }))
    const pinned = { ...draftRow, files_sha256: filesSha256(repo.root, pinnedFiles(draftRow)) }
    repo.write('verify/ledger.tsv', serializeVerifyLedger([pinned]))
    const { code, out } = await cli(repo, 'mutate')
    // The unmutated model failing is no mutant result: no mutant count, no failure code.
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', commands: ['verify run'] })
    expect([line.tested, line.code]).toEqual([undefined, undefined])
    // prose-pin-ok: the cause tells a model that fails unmutated from a stale fail row (R2, 'the last run failed').
    expect(out).toBe('FAIL gate. the model fails unmutated; run `verify run` first')
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified' })
  })

  // J6.
  it('a ledger path under a regular file (ENOTDIR) is BROKEN, never "nothing is tracked"', async () => {
    const repo = tempRepo()
    repo.write('verify', 'not a directory\n')
    const status = await cli(repo, 'status')
    expect(status.out).toMatch(/^BROKEN verify\/ledger\.tsv: /)
    expect(status.code).toBe(1)
    expect(readVerifyLedger(repo.root)?.errors.length).toBeGreaterThan(0)
  })

  // J10/F8.
  it('a file whose mutants all survive gets exactly 3 tries (cap + retries reported), never 4', { timeout: 30_000 }, async () => {
    // Five boundary sites in src/h.mjs, none of which the model can see (it only checks h(100) > 0).
    const H = 'export function h(x) {\n  const a = x > 1\n  const b = x > 2\n  const c = x > 3\n  const d = x > 4\n  const e = x > 5\n  return a || b || c || d || e ? 1 : 0\n}\n'
    const step = "if (all['src/h.mjs'].h(100) !== 1) return { used: 99 };"
    const covered = ['src/dispatcher.mjs', 'src/quota.mjs', 'src/h.mjs']
    const repo = dispatchRepo(covered, { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA, 'src/h.mjs': H }, dispatchModel(`${T_DISP}, ${target('src/h.mjs', 'h')}`, step))
    const row = gateRow({ covered_files: covered })
    const tally = await mutateRow(repo.root, row, await runRowModel(repo.root, row), 1, 1)
    expect(tally.survivors.filter(label => label.startsWith('src/h.mjs:'))).toHaveLength(MUTANTS_PER_FILE_BEFORE_UNDETECTED)
    expect(tally).toMatchObject({ cap: 3, retries: 2, tested: 5, undetected: ['src/h.mjs'] })
  })
})

// ---------------------------------------------------------------------------------------------
// Judge round 4 (W1-B-fix4): sha-checked restore, signal cleanup, runner watchdog, real-kill rule

const shaOf = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
const backupsIn = (root: string): string[] => readdirSync(root).filter(name => name.startsWith(BACKUP)).sort()
const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid as number
const HANG_MUTANT = HANG_DISP.replace('n < limit && !full', 'n < limit || !full')
/** A backup as a run killed mid-mutant leaves it: original bytes plus both sha256s, named by the run's pid. */
function plantBackup(repo: TempRepo, file: string, original: string, mutant: string, pid = deadPid()): string {
  const name = `${BACKUP}.${pid}`
  writeFileSync(join(repo.root, name), JSON.stringify({ file, bytes: Buffer.from(original).toString('base64'), original_sha256: shaOf(original), mutant_sha256: shaOf(mutant), pid }))
  repo.write(file, mutant)
  return name
}
/** A pid is gone once /proc has no entry or only a zombie. */
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z'
  } catch {
    return false
  }
}
/** The verify-row-runner processes working in `root`, with the deadline each was given (argv[3]). */
function runners(root: string): { pid: number; deadline: number }[] {
  const found: { pid: number; deadline: number }[] = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const argv = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0')
      if (argv.some(arg => arg.endsWith('verify-row-runner.mjs')) && argv.some(arg => arg.includes(root)) && alive(Number(entry))) found.push({ pid: Number(entry), deadline: Number(argv[3] ?? NaN) })
    } catch {
      // Raced away.
    }
  }
  return found
}
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return check()
}
function spawnVerify(repo: TempRepo, ...argv: string[]): { child: ChildProcess; done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>; out: () => string } {
  const child = spawn(process.execPath, [CLI_BIN, 'verify', ...argv, '--repo', repo.root], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (out += chunk))
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.on('close', (code, signal) => resolve({ code, signal })))
  return { child, done, out: () => out }
}
/** Kills only the runner groups this test started (cleanup when an assertion fails first). */
function killRunners(root: string): void {
  for (const { pid } of runners(root)) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // Gone.
    }
  }
}

// W1-B r4 F1.
describe('the restore sweep never clobbers a user edit; Ctrl-C restores the file', () => {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    // F1.
    it(`${signal} of verify run mid-mutant kills the runner group, restores the file, exit ${code}`, { timeout: 150_000 }, async () => {
      const repo = hangRepo()
      const run = spawnVerify(repo, 'run')
      try {
        expect(await until(() => readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8') === HANG_MUTANT && runners(repo.root).length > 0, 90_000), 'the looping mutant never ran').toBe(true)
        const pids = runners(repo.root).map(item => item.pid)
        run.child.kill(signal)
        expect(await run.done).toEqual({ code, signal: null })
        expect(await until(() => pids.every(pid => !alive(pid)), 2_000)).toBe(true)
        expect(readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8')).toBe(HANG_DISP)
        expect(backupsIn(repo.root)).toEqual([])
      } finally {
        run.child.kill('SIGKILL')
        killRunners(repo.root)
      }
    })
  }

  // F1/F2.
  it('SIGKILL of verify run mid-mutant: the runner dies by its own watchdog; a later user edit survives the next run', { timeout: 150_000 }, async () => {
    const repo = hangRepo()
    const run = spawnVerify(repo, 'run')
    try {
      expect(await until(() => readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8') === HANG_MUTANT && runners(repo.root).length > 0, 90_000), 'the looping mutant never ran').toBe(true)
      const live = runners(repo.root)
      expect(live.every(item => Number.isInteger(item.deadline) && item.deadline > 0 && item.deadline <= 31_000), JSON.stringify(live)).toBe(true)
      run.child.kill('SIGKILL')
      await run.done
      const bound = Math.max(...live.map(item => item.deadline)) + 2_000
      expect(await until(() => live.every(item => !alive(item.pid)), bound), `runner outlived its ${bound} ms deadline`).toBe(true)
      expect(backupsIn(repo.root)).toHaveLength(1)
      const edit = `${HANG_DISP}// the user's own edit\n`
      repo.write('src/dispatcher.mjs', edit)
      const { out } = await cli(repo, 'run')
      // W1-B r5: the killed run's lock is stale (its pid is dead) and is broken first.
      const lockWarning = readWarning(out.split('\n')[0])
      expect(lockWarning.subject).toBe(LOCK)
      expect(lockWarning.pid).toBeGreaterThan(0)
      expect(staleLockOf(lockWarning.detail)).toEqual({ pid: lockWarning.pid, why: 'not alive' })
      const backupWarning = readWarning(out.split('\n')[1])
      expect(backupWarning.subject).toMatch(/^\.cswarm-mutant-backup\.\d+$/)
      expectNames(backupWarning.detail, 'src/dispatcher.mjs', 'changed', `${backupWarning.subject}.stale`)
      expect(out).not.toContain('restored src/dispatcher.mjs')
      expect(readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8')).toBe(edit)
      expect(backupsIn(repo.root).filter(name => !name.endsWith('.stale'))).toEqual([])
    } finally {
      run.child.kill('SIGKILL')
      killRunners(repo.root)
    }
  })

  // F1.
  it('a backup whose mutant is still on disk is restored (sha match); one without the mutant sha is never applied', { timeout: 30_000 }, async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/quota.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA })
    plantBackup(repo, 'src/dispatcher.mjs', DISP, DISP.replace('used >= 0', 'used > 0'))
    const { code, out } = await cli(repo, 'run')
    const [restored, ran, ...rest] = out.split('\n')
    expect(readRestored(restored)).toBe('src/dispatcher.mjs')
    expectExhaustive(ran)
    expect(rest).toEqual([])
    expect(code).toBe(0)
    expect(readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8')).toBe(DISP)
    expect(backupsIn(repo.root)).toEqual([])
    const edited = `${DISP}// edited\n`
    repo.write('src/dispatcher.mjs', edited)
    writeFileSync(join(repo.root, BACKUP), JSON.stringify({ file: 'src/dispatcher.mjs', bytes: Buffer.from(DISP).toString('base64') }))
    expect((await cli(repo, 'status')).code).toBe(1)
    await cli(repo, 'run')
    expect(readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8')).toBe(edited)
  })

  // F1/K6.
  it('verify mutate sweeps an interrupted mutant before it runs', { timeout: 30_000 }, async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    plantBackup(repo, 'src/gate.mjs', GATE, GATE.replace('used < limit', 'used <= limit'))
    const { out } = await cli(repo, 'mutate')
    expect(readRestored(out.split('\n')[0])).toBe('src/gate.mjs')
    expect(readFileSync(join(repo.root, 'src/gate.mjs'), 'utf8')).toBe(GATE)
    expect(backupsIn(repo.root)).toEqual([])
  })

  // F1.
  it('a live run\'s backup (its pid is alive) is never swept by another run', { timeout: 30_000 }, async () => {
    const repo = gateRepo()
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' })
    try {
      const name = plantBackup(repo, 'src/gate.mjs', GATE, GATE, other.pid as number)
      const { out } = await cli(repo, 'run')
      expect(out).not.toContain('restored')
      expect(backupsIn(repo.root)).toEqual([name])
    } finally {
      other.kill('SIGKILL')
    }
  })

  // F1.
  it('the backup is git-ignored in the repo it is written to, and in this repo', { timeout: 30_000 }, async () => {
    const repo = gateRepo()
    await cli(repo, 'run')
    expect(repo.git('check-ignore', `${BACKUP}.12345`)).toBe(`${BACKUP}.12345`)
    expect(readFileSync(join(PLUGIN_ROOT, '.gitignore'), 'utf8').split('\n')).toContain(`/${BACKUP}*`)
  })
})

const BLIND_DISP_MODEL = `let d
export const gateModel = {
  targetExports: [${T_DISP}],
  bind(e) { d = e['src/dispatcher.mjs'] },
  initialStates: [{ used: 0 }],
  actions: { take: { inputs: [1], precondition: s => s.used < 2,
      step: (s, n) => { d.dispatch(s.used, 2); return s.used < 2 ? { used: s.used + n } : { refused: true } },
      postcondition: (b, n, a) => a.used === b.used + n } },
  invariants: { 'never-over': s => s.used <= 2 },
  liveness: { full: { isGoal: s => s.used === 2 } },
}
`
// `!==` -> `===` on line 2 throws at import; the dispatch sites are invisible to a blind model.
const THROW_DISP = "const LIMIT = 2\nif (LIMIT !== 2) throw new Error('bad import')\nexport function dispatch(used, limit) {\n  return used >= 0 && used < limit ? used + 1 : -1\n}\n"

// W1-B r4 F3.
describe('a timeout or a crash counts only on top of a real assertion kill', () => {
  // F3.
  it('a blind model whose only "kill" is a looping mutant is PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS, exit 1', { timeout: 150_000 }, async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': HANG_DISP }, BLIND_DISP_MODEL)
    const { code, out } = await cli(repo, 'run')
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', killed: 0 })
    expect(line.tested).toBeGreaterThan(0)
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
  })

  // F3.
  it('a blind model whose only "kill" is a mutant that throws at import is INSENSITIVE, exit 1', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': THROW_DISP }, BLIND_DISP_MODEL)
    const { code, out } = await cli(repo, 'run')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS' })
    expect(code).toBe(1)
    expect(ledgerRow(repo)?.red_proven).toBe(false)
  })

  // F3.
  it('a real model with one timed-out mutant passes bounded (never exhaustive) and says so on the run line', { timeout: 150_000 }, async () => {
    const repo = hangRepo()
    const { code, out } = await cli(repo, 'run')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'pass', id: 'gate', kind: 'block', tier: 'bounded', states: 3, counted: [['timed_out', 1]] })
    expect(code).toBe(0)
    expect(ledgerRow(repo)).toMatchObject({ status: 'pass', tier: 'bounded', red_proven: true, mutants: '5/5/5' })
  })

  // F3.
  it('mutantVerdict: timeouts/crashes alone are insensitive; any of them keeps a full kill bounded', () => {
    const result = { ok: true, assurance_level: 'exhaustive' as const, truncated: false, states_visited: 3, liveness_verdict: 'proved' as const }
    const base = { tested: 3, total_sites: 3, survivors: [], baseline_ms: 1, cap: 12, undetected: [] }
    expect(mutantVerdict(gateRow(), result, { ...base, killed: 3, timed_out: 2, crashed: 1 }).code).toBe('PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS')
    expect(mutantVerdict(gateRow(), result, { ...base, killed: 3, timed_out: 0, crashed: 1 })).toMatchObject({ ok: true, tier: 'bounded' })
    expect(mutantVerdict(gateRow(), result, { ...base, killed: 3, timed_out: 0, crashed: 0 })).toMatchObject({ ok: true, tier: 'exhaustive' })
  })
})

// W1-B r4 F4/K10.
describe('verify mutate on a NEVER_FAILED row', () => {
  // F4/K10.
  it('prints NEVER_FAILED (never pass), exit 1, and never upgrades red_proven', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { red_proven: false, mutants: '-' })]))
    const { code, out } = await cli(repo, 'mutate')
    expect(out).toMatch(/^NEVER_FAILED gate\. /)
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'pass', red_proven: false, mutants: '-' })
  })
})

// W1-B r4 F5 (K2, K13, K14).
describe('grandchild processes are killed with their group; an open handle does not stall the run', () => {
  const KID = "import { spawn } from 'node:child_process'\nimport { appendFileSync } from 'node:fs'\nconst kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })\nappendFileSync('kids.txt', kid.pid + '\\n')\n"
  const kids = (repo: TempRepo): number[] => readFileSync(join(repo.root, 'kids.txt'), 'utf8').trim().split('\n').map(Number)

  // K14.
  it('a grandchild the model spawns is killed with the runner group when the run ends', async () => {
    const repo = gateRepo([gateRow()], KID + gateModel())
    try {
      const report = await verifyRun(repo.root)
      expect(report.lines).toHaveLength(1)
      expectExhaustive(report.lines[0]?.line)
      expect(kids(repo).length).toBeGreaterThan(1)
      expect(await until(() => kids(repo).every(pid => !alive(pid)), 2_000), `alive: ${kids(repo).filter(alive).join(',')}`).toBe(true)
    } finally {
      for (const pid of kids(repo)) if (alive(pid)) process.kill(pid, 'SIGKILL')
    }
  })

  // K2.
  it('a grandchild of a timed-out mutant run is killed with its group', { timeout: 150_000 }, async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': HANG_DISP }, KID + dispatchModel())
    try {
      const report = await verifyRun(repo.root)
      expect(readVerifyLine(report.lines[0]?.line ?? '').counted).toEqual([['timed_out', 1]])
      expect(await until(() => kids(repo).every(pid => !alive(pid)), 2_000), `alive: ${kids(repo).filter(alive).join(',')}`).toBe(true)
    } finally {
      for (const pid of kids(repo)) if (alive(pid)) process.kill(pid, 'SIGKILL')
    }
  })

  // K13.
  it('a model that leaves a timer open still finishes long before the timeout', async () => {
    const repo = gateRepo([gateRow()], `setInterval(() => {}, 60_000)\n${gateModel()}`)
    const started = Date.now()
    const report = await verifyRun(repo.root, [], { modelTimeoutMs: 20_000 })
    expect(report.lines).toHaveLength(1)
    expectExhaustive(report.lines[0]?.line)
    expect(Date.now() - started).toBeLessThan(15_000)
  })
})

// ---------------------------------------------------------------------------------------------
// Judge round 5 (W1-B-fix5): one verify run per tree, crash-only files, a runner that dies without a result

const LOCK = '.cswarm-verify.lock'
const lockAt = (repo: TempRepo): string => join(repo.root, LOCK)
/** A lock as another verify run leaves it while it works. */
function holdLock(repo: TempRepo, pid: number): void {
  writeFileSync(lockAt(repo), JSON.stringify({ pid, started_at: new Date().toISOString(), token: `other-${pid}` }))
}
const sleeper = (): ChildProcess => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' })
const ledgerText = (repo: TempRepo): string => readFileSync(join(repo.root, 'verify/ledger.tsv'), 'utf8')

// W1-B r5 F6.
describe('one verify run per tree (an exclusive lock)', () => {
  // F6.
  it('run takes the lock (pid and start time) while it works and releases it at the end; the lock is git-ignored', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/quota.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA })
    const run = verifyRun(repo.root)
    expect(await until(() => existsSync(lockAt(repo)), 10_000), 'no lock while the run works').toBe(true)
    const lock = JSON.parse(readFileSync(lockAt(repo), 'utf8')) as { pid: number; started_at: string }
    expect(lock.pid).toBe(process.pid)
    expect(Number.isNaN(Date.parse(lock.started_at))).toBe(false)
    const lines = (await run).lines
    expect(lines).toHaveLength(1)
    expectExhaustive(lines[0]?.line)
    expect(existsSync(lockAt(repo))).toBe(false)
    expect(repo.git('check-ignore', LOCK)).toBe(LOCK)
    expect(readFileSync(join(PLUGIN_ROOT, '.gitignore'), 'utf8').split('\n')).toContain(`/${LOCK}`)
  })

  // F6.
  it('a live lock makes run and mutate wait a bounded time, then refuse with VERIFY_LOCKED, exit 1; nothing is written', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    const other = sleeper()
    vi.stubEnv('CSWARM_VERIFY_LOCK_WAIT_MS', '400')
    try {
      holdLock(repo, other.pid as number)
      const before = ledgerText(repo)
      for (const sub of ['run', 'mutate']) {
        const started = Date.now()
        const { code, out } = await cli(repo, sub)
        expect(out).toMatch(new RegExp(`^BROKEN VERIFY_LOCKED: another verify run \\(pid ${other.pid}\\) holds ${LOCK.replaceAll('.', '\\.')}`))
        expect(code).toBe(1)
        expect(Date.now() - started).toBeGreaterThanOrEqual(350)
        expect(ledgerText(repo)).toBe(before)
        expect(readFileSync(join(repo.root, 'src/gate.mjs'), 'utf8')).toBe(GATE)
        expect((JSON.parse(readFileSync(lockAt(repo), 'utf8')) as { pid: number }).pid).toBe(other.pid)
      }
    } finally {
      vi.unstubAllEnvs()
      other.kill('SIGKILL')
    }
  })

  // F6.
  it('a run waits for a live lock to be released, then runs', async () => {
    const repo = gateRepo()
    const other = sleeper()
    vi.stubEnv('CSWARM_VERIFY_LOCK_WAIT_MS', '20000')
    try {
      holdLock(repo, other.pid as number)
      setTimeout(() => rmSync(lockAt(repo), { force: true }), 600)
      const started = Date.now()
      const { code, out } = await cli(repo, 'run')
      expectExhaustive(out)
      expect(code).toBe(0)
      expect(Date.now() - started).toBeGreaterThanOrEqual(550)
      expect(existsSync(lockAt(repo))).toBe(false)
    } finally {
      vi.unstubAllEnvs()
      other.kill('SIGKILL')
    }
  })

  // F6.
  it('a stale lock (its pid is dead) is broken with a one-line warning and the run goes on', async () => {
    const repo = gateRepo()
    const dead = deadPid()
    holdLock(repo, dead)
    const { code, out } = await cli(repo, 'run')
    const [warned, ran, ...rest] = out.split('\n')
    expect(readWarning(warned)).toMatchObject({ subject: LOCK, pid: dead })
    expect(staleLockOf(readWarning(warned).detail)).toEqual({ pid: dead, why: 'not alive' })
    expectExhaustive(ran)
    expect(rest).toEqual([])
    expect(code).toBe(0)
    expect(existsSync(lockAt(repo))).toBe(false)
  })

  // F6.
  it('status and cover never say pass or COVERED while another run holds the lock (it may have a mutant on disk)', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    expect((await cli(repo, 'status')).code).toBe(0)
    const other = sleeper()
    try {
      holdLock(repo, other.pid as number)
      const status = await cli(repo, 'status')
      const locked = readBroken(status.out.split('\n')[0])
      expect(locked).toMatchObject({ subject: 'VERIFY_LOCKED', pid: other.pid })
      expectNames(locked.detail, 'holds', LOCK)
      expect(status.code).toBe(1)
      const cover = await cli(repo, 'cover', 'src/gate.mjs')
      expect(cover.out).not.toContain('COVERED')
      expect(cover.code).toBe(1)
    } finally {
      other.kill('SIGKILL')
    }
    rmSync(lockAt(repo), { force: true })
    expect(await cli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 0, out: 'COVERED (gate) src/gate.mjs' })
  })

  // F6.
  it('SIGTERM of a run mid-mutant releases the lock', { timeout: 150_000 }, async () => {
    const repo = hangRepo()
    const run = spawnVerify(repo, 'run')
    try {
      expect(await until(() => readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8') === HANG_MUTANT && runners(repo.root).length > 0, 90_000), 'the looping mutant never ran').toBe(true)
      expect(existsSync(lockAt(repo))).toBe(true)
      run.child.kill('SIGTERM')
      expect(await run.done).toEqual({ code: 143, signal: null })
      expect(existsSync(lockAt(repo))).toBe(false)
      expect(readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8')).toBe(HANG_DISP)
    } finally {
      run.child.kill('SIGKILL')
      killRunners(repo.root)
    }
  })

  // F6.
  it('two verify run processes in one tree never leave a mutant on disk nor pin one in the ledger', { timeout: 240_000 }, async () => {
    for (let i = 0; i < 3; i++) {
      const repo = dispatchRepo(['src/dispatcher.mjs', 'src/quota.mjs'], { 'src/dispatcher.mjs': DISP, 'src/quota.mjs': QUOTA })
      repo.commit('fixture')
      const a = spawnVerify(repo, 'run')
      const b = spawnVerify(repo, 'run')
      const ends = await Promise.all([a.done, b.done])
      for (const [n, end] of ends.entries()) {
        const out = [a, b][n]?.out() ?? ''
        expect(end.code === 0 || (end.code === 1 && out.includes('VERIFY_LOCKED')), out).toBe(true)
      }
      expect(readFileSync(join(repo.root, 'src/dispatcher.mjs'), 'utf8')).toBe(DISP)
      expect(readFileSync(join(repo.root, 'src/quota.mjs'), 'utf8')).toBe(QUOTA)
      expect(backupsIn(repo.root)).toEqual([])
      expect(existsSync(lockAt(repo))).toBe(false)
      expect(await cli(repo, 'cover', 'src/dispatcher.mjs')).toEqual({ code: 0, out: 'COVERED (gate) src/dispatcher.mjs' })
    }
  })
})

// limits.mjs is imported for nothing: its `>` site survives, its `!==` site throws at import (a crash, not an assertion).
const LIMITS_THROW = "const LIMIT = 2\nif (LIMIT !== 2) throw new Error('bad import')\nexport const LIMITS = { big: LIMIT > 1 }\n"
const DISP_USES_NOTHING = "import { LIMITS } from './limits.mjs'\nvoid LIMITS\nexport function dispatch(used, limit) {\n  return used >= 0 && used < limit ? used + 1 : -1\n}\n"

// W1-B r5 F7.
describe('a covered file whose only detected mutants crashed or timed out is never COVERED', () => {
  // F7.
  it('run fails the row naming the crash-only file, exit 1; status and cover follow', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/limits.mjs'], { 'src/dispatcher.mjs': DISP_USES_NOTHING, 'src/limits.mjs': LIMITS_THROW })
    const { code, out } = await cli(repo, 'run')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT', crashOnly: ['src/limits.mjs'] })
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
    expect((await cli(repo, 'status')).code).toBe(1)
    const cover = await cli(repo, 'cover', 'src/limits.mjs')
    expect(cover.out).not.toContain('COVERED')
    expect(cover.code).toBe(1)
  })

  // F7.
  it('mutateRow keeps trying a crash-only file and reports it in crash_only; mutantVerdict fails it', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/limits.mjs'], { 'src/dispatcher.mjs': DISP_USES_NOTHING, 'src/limits.mjs': LIMITS_THROW })
    const row = gateRow({ covered_files: ['src/dispatcher.mjs', 'src/limits.mjs'] })
    const baseline = await runRowModel(repo.root, row)
    const tally = await mutateRow(repo.root, row, baseline, 1)
    expect(tally).toMatchObject({ crashed: 1, undetected: [], crash_only: ['src/limits.mjs'] })
    const verdict = mutantVerdict(gateRow(), baseline, tally)
    expect(verdict).toMatchObject({ ok: false, status: 'fail', red_proven: false, code: 'SURVIVING_MODEL_MUTANT' })
    expect(verdict.note).toContain('src/limits.mjs')
    const result = { ok: true, assurance_level: 'exhaustive' as const, truncated: false, states_visited: 3, liveness_verdict: 'proved' as const }
    const base = { killed: 4, tested: 5, total_sites: 5, survivors: ['src/limits.mjs:3 >->>='], baseline_ms: 1, cap: 12, undetected: [], timed_out: 1, crashed: 0 }
    expect(mutantVerdict(gateRow(), result, { ...base, crash_only: ['src/limits.mjs'] })).toMatchObject({ ok: false, code: 'SURVIVING_MODEL_MUTANT' })
  })

  // F7.
  it('mutate on a hand-pinned pass row with a crash-only file prints FAIL and sets the row fail', { timeout: 30_000 }, async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/limits.mjs'], { 'src/dispatcher.mjs': DISP_USES_NOTHING, 'src/limits.mjs': LIMITS_THROW })
    const draft = gateRow({ covered_files: ['src/dispatcher.mjs', 'src/limits.mjs'], status: 'pass', tier: 'bounded', red_proven: true })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([{ ...draft, files_sha256: filesSha256(repo.root, pinnedFiles(draft)) }]))
    const { code, out } = await cli(repo, 'mutate')
    const line = readVerifyLine(out)
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT', crashOnly: ['src/limits.mjs'] })
    expect(line.tested).toBeGreaterThan(0)
    expect(code).toBe(1)
    expect(ledgerRow(repo)?.status).toBe('fail')
    expect((await cli(repo, 'cover', 'src/limits.mjs')).code).toBe(1)
  })
})

// `!==` -> `===` on line 2 makes the runner exit before it prints a result.
const EXIT_DISP = "const LIMIT = 2\nif (LIMIT !== 2) process.exit(3)\nexport function dispatch(used, limit) {\n  return used >= 0 && used < limit ? used + 1 : -1\n}\n"

// W1-B r5 F8.
describe('a runner that dies without a result is a crash, never a real kill', () => {
  // F8/L10.
  it('a blind model whose only "kill" is a mutant that exits the runner is INSENSITIVE, exit 1', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': EXIT_DISP }, BLIND_DISP_MODEL)
    const { code, out } = await cli(repo, 'run')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', killed: 0, uncounted: [['crashed', 1]] })
    expect(readVerifyLine(out).counted).toEqual([])
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', red_proven: false })
  })

  // F8.
  it('the dead runner throws MODEL_ERROR "without a result"; a real model counts it crashed, never exhaustive', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs'], { 'src/dispatcher.mjs': EXIT_DISP.replace('LIMIT !== 2', 'LIMIT === 2') })
    const dead = await failureOf(runRowModel(repo.root, gateRow()))
    expect(dead).toMatchObject({ code: 'MODEL_ERROR' })
    expectNames((dead as Error).message, 'exited', 'result')
    repo.write('src/dispatcher.mjs', EXIT_DISP)
    const { code, out } = await cli(repo, 'run')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'pass', id: 'gate', kind: 'block', tier: 'bounded', counted: [['crashed', 1]] })
    expect(code).toBe(0)
  })
})

// ---------------------------------------------------------------------------------------------
// Judge round 6 (W1-B-fix6): an unusable lock path never loops forever; a dead runner is never a real kill of its file

// limits.mjs is imported for nothing: its `!==` site makes the runner exit before it prints a result.
const LIMITS_EXIT = "const LIMIT = 2\nif (LIMIT !== 2) process.exit(3)\nexport const LIMITS = { big: LIMIT > 1 }\n"

/** Runs the bundled CLI as a child with a hard kill: a regression that spins fails the test instead of hanging the worker. */
async function verifyWithin(repo: TempRepo, ms: number, ...argv: string[]): Promise<{ code: number | null; out: string; hung: boolean; ms: number }> {
  const run = spawnVerify(repo, ...argv)
  const started = Date.now()
  const hung = (await Promise.race([run.done.then(() => false), new Promise<boolean>(resolve => setTimeout(() => resolve(true), ms))])) as boolean
  if (hung) run.child.kill('SIGKILL')
  const end = await run.done
  return { code: end.code, out: run.out(), hung, ms: Date.now() - started }
}

// W1-B r6 F9.
describe('a lock path that is not a readable lock file fails closed, never spins', () => {
  const unusable: Array<[string, (repo: TempRepo) => void]> = [
    ['a directory', repo => mkdirSync(lockAt(repo))],
    ['a dangling symlink', repo => symlinkSync(join(repo.root, 'no-such-target'), lockAt(repo))],
    ['an unreadable file', repo => writeFileSync(lockAt(repo), '{"pid":1}', { mode: 0o000 })],
  ]
  for (const [name, plant] of unusable) {
    for (const sub of ['run', 'mutate']) {
      // F9.
      it(`${sub} with ${name} at the lock path waits waitMs, then VERIFY_LOCKED, exit 1, and removes nothing`, async () => {
        if (name === 'an unreadable file' && process.getuid?.() === 0) return
        const repo = gateRepo()
        repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
        plant(repo)
        vi.stubEnv('CSWARM_VERIFY_LOCK_WAIT_MS', '300')
        try {
          const res = await verifyWithin(repo, 8_000, sub)
          expect(res.hung, 'the run ignored its wait and kept spinning').toBe(false)
          const locked = readBroken(res.out.split('\n')[0])
          expect(locked.subject).toBe('VERIFY_LOCKED')
          const unusableLock = unusableLockOf(locked.detail)
          expect(unusableLock.path).toBe(join(repo.root, LOCK))
          expect(unusableLock.waitedMs).toBeGreaterThanOrEqual(300)
          expect(res.code).toBe(1)
          expect(res.ms).toBeGreaterThanOrEqual(250)
          expect(lstatSync(lockAt(repo), { throwIfNoEntry: false })).toBeDefined()
          expect(readFileSync(join(repo.root, 'src/gate.mjs'), 'utf8')).toBe(GATE)
        } finally {
          vi.unstubAllEnvs()
          if (name === 'an unreadable file') chmodSync(lockAt(repo), 0o600)
        }
      }, 30_000)
    }
  }

  // F9.
  it('SIGTERM ends a run waiting on an unusable lock path (exit 143) and removes nothing', async () => {
    const repo = gateRepo()
    mkdirSync(lockAt(repo))
    vi.stubEnv('CSWARM_VERIFY_LOCK_WAIT_MS', '60000')
    const run = spawnVerify(repo, 'run')
    try {
      // Ready when the run has reached the lock wait: it adds the lock to .git/info/exclude first, inside the
      // signal cleanup it installs before any work. A fixed sleep raced Node's startup under load.
      const exclude = join(repo.root, '.git', 'info', 'exclude')
      for (let i = 0; i < 400 && !(existsSync(exclude) && readFileSync(exclude, 'utf8').includes(LOCK)); i++) await new Promise(resolve => setTimeout(resolve, 50))
      run.child.kill('SIGTERM')
      const end = await Promise.race([run.done, new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 5_000))])
      expect(end, 'SIGTERM was ignored').toEqual({ code: 143, signal: null })
      expect(statSync(lockAt(repo)).isDirectory()).toBe(true)
    } finally {
      vi.unstubAllEnvs()
      run.child.kill('SIGKILL')
    }
  }, 30_000)
})

// W1-B r6 F10.
describe('a dead runner is never a real kill of its file (plant P6)', () => {
  // F10/P6.
  it('a covered file whose only detected mutant exits the runner is crash-only: FAIL, exit 1', async () => {
    const repo = dispatchRepo(['src/dispatcher.mjs', 'src/limits.mjs'], { 'src/dispatcher.mjs': DISP_USES_NOTHING, 'src/limits.mjs': LIMITS_EXIT })
    const { code, out } = await cli(repo, 'run')
    expect(readVerifyLine(out)).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT', crashOnly: ['src/limits.mjs'] })
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', red_proven: false })
    const row = gateRow({ covered_files: ['src/dispatcher.mjs', 'src/limits.mjs'] })
    const tally = await mutateRow(repo.root, row, await runRowModel(repo.root, row), 1)
    expect(tally.crash_only).toEqual(['src/limits.mjs'])
  }, 60_000)
})
