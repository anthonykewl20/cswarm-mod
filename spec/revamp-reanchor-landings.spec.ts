// v0.2 E7.8 (#68, design §3.6, audit planning H6): every landing re-anchors the refs and slices of
// every future task, through the $0 normalizer, and a re-anchor that fails is loud. Before, only the
// next wave's packets were carried to the new head: a re-plan (seam drift, a split) re-measured a
// later task at the new head with the line numbers of its old one, and a failed `git diff` returned
// the refs unchanged. Real git and the offline measure_task; never a model or the network.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { BudgetReceipt, TaskPacket } from '../shared/schemas'
import { updateBoard } from '../supervisor/board-store'
import { measureTask } from '../supervisor/measure-task'
import { planWaves, receiptPath, replanRemainingWaves } from '../supervisor/plan-waves'
import type { PlanIssue } from '../supervisor/plan-waves'
import { candidateOfPacket, normalizePlan, reanchorTask } from '../supervisor/planner/normalize'
import type { NormalizeMeasure, ReanchorFailure } from '../supervisor/planner/normalize'
import { reanchorRefs } from '../supervisor/slice-drift'
import { CswarmError } from '../supervisor/support'
import { anchorOf, missionOf } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const NOW = new Date('2026-12-19T12:00:00Z')
const LITERAL = 'X-Escrow-Fee-Cents'
const MONO = 'src/mono.js'
/** The monolith: line N reads `export const vN = N`, so a range is checked by what it names. */
const monoRows = (count: number) => Array.from({ length: count }, (_, i) => `export const v${i + 1} = ${i + 1}`)
const text = (rows: readonly string[]) => `${rows.join('\n')}\n`

const card = {
  why: 'Payout responses must carry the fee header the ledger reconciles against.',
  playbook: 'bugfix',
  door_type: 'two_way',
  data_shape: 'headers: Record<string,string>',
  verbatim_literals: [LITERAL],
  boundary_matrix: [
    { case: 'on_point refund == amount', input: 'refund=amount', expected: 'REFUNDED' },
    { case: 'off_point refund == amount+1', input: 'refund=amount+1', expected: 'RangeError' },
  ],
  error_partition: ['RangeError: 422 INVALID_REFUND', 'otherwise: rethrow'],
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
    spec_card: card,
    ...extra,
  }
}

function repoOf(): TempRepo {
  const repo = tempRepo({ commit: false })
  repo.write('package.json', '{"name":"ra","type":"module","scripts":{"test":"node --test"}}\n')
  repo.write('src/t0.js', 'export const t0 = 0\n')
  repo.write('src/far.js', 'export const far = 0\n')
  repo.write(MONO, text(monoRows(400)))
  repo.commit('fixture')
  return repo
}

/** Commits `rows` as the monolith (one landing) and returns the new head. */
function land(repo: TempRepo, rows: readonly string[]): string {
  writeFileSync(join(repo.root, MONO), text(rows))
  repo.git('add', MONO)
  repo.git('commit', '-q', '-m', 'landing')
  return repo.git('rev-parse', 'HEAD')
}

/** The 1-based line of `row` in the monolith at `commit`. */
const lineAt = (repo: TempRepo, commit: string, row: string): number => repo.git('show', `${commit}:${MONO}`).split('\n').indexOf(row) + 1

/** Three landings that each move v200..v330: +30 at the top, +20 after line 100, -15 at lines 5..19. */
function threeLandings(repo: TempRepo): string[] {
  let rows = monoRows(400)
  const heads: string[] = []
  rows = [...Array.from({ length: 30 }, (_, i) => `// header ${i}`), ...rows]
  heads.push(land(repo, rows))
  rows = [...rows.slice(0, 100), ...Array.from({ length: 20 }, (_, i) => `// middle ${i}`), ...rows.slice(100)]
  heads.push(land(repo, rows))
  rows = [...rows.slice(0, 4), ...rows.slice(19)]
  heads.push(land(repo, rows))
  return heads
}

async function admit(repo: TempRepo, task: Record<string, unknown>): Promise<Record<string, unknown>> {
  const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
  expect(receipt.verdict, String(task.task_id)).toBe('ADMIT')
  return { ...task, receipt_hash: receipt.receipt_hash }
}

