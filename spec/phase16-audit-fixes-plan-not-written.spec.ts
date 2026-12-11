// v0.1.16 audit block P2-15 (also P0-1e): PLAN_NOT_WRITTEN names the last plan_waves / measure_task refusal.
import { afterAll, describe, expect, it } from 'vitest'

import type { SpecCard } from '../shared/schemas'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, ofType, planVia, repoWith, runMission } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

forbidNetwork()
afterAll(cleanupTemp)

const CARD: SpecCard = {
  why: 'Escrow responses carry the fee header.',
  playbook: 'refactor',
  door_type: 'two_way',
  verbatim_literals: ['X-Fee-Cents'],
  boundary_matrix: [{ case: 'zero rate', input: 'rateBps=0', expected: '0' }],
  error_partition: ['otherwise: 500'],
}
const mission = () => missionOf(anchorOf(['OC-1'], []), { goal: "Report the fee in the 'X-Escrow-Fee-Cents' header" })
const carded = () => ({ ...cand('T1', { produces_proofs: ['PR-1'] }), spec_card: CARD }) as never

/** An orchestrator whose plan plan-check refuses every turn; it never writes a plan and ends. */
const refusedEveryTurn = async (req: AgentTransportRequest): Promise<Partial_> => {
  for (let turn = 0; turn < 3; turn++) await planVia(req, [carded()]).catch(() => undefined)
  return { packet: { status: 'PLANNING', note: 'ran out of turns' } }
}

describe('P2-15: transparent PLAN_NOT_WRITTEN', () => {
  it('P2-15: a plan-check refusal every turn is named in the reason, the BLOCKED event and the ledger is FAILED', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: refusedEveryTurn }))
    expect(run.result.status).toBe('BLOCKED')
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN: /)
    expect(run.result.reason).toContain('last refusal PLAN_CHECK_DROPPED_LITERAL:')
    expect(run.result.reason).toContain('"X-Escrow-Fee-Cents"')
    expect(run.result.reason).not.toContain('[object Object]')
    expect(ofType(run.events, 'BLOCKED').at(-1)?.reason).toContain('PLAN_CHECK_DROPPED_LITERAL')
    const entry = run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')
    expect(entry?.lifecycle_status).toBe('FAILED')
  })

  it('P2-15: a measure_task refusal is the last refusal when plan_waves was never reached', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ task_id: 'T1' }).catch(() => undefined)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.status).toBe('BLOCKED')
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN: .*last refusal [A-Z_]+: /)
    expect(run.result.reason).not.toContain('[object Object]')
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('FAILED')
  })

  it('P2-15: with no refusal the generic text is unchanged (ledger still FAILED, never DONE)', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'PLANNING' } }) }))
    expect(run.result.reason).toBe('PLAN_NOT_WRITTEN: the orchestrator ended without writing a plan')
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('FAILED')
  })
})
