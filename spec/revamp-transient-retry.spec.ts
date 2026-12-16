// v0.2 E3.3 (#19) · transient model errors are retried (design §3.3, audit F11): a 429, 529, overloaded or
// network failure starts the run again after a backoff instead of ending it RATE_LIMITED; once every
// attempt failed so, the run fails MODEL_RETRIES_EXHAUSTED (a TASK_FAULT, re-runnable), never a BLOCKED
// mission stop. A usage window is not retried here. Scripted chaos-style faults, a virtual clock, no model.

import { afterAll, describe, expect, it } from 'vitest'

import { ErrorClass, classOfCode } from '../shared/errors'
import type { BoardState } from '../shared/schemas'
import { MODEL_TRANSIENT_RETRY } from '../supervisor/runtime/agent-activity'
import { runScout } from '../supervisor/scout-runner'
import type { SdkQueryFn } from '../supervisor/scout-runner'
import { runAgentWithRetry } from '../supervisor/transport'
import type { AgentTransport, AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import type { AgentRole } from '../supervisor/prompts'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, ofType, planVia, repoWith, runMission } from './engine-fixtures'
import { cleanupTemp, expectFailure, forbidNetwork } from './helpers'
import { CHAOS_ERROR_TEXT, ChaosTransport, VirtualClock } from './support/chaos-transport'
import type { ChaosFault } from './support/chaos-transport'

forbidNetwork()
afterAll(() => cleanupTemp())

const KIND: Record<AgentRole, 'orchestrator' | 'worker' | 'reviewer'> = { opus_orchestrator: 'orchestrator', haiku_grunt: 'worker', sonnet_coder: 'worker', opus_reviewer: 'reviewer' }

/**
 * Scripted faults: the first `times` calls of each run of `role` draw `fault` from a ChaosTransport set
 * to always fault (Infinity: every call); every other call is the healthy base.
 */
class FaultFirst implements AgentTransport {
  readonly calls: string[] = []
  private readonly chaos: ChaosTransport
  private readonly counts = new Map<string, number>()

  constructor(
    private readonly base: AgentTransport,
    private readonly role: 'worker' | 'reviewer',
    fault: ChaosFault,
    private readonly times: number,
  ) {
    this.chaos = new ChaosTransport({ seed: 19, rates: { [role]: { [fault]: 1 } }, base })
  }

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    this.calls.push(request.agentRunId)
    if (KIND[request.role] !== this.role) return this.base.runAgent(request)
    const nth = (this.counts.get(request.agentRunId) ?? 0) + 1
    this.counts.set(request.agentRunId, nth)
    return nth <= this.times ? this.chaos.runAgent(request) : this.base.runAgent(request)
  }

  callsOf(runId: string): number {
    return this.calls.filter(id => id === runId).length
  }
}

function oneTask(transport: (base: ScriptedTransport) => AgentTransport) {
  const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
  const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]
  const base = new ScriptedTransport({ orchestrator: req => planVia(req, cands) })
  return { repo, mission: missionOf(anchorOf(['OC-1'], [])), transport: transport(base) }
}

const workerRunOf = (board: BoardState): string => board.agent_ledger.find(entry => entry.role === 'worker' && !/-try\d+$/.test(entry.agent_run_id))?.agent_run_id ?? ''
const codeOf = (reason: string | undefined): string => (reason ?? '').split(':')[0] ?? ''

function requestOf(role: AgentRole, agentRunId: string): AgentTransportRequest {
  return { role, agentRunId, ledgerRole: 'worker', missionId: 'retry', wave: 1, taskId: 'T1', taskTitle: agentRunId, prompt: { tier: 'sonnet', model: 'claude-sonnet-5-5', effort: 'low', systemPrompt: 's', userMessage: 'u' } as never, repoRoot: '/nonexistent', cwd: '/nonexistent' } as AgentTransportRequest
}

/** A transport whose nth call of any run answers `script(n)` (a FAILED result with that error text, or COMPLETED). */
function scripted(script: (n: number) => string | undefined | Error): AgentTransport & { n: number } {
  const base = new ScriptedTransport({ worker: () => ({ packet: { status: 'DONE' } }) })
  const transport = {
    n: 0,
    async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
      transport.n++
      const step = script(transport.n)
      if (step instanceof Error) throw step
      const result = await base.runAgent(request)
      return step === undefined ? result : { ...result, outcome: 'FAILED', error: step }
    },
  }
  return transport
}

