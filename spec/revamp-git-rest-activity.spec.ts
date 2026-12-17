// #150 (design §3.3, follow-up of #21 and #135): the worker tools' git calls (list_files and grep_repo's
// ls-files, diff_worktree's status and diff, run_verify's HEAD blobs for the in-loop lint) and verify
// run's HEAD lookup run as async git activities. A held lock is retried; a hung git is killed once the
// (fake) clock passes its timeout, or as soon as the agent run is aborted.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { ActivityClock, ActivityEvent } from '../supervisor/runtime/activity'
import { GIT_TIMEOUT_MS, gitStep, runGitOp } from '../supervisor/runtime/git'
import type { GitOptions } from '../supervisor/runtime/git'
import { buildSessionTools } from '../supervisor/transport'
import { readVerifyLedger, serializeVerifyLedger, verifyRun } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { cleanupTemp, expectEvent, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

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

const TARGET = 'src/a.ts'

function srcRepo(): TempRepo {
  const repo = tempRepo()
  repo.write(TARGET, 'export const a = 1\n')
  repo.commit('src')
  return repo
}

type ToolAnswer = { text: string; isError: boolean }

/** A sonnet_coder session on `repo` whose tools run git with `gitOptions`; `call` runs one tool through its real handler. */
function toolsOn(repo: TempRepo, gitOptions: GitOptions) {
  const session = {
    request: { role: 'sonnet_coder', agentRunId: 'w1-T1', repoRoot: repo.root, cwd: repo.root, task: { task_id: 'T1', edit_targets: [TARGET], verify_cmd: 'true', tier: 'sonnet', contract: 'x' } },
    breaker: { currentTurn: 2, checkTool: () => ({ allow: true }), boundToolOutput: (text: string) => ({ text }), meterUnplannedRead: () => ({ allow: true }), isFastFailed: false },
    abortController: new AbortController(),
    verifyRuns: [] as unknown[],
    editVerify: { noteVerify() {}, noteEdit() {} },
    reads: { record() {} },
    admitted: new Map(),
    planned: false,
    startedMs: 0,
    nowMs: () => 0,
    gitOptions,
  }
  const tools = buildSessionTools(session as never)
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolAnswer> => {
    const tool = tools.find(item => item.name === name) as { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }
    const out = await tool.handler(args, {})
    return { text: out.content.map(piece => piece.text).join(''), isError: out.isError === true }
  }
  return { call, abort: () => session.abortController.abort(), verifyRuns: session.verifyRuns }
}

/** The error code a failed tool answer leads with (`CODE: message`). */
const codeOf = (answer: ToolAnswer): string => answer.text.split(':')[0] ?? ''

describe('worker tool git calls are async git activities (#150)', () => {
  it('list_files retries a held lock on its ls-files', async () => {
    const repo = srcRepo()
    const { options, events } = journaled(lockOnceGit(`*" ls-files "*`))
    const out = await toolsOn(repo, options).call('list_files', {})
    expect(out.isError).toBe(false)
    expect(out.text.split('\n')).toContain(TARGET)
    expectLockRetried(events, 'git ls-files')
  }, 60_000)

  it('grep_repo retries a held lock on its ls-files', async () => {
    const repo = srcRepo()
    const { options, events } = journaled(lockOnceGit(`*" ls-files "*`))
    const out = await toolsOn(repo, options).call('grep_repo', { pattern: 'const a' })
    expect(out.isError).toBe(false)
    expect(out.text).toContain(`${TARGET}:1:`)
    expectLockRetried(events, 'git ls-files')
  }, 60_000)

  it('diff_worktree retries a held lock on its status and diff', async () => {
    const repo = srcRepo()
    repo.write(TARGET, 'export const a = 2\n')
    const status = journaled(lockOnceGit(`*" status "*`))
    const listed = await toolsOn(repo, status.options).call('diff_worktree', {})
    expect(listed.isError).toBe(false)
    expect(listed.text).toContain(`M ${TARGET}`)
    expectLockRetried(status.events, 'git status')

    const diff = journaled(lockOnceGit(`*" diff "*`))
    const diffed = await toolsOn(repo, diff.options).call('diff_worktree', {})
    expect(diffed.text).toContain('+export const a = 2')
    expectLockRetried(diff.events, 'git diff')
  }, 60_000)

  it("run_verify reads each edit target's HEAD blob for the in-loop lint through the activity", async () => {
    const repo = srcRepo()
    repo.write(TARGET, 'export const a = 2\n')
    const { options, events } = journaled(lockOnceGit(`*" show HEAD:${TARGET} "*`))
    await toolsOn(repo, options).call('run_verify', {})
    expectLockRetried(events, 'git show')
  }, 60_000)

  const hung: Array<[string, string, Record<string, unknown>]> = [
    ['list_files', 'list_files', {}],
    ['grep_repo', 'grep_repo', { pattern: 'const' }],
    ['diff_worktree', 'diff_worktree', {}],
  ]

  it.each(hung)('%s: a hung git is killed once the clock passes its timeout', async (_label, name, args) => {
    const repo = srcRepo()
    const { binary, started } = hungGit()
    const clock = new FakeClock()
    let settled = false
    const running = toolsOn(repo, { binary, clock }).call(name, args)
    running.then(() => void (settled = true))
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000, interval: 20 })
    // git has started and hangs: nothing settles until the clock reaches the timeout.
    clock.advance(GIT_TIMEOUT_MS - 1)
    await new Promise(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    clock.advance(1)
    const out = await running
    expect(out.isError).toBe(true)
    expect(codeOf(out)).toBe('ACTIVITY_TIMEOUT')
  }, 60_000)

  it("aborting the agent run kills a hung git at once, before any timeout", async () => {
    const repo = srcRepo()
    const { binary, started } = hungGit()
    const tools = toolsOn(repo, { binary, clock: new FakeClock() })
    const running = tools.call('list_files', {})
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000, interval: 20 })
    tools.abort()
    // The fake clock never moves: only the abort can end the call.
    const out = await running
    expect(out.isError).toBe(true)
    expect(out.text.split('\n')).not.toContain(TARGET)
  }, 60_000)
})

