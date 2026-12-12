// FIX-LIVE-8 (v0.1.16, live seam Run 2): T2's gate repair strengthened verify/models/quota.model.mjs
// (non-integer initial states, so `||->&&` on quota.ts:5 dies) and the supervisor re-synced its
// ledger row. reviewer-w2 saw both as hand edits outside T2's edit targets, failed OC-5 and ordered
// the model "restored" to its weaker wave-1 text; the fix worker obeyed, 2/4 model mutants survived
// and the mission FAILED with PROPERTY_VIOLATED. The reviewer now gets the supervisor's own
// `verify run` of the merged tree and the ledger rows it left, and its scope rule says model and
// ledger files are proof artifacts it must never ask to revert or weaken.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { REVIEWER_SYSTEM_PROMPT, buildOpusReviewerPrompt } from '../supervisor/prompts'
import type { TaskPacket } from '../shared/schemas'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, reviewPacket } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import { packetDone, repairGood, replay } from './seam-live-replay'

/** reviewer-w2 of the live run, cycle 1: its two OC-5 fixes, the model (T1's target) and the ledger (T2's). */
const liveReviewer = (req: AgentTransportRequest): Partial_ => {
  if (req.wave !== 2 || req.agentRunId.endsWith('-c2')) return { packet: reviewPacket(req, 'PASS') }
  return {
    packet: reviewPacket(req, 'FAIL', [
      { outcome_id: 'OC-5', file: 'verify/models/quota.model.mjs', issue: 'Scope violation: wave 2 (task T2) edited verify/models/quota.model.mjs', required_fix: 'Restore verify/models/quota.model.mjs to its wave-1 content' },
      { outcome_id: 'OC-5', file: 'verify/ledger.tsv', issue: 'The quota-block row was hand-written', required_fix: 'Regenerate the quota-block row with the verify tooling' },
    ]),
  }
}
const disputes = (req: AgentTransportRequest): Partial_ => {
  const done = packetDone(req, []) as { packet: Record<string, unknown> }
  return { packet: { ...done.packet, dispositions: [{ finding_id: 'OC-5', action: 'DISPUTED', ref: 'verify/models/quota.model.mjs:1', summary: 'engine-granted scope: reverting re-fails model:quota-block' }] } }
}

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

describe('FIX-LIVE-8: the reviewer judges model and ledger edits on the supervisor\'s verify evidence', () => {
  it('(a) the scope rule names model and ledger files as proof artifacts, never to be reverted or weakened', () => {
    expect(REVIEWER_SYSTEM_PROMPT).toContain('verify/ledger.tsv and verify/models/*.model.mjs are proof artifacts any worker may edit, never a scope violation; never ask to revert or weaken a model or hand-edit a ledger row')
  })

  it('(b) the prompt carries SUPERVISOR_VERIFY only when evidence is given', () => {
    const base = {
      mission: { mission_id: 'm', goal: 'g', scope: ['src'], constraints: [] },
      anchor: { outcomes: [], invariants: [], proofs: [] },
      wave: { wave_number: 1, review_cycle: 1, tasks: [], required_ids: [] },
      proofs: [],
      staging_branch: 'swarm/m',
      base_commit: 'a'.repeat(40),
      wave_base_head: 'a'.repeat(40),
      current_wave_diff: '',
      cumulative_diff: '',
    } as unknown as Parameters<typeof buildOpusReviewerPrompt>[0]
    expect(buildOpusReviewerPrompt(base).userMessage).not.toContain('SUPERVISOR_VERIFY')
    expect(buildOpusReviewerPrompt({ ...base, verify_evidence: 'verify run on the merged tree: PASS' }).userMessage).toContain('SUPERVISOR_VERIFY: verify run on the merged tree: PASS')
  })

  it('(c) the live seam replay: reviewer-w2 sees the merged-tree verify run and the re-synced quota-block row', { timeout: SLOW * 6 }, async () => {
    const { run, transport } = await replay({ repair: repairGood })
    expect(run.result.status, run.result.reason).toBe('DONE')
    const review = transport.calls.filter(call => call.role === 'opus_reviewer' && call.wave === 2).pop()
    const text = review?.prompt.userMessage ?? ''
    expect(text).toMatch(/SUPERVISOR_VERIFY: verify run on the merged tree: PASS \(/)
    expect(text).toMatch(/quota-block block exhaustive pass mutants \d+\/\d+\/\d+ over src\/dispatcher\.ts,src\/quota\.ts at [0-9a-f]{12}/)
    expect(text).toContain('a stronger model is not a scope violation')
  })

  it('(d) the live review\'s model and ledger fixes run as ONE fix task: the model joined T2 through its granted scope', { timeout: SLOW * 6 }, async () => {
    const { run, transport } = await replay({ repair: repairGood, reviewer: liveReviewer, fix: disputes })
    const fixes = transport.calls.filter(call => call.agentRunId.includes('fix-w2-c1-'))
    expect(fixes.map(call => (call.task as TaskPacket).edit_targets)).toEqual([['verify/ledger.tsv', 'verify/models/quota.model.mjs', 'src/quota.ts']])
    expect(run.result.status, run.result.reason).toBe('DONE')
  })
})
