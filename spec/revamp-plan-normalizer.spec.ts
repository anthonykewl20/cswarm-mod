// v0.2 E7.5 (#65, audit F22): the $0 plan normalizer. Before plan_waves or a wave re-plan refuses a
// mechanical slip, the engine fixes it: a dropped quoted literal carried only as an unambiguous
// paraphrase is re-spelled, and every genuine receipt measured at another head is re-measured at the
// plan's head by the deterministic measure_task (offline here; never a model or the network).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { BudgetReceipt, TaskPacket } from '../shared/schemas'
import { updateBoard } from '../supervisor/board-store'
import { measureTask } from '../supervisor/measure-task'
import { planWaves, receiptPath, replanRemainingWaves } from '../supervisor/plan-waves'
import type { PlanIssue } from '../supervisor/plan-waves'
import type { NormalizeMeasure } from '../supervisor/planner/normalize'
import { buildOrchestratorPrompt } from '../supervisor/prompts'
import { CswarmError } from '../supervisor/support'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const NOW = new Date('2026-12-17T12:00:00Z')
const CANONICAL = 'X-Escrow-Fee-Cents'
const GOAL = `Payout responses carry the '${CANONICAL}' header`
const FUTURE = 40

const cardOf = (literals: string[]) => ({
  why: 'Payout responses must carry the fee header the ledger reconciles against.',
  playbook: 'bugfix',
  door_type: 'two_way',
  data_shape: 'headers: Record<string,string>',
  verbatim_literals: literals,
  boundary_matrix: [
    { case: 'on_point refund == amount', input: 'refund=amount', expected: 'REFUNDED' },
    { case: 'off_point refund == amount+1', input: 'refund=amount+1', expected: 'RangeError' },
  ],
  error_partition: ['RangeError: 422 INVALID_REFUND', 'otherwise: rethrow'],
})

const fileOf = (n: number) => `src/m${String(n).padStart(2, '0')}.js`

function repoOf(): TempRepo {
  const repo = tempRepo({ commit: false })
  repo.write('package.json', '{"name":"pn","type":"module","scripts":{"test":"node --test"}}\n')
  repo.write('README.md', 'fixture\n')
  for (let n = 0; n <= FUTURE; n++) repo.write(fileOf(n), `export const m${n} = ${n}\n`)
  repo.commit('fixture')
  mkdirSync(join(repo.root, '.swarm'), { recursive: true })
  return repo
}

function taskOf(id: string, file: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_id: id,
    title: `Task ${id} for the payout fee header`,
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: [file],
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: id === 'T0' ? ['PR-1'] : [],
    contract: `Implement the ${id} part of the payout settlement`,
    verify_cmd: 'npm test',
    spec_card: cardOf([CANONICAL]),
    ...extra,
  }
}

function boardOf(goal = GOAL): Record<string, unknown> {
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'npm test' }])
  return { mission: { ...missionOf(anchor, { goal }), merge_cmd: 'git merge --no-ff --no-edit' }, outcome_anchor: anchor, base_branch: 'main', status: 'APPROVED' }
}

async function admit(repo: TempRepo, task: Record<string, unknown>): Promise<Record<string, unknown>> {
  const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
  expect(receipt.verdict, String(task.task_id)).toBe('ADMIT')
  return { ...task, receipt_hash: receipt.receipt_hash }
}

/** The deterministic offline measure, counting its calls. */
function countingMeasure(repo: TempRepo): { measure: NormalizeMeasure; calls: string[] } {
  const calls: string[] = []
  const measure: NormalizeMeasure = async (candidate, head) => {
    calls.push(String(candidate.task_id))
    return (await measureTask({ manifest: candidate, repo: repo.root, commit: head, offlineFallback: true })) as BudgetReceipt
  }
  return { measure, calls }
}

async function plan(repo: TempRepo, tasks: readonly Record<string, unknown>[], measure?: NormalizeMeasure, goal = GOAL): Promise<Awaited<ReturnType<typeof planWaves>> | PlanIssue[]> {
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  writeFileSync(tasksPath, JSON.stringify({ tasks }))
  writeFileSync(boardPath, JSON.stringify(boardOf(goal)))
  try {
    return await planWaves({ tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3, ...(measure === undefined ? {} : { normalize: measure }) })
  } catch (error) {
    if (error instanceof CswarmError) return (error.details as PlanIssue[] | undefined) ?? [{ code: error.code, message: error.message }]
    throw error
  }
}

