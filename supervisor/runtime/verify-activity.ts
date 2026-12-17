// v0.2 E3.6 (#22) · verify commands as a runtime activity (design §3.3). The deterministic runner
// already bounds one command: its own process group, a timeout, SIGTERM then SIGKILL of the whole
// group, output spilled to a capped log and the compact digests. What it cannot do is outlive its
// supervisor: a supervisor killed with SIGKILL never reaps the detached group, so a hung test runner
// keeps running (audit L5). Two pieces close that:
//
//   - the verify-group journal: while a command's group may be alive, a record of it sits in
//     `.swarm/verify-groups/<pgid>.json` (its owner's pid and start ticks, the group leader's start
//     ticks). The runner removes the record once it has reaped the group. A supervisor's start calls
//     `startVerifyGroupJournal(repoRoot)`, which kills the groups that dead owners left behind and then
//     journals this process's own runs (any run whose cwd is inside the repo);
//   - `runVerifyActivity`: the runner inside runActivity, with a deadline past the runner's own and a
//     caller cancel that kills the group. A verify is never retried here (red is the task's fault).
//
// Output, logs and digests are the runner's, untouched.

import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { isProcessAlive, ownProcessStartTicks, processStartTicks } from '../board-store'
import { DEFAULT_TIMEOUT_MS, KILL_GRACE_MS, runDeterministicCommand, setProcessGroupRecorder } from '../deterministic-runner'
import type { DeterministicRunOptions, DeterministicRunResult, ProcessGroupStart } from '../deterministic-runner'
import { DEFAULT_NON_RETRYABLE, runActivity } from './activity'
import type { Activity, ActivityResult, RetryPolicy, RunOptions } from './activity'

export const VERIFY_GROUPS_DIR = 'verify-groups'
export const VERIFY_GROUP_SCHEMA = 'cswarm-verify-group/1'
/** The activity's deadline runs this long past the runner's own timeout, so the runner's timeout (exit 124, its digest) rules. */
export const VERIFY_ACTIVITY_GRACE_MS = KILL_GRACE_MS + 5_000
/** One attempt: a red verify is the task's fault, and a timed-out one would only time out again. */
export const VERIFY_RETRY: RetryPolicy = { initialMs: 0, factor: 1, maxMs: 0, maxAttempts: 1, nonRetryable: DEFAULT_NON_RETRYABLE }

export type VerifyGroupRecord = {
  schema: typeof VERIFY_GROUP_SCHEMA
  pgid: number
  /** Linux: the group leader's start ticks, so a reused pid is told apart. */
  leader_start_ticks?: number
  owner_pid: number
  owner_start_ticks?: number
  cmd: string
  cwd: string
  log_path: string
  started_at: string
}

/** What a start's reap did, by pgid. */
export type VerifyGroupReap = {
  /** Leftover groups of a dead owner, killed (SIGKILL to the group). */
  killed: number[]
  /** Records of a live owner (another running supervisor), kept. */
  live: number[]
  /** Records dropped without a kill: the group is gone, its id was reused, or the record is unreadable. */
  cleared: string[]
}

/** `<repo>/.swarm/verify-groups`. */
export function verifyGroupDir(repoRoot: string): string {
  return join(resolve(repoRoot), '.swarm', VERIFY_GROUPS_DIR)
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

export function parseVerifyGroupRecord(text: string): VerifyGroupRecord | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const positive = (field: unknown): boolean => Number.isSafeInteger(field) && (field as number) > 1
  const ticks = (field: unknown): boolean => field === undefined || (Number.isSafeInteger(field) && (field as number) >= 0)
  if (record.schema !== VERIFY_GROUP_SCHEMA || !positive(record.pgid) || !positive(record.owner_pid)) return undefined
  if (!ticks(record.leader_start_ticks) || !ticks(record.owner_start_ticks)) return undefined
  return record as unknown as VerifyGroupRecord
}

/**
 * Kills the verify groups that dead owners left in `dir`. A record whose owner still runs is kept; one
 * whose group is gone, or whose leader pid now names another process (the group died and the id was
 * reused), is only dropped. A group id cannot be reused while any member of the group lives, so a group
 * that still exists under a dead or matching leader is the recorded one.
 */
