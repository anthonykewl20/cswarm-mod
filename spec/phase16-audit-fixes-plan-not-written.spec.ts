// v0.1.16 audit block P2-15 (also P0-1e): a planning stop names the last plan_waves / measure_task refusal.
// #232 (E7.14): planning runs through the planner activity; K unplanned attempts end NEEDS_USER
// PLAN_NEEDS_USER (no PLAN_NOT_WRITTEN / ORCHESTRATOR_ROLLOVER_LIMIT stop). Each attempt's reason is
// the old PLAN_NOT_WRITTEN detail; the stop reason carries the last one, the board decision all of them.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { CswarmError } from '../supervisor/support'
import type { SpecCard, SwarmEvent } from '../shared/schemas'
import { formatWakePrompt, initialUiState, paneNoticeLines, reduceUiState } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { truncateDeterministic } from '../supervisor/circuit-breaker'
import { SdkAgentTransport } from '../supervisor/transport'
import type { SdkQueryFn } from '../supervisor/transport'
import { PLAN_NEEDS_USER_DECISION, describeRefusal, describeSplit, planRerunCommand } from '../supervisor/swarm-engine'
import { PLANNER_MAX_ATTEMPTS, PLANNER_REASON_MAX_CHARS } from '../supervisor/planner/activity'
import type { AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import { MISSION_ID, SLOW, ScriptedTransport, engineFor, anchorOf, cand, missionOf, ofType, planVia, repoWith, runMission } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, expectNames, forbidNetwork } from './helpers'
import { readBoard } from '../supervisor/board-store'

forbidNetwork()
afterAll(cleanupTemp)

const CARD: SpecCard = {
  why: 'Escrow responses carry the fee header.',
  playbook: 'refactor',
  door_type: 'two_way',
  // #65: two paraphrases tie, so the $0 normalizer leaves the dropped literal to the planner and plan-check refuses it.
  verbatim_literals: ['X-Fee-Cents', 'X-Escrow-Fee'],
  boundary_matrix: [{ case: 'zero rate', input: 'rateBps=0', expected: '0' }],
  error_partition: ['otherwise: 500'],
}
const mission = () => missionOf(anchorOf(['OC-1'], []), { goal: "Report the fee in the 'X-Escrow-Fee-Cents' header" })
const carded = () => ({ ...cand('T1', { produces_proofs: ['PR-1'] }), spec_card: CARD }) as never

// Readers: each turns a reason (or a refusal inside it) into fields and throws on any other shape, so a
// test asserts the run ids, turn numbers, codes and counts, never the sentence around them.

/** The capture groups of `pattern` on `text`; throws when `text` is not in that format. */
function fieldsOf(pattern: RegExp, text: string | undefined): (string | undefined)[] {
  const match = pattern.exec(text ?? '')
  if (match === null) throw new Error(`not a ${String(pattern)} line: ${JSON.stringify(text)}`)
  return match.slice(1)
}

type LastRefusal = { turn: number; of: number; run: string; text: string }
type AttemptWhy = { run: string; used?: number; max?: number; cause?: string; noPlan: boolean; softCap?: true; last?: LastRefusal }
type PlanStop = AttemptWhy & { code: string; from: string; attempts: number }

/** `last refusal (turn T of M, <run>): <refusal>`, the refusal running to the end of the text. */
function readLast(text: string | undefined): LastRefusal {
  const [turn, of, run, refusal] = fieldsOf(/^last refusal \(turn (\d+) of (\d+), ([\w-]+)\): (.+)$/, text)
  return { turn: Number(turn), of: Number(of), run: run!, text: refusal! }
}

/**
 * One planning attempt's reason: `<run>[ used U/M turns][: <cause>][; <no-plan note>][; <last refusal>]`
 * (the old PLAN_NOT_WRITTEN detail), or `<run> reached its context soft cap[; <last refusal>]`.
 */
