// FIX-LIVE-1 (live torture Run 4, BLOCKED REVIEW_FAILED): reviewer-w2's first packet left out
// OC-5, the one-turn schema repair restated OC-3 (UNPROVEN where the first packet said PASS), and
// the merge appended that row after the kept one, so the duplicate rule forced OC-3 to FAIL with no
// fix to hand out. A schema repair now only fills gaps: a repair row for an id the first packet
// already gave validly is dropped (the first verdict stands) and reported as restated.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { computeEffectiveReviewVerdict, mergeReviewRepair, normalizeReviewPacket, readReviewVerdict, restatedRepairIds, reviewRepairDiscards, reviewVerdictNotes } from '../shared/schemas'
import type { ReviewPacket } from '../shared/schemas'
import { REVIEW_REPAIR_MAX_BYTES, buildReviewRepairPrompt } from '../supervisor/prompts'
import type { BuiltPrompt } from '../supervisor/prompts'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, requiredIdsOf, reviewPacket, runMission } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

// Run 4's wave-2 review: required OC-1, OC-2, OC-3, OC-5 and INV-1; OC-4 and PR-1 belong to the
// T3-payout wave that never ran. Evidence strings are the reviewer's own (results/reviewer-w2.json);
// OC-3's first-packet evidence was overwritten by the forced FAIL, so it is a faithful stand-in.
const REQUIRED = ['OC-1', 'OC-2', 'OC-3', 'OC-5', 'INV-1']
const KNOWN = ['OC-1', 'OC-2', 'OC-3', 'OC-4', 'OC-5', 'INV-1', 'PR-1']
const OPTS = { requiredIds: REQUIRED, knownIds: KNOWN, deferredIds: ['OC-4', 'PR-1'] }
const OC1 = { id: 'OC-1', status: 'PASS', evidence: 'escrow.js: the TRANSITIONS table allows only HELD->DISPUTED|RELEASED|REFUNDED and DISPUTED->RELEASED|REFUNDED.' }
const OC2 = { id: 'OC-2', status: 'PASS', evidence: 'settleEscrow checks for a terminal state first and throws Error with code ESCROW_ALREADY_TERMINAL.' }
const OC3 = { id: 'OC-3', status: 'PASS', evidence: 'audit-monolith.js validates integer deltaCents and redacts case-insensitively and recursively without mutating the input.' }
const OC5 = { id: 'OC-5', status: 'PASS', evidence: 'In release.yml, pull_request replaces pull_request_target, top-level permissions: contents: read is added.' }
const INV1 = { id: 'INV-1', status: 'PASS', evidence: 'The cumulative diff touches only in-scope files.' }

function firstPacket(): Record<string, unknown> {
  return {
    verdict: 'PASS',
    spec_verdict: 'PASS',
    standards_verdict: 'PASS',
    standards_findings: [],
    outcome_matrix: [OC1, OC2, OC3],
    invariant_matrix: [INV1],
    proof_matrix: [],
    fixes: [],
    summary: 'T2-audit adds integer validation for deltaCents and recursive case-insensitive redaction.',
  }
}

function repaired(repair: Record<string, unknown>) {
  const first = firstPacket()
  const firstNorm = normalizeReviewPacket(first, OPTS)
  return { firstNorm, norm: normalizeReviewPacket(mergeReviewRepair(first, firstNorm, repair), OPTS) }
}

