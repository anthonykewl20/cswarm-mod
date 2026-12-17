// #22 (design §3.3, audit L5): a verify command's detached process group must not outlive a SIGKILLed
// supervisor. While a group may be alive it is journaled under .swarm/verify-groups; the next start
// kills what a dead owner left there. The runner's output, logs and digests stay byte for byte the same.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import { ownProcessStartTicks, processStartTicks } from '../supervisor/board-store'
import { VERIFY_GROUP_MARKER_ENV, compactVerifyOutput, runDeterministicCommand } from '../supervisor/deterministic-runner'
import { VERIFY_GROUP_SCHEMA, reapLeftoverVerifyGroups, runVerifyActivity, startVerifyGroupJournal, verifyGroupDir } from '../supervisor/runtime/verify-activity'
import { ScriptedTransport, engineFor, repoWith } from './engine-fixtures'
import { cleanupTemp, tempDir } from './helpers'

const REPO = resolve(__dirname, '..')
/** Each test waits for real processes (boundedly): the machine may be loaded. */
const SLOW = 60_000
const groups: number[] = []
const children: ChildProcess[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const pgid of groups.splice(0)) {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {
      // Already gone (the expected case).
    }
  }
})
afterAll(cleanupTemp)

/** Live (non-zombie) members of process group `pgid`, from /proc. */
function membersOf(pgid: number): number[] {
  const members: number[] = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    let stat: string
    try {
      stat = readFileSync(`/proc/${name}/stat`, 'utf8')
    } catch {
      continue
    }
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (fields[0] !== 'Z' && Number(fields[2]) === pgid) members.push(Number(name))
  }
  return members
}

/** Polls `check` (bounded: no wall-clock assertion, only "eventually"). */
async function eventually(check: () => boolean, tries = 800): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (check()) return true
    await new Promise(done => setTimeout(done, 25))
  }
  return check()
}

function recordsIn(dir: string): string[] {
  try {
    return readdirSync(dir).filter(name => name.endsWith('.json'))
  } catch {
    return []
  }
}

function repoRoot(): string {
  const root = tempDir()
  mkdirSync(join(root, '.swarm'))
  return root
}

