// Phase 2 · Wave planner and conflict engine. Temp git repos, zero live model or API calls.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { anchorHashPreimage, receiptSignedPayload, validateBoardState, validateTaskPacket } from '../shared/schemas'
import type { BoardState, BudgetReceipt, OutcomeAnchor, TaskPacket } from '../shared/schemas'
import { DETACHED_HEAD_BRANCH, initBoard, readBoard, updateBoard, upsertLedgerEntry } from '../supervisor/board-store'
import { measureTask } from '../supervisor/measure-task'
import { PLAN_DRAFT_FIELDS_DROPPED, findCycle, planWaves } from '../supervisor/plan-waves'
import type { PlanIssue, PlanOptions } from '../supervisor/plan-waves'
import { CswarmError, hmacSha256Hex, readReceiptKey, sha256Hex } from '../supervisor/support'
import { cleanupTemp, forbidNetwork, PLUGIN_ROOT, runCli, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const MEASURE_CLI = join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'scripts', 'measure-task.mjs')
const PLAN_CLI = join(PLUGIN_ROOT, 'skills', 'board-orchestration', 'scripts', 'plan-waves.mjs')
const NOW = new Date('2026-12-09T12:00:00Z')

function anchorOf(ocs: string[], prs: string[]): OutcomeAnchor {
  const body = {
    final_outcome_summary: 'Users can export any report as a valid CSV file',
    must_be_true: ocs.map(id => ({ id, assertion: `Outcome ${id} holds for every report` })),
    must_not_break: [{ id: 'INV-1', invariant: 'Existing JSON export output is unchanged' }],
    proof_contract: prs.map(id => ({ id, type: 'automated_test' as const, cmd: `npm test -- ${id.toLowerCase()}`, expected: `${id} suite passes` })),
  }
  return { anchor_hash: sha256Hex(anchorHashPreimage(body)), ...body }
}

function boardDraft(anchor: OutcomeAnchor, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mission: {
      mission_id: 'csv-export',
      goal: 'Add CSV export to reports',
      scope: ['src'],
      non_goals: ['PDF export'],
      constraints: ['No new dependencies'],
      acceptance: ['CSV opens in a spreadsheet'],
      open_questions: [],
      outcome_anchor: anchor,
      merge_cmd: 'git merge --no-ff --no-edit',
    },
    outcome_anchor: anchor,
    base_branch: 'main',
    status: 'APPROVED',
    ...extra,
  }
}

type TaskInput = {
  id: string
  tier?: 'haiku' | 'sonnet'
  edits?: string[]
  reads?: string[]
  deps?: string[]
  oc?: string[]
  pr?: string[]
  exclusive?: string[]
  upstream?: string[]
  contract?: string
}

function taskOf(input: TaskInput): Record<string, unknown> {
  const tier = input.tier ?? 'sonnet'
  return {
    task_id: input.id,
    title: `Build the ${input.id} slice of CSV export`,
    tier,
    read_only_refs: input.reads ?? [],
    edit_targets: tier === 'haiku' ? [] : (input.edits ?? [`src/${input.id.toLowerCase()}.ts`]),
    depends_on: input.deps ?? [],
    satisfies_outcomes: input.oc ?? ['OC-1'],
    produces_proofs: input.pr ?? [],
    contract: input.contract ?? `Implement the ${input.id} part of the CSV exporter`,
    verify_cmd: tier === 'haiku' ? '' : 'npm test',
    ...(input.exclusive === undefined ? {} : { exclusive_resources: input.exclusive }),
    ...(input.upstream === undefined ? {} : { upstream_creations: input.upstream }),
  }
}

/** Measures a task offline and attaches its receipt_hash (upstream_creations stays a measure-time input). */
async function admit(repo: TempRepo, task: Record<string, unknown>): Promise<Record<string, unknown>> {
  const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
  expect(receipt.verdict).toBe('ADMIT')
  const { upstream_creations: _upstream, ...rest } = task
  return { ...rest, receipt_hash: receipt.receipt_hash }
}

function writeInputs(repo: TempRepo, tasks: unknown[], board: Record<string, unknown>): PlanOptions {
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  writeFileSync(tasksPath, JSON.stringify({ tasks }))
  writeFileSync(boardPath, JSON.stringify(board))
  return { tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3 }
}

async function issuesOf(run: () => unknown): Promise<PlanIssue[]> {
  try {
    await run()
  } catch (error) {
    if (error instanceof CswarmError) return (error.details as PlanIssue[] | undefined) ?? [{ code: error.code, message: error.message }]
    throw error
  }
  throw new Error('expected the plan to be refused')
}