describe('FIX-LIVE-1: a schema repair fills gaps only', () => {
  it('Run 4 replay: the repair restating OC-3 as UNPROVEN is ignored, OC-5 fills the gap, the review passes', () => {
    const repair = { outcome_matrix: [{ id: 'OC-3', status: 'UNPROVEN', evidence: 'no test reaches the redaction path' }, OC5] }
    const { firstNorm, norm } = repaired(repair)
    expect(firstNorm.missing).toEqual(['OC-5'])
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    expect(norm.conflicts).toEqual([])
    const status = (id: string) => norm.rows.find(entry => entry.id === id)?.status
    expect(status('OC-3')).toBe('PASS')
    expect(status('OC-5')).toBe('PASS')
    expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('PASS')
    expect(restatedRepairIds(firstNorm, repair)).toEqual(['OC-3'])
  })

  it('a repair restating a kept PASS as FAIL is ignored: the first verdict stands', () => {
    const repair = { outcome_matrix: [OC5, { id: 'OC-1', status: 'FAIL', evidence: 'OC-1 broke' }] }
    const { firstNorm, norm } = repaired(repair)
    expect(norm.ok).toBe(true)
    expect(norm.conflicts).toEqual([])
    expect(norm.rows.find(entry => entry.id === 'OC-1')).toEqual(OC1)
    expect(restatedRepairIds(firstNorm, repair)).toEqual(['OC-1'])
  })

  it("a repair's own conflicting duplicate for a gap id still fails closed", () => {
    const repair = { outcome_matrix: [OC5, { ...OC5, status: 'UNPROVEN' }] }
    const { firstNorm, norm } = repaired(repair)
    expect(norm.conflicts).toEqual(['OC-5'])
    expect(norm.rows.find(entry => entry.id === 'OC-5')?.status).toBe('FAIL')
    expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('FAIL')
    expect(restatedRepairIds(firstNorm, repair)).toEqual([])
  })

  it('an id still missing after the repair is not ok, as before', () => {
    const repair = { outcome_matrix: [{ ...OC3, status: 'FAIL' }] }
    const { norm } = repaired(repair)
    expect(norm.ok).toBe(false)
    expect(norm.missing).toEqual(['OC-5'])
  })

  it('the repair prompt asks only for the missing and malformed ids and says other rows are ignored', () => {
    const base: BuiltPrompt = { systemPrompt: 'SYS', userMessage: 'USER' } as BuiltPrompt
    const out = buildReviewRepairPrompt(base, { missing: ['OC-5'], malformed: ['INV-1'], errors: ['$.summary: expected non-empty string'] })
    const block = out.userMessage.slice(out.userMessage.indexOf('<SCHEMA_REPAIR>'))
    expect(block).toContain('missing: OC-5')
    expect(block).toContain('malformed: INV-1')
    expect(block).toMatch(/only for the ids listed as missing or malformed/)
    expect(block).toMatch(/rows for ids not listed are ignored/i)
    expect(block).not.toContain('complete outcome_matrix')
    expect(block).not.toContain('Keep the verdicts')
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(REVIEW_REPAIR_MAX_BYTES)
  })
})

describe('FIX-LIVE-1 engine: a repair that restates a row does not block the wave', () => {
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/t1.ts' }])
  const cands = [cand('T1', { produces_proofs: ['PR-1'] })]

  it('the restated OC-1 is ignored and noted; the repaired wave passes', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, cands),
      reviewer: (req, nth) => {
        if (nth !== 1) {
          return {
            packet: {
              verdict: 'FAIL',
              outcome_matrix: [{ id: 'OC-1', status: 'UNPROVEN', evidence: 'restated without new evidence' }],
              invariant_matrix: [{ id: 'INV-1', status: 'PASS', evidence: 'json export untouched' }],
            },
          }
        }
        expect(requiredIdsOf(req)).toContain('INV-1')
        return { packet: { ...reviewPacket(req, 'PASS'), invariant_matrix: [] } }
      },
    })
    const run = await runMission(repo, missionOf(anchor), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.ids().filter(id => id.startsWith('reviewer-'))).toEqual(['reviewer-w1', 'reviewer-w1-repair'])
    const repairedNote = run.board.decisions.find(item => item.decision.startsWith('REVIEW_SCHEMA_REPAIR reviewer-w1: repaired'))?.decision ?? ''
    expect(repairedNote).toContain('repair restated (first verdict stands): OC-1 PASS (repair said UNPROVEN, ignored)')
    expect(repairedNote).toContain('repair fields ignored (first value stands): verdict')
    expect(repairedNote).not.toContain('conflicting')
  })
})

// FIX-LIVE-1b (judge findings on b5b36e0): an id the engine asked for again is not "kept", a repair
// cannot replace a top-level field the first packet gave validly, the id list is never cut
// silently, and the note says what was discarded.
const FIX = { outcome_id: 'STD-1', file: 'src/audit-monolith.js', line: 12, issue: 'the redaction test mocks the module under test', required_fix: 'Drive redact() through the agreed test seam instead of a jest.mock of audit-monolith.js.' }

function mergeOf(first: Record<string, unknown>, repair: unknown) {
  const firstNorm = normalizeReviewPacket(first, OPTS)
  const norm = normalizeReviewPacket(mergeReviewRepair(first, firstNorm, repair), OPTS)
  return { firstNorm, norm, discards: reviewRepairDiscards(first, firstNorm, repair) }
}

