// #135 (design §3.3, follow-up of #21): staging init and teardown, the zero-ahead branch cleanup,
// commitsAhead, the tree hash and the red-check sweep run git as async activities. A held lock is
// retried; a hung git is killed once the (fake) clock passes its timeout.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { ActivityClock, ActivityEvent } from '../supervisor/runtime/activity'
import { GIT_TIMEOUT_MS } from '../supervisor/runtime/git'
import type { GitOptions } from '../supervisor/runtime/git'
import {
  commitsAhead,
  createRedCheckWorktreeAsync,
  deleteZeroAheadStagingBranch,
  initStagingWorktree,
  redCheckWorktreePath,
  stagingBranchName,
  stagingWorktreePath,
  sweepRedCheckWorktrees,
  teardownStagingWorktree,
  worktreeTreeHash,
} from '../supervisor/worktree-manager'
import { cleanupTemp, expectEvent, expectFailure, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

const MISSION_ID = 'staging-activity'

afterAll(cleanupTemp)

type Timer = { at: number; resolve: () => void }

/** A manual clock: a sleep resolves only once `advance` moves time past it (a 0 ms sleep at once). */
class FakeClock implements ActivityClock {
  private t = 0
  private timers: Timer[] = []

  now(): number {
    return this.t
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      if (ms <= 0) return resolve()
      const timer: Timer = { at: this.t + ms, resolve }
      this.timers.push(timer)
      signal?.addEventListener(
        'abort',
        () => {
          this.timers = this.timers.filter(t => t !== timer)
          reject(signal.reason)
        },
        { once: true },
      )
    })
  }

  advance(ms: number): void {
    this.t += ms
    const due = this.timers.filter(timer => timer.at <= this.t)
    this.timers = this.timers.filter(timer => timer.at > this.t)
    for (const timer of due) timer.resolve()
  }
}

const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()

/** A git that refuses the first command matching `pattern` (a shell case pattern over " $* ") as a held index.lock, then runs the real git. */
function lockOnceGit(pattern: string): string {
  const dir = tempDir()
  const binary = join(dir, 'git')
  const mark = join(dir, 'refused')
  writeFileSync(
    binary,
    [
      '#!/bin/sh',
      `case " $* " in ${pattern}) if [ ! -e "${mark}" ]; then : > "${mark}"; echo "fatal: Unable to create '$2/.git/index.lock': File exists." >&2; exit 128; fi;; esac`,
      `exec "${REAL_GIT}" "$@"`,
      '',
    ].join('\n'),
  )
  chmodSync(binary, 0o755)
  return binary
}

/** A git that marks that it started and then hangs. */
function hungGit(): { binary: string; started: string } {
  const dir = tempDir()
  const binary = join(dir, 'git')
  const started = join(dir, 'started')
  writeFileSync(binary, `#!/bin/sh\n: > "${started}"\nexec sleep 30\n`)
  chmodSync(binary, 0o755)
  return { binary, started }
}

function srcRepo(): { repo: TempRepo; base: string } {
  const repo = tempRepo()
  repo.write('src/a.ts', 'export const a = 1\n')
  return { repo, base: repo.commit('src') }
}

function journaled(binary: string): { options: GitOptions; events: ActivityEvent[] } {
  const events: ActivityEvent[] = []
  return { events, options: { binary, clock: new FakeClock(), random: () => 0, journal: { record: event => events.push(event) } } }
}

function expectLockRetried(events: readonly ActivityEvent[], key: string): void {
  expectEvent(events, 'ACTIVITY_ATTEMPT_FAILED', { key, attempt: 1, failure: expect.objectContaining({ class: ErrorClass.TRANSIENT, code: 'GIT_FAILED' }) })
  expectEvent(events, 'ACTIVITY_DONE', { key, attempts: 2, ok: true })
}

