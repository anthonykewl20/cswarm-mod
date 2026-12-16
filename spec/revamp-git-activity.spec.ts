// #21 (design §3.3, audit F9): git runs as an activity. A held index.lock is retried with backoff, a
// hung git is killed with its whole process group past its timeout, and the hot path never blocks
// the event loop on git.
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import type { ActivityEvent } from '../supervisor/runtime/activity'
import { git, gitSync } from '../supervisor/runtime/git'
import { abortAndCleanupWorker, capturePartialDiff, createWorkerWorktree, initStagingWorktree, mergeWorkerIntoStaging, restoreCleanWorktree, stagingWorktreePath, worktreeChangedPaths } from '../supervisor/worktree-manager'
import { cleanupTemp, expectEvent, expectFailure, tempDir, tempRepo } from './helpers'

const MISSION_ID = 'git-activity'
const IDENTITY = { GIT_AUTHOR_NAME: 'worker', GIT_AUTHOR_EMAIL: 'worker@example.invalid', GIT_COMMITTER_NAME: 'worker', GIT_COMMITTER_EMAIL: 'worker@example.invalid' }

const strays: number[] = []
const holders: ChildProcess[] = []

afterEach(() => {
  for (const holder of holders.splice(0)) holder.kill('SIGKILL')
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone (the expected case).
    }
  }
})
afterAll(cleanupTemp)

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim()
}

