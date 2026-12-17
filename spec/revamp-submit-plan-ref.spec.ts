// v0.2 E7.3 (#63, audit F27/F28/M8): submit_plan takes the plan by reference to ADMIT receipts.
// A task is planned exactly as measure_task admitted it; a field changed after ADMIT is refused by
// name (never silently restored), and each ADMIT is a durable PLAN_RECEIPT event.

import { afterAll, describe, expect, it } from 'vitest'

import { readPlanReceipts, recordPlanReceipt } from '../supervisor/plan-waves'
import { buildOrchestratorPrompt } from '../supervisor/prompts'
import { CswarmError } from '../supervisor/support'
import { buildSessionTools, resolvePlanRefs } from '../supervisor/transport'
import { anchorOf, cand, missionOf } from './engine-fixtures'
import { cleanupTemp, stripClock, tempRepo } from './helpers'

type Refusal = { ok: false; error: { code: string; details: { issues: { code: string; task_id: string; field?: string }[] } } }

const hashOf = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(64, '0').slice(0, 64)

/** A candidate whose contract and spec_card weigh `bytes` each: the plan must not grow with them. */
function heavy(id: string, bytes: number): Record<string, unknown> {
  return {
    ...cand(id, { contract: `do ${id} `.padEnd(bytes, 'x') }),
    spec_card: { why: 'w'.repeat(bytes), playbook: 'feature', door_type: 'two_way', data_shape: 'rows', verbatim_literals: [], boundary_matrix: [], error_partition: [] },
  }
}

/** An orchestrator session with a fake measure_task (ADMIT, receipt = hashOf(task_id)) and a recording planner. */
function session(seed?: readonly Record<string, unknown>[]) {
  const planned: Record<string, unknown>[][] = []
  const refusals: { refs: readonly Record<string, unknown>[]; code: string }[] = []
  const admitted = new Map<string, Record<string, unknown>>()
  for (const item of seed ?? []) admitted.set(item.task_id as string, item)
  const state = {
    request: {
      role: 'opus_orchestrator',
      orchestrator: {
        measureTask: async (candidate: Record<string, unknown>) => ({ verdict: 'ADMIT', receipt_hash: hashOf(candidate.task_id as string), measured_initial: 1, max_initial_allowed: 2 }),
        planWaves: async (tasks: Record<string, unknown>[]) => {
          planned.push(tasks)
          return { waves: 1 }
        },
        onRefused: (refs: readonly Record<string, unknown>[], error: CswarmError) => {
          refusals.push({ refs, code: error.code })
        },
      },
    },
    breaker: { currentTurn: 2, checkTool: () => ({ allow: true }), boundToolOutput: (text: string) => ({ text }), isFastFailed: false },
    admitted,
    reads: { record() {} },
    planned: false,
    startedMs: 0,
  }
  const tools = buildSessionTools(state as never)
  const call = async (name: string, args: unknown) => {
    const tool = tools.find(item => item.name === name) as { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[] }> }
    return JSON.parse(stripClock((await tool.handler(args, {})).content.map(piece => piece.text).join(''))) as Record<string, unknown>
  }
  return { call, planned, admitted, refusals }
}

describe('a 30-task plan is submitted by reference', () => {
  it('submit_plan plans 30 measured candidates, small or large, from task_id and receipt_hash alone', async () => {
    for (const bytes of [10, 4_000]) {
      const { call, planned } = session()
      const tasks = Array.from({ length: 30 }, (_, i) => heavy(`T${String(i + 1).padStart(2, '0')}`, bytes))
      for (const candidate of tasks) expect((await call('measure_task', { candidate })).verdict).toBe('ADMIT')
      const refs = tasks.map(task => ({ task_id: task.task_id, receipt_hash: hashOf(task.task_id as string) }))
      refs[29] = { ...refs[29], depends_on: ['T01'] } as (typeof refs)[number]
      expect(await call('submit_plan', { tasks: refs })).toMatchObject({ ok: true })
      expect(planned).toHaveLength(1)
      expect(planned[0]).toEqual(tasks.map((task, i) => ({ ...task, receipt_hash: hashOf(task.task_id as string), ...(i === 29 ? { depends_on: ['T01'] } : {}) })))
    }
  })

  // The engine seeds a continuation's session from its checkpoint: swarm-engine.spec's rollover test drives that path.
  it('submit_plan resolves a reference from a receipt already in the session, not measured this run', async () => {
    const t1 = { ...heavy('T1', 50), receipt_hash: hashOf('T1') }
    const { call, planned } = session([t1])
    expect(await call('submit_plan', { tasks: [{ task_id: 'T1', receipt_hash: hashOf('T1') }] })).toMatchObject({ ok: true })
    expect(planned[0]).toEqual([t1])
  })
})

