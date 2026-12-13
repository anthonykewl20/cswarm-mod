// v0.1.16 audit block P2-15 (also P0-1e): PLAN_NOT_WRITTEN names the last plan_waves / measure_task refusal.
import { afterAll, describe, expect, it } from 'vitest'

import { CswarmError } from '../supervisor/support'
import type { SpecCard, SwarmEvent } from '../shared/schemas'
import { formatWakePrompt, initialUiState, paneNoticeLines, reduceUiState } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { truncateDeterministic } from '../supervisor/circuit-breaker'
import { SdkAgentTransport } from '../supervisor/transport'
import type { SdkQueryFn } from '../supervisor/transport'
import { describeRefusal, describeSplit } from '../supervisor/swarm-engine'
import type { AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import { SLOW, ScriptedTransport, engineFor, anchorOf, cand, missionOf, ofType, planVia, repoWith, runMission } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import { readBoard } from '../supervisor/board-store'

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
    expect(run.result.reason).toContain('last refusal (turn 1 of 8, orch-w1): PLAN_CHECK_DROPPED_LITERAL')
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
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN: .*last refusal \(turn 1 of 8, orch-w1\): [A-Z_]+: /)
    expect(run.result.reason).not.toContain('[object Object]')
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('FAILED')
  })

  it('P2-15 r4 F2 (integration): the measureTask wrapper records the refusal AND rethrows it to the orchestrator', { timeout: SLOW }, async () => {
    let seen: { resolved: unknown } | { rejected: unknown } | undefined
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      try {
        seen = { resolved: await req.orchestrator?.measureTask({ task_id: 'T1' }) }
      } catch (error) {
        seen = { rejected: error }
      }
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(seen, 'a swallowed throw resolves undefined instead').toHaveProperty('rejected')
    const thrown = (seen as { rejected: unknown }).rejected
    expect(thrown).toBeInstanceOf(CswarmError)
    expect(run.result.reason).toContain(`last refusal (turn 1 of 8, orch-w1): ${(thrown as CswarmError).code}: `)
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
    expect(run.result.reason).toContain('last refusal (turn 1 of 8, orch-w1): PLAN_CHECK_DROPPED_LITERAL')
    expect(run.result.reason!.indexOf('socket hang up')).toBeLessThan(run.result.reason!.indexOf('last refusal'))
  })

  it('P2-15-F1b: the orchestrator\'s own BLOCKED reason is the cause; the refusal is context', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return { packet: { status: 'BLOCKED', reason: 'the repo has no test runner; nothing can be verified' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toContain('the repo has no test runner')
    expect(run.result.reason).toContain('last refusal (turn 1 of 8, orch-w1): PLAN_CHECK_DROPPED_LITERAL')
    expect(run.result.reason!.indexOf('no test runner')).toBeLessThan(run.result.reason!.indexOf('last refusal'))
  })

  it('P2-15-F1c: pure turn exhaustion (FAILED, "Reached maximum number of turns") headlines the refusal', { timeout: SLOW }, async () => {
    const transport = new PatchedTransport({ orchestrator: async req => { await refuseOnce(req); return {} } }, result => ({ ...result, outcome: 'FAILED', error: 'Reached maximum number of turns (8)' }))
    const run = await runMission(repoWith(), mission(), transport)
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN: orch-w1 used 1\/8 turns; last refusal \(turn 1 of 8, orch-w1\): PLAN_CHECK_DROPPED_LITERAL/)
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
    expect(run.result.reason).toMatch(/last refusal \(turn 1 of 8, orch-w1\): MUST_SPLIT: T1 over by [\d,]+ tokens/)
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
    expect(reason).toMatch(/last refusal \(turn 1 of 8, orch-w1\): PLAN_CHECK_DROPPED_LITERAL \(5 issues\): /)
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
    expect(run.result.reason).toMatch(/last refusal \(turn 1 of 8, orch-w1\): INVALID_MANIFEST: the candidate manifest is invalid: \$\./)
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
    expect(reason).toMatch(/^PLAN_NOT_WRITTEN: orch-w1-cont used 1\/8 turns; last refusal \(turn 1 of 8, orch-w1\): PLAN_CHECK_DROPPED_LITERAL/)
  })

  it('P2-15-F6: a rollover-limit exit still names the last refusal', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toMatch(/^ORCHESTRATOR_ROLLOVER_LIMIT: planning needed more than 2 orchestrator rollovers; last refusal \(turn 1 of 8, orch-w1-cont2\): PLAN_CHECK_DROPPED_LITERAL/)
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
    expect(run.result.reason).toContain('last refusal (turn 3 of 8, orch-w1): PLAN_CHECK_DROPPED_LITERAL')
  })
})