function readWhy(text: string | undefined): AttemptWhy {
  if (/^[\w-]+ reached its context soft cap/.test(text ?? '')) {
    const [run, last] = fieldsOf(/^([\w-]+) reached its context soft cap(?:; (last refusal \(turn .+))?$/, text)
    return { run: run!, noPlan: false, softCap: true, ...(last === undefined ? {} : { last: readLast(last) }) }
  }
  const [run, used, max, cause, noPlan, last] = fieldsOf(/^([\w-]+)(?: used (\d+)\/(\d+) turns)?(?:: (.+?))?(?:; (the orchestrator ended without writing a plan))?(?:; (last refusal \(turn .+))?$/, text)
  return {
    run: run!,
    ...(used === undefined ? {} : { used: Number(used), max: Number(max) }),
    ...(cause === undefined ? {} : { cause }),
    noPlan: noPlan !== undefined,
    ...(last === undefined ? {} : { last: readLast(last) }),
  }
}

/** A PLAN_NEEDS_USER stop reason (`PLAN_NEEDS_USER: <from>: N planning attempts wrote no plan; the last: <attempt reason>`). */
function readStop(reason: string | undefined): PlanStop {
  const [code, from, attempts, why] = fieldsOf(/^(PLAN_NEEDS_USER): ([\w-]+): (\d+) planning attempts? wrote no plan; the last: (.+)$/, reason)
  return { code: code!, from: from!, attempts: Number(attempts), ...readWhy(why) }
}

/** The board's one PLAN_NEEDS_USER decision: every attempt's reason, in order. */
function planDecision(board: { decisions: readonly { decision: string }[] }): { from: string; attempts: number; reasons: string[] } {
  const rows = board.decisions.map(item => item.decision).filter(text => text.startsWith(`${PLAN_NEEDS_USER_DECISION} `))
  expect(rows).toHaveLength(1)
  return JSON.parse(rows[0]!.slice(PLAN_NEEDS_USER_DECISION.length + 1)) as { from: string; attempts: number; reasons: string[] }
}

/** The run ids the decision's attempt reasons name (the `attempt N: ran out of …` markers skipped). */
const whyRuns = (board: Parameters<typeof planDecision>[0]) => planDecision(board).reasons.filter(text => !/^attempt \d+: /.test(text)).map(text => readWhy(text).run)
/** The three orchestrator sessions K = 3 planning attempts run. */
const RUNS = ['orch-w1', 'orch-w1-cont', 'orch-w1-cont2']
const LAST_RUN = 'orch-w1-cont2'

/** The two halves of plan-check's orchestrator-addressed advice, which a refusal shown to the person drops. */
const ADVICE_HALVES = ['fix the spec_card (or contract)', 're-measure and submit the plan again']

/** describeRefusal's text: `CODE[, CODE…][ (N issues)]: <first message>[ (+K more)]`. */
function readRefusal(text: string | undefined): { codes: string[]; issues?: number; first: string; more?: number } {
  const [codes, issues, first, more] = fieldsOf(/^([A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*)*)(?: \((\d+) issues\))?: (.*?)(?: \(\+(\d+) more\))?$/, text)
  return { codes: codes!.split(', '), ...(issues === undefined ? {} : { issues: Number(issues) }), first: first!, ...(more === undefined ? {} : { more: Number(more) }) }
}

/** describeSplit's text: `<task> over by N tokens|over budget[ (A of B allowed)][, largest <file>][; <warning>]`, numbers as printed. */
function readSplit(text: string | undefined): { task: string; overBy?: string; measured?: string; allowed?: string; largest?: string; warning?: string } {
  const [task, overBy, measured, allowed, largest, warning] = fieldsOf(/^([\w-]+) (?:over by ([\d,]+) tokens|over budget)(?: \(([\d,]+) of ([\d,]+) allowed\))?(?:, largest (\S+))?(?:; (.+))?$/, text)
  const present = Object.entries({ overBy, measured, allowed, largest, warning }).filter(([, value]) => value !== undefined)
  return { task: task!, ...Object.fromEntries(present) }
}

/** The single MUST_SPLIT refusal a stop ended on, as its split fields. */
function lastSplit(reason: string | undefined): ReturnType<typeof readSplit> {
  const refusal = readRefusal(readStop(reason).last?.text)
  expect([refusal.codes, refusal.issues]).toEqual([['MUST_SPLIT'], undefined])
  return readSplit(refusal.first)
}

/** The codes of the refusal a stop ended on. */
const lastCodes = (reason: string | undefined) => readRefusal(readStop(reason).last?.text).codes
const AT_TURN_1 = { turn: 1, of: 8, run: LAST_RUN }
const STOP = { code: 'PLAN_NEEDS_USER', from: 'orch-w1', attempts: PLANNER_MAX_ATTEMPTS }
const NUMBER = /^\d{1,3}(?:,\d{3})*$/

/** An orchestrator whose plan plan-check refuses every turn; it never writes a plan and ends. */
const refusedEveryTurn = async (req: AgentTransportRequest): Promise<Partial_> => {
  for (let turn = 0; turn < 3; turn++) await planVia(req, [carded()]).catch(() => undefined)
  return { packet: { status: 'PLANNING', note: 'ran out of turns' } }
}

// P2-15.
describe('transparent PLAN_NEEDS_USER (was PLAN_NOT_WRITTEN)', () => {
  // P2-15.
  it('a plan-check refusal every turn is named in the reason, the NEEDS_USER event and the ledger is FAILED', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: refusedEveryTurn }))
    expect(run.result.status).toBe('NEEDS_USER')
    expect(run.board.status).toBe('NEEDS_USER')
    expect(run.result.reason).toMatch(/^PLAN_NEEDS_USER: /)
    expect(readStop(run.result.reason)).toMatchObject({ ...STOP, last: AT_TURN_1 })
    expect(lastCodes(run.result.reason)).toEqual(['PLAN_CHECK_DROPPED_LITERAL'])
    expect(run.result.reason).toContain('"X-Escrow-Fee-Cents"')
    expect(run.result.reason).not.toContain('[object Object]')
    // Every attempt's reason is kept, each naming its own session and its own refusal.
    const decision = planDecision(run.board)
    expect([decision.from, decision.attempts, whyRuns(run.board)]).toEqual(['orch-w1', 3, RUNS])
    expect(decision.reasons.map(text => readRefusal(readWhy(text).last?.text).codes)).toEqual(RUNS.map(() => ['PLAN_CHECK_DROPPED_LITERAL']))
    expect(ofType(run.events, 'NEEDS_USER').at(-1)?.question).toContain('PLAN_CHECK_DROPPED_LITERAL')
    expect(ofType(run.events, 'BLOCKED')).toEqual([])
    for (const id of RUNS) expect(run.board.agent_ledger.find(item => item.agent_run_id === id)?.lifecycle_status).toBe('FAILED')
  })

  // P2-15.
  it('a measure_task refusal is the last refusal when plan_waves was never reached', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ task_id: 'T1' }).catch(() => undefined)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.result.status).toBe('NEEDS_USER')
    expect(readStop(run.result.reason)).toMatchObject({ ...STOP, last: AT_TURN_1 })
    const refusal = readRefusal(readStop(run.result.reason).last?.text)
    expect([refusal.codes.length, refusal.issues]).toEqual([1, undefined])
    expect(run.result.reason).not.toContain('[object Object]')
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('FAILED')
  })

  // P2-15 r4 F2 (integration).
  it('the measureTask wrapper records the refusal AND rethrows it to the orchestrator', { timeout: SLOW }, async () => {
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
    expect(readStop(run.result.reason)).toMatchObject({ last: AT_TURN_1 })
    const refusal = readRefusal(readStop(run.result.reason).last?.text)
    expect([refusal.codes, refusal.issues]).toEqual([[(thrown as CswarmError).code], undefined])
  })

  // P2-15.
  it('with no refusal the text names the run and turns (ledger still FAILED, never DONE)', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'PLANNING' } }) }))
    // F8: the no-refusal text now names the run and its turns (it was a bare sentence with neither).
    expect(readStop(run.result.reason)).toEqual({ ...STOP, run: LAST_RUN, used: 1, max: expect.any(Number), noPlan: true })
    expect(planDecision(run.board).reasons.map(readWhy)).toEqual(RUNS.map(id => ({ run: id, used: 1, max: expect.any(Number), noPlan: true })))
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

