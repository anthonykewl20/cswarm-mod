// v0.2 E2.5 (#13) · resume from any phase: `run --from-board`, `run --rerun-failed` and `resume`
// share one replay path, and a run killed in any phase resumes to completion (design §3.2, audit F12).
//
// Scripted kill points (until the E12.4 crash harness exists): the first supervisor is frozen at a
// point (an agent call that never answers, or a command that sleeps), and its board is made to name
// a dead supervisor, exactly what a SIGKILL there leaves on disk. A second engine then resumes it.
// The frozen one is aborted and released only after the assertions.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BoardState, MissionPacket, TaskPacket } from '../shared/schemas'
import { appendBoardFacts, readBoard, updateBoard } from '../supervisor/board-store'
import { main } from '../supervisor/cli'
import { RESUME_DECISION } from '../supervisor/kernel/index'
import { OUTCOME_MATRIX_KIND } from '../supervisor/kernel/project'
import { ADOPTED_MERGE_DECISION } from '../supervisor/kernel/recover'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { loadProofLedger, recordTaskCheck, saveProofLedger } from '../supervisor/proof-ledger'
import type { SwarmEngine } from '../supervisor/swarm-engine'
import type { AgentTransportRequest } from '../supervisor/transport'
import { commitWorkerEditTargets, mergeWorkerIntoStaging } from '../supervisor/worktree-manager'
import { ScriptedTransport, anchorOf, cand, doneWorker, engineFor, missionOf, planVia, repoWith, reviewPacket } from './engine-fixtures'
import type { Handler } from './engine-fixtures'
import { cleanupTemp, tempDir } from './helpers'

// Real missions and git on a loaded host: no assertion is on time.
vi.setConfig({ testTimeout: 180_000 })

type Repo = ReturnType<typeof repoWith>

const sleepers: number[] = []
afterEach(() => {
  for (const pid of sleepers.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  cleanupTemp()
})

/** A point the first supervisor freezes at: `freeze()` never answers until `release()`. */
function killPoint(): { reached: Promise<void>; freeze: () => Promise<never>; release: () => void } {
  let reach = (): void => undefined
  const reached = new Promise<void>(resolve => (reach = resolve))
  let fail = (_error: Error): void => undefined
  const frozen = new Promise<never>((_resolve, reject) => (fail = reject))
  frozen.catch(() => undefined)
  return {
    reached,
    freeze: () => {
      reach()
      return frozen
    },
    release: () => fail(new Error('released after the test')),
  }
}

/** A shell script that sleeps the first time it runs (its pid in `flag`), and passes every later time. */
function hangOnce(repo: Repo, name: string): { script: string; flag: string } {
  const flag = join(tempDir(), `${name}.pid`)
  repo.write(`${name}.sh`, `if [ ! -e '${flag}' ]; then echo $$ > '${flag}'; exec sleep 600; fi\n`)
  repo.commit(`add ${name}.sh`)
  return { script: `${name}.sh`, flag }
}

async function waitForFile(path: string): Promise<void> {
  await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 150_000, interval: 50 })
  // The pid is written before the sleep starts; it is killed after the test.
  await vi.waitFor(() => expect(readFileSync(path, 'utf8').trim()).not.toBe(''), { timeout: 10_000, interval: 20 })
  sleepers.push(Number(readFileSync(path, 'utf8').trim()))
}

/** The SIGKILL: the board names a supervisor that is gone. */
async function killSupervisor(repo: Repo): Promise<BoardState> {
  const dead = spawnSync(process.execPath, ['-e', '']).pid as number
  return updateBoard(repo.root, draft => {
    draft.supervisor_pid = dead
    delete draft.supervisor_start_ticks
  })
}

const T1 = () => cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })
const plan: Handler = req => planVia(req, [T1()])

function mission(extra: Partial<MissionPacket> = {}): MissionPacket {
  return missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }]), extra)
}

/** Starts the first run, waits for its kill point, and kills it. */
async function killedRun(repo: Repo, transport: ScriptedTransport, kill: { reached: Promise<void> }, missionExtra: Partial<MissionPacket> = {}): Promise<{ first: SwarmEngine; done: Promise<unknown>; board: BoardState }> {
  const first = engineFor(repo, transport, [])
  const done = first.runMission(mission(missionExtra)).catch(() => undefined)
  await kill.reached
  return { first, done, board: await killSupervisor(repo) }
}

async function endFirst(run: { first: SwarmEngine; done: Promise<unknown> }, kill?: { release: () => void }): Promise<void> {
  run.first.abort()
  kill?.release()
  await run.done
}

const workerIds = (transport: ScriptedTransport): string[] => transport.calls.filter(call => call.role !== 'opus_orchestrator' && call.role !== 'opus_reviewer').map(call => call.agentRunId)
const reviewerIds = (transport: ScriptedTransport): string[] => transport.calls.filter(call => call.role === 'opus_reviewer').map(call => call.agentRunId)
const resumes = (board: BoardState): string[] => board.decisions.filter(item => item.decision.startsWith(`${RESUME_DECISION} `)).map(item => item.decision)