const codes = (issues: PlanIssue[]) => issues.map(issue => issue.code)

/** A repo with an admitted task per input, ready to plan (fresh .swarm/). */
async function setup(inputs: TaskInput[], anchor = anchorOf(['OC-1'], ['PR-1'])): Promise<{ repo: TempRepo; tasks: Record<string, unknown>[]; anchor: OutcomeAnchor }> {
  const repo = tempRepo()
  for (const input of inputs) for (const path of input.reads ?? []) if (!(input.upstream ?? []).includes(path.split(':')[0] as string)) repo.write(path.split(':')[0] as string, `${'line\n'.repeat(40)}`)
  repo.commit('fixture')
  const tasks: Record<string, unknown>[] = []
  for (const input of inputs) tasks.push(await admit(repo, taskOf(input)))
  return { repo, tasks, anchor }
}

const SIX = ['T-01', 'T-02', 'T-03', 'T-04', 'T-05', 'T-06'].map(id => ({ id, pr: id === 'T-06' ? ['PR-1'] : [] }))

describe('deterministic wave packing', () => {
  it('packs 6 disjoint admitted tasks into 2 waves of 3 and writes a valid board, packets and plan', async () => {
    const { repo, tasks, anchor } = await setup(SIX)
    const options = writeInputs(repo, [...tasks].reverse(), boardDraft(anchor))
    const result = await planWaves(options)
    expect(result.waves).toEqual([
      { wave_number: 1, task_ids: ['T-01', 'T-02', 'T-03'], worker_ids: ['w1-T-01', 'w1-T-02', 'w1-T-03'], reviewer_id: 'reviewer-w1' },
      { wave_number: 2, task_ids: ['T-04', 'T-05', 'T-06'], worker_ids: ['w2-T-04', 'w2-T-05', 'w2-T-06'], reviewer_id: 'reviewer-w2' },
    ])

    const board = JSON.parse(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')) as BoardState
    expect(validateBoardState(board)).toMatchObject({ ok: true })
    expect(board).toMatchObject({
      wave_number: 0,
      total_waves: 2,
      status: 'APPROVED',
      base_branch: 'main',
      base_commit: repo.git('rev-parse', 'HEAD'),
      staging_branch: 'swarm/csv-export',
      deterministic_zero_token_steps: 1,
      updated_at: NOW.toISOString(),
    })
    expect(board.waves[0]).toEqual({ wave_number: 1, phase: 'QUEUED', task_ids: ['T-01', 'T-02', 'T-03'], review_cycles: 0, reviewer_id: 'reviewer-w1' })
    expect(board.tasks['T-04']).toMatchObject({ wave: 2, worker_id: 'w2-T-04', tier: 'sonnet', status: 'QUEUED', max_turns: 40, title: 'Build the T-04 slice of CSV export' })
    const receipt = JSON.parse(readFileSync(join(repo.root, '.swarm', 'receipts', `${tasks[3]?.receipt_hash as string}.json`), 'utf8')) as BudgetReceipt
    expect(board.tasks['T-04']?.measured_initial_tokens).toBe(receipt.measured_initial)

    const packets = JSON.parse(readFileSync(result.packets_path, 'utf8')) as { packets: TaskPacket[] }
    expect(packets.packets.map(p => [p.worker_id, p.worktree])).toEqual([
      ['w1-T-01', '.swarm/wt/w1-T-01'],
      ['w1-T-02', '.swarm/wt/w1-T-02'],
      ['w1-T-03', '.swarm/wt/w1-T-03'],
      ['w2-T-04', '.swarm/wt/w2-T-04'],
      ['w2-T-05', '.swarm/wt/w2-T-05'],
      ['w2-T-06', '.swarm/wt/w2-T-06'],
    ])
    for (const packet of packets.packets) expect(validateTaskPacket(packet).ok).toBe(true)

    const plan = readFileSync(result.plan_path, 'utf8')
    for (const text of [
      '# cswarm execution plan · csv-export',
      '**Nothing is needed from you right now.**',
      '2 wave(s), at most 3 task(s) per wave, 6 task(s) in all',
      '`swarm/csv-export`',
      'fresh Opus 5.5 reviewer (`claude-opus-5-5`)',
      'Haiku 80k/95k · Sonnet 120k/150k · Opus 120k/150k',
      '## Wave 1 — Running next',
      '## Wave 2 — Queued, fresh workers + receipt refresh',
      '- **T-01** · Build the T-01 slice of CSV export — worker `w1-T-01` · Sonnet (`claude-sonnet-5-5`)',
      ' / 46,848 initial tokens · OC-1 · after: none',
      '1. `reviewer-w2` (`claude-opus-5-5`, fresh 0-history context)',
      'Outcome Audit Matrix over OC-1, INV-1, PR-1',
      '2. Deterministic merge & proof gate: `git merge --no-ff --no-edit`, then proofs PR-1 (`npm test -- pr-1`)',
      'Wave 1 contexts retire only after both pass',
      'woken only on `DONE`, `BLOCKED` or `NEEDS_USER`',
      '`/swarm-status` (progress) · `/swarm-tokens` (token ledger) · `/swarm-abort` (stop the swarm)',
    ]) {
      expect(plan).toContain(text)
    }
    expect(plan).not.toMatch(/\{\{|\}\}/)

    // Same inputs in another order: identical board and plan.
    const firstBoard = readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')
    writeInputs(repo, tasks, boardDraft(anchor))
    await planWaves(options)
    expect(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')).toBe(firstBoard)
    expect(readFileSync(result.plan_path, 'utf8')).toBe(plan)
  })

  it('honours --max-per-wave and refuses values outside 1..3', async () => {
    const { repo, tasks, anchor } = await setup(SIX)
    const options = writeInputs(repo, tasks, boardDraft(anchor))
    expect((await planWaves({ ...options, maxPerWave: 2 })).waves.map(w => w.task_ids)).toEqual([
      ['T-01', 'T-02'],
      ['T-03', 'T-04'],
      ['T-05', 'T-06'],
    ])
    expect(codes(await issuesOf(() => planWaves({ ...options, maxPerWave: 0 })))).toEqual(['USAGE'])
    expect(codes(await issuesOf(() => planWaves({ ...options, maxPerWave: 4 })))).toEqual(['USAGE'])
  })
})

describe('conflict separation', () => {
  it('write-write: two tasks editing one file never share a wave', async () => {
    const { repo, tasks, anchor } = await setup([
      { id: 'A', edits: ['src/shared.ts'], pr: ['PR-1'] },
      { id: 'B', edits: ['./src/shared.ts'] },
      { id: 'C' },
    ])
    const result = await planWaves(writeInputs(repo, tasks, boardDraft(anchor)))
    expect(result.waves.map(w => w.task_ids)).toEqual([['A', 'C'], ['B']])
  })

  it('read-after-write: a :start-end slice of an edited file conflicts without depends_on', async () => {
    const { repo, tasks, anchor } = await setup([
      { id: 'A', edits: ['src/a.ts'], pr: ['PR-1'] },
      { id: 'B', tier: 'haiku', reads: ['src/a.ts:10-30'] },
      { id: 'C', tier: 'haiku', reads: ['src/c.ts:1-5'] },
    ])
    const result = await planWaves(writeInputs(repo, tasks, boardDraft(anchor)))
    expect(result.waves.map(w => w.task_ids)).toEqual([['A', 'C'], ['B']])
  })

  it('shared exclusive_resources ("package.json") are forced apart, after normalization', async () => {
    const { repo, tasks, anchor } = await setup([
      { id: 'A', exclusive: ['package.json'], pr: ['PR-1'] },
      { id: 'B', exclusive: ['./package.json'] },
      { id: 'C', exclusive: ['DB:migrations'] },
      { id: 'D', exclusive: ['db:migrations'] },
    ])
    const result = await planWaves(writeInputs(repo, tasks, boardDraft(anchor)))
    expect(result.waves.map(w => w.task_ids)).toEqual([
      ['A', 'C'],
      ['B', 'D'],
    ])
  })
})

describe('greenfield creator -> reader (assumed_upstream_creations)', () => {
  const creator: TaskInput = { id: 'T-01', edits: ['src/new.ts'], pr: ['PR-1'] }
  const reader = (deps: string[]): TaskInput => ({ id: 'T-02', tier: 'haiku', reads: ['src/new.ts:1-20'], upstream: ['src/new.ts'], deps })

  it('admits the reader in a later wave when it depends on the creator', async () => {
    const { repo, tasks, anchor } = await setup([creator, reader(['T-01'])])
    const receipt = JSON.parse(readFileSync(join(repo.root, '.swarm', 'receipts', `${tasks[1]?.receipt_hash as string}.json`), 'utf8')) as BudgetReceipt
    expect(receipt.assumed_upstream_creations).toEqual(['src/new.ts'])
    const result = await planWaves(writeInputs(repo, tasks, boardDraft(anchor)))
    expect(result.waves.map(w => w.task_ids)).toEqual([['T-01'], ['T-02']])
  })

  it('refuses the reader when nothing it depends on creates the file', async () => {
    const { repo, tasks, anchor } = await setup([creator, reader([])])
    const issues = await issuesOf(() => planWaves(writeInputs(repo, tasks, boardDraft(anchor))))
    expect(issues).toEqual([expect.objectContaining({ code: 'UNPRODUCED_UPSTREAM_CREATION', task_id: 'T-02', ids: ['src/new.ts'] })])
  })
})

describe('receipt gate', () => {
  async function one(): Promise<{ repo: TempRepo; task: Record<string, unknown>; anchor: OutcomeAnchor }> {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    return { repo, task: tasks[0] as Record<string, unknown>, anchor }
  }

  function receiptFile(repo: TempRepo, hash: string): string {
    return join(repo.root, '.swarm', 'receipts', `${hash}.json`)
  }

  /** Re-signs a modified receipt with the repo's real key, as only measure-task should. */
  function forge(repo: TempRepo, receipt: BudgetReceipt): string {
    const hash = hmacSha256Hex(readReceiptKey(repo.root), receiptSignedPayload(receipt))
    writeFileSync(receiptFile(repo, hash), JSON.stringify({ ...receipt, receipt_hash: hash }))
    return hash
  }

  it('missing receipt', async () => {
    const { repo, task, anchor } = await one()
    const issues = await issuesOf(() => planWaves(writeInputs(repo, [{ ...task, receipt_hash: 'f'.repeat(64) }], boardDraft(anchor))))
    expect(codes(issues)).toEqual(['MISSING_RECEIPT'])
  })

  it('a MUST_SPLIT receipt never admits', async () => {
    const { repo, task, anchor } = await one()
    const receipt = JSON.parse(readFileSync(receiptFile(repo, task.receipt_hash as string), 'utf8')) as BudgetReceipt
    const hash = hmacSha256Hex(readReceiptKey(repo.root), receiptSignedPayload({ ...receipt, verdict: 'MUST_SPLIT' }))
    writeFileSync(receiptFile(repo, hash), JSON.stringify({ ...receipt, verdict: 'MUST_SPLIT', receipt_hash: hash }))
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [{ ...task, receipt_hash: hash }], boardDraft(anchor)))))).toEqual(['RECEIPT_NOT_ADMITTED'])
  })

  it('a tampered receipt fails HMAC verification', async () => {
    const { repo, task, anchor } = await one()
    const path = receiptFile(repo, task.receipt_hash as string)
    const receipt = JSON.parse(readFileSync(path, 'utf8')) as BudgetReceipt
    writeFileSync(path, JSON.stringify({ ...receipt, measured_initial: receipt.measured_initial - 1_000 }))
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [task], boardDraft(anchor)))))).toEqual(['INVALID_RECEIPT_SIGNATURE'])
    // A receipt signed with another key fails the same way.
    writeFileSync(path, JSON.stringify(receipt))
    writeFileSync(join(repo.root, '.swarm', 'receipt.key'), `${'0'.repeat(64)}\n`)
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [task], boardDraft(anchor)))))).toEqual(['INVALID_RECEIPT_SIGNATURE'])
  })

  it('edit_targets or contract changed after measurement', async () => {
    const { repo, task, anchor } = await one()
    const edited = { ...task, edit_targets: [...(task.edit_targets as string[]), 'src/extra.ts'] }
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [edited], boardDraft(anchor)))))).toEqual(['MANIFEST_RECEIPT_MISMATCH'])
    const recontracted = { ...task, contract: 'Implement the whole exporter at once' }
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [recontracted], boardDraft(anchor)))))).toEqual(['MANIFEST_RECEIPT_MISMATCH'])
    // Reordering or re-spelling paths is not a change.
    const respelled = { ...task, edit_targets: (task.edit_targets as string[]).map(p => `./${p}`) }
    expect((await planWaves(writeInputs(repo, [respelled], boardDraft(anchor)))).total_waves).toBe(1)
  })

  it('stale git_head: the base commit moved after measurement', async () => {
    const { repo, task, anchor } = await one()
    const measuredAt = repo.git('rev-parse', 'HEAD')
    repo.write('src/other.ts', 'moved\n')
    repo.commit('move HEAD')
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [task], boardDraft(anchor)))))).toEqual(['STALE_GIT_HEAD'])
    // A board stamped with the measured commit still plans.
    expect((await planWaves(writeInputs(repo, [task], boardDraft(anchor, { base_commit: measuredAt })))).total_waves).toBe(1)
  })

  it('stale policy_hash: measured under another policy', async () => {
    const { repo, task, anchor } = await one()
    const receipt = JSON.parse(readFileSync(receiptFile(repo, task.receipt_hash as string), 'utf8')) as BudgetReceipt
    const hash = forge(repo, { ...receipt, policy_hash: 'e'.repeat(64) })
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [{ ...task, receipt_hash: hash }], boardDraft(anchor)))))).toEqual(['STALE_POLICY_HASH'])
  })
})

