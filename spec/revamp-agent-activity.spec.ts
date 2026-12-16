// v0.2 E3.2 (#18) · the agent activity (design §3.3): a scripted SDK stream that stalls is aborted after
// its role's idle window, a run past its role's deadline is aborted, and both settle as ABORTED with a
// partial-result record, classed TRANSIENT. Every timer runs on a fake clock; no real CLI is spawned.

import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ErrorClass } from '../shared/errors'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { AGENT_CLOCK_BUDGET_SEC, AGENT_STREAM_IDLE_SEC, SCOUT_STREAM_IDLE_SEC, runAgentActivity, untilAborted } from '../supervisor/runtime/agent-activity'
import { runScout } from '../supervisor/scout-runner'
import type { ScoutResult } from '../supervisor/scout-runner'
import { SdkAgentTransport, classifyAgentResult } from '../supervisor/transport'
import type { AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import type { SwarmEngine } from '../supervisor/swarm-engine'
import type { TaskPacket } from '../shared/schemas'
import { SLOW, ScriptedTransport, anchorOf, cand, engineFor, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

forbidNetwork()
afterAll(() => cleanupTemp())

type Timer = { at: number; seq: number; resolve: () => void }

/** A manual clock: sleeps resolve only when `advance` moves time past them, in time order. */
class FakeClock implements ActivityClock {
  private t = 0
  private seq = 0
  private timers: Timer[] = []

  now(): number {
    return this.t
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      const timer: Timer = { at: this.t + ms, seq: this.seq++, resolve }
      this.timers.push(timer)
      signal?.addEventListener('abort', () => {
        this.timers = this.timers.filter(t => t !== timer)
        reject(signal.reason)
      }, { once: true })
    })
  }

  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    for (;;) {
      await settle()
      const due = this.timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
      if (due === undefined) break
      this.timers = this.timers.filter(t => t !== due)
      this.t = due.at
      due.resolve()
    }
    this.t = end
    await settle()
  }
}

const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
const never = new Promise<never>(() => {})

function messageStart(n: number): Record<string, unknown> {
  return { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `msg-${n}`, usage: { input_tokens: 1_000, output_tokens: 5 } } } }
}

/** A scripted SDK `query`: yields `count` message_start events (each after `gapMs` on the clock), then hangs forever. */
function scriptedQuery(clock: FakeClock, count: number, gapMs: number, seen: { hung: boolean; abort?: AbortController }) {
  return ((args: { options: { abortController?: AbortController } }) => {
    seen.abort = args.options.abortController
    return (async function* () {
      for (let n = 1; n <= count; n++) {
        if (gapMs > 0) await clock.sleep(gapMs)
        yield messageStart(n)
      }
      seen.hung = true
      await never
    })()
  }) as never
}

function runWorker(clock: FakeClock, sdkQueryFn: never): Promise<AgentTransportResult> {
  const repo = repoWith()
  const transport = new SdkAgentTransport({ sdkQueryFn, activityClock: clock, mcpServerFactory: () => ({ type: 'sdk', name: 'cswarm-tools', instance: {} }) as never })
  return transport.runAgent({
    role: 'haiku_grunt',
    agentRunId: 'w1-T1',
    ledgerRole: 'worker',
    missionId: 'agent-activity',
    wave: 1,
    taskId: 'T1',
    taskTitle: 'stall probe',
    prompt: { tier: 'haiku', model: 'claude-haiku-5-5', effort: 'low', systemPrompt: 'x', userMessage: 'y' } as never,
    repoRoot: repo.root,
    cwd: repo.root,
  })
}

async function until(clock: FakeClock, ready: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ready(); i++) await clock.advance(0)
  expect(ready()).toBe(true)
}

describe('E3.2 SdkAgentTransport: stream idle timeout', () => {
  it('a stream that hangs after 3 messages is aborted once the idle window lapses, with a partial TRANSIENT record', async () => {
    const clock = new FakeClock()
    const seen: { hung: boolean; abort?: AbortController } = { hung: false }
    let settled = false
    const pending = runWorker(clock, scriptedQuery(clock, 3, 0, seen)).finally(() => {
      settled = true
    })
    await until(clock, () => seen.hung)
    const idleMs = AGENT_STREAM_IDLE_SEC.haiku_grunt * 1000
    await clock.advance(idleMs - 1)
    expect(settled).toBe(false)
    await clock.advance(1)
    expect(settled).toBe(true)
    const result = await pending
    expect(result.outcome).toBe('ABORTED')
    expect(result.activityStop?.code).toBe('ACTIVITY_IDLE')
    expect(result.activityStop?.class).toBe(ErrorClass.TRANSIENT)
    expect(classifyAgentResult(result)?.class).toBe(ErrorClass.TRANSIENT)
    // The SDK's own controller is aborted, so the real CLI child would be killed too.
    expect(seen.abort?.signal.aborted).toBe(true)
    // The partial-result record keeps what streamed before the stall.
    expect(result.ledgerEntry.accounting_source).toBe('PARTIAL_ON_ABORT')
    expect(result.ledgerEntry.lifecycle_status).toBe('ABORTED')
    expect(result.ledgerEntry.turns_completed).toBe(3)
    expect(result.ledgerEntry.total_tokens).toBeGreaterThan(0)
  })
})

