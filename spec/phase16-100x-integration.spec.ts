// v0.1.16 100x verification: the seams between the engine, the planner and the display.
// Each test fails when its wiring is reverted (see the CHANGELOG revert-to-red table).
import { describe, expect, it } from 'vitest'

import type { AgentTransportRequest } from '../supervisor/transport'
import { isCodeGateFailure, needsFollowUpMission } from '../shared/ui-state'
import { fileIndexRel } from '../supervisor/preflight'
import { ScriptedTransport, SLOW, anchorOf, cand, doneWorker, missionOf, planVia, repoWith, runMission } from './engine-fixtures'

const MARKER = 'FILE-INDEX-MARKER-7f3a: src/t1.ts · 1 lines · NO RULE'

function capture(): { transport: ScriptedTransport; orchestrator: string[]; worker: string[] } {
  const orchestrator: string[] = []
  const worker: string[] = []
  const text = (request: AgentTransportRequest): string => `${request.prompt.systemPrompt ?? ''}\n${request.prompt.userMessage}`
  const transport = new ScriptedTransport({
    orchestrator: async request => {
      orchestrator.push(text(request))
      return planVia(request, [cand('T1', { produces_proofs: ['PR-1'] })])
    },
    worker: request => {
      worker.push(text(request))
      return doneWorker(request)
    },
  })
  return { transport, orchestrator, worker }
}

describe('engine seams', () => {
  it('orch-w1 sees the $0 file index propose_mission wrote', async () => {
    const repo = repoWith()
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])
    const mission = missionOf(anchor)
    repo.write(fileIndexRel(mission.mission_id), `# File index: ${mission.mission_id}\n${MARKER}\n`)
    const { transport, orchestrator } = capture()
    await runMission(repo, mission, transport)
    expect(orchestrator.length).toBeGreaterThan(0)
    expect(orchestrator[0]).toContain('<FILE_INDEX>')
    expect(orchestrator[0]).toContain(MARKER)
  }, SLOW)

  it("the worker's verify-models block follows the mission's real verification_mode, not the brief's wording", async () => {
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])
    // The brief says "no verification" but the mode stays standard: the gates run, so the block is sent.
    const wording = ['No new dependencies', 'no verification shortcuts']
    const on = capture()
    await runMission(repoWith(), missionOf(anchor, { constraints: wording }), on.transport)
    expect(on.worker.length).toBeGreaterThan(0)
    expect(on.worker.join('\n')).toContain('<verify-models>')

    const off = capture()
    await runMission(repoWith(), missionOf(anchor, { constraints: wording, verification_mode: 'disabled' }), off.transport)
    expect(off.worker.length).toBeGreaterThan(0)
    expect(off.worker.join('\n')).not.toContain('<verify-models>')
  }, SLOW)
})

describe('wake-up routing', () => {
  it('model and ledger gate stops read as code-gate failures with a follow-up mission', () => {
    for (const code of ['PROPERTY_VIOLATED', 'VERIFY_LEDGER_STALE', 'VERIFY_LEDGER_BROKEN', 'VERIFY_LEDGER_RED_UNPROVEN', 'MODEL_SIX_QUESTIONS_INCOMPLETE']) {
      expect(isCodeGateFailure(code), code).toBe(true)
      expect(needsFollowUpMission(code), code).toBe(true)
    }
    expect(isCodeGateFailure('VERIFY_LEDGER')).toBe(false)
  })
})
