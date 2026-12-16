// FIX-LIVE-4c: the live seam mission's repair is told the truth; a deferred door resolves only on a
// row that ran; the 4b guards are pinned. Replays spec/fixtures/fix-live-4b-seam-live.json.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import { unresolvedSeamDeferrals } from '../supervisor/proof-ledger'
import { GATE_REPAIR_MAX_BYTES } from '../supervisor/prompts'
import { codeOnly, checkSeams } from '../supervisor/seam-check'
import { modelRepairAdvice } from '../supervisor/swarm-engine'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import { LIVE, applyT1, decisionsOf, ledgerOf, packetDone, repairGood, repairModelOnly, replay } from './seam-live-replay'
import type { Repair } from './seam-live-replay'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const INHERITED_ADVICE = /may be a redundant guard no model can kill/

// #130 (design §3.13): prompt lines, stops and decisions are asserted by the fields they carry. Each
// reader is anchored: text of another shape reads as null (or no match), so the test fails.

/** The inherited-repair scope line `This repair may also edit <files>: the inherited check <check> (deferred to <task> by <from>) failed here.`. */
function inheritedScopeOf(text: string | undefined): { files: string; check: string; task: string; from: string } | null {
  const m = /^This repair may also edit (.+?): the inherited check (\S+) \(deferred to (\S+) by (\S+)\) failed here\. /m.exec(text ?? '')
  return m === null ? null : { files: m[1] as string, check: m[2] as string, task: m[3] as string, from: m[4] as string }
}
/** The head of a GATE_REPAIR `failure:` line for a model row: `failure: <CODE>: <task>: model <row> failed`. */
function modelFailureOf(block: string): { code: string; task: string; row: string } | null {
  const m = /^failure: ([A-Z_]+): (\S+): model (\S+) failed\b/m.exec(block)
  return m === null ? null : { code: m[1] as string, task: m[2] as string, row: m[3] as string }
}
/** A whole PROPERTY_VIOLATED `failure:` line: `... failed on the changed code: <body> until \`verify run <row>\` passes`. */
function modelFailureTailOf(block: string): { body: string; rerun: string } | null {
  const m = /^failure: [A-Z_]+: \S+: model \S+ failed on the changed code: (.+) until `verify run (\S+)` passes$/m.exec(block)
  return m === null ? null : { body: m[1] as string, rerun: m[2] as string }
}
/** The stop `ONE_WAY_DOOR_UNPROVEN: <task>: the one-way door on <file> (deferred by <from>) needs ...; <row> is <status> <tier>, ...`. */
function doorUnprovenOf(reason: string | undefined): { task: string; file: string; from: string; rows: string[][] } | null {
  const m = /^ONE_WAY_DOOR_UNPROVEN: (\S+): the one-way door on (\S+) \(deferred by (\S+)\) needs .*?; ((?:\S+ is \w+ \w+)(?:, \S+ is \w+ \w+)*)$/.exec(reason ?? '')
  return m === null ? null : { task: m[1] as string, file: m[2] as string, from: m[3] as string, rows: (m[4] as string).split(', ').map(row => row.split(' is ').flatMap(part => part.split(' '))) }
}
/** The decision `SEAM_DEFERRED <task>: one-way door on <file> (deferred by <from>) deferred again with <by> to <to>`. */
function doorRedeferredOf(decision: string): { task: string; file: string; from: string; by: string; to: string } | null {
  const m = /^SEAM_DEFERRED (\S+): one-way door on (\S+) \(deferred by (\S+)\) deferred again with (\S+) to (\S+)$/.exec(decision)
  return m === null ? null : { task: m[1] as string, file: m[2] as string, from: m[3] as string, by: m[4] as string, to: m[5] as string }
}
/** The advice modelRepairAdvice gives a real violation (not a weak-model line). */
const FIX_ADVICE = modelRepairAdvice('FAIL q. INVARIANT_VIOLATED: x')
/** A repair that does what its prompt advises: simplify the upstream guard, else strengthen the model only. */
const repairFollowsAdvice: Repair = req => (INHERITED_ADVICE.test(req.prompt.userMessage) ? repairGood(req) : repairModelOnly(req))
/** A repair that lowers the row's tier (the advice verify prints for a non-door model row). */
const repairBounded: Repair = req => {
  const path = join(req.cwd, 'verify/ledger.tsv')
  writeText(path, readFileSync(path, 'utf8').replace(/\tblock\t\w+\t/, '\tblock\tbounded\t'))
  return packetDone(req, ['verify/ledger.tsv'])
}
// FIX-LIVE-4c MJ1.
describe('the inherited model failure gets honest repair advice', () => {
  it('the T2 repair prompt says a surviving upstream mutant may be a redundant guard to simplify; never "not the code" or "tier to bounded"', { timeout: SLOW * 6 }, async () => {
    const { run, transport } = await replay({ repair: repairFollowsAdvice })
    const fix = transport.calls.find(call => call.agentRunId === 'w2-T2-gatefix')
    const text = fix?.prompt.userMessage ?? ''
    expect(text).toMatch(INHERITED_ADVICE)
    expect(inheritedScopeOf(text)).toMatchObject({ check: 'model:quota-block', task: 'T2', from: 'T1' })
    // The advice sentences are the repair prompt's wording (a model reads them), so they are pinned.
    expect(text).toContain('drop it without changing behaviour'); expect(text).toContain('usually both are needed'); expect(text).not.toContain('and/or') // prose-pin-ok: repair prompt wording
    expect(text).toContain("strengthen the model's initial states") // prose-pin-ok: repair prompt wording
    expect(text).toMatch(/Never lower the row's tier, weaken the model or edit tests to pass/) // prose-pin-ok: repair prompt wording
    // prose-pin-ok: bans the non-inherited advice (it would send the repair to the model only).
    expect(text).not.toContain('Strengthen the model, not the code')
    expect(text).not.toContain("set the row's tier to bounded") // prose-pin-ok: bans verify's lower-the-tier advice
    // A repair that follows that advice reaches DONE (the old advice, model-only, ends FAILED).
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('the advice stays bounded: the GATE_REPAIR block keeps the scope line and the failure under its byte cap', { timeout: SLOW * 6 }, async () => {
    const { transport } = await replay({ repair: repairModelOnly })
    const text = transport.calls.find(call => call.agentRunId === 'w2-T2-gatefix')?.prompt.userMessage ?? ''
    const block = text.slice(text.indexOf('<GATE_REPAIR>'))
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(GATE_REPAIR_MAX_BYTES)
    expect(modelFailureOf(block)).toEqual({ code: 'PROPERTY_VIOLATED', task: 'T2', row: 'quota-block' })
  })

  it('a non-inherited model failure keeps its advice and gets no inherited line (no seam: T1 alone)', { timeout: SLOW * 6 }, async () => {
    const t1 = { ...(LIVE.packets[0] as TaskPacket), satisfies_outcomes: ['OC-1', 'OC-2', 'OC-3', 'OC-4'], produces_proofs: ['PR-1', 'PR-2'] }
    const { transport } = await replay({ packets: [t1] })
    const text = transport.calls.find(call => call.agentRunId === 'w1-T1-gatefix')?.prompt.userMessage ?? ''
    expect(modelFailureOf(text)).toEqual({ code: 'PROPERTY_VIOLATED', task: 'T1', row: 'quota-block' })
    const tail = modelFailureTailOf(text)
    expect(tail?.rerun).toBe('quota-block')
    expect(tail?.body.slice(-FIX_ADVICE.length - 1)).toBe(` ${FIX_ADVICE}`)
    expect(text).not.toMatch(INHERITED_ADVICE)
  })

  // MJ3 (modelProves at door resolution).
  it('lowering the tier to bounded leaves the deferred door unproven', { timeout: SLOW * 6 }, async () => {
    const { repo, run } = await replay({ repair: repairBounded })
    expect(run.result.status, run.result.reason).toBe('FAILED')
    expect(doorUnprovenOf(run.result.reason)).toEqual({ task: 'T2', file: 'src/quota.ts', from: 'T1', rows: [['quota-block', 'pass', 'bounded']] })
    expect(unresolvedSeamDeferrals(ledgerOf(repo.root)).map(item => item.check)).toContain('one-way:src/quota.ts')
  })
})

// FIX-LIVE-4c MJ2.
describe('a deferred door resolves only on a row that ran', () => {
  const base = LIVE.packets[0] as { spec_card: Record<string, unknown> }
  const t3 = { ...(base as Record<string, unknown>), task_id: 'T3', depends_on: ['T2'], edit_targets: ['src/quota.ts', 'test/quota.test.ts'], satisfies_outcomes: [], produces_proofs: [], spec_card: { ...base.spec_card, seam_contract: { upstream_files: ['src/dispatcher.ts'], invariant: 'dispatch(used, limit) returns Dispatch' } } }

  it('T1 -> T2 -> T3: T2 re-defers the row, so the door is re-deferred to T3 with it; T3 resolves both', { timeout: SLOW * 8 }, async () => {
    const { repo, run } = await replay({ packets: [...LIVE.packets, t3], repairT3: repairGood })
    const rows = ledgerOf(repo.root).seam_deferrals ?? []
    // Never PASS from T2's stale row: quota-block did not run at wave 2.
    expect(rows.filter(item => item.scope_id === 'T2' && item.check === 'one-way:src/quota.ts')).toEqual([
      expect.objectContaining({ wave: 2, status: 'DEFERRED', deferred_to: 'T3', detail: 'one-way door on src/quota.ts (deferred by T1) deferred again with model:quota-block to T3' }),
    ])
    expect(decisionsOf(run).map(doorRedeferredOf)).toContainEqual({ task: 'T2', file: 'src/quota.ts', from: 'T1', by: 'model:quota-block', to: 'T3' })
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ wave: 3, scope_id: 'T3', check: 'one-way:src/quota.ts', status: 'PASS' })]))
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(unresolvedSeamDeferrals(ledgerOf(repo.root))).toEqual([])
  })

  it('T3 that never fixes the row leaves the re-deferred door unresolved, and the run does not reach DONE', { timeout: SLOW * 8 }, async () => {
    const { repo, run } = await replay({ packets: [...LIVE.packets, t3] })
    expect(run.result.status).not.toBe('DONE')
    const rows = ledgerOf(repo.root).seam_deferrals ?? []
    expect(rows.filter(item => item.check === 'one-way:src/quota.ts' && item.status === 'PASS')).toEqual([])
    expect(unresolvedSeamDeferrals(ledgerOf(repo.root)).map(item => item.check)).toContain('one-way:src/quota.ts')
  })
})

