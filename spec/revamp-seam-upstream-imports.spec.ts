// v0.2 E7.13 (#225, design §3.6, audit F22): the $0 normalizer fills in seam_contract.upstream_files
// when the seam MISSING_SEAM finds is visible from imports and leads to a single upstream task. The
// invariant stays the model's call: a task with no seam_contract, or whose imports reach more than
// one upstream task, is still refused with the text it is refused with today.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { BudgetReceipt, TaskPacket } from '../shared/schemas'
import { measureTask } from '../supervisor/measure-task'
import { planWaves } from '../supervisor/plan-waves'
import type { PlanIssue } from '../supervisor/plan-waves'
import { normalizePlan, normalizeSeams } from '../supervisor/planner/normalize'
import type { NormalizeMeasure } from '../supervisor/planner/normalize'
import { CswarmError } from '../supervisor/support'
import { anchorOf, missionOf } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const NOW = new Date('2026-12-17T12:00:00Z')
const INVARIANT = 'rate(n) returns an integer number of basis points'

const cardOf = (seam?: { upstream_files: string[]; invariant: string }) => ({
  why: 'Payout fees must be computed from one shared rate table.',
  playbook: 'bugfix',
  door_type: 'two_way',
  data_shape: 'rate: number',
  verbatim_literals: [],
  boundary_matrix: [
    { case: 'on_point rate == 0', input: 'n=0', expected: '0' },
    { case: 'off_point rate == -1', input: 'n=-1', expected: 'RangeError' },
  ],
  error_partition: ['RangeError: 422 INVALID_RATE', 'otherwise: rethrow'],
  ...(seam === undefined ? {} : { seam_contract: seam }),
})

/** src/rates.js and src/fees.js are edited upstream; each importer imports what its name says. */
function repoOf(): TempRepo {
  const repo = tempRepo({ commit: false })
  repo.write('package.json', '{"name":"seam","type":"module","scripts":{"test":"node --test"}}\n')
  repo.write('src/rates.js', 'export const rate = n => n\n')
  repo.write('src/fees.js', 'export const fee = n => n * 2\n')
  repo.write('src/unrelated.js', 'export const other = 1\n')
  repo.write('src/payout.js', "import { rate } from './rates.js'\nexport const payout = n => rate(n)\n")
  repo.write('src/both.js', "import { rate } from './rates.js'\nimport { fee } from './fees.js'\nexport const both = n => rate(n) + fee(n)\n")
  repo.write('src/bare.js', "import { rate } from './rates.js'\nexport const bare = n => rate(n) + 1\n")
  repo.commit('fixture')
  mkdirSync(join(repo.root, '.swarm'), { recursive: true })
  return repo
}

function taskOf(id: string, file: string, depends: string[], card: Record<string, unknown>): Record<string, unknown> {
  return {
    task_id: id,
    title: `Task ${id} for the payout rate table`,
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: [file],
    depends_on: depends,
    satisfies_outcomes: ['OC-1'],
    produces_proofs: id === 'T0' ? ['PR-1'] : [],
    contract: `Implement the ${id} part of the payout rate table`,
    verify_cmd: 'npm test',
    spec_card: card,
  }
}

async function admit(repo: TempRepo, task: Record<string, unknown>): Promise<Record<string, unknown>> {
  const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
  expect(receipt.verdict, String(task.task_id)).toBe('ADMIT')
  return { ...task, receipt_hash: receipt.receipt_hash }
}

/** The deterministic offline measure (never a model turn), counting its calls. */
function countingMeasure(repo: TempRepo): { measure: NormalizeMeasure; calls: string[] } {
  const calls: string[] = []
  const measure: NormalizeMeasure = async (candidate, head) => {
    calls.push(String(candidate.task_id))
    return (await measureTask({ manifest: candidate, repo: repo.root, commit: head, offlineFallback: true })) as BudgetReceipt
  }
  return { measure, calls }
}

type Planned = Awaited<ReturnType<typeof planWaves>>

