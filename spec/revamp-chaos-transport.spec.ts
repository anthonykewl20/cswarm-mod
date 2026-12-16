// v0.2 E12.1 (#90) · the seeded chaos transport (design §3.13): the same seed gives the same fault
// schedule and the same results, fault rates are set per role, and each injected fault reaches the
// failure class the revamp handles (the stalled stream through the real #18 activity stop). No model,
// no network: the healthy path is the ScriptedTransport.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { TaskPacket } from '../shared/schemas'
import { classifyAgentResult } from '../supervisor/transport'
import type { AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import type { AgentRole } from '../supervisor/prompts'
import { extractJsonObject } from '../supervisor/scout-runner'
import { ScriptedTransport, repoWith, reviewPacket } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import type { TempRepo } from './helpers'
import { CHAOS_FAULTS, ChaosTransport } from './support/chaos-transport'
import type { ChaosFault, ChaosTransportOptions } from './support/chaos-transport'

forbidNetwork()
afterAll(() => cleanupTemp())

const TIER: Record<AgentRole, string> = { opus_orchestrator: 'opus_orchestrator', haiku_grunt: 'haiku', sonnet_coder: 'sonnet', opus_reviewer: 'opus_reviewer' }

function taskOf(id: string, edits = [`src/${id.toLowerCase()}.ts`]): TaskPacket {
  return { task_id: id, title: `task ${id}`, tier: 'sonnet', edit_targets: edits, read_only_refs: [], verify_cmd: `grep -q done src/${id.toLowerCase()}.ts` } as unknown as TaskPacket
}

function requestOf(repo: TempRepo, role: AgentRole, agentRunId: string, taskId?: string): AgentTransportRequest {
  return {
    role,
    agentRunId,
    ledgerRole: role === 'opus_orchestrator' ? 'orchestrator' : role === 'opus_reviewer' ? 'reviewer' : 'worker',
    missionId: 'chaos',
    wave: 1,
    ...(taskId === undefined ? {} : { taskId, task: taskOf(taskId) }),
    taskTitle: `run ${agentRunId}`,
    prompt: { tier: TIER[role], model: 'claude-sonnet-5-5', effort: 'low', systemPrompt: 's', userMessage: 'u' } as never,
    repoRoot: repo.root,
    cwd: repo.root,
  } as AgentTransportRequest
}

/** A healthy base for every role: orchestrator PLANNED, worker doneWorker, reviewer PASS. */
function base(): ScriptedTransport {
  return new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'PLANNED', total_waves: 1, task_ids: [] }, planned: true }), reviewer: req => ({ packet: reviewPacket(req, 'PASS') }) })
}

const ALL_WORKER: ChaosTransportOptions['rates']['worker'] = Object.fromEntries(CHAOS_FAULTS.map(fault => [fault, 1 / CHAOS_FAULTS.length]))
const SHARED: ChaosTransportOptions['rates']['orchestrator'] = Object.fromEntries(CHAOS_FAULTS.filter(f => f !== 'wrong_file_edit' && f !== 'failing_verify').map(fault => [fault, 0.06]))

/** A comparable digest of a result, its ledger times included. */
function digest(result: AgentTransportResult) {
  return {
    startedAt: result.ledgerEntry.started_at,
    finishedAt: result.ledgerEntry.finished_at,
    outcome: result.outcome,
    finalText: result.finalText,
    error: result.error,
    stop: result.activityStop?.code,
    turns: result.ledgerEntry.turns_completed,
    source: result.ledgerEntry.accounting_source,
    lifecycle: result.ledgerEntry.lifecycle_status,
    cls: classifyAgentResult(result)?.class,
  }
}

