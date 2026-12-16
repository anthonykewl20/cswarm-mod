// v0.2 E3.3 (#19) · transient model errors are retried (design §3.3, audit F11): a 429, 529, overloaded or
// network failure starts the run again after a backoff instead of ending it RATE_LIMITED; once every
// attempt failed so, the run fails MODEL_RETRIES_EXHAUSTED (a TASK_FAULT: FAILED, not a BLOCKED mission
// stop; a planner that failed so ends the run before any wave). A retried task attempt starts from the
// worktree as it was before the run. A usage window is not retried here. Scripted faults, virtual clocks, no model.

import { afterAll, describe, expect, it } from 'vitest'

import { ErrorClass, classOfCode } from '../shared/errors'
import type { BoardState } from '../shared/schemas'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { runScout } from '../supervisor/scout-runner'
import type { SdkQueryFn } from '../supervisor/scout-runner'
import { git } from '../supervisor/support'
import { SdkAgentTransport, runAgentWithRetry } from '../supervisor/transport'
import type { AgentTransport, AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import type { AgentRole } from '../supervisor/prompts'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, missionOf, ofType, planVia, repoWith, reviewPacket, runMission } from './engine-fixtures'
import { cleanupTemp, expectFailure, forbidNetwork } from './helpers'
import { CHAOS_ERROR_TEXT, ChaosTransport, VirtualClock } from './support/chaos-transport'
import type { ChaosFault } from './support/chaos-transport'

forbidNetwork()
afterAll(() => cleanupTemp())

const isWorker = (request: AgentTransportRequest): boolean => request.role === 'haiku_grunt' || request.role === 'sonnet_coder'
const isReviewer = (request: AgentTransportRequest): boolean => request.role === 'opus_reviewer' && !request.agentRunId.endsWith('-repair')
const isPlanner = (request: AgentTransportRequest): boolean => request.role === 'opus_orchestrator'
const isRepair = (request: AgentTransportRequest): boolean => request.agentRunId.endsWith('-repair')

/**
 * Scripted faults: the first `times` calls of each run `match` picks draw `fault` from a ChaosTransport
 * set to always fault (Infinity: every call), or throw a network error ('throw'); every other call is
 * the healthy base.
 */
class FaultFirst implements AgentTransport {
  readonly calls: string[] = []
  /** The calls `match` picked. */
  matched = 0
  private readonly chaos: ChaosTransport
  private readonly counts = new Map<string, number>()

  constructor(
    private readonly base: AgentTransport,
    private readonly match: (request: AgentTransportRequest) => boolean,
    private readonly fault: ChaosFault | 'throw',
    private readonly times: number,
  ) {
    const always = { [fault === 'throw' ? 'network_error' : fault]: 1 }
    this.chaos = new ChaosTransport({ seed: 19, rates: { orchestrator: always, worker: always, reviewer: always }, base })
  }

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    this.calls.push(request.agentRunId)
    if (!this.match(request)) return this.base.runAgent(request)
    this.matched++
    const nth = (this.counts.get(request.agentRunId) ?? 0) + 1
    this.counts.set(request.agentRunId, nth)
    if (nth > this.times) return this.base.runAgent(request)
    if (this.fault === 'throw') throw new Error(CHAOS_ERROR_TEXT.network_error)
    return this.chaos.runAgent(request)
  }

  callsOf(runId: string): number {
    return this.calls.filter(id => id === runId).length
  }
}

function oneTask(transport: (base: ScriptedTransport) => AgentTransport, reviewer?: ConstructorParameters<typeof ScriptedTransport>[0]['reviewer']) {
  const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
  const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]
  const base = new ScriptedTransport({ orchestrator: req => planVia(req, cands), ...(reviewer === undefined ? {} : { reviewer }) })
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

/**
 * A clock that holds each attempt's own deadline (the activity's MAX_TIMER_MS, never due) until its
 * signal aborts and records every other sleep (the backoffs), which end at once. `onBackoff` runs as
 * a backoff starts; a backoff whose signal is aborted by then rejects.
 */