describe('staging and red-check git activities (#135)', () => {
  it('initStagingWorktree retries a held lock on its worktree add', async () => {
    const { repo, base } = srcRepo()
    const { options, events } = journaled(lockOnceGit(`*" worktree add "*`))
    const staging = await initStagingWorktree(repo.root, MISSION_ID, base, { git: options })
    expect(staging).toMatchObject({ head: base, reused: false })
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(true)
    expectLockRetried(events, 'git worktree')
  }, 60_000)

  it('teardownStagingWorktree retries a held lock on its branch delete', async () => {
    const { repo, base } = srcRepo()
    await initStagingWorktree(repo.root, MISSION_ID, base)
    const { options, events } = journaled(lockOnceGit(`*" branch -D "*`))
    expect(await teardownStagingWorktree(repo.root, MISSION_ID, { deleteStagingBranch: true, git: options })).toEqual({ removedWorktree: true, deletedBranch: true })
    expect(repo.git('branch', '--list', stagingBranchName(MISSION_ID))).toBe('')
    expectLockRetried(events, 'git branch')
  }, 60_000)

  it('deleteZeroAheadStagingBranch retries a held lock on its branch delete', async () => {
    const { repo, base } = srcRepo()
    await initStagingWorktree(repo.root, MISSION_ID, base)
    const { options, events } = journaled(lockOnceGit(`*" branch -D "*`))
    expect(await deleteZeroAheadStagingBranch(repo.root, MISSION_ID, base, options)).toEqual({ deleted: true, ahead: 0 })
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(false)
    expectLockRetried(events, 'git branch')
  }, 60_000)

  it('commitsAhead and worktreeTreeHash run each git call as an activity', async () => {
    const { repo, base } = srcRepo()
    repo.write('src/b.ts', 'export const b = 1\n')
    const tip = repo.commit('b')
    const ahead = journaled(lockOnceGit(`*" rev-list "*`))
    expect(await commitsAhead(repo.root, base, tip, ahead.options)).toBe(1)
    expectLockRetried(ahead.events, 'git rev-list')

    writeFileSync(join(repo.root, 'src/c.ts'), 'export const c = 1\n')
    const expected = await worktreeTreeHash(repo.root, repo.root)
    const hash = journaled(lockOnceGit(`*" write-tree "*`))
    expect(await worktreeTreeHash(repo.root, repo.root, [], hash.options)).toBe(expected)
    expectLockRetried(hash.events, 'git write-tree')
  }, 60_000)

  it('sweepRedCheckWorktrees removes each leftover checkout through the activity', async () => {
    const { repo, base } = srcRepo()
    await createRedCheckWorktreeAsync(repo.root, 'w1-t1', base)
    const { options, events } = journaled(lockOnceGit(`*" worktree remove "*`))
    expect(await sweepRedCheckWorktrees(repo.root, options)).toEqual(['w1-t1'])
    expect(existsSync(redCheckWorktreePath(repo.root, 'w1-t1'))).toBe(false)
    expectLockRetried(events, 'git worktree')
  }, 60_000)

  const hung: Array<[string, (repo: TempRepo, base: string, git: GitOptions) => Promise<unknown>]> = [
    ['initStagingWorktree', (repo, base, git) => initStagingWorktree(repo.root, MISSION_ID, base, { git })],
    ['teardownStagingWorktree', (repo, _base, git) => teardownStagingWorktree(repo.root, MISSION_ID, { git })],
    ['deleteZeroAheadStagingBranch', (repo, base, git) => deleteZeroAheadStagingBranch(repo.root, MISSION_ID, base, git)],
    ['commitsAhead', (repo, base, git) => commitsAhead(repo.root, base, 'HEAD', git)],
    ['worktreeTreeHash', (repo, _base, git) => worktreeTreeHash(repo.root, repo.root, [], git)],
  ]
  it.each(hung)('%s: a hung git is killed once the clock passes its timeout', async (_name, call) => {
    const { repo, base } = srcRepo()
    await initStagingWorktree(repo.root, MISSION_ID, base)
    const { binary, started } = hungGit()
    const clock = new FakeClock()
    let settled = false
    const running = call(repo, base, { binary, clock })
    running.then(
      () => void (settled = true),
      () => void (settled = true),
    )
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000, interval: 20 })
    // git has started and hangs: nothing settles until the clock reaches the timeout.
    clock.advance(GIT_TIMEOUT_MS - 1)
    await new Promise(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    clock.advance(1)
    await expectFailure(running, 'ACTIVITY_TIMEOUT', ErrorClass.TRANSIENT)
  }, 60_000)
})
