// v0.2 E7.8 (#68, design §3.6): the engine re-anchors a wave's refs at its boundary through the
// normalizer's reanchorTask, and a re-anchor that fails is handled loudly: a REANCHOR_FAILED
// board-log event, a progress line, and the task re-planned (measured again at the staging head)
// instead of bound with the lines of an older commit. The failure is injected into reanchorTask
// (a git diff that cannot be read has no portable trigger in a live run). Scripted transport; no model.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { MONOLITH_SLICE_TOKENS } from '../shared/edit-slices'
import type { TaskPacket } from '../shared/schemas'
import { boardLogDir } from '../supervisor/board-store'
import { readEventLog } from '../supervisor/kernel/log'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { receiptPath } from '../supervisor/plan-waves'
import { REANCHOR_FAILED_KIND, reanchorTask } from '../supervisor/planner/normalize'
import type * as Normalize from '../supervisor/planner/normalize'
import { fixSlicesOf } from '../supervisor/swarm-engine'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, ofType, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo, textOfBytes } from './helpers'

vi.mock('../supervisor/planner/normalize', async importOriginal => {
  const actual = await importOriginal<typeof Normalize>()
  return { ...actual, reanchorTask: vi.fn(actual.reanchorTask) }
})

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const MONO = 'src/mono.js'
const monoRows = (count: number) => Array.from({ length: count }, (_, i) => `export const v${i + 1} = ${i + 1}`)
const text = (rows: readonly string[]) => `${rows.join('\n')}\n`

/** The remaining task `id` as the wave re-plan prompt lists it. */
function listed(prompt: string, id: string): Record<string, unknown> | undefined {
  const tasks = JSON.parse(/REMAINING_TASKS: (\[.*\])$/m.exec(prompt)?.[1] ?? '[]') as Record<string, unknown>[]
  return tasks.find(task => task.task_id === id)
}

/**
 * T1 (wave 1) grows big.ts past the budget, so T2 must split at the wave-2 boundary, and inserts 10
 * lines at the top of the monolith; T3 (wave 3) reads mono.js:100-110 as measured at the base. The
 * re-plan prompt is captured and the re-plan stops there.
 */
