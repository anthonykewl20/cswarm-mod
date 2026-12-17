// Phase 8 regressions: the postWorkerGate crash on a long verify_cmd, validation details in
// errors, clean task states and guaranteed telemetry on a gate error, RATE_LIMITED, and the
// event-driven prompt-cache warm-up barrier. Offline: scripted agents, real git, no model.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { CURRENT_ACTION_MAX_CHARS, clampCurrentAction, validateBoardState } from '../shared/schemas'
import type { AgentUsageEvent, TaskPacket } from '../shared/schemas'
import { CswarmError, isUsageWindowText, messageOf } from '../supervisor/support'
import { agentCwdOf, buildAgentChildEnv } from '../supervisor/transport'
import type { AgentTransportRequest } from '../supervisor/transport'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, ofType, planVia, repoWith, runMission } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { engineFor } from './engine-fixtures'
import { oneShot } from './helpers'
import { readBoard } from '../supervisor/board-store'
import type { SwarmEvent } from '../shared/schemas'

/** A real 500-char `node -e` verify_cmd, with a newline-free padding comment. */
function longNodeVerify(path: string, marker: string): string {
  const head = `node -e "const s=require('fs').readFileSync('${path}','utf8');if(!s.includes('${marker}'))process.exit(1);/*`
  const tail = `*/"`
  return `${head}${'x'.repeat(500 - head.length - tail.length)}${tail}`
}

/** The latest row of every attempt (a provisional row is superseded by its wave's final one). */
function telemetryRows(root: string): Record<string, unknown>[] {
  const path = join(root, '.swarm', 'telemetry', 'outcomes.jsonl')
  if (!existsSync(path)) return []
  const latest = new Map<string, Record<string, unknown>>()
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    const row = JSON.parse(line) as Record<string, unknown>
    if (row.record_kind === 'mission') continue // v0.1.16 P1-9: mission-level terminal rows are not attempts
    latest.set(String(row.record_id), row)
  }
  return [...latest.values()]
}