describe('#13 a run killed in each phase resumes to completion', () => {
  it('planning: killed before any wave was planned, planning runs again', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const kill = killPoint()
    const run = await killedRun(repo, new ScriptedTransport({ orchestrator: () => kill.freeze() }), kill)
    expect(run.board).toMatchObject({ status: 'APPROVED', total_waves: 0 })

    const second = new ScriptedTransport({ orchestrator: plan })
    const result = await engineFor(repo, second, []).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    expect(resumes(readBoard(repo.root))).toHaveLength(1)
    // The resumed orchestrator has an id of its own: the killed orch-w1 row stays, closed ABORTED.
    // No worker ran before the kill, so the plan's workers keep their first-run ids.
    expect(second.calls.filter(call => call.role === 'opus_orchestrator').map(call => call.agentRunId)).toEqual(['orch-w1-resume1'])
    expect(workerIds(second).filter(id => id.includes('-resume'))).toEqual([])
    const rows = readBoard(repo.root).agent_ledger
    expect(rows.find(row => row.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('ABORTED')
    expect(rows.find(row => row.agent_run_id === 'orch-w1-resume1')?.lifecycle_status).toBe('DONE')
    await endFirst(run, kill)
  })

  it('coding: the worker that was running starts again, under a resume id', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const kill = killPoint()
    const run = await killedRun(repo, new ScriptedTransport({ orchestrator: plan, worker: () => kill.freeze() }), kill)
    expect(run.board.status).toBe('RUNNING')
    expect(run.board.waves[0]?.phase).toBe('CODING')
    expect(run.board.tasks.T1?.status).toBe('ACTIVE')

    const second = new ScriptedTransport({ orchestrator: plan })
    const result = await engineFor(repo, second, []).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    expect(workerIds(second)).toHaveLength(1)
    expect(workerIds(second)[0]).toMatch(/-resume1$/)
    // The killed worker's ledger row is kept, closed, beside the resumed one.
    const ledger = readBoard(repo.root).agent_ledger
    expect(ledger.filter(entry => entry.lifecycle_status === 'ACTIVE')).toEqual([])
    expect(ledger.map(entry => entry.agent_run_id)).toContain((workerIds(second)[0] as string).replace(/-resume1$/, ''))
    await endFirst(run, kill)
  })

  it('gating: killed while the task verify ran, the task runs again', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const hang = hangOnce(repo, 'gate')
    const gated = (req: AgentTransportRequest) => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'], verify_cmd: `grep -q done src/a.js && sh ${hang.script}` })])
    const first = engineFor(repo, new ScriptedTransport({ orchestrator: gated }), [])
    const done = first.runMission(mission()).catch(() => undefined)
    await waitForFile(hang.flag)
    const board = await killSupervisor(repo)
    expect(board.status).toBe('RUNNING')
    expect(board.tasks.T1?.status).not.toBe('DONE')

    const second = new ScriptedTransport({ orchestrator: gated })
    const result = await engineFor(repo, second, []).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    expect(workerIds(second)).toHaveLength(1)
    await endFirst({ first, done })
  })

  it('queue: a merge the killed run never recorded is adopted, its task is not run again, and the wave merges', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const kill = killPoint()
    const worker: Handler = req => {
      doneWorker(req)
      return kill.freeze()
    }
    const run = await killedRun(repo, new ScriptedTransport({ orchestrator: plan, worker }), kill)
    // The killed supervisor merged T1 into swarm/<id> and died before its board write.
    const board = readBoard(repo.root)
    const task = loadVerifiedPackets(repo.root, board).packets.find(item => item.task_id === 'T1') as TaskPacket
    expect((await commitWorkerEditTargets(repo.root, board.mission.mission_id, task)).committed).toBe(true)
    // A real run's post-worker gate records T1's passing verify (the coverage row) before the merge.
    const proofs = loadProofLedger(repo.root, board.mission.mission_id, board.outcome_anchor.anchor_hash)
    recordTaskCheck(proofs, { task_id: 'T1', assurance_level: 'sampled', files: ['src/a.js'], red_on_base: false, mutants_killed: 0 })
    saveProofLedger(repo.root, proofs)
    const merged = await mergeWorkerIntoStaging(repo.root, board.mission.mission_id, task)
    expect(merged.ok && merged.merged).toBe(true)

    const second = new ScriptedTransport({ orchestrator: plan })
    const result = await engineFor(repo, second, []).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    const after = readBoard(repo.root)
    expect(after.waves[0]?.phase).toBe('MERGED')
    expect(after.tasks.T1?.status).toBe('DONE')
    expect(workerIds(second)).toEqual([])
    expect(reviewerIds(second)).toHaveLength(1)
    expect(after.decisions.some(item => item.decision.startsWith(ADOPTED_MERGE_DECISION))).toBe(true)
    await endFirst(run, kill)
  })

  it('review: killed while the reviewer ran, the review resumes at the next cycle', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const kill = killPoint()
    const run = await killedRun(repo, new ScriptedTransport({ orchestrator: plan, reviewer: () => kill.freeze() }), kill)
    expect(run.board.status).toBe('REVIEWING')
    expect(run.board.waves[0]?.phase).toBe('REVIEWING')
    const reviewer = run.board.waves[0]?.reviewer_id as string

    const second = new ScriptedTransport({ orchestrator: plan, reviewer: req => ({ packet: reviewPacket(req, 'PASS') }) })
    const result = await engineFor(repo, second, []).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    expect(reviewerIds(second)).toEqual([`${reviewer}-c2`])
    expect(workerIds(second)).toEqual([])
    await endFirst(run, kill)
  })

  it('merging: killed after its review passed, the wave merges without another review', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const kill = killPoint()
    const run = await killedRun(repo, new ScriptedTransport({ orchestrator: plan, reviewer: () => kill.freeze() }), kill)
    // The board as the review's PASS and setWavePhase(MERGING) leave it, when the kill comes there.
    await updateBoard(repo.root, draft => {
      draft.review_cycles += 1
      const wave = draft.waves[0] as BoardState['waves'][number]
      Object.assign(wave, { review_cycles: 1, review_verdict: 'PASS', phase: 'MERGING' })
    })
    // The PASS review's outcome rows, on the log before the kill: the resumed merge reads them back.
    appendBoardFacts(repo.root, 'r-kill', [{ kind: OUTCOME_MATRIX_KIND, key: 'outcome_matrix:r-kill:1', data: { entries: [{ id: 'OC-1', status: 'PASS', evidence: 'review' }] } }])

    const second = new ScriptedTransport({ orchestrator: plan })
    const result = await engineFor(repo, second, []).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    expect(second.calls).toEqual([])
    expect(readBoard(repo.root).waves[0]?.phase).toBe('MERGED')
    expect(readBoard(repo.root).anchor_progress?.oc).toEqual({ done: 1, total: 1 })
    await endFirst(run, kill)
  })

  it('re-plan: an orchestrator killed after it wrote the plan is closed ABORTED, not left ACTIVE', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const kill = killPoint()
    const orchestrator: Handler = async req => {
      await planVia(req, [T1()])
      return kill.freeze()
    }
    const run = await killedRun(repo, new ScriptedTransport({ orchestrator }), kill)
    // Planned and between waves (APPROVED with a wave), its orchestrator still running.
    expect(run.board).toMatchObject({ status: 'APPROVED', total_waves: 1 })
    expect(run.board.agent_ledger.find(row => row.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('ACTIVE')

    const result = await engineFor(repo, new ScriptedTransport({}), []).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    const rows = readBoard(repo.root).agent_ledger
    expect(rows.find(row => row.agent_run_id === 'orch-w1')?.lifecycle_status).toBe('ABORTED')
    expect(rows.filter(row => row.lifecycle_status === 'ACTIVE')).toEqual([])
    await endFirst(run, kill)
  })

  it('final gates: killed in merge_cmd after every wave merged, only the final gates run again', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const hang = hangOnce(repo, 'merge')
    const first = engineFor(repo, new ScriptedTransport({ orchestrator: plan }), [])
    const done = first.runMission(mission({ merge_cmd: `sh ${hang.script}` })).catch(() => undefined)
    await waitForFile(hang.flag)
    const board = await killSupervisor(repo)
    expect(board.status).toBe('REVIEWING')
    expect(board.waves[0]?.phase).toBe('MERGED')

    const second = new ScriptedTransport({})
    const result = await engineFor(repo, second, []).runFromBoard()
    expect(result.status, result.reason).toBe('DONE')
    expect(second.calls).toEqual([])
    await endFirst({ first, done })
  })
})

describe('#13 --from-board and --rerun-failed are aliases of resume', () => {
  it.each(['run --from-board', 'run --rerun-failed', 'resume'])('%s resumes a run killed while coding', async command => {
    const argv = command.split(' ')
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const kill = killPoint()
    const run = await killedRun(repo, new ScriptedTransport({ orchestrator: plan, worker: () => kill.freeze() }), kill)
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    let code: number
    try {
      code = await main([argv[0] as string, '--repo', repo.root, ...argv.slice(1), '--offline-fallback'], { transport: new ScriptedTransport({ orchestrator: plan }), cacheStaggerMs: 0, handleSignals: false })
    } finally {
      out.mockRestore()
    }
    expect(code).toBe(0)
    expect(readBoard(repo.root).status).toBe('DONE')
    await endFirst(run, kill)
  })
})