// ---------------------------------------------------------------------------------------------
// Round 4 (attempt 4: the MUST_SPLIT list renderer is deleted; the rest is pinned)

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
// eslint-disable-next-line no-control-regex
const HIDDEN_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/
const orchRow = (run: { board: { agent_ledger: { agent_run_id: string; lifecycle_status: string }[] } }) => run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status
const BLOCKED_ORCH = (reason: string) => async (): Promise<Partial_> => ({ packet: { status: 'BLOCKED', reason } })

describe('P2-15 r4: the batch list is gone; a refusal is the literal last one', () => {
  it('P2-15-r4-list: describeRefusal has no MUST_SPLIT list branch (a Map is just a value)', () => {
    const measured = { over_by: 5, measured_initial: 10, max_initial_allowed: 5 }
    const text = describeRefusal(new Map(['T1', 'T2', 'T3'].map(id => [id, measured] as const)))
    expect(text).not.toContain('MUST_SPLIT')
    expect(text).not.toContain('more)')
    expect(text).toMatch(/^ERROR: /)
  })

  it('P2-15-r4-split: describeSplit names the task, overshoot, sizes and the biggest real file (never the framing)', () => {
    const breakdown = [{ spec: '(framing)' }, { spec: 'src/big.ts' }, { spec: 'src/other.ts' }]
    expect(describeSplit('T1', { over_by: 1234, measured_initial: 5000, max_initial_allowed: 3766, largest_first_breakdown: breakdown })).toBe('T1 over by 1,234 tokens (5,000 of 3,766 allowed), largest src/big.ts')
    expect(describeSplit('T2', { largest_first_breakdown: [{ spec: '(framing)' }] })).toBe('T2 over budget')
    expect(describeSplit('T3', { over_by: 1 })).toBe('T3 over by 1 tokens')
    expect(describeSplit('T4', { over_by: 'x', measured_initial: 1, largest_first_breakdown: 'nope' })).toBe('T4 over budget')
  })

  it('P2-15-r4-id: a MUST_SPLIT measurement with no string task_id is still the last refusal (named `candidate`)', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...bigCand('T1'), task_id: undefined as never })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith({ 'src/big.ts': BIG }), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toMatch(/last refusal \(turn 1 of 8, orch-w1\): MUST_SPLIT: candidate over by [\d,]+ tokens/)
  })

  it('P2-15-r4-batch: a batched measure_task call reports exactly what the tool returned last (no list, no overwrite surprise)', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) await req.orchestrator?.measureTask({ ...bigCand(id) })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith({ 'src/big.ts': BIG }), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.reason).toMatch(/MUST_SPLIT: T5 over by/)
    expect(run.result.reason).not.toMatch(/more\)|T1|T2|T3|T4/)
  })
})