describe('graph, anchor and coverage gates', () => {
  it('tampered anchor_hash', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    const tampered = { ...anchor, must_be_true: [{ id: 'OC-1', assertion: 'Something weaker than what was approved' }] }
    const issues = await issuesOf(() => planWaves(writeInputs(repo, tasks, { ...boardDraft(anchor), outcome_anchor: tampered })))
    expect(codes(issues)).toContain('INVALID_ANCHOR_HASH')
  })

  it('missing OC-* and PR-* coverage lists the exact ids', async () => {
    const anchor = anchorOf(['OC-1', 'OC-2', 'OC-3'], ['PR-1', 'PR-2'])
    const { repo, tasks } = await setup([{ id: 'T-01', oc: ['OC-2'], pr: ['PR-2'] }], anchor)
    const issues = await issuesOf(() => planWaves(writeInputs(repo, tasks, boardDraft(anchor))))
    expect(issues).toEqual([
      expect.objectContaining({ code: 'UNCOVERED_OUTCOMES', ids: ['OC-1', 'OC-3'] }),
      expect.objectContaining({ code: 'UNCOVERED_PROOFS', ids: ['PR-1'] }),
    ])
  })

  it('an explicit wave_proof_gates entry covers a proof no task produces', async () => {
    const anchor = anchorOf(['OC-1'], ['PR-1', 'PR-2'])
    const { repo, tasks } = await setup([{ id: 'T-01', pr: ['PR-1'] }], anchor)
    const result = await planWaves(writeInputs(repo, tasks, boardDraft(anchor, { wave_proof_gates: [{ proof_id: 'PR-2', wave: 'FINAL' }] })))
    expect(readFileSync(result.plan_path, 'utf8')).toContain('then proofs PR-1 (`npm test -- pr-1`), PR-2 (`npm test -- pr-2`)')
    const board = JSON.parse(readFileSync(result.board_path, 'utf8')) as BoardState
    expect(board.wave_proof_gates).toEqual([{ proof_id: 'PR-2', wave: 'FINAL' }])
    const tooLate = await issuesOf(() => planWaves(writeInputs(repo, tasks, boardDraft(anchor, { wave_proof_gates: [{ proof_id: 'PR-2', wave: 5 }] }))))
    expect(tooLate).toEqual([expect.objectContaining({ code: 'INVALID_WAVE_PROOF_GATES', ids: ['PR-2'] })])
  })

  it('a hallucinated OC-99 is refused', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', oc: ['OC-1', 'OC-99'], pr: ['PR-1'] }])
    expect(await issuesOf(() => planWaves(writeInputs(repo, tasks, boardDraft(anchor))))).toEqual([
      expect.objectContaining({ code: 'UNKNOWN_OUTCOME_OR_PROOF_ID', ids: ['OC-99'] }),
    ])
  })

  it('unknown depends_on id is reported before any cycle check', async () => {
    const { repo, tasks, anchor } = await setup([
      { id: 'T-01', deps: ['T-09'], pr: ['PR-1'] },
      { id: 'T-02', deps: ['T-02'] },
    ])
    expect(await issuesOf(() => planWaves(writeInputs(repo, tasks, boardDraft(anchor))))).toEqual([
      expect.objectContaining({ code: 'UNKNOWN_DEPENDENCY_ID', task_id: 'T-01', ids: ['T-09'] }),
    ])
  })

  it('a self-cycle and a 3-node cycle report the exact closed path', async () => {
    const self = await setup([{ id: 'T-01', deps: ['T-01'], pr: ['PR-1'] }])
    expect(await issuesOf(() => planWaves(writeInputs(self.repo, self.tasks, boardDraft(self.anchor))))).toEqual([
      expect.objectContaining({ code: 'DEPENDENCY_CYCLE', ids: ['T-01', 'T-01'] }),
    ])
    const three = await setup([
      { id: 'T-01', deps: ['T-03'], pr: ['PR-1'] },
      { id: 'T-02', deps: ['T-01'] },
      { id: 'T-03', deps: ['T-02'] },
      { id: 'T-04' },
    ])
    const issues = await issuesOf(() => planWaves(writeInputs(three.repo, three.tasks, boardDraft(three.anchor))))
    expect(issues).toEqual([expect.objectContaining({ code: 'DEPENDENCY_CYCLE', ids: ['T-01', 'T-03', 'T-02', 'T-01'] })])
    expect(issues[0]?.message).toBe('depends_on has a cycle: T-01 -> T-03 -> T-02 -> T-01')
    expect(findCycle(new Map([['A', ['B']], ['B', ['C']], ['C', ['B']]]))).toEqual(['B', 'C', 'B'])
    expect(findCycle(new Map([['A', []], ['B', ['A']]]))).toBeUndefined()
  })

  it('refuses empty, duplicate and unsafe task ids, and a board that is already running', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    const t = tasks[0] as Record<string, unknown>
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [], boardDraft(anchor)))))).toEqual(['EMPTY_TASKS'])
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [t, t], boardDraft(anchor)))))).toEqual(['DUPLICATE_TASK_ID'])
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [{ ...t, task_id: '../T-01' }, { ...t, task_id: 'T 2' }], boardDraft(anchor)))))).toEqual(['INVALID_TASK_ID', 'INVALID_TASK_ID'])
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [{ ...t, worker_id: 'w9-T-01' }], boardDraft(anchor)))))).toEqual(['INVALID_TASK'])
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, [t], boardDraft(anchor, { status: 'RUNNING' })))))).toEqual(['BOARD_NOT_PLANNABLE'])
  })
})

