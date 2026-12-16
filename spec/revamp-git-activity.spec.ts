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
import { createWorkerWorktree, initStagingWorktree, mergeWorkerIntoStaging, stagingWorktreePath } from '../supervisor/worktree-manager'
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

/** A fake git that forks a grandchild into its own process group and then hangs. */
function hungGit(): { binary: string; pidFile: string } {
  const dir = tempDir()
  const binary = join(dir, 'git')
  const pidFile = join(dir, 'grandchild.pid')
  writeFileSync(binary, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait\n`)
  chmodSync(binary, 0o755)
  return { binary, pidFile }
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
    try {
      await expectFailure(git({ cwd: tempDir(), args: ['status'] }, { binary, timeoutMs: 1_000 }), 'ACTIVITY_TIMEOUT', 'TRANSIENT')
    } finally {
      clearInterval(ticker)
    }
    expect(ticks).toBeGreaterThan(0)
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim())
    strays.push(grandchild)
    expect(grandchild).toBeGreaterThan(0)
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 10_000, interval: 50 })
  }, 60_000)

  it('kills a hung git on the synchronous path past its timeout', async () => {
    const { binary, pidFile } = hungGit()
    await expectFailure(() => gitSync({ cwd: tempDir(), args: ['status'] }, { binary, timeoutMs: 1_000 }), 'ACTIVITY_TIMEOUT', 'TRANSIENT')
    if (existsSync(pidFile)) strays.push(Number(readFileSync(pidFile, 'utf8').trim()))
  }, 60_000)
})
