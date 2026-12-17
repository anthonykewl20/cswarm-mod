// v0.2 E2.4 (#12) · start-up reconciliation of git reality with the log (design §3.2, audit F33).
// Fixtures are made by the engine's own git calls (worktree-manager), after a real mission that
// failed: a supervisor "killed" between a merge and its board write is a merge with no board write.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { TaskPacket } from '../shared/schemas'
import { boardLogDir, readBoard } from '../supervisor/board-store'
import { openJournal } from '../supervisor/kernel/journal'
import { lastEventSeq, openEventLog } from '../supervisor/kernel/log'
import { recoverAtStart, recoveryChanged } from '../supervisor/kernel/recover'
import type { RecoveryReport } from '../supervisor/kernel/recover'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { commitWorkerEditTargets, createWorkerWorktree, initStagingWorktree, mergeWorkerIntoStaging, stagingWorktreePath, workerBranchName, workerWorktreePath } from '../supervisor/worktree-manager'
import { ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, expectFailure, tempDir } from './helpers'

afterEach(() => cleanupTemp())

// Real missions and git: latency under load is unbounded; no assertion is on time.
vi.setConfig({ testTimeout: 120_000 })

type Repo = ReturnType<typeof repoWith>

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
  const task = loadVerifiedPackets(repo.root, board).packets.find(packet => packet.task_id === 'T1') as TaskPacket
  return { repo, missionId: board.mission.mission_id, task }
}

/** Merges T1's worker into swarm/<id> exactly as the engine does, then "dies": no board write. */
async function unrecordedMerge(repo: Repo, missionId: string, task: TaskPacket): Promise<string> {
  const board = readBoard(repo.root)
  await initStagingWorktree(repo.root, missionId, board.base_commit, { reuseExisting: true })
  const worker = await createWorkerWorktree(repo.root, missionId, task.worker_id)
  writeText(join(worker.worktreePath, 'src/a.js'), "export const a = 'done'\n")
  expect((await commitWorkerEditTargets(repo.root, missionId, task)).committed).toBe(true)
  const merged = await mergeWorkerIntoStaging(repo.root, missionId, task)
  if (!merged.ok || !merged.merged) throw new Error(`fixture merge failed: ${JSON.stringify(merged)}`)
  return merged.mergedCommit
}

function recover(repo: Repo, extra: { journal?: ReturnType<typeof openJournal> } = {}): Promise<RecoveryReport> {
  const board = readBoard(repo.root)
  return recoverAtStart({ repoRoot: repo.root, board, packets: loadVerifiedPackets(repo.root, board).packets, ...extra })
}

/** A worker worktree and branch a killed supervisor left (the engine's own createWorkerWorktree). */
async function leftWorker(repo: Repo, missionId: string, workerId: string): Promise<string> {
  await initStagingWorktree(repo.root, missionId, readBoard(repo.root).base_commit, { reuseExisting: true })
  return (await createWorkerWorktree(repo.root, missionId, workerId)).worktreePath
}

function branchExists(repo: Repo, branch: string): boolean {
  return repo.git('branch', '--list', branch).trim() !== ''
}