describe('FIX-LIVE-1b: a repair cannot override a valid row the engine asked about, or a top-level verdict', () => {
  // F1: OC-2 has a valid PASS row and a malformed duplicate; the engine asks for OC-2 again.
  const ambiguous = () => ({ ...firstPacket(), outcome_matrix: [OC1, OC2, OC3, OC5], invariant_matrix: [INV1, { id: 'OC-2', status: 'N/A', evidence: '' }] })

  it('F1: a repair FAIL for an id that was valid and malformed never yields an effective PASS', () => {
    const { firstNorm, norm, discards } = mergeOf(ambiguous(), { outcome_matrix: [{ id: 'OC-2', status: 'FAIL', evidence: 'settleEscrow does not throw for REFUNDED' }] })
    expect(firstNorm.malformed).toEqual(['OC-2'])
    expect(firstNorm.missing).toEqual([])
    expect(discards.restated).toEqual([])
    expect(norm.rows.find(entry => entry.id === 'OC-2')?.status).toBe('FAIL')
    expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('FAIL')
  })

  it('F1: a repair that confirms the PASS for that id passes', () => {
    const { norm } = mergeOf(ambiguous(), { outcome_matrix: [{ ...OC2, evidence: 'confirmed: ESCROW_ALREADY_TERMINAL is thrown' }] })
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('PASS')
  })

  it('a malformed-only first row is replaced by the repair row', () => {
    const first = { ...firstPacket(), outcome_matrix: [OC1, { id: 'OC-2', status: 'maybe', evidence: 'x' }, OC3, OC5] }
    const { firstNorm, norm } = mergeOf(first, { outcome_matrix: [{ ...OC2, status: 'UNPROVEN' }] })
    expect(firstNorm.malformed).toEqual(['OC-2'])
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    expect(norm.rows.find(entry => entry.id === 'OC-2')?.status).toBe('UNPROVEN')
    expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('FAIL')
  })

  it('a first-packet conflict forced to FAIL cannot be restated to PASS by a repair, and stays noted', () => {
    const first = { ...firstPacket(), outcome_matrix: [OC1, { ...OC1, status: 'UNPROVEN' }, OC2, OC3] }
    const { firstNorm, norm } = mergeOf(first, { outcome_matrix: [OC5, OC1] })
    expect(firstNorm.conflicts).toEqual(['OC-1'])
    expect(norm.rows.find(entry => entry.id === 'OC-1')?.status).toBe('FAIL')
    expect(norm.conflicts).toEqual(['OC-1'])
    expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('FAIL')
  })

  it('F2: a repair with verdict PASS and fixes [] over a first FAIL: the review still fails, the fixes are kept', () => {
    const first = { ...firstPacket(), verdict: 'FAIL', standards_verdict: 'FAIL', standards_findings: ['the redaction test mocks the module under test'], fixes: [FIX] }
    const repair = { outcome_matrix: [OC5], verdict: 'PASS', spec_verdict: 'PASS', standards_verdict: 'PASS', standards_findings: [], fixes: [], summary: 'all good' }
    const { firstNorm, norm, discards } = mergeOf(first, repair)
    expect(firstNorm.missing).toEqual(['OC-5'])
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    const packet = norm.packet as ReviewPacket
    expect(packet.verdict).toBe('FAIL')
    expect(packet.standards_verdict).toBe('FAIL')
    expect(packet.fixes).toEqual([FIX])
    expect(packet.summary).toBe(firstPacket().summary)
    expect(computeEffectiveReviewVerdict(packet, REQUIRED)).toBe('FAIL')
    expect(discards.fields).toEqual(['verdict', 'standards_verdict', 'standards_findings', 'fixes', 'summary'])
  })

  it('F2: a first packet missing standards_verdict takes it from the repair', () => {
    const { standards_verdict: _verdict, standards_findings: _findings, ...first } = firstPacket()
    const { norm, discards } = mergeOf(first, { outcome_matrix: [OC5], standards_verdict: 'PASS', standards_findings: [] })
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    expect((norm.packet as ReviewPacket).standards_verdict).toBe('PASS')
    expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('PASS')
    expect(discards.fields).toEqual([])
  })

  it('F2: a top-level field the first validation named broken takes the repair value', () => {
    const first = { ...firstPacket(), outcome_matrix: [OC1, OC2, OC3, OC5], verdict: 'MAYBE' }
    const { firstNorm, norm } = mergeOf(first, { verdict: 'FAIL', fixes: [{ ...FIX, outcome_id: 'OC-3' }] })
    expect(firstNorm.errors.some(error => error.startsWith('$.verdict'))).toBe(true)
    // `fixes` was valid ([]) and not named broken, so the repair's fix is ignored and FAIL needs one.
    expect(norm.ok).toBe(false)
    expect(norm.errors).toContain('$.fixes: verdict "FAIL" requires at least one fix')
    const { norm: second } = mergeOf(first, { verdict: 'PASS' })
    expect(second.ok, second.errors.join('; ')).toBe(true)
    expect((second.packet as ReviewPacket).verdict).toBe('PASS')
  })

  it('F4: the discards name the kept status and what the repair said', () => {
    const repair = { outcome_matrix: [OC5, { ...OC3, status: 'UNPROVEN' }, { ...OC1, status: 'FAIL' }, { ...OC3, status: 'FAIL' }, { id: 'OC-2', status: '?', evidence: '' }] }
    const { discards } = mergeOf(firstPacket(), repair)
    expect(discards.restated).toEqual([
      { id: 'OC-3', kept: 'PASS', discarded: 'UNPROVEN/FAIL' },
      { id: 'OC-1', kept: 'PASS', discarded: 'FAIL' },
      { id: 'OC-2', kept: 'PASS', discarded: 'malformed' },
    ])
  })
})