function usageOf(request: AgentTransportRequest): AgentUsageEvent {
  return {
    type: 'AGENT_USAGE',
    at: new Date().toISOString(),
    mission_id: request.missionId,
    agent_run_id: request.agentRunId,
    role: request.ledgerRole,
    tier: request.prompt.tier,
    primary_model: request.prompt.model,
    wave: request.wave,
    ...(request.taskId === undefined ? {} : { task_id: request.taskId }),
    task_title: request.taskTitle,
    turn: 1,
    ...(request.maxTurns === undefined ? {} : { max_turns: request.maxTurns }),
    step_context_tokens: 5_000,
    soft_cap: 120_000,
    hard_cap: 150_000,
    accounting_source: 'LIVE_STREAM_ESTIMATE',
    lifecycle_status: 'ACTIVE',
    delta: { fresh_input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 4_900, output_tokens: 1 },
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

describe('clampCurrentAction', () => {
  it('flattens control characters and cuts a >400-char verify_cmd to the board limit with an ellipsis', () => {
    const cmd = `verifying: ${longNodeVerify('todo-store.mjs', 'done')}\n\tand\r\nmore`
    expect(cmd.length).toBeGreaterThan(400)
    const clamped = clampCurrentAction(cmd)
    expect(clamped.length).toBeLessThanOrEqual(CURRENT_ACTION_MAX_CHARS)
    expect(CURRENT_ACTION_MAX_CHARS).toBe(120)
    expect(clamped.endsWith('…')).toBe(true)
    // eslint-disable-next-line no-control-regex
    expect(clamped).not.toMatch(/[\x00-\x1f\x7f]/)
    expect(clamped.startsWith('verifying: node -e "const s=')).toBe(true)
    expect(clampCurrentAction('editing a.ts')).toBe('editing a.ts')
    expect(clampCurrentAction('  a\n\nb  ')).toBe('a b')
    expect(clampCurrentAction('')).toBe('')
  })
})

describe('CswarmError and messageOf keep validation details', () => {
  it('formats field errors into the message', () => {
    const detail = '$.tasks["T1-store"].current_action: 326 chars exceeds the 120-char limit'
    const error = new CswarmError('INVALID_BOARD_STATE', 'refusing to write an invalid board', [detail])
    expect(error.message).toBe(`refusing to write an invalid board: ${detail}`)
    expect(error.headline).toBe('refusing to write an invalid board')
    expect(messageOf(error)).toBe(`refusing to write an invalid board: ${detail}`)
    const many = new CswarmError('X', 'bad', ['a', 'b', 'c', 'd', 'e'])
    expect(many.message).toBe('bad: a; b; c (+2 more)')
    expect(new CswarmError('X', 'no details').message).toBe('no details')
    expect(new CswarmError('X', 'empty', []).message).toBe('empty')
    const plain = Object.assign(new Error('refusing'), { details: ['$.x: wrong'] })
    expect(messageOf(plain)).toBe('refusing: $.x: wrong')
    expect(messageOf('text')).toBe('text')
  })
})

describe('rate-limit detection', () => {
  // v0.2 (#19): only a usage window is terminal here; a 429, 529 or overloaded error is TRANSIENT and retried.
  it('recognizes subscription usage windows only', () => {
    for (const text of ["You've hit your 5-hour limit", 'usage limit reached']) expect(isUsageWindowText(text)).toBe(true)
    for (const text of ['429 Too Many Requests', 'rate_limit_error', 'Overloaded', 'verify exited 1', 'ENOENT', undefined, '']) expect(isUsageWindowText(text)).toBe(false)
  })
})

describe('shared agent cwd', () => {
  it('is one git-free directory under .swarm/cache for every agent of a repo', () => {
    expect(agentCwdOf('/r')).toBe('/r/.swarm/cache/agent-cwd')
    const env = buildAgentChildEnv('/r', { HOME: '/h', CLAUDE_CODE_ENTRYPOINT: 'cli' })
    expect(env).toEqual({ HOME: '/h', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1', GIT_CEILING_DIRECTORIES: '/r/.swarm/cache' })
  })
})

describe('postWorkerGate with a 500-char node -e verify_cmd', () => {
  it('commits, merges and logs telemetry for every worker', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const verifyA = longNodeVerify('src/a.ts', 'done T1')
    const verifyB = longNodeVerify('src/b.ts', 'done T2')
    expect(verifyA.length).toBe(500)
    const mission = missionOf(anchorOf(['OC-1', 'OC-2'], [{ id: 'PR-1', cmd: 'true' }]))
    const cands = [
      cand('T1', { edit_targets: ['src/a.ts'], verify_cmd: verifyA, produces_proofs: ['PR-1'] }),
      cand('T2', { edit_targets: ['src/b.ts'], verify_cmd: verifyB, satisfies_outcomes: ['OC-2'] }),
    ]
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands) })
    const { result, events, board } = await runMission(repo, mission, transport)
    expect(ofType(events, 'BLOCKED')).toEqual([])
    expect(result.status).toBe('DONE')
    expect(Object.values(board.tasks).map(task => task.status)).toEqual(['DONE', 'DONE'])
    expect(board.completed_commits).toHaveLength(2)
    expect(repo.git('show', `swarm/${MISSION_ID}:src/a.ts`)).toContain('done T1')
    expect(repo.git('show', `swarm/${MISSION_ID}:src/b.ts`)).toContain('done T2')
    // The verifying action reached the UI, clamped.
    const verifying = ofType(events, 'PROGRESS').filter(event => event.task?.status === 'VERIFYING' && event.task.current_action.startsWith('verifying: node -e'))
    expect(verifying.length).toBeGreaterThan(0)
    for (const event of verifying) expect(event.task?.current_action.length).toBeLessThanOrEqual(120)
    const rows = telemetryRows(repo.root)
    expect(rows.map(row => row.task_id).sort()).toEqual(['T1', 'T2'])
    expect(rows.every(row => (row.actual as { verify_exit: number }).verify_exit === 0)).toBe(true)
  })
})

