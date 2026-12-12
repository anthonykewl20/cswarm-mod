// FIX-LIVE-8 (v0.1.16, live seam Run 2): T2's gate repair strengthened verify/models/quota.model.mjs
// (non-integer initial states, so `||->&&` on quota.ts:5 dies) and the supervisor re-synced its
// ledger row. reviewer-w2 saw both as hand edits outside T2's edit targets, failed OC-5 and ordered
// the model "restored" to its weaker wave-1 text; the fix worker obeyed, 2/4 model mutants survived
// and the mission FAILED with PROPERTY_VIOLATED. The reviewer now gets the supervisor's own
// `verify run` of the merged tree and the ledger rows it left, and its scope rule says model and
// ledger files are proof artifacts it must never ask to revert or weaken.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { REVIEWER_SYSTEM_PROMPT, buildOpusReviewerPrompt } from '../supervisor/prompts'
import { SLOW } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import { repairGood, replay } from './seam-live-replay'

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
})
