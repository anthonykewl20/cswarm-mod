// v0.1.16 audit block P2-15 (also P0-1e): PLAN_NOT_WRITTEN names the last plan_waves / measure_task refusal.
import { afterAll, describe, expect, it } from 'vitest'

import { CswarmError } from '../supervisor/support'
import type { SpecCard, SwarmEvent } from '../shared/schemas'
import { formatWakePrompt, initialUiState, paneNoticeLines, reduceUiState } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { describeRefusal } from '../supervisor/swarm-engine'
import type { AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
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
    expect(run.result.reason).toContain('last refusal (turn 1 of 6, orch-w1): PLAN_CHECK_DROPPED_LITERAL')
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
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN: .*last refusal \(turn 1 of 6, orch-w1\): [A-Z_]+: /)
    expect(run.result.reason).not.toContain('[object Object]')
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('FAILED')
  })

  it('P2-15: with no refusal the text names the run and turns (ledger still FAILED, never DONE)', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'PLANNING' } }) }))
    // F8: the no-refusal text now names the run and its turns (it was a bare sentence with neither).
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN: orch-w1 used 1\/\d+ turns; the orchestrator ended without writing a plan$/)
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('FAILED')
  })
})

// ---------------------------------------------------------------------------------------------
// Round 2 (judge F1-F8)

/** A transport whose orchestrator results are patched (a transport error, a turn-limit error). */
class PatchedTransport extends ScriptedTransport {
  constructor(handlers: ConstructorParameters<typeof ScriptedTransport>[0], private readonly patch: (result: AgentTransportResult, nth: number) => AgentTransportResult) {
    super(handlers)
  }
  override async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    const result = await super.runAgent(request)
    return request.role === 'opus_orchestrator' ? this.patch(result, this.calls.filter(call => call.role === 'opus_orchestrator').length) : result
  }
}

const refuseOnce = async (req: AgentTransportRequest): Promise<void> => {
  await planVia(req, [carded()]).catch(() => undefined)
}
const stateAfter = (events: readonly SwarmEvent[]): SwarmUiState => {
  let state: SwarmUiState = { ...initialUiState(false), phase: 'STARTING' }
  for (const event of events) state = reduceUiState(state, { type: 'SWARM_EVENT', event })
  return state
}
const BIG = `${'export const filler = 1\n'.repeat(20_000)}`
const bigCand = (id: string) => cand(id, { read_only_refs: ['src/big.ts'], edit_targets: [`src/${id.toLowerCase()}.ts`] })

describe('P2-15 round 2: the reason names what really ended the run', () => {
  it('P2-15-F1a: a transport error after a refusal is the cause; the refusal is context', { timeout: SLOW }, async () => {
    const transport = new PatchedTransport({ orchestrator: async req => { await refuseOnce(req); return { outcome: 'FAILED', packet: undefined } } }, result => ({ ...result, outcome: 'FAILED', error: 'socket hang up (ECONNRESET) talking to the API' }))
    const run = await runMission(repoWith(), mission(), transport)
    expect(run.result.reason).toContain('socket hang up (ECONNRESET)')
    expect(run.result.reason).toContain('last refusal (turn 1 of 6, orch-w1): PLAN_CHECK_DROPPED_LITERAL')
    expect(run.result.reason!.indexOf('socket hang up')).toBeLessThan(run.result.reason!.indexOf('last refusal'))
  })

  it('P2-15-F1b: the orchestrator\'s own BLOCKED reason is the cause; the refusal is context', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return { packet: { status: 'BLOCKED', reason: 'the repo has no test runner; nothing can be verified' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toContain('the repo has no test runner')
    expect(run.result.reason).toContain('last refusal (turn 1 of 6, orch-w1): PLAN_CHECK_DROPPED_LITERAL')
    expect(run.result.reason!.indexOf('no test runner')).toBeLessThan(run.result.reason!.indexOf('last refusal'))
  })

  it('P2-15-F1c: pure turn exhaustion (FAILED, "Reached maximum number of turns") headlines the refusal', { timeout: SLOW }, async () => {
    const transport = new PatchedTransport({ orchestrator: async req => { await refuseOnce(req); return {} } }, result => ({ ...result, outcome: 'FAILED', error: 'Reached maximum number of turns (6)' }))
    const run = await runMission(repoWith(), mission(), transport)
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN: orch-w1 used 1\/6 turns; last refusal \(turn 1 of 6, orch-w1\): PLAN_CHECK_DROPPED_LITERAL/)
    expect(run.result.reason).not.toContain('Reached maximum')
  })
})

