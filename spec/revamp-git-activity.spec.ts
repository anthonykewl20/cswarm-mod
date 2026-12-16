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
import { abortAndCleanupWorker, capturePartialDiff, createRedCheckWorktreeAsync, createWorkerWorktree, initStagingWorktree, mergeWorkerIntoStaging, redCheckWorktreePath, restoreCleanWorktree, stagingWorktreePath, worktreeChangedPaths } from '../supervisor/worktree-manager'
import { readBoard } from '../supervisor/board-store'
import { probeVerifyCommands } from '../supervisor/verify-probe'
import type { SwarmEvent } from '../shared/schemas'
import { ScriptedTransport, anchorOf, cand, engineFor, missionOf, planVia, repoWith } from './engine-fixtures'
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

/**
 * A git on PATH that logs each `worktree` command's start and end, and holds the commands matching
 * `hold` (a shell case pattern over " $* ") until the gate file exists (10 s at most).
 */
function loggingGitOnPath(hold: string): { log: string; gate: string; lines: () => string[]; restore: () => void } {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const dir = tempDir()
  const log = join(dir, 'log')
  const gate = join(dir, 'open')
  writeFileSync(log, '')
  writeFileSync(
    join(dir, 'git'),
    [
      '#!/bin/sh',
      `case " $* " in *" worktree "*) echo "start $*" >> "${log}";; esac`,
      `case " $* " in ${hold}) i=0; while [ ! -e "${gate}" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done;; esac`,
      `"${realGit}" "$@"`,
      'status=$?',
      `case " $* " in *" worktree "*) echo "end $*" >> "${log}";; esac`,
      'exit $status',
      '',
    ].join('\n'),
  )
  chmodSync(join(dir, 'git'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path ?? ''}`
  return { log, gate, lines: () => readFileSync(log, 'utf8').split('\n').filter(line => line !== ''), restore: () => void (process.env.PATH = path) }
}

/** Polls until a line matches (bounded); false when none did in time. */
async function lineAppears(lines: () => string[], match: (line: string) => boolean, timeoutMs: number): Promise<boolean> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) {
    if (lines().some(match)) return true
  }
  return lines().some(match)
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
    await initStagingWorktree(repo.root, MISSION_ID, base)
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
    // The fake git writes the pid after it forks; under load that can land after the timeout fired.
    await vi.waitFor(
      () => {
        if (!existsSync(pidFile)) throw new Error(`the hung git never wrote its grandchild pid to ${pidFile}`)
      },
      { timeout: 10_000, interval: 50 },
    )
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
    await initStagingWorktree(repo.root, MISSION_ID, base)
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
    await initStagingWorktree(repo.root, MISSION_ID, base)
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

  it('a red-check worktree waits behind a sibling worker worktree command in the same repo', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const base = repo.commit('src')
    await initStagingWorktree(repo.root, MISSION_ID, base)
    const wrapped = loggingGitOnPath(`*" worktree add --quiet -b "*`)
    const isHeld = (line: string): boolean => line.includes(' worktree add --quiet -b ')
    const isRedCheck = (line: string): boolean => line.includes('_redcheck') || line.includes(' worktree prune')
    let heldStart: number
    try {
      const worker = createWorkerWorktree(repo.root, MISSION_ID, 'w1-t1')
      expect(await lineAppears(wrapped.lines, line => line.startsWith('start') && isHeld(line), 20_000)).toBe(true)
      heldStart = wrapped.lines().findIndex(line => line.startsWith('start') && isHeld(line))
      const redCheck = createRedCheckWorktreeAsync(repo.root, 'w1-t2', base)
      // An unqueued red-check would run its worktree commands now, while the worker's add is held.
      await lineAppears(() => wrapped.lines().slice(heldStart + 1), isRedCheck, 3_000)
      writeFileSync(wrapped.gate, '')
      await worker
      await redCheck
    } finally {
      wrapped.restore()
    }
    const lines = wrapped.lines()
    const heldEnd = lines.findIndex(line => line.startsWith('end') && isHeld(line))
    expect(lines.slice(heldStart + 1, heldEnd)).toEqual([])
    expect(lines.slice(heldEnd).some(isRedCheck)).toBe(true)
    expect(existsSync(redCheckWorktreePath(repo.root, 'w1-t2'))).toBe(true)
  }, 60_000)

  it('the worktree queue runs the next command after one that failed', async () => {
    const { binary } = hungGit()
    const cwd = tempDir()
    const failed = git({ cwd, args: ['worktree', 'list'] }, { binary, timeoutMs: 500 })
    const next = git({ cwd, args: ['worktree', 'list'] })
    await expectFailure(failed, 'ACTIVITY_TIMEOUT', 'TRANSIENT')
    // Not a repo: git itself runs and answers (status 128), rather than inheriting the timeout.
    expect(await next).toMatchObject({ status: 128 })
  }, 60_000)

  it('a sibling stopped while git creates the worktree never sends its agent request', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const mission = missionOf(anchorOf(['OC-1', 'OC-2'], []))
    const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.ts'], satisfies_outcomes: ['OC-2'] })]
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands) })
    const events: SwarmEvent[] = []
    const engine = engineFor(repo, transport, events, { cacheWarmupTimeoutMs: 0 })
    type Slot = { controller: AbortController }
    const internals = engine as unknown as { runWorkerWithRetry: (...args: unknown[]) => Promise<unknown> }
    const runWorkerWithRetry = internals.runWorkerWithRetry.bind(engine)
    let t2Slot: Slot | undefined
    internals.runWorkerWithRetry = (...args: unknown[]) => {
      if (args[1] === 'T2') t2Slot = args[4] as Slot
      return runWorkerWithRetry(...args)
    }
    const wrapped = loggingGitOnPath(`*" -b "*"/w1-T2 "*`)
    try {
      const running = engine.runMission(mission)
      expect(await lineAppears(wrapped.lines, line => line.startsWith('start') && line.includes('/w1-T2 '), 30_000)).toBe(true)
      t2Slot?.controller.abort(new Error('a sibling stopped'))
      writeFileSync(wrapped.gate, '')
      await running
    } finally {
      wrapped.restore()
    }
    expect(t2Slot).toBeDefined()
    expect(transport.ids()).not.toContain('w1-T2')
    expect(readBoard(repo.root).tasks.T2?.status).toBe('ABORTED')
  }, 60_000)

  it('verify-probe awaits afterRun: the next probe starts only once the restore finished', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const dir = tempDir()
    const log = join(dir, 'log')
    writeFileSync(log, '')
    repo.write('bin/mark.sh', `echo "run $1" >> "${log}"\n`)
    repo.commit('base')
    const lines = (): string[] => readFileSync(log, 'utf8').split('\n').filter(line => line !== '')
    const afterRun = async (): Promise<void> => {
      // Holds the restore until another probe starts, 3 s at most: awaited, none can start meanwhile.
      const before = lines().length
      await lineAppears(lines, () => lines().length > before, 3_000)
      writeFileSync(log, 'restored\n', { flag: 'a' })
    }
    const tasks = [
      { task_id: 'T1', verify_cmd: 'sh bin/mark.sh one', contract: 'c', edit_targets: ['src/a.ts'] },
      { task_id: 'T2', verify_cmd: 'sh bin/mark.sh two', contract: 'c', edit_targets: ['src/a.ts'] },
    ]
    await probeVerifyCommands(tasks, { cwd: repo.root, cache: new Map(), logDir: tempDir(), afterRun })
    expect(lines()).toEqual(['run one', 'restored', 'run two', 'restored'])
  }, 60_000)
})