describe('a gate error mid-wave', () => {
  it('leaves no ACTIVE task on the BLOCKED board, keeps the field error, and still records telemetry', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const mission = missionOf(anchorOf(['OC-1', 'OC-2'], []))
    const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.ts'], satisfies_outcomes: ['OC-2'] })]
    // #21: git no longer blocks the event loop, so an instant T2 could pass its own gates before T1's
    // stop lands. T2 stays in flight until it is cancelled (8 s cap), so the race is not left to timing.
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, cands),
      worker: async req => {
        if ((req.task as TaskPacket).task_id === 'T2') {
          await new Promise<void>(resolve => {
            if (req.signal?.aborted === true) return resolve()
            const timer = setTimeout(resolve, 8_000)
            req.signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
          })
        }
        return doneWorker(req)
      },
    })
    const events: SwarmEvent[] = []
    const engine = engineFor(repo, transport, events)
    const detail = '$.tasks["T1"].current_action: 326 chars exceeds the 120-char limit'
    const gate = (engine as unknown as { postWorkerGate: (...args: unknown[]) => Promise<unknown> }).postWorkerGate.bind(engine)
    ;(engine as unknown as { postWorkerGate: (...args: unknown[]) => Promise<unknown> }).postWorkerGate = async (...args: unknown[]) => {
      const lease = args[1] as { taskId: string }
      if (lease.taskId === 'T1') throw new CswarmError('INVALID_BOARD_STATE', 'refusing to write an invalid board', [detail])
      return gate(...args)
    }
    const result = await engine.runMission(mission)
    expect(result.status).toBe('BLOCKED')
    const board = readBoard(repo.root)
    const statuses = Object.fromEntries(Object.values(board.tasks).map(task => [task.task_id, task.status]))
    expect(statuses.T1).toBe('FAILED')
    expect(['ABORTED', 'FAILED']).toContain(statuses.T2)
    expect(Object.values(board.tasks).some(task => task.status === 'ACTIVE' || task.status === 'VERIFYING')).toBe(false)
    expect(board.escalation?.reason).toContain(`WORKER_ERROR: T1: refusing to write an invalid board: ${detail}`)
    const blocked = ofType(events, 'BLOCKED')
    expect(blocked).toHaveLength(1)
    expect(blocked[0]?.reason).toContain(detail)
    expect(validateBoardState(board).ok).toBe(true)
    // v0.1.17 fail-fast (user rule): T1's stop cancels T2 before or while it runs; the faulting one is
    // in outcomes.jsonl as FAILED, and a T2 row, if T2 had started, is ABORTED.
    const rows = telemetryRows(repo.root)
    expect(rows.map(row => row.task_id)).toContain('T1')
    expect((rows.find(row => row.task_id === 'T1')?.actual as { status: string }).status).toBe('FAILED')
    for (const row of rows.filter(item => item.task_id !== 'T1')) expect((row.actual as { status: string }).status).toBe('ABORTED')
  })

  it('a throttled worker ends RATE_LIMITED with an actionable reason', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], []))
    const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands), worker: () => ({ outcome: 'FAILED' }) })
    const original = transport.runAgent.bind(transport)
    transport.runAgent = async request => {
      const out = await original(request)
      return request.role === 'sonnet_coder' ? { ...out, error: "Claude AI usage limit reached: you've hit your 5-hour limit (429)" } : out
    }
    const { result, events, board } = await runMission(repo, mission, transport)
    expect(result.status).toBe('BLOCKED')
    const blocked = ofType(events, 'BLOCKED')[0]
    expect(blocked?.code).toBe('RATE_LIMITED')
    expect(blocked?.reason).toContain('Wait for the limit to reset')
    expect(board.tasks.T1?.status).toBe('FAILED')
    expect(telemetryRows(repo.root)).toHaveLength(1)
  })
})

