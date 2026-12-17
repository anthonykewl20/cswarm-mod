// v0.2 E3.5 (#21) · git as a runtime activity (design §3.3). `git()` runs one git command without
// blocking the event loop: in its own process group, with a hard timeout after which the whole group
// is killed (SIGTERM, then SIGKILL past a grace), and inside runActivity, so a failure git reports as a
// held lock (`index.lock`, `cannot lock ref`: the `git_lock` rule of shared/errors, class TRANSIENT) is
// retried with backoff. A timeout is never retried: it throws ACTIVITY_TIMEOUT. Any other exit status is
// returned as is, for the caller to judge, exactly as the synchronous runner it replaces did.
//
// Callers write a git sequence once as a `GitOp` generator (it yields each git call and receives its
// result) and drive it with `runGitOp` (async, the supervisor hot path) or `runGitOpSync` (spawnSync
// with the same timeout, for the remaining synchronous callers).

import { spawn, spawnSync } from 'node:child_process'
import { resolve as resolvePath } from 'node:path'
import { classify, ErrorClass } from '../../shared/errors'
import { CswarmError } from '../support'
import { DEFAULT_NON_RETRYABLE, runActivity, systemClock } from './activity'
import type { ActivityClock, ActivityJournal, RetryPolicy } from './activity'

export type GitRun = { status: number; stdout: string; stderr: string }

/** One git invocation: `git -C <cwd> <args...>`, with extra environment variables. */
export type GitCall = {
  cwd: string
  args: readonly string[]
  env?: Record<string, string>
  /**
   * Run before each lock retry to undo what the refused attempt left behind (a refused `git merge`
   * leaves MERGE_HEAD). Its own lock refusal defers the retry; any other failure is ignored.
   */
  undoBeforeRetry?: readonly string[]
}

/** A git sequence: yields each call, receives its result, returns T. */
export type GitOp<T> = Generator<GitCall, T, GitRun>

/** The hard timeout of one git command: past it the process group is killed. */
export const GIT_TIMEOUT_MS = 10 * 60_000
/** SIGTERM first (git removes its own lock files on it), SIGKILL after this. */
export const GIT_KILL_GRACE_MS = 1_000
/** Once git has exited, how long its pipes may stay open (a grandchild holding them) before we stop reading. */
const PIPE_DRAIN_MS = 2_000
export const GIT_MAX_BUFFER_BYTES = 512 * 1024 * 1024

/** A held lock is retried for a few seconds (caps 200, 400, 800, 1600, 3000... ms, full jitter). */
export const GIT_LOCK_RETRY: RetryPolicy = { initialMs: 200, factor: 2, maxMs: 3_000, maxAttempts: 8, nonRetryable: DEFAULT_NON_RETRYABLE }

/** The longest delay a Node timer takes: runActivity's own deadline is unused (ours rules, and is not retried). */
const MAX_TIMER_MS = 2_147_483_647

export type GitOptions = {
  timeoutMs?: number
  /** The git executable (a test injects a fake one). */
  binary?: string
  retry?: RetryPolicy
  clock?: ActivityClock
  random?: () => number
  journal?: ActivityJournal
  /** Cancels the command: its process group is killed. */
  signal?: AbortSignal
  /** The most bytes (stdout plus stderr) one command may write; past it git is killed and GIT_FAILED thrown. Default GIT_MAX_BUFFER_BYTES. */
  maxBytes?: number
}

/** Inherited variables that would point git at another repository or index. */
const GIT_LOCATION_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CEILING_DIRECTORIES',
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
]

export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of GIT_LOCATION_VARS) delete env[key]
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
    LC_ALL: 'C',
    ...extra,
  }
}

/**
 * `git merge` refreshes the index before it touches anything; when another process holds index.lock
 * that refresh fails with only this line (no lock path), so the `git_lock` rule cannot see it.
 */
const INDEX_REFRESH_REFUSED = /^error: Unable to write index\.$/m

/** A failed run whose stderr names a held lock (the `git_lock` rule, or merge's refused refresh): worth retrying. */
export function isGitLockFailure(run: GitRun): boolean {
  return run.status !== 0 && (classify(run.stderr).rule === 'git_lock' || INDEX_REFRESH_REFUSED.test(run.stderr))
}

function describe(call: GitCall): string {
  return `git ${call.args.join(' ')} in ${call.cwd}`
}