describe('FIX-LIVE-1b: the repair prompt never drops an id silently', () => {
  const base: BuiltPrompt = { systemPrompt: 'SYS', userMessage: 'USER' } as BuiltPrompt
  const blockOf = (out: BuiltPrompt) => out.userMessage.slice(out.userMessage.indexOf('<SCHEMA_REPAIR>'))
  const listed = (block: string) => [...block.matchAll(/^(?:missing|malformed)(?: \(cont\.\))?: (.*)$/gm)].flatMap(match => (match[1] ?? '').split(', ')).filter(id => id !== 'none')

  it('60 missing ids are all listed, wrapped across lines within the byte cap', () => {
    const ids = Array.from({ length: 60 }, (_, index) => `OC-${index + 1}`)
    const block = blockOf(buildReviewRepairPrompt(base, { missing: ids, malformed: [], errors: ['$.summary: expected non-empty string'] }))
    expect(listed(block)).toEqual(ids)
    expect(block).not.toMatch(/more: send a row/)
    expect(block).toContain('field: $.summary')
    expect(block.split('\n').every(line => line.length <= 240 || !/^(missing|malformed)/.test(line))).toBe(true)
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(REVIEW_REPAIR_MAX_BYTES)
  })

  it('ids past the cap are counted on an explicit last line, and the merge accepts their rows', () => {
    const ids = Array.from({ length: 300 }, (_, index) => `INV-${index + 1}`)
    const block = blockOf(buildReviewRepairPrompt(base, { missing: ids, malformed: ['OC-2'], errors: [] }))
    const shown = listed(block)
    const more = Number(/and (\d+) more not listed: send a row for every required id \(rows for ids that already stand are ignored\)/.exec(block)?.[1])
    expect(shown.length + more).toBe(301)
    expect(shown).toEqual(ids.slice(0, shown.length))
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(REVIEW_REPAIR_MAX_BYTES)
    const opts = { requiredIds: ids, knownIds: ids }
    const first = { ...firstPacket(), outcome_matrix: [], invariant_matrix: [] }
    const firstNorm = normalizeReviewPacket(first, opts)
    const repair = { invariant_matrix: ids.map(id => ({ id, status: 'PASS', evidence: `${id} holds` })) }
    const norm = normalizeReviewPacket(mergeReviewRepair(first, firstNorm, repair), opts)
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    expect(norm.rows).toHaveLength(300)
  })

  it('the wording does not presume the agent remembers its first packet', () => {
    const block = blockOf(buildReviewRepairPrompt(base, { missing: ['OC-5'], malformed: [], errors: [] }))
    expect(block).not.toMatch(/your other verdicts stand/i)
    expect(block).toContain('Rows for ids not listed are ignored, unless a last line says more ids did not fit.')
    expect(block).not.toMatch(/more not listed/)
  })

  it('FIX-LIVE-1c: the head and the "and N more" tail agree', () => {
    const ids = Array.from({ length: 300 }, (_, index) => `INV-${index + 1}`)
    const block = blockOf(buildReviewRepairPrompt(base, { missing: ids, malformed: [], errors: [] }))
    expect(block).toContain('unless a last line says more ids did not fit')
    expect(block).not.toMatch(/your packet lacks/)
  })
})