describe('per-tier prompt-cache warm-up barrier', () => {
  const twoSonnet = () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n', 'src/c.ts': 'export const c = 0\n' })
    const mission = missionOf(anchorOf(['OC-1', 'OC-2'], []))
    const cands = [
      cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }),
      cand('T2', { edit_targets: ['src/b.ts'], satisfies_outcomes: ['OC-2'] }),
      cand('H1', { tier: 'haiku', read_only_refs: ['src/c.ts'] }),
    ]
    return { repo, mission, cands }
  }

  it('releases same-tier siblings on the leader turn-1 usage event, not after a blind timer or its whole run', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = twoSonnet()
    const marks: Record<string, number> = {}
    let seq = 0 // marks hold the order of events, not wall-clock times
    // #211: every wait is on an event, with a fallback only a regression reaches, so the order is fixed by
    // the barrier and not by how fast a loaded machine schedules workers (git worktrees, admission).
    // - T1 reports its turn-1 usage once H1 has started (was: after a 60 ms sleep, which raced H1's start
    //   under load). If Haiku waited on the Sonnet leader, H1 starts only after the 20 s fallback's usage.
    // - T1 then holds its run open until T2 starts, or 20 s (was 8 s), below the 30 s warm-up timeout (was
    //   10 s): released by a blind timer, T2 starts at 30 s, after T1 ended; released at T1's end, never before.
    const HOLD_MS = 20_000
    const started = { 'w1-T2': oneShot(), 'w1-H1': oneShot() }
    const worker = async (request: AgentTransportRequest): Promise<Partial_> => {
      marks[`${request.agentRunId}:start`] = seq++
      started[request.agentRunId as keyof typeof started]?.fire()
      if (request.agentRunId === 'w1-T1') {
        await started['w1-H1'].within(HOLD_MS)
        marks['w1-T1:usage'] = seq++
        request.onUsage?.(usageOf(request))
        await started['w1-T2'].within(HOLD_MS)
      }
      marks[`${request.agentRunId}:end`] = seq++
      return doneWorker(request)
    }
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands), worker })
    const { result } = await runMission(repo, mission, transport, { cacheWarmupTimeoutMs: 30_000 })
    expect(result.status).toBe('DONE')
    const at = (key: string) => marks[key] as number
    // T2 waited for T1's cache write, then started at once (long before T1 ended or the 30 s timeout).
    expect(at('w1-T2:start')).toBeGreaterThanOrEqual(at('w1-T1:usage'))
    expect(at('w1-T2:start')).toBeLessThan(at('w1-T1:end'))
    // Another tier has its own leader: the Haiku worker never waits on the Sonnet one.
    expect(at('w1-H1:start')).toBeLessThan(at('w1-T1:usage'))
  })

  it('a leader that errors or settles without usage releases its siblings; timeout 0 starts them at once', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = twoSonnet()
    const marks: Record<string, number> = {}
    const t0 = Date.now()
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, cands),
      worker: async request => {
        marks[`${request.agentRunId}:start`] = Date.now() - t0
        if (request.agentRunId === 'w1-T1') await sleep(150)
        marks[`${request.agentRunId}:end`] = Date.now() - t0
        return doneWorker(request)
      },
    })
    const { result } = await runMission(repo, mission, transport, { cacheWarmupTimeoutMs: 10_000 })
    expect(result.status).toBe('DONE')
    expect(marks['w1-T2:start'] as number).toBeGreaterThanOrEqual(marks['w1-T1:end'] as number)
    // Released by the leader settling, not by the 10 s timeout: measured from T1's end, so planning and git time under load don't count.
    expect((marks['w1-T2:start'] as number) - (marks['w1-T1:end'] as number)).toBeLessThan(5_000)

    // #211: ordered on events, not wall time (was: T1 slept 300 ms and T2 had to start before it ended,
    // which load broke: T2 started at 2702 ms, T1 ended at 2291 ms). T1 now holds its run open until T2
    // starts, or 20 s: with timeout 0, T2 starts while T1 still runs; gated on the leader, only after.
    const second = twoSonnet()
    const quick: Record<string, number> = {}
    let order = 0 // the order of events, not wall-clock times
    const t2Started = oneShot()
    const instant = new ScriptedTransport({
      orchestrator: req => planVia(req, second.cands),
      worker: async request => {
        quick[`${request.agentRunId}:start`] = order++
        if (request.agentRunId === 'w1-T2') t2Started.fire()
        if (request.agentRunId === 'w1-T1') await t2Started.within(20_000)
        quick[`${request.agentRunId}:end`] = order++
        return doneWorker(request)
      },
    })
    expect((await runMission(second.repo, second.mission, instant, { cacheWarmupTimeoutMs: 0 })).result.status).toBe('DONE')
    expect(quick['w1-T2:start'] as number).toBeLessThan(quick['w1-T1:end'] as number)
  })

  it('the warm-up window opens when the leader request is sent, not while the leader is still setting up (#21)', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = twoSonnet()
    // T1 (the leader) is held before admit until T2's request arrives, or 5 s at most. With the window
    // counted from scheduling, T2 starts after 50 ms and releases T1; counted from T1's request, T2 waits.
    let releaseLeader: () => void = () => undefined
    const leaderHeld = new Promise<void>(resolve => (releaseLeader = resolve))
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, cands),
      worker: request => {
        if (request.agentRunId === 'w1-T2') releaseLeader()
        return doneWorker(request)
      },
    })
    const events: SwarmEvent[] = []
    const engine = engineFor(repo, transport, events, { cacheWarmupTimeoutMs: 50 })
    const gate = (engine as unknown as { gate: { admit: (request: { taskId: string }) => Promise<unknown> } }).gate
    const admit = gate.admit.bind(gate)
    gate.admit = async request => {
      if (request.taskId === 'T1') await Promise.race([leaderHeld, sleep(5_000)])
      return admit(request)
    }
    expect((await engine.runMission(mission)).status).toBe('DONE')
    const workers = transport.ids().filter(id => id === 'w1-T1' || id === 'w1-T2')
    expect(workers).toEqual(['w1-T1', 'w1-T2'])
  })

  it('a leader refused before its request still releases its waiting siblings (#21)', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = twoSonnet()
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands) })
    const events: SwarmEvent[] = []
    const engine = engineFor(repo, transport, events, { cacheWarmupTimeoutMs: 60_000 })
    const gate = (engine as unknown as { gate: { admit: (request: { taskId: string }) => Promise<unknown> } }).gate
    const admit = gate.admit.bind(gate)
    gate.admit = async request => {
      if (request.taskId === 'T1') throw new CswarmError('SPAWN_REFUSED', 'refused')
      return admit(request)
    }
    // A sibling left waiting on a leader that never sent its request would hang the run.
    const outcome = await Promise.race([engine.runMission(mission).then(result => result.status), sleep(20_000).then(() => 'HUNG')])
    expect(outcome).toBe('BLOCKED')
    expect(transport.ids()).not.toContain('w1-T1')
  })
})

