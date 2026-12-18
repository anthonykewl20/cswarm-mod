// v0.2 E7.8 (#68, design §3.6): the engine re-anchors a wave's refs at its boundary through the
// normalizer's reanchorTask, and a re-anchor that fails is handled loudly: a REANCHOR_FAILED
// board-log event, a progress line, and the task re-planned (measured again at the staging head)
// instead of bound with the lines of an older commit. The failure is injected into reanchorTask
// (a git diff that cannot be read has no portable trigger in a live run). Scripted transport; no model.
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import { boardLogDir } from '../supervisor/board-store'
import { readEventLog } from '../supervisor/kernel/log'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { REANCHOR_FAILED_KIND, reanchorTask } from '../supervisor/planner/normalize'
import type * as Normalize from '../supervisor/planner/normalize'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, ofType, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

vi.mock('../supervisor/planner/normalize', async importOriginal => {
  const actual = await importOriginal<typeof Normalize>()
  return { ...actual, reanchorTask: vi.fn(actual.reanchorTask) }
})

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const MONO = 'src/mono.js'
const monoRows = (count: number) => Array.from({ length: count }, (_, i) => `export const v${i + 1} = ${i + 1}`)
const text = (rows: readonly string[]) => `${rows.join('\n')}\n`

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
