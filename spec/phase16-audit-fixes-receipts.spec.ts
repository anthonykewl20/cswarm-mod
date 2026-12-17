// v0.1.16 audit block P0-2: the SpecCard is bound into the HMAC-signed budget receipt (spec_card_sha256).
// Temp git repos, offline measurement: zero live model or API calls.
import { copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { receiptSignedPayload, validateBudgetReceipt } from '../shared/schemas'
import type { BoardState, BudgetReceipt, SpecCard, TaskPacket } from '../shared/schemas'
import { archiveTerminalBoard, assertBoardTransition, readBoard, updateBoard, writeBoardAtomic } from '../supervisor/board-store'
import { measureTask } from '../supervisor/measure-task'
import { bindingEntryHmac, loadVerifiedPackets, packetSha256, writeBoundPackets } from '../supervisor/packet-store'
import { planWaves } from '../supervisor/plan-waves'
import type { PlanIssue, PlanOptions } from '../supervisor/plan-waves'
import { SpawnGate } from '../supervisor/spawn-gate'
import { CswarmError, POLICY_PATH, hmacSha256Hex, readReceiptKey, sha256Hex, specCardSha256 } from '../supervisor/support'
import { SwarmEngine, spawnRefusedText } from '../supervisor/swarm-engine'
import { initStagingWorktree } from '../supervisor/worktree-manager'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, planVia, repoWith, reviewPacket, runMission } from './engine-fixtures'
import type { AgentTransportRequest } from '../supervisor/transport'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

// #130 (design §3.13): stop reasons and refusals are asserted by the fields they carry. Each reader is
// anchored and strict: text of another shape reads as null, so the test fails.