// P2-15 round 2.
describe('the reason names what really ended the run', () => {
  // P2-15-F1a.
  it('a transport error after a refusal is the cause; the refusal is context', { timeout: SLOW }, async () => {
    // v0.2 (#19): a non-transient transport error; a socket hang up is now retried (MODEL_RETRIES_EXHAUSTED once exhausted).
    const hangUp = 'the agent process crashed (exit 1) talking to the API'
    const transport = new PatchedTransport({ orchestrator: async req => { await refuseOnce(req); return { outcome: 'FAILED', packet: undefined } } }, result => ({ ...result, outcome: 'FAILED', error: hangUp }))
    const run = await runMission(repoWith(), mission(), transport)
    // The reader takes the cause before the last refusal, so their order is part of the format.
    expect(readStop(run.result.reason)).toMatchObject({ ...STOP, run: LAST_RUN, cause: hangUp, noPlan: false, last: AT_TURN_1 })
    expect(whyRuns(run.board)).toEqual(RUNS)
    expect(lastCodes(run.result.reason)).toEqual(['PLAN_CHECK_DROPPED_LITERAL'])
    expect(run.result.reason!.indexOf('agent process crashed')).toBeLessThan(run.result.reason!.indexOf('last refusal'))
  })

  // P2-15-F1b.
  it('the orchestrator\'s own BLOCKED reason is the cause; the refusal is context', { timeout: SLOW }, async () => {
    const NO_RUNNER = 'the repo has no test runner; nothing can be verified'
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return { packet: { status: 'BLOCKED', reason: NO_RUNNER } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(readStop(run.result.reason)).toMatchObject({ ...STOP, run: LAST_RUN, cause: NO_RUNNER, noPlan: false, last: AT_TURN_1 })
    expect(lastCodes(run.result.reason)).toEqual(['PLAN_CHECK_DROPPED_LITERAL'])
    expect(run.result.reason!.indexOf('no test runner')).toBeLessThan(run.result.reason!.indexOf('last refusal'))
  })

  // P2-15-F1c.
  it('pure turn exhaustion (FAILED, "Reached maximum number of turns") headlines the refusal', { timeout: SLOW }, async () => {
    const transport = new PatchedTransport({ orchestrator: async req => { await refuseOnce(req); return {} } }, result => ({ ...result, outcome: 'FAILED', error: 'Reached maximum number of turns (8)' }))
    const run = await runMission(repoWith(), mission(), transport)
    expect(readStop(run.result.reason)).toEqual({ ...STOP, run: LAST_RUN, used: 1, max: 8, noPlan: false, last: { ...AT_TURN_1, text: expect.any(String) } })
    expect(lastCodes(run.result.reason)).toEqual(['PLAN_CHECK_DROPPED_LITERAL'])
    expect(run.result.reason).not.toContain('Reached maximum')
    // A turn-limited attempt is EXHAUSTED: the activity marks it before the attempt's own reason.
    expect(planDecision(run.board).reasons.filter(text => /^attempt \d+: /.test(text))).toEqual([1, 2, 3].map(n => `attempt ${n}: ran out of turns`))
  })
})

// P2-15 round 2.
describe('MUST_SPLIT is not a stale, opaque refusal', () => {
  // P2-15-F2a.
  it('the refusal is the literal LAST one in time: T1 refused, a later T10 ADMIT does not erase it', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...bigCand('T1') })
      await req.orchestrator?.measureTask({ ...cand('T10') })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith({ 'src/big.ts': BIG }), mission(), new ScriptedTransport({ orchestrator }))
    expect(readStop(run.result.reason).last).toMatchObject(AT_TURN_1)
    const split = lastSplit(run.result.reason)
    expect(split.task).toBe('T1')
    expect(split.overBy).toMatch(NUMBER)
  })

  // P2-15-F2b.
  it('a MUST_SPLIT names the task, the overshoot, the sizes and the file; the later refusal wins', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...bigCand('T1') })
      await req.orchestrator?.measureTask({ ...bigCand('T2') })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith({ 'src/big.ts': BIG }), mission(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    const split = lastSplit(reason)
    expect([split.task, split.largest, split.warning]).toEqual(['T2', 'src/big.ts', undefined])
    for (const size of [split.overBy, split.measured, split.allowed]) expect(size).toMatch(NUMBER)
    expect(reason).not.toContain('T1')
    // Nothing but the split follows the refusal code, and there is no cause before it.
    expect(readStop(reason).cause).toBeUndefined()
  })

})