describe('#12 an unrecorded merge is adopted, not refused', () => {
  it('the task is DONE and its merge recorded; recovery run again changes nothing', async () => {
    const { repo, missionId, task } = await failedMission()
    const merge = await unrecordedMerge(repo, missionId, task)
    expect(readBoard(repo.root).completed_commits).not.toContain(merge)

    const first = await recover(repo)
    expect(first.adopted).toEqual([{ taskId: 'T1', commit: merge }])
    const board = readBoard(repo.root)
    expect(board.tasks.T1?.status).toBe('DONE')
    expect(board.completed_commits).toContain(merge)
    expect(board.decisions.filter(item => item.decision.includes(merge.slice(0, 12)))).toHaveLength(1)

    const seq = lastEventSeq(boardLogDir(repo.root))
    const second = await recover(repo)
    expect(recoveryChanged(second)).toBe(false)
    expect(lastEventSeq(boardLogDir(repo.root))).toBe(seq)
    expect(readBoard(repo.root).completed_commits.filter(sha => sha === merge)).toHaveLength(1)
  })

  it('a merge whose tree is not the merge of its parents is refused, and nothing is changed', async () => {
    const { repo, missionId, task } = await failedMission()
    const merge = await unrecordedMerge(repo, missionId, task)
    // An orphan worker is left too: a refusal must remove nothing.
    await leftWorker(repo, missionId, 'w9-orphan')
    // Same parents and subject, but a tree with one more file than the merge made.
    const staging = stagingWorktreePath(repo.root)
    writeText(join(staging, 'src/extra.js'), 'export const smuggled = 1\n')
    repo.git('-C', staging, 'add', 'src/extra.js')
    const tree = repo.git('-C', staging, 'write-tree')
    repo.git('-C', staging, 'reset', '-q', '--hard', 'HEAD')
    const parents = repo.git('log', '-1', '--format=%P', merge).split(' ')
    const subject = repo.git('log', '-1', '--format=%s', merge)
    const forged = repo.git('commit-tree', tree, '-p', parents[0] as string, '-p', parents[1] as string, '-m', subject)
    repo.git('update-ref', `refs/heads/swarm/${missionId}`, forged)

    const refusal = await expectFailure(recover(repo), 'STAGING_UNRECORDED_MERGE', ErrorClass.SYSTEMIC)
    expect(refusal.message).toContain(`T1 at ${forged.slice(0, 12)}`)
    expect(readBoard(repo.root).tasks.T1?.status).toBe('FAILED')
    expect(existsSync(workerWorktreePath(repo.root, 'w9-orphan'))).toBe(true)
  })
})

describe('#12 orphan worktrees and branches are removed, nothing else is', () => {
  it('removes .swarm/wt/<worker> and swarm-wt/<id>/<worker>, keeps the user branches and checkout', async () => {
    const { repo, missionId } = await failedMission()
    const orphan = await leftWorker(repo, missionId, 'w9-orphan')
    const orphanWork = 'export const a = 9\n'
    writeText(join(orphan, 'src/a.js'), orphanWork)
    repo.git('branch', workerBranchName(missionId, 'w8-branch-only'), 'HEAD')
    repo.git('branch', 'feature/mine', 'HEAD')
    repo.git('branch', workerBranchName('other-mission', 'w1'), 'HEAD')
    const userWork = 'export const a = "user work"\n'
    writeText(join(repo.root, 'src/a.js'), userWork)

    const report = await recover(repo)
    expect(report.removedWorktrees).toEqual(['.swarm/wt/w9-orphan'])
    expect([...report.removedBranches].sort()).toEqual([workerBranchName(missionId, 'w8-branch-only'), workerBranchName(missionId, 'w9-orphan')])
    expect(existsSync(orphan)).toBe(false)
    expect(branchExists(repo, workerBranchName(missionId, 'w9-orphan'))).toBe(false)
    expect(branchExists(repo, workerBranchName(missionId, 'w8-branch-only'))).toBe(false)
    // The orphan's work is saved before it is removed.
    expect(report.partialDiffs).toHaveLength(1)
    expect(readFileSync(join(repo.root, report.partialDiffs[0] as string), 'utf8')).toContain(orphanWork)
    // Outside the namespaces: untouched.
    expect(branchExists(repo, 'feature/mine')).toBe(true)
    expect(branchExists(repo, workerBranchName('other-mission', 'w1'))).toBe(true)
    expect(readFileSync(join(repo.root, 'src/a.js'), 'utf8')).toBe(userWork)

    expect(recoveryChanged(await recover(repo))).toBe(false)
  })

  it('a board owned by a live supervisor is left alone', async () => {
    const { repo, missionId } = await failedMission()
    const orphan = await leftWorker(repo, missionId, 'w9-orphan')
    const board = readBoard(repo.root)
    // This test process stands in for the live owner; recovery runs "as" another pid.
    const report = await recoverAtStart({ repoRoot: repo.root, board: { ...board, supervisor_pid: process.pid }, packets: [], pid: process.pid + 1 })
    expect(report.deferred).toBe(true)
    expect(existsSync(orphan)).toBe(true)
  })
})