const offlineMeasure = (repo: TempRepo, calls: string[] = []): NormalizeMeasure => async (candidate, head) => {
  calls.push(String(candidate.task_id))
  return (await measureTask({ manifest: candidate, repo: repo.root, commit: head, offlineFallback: true })) as BudgetReceipt
}

const packetOf = (repo: TempRepo, id: string): TaskPacket => (JSON.parse(readFileSync(join(repo.root, '.swarm', 'task-packets.json'), 'utf8')) as { packets: TaskPacket[] }).packets.find(packet => packet.task_id === id) as TaskPacket
const headOf = (repo: TempRepo, hash: string): unknown => (JSON.parse(readFileSync(receiptPath(repo.root, hash), 'utf8')) as { git_head?: unknown }).git_head

/** T0 planned at the fixture head and merged as wave 1; `far` admitted there, to run after many landings. */
async function plannedWithFarTask(repo: TempRepo, far: Record<string, unknown>): Promise<Record<string, unknown>> {
  const swarm = join(repo.root, '.swarm')
  const tasksPath = join(swarm, 'tasks.json')
  const boardPath = join(swarm, 'board.json')
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'npm test' }])
  await admit(repo, taskOf('T0', 'src/t0.js')).then(t0 => {
    writeFileSync(tasksPath, JSON.stringify({ tasks: [t0] }))
    writeFileSync(boardPath, JSON.stringify({ mission: { ...missionOf(anchor, { goal: `Payout responses carry the '${LITERAL}' header` }), merge_cmd: 'git merge --no-ff --no-edit' }, outcome_anchor: anchor, base_branch: 'main', status: 'APPROVED' }))
  })
  await planWaves({ tasksPath, boardPath, outPath: join(swarm, 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3 })
  const admitted = await admit(repo, far)
  const head = repo.git('rev-parse', 'HEAD')
  await updateBoard(repo.root, draft => {
    draft.wave_number = 1
    Object.assign(draft.waves[0] as object, { phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: head })
    ;(draft.tasks.T0 as { status: string }).status = 'DONE'
  })
  return admitted
}

describe('a far-future task across three landings that shift a monolith', () => {
  it('keeps naming the same lines through a wave re-plan at each landing', { timeout: 180_000 }, async () => {
    const repo = repoOf()
    let far = await plannedWithFarTask(repo, taskOf('T9', 'src/far.js', { read_only_refs: [`${MONO}:200-210`] }))
    const measured: string[] = []
    for (const head of threeLandings(repo)) {
      // Each landing re-plans the remaining waves; the far task is submitted by reference, as the planner would.
      const result = await replanRemainingWaves({ repoRoot: repo.root, tasks: [far], fromWave: 2, stagingHead: head, normalize: offlineMeasure(repo, measured) })
      expect((result.normalized ?? []).filter(fix => fix.kind === 'reanchor').map(fix => fix.task_id)).toEqual(['T9'])
      far = candidateOfPacket(packetOf(repo, 'T9') as unknown as Record<string, unknown>)
      expect(headOf(repo, String(far.receipt_hash))).toBe(head)
    }
    const last = repo.git('rev-parse', 'HEAD')
    const start = lineAt(repo, last, 'export const v200 = 200')
    const end = lineAt(repo, last, 'export const v210 = 210')
    // +30, +20, -15 above it: v200 sits at line 235 at the third head.
    expect([start, end]).toEqual([235, 245])
    expect(far.read_only_refs).toEqual([`${MONO}:${start}-${end}`])
    expect(measured).toEqual(['T9', 'T9', 'T9'])
  })

  it('carries its edit_slices and ranged refs from each receipt head through the normalizer', { timeout: 60_000 }, async () => {
    const repo = repoOf()
    let task: Record<string, unknown> = taskOf('T9', MONO, { read_only_refs: [`${MONO}:200-210`, 'src/t0.js'], edit_slices: { [MONO]: [{ start_line: 300, end_line: 320 }] }, receipt_hash: 'r0' })
    let at = repo.git('rev-parse', 'HEAD')
    for (const head of threeLandings(repo)) {
      const seen: Record<string, unknown>[] = []
      const measure: NormalizeMeasure = async candidate => {
        seen.push(candidate)
        return { verdict: 'ADMIT', receipt_hash: `r-${head}` }
      }
      const from = at
      const result = await normalizePlan({ tasks: [task], head, missionLiterals: [], receiptHeadOf: () => from, measure, reanchor: (item, old, now) => reanchorTask(repo.root, item, old, now) })
      expect(result.reanchor_failed).toEqual([])
      // The receipt is measured over the carried lines, never the old ones.
      expect(seen.map(candidate => [candidate.read_only_refs, candidate.edit_slices])).toEqual([[result.tasks[0]?.read_only_refs, result.tasks[0]?.edit_slices]])
      task = result.tasks[0] as Record<string, unknown>
      at = head
    }
    expect(task.edit_slices).toEqual({ [MONO]: [{ start_line: lineAt(repo, at, 'export const v300 = 300'), end_line: lineAt(repo, at, 'export const v320 = 320') }] })
    expect(task.read_only_refs).toEqual([`${MONO}:${lineAt(repo, at, 'export const v200 = 200')}-${lineAt(repo, at, 'export const v210 = 210')}`, 'src/t0.js'])
    expect(task.receipt_hash).toBe(`r-${at}`)
  })
})