// FIX-LIVE-4c MJ3.
describe('the scope-extension and door-deferral guards are pinned', () => {
  it('the unmerged-owner guard: another unmerged task owning src/quota.ts means no widening', { timeout: SLOW * 6 }, async () => {
    const t3 = { ...(LIVE.packets[0] as Record<string, unknown>), task_id: 'T3', depends_on: [], satisfies_outcomes: [], produces_proofs: [] }
    const { run, transport } = await replay({ packets: [...LIVE.packets, t3], repair: repairGood })
    const fix = transport.calls.find(call => call.agentRunId === 'w2-T2-gatefix')
    expect(fix, transport.ids().join(' ')).toBeDefined()
    expect((fix?.task as TaskPacket).edit_targets).toEqual((LIVE.packets[1] as TaskPacket).edit_targets)
    expect(inheritedScopeOf(fix?.prompt.userMessage)).toBeNull()
    expect(decisionsOf(run).filter(d => d.startsWith('GATE_SCOPE_EXTENDED'))).toEqual([])
    expect(run.result.status).toBe('FAILED')
  })

  /** A second block row pinning only src/quota.ts, after quota-block: the door on quota.ts is not only the seam row's. */
  const QUOTA_ONLY = `let q
export const quotaOnly = {
  name: 'quota-only',
  targetExports: [{ modulePath: 'src/quota.ts', symbols: ['checkQuota'] }],
  bind(x) { q = x['src/quota.ts'] },
  initialStates: [
    { used: 0, limit: 2, last: null, rem: null },
    { used: 0, limit: 0, last: null, rem: null },
    { used: -1, limit: 2, last: null, rem: null },
    { used: 0.5, limit: 2, last: null, rem: null },
    { used: 0, limit: 2.5, last: null, rem: null },
  ],
  actions: {
    bump: {
      inputs: [1],
      allowTotalPrecondition: true,
      precondition: s => s.used + 1 <= s.limit,
      step: s => (s.used + 1 <= s.limit ? { ...s, used: s.used + 1, last: null, rem: null } : { refused: true }),
      postcondition: (before, _i, after) => after.used === before.used + 1,
    },
    probe: {
      inputs: [0],
      allowTotalPrecondition: true,
      precondition: s => s.used <= s.limit,
      step: s => { const r = q.checkQuota(s.used, s.limit); return { ...s, last: r.allowed ? 'open' : 'closed', rem: r.remaining } },
      postcondition: (before, _i, after) => {
        const valid = Number.isInteger(before.used) && Number.isInteger(before.limit) && before.used >= 0 && before.limit >= 0
        return (after.last === 'open') === (valid && before.used < before.limit) && after.rem === (valid ? Math.max(0, before.limit - before.used) : 0)
      },
    },
  },
  invariants: { 'never-over-limit': s => s.used <= s.limit },
  liveness: { 'reaches-closed': { isGoal: s => s.last === 'closed' } },
}
`
  /** T1 verbatim (its redundant guard leaves an equivalent mutant) plus a bounded quota-only row: that row runs, but proves no door. */
  const t1TwoRows = (req: AgentTransportRequest): Partial_ => {
    applyT1(req)
    writeText(join(req.cwd, 'verify/models/quota-only.model.mjs'), QUOTA_ONLY)
    const path = join(req.cwd, 'verify/ledger.tsv')
    const text = readFileSync(path, 'utf8')
    const row = text.split('\n')[1] as string
    const second = row
      .replace(/^quota-block\tblock\t\w+\t/, 'quota-only\tblock\tbounded\t')
      .replace('src/dispatcher.ts,src/quota.ts', 'src/quota.ts')
      .replace('verify/models/quota.model.mjs#quotaModel', 'verify/models/quota-only.model.mjs#quotaOnly')
    writeText(path, `${text.trimEnd()}\n${second}\n`)
    return packetDone(req, ['src/quota.ts', 'test/quota.test.ts', 'verify/models/quota.model.mjs', 'verify/models/quota-only.model.mjs', 'verify/ledger.tsv'])
  }

  it('pinning.every: a file a non-deferred row also pins is judged at T1, not deferred with the seam row', { timeout: SLOW * 6 }, async () => {
    const { repo, run } = await replay({ t1: t1TwoRows })
    const decisions = decisionsOf(run)
    expect(decisions.some(d => d.startsWith('VERIFY_RUN T1: pass quota-only')), decisions.join('\n')).toBe(true)
    expect(decisions.some(d => d.startsWith('SEAM_DEFERRED T1: quota-block deferred to T2'))).toBe(true)
    expect((ledgerOf(repo.root).seam_deferrals ?? []).filter(item => item.check === 'one-way:src/quota.ts')).toEqual([])
    // The equivalent mutant on src/quota.ts:5 is T1's to answer: nothing defers it to T2.
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/T1: .*src\/quota\.ts/)
  })
})