// P2-15 round 2.
describe('multi-issue refusals keep every code', () => {
  const fiveLiterals = () => missionOf(anchorOf(['OC-1'], []), { goal: "Report the fees in the headers 'X-Fee-One', 'X-Fee-Two', 'X-Fee-Three', 'X-Fee-Four' and 'X-Fee-Five'" })

  // P2-15-F3a.
  it('five issues render as a code list, a count and "+N more", without the orchestrator-addressed suffix', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), fiveLiterals(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    expect(readStop(reason).last).toMatchObject(AT_TURN_1)
    expect(readRefusal(readStop(reason).last?.text)).toMatchObject({ codes: ['PLAN_CHECK_DROPPED_LITERAL'], issues: 5, more: 4 })
    // The orchestrator-addressed advice ("; fix the spec_card (or contract), re-measure and submit the plan again") is
    // stripped whole: neither of its two halves is left behind.
    expect(ADVICE_HALVES.filter(half => reason.includes(half))).toEqual([])
    expect(reason).not.toContain(' | ')
    expect(reason.length).toBeLessThanOrEqual(500)
    // The pane's five 64-column lines show the code list, not a dangling separator.
    const pane = paneNoticeLines(stateAfter(run.events)).map(line => line.text).join(' ')
    expect(pane).toContain('PLAN_CHECK_DROPPED_LITERAL')
    expect(pane).toContain('(5 issues)')
  })

  // P2-15-F3b.
  it('a later issue with a different code survives the cap', () => {
    const issue = (code: string, n: number) => ({ code, message: `${code} message number ${n} ${'x'.repeat(200)}; fix the spec_card (or contract), re-measure and submit the plan again` })
    const error = new CswarmError('PLAN_REJECTED', 'the plan is refused', [issue('PLAN_CHECK_DROPPED_LITERAL', 1), issue('PLAN_CHECK_DROPPED_LITERAL', 2), issue('PLAN_CHECK_DROPPED_LITERAL', 3), issue('MISSING_SEAM', 4)])
    const text = describeRefusal(error)
    expect(readRefusal(text)).toMatchObject({ codes: ['PLAN_CHECK_DROPPED_LITERAL', 'MISSING_SEAM'], issues: 4, more: 3 })
    expect(ADVICE_HALVES.filter(half => text.includes(half))).toEqual([])
  })

  // P2-15-F3c.
  it('a single issue stays "CODE: message"', () => {
    const message = 'T2 reads src/a.ts but no task lists it'
    const error = new CswarmError('PLAN_REJECTED', 'refused', [{ code: 'MISSING_SEAM', message }])
    // The issue's own code, then its message whole: no count, no "+N more".
    expect(readRefusal(describeRefusal(error))).toEqual({ codes: ['MISSING_SEAM'], first: message })
  })
})

// P2-15 round 2.
describe('the spec pins first-vs-last, the turn numbers and the wake-up', () => {
  // P2-15-F4a.
  it('plan_waves keeps the LAST refusal (a later UNCOVERED_PROOFS beats the plan-check one)', { timeout: SLOW }, async () => {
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

  // P2-15-F4b.
  it('measure_task keeps the LAST thrown refusal', { timeout: SLOW }, async () => {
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

  // P2-15-F4c.
  it('the turns prefix carries the real numbers', { timeout: SLOW }, async () => {
    const transport = new ScriptedTransport({ orchestrator: async req => { await refuseOnce(req); return { packet: { status: 'PLANNING' } } } })
    const run = await runMission(repoWith(), mission(), transport)
    const max = transport.calls[0]?.maxTurns
    expect(max).toBeGreaterThan(1)
    expect(readStop(run.result.reason)).toMatchObject({ ...STOP, run: LAST_RUN, used: 1, max })
    expect(transport.calls.filter(call => call.role === 'opus_orchestrator').map(call => call.maxTurns)).toEqual([max, max, max])
    expect(readStop(run.result.reason).cause).toBeUndefined()
  })

  // P2-15-F4d.
  it('the wake-up text carries the reason and the pane carries the code', { timeout: SLOW }, async () => {
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: refusedEveryTurn }))
    const asked = ofType(run.events, 'NEEDS_USER').at(-1)!
    const state = stateAfter(run.events)
    const wake = formatWakePrompt(asked, state, 'n0nce').replace(/\s+/g, ' ')
    expect(wake).toContain('PLAN_NEEDS_USER')
    expect(wake).toContain('PLAN_CHECK_DROPPED_LITERAL')
    expect(wake).not.toContain('[object Object]')
    expect(paneNoticeLines(state).map(line => line.text).join(' ')).toContain('PLAN_CHECK_DROPPED_LITERAL')
  })

  // P2-15-F4e.
  it('an orchestrator that planned (after a refusal) stays DONE', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return planVia(req, [cand('T1', { produces_proofs: ['PR-1'] })])
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('DONE')
  })

  // P2-15-F4f.
  it('a soft-capped unplanned orchestrator stays RETIRED', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest, nth: number): Promise<Partial_> => {
      if (nth === 1) await refuseOnce(req)
      return nth === 1 ? { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } } : { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('RETIRED')
  })
})