// FIX-LIVE-1c (judge findings on 315b284): m1, a top-level verdict is read as rows are (trimmed,
// upper-cased, FAILED/PASSED aliased), so a first "fail" is a valid FAIL a repair cannot replace;
// an unrecognised first verdict naming a failure word (FAIL, REJECT, BLOCK) is read as FAIL (fail
// closed); any other unrecognised verdict stays broken and the repair may supply it. m3, a repair
// key outside the review packet's nine fields is dropped and noted, never merged; prototype names
// (constructor, __proto__) are neither merged nor noted.
describe('FIX-LIVE-1c m1: a negative first verdict stands against a repair PASS', () => {
  const failing = (verdict: unknown) => ({ ...firstPacket(), verdict, fixes: [{ ...FIX, outcome_id: 'OC-3' }] })

  for (const verdict of ['fail', 'FAILED', ' FAIL', 'Failed\n']) {
    it(`first verdict ${JSON.stringify(verdict)} plus a repair PASS: the review fails, the fix is kept`, () => {
      const { firstNorm, norm } = mergeOf(failing(verdict), { outcome_matrix: [OC5], verdict: 'PASS', fixes: [] })
      expect(firstNorm.errors).toEqual([])
      expect(norm.ok, norm.errors.join('; ')).toBe(true)
      const packet = norm.packet as ReviewPacket
      expect(packet.verdict).toBe('FAIL')
      expect(packet.fixes).toEqual([{ ...FIX, outcome_id: 'OC-3' }])
      expect(computeEffectiveReviewVerdict(packet, REQUIRED)).toBe('FAIL')
    })
  }

  it('spec_verdict and standards_verdict are read the same way', () => {
    const first = { ...firstPacket(), spec_verdict: ' failed', standards_verdict: 'fail', standards_findings: ['the redaction test mocks the module under test'], fixes: [FIX] }
    const { norm } = mergeOf(first, { outcome_matrix: [OC5], spec_verdict: 'PASS', standards_verdict: 'PASS', standards_findings: [], fixes: [] })
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    const packet = norm.packet as ReviewPacket
    expect(packet.spec_verdict).toBe('FAIL')
    expect(packet.standards_verdict).toBe('FAIL')
    expect(packet.fixes).toEqual([FIX])
    expect(computeEffectiveReviewVerdict(packet, REQUIRED)).toBe('FAIL')
  })

  it('a lower-case "passed" first verdict is a valid PASS, and a first packet that is otherwise whole needs no repair', () => {
    const norm = normalizeReviewPacket({ ...firstPacket(), outcome_matrix: [OC1, OC2, OC3, OC5], verdict: 'passed', spec_verdict: ' pass ' }, OPTS)
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    expect((norm.packet as ReviewPacket).verdict).toBe('PASS')
    expect((norm.packet as ReviewPacket).spec_verdict).toBe('PASS')
  })

  it('rule (FIX-LIVE-1d): a first verdict whose leading word is a failure word is read as FAIL; any other stays broken and the repair supplies it', () => {
    for (const verdict of ['REJECTED', 'blocked', 'reject: scope', 'Fail - see fixes']) {
      const { firstNorm, norm } = mergeOf(failing(verdict), { outcome_matrix: [OC5], verdict: 'PASS', fixes: [] })
      expect(firstNorm.errors, verdict).toEqual([])
      expect((norm.packet as ReviewPacket).verdict, verdict).toBe('FAIL')
      expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED), verdict).toBe('FAIL')
    }
    for (const verdict of ['LGTM', 'maybe', 42, 'NEEDS_FIX_FAILURES', 'BLOCKER']) {
      const first = { ...firstPacket(), outcome_matrix: [OC1, OC2, OC3, OC5], verdict }
      const { firstNorm, norm } = mergeOf(first, { verdict: 'pass' })
      expect(firstNorm.errors.some(error => error.startsWith('$.verdict')), String(verdict)).toBe(true)
      expect(norm.ok, norm.errors.join('; ')).toBe(true)
      expect((norm.packet as ReviewPacket).verdict).toBe('PASS')
    }
  })

  it('a repair that restates the same verdict in another case is not noted as a discard', () => {
    const { discards } = mergeOf(failing('fail'), { outcome_matrix: [OC5], verdict: 'FAIL' })
    expect(discards.fields).toEqual([])
  })
})