const packetsOf = (repo: TempRepo): TaskPacket[] => (JSON.parse(readFileSync(join(repo.root, '.swarm', 'task-packets.json'), 'utf8')) as { packets: TaskPacket[] }).packets
const codesOf = (result: unknown): string[] => (Array.isArray(result) ? (result as PlanIssue[]).map(issue => issue.code) : [])
const headOf = (repo: TempRepo, hash: string): unknown => (JSON.parse(readFileSync(receiptPath(repo.root, hash), 'utf8')) as { git_head?: unknown }).git_head

describe('a dropped quoted literal carried only as a paraphrase', () => {
  const paraphrase = 'X-Escrow-Fee-Cent'

  it('is re-spelled canonically and re-measured when the paraphrase is unambiguous', { timeout: 60_000 }, async () => {
    const repo = repoOf()
    const t0 = await admit(repo, taskOf('T0', fileOf(0), { spec_card: cardOf([paraphrase]), contract: `Set the ${paraphrase} header on payout responses` }))
    const without = await plan(repo, [t0])
    expect(codesOf(without)).toContain('PLAN_CHECK_DROPPED_LITERAL')

    const { measure, calls } = countingMeasure(repo)
    const result = await plan(repo, [t0], measure)
    expect(codesOf(result)).toEqual([])
    const [packet] = packetsOf(repo)
    expect(packet?.spec_card?.verbatim_literals).toEqual([CANONICAL])
    expect(packet?.contract).toBe(`Set the ${CANONICAL} header on payout responses`)
    expect(packet?.receipt_hash).not.toBe(t0.receipt_hash)
    expect(calls).toEqual(['T0'])
    expect(Array.isArray(result) ? [] : (result.normalized ?? []).map(fix => [fix.task_id, fix.kind, fix.field, fix.from, fix.to])).toEqual([
      ['T0', 'literal', 'spec_card.verbatim_literals', paraphrase, CANONICAL],
      ['T0', 'literal', 'contract', paraphrase, CANONICAL],
    ])
  })

  it('is left for the model when two paraphrases tie, while an unambiguous one beside it is fixed', { timeout: 60_000 }, async () => {
    const tied = 'X-Payout-Ref-Id'
    const goal = `${GOAL} and the '${tied}' header`
    const repo = repoOf()
    const t0 = await admit(repo, taskOf('T0', fileOf(0), { spec_card: cardOf([paraphrase]) }))
    const t1 = await admit(repo, taskOf('T1', fileOf(1), { spec_card: cardOf([`${tied}s`]) }))
    const t2 = await admit(repo, taskOf('T2', fileOf(2), { spec_card: cardOf([`${tied}z`]) }))
    const { measure, calls } = countingMeasure(repo)
    const dropped = (await plan(repo, [t0, t1, t2], measure, goal)) as PlanIssue[]
    const named = dropped.filter(issue => issue.code === 'PLAN_CHECK_DROPPED_LITERAL').map(issue => /mission literal "([^"]+)"/.exec(issue.message)?.[1])
    expect(named).toEqual([tied])
    expect(calls).toEqual(['T0'])
  })
})

