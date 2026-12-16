// v0.2 E11.1 (#34) · workers are budgeted by tokens and wall-clock; the turn cap is a high backstop.
// A scripted SDK `query` honours the run's maxTurns the way the CLI does (an error_max_turns result once
// the turns run out). Every timer runs on a fake clock; no real CLI is spawned.

import { afterAll, describe, expect, it } from 'vitest'
import { ErrorClass } from '../shared/errors'
import type { BudgetPolicy } from '../shared/schemas'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { loadPolicy } from '../supervisor/support'
import { SdkAgentTransport } from '../supervisor/transport'
import type { AgentTransportResult } from '../supervisor/transport'
import { repoWith } from './engine-fixtures'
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

type Script = { turns: number; inputPerTurn: number; gapMs?: number; clock?: FakeClock }
type Seen = { maxTurns?: number; yielded: number }

/**
 * A worker that needs `turns` model requests, each `inputPerTurn` fresh input tokens and 5 output tokens,
 * then answers DONE. Like the CLI, it ends with error_max_turns when options.maxTurns runs out first.
 */
function scriptedWorker(script: Script, seen: Seen) {
  return ((args: { options: { maxTurns?: number } }) => {
    seen.maxTurns = args.options.maxTurns
    const limit = args.options.maxTurns ?? Number.POSITIVE_INFINITY
    return (async function* () {
      for (let n = 1; n <= script.turns; n++) {
        if (n > limit) {
          yield { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: n - 1, result: '', modelUsage: {} }
          return
        }
        if (script.gapMs !== undefined && script.clock !== undefined) await script.clock.sleep(script.gapMs)
        seen.yielded = n
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `msg-${n}`, usage: { input_tokens: script.inputPerTurn, output_tokens: 5 } } } }
      }
      const packet = { status: 'DONE', files_changed: [], verify: { cmd: 'true', exit_code: 0, passed: true, summary: 'ok' }, notes: '' }
      yield { type: 'result', subtype: 'success', is_error: false, num_turns: script.turns, result: JSON.stringify(packet), modelUsage: {} }
    })()
  }) as never
}

function runSonnet(sdkQueryFn: never, options: { clock?: FakeClock; policy?: BudgetPolicy } = {}): Promise<AgentTransportResult> {
  const repo = repoWith()
  const transport = new SdkAgentTransport({
    sdkQueryFn,
    ...(options.clock === undefined ? {} : { activityClock: options.clock }),
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    mcpServerFactory: () => ({ type: 'sdk', name: 'cswarm-tools', instance: {} }) as never,
  })
  return transport.runAgent({
    role: 'sonnet_coder',
    agentRunId: 'w1-T1',
    ledgerRole: 'worker',
    missionId: 'token-budget',
    wave: 1,
    taskId: 'T1',
    taskTitle: 'budget probe',
    prompt: { tier: 'sonnet', model: 'claude-sonnet-5-5', effort: 'medium', systemPrompt: 'x', userMessage: 'y' } as never,
    repoRoot: repo.root,
    cwd: repo.root,
  })
}

describe('E11.1 the turn cap is a backstop', () => {
  it('a scripted Sonnet worker that needs 12 turns within its token budget completes', async () => {
    const seen: Seen = { yielded: 0 }
    const result = await runSonnet(scriptedWorker({ turns: 12, inputPerTurn: 1_000 }, seen))
    expect(result.outcome).toBe('COMPLETED')
    expect(result.activityStop).toBeUndefined()
    expect(seen.yielded).toBe(12)
    expect(seen.maxTurns).toBe(40)
    expect(result.ledgerEntry.turns_completed).toBe(12)
    expect(result.packet).toMatchObject({ status: 'DONE' })
  })
})

describe('E11.1 the token budget stops a worker with a checkpoint', () => {
  it('a Sonnet worker spending 100,005 tokens a turn is stopped at turn 15 (1,500,000 budget), not on turn 8', async () => {
    const seen: Seen = { yielded: 0 }
    const result = await runSonnet(scriptedWorker({ turns: 30, inputPerTurn: 100_000 }, seen))
    expect(result.outcome).toBe('ABORTED')
    expect(result.activityStop?.code).toBe('ACTIVITY_TOKEN_BUDGET')
    expect(result.activityStop?.class).toBe(ErrorClass.TASK_FAULT)
    expect(result.error).toMatch(/^ACTIVITY_TOKEN_BUDGET: /)
    // It ran past the old 8-turn cap and stopped on the turn that reached the budget.
    expect(seen.yielded).toBe(15)
    // The checkpoint: the partial-result record of what streamed before the stop.
    expect(result.ledgerEntry.accounting_source).toBe('PARTIAL_ON_ABORT')
    expect(result.ledgerEntry.lifecycle_status).toBe('ABORTED')
    expect(result.ledgerEntry.turns_completed).toBe(15)
    expect(result.ledgerEntry.total_tokens).toBe(1_500_075)
  })
})

describe('E11.1 the wall-clock budget is the tier policy maxWallSec', () => {
  it('with sonnet.maxWallSec 120 a worker is still running at 119,999 ms and stopped at 120,000 ms', async () => {
    const clock = new FakeClock()
    const base = loadPolicy().policy
    const policy: BudgetPolicy = { ...base, sonnet: { ...base.sonnet, maxWallSec: 120 } }
    const seen: Seen = { yielded: 0 }
    let settled = false
    const pending = runSonnet(scriptedWorker({ turns: 30, inputPerTurn: 1_000, gapMs: 30_000, clock }, seen), { clock, policy }).finally(() => {
      settled = true
    })
    await clock.advance(119_999)
    expect(settled).toBe(false)
    await clock.advance(1)
    expect(settled).toBe(true)
    const result = await pending
    expect(result.outcome).toBe('ABORTED')
    expect(result.activityStop?.code).toBe('ACTIVITY_TIMEOUT')
    expect(result.ledgerEntry.accounting_source).toBe('PARTIAL_ON_ABORT')
  })
})
