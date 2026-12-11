// v0.1.16 audit block P0-2: the SpecCard is bound into the HMAC-signed budget receipt (spec_card_sha256).
// Temp git repos, offline measurement: zero live model or API calls.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { receiptSignedPayload, validateBudgetReceipt } from '../shared/schemas'
import type { BudgetReceipt, SpecCard, TaskPacket } from '../shared/schemas'
import { updateBoard } from '../supervisor/board-store'
import { measureTask } from '../supervisor/measure-task'
import { planWaves } from '../supervisor/plan-waves'
import type { PlanIssue, PlanOptions } from '../supervisor/plan-waves'
import { SpawnGate } from '../supervisor/spawn-gate'
import { CswarmError, hmacSha256Hex, readReceiptKey, sha256Hex } from '../supervisor/support'
import { initStagingWorktree } from '../supervisor/worktree-manager'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, planVia, repoWith, runMission } from './engine-fixtures'
import type { AgentTransportRequest } from '../supervisor/transport'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const NOW = new Date('2026-12-11T12:00:00Z')
const GOAL = "Payout responses carry the 'X-Escrow-Fee-Cents' header"
const CARD: SpecCard = {
  why: 'Payout responses drop the escrow fee header, so the ledger reconciles to zero.',
  playbook: 'bugfix',
  door_type: 'two_way',
  verbatim_literals: ['X-Escrow-Fee-Cents'],
  boundary_matrix: [
    { case: 'off_point fee', input: 'amount=0', expected: 'header absent' },
    { case: 'on_point fee', input: 'amount=1', expected: 'X-Escrow-Fee-Cents: 1' },
  ],
  error_partition: ['negative amount: 400', 'otherwise: 500'],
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
    contract: `Implement the ${id} part of the 'X-Escrow-Fee-Cents' header`,
    verify_cmd: 'npm test',
    ...(card === undefined ? {} : { spec_card: card }),
  }
}

function srcRepo(): TempRepo {
  const repo = tempRepo()
  repo.write('src/a.ts', 'export const a = 1\n')
  repo.commit('src')
  return repo
}

type Pair = { measured: Record<string, unknown>; planned: Record<string, unknown> }
const same = (task: Record<string, unknown>): Pair => ({ measured: task, planned: task })

/** Measures `measured` offline at HEAD, then writes tasks.json with the `planned` edit of each (same receipt_hash). */
async function planInputs(repo: TempRepo, tasks: readonly Pair[]): Promise<PlanOptions> {
  const admitted: Record<string, unknown>[] = []
  for (const { measured, planned } of tasks) {
    const receipt = (await measureTask({ manifest: measured, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict).toBe('ADMIT')
    admitted.push({ ...planned, receipt_hash: receipt.receipt_hash })
  }
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'npm test' }])
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  writeFileSync(tasksPath, JSON.stringify({ tasks: admitted }))
  writeFileSync(boardPath, JSON.stringify({ mission: { ...missionOf(anchor, { goal: GOAL }), merge_cmd: 'git merge --no-ff --no-edit' }, outcome_anchor: anchor, base_branch: 'main', status: 'APPROVED' }))
  return { tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3 }
}

async function planIssues(options: PlanOptions): Promise<PlanIssue[]> {
  try {
    await planWaves(options)
  } catch (error) {
    if (error instanceof CswarmError) return (error.details as PlanIssue[] | undefined) ?? [{ code: error.code, message: error.message }]
    throw error
  }
  throw new Error('expected the plan to be refused')
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CswarmError) return { code: error.code, message: error.message }
    throw error
  }
  throw new Error('expected a refusal')
}

const tamper = (card: SpecCard): SpecCard => ({ ...card, verbatim_literals: ['X-Escrow-Bad-Cents'] })
const rowEdit = (card: SpecCard): SpecCard => ({ ...card, boundary_matrix: [card.boundary_matrix[0] as SpecCard['boundary_matrix'][number], { case: 'on_point fee', input: 'amount=2', expected: 'X-Escrow-Fee-Cents: 2' }] })

/** Plans untouched, stages the worktree and returns a gate plus a way to rewrite the planned packet. */
async function gateFor(repo: TempRepo, tasks: readonly Pair[]) {
  const head = repo.git('rev-parse', 'HEAD')
  await planWaves(await planInputs(repo, tasks))
  initStagingWorktree(repo.root, MISSION_ID, head)
  await updateBoard(repo.root, draft => {
    draft.wave_number = 1
  })
  const packetsPath = join(repo.root, '.swarm', 'task-packets.json')
  const original = readFileSync(packetsPath, 'utf8')
  const edit = (id: string, change: (packet: TaskPacket) => void) => {
    const file = JSON.parse(original) as { packets: TaskPacket[] }
    change(file.packets.find(packet => packet.task_id === id) as TaskPacket)
    writeFileSync(packetsPath, JSON.stringify(file))
  }
  return { gate: new SpawnGate({ repoRoot: repo.root }), edit, restore: () => writeFileSync(packetsPath, original) }
}

