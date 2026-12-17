// #24 (E10.1): one rule registry (supervisor/gates/rules.ts). Each rule is declared once; plan-check,
// measure, spawn-gate and the planner/reviewer prompts all read it. Temp git repos only: no model calls.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { BudgetReceipt, SpecCard, TaskPacket } from '../shared/schemas'
import { updateBoard } from '../supervisor/board-store'
import { RULES_FILE, scanRuleDefinitions, staticAudit } from '../supervisor/code-review-check'
import { PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, PLAN_CHECK_SPRAYED_LITERALS, PROOF_ARTIFACT_GRANT, PROOF_ARTIFACT_GRANT_RULE, RULES, TASK_TOO_MUCH_WORK, promptTextOf, setRuleKind } from '../supervisor/gates/rules'
import { CONTRACT_WORK_MAX_WORDS, measureTask } from '../supervisor/measure-task'
import { writeBoundPackets } from '../supervisor/packet-store'
import { planCheck, planCheckAdvisories, planCheckTask, planCheckWarnings } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { planWaves } from '../supervisor/plan-waves'
import type { PlanOptions } from '../supervisor/plan-waves'
import { ORCHESTRATOR_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT, buildSonnetCoderPrompt, loadInjectedFiles } from '../supervisor/prompts'
import { SpawnGate } from '../supervisor/spawn-gate'
import { CswarmError } from '../supervisor/support'
import { SdkAgentTransport } from '../supervisor/transport'
import type { AgentTransportRequest, SdkQueryFn } from '../supervisor/transport'
import { commitWorkerEditTargets, createWorkerWorktree, initStagingWorktree } from '../supervisor/worktree-manager'
import { MISSION_ID, anchorOf, cand, missionOf, repoWith } from './engine-fixtures'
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
  await initStagingWorktree(repo.root, MISSION_ID, head)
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
  it('snapshot: the generated prompt lines (orchestrator rules 2 and 2c, reviewer line 2)', () => {
    const lineOf = (prompt: string, prefix: string) => prompt.split('\n').filter(line => line.startsWith(prefix))
    expect({
      orchestrator: [...lineOf(ORCHESTRATOR_SYSTEM_PROMPT, '2. '), ...lineOf(ORCHESTRATOR_SYSTEM_PROMPT, '2c. ')],
      reviewer: lineOf(REVIEWER_SYSTEM_PROMPT, '2. '),
    }).toMatchSnapshot()
  })

  it('each planner-prompt and reviewer-prompt rule fragment is what the system prompts carry', () => {
    const planner = RULES.filter(entry => entry.sites.includes('planner-prompt')).map(entry => entry.id)
    const reviewer = RULES.filter(entry => entry.sites.includes('reviewer-prompt')).map(entry => entry.id)
    expect(planner.length).toBeGreaterThan(0)
    expect(reviewer).toEqual([PROOF_ARTIFACT_GRANT])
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
      expect(marked(prompts.REVIEWER_SYSTEM_PROMPT)).toEqual([PROOF_ARTIFACT_GRANT])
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

  it('plan_waves: a demoted rule is returned among the plan warnings and never refuses the plan', { timeout: 60_000 }, async () => {
    const plan = async () => {
      const repo = tempRepo()
      repo.write('src/a.ts', 'export const a = 1\n')
      repo.commit('src')
      return planWaves(await planInputs(repo, [candidate('T1', LOST)]))
    }
    expect(await codeOf(plan())).toBe(PLAN_CHECK_INCOMPLETE_ERROR_PARTITION)
    const result = await withKind(PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, 'advisory', plan)
    expect(result.total_waves).toBe(1)
    expect((result.warnings ?? []).map(item => [item.code, item.task_id])).toEqual([[PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, 'T1']])
  })

  it('literal spray is a registry rule: an advisory warning, a refusal once it is an invariant', async () => {
    const literals = ['A-One', 'B-Two', 'C-Three']
    const tasks = ['T1', 'T2', 'T3'].map(id => ({ ...candidate(id, { ...CARD, verbatim_literals: literals }), contract: literals.join(' ') }) as unknown as PlanCheckTask)
    const spray = { tasks, missionLiterals: [] }
    expect(codesOf(planCheckWarnings(spray))).toEqual([PLAN_CHECK_SPRAYED_LITERALS])
    expect(planCheck(spray)).toEqual([])
    await withKind(PLAN_CHECK_SPRAYED_LITERALS, 'invariant', () => {
      expect(planCheckWarnings(spray)).toEqual([])
      expect(codesOf(planCheck(spray))).toEqual([PLAN_CHECK_SPRAYED_LITERALS])
    })
  })

  it('measure: an advisory workload rule is a receipt warning; as an invariant it is a MUST_SPLIT refusal', { timeout: 60_000 }, async () => {
    const repo = tempRepo()
    repo.write('src/a.js', 'export const a = 1\n')
    repo.commit('src')
    const manifest = {
      task_id: 'T1', title: 'one long contract', tier: 'sonnet', edit_targets: ['src/a.js'], read_only_refs: [], depends_on: [], verify_cmd: 'true',
      contract: Array.from({ length: CONTRACT_WORK_MAX_WORDS + 1 }, (_, index) => `word${index}`).join(' '),
    }
    // v0.2 E7.2 (#62): TASK_TOO_MUCH_WORK is an advisory; an invariant answers MUST_SPLIT with its reason, never a throw.
    const receipt = (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict).toBe('ADMIT')
    expect(receipt.warnings.filter(line => line.startsWith(`${TASK_TOO_MUCH_WORK}:`))).toHaveLength(1)
    const refused = await withKind(TASK_TOO_MUCH_WORK, 'invariant', () => measureTask({ manifest, repo: repo.root, offlineFallback: true }))
    expect([refused.verdict, refused.refusals?.map(item => item.code), 'receipt_hash' in refused]).toEqual(['MUST_SPLIT', [TASK_TOO_MUCH_WORK], false])
  })
})