describe('FIX-LIVE-1c m3: unknown repair keys are dropped and noted, never merged', () => {
  const firstNoOc5 = () => firstPacket()

  it('a repair with an unknown key plus the needed row is accepted, with the key noted', () => {
    const { norm, discards } = mergeOf(firstNoOc5(), { outcome_matrix: [OC5], note: 'only listed ids' })
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    expect(discards.unknown).toEqual(['note'])
    expect(discards.fields).toEqual([])
    expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('PASS')
  })

  it('constructor / __proto__ keys in a repair: no pollution, no note', () => {
    const repair = JSON.parse(`{"outcome_matrix":[${JSON.stringify(OC5)}],"constructor":{"prototype":{"polluted":true}},"__proto__":{"polluted":true},"toString":"x"}`) as Record<string, unknown>
    const first = firstNoOc5()
    const firstNorm = normalizeReviewPacket(first, OPTS)
    const merged = mergeReviewRepair(first, firstNorm, repair)
    expect(Object.hasOwn(merged, '__proto__')).toBe(false)
    expect(Object.hasOwn(merged, 'constructor')).toBe(false)
    expect(Object.hasOwn(merged, 'toString')).toBe(false)
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    const norm = normalizeReviewPacket(merged, OPTS)
    expect(norm.ok, norm.errors.join('; ')).toBe(true)
    const discards = reviewRepairDiscards(first, firstNorm, repair)
    expect(discards.fields).toEqual([])
    expect(discards.unknown).toEqual([])
  })

  describe('engine', () => {
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/t1.ts' }])
    const cands = [cand('T1', { produces_proofs: ['PR-1'] })]

    it('the repair\'s unknown key is dropped and named in the repaired note; the wave passes', { timeout: SLOW }, async () => {
      const repo = repoWith()
      const transport = new ScriptedTransport({
        orchestrator: req => planVia(req, cands),
        reviewer: (req, nth) => {
          if (nth !== 1) {
            return { packet: JSON.parse('{"invariant_matrix":[{"id":"INV-1","status":"PASS","evidence":"json export untouched"}],"note":"only listed ids","constructor":"x"}') as Record<string, unknown> }
          }
          return { packet: { ...reviewPacket(req, 'PASS'), invariant_matrix: [] } }
        },
      })
      const run = await runMission(repo, missionOf(anchor), transport)
      expect(run.result.status, run.result.reason).toBe('DONE')
      const repairedNote = run.board.decisions.find(item => item.decision.startsWith('REVIEW_SCHEMA_REPAIR reviewer-w1: repaired'))?.decision ?? ''
      expect(repairedNote).toContain('repair unknown fields dropped: note')
      expect(repairedNote).not.toContain('constructor')
      expect(repairedNote).not.toContain('repair fields ignored')
    })
  })
})

