// #24 (E10.1): one rule registry (supervisor/gates/rules.ts). Each rule is declared once; plan-check,
// measure, spawn-gate and the planner/reviewer prompts all read it. Temp git repos only: no model calls.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { BudgetReceipt, SpecCard, TaskPacket } from '../shared/schemas'
import { updateBoard } from '../supervisor/board-store'
import { RULES_FILE, scanRuleDefinitions, staticAudit } from '../supervisor/code-review-check'
import { PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, PROOF_ARTIFACT_SCOPE, RULES, TASK_TOO_MUCH_WORK, promptTextOf, setRuleKind } from '../supervisor/gates/rules'
import { CONTRACT_WORK_MAX_WORDS, measureTask } from '../supervisor/measure-task'
import { writeBoundPackets } from '../supervisor/packet-store'
import { planCheck, planCheckAdvisories, planCheckTask } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { planWaves } from '../supervisor/plan-waves'
import type { PlanOptions } from '../supervisor/plan-waves'
import { ORCHESTRATOR_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT } from '../supervisor/prompts'
import { SpawnGate } from '../supervisor/spawn-gate'
import { CswarmError } from '../supervisor/support'
import { initStagingWorktree } from '../supervisor/worktree-manager'
import { MISSION_ID, anchorOf, missionOf } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const NOW = new Date('2026-12-11T12:00:00Z')
const LITERAL = 'X-Escrow-Fee-Cents'
const CARD: SpecCard = {
  why: 'Payout responses drop the escrow fee header, so the ledger reconciles to zero.',
  playbook: 'bugfix',
  door_type: 'two_way',
  verbatim_literals: [LITERAL],
  boundary_matrix: [
    { case: 'off_point fee', input: 'amount=0', expected: 'header absent' },
    { case: 'on_point fee', input: 'amount=1', expected: `${LITERAL}: 1` },
  ],
  error_partition: ['negative amount: 400', 'otherwise: 500'],
}
/** CARD with its error partition's "otherwise:" rule lost: INCOMPLETE_ERROR_PARTITION fires on it. */
const LOST: SpecCard = { ...CARD, error_partition: ['negative amount: 400'] }

const codesOf = (issues: readonly { code: string }[]) => issues.map(issue => issue.code)

/** Runs `body` with rule `id` set to `kind`, restoring the previous kind afterwards. */
async function withKind<T>(id: string, kind: 'invariant' | 'advisory', body: () => Promise<T> | T): Promise<T> {
  const previous = setRuleKind(id, kind)
  try {
    return await body()
  } finally {
    setRuleKind(id, previous)
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CswarmError) return error.code
    throw error
  }
  return undefined
}

function candidate(id: string, card?: SpecCard): Record<string, unknown> {
  return {
    task_id: id,
    title: `Build the ${id} slice of the fee header`,
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: [`src/${id.toLowerCase()}.ts`],
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: id === 'T1' ? ['PR-1'] : [],
    contract: `Implement the ${id} part of the ${LITERAL} header`,
    verify_cmd: 'npm test',
    ...(card === undefined ? {} : { spec_card: card }),
  }
}

/** Measures the candidates offline at HEAD and writes tasks.json + board.json for planWaves. */
async function planInputs(repo: TempRepo, tasks: readonly Record<string, unknown>[]): Promise<PlanOptions> {
  const admitted: Record<string, unknown>[] = []
  for (const task of tasks) {
    const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    admitted.push({ ...task, receipt_hash: receipt.receipt_hash })
  }
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'npm test' }])
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  writeFileSync(tasksPath, JSON.stringify({ tasks: admitted }))
  writeFileSync(boardPath, JSON.stringify({ mission: { ...missionOf(anchor, { goal: `Payout responses carry the '${LITERAL}' header` }), merge_cmd: 'git merge --no-ff --no-edit' }, outcome_anchor: anchor, base_branch: 'main', status: 'APPROVED' }))
  return { tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3 }
}