describe('the proof-artifact grant is the executor scope check', () => {
  /** Commits a worker that edited its target plus `extra`, with verify outputs on; returns [committed, discarded]. */
  async function commitWith(id: string, extra: string): Promise<[string[], string[]]> {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    repo.commit('src')
    await initStagingWorktree(repo.root, MISSION_ID, repo.git('rev-parse', 'HEAD'))
    const task = { task_id: id, worker_id: `w1-${id}`, edit_targets: ['src/a.ts'] } as TaskPacket
    const worker = await createWorkerWorktree(repo.root, MISSION_ID, task.worker_id)
    writeFileSync(join(worker.worktreePath, 'src/a.ts'), 'export const a = 2\n')
    mkdirSync(join(worker.worktreePath, extra, '..'), { recursive: true })
    writeFileSync(join(worker.worktreePath, extra), 'row\n')
    const commit = await commitWorkerEditTargets(repo.root, MISSION_ID, task, undefined, { verifyOutputs: true })
    return [commit.committedPaths, commit.discardedPaths]
  }

  it('the executor keeps what the registry grant allows and discards what it does not', { timeout: 30_000 }, async () => {
    expect(await commitWith('g1', 'verify/ledger.tsv')).toEqual([['src/a.ts', 'verify/ledger.tsv'], []])
    const narrowed = vi.spyOn(PROOF_ARTIFACT_GRANT_RULE, 'grants').mockReturnValue(false)
    try {
      expect(await commitWith('g2', 'verify/ledger.tsv')).toEqual([['src/a.ts'], ['verify/ledger.tsv']])
      narrowed.mockImplementation(({ file }) => file === 'docs/proof.md')
      expect(await commitWith('g3', 'docs/proof.md')).toEqual([['docs/proof.md', 'src/a.ts'], []])
    } finally {
      narrowed.mockRestore()
    }
  })

  type FakeTool = { name: string; handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }

  /** Runs one sonnet worker (verifyOutputs on) through SdkAgentTransport on a fake SDK; returns each tool answer. */
  async function workerWrites(calls: readonly [string, Record<string, unknown>][]): Promise<{ answers: string[]; ledger: string }> {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'verify/ledger.tsv': 'old\n' })
    let tools: FakeTool[] = []
    const answers: string[] = []
    const factory = (_name: string, list: unknown[]) => {
      tools = list as FakeTool[]
      return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
    }
    const query = ((args: { prompt: AsyncIterable<unknown> }) =>
      (async function* () {
        await args.prompt[Symbol.asyncIterator]().next()
        for (const [name, input] of calls) answers.push((await (tools.find(item => item.name === name) as FakeTool).handler(input)).content.map(part => part.text).join(''))
        yield { type: 'result', subtype: 'success', is_error: false, result: '{"status":"DONE","files_changed":[],"verify":{"cmd":"x","exit_code":0,"passed":true,"summary":"ok"},"notes":"n"}', modelUsage: {} }
      })()) as unknown as SdkQueryFn
    const task = { ...cand('T1', { edit_targets: ['src/a.ts'], verify_cmd: 'true' }), worker_id: 'w1-T1', worktree: '.swarm/wt/w1-T1', receipt_hash: 'f'.repeat(64) } as TaskPacket
    const head = repo.git('rev-parse', 'HEAD')
    const prompt = buildSonnetCoderPrompt({ mission: missionOf(anchorOf(['OC-1'], [])), task, files: loadInjectedFiles(repo.root, head, task) })
    const request: AgentTransportRequest = { role: 'sonnet_coder', agentRunId: 'w1-T1', ledgerRole: 'worker', missionId: MISSION_ID, wave: 1, taskId: 'T1', taskTitle: task.title, prompt, repoRoot: repo.root, cwd: repo.root, task, preInjected: task.edit_targets, maxTurns: 8, verifyOutputs: true }
    await new SdkAgentTransport({ sdkQueryFn: query, mcpServerFactory: factory }).runAgent(request)
    return { answers, ledger: readFileSync(join(repo.root, 'verify/ledger.tsv'), 'utf8') }
  }

  const LEDGER_WRITES: [string, Record<string, unknown>][] = [
    ['write_target', { path: 'verify/ledger.tsv', content: 'written\n' }],
    ['surgical_edit', { path: 'verify/ledger.tsv', old_text: 'written', new_text: 'edited' }],
  ]
  const refusedEach = (answers: readonly string[]) => answers.map(answer => answer.includes('UNAUTHORIZED_EDIT'))

  it('the in-session write check (write_target, surgical_edit) allows a ledger write only while the registry grants it', { timeout: 60_000 }, async () => {
    const granted = await workerWrites(LEDGER_WRITES)
    expect(refusedEach(granted.answers)).toEqual([false, false])
    expect(granted.ledger).toBe('edited\n')
    const narrowed = vi.spyOn(PROOF_ARTIFACT_GRANT_RULE, 'grants').mockReturnValue(false)
    try {
      const refused = await workerWrites([LEDGER_WRITES[0] as [string, Record<string, unknown>], ['surgical_edit', { path: 'verify/ledger.tsv', old_text: 'old', new_text: 'edited' }]])
      expect(refusedEach(refused.answers)).toEqual([true, true])
      expect(refused.ledger).toBe('old\n')
    } finally {
      narrowed.mockRestore()
    }
  })

  it('a grant is never a finding and has no kind to toggle', () => {
    expect(PROOF_ARTIFACT_GRANT_RULE.kind).toBe('grant')
    expect(() => setRuleKind(PROOF_ARTIFACT_GRANT, 'advisory')).toThrow(CswarmError)
  })
})

describe('review:check: each rule id is defined in exactly one place', () => {
  it('the real tree has one definition per rule id, all in gates/rules.ts', { timeout: 30_000 }, () => {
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