describe('runAgentWithRetry: the TRANSIENT retry policy of one agent run', () => {
  it('a 429 followed by success completes, with one extra attempt and the failed one reported', async () => {
    const transport = scripted(n => (n === 1 ? CHAOS_ERROR_TEXT.rate_limit_429 : undefined))
    const seen: Array<{ attempt: number; class: string; rule: string }> = []
    const clock = new VirtualClock()
    const result = await runAgentWithRetry(transport, requestOf('sonnet_coder', 'w1-T1'), { clock, onRetry: previous => void seen.push({ attempt: previous.attempt, class: previous.failure.class, rule: previous.failure.rule }) })
    expect(result.outcome).toBe('COMPLETED')
    expect(result.attempts).toBe(2)
    expect(result.retriesExhausted).toBeUndefined()
    expect(transport.n).toBe(2)
    expect(seen).toEqual([{ attempt: 1, class: ErrorClass.TRANSIENT, rule: 'rate_limit' }])
  })

  it('a 529 on every attempt comes back as the last FAILED result, marked exhausted after maxAttempts', async () => {
    const transport = scripted(() => CHAOS_ERROR_TEXT.overloaded_529)
    const result = await runAgentWithRetry(transport, requestOf('opus_reviewer', 'review-w1'), { clock: new VirtualClock() })
    expect(transport.n).toBe(MODEL_TRANSIENT_RETRY.maxAttempts)
    expect(result).toMatchObject({ outcome: 'FAILED', attempts: MODEL_TRANSIENT_RETRY.maxAttempts, retriesExhausted: true })
  })

  it('a network error thrown on every attempt is MODEL_RETRIES_EXHAUSTED, a TASK_FAULT', async () => {
    const transport = scripted(() => new Error(CHAOS_ERROR_TEXT.network_error))
    await expectFailure(runAgentWithRetry(transport, requestOf('sonnet_coder', 'w1-T2'), { clock: new VirtualClock() }), 'MODEL_RETRIES_EXHAUSTED', ErrorClass.TASK_FAULT)
    expect(transport.n).toBe(MODEL_TRANSIENT_RETRY.maxAttempts)
    expect(classOfCode('MODEL_RETRIES_EXHAUSTED')).toBe(ErrorClass.TASK_FAULT)
  })

  it('a usage window and a non-transient failure are not retried', async () => {
    for (const text of ['Claude AI usage limit reached|1767225600', 'the agent process crashed']) {
      const transport = scripted(() => text)
      const result = await runAgentWithRetry(transport, requestOf('sonnet_coder', 'w1-T3'), { clock: new VirtualClock() })
      expect(transport.n).toBe(1)
      expect(result.outcome).toBe('FAILED')
      expect(result.attempts).toBeUndefined()
    }
  })
})

describe('the engine retries a transient model error instead of ending the run', () => {
  it('a worker 429 then success completes the task, with the failed attempt on the ledger and a MODEL_RETRY decision', { timeout: SLOW }, async () => {
    let chaos: FaultFirst | undefined
    const { repo, mission, transport } = oneTask(base => (chaos = new FaultFirst(base, 'worker', 'rate_limit_429', 1)))
    const { result, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('DONE')
    expect(board.tasks.T1?.status).toBe('DONE')
    const runId = workerRunOf(board)
    expect(chaos?.callsOf(runId)).toBe(2)
    expect(board.agent_ledger.find(entry => entry.agent_run_id === `${runId}-try1`)).toMatchObject({ role: 'worker', lifecycle_status: 'FAILED' })
    expect(board.decisions.filter(item => item.decision.startsWith(`MODEL_RETRY ${runId}:`))).toHaveLength(1)
  })

  it('a worker 429 on every attempt fails the task MODEL_RETRIES_EXHAUSTED, re-runnable, never BLOCKED', { timeout: SLOW }, async () => {
    let chaos: FaultFirst | undefined
    const { repo, mission, transport } = oneTask(base => (chaos = new FaultFirst(base, 'worker', 'rate_limit_429', Infinity)))
    const { result, events, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('FAILED')
    expect(codeOf(result.reason)).toBe('MODEL_RETRIES_EXHAUSTED')
    // The terminal event carries the run's code; the board says FAILED (re-runnable), not BLOCKED.
    expect(ofType(events, 'BLOCKED').map(event => event.code)).toEqual(['MODEL_RETRIES_EXHAUSTED'])
    expect(board.tasks.T1?.status).toBe('FAILED')
    expect(chaos?.callsOf(workerRunOf(board))).toBe(MODEL_TRANSIENT_RETRY.maxAttempts)
  })

  it('a reviewer 529 on every attempt fails the run MODEL_RETRIES_EXHAUSTED, never BLOCKED', { timeout: SLOW }, async () => {
    const { repo, mission, transport } = oneTask(base => new FaultFirst(base, 'reviewer', 'overloaded_529', Infinity))
    const { result, events, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('FAILED')
    expect(codeOf(result.reason)).toBe('MODEL_RETRIES_EXHAUSTED')
    // The terminal event carries the run's code; the board says FAILED (re-runnable), not BLOCKED.
    expect(ofType(events, 'BLOCKED').map(event => event.code)).toEqual(['MODEL_RETRIES_EXHAUSTED'])
    expect(board.agent_ledger.filter(entry => entry.role === 'reviewer' && /-try\d+$/.test(entry.agent_run_id))).toHaveLength(MODEL_TRANSIENT_RETRY.maxAttempts - 1)
  })
})

describe('the scout retries a transient model error', () => {
  it('a scout whose first query throws a 429 answers on its second attempt', async () => {
    const repo = repoWith()
    let calls = 0
    const report = { answer: 'src/index.ts', relevant_files: ['src/index.ts'], existing_patterns: [], unknowns: [] }
    const sdkQueryFn = (() => {
      calls++
      const first = calls === 1
      return (async function* () {
        if (first) throw new Error(CHAOS_ERROR_TEXT.rate_limit_429)
        yield { type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: JSON.stringify(report), modelUsage: {} }
      })()
    }) as unknown as SdkQueryFn
    const result = await runScout({ repoRoot: repo.root, question: 'Where is the index?', scoutRunId: 'scout-retry', sdkQueryFn, retry: { clock: new VirtualClock() }, mcpServerFactory: () => ({ type: 'sdk', name: 'scout', instance: {} }) as never })
    expect(calls).toBe(2)
    expect(result).toMatchObject({ ok: true, attempts: 2 })
  })
})