describe('P2-15 r4: safe text', () => {
  it('P2-15-r4-text: no input renders as [object Object]; describeRefusal never throws', () => {
    const circular: Record<string, unknown> = { n: 1 }
    circular.self = circular
    const hostile = { toJSON() { throw new Error('boom') } }
    const cases: [unknown, string][] = [
      [circular, 'ERROR: {"n":1,"self":"[Circular]"}'],
      // Integration: describeRefusal uses W1-A's shared safeStringify (one serializer); a hostile
      // toJSON falls back to the object's own fields, and toJSON returning undefined never prints [object Object].
      [hostile, 'ERROR: {"toJSON":"[Function toJSON]"}'],
      [{ toJSON() { return undefined } }, 'ERROR: {"toJSON":"[Function toJSON]"}'],
      [{ message: { a: 1 }, __proto__: Error.prototype }, 'ERROR: {"a":1}'],
      [10n, 'ERROR: 10'],
      [Symbol('s'), 'ERROR: Symbol(s)'],
      [null, 'ERROR: null'],
      [undefined, 'ERROR: undefined'],
      [new Map(), 'ERROR: []'],
      [new Set([1]), 'ERROR: [1]'],
      [{ a: 1n }, 'ERROR: {"a":"1"}'],
      ['plain', 'ERROR: plain'],
      [new Error('real'), 'ERROR: real'],
    ]
    for (const [input, expected] of cases) {
      expect(() => describeRefusal(input), String(expected)).not.toThrow()
      expect(describeRefusal(input)).toBe(expected)
      expect(describeRefusal(input)).not.toContain('[object Object]')
    }
    for (const details of [null, undefined, 'x', 7, [null], [undefined, 3], [{}], [{ message: 5 }], [['nested']]]) {
      const text = describeRefusal(new CswarmError('INVALID_MANIFEST', 'bad', details as never))
      expect(text).toMatch(/^INVALID_MANIFEST: bad/)
      expect(text).not.toContain('[object')
    }
  })

  it('P2-15-r4-never: even a value whose getters throw is rendered, not thrown', () => {
    const angry = new Error('x')
    Object.defineProperty(angry, 'message', { get() { throw new Error('getter') } })
    const proxy = new Proxy({}, { get() { throw new Error('trap') }, getPrototypeOf() { throw new Error('trap') } })
    expect(describeRefusal(angry)).toBe('ERROR: Error')
    expect(() => describeRefusal(proxy)).not.toThrow()
    expect(describeRefusal(proxy)).toMatch(/^ERROR: /)
  })

  it('P2-15-r4-text: a CswarmError whose pieces are hostile still renders (headline/message objects)', () => {
    const error = new CswarmError('PLAN_REJECTED', 'refused', [{ code: 7, message: 'T1 reads src/a.ts' }, { code: 'B', message: 'second' }])
    expect(describeRefusal(error)).toBe('PLAN_REJECTED, B (2 issues): T1 reads src/a.ts (+1 more)')
  })

  it('P2-15-r4-first: a multi-issue refusal shows the FIRST issue message, not the last', () => {
    const error = new CswarmError('PLAN_REJECTED', 'refused', [{ code: 'A', message: 'first-message' }, { code: 'A', message: 'middle-message' }, { code: 'B', message: 'last-message' }])
    const text = describeRefusal(error)
    expect(text).toBe('A, B (3 issues): first-message (+2 more)')
    expect(text).not.toContain('last-message')
  })

  it('P2-15-r4-surrogate: a cut never leaves a lone surrogate (reason cause cut at 160, issue message cut at 240)', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: BLOCKED_ORCH(`${'c'.repeat(158)}😀😀`) }))
    const reason = run.result.reason!
    expect(reason).not.toMatch(LONE_SURROGATE)
    expect(reason).toContain(`${'c'.repeat(158)}…`)
    const issue = new CswarmError('PLAN_REJECTED', 'refused', [{ code: 'A', message: `${'d'.repeat(238)}😀😀` }])
    expect(describeRefusal(issue)).not.toMatch(LONE_SURROGATE)
    expect(describeRefusal(issue)).toBe(`A: ${'d'.repeat(238)}…`)
    expect(truncateDeterministic('😀😀😀', 1)).toBe('')
    expect(truncateDeterministic('a😀😀😀', 3)).toBe('a…')
    expect(truncateDeterministic('😀'.repeat(10), 7)).not.toMatch(LONE_SURROGATE)
    expect(truncateDeterministic('short', 10)).toBe('short')
  })

  it('P2-15-r4-controls: C0, C1, bidi overrides and line separators never reach the reason, the board or the wake-up', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: BLOCKED_ORCH('a\u009bb\u202ec\u2066d\u2069e\u2028f\u0007g\u2029h\u007fi\u0085j\u202ak\u202dl') }))
    const reason = run.result.reason!
    expect(reason).not.toMatch(HIDDEN_CONTROLS)
    expect(reason).toContain('a b c d e f g h i j k l')
    expect(run.board.escalation?.reason).not.toMatch(HIDDEN_CONTROLS)
    const blocked = ofType(run.events, 'BLOCKED').at(-1)!
    expect(blocked.reason).not.toMatch(HIDDEN_CONTROLS)
    expect(formatWakePrompt(blocked, stateAfter(run.events), 'n0nce')).not.toMatch(/[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/)
  })
})