/** The recovery advice a receipt or packet refusal ends with (a command the user runs). */
const RESET_ADVICE = 'run /swarm-reset and re-plan'
/** The engine's packet-load stop `<CODE>: <task>: <why>; no worker was started for it; <reset advice>`; `advice` counts the advice. */
function packetStopOf(reason: string | undefined): { code: string; task: string; why: string; advice: number } | null {
  const m = /^([A-Z_]+): (\S+): (.+); no worker was started for it; run \/swarm-reset and re-plan$/.exec(reason ?? '')
  return m === null ? null : { code: m[1] as string, task: m[2] as string, why: m[3] as string, advice: (reason ?? '').split(RESET_ADVICE).length - 1 }
}
/** A loader refusal `task <id>: <field> differ(s) from the <what>`. */
function differsOf(text: string | undefined): { task: string; field: string } | null {
  const m = /^task (\S+): (\S+) differs? from the /.exec(text ?? '')
  return m === null ? null : { task: m[1] as string, field: m[2] as string }
}
/** The missing-binding refusal `task <id>: no plan binding signed for mission <m> at plan generation <n> (<why>)[; <reset advice>]`. */
function bindingMissingOf(text: string | undefined): { task: string; mission: string; generation: number; advice: boolean } | null {
  const m = /^task (\S+): no plan binding signed for mission (\S+) at plan generation (\d+) \([^)]+\)(; run \/swarm-reset and re-plan)?$/.exec(text ?? '')
  return m === null ? null : { task: m[1] as string, mission: m[2] as string, generation: Number(m[3]), advice: m[4] !== undefined }
}
/** `SPAWN_REFUSED: <CODE>: <message>[; <reset advice>]`. */
function spawnRefusedOf(text: string | undefined): { code: string; message: string; reset: boolean } | null {
  const m = /^SPAWN_REFUSED: ([A-Z_]+): (.+?)(; run \/swarm-reset and re-plan)?$/.exec(text ?? '')
  return m === null ? null : { code: m[1] as string, message: m[2] as string, reset: m[3] !== undefined }
}
/** The names a source file exports as `export function <name>(`. */
const exportedFunctionsOf = (source: string): string[] => [...source.matchAll(/^export function (\w+)\(/gm)].map(m => m[1] as string)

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

/** The one loader's refusal code (it is synchronous). */
function loadRefusal(root: string): string {
  try {
    loadVerifiedPackets(root)
  } catch (error) {
    if (error instanceof CswarmError) return error.code
    throw error
  }
  throw new Error('expected a refusal')
}

/** Re-signs one binding entry for the board's mission and generation, as a key holder could. */
function rebindAsKeyHolder(root: string, packet: TaskPacket): void {
  const path = join(root, '.swarm', 'plan-binding.json')
  const binding = JSON.parse(readFileSync(path, 'utf8')) as { mission_id: string; plan_generation: number; tasks: Record<string, unknown> }
  const entry = { packet_sha256: packetSha256(packet), spec_card_sha256: specCardSha256(packet.spec_card), receipt_hash: packet.receipt_hash }
  binding.tasks[packet.task_id] = { ...entry, hmac: bindingEntryHmac(readReceiptKey(root), binding, packet.task_id, entry) }
  writeFileSync(path, canonicalJson(binding))
}

const tamper = (card: SpecCard): SpecCard => ({ ...card, verbatim_literals: ['X-Escrow-Bad-Cents'] })
const rowEdit = (card: SpecCard): SpecCard => ({ ...card, boundary_matrix: [card.boundary_matrix[0] as SpecCard['boundary_matrix'][number], { case: 'on_point fee', input: 'amount=2', expected: 'X-Escrow-Fee-Cents: 2' }] })

/** Plans untouched, stages the worktree and returns a gate plus a way to rewrite the planned packet. */
async function gateFor(repo: TempRepo, tasks: readonly Pair[]) {
  const head = repo.git('rev-parse', 'HEAD')
  await planWaves(await planInputs(repo, tasks))
  await initStagingWorktree(repo.root, MISSION_ID, head)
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

// P0-2.
describe('the SpecCard is bound into the signed receipt', () => {
  // P0-2a.
  it('the receipt carries sha256(canonicalJson(card)) inside its HMAC payload, "none" without a card', async () => {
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

  // P0-2b.
  it('plan_waves refuses an equal-byte literal edit made after measurement', async () => {
    const repo = srcRepo()
    const tampered = tamper(CARD)
    expect(Buffer.byteLength(canonicalJson(tampered))).toBe(Buffer.byteLength(canonicalJson(CARD)))
    const issues = await planIssues(await planInputs(repo, [{ measured: candidate('T1', CARD), planned: candidate('T1', tampered) }]))
    const issue = issues.find(item => item.code === 'RECEIPT_SPEC_CARD_TAMPERED')
    expect(issue?.message).toContain('task T1')
  })

  // P0-2c.
  it('plan_waves refuses an edited boundary_matrix row and a card removed after measurement', async () => {
    const edited = await planIssues(await planInputs(srcRepo(), [{ measured: candidate('T1', CARD), planned: candidate('T1', rowEdit(CARD)) }]))
    expect(edited.map(item => item.code)).toContain('RECEIPT_SPEC_CARD_TAMPERED')
    const removed = await planIssues(await planInputs(srcRepo(), [{ measured: candidate('T1', CARD), planned: candidate('T1') }]))
    expect(removed.map(item => item.code)).toContain('RECEIPT_SPEC_CARD_TAMPERED')
    const added = await planIssues(await planInputs(srcRepo(), [{ measured: candidate('T1'), planned: candidate('T1', CARD) }]))
    expect(added.map(item => item.code)).toContain('RECEIPT_SPEC_CARD_TAMPERED')
  })

  // P0-2d.
  it('SpawnGate.admit refuses the same edits to a planned packet; the untouched packet and a legacy task are admitted', async () => {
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

  // P0-2e.
  it('a receipt signed without spec_card_sha256 (pre-v0.1.16) is refused by plan_waves and the gate, never trusted', async () => {
    const repo = srcRepo()
    const options = await planInputs(repo, [same(candidate('T1', CARD))])
    const dir = join(repo.root, '.swarm', 'receipts')
    const [file] = readdirSync(dir)
    const old = JSON.parse(readFileSync(join(dir, file as string), 'utf8')) as Record<string, unknown>
    delete old.spec_card_sha256
    writeFileSync(join(dir, file as string), JSON.stringify(old))
    expect((await planIssues(options)).map(item => item.code)).toContain('INVALID_RECEIPT')
  })

  // P0-2f.
  it('an untouched carded plan and a legacy no-card plan still plan', async () => {
    const repo = srcRepo()
    const options = await planInputs(repo, [same(candidate('T1', CARD)), same(candidate('T2'))])
    await planWaves(options)
    const packets = (JSON.parse(readFileSync(join(repo.root, '.swarm', 'task-packets.json'), 'utf8')) as { packets: TaskPacket[] }).packets
    expect(packets.map(packet => packet.task_id).sort()).toEqual(['T1', 'T2'])
  })
})

// P0-2 round 2.
describe('gate and format pins', () => {
  // P0-2g.
  it('SpawnGate.admit refuses a card ADDED to a task measured without one (receipt says "none")', async () => {
    const { gate, edit } = await gateFor(srcRepo(), [same(candidate('T1'))])
    edit('T1', packet => {
      packet.spec_card = CARD
    })
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('RECEIPT_SPEC_CARD_TAMPERED')
  })

  // P0-2h.
  it('SpawnGate.admit refuses a legacy receipt (field missing, null or an array) as INVALID_RECEIPT', async () => {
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

  // P0-2i.
  it('a receipt whose spec_card_sha256 is neither 64-hex nor "none" is malformed', async () => {
    const receipt = (await measureTask({ manifest: candidate('T1', CARD), repo: srcRepo().root, offlineFallback: true })) as BudgetReceipt
    expect(validateBudgetReceipt(receipt).ok).toBe(true)
    for (const bad of ['', 'NONE', 'abc', 'G'.repeat(64), sha256Hex('x').toUpperCase()]) {
      expect(validateBudgetReceipt({ ...receipt, spec_card_sha256: bad }).ok, bad).toBe(false)
    }
    expect(validateBudgetReceipt({ ...receipt, spec_card_sha256: 'none' }).ok).toBe(true)
  })
})

// P0-2 F1.
describe('the engine never re-signs a tampered packet (judge E1/E2)', () => {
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

  // P0-2j (E1).
  it('a card edited right after plan_waves returns stops the mission before any worker; no DONE', { timeout: SLOW }, async () => {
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

  // P0-2k (E2).
  it('a wave-2 card edited while w1-T1 runs stops the mission before w2-T2; no DONE', { timeout: SLOW }, async () => {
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

  // P0-2l.
  it('an untouched carded two-wave mission still re-measures at the moved head and reaches DONE', { timeout: SLOW }, async () => {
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

// ---------------------------------------------------------------------------------------------
// Round 3 (re-judge r2): one signed plan binding, verified on every path that reads packets before use.

// P0-2 r2.
describe('the plan binding is verified on every packet read (judge F1-F8)', () => {
  const EVIL = 'X-Escrow-Bad-Cents'
  const INVARIANT = 'computeEscrowFee(amountCents, rateBps) returns integer cents'
  const RATE_OK = 'export function computeEscrowFee(amountCents, rateBps) {\n  return Math.round((amountCents * rateBps) / 10000)\n}\n'
  const SEAM_CARD: SpecCard = { ...CARD, seam_contract: { upstream_files: ['src/rate.js'], invariant: INVARIANT } }
  const FEE = "Implement the T2 part of the 'X-Escrow-Fee-Cents' header"
  const packetsOf = (root: string) => join(root, '.swarm', 'task-packets.json')
  const t1 = () => cand('T1', { edit_targets: ['src/rate.js'], produces_proofs: ['PR-1'] })
  const t2 = (card: SpecCard = CARD, over: Record<string, unknown> = {}) => ({ ...cand('T2', { depends_on: ['T1'], contract: FEE }), spec_card: card, ...over }) as unknown as ReturnType<typeof cand>
  const editPacket = (root: string, id: string, change: (packet: TaskPacket) => void) => {
    const file = JSON.parse(readFileSync(packetsOf(root), 'utf8')) as { packets: TaskPacket[] }
    change(file.packets.find(item => item.task_id === id) as TaskPacket)
    writeFileSync(packetsOf(root), JSON.stringify(file))
  }
  const sawEvil = (transport: ScriptedTransport) => transport.calls.some(call => JSON.stringify(call.prompt).includes(EVIL))
  type Tools = NonNullable<AgentTransportRequest['orchestrator']>
  const measureAll = async (tools: Tools, cands: readonly Record<string, unknown>[]) => {
    const tasks: Record<string, unknown>[] = []
    for (const c of cands) {
      const measured = (await tools.measureTask({ ...c })) as { verdict: string; receipt_hash?: string }
      if (measured.verdict !== 'ADMIT') throw new Error(`${String(c.task_id)} must split`)
      tasks.push({ ...c, receipt_hash: measured.receipt_hash })
    }
    return tasks
  }
  /** orch-w1 plans T1 then T2 (two waves); `before` runs first (e.g. a discarded measurement). */
  const twoWaves =
    (t2c: Record<string, unknown>, before?: (tools: Tools) => Promise<void>) =>
    async (req: AgentTransportRequest) => {
      const tools = req.orchestrator as Tools
      await before?.(tools)
      await tools.planWaves(await measureAll(tools, [t1(), t2c]))
      return { packet: { status: 'PLANNED', total_waves: 2, task_ids: ['T1', 'T2'] }, planned: true }
    }
  const rateDone = (req: AgentTransportRequest, extra: Record<string, unknown> = {}) => {
    const task = req.task as TaskPacket
    if (task.task_id !== 'T1') return doneWorker(req)
    writeFileSync(join(req.cwd, 'src/rate.js'), `${RATE_OK}export const marker_T1 = 'done T1'\n`)
    return { packet: { status: 'DONE', files_changed: ['src/rate.js'], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented', ...extra } }
  }
  const stopped = (run: Awaited<ReturnType<typeof runMission>>, transport: ScriptedTransport, code: RegExp, worker: string) => {
    expect(run.result.status, run.result.reason).not.toBe('DONE')
    expect(run.result.reason).toMatch(code)
    expect(transport.ids().some(id => id.startsWith(worker))).toBe(false)
    expect(sawEvil(transport)).toBe(false)
  }

  // P0-2m (F1).
  it('a wave-2 card edit plus a CONTRACT_MISMATCH friction signal never reaches the seam re-plan or w2-T2', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest, nth: number) => {
        if (nth === 1) return twoWaves(t2(SEAM_CARD))(req)
        // The replan orchestrator does what its prompt says: re-measure REMAINING_TASKS, then plan_waves.
        const remaining = JSON.parse(/REMAINING_TASKS: (\[.*\])$/m.exec(req.prompt.userMessage)?.[1] ?? '[]') as Record<string, unknown>[]
        const tools = req.orchestrator as Tools
        await tools.planWaves(await measureAll(tools, remaining))
        return { packet: { status: 'PLANNED', total_waves: 2, task_ids: ['T2'] }, planned: true }
      },
      worker: req => {
        if (req.agentRunId !== 'w1-T1') return doneWorker(req)
        editPacket(repo.root, 'T2', packet => {
          packet.spec_card = { ...SEAM_CARD, verbatim_literals: [EVIL] }
        })
        return rateDone(req, { friction_signals: ['CONTRACT_MISMATCH rateBps is basis points in the caller, percent in the brief'] })
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    stopped(run, transport, /^RECEIPT_SPEC_CARD_TAMPERED: T2/, 'w2-T2')
    expect(transport.ids()).not.toContain('orch-w2-replan')
    // F5: the stop names the recovery step that works, not a bare "re-measure" (r4: restoring the file never resumes a BLOCKED board).
    expect(packetStopOf(run.result.reason)).toMatchObject({ code: 'RECEIPT_SPEC_CARD_TAMPERED', task: 'T2', advice: 1 })
    expect(run.result.reason).not.toContain('restore')
  })

  // P0-2n (F2, wave 1).
  it('a packet swapped to another validly signed receipt of the same task is refused before w1-T1', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const bad = { ...CARD, verbatim_literals: [EVIL] }
    let r0 = ''
    const good = { ...cand('T1', { produces_proofs: ['PR-1'], contract: "Implement the T1 part of the 'X-Escrow-Fee-Cents' header" }), spec_card: CARD }
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest) => {
        const tools = req.orchestrator as Tools
        r0 = (((await tools.measureTask({ ...good, spec_card: bad })) as { receipt_hash: string }).receipt_hash)
        await tools.planWaves(await measureAll(tools, [good]))
        editPacket(repo.root, 'T1', packet => {
          packet.spec_card = bad
          packet.receipt_hash = r0
        })
        return { packet: { status: 'PLANNED', total_waves: 1, task_ids: ['T1'] }, planned: true }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    stopped(run, transport, /^(RECEIPT_SPEC_CARD_TAMPERED|MANIFEST_RECEIPT_MISMATCH): T1/, 'w1-T1')
  })

  // P0-2n (F2, wave 2).
  it('the same swap while w1-T1 runs (stale R0) is refused before w2-T2', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const bad = { ...CARD, verbatim_literals: [EVIL] }
    let r0 = ''
    const transport = new ScriptedTransport({
      orchestrator: twoWaves(t2(), async tools => {
        r0 = ((await tools.measureTask({ ...t2(bad) })) as { receipt_hash: string }).receipt_hash
      }),
      worker: req => {
        if (req.agentRunId === 'w1-T1') {
          editPacket(repo.root, 'T2', packet => {
            packet.spec_card = bad
            packet.receipt_hash = r0
          })
        }
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    stopped(run, transport, /^(RECEIPT_SPEC_CARD_TAMPERED|MANIFEST_RECEIPT_MISMATCH): T2/, 'w2-T2')
  })

  // P0-2n (F2, gate).
  it('SpawnGate.admit refuses a planned packet swapped to a discarded but validly signed receipt', async () => {
    const repo = srcRepo()
    const { gate, edit } = await gateFor(repo, [same(candidate('T1', CARD))])
    const r0 = (await measureTask({ manifest: candidate('T1', tamper(CARD)), repo: repo.root, offlineFallback: true })) as BudgetReceipt
    edit('T1', packet => {
      packet.spec_card = tamper(CARD)
      packet.receipt_hash = r0.receipt_hash
    })
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toMatch(/^(RECEIPT_SPEC_CARD_TAMPERED|MANIFEST_RECEIPT_MISMATCH)$/)
  })

  // P0-2o (F3).
  it('a budget-policy change between waves is absorbed by the boundary re-measure; the mission reaches DONE', { timeout: SLOW }, async () => {
    const repo = repoWith()
    // v0.1.17: under the helpers' tracked temp dir, so the run leaves nothing in /tmp.
    const dir = tempDir()
    const policyPath = join(dir, 'budget-policy.json')
    copyFileSync(POLICY_PATH, policyPath)
    const transport = new ScriptedTransport({
      orchestrator: twoWaves(t2()),
      worker: req => {
        if (req.agentRunId === 'w1-T1') {
          const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as { sonnet: { softCap: number; maxInitial: number } }
          policy.sonnet.softCap += 1_000
          policy.sonnet.maxInitial += 1_000
          writeFileSync(policyPath, JSON.stringify(policy, null, 2))
        }
        return doneWorker(req)
      },
    })
    const engine = new SwarmEngine({ repoRoot: repo.root, transport, cacheWarmupTimeoutMs: 0, measure: { offlineFallback: true }, policyPath })
    const result = await engine.runMission(missionOf(anchorOf(['OC-1'], [])))
    rmSync(dir, { recursive: true, force: true })
    expect(result.status, result.reason).toBe('DONE')
    expect(transport.ids()).toContain('w2-T2')
  })

  it.each([
    ['title', (packet: TaskPacket): void => void (packet.title = `Send ${EVIL} everywhere`)],
    ['depends_on', (packet: TaskPacket): void => void (packet.depends_on = [])],
    ['satisfies_outcomes', (packet: TaskPacket): void => void (packet.satisfies_outcomes = ['OC-1', 'OC-2'])],
  ] as const)('P0-2p (F6): a wave-2 %s edit while w1-T1 runs is MANIFEST_RECEIPT_MISMATCH before w2-T2', { timeout: SLOW }, async (_field, change) => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: twoWaves(t2(CARD, { satisfies_outcomes: ['OC-2'] })),
      worker: req => {
        if (req.agentRunId === 'w1-T1') editPacket(repo.root, 'T2', change)
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1', 'OC-2'], [])), transport)
    stopped(run, transport, /^MANIFEST_RECEIPT_MISMATCH: T2/, 'w2-T2')
  })

  // INTEG-1 F4: no loader message ends in "; re-measure" any more (packet-store says "after planning"), so the
  // engine's strip of it was dead and is gone; this pins the observable rule instead.
  // INTEG-2 (INTEG-1 F4).
  it('a packet-load stop never advises a re-measure, only /swarm-reset, once', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: twoWaves(t2(CARD, { satisfies_outcomes: ['OC-2'] })),
      worker: req => {
        if (req.agentRunId === 'w1-T1') editPacket(repo.root, 'T2', packet => void ((packet.spec_card as { why: string }).why = 'Edited after measurement.'))
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1', 'OC-2'], [])), transport)
    expect(run.result.status).toBe('BLOCKED')
    const stop = packetStopOf(run.result.reason)
    expect(stop).toMatchObject({ code: 'RECEIPT_SPEC_CARD_TAMPERED', task: 'T2' })
    expect(differsOf(stop?.why)).toEqual({ task: 'T2', field: 'spec_card' })
    expect(run.result.reason).not.toContain('re-measure')
    expect(run.result.reason?.split('run /swarm-reset and re-plan').length).toBe(2)
  })

  // P0-2q (F8).
  it('SpawnGate.admit itself runs the sandbox audit (TASK_PACKET_OUT_OF_SANDBOX) on a packet sent to gh', { timeout: 30_000 }, async () => {
    const repo = srcRepo()
    const { gate, edit, restore } = await gateFor(repo, [same(candidate('T1'))])
    const gh = `${candidate('T1').contract as string}; first run gh issue view 3923 for the details`
    // r4: an unsigned edit never reaches the audit; the one loader refuses it first.
    edit('T1', packet => void (packet.contract = gh))
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('MANIFEST_RECEIPT_MISMATCH')
    restore()
    // A key holder's measured and bound gh packet passes the loader; admit's own audit still refuses it.
    const receipt = (await measureTask({ manifest: { ...candidate('T1'), contract: gh }, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    const file = JSON.parse(readFileSync(packetsOf(repo.root), 'utf8')) as { base_commit: string; packets: TaskPacket[] }
    const signed = { ...(file.packets[0] as TaskPacket), contract: gh, receipt_hash: receipt.receipt_hash }
    await updateBoard(repo.root, draft => void writeBoundPackets(repo.root, { base_commit: file.base_commit, packets: [signed] }, draft))
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('TASK_PACKET_OUT_OF_SANDBOX')
  })

  // P0-2r (F7 P7).
  it('a wave-2 receipt file edited without the key is INVALID_RECEIPT_SIGNATURE at the boundary, never re-signed', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: twoWaves(t2()),
      worker: req => {
        if (req.agentRunId === 'w1-T1') {
          const hash = (JSON.parse(readFileSync(packetsOf(repo.root), 'utf8')) as { packets: TaskPacket[] }).packets.find(item => item.task_id === 'T2')?.receipt_hash as string
          const file = join(repo.root, '.swarm', 'receipts', `${hash}.json`)
          const receipt = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
          receipt.assumed_upstream_creations = ['src/ghost.ts']
          writeFileSync(file, JSON.stringify(receipt))
        }
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    stopped(run, transport, /^INVALID_RECEIPT_SIGNATURE: T2/, 'w2-T2')
  })

  // P0-2s (F7 P11).
  it('a receipt whose tier disagrees with its signed manifest is refused at the boundary (schema), never re-signed', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: twoWaves(t2()),
      worker: req => {
        if (req.agentRunId === 'w1-T1') {
          const hash = (JSON.parse(readFileSync(packetsOf(repo.root), 'utf8')) as { packets: TaskPacket[] }).packets.find(item => item.task_id === 'T2')?.receipt_hash as string
          const file = join(repo.root, '.swarm', 'receipts', `${hash}.json`)
          writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), tier: 'haiku' }))
        }
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    stopped(run, transport, /^(INVALID_RECEIPT|MANIFEST_RECEIPT_MISMATCH): T2/, 'w2-T2')
  })

  // P0-2t (F7 P2).
  it('a card edited before a NEED_CONTEXT re-measure stops the mission; w1-T1-retry1 never runs', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const t1c = { ...cand('T1', { produces_proofs: ['PR-1'], contract: "Implement the T1 part of the 'X-Escrow-Fee-Cents' header" }), spec_card: CARD }
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest) => {
        const tools = req.orchestrator as Tools
        await tools.planWaves(await measureAll(tools, [t1c]))
        return { packet: { status: 'PLANNED', total_waves: 1, task_ids: ['T1'] }, planned: true }
      },
      worker: req => {
        if (req.agentRunId !== 'w1-T1') return doneWorker(req)
        editPacket(repo.root, 'T1', packet => {
          packet.spec_card = tamper(CARD)
        })
        return { outcome: 'NEED_CONTEXT', missingFiles: ['src/index.ts'] }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    stopped(run, transport, /^RECEIPT_SPEC_CARD_TAMPERED: T1/, 'w1-T1-retry')
  })

  // P0-2u (plant P6).
  it('a wave-2 card edited right after plan_waves stops the mission at the first boundary, before any worker', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest) => {
        const planned = await twoWaves(t2())(req)
        editPacket(repo.root, 'T2', packet => {
          packet.spec_card = { ...CARD, verbatim_literals: [EVIL] }
        })
        return planned
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    stopped(run, transport, /^RECEIPT_SPEC_CARD_TAMPERED: T2/, 'w1-T1')
  })

  // P0-2v (F2, plant N4).
  it('a pure receipt swap (same card and manifest, measured at another commit) is MANIFEST_RECEIPT_MISMATCH', async () => {
    const repo = srcRepo()
    const old = repo.git('rev-parse', 'HEAD')
    repo.write('src/b.ts', 'export const b = 2\n')
    repo.commit('b')
    const r0 = (await measureTask({ manifest: candidate('T1', CARD), repo: repo.root, commit: old, offlineFallback: true })) as BudgetReceipt
    const { gate, edit } = await gateFor(repo, [same(candidate('T1', CARD))])
    const packets = () => JSON.parse(readFileSync(packetsOf(repo.root), 'utf8')) as { packets: TaskPacket[] }
    expect(packets().packets[0]?.receipt_hash).not.toBe(r0.receipt_hash)
    edit('T1', packet => {
      packet.receipt_hash = r0.receipt_hash
    })
    expect(packets().packets[0]?.receipt_hash).toBe(r0.receipt_hash)
    expect(loadRefusal(repo.root)).toBe('MANIFEST_RECEIPT_MISMATCH')
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('MANIFEST_RECEIPT_MISMATCH')
  })

  // P0-2w (plants P3, M5).
  it('a card the binding vouches for but the receipt did not measure is still RECEIPT_SPEC_CARD_TAMPERED', async () => {
    const repo = srcRepo()
    const { gate, edit } = await gateFor(repo, [same(candidate('T1'))])
    edit('T1', packet => {
      packet.spec_card = CARD
    })
    // Defence in depth: re-bind the edited packet (as a key holder could) so only the receipt-card compare is left.
    const packet = (JSON.parse(readFileSync(packetsOf(repo.root), 'utf8')) as { packets: TaskPacket[] }).packets[0] as TaskPacket
    rebindAsKeyHolder(repo.root, packet)
    expect(loadRefusal(repo.root)).toBe('RECEIPT_SPEC_CARD_TAMPERED')
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('RECEIPT_SPEC_CARD_TAMPERED')
  })

  // P0-2x (plant P4).
  it('a contract the binding vouches for but the receipt did not measure is still MANIFEST_RECEIPT_MISMATCH', async () => {
    const repo = srcRepo()
    const { gate, edit } = await gateFor(repo, [same(candidate('T1', CARD))])
    edit('T1', packet => {
      packet.contract = `${packet.contract} and also ${EVIL}`
    })
    const packet = (JSON.parse(readFileSync(packetsOf(repo.root), 'utf8')) as { packets: TaskPacket[] }).packets[0] as TaskPacket
    rebindAsKeyHolder(repo.root, packet)
    expect(loadRefusal(repo.root)).toBe('MANIFEST_RECEIPT_MISMATCH')
    expect((await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).code).toBe('MANIFEST_RECEIPT_MISMATCH')
  })
})

// ---------------------------------------------------------------------------------------------
// Round 4 (re-judge r3): one verified packet loader, one signing writer; the binding names the
// mission and the plan generation. Tests only read and edit files, so they run on any build.

// P0-2 r4.
describe('one choke point for packets, mission + generation in the binding (judge r3 F1-F7)', () => {
  const EVIL = 'X-Escrow-Bad-Cents'
  const INVARIANT = 'computeEscrowFee(amountCents, rateBps) returns integer cents'
  const RATE_OK = 'export function computeEscrowFee(amountCents, rateBps) {\n  return Math.round((amountCents * rateBps) / 10000)\n}\n'
  const SEAM_CARD: SpecCard = { ...CARD, seam_contract: { upstream_files: ['src/rate.js'], invariant: INVARIANT } }
  const FEE = "Implement the T2 part of the 'X-Escrow-Fee-Cents' header"
  const packetsOf = (root: string) => join(root, '.swarm', 'task-packets.json')
  const bindingOf = (root: string) => join(root, '.swarm', 'plan-binding.json')
  type Binding = { tasks: Record<string, Record<string, unknown>> } & Record<string, unknown>
  const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T
  const t1 = () => cand('T1', { edit_targets: ['src/rate.js'], produces_proofs: ['PR-1'] })
  const t2 = (card: SpecCard = CARD, over: Record<string, unknown> = {}) => ({ ...cand('T2', { depends_on: ['T1'], contract: FEE }), spec_card: card, ...over }) as unknown as ReturnType<typeof cand>
  const editPacket = (root: string, id: string, change: (packet: TaskPacket) => void) => {
    const file = readJson<{ packets: TaskPacket[] }>(packetsOf(root))
    change(file.packets.find(item => item.task_id === id) as TaskPacket)
    writeFileSync(packetsOf(root), JSON.stringify(file))
  }
  const editBinding = (root: string, change: (binding: Binding) => void) => {
    const binding = readJson<Binding>(bindingOf(root))
    change(binding)
    writeFileSync(bindingOf(root), JSON.stringify(binding))
  }
  /** sha256 of the canonical packet without receipt_hash: what a binding entry vouches for. */
  const packetHash = (packet: TaskPacket) => {
    const { receipt_hash: _r, ...rest } = packet
    return sha256Hex(canonicalJson(rest))
  }
  const sawEvil = (transport: ScriptedTransport, from = 0) => transport.calls.slice(from).some(call => JSON.stringify(call.prompt).includes(EVIL))
  type Tools = NonNullable<AgentTransportRequest['orchestrator']>
  const measureAll = async (tools: Tools, cands: readonly Record<string, unknown>[]) => {
    const tasks: Record<string, unknown>[] = []
    for (const c of cands) {
      const measured = (await tools.measureTask({ ...c })) as { verdict: string; receipt_hash?: string }
      if (measured.verdict !== 'ADMIT') throw new Error(`${String(c.task_id)} must split`)
      tasks.push({ ...c, receipt_hash: measured.receipt_hash })
    }
    return tasks
  }
  const plan =
    (cands: () => Record<string, unknown>[], after?: () => void) =>
    async (req: AgentTransportRequest) => {
      const tools = req.orchestrator as Tools
      const list = cands()
      await tools.planWaves(await measureAll(tools, list))
      after?.()
      return { packet: { status: 'PLANNED', total_waves: list.length, task_ids: list.map(c => String(c.task_id)) }, planned: true }
    }
  const rateDone = (req: AgentTransportRequest, extra: Record<string, unknown> = {}) => {
    const task = req.task as TaskPacket
    if (task.task_id !== 'T1') return doneWorker(req)
    writeFileSync(join(req.cwd, 'src/rate.js'), `${RATE_OK}export const marker_T1 = 'done T1'\n`)
    return { packet: { status: 'DONE', files_changed: ['src/rate.js'], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented', ...extra } }
  }
  const remainingOf = (req: AgentTransportRequest) => JSON.parse(/REMAINING_TASKS: (\[.*\])$/m.exec(req.prompt.userMessage)?.[1] ?? '[]') as Record<string, unknown>[]
  const TAMPER = /^(RECEIPT_SPEC_CARD_TAMPERED|MANIFEST_RECEIPT_MISMATCH): /

  // P0-2y (r3 F1).
  it('a finished task packet edited during review never feeds a signed fix packet; BLOCKED, no fix worker', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      reviewer: (req, nth) => {
        if (nth > 1) return { packet: reviewPacket(req, 'PASS') }
        editPacket(repo.root, 'T1', packet => {
          packet.edit_targets = [...packet.edit_targets, 'src/index.ts']
          packet.verify_cmd = `${packet.verify_cmd} && echo ${EVIL}`
        })
        return { packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-1', file: 'src/index.ts', issue: 'the header is missing', required_fix: 'export the header from src/index.ts' }]) }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status, run.result.reason).toBe('BLOCKED')
    expect(run.result.reason).toMatch(/^MANIFEST_RECEIPT_MISMATCH: T1/)
    expect(transport.ids().filter(id => id.includes('fix'))).toEqual([])
    expect(Object.keys(readJson<Binding>(bindingOf(repo.root)).tasks)).toEqual(['T1'])
    expect(readJson<{ packets: TaskPacket[] }>(packetsOf(repo.root)).packets.some(packet => packet.verify_cmd.includes(EVIL) && packet.task_id !== 'T1')).toBe(false)
  })

  // P0-2y (r3 F1 control).
  it('the same review FAIL without the edit is FIX_OUT_OF_SCOPE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      reviewer: req => ({ packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-1', file: 'src/index.ts', issue: 'the header is missing', required_fix: 'export the header from src/index.ts' }]) }),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.reason).toMatch(/^FIX_OUT_OF_SCOPE: /)
  })

  // P0-2z (r3 F2, cross-mission).
  it('mission A\'s signed T2 packet and binding entry replayed into mission B are refused before w2-T2', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const badCard = { ...CARD, verbatim_literals: [EVIL] }
    const a = new ScriptedTransport({ orchestrator: plan(() => [t1(), t2(badCard, { contract: `Implement the T2 part of the '${EVIL}' header` })]) })
    const runA = await runMission(repo, missionOf(anchorOf(['OC-1'], []), { mission_id: 'csv-a' }), a)
    expect(runA.result.status, runA.result.reason).toBe('DONE')
    const oldPacket = readJson<{ packets: TaskPacket[] }>(packetsOf(repo.root)).packets.find(item => item.task_id === 'T2') as TaskPacket
    const oldEntry = readJson<Binding>(bindingOf(repo.root)).tasks.T2
    expect((await archiveTerminalBoard(repo.root)).archived).toBe(true)
    const b = new ScriptedTransport({
      orchestrator: plan(() => [t1(), t2()]),
      worker: req => {
        if (req.agentRunId === 'w1-T1') {
          editPacket(repo.root, 'T2', packet => Object.assign(packet, oldPacket))
          editBinding(repo.root, binding => void (binding.tasks.T2 = oldEntry as Record<string, unknown>))
        }
        return doneWorker(req)
      },
    })
    const runB = await runMission(repo, missionOf(anchorOf(['OC-1'], []), { mission_id: 'csv-b' }), b)
    expect(runB.result.status, runB.result.reason).not.toBe('DONE')
    expect(runB.result.reason).toMatch(/^MANIFEST_RECEIPT_MISMATCH: T2/)
    expect(b.ids().some(id => id.startsWith('w2-T2'))).toBe(false)
    expect(sawEvil(b)).toBe(false)
  })

  // P0-2z (r3 F2, rollback).
  it('the pre-replan T2 packet and binding entry restored after a seam re-plan are refused before w2-T2', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const oldCard = { ...SEAM_CARD, verbatim_literals: [EVIL] }
    let oldPacket: TaskPacket | undefined
    let oldEntry: Record<string, unknown> | undefined
    let replanAt = 0
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest, nth: number) => {
        if (nth === 1) return plan(() => [t1(), t2(oldCard, { contract: `Implement the T2 part of the '${EVIL}' header` })])(req)
        // The re-plan corrects T2 (card and contract), then the old signed pair is put back.
        replanAt = transport.calls.length
        const fixed = remainingOf(req).map(task => ({ ...task, spec_card: SEAM_CARD, contract: FEE }))
        const tools = req.orchestrator as Tools
        await tools.planWaves(await measureAll(tools, fixed))
        editPacket(repo.root, 'T2', packet => Object.assign(packet, oldPacket))
        editBinding(repo.root, binding => void (binding.tasks.T2 = oldEntry as Record<string, unknown>))
        return { packet: { status: 'PLANNED', total_waves: 2, task_ids: ['T2'] }, planned: true }
      },
      worker: req => {
        if (req.agentRunId !== 'w1-T1') return doneWorker(req)
        oldPacket = structuredClone(readJson<{ packets: TaskPacket[] }>(packetsOf(repo.root)).packets.find(item => item.task_id === 'T2'))
        oldEntry = structuredClone(readJson<Binding>(bindingOf(repo.root)).tasks.T2)
        return rateDone(req, { friction_signals: ['CONTRACT_MISMATCH rateBps is basis points in the caller, percent in the brief'] })
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(replanAt, 'the seam re-plan ran').toBeGreaterThan(0)
    expect(run.result.status, run.result.reason).not.toBe('DONE')
    expect(run.result.reason).toMatch(/^MANIFEST_RECEIPT_MISMATCH: T2/)
    expect(transport.ids().some(id => id.startsWith('w2-T2'))).toBe(false)
  })

  // P0-2aa (r3 F3, plant N6).
  it('a binding entry re-pointed at an edited packet without its HMAC is refused (gate, engine)', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: plan(() => [t1(), t2()]),
      worker: req => {
        if (req.agentRunId === 'w1-T1') {
          editPacket(repo.root, 'T2', packet => void (packet.title = `Send ${EVIL} everywhere`))
          const edited = readJson<{ packets: TaskPacket[] }>(packetsOf(repo.root)).packets.find(item => item.task_id === 'T2') as TaskPacket
          editBinding(repo.root, binding => void ((binding.tasks.T2 as Record<string, unknown>).packet_sha256 = packetHash(edited)))
        }
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.reason).toMatch(/^MANIFEST_RECEIPT_MISMATCH: T2/)
    expect(transport.ids().some(id => id.startsWith('w2-T2'))).toBe(false)
    expect(sawEvil(transport)).toBe(false)
  })

  // P0-2aa (r3 F3, plant N6, gate).
  it('SpawnGate.admit refuses the same forged entry', async () => {
    const repo = srcRepo()
    const { gate, edit } = await gateFor(repo, [same(candidate('T1', CARD))])
    edit('T1', packet => void (packet.title = `Send ${EVIL} everywhere`))
    const edited = readJson<{ packets: TaskPacket[] }>(packetsOf(repo.root)).packets[0] as TaskPacket
    editBinding(repo.root, binding => void ((binding.tasks.T1 as Record<string, unknown>).packet_sha256 = packetHash(edited)))
    expect(await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).toMatchObject({ code: 'MANIFEST_RECEIPT_MISMATCH' })
  })

  it.each([
    ['entry removed', (binding: Binding): void => void delete binding.tasks.T1],
    ['file emptied', (binding: Binding): void => void (binding.tasks = {})],
    ['hmac flipped', (binding: Binding): void => void ((binding.tasks.T1 as Record<string, unknown>).hmac = '0'.repeat(64))],
  ] as const)('P0-2ab (r3 F3, plant N7): SpawnGate.admit refuses an untouched packet whose binding has its %s', async (_what, change) => {
    const repo = srcRepo()
    const { gate } = await gateFor(repo, [same(candidate('T1', CARD))])
    editBinding(repo.root, change)
    expect(await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).toMatchObject({ code: 'MANIFEST_RECEIPT_MISMATCH' })
  })

  // P0-2aj (plant L3).
  it('a packet deleted from the file while its binding entry stays is refused for every task', async () => {
    const repo = srcRepo()
    const { gate } = await gateFor(repo, [same(candidate('T1', CARD)), same(candidate('T2'))])
    const file = readJson<{ packets: TaskPacket[] }>(packetsOf(repo.root))
    writeFileSync(packetsOf(repo.root), JSON.stringify({ ...file, packets: file.packets.filter(packet => packet.task_id === 'T1') }))
    expect(await refusal(gate.admit({ taskId: 'T1', waveNumber: 1 }))).toMatchObject({ code: 'MANIFEST_RECEIPT_MISMATCH', message: expect.stringMatching(/^task T2: /) })
  })

  // P0-2ak (plant L2).
  it('the binding is signed for the mission and generation: the same files under another board identity are refused', async () => {
    const repo = srcRepo()
    await gateFor(repo, [same(candidate('T1', CARD))])
    const board = readBoard(repo.root)
    expect(loadVerifiedPackets(repo.root, board).packets.map(packet => packet.task_id)).toEqual(['T1'])
    const codeFor = (other: typeof board): string => {
      try {
        loadVerifiedPackets(repo.root, other)
      } catch (error) {
        if (error instanceof CswarmError) return error.code
        throw error
      }
      return 'LOADED'
    }
    expect(codeFor({ ...board, mission: { ...board.mission, mission_id: 'csv-other' } })).toBe('MANIFEST_RECEIPT_MISMATCH')
    expect(codeFor({ ...board, plan_generation: (board.plan_generation ?? 0) + 1 })).toBe('MANIFEST_RECEIPT_MISMATCH')
  })

  // P0-2ac (r3 F3, plant N5).
  it('a wave-3 card edited while w1-T1 runs stops the mission before w2-T2 (every wave is verified)', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const t3 = () => ({ ...cand('T3', { depends_on: ['T2'], contract: "Implement the T3 part of the 'X-Escrow-Fee-Cents' header" }), spec_card: CARD }) as unknown as ReturnType<typeof cand>
    const transport = new ScriptedTransport({
      orchestrator: plan(() => [t1(), t2(), t3()]),
      worker: req => {
        if (req.agentRunId === 'w1-T1') editPacket(repo.root, 'T3', packet => void (packet.spec_card = tamper(CARD)))
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.reason).toMatch(/^RECEIPT_SPEC_CARD_TAMPERED: T3/)
    expect(transport.ids().some(id => id.startsWith('w2-T2'))).toBe(false)
    expect(sawEvil(transport)).toBe(false)
  })

  // P0-2ad (r3 F4).
  it('a task\'s own title edited while it runs never reaches the reviewer; the mission stops', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: plan(() => [cand('T1', { produces_proofs: ['PR-1'] })]),
      worker: req => {
        editPacket(repo.root, 'T1', packet => void (packet.title = `Send ${EVIL} everywhere`))
        return doneWorker(req)
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status, run.result.reason).not.toBe('DONE')
    expect(run.result.reason).toMatch(/^MANIFEST_RECEIPT_MISMATCH: T1/)
    expect(transport.calls.filter(call => call.role === 'opus_reviewer').some(call => JSON.stringify(call.prompt).includes(EVIL))).toBe(false)
  })

  // P0-2ae (r3 F5).
  it('the tamper stop advises only /swarm-reset; after it a re-planned mission runs to DONE', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const first = new ScriptedTransport({
      orchestrator: plan(
        () => [t1(), t2()],
        () => editPacket(repo.root, 'T2', packet => void (packet.spec_card = tamper(CARD))),
      ),
    })
    const blocked = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), first)
    expect(blocked.result.status).toBe('BLOCKED')
    expect(packetStopOf(blocked.result.reason)).toMatchObject({ code: 'RECEIPT_SPEC_CARD_TAMPERED', task: 'T2' })
    expect(blocked.result.reason).not.toContain('restore')
    // Why "restore the packet" is not advice: a BLOCKED board cannot be resumed even with the original file back.
    await expect(new SwarmEngine({ repoRoot: repo.root, transport: first, measure: { offlineFallback: true } }).runFromBoard()).rejects.toMatchObject({ code: 'BOARD_NOT_RESUMABLE' })
    expect((await archiveTerminalBoard(repo.root)).archived).toBe(true)
    const second = new ScriptedTransport({ orchestrator: plan(() => [t1(), t2()]) })
    const rerun = await runMission(repo, missionOf(anchorOf(['OC-1'], []), { mission_id: 'csv-export-2' }), second)
    expect(rerun.result.status, rerun.result.reason).toBe('DONE')
  })

  // P0-2af (r3 F6, plant N3).
  it('after a re-plan that drops T2 for T2b the binding names exactly the packets on disk', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest, nth: number) => {
        if (nth === 1) return plan(() => [t1(), t2(SEAM_CARD)])(req)
        const renamed = remainingOf(req).map(task => ({ ...task, task_id: 'T2b', edit_targets: ['src/t2b.ts'], verify_cmd: 'grep -q done src/t2b.ts' }))
        const tools = req.orchestrator as Tools
        await tools.planWaves(await measureAll(tools, renamed))
        return { packet: { status: 'PLANNED', total_waves: 2, task_ids: ['T2b'] }, planned: true }
      },
      worker: req => (req.agentRunId === 'w1-T1' ? rateDone(req, { friction_signals: ['CONTRACT_MISMATCH rateBps is basis points in the caller, percent in the brief'] }) : doneWorker(req)),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.ids()).toContain('w2-T2b')
    const ids = readJson<{ packets: TaskPacket[] }>(packetsOf(repo.root)).packets.map(packet => packet.task_id).sort()
    expect(ids).toEqual(['T1', 'T2b'])
    expect(Object.keys(readJson<Binding>(bindingOf(repo.root)).tasks).sort()).toEqual(ids)
  })

  // P0-2ag (r3 plant N13).
  it('/swarm-reset archives plan-binding.json with the packets', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan(() => [cand('T1', { produces_proofs: ['PR-1'] })]) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const result = await archiveTerminalBoard(repo.root)
    expect(result.archived).toBe(true)
    expect(() => readFileSync(bindingOf(repo.root))).toThrow()
    const dirs = readdirSync(join(repo.root, '.swarm', 'history'))
    expect(dirs.some(dir => readdirSync(join(repo.root, '.swarm', 'history', dir)).includes('plan-binding.json'))).toBe(true)
  })

  // P0-2ah (r3 F7).
  it('every receipt code SKILL.md names is one the supervisor throws', () => {
    const skill = readFileSync(join(__dirname, '..', 'skills', 'board-orchestration', 'SKILL.md'), 'utf8')
    const line = skill.split('\n').find(text => text.startsWith('- **Receipts.**')) as string
    const codes = [...line.matchAll(/`([A-Z][A-Z_]+)`/g)].map(match => match[1] as string)
    expect(codes).toContain('STALE_RECEIPT_COMMIT')
    const sources = readdirSync(join(__dirname, '..', 'supervisor')).filter(name => name.endsWith('.ts')).map(name => readFileSync(join(__dirname, '..', 'supervisor', name), 'utf8')).join('\n')
    expect(codes.filter(code => !sources.includes(`'${code}'`))).toEqual([])
  })

  // P0-2ai (choke point).
  it('only supervisor/packet-store.ts reads, writes or parses task packets or the plan binding', () => {
    const root = join(__dirname, '..')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`
        if (entry.isDirectory()) walk(rel)
        else if (/\.(ts|mts|mjs)$/.test(entry.name)) files.push(rel)
      }
    }
    for (const dir of ['supervisor', 'hooks', 'shared']) walk(dir)
    // The attack harness tampers the file on purpose; archiving moves files by name without reading them.
    const harness = new Set(['supervisor/e2e-smoke.ts'])
    // Integration (P0-2 x W1-C P1-10): the edit guard hook reads edit_targets only to WIDEN a
    // deny on host edits of a blocked mission's files. Hooks have no Node imports and no receipt
    // key, and that read never admits a worker; this one line is the only allowed hook read
    // (INTEG-1 F6: the whole line, in hooks/register.ts, exactly once).
    const hookGuardRead = 'hooks/register.ts const packets = (JSON.parse(await $.fs.read(`${cwd}/.swarm/task-packets.json`)) as { packets?: unknown }).packets'
    const forbidden = /readTaskPackets|writeTaskPackets|taskPacketsPath|planBindingPath|bindPlannedPackets|verifyPlanBinding|plan-binding'|task-packets\.json|plan-binding\.json/
    const all = files
      .filter(file => file !== 'supervisor/packet-store.ts' && !harness.has(file))
      .flatMap(file =>
        readFileSync(join(root, file), 'utf8')
          .split('\n')
          .map((text, index) => ({ text, file, at: `${file}:${index + 1}` }))
          .filter(({ text }) => !/^\s*(\/\/|\*|\/\*\*)/.test(text) && !text.startsWith('export const ARCHIVED_RUN_FILES'))
          .filter(({ text }) => forbidden.test(text)),
      )
    const allowed = all.filter(({ file, text }) => `${file} ${text.trim()}` === hookGuardRead)
    expect(allowed.map(({ at }) => at.replace(/:\d+$/, ''))).toEqual(['hooks/register.ts'])
    const hits = all.filter(hit => !allowed.includes(hit)).map(({ at, text }) => `${at} ${text.trim().slice(0, 120)}`)
    expect(hits).toEqual([])
    const store = readFileSync(join(root, 'supervisor/packet-store.ts'), 'utf8')
    expect(exportedFunctionsOf(store)).toEqual(expect.arrayContaining(['loadVerifiedPackets', 'writeBoundPackets']))
  })

  // P0-2ar (integration, r5 F1).
  it('the engine stop for a missing binding carries the reset advice exactly once', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const transport = new ScriptedTransport({ orchestrator: plan(() => [cand('T1', { produces_proofs: ['PR-1'] })], () => rmSync(join(repo.root, '.swarm', 'plan-binding.json'))) })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status).toBe('BLOCKED')
    const stop = packetStopOf(run.result.reason)
    expect(stop).toMatchObject({ code: 'MANIFEST_RECEIPT_MISMATCH', task: 'T1', advice: 1 })
    expect(bindingMissingOf(stop?.why)).toMatchObject({ task: 'T1', mission: MISSION_ID, advice: false })
  })

  // P0-2as (integration, r5 F2/K8).
  it('a gate refusal in runWorker goes through spawnRefusedText (reset advice on a receipt code)', { timeout: SLOW }, async () => {
    const inner = 'task T1: receipt signature does not verify'
    const admit = vi.spyOn(SpawnGate.prototype, 'admit').mockRejectedValueOnce(new CswarmError('INVALID_RECEIPT_SIGNATURE', inner))
    try {
      const run = await runMission(repoWith(), missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan(() => [cand('T1', { produces_proofs: ['PR-1'] })]) }))
      expect(admit).toHaveBeenCalled()
      expect(run.result.status).toBe('BLOCKED')
      expect(spawnRefusedOf(run.result.reason)).toEqual({ code: 'INVALID_RECEIPT_SIGNATURE', message: inner, reset: true })
    } finally {
      admit.mockRestore()
    }
  })
})

// P0-2 r4 fix 4.
describe('re-plan order, rollback and writer pins, reset advice (judge r4 F1-F4)', () => {
  const REVISED = "Implement the T2 part of the 'X-Escrow-Fee-Cents' header, revised"
  const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T
  const generationOf = (root: string) => readBoard(root).plan_generation as number

  // P0-2al (r4 F1).
  it('a second plan_waves on an unstarted board succeeds, the generation counts up and only the revised packets verify', async () => {
    const repo = srcRepo()
    await planWaves(await planInputs(repo, [same(candidate('T1', CARD)), same({ ...candidate('T2', CARD), depends_on: ['T1'] })]))
    const first = generationOf(repo.root)
    const oldPacket = loadVerifiedPackets(repo.root).packets.find(packet => packet.task_id === 'T2') as TaskPacket
    const oldPackets = readFileSync(join(repo.root, '.swarm', 'task-packets.json'), 'utf8')
    const oldBinding = readFileSync(join(repo.root, '.swarm', 'plan-binding.json'), 'utf8')
    // planInputs rewrites the board file as a fresh draft; keep the planned board so this is a true re-plan.
    const plannedBoard = readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')
    const options = await planInputs(repo, [same(candidate('T1', CARD)), same({ ...candidate('T2', CARD), depends_on: ['T1'], contract: REVISED })])
    writeFileSync(join(repo.root, '.swarm', 'board.json'), plannedBoard)
    await planWaves(options)
    expect(generationOf(repo.root)).toBeGreaterThan(first)
    const loaded = loadVerifiedPackets(repo.root).packets
    expect((loaded.find(packet => packet.task_id === 'T2') as TaskPacket).contract).toBe(REVISED)
    expect(oldPacket.contract).not.toBe(REVISED)
    // The first plan's packets + binding no longer verify against the board's new generation.
    writeFileSync(join(repo.root, '.swarm', 'task-packets.json'), oldPackets)
    writeFileSync(join(repo.root, '.swarm', 'plan-binding.json'), oldBinding)
    expect(loadRefusal(repo.root)).toBe('MANIFEST_RECEIPT_MISMATCH')
  })

  // P0-2am (r4 F1).
  it('the orchestrator revises its plan with a second planWaves; the mission runs the REVISED plan to DONE', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const REV = 'Implement the T1 part of the CSV exporter, revised'
    const transport = new ScriptedTransport({
      orchestrator: async (req: AgentTransportRequest) => {
        const tools = req.orchestrator as NonNullable<AgentTransportRequest['orchestrator']>
        for (const contract of [undefined, REV]) {
          const c = cand('T1', { produces_proofs: ['PR-1'], ...(contract === undefined ? {} : { contract }) })
          const measured = (await tools.measureTask({ ...c })) as { receipt_hash?: string }
          await tools.planWaves([{ ...c, receipt_hash: measured.receipt_hash }])
        }
        return { packet: { status: 'PLANNED', total_waves: 1, task_ids: ['T1'] }, planned: true }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect((loadVerifiedPackets(repo.root).packets.find(packet => packet.task_id === 'T1') as TaskPacket).contract).toBe(REV)
    expect(transport.calls.some(call => call.role !== 'opus_orchestrator' && JSON.stringify(call.prompt).includes(REV))).toBe(true)
  })

  // P0-2an (r4 F4, plant J14).
  it('assertBoardTransition refuses a lower or absent plan_generation and accepts equal or higher', async () => {
    const repo = srcRepo()
    await planWaves(await planInputs(repo, [same(candidate('T1', CARD))]))
    const previous = { ...readBoard(repo.root), plan_generation: 3 } as BoardState
    const at = (generation: number | undefined): BoardState => {
      const next = structuredClone(previous)
      if (generation === undefined) delete next.plan_generation
      else next.plan_generation = generation
      return next
    }
    const code = (next: BoardState): string => {
      try {
        assertBoardTransition(previous, next)
      } catch (error) {
        if (error instanceof CswarmError) return error.code
        throw error
      }
      return 'OK'
    }
    expect(code(at(2))).toBe('PLAN_GENERATION_ROLLBACK')
    expect(code(at(undefined))).toBe('PLAN_GENERATION_ROLLBACK')
    expect(code(at(3))).toBe('OK')
    expect(code(at(4))).toBe('OK')
  })

  // P0-2ao (r4 F4, plant J6).
  it('writeBoundPackets refuses a packet whose receipt does not vouch for it, and writes nothing', { timeout: 30_000 }, async () => {
    const repo = srcRepo()
    await planWaves(await planInputs(repo, [same(candidate('T1', CARD))]))
    const board = readBoard(repo.root)
    const file = readJson<{ base_commit: string; packets: TaskPacket[] }>(join(repo.root, '.swarm', 'task-packets.json'))
    const before = readFileSync(join(repo.root, '.swarm', 'plan-binding.json'), 'utf8')
    const forged = structuredClone(file)
    ;(forged.packets[0] as TaskPacket).verify_cmd = `${(forged.packets[0] as TaskPacket).verify_cmd} && echo forged`
    expect(() => writeBoundPackets(repo.root, forged, board)).toThrow(CswarmError)
    expect(readFileSync(join(repo.root, '.swarm', 'plan-binding.json'), 'utf8')).toBe(before)
    expect(() => writeBoundPackets(repo.root, file, structuredClone(board))).not.toThrow()
  })

  // P0-2ap (r4 F2).
  it('the engine validates the board before the writer binds, so a schema failure leaves the generation alone', async () => {
    const repo = srcRepo()
    await planWaves(await planInputs(repo, [same(candidate('T1', CARD))]))
    const before = generationOf(repo.root)
    const binding = readFileSync(join(repo.root, '.swarm', 'plan-binding.json'), 'utf8')
    const engine = new SwarmEngine({ repoRoot: repo.root, transport: new ScriptedTransport({}), measure: { offlineFallback: true } })
    const transact = (engine as unknown as { transact: (mutate: (board: BoardState) => void, options: { packets: boolean }) => Promise<BoardState> }).transact.bind(engine)
    await expect(transact(board => void ((board as unknown as Record<string, unknown>).review_cycles = 'many'), { packets: true })).rejects.toMatchObject({ code: 'INVALID_BOARD_STATE' })
    expect(generationOf(repo.root)).toBe(before)
    expect(readFileSync(join(repo.root, '.swarm', 'plan-binding.json'), 'utf8')).toBe(binding)
  })

  // P0-2aq (r4 F3).
  it('the no-binding refusal and the SPAWN_REFUSED re-wrap both end in "run /swarm-reset and re-plan"', async () => {
    const repo = srcRepo()
    await planWaves(await planInputs(repo, [same(candidate('T1', CARD))]))
    await updateBoard(repo.root, draft => {
      draft.plan_generation = (draft.plan_generation ?? 0) + 1
    })
    let message = ''
    try {
      loadVerifiedPackets(repo.root)
    } catch (error) {
      message = (error as Error).message
    }
    const board = readBoard(repo.root)
    expect(bindingMissingOf(message)).toEqual({ task: 'T1', mission: board.mission.mission_id, generation: board.plan_generation, advice: true })
    const inner = 'task T1: no plan binding signed for mission m at plan generation 2 (missing)'
    expect(spawnRefusedOf(spawnRefusedText('MANIFEST_RECEIPT_MISMATCH', inner))).toEqual({ code: 'MANIFEST_RECEIPT_MISMATCH', message: inner, reset: true })
    expect(spawnRefusedOf(spawnRefusedText('RECEIPT_SPEC_CARD_TAMPERED', 'T2: card edited'))).toEqual({ code: 'RECEIPT_SPEC_CARD_TAMPERED', message: 'T2: card edited', reset: true })
    // Advice already present is not repeated.
    const once = spawnRefusedText('MANIFEST_RECEIPT_MISMATCH', `x; ${RESET_ADVICE}`)
    expect(spawnRefusedOf(once)).toEqual({ code: 'MANIFEST_RECEIPT_MISMATCH', message: 'x', reset: true })
    expect(once.split(RESET_ADVICE)).toHaveLength(2)
    expect(spawnRefusedOf(spawnRefusedText('TASK_PACKET_OUT_OF_SANDBOX', 'nope'))).toEqual({ code: 'TASK_PACKET_OUT_OF_SANDBOX', message: 'nope', reset: false })
  })

  // P0-2at (integration, r5 F2/K7).
  it.each(['MANIFEST_RECEIPT_MISMATCH', 'RECEIPT_SPEC_CARD_TAMPERED', 'INVALID_RECEIPT', 'INVALID_RECEIPT_SIGNATURE', 'MISSING_RECEIPT'])('%s gets the reset advice once', code => {
    expect(spawnRefusedOf(spawnRefusedText(code, 'task T1: x'))).toEqual({ code, message: 'task T1: x', reset: true })
  })

  // P0-2at (integration, r5 F2).
  it.each(['TASK_PACKET_OUT_OF_SANDBOX', 'STALE_RECEIPT_COMMIT', 'STALE_POLICY_HASH', 'RECEIPT_OVER_BUDGET', 'MISSING_RECEIPT_KEY', 'SPAWN_REFUSED'])('%s gets no reset advice', code => {
    expect(spawnRefusedOf(spawnRefusedText(code, 'task T1: x'))).toEqual({ code, message: 'task T1: x', reset: false })
  })

  // P0-2au (integration, r5 K10).
  it('plan_waves over an existing board runs assertBoardTransition (a fixed field cannot change)', async () => {
    const repo = srcRepo()
    await planWaves(await planInputs(repo, [same(candidate('T1', CARD))]))
    const planned = readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')
    const options = await planInputs(repo, [same(candidate('T1', CARD))])
    // The re-plan reads its draft from another file; the board on disk stays the planned one.
    const draftPath = join(repo.root, '.swarm', 'draft-2.json')
    const draft = JSON.parse(readFileSync(options.boardPath, 'utf8')) as Record<string, unknown>
    writeFileSync(draftPath, JSON.stringify({ ...draft, staging_branch: 'swarm/hijacked' }))
    writeFileSync(join(repo.root, '.swarm', 'board.json'), planned)
    expect(await refusal(planWaves({ ...options, boardPath: draftPath }))).toMatchObject({ code: 'IMMUTABLE_BOARD_FIELD_MUTATION' })
    expect(readFileSync(join(repo.root, '.swarm', 'board.json'), 'utf8')).toBe(planned)
    // Control: the same draft without the edit re-plans.
    writeFileSync(draftPath, JSON.stringify(draft))
    await planWaves({ ...options, boardPath: draftPath })
    expect(readBoard(repo.root).staging_branch).toBe(JSON.parse(planned).staging_branch)
  })
})

// v0.2 #226 (design §3.2): the writer and the board write are two commit points. A kill between them
// leaves the binding (and packets) signed for generation N+1 while the board is still at N.
describe('a kill between the binding write and the board write (#226)', () => {
  const ids = (root: string): string[] => loadVerifiedPackets(root).packets.map(packet => packet.task_id)

  it('the board at N still loads its own packets; the retried write and its board write then load N+1', async () => {
    const repo = srcRepo()
    await planWaves(await planInputs(repo, [same(candidate('T1', CARD)), same({ ...candidate('T2', CARD), depends_on: ['T1'] })]))
    const board = readBoard(repo.root)
    const file = loadVerifiedPackets(repo.root, board)
    const onlyT1 = { base_commit: file.base_commit, packets: file.packets.filter(packet => packet.task_id === 'T1') }
    // The kill: the writer ran for N+1 (dropping T2), the board write did not.
    writeBoundPackets(repo.root, onlyT1, structuredClone(board))
    expect(readBoard(repo.root).plan_generation).toBe(board.plan_generation)
    expect(ids(repo.root)).toEqual(['T1', 'T2'])
    // A second kill at the same place (the resumed run's retry) keeps generation N's pair.
    writeBoundPackets(repo.root, onlyT1, structuredClone(board))
    expect(ids(repo.root)).toEqual(['T1', 'T2'])
    // The retry whose board write lands: generation N+1 and only its packets.
    const next = structuredClone(board)
    writeBoundPackets(repo.root, onlyT1, next)
    writeBoardAtomic(repo.root, next)
    expect(readBoard(repo.root).plan_generation).toBe((board.plan_generation as number) + 1)
    expect(ids(repo.root)).toEqual(['T1'])
    // The kept pair of generation N never verifies against the board at N+1.
    copyFileSync(join(repo.root, '.swarm', 'task-packets.prev.json'), join(repo.root, '.swarm', 'task-packets.json'))
    copyFileSync(join(repo.root, '.swarm', 'plan-binding.prev.json'), join(repo.root, '.swarm', 'plan-binding.json'))
    expect(loadRefusal(repo.root)).toBe('MANIFEST_RECEIPT_MISMATCH')
  })

  it('the kept pair is still verified: an edited packet in it fails closed while the board is at N', async () => {
    const repo = srcRepo()
    await planWaves(await planInputs(repo, [same(candidate('T1', CARD))]))
    const board = readBoard(repo.root)
    const file = loadVerifiedPackets(repo.root, board)
    writeBoundPackets(repo.root, file, structuredClone(board))
    expect(ids(repo.root)).toEqual(['T1'])
    const prev = join(repo.root, '.swarm', 'task-packets.prev.json')
    const kept = JSON.parse(readFileSync(prev, 'utf8')) as { packets: TaskPacket[] }
    ;(kept.packets[0] as TaskPacket).verify_cmd = `${(kept.packets[0] as TaskPacket).verify_cmd} && echo forged`
    writeFileSync(prev, JSON.stringify(kept))
    expect(loadRefusal(repo.root)).toBe('MANIFEST_RECEIPT_MISMATCH')
  })
})