describe('a re-anchor that fails', () => {
  it('is reported by reanchorRefs instead of passing the refs through', () => {
    const repo = repoOf()
    const head = repo.git('rev-parse', 'HEAD')
    const gone = 'f'.repeat(40)
    const result = reanchorRefs(repo.root, gone, head, [`${MONO}:200-210`])
    expect(typeof result.failed).toBe('string')
    expect(reanchorRefs(repo.root, head, head, [`${MONO}:200-210`]).failed).toBeUndefined()
  })

  it('refuses the task as REANCHOR_FAILED, tells the engine and never rebinds it at the new head', { timeout: 180_000 }, async () => {
    const repo = repoOf()
    const far = await plannedWithFarTask(repo, taskOf('T9', 'src/far.js', { read_only_refs: [`${MONO}:200-210`] }))
    const measuredAt = repo.git('rev-parse', 'HEAD')
    const [head] = threeLandings(repo)
    // The monolith's blob at the new head is unreadable: `git diff` from the receipt's commit fails.
    const blob = repo.git('rev-parse', `${head}:${MONO}`)
    const object = join(repo.root, '.git', 'objects', blob.slice(0, 2), blob.slice(2))
    expect(existsSync(object)).toBe(true)
    rmSync(object, { force: true })
    const told: ReanchorFailure[] = []
    const measured: string[] = []
    let refusal: CswarmError | undefined
    try {
      await replanRemainingWaves({ repoRoot: repo.root, tasks: [far], fromWave: 2, stagingHead: head as string, normalize: offlineMeasure(repo, measured), onReanchorFailed: failure => void told.push(failure) })
    } catch (error) {
      if (!(error instanceof CswarmError)) throw error
      refusal = error
    }
    expect(((refusal?.details ?? []) as PlanIssue[]).map(issue => [issue.code, issue.task_id])).toEqual([['REANCHOR_FAILED', 'T9']])
    expect(told.map(item => [item.task_id, item.from, item.to])).toEqual([['T9', measuredAt, head]])
    expect(measured).toEqual([])
  })

  it('keeps the literal fix on the refused task', async () => {
    const paraphrase = 'X-Escrow-Fee-Cent'
    const task = taskOf('T9', 'src/far.js', { read_only_refs: [`${MONO}:200-210`], spec_card: { ...card, verbatim_literals: [paraphrase] }, receipt_hash: 'r0' })
    const result = await normalizePlan({ tasks: [task], head: 'new', missionLiterals: [LITERAL], receiptHeadOf: () => 'old', measure: async () => ({ verdict: 'ADMIT', receipt_hash: 'r1' }), reanchor: () => ({ ok: false, reason: 'diff failed' }) })
    expect(result.reanchor_failed.map(item => item.task_id)).toEqual(['T9'])
    expect((result.tasks[0]?.spec_card as { verbatim_literals?: unknown }).verbatim_literals).toEqual([LITERAL])
  })
})