describe('P2-15 r4: pinned behaviours', () => {
  it('P2-15-r4-cap: the rollover-limit reason is at most 500 chars even with a long refusal', { timeout: SLOW }, async () => {
    const longPath = `src/${'d'.repeat(120)}/${'e'.repeat(120)}/${'f'.repeat(60)}.ts`
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...cand('T1'), read_only_refs: [longPath], edit_targets: ['src/t1.ts'] })
      return { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } }
    }
    const run = await runMission(repoWith({ [longPath]: BIG }), mission(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    expect(reason).toMatch(/^ORCHESTRATOR_ROLLOVER_LIMIT: planning needed more than 2 orchestrator rollovers; last refusal \(turn 1 of 8, orch-w1-cont2\): MUST_SPLIT: T1/)
    expect(reason.length).toBe(500)
    expect(reason.endsWith('…')).toBe(true)
  })

  it('P2-15-r4-guard: "ended without writing a plan" appears only when there is neither a cause nor a refusal', { timeout: SLOW }, async () => {
    const withBlocked = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: BLOCKED_ORCH('no test runner') }))
    expect(withBlocked.result.reason).toContain('no test runner')
    expect(withBlocked.result.reason).not.toContain('ended without writing a plan')
    const turnLimited = new PatchedTransport({ orchestrator: async req => { await refuseOnce(req); return {} } }, result => ({ ...result, outcome: 'FAILED', error: 'Reached maximum number of turns (8)' }))
    const refused = await runMission(repoWith(), mission(), turnLimited)
    expect(refused.result.reason).not.toContain('ended without writing a plan')
    const bare = new PatchedTransport({ orchestrator: () => ({}) }, result => ({ ...result, outcome: 'FAILED', error: 'Reached maximum number of turns (8)' }))
    const nothing = await runMission(repoWith(), mission(), bare)
    expect(nothing.result.reason).toMatch(/^PLAN_NOT_WRITTEN: orch-w1 used 1\/8 turns; the orchestrator ended without writing a plan$/)
  })

  it('P2-15-r4-turns: only the exact SDK turn-limit text is "no cause"; another error naming "turns" is the cause', { timeout: SLOW }, async () => {
    const transport = new PatchedTransport({ orchestrator: () => ({}) }, result => ({ ...result, outcome: 'FAILED', error: 'connection reset after 3 turns' }))
    const run = await runMission(repoWith(), mission(), transport)
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN: orch-w1 used 1\/8 turns: connection reset after 3 turns$/)
  })

  it('P2-15-r4-ledger: only a DONE unplanned row becomes FAILED; other statuses and a plan blocker are untouched', { timeout: SLOW }, async () => {
    const hard = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: () => ({ outcome: 'HARD_CAPPED', packet: { status: 'PLANNING' } }) }))
    expect(orchRow(hard)).toBe('HARD_CAPPED')
    const blocker = { code: 'MISSING_TICKET_SPEC' as const, reason: 'Tickets are not in the context.', missing_items: [] }
    const blocked = await runMission(repoWith(), mission(), new PatchedTransport({ orchestrator: () => ({}) }, result => ({ ...result, planBlocker: blocker })))
    expect(blocked.result.status).toBe('NEEDS_USER')
    expect(orchRow(blocked)).toBe('DONE')
  })

  it('P2-15-r4-notes: a refused plan still records its PLAN_CHECK codes for telemetry', { timeout: SLOW }, async () => {
    const events: SwarmEvent[] = []
    const partition = async (req: AgentTransportRequest): Promise<Partial_> => {
      await planVia(req, [{ ...cand('T1', { produces_proofs: ['PR-1'] }), spec_card: { ...CARD, error_partition: ['404: not found'] } } as never]).catch(() => undefined)
      return { packet: { status: 'PLANNING' } }
    }
    const engine = engineFor(repoWith(), new ScriptedTransport({ orchestrator: partition }), events)
    await engine.runMission(mission())
    const codes = (engine as unknown as { planCheckCodes: Map<string, Set<string>> }).planCheckCodes
    expect([...(codes.get('T1') ?? [])]).toEqual(['PLAN_CHECK_INCOMPLETE_ERROR_PARTITION'])
  })

  it('P2-15-r4-usage: the orchestrator\'s own AGENT_USAGE events reach the engine consumer unchanged', { timeout: SLOW }, async () => {
    const usage = (req: AgentTransportRequest, turn: number) => ({ type: 'AGENT_USAGE', at: new Date().toISOString(), mission_id: req.missionId, agent_run_id: req.agentRunId, role: 'orchestrator', tier: 'opus_orchestrator', primary_model: 'claude-opus-5-5', wave: 0, task_title: 'Plan', turn, max_turns: 6, step_context_tokens: 30_000, soft_cap: 120_000, hard_cap: 150_000, accounting_source: 'LIVE_STREAM_ESTIMATE', lifecycle_status: 'ACTIVE', current_action: 'planning', delta: { fresh_input_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1, output_tokens: 1 } }) as never
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      req.onUsage?.(usage(req, 1))
      req.onUsage?.(usage(req, 2))
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    const own = ofType(run.events, 'AGENT_USAGE').filter(event => event.agent_run_id === 'orch-w1')
    expect(own.map(event => [event.turn, event.accounting_source])).toEqual([[1, 'LIVE_STREAM_ESTIMATE'], [2, 'LIVE_STREAM_ESTIMATE']])
  })
})