class BackoffClock implements ActivityClock {
  readonly backoffs: number[] = []
  private t = 0

  constructor(private readonly onBackoff: () => void = () => {}) {}

  now(): number {
    return this.t
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const deadline = ms >= 2_147_483_647
    if (!deadline) {
      this.backoffs.push(ms)
      this.onBackoff()
    }
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) return reject(signal.reason)
      if (!deadline) {
        this.t += ms
        return resolve()
      }
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
}

/** An SDK `query` whose nth call ends on the result `results(n)` (a CLI error result, or a success). */
function resultQuery(results: (n: number) => Record<string, unknown>): SdkQueryFn & { n: number } {
  const query = Object.assign(
    () => {
      query.n++
      const result = results(query.n)
      return (async function* () {
        yield { type: 'result', num_turns: 1, modelUsage: {}, ...result }
      })()
    },
    { n: 0 },
  )
  return query as unknown as SdkQueryFn & { n: number }
}

const errorResult = (text: string): Record<string, unknown> => ({ subtype: 'success', is_error: true, result: text })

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

  it('a 529 on every attempt comes back as the last FAILED result, marked exhausted after 4 attempts', async () => {
    const transport = scripted(() => CHAOS_ERROR_TEXT.overloaded_529)
    const result = await runAgentWithRetry(transport, requestOf('opus_reviewer', 'review-w1'), { clock: new VirtualClock() })
    expect(transport.n).toBe(4)
    expect(result).toMatchObject({ outcome: 'FAILED', attempts: 4, retriesExhausted: true })
  })

  it('a network error thrown on every attempt is MODEL_RETRIES_EXHAUSTED, a TASK_FAULT', async () => {
    const transport = scripted(() => new Error(CHAOS_ERROR_TEXT.network_error))
    await expectFailure(runAgentWithRetry(transport, requestOf('sonnet_coder', 'w1-T2'), { clock: new VirtualClock() }), 'MODEL_RETRIES_EXHAUSTED', ErrorClass.TASK_FAULT)
    expect(transport.n).toBe(4)
    expect(classOfCode('MODEL_RETRIES_EXHAUSTED')).toBe(ErrorClass.TASK_FAULT)
  })

  it('backs off 2500, 5000 and 10000 ms between the 4 attempts with a fixed random of 0.5', async () => {
    const transport = scripted(() => CHAOS_ERROR_TEXT.overloaded_529)
    const clock = new BackoffClock()
    const result = await runAgentWithRetry(transport, requestOf('sonnet_coder', 'w1-T4'), { clock, random: () => 0.5 })
    expect(clock.backoffs).toEqual([2500, 5000, 10000])
    expect(transport.n).toBe(4)
    expect(result.retriesExhausted).toBe(true)
  })

  it('an abort during a backoff starts no further attempt; the cancelled run keeps its one failed attempt', async () => {
    const transport = scripted(() => CHAOS_ERROR_TEXT.rate_limit_429)
    const controller = new AbortController()
    const clock = new BackoffClock(() => controller.abort('ABORTED'))
    const result = await runAgentWithRetry(transport, { ...requestOf('sonnet_coder', 'w1-T5'), signal: controller.signal }, { clock, random: () => 0.5 })
    expect(transport.n).toBe(1)
    expect(clock.backoffs).toEqual([2500])
    expect(result.outcome).toBe('FAILED')
    expect(result.attempts).toBeUndefined()
    expect(result.retriesExhausted).toBeUndefined()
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
    const { repo, mission, transport } = oneTask(base => (chaos = new FaultFirst(base, isWorker, 'rate_limit_429', 1)))
    const { result, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('DONE')
    expect(board.tasks.T1?.status).toBe('DONE')
    const runId = workerRunOf(board)
    expect(chaos?.callsOf(runId)).toBe(2)
    expect(board.agent_ledger.find(entry => entry.agent_run_id === `${runId}-try1`)).toMatchObject({ role: 'worker', lifecycle_status: 'FAILED' })
    expect(board.decisions.filter(item => item.decision.startsWith(`MODEL_RETRY ${runId}:`))).toHaveLength(1)
  })

  it('a worker 429 on every attempt fails the task MODEL_RETRIES_EXHAUSTED, FAILED, never BLOCKED', { timeout: SLOW }, async () => {
    let chaos: FaultFirst | undefined
    const { repo, mission, transport } = oneTask(base => (chaos = new FaultFirst(base, isWorker, 'rate_limit_429', Infinity)))
    const { result, events, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('FAILED')
    expect(codeOf(result.reason)).toBe('MODEL_RETRIES_EXHAUSTED')
    // The terminal event carries the run's code; the board says FAILED (re-runnable), not BLOCKED.
    expect(ofType(events, 'BLOCKED').map(event => event.code)).toEqual(['MODEL_RETRIES_EXHAUSTED'])
    expect(board.tasks.T1?.status).toBe('FAILED')
    expect(chaos?.callsOf(workerRunOf(board))).toBe(4)
  })

  it('a reviewer 529 on every attempt fails the run MODEL_RETRIES_EXHAUSTED, never BLOCKED', { timeout: SLOW }, async () => {
    const { repo, mission, transport } = oneTask(base => new FaultFirst(base, isReviewer, 'overloaded_529', Infinity))
    const { result, events, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('FAILED')
    expect(codeOf(result.reason)).toBe('MODEL_RETRIES_EXHAUSTED')
    // The terminal event carries the run's code; the board says FAILED (re-runnable), not BLOCKED.
    expect(ofType(events, 'BLOCKED').map(event => event.code)).toEqual(['MODEL_RETRIES_EXHAUSTED'])
    expect(board.agent_ledger.filter(entry => entry.role === 'reviewer' && /-try\d+$/.test(entry.agent_run_id))).toHaveLength(3)
  })
})

describe('the engine: retries start clean, and every exhaustion path ends FAILED', () => {
  it('a worker whose edits landed before a transient break is retried from a clean worktree: the marker lands once', { timeout: SLOW }, async () => {
    let chaos: FaultFirst | undefined
    const { repo, mission, transport } = oneTask(base => (chaos = new FaultFirst(base, isWorker, 'partial_result', 1)))
    const { result, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('DONE')
    expect(chaos?.callsOf(workerRunOf(board))).toBe(2)
    const staged = git(repo.root, ['show', `swarm/${MISSION_ID}:src/a.ts`]).stdout.toString('utf8')
    expect(staged.match(/marker_T1/g)).toHaveLength(1)
  })

  it('a planner 529 then success plans and completes the mission', { timeout: SLOW }, async () => {
    let chaos: FaultFirst | undefined
    const { repo, mission, transport } = oneTask(base => (chaos = new FaultFirst(base, isPlanner, 'overloaded_529', 1)))
    const { result, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('DONE')
    expect(board.tasks.T1?.status).toBe('DONE')
    const planner = chaos?.calls[0] ?? ''
    expect(board.agent_ledger.find(entry => entry.agent_run_id === `${planner}-try1`)).toMatchObject({ lifecycle_status: 'FAILED' })
    expect(board.decisions.filter(item => item.decision.startsWith(`MODEL_RETRY ${planner}:`))).toHaveLength(1)
  })

  it('a planner 529 on every attempt ends the run FAILED MODEL_RETRIES_EXHAUSTED, not BLOCKED', { timeout: SLOW }, async () => {
    let chaos: FaultFirst | undefined
    const { repo, mission, transport } = oneTask(base => (chaos = new FaultFirst(base, isPlanner, 'overloaded_529', Infinity)))
    const { result } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('FAILED')
    expect(codeOf(result.reason)).toBe('MODEL_RETRIES_EXHAUSTED')
    expect(chaos?.matched).toBe(4)
  })

  it('a review repair 529 on every attempt ends the run FAILED MODEL_RETRIES_EXHAUSTED', { timeout: SLOW }, async () => {
    let chaos: FaultFirst | undefined
    const { repo, mission, transport } = oneTask(
      base => (chaos = new FaultFirst(base, isRepair, 'overloaded_529', Infinity)),
      req => ({ packet: { ...reviewPacket(req, 'PASS'), invariant_matrix: [] } }),
    )
    const { result } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('FAILED')
    expect(codeOf(result.reason)).toBe('MODEL_RETRIES_EXHAUSTED')
    expect(chaos?.matched).toBe(4)
  })

  it('a worker that throws a network error on every attempt fails FAILED MODEL_RETRIES_EXHAUSTED, not WORKER_ERROR', { timeout: SLOW }, async () => {
    let chaos: FaultFirst | undefined
    const { repo, mission, transport } = oneTask(base => (chaos = new FaultFirst(base, isWorker, 'throw', Infinity)))
    const { result, events, board } = await runMission(repo, mission, transport, { modelRetry: { clock: new VirtualClock() } })
    expect(result.status).toBe('FAILED')
    expect(codeOf(result.reason)).toBe('MODEL_RETRIES_EXHAUSTED')
    expect(ofType(events, 'BLOCKED').map(event => event.code)).toEqual(['MODEL_RETRIES_EXHAUSTED'])
    expect(board.tasks.T1?.status).toBe('FAILED')
    expect(chaos?.callsOf(workerRunOf(board))).toBe(4)
  })
})

describe('SdkAgentTransport: a CLI error result with transient text is the run error', () => {
  const transportOf = (sdkQueryFn: SdkQueryFn): SdkAgentTransport => new SdkAgentTransport({ sdkQueryFn: sdkQueryFn as never, activityClock: new VirtualClock(), mcpServerFactory: () => ({ type: 'sdk', name: 'cswarm-tools', instance: {} }) as never })
  const workerRequest = (): AgentTransportRequest => {
    const repo = repoWith()
    return { ...requestOf('sonnet_coder', 'w1-T1'), repoRoot: repo.root, cwd: repo.root }
  }

  it('a 529 error result sets error to its text, so the run is FAILED TRANSIENT', async () => {
    const result = await transportOf(resultQuery(() => errorResult(CHAOS_ERROR_TEXT.overloaded_529))).runAgent(workerRequest())
    expect(result.outcome).toBe('FAILED')
    expect(result.error).toBe(CHAOS_ERROR_TEXT.overloaded_529)
  })

  it('a 429 error result is retried, and the second attempt completes', async () => {
    const query = resultQuery(n => (n === 1 ? errorResult(CHAOS_ERROR_TEXT.rate_limit_429) : { subtype: 'success', is_error: false, result: JSON.stringify({ status: 'DONE' }) }))
    const result = await runAgentWithRetry(transportOf(query), workerRequest(), { clock: new VirtualClock() })
    expect(query.n).toBe(2)
    expect(result.outcome).toBe('COMPLETED')
    expect(result.attempts).toBe(2)
  })
})

describe('the scout retries a transient model error', () => {
  it('a scout whose first run ends on a 429 error result answers on its second attempt', async () => {
    const repo = repoWith()
    const report = { answer: 'src/index.ts', relevant_files: ['src/index.ts'], existing_patterns: [], unknowns: [] }
    const query = resultQuery(n => (n === 1 ? errorResult(CHAOS_ERROR_TEXT.rate_limit_429) : { subtype: 'success', is_error: false, result: JSON.stringify(report) }))
    const result = await runScout({ repoRoot: repo.root, question: 'Where is the index?', scoutRunId: 'scout-result-retry', sdkQueryFn: query, retry: { clock: new VirtualClock() }, mcpServerFactory: () => ({ type: 'sdk', name: 'scout', instance: {} }) as never })
    expect(query.n).toBe(2)
    expect(result).toMatchObject({ ok: true, attempts: 2 })
  })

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