// FIX-LIVE-4c M3.
describe('a member call exempts a seam name only in code', () => {
  const INVARIANT = 'clamp(x) returns max(x, 0)'
  const check = (text: string) => checkSeams({ readFile: () => text, mergedResults: [], nextWaveTasks: [{ task_id: 'T2', spec_card: { seam_contract: { invariant: INVARIANT, upstream_files: ['src/a.ts'] } } } as never] }).drift.map(item => item.reason)
  const MISSING = /max is not exported by src\/a\.ts/

  it('a `.max(` only in a comment or a string does not exempt `max`', () => {
    expect(check('// uses Math.max(\nexport function clamp(x: number) { return x < 0 ? 0 : x }\n').join(' ')).toMatch(MISSING)
    expect(check('/* Math.max( */\nexport function clamp(x: number) { return x < 0 ? 0 : x }\n').join(' ')).toMatch(MISSING)
    expect(check("export function clamp(x: number) { return x < 0 ? 'x.max(' : x }\n").join(' ')).toMatch(MISSING)
    expect(check('export function clamp(x: number) { return x < 0 ? `y.max(${x})` : x }\n').join(' ')).toMatch(MISSING)
  })
  it('a real `Math.max(` call still exempts it, after a string and a comment', () => {
    expect(check("// note: 'quoted'\nexport function clamp(x: number) { const s = \"a'b\"; return Math.max(x, 0) }\n")).toEqual([])
    expect(check('export function clamp(x: number) { return Math . max(x, 0) }\n')).toEqual([])
  })
  it('codeOnly blanks comments and literal bodies and keeps line structure', () => {
    const text = "a('x.y(') // c.d(\nb(`t\n${u.v(1)}`) /* e.f( */ g.h(\n'open\nz"
    const out = codeOnly(text)
    expect(out.split('\n').length).toBe(text.split('\n').length)
    expect(out).not.toMatch(/\.(y|d|v|f)\s*\(/)
    expect(out).toMatch(/g\.h\(/)
    expect(out.endsWith('\nz')).toBe(true)
  })
})

// FIX-LIVE-4c MJ1.
describe('modelRepairAdvice', () => {
  it('an inherited model-weakness line gets the upstream-guard advice; a non-inherited one and a real violation are unchanged', () => {
    const line = 'FAIL q. SURVIVING_MODEL_MUTANT: 2/6 mutants killed; survived: src/quota.ts:5 <-><='
    // The advice is the stop's repair instruction (a model reads it), so its wording is pinned.
    expect(modelRepairAdvice(line)).toMatch(/^Strengthen the model, not the code: /) // prose-pin-ok: repair advice wording
    // prose-pin-ok: repair advice wording (the inherited variant).
    expect(modelRepairAdvice(line, true)).toBe("Its mutants may survive on a redundant upstream guard: drop it (behaviour-preserving) and strengthen the model's initial states, usually both; never lower the row's tier")
    expect(modelRepairAdvice('FAIL q. INVARIANT_VIOLATED: x', true)).toBe('Fix the code (never weaken the model)') // prose-pin-ok: repair advice wording
  })
})