async function plan(repo: TempRepo, tasks: readonly Record<string, unknown>[], measure?: NormalizeMeasure): Promise<Planned | PlanIssue[]> {
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'npm test' }])
  writeFileSync(tasksPath, JSON.stringify({ tasks }))
  writeFileSync(boardPath, JSON.stringify({ mission: { ...missionOf(anchor, { goal: 'Payout fees use one shared rate table' }), merge_cmd: 'git merge --no-ff --no-edit' }, outcome_anchor: anchor, base_branch: 'main', status: 'APPROVED' }))
  try {
    return await planWaves({ tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3, ...(measure === undefined ? {} : { normalize: measure }) })
  } catch (error) {
    if (error instanceof CswarmError) return (error.details as PlanIssue[] | undefined) ?? [{ code: error.code, message: error.message }]
    throw error
  }
}

const issuesOf = (result: Planned | PlanIssue[]): PlanIssue[] => (Array.isArray(result) ? result : [])
const seamRefusals = (result: Planned | PlanIssue[]): [string | undefined, string][] => issuesOf(result).filter(issue => issue.code === 'PLAN_CHECK_MISSING_SEAM').map(issue => [issue.task_id, issue.message])
const packetsOf = (repo: TempRepo): TaskPacket[] => (JSON.parse(readFileSync(join(repo.root, '.swarm', 'task-packets.json'), 'utf8')) as { packets: TaskPacket[] }).packets

describe('a task that imports its upstream task\'s file but names another file in upstream_files', () => {
  it('passes after normalizing, with the imported file added and the card re-measured; without the normalizer it is refused', { timeout: 60_000 }, async () => {
    const repo = repoOf()
    const t0 = await admit(repo, taskOf('T0', 'src/rates.js', [], cardOf()))
    const t1 = await admit(repo, taskOf('T1', 'src/payout.js', ['T0'], cardOf({ upstream_files: ['src/unrelated.js'], invariant: INVARIANT })))

    const without = await plan(repo, [t0, t1])
    expect(seamRefusals(without).map(([id]) => id)).toEqual(['T1'])

    const { measure, calls } = countingMeasure(repo)
    const result = await plan(repo, [t0, t1], measure)
    expect(issuesOf(result)).toEqual([])
    const packet = packetsOf(repo).find(item => item.task_id === 'T1')
    expect(packet?.spec_card?.seam_contract).toEqual({ upstream_files: ['src/unrelated.js', 'src/rates.js'], invariant: INVARIANT })
    expect(packet?.receipt_hash).not.toBe(t1.receipt_hash)
    expect(calls).toEqual(['T1'])
    expect(Array.isArray(result) ? [] : (result.normalized ?? []).map(fix => [fix.task_id, fix.kind, fix.field, fix.from, fix.to])).toEqual([
      ['T1', 'seam', 'spec_card.seam_contract.upstream_files', 'src/unrelated.js', 'src/unrelated.js, src/rates.js'],
    ])
  })

  it('an ambiguous seam and a card with no invariant keep today\'s refusal while the unambiguous task beside them is fixed', { timeout: 90_000 }, async () => {
    const repo = repoOf()
    const t0 = await admit(repo, taskOf('T0', 'src/rates.js', [], cardOf()))
    const t2 = await admit(repo, taskOf('T2', 'src/fees.js', [], cardOf()))
    const fixable = await admit(repo, taskOf('T1', 'src/payout.js', ['T0'], cardOf({ upstream_files: ['src/unrelated.js'], invariant: INVARIANT })))
    // Imports src/rates.js (T0) and src/fees.js (T2): two possible upstream owners.
    const ambiguous = await admit(repo, taskOf('T3', 'src/both.js', ['T0', 'T2'], cardOf({ upstream_files: ['src/unrelated.js'], invariant: INVARIANT })))
    // Imports src/rates.js (T0) but has no seam_contract, so no invariant: the model's call.
    const noInvariant = await admit(repo, taskOf('T4', 'src/bare.js', ['T0'], cardOf()))
    const tasks = [t0, t2, fixable, ambiguous, noInvariant]

    const without = seamRefusals(await plan(repo, tasks))
    expect(without.map(([id]) => id).sort()).toEqual(['T1', 'T3', 'T4'])

    const { measure, calls } = countingMeasure(repo)
    const normalized = seamRefusals(await plan(repo, tasks, measure))
    expect(normalized).toEqual(without.filter(([id]) => id !== 'T1'))
    expect(calls).toEqual(['T1'])
  })
})