/** 60 runs over all roles; workers in parallel batches, so arrival order is not what fixes the schedule. */
async function soak(seed: string, reverse = false) {
  const repo = repoWith()
  const chaos = new ChaosTransport({ seed, base: base(), rates: { orchestrator: SHARED, worker: ALL_WORKER, reviewer: SHARED } })
  const out = new Map<string, ReturnType<typeof digest>>()
  for (let wave = 1; wave <= 10; wave++) {
    out.set(`o${wave}`, digest(await chaos.runAgent(requestOf(repo, 'opus_orchestrator', `orch-${wave}`))))
    const ids = [1, 2, 3, 4].map(n => `T${wave}x${n}`)
    const order = reverse ? [...ids].reverse() : ids
    const results = await Promise.all(order.map(id => chaos.runAgent(requestOf(repo, 'sonnet_coder', `w${wave}-${id}`, id)).then(r => [id, digest(r)] as const)))
    for (const [id, d] of results) out.set(id, d)
    out.set(`r${wave}`, digest(await chaos.runAgent(requestOf(repo, 'opus_reviewer', `review-${wave}`))))
  }
  const schedule = [...chaos.records].sort((a, b) => a.agentRunId.localeCompare(b.agentRunId)).map(r => `${r.agentRunId}:${r.fault}`)
  return { chaos, out: Object.fromEntries([...out.entries()].sort(([a], [b]) => a.localeCompare(b))), schedule }
}

describe('E12.1 chaos transport: determinism', () => {
  it('the same seed gives an identical run (schedule and results), whatever order the parallel calls arrive in', async () => {
    const first = await soak('seed-a')
    const second = await soak('seed-a', true)
    expect(second.schedule).toEqual(first.schedule)
    expect(second.out).toEqual(first.out)
    // The run really is chaotic: most fault kinds appear, and some calls stay healthy.
    const tally = first.chaos.tally()
    expect(CHAOS_FAULTS.filter(fault => tally[fault] > 0).length).toBeGreaterThanOrEqual(8)
    expect(tally.none).toBeGreaterThan(0)
    // A different seed gives a different schedule: the seed, not a constant, decides it.
    const other = await soak('seed-b')
    expect(other.schedule).not.toEqual(first.schedule)
  }, 60_000)
})

describe('E12.1 chaos transport: rates per role', () => {
  it('a role with no rates never faults, and a role at rate 1 always does', async () => {
    const repo = repoWith()
    const chaos = new ChaosTransport({ seed: 7, base: base(), rates: { worker: { rate_limit_429: 1 } } })
    for (let n = 1; n <= 5; n++) {
      const worker = await chaos.runAgent(requestOf(repo, 'sonnet_coder', `w-${n}`, `T${n}`))
      expect(worker.outcome).toBe('FAILED')
      expect(classifyAgentResult(worker)).toMatchObject({ class: ErrorClass.TRANSIENT, rule: 'rate_limit' })
      const review = await chaos.runAgent(requestOf(repo, 'opus_reviewer', `r-${n}`))
      expect(review.outcome).toBe('COMPLETED')
      expect((review.packet as { verdict?: string }).verdict).toBe('PASS')
    }
    expect(chaos.records.map(r => `${r.role}:${r.fault}`)).toEqual([1, 2, 3, 4, 5].flatMap(() => ['worker:rate_limit_429', 'reviewer:none']))
  })

  it('a fractional rate is honoured over many calls, and rates are validated', async () => {
    const chaos = new ChaosTransport({ seed: 'rates', rates: { worker: { network_error: 0.25, overloaded_529: 0.25 } } })
    const faults = Array.from({ length: 400 }, (_, n) => chaos.faultFor({ role: 'sonnet_coder', agentRunId: `w-${n}` }, 1))
    const count = (fault: ChaosFault | 'none') => faults.filter(f => f === fault).length
    expect(count('network_error')).toBeGreaterThan(60)
    expect(count('network_error')).toBeLessThan(140)
    expect(count('overloaded_529')).toBeGreaterThan(60)
    expect(count('overloaded_529')).toBeLessThan(140)
    expect(count('none')).toBeGreaterThan(150)
    expect(count('none')).toBeLessThan(250)
    expect(() => new ChaosTransport({ seed: 1, rates: { worker: { network_error: 0.6, overloaded_529: 0.6 } } })).toThrow(/sum/)
    expect(() => new ChaosTransport({ seed: 1, rates: { reviewer: { wrong_file_edit: 0.1 } } })).toThrow(/worker-only/)
    expect(() => new ChaosTransport({ seed: 1, rates: { planner: { network_error: 0.1 } } as never })).toThrow(/unknown role/)
    expect(() => new ChaosTransport({ seed: 1, rates: { worker: { cosmic_ray: 0.1 } } as never })).toThrow(/unknown fault/)
  })
})