describe('#242 tolerant draft read', () => {
  /** The draft a newer cswarm-mod might write: a field this version does not know at the top, in the mission and in the anchor (outside its hashed part). */
  function newerDraft(anchor: OutcomeAnchor, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const draft = boardDraft({ ...anchor, x_anchor_note: 'n' } as OutcomeAnchor, { x_top: 1, ...extra })
    return { ...draft, mission: { ...(draft.mission as Record<string, unknown>), x_mission: true } }
  }

  it('plans a draft with unknown fields, drops them from the written board and reports each path', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    const result = await planWaves(writeInputs(repo, tasks, newerDraft(anchor)))
    expect(result.total_waves).toBe(1)
    const paths = ['$.x_top', '$.mission.x_mission', '$.mission.outcome_anchor.x_anchor_note', '$.outcome_anchor.x_anchor_note']
    const dropped = (result.warnings ?? []).filter(item => item.code === PLAN_DRAFT_FIELDS_DROPPED)
    expect(dropped.map(item => item.ids)).toEqual([paths])
    const board = JSON.parse(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')) as BoardState & Record<string, unknown>
    expect(validateBoardState(board)).toMatchObject({ ok: true })
    expect([board.x_top, (board.mission as Record<string, unknown>).x_mission, (board.outcome_anchor as Record<string, unknown>).x_anchor_note]).toEqual([undefined, undefined, undefined])
    // The user sees the drop too: one supervisor decision on the planned board names every dropped path.
    const decisions = board.decisions.filter(item => item.decision.startsWith(`${PLAN_DRAFT_FIELDS_DROPPED} `))
    expect(decisions.map(item => [item.by, item.at])).toEqual([['supervisor', NOW.toISOString()]])
    expect(paths.filter(path => !(decisions[0]?.decision ?? '').includes(path))).toEqual([])
  })

  it('drops an unknown field nested in a section the plan carries over (decisions, agent_ledger, escalation)', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    const kept = { at: '2026-12-09T11:00:00.000Z', by: 'user' as const, decision: 'approved the plan' }
    const draft = boardDraft(anchor, { decisions: [{ ...kept, x_new: 1 }], escalation: { at: '2026-12-09T11:00:00.000Z', reason: 'asked', x_esc: 'e' } })
    const result = await planWaves(writeInputs(repo, tasks, draft))
    expect((result.warnings ?? []).filter(item => item.code === PLAN_DRAFT_FIELDS_DROPPED).map(item => item.ids)).toEqual([['$.decisions[0].x_new', '$.escalation.x_esc']])
    const board = JSON.parse(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')) as BoardState
    expect(validateBoardState(board)).toMatchObject({ ok: true })
    expect(board.decisions[0]).toEqual(kept)
    expect(board.escalation).toEqual({ at: '2026-12-09T11:00:00.000Z', reason: 'asked' })
  })

  it('still refuses a draft past planning, and only for that, when it also has an unknown field', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, tasks, newerDraft(anchor, { status: 'RUNNING' })))))).toEqual(['BOARD_NOT_PLANNABLE'])
  })

  it('still refuses an invalid or tampered anchor beside an unknown field', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    const invalid = { ...newerDraft(anchor), outcome_anchor: { ...anchor, must_be_true: 'OC-1', x_anchor_note: 'n' } }
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, tasks, invalid))))).toEqual(['INVALID_ANCHOR'])
    const tampered = { ...newerDraft(anchor), outcome_anchor: { ...anchor, anchor_hash: 'a'.repeat(64), x_anchor_note: 'n' } }
    expect(codes(await issuesOf(() => planWaves(writeInputs(repo, tasks, tampered))))).toEqual(['INVALID_ANCHOR_HASH', 'INVALID_ANCHOR_HASH'])
  })

  it('refuses an anchor whose signed hash covers a field it would drop, naming that field', async () => {
    const { repo, tasks } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    // A newer writer hashed an outcome with a field this version does not know: dropping it changes the anchor.
    const base = anchorOf(['OC-1'], ['PR-1'])
    const body = { ...base, must_be_true: [{ ...base.must_be_true[0], x_weight: 2 }] }
    const signed = { ...body, anchor_hash: sha256Hex(anchorHashPreimage(body as OutcomeAnchor)) } as OutcomeAnchor
    const issues = await issuesOf(() => planWaves(writeInputs(repo, tasks, boardDraft(signed))))
    expect(codes(issues)).toEqual(['INVALID_ANCHOR_HASH'])
    expect(issues[0]?.message).toContain('$.outcome_anchor.must_be_true[0].x_weight')
  })
})

