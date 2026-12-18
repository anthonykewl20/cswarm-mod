// #82 (design §3.10, audit F8 / M7 / L4): the supervisor runs detached, in its own session, with its
// output in a log file, and the Mod follows it through `supervisor-cli events --since <seq>`. The
// Mod's side (launch, follow, a restarted session reattaching) is driven in tests/mod-shell.test.ts.
import { spawn } from 'node:child_process'
import { existsSync, fstatSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { SwarmEvent } from '../shared/schemas'
import { initBoard, readBoard } from '../supervisor/board-store'
import { main } from '../supervisor/cli'
import { EVENTS_PAGE_MAX, launchDetached, openRunStream, prepareRunStream, readRunStream, runStreamDir, runStreamSupervisor, SUPERVISOR_LOG_FILE, SUPERVISOR_RECORD_FILE } from '../supervisor/run-stream'
import type { DetachedSpawn } from '../supervisor/run-stream'
import { CswarmError } from '../supervisor/support'
import { ScriptedTransport, SLOW, anchorOf, cand, missionOf, planVia, repoWith } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const AT = '2026-12-19T10:00:00.000Z'
const progress = (n: number): SwarmEvent => ({ type: 'PROGRESS', at: AT, mission_id: 'csv-export', wave_number: 1, message: `step ${n}` })
const done: SwarmEvent = { type: 'DONE', at: AT, mission_id: 'csv-export', staging_branch: 'swarm/csv-export', commits: [], summary: 'finished', outcomes_proven: 1, outcomes_total: 1 }

function repo(): string {
  const made = tempRepo()
  made.write('src/a.ts', 'export const a = 0\n')
  made.commit('fixture')
  return made.root
}

/** Runs the CLI in-process; answers its exit code and the JSON lines it wrote. */
async function cli(argv: string[], deps: Parameters<typeof main>[1] = {}): Promise<{ code: number; out: Record<string, unknown>[] }> {
  const lines: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => (lines.push(String(chunk)), true))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const code = await main(argv, deps)
    return { code, out: lines.join('').split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as Record<string, unknown>) }
  } finally {
    vi.restoreAllMocks()
  }
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof CswarmError ? error.code : `not a CswarmError: ${String(error)}`
  }
  return undefined
}

/** /proc/<pid>/stat fields after the command name: [state, ppid, pgrp, session, ...]. */
function statFields(text: string): string[] {
  return text.slice(text.lastIndexOf(')') + 2).split(' ')
}

/** Waits (bounded, no timing assertion) until no supervisor owns the run stream. */
async function untilGone(root: string): Promise<void> {
  for (let i = 0; i < 600 && runStreamSupervisor(root) !== null; i++) await new Promise(resolve => setTimeout(resolve, 50))
}

describe('the run stream (`events --since`)', () => {
  it('answers the events after --since as run-stream events with their seq; alive while the writer holds the log', async () => {
    const root = repo()
    prepareRunStream(root)
    const sink = openRunStream(root)
    for (const event of [progress(1), progress(2), done]) sink.append(event)
    const live = await cli(['events', '--repo', root, '--since', '1'])
    sink.close()
    const page = live.out[0] as { events: { seq: number; event: Record<string, unknown> }[]; last_seq: number; more: boolean; alive: boolean; pid: number }
    expect([live.code, page.alive, page.pid, page.more, page.last_seq]).toEqual([0, true, process.pid, false, 3])
    expect(page.events.map(item => [item.seq, item.event.type, item.event.mission_id])).toEqual([
      [2, 'PROGRESS', 'csv-export'],
      [3, 'DONE', 'csv-export'],
    ])
    // The event as it was emitted, field for field.
    expect(page.events[1]?.event).toEqual(done)
    // The writer closed: nothing owns the stream, so the reader has every event it will get.
    expect(readRunStream(root, 3)).toMatchObject({ events: [], last_seq: 3, alive: false, pid: null })
  })

  it('pages: at most EVENTS_PAGE_MAX events per answer, `more` until the cursor reaches the end', () => {
    const root = repo()
    prepareRunStream(root)
    const sink = openRunStream(root)
    for (let n = 1; n <= EVENTS_PAGE_MAX + 5; n++) sink.append(progress(n))
    sink.close()
    const first = readRunStream(root, 0)
    const second = readRunStream(root, first.last_seq)
    expect([first.events.length, first.more, first.last_seq]).toEqual([EVENTS_PAGE_MAX, true, EVENTS_PAGE_MAX])
    expect([second.events.length, second.more, second.events[0]?.seq]).toEqual([5, false, EVENTS_PAGE_MAX + 1])
  })

  it('a gone supervisor\'s page carries the last lines of its own log', () => {
    const root = repo()
    prepareRunStream(root)
    openRunStream(root).close()
    writeFileSync(join(runStreamDir(root), SUPERVISOR_LOG_FILE), 'starting\n{"ok":false,"error":{"code":"NO_BOARD"}}\n')
    expect(readRunStream(root, 0).log_tail).toContain('NO_BOARD')
  })

  it('--since defaults to 0 (the whole run); a bad --since is USAGE', async () => {
    const root = repo()
    const whole = await cli(['events', '--repo', root])
    const bad = await cli(['events', '--repo', root, '--since', '-1'])
    expect([whole.code, whole.out[0]?.last_seq, bad.code, (bad.out[0]?.error as { code?: string } | undefined)?.code]).toEqual([0, 0, 2, 'USAGE'])
  })

  it('status --json reports the run stream: its last seq and whether a supervisor owns it', async () => {
    const root = repo()
    prepareRunStream(root)
    const sink = openRunStream(root)
    sink.append(progress(1))
    sink.append(progress(2))
    const status = await cli(['status', '--repo', root, '--json'])
    sink.close()
    expect(status.out[0]?.run_stream).toEqual({ last_seq: 2, alive: true })
  })
})