/** One worker run under a single forced fault. */
async function forced(fault: ChaosFault, role: AgentRole = 'sonnet_coder') {
  const repo = repoWith()
  const kind = role === 'opus_orchestrator' ? 'orchestrator' : role === 'opus_reviewer' ? 'reviewer' : 'worker'
  const chaos = new ChaosTransport({ seed: fault, base: base(), rates: { [kind]: { [fault]: 1 } } })
  const result = await chaos.runAgent(requestOf(repo, role, 'w1-T1', role === 'sonnet_coder' ? 'T1' : undefined))
  return { repo, result }
}

describe('E12.1 chaos transport: each fault reaches the class the revamp handles', () => {
  it('a stalled stream is stopped by the real activity idle window (ABORTED, TRANSIENT, partial record)', async () => {
    const { result } = await forced('stream_idle', 'opus_reviewer')
    expect(result.outcome).toBe('ABORTED')
    expect(result.activityStop?.code).toBe('ACTIVITY_IDLE')
    expect(classifyAgentResult(result)?.class).toBe(ErrorClass.TRANSIENT)
    expect(result.ledgerEntry.accounting_source).toBe('PARTIAL_ON_ABORT')
    expect(result.ledgerEntry.turns_completed).toBeGreaterThan(0)
  })

  it('an endless stream is stopped at the role deadline (ACTIVITY_TIMEOUT)', async () => {
    const { result } = await forced('deadline')
    expect(result.outcome).toBe('ABORTED')
    expect(result.activityStop?.code).toBe('ACTIVITY_TIMEOUT')
    expect(classifyAgentResult(result)?.class).toBe(ErrorClass.TRANSIENT)
  })

  it.each([
    ['rate_limit_429', ErrorClass.TRANSIENT, 'rate_limit'],
    ['overloaded_529', ErrorClass.TRANSIENT, 'overloaded'],
    ['network_error', ErrorClass.TRANSIENT, 'network'],
    ['usage_window', ErrorClass.USAGE_WINDOW, 'usage_limit'],
    ['turn_exhaustion', ErrorClass.TASK_FAULT, 'turn_limit'],
    ['partial_result', ErrorClass.TRANSIENT, 'stream_idle'],
  ] as const)('%s fails the run as %s (%s)', async (fault, cls, rule) => {
    const { result } = await forced(fault)
    expect(result.outcome).toBe('FAILED')
    expect(classifyAgentResult(result)).toMatchObject({ class: cls, rule })
    expect(result.ledgerEntry.lifecycle_status).toBe('FAILED')
  })

  it('a usage window names a reset time, five hours after the call ends on its own timeline', async () => {
    const { result } = await forced('usage_window')
    const finished = Date.parse(result.ledgerEntry.finished_at as string)
    expect(classifyAgentResult(result)?.resetAt).toBe(new Date(finished + 5 * 3600_000).toISOString())
  })

  it('a partial result keeps the work but loses the packet', async () => {
    const { repo, result } = await forced('partial_result')
    expect(readFileSync(join(repo.root, 'src/t1.ts'), 'utf8')).toMatch(/done T1/)
    expect(result.packet).toBeUndefined()
    expect(extractJsonObject(result.finalText)).toBeUndefined()
  })

  it('malformed JSON completes with no parseable packet', async () => {
    const { result } = await forced('malformed_json', 'opus_reviewer')
    expect(result.outcome).toBe('COMPLETED')
    expect(result.finalText.length).toBeGreaterThan(0)
    expect(result.packet).toBeUndefined()
    expect(extractJsonObject(result.finalText)).toBeUndefined()
  })

  it('a wrong-file edit writes outside the edit targets yet claims DONE', async () => {
    const { repo, result } = await forced('wrong_file_edit')
    expect(existsSync(join(repo.root, 'src/t1.ts'))).toBe(false)
    expect(existsSync(join(repo.root, 'chaos-stray-T1.txt'))).toBe(true)
    expect((result.packet as { status: string; files_changed: string[] })).toMatchObject({ status: 'DONE', files_changed: ['src/t1.ts'] })
  })

  it('a failing verify edits nothing and reports the failed run', async () => {
    const { repo, result } = await forced('failing_verify')
    expect(existsSync(join(repo.root, 'src/t1.ts'))).toBe(false)
    expect(result.verifyRuns?.map(run => run.passed)).toEqual([false])
    expect((result.packet as { verify: { passed: boolean } }).verify.passed).toBe(false)
  })
})