describe('one lock and schema contract with board-store', () => {
  const ledgerEntry = (id: string) => ({
    agent_run_id: id,
    role: 'scout' as const,
    wave: 0,
    task_title: 'Scout the report exporters',
    tier: 'scout' as const,
    primary_model: 'claude-haiku-5-5',
    turns_completed: 1,
    peak_step_context_tokens: 1_000,
    soft_cap: 40_000,
    hard_cap: 40_000,
    cap_status: 'OK' as const,
    fresh_input_tokens: 10,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 5,
    total_tokens: 15,
    accounting_source: 'RECONCILED_MODEL_USAGE' as const,
    lifecycle_status: 'DONE' as const,
    started_at: '2026-12-09T11:00:00.000Z',
    finished_at: '2026-12-09T11:00:01.000Z',
  })

  // #211: 325 ms solo. The race stays. Under load the plan can hold the lock past a ledger update's
  // default 5 s lock wait (BOARD_LOCK_TIMEOUT), and the test the 5 s default: the updates wait up to
  // 30 s (~90x solo) inside a 60 s test.
  it('plans a board initialized by board-store while ledger updates race it, losing neither', { timeout: 60_000 }, async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }, { id: 'T-02' }])
    const draft = boardDraft(anchor)
    await initBoard({ repoRoot: repo.root, mission: draft.mission as BoardState['mission'], supervisor_pid: process.pid, now: new Date('2026-12-09T11:00:00Z') })
    const options = writeInputs(repo, tasks, JSON.parse(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')) as Record<string, unknown>)
    const results = await Promise.all([
      upsertLedgerEntry(repo.root, ledgerEntry('scout-a'), { lockTimeoutMs: 30_000 }),
      planWaves(options),
      upsertLedgerEntry(repo.root, ledgerEntry('scout-b'), { lockTimeoutMs: 30_000 }),
    ])
    expect(results[1].total_waves).toBe(1)
    const board = readBoard(repo.root)
    expect(board.waves.map(wave => wave.task_ids)).toEqual([['T-01', 'T-02']])
    expect(board.agent_ledger.map(entry => entry.agent_run_id).sort()).toEqual(['scout-a', 'scout-b'])
    expect(board.supervisor_pid).toBe(process.pid)
    expect(existsSync(`${join(repo.root, '.swarm', 'board.json')}.lock`)).toBe(false)
  })

  it('never overwrites a started board, even from another draft path', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    const options = writeInputs(repo, tasks, boardDraft(anchor))
    // A RUNNING board sits at .swarm/board.json; the plan reads its draft from another path.
    const running = await updateBoardFromDraftPath(repo, options)
    expect(codes(await issuesOf(() => planWaves(running)))).toEqual(['BOARD_NOT_PLANNABLE'])
  })

  it('records a detached primary checkout as DETACHED_HEAD instead of refusing the plan', async () => {
    const { repo, tasks, anchor } = await setup([{ id: 'T-01', pr: ['PR-1'] }])
    repo.git('checkout', '-q', '--detach', 'HEAD')
    const { base_branch: _branch, ...draft } = boardDraft(anchor)
    const result = await planWaves(writeInputs(repo, tasks, draft))
    expect(result.total_waves).toBe(1)
    expect(readBoard(repo.root).base_branch).toBe(DETACHED_HEAD_BRANCH)
  })
})