// FIX-LIVE-1d (judge JUDGE-2b1c finding 1, liveness): 1c's substring rule read "PASS (no blockers)",
// "NOT FAILED" and "UNBLOCKED" as FAIL; with fixes [] that FAIL stood, the repair's PASS was
// discarded and the review blocked with no fix to act on. Coercion is now by leading word only:
// exactly PASS/PASSED is PASS; a first word FAIL, FAILED, REJECT, REJECTED or BLOCKED is FAIL;
// anything else (non-ASCII included, so "paß" never folds to PASS) stays broken and repairable.
describe('FIX-LIVE-1d: verdict coercion by leading word only', () => {
  const allRows = () => ({ ...firstPacket(), outcome_matrix: [OC1, OC2, OC3, OC5] })

  for (const verdict of ['PASS (no blockers)', 'NOT FAILED', 'UNBLOCKED', 'non-blocking FAIL']) {
    it(`first verdict ${JSON.stringify(verdict)} stays broken; a repair PASS is accepted and the result follows the rows`, () => {
      const { firstNorm, norm } = mergeOf({ ...allRows(), verdict }, { verdict: 'PASS' })
      expect(firstNorm.errors.some(error => error.startsWith('$.verdict')), firstNorm.errors.join('; ')).toBe(true)
      expect(norm.ok, norm.errors.join('; ')).toBe(true)
      expect((norm.packet as ReviewPacket).verdict).toBe('PASS')
      expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('PASS')
      const failingRow = mergeOf({ ...allRows(), outcome_matrix: [OC1, OC2, { ...OC3, status: 'FAIL' }, OC5], verdict }, { verdict: 'PASS' })
      expect(computeEffectiveReviewVerdict(failingRow.norm.packet as ReviewPacket, REQUIRED)).toBe('FAIL')
    })
  }

  for (const verdict of ['FAIL: missing test', 'FAILED (2)']) {
    it(`first verdict ${JSON.stringify(verdict)} is FAIL; a repair PASS is discarded and the fixes are kept`, () => {
      const { firstNorm, norm, discards } = mergeOf({ ...firstPacket(), verdict, fixes: [{ ...FIX, outcome_id: 'OC-3' }] }, { outcome_matrix: [OC5], verdict: 'PASS', fixes: [] })
      expect(firstNorm.errors).toEqual([])
      expect(norm.ok, norm.errors.join('; ')).toBe(true)
      expect((norm.packet as ReviewPacket).verdict).toBe('FAIL')
      expect((norm.packet as ReviewPacket).fixes).toEqual([{ ...FIX, outcome_id: 'OC-3' }])
      expect(discards.fields).toEqual(['verdict', 'fixes'])
      expect(computeEffectiveReviewVerdict(norm.packet as ReviewPacket, REQUIRED)).toBe('FAIL')
    })
  }

  it('non-ASCII never folds: "paß", "paſs" and fullwidth stay broken', () => {
    for (const verdict of ['paß', 'paſs', 'PＡSS', 'faıl']) expect(readReviewVerdict(verdict), verdict).toBe(verdict)
    const { firstNorm } = mergeOf({ ...allRows(), verdict: 'paß' }, {})
    expect(firstNorm.errors.some(error => error.startsWith('$.verdict'))).toBe(true)
    expect(readReviewVerdict(' pass\n')).toBe('PASS')
    expect(readReviewVerdict('Failed\n')).toBe('FAIL')
  })

  it('the note names a coercion and a supply in one bounded clause each', () => {
    const coerced = { ...firstPacket(), verdict: 'FAIL: missing test', spec_verdict: 'FAILED', standards_verdict: 'pass' }
    expect(reviewVerdictNotes(coerced)).toEqual(['verdict "FAIL: missing test" read as FAIL', 'spec_verdict "FAILED" read as FAIL'])
    const broken = { ...allRows(), verdict: 'PASS (no blockers)' }
    const { norm } = mergeOf(broken, { verdict: 'PASS' })
    expect(reviewVerdictNotes(broken, norm.packet)).toEqual(['verdict "PASS (no blockers)" unrecognised; repair supplied PASS'])
    const long = reviewVerdictNotes({ verdict: `FAIL ${'x'.repeat(500)}` })
    expect(long).toHaveLength(1)
    expect(long[0]?.length ?? 0).toBeLessThanOrEqual(80)
  })

  describe('engine', () => {
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/t1.ts' }])
    const cands = [cand('T1', { produces_proofs: ['PR-1'] })]

    it('a first packet "PASS (no blockers)" with all rows PASS but a missing id: the repair supplies both, the wave passes', { timeout: SLOW }, async () => {
      const repo = repoWith()
      const transport = new ScriptedTransport({
        orchestrator: req => planVia(req, cands),
        reviewer: (req, nth) => {
          if (nth !== 1) return { packet: { verdict: 'PASS', invariant_matrix: [{ id: 'INV-1', status: 'PASS', evidence: 'json export untouched' }] } }
          return { packet: { ...reviewPacket(req, 'PASS'), verdict: 'PASS (no blockers)', invariant_matrix: [] } }
        },
      })
      const run = await runMission(repo, missionOf(anchor), transport)
      expect(run.result.status, run.result.reason).toBe('DONE')
      const repairedNote = run.board.decisions.find(item => item.decision.startsWith('REVIEW_SCHEMA_REPAIR reviewer-w1: repaired'))?.decision ?? ''
      expect(repairedNote).toContain('verdict "PASS (no blockers)" unrecognised; repair supplied PASS')
    })
  })
})