// P2-15 round 2.
describe('details, attribution and visibility', () => {
  // P2-15-F5.
  it('string details the validator named reach the reason', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ task_id: 'T1' }).catch(() => undefined)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(readStop(run.result.reason).last).toMatchObject(AT_TURN_1)
    const refusal = readRefusal(readStop(run.result.reason).last?.text)
    expect(refusal.codes).toEqual(['INVALID_MANIFEST'])
    // `<headline>: <detail>; <detail>`: the validator's first detail is a `$.` path.
    expect(fieldsOf(/^[^:$]+: (\$\.\S+): /, refusal.first)[0]).toMatch(/^\$\./)
    const details = ['$.tier: required field missing', '$.contract: required field missing']
    const rendered = `INVALID_MANIFEST: bad: ${details.join('; ')}`
    expect(describeRefusal(new CswarmError('INVALID_MANIFEST', 'bad', details))).toBe(rendered)
  })

  // P2-15-F6.
  it('a refusal is attributed to the run that received it, not its continuation', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest, nth: number): Promise<Partial_> => {
      if (nth === 1) {
        await refuseOnce(req)
        return { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } }
      }
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    // Each attempt's reason names its own session; the refusal names orch-w1, the run that received it.
    const [marker, first, ...rest] = planDecision(run.board).reasons
    // #232 review: a context soft cap is a token limit, not a turn limit.
    expect(marker).toBe('attempt 1: ran out of tokens')
    expect(readWhy(first)).toEqual({ run: 'orch-w1', noPlan: false, softCap: true, last: { turn: 1, of: 8, run: 'orch-w1', text: expect.any(String) } })
    expect(readRefusal(readWhy(first).last?.text).codes).toEqual(['PLAN_CHECK_DROPPED_LITERAL'])
    // The continuations received no refusal, so none is pinned on them.
    expect(rest.map(readWhy)).toEqual(['orch-w1-cont', 'orch-w1-cont2'].map(id => ({ run: id, used: 1, max: 8, noPlan: true })))
    expect(readStop(run.result.reason)).toEqual({ ...STOP, run: LAST_RUN, used: 1, max: 8, noPlan: true })
  })

  // P2-15-F6.
  it('a rollover-limit exit still names the last refusal', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await refuseOnce(req)
      return { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    // Three soft caps are three EXHAUSTED attempts (the old 1 + 2 rollovers), then PLAN_NEEDS_USER.
    expect(readStop(run.result.reason)).toMatchObject({ ...STOP, run: LAST_RUN, softCap: true, last: { turn: 1, of: 8, run: LAST_RUN } })
    expect(lastCodes(run.result.reason)).toEqual(['PLAN_CHECK_DROPPED_LITERAL'])
    expect(whyRuns(run.board)).toEqual(RUNS)
    expect(run.result.reason!.length).toBeLessThanOrEqual(500)
  })

  // P2-15-F8.
  it('a non-Error throw renders as text, never [object Object]', () => {
    expect(describeRefusal({ a: 1 })).toBe('ERROR: {"a":1}')
    expect(describeRefusal('plain')).toBe('ERROR: plain')
    expect(describeRefusal(undefined)).toBe('ERROR: undefined')
  })

  // P2-15-cap.
  it('the whole reason, prefix included, is at most 500 chars; the cause is cut at 160', { timeout: SLOW }, async () => {
    const longPath = `src/${'d'.repeat(200)}.ts`
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...cand('T1'), read_only_refs: [longPath], edit_targets: ['src/t1.ts'] })
      return { packet: { status: 'BLOCKED', reason: 'z'.repeat(900) } }
    }
    const run = await runMission(repoWith({ [longPath]: BIG }), mission(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    expect(reason).toMatch(/^PLAN_NEEDS_USER: /)
    expect(reason).toContain('MUST_SPLIT: T1')
    expect(planDecision(run.board).reasons.every(text => text.length <= PLANNER_REASON_MAX_CHARS && text.match(/z/g)!.length <= 160)).toBe(true)
    expect(reason.length).toBeLessThanOrEqual(500)
    expect(reason.match(/z/g)!.length).toBeLessThanOrEqual(160)
  })

  // P2-15-turn.
  it('the refusal names the turn it came in (from the usage events), not always 1', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      req.onUsage?.({ type: 'AGENT_USAGE', at: new Date().toISOString(), mission_id: req.missionId, agent_run_id: req.agentRunId, role: 'orchestrator', tier: 'opus_orchestrator', primary_model: 'claude-opus-5-5', wave: 0, task_title: 'Plan', turn: 3, max_turns: 6, step_context_tokens: 30_000, soft_cap: 120_000, hard_cap: 150_000, accounting_source: 'LIVE_STREAM_ESTIMATE', lifecycle_status: 'ACTIVE', current_action: 'planning', delta: { fresh_input_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1, output_tokens: 1 } } as never)
      await refuseOnce(req)
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator }))
    expect(readStop(run.result.reason).last).toMatchObject({ turn: 3, of: 8, run: LAST_RUN })
    expect(planDecision(run.board).reasons.map(text => readWhy(text).last?.turn)).toEqual([3, 3, 3])
    expect(lastCodes(run.result.reason)).toEqual(['PLAN_CHECK_DROPPED_LITERAL'])
  })
})

// ---------------------------------------------------------------------------------------------
// Round 4 (attempt 4: the MUST_SPLIT list renderer is deleted; the rest is pinned)

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
// eslint-disable-next-line no-control-regex
const HIDDEN_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/
const orchRow = (run: { board: { agent_ledger: { agent_run_id: string; lifecycle_status: string }[] } }) => run.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status
const BLOCKED_ORCH = (reason: string) => async (): Promise<Partial_> => ({ packet: { status: 'BLOCKED', reason } })