describe('worker prompts lead with the shared mission + outcome anchor', () => {
  it('two same-tier workers share the mission block as a byte-identical prefix', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const mission = missionOf(anchorOf(['OC-1', 'OC-2'], []))
    const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.ts'], satisfies_outcomes: ['OC-2'] })]
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands) })
    await runMission(repo, mission, transport)
    const workers = transport.calls.filter(call => call.role === 'sonnet_coder')
    expect(workers).toHaveLength(2)
    const [a, b] = workers.map(call => call.prompt.userMessage) as [string, string]
    const block = a.slice(0, a.indexOf('</cswarm-mission>') + '</cswarm-mission>'.length)
    expect(block).toContain('OUTCOME_ANCHOR: Users can export any report as a valid CSV file')
    expect(block).toContain('- OC-1: ')
    expect(block).toContain('- INV-1: ')
    expect(b.startsWith(block)).toBe(true)
    expect(workers[0]?.prompt.systemPrompt).toBe(workers[1]?.prompt.systemPrompt)
    expect(workers.map(call => (call.task as TaskPacket).task_id).sort()).toEqual(['T1', 'T2'])
  })
})

// ---------------------------------------------------------------------------------------------
// The pane and Main Chat text budgets (pure)

import {
  PANE_TEXT_WIDTH,
  computeRunTokenSummary,
  displayAgentId,
  formatPlanReadyLine,
  formatTokenLedgerReport,
  initialUiState,
  paneFooterLines,
  paneFrameLines,
  paneHeaderLines,
  paneProgressBarLine,
  paneNoticeLines,
  paneIdleLines,
  paneProgressLines,
  paneTabLabels,
  paneTokenLines,
  reduceUiState,
} from '../shared/ui-state'
import type { SwarmUiAction, SwarmUiState } from '../shared/ui-state'
import type { AgentTokenLedgerEntry, TaskProgressRecord } from '../shared/schemas'

const AT = '2026-12-09T10:00:00Z'
const LONG = 'Create todo-store.mjs atomic JSON todo store module with load/save/add/list/complete and tmp+rename writes'