describe('E3.2 SdkAgentTransport: hard wall-clock deadline', () => {
  it('a stream that never idles is aborted at the role deadline (AGENT_CLOCK_BUDGET_SEC) as TRANSIENT', async () => {
    const clock = new FakeClock()
    const deadlineMs = AGENT_CLOCK_BUDGET_SEC.haiku_grunt * 1000
    const gapMs = (AGENT_STREAM_IDLE_SEC.haiku_grunt * 1000) / 2
    const seen: { hung: boolean; abort?: AbortController } = { hung: false }
    let settled = false
    // Enough messages, each inside the idle window, to outlast the deadline.
    const pending = runWorker(clock, scriptedQuery(clock, Math.ceil(deadlineMs / gapMs) + 4, gapMs, seen)).finally(() => {
      settled = true
    })
    await clock.advance(deadlineMs - 1)
    expect(settled).toBe(false)
    await clock.advance(1)
    expect(settled).toBe(true)
    const result = await pending
    expect(seen.hung).toBe(false)
    expect(result.outcome).toBe('ABORTED')
    expect(result.activityStop?.code).toBe('ACTIVITY_TIMEOUT')
    expect(classifyAgentResult(result)?.class).toBe(ErrorClass.TRANSIENT)
    expect(result.ledgerEntry.accounting_source).toBe('PARTIAL_ON_ABORT')
  })
})

describe('E3.2 runScout: stream idle timeout', () => {
  it('a scout stream that hangs is aborted after its idle window as SCOUT_ABORTED (TRANSIENT)', async () => {
    const clock = new FakeClock()
    const seen: { hung: boolean; abort?: AbortController } = { hung: false }
    let settled = false
    const repo = repoWith()
    const pending = runScout({ repoRoot: repo.root, question: 'Where is the index?', sdkQueryFn: scriptedQuery(clock, 2, 0, seen), activityClock: clock, mcpServerFactory: () => ({ type: 'sdk', name: 'scout', instance: {} }) as never }).finally(() => {
      settled = true
    })
    await until(clock, () => seen.hung)
    await clock.advance(SCOUT_STREAM_IDLE_SEC * 1000 - 1)
    expect(settled).toBe(false)
    await clock.advance(1)
    const result = (await pending) as Extract<ScoutResult, { ok: false }>
    expect(result.ok).toBe(false)
    expect(result.code).toBe('SCOUT_ABORTED')
    expect(result.message.split(':')[0]).toBe('ACTIVITY_IDLE')
    expect(result.ledgerEntry.accounting_source).toBe('PARTIAL_ON_ABORT')
    expect(seen.abort?.signal.aborted).toBe(true)
  })
})