describe('run --detach', () => {
  it('starts the run as a detached child with its output in a log file, answers its pid, and records it', async () => {
    const root = repo()
    const spawned: { argv: readonly string[]; isFile: boolean }[] = []
    // The fake child is this very process: alive for as long as the spec runs.
    const spawnDetached: DetachedSpawn = (argv, options) => (spawned.push({ argv, isFile: fstatSync(options.logFd).isFile() }), process.pid)
    const run = await cli(['run', '--repo', root, '--rerun-failed', '--detach'], { spawnDetached })
    expect([run.code, run.out[0]?.ok, run.out[0]?.detached, run.out[0]?.pid, run.out[0]?.since]).toEqual([0, true, true, process.pid, 0])
    // stdout and stderr go to a regular file: no pipe can fill up and freeze the supervisor.
    expect(spawned.map(item => item.isFile)).toEqual([true])
    const argv = spawned[0]?.argv ?? []
    expect([argv.includes('--detach'), argv.at(-1), argv.slice(argv.indexOf('run'))]).toEqual([false, '--detached', ['run', '--repo', root, '--rerun-failed', '--detached']])
    expect(JSON.parse(readFileSync(join(runStreamDir(root), SUPERVISOR_RECORD_FILE), 'utf8')).pid).toBe(process.pid)
    // The recorded child owns the stream before it has opened the log, so a second launch is refused.
    expect(runStreamSupervisor(root)).toBe(process.pid)
    const again = await cli(['run', '--repo', root, '--rerun-failed', '--detach'], { spawnDetached })
    expect([again.code, (again.out[0]?.error as { code?: string } | undefined)?.code, spawned.length]).toEqual([1, 'ALREADY_RUNNING', 1])
  })

  it('a plan swapped after approval is refused before anything is spawned', async () => {
    const root = repo()
    const spawned: string[] = []
    const mission = join(root, 'mission.json')
    writeFileSync(mission, '{}\n')
    const run = await cli(['run', '--repo', root, '--mission', mission, '--approved-hash', 'f'.repeat(64), '--detach'], { spawnDetached: () => (spawned.push('child'), process.pid) })
    expect([run.code, (run.out[0]?.error as { code?: string } | undefined)?.code, spawned]).toEqual([1, 'APPROVAL_SNAPSHOT_MISSING', []])
  })

  it('a live run stream refuses another run: ALREADY_RUNNING', () => {
    const root = repo()
    prepareRunStream(root)
    const sink = openRunStream(root)
    try {
      expect(codeOf(() => prepareRunStream(root))).toBe('ALREADY_RUNNING')
    } finally {
      sink.close()
    }
    expect(codeOf(() => prepareRunStream(root))).toBeUndefined()
  })

  it('the detached child (--detached) ignores SIGHUP: a hangup is not an abort', async () => {
    const root = repo()
    const before = process.listenerCount('SIGHUP')
    // No board: the resume refuses at once, after the handler is in place. No model is reached.
    await cli(['run', '--repo', root, '--rerun-failed', '--detached'], { handleSignals: false })
    const added = process.listeners('SIGHUP').slice(before)
    for (const listener of added) process.removeListener('SIGHUP', listener)
    expect(added).toHaveLength(1)
  })

  it('a real detached child: its own session, 4 MiB written with nobody reading, alive until it exits', async () => {
    const root = repo()
    const go = join(root, 'go')
    // Waits for `go`, writes 64 chunks of 64 KiB (an unread 64 KiB pipe would block on the first),
    // then its pid, process group and session.
    const script = [
      `const fs = require('node:fs')`,
      `while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)`,
      `const chunk = 'x'.repeat(65535) + '\\n'`,
      `for (let i = 0; i < 64; i++) process.stdout.write(chunk)`,
      `const f = fs.readFileSync('/proc/self/stat', 'utf8')`,
      `const s = f.slice(f.lastIndexOf(')') + 2).split(' ')`,
      `process.stdout.write(['END', process.pid, s[2], s[3]].join(' ') + '\\n')`,
    ].join('\n')
    const launched = launchDetached(root, [process.execPath, '-e', script])
    expect(runStreamSupervisor(root)).toBe(launched.pid)
    writeFileSync(go, '')
    await untilGone(root)
    expect(runStreamSupervisor(root)).toBeNull()
    const log = join(runStreamDir(root), SUPERVISOR_LOG_FILE)
    expect(statSync(log).size).toBeGreaterThanOrEqual(64 * 65536)
    const [tag, pid, pgrp, session] = (readFileSync(log, 'utf8').trim().split('\n').at(-1) ?? '').split(' ')
    const ours = statFields(readFileSync('/proc/self/stat', 'utf8'))[3]
    // setsid: it leads its own process group and session, apart from the session that launched it.
    expect([tag, pid, pgrp, session]).toEqual(['END', String(launched.pid), String(launched.pid), String(launched.pid)])
    expect(session).not.toBe(ours)
    expect(existsSync(join(runStreamDir(root), SUPERVISOR_RECORD_FILE))).toBe(true)
  })
})

