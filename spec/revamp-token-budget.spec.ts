// v0.2 E11.1 (#34) · workers are budgeted by tokens and wall-clock; the turn cap is a high backstop.
// A scripted SDK `query` honours the run's maxTurns the way the CLI does (an error_max_turns result once
// the turns run out). Every timer runs on a fake clock; no real CLI is spawned.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ErrorClass } from '../shared/errors'
import type { BudgetPolicy } from '../shared/schemas'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { agentActivityLimits } from '../supervisor/runtime/agent-activity'
import { loadPolicy } from '../supervisor/support'
import { SdkAgentTransport } from '../supervisor/transport'
import type { AgentTransport, AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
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

type Script = { turns: number; inputPerTurn: number; cacheReadPerTurn?: number; gapMs?: number; clock?: FakeClock }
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
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `msg-${n}`, usage: { input_tokens: script.inputPerTurn, cache_read_input_tokens: script.cacheReadPerTurn ?? 0, output_tokens: 5 } } } }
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

describe('E11.1 cache reads count toward the token budget', () => {
  it('a worker reading 99,000 cached and 1,000 fresh tokens a turn is stopped at turn 15', async () => {
    const seen: Seen = { yielded: 0 }
    const result = await runSonnet(scriptedWorker({ turns: 30, inputPerTurn: 1_000, cacheReadPerTurn: 99_000 }, seen))
    expect(result.activityStop?.code).toBe('ACTIVITY_TOKEN_BUDGET')
    expect(seen.yielded).toBe(15)
    expect(result.ledgerEntry.turns_completed).toBe(15)
  })
})

describe('E11.1 only worker roles are budgeted by the policy', () => {
  it('opus_orchestrator and opus_reviewer get no token budget and keep their 900 s and 600 s deadlines', () => {
    const base = loadPolicy().policy
    const policy: BudgetPolicy = { ...base, sonnet: { ...base.sonnet, maxWallSec: 60, maxTokens: 200_000 }, haiku: { ...base.haiku, maxWallSec: 30, maxTokens: 150_000 } }
    expect(agentActivityLimits('opus_orchestrator', policy)).toEqual({ deadlineMs: 900_000, idleMs: 300_000 })
    expect(agentActivityLimits('opus_reviewer', policy)).toEqual({ deadlineMs: 600_000, idleMs: 300_000 })
    expect(agentActivityLimits('sonnet_coder', policy)).toEqual({ deadlineMs: 60_000, idleMs: 180_000, maxTokens: 200_000 })
    expect(agentActivityLimits('haiku_grunt', policy)).toEqual({ deadlineMs: 30_000, idleMs: 120_000, maxTokens: 150_000 })
  })
})

describe('E11.1 until the in-task handoff (#35), a token-budget stop takes the turn-limit continuation', () => {
  const A = 'src/alpha.js'
  const B = 'src/beta.js'
  const VERIFY = `grep -q done ${A} && grep -q done ${B}`

  /** T1's first pass edits alpha, then its activity stops it at the token budget; the continuation finishes beta. */
  class TokenBudgeted implements AgentTransport {
    readonly inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [A, B], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'alpha' } as never]),
      worker: req => {
        const path = req.agentRunId.endsWith('-gatefix') ? B : A
        writeText(join(req.cwd, path), `${readFileSync(join(req.cwd, path), 'utf8')}export const done = 1\n`)
        if (req.agentRunId.endsWith('-gatefix')) return { packet: { status: 'DONE', files_changed: [A, B], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'done' } }
        return { outcome: 'ABORTED', finalText: '' }
      },
    })
    async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
      const result = await this.inner.runAgent(request)
      if (request.role !== 'sonnet_coder' || request.agentRunId.endsWith('-gatefix')) return result
      const message = `activity ${request.agentRunId} spent 1500075 tokens, its 1500000-token budget`
      return { ...result, outcome: 'ABORTED', error: `ACTIVITY_TOKEN_BUDGET: ${message}`, activityStop: { code: 'ACTIVITY_TOKEN_BUDGET', class: ErrorClass.TASK_FAULT, message } }
    }
  }

  it('the stopped worker gets exactly one continuation pass in its worktree and the mission completes', { timeout: SLOW }, async () => {
    const repo = repoWith({ [A]: 'export const a = 1\n', [B]: 'export const b = 1\n' })
    const transport = new TokenBudgeted()
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    const decisions = run.board.decisions.map(item => item.decision)
    expect(run.result.status, decisions.join('\n')).toBe('DONE')
    expect(transport.inner.ids().filter(id => id.startsWith('w1-T1'))).toEqual(['w1-T1', 'w1-T1-gatefix'])
    const continued = decisions.filter(item => item.startsWith('TURN_LIMIT_CONTINUATION w1-T1:'))
    expect(continued).toHaveLength(1)
    // It names the budget it stopped on, not a turn count it never reached.
    expect(continued[0]).toContain('token budget')
    expect(continued[0]).not.toContain('40 turns')
    expect(repo.git('show', `swarm/${run.board.mission.mission_id}:${A}`)).toContain('done')
    expect(repo.git('show', `swarm/${run.board.mission.mission_id}:${B}`)).toContain('done')
  })
})