describe('E12.1 chaos transport: a call does not depend on when other calls ran', () => {
  it('the same seed gives the same reset and ledger times, after other stalled calls and a real delay', async () => {
    const repo = repoWith()
    const rates: ChaosTransportOptions['rates'] = { worker: { usage_window: 1 }, reviewer: { deadline: 1 }, orchestrator: { stream_idle: 1 } }
    const alone = new ChaosTransport({ seed: 'timeline', base: base(), rates })
    const first = digest(await alone.runAgent(requestOf(repo, 'sonnet_coder', 'w1-T1', 'T1')))
    const busy = new ChaosTransport({ seed: 'timeline', base: base(), rates })
    // Other calls push the shared stall clock forward (a deadline, a concurrent idle stall), then real time passes.
    await busy.runAgent(requestOf(repo, 'opus_reviewer', 'review-1'))
    const stall = busy.runAgent(requestOf(repo, 'opus_orchestrator', 'orch-1'))
    await new Promise(resolve => setTimeout(resolve, 30))
    const second = digest(await busy.runAgent(requestOf(repo, 'sonnet_coder', 'w1-T1', 'T1')))
    await stall
    expect(busy.clock.now()).toBeGreaterThan(alone.clock.now())
    expect(second).toEqual(first)
    expect(second.error).toMatch(/\|\d{10}$/)
  })
})

describe('E12.1 chaos transport: defaults and fallbacks', () => {
  it('the default base plans: an orchestrator call with no faults completes PLANNED', async () => {
    const repo = repoWith()
    const chaos = new ChaosTransport({ seed: 1, rates: {} })
    const result = await chaos.runAgent(requestOf(repo, 'opus_orchestrator', 'orch-1'))
    expect(result.outcome).toBe('COMPLETED')
    expect(result.planned).toBe(true)
    expect((result.packet as { status: string }).status).toBe('PLANNED')
  })

  it('a worker-only fault on a run with no edit targets runs healthy', async () => {
    const repo = repoWith()
    const chaos = new ChaosTransport({ seed: 1, base: base(), rates: { worker: { wrong_file_edit: 1 } } })
    const request = { ...requestOf(repo, 'sonnet_coder', 'w1-T1', 'T1'), task: taskOf('T1', []) }
    const result = await chaos.runAgent(request)
    expect(chaos.records.map(r => r.fault)).toEqual(['none'])
    expect(result.outcome).toBe('COMPLETED')
    expect(existsSync(join(repo.root, 'chaos-stray-T1.txt'))).toBe(false)
  })
})