/** A planned, staged repo whose bound T1 packet carries `card` (measured and signed as a key holder would). */
async function boundRepo(card: SpecCard): Promise<TempRepo> {
  const repo = tempRepo()
  repo.write('src/a.ts', 'export const a = 1\n')
  repo.commit('src')
  const head = repo.git('rev-parse', 'HEAD')
  await planWaves(await planInputs(repo, [candidate('T1', CARD)]))
  initStagingWorktree(repo.root, MISSION_ID, head)
  await updateBoard(repo.root, draft => {
    draft.wave_number = 1
  })
  const packetsPath = join(repo.root, '.swarm', 'task-packets.json')
  const file = JSON.parse(readFileSync(packetsPath, 'utf8')) as { base_commit: string; packets: TaskPacket[] }
  const t1 = file.packets.find(packet => packet.task_id === 'T1') as TaskPacket
  t1.spec_card = card
  const receipt = (await measureTask({ manifest: candidate('T1', card), repo: repo.root, offlineFallback: true })) as BudgetReceipt
  t1.receipt_hash = receipt.receipt_hash
  await updateBoard(repo.root, draft => void writeBoundPackets(repo.root, file, draft))
  return repo
}

async function admitCode(repo: TempRepo): Promise<string | undefined> {
  const gate = new SpawnGate({ repoRoot: repo.root })
  try {
    const lease = await gate.admit({ taskId: 'T1', waveNumber: 1 })
    lease.release()
    return undefined
  } catch (error) {
    if (error instanceof CswarmError) return error.code
    throw error
  }
}

describe('prompt fragments are generated from the registry', () => {
  it('snapshot: the prompt fragment, kind and sites of every registry rule', () => {
    const fragments = RULES.map(entry => ({ id: entry.id, kind: entry.kind, sites: [...entry.sites], promptText: entry.promptText ?? null }))
    expect(fragments).toMatchSnapshot()
  })

  it('each planner-prompt and reviewer-prompt rule fragment is what the system prompts carry', () => {
    const planner = RULES.filter(entry => entry.sites.includes('planner-prompt')).map(entry => entry.id)
    const reviewer = RULES.filter(entry => entry.sites.includes('reviewer-prompt')).map(entry => entry.id)
    expect(planner.length).toBeGreaterThan(0)
    expect(reviewer).toEqual([PROOF_ARTIFACT_SCOPE])
    expect(planner.filter(id => !ORCHESTRATOR_SYSTEM_PROMPT.includes(promptTextOf(id)))).toEqual([])
    expect(reviewer.filter(id => !REVIEWER_SYSTEM_PROMPT.includes(promptTextOf(id)))).toEqual([])
  })

  it('changing a fragment in the registry changes the prompts (the text is read from it, not copied)', async () => {
    vi.resetModules()
    vi.doMock('../supervisor/gates/rules', async original => ({ ...((await original()) as Record<string, unknown>), promptTextOf: (id: string) => `<<RULE:${id}>>` }))
    try {
      const prompts = await import('../supervisor/prompts')
      const marked = (text: string) => RULES.map(entry => entry.id).filter(id => text.includes(`<<RULE:${id}>>`))
      const planner = RULES.filter(entry => entry.sites.includes('planner-prompt') && entry.promptText !== undefined).map(entry => entry.id)
      expect(marked(prompts.ORCHESTRATOR_SYSTEM_PROMPT)).toEqual(planner)
      expect(marked(prompts.REVIEWER_SYSTEM_PROMPT)).toEqual([PROOF_ARTIFACT_SCOPE])
    } finally {
      vi.doUnmock('../supervisor/gates/rules')
      vi.resetModules()
    }
  })
})