describe('P0-2: the SpecCard is bound into the signed receipt', () => {
  it('P0-2a: the receipt carries sha256(canonicalJson(card)) inside its HMAC payload, "none" without a card', async () => {
    const repo = srcRepo()
    const carded = (await measureTask({ manifest: candidate('T1', CARD), repo: repo.root, offlineFallback: true })) as BudgetReceipt
    const bare = (await measureTask({ manifest: candidate('T2'), repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(carded.spec_card_sha256).toBe(sha256Hex(canonicalJson(CARD)))
    expect(bare.spec_card_sha256).toBe('none')
    const key = readReceiptKey(repo.root)
    expect(carded.receipt_hash).toBe(hmacSha256Hex(key, receiptSignedPayload(carded)))
    expect(receiptSignedPayload(carded)).toContain(carded.spec_card_sha256)
    expect(hmacSha256Hex(key, receiptSignedPayload({ ...carded, spec_card_sha256: sha256Hex('x') }))).not.toBe(carded.receipt_hash)
  })

  it('P0-2b: plan_waves refuses an equal-byte literal edit made after measurement', async () => {
    const repo = srcRepo()
    const tampered = tamper(CARD)
    expect(Buffer.byteLength(canonicalJson(tampered))).toBe(Buffer.byteLength(canonicalJson(CARD)))
    const issues = await planIssues(await planInputs(repo, [{ measured: candidate('T1', CARD), planned: candidate('T1', tampered) }]))
    const issue = issues.find(item => item.code === 'RECEIPT_SPEC_CARD_TAMPERED')
    expect(issue?.message).toContain('task T1')
  })

  it('P0-2c: plan_waves refuses an edited boundary_matrix row and a card removed after measurement', async () => {
    const edited = await planIssues(await planInputs(srcRepo(), [{ measured: candidate('T1', CARD), planned: candidate('T1', rowEdit(CARD)) }]))
    expect(edited.map(item => item.code)).toContain('RECEIPT_SPEC_CARD_TAMPERED')
    const removed = await planIssues(await planInputs(srcRepo(), [{ measured: candidate('T1', CARD), planned: candidate('T1') }]))
    expect(removed.map(item => item.code)).toContain('RECEIPT_SPEC_CARD_TAMPERED')
    const added = await planIssues(await planInputs(srcRepo(), [{ measured: candidate('T1'), planned: candidate('T1', CARD) }]))
    expect(added.map(item => item.code)).toContain('RECEIPT_SPEC_CARD_TAMPERED')
  })

  it('P0-2d: SpawnGate.admit refuses the same edits to a planned packet; the untouched packet and a legacy task are admitted', async () => {
    const repo = srcRepo()
    const { gate, edit, restore } = await gateFor(repo, [same(candidate('T1', CARD)), same(candidate('T2'))])
    edit('T1', packet => {
      packet.spec_card = tamper(CARD)
    })
    const literal = await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))
    expect(literal.code).toBe('RECEIPT_SPEC_CARD_TAMPERED')
    expect(literal.message).toContain('task T1')
    edit('T1', packet => {
      packet.spec_card = rowEdit(CARD)
    })
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('RECEIPT_SPEC_CARD_TAMPERED')
    edit('T1', packet => {
      delete packet.spec_card
    })
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('RECEIPT_SPEC_CARD_TAMPERED')
    restore()
    const lease = await gate.admit({ taskId: 'T1', waveNumber: 1 })
    expect(lease.taskId).toBe('T1')
    lease.release()
    const legacy = await gate.admit({ taskId: 'T2', waveNumber: 1 })
    expect(legacy.taskId).toBe('T2')
    legacy.release()
  })

  it('P0-2e: a receipt signed without spec_card_sha256 (pre-v0.1.16) is refused by plan_waves and the gate, never trusted', async () => {
    const repo = srcRepo()
    const options = await planInputs(repo, [same(candidate('T1', CARD))])
    const dir = join(repo.root, '.swarm', 'receipts')
    const [file] = readdirSync(dir)
    const old = JSON.parse(readFileSync(join(dir, file as string), 'utf8')) as Record<string, unknown>
    delete old.spec_card_sha256
    writeFileSync(join(dir, file as string), JSON.stringify(old))
    expect((await planIssues(options)).map(item => item.code)).toContain('INVALID_RECEIPT')
  })

  it('P0-2f: an untouched carded plan and a legacy no-card plan still plan', async () => {
    const repo = srcRepo()
    const options = await planInputs(repo, [same(candidate('T1', CARD)), same(candidate('T2'))])
    await planWaves(options)
    const packets = (JSON.parse(readFileSync(join(repo.root, '.swarm', 'task-packets.json'), 'utf8')) as { packets: TaskPacket[] }).packets
    expect(packets.map(packet => packet.task_id).sort()).toEqual(['T1', 'T2'])
  })
})

describe('P0-2 round 2: gate and format pins', () => {
  it('P0-2g: SpawnGate.admit refuses a card ADDED to a task measured without one (receipt says "none")', async () => {
    const { gate, edit } = await gateFor(srcRepo(), [same(candidate('T1'))])
    edit('T1', packet => {
      packet.spec_card = CARD
    })
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('RECEIPT_SPEC_CARD_TAMPERED')
  })

  it('P0-2h: SpawnGate.admit refuses a legacy receipt (field missing, null or an array) as INVALID_RECEIPT', async () => {
    const repo = srcRepo()
    const { gate } = await gateFor(repo, [same(candidate('T1', CARD))])
    const dir = join(repo.root, '.swarm', 'receipts')
    const file = join(dir, readdirSync(dir)[0] as string)
    const good = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    for (const bad of ['delete', null, ['x']]) {
      const old = { ...good }
      if (bad === 'delete') delete old.spec_card_sha256
      else old.spec_card_sha256 = bad
      writeFileSync(file, JSON.stringify(old))
      expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('INVALID_RECEIPT')
    }
  })

  it('P0-2i: a receipt whose spec_card_sha256 is neither 64-hex nor "none" is malformed', async () => {
    const receipt = (await measureTask({ manifest: candidate('T1', CARD), repo: srcRepo().root, offlineFallback: true })) as BudgetReceipt
    expect(validateBudgetReceipt(receipt).ok).toBe(true)
    for (const bad of ['', 'NONE', 'abc', 'G'.repeat(64), sha256Hex('x').toUpperCase()]) {
      expect(validateBudgetReceipt({ ...receipt, spec_card_sha256: bad }).ok, bad).toBe(false)
    }
    expect(validateBudgetReceipt({ ...receipt, spec_card_sha256: 'none' }).ok).toBe(true)
  })
})

describe('P0-2 F1: the engine never re-signs a tampered packet (judge E1/E2)', () => {
  const EVIL = 'X-Escrow-Bad-Cents'
  const withCard = (id: string, over: Record<string, unknown> = {}) => ({ ...cand(id, { contract: `Implement the ${id} part of the 'X-Escrow-Fee-Cents' header`, ...over }), spec_card: CARD }) as never
  const packetsOf = (root: string) => join(root, '.swarm', 'task-packets.json')
  const poison = (root: string, id: string) => {
    const file = JSON.parse(readFileSync(packetsOf(root), 'utf8')) as { packets: TaskPacket[] }
    const packet = file.packets.find(item => item.task_id === id) as TaskPacket
    packet.spec_card = tamper(CARD)
    writeFileSync(packetsOf(root), JSON.stringify(file))
  }
  const sawEvil = (transport: ScriptedTransport) => transport.calls.some(call => JSON.stringify(call.prompt).includes(EVIL))

  it('P0-2j (E1): a card edited right after plan_waves returns stops the mission before any worker; no DONE', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest) => {
        const planned = await planVia(req, [withCard('T1', { produces_proofs: ['PR-1'] })] as never)
        poison(repo.root, 'T1')
        return planned
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status).not.toBe('DONE')
    expect(run.result.reason).toContain('RECEIPT_SPEC_CARD_TAMPERED')
    expect(transport.ids().some(id => id.startsWith('w1-T1'))).toBe(false)
    expect(sawEvil(transport)).toBe(false)
  })

  it('P0-2k (E2): a wave-2 card edited while w1-T1 runs stops the mission before w2-T2; no DONE', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest) => {
        const tools = req.orchestrator
        if (tools === undefined) throw new Error('no orchestrator tools')
        const tasks: Record<string, unknown>[] = []
        for (const c of [cand('T1', { produces_proofs: ['PR-1'] }), withCard('T2', { depends_on: ['T1'] }) as unknown as ReturnType<typeof cand>]) {
          const measured = (await tools.measureTask({ ...c })) as { verdict: string; receipt_hash?: string }
          tasks.push({ ...c, receipt_hash: measured.receipt_hash })
        }
        await tools.planWaves(tasks)
        return { packet: { status: 'PLANNED', total_waves: 2, task_ids: ['T1', 'T2'] }, planned: true }
      },
      worker: req => {
        if (req.agentRunId === 'w1-T1') poison(repo.root, 'T2')
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status).not.toBe('DONE')
    expect(run.result.reason).toContain('RECEIPT_SPEC_CARD_TAMPERED')
    expect(transport.ids().some(id => id.startsWith('w2-T2'))).toBe(false)
    expect(sawEvil(transport)).toBe(false)
  })

  it('P0-2l: an untouched carded two-wave mission still re-measures at the moved head and reaches DONE', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest) => {
        const tools = req.orchestrator
        if (tools === undefined) throw new Error('no orchestrator tools')
        const tasks: Record<string, unknown>[] = []
        for (const c of [cand('T1', { produces_proofs: ['PR-1'] }), withCard('T2', { depends_on: ['T1'] }) as unknown as ReturnType<typeof cand>]) {
          const measured = (await tools.measureTask({ ...c })) as { verdict: string; receipt_hash?: string }
          tasks.push({ ...c, receipt_hash: measured.receipt_hash })
        }
        await tools.planWaves(tasks)
        return { packet: { status: 'PLANNED', total_waves: 2, task_ids: ['T1', 'T2'] }, planned: true }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
  })
})
