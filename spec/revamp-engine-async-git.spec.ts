// #162 (design §3.3, follow-up of #150): the swarm engine's own git writes run as async git
// activities: the verify-ledger sync on _staging, the staging reset after proof commands, a fenced
// run's checkout and a retried run's worktree reset. A held index.lock is retried; a hung git is killed
// once the (fake) clock passes its timeout and the run stops BLOCKED ACTIVITY_TIMEOUT instead of
// hanging. The remaining sync read helper, support git(), gets a hard timeout too.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { ActivityClock, ActivityEvent } from '../supervisor/runtime/activity'
import { GIT_TIMEOUT_MS } from '../supervisor/runtime/git'
import type { GitOptions } from '../supervisor/runtime/git'
import { SwarmEngine, failureCodeOf, restoreWorktree } from '../supervisor/swarm-engine'
import { serializeVerifyLedger } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { git } from '../supervisor/support'
import { stagingWorktreePath } from '../supervisor/worktree-manager'
import { cleanupTemp, expectEvent, tempDir, tempRepo } from './helpers'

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

function journaled(binary: string): { options: GitOptions; events: ActivityEvent[] } {
  const events: ActivityEvent[] = []
  return { events, options: { binary, clock: new FakeClock(), random: () => 0, journal: { record: event => events.push(event) } } }
}

function expectLockRetried(events: readonly ActivityEvent[], key: string): void {
  expectEvent(events, 'ACTIVITY_ATTEMPT_FAILED', { key, attempt: 1, failure: expect.objectContaining({ class: ErrorClass.TRANSIENT, code: 'GIT_FAILED' }) })
  expectEvent(events, 'ACTIVITY_DONE', { key, attempts: 2, ok: true })
}

const LEDGER = 'verify/ledger.tsv'

const ROW: VerifyRow = {
  property_id: 'gone',
  kind: 'static',
  tier: 'unverified',
  status: 'never_run',
  covered_files: ['.github/workflows/gone.yml'],
  files_sha256: '-',
  model_export: 'static:workflow-audit',
  red_proven: false,
  mutants: '-',
  updated_commit: '-',
}
const MERGED = serializeVerifyLedger([ROW])
const RECONCILED = serializeVerifyLedger([{ ...ROW, covered_files: ['.github/workflows/other.yml'] }])

type Engine = {
  settleStagingVerifyLedger: (wave: number, mergedText: string, reconciledText: string, ok: boolean, repin: readonly string[]) => Promise<void>
  cleanStaging: () => Promise<void>
  fencedRun: (packet: unknown, worktree: string, cmd: string, log: string) => Promise<{ modified: string[] }>
  throwIfAborted: () => void
}