describe('a seam fill whose re-measure at head does not ADMIT', () => {
  it('is dropped: the task keeps its card and receipt, no seam fix is reported, and the refusal text is today\'s', { timeout: 60_000 }, async () => {
    const repo = repoOf()
    const t0 = await admit(repo, taskOf('T0', 'src/rates.js', [], cardOf()))
    const t1 = await admit(repo, taskOf('T1', 'src/payout.js', ['T0'], cardOf({ upstream_files: ['src/unrelated.js'], invariant: INVARIANT })))
    const { measure: real, calls } = countingMeasure(repo)
    const refuseT1: NormalizeMeasure = async (candidate, head) => (candidate.task_id === 'T1' ? { verdict: 'MUST_SPLIT', measured_initial: 900, max_initial_allowed: 800 } : real(candidate, head))

    const head = repo.git('rev-parse', 'HEAD')
    const direct = await normalizePlan({ tasks: [t0, t1], head, missionLiterals: [], receiptHeadOf: () => head, measure: refuseT1, importsOf: path => (path === 'src/payout.js' ? ['src/rates.js'] : []) })
    expect(direct.tasks[1]).toBe(t1)
    expect(direct.fixes.filter(fix => fix.kind === 'seam')).toEqual([])
    expect(direct.unfit).toEqual([])

    const without = seamRefusals(await plan(repo, [t0, t1]))
    const refused = await plan(repo, [t0, t1], refuseT1)
    expect(issuesOf(refused).map(issue => issue.code)).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    expect(seamRefusals(refused)).toEqual(without)
    expect(calls).toEqual([])
  })
})

describe('normalizeSeams', () => {
  const imports: Record<string, string[]> = { 'src/c.ts': ['src/a.ts', 'src/b.ts', 'src/x.ts'] }
  const importsOf = (path: string): string[] => imports[path] ?? []
  const pure = (id: string, edits: string[], depends: string[], seam?: { upstream_files: string[]; invariant: string }): Record<string, unknown> => ({ task_id: id, contract: id, edit_targets: edits, read_only_refs: [], depends_on: depends, spec_card: cardOf(seam) })

  it('adds every file the single upstream owner edits that the task imports, and only those', () => {
    const upstream = pure('U', ['src/a.ts', 'src/b.ts'], [])
    const task = pure('D', ['src/c.ts'], ['U'], { upstream_files: ['src/x.ts'], invariant: INVARIANT })
    const { tasks, fixes } = normalizeSeams([upstream, task], importsOf)
    expect((tasks[1]?.spec_card as { seam_contract?: unknown }).seam_contract).toEqual({ upstream_files: ['src/x.ts', 'src/a.ts', 'src/b.ts'], invariant: INVARIANT })
    expect(tasks[0]).toBe(upstream)
    expect(fixes.map(fix => [fix.task_id, fix.kind])).toEqual([['D', 'seam']])
  })

  it('leaves a fill that would pass the 8-file upstream_files cap to the model', () => {
    const upstream = pure('U', ['src/a.ts', 'src/b.ts'], [])
    const named = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'].map(name => `src/${name}.ts`)
    const task = pure('D', ['src/c.ts'], ['U'], { upstream_files: named, invariant: INVARIANT })
    const { tasks, fixes } = normalizeSeams([upstream, task], importsOf)
    expect(tasks[1]).toBe(task)
    expect(fixes).toEqual([])
  })

  it('resolves depends_on through a carrier (a merged task) but never rewrites the carrier', () => {
    const merged = { task_id: 'U', contract: 'U', edit_targets: ['src/a.ts'], read_only_refs: [], depends_on: [] }
    const task = pure('D', ['src/c.ts'], ['U'], { upstream_files: ['src/x.ts'], invariant: INVARIANT })
    const { tasks } = normalizeSeams([task], importsOf, [merged])
    expect((tasks[0]?.spec_card as { seam_contract?: { upstream_files?: string[] } }).seam_contract?.upstream_files).toEqual(['src/x.ts', 'src/a.ts'])
  })
})