// P2-15 r4.
describe('the batch list is gone; a refusal is the literal last one', () => {
  // P2-15-r4-list.
  it('describeRefusal has no MUST_SPLIT list branch (a Map is just a value)', () => {
    const measured = { over_by: 5, measured_initial: 10, max_initial_allowed: 5 }
    const text = describeRefusal(new Map(['T1', 'T2', 'T3'].map(id => [id, measured] as const)))
    expect(text).not.toContain('MUST_SPLIT')
    expect(text).not.toContain('more)')
    expect(text).toMatch(/^ERROR: /)
  })

  // P2-15-r4-split.
  it('describeSplit names the task, overshoot, sizes and the biggest real file (never the framing)', () => {
    const breakdown = [{ spec: '(framing)' }, { spec: 'src/big.ts' }, { spec: 'src/other.ts' }]
    // Thousands separators, the sizes, and the first real file (not the framing); nothing after it.
    expect(readSplit(describeSplit('T1', { over_by: 1234, measured_initial: 5000, max_initial_allowed: 3766, largest_first_breakdown: breakdown }))).toEqual({ task: 'T1', overBy: '1,234', measured: '5,000', allowed: '3,766', largest: 'src/big.ts' })
    expect(describeSplit('T2', { largest_first_breakdown: [{ spec: '(framing)' }] })).toBe('T2 over budget')
    expect(readSplit(describeSplit('T3', { over_by: 1 }))).toEqual({ task: 'T3', overBy: '1' })
    expect(describeSplit('T4', { over_by: 'x', measured_initial: 1, largest_first_breakdown: 'nope' })).toBe('T4 over budget')
  })

  // P2-15-r4-id.
  it('a MUST_SPLIT measurement with no string task_id is still the last refusal (named `candidate`)', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...bigCand('T1'), task_id: undefined as never })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith({ 'src/big.ts': BIG }), mission(), new ScriptedTransport({ orchestrator }))
    expect(readStop(run.result.reason).last).toMatchObject(AT_TURN_1)
    const split = lastSplit(run.result.reason)
    expect(split.task).toBe('candidate')
    expect(split.overBy).toMatch(NUMBER)
  })

  // P2-15-r4-batch.
  it('a batched measure_task call reports exactly what the tool returned last (no list, no overwrite surprise)', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) await req.orchestrator?.measureTask({ ...bigCand(id) })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith({ 'src/big.ts': BIG }), mission(), new ScriptedTransport({ orchestrator }))
    const split = lastSplit(run.result.reason)
    expect(split.task).toBe('T5')
    expect(split.overBy).toMatch(NUMBER)
    expect(run.result.reason).not.toMatch(/more\)|T1|T2|T3|T4/)
  })
})

