// v0.2 E2.4 (#12) · start-up reconciliation of git reality with the log (design §3.2, audit F33).
// Fixtures are made by the engine's own git calls (worktree-manager), after a real mission that
// failed: a supervisor "killed" between a merge and its board write is a merge with no board write.

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { TaskPacket } from '../shared/schemas'
import { boardLogDir, readBoard, updateBoard } from '../supervisor/board-store'
import { openJournal } from '../supervisor/kernel/journal'
import { lastEventSeq, openEventLog } from '../supervisor/kernel/log'
import { recoverAtStart, recoveryChanged, releaseFinishedStaging } from '../supervisor/kernel/recover'
import type { RecoveryReport } from '../supervisor/kernel/recover'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { SUPERVISOR_GIT_EMAIL, commitWorkerEditTargets, createWorkerWorktree, initStagingWorktree, mergeWorkerIntoStaging, stagingWorktreePath, workerBranchName, workerWorktreePath } from '../supervisor/worktree-manager'
import { ScriptedTransport, anchorOf, cand, engineFor, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, expectFailure, tempDir } from './helpers'
import { MILESTONE_FILES, milestoneMission, milestoneTransport } from './support/kill-points'

afterEach(() => cleanupTemp())

// Real missions and git: latency under load is unbounded; no assertion is on time.
vi.setConfig({ testTimeout: 120_000 })

type Repo = ReturnType<typeof repoWith>

/** A mission whose only task (T1, editing src/a.js) failed: its board keeps T1 FAILED and swarm/<id>. */
async function failedMission(): Promise<{ repo: Repo; missionId: string; task: TaskPacket; transport: ScriptedTransport }> {
  const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
  const transport = new ScriptedTransport({
    orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
    worker: () => ({ outcome: 'FAILED', finalText: 'verify still red' }) as never,
  })
  const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)
  expect(run.result.status).toBe('FAILED')
  const board = readBoard(repo.root)
  const task = loadVerifiedPackets(repo.root, board).packets.find(packet => packet.task_id === 'T1') as TaskPacket
  return { repo, missionId: board.mission.mission_id, task, transport }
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

// ---------------------------------------------------------------------------------------------
// Merges forged with plain git, one proof clause broken at a time (B2). Each is refused; the
// default forge (no clause broken) is adopted, so each refusal is that clause's.

function git(repo: Repo, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', ['-C', repo.root, ...args], { encoding: 'utf8', env: { ...process.env, ...env } }).trim()
}

type Forge = {
  /** Files of the task commit (default: its one edit target). */
  files?: Record<string, string>
  author?: string
  /** The task commit's parent (default: the staging tip). */
  fork?: string
  /** Wrap the merge in an outer merge of a side commit, so it is off the first-parent line. */
  offFirstParent?: boolean
}

function forgeMerge(repo: Repo, missionId: string, task: TaskPacket, forge: Forge = {}): string {
  const ref = `refs/heads/swarm/${missionId}`
  const tip = git(repo, ['rev-parse', ref])
  const fork = forge.fork ?? tip
  const index = join(tempDir(), 'index')
  const withIndex = { GIT_INDEX_FILE: index }
  git(repo, ['read-tree', fork], withIndex)
  for (const [path, content] of Object.entries(forge.files ?? { 'src/a.js': "export const a = 'forged'\n" })) {
    const file = join(tempDir(), 'blob')
    writeText(file, content)
    const blob = git(repo, ['hash-object', '-w', file])
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], withIndex)
  }
  const tree = git(repo, ['write-tree'], withIndex)
  const who = (email: string) => ({ GIT_AUTHOR_NAME: 'x', GIT_COMMITTER_NAME: 'x', GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: SUPERVISOR_GIT_EMAIL })
  const commit = git(repo, ['commit-tree', tree, '-p', fork, '-m', `cswarm(${missionId}): ${task.task_id} forged`], who(forge.author ?? SUPERVISOR_GIT_EMAIL))
  const mergedTree = git(repo, ['merge-tree', '--write-tree', tip, commit]).split('\n')[0] as string
  let merge = git(repo, ['commit-tree', mergedTree, '-p', tip, '-p', commit, '-m', `cswarm(${missionId}): merge ${task.task_id} (${task.worker_id})`], who(SUPERVISOR_GIT_EMAIL))
  if (forge.offFirstParent === true) {
    const side = git(repo, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'side'])
    merge = git(repo, ['commit-tree', mergedTree, '-p', side, '-p', merge, '-m', 'user merge'])
  }
  git(repo, ['update-ref', ref, merge])
  return merge
}