describe('a wave re-plan after a merge moved the staging head', () => {
  /** T0 planned and merged at the first head; FUTURE tasks admitted at that head; the head then advances. */
  async function mergedThenAdvanced(): Promise<{ repo: TempRepo; future: Record<string, unknown>[]; oldHead: string; newHead: string }> {
    const repo = repoOf()
    expect(codesOf(await plan(repo, [await admit(repo, taskOf('T0', fileOf(0)))]))).toEqual([])
    const future: Record<string, unknown>[] = []
    for (let n = 1; n <= FUTURE; n++) future.push(await admit(repo, taskOf(`T${n}`, fileOf(n))))
    const oldHead = repo.git('rev-parse', 'HEAD')
    await updateBoard(repo.root, draft => {
      draft.wave_number = 1
      ;Object.assign(draft.waves[0] as object, { phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: oldHead })
      ;(draft.tasks.T0 as { status: string }).status = 'DONE'
    })
    repo.write(fileOf(0), 'export const m0 = 100\n')
    repo.git('add', fileOf(0))
    repo.git('commit', '-q', '-m', 'wave 1 merged')
    return { repo, future, oldHead, newHead: repo.git('rev-parse', 'HEAD') }
  }

  const refusalOf = async (run: Promise<unknown>): Promise<CswarmError | undefined> => {
    try {
      await run
      return undefined
    } catch (error) {
      if (error instanceof CswarmError) return error
      throw error
    }
  }

  it(`re-measures all ${FUTURE} remaining tasks at the new head with no model call`, { timeout: 180_000 }, async () => {
    const { repo, future, oldHead, newHead } = await mergedThenAdvanced()
    expect(oldHead).not.toBe(newHead)
    const stale = await refusalOf(replanRemainingWaves({ repoRoot: repo.root, tasks: future, fromWave: 2, stagingHead: newHead }))
    expect(codesOf(stale?.details)).toContain('STALE_GIT_HEAD')

    const { measure, calls } = countingMeasure(repo)
    const result = await replanRemainingWaves({ repoRoot: repo.root, tasks: future, fromWave: 2, stagingHead: newHead, normalize: measure })
    expect(calls.length).toBe(FUTURE)
    expect(result.waves.flatMap(wave => wave.task_ids).sort()).toEqual(future.map(task => String(task.task_id)).sort())
    const replanned = packetsOf(repo).filter(packet => packet.task_id !== 'T0')
    expect(replanned.length).toBe(FUTURE)
    expect([...new Set(replanned.map(packet => headOf(repo, packet.receipt_hash)))]).toEqual([newHead])
    expect((result.normalized ?? []).filter(fix => fix.kind === 'receipt' && fix.from === oldHead && fix.to === newHead).length).toBe(FUTURE)
  })

  it('names a task that no longer fits at the new head instead of a stale receipt', { timeout: 180_000 }, async () => {
    const { repo, future, newHead } = await mergedThenAdvanced()
    const { measure: real } = countingMeasure(repo)
    const measure: NormalizeMeasure = async (candidate, head) => (candidate.task_id === 'T7' ? { verdict: 'MUST_SPLIT', measured_initial: 900, max_initial_allowed: 800 } : real(candidate, head))
    const refused = await refusalOf(replanRemainingWaves({ repoRoot: repo.root, tasks: future, fromWave: 2, stagingHead: newHead, normalize: measure }))
    const issues = (refused?.details ?? []) as PlanIssue[]
    expect(issues.map(issue => [issue.code, issue.task_id])).toEqual([['RECEIPT_NOT_ADMITTED', 'T7']])
  })
})

describe('the engine', () => {
  it('plans a paraphrased literal the planner sent without spending a turn on the refusal', { timeout: SLOW }, async () => {
    const card = { ...cardOf(['X-Fee-Cents']), boundary_matrix: [{ case: 'zero rate', input: 'rateBps=0', expected: '0' }], error_partition: ['otherwise: 500'] }
    let plans = 0
    const orchestrator = async (req: Parameters<typeof planVia>[0]) => {
      plans++
      return planVia(req, [{ ...cand('T1', { produces_proofs: ['PR-1'] }), spec_card: card } as never])
    }
    const repo = repoWith()
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], []), { goal: "Report the fee in the 'X-Escrow-Fee-Cents' header" }), new ScriptedTransport({ orchestrator }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(plans).toBe(1)
    expect(packetsOf(repo).map(packet => packet.spec_card?.verbatim_literals)).toEqual([[CANONICAL]])
  })
})

describe('the wave re-plan prompt', () => {
  it('lists each remaining task with its receipt_hash, so the planner can submit it by reference', () => {
    const anchor = anchorOf(['OC-1'], [])
    const packet = { ...taskOf('T2', fileOf(2)), worker_id: 'worker-T2', worktree: '.swarm/worktrees/T2', receipt_hash: 'c'.repeat(64) } as unknown as TaskPacket
    const mode = { kind: 'WAVE_REPLAN' as const, from_wave: 2, completed_task_ids: ['T1'], remaining: [packet], oversized: [] }
    const message = buildOrchestratorPrompt({ mission: missionOf(anchor), anchor, base_commit: 'a'.repeat(40), staging_head: 'b'.repeat(40), mode }).userMessage
    const remaining = JSON.parse(/REMAINING_TASKS: (\[.*\])$/m.exec(message)?.[1] ?? '[]') as Record<string, unknown>[]
    expect(remaining.map(task => [task.task_id, task.receipt_hash])).toEqual([['T2', 'c'.repeat(64)]])
  })
})