describe('an edited card without a re-measure is an explicit error, never a silent revert', () => {
  it('a spec_card edited after ADMIT is refused, naming the task and the field; nothing is planned', async () => {
    const { call, planned, refusals } = session()
    const task = heavy('T1', 40)
    await call('measure_task', { candidate: task })
    const card = { ...(task.spec_card as Record<string, unknown>), why: 'edited after measurement' }
    const out = (await call('submit_plan', { tasks: [{ task_id: 'T1', receipt_hash: hashOf('T1'), spec_card: card, contract: task.contract }] })) as Refusal
    expect(out.ok).toBe(false)
    expect(out.error.code).toBe('PLAN_REFS_REFUSED')
    expect(out.error.details.issues).toEqual([expect.objectContaining({ code: 'PLAN_REF_UNMEASURED_FIELD', task_id: 'T1', field: 'spec_card' })])
    expect(planned).toHaveLength(0)
    // The engine hears of the refusal (it never reached planWaves), with the references as sent.
    expect(refusals).toEqual([{ refs: [expect.objectContaining({ task_id: 'T1', spec_card: card })], code: 'PLAN_REFS_REFUSED' }])
  })

  it('a stale receipt and an unmeasured task are each refused by code', () => {
    const admitted = new Map([['T1', { ...heavy('T1', 20), receipt_hash: hashOf('T1') }]])
    let error: unknown
    try {
      resolvePlanRefs(admitted, [{ task_id: 'T1', receipt_hash: hashOf('old') }, { task_id: 'T9', receipt_hash: hashOf('T9') }])
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(CswarmError)
    const issues = (error as CswarmError & { details: { issues: { code: string; task_id: string; field?: string }[] } }).details.issues
    expect(issues.map(issue => [issue.code, issue.task_id, issue.field])).toEqual([
      ['PLAN_REF_STALE_RECEIPT', 'T1', 'receipt_hash'],
      ['PLAN_REF_NOT_MEASURED', 'T9', undefined],
    ])
  })
})

describe('a continuation sees admitted receipts, not their task JSON', () => {
  it('ADMITTED_RECEIPTS carries task_id and receipt_hash without the contract or spec_card', () => {
    const t1: Record<string, unknown> = { ...heavy('T1', 3_000), receipt_hash: hashOf('T1') }
    const prompt = buildOrchestratorPrompt({
      mission: missionOf(anchorOf(['OC-1'], [])),
      anchor: anchorOf(['OC-1'], []),
      base_commit: 'b',
      staging_head: 's',
      mode: { kind: 'CONTINUATION', checkpoint: { from_agent_run_id: 'orch-w1', decisions: [], admitted: [t1] }, board_decisions: [] },
    } as never).userMessage
    const rows = JSON.parse(/ADMITTED_RECEIPTS: (\[.*\])/.exec(prompt)?.[1] ?? 'null') as Record<string, unknown>[]
    expect(rows).toEqual([{ task_id: 'T1', receipt_hash: hashOf('T1'), title: t1.title, depends_on: [], satisfies_outcomes: t1.satisfies_outcomes, produces_proofs: t1.produces_proofs }])
    expect(prompt).not.toContain(t1.contract as string)
  })
})

describe('each ADMIT is a durable PLAN_RECEIPT event', () => {
  afterAll(() => cleanupTemp())

  it('recordPlanReceipt appends PLAN_RECEIPT events that readPlanReceipts returns in order', () => {
    const repo = tempRepo()
    expect(readPlanReceipts(repo.root, 'm1')).toEqual([])
    const t1 = heavy('T1', 20)
    const event = recordPlanReceipt(repo.root, 'm1', 'run-1', { task_id: 'T1', receipt_hash: hashOf('T1'), agent_run_id: 'orch-w1', staging_head: 'abc', candidate: t1 })
    expect([event.kind, event.key]).toEqual(['PLAN_RECEIPT', `receipt:T1:${hashOf('T1')}`])
    recordPlanReceipt(repo.root, 'm1', 'run-1', { task_id: 'T2', receipt_hash: hashOf('T2'), agent_run_id: 'orch-w1-cont', staging_head: 'def', candidate: heavy('T2', 20) })
    const read = readPlanReceipts(repo.root, 'm1')
    expect(read.map(item => [item.task_id, item.agent_run_id, item.run_id])).toEqual([['T1', 'orch-w1', 'run-1'], ['T2', 'orch-w1-cont', 'run-1']])
    expect(read[0]?.candidate).toEqual(t1)
    expect(() => recordPlanReceipt(repo.root, 'm1', 'run-1', { task_id: '../x', receipt_hash: hashOf('x'), agent_run_id: 'a', staging_head: 'h', candidate: {} })).toThrow(expect.objectContaining({ code: 'INVALID_TASK_ID' }))
  })
})
