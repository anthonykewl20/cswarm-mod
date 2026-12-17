// v0.2 E7.14 (#232, design §3.3/§3.6, audit F21): the engine plans through the planner activity. K
// attempts that run out of turns end the run NEEDS_USER PLAN_NEEDS_USER with each attempt's reasons,
// never a BLOCKED PLAN_NOT_WRITTEN stop, and --rerun-failed plans again from the PLAN_RECEIPT
// checkpoint: the re-run's first orchestrator is a continuation that holds the receipts already admitted.
import { execFileSync, spawnSync } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { readBoard } from '../supervisor/board-store'
import { readPlanReceipts } from '../supervisor/plan-waves'
import { PLANNER_MAX_ATTEMPTS } from '../supervisor/planner/activity'
import { main } from '../supervisor/cli'
import { PLAN_NEEDS_USER_DECISION } from '../supervisor/swarm-engine'
import { PLUGIN_ROOT } from '../supervisor/support'
import type { SwarmEvent } from '../shared/schemas'
import { WAKE_NEXT_STEP, WAKE_NEXT_STEP_PLAN_RERUN, formatWakePrompt, initialUiState, reduceUiState } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import type { AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, engineFor, missionOf, ofType, planVia, repoWith } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, textOfBytes } from './helpers'

forbidNetwork()
afterAll(cleanupTemp)

const T1 = () => cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })

/** Orchestrator calls listed in `exhausted` (1-based) admit T1 and then run out of turns; the others plan T1. */
class TurnLimitedTransport extends ScriptedTransport {
  constructor(private readonly exhausted: ReadonlySet<number>) {
    super({
      orchestrator: async (req: AgentTransportRequest, nth: number): Promise<Partial_> => {
        if (!exhausted.has(nth)) return planVia(req, [T1()])
        await req.orchestrator?.measureTask({ ...T1() })
        return {}
      },
    })
  }
  override async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    const result = await super.runAgent(request)
    const nth = this.calls.filter(call => call.role === 'opus_orchestrator').length
    return request.role === 'opus_orchestrator' && this.exhausted.has(nth) ? { ...result, outcome: 'FAILED', error: 'Reached maximum number of turns (8)' } : result
  }
  orchestrators(): AgentTransportRequest[] {
    return this.calls.filter(call => call.role === 'opus_orchestrator')
  }
}

/** The `<KEY>: <json>` line of a prompt, parsed; throws when the prompt has no such line. */
function jsonLine(prompt: string, key: string): unknown {
  const line = prompt.split('\n').find(item => item.startsWith(`${key}: `))
  if (line === undefined) throw new Error(`no ${key} line`)
  return JSON.parse(line.slice(key.length + 2))
}
/** The MODE line's kind and the run it continues (undefined for INITIAL_PLANNING). */
function modeOf(prompt: string): [string | undefined, string | undefined] {
  const match = /^MODE: (INITIAL_PLANNING|CONTINUATION)(?: of ([\w-]+), (which ended without a plan|retired at its context soft cap))?/m.exec(prompt)
  if (match === null) throw new Error('no MODE line')
  return [match[1], match[2] === undefined ? undefined : `${match[2]}/${match[3] === 'which ended without a plan' ? 'NO_PLAN' : 'SOFT_CAP'}`]
}

