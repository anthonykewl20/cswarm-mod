// v0.2 E4.2 (#40) · a worker run as an attempt-scoped activity (design §3.8, audit engine M3, L1).
// Real git throughout: worktrees and branches are made and removed by the engine's own worktree-manager.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { TaskPacket } from '../shared/schemas'
import { readBoard } from '../supervisor/board-store'
import { runWorkerAttempt, workerAttemptKeys } from '../supervisor/exec/worker'
import type { WorkerAttemptWorktree } from '../supervisor/exec/worker'
import { openJournal } from '../supervisor/kernel/journal'
import { openEventLog } from '../supervisor/kernel/log'
import { recoverAtStart } from '../supervisor/kernel/recover'
import type { RecoveryReport } from '../supervisor/kernel/recover'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import {
  commitWorkerEditTargets,
  createWorkerWorktree,
  initStagingWorktree,
  listWorkerBranchIds,
  listWorkerWorktreeIds,
  mergeWorkerIntoStaging,
  workerBranchName,
  workerWorktreePath,
} from '../supervisor/worktree-manager'
import { ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, expectFailure, tempDir } from './helpers'

afterEach(() => cleanupTemp())

// Real missions and git: latency under load is unbounded; no assertion is on time.
vi.setConfig({ testTimeout: 120_000 })

type Repo = ReturnType<typeof repoWith>

const MISSION = 'attempt-mission'

async function stagedRepo(): Promise<Repo> {
  const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
  await initStagingWorktree(repo.root, MISSION, repo.git('rev-parse', 'HEAD'))
  return repo
}

/** A mission whose only task (T1, editing src/a.js) failed: its board keeps T1 FAILED and swarm/<id>. */
async function failedMission(): Promise<{ repo: Repo; missionId: string; task: TaskPacket }> {
  const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
  const transport = new ScriptedTransport({
    orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
    worker: () => ({ outcome: 'FAILED', finalText: 'verify still red' }) as never,
  })
  const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)
  expect(run.result.status).toBe('FAILED')
  const board = readBoard(repo.root)
  await initStagingWorktree(repo.root, board.mission.mission_id, board.base_commit, { reuseExisting: true })
  const task = loadVerifiedPackets(repo.root, board).packets.find(packet => packet.task_id === 'T1') as TaskPacket
  return { repo, missionId: board.mission.mission_id, task }
}

function recover(repo: Repo, journal?: ReturnType<typeof openJournal>): Promise<RecoveryReport> {
  const board = readBoard(repo.root)
  return recoverAtStart({ repoRoot: repo.root, board, packets: loadVerifiedPackets(repo.root, board).packets, ...(journal === undefined ? {} : { journal }) })
}

/** Every worker worktree and branch of the mission: none means nothing leaked. */
function leftovers(repo: Repo, missionId: string): string[] {
  return [...listWorkerWorktreeIds(repo.root).map(id => `wt:${id}`), ...listWorkerBranchIds(repo.root, missionId).map(id => `branch:${id}`)]
}

describe('#40 attempt-scoped worker ids: no collision between attempts', () => {
  it('attempt 2 of a task opens its own worktree and branch beside attempt 1\'s leftovers', async () => {
    const repo = await stagedRepo()
    // Attempt 1 hands its worktree on (kept): exactly what a re-run used to collide with.
    const first = await runWorkerAttempt({ repoRoot: repo.root, missionId: MISSION, taskId: 'T1', attempt: 1, run: async () => 'gated', keep: () => true })
    expect(first.result.ok).toBe(true)
    expect(first.kept).toBe(true)
    const second = await runWorkerAttempt({ repoRoot: repo.root, missionId: MISSION, taskId: 'T1', attempt: 2, run: async worktree => worktree.workerId })
    expect(second.result).toMatchObject({ ok: true, value: 'T1.a2' })
    expect(second.worktree?.branchName).toBe(workerBranchName(MISSION, 'T1.a2'))
    // Attempt 1's worktree is untouched; attempt 2's is gone with its attempt.
    expect(existsSync(workerWorktreePath(repo.root, 'T1.a1'))).toBe(true)
    expect(leftovers(repo, MISSION)).toEqual(['wt:T1.a1', 'branch:T1.a1'])
  })

  it('an attempt number the journal already opened is refused before anything runs', async () => {
    const repo = await stagedRepo()
    const log = openEventLog(tempDir(), { runId: 'run-1' })
    const journal = openJournal(log)
    let runs = 0
    const work = async (): Promise<number> => ++runs
    await runWorkerAttempt({ repoRoot: repo.root, missionId: MISSION, taskId: 'T1', attempt: 1, journal, run: work })
    await expectFailure(runWorkerAttempt({ repoRoot: repo.root, missionId: MISSION, taskId: 'T1', attempt: 1, journal, run: work }), 'WORKER_ATTEMPT_REUSED', ErrorClass.SYSTEMIC)
    expect(runs).toBe(1)
    log.close()
  })
})