/** Moves the draft writeInputs wrote to `.swarm/draft.json` and puts a RUNNING board back in place. */
async function updateBoardFromDraftPath(repo: TempRepo, options: PlanOptions): Promise<PlanOptions> {
  const draftPath = join(repo.root, '.swarm', 'draft.json')
  writeFileSync(draftPath, readFileSync(options.boardPath, 'utf8'))
  rmSync(options.boardPath)
  const anchor = (JSON.parse(readFileSync(draftPath, 'utf8')) as { outcome_anchor: OutcomeAnchor }).outcome_anchor
  await initBoard({ repoRoot: repo.root, mission: boardDraft(anchor).mission as BoardState['mission'] })
  await updateBoard(repo.root, draft => {
    draft.status = 'RUNNING'
  })
  return { ...options, boardPath: draftPath }
}

describe('end-to-end CLI', () => {
  it('measures with measure-task.mjs and plans with plan-waves.mjs from the repo root', async () => {
    const repo = tempRepo()
    repo.write('src/report.ts', 'export const report = () => []\n')
    repo.commit('fixture')
    const anchor = anchorOf(['OC-1'], ['PR-1'])
    const admitted: Record<string, unknown>[] = []
    for (const input of [{ id: 'T-01', edits: ['src/csv.ts'], reads: ['src/report.ts:1-1'], pr: ['PR-1'] }, { id: 'T-02', tier: 'haiku' as const, reads: ['src/report.ts'] }]) {
      repo.write('.swarm/candidate.json', JSON.stringify(taskOf(input)))
      const run = await runCli(MEASURE_CLI, ['--manifest', '.swarm/candidate.json', '--repo', '.'], repo.root)
      expect([run.code, run.json.verdict, run.json.measurement_mode]).toEqual([0, 'ADMIT', 'pessimistic_fallback'])
      admitted.push({ ...taskOf(input), receipt_hash: run.json.receipt_hash })
    }
    repo.write('.swarm/tasks.json', JSON.stringify({ tasks: admitted }))
    repo.write('.swarm/board.json', JSON.stringify(boardDraft(anchor)))
    const args = ['--tasks', '.swarm/tasks.json', '--board', '.swarm/board.json', '--out', '.swarm/execution-plan.md', '--max-per-wave', '3']
    const plan = await runCli(PLAN_CLI, args, repo.root)
    expect(plan.code).toBe(0)
    // T-01 edits src/csv.ts and reads report.ts; T-02 only reads report.ts: no conflict.
    expect(plan.json).toMatchObject({ ok: true, total_waves: 1, waves: [{ wave_number: 1, task_ids: ['T-01', 'T-02'], worker_ids: ['w1-T-01', 'w1-T-02'] }] })
    expect(existsSync(join(repo.root, '.swarm', 'execution-plan.md'))).toBe(true)
    expect(validateBoardState(JSON.parse(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8'))).ok).toBe(true)
    expect(repo.git('status', '--porcelain')).toBe('')

    // Planning the now-written board again is fine (still wave 0); a refused plan exits 1 with issues.
    repo.write('.swarm/tasks.json', JSON.stringify({ tasks: [{ ...admitted[0], contract: 'Changed after measuring it' }] }))
    const refused = await runCli(PLAN_CLI, args, repo.root)
    expect(refused.code).toBe(1)
    expect(refused.json.error).toMatchObject({ code: 'MANIFEST_RECEIPT_MISMATCH', details: [expect.objectContaining({ task_id: 'T-01' })] })
    const usage = await runCli(PLAN_CLI, ['--tasks', 'x', '--board', 'y', '--out', 'z', '--max-per-wave', '4'], repo.root)
    expect([usage.code, (usage.json.error as { code: string }).code]).toEqual([2, 'USAGE'])
  })
})