// ---------------------------------------------------------------------------------------------
// End to end through the REAL SdkAgentTransport (scripted SDK stream, real tool handlers and turn counter)

type FakeTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }
type Step = { turn: true } | { call: string; args: Record<string, unknown> }

function scriptedSdk(steps: Step[], final: string) {
  let tools: FakeTool[] = []
  const factory = (_name: string, list: unknown[]) => {
    tools = list as FakeTool[]
    return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
  }
  const query = ((args: { prompt: AsyncIterable<unknown> }) =>
    (async function* () {
      await args.prompt[Symbol.asyncIterator]().next()
      let id = 0
      for (const step of steps) {
        if ('turn' in step) {
          id += 1
          yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `msg_${id}`, usage: { input_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } } }
          continue
        }
        await tools.find(item => item.name === step.call)?.handler(step.args, {})
      }
      await new Promise(resolve => setImmediate(resolve))
      yield { type: 'result', subtype: 'success', is_error: false, result: final, modelUsage: {} }
    })()) as unknown as SdkQueryFn
  return { query, factory }
}

describe('P2-15 r4: end to end on the real transport', () => {
  it('P2-15-r4-e2e: turn 1 plain, turn 2 a MUST_SPLIT measure_task, turn 3 plain, no plan: usage events, board row, reason, wake-up', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/big.ts': BIG })
    const sdk = scriptedSdk([{ turn: true }, { turn: true }, { call: 'measure_task', args: { candidates: [bigCand('T1')] } }, { turn: true }], '{"status":"PLANNING"}')
    const transport = new SdkAgentTransport({ sdkQueryFn: sdk.query, mcpServerFactory: sdk.factory })
    const events: SwarmEvent[] = []
    const result = await engineFor(repo, transport, events).runMission(mission())
    const usage = ofType(events, 'AGENT_USAGE').filter(event => event.agent_run_id === 'orch-w1')
    expect(usage.length).toBeGreaterThanOrEqual(3)
    expect(usage.slice(0, 3).map(event => event.turn)).toEqual([1, 2, 3])
    expect(usage.every(event => event.role === 'orchestrator')).toBe(true)
    expect(result.status).toBe('BLOCKED')
    const reason = result.reason!
    expect(reason).toMatch(/^PLAN_NOT_WRITTEN: orch-w1 used 3\/8 turns; last refusal \(turn 2 of 8, orch-w1\): MUST_SPLIT: T1 over by [\d,]+ tokens \([\d,]+ of [\d,]+ allowed\), largest src\/big\.ts$/)
    const board = readBoard(repo.root)
    expect(board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('FAILED')
    expect(board.escalation?.reason).toBe(reason)
    const blocked = ofType(events, 'BLOCKED').at(-1)!
    expect(blocked.reason).toBe(reason)
    const wake = formatWakePrompt(blocked, stateAfter(events), 'n0nce').replace(/\s+/g, ' ')
    expect(wake).toContain('last refusal (turn 2 of 8, orch-w1): MUST_SPLIT: T1 over by')
  })
})