describe('review fixes (#82)', () => {
  /** A live detached supervisor of the run stream that does nothing: a sleeping node child. */
  const sleeper = (root: string) => launchDetached(root, [process.execPath, '-e', 'setTimeout(() => undefined, 60_000)']).pid
  const deadPid = async () => {
    const proc = spawn('true', [], { stdio: 'ignore' })
    await new Promise(resolve => proc.on('exit', resolve))
    return proc.pid as number
  }

  it('abort right after a fresh launch (no board yet) stops the detached run\'s process group', async () => {
    const root = repo()
    const pid = sleeper(root)
    const run = await cli(['abort', '--repo', root, '--json'])
    expect([run.code, run.out[0]?.status, run.out[0]?.signalled, run.out[0]?.supervisor_pid]).toEqual([0, 'ABORTING', true, pid])
    // The default signal went to the group the detached child leads: it is gone.
    await untilGone(root)
    expect(runStreamSupervisor(root)).toBeNull()
  })

  it('abort of a re-run whose board names the previous, dead supervisor signals the live one and cleans nothing', async () => {
    const root = repoWith({ 'src/a.ts': 'export const a = 0\n' }).root
    await initBoard({ repoRoot: root, mission: missionOf(anchorOf(['OC-1'], [])), supervisor_pid: await deadPid() })
    const before = readBoard(root).status
    const pid = sleeper(root)
    const killed: number[] = []
    try {
      const run = await cli(['abort', '--repo', root, '--json'], { killGroup: target => killed.push(target) })
      expect([run.code, run.out[0]?.status, killed]).toEqual([0, 'ABORTING', [pid]])
      // Not taken for an orphan: the board is as the new supervisor will find it.
      expect(readBoard(root).status).toBe(before)
    } finally {
      process.kill(-pid, 'SIGKILL')
    }
  })

  it('a detached run writes no event to stdout (its log file): only the final result line', { timeout: SLOW }, async () => {
    const root = repoWith({ 'src/a.ts': 'export const a = 0\n' }).root
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/a.ts' }]))
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]) })
    const file = join(tempDir(), 'mission.json')
    writeFileSync(file, JSON.stringify(mission))
    const hups = process.listenerCount('SIGHUP')
    const run = await cli(['run', '--repo', root, '--mission', file, '--offline-fallback', '--detached'], { transport, cacheStaggerMs: 0, handleSignals: false })
    for (const listener of process.listeners('SIGHUP').slice(hups)) process.removeListener('SIGHUP', listener)
    expect(run.out.filter(line => 'type' in line)).toEqual([])
    expect(run.out.map(line => Object.keys(line))).toEqual([['result']])
    // The events went to the run stream instead.
    expect(readRunStream(root, 0).events.map(item => item.event.type)).toContain('DONE')
  })
})