describe('per-call output caps and failure fallbacks (#150 review)', () => {
  it('runGitOp kills a git whose output passes maxBytes and throws GIT_FAILED', async () => {
    const repo = srcRepo()
    expect((await runGitOp(gitStep(repo.root, ['ls-files']))).stdout).toContain(TARGET)
    await expect(runGitOp(gitStep(repo.root, ['ls-files']), { maxBytes: 4 })).rejects.toMatchObject({ code: 'GIT_FAILED' })
  }, 60_000)

  it('diff_worktree fails with GIT_FAILED when its diff passes the old 16 MB cap', async () => {
    const repo = srcRepo()
    repo.write(TARGET, `${'export const big = 1 // padding padding padding padding padding padding\n'.repeat(300_000)}`)
    const out = await toolsOn(repo, {}).call('diff_worktree', {})
    expect(out.isError).toBe(true)
    expect(codeOf(out)).toBe('GIT_FAILED')
    // The stat stays well under the cap, so the same change still answers.
    expect((await toolsOn(repo, {}).call('diff_worktree', { stat_only: true })).isError).toBe(false)
  }, 60_000)

  it("run_verify keeps a finished run when git cannot read a HEAD blob (before reads as '')", async () => {
    const repo = srcRepo()
    repo.write(TARGET, 'export const a = 2\n')
    const tools = toolsOn(repo, { binary: join(tempDir(), 'no-such-git') })
    const out = await tools.call('run_verify', {})
    expect(out.isError).toBe(false)
    expect(tools.verifyRuns).toHaveLength(1)
  }, 60_000)

  it('run_verify still stops when the run is aborted while it reads a HEAD blob', async () => {
    const repo = srcRepo()
    repo.write(TARGET, 'export const a = 2\n')
    const { binary, started } = hungGit()
    const tools = toolsOn(repo, { binary, clock: new FakeClock() })
    const running = tools.call('run_verify', {})
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000, interval: 20 })
    tools.abort()
    const out = await running
    expect(out.isError).toBe(true)
    expect(tools.verifyRuns).toHaveLength(0)
  }, 60_000)

  it('diff_worktree status stays plain under an injected color.status=always', async () => {
    const repo = srcRepo()
    repo.write(TARGET, 'export const a = 2\n')
    const saved = { count: process.env.GIT_CONFIG_COUNT, key: process.env.GIT_CONFIG_KEY_0, value: process.env.GIT_CONFIG_VALUE_0 }
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'color.status', GIT_CONFIG_VALUE_0: 'always' })
    let out: ToolAnswer
    try {
      out = await toolsOn(repo, {}).call('diff_worktree', {})
    } finally {
      for (const [name, value] of [['GIT_CONFIG_COUNT', saved.count], ['GIT_CONFIG_KEY_0', saved.key], ['GIT_CONFIG_VALUE_0', saved.value]] as const) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
    expect(out.text.split('\n')).toContain(` M ${TARGET}`)
  }, 60_000)
})

/** A ledger row whose covered file is gone: verify run marks it BROKEN and stamps updated_commit. */
const GONE_ROW: VerifyRow = {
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

function ledgerRepo(): { repo: TempRepo; head: string } {
  const repo = tempRepo()
  repo.write('verify/ledger.tsv', serializeVerifyLedger([GONE_ROW]))
  return { repo, head: repo.commit('ledger') }
}

const updatedCommit = (repo: TempRepo): string | undefined => readVerifyLedger(repo.root)?.rows.find(row => row.property_id === GONE_ROW.property_id)?.updated_commit

describe("verify run's HEAD lookup is an async git activity (#150)", () => {
  it('retries a held lock on rev-parse HEAD and stamps the commit', async () => {
    const { repo, head } = ledgerRepo()
    const { options, events } = journaled(lockOnceGit(`*" rev-parse HEAD "*`))
    await verifyRun(repo.root, [], { gitOptions: options })
    expect(updatedCommit(repo)).toBe(head)
    expectLockRetried(events, 'git rev-parse')
  }, 60_000)

  it("a hung rev-parse is killed past the timeout and the row's commit is '-'", async () => {
    const { repo } = ledgerRepo()
    const { binary, started } = hungGit()
    const clock = new FakeClock()
    const running = verifyRun(repo.root, [], { gitOptions: { binary, clock } })
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000, interval: 20 })
    clock.advance(GIT_TIMEOUT_MS)
    await running
    expect(updatedCommit(repo)).toBe('-')
  }, 60_000)
})