export function reapLeftoverVerifyGroups(dir: string, kill: (pgid: number) => void = pgid => process.kill(-pgid, 'SIGKILL')): VerifyGroupReap {
  const reap: VerifyGroupReap = { killed: [], live: [], cleared: [] }
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return reap
  }
  for (const name of names.sort()) {
    const path = join(dir, name)
    if (!name.endsWith('.json')) {
      // A temp file of a write the owner never renamed: only a dead owner leaves one behind for long.
      if (name.includes('.tmp-') && !isProcessAlive(Number(name.split('.tmp-')[1]))) rmSync(path, { force: true })
      continue
    }
    let record: VerifyGroupRecord | undefined
    try {
      record = parseVerifyGroupRecord(readFileSync(path, 'utf8'))
    } catch {
      record = undefined
    }
    if (record === undefined) {
      rmSync(path, { force: true })
      reap.cleared.push(name)
      continue
    }
    if (isProcessAlive(record.owner_pid, record.owner_start_ticks)) {
      reap.live.push(record.pgid)
      continue
    }
    const leaderTicks = processStartTicks(record.pgid)
    const reused = record.leader_start_ticks !== undefined && leaderTicks !== undefined && leaderTicks !== record.leader_start_ticks
    if (!reused && groupExists(record.pgid)) {
      try {
        kill(record.pgid)
        reap.killed.push(record.pgid)
      } catch {
        // Gone between the check and the kill.
      }
    }
    if (!reap.killed.includes(record.pgid)) reap.cleared.push(name)
    rmSync(path, { force: true })
  }
  return reap
}

/** Repo roots (real paths) whose `.swarm/verify-groups` journals this process's runs. */
const journaledRoots = new Set<string>()

function journalOf(cwd: string): string | undefined {
  const real = realOrResolved(cwd)
  let best: string | undefined
  for (const root of journaledRoots) {
    if ((real === root || real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) && (best === undefined || root.length > best.length)) best = root
  }
  return best === undefined ? undefined : join(best, '.swarm', VERIFY_GROUPS_DIR)
}

function recordVerifyGroup(group: ProcessGroupStart): (() => void) | undefined {
  const dir = journalOf(group.cwd)
  if (dir === undefined) return undefined
  try {
    // `.swarm` must already exist: a deleted repo never gets one recreated by a stray run.
    mkdirSync(dir, { recursive: false, mode: 0o700 })
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') return undefined
  }
  const ownerTicks = ownProcessStartTicks()
  const leaderTicks = processStartTicks(group.pgid)
  const record: VerifyGroupRecord = {
    schema: VERIFY_GROUP_SCHEMA,
    pgid: group.pgid,
    ...(leaderTicks === undefined ? {} : { leader_start_ticks: leaderTicks }),
    owner_pid: process.pid,
    ...(ownerTicks === undefined ? {} : { owner_start_ticks: ownerTicks }),
    cmd: group.cmd.slice(0, 500),
    cwd: group.cwd,
    log_path: group.logPath,
    started_at: new Date().toISOString(),
  }
  const path = join(dir, `${group.pgid}.json`)
  const temp = `${path}.tmp-${process.pid}`
  try {
    writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    renameSync(temp, path)
  } catch {
    rmSync(temp, { force: true })
    return undefined
  }
  return () => rmSync(path, { force: true })
}

/**
 * A supervisor's start: kills the verify groups a dead supervisor left in this repo's journal, then
 * journals every later run of this process whose cwd is inside `repoRoot`. Never throws.
 */
export function startVerifyGroupJournal(repoRoot: string, kill?: (pgid: number) => void): VerifyGroupReap {
  let reap: VerifyGroupReap = { killed: [], live: [], cleared: [] }
  try {
    reap = reapLeftoverVerifyGroups(verifyGroupDir(repoRoot), kill)
  } catch {
    // An unreadable journal reaps nothing; this run still journals its own groups.
  }
  journaledRoots.add(realOrResolved(repoRoot))
  setProcessGroupRecorder(recordVerifyGroup)
  return reap
}

export type VerifyActivityOptions = DeterministicRunOptions & {
  /** The activity's key (the journal's idempotency key). Default `verify`. */
  key?: string
}

/** The runner as an Activity: its own timeout rules; the activity's deadline and cancel kill the group through ctx.signal. */
export function verifyActivity(options: VerifyActivityOptions): Activity<DeterministicRunResult> {
  const { key, ...run } = options
  return {
    key: key ?? 'verify',
    timeoutMs: (run.timeoutMs ?? DEFAULT_TIMEOUT_MS) + VERIFY_ACTIVITY_GRACE_MS,
    retry: VERIFY_RETRY,
    run: ctx => runDeterministicCommand({ ...run, signal: run.signal === undefined ? ctx.signal : AbortSignal.any([run.signal, ctx.signal]) }),
  }
}

/** Runs one verify command as an activity. A red or timed-out command is an ok result carrying its exit code; only a cancel, a deadline or bad input fails. */
export function runVerifyActivity(options: VerifyActivityOptions, runOptions: Pick<RunOptions, 'clock' | 'journal' | 'signal'> = {}): Promise<ActivityResult<DeterministicRunResult>> {
  return runActivity(verifyActivity(options), runOptions)
}