describe('P2-15 round 2: MUST_SPLIT is not a stale, opaque refusal', () => {
  it('P2-15-F2a: the refusal is the literal LAST one in time: T1 refused, a later T10 ADMIT does not erase it', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...bigCand('T1') })
      await req.orchestrator?.measureTask({ ...cand('T10') })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith({ 'src/big.ts': BIG }), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toMatch(/last refusal \(turn 1 of 6, orch-w1\): MUST_SPLIT: T1 over by [\d,]+ tokens/)
  })

  it('P2-15-F2b: a MUST_SPLIT names the task, the overshoot, the sizes and the file; the later refusal wins', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...bigCand('T1') })
      await req.orchestrator?.measureTask({ ...bigCand('T2') })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith({ 'src/big.ts': BIG }), mission(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    expect(reason).toMatch(/MUST_SPLIT: T2 over by [\d,]+ tokens \([\d,]+ of [\d,]+ allowed\), largest src\/big\.ts/)
    expect(reason).not.toContain('T1')
    expect(reason).not.toContain('split the task')
  })

  it('P2-15-F7: a MUST_SPLIT batch lists up to 4 ids, then "+N more"', () => {
    const measured = { over_by: 5, measured_initial: 10, max_initial_allowed: 5 }
    const batch = new Map(['T1', 'T2', 'T3', 'T4', 'T5', 'T6'].map(id => [id, measured] as const))
    expect(describeRefusal(batch)).toBe('MUST_SPLIT: T1 over by 5 tokens (10 of 5 allowed); T2, T3, T4 (+2 more)')
    expect(describeRefusal(new Map([...batch].slice(0, 4)))).toBe('MUST_SPLIT: T1 over by 5 tokens (10 of 5 allowed); T2, T3, T4')
  })
})

describe('P2-15 round 2: multi-issue refusals keep every code', () => {
  const fiveLiterals = () => missionOf(anchorOf(['OC-1'], []), { goal: "Report the fees in the headers 'X-Fee-One', 'X-Fee-Two', 'X-Fee-Three', 'X-Fee-Four' and 'X-Fee-Five'" })

  it('P2-15-F3a: five issues render as a code list, a count and "+N more", without the orchestrator-addressed suffix', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), fiveLiterals(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    expect(reason).toMatch(/last refusal \(turn 1 of 6, orch-w1\): PLAN_CHECK_DROPPED_LITERAL \(5 issues\): /)
    expect(reason).toMatch(/\(\+4 more\)/)
    expect(reason).not.toContain('fix the spec_card')
    expect(reason).not.toContain(' | ')
    expect(reason.length).toBeLessThanOrEqual(500)
    // The pane's five 64-column lines show the code list, not a dangling separator.
    const pane = paneNoticeLines(stateAfter(run.events)).map(line => line.text).join(' ')
    expect(pane).toContain('PLAN_CHECK_DROPPED_LITERAL')
    expect(pane).toContain('(5 issues)')
  })

  it('P2-15-F3b: a later issue with a different code survives the cap', () => {
    const issue = (code: string, n: number) => ({ code, message: `${code} message number ${n} ${'x'.repeat(200)}; fix the spec_card (or contract), re-measure and plan_waves again` })
    const error = new CswarmError('PLAN_REJECTED', 'the plan is refused', [issue('PLAN_CHECK_DROPPED_LITERAL', 1), issue('PLAN_CHECK_DROPPED_LITERAL', 2), issue('PLAN_CHECK_DROPPED_LITERAL', 3), issue('MISSING_SEAM', 4)])
    const text = describeRefusal(error)
    expect(text).toMatch(/^PLAN_CHECK_DROPPED_LITERAL, MISSING_SEAM \(4 issues\): /)
    expect(text).toContain('(+3 more)')
    expect(text).not.toContain('fix the spec_card')
  })

  it('P2-15-F3c: a single issue stays "CODE: message"', () => {
    const error = new CswarmError('PLAN_REJECTED', 'refused', [{ code: 'MISSING_SEAM', message: 'T2 reads src/a.ts but no task lists it' }])
    expect(describeRefusal(error)).toBe('MISSING_SEAM: T2 reads src/a.ts but no task lists it')
  })
})