/** A stand-in supervisor: starts the journal, then runs a verify that sleeps until killed. */
async function bundleSupervisor(dir: string): Promise<string> {
  const outfile = join(dir, 'supervisor.mjs')
  await build({
    stdin: {
      contents: [
        `import { join } from 'node:path'`,
        `import { runDeterministicCommand } from './supervisor/deterministic-runner'`,
        `import { startVerifyGroupJournal } from './supervisor/runtime/verify-activity'`,
        `const root = process.argv[2]`,
        `startVerifyGroupJournal(root)`,
        `void runDeterministicCommand({ cmd: 'sleep 300; echo done', cwd: root, logPath: join(root, '.swarm', 'logs', 'verify.log') })`,
      ].join('\n'),
      resolveDir: REPO,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['@anthropic-ai/claude-agent-sdk'],
    logLevel: 'silent',
  })
  return outfile
}

const marker = (): string => randomBytes(16).toString('hex')
/** This very process under start ticks it never had: deterministically dead, never a reused pid. */
const DEAD_OWNER = (): Record<string, unknown> => ({ owner_pid: process.pid, owner_start_ticks: (ownProcessStartTicks() ?? 0) + 1 })

type Group = { pgid: number; marker?: string; leaderTicks?: number }

/**
 * A detached group running `sleep 300`, carrying CSWARM_VERIFY_GROUP=<mark> when given. With
 * `leaderGone`, its leader shell exits and leaves the sleep behind (the setsid repro).
 */
async function markedGroup(mark: string | undefined, leaderGone: boolean): Promise<Group> {
  const env = mark === undefined ? { ...process.env } : { ...process.env, [VERIFY_GROUP_MARKER_ENV]: mark }
  if (!leaderGone) {
    const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore', env })
    child.unref()
    groups.push(child.pid!)
    const leaderTicks = processStartTicks(child.pid!)
    return { pgid: child.pid!, ...(mark === undefined ? {} : { marker: mark }), ...(leaderTicks === undefined ? {} : { leaderTicks }) }
  }
  // The sleep keeps no pipe of ours open (it would hold 'close' back); the leader prints its pid and exits.
  const leader = spawn('sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $$'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'], env })
  let out = ''
  leader.stdout!.on('data', chunk => (out += String(chunk)))
  await new Promise(done => leader.once('close', done))
  const pgid = Number(out.trim())
  groups.push(pgid)
  expect(await eventually(() => membersOf(pgid).length > 0)).toBe(true)
  return { pgid, ...(mark === undefined ? {} : { marker: mark }), leaderTicks: 1 }
}

function writeRecord(dir: string, group: Group, fields: Record<string, unknown>): void {
  const record = { schema: VERIFY_GROUP_SCHEMA, pgid: group.pgid, marker: group.marker ?? marker(), leader_start_ticks: group.leaderTicks, cmd: 'sleep 300', cwd: dir, log_path: join(dir, 'v.log'), started_at: new Date(0).toISOString(), ...fields }
  writeFileSync(join(dir, `${group.pgid}.json`), JSON.stringify(record))
}

describe('verify process groups across a supervisor SIGKILL (#22)', { timeout: SLOW }, () => {
  it('the next start kills the sleeping verify a SIGKILLed supervisor left behind', async () => {
    const root = repoRoot()
    const script = await bundleSupervisor(tempDir())
    const supervisor = spawn(process.execPath, [script, root], { stdio: 'ignore' })
    children.push(supervisor)
    const journal = verifyGroupDir(root)
    expect(await eventually(() => recordsIn(journal).length === 1)).toBe(true)
    const pgid = Number(recordsIn(journal)[0]!.replace(/\.json$/, ''))
    groups.push(pgid)
    expect(await eventually(() => membersOf(pgid).length > 0)).toBe(true)

    supervisor.kill('SIGKILL')
    await new Promise(done => supervisor.once('exit', done))
    // The orphan: the supervisor is gone, its verify group is not.
    expect(membersOf(pgid).length).toBeGreaterThan(0)

    const reap = startVerifyGroupJournal(root)
    expect(reap.killed).toEqual([pgid])
    expect(await eventually(() => membersOf(pgid).length === 0)).toBe(true)
    expect(recordsIn(journal)).toEqual([])
  })

  it('keeps the groups of a live owner and kills only those of a dead one', async () => {
    const root = repoRoot()
    const dir = verifyGroupDir(root)
    mkdirSync(dir)
    const mine = await markedGroup(marker(), false)
    const orphan = await markedGroup(marker(), false)
    writeRecord(dir, mine, { owner_pid: process.pid, owner_start_ticks: ownProcessStartTicks() })
    writeRecord(dir, orphan, DEAD_OWNER())

    const reap = reapLeftoverVerifyGroups(dir)
    expect(reap.live).toEqual([mine.pgid])
    expect(reap.killed).toEqual([orphan.pgid])
    expect(await eventually(() => membersOf(orphan.pgid).length === 0)).toBe(true)
    expect(membersOf(mine.pgid).length).toBeGreaterThan(0)
    expect(recordsIn(dir)).toEqual([`${mine.pgid}.json`])
  })

  it('never signals a group it cannot positively identify; a dead leader is identified by the marker', async () => {
    const root = repoRoot()
    const dir = verifyGroupDir(root)
    mkdirSync(dir)
    // The review's repro: an unrelated setsid group whose leader is gone, under a stale record.
    const stranger = await markedGroup(undefined, true)
    writeRecord(dir, stranger, { ...DEAD_OWNER(), leader_start_ticks: 1 })
    // Our own run's group (it carries the record's marker), its leader also gone.
    const ours = await markedGroup(marker(), true)
    writeRecord(dir, ours, DEAD_OWNER())
    // A record with no leader ticks (no /proc): never killed, even with the marker present.
    const unticked = await markedGroup(marker(), false)
    writeRecord(dir, unticked, { ...DEAD_OWNER(), leader_start_ticks: undefined })

    const reap = reapLeftoverVerifyGroups(dir)
    expect(reap.killed).toEqual([ours.pgid])
    expect(reap.cleared.sort()).toEqual([`${stranger.pgid}.json`, `${unticked.pgid}.json`].sort())
    expect(await eventually(() => membersOf(ours.pgid).length === 0)).toBe(true)
    expect(membersOf(stranger.pgid).length).toBeGreaterThan(0)
    expect(membersOf(unticked.pgid).length).toBeGreaterThan(0)
    expect(recordsIn(dir)).toEqual([])
  })

  it('one bad entry does not stop the reap of the records after it', async () => {
    const root = repoRoot()
    const dir = verifyGroupDir(root)
    mkdirSync(dir)
    // Sorts first, and can be neither read nor removed as a file.
    mkdirSync(join(dir, '0.json'))
    const orphan = await markedGroup(marker(), false)
    writeRecord(dir, orphan, DEAD_OWNER())

    const reap = reapLeftoverVerifyGroups(dir)
    expect(reap.failed).toEqual(['0.json'])
    expect(reap.killed).toEqual([orphan.pgid])
    expect(await eventually(() => membersOf(orphan.pgid).length === 0)).toBe(true)
  })

  it("a supervisor's start (resume) reaps the leftovers before it reads the board, and says so", async () => {
    const repo = repoWith()
    const dir = verifyGroupDir(repo.root)
    mkdirSync(dir, { recursive: true })
    const orphan = await markedGroup(marker(), false)
    writeRecord(dir, orphan, DEAD_OWNER())
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      // No board: the resume refuses, but only after its start has run.
      await expect(engineFor(repo, new ScriptedTransport({}), []).runFromBoard()).rejects.toThrow()
      expect(stderr.mock.calls.some(([text]) => String(text).includes(`pgid ${orphan.pgid}`))).toBe(true)
    } finally {
      stderr.mockRestore()
    }
    expect(await eventually(() => membersOf(orphan.pgid).length === 0)).toBe(true)
    expect(recordsIn(dir)).toEqual([])
  })
})

describe('the journaled runner and the verify activity (#22)', { timeout: SLOW }, () => {
  it('journals the group while it runs, drops it after, and leaves log and digests byte-identical', async () => {
    const root = repoRoot()
    startVerifyGroupJournal(root)
    const journal = verifyGroupDir(root)
    // $$ is the shell, the group leader: the command sees its own record only while it is journaled
    // (the record is written just after the spawn, so the command waits for it, boundedly), and it
    // carries the record's marker in its environment.
    const seen = `test -f "${journal}/$$.json"`
    const journaled = await runDeterministicCommand({ cmd: `for i in $(seq 1 400); do ${seen} && break; sleep 0.025; done; ${seen} && test -n "$CSWARM_VERIFY_GROUP" && grep -q "\\"marker\\":\\"$CSWARM_VERIFY_GROUP\\"" "${journal}/$$.json" && printf 'recorded\\n\\x1b[31mred\\x1b[0m\\n'`, cwd: root, logPath: join(root, '.swarm', 'logs', 'v.log') })
    const plainRoot = tempDir()
    const plain = await runDeterministicCommand({ cmd: `printf 'recorded\\n\\x1b[31mred\\x1b[0m\\n'`, cwd: plainRoot, logPath: join(plainRoot, '.swarm', 'logs', 'v.log') })

    expect(journaled.exitCode).toBe(0)
    expect(recordsIn(journal)).toEqual([])
    const raw = readFileSync(journaled.logPath)
    expect(raw.equals(readFileSync(plain.logPath))).toBe(true)
    expect(journaled.excerpt).toBe(plain.excerpt)
    for (const exitCode of [0, 1]) {
      const digest = (logPath: string): string => compactVerifyOutput({ exitCode, durationMs: 1_000, raw: readFileSync(logPath, 'utf8'), logPath: '.swarm/logs/v.log' })
      expect(digest(journaled.logPath)).toBe(digest(plain.logPath))
    }
  })

  it('a cancelled verify activity kills its group and clears its record; a red one is an ok result', async () => {
    const root = repoRoot()
    startVerifyGroupJournal(root)
    const journal = verifyGroupDir(root)
    const cancel = new AbortController()
    const pending = runVerifyActivity({ cmd: 'sleep 300; echo done', cwd: root, logPath: join(root, '.swarm', 'logs', 'a.log') }, { signal: cancel.signal })
    expect(await eventually(() => recordsIn(journal).length === 1)).toBe(true)
    const pgid = Number(recordsIn(journal)[0]!.replace(/\.json$/, ''))
    groups.push(pgid)
    cancel.abort()
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.ok === false ? result.code : undefined).toBe('ABORTED')
    expect(await eventually(() => membersOf(pgid).length === 0 && recordsIn(journal).length === 0)).toBe(true)

    const red = await runVerifyActivity({ cmd: 'exit 3', cwd: root, logPath: join(root, '.swarm', 'logs', 'b.log'), key: 'verify-red' })
    expect(red.ok && red.value.exitCode).toBe(3)
    expect(red.key).toBe('verify-red')
  })
})