// P2-15 r4.
describe('safe text', () => {
  // P2-15-r4-text.
  it('no input renders as [object Object]; describeRefusal never throws', () => {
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

  // P2-15-r4-never.
  it('even a value whose getters throw is rendered, not thrown', () => {
    const angry = new Error('x')
    Object.defineProperty(angry, 'message', { get() { throw new Error('getter') } })
    const proxy = new Proxy({}, { get() { throw new Error('trap') }, getPrototypeOf() { throw new Error('trap') } })
    expect(describeRefusal(angry)).toBe('ERROR: Error')
    expect(() => describeRefusal(proxy)).not.toThrow()
    expect(describeRefusal(proxy)).toMatch(/^ERROR: /)
  })

  // P2-15-r4-text.
  it('a CswarmError whose pieces are hostile still renders (headline/message objects)', () => {
    const error = new CswarmError('PLAN_REJECTED', 'refused', [{ code: 7, message: 'T1 reads src/a.ts' }, { code: 'B', message: 'second' }])
    // A non-string code falls back to the error's own; the first message, then the count of the rest.
    expect(readRefusal(describeRefusal(error))).toEqual({ codes: ['PLAN_REJECTED', 'B'], issues: 2, first: 'T1 reads src/a.ts', more: 1 })
  })

  // P2-15-r4-first.
  it('a multi-issue refusal shows the FIRST issue message, not the last', () => {
    const error = new CswarmError('PLAN_REJECTED', 'refused', [{ code: 'A', message: 'first-message' }, { code: 'A', message: 'middle-message' }, { code: 'B', message: 'last-message' }])
    const text = describeRefusal(error)
    expect(readRefusal(text)).toEqual({ codes: ['A', 'B'], issues: 3, first: 'first-message', more: 2 })
    expect(text).not.toContain('last-message')
  })

  // P2-15-r4-surrogate.
  it('a cut never leaves a lone surrogate (reason cause cut at 160, issue message cut at 240)', { timeout: SLOW }, async () => {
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

  // P2-15-r4-controls.
  it('C0, C1, bidi overrides and line separators never reach the reason, the board or the wake-up', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const run = await runMission(repo, mission(), new ScriptedTransport({ orchestrator: BLOCKED_ORCH('a\u009bb\u202ec\u2066d\u2069e\u2028f\u0007g\u2029h\u007fi\u0085j\u202ak\u202dl') }))
    const reason = run.result.reason!
    expect(reason).not.toMatch(HIDDEN_CONTROLS)
    expect(reason).toContain('a b c d e f g h i j k l')
    expect(run.board.escalation?.reason).not.toMatch(HIDDEN_CONTROLS)
    // #232 review: the question ends with its re-run command on a fenced line of its own (the only line
    // breaks it holds, all the engine's own); the text before it is one clean line.
    const fence = `\n\`\`\`\n${planRerunCommand(repo.root)}\n\`\`\``
    const unfenced = (question: string | undefined): string => {
      expect(question?.endsWith(fence)).toBe(true)
      return (question ?? '').slice(0, -fence.length)
    }
    expect(unfenced(run.board.escalation?.question)).not.toMatch(HIDDEN_CONTROLS)
    expect(planDecision(run.board).reasons.join(' ')).not.toMatch(HIDDEN_CONTROLS)
    const asked = ofType(run.events, 'NEEDS_USER').at(-1)!
    expect(unfenced(asked.question)).not.toMatch(HIDDEN_CONTROLS)
    expect(asked.question).toContain('a b c d e f g h i j k l')
    expect(formatWakePrompt(asked, stateAfter(run.events), 'n0nce')).not.toMatch(/[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/)
  })
})

// P2-15 r4.
describe('pinned behaviours', () => {
  // P2-15-r4-cap.
  it('a soft-capped attempt\'s reason is cut at the planner bound and the stop at 500, even with a long refusal', { timeout: SLOW }, async () => {
    const longPath = `src/${'d'.repeat(120)}/${'e'.repeat(120)}/${'f'.repeat(60)}.ts`
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...cand('T1'), read_only_refs: [longPath], edit_targets: ['src/t1.ts'] })
      return { outcome: 'SOFT_CAPPED', packet: { status: 'PLANNING', decisions: [], next: 'retry' } }
    }
    const run = await runMission(repoWith({ [longPath]: BIG }), mission(), new ScriptedTransport({ orchestrator }))
    const reason = run.result.reason!
    expect(readStop(reason)).toMatchObject({ ...STOP, softCap: true, last: { turn: 1, of: 8, run: LAST_RUN } })
    const refusal = readRefusal(readStop(reason).last?.text)
    // The cut falls inside the long path, so the split itself is only checked up to its task id.
    expect([refusal.codes, refusal.first.split(' ')[0]]).toEqual([['MUST_SPLIT'], 'T1'])
    // Each attempt's reason is cut at exactly the planner bound; the stop carries the last one whole.
    const whys = planDecision(run.board).reasons.filter(text => !/^attempt \d+: /.test(text))
    expect(whys.map(text => [text.length, text.endsWith('…')])).toEqual(RUNS.map(() => [PLANNER_REASON_MAX_CHARS, true]))
    expect(reason.endsWith(whys.at(-1)!)).toBe(true)
    expect(reason.length).toBeLessThanOrEqual(500)
  })

  // P2-15-r4-guard.
  it('"ended without writing a plan" appears only when there is neither a cause nor a refusal', { timeout: SLOW }, async () => {
    const noRunner = 'no test runner'
    const withBlocked = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: BLOCKED_ORCH(noRunner) }))
    expect(readStop(withBlocked.result.reason)).toMatchObject({ cause: noRunner, noPlan: false })
    const turnLimited = new PatchedTransport({ orchestrator: async req => { await refuseOnce(req); return {} } }, result => ({ ...result, outcome: 'FAILED', error: 'Reached maximum number of turns (8)' }))
    const refused = await runMission(repoWith(), mission(), turnLimited)
    expect(readStop(refused.result.reason)).toMatchObject({ noPlan: false, last: AT_TURN_1 })
    const bare = new PatchedTransport({ orchestrator: () => ({}) }, result => ({ ...result, outcome: 'FAILED', error: 'Reached maximum number of turns (8)' }))
    const nothing = await runMission(repoWith(), mission(), bare)
    expect(readStop(nothing.result.reason)).toEqual({ ...STOP, run: LAST_RUN, used: 1, max: 8, noPlan: true })
  })

  // P2-15-r4-turns.
  it('only the exact SDK turn-limit text is "no cause"; another error naming "turns" is the cause', { timeout: SLOW }, async () => {
    const reset = 'the agent process crashed after 3 turns'
    const transport = new PatchedTransport({ orchestrator: () => ({}) }, result => ({ ...result, outcome: 'FAILED', error: reset }))
    const run = await runMission(repoWith(), mission(), transport)
    expect(readStop(run.result.reason)).toEqual({ ...STOP, run: LAST_RUN, used: 1, max: 8, cause: reset, noPlan: false })
  })

  // P2-15-r4-ledger.
  it('only a DONE unplanned row becomes FAILED; other statuses and a plan blocker are untouched', { timeout: SLOW }, async () => {
    const hard = await runMission(repoWith(), mission(), new ScriptedTransport({ orchestrator: () => ({ outcome: 'HARD_CAPPED', packet: { status: 'PLANNING' } }) }))
    expect(orchRow(hard)).toBe('HARD_CAPPED')
    const blocker = { code: 'MISSING_TICKET_SPEC' as const, reason: 'Tickets are not in the context.', missing_items: [] }
    const blocked = await runMission(repoWith(), mission(), new PatchedTransport({ orchestrator: () => ({}) }, result => ({ ...result, planBlocker: blocker })))
    expect(blocked.result.status).toBe('NEEDS_USER')
    expect(orchRow(blocked)).toBe('DONE')
  })

  // P2-15-r4-notes.
  it('a refused plan still records its PLAN_CHECK codes for telemetry', { timeout: SLOW }, async () => {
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

  // P2-15-r4-usage.
  it('the orchestrator\'s own AGENT_USAGE events reach the engine consumer unchanged', { timeout: SLOW }, async () => {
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
type Step = { turn: true } | { call: string; args: Record<string, unknown> | ((answers: string[]) => Record<string, unknown>) }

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
      const answers: string[] = []
      for (const step of steps) {
        if ('turn' in step) {
          id += 1
          yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `msg_${id}`, usage: { input_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } } }
          continue
        }
        const out = await tools.find(item => item.name === step.call)?.handler(typeof step.args === 'function' ? step.args(answers) : step.args, {})
        answers.push(out?.content.map(piece => piece.text).join('') ?? '')
      }
      await new Promise(resolve => setImmediate(resolve))
      yield { type: 'result', subtype: 'success', is_error: false, result: final, modelUsage: {} }
    })()) as unknown as SdkQueryFn
  return { query, factory }
}