describe('#12 each proof clause refuses a merge that breaks it', () => {
  it('control: the forged merge with every clause kept is adopted', async () => {
    const { repo, missionId, task } = await failedMission()
    const merge = forgeMerge(repo, missionId, task)
    expect((await recover(repo)).adopted).toEqual([{ taskId: 'T1', commit: merge }])
  })

  const cases: [string, (repo: Repo, missionId: string) => Forge][] = [
    ['a task commit outside its edit targets', () => ({ files: { 'src/a.js': 'export const a = 2\n', 'src/other.js': 'export const o = 1\n' } })],
    ['a task commit by another author', () => ({ author: 't@example.invalid' })],
    ['a merge off the first-parent line', () => ({ offFirstParent: true })],
    ['a task commit not forked from staging', (repo, missionId) => ({ fork: git(repo, ['commit-tree', `refs/heads/swarm/${missionId}^{tree}`, '-p', `refs/heads/swarm/${missionId}`, '-m', 'elsewhere']) })],
  ]
  it.each(cases)('refused: %s', async (_name, broken) => {
    const { repo, missionId, task } = await failedMission()
    forgeMerge(repo, missionId, task, broken(repo, missionId))
    await expectFailure(recover(repo), 'STAGING_UNRECORDED_MERGE', ErrorClass.SYSTEMIC)
    expect(readBoard(repo.root).tasks.T1?.status).toBe('FAILED')
  })
})