function taskRec(id: string, wave: number, status: TaskProgressRecord['status']): TaskProgressRecord {
  return {
    task_id: id,
    title: LONG.slice(0, 90),
    wave,
    worker_id: `w${wave}-${id}`,
    tier: 'sonnet',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: [],
    measured_initial_tokens: 5_700,
    status,
    current_action: '',
    turn: 0,
    max_turns: 8,
    step_context_tokens: 0,
    peak_step_context_tokens: 0,
  }
}

function ledgerRow(id: string, role: AgentTokenLedgerEntry['role'], tier: AgentTokenLedgerEntry['tier'], extra: Partial<AgentTokenLedgerEntry> = {}): AgentTokenLedgerEntry {
  return {
    agent_run_id: id,
    role,
    wave: 1,
    task_title: role === 'scout' ? 'Scout: What files exist in this repository and how is npm test wired up?' : LONG.slice(0, 90),
    tier,
    primary_model: tier === 'scout' || tier === 'haiku' ? 'claude-haiku-5-5' : tier === 'sonnet' ? 'claude-sonnet-5-5' : 'claude-opus-5-5',
    turns_completed: 7,
    max_turns: 8,
    peak_step_context_tokens: 149_999,
    soft_cap: 120_000,
    hard_cap: 150_000,
    cap_status: 'SOFT_CAPPED',
    fresh_input_tokens: 999_000,
    cache_read_input_tokens: 999_000,
    cache_creation_input_tokens: 999_000,
    output_tokens: 999_000,
    total_tokens: 3_996_000,
    accounting_source: 'RECONCILED_MODEL_USAGE',
    lifecycle_status: 'DONE',
    started_at: AT,
    finished_at: AT,
    ...extra,
  }
}

function busyState(): SwarmUiState {
  const hash = 'b'.repeat(64)
  const actions: SwarmUiAction[] = [
    { type: 'MISSION_PROPOSED', missionId: 'a-very-long-mission-identifier-that-keeps-going-and-going-on', anchorHash: 'a'.repeat(64), missionHash: hash, baseCommit: 'c'.repeat(40), proposedTurn: 1, anchorTotals: { oc: 12, inv: 10, pr: 11 } },
    { type: 'APPROVED_BY_COMMAND', missionHash: hash },
    { type: 'LAUNCHED', missionHash: hash },
    { type: 'TAB_SELECTED', tab: 'TOKENS' },
  ]
  let state = actions.reduce(reduceUiState, initialUiState(true))
  const missionId = state.missionId as string
  state = reduceUiState(state, {
    type: 'SWARM_EVENT',
    event: {
      type: 'PROGRESS',
      at: AT,
      mission_id: missionId,
      wave_number: 1,
      message: 'plan',
      wave_phase: 'VERIFYING',
      plan: {
        staging_branch: `swarm/${missionId}`,
        total_waves: 2,
        waves: [
          { wave_number: 1, task_ids: ['T1-store-with-a-long-id', 'T2-format'] },
          { wave_number: 2, task_ids: ['T3-cli', 'T4-unit-tests'] },
        ],
        tasks: [taskRec('T1-store-with-a-long-id', 1, 'VERIFYING'), taskRec('T2-format', 1, 'FAILED'), taskRec('T3-cli', 2, 'QUEUED'), taskRec('T4-unit-tests', 2, 'QUEUED')],
      },
    },
  })
  state = reduceUiState(state, {
    type: 'SWARM_EVENT',
    event: {
      type: 'AGENT_USAGE',
      at: AT,
      mission_id: missionId,
      agent_run_id: 'w1-T1-store-with-a-long-id',
      role: 'worker',
      tier: 'sonnet',
      primary_model: 'claude-sonnet-5-5',
      wave: 1,
      task_id: 'T1-store-with-a-long-id',
      task_title: LONG.slice(0, 90),
      turn: 2,
      max_turns: 8,
      step_context_tokens: 130_000,
      soft_cap: 120_000,
      hard_cap: 150_000,
      accounting_source: 'LIVE_STREAM_ESTIMATE',
      lifecycle_status: 'ACTIVE',
      delta: { fresh_input_tokens: 2_000, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 24_000, output_tokens: 700 },
      current_action: clampCurrentAction(`verifying: ${longNodeVerify('todo-store.mjs', 'done')}`),
    },
  })
  return {
    ...state,
    agentLedger: [
      ...state.agentLedger,
      ledgerRow('scout-mxg5ottc-14eb43', 'scout', 'scout'),
      ledgerRow('orch-w1', 'orchestrator', 'opus_orchestrator'),
      ledgerRow('reviewer-w12-c2', 'reviewer', 'opus_reviewer'),
      ledgerRow('w12-fix-w12-c2-13', 'fix_worker', 'sonnet', { task_id: 'T1-store-with-a-long-id' }),
    ],
  }
}