describe('E3.2 runAgentActivity and untilAborted', () => {
  it('a tool call in flight keeps the idle window open; the stream stall after it does not', async () => {
    const clock = new FakeClock()
    const idleMs = 1_000
    let toolDone = false
    let abortedDuringTool: boolean | undefined
    let settled = false
    const pending = runAgentActivity({ key: 'probe', deadlineMs: 100_000, idleMs, clock }, async ctx => {
      await ctx.keepAlive(async () => {
        await clock.sleep(idleMs * 5)
        toolDone = true
      })
      abortedDuringTool = ctx.signal.aborted
      if (!ctx.signal.aborted) await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }))
      return 'partial'
    }).finally(() => {
      settled = true
    })
    await clock.advance(idleMs * 5)
    expect(toolDone).toBe(true)
    expect(abortedDuringTool).toBe(false)
    expect(settled).toBe(false)
    await clock.advance(idleMs)
    const result = await pending
    expect(result.value).toBe('partial')
    expect(result.stopped?.code).toBe('ACTIVITY_IDLE')
  })

  it('W3-D1: a tool call spanning past the deadline pauses it; the model time past the deadline still stops the run', async () => {
    const clock = new FakeClock()
    const deadlineMs = 10_000
    const idleMs = 1_000
    const toolMs = 3 * deadlineMs
    let toolDone = false
    let settled = false
    const modelFor = async (ms: number, ctx: { signal: AbortSignal; heartbeat(): void }): Promise<void> => {
      for (let at = 0; at < ms && !ctx.signal.aborted; at += 500) {
        await clock.sleep(500, ctx.signal).catch(() => undefined)
        ctx.heartbeat()
      }
    }
    const pending = runAgentActivity({ key: 'probe', deadlineMs, idleMs, clock }, async ctx => {
      await modelFor(4_000, ctx)
      await ctx.keepAlive(async () => {
        await clock.sleep(toolMs)
        toolDone = true
      })
      await modelFor(Number.MAX_SAFE_INTEGER, ctx)
      return 'partial'
    }).finally(() => {
      settled = true
    })
    // 4s of model time, then a tool call three deadlines long: the run is still going.
    await clock.advance(4_000 + toolMs)
    expect(toolDone).toBe(true)
    expect(settled).toBe(false)
    // 6s more model time reaches the 10s deadline; one ms short of it the run is still going.
    await clock.advance(6_000 - 1)
    expect(settled).toBe(false)
    await clock.advance(1)
    const result = await pending
    expect(result.stopped?.code).toBe('ACTIVITY_TIMEOUT')
    expect(result.stopped?.class).toBe(ErrorClass.TRANSIENT)
    expect(result.value).toBe('partial')
  })

  it('a throw from the body is rethrown, not turned into a stop', async () => {
    const clock = new FakeClock()
    const boom = new Error('boom')
    await expect(runAgentActivity({ key: 'probe', deadlineMs: 1_000, idleMs: 100, clock }, async () => Promise.reject(boom))).rejects.toBe(boom)
  })

  it('untilAborted leaves a stalled iterator at once when the signal aborts', async () => {
    const controller = new AbortController()
    const stalled: AsyncIterable<number> = { [Symbol.asyncIterator]: () => ({ next: () => never }) }
    const seen: number[] = []
    const loop = (async () => {
      for await (const value of untilAborted(stalled, controller.signal)) seen.push(value)
      return 'left'
    })()
    await settle()
    controller.abort()
    expect(await loop).toBe('left')
    expect(seen).toEqual([])
  })
})

describe('E3.2 engine: an activity stop fails the task, it is not a user abort', () => {
  const STOP = { code: 'ACTIVITY_IDLE' as const, class: ErrorClass.TRANSIENT, message: 'no stream message for 180000ms' }
  const done = (path: string) => ({ packet: { status: 'DONE', files_changed: [path], verify: { cmd: 'true', exit_code: 0, passed: true, summary: 'ok' }, notes: '' } })

  it('a worker stopped by its idle window ends the run FAILED with ACTIVITY_IDLE, and the run can be re-run', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    let stall = true
    const inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
      worker: req => {
        if (stall) return { outcome: 'ABORTED' }
        writeText(join(req.cwd, 'src/a.js'), `export const a = 'done ${(req.task as TaskPacket).task_id}'\n`)
        return done('src/a.js') as never
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest): Promise<AgentTransportResult> => {
      const result = await inner.runAgent(request)
      return stall && request.role === 'sonnet_coder' ? { ...result, activityStop: STOP } : result
    } }
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }]))
    const first = await runMission(repo, mission, transport)
    expect(first.result.status).toBe('FAILED')
    expect(first.board.status).toBe('FAILED')
    expect(first.result.reason?.split(':')[0]).toBe('ACTIVITY_IDLE')
    expect(first.board.tasks.T1?.status).toBe('FAILED')
    stall = false
    const second = await engineFor(repo, transport, []).rerunFailed()
    expect(second.status, second.board.escalation?.reason).toBe('DONE')
    expect(second.board.agent_ledger.map(entry => entry.agent_run_id)).toEqual(expect.arrayContaining(['w1-T1', 'w1-T1-rerun1']))
  })

  it('a user abort (the engine controller aborted) still ends the run ABORTED, even with an activity stop', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    let engine: SwarmEngine | undefined
    const inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
      worker: () => {
        engine?.abort()
        return { outcome: 'ABORTED' }
      },
    })
    const transport = { runAgent: async (request: AgentTransportRequest): Promise<AgentTransportResult> => {
      const result = await inner.runAgent(request)
      return request.role === 'sonnet_coder' ? { ...result, activityStop: STOP } : result
    } }
    engine = engineFor(repo, transport, [])
    const result = await engine.runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(result.status).toBe('ABORTED')
  })
})