describe('#12 saved work: unique names, and a branch-only orphan', () => {
  it('a branch left without its worktree has its commits saved before it is deleted', async () => {
    const { repo, missionId } = await failedMission()
    const branch = workerBranchName(missionId, 'w8-branch-only')
    const tip = git(repo, ['rev-parse', `refs/heads/swarm/${missionId}`])
    const index = join(tempDir(), 'index')
    git(repo, ['read-tree', tip], { GIT_INDEX_FILE: index })
    const file = join(tempDir(), 'blob')
    const work = 'export const kept = 8\n'
    writeText(file, work)
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${git(repo, ['hash-object', '-w', file])},src/kept.js`], { GIT_INDEX_FILE: index })
    git(repo, ['update-ref', `refs/heads/${branch}`, git(repo, ['commit-tree', git(repo, ['write-tree'], { GIT_INDEX_FILE: index }), '-p', tip, '-m', 'worker commit'])])

    const report = await recover(repo)
    expect(report.removedBranches).toEqual([branch])
    expect(branchExists(repo, branch)).toBe(false)
    expect(report.partialDiffs).toHaveLength(1)
    expect(readFileSync(join(repo.root, report.partialDiffs[0] as string), 'utf8')).toContain(`+${work}`)
  })

  it('a removed worktree\'s partial diff is not the fixed <task>.partial.diff a later abort overwrites', async () => {
    const { repo, missionId } = await failedMission()
    writeText(join(await leftWorker(repo, missionId, 'w9-orphan'), 'src/a.js'), 'export const a = 9\n')
    const report = await recover(repo)
    expect(report.partialDiffs).toHaveLength(1)
    expect(report.partialDiffs[0]).not.toBe(join('.swarm', 'logs', 'w9-orphan.partial.diff'))
    expect(existsSync(join(repo.root, '.swarm', 'logs', 'w9-orphan.partial.diff'))).toBe(false)
    expect(existsSync(join(repo.root, report.partialDiffs[0] as string))).toBe(true)
  })
})

describe('#12 recovery never touches the partial diff a failed run named, and keeps gitignored edit targets', () => {
  it('a <task>.partial.diff already there survives byte for byte; the recovered diff sits beside it', async () => {
    const { repo, missionId, task } = await failedMission()
    const named = join(repo.root, '.swarm', 'logs', `${task.task_id}.partial.diff`)
    const before = `diff named in a BLOCKED event ${Date.now()}\n`
    writeText(named, before)
    const work = 'export const a = 41\n'
    writeText(join(await leftWorker(repo, missionId, task.worker_id), 'src/a.js'), work)
    const report = await recover(repo)
    expect(readFileSync(named, 'utf8')).toBe(before)
    expect(report.partialDiffs).toHaveLength(1)
    expect(readFileSync(join(repo.root, report.partialDiffs[0] as string), 'utf8')).toContain(`+${work}`)
  })

  it('an orphan\'s change to a gitignored edit target is in its recovered diff', async () => {
    const { repo, missionId, task } = await failedMission()
    const worktree = await leftWorker(repo, missionId, task.worker_id)
    writeText(join(worktree, '.gitignore'), 'out/\n')
    const generated = 'export const generated = 5\n'
    writeText(join(worktree, 'out/gen.js'), generated)
    const board = readBoard(repo.root)
    const packets = loadVerifiedPackets(repo.root, board).packets.map(packet => (packet.task_id === task.task_id ? { ...packet, edit_targets: [...packet.edit_targets, 'out/gen.js'] } : packet))
    const report = await recoverAtStart({ repoRoot: repo.root, board, packets })
    expect(report.partialDiffs).toHaveLength(1)
    expect(readFileSync(join(repo.root, report.partialDiffs[0] as string), 'utf8')).toContain(`+${generated}`)
  })
})

describe('#12 journal settling accounts for the attempt and for what is left', () => {
  it('a merge an earlier attempt recorded is not a later attempt\'s: that one is FAILED', async () => {
    const { repo, missionId, task } = await failedMission()
    const merge = await unrecordedMerge(repo, missionId, task)
    const dir = tempDir()
    const writer = openEventLog(dir, { runId: 'dead-run' })
    writer.append({ kind: 'ACTIVITY_INTENT', key: 'task:T1:attempt:1:merge', data: { activity: 'merge', attempt: 1 } })
    writer.append({ kind: 'ACTIVITY_DONE', key: 'task:T1:attempt:1:merge', data: { activity: 'merge', result: { mergedCommit: merge } } })
    writer.append({ kind: 'ACTIVITY_INTENT', key: 'task:T1:attempt:2:merge', data: { activity: 'merge', attempt: 2 } })
    writer.close()
    const log = openEventLog(dir, { runId: 'start-up' })
    const journal = openJournal(log)
    expect(journal.entry('task:T1:attempt:1:merge')?.result).toEqual({ mergedCommit: merge })
    const report = await recover(repo, { journal })
    expect(report.settled).toEqual([{ key: 'task:T1:attempt:2:merge', state: 'FAILED' }])
    log.close()
  })

  it('a worktree step stays open while its worker\'s branch could not be removed', async () => {
    const { repo, missionId, task } = await failedMission()
    // The user checked the worker's branch out: `branch -D` refuses it, so it is kept.
    const branch = workerBranchName(missionId, task.worker_id)
    git(repo, ['branch', branch, 'HEAD'])
    git(repo, ['checkout', '-q', branch])
    const dir = tempDir()
    const writer = openEventLog(dir, { runId: 'dead-run' })
    writer.append({ kind: 'ACTIVITY_INTENT', key: 'task:T1:attempt:1:worktree', data: { activity: 'worktree', attempt: 1 } })
    writer.close()
    const log = openEventLog(dir, { runId: 'start-up' })
    const report = await recover(repo, { journal: openJournal(log) })
    expect(branchExists(repo, branch)).toBe(true)
    expect(report.settled).toEqual([])
    expect(report.unresolved).toEqual(['task:T1:attempt:1:worktree'])
    log.close()
  })
})

// ---------------------------------------------------------------------------------------------
// B1: the engine reconciles git only once the board is claimed for this run and found resumable.

describe('#12 recovery runs only after the board is claimed and found resumable', () => {
  it('a refused resume (a FAILED board, kept for /swarm-rerun) leaves the orphan worktree and the dirty staging alone', async () => {
    const { repo, missionId, transport } = await failedMission()
    const orphan = await leftWorker(repo, missionId, 'w9-orphan')
    const probe = join(stagingWorktreePath(repo.root), 'src/probe.js')
    writeText(probe, 'export const p = 1\n')
    await expect(engineFor(repo, transport, []).runFromBoard()).rejects.toMatchObject({ code: 'BOARD_NOT_RESUMABLE' })
    expect(existsSync(orphan)).toBe(true)
    expect(existsSync(probe)).toBe(true)
  })

  it('a live supervisor that claims the board before this one does keeps its worktrees', async () => {
    const { repo, missionId, transport } = await failedMission()
    await updateBoard(repo.root, draft => {
      draft.status = 'APPROVED'
      draft.wave_number = 0
      const wave = draft.waves[0]
      if (wave !== undefined) wave.phase = 'QUEUED'
      delete draft.escalation
      delete draft.supervisor_pid
      delete draft.supervisor_start_ticks
    })
    const orphan = await leftWorker(repo, missionId, 'w9-orphan')
    const proc = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      const engine = engineFor(repo, transport, [])
      // Another supervisor claims the board after this one's first look and before its claim.
      const hooked = engine as unknown as { guardSetup: (body: () => Promise<void>) => Promise<void> }
      const original = hooked.guardSetup.bind(engine)
      hooked.guardSetup = async body => {
        await updateBoard(repo.root, draft => {
          draft.supervisor_pid = proc.pid as number
          delete draft.supervisor_start_ticks
        })
        return original(body)
      }
      await expect(engine.runFromBoard()).rejects.toMatchObject({ code: 'ALREADY_RUNNING' })
      expect(readBoard(repo.root).supervisor_pid).toBe(proc.pid)
      expect(existsSync(orphan)).toBe(true)
    } finally {
      proc.kill()
    }
  })

  it('a live supervisor that claims the board in the same instant as this one\'s claim keeps its worktrees', async () => {
    const { repo, missionId, transport } = await failedMission()
    await updateBoard(repo.root, draft => {
      draft.status = 'APPROVED'
      draft.wave_number = 0
      const wave = draft.waves[0]
      if (wave !== undefined) wave.phase = 'QUEUED'
      delete draft.escalation
      delete draft.supervisor_pid
      delete draft.supervisor_start_ticks
    })
    const orphan = await leftWorker(repo, missionId, 'w9-orphan')
    const proc = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      const engine = engineFor(repo, transport, [])
      // The other supervisor's claim lands just before this one's, inside setup and past the status
      // checks: only the claim itself can see it, so recovery must come after the claim.
      const hooked = engine as unknown as { guardSetup: (body: () => Promise<void>) => Promise<void>; transact: (mutate: unknown) => Promise<unknown> }
      const guard = hooked.guardSetup.bind(engine)
      const transact = hooked.transact.bind(engine)
      let inSetup = false
      let claimed = false
      hooked.guardSetup = body => {
        inSetup = true
        return guard(body)
      }
      hooked.transact = async mutate => {
        if (inSetup && !claimed) {
          claimed = true
          await updateBoard(repo.root, draft => {
            draft.supervisor_pid = proc.pid as number
            delete draft.supervisor_start_ticks
          })
        }
        return transact(mutate)
      }
      await expect(engine.runFromBoard()).rejects.toMatchObject({ code: 'ALREADY_RUNNING' })
      expect(claimed).toBe(true)
      expect(existsSync(orphan)).toBe(true)
    } finally {
      proc.kill()
    }
  })

  it('a re-run over an unrecorded proven merge adopts it and does not run its task again', async () => {
    const { repo, missionId, task, transport } = await failedMission()
    const merge = await unrecordedMerge(repo, missionId, task)
    const calls = transport.calls.length
    await expect(engineFor(repo, transport, []).rerunFailed()).resolves.toBeDefined()
    const board = readBoard(repo.root)
    expect(board.tasks.T1?.status).toBe('DONE')
    expect(board.completed_commits.filter(sha => sha === merge)).toHaveLength(1)
    expect(transport.calls.slice(calls).filter(call => call.role !== 'opus_reviewer' && call.role !== 'opus_orchestrator')).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// #228: a supervisor killed between its DONE board write and its own release left .swarm/wt/_staging.

/** A finished (DONE) milestone whose staging worktree is back, as a kill after the DONE write leaves it. */
async function finishedWithStaging(): Promise<{ repo: Repo; missionId: string; branch: string; head: string }> {
  const repo = repoWith({ ...MILESTONE_FILES })
  const run = await runMission(repo, milestoneMission(), milestoneTransport())
  expect(run.result.status).toBe('DONE')
  const board = readBoard(repo.root)
  await initStagingWorktree(repo.root, board.mission.mission_id, board.base_commit, { reuseExisting: true })
  expect(existsSync(stagingWorktreePath(repo.root))).toBe(true)
  return { repo, missionId: board.mission.mission_id, branch: board.staging_branch, head: repo.git('rev-parse', board.staging_branch).trim() }
}

const worktreePaths = (repo: Repo): string[] =>
  repo
    .git('worktree', 'list', '--porcelain')
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length))

describe('#228 start-up recovery removes the staging worktree a finished run left', () => {
  it('a resume of the DONE board removes .swarm/wt/_staging, keeps swarm/<id> at its head, and is still refused as finished', async () => {
    const { repo, branch, head } = await finishedWithStaging()
    await expect(engineFor(repo, milestoneTransport(), []).resume()).rejects.toMatchObject({ code: 'BOARD_NOT_RESUMABLE' })
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(false)
    expect(worktreePaths(repo).filter(path => path.endsWith('_staging'))).toEqual([])
    expect(repo.git('rev-parse', branch).trim()).toBe(head)
    expect(readBoard(repo.root).status).toBe('DONE')
  })

  it('a DONE board with no live owner: its own staging worktree is released, swarm/<id> kept', async () => {
    const { repo, branch, head } = await finishedWithStaging()
    expect(await releaseFinishedStaging({ repoRoot: repo.root, board: readBoard(repo.root) })).toBe(join('.swarm', 'wt', '_staging'))
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(false)
    expect(repo.git('rev-parse', branch).trim()).toBe(head)
  })

  it('a DONE board another live supervisor owns keeps its staging worktree', async () => {
    const { repo } = await finishedWithStaging()
    const proc = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      await updateBoard(repo.root, draft => {
        draft.supervisor_pid = proc.pid as number
        delete draft.supervisor_start_ticks
      })
      expect(await releaseFinishedStaging({ repoRoot: repo.root, board: readBoard(repo.root) })).toBeUndefined()
      expect(existsSync(stagingWorktreePath(repo.root))).toBe(true)
    } finally {
      proc.kill('SIGKILL')
    }
  })

  it('a FAILED board keeps its staging worktree (kept for /swarm-rerun)', async () => {
    const { repo, missionId } = await failedMission()
    await initStagingWorktree(repo.root, missionId, readBoard(repo.root).base_commit, { reuseExisting: true })
    expect(await releaseFinishedStaging({ repoRoot: repo.root, board: readBoard(repo.root) })).toBeUndefined()
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(true)
  })

  it('the board is read again: a caller that saw DONE while the board is no longer DONE releases nothing', async () => {
    const { repo, missionId } = await failedMission()
    await initStagingWorktree(repo.root, missionId, readBoard(repo.root).base_commit, { reuseExisting: true })
    const seen = { ...readBoard(repo.root), status: 'DONE' as const }
    expect(await releaseFinishedStaging({ repoRoot: repo.root, board: seen })).toBeUndefined()
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(true)
  })

  it("a _staging worktree on another mission's branch is left alone", async () => {
    const { repo } = await finishedWithStaging()
    const path = stagingWorktreePath(repo.root)
    repo.git('worktree', 'remove', '--force', path)
    repo.git('worktree', 'add', '-q', '-b', 'swarm/other-mission', path, 'main')
    expect(await releaseFinishedStaging({ repoRoot: repo.root, board: readBoard(repo.root) })).toBeUndefined()
    expect(existsSync(path)).toBe(true)
    expect(branchExists(repo, 'swarm/other-mission')).toBe(true)
  })
})