/** A repo whose `_staging` worktree holds the merged ledger, and an engine on it that runs git with `gitOptions`. */
function stagingRepo(gitOptions: GitOptions) {
  const repo = tempRepo()
  repo.write('.gitignore', '.swarm/\n')
  repo.write(LEDGER, MERGED)
  repo.commit('ledger')
  const staging = stagingWorktreePath(repo.root)
  repo.git('worktree', 'add', '-q', '-b', 'swarm/m1', staging, 'HEAD')
  const engine = new SwarmEngine({ repoRoot: repo.root, transport: {} as never, gitOptions }) as unknown as Engine
  const head = (): string => execFileSync('git', ['-C', staging, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  return { repo, staging, engine, head }
}

/** Starts `run`, waits for the hung git to start, and shows that only the clock reaching the timeout ends it, as an ACTIVITY_TIMEOUT stop. */
async function expectTimesOut(run: () => unknown, binary: { started: string }, clock: FakeClock): Promise<{ kind?: string; reason?: string; taskId?: string } | undefined> {
  let settled = false
  const running = Promise.resolve().then(run)
  running.then(
    () => void (settled = true),
    () => void (settled = true),
  )
  await vi.waitFor(() => expect(existsSync(binary.started)).toBe(true), { timeout: 20_000, interval: 20 })
  clock.advance(GIT_TIMEOUT_MS - 1)
  await new Promise(resolve => setImmediate(resolve))
  expect(settled).toBe(false)
  clock.advance(1)
  // The run stops BLOCKED under the activity's code (the engine's Stop: kind and reason).
  const stop = await running.then(
    () => undefined,
    (error: unknown) => error as { kind?: string; reason?: string; taskId?: string },
  )
  expect(stop?.kind).toBe('BLOCKED')
  expect(failureCodeOf(stop?.reason ?? '')).toBe('ACTIVITY_TIMEOUT')
  return stop
}

describe('the verify-ledger sync on _staging is an async git activity (#162)', () => {
  it('retries a held index.lock on its commit, and the synced ledger is committed', async () => {
    const { options, events } = journaled(lockOnceGit(`*" commit "*`))
    const { staging, engine, head } = stagingRepo(options)
    const before = head()
    await engine.settleStagingVerifyLedger(1, MERGED, RECONCILED, false, [])
    expect(head()).not.toBe(before)
    expect(execFileSync('git', ['-C', staging, 'show', `HEAD:${LEDGER}`], { encoding: 'utf8' })).toBe(RECONCILED)
    expectLockRetried(events, 'git commit')
  }, 60_000)

  it('a hung git is killed once the clock passes its timeout: the run stops BLOCKED ACTIVITY_TIMEOUT and _staging keeps the merged ledger', async () => {
    const hung = hungGit()
    const clock = new FakeClock()
    const { staging, engine } = stagingRepo({ binary: hung.binary, clock })
    await expectTimesOut(() => engine.settleStagingVerifyLedger(1, MERGED, RECONCILED, false, []), hung, clock)
    expect(readFileSync(join(staging, LEDGER), 'utf8')).toBe(MERGED)
  }, 60_000)
})

describe('the staging reset after proof commands is an async git activity (#162)', () => {
  it('retries a held index.lock on its reset; tracked edits and untracked files are dropped', async () => {
    const { options, events } = journaled(lockOnceGit(`*" reset "*`))
    const { staging, engine } = stagingRepo(options)
    writeFileSync(join(staging, 'README.md'), 'dirty\n')
    writeFileSync(join(staging, 'left-behind.txt'), 'x\n')
    await engine.cleanStaging()
    expect(readFileSync(join(staging, 'README.md'), 'utf8')).toBe('# fixture\n')
    expect(existsSync(join(staging, 'left-behind.txt'))).toBe(false)
    expectLockRetried(events, 'git reset')
  }, 60_000)

  it('a hung git is killed once the clock passes its timeout: ACTIVITY_TIMEOUT', async () => {
    const hung = hungGit()
    const clock = new FakeClock()
    const { engine } = stagingRepo({ binary: hung.binary, clock })
    await expectTimesOut(() => engine.cleanStaging(), hung, clock)
  }, 60_000)
})

describe("the engine's other worktree writes are async git activities (#162)", () => {
  it("a fenced run's checkout of a tracked file it changed retries a held index.lock", async () => {
    const { options, events } = journaled(lockOnceGit(`*" checkout "*`))
    const { staging, engine } = stagingRepo(options)
    const packet = { task_id: 'T1', edit_targets: [LEDGER] }
    // No board in this fixture: the run is simply not aborted.
    engine.throwIfAborted = () => undefined
    const run = await engine.fencedRun(packet, staging, 'echo dirty >> README.md', 'T1-fence')
    expect(run.modified).toEqual(['README.md'])
    expect(readFileSync(join(staging, 'README.md'), 'utf8')).toBe('# fixture\n')
    expectLockRetried(events, 'git checkout')
  }, 60_000)

  it("a fenced run's hung checkout stops the run BLOCKED ACTIVITY_TIMEOUT, naming the task", async () => {
    const hung = hungGit()
    const clock = new FakeClock()
    const { staging, engine } = stagingRepo({ binary: hung.binary, clock })
    engine.throwIfAborted = () => undefined
    const stop = await expectTimesOut(() => engine.fencedRun({ task_id: 'T1', edit_targets: [LEDGER] }, staging, 'echo dirty >> README.md', 'T1-fence'), hung, clock)
    expect(stop?.taskId).toBe('T1')
  }, 60_000)

  it("a retried run's worktree reset retries a held index.lock", async () => {
    const { options, events } = journaled(lockOnceGit(`*" reset "*`))
    const { staging, head } = stagingRepo({})
    writeFileSync(join(staging, 'README.md'), 'partial edit\n')
    await restoreWorktree(staging, { head: head(), files: new Map() }, options)
    expect(readFileSync(join(staging, 'README.md'), 'utf8')).toBe('# fixture\n')
    expectLockRetried(events, 'git reset')
  }, 60_000)
})

describe('the support git() read helper has a hard timeout (#162)', () => {
  it('a hung read is killed past its timeout and throws ACTIVITY_TIMEOUT instead of blocking', () => {
    const hung = hungGit()
    const { repo } = stagingRepo({})
    expect(() => git(repo.root, ['status', '--porcelain'], { binary: hung.binary, timeoutMs: 300 })).toThrow(expect.objectContaining({ code: 'ACTIVITY_TIMEOUT' }))
  }, 60_000)
})
