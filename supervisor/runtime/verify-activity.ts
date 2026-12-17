// v0.2 E3.6 (#22) · verify commands as a runtime activity (design §3.3). The deterministic runner
// already bounds one command: its own process group, a timeout, SIGTERM then SIGKILL of the whole
// group, output spilled to a capped log and the compact digests. What it cannot do is outlive its
// supervisor: a supervisor killed with SIGKILL never reaps the detached group, so a hung test runner
// keeps running (audit L5). Two pieces close that:
//
//   - the verify-group journal: while a command's group may be alive, a record of it sits in
//     `.swarm/verify-groups/<pgid>.json` (its owner's pid and start ticks, the group leader's start
//     ticks, the boot, and a random marker every process of the run carries in its environment). The
//     runner removes the record once it has reaped the group. A supervisor's start calls
//     `startVerifyGroupJournal(repoRoot)`, which kills the groups that dead owners left behind and then
//     journals this process's own runs (any run whose cwd is inside the repo). A group is killed only
//     when it is positively the recorded one: never on its id alone;
//   - `runVerifyActivity`: the runner inside runActivity, with a deadline past the runner's own and a
//     caller cancel that kills the group. A verify is never retried here (red is the task's fault).
//
// Output, logs and digests are the runner's, untouched.

import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { isProcessAlive, ownProcessStartTicks, processStartTicks } from '../board-store'
import { DEFAULT_TIMEOUT_MS, KILL_GRACE_MS, VERIFY_GROUP_MARKER_ENV, runDeterministicCommand, setProcessGroupRecorder } from '../deterministic-runner'
import type { DeterministicRunOptions, DeterministicRunResult, ProcessGroupStart } from '../deterministic-runner'
import { DEFAULT_NON_RETRYABLE, runActivity } from './activity'
import type { Activity, ActivityResult, RetryPolicy, RunOptions } from './activity'

export const VERIFY_GROUPS_DIR = 'verify-groups'
export const VERIFY_GROUP_SCHEMA = 'cswarm-verify-group/2'
const MARKER = /^[0-9a-f]{32}$/
/** The activity's deadline runs this long past the runner's own timeout, so the runner's timeout (exit 124, its digest) rules. */
export const VERIFY_ACTIVITY_GRACE_MS = KILL_GRACE_MS + 5_000
/** One attempt: a red verify is the task's fault, and a timed-out one would only time out again. */
export const VERIFY_RETRY: RetryPolicy = { initialMs: 0, factor: 1, maxMs: 0, maxAttempts: 1, nonRetryable: DEFAULT_NON_RETRYABLE }

export type VerifyGroupRecord = {
  schema: typeof VERIFY_GROUP_SCHEMA
  pgid: number
  /** The `CSWARM_VERIFY_GROUP` value every process of the run inherits. */
  marker: string
  /** Linux: the group leader's start ticks, so a reused pid is told apart. Without them nothing is ever killed. */
  leader_start_ticks?: number
  /** Linux: the boot the record was made in; a record of another boot names no live process. */
  boot_id?: string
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
  /** Records dropped without a kill: the group is gone or not positively the recorded one, or the record is unreadable. */
  cleared: string[]
  /** Entries that could not be read or removed (left in place; the rest of the reap goes on). */
  failed: string[]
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

function bootId(): string | undefined {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

/** Live (non-zombie) members of process group `pgid`, from /proc (none where /proc is absent). */
function groupMembers(pgid: number): number[] {
  let names: string[]
  try {
    names = readdirSync('/proc')
  } catch {
    return []
  }
  const members: number[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      // Fields 3.. follow comm's last ')': state, ppid, pgrp.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (fields[0] !== 'Z' && Number(fields[2]) === pgid) members.push(Number(name))
    } catch {
      // Gone, or not ours to read.
    }
  }
  return members
}

function carriesMarker(pid: number, marker: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`${VERIFY_GROUP_MARKER_ENV}=${marker}`)
  } catch {
    return false
  }
}

/**
 * The recorded group is positively alive: its leader is the very process recorded (pid and start
 * ticks), or a live member of the group carries the run's marker. With no recorded ticks (no /proc)
 * the group can never be told apart from a stranger reusing its id, so it is never judged ours.
 */
function isRecordedGroup(record: VerifyGroupRecord): boolean {
  if (record.leader_start_ticks === undefined) return false
  const boot = bootId()
  if (record.boot_id !== undefined && boot !== undefined && record.boot_id !== boot) return false
  if (processStartTicks(record.pgid) === record.leader_start_ticks) return true
  return groupMembers(record.pgid).some(pid => carriesMarker(pid, record.marker))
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
  if (typeof record.marker !== 'string' || !MARKER.test(record.marker)) return undefined
  if (record.boot_id !== undefined && typeof record.boot_id !== 'string') return undefined
  if (!ticks(record.leader_start_ticks) || !ticks(record.owner_start_ticks)) return undefined
  return record as unknown as VerifyGroupRecord
}

/**
 * Kills the verify groups that dead owners left in `dir`. A record whose owner still runs is kept. A
 * record of a dead owner is always dropped, and its group is killed only when it is positively the
 * recorded one (isRecordedGroup); a group id reused by an unrelated process group is never signalled.
 * One bad entry never stops the reap of the others.
 */
export function reapLeftoverVerifyGroups(dir: string, kill: (pgid: number) => void = pgid => process.kill(-pgid, 'SIGKILL')): VerifyGroupReap {
  const reap: VerifyGroupReap = { killed: [], live: [], cleared: [], failed: [] }
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return reap
  }
  for (const name of names.sort()) {
    try {
      reapEntry(dir, name, kill, reap)
    } catch {
      reap.failed.push(name)
    }
  }
  return reap
}

function reapEntry(dir: string, name: string, kill: (pgid: number) => void, reap: VerifyGroupReap): void {
  const path = join(dir, name)
  if (!name.endsWith('.json')) {
    // A temp file of a write the owner never renamed: only a dead owner leaves one behind for long.
    if (name.includes('.tmp-') && !isProcessAlive(Number(name.split('.tmp-')[1]))) rmSync(path, { force: true })
    return
  }
  const record = parseVerifyGroupRecord(readFileSync(path, 'utf8'))
  if (record === undefined) {
    rmSync(path, { force: true })
    reap.cleared.push(name)
    return
  }
  if (isProcessAlive(record.owner_pid, record.owner_start_ticks)) {
    reap.live.push(record.pgid)
    return
  }
  let killed = false
  if (isRecordedGroup(record)) {
    try {
      kill(record.pgid)
      killed = true
    } catch {
      // Gone between the check and the kill.
    }
  }
  rmSync(path, { force: true })
  if (killed) reap.killed.push(record.pgid)
  else reap.cleared.push(name)
}

/**
 * Repo roots (real paths) whose `.swarm/verify-groups` journals this process's runs. Like the runner's
 * recorder it only grows for the life of the process: a supervisor runs one repo, and a root whose
 * `.swarm` is gone is skipped at record time (no directory is ever recreated there).
 */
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
  const boot = bootId()
  const record: VerifyGroupRecord = {
    schema: VERIFY_GROUP_SCHEMA,
    pgid: group.pgid,
    marker: group.marker,
    ...(leaderTicks === undefined ? {} : { leader_start_ticks: leaderTicks }),
    ...(boot === undefined ? {} : { boot_id: boot }),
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
  let reap: VerifyGroupReap = { killed: [], live: [], cleared: [], failed: [] }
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