describe('pane lines stay inside the 64-column budget', () => {
  it('every line of every tab, header and footer, in idle, running, blocked and done states', () => {
    const busy = busyState()
    const blocked = reduceUiState(busy, {
      type: 'SWARM_EVENT',
      event: { type: 'BLOCKED', at: AT, mission_id: busy.missionId as string, reason: `WORKER_ERROR: T1-store: refusing to write an invalid board: ${'$.tasks["T1-store"].current_action: 326 chars exceeds the 120-char limit; '.repeat(4)}`, code: 'WORKER_ERROR', partial_diff_path: '.swarm/logs/T1-store-with-a-long-id.partial.diff' },
    })
    const confirming = { ...busy, confirmingAbort: true }
    const states = [initialUiState(true), { ...initialUiState(true), activeTab: 'TOKENS' as const }, busy, { ...busy, activeTab: 'PROGRESS' as const }, blocked, confirming]
    for (const state of states) {
      const all = state.phase === 'IDLE' ? [...paneIdleLines(state).head, ...paneIdleLines(state).body, ...paneFrameLines(state)] : [...paneHeaderLines(state), ...paneNoticeLines(state), ...paneProgressLines(state), ...paneTokenLines(state), ...paneFooterLines(state), ...paneFrameLines(state)]
      for (const line of all) {
        expect(line.text.length, line.text).toBeLessThanOrEqual(PANE_TEXT_WIDTH)
        expect(line.text).not.toMatch(/[\n\r�#]/)
      }
      const tabs = paneTabLabels(state)
      expect(`[ ${tabs.progress} ] [ ${tabs.tokens} ]`.length).toBeLessThanOrEqual(PANE_TEXT_WIDTH)
    }
    // The blocker is shown whole (wrapped), with the reset hint, at the top of the body (v0.1.16: the head is pinned).
    const banner = paneNoticeLines(blocked).map(line => line.text).join(' ')
    expect(banner).toContain('refusing to write an invalid board')
    expect(banner).toContain('/swarm-reset')
    expect(banner).toContain('.swarm/logs/T1-store-with-a-long-id.partial.diff')
  })

  it('shows clean agent ids and titles, semantic badges and Unicode bars', () => {
    const busy = busyState()
    // v0.1.16: the title is the phase in sentence case; the (long) mission id moves to the muted sub line.
    expect(paneHeaderLines(busy)[0]?.text).toBe('Swarm · Wave 1/2 · Verifying')
    expect(paneHeaderLines(busy)[1]?.text.length).toBeLessThanOrEqual(PANE_TEXT_WIDTH)
    expect(paneHeaderLines(busy)[1]?.text).toMatch(/^swarm\/a-very-long-mission-identifier/)
    const short = { ...busy, missionId: 'todo-cli' }
    expect(paneHeaderLines({ ...short, phase: 'STARTING', currentWave: 0 })[0]?.text).toBe('Swarm · Planning')
    expect(paneHeaderLines({ ...short, phase: 'DONE' })[0]?.text).toBe('Swarm · Done')
    expect(paneHeaderLines(short)[2]?.text).toBe('')
    expect(paneProgressBarLine(short).text).toMatch(/^─+ {3}0%$/)
    expect(displayAgentId('scout-mxg5ottc-14eb43', busy.agentLedger)).toBe('scout-1')
    expect(displayAgentId('reviewer-w1-c2')).toBe('rev-w1-c2')
    const tokens = paneTokenLines(busy).map(line => line.text)
    expect(tokens.some(line => line.startsWith('scout-1 '))).toBe(true)
    expect(tokens.join('\n')).not.toMatch(/scout: Scout:|orchestrator:/)
    const progress = paneProgressLines({ ...busy, activeTab: 'PROGRESS' }).map(line => line.text)
    expect(progress.some(line => /^ {2}━+ 130\.0k\/120k · verifying: node -e/.test(line))).toBe(true)
    expect(progress.some(line => /^● T1-store-with-a-long-id · .*\[Sonnet · T2\/8\]$/.test(line))).toBe(true)
    expect(progress.some(line => line.startsWith('● Wave 1 · Verifying · 0/2'))).toBe(true)
    expect(progress.some(line => line.startsWith('○ Wave 2 · Queued · 0/2'))).toBe(true)
  })
})

describe('Main Chat ledger report', () => {
  it('never exceeds 97 columns, with compact k units and every agent listed', () => {
    const busy = busyState()
    const report = formatTokenLedgerReport(busy)
    for (const line of report.split('\n')) expect(line.length, line).toBeLessThanOrEqual(97)
    expect(report).toMatch(/^\| Agent +\| Tier +\| Trn \| +Peak\/Cap \| +In \| +Hit \| +Wr \| +Out \| +Total \|$/m)
    for (const id of ['scout-1', 'orch-w1', 'rev-w12-c2', 'w12-fix-w12-c…', 'w1-T1-store-w…']) expect(report).toContain(id)
    expect(report).toContain('999.0k')
  })
})

describe('run state on launch and plan logging', () => {
  it('LAUNCHED resets the pane to the Progress tab', () => {
    expect(busyState().activeTab).toBe('TOKENS')
    const hash = 'b'.repeat(64)
    const proposed = reduceUiState(reduceUiState(initialUiState(true), { type: 'TAB_SELECTED', tab: 'TOKENS' }), { type: 'MISSION_PROPOSED', missionId: 'm', anchorHash: 'a'.repeat(64), missionHash: hash, baseCommit: 'c'.repeat(40), proposedTurn: 1, anchorTotals: { oc: 1, inv: 1, pr: 1 } })
    // FIX-LIVE-3e: a staged plan opens on Progress; the user can still move to Usage before launch.
    expect(proposed.activeTab).toBe('PROGRESS')
    const onUsage = reduceUiState(proposed, { type: 'TAB_SELECTED', tab: 'TOKENS' })
    expect(onUsage.activeTab).toBe('TOKENS')
    const launched = reduceUiState(reduceUiState(onUsage, { type: 'APPROVED_BY_COMMAND', missionHash: hash }), { type: 'LAUNCHED', missionHash: hash })
    expect(launched.phase).toBe('STARTING')
    expect(launched.activeTab).toBe('PROGRESS')
  })

  it('the plan-ready log is one line with no newline', () => {
    const line = formatPlanReadyLine({ staging_branch: 'swarm/todo-cli', total_waves: 2, waves: [{ wave_number: 1, task_ids: ['T1', 'T2'] }, { wave_number: 2, task_ids: ['T3', 'T4'] }], tasks: [] }, 'todo-cli')
    expect(line).toBe('plan ready: 2 waves, 4 tasks on swarm/todo-cli (.swarm/execution-plan.md)')
  })

  it('Warm Reuse % and Net Cache % are honest and zero-safe', () => {
    const zero = computeRunTokenSummary([], 0)
    expect([zero.warmReuseRatio, zero.netCacheRatio]).toEqual([0, 0])
    const one = computeRunTokenSummary([ledgerRow('w1-T1', 'worker', 'sonnet', { fresh_input_tokens: 8_700, cache_read_input_tokens: 67_500, cache_creation_input_tokens: 27_800, output_tokens: 10_100, total_tokens: 114_100, cap_status: 'OK', peak_step_context_tokens: 5_000 })], 0)
    expect(one.warmReuseRatio).toBeCloseTo(67_500 / (67_500 + 8_700), 6)
    expect(one.netCacheRatio).toBeCloseTo(67_500 / (8_700 + 67_500 + 27_800), 6)
    expect(one.cacheHitRatio).toBe(one.netCacheRatio)
  })
})