describe('#40 the attempt\'s finally removes its worktree, whatever ended it', () => {
  it('an abort mid-attempt ends it ABORTED, saves its partial diff and leaves no worktree or branch', async () => {
    const repo = await stagedRepo()
    const log = openEventLog(tempDir(), { runId: 'run-1' })
    const journal = openJournal(log)
    const controller = new AbortController()
    let started!: () => void
    const inside = new Promise<void>(resolve => (started = resolve))
    const attempt = runWorkerAttempt({
      repoRoot: repo.root,
      missionId: MISSION,
      taskId: 'T1',
      attempt: 3,
      journal,
      editTargets: ['src/a.js'],
      signal: controller.signal,
      run: (worktree, ctx) => {
        writeText(join(worktree.worktreePath, 'src/a.js'), 'export const a = "half done"\n')
        started()
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }))
      },
    })
    await Promise.race([inside, attempt])
    controller.abort()
    const ended = await attempt
    expect(ended.result).toMatchObject({ ok: false, code: 'ABORTED' })
    expect(ended.kept).toBe(false)
    expect(leftovers(repo, MISSION)).toEqual([])
    expect(readFileSync(ended.cleanup?.partialDiff?.diffPath as string, 'utf8')).toContain('half done')
    const keys = workerAttemptKeys('T1', 3)
    expect([journal.entry(keys.open)?.state, journal.entry(keys.remove)?.state]).toEqual(['DONE', 'DONE'])
    log.close()
  })

  it('a run that throws leaves no worktree or branch either', async () => {
    const repo = await stagedRepo()
    const ended = await runWorkerAttempt({
      repoRoot: repo.root,
      missionId: MISSION,
      taskId: 'T1',
      attempt: 1,
      run: async () => {
        throw Object.assign(new Error('worker fell over'), { code: 'WORKER_ERROR' })
      },
    })
    expect(ended.result).toMatchObject({ ok: false, code: 'WORKER_ERROR' })
    expect(ended.worktree?.workerId).toBe('T1.a1')
    expect(leftovers(repo, MISSION)).toEqual([])
  })
})