function packet(id: string, edits: string[]): TaskPacket {
  const workerId = `w1-${id}`
  return {
    task_id: id,
    title: `Task ${id}`,
    worker_id: workerId,
    tier: 'sonnet',
    worktree: `.swarm/wt/${workerId}`,
    read_only_refs: [],
    edit_targets: edits,
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: [],
    contract: `Implement ${id}`,
    verify_cmd: 'npm test',
    receipt_hash: 'f'.repeat(64),
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A fake git that forks a grandchild (it stays in git's process group) and then hangs. */
function hungGit(): { binary: string; pidFile: string } {
  const dir = tempDir()
  const binary = join(dir, 'git')
  const pidFile = join(dir, 'grandchild.pid')
  writeFileSync(binary, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait\n`)
  chmodSync(binary, 0o755)
  return { binary, pidFile }
}

/** How many event-loop turns ran while `fn` settled: a synchronous git call lets none run. */
async function loopTurnsDuring<T>(fn: () => T | Promise<T>): Promise<{ value: T; turns: number }> {
  let turns = 0
  let spinning = true
  const spin = (): void => {
    if (!spinning) return
    turns += 1
    setImmediate(spin)
  }
  setImmediate(spin)
  try {
    const value = await fn()
    return { value, turns }
  } finally {
    spinning = false
  }
}

/** A git on PATH that waits (at most ~5 s) for a gate file before it runs the real git. */
function gatedGitOnPath(): { gate: string; restore: () => void } {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const dir = tempDir()
  const gate = join(dir, 'open')
  writeFileSync(join(dir, 'git'), `#!/bin/sh\ni=0\nwhile [ ! -e "${gate}" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done\nexec "${realGit}" "$@"\n`)
  chmodSync(join(dir, 'git'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path ?? ''}`
  return { gate, restore: () => void (process.env.PATH = path) }
}

/** A git that writes a half-merged file into the staging worktree on `merge --no-ff` and then hangs. */
function hungMergeGit(): string {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const binary = join(tempDir(), 'git')
  // Every call is `git -C <cwd> ...`, so $2 is the worktree.
  writeFileSync(binary, `#!/bin/sh\ncase " $* " in *" --no-ff "*) printf 'half\\n' > "$2/src/a.ts"; exec sleep 30;; esac\nexec "${realGit}" "$@"\n`)
  chmodSync(binary, 0o755)
  return binary
}

describe('git activities (#21)', () => {
  it('retries a merge while another process holds the staging index.lock, and the merge lands once it is released', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const base = repo.commit('src')
    initStagingWorktree(repo.root, MISSION_ID, base)
    const task = packet('t1', ['src/a.ts'])
    const worker = await createWorkerWorktree(repo.root, MISSION_ID, task.worker_id)
    writeFileSync(join(worker.worktreePath, 'src/a.ts'), 'export const a = 2\n')
    gitIn(worker.worktreePath, 'commit', '-qam', 'w1: a')

    const staging = stagingWorktreePath(repo.root)
    const lock = gitIn(staging, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock')
    // Another process takes the lock and, once told, holds it ~300 ms more before releasing it.
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('fs'); const lock = process.argv[1];
         fs.writeFileSync(lock, '', { flag: 'wx' }); process.stdout.write('locked\\n');
         const release = () => setTimeout(() => { fs.unlinkSync(lock); process.exit(0) }, 300);
         process.stdin.once('data', release); setTimeout(release, 60000);`,
        lock,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    )
    holders.push(holder)
    await new Promise<void>(resolve => holder.stdout?.once('data', () => resolve()))
    expect(existsSync(lock)).toBe(true)

    const events: ActivityEvent[] = []
    const journal = {
      record(event: ActivityEvent): void {
        events.push(event)
        // The first refusal starts the ~300 ms countdown: the lock is provably held during an attempt.
        if (event.type === 'ACTIVITY_ATTEMPT_FAILED' && events.filter(e => e.type === 'ACTIVITY_ATTEMPT_FAILED').length === 1) holder.stdin?.write('release\n')
      },
    }
    const merged = await mergeWorkerIntoStaging(repo.root, MISSION_ID, task, { git: { journal, random: () => 1 } })

    expect(merged).toMatchObject({ ok: true, merged: true })
    expectEvent(events, 'ACTIVITY_ATTEMPT_FAILED', { failure: expect.objectContaining({ class: 'TRANSIENT', code: 'GIT_FAILED' }) })
    expect(gitIn(staging, 'show', 'HEAD:src/a.ts')).toBe('export const a = 2')
    expect(existsSync(lock)).toBe(false)
  }, 60_000)

  it('kills a hung git and its whole process group past the timeout, without blocking the event loop', async () => {
    const { binary, pidFile } = hungGit()
    let ticks = 0
    const ticker = setInterval(() => {
      ticks += 1
    }, 10)
    const events: ActivityEvent[] = []
    try {
      await expectFailure(git({ cwd: tempDir(), args: ['status'] }, { binary, timeoutMs: 1_000, journal: { record: event => events.push(event) } }), 'ACTIVITY_TIMEOUT', 'TRANSIENT')
    } finally {
      clearInterval(ticker)
    }
    expect(ticks).toBeGreaterThan(0)
    // A timeout is never retried: one attempt, which ends the activity.
    expect(events.map(event => event.type)).toEqual(['ACTIVITY_ATTEMPT', 'ACTIVITY_DONE'])
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim())
    strays.push(grandchild)
    expect(grandchild).toBeGreaterThan(0)
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 10_000, interval: 50 })
  }, 60_000)

  it('times out a hung git on the synchronous path (spawnSync signals git itself, not its group)', async () => {
    const { binary, pidFile } = hungGit()
    await expectFailure(() => gitSync({ cwd: tempDir(), args: ['status'] }, { binary, timeoutMs: 1_000 }), 'ACTIVITY_TIMEOUT', 'TRANSIENT')
    if (existsSync(pidFile)) strays.push(Number(readFileSync(pidFile, 'utf8').trim()))
  }, 60_000)

  it('worker cleanup, partial diffs, verify restore and changed paths run git without blocking the event loop', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const base = repo.commit('src')
    initStagingWorktree(repo.root, MISSION_ID, base)
    const worker = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-t1')
    writeFileSync(join(worker.worktreePath, 'src/a.ts'), 'export const a = 2\n')
    writeFileSync(join(worker.worktreePath, 'src/new.ts'), 'export const n = 1\n')

    // git waits for the gate, which only opens once the call has returned: a file written in between is seen.
    const gated = gatedGitOnPath()
    let changed: string[]
    try {
      const listing = worktreeChangedPaths(worker.worktreePath)
      writeFileSync(join(worker.worktreePath, 'src/late.ts'), 'export const l = 1\n')
      writeFileSync(gated.gate, '')
      changed = await listing
    } finally {
      gated.restore()
    }
    expect(changed).toEqual(['src/a.ts', 'src/late.ts', 'src/new.ts'])

    const diff = await loopTurnsDuring(() => capturePartialDiff(repo.root, 't1', worker.worktreePath, worker.baseCommit))
    expect(diff.value).toMatchObject({ hasChanges: true })
    expect(diff.turns).toBeGreaterThan(0)

    // The call returns before git touches the tree: the dirt is still there until it is awaited.
    const restoring = restoreCleanWorktree(worker.worktreePath)
    expect(existsSync(join(worker.worktreePath, 'src/new.ts'))).toBe(true)
    const restored = await loopTurnsDuring(() => restoring)
    expect([...restored.value].sort()).toEqual(['src/a.ts', 'src/late.ts', 'src/new.ts'])
    expect(existsSync(join(worker.worktreePath, 'src/new.ts'))).toBe(false)
    expect(restored.turns).toBeGreaterThan(0)

    writeFileSync(join(worker.worktreePath, 'src/a.ts'), 'export const a = 3\n')
    const aborting = abortAndCleanupWorker(repo.root, MISSION_ID, 't1', 'w1-t1', worker.baseCommit)
    expect(existsSync(worker.worktreePath)).toBe(true)
    const cleanup = await loopTurnsDuring(() => aborting)
    expect(cleanup.value).toMatchObject({ removedWorktree: true, deletedBranch: true, partialDiff: { hasChanges: true } })
    expect(existsSync(worker.worktreePath)).toBe(false)
    expect(cleanup.turns).toBeGreaterThan(0)
  }, 60_000)

  it('a merge killed past its timeout returns MERGE_FAILED with the timeout code, restores _staging and keeps the partial diff', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const base = repo.commit('src')
    initStagingWorktree(repo.root, MISSION_ID, base)
    const task = packet('t1', ['src/a.ts'])
    const worker = await createWorkerWorktree(repo.root, MISSION_ID, task.worker_id)
    writeFileSync(join(worker.worktreePath, 'src/a.ts'), 'export const a = 2\n')
    gitIn(worker.worktreePath, 'commit', '-qam', 'w1: a')
    const staging = stagingWorktreePath(repo.root)
    const stagingHead = gitIn(staging, 'rev-parse', 'HEAD')

    const events: ActivityEvent[] = []
    const merged = await mergeWorkerIntoStaging(repo.root, MISSION_ID, task, { git: { binary: hungMergeGit(), timeoutMs: 5_000, journal: { record: event => events.push(event) } } })

    expect(merged).toMatchObject({ ok: false, code: 'MERGE_FAILED', causeCode: 'ACTIVITY_TIMEOUT', stagingHead, partialDiff: { hasChanges: true } })
    expect(gitIn(staging, 'rev-parse', 'HEAD')).toBe(stagingHead)
    expect(readFileSync(join(staging, 'src/a.ts'), 'utf8')).toBe('export const a = 1\n')
    expect(gitIn(staging, 'status', '--porcelain')).toBe('')
    // The killed merge was one attempt: a timeout is not retried.
    expect(events.filter(event => event.type === 'ACTIVITY_ATTEMPT' && event.key === 'git merge')).toHaveLength(1)
  }, 60_000)

  it('runs one async git worktree command at a time per repo, so sibling worktree setups do not race', async () => {
    const dir = tempDir()
    const log = join(dir, 'log')
    const binary = join(dir, 'git')
    // Each call logs its start and its end around a pause: two calls at once interleave the log.
    writeFileSync(binary, `#!/bin/sh\necho start >> "${log}"\nsleep 0.3\necho end >> "${log}"\n`)
    chmodSync(binary, 0o755)
    const cwd = tempDir()
    await Promise.all([1, 2, 3].map(() => git({ cwd, args: ['worktree', 'list'] }, { binary })))
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['start', 'end', 'start', 'end', 'start', 'end'])
  }, 60_000)
})