function timeoutError(call: GitCall, timeoutMs: number): CswarmError {
  return new CswarmError('ACTIVITY_TIMEOUT', `${describe(call)} passed its ${timeoutMs}ms timeout; its process group was killed`)
}

/** A held lock, thrown inside the activity so runActivity retries it (TRANSIENT). */
class GitLockError extends CswarmError {
  // Classed by what isGitLockFailure saw, not by re-reading the text (merge's refusal names no lock).
  override readonly class: ErrorClass = ErrorClass.TRANSIENT
  readonly run: GitRun
  constructor(call: GitCall, run: GitRun) {
    super('GIT_FAILED', `${describe(call)} found a lock held: ${run.stderr}`)
    this.run = run
  }
}

// POSIX only: a negative pid signals the process group (on Windows only git itself is killed).
function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    // The group is already gone.
  }
}

type Spawned = { ok: true; run: GitRun } | { ok: false; error: unknown }

/** One git process in its own group. Never rejects: a spawn error, a timeout or an abort is `ok: false`. */
function spawnGit(call: GitCall, binary: string, timeoutMs: number, maxBytes: number, clock: ActivityClock, signal: AbortSignal): Promise<Spawned> {
  return new Promise<Spawned>(resolve => {
    const stop = new AbortController()
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, ['-C', call.cwd, ...call.args], { env: gitEnv(call.env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      return resolve({ ok: false, error: new CswarmError('GIT_FAILED', `cannot run git: ${error instanceof Error ? error.message : String(error)}`) })
    }
    const pid = child.pid
    const out: Buffer[] = []
    const err: Buffer[] = []
    let bytes = 0
    let settled = false
    let killing: unknown
    const finish = (result: Spawned): void => {
      if (settled) return
      settled = true
      stop.abort()
      signal.removeEventListener('abort', onAbort)
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve(result)
    }
    // Kills the whole group: SIGTERM now, SIGKILL past the grace. Settles once git has exited.
    const kill = (reason: unknown): void => {
      if (killing !== undefined || settled) return
      killing = reason
      if (pid === undefined) return finish({ ok: false, error: reason })
      killGroup(pid, 'SIGTERM')
      clock.sleep(GIT_KILL_GRACE_MS, stop.signal).then(() => killGroup(pid, 'SIGKILL'), () => {})
    }
    const onAbort = (): void => kill(signal.reason ?? new CswarmError('ABORTED', `${describe(call)} was cancelled`))
    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      bytes += chunk.length
      if (bytes > maxBytes) return kill(new CswarmError('GIT_FAILED', `${describe(call)} wrote more than ${maxBytes} bytes`))
      into.push(chunk)
    }
    child.stdout?.on('data', collect(out))
    child.stderr?.on('data', collect(err))
    child.once('error', error => finish({ ok: false, error: new CswarmError('GIT_FAILED', `cannot run git: ${error.message}`) }))
    child.once('exit', code => {
      if (killing !== undefined) {
        // git is gone; reap whatever it left in its group, and do not wait on pipes a straggler may hold.
        if (pid !== undefined) killGroup(pid, 'SIGKILL')
        return finish({ ok: false, error: killing })
      }
      const done = (): void => finish({ ok: true, run: { status: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8').trim() } })
      if (child.stdout?.readableEnded !== false && child.stderr?.readableEnded !== false) return done()
      child.once('close', done)
      clock.sleep(PIPE_DRAIN_MS, stop.signal).then(done, () => {})
    })
    clock.sleep(Math.max(0, timeoutMs), stop.signal).then(() => kill(timeoutError(call, timeoutMs)), () => {})
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Runs one git command asynchronously: killed with its process group past `timeoutMs` (throws
 * ACTIVITY_TIMEOUT, not retried), retried with backoff while git reports a held lock. Returns the run
 * (any exit status); once the lock retries are spent, the last failed run. Throws when git cannot start.
 */
export function git(call: GitCall, options: GitOptions = {}): Promise<GitRun> {
  return call.args[0] === 'worktree' ? oneWorktreeOpAtATime(call.cwd, () => gitActivity(call, options)) : gitActivity(call, options)
}

// `git worktree add/remove/prune` read every sibling's entry under .git/worktrees, so two at once in
// one repo race ("failed to read .git/worktrees/<id>/commondir"). Async callers run them one at a time.
const worktreeQueues = new Map<string, Promise<unknown>>()

function oneWorktreeOpAtATime<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  const key = resolvePath(cwd)
  const previous = worktreeQueues.get(key) ?? Promise.resolve()
  // The next command runs whether the previous one resolved or failed (a timeout, a spawn error).
  const next = previous.then(run, run)
  worktreeQueues.set(key, next)
  const forget = (): void => {
    if (worktreeQueues.get(key) === next) worktreeQueues.delete(key)
  }
  next.then(forget, forget)
  return next
}

async function gitActivity(call: GitCall, options: GitOptions): Promise<GitRun> {
  const clock = options.clock ?? systemClock
  const binary = options.binary ?? 'git'
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? GIT_MAX_BUFFER_BYTES
  const result = await runActivity<Spawned>(
    {
      key: `git ${call.args.find(arg => !arg.startsWith('-') && !arg.includes('=')) ?? ''}`.trim(),
      timeoutMs: MAX_TIMER_MS,
      retry: options.retry ?? GIT_LOCK_RETRY,
      run: async ctx => {
        if (ctx.attempt > 1 && call.undoBeforeRetry !== undefined) {
          const undo: GitCall = { cwd: call.cwd, args: call.undoBeforeRetry, ...(call.env === undefined ? {} : { env: call.env }) }
          const undone = await spawnGit(undo, binary, timeoutMs, maxBytes, clock, ctx.signal)
          if (!undone.ok) return undone
          if (isGitLockFailure(undone.run)) throw new GitLockError(undo, undone.run)
        }
        const spawned = await spawnGit(call, binary, timeoutMs, maxBytes, clock, ctx.signal)
        if (spawned.ok && isGitLockFailure(spawned.run)) throw new GitLockError(call, spawned.run)
        return spawned
      },
    },
    {
      clock,
      ...(options.random === undefined ? {} : { random: options.random }),
      ...(options.journal === undefined ? {} : { journal: options.journal }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  )
  if (!result.ok) {
    if (result.error instanceof GitLockError) return result.error.run
    throw result.error
  }
  if (!result.value.ok) throw result.value.error
  return result.value.run
}

/**
 * The synchronous runner, for callers off the hot path: the same environment and a hard timeout
 * (spawnSync sends git itself SIGTERM, so git removes its own index.lock; its group is not
 * signalled). No lock retry: a retry would block the event loop.
 */
export function gitSync(call: GitCall, options: Pick<GitOptions, 'timeoutMs' | 'binary'> = {}): GitRun {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS
  const run = spawnSync(options.binary ?? 'git', ['-C', call.cwd, ...call.args], { maxBuffer: GIT_MAX_BUFFER_BYTES, env: gitEnv(call.env), timeout: timeoutMs, killSignal: 'SIGTERM' })
  if (run.error !== undefined) {
    if ((run.error as { code?: string }).code === 'ETIMEDOUT') throw timeoutError(call, timeoutMs)
    throw new CswarmError('GIT_FAILED', `cannot run git: ${run.error.message}`)
  }
  return { status: run.status ?? 1, stdout: run.stdout.toString('utf8'), stderr: run.stderr.toString('utf8').trim() }
}

/** One git call as a GitOp step. */
export function* gitStep(cwd: string, args: readonly string[], env?: Record<string, string>): GitOp<GitRun> {
  return yield env === undefined ? { cwd, args } : { cwd, args, env }
}

/** Drives a GitOp with the async runner. A throw from git is thrown into the op (its finally blocks run). */
export async function runGitOp<T>(op: GitOp<T>, options: GitOptions = {}): Promise<T> {
  let step = op.next()
  while (step.done !== true) {
    let run: GitRun
    try {
      run = await git(step.value, options)
    } catch (error) {
      step = op.throw(error)
      continue
    }
    step = op.next(run)
  }
  return step.value
}

/** Drives a GitOp with the synchronous runner. */
export function runGitOpSync<T>(op: GitOp<T>, options: Pick<GitOptions, 'timeoutMs' | 'binary'> = {}): T {
  let step = op.next()
  while (step.done !== true) {
    let run: GitRun
    try {
      run = gitSync(step.value, options)
    } catch (error) {
      step = op.throw(error)
      continue
    }
    step = op.next(run)
  }
  return step.value
}