describe('engine planning goes through the planner activity (#232)', () => {
  it('K turn-exhausted attempts end NEEDS_USER PLAN_NEEDS_USER with each attempt as a reason, and --rerun-failed resumes from the checkpoint to DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const transport = new TurnLimitedTransport(new Set([1, 2, 3]))
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }]))
    const events: Parameters<typeof engineFor>[2] = []

    const first = await engineFor(repo, transport, events).runMission(mission)
    expect([first.status, first.reason?.split(': ').slice(0, 2)]).toEqual(['NEEDS_USER', ['PLAN_NEEDS_USER', 'orch-w1']])
    expect(transport.ids()).toEqual(['orch-w1', 'orch-w1-cont', 'orch-w1-cont2'])
    expect(ofType(events, 'BLOCKED')).toHaveLength(0)
    expect(ofType(events, 'NEEDS_USER').map(event => event.question?.split(': ')[0])).toEqual([PLAN_NEEDS_USER_DECISION])
    const stopped = readBoard(repo.root)
    expect([stopped.status, stopped.escalation?.reason.split(':')[0]]).toEqual(['NEEDS_USER', 'PLAN_NEEDS_USER'])
    const decisions = stopped.decisions.filter(decision => decision.decision.startsWith(`${PLAN_NEEDS_USER_DECISION} `))
    expect(decisions).toHaveLength(1)
    const stop = JSON.parse(decisions[0]!.decision.slice(PLAN_NEEDS_USER_DECISION.length + 1)) as { from: string; attempts: number; reasons: string[] }
    expect([stop.from, stop.attempts]).toEqual(['orch-w1', PLANNER_MAX_ATTEMPTS])
    // Each EXHAUSTED attempt is its turn marker, then that session's own reason naming its run.
    expect(stop.reasons.map(reason => /^(?:attempt (\d): ran out of turns|([\w-]+) used (\d+)\/(\d+) turns)/.exec(reason)?.slice(1).filter(Boolean))).toEqual([
      ['1'], ['orch-w1', '1', '8'], ['2'], ['orch-w1-cont', '1', '8'], ['3'], ['orch-w1-cont2', '1', '8'],
    ])
    // Attempts 2 and 3 continue from attempt 1's admitted T1 receipt; the run kept every receipt on disk.
    const admitted = readPlanReceipts(repo.root, MISSION_ID).filter(item => item.run_id === stopped.run_id)
    expect(admitted.map(item => [item.task_id, item.agent_run_id])).toEqual([['T1', 'orch-w1'], ['T1', 'orch-w1-cont'], ['T1', 'orch-w1-cont2']])
    const hash = admitted[0]!.receipt_hash
    expect(transport.orchestrators().map(call => modeOf(call.prompt.userMessage))).toEqual([
      ['INITIAL_PLANNING', undefined], ['CONTINUATION', 'orch-w1/NO_PLAN'], ['CONTINUATION', 'orch-w1-cont/NO_PLAN'],
    ])
    expect(workersOf(transport)).toEqual([])

    const second = await engineFor(repo, transport, events).rerunFailed()
    expect([second.status, second.reason]).toEqual(['DONE', undefined])
    // The re-run plans once, as a continuation holding the admitted T1 receipt, then runs T1 under its re-run ids.
    expect(transport.ids().slice(3)).toEqual(['orch-w1-rerun1', 'w1-T1-rerun1', 'reviewer-w1'])
    const resumed = transport.orchestrators()[3]!.prompt.userMessage
    expect(modeOf(resumed)).toEqual(['CONTINUATION', 'orch-w1-cont2/NO_PLAN'])
    expect((jsonLine(resumed, 'ADMITTED_RECEIPTS') as { task_id: string; receipt_hash: string }[]).map(item => [item.task_id, item.receipt_hash])).toEqual([['T1', hash]])
    expect(readBoard(repo.root).status).toBe('DONE')
  })

  // #232 review: `run --rerun-failed` (and the mod's terminal command) go through resume(), which must
  // send a planning stop to the re-run rather than to the planned-board replay (BOARD_NOT_PLANNED).
  // The wake-up's fenced command, parsed by a real shell from a repo path with a space, `$`, `!` and a
  // backtick, is the exact argv; run through the CLI it re-runs the stop to DONE, as `resume` does.
  it.each(['wake-up command', 'resume'])('the CLI `%s` re-runs a planning stop to DONE', { timeout: SLOW }, async how => {
    const made = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const root = join(dirname(made.root), `${basename(made.root)} a$HOME!b\`c`)
    renameSync(made.root, root)
    try {
      const repo = { ...made, root }
      const transport = new TurnLimitedTransport(new Set([1, 2, 3]))
      const events: SwarmEvent[] = []
      const first = await engineFor(repo, transport, events).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
      expect(first.status).toBe('NEEDS_USER')
      let state: SwarmUiState = { ...initialUiState(false), phase: 'STARTING' }
      for (const event of events) state = reduceUiState(state, { type: 'SWARM_EVENT', event })
      const wake = formatWakePrompt(ofType(events, 'NEEDS_USER')[0]!, state, 'n0nce').split('\n')
      const fence = wake.indexOf('```')
      expect(wake[fence + 2]).toBe('```')
      const parsed = spawnSync('sh', ['-c', `set -- ${wake[fence + 1]}; printf '%s\\n' "$@"`], { encoding: 'utf8' })
      const words = parsed.stdout.split('\n').slice(0, -1)
      expect(words).toEqual(['node', join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs'), 'run', '--repo', root, '--rerun-failed'])
      // The Next step is the re-run, never a reset.
      const flat = wake.join(' ').replace(/\s+/g, ' ')
      expect([flat.includes(WAKE_NEXT_STEP_PLAN_RERUN), flat.includes(WAKE_NEXT_STEP)]).toEqual([true, false])
      const argv = how === 'resume' ? ['resume', '--repo', root] : words.slice(2)
      const lines: string[] = []
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => (lines.push(String(chunk)), true))
      let code: number
      try {
        code = await main([...argv, '--offline-fallback'], { transport, cacheStaggerMs: 0, handleSignals: false })
      } finally {
        out.mockRestore()
      }
      const results = lines.join('').split('\n').filter(line => line.startsWith('{"result"')).map(line => (JSON.parse(line) as { result: unknown }).result)
      expect([code, results]).toEqual([0, [{ status: 'DONE' }]])
      expect(transport.ids().slice(3)).toEqual(['orch-w1-rerun1', 'w1-T1-rerun1', 'reviewer-w1'])
      expect(readBoard(root).status).toBe('DONE')
    } finally {
      renameSync(root, made.root)
    }
  })

  // #232 review: an attempt is one session under one run id. A timed-out attempt is never re-run by
  // the activity's transient retry (which would reuse orch-w1); the next attempt is a continuation.
  it('a planning attempt past its deadline is not retried under the same run id: the next attempt continues it', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest, nth: number): Promise<Partial_> => {
        if (nth > 1) return planVia(req, [T1()])
        // The first session hangs until the activity's deadline aborts it. The deadline also bounds the
        // second attempt, so it is wide enough for a planning turn on a loaded machine.
        await new Promise(resolve => req.signal?.addEventListener('abort', resolve, { once: true }))
        return { outcome: 'ABORTED' }
      },
    })
    const result = await engineFor(repo, transport, [], { planningAttemptTimeoutMs: 5_000 }).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect([result.status, result.reason]).toEqual(['DONE', undefined])
    const orchestrators = transport.ids().filter(id => id.startsWith('orch-'))
    expect(orchestrators).toEqual(['orch-w1', 'orch-w1-cont'])
  })

  // #232 review: a MUST_SPLIT re-plan before wave 1 (the staging head moved after planning) plans
  // under ids of its own, is never offered initial planning's receipts, and its stop says no wave merged.
  it('a wave-1 re-plan runs as orch-w1-split, offered none of orch-w1\'s own receipts, and its stop is worded for no merged wave', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/big.ts': textOfBytes(2_000), 'src/a.ts': 'export const a = 0\n' })
    const t1 = cand('T1', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts'], produces_proofs: ['PR-1'] })
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest, nth: number): Promise<Partial_> => {
        if (nth > 1) return {}
        // Initial planning also admits T9, which it does not plan: its receipt belongs to orch-w1 only.
        await req.orchestrator?.measureTask({ ...cand('T9', { edit_targets: ['src/a.ts'] }) })
        const planned = await planVia(req, [t1])
        // src/big.ts grows on the staging branch after planning, so wave 1's receipt refresh finds T1 oversized.
        const staging = join(repo.root, '.swarm', 'wt', '_staging')
        writeFileSync(join(staging, 'src/big.ts'), textOfBytes(600_000))
        execFileSync('git', ['-C', staging, 'commit', '-qam', 'grow big.ts'])
        return planned
      },
    })
    const events: SwarmEvent[] = []
    const result = await engineFor(repo, transport, events).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect([result.status, result.reason?.split(': ').slice(0, 2)]).toEqual(['NEEDS_USER', ['PLAN_NEEDS_USER', 'orch-w1-split']])
    expect(transport.ids()).toEqual(['orch-w1', 'orch-w1-split', 'orch-w1-split-cont', 'orch-w1-split-cont2'])
    expect(readPlanReceipts(repo.root, MISSION_ID).filter(item => item.task_id === 'T9').map(item => item.agent_run_id)).toEqual(['orch-w1'])
    // Each re-plan continuation is offered the remaining T1 (by its packet's receipt), never orch-w1's T9.
    const offered = transport.calls.filter(call => call.role === 'opus_orchestrator').slice(2).map(call => (jsonLine(call.prompt.userMessage, 'ADMITTED_RECEIPTS') as { task_id: string }[]).map(item => item.task_id))
    expect(offered).toEqual([['T1'], ['T1']])
    expect(readBoard(repo.root).wave_number).toBe(0)
    const question = ofType(events, 'NEEDS_USER')[0]?.question ?? ''
    expect([question.includes('merged waves'), question.includes('--rerun-failed')]).toEqual([false, false])
  })

  it('a planning stop is re-run once: a second --rerun-failed after the re-run planned is refused', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const transport = new TurnLimitedTransport(new Set([1, 2, 3, 4, 5, 6]))
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }]))
    const first = await engineFor(repo, transport, []).runMission(mission)
    expect(first.status).toBe('NEEDS_USER')
    const second = await engineFor(repo, transport, []).rerunFailed()
    expect([second.status, second.reason?.split(': ').slice(0, 2)]).toEqual(['NEEDS_USER', ['PLAN_NEEDS_USER', 'orch-w1-rerun1']])
    expect(transport.ids().slice(3)).toEqual(['orch-w1-rerun1', 'orch-w1-rerun1-cont', 'orch-w1-rerun1-cont2'])
    await expect(engineFor(repo, transport, []).rerunFailed()).rejects.toMatchObject({ code: 'RERUN_NOT_ALLOWED' })
    expect(transport.ids()).toHaveLength(6)
    expect(readBoard(repo.root).status).toBe('NEEDS_USER')
  })
})

function workersOf(transport: ScriptedTransport): string[] {
  return transport.calls.filter(call => call.role !== 'opus_orchestrator').map(call => call.agentRunId)
}