describe('a rule toggled in the registry changes plan-check and spawn-gate together', () => {
  const input = { tasks: [candidate('T1', LOST) as unknown as PlanCheckTask], missionLiterals: [LITERAL] }

  it('plan-check: an invariant refuses; the same rule as an advisory is reported, never refused', async () => {
    expect(codesOf(planCheck(input))).toEqual([PLAN_CHECK_INCOMPLETE_ERROR_PARTITION])
    expect(codesOf(planCheckTask(input.tasks[0] as PlanCheckTask, { tasks: input.tasks }))).toEqual([PLAN_CHECK_INCOMPLETE_ERROR_PARTITION])
    expect(planCheckAdvisories(input)).toEqual([])
    await withKind(PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, 'advisory', () => {
      expect(planCheck(input)).toEqual([])
      expect(planCheckTask(input.tasks[0] as PlanCheckTask, { tasks: input.tasks })).toEqual([])
      expect(codesOf(planCheckAdvisories(input))).toEqual([PLAN_CHECK_INCOMPLETE_ERROR_PARTITION])
    })
  })

  it('spawn-gate: the bound packet is refused while the rule is an invariant and admitted while it is an advisory', { timeout: 60_000 }, async () => {
    const repo = await boundRepo(LOST)
    expect(await admitCode(repo)).toBe('PLAN_CHECK_FAILED')
    expect(await withKind(PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, 'advisory', () => admitCode(repo))).toBeUndefined()
    expect(await admitCode(repo)).toBe('PLAN_CHECK_FAILED')
  })

  it('measure: an advisory workload rule becomes a receipt warning instead of a refusal', { timeout: 60_000 }, async () => {
    const repo = tempRepo()
    repo.write('src/a.js', 'export const a = 1\n')
    repo.commit('src')
    const manifest = {
      task_id: 'T1', title: 'one long contract', tier: 'sonnet', edit_targets: ['src/a.js'], read_only_refs: [], depends_on: [], verify_cmd: 'true',
      contract: Array.from({ length: CONTRACT_WORK_MAX_WORDS + 1 }, (_, index) => `word${index}`).join(' '),
    }
    expect(await codeOf(measureTask({ manifest, repo: repo.root, offlineFallback: true }))).toBe(TASK_TOO_MUCH_WORK)
    const receipt = (await withKind(TASK_TOO_MUCH_WORK, 'advisory', () => measureTask({ manifest, repo: repo.root, offlineFallback: true }))) as BudgetReceipt
    expect(receipt.verdict).toBe('ADMIT')
    expect(receipt.warnings.filter(line => line.startsWith(`${TASK_TOO_MUCH_WORK}:`))).toHaveLength(1)
  })
})

describe('review:check: each rule id is defined in exactly one place', () => {
  it('the real tree has one definition per rule id, all in gates/rules.ts', () => {
    const row = staticAudit(PLUGIN_ROOT).rows.find(entry => entry.label.includes(RULES_FILE.replace('supervisor/', '')))
    expect(row?.findings).toEqual([])
  })

  it('a second definition of a rule id elsewhere, or none in gates/rules.ts, is a finding', () => {
    const id = PLAN_CHECK_INCOMPLETE_ERROR_PARTITION
    const home = `export const ${id} = '${id}'\n`
    expect(scanRuleDefinitions(new Map([[RULES_FILE, home]]), [id])).toEqual([])
    const twice = scanRuleDefinitions(new Map([[RULES_FILE, home], ['supervisor/plan-check.ts', `const LOCAL = '${id}'\n`]]), [id])
    expect(twice.map(finding => [finding.check, finding.file])).toEqual([['rule-registry', 'supervisor/plan-check.ts']])
    const inline = scanRuleDefinitions(new Map([[RULES_FILE, home], ['supervisor/measure-task.ts', `x({ id: "${id}" })\n`]]), [id])
    expect(inline.map(finding => finding.file)).toEqual(['supervisor/measure-task.ts'])
    expect(scanRuleDefinitions(new Map([['supervisor/plan-check.ts', home]]), [id]).map(finding => finding.check)).toEqual(['rule-registry'])
  })
})