describe('P2-15 round 2: the spec pins first-vs-last, the turn numbers and the wake-up', () => {
  it('P2-15-F4a: plan_waves keeps the LAST refusal (a later UNCOVERED_PROOFS beats the plan-check one)', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      // No spec_card: plan-check is skipped and the uncovered proof PR-9 is what the plan is refused for.
      await planVia(req, [cand('T1', { produces_proofs: [] })]).catch(() => undefined)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toContain('UNCOVERED_PROOFS')
    expect(run.result.reason).not.toContain('PLAN_CHECK_DROPPED_LITERAL')
  })

  it('P2-15-F4b: measure_task keeps the LAST thrown refusal', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ task_id: 'T1' }).catch(() => undefined)
      await req.orchestrator?.measureTask({ task_id: 'T2', tier: 'sonnet', read_only_refs: ['src/nope.ts'], edit_targets: [], contract: 'c', verify_cmd: 'true' }).catch(() => undefined)
      return { packet: { status: 'PLANNING' } }
    }
    const first = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: async req => { await req.orchestrator?.measureTask({ task_id: 'T1' }).catch(() => undefined); return { packet: { status: 'PLANNING' } } } }))
    const both = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(first.result.reason).toContain('last refusal')
    expect(both.result.reason).not.toBe(first.result.reason)
  })

  it('P2-15-F4c: the turns prefix carries the real numbers', { timeout: SLOW }, async () => {
    const transport = new ScriptedTransport({ orchestrator: async req => { await refuseOnce(req); return { packet: { status: 'PLANNING' } } } })
    const run = await runMission(repoWith(), mission(), transport)
    const max = transport.calls[0]?.maxTurns
    expect(max).toBeGreaterThan(1)
    expect(run.result.reason).toContain(`orch-w1 used 1/${max} turns; `)
  })

  it('P2-15-F4d: the wake-up text carries the reason and the pane carries the code', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: refusedEveryTurn }))
    const blocked = ofType(run.events, 'BLOCKED').at(-1)!
    const state = stateAfter(run.events)
    const wake = formatWakePrompt(blocked, state, 'n0nce').replace(/\s+/g, ' ')
    expect(wake).toContain('PLAN_NOT_WRITTEN')
    expect(wake).toContain('PLAN_CHECK_DROPPED_LITERAL')
    expect(wake).not.toContain('[object Object]')
    expect(paneNoticeLines(state).map(line => line.text).join(' ')).toContain('PLAN_CHECK_DROPPED_LITERAL')
  })

  it('P2-15-F4e: an orchestrator that planned (after a refusal) stays DONE', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return planVia(req, [cand('T1', { produces_proofs: ['PR-1'] })])
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('DONE')
  })

  it('P2-15-F4f: a soft-capped unplanned orchestrator stays RETIRED', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest, nth: number): Promise<Partial_> => {
      if (nth === 1) await refuseOnce(req)
      return nth === 1 ? { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } } : { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('RETIRED')
  })
})

describe('P2-15 round 2: details, attribution and visibility', () => {
  it('P2-15-F5: string details the validator named reach the reason', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ task_id: 'T1' }).catch(() => undefined)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toMatch(/last refusal \(turn 1 of 6, orch-w1\): INVALID_MANIFEST: the candidate manifest is invalid: \$\./)
    expect(describeRefusal(new CswarmError('INVALID_MANIFEST', 'bad', ['$.tier: required field missing', '$.contract: required field missing']))).toBe('INVALID_MANIFEST: bad: $.tier: required field missing; $.contract: required field missing')
  })

  it('P2-15-F6: a refusal is attributed to the run that received it, not its continuation', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest, nth: number): Promise<Partial_> => {
      if (nth === 1) {
        await refuseOnce(req)
        return { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } }
      }
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    expect(reason).toMatch(/^PLAN_NOT_WRITTEN: orch-w1-cont used 1\/6 turns; last refusal \(turn 1 of 6, orch-w1\): PLAN_CHECK_DROPPED_LITERAL/)
  })

  it('P2-15-F6: a rollover-limit exit still names the last refusal', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toMatch(/^ORCHESTRATOR_ROLLOVER_LIMIT: planning needed more than 2 orchestrator rollovers; last refusal \(turn 1 of 6, orch-w1-cont2\): PLAN_CHECK_DROPPED_LITERAL/)
    expect(run.result.reason!.length).toBeLessThanOrEqual(500)
  })

  it('P2-15-F8: a non-Error throw renders as text, never [object Object]', () => {
    expect(describeRefusal({ a: 1 })).toBe('ERROR: {"a":1}')
    expect(describeRefusal('plain')).toBe('ERROR: plain')
    expect(describeRefusal(undefined)).toBe('ERROR: undefined')
  })

  it('P2-15-cap: the whole reason, prefix included, is at most 500 chars; the cause is cut at 160', { timeout: SLOW }, async () => {
    const longPath = `src/${'d'.repeat(200)}.ts`
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...cand('T1'), read_only_refs: [longPath], edit_targets: ['src/t1.ts'] })
      return { packet: { status: 'BLOCKED', reason: 'z'.repeat(900) } }
    }
    const run = await runMission(repoWith({ [longPath]: BIG }), mission(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    expect(reason).toMatch(/^PLAN_NOT_WRITTEN: /)
    expect(reason).toContain('MUST_SPLIT: T1')
    expect(reason.length).toBeLessThanOrEqual(500)
    expect(reason.match(/z/g)!.length).toBeLessThanOrEqual(160)
  })

  it('P2-15-turn: the refusal names the turn it came in (from the usage events), not always 1', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      req.onUsage?.({ type: 'AGENT_USAGE', at: new Date().toISOString(), mission_id: req.missionId, agent_run_id: req.agentRunId, role: 'orchestrator', tier: 'opus_orchestrator', primary_model: 'claude-opus-5-5', wave: 0, task_title: 'Plan', turn: 3, max_turns: 6, step_context_tokens: 30_000, soft_cap: 120_000, hard_cap: 150_000, accounting_source: 'LIVE_STREAM_ESTIMATE', lifecycle_status: 'ACTIVE', current_action: 'planning', delta: { fresh_input_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1, output_tokens: 1 } } as never)
      await refuseOnce(req)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toContain('last refusal (turn 3 of 6, orch-w1): PLAN_CHECK_DROPPED_LITERAL')
  })
})