async function replanPromptAfterLanding(): Promise<{ prompt: string; root: string }> {
  const repo = repoWith({ [MONO]: text(monoRows(120)), 'src/big.ts': textOfBytes(2_000), 'src/a.ts': 'export const a = 0\n', 'src/c.ts': 'export const c = 0\n' })
  let prompt = ''
  const transport = new ScriptedTransport({
    orchestrator: (req, nth) => {
      if (nth > 1) {
        prompt ||= req.prompt.userMessage
        return { packet: { status: 'BLOCKED', reason: 'captured' } }
      }
      return planVia(req, [
        cand('T1', { edit_targets: ['src/big.ts', MONO], verify_cmd: 'test -s src/big.ts', produces_proofs: ['PR-1'] }),
        cand('T2', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts'], depends_on: ['T1'] }),
        cand('T3', { edit_targets: ['src/c.ts'], read_only_refs: [`${MONO}:100-110`], depends_on: ['T2'] }),
      ])
    },
    worker: req => {
      const task = req.task as TaskPacket
      if (task.task_id !== 'T1') return doneWorker(req)
      writeText(join(req.cwd, 'src/big.ts'), textOfBytes(100_000))
      writeText(join(req.cwd, MONO), text([...Array.from({ length: 10 }, (_, i) => `// top ${i}`), ...monoRows(120)]))
      return { packet: { status: 'DONE', files_changed: ['src/big.ts', MONO], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'grown' } }
    },
  })
  await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
  return { prompt, root: repo.root }
}

describe('the wave re-plan prompt after a landing', () => {
  it('lists a far-future task with its ranges at the staging head', { timeout: SLOW }, async () => {
    vi.mocked(reanchorTask).mockImplementation((await vi.importActual<typeof Normalize>('../supervisor/planner/normalize')).reanchorTask)
    const { prompt } = await replanPromptAfterLanding()
    const t3 = listed(prompt, 'T3')
    expect(t3?.read_only_refs).toEqual([`${MONO}:110-120`])
    expect(typeof t3?.receipt_hash).toBe('string')
  })

  it('marks a task whose ranges cannot be carried as needing a re-measure, with no stale range or receipt', { timeout: SLOW }, async () => {
    const actual = (await vi.importActual<typeof Normalize>('../supervisor/planner/normalize')).reanchorTask
    vi.mocked(reanchorTask).mockImplementation((root, task, from, to) => (task.task_id === 'T3' ? { ok: false, reason: 'git diff exited 128' } : actual(root, task, from, to)))
    const { prompt, root } = await replanPromptAfterLanding()
    const t3 = listed(prompt, 'T3')
    expect([t3?.read_only_refs, t3?.receipt_hash, typeof t3?.needs_remeasure]).toEqual([[], undefined, 'string'])
    const logged = [...readEventLog(boardLogDir(root))].filter(event => event.kind === REANCHOR_FAILED_KIND).map(event => [event.data.task_id, event.data.where])
    expect(logged).toEqual([['T3', 'replan_prompt']])
  })
})

describe('the slices of a review fix', () => {
  /** A monolith over MONOLITH_SLICE_TOKENS, its owner's slice at 300-320, and the owner's receipt naming `measuredAt`. */
  function fixture(measuredAt: (base: string) => string) {
    const repo = tempRepo()
    const rows = Array.from({ length: 4_000 }, (_, i) => `export const value${i + 1} = '${'x'.repeat(30)}'`)
    repo.write('src/Big.ts', text(rows))
    const base = repo.commit('base')
    repo.write('src/Big.ts', text([...Array.from({ length: 10 }, (_, i) => `// top ${i}`), ...rows]))
    const head = repo.commit('landing')
    const hash = 'a'.repeat(64)
    mkdirSync(join(repo.root, '.swarm', 'receipts'), { recursive: true })
    writeFileSync(receiptPath(repo.root, hash), JSON.stringify({ git_head: measuredAt(base) }))
    const owner = { task_id: 'T1', receipt_hash: hash, edit_targets: ['src/Big.ts'], edit_slices: { 'src/Big.ts': [{ start_line: 300, end_line: 320 }] } } as unknown as TaskPacket
    expect(text(rows).length / 4).toBeGreaterThan(MONOLITH_SLICE_TOKENS)
    return fixSlicesOf(repo.root, head, ['src/Big.ts'], [owner], () => [])
  }

  it("carries the owner's slices to the head", () => {
    expect(fixture(base => base).slices?.['src/Big.ts']?.some(slice => slice.start_line <= 310 && slice.end_line >= 330)).toBe(true)
  })

  it("leaves out an owner's slices that cannot be carried, and names the owner", () => {
    const result = fixture(() => 'e'.repeat(40))
    expect(result.unanchored.map(item => item.task_id)).toEqual(['T1'])
    expect(result.slices?.['src/Big.ts']?.some(slice => slice.start_line <= 300 && slice.end_line >= 320) ?? false).toBe(false)
  })
})

describe('the engine at a wave boundary', () => {
  it('records REANCHOR_FAILED and re-plans the task instead of binding its old lines', { timeout: SLOW }, async () => {
    const actual = (await vi.importActual<typeof Normalize>('../supervisor/planner/normalize')).reanchorTask
    let failures = 0
    vi.mocked(reanchorTask).mockImplementation((root, task, from, to) => {
      if (task.task_id !== 'T2' || failures > 0) return actual(root, task, from, to)
      failures++
      return { ok: false, reason: 'git diff exited 128' }
    })
    const repo = repoWith({ [MONO]: text(monoRows(120)), 'src/b.ts': 'export const b = 0\n' })
    const t2 = cand('T2', { edit_targets: ['src/b.ts'], read_only_refs: [`${MONO}:100-110`], depends_on: ['T1'] })
    const replans: string[] = []
    const transport = new ScriptedTransport({
      orchestrator: async (req, nth) => {
        if (nth === 1) return planVia(req, [cand('T1', { edit_targets: [MONO], verify_cmd: `test -s ${MONO}`, produces_proofs: ['PR-1'] }), t2])
        replans.push(req.agentRunId)
        // The forced re-measure: the re-plan measures T2 again at the staging head, over the lines it names there.
        const tools = req.orchestrator
        if (tools === undefined) throw new Error('no orchestrator tools')
        const again = { ...t2, read_only_refs: [`${MONO}:110-120`] }
        const measured = (await tools.measureTask({ ...again })) as { receipt_hash?: string }
        await tools.planWaves([{ ...again, receipt_hash: measured.receipt_hash }])
        return { packet: { status: 'PLANNED', total_waves: 2, task_ids: ['T2'] }, planned: true }
      },
      worker: req => {
        const task = req.task as TaskPacket
        if (task.task_id !== 'T1') return doneWorker(req)
        writeText(join(req.cwd, MONO), text([...Array.from({ length: 10 }, (_, i) => `// top ${i}`), ...monoRows(120)]))
        return { packet: { status: 'DONE', files_changed: [MONO], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'moved' } }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(failures).toBe(1)
    const logged = [...readEventLog(boardLogDir(repo.root))].filter(event => event.kind === REANCHOR_FAILED_KIND).map(event => [event.data.task_id, event.data.where])
    expect(logged).toEqual([['T2', 'wave_boundary']])
    expect(ofType(run.events, 'PROGRESS').filter(event => event.message.startsWith(`${REANCHOR_FAILED_KIND} T2`)).length).toBe(1)
    expect(replans).toEqual(['orch-w2'])
    expect(loadVerifiedPackets(repo.root).packets.find(packet => packet.task_id === 'T2')?.read_only_refs).toEqual([`${MONO}:110-120`])
  })
})
