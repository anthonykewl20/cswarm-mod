// FIX-LIVE-1 (live torture Run 4, BLOCKED REVIEW_FAILED): reviewer-w2's first packet left out
// OC-5, the one-turn schema repair restated OC-3 (UNPROVEN where the first packet said PASS), and
// the merge appended that row after the kept one, so the duplicate rule forced OC-3 to FAIL with no
// fix to hand out. A schema repair now only fills gaps: a repair row for an id the first packet
// already gave validly is dropped (the first verdict stands) and reported as restated.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { computeEffectiveReviewVerdict, mergeReviewRepair, normalizeReviewPacket, restatedRepairIds } from '../shared/schemas'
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
    expect(block).toMatch(/rows for any other id are ignored/i)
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
    expect(repairedNote).toContain('repair restated OC-1 (ignored; first verdict stands)')
    expect(repairedNote).not.toContain('conflicting')
  })
})