describe('#40 abort mid-attempt, restart: recovery leaves no worktree or branch', () => {
  it('a supervisor killed while its attempt runs: recovery removes the attempt\'s worker, and the next attempt runs clean', async () => {
    const { repo, missionId } = await failedMission()
    const dir = tempDir()
    const deadLog = openEventLog(dir, { runId: 'dead-run' })
    const controller = new AbortController()
    let inside!: (worktree: WorkerAttemptWorktree) => void
    const opened = new Promise<WorkerAttemptWorktree>(resolve => (inside = resolve))
    // The run never returns: the process "dies" in it, so the attempt's own finally never runs.
    const dying = runWorkerAttempt({
      repoRoot: repo.root,
      missionId,
      taskId: 'T1',
      attempt: 1,
      journal: openJournal(deadLog),
      signal: controller.signal,
      run: worktree => {
        writeText(join(worktree.worktreePath, 'src/a.js'), 'export const a = "lost"\n')
        inside(worktree)
        return new Promise<never>(() => {})
      },
    })
    const worktree = await Promise.race([opened, dying.then(ended => Promise.reject(new Error(`the attempt ended first: ${JSON.stringify(ended.result)}`)))])
    expect(existsSync(worktree.worktreePath)).toBe(true)
    deadLog.close()

    // Restart: a new log over the same directory, then start-up recovery.
    const log = openEventLog(dir, { runId: 'start-up' })
    const journal = openJournal(log)
    const report = await recover(repo, journal)
    expect(report.removedWorktrees).toEqual(['.swarm/wt/T1.a1'])
    expect(report.removedBranches).toEqual([workerBranchName(missionId, 'T1.a1')])
    // Its work is saved under its own task's name.
    expect(report.partialDiffs.map(path => path.split('/').pop()?.split('.')[0])).toEqual(['T1'])
    expect(leftovers(repo, missionId)).toEqual([])

    const next = await runWorkerAttempt({ repoRoot: repo.root, missionId, taskId: 'T1', attempt: 2, journal, run: async current => current.workerId })
    expect(next.result).toMatchObject({ ok: true, value: 'T1.a2' })
    expect(leftovers(repo, missionId)).toEqual([])
    log.close()
    // The abandoned attempt is let go (its log is closed: its removal cannot be journaled).
    controller.abort()
    await dying
  })

  it('killed mid-removal: the removal intent is settled DONE once its worker is gone', async () => {
    const { repo, missionId } = await failedMission()
    const dir = tempDir()
    const dead = openEventLog(dir, { runId: 'dead-run' })
    const keys = workerAttemptKeys('T1', 1)
    dead.append({ kind: 'ACTIVITY_INTENT', key: keys.open, data: { activity: 'worktree', attempt: 1 } })
    dead.append({ kind: 'ACTIVITY_DONE', key: keys.open, data: { activity: 'worktree' } })
    dead.append({ kind: 'ACTIVITY_INTENT', key: keys.remove, data: { activity: 'worktree-remove', attempt: 1 } })
    dead.close()
    await createWorkerWorktree(repo.root, missionId, 'T1.a1')

    const log = openEventLog(dir, { runId: 'start-up' })
    const journal = openJournal(log)
    const report = await recover(repo, journal)
    expect(report.settled).toEqual([{ key: keys.remove, state: 'DONE' }])
    expect(report.unresolved).toEqual([])
    expect(leftovers(repo, missionId)).toEqual([])
    log.close()
  })

  it('an opening intent stays open while the attempt\'s own branch could not be removed', async () => {
    const { repo, missionId } = await failedMission()
    // The user checked the attempt's branch out: `branch -D` refuses it, so it is kept.
    const branch = workerBranchName(missionId, 'T1.a2')
    repo.git('branch', branch, 'HEAD')
    repo.git('checkout', '-q', branch)
    const dir = tempDir()
    const dead = openEventLog(dir, { runId: 'dead-run' })
    const keys = workerAttemptKeys('T1', 2)
    dead.append({ kind: 'ACTIVITY_INTENT', key: keys.open, data: { activity: 'worktree', attempt: 2 } })
    dead.close()
    const log = openEventLog(dir, { runId: 'start-up' })
    const report = await recover(repo, openJournal(log))
    expect(report.settled).toEqual([])
    expect(report.unresolved).toEqual([keys.open])
    log.close()
  })
})

describe('#40 an attempt-scoped worker\'s merge is still its task\'s', () => {
  it('a merge by T1.a1 the board never recorded is adopted at start-up, not refused', async () => {
    const { repo, missionId, task } = await failedMission()
    const attemptTask = { ...task, worker_id: 'T1.a1', worktree: '.swarm/wt/T1.a1' }
    const worker = await createWorkerWorktree(repo.root, missionId, attemptTask.worker_id)
    writeText(join(worker.worktreePath, 'src/a.js'), "export const a = 'done'\n")
    expect((await commitWorkerEditTargets(repo.root, missionId, attemptTask)).committed).toBe(true)
    const merged = await mergeWorkerIntoStaging(repo.root, missionId, attemptTask)
    if (!merged.ok || !merged.merged) throw new Error(`fixture merge failed: ${JSON.stringify(merged)}`)

    const report = await recover(repo)
    expect(report.adopted).toEqual([{ taskId: 'T1', commit: merged.mergedCommit }])
    expect(readBoard(repo.root).tasks.T1?.status).toBe('DONE')
    expect(leftovers(repo, missionId)).toEqual([])
  })
})