// P2-15 r4.
describe('end to end on the real transport', () => {
  // P2-15-r4-e2e.
  it('turn 1 plain, turn 2 a MUST_SPLIT measure_task, turn 3 plain, no plan: usage events, board row, reason, wake-up', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/big.ts': BIG })
    const sdk = scriptedSdk([{ turn: true }, { turn: true }, { call: 'measure_task', args: { candidates: [bigCand('T1')] } }, { turn: true }], '{"status":"PLANNING"}')
    const transport = new SdkAgentTransport({ sdkQueryFn: sdk.query, mcpServerFactory: sdk.factory })
    const events: SwarmEvent[] = []
    const result = await engineFor(repo, transport, events).runMission(mission())
    const usage = ofType(events, 'AGENT_USAGE').filter(event => event.agent_run_id === 'orch-w1')
    expect(usage.length).toBeGreaterThanOrEqual(3)
    expect(usage.slice(0, 3).map(event => event.turn)).toEqual([1, 2, 3])
    expect(usage.every(event => event.role === 'orchestrator')).toBe(true)
    expect(result.status).toBe('NEEDS_USER')
    const reason = result.reason!
    expect(readStop(reason)).toEqual({ ...STOP, run: LAST_RUN, used: 3, max: 8, noPlan: false, last: { turn: 2, of: 8, run: LAST_RUN, text: expect.any(String) } })
    const split = lastSplit(reason)
    expect([split.task, split.largest, split.warning]).toEqual(['T1', 'src/big.ts', undefined])
    for (const size of [split.overBy, split.measured, split.allowed]) expect(size).toMatch(NUMBER)
    const board = readBoard(repo.root)
    expect(board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('FAILED')
    expect(board.escalation?.reason).toBe(reason)
    expect(planDecision(board).reasons.map(text => [readWhy(text).run, readWhy(text).last?.turn])).toEqual(RUNS.map(id => [id, 2]))
    const asked = ofType(events, 'NEEDS_USER').at(-1)!
    expect(asked.question).toBe(board.escalation?.question)
    const wake = formatWakePrompt(asked, stateAfter(events), 'n0nce').replace(/\s+/g, ' ')
    // turn, max turns, run, code, task
    expect(fieldsOf(/last refusal \(turn (\d+) of (\d+), ([\w-]+)\): (\w+): (T\d+) over by /, wake)).toEqual(['2', '8', LAST_RUN, 'MUST_SPLIT', 'T1'])
  })

  // v0.2 E7.3 (#63): a submit_plan reference refused before planning is the last refusal, in the attempts log and the board.
  it('a submit_plan reference refused for an edit after ADMIT is the PLAN_NEEDS_USER last refusal, logged and decided', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const t1 = cand('T1', { produces_proofs: ['PR-1'] })
    const sdk = scriptedSdk([
      { turn: true },
      { call: 'measure_task', args: { candidate: t1 } },
      { turn: true },
      { call: 'submit_plan', args: answers => ({ tasks: [{ task_id: 'T1', receipt_hash: /"receipt_hash":"(\w+)"/.exec(answers[0] ?? '')?.[1], contract: `${t1.contract} and more` }] }) },
      { turn: true },
    ], '{"status":"PLANNING"}')
    const transport = new SdkAgentTransport({ sdkQueryFn: sdk.query, mcpServerFactory: sdk.factory })
    const result = await engineFor(repo, transport, []).runMission(mission())
    expect(result.status).toBe('NEEDS_USER')
    expect(readStop(result.reason)).toMatchObject({ ...STOP, noPlan: false, last: { turn: 2, of: 8, run: LAST_RUN } })
    expect(lastCodes(result.reason)).toEqual(['PLAN_REFS_REFUSED'])
    const rows = readFileSync(join(repo.root, '.swarm', 'logs', 'orch-w1-attempts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { tool: string; refused: boolean; answer: string })
    expect(rows.map(row => [row.tool, row.refused])).toEqual([['measure_task', false], ['submit_plan', true]])
    expectNames(rows[1]!.answer, 'PLAN_REFS_REFUSED', 'PLAN_REF_UNMEASURED_FIELD', 'T1.contract')
    const decided = readBoard(repo.root).decisions.map(item => item.decision).filter(text => text.startsWith('PLAN_REFS_REFUSED: '))
    // One refusal per planning attempt, each the same edit after ADMIT.
    expect(decided).toHaveLength(PLANNER_MAX_ATTEMPTS)
    for (const row of decided) expect(fieldsOf(/^PLAN_REFS_REFUSED: (\w+)\.(\w+) (\w+)$/, row)).toEqual(['T1', 'contract', 'PLAN_REF_UNMEASURED_FIELD'])
  })

  // v0.2 E7.3 (#63): an ADMIT whose PLAN_RECEIPT cannot be written fails loudly, as a receipt-log failure.
  it('a PLAN_RECEIPT that cannot be written is refused as the receipt-log write, not as the measurement', { timeout: SLOW }, async () => {
    const repo = repoWith()
    // A file where the mission's receipt log directory belongs: the append cannot open its log.
    mkdirSync(join(repo.root, '.swarm', 'plan-receipts'), { recursive: true })
    writeFileSync(join(repo.root, '.swarm', 'plan-receipts', MISSION_ID), 'not a log\n')
    const sdk = scriptedSdk([{ turn: true }, { call: 'measure_task', args: { candidate: cand('T1', { produces_proofs: ['PR-1'] }) } }, { turn: true }], '{"status":"PLANNING"}')
    let sessions = 0
    const query = ((args: never) => { sessions += 1; return sdk.query(args) }) as SdkQueryFn
    const events: SwarmEvent[] = []
    const result = await engineFor(repo, new SdkAgentTransport({ sdkQueryFn: query, mcpServerFactory: sdk.factory }), events).runMission(mission())
    // The unreadable log's checkpoint is reported, not swallowed: one PROGRESS naming the attempt and the log path.
    expect(ofType(events, 'PROGRESS').filter(event => event.message.startsWith('orch-w1: ') && event.message.includes(join('plan-receipts', MISSION_ID)))).toHaveLength(1)
    // #232 review: the write failure is SYSTEMIC, so the planner activity parks NEEDS_USER after this one session.
    expect([result.status, sessions]).toEqual(['NEEDS_USER', 1])
    const decision = planDecision(readBoard(repo.root))
    expect(decision.reasons).toHaveLength(1)
    expect(fieldsOf(/^attempt (\d+): ([A-Z_]+): /, decision.reasons[0])).toEqual(['1', 'PLAN_RECEIPT_WRITE_FAILED'])
    expectNames(decision.reasons[0] ?? '', 'T1', 'PLAN_RECEIPT', 'ADMIT')
  })
})