describe('#12 a dirty staging worktree is put back at its HEAD, its changes saved', () => {
  it('restores tracked and untracked changes and saves them as a patch', async () => {
    const { repo, missionId } = await failedMission()
    const board = readBoard(repo.root)
    await initStagingWorktree(repo.root, missionId, board.base_commit, { reuseExisting: true })
    const staging = stagingWorktreePath(repo.root)
    const probe = 'export const a = "probe"\n'
    const left = 'export const left = 1\n'
    writeText(join(staging, 'src/a.js'), probe)
    writeText(join(staging, 'src/left.js'), left)

    const report = await recover(repo)
    expect(report.staging?.paths).toEqual(['src/a.js', 'src/left.js'])
    expect(repo.git('-C', staging, 'status', '--porcelain', '--', 'src')).toBe('')
    const patch = readFileSync(join(repo.root, report.staging?.patch as string), 'utf8')
    expect(patch).toContain(`+${left}`)
    expect(patch).toContain(`+${probe}`)
    expect(recoveryChanged(await recover(repo))).toBe(false)
  })
})

describe('#12 open journal intents are settled from git', () => {
  it('merge found: DONE; no merge: FAILED; a worktree step: FAILED; another step stays open; idempotent', async () => {
    const { repo, missionId, task } = await failedMission()
    const merge = await unrecordedMerge(repo, missionId, task)
    const dir = tempDir()
    const writer = openEventLog(dir, { runId: 'dead-run' })
    for (const [key, activity] of [
      ['task:T1:attempt:1:merge', 'merge'],
      ['task:T7:attempt:1:merge', 'merge'],
      ['task:T1:attempt:1:worktree', 'worktree'],
      ['task:T1:attempt:1:verify', 'verify'],
    ] as const) {
      writer.append({ kind: 'ACTIVITY_INTENT', key, data: { activity, attempt: 1 } })
    }
    writer.close()

    const log = openEventLog(dir, { runId: 'start-up' })
    const journal = openJournal(log)
    const report = await recover(repo, { journal })
    expect(report.settled).toEqual([
      { key: 'task:T1:attempt:1:merge', state: 'DONE' },
      { key: 'task:T7:attempt:1:merge', state: 'FAILED' },
      { key: 'task:T1:attempt:1:worktree', state: 'FAILED' },
    ])
    expect(journal.entry('task:T1:attempt:1:merge')?.result).toEqual({ mergedCommit: merge })
    expect(journal.entry('task:T7:attempt:1:merge')?.failure?.code).toBe('ACTIVITY_NOT_APPLIED')
    expect(report.unresolved).toEqual(['task:T1:attempt:1:verify'])
    log.close()

    const again = openEventLog(dir, { runId: 'start-up-2' })
    const seq = again.nextSeq
    const second = await recover(repo, { journal: openJournal(again) })
    expect(second.settled).toEqual([])
    expect(second.unresolved).toEqual(['task:T1:attempt:1:verify'])
    expect(again.nextSeq).toBe(seq)
    again.close()
  })

  it('settle refuses an intent whose effect is still running in this process', async () => {
    const log = openEventLog(tempDir(), { runId: 'r' })
    const journal = openJournal(log)
    let release: () => void = () => undefined
    const running = journal.withIntent('task:T1:attempt:1:merge', () => new Promise<void>(resolve => (release = resolve)))
    await expectFailure(() => journal.settle('task:T1:attempt:1:merge', { state: 'DONE' }), 'ACTIVITY_INTENT_UNRESOLVED', ErrorClass.SYSTEMIC)
    release()
    await running
    expect(journal.entry('task:T1:attempt:1:merge')?.state).toBe('DONE')
    log.close()
  })
})
