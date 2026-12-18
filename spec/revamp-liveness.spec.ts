// #83 (design §3.10, audit F6 / F8): the supervisor's heartbeat in the run stream, and `abort --kill`,
// the escalation the Mod runs once an aborted supervisor outlived its SIGTERM. The Mod's side (the
// watchdog, the escalation timer, /swarm-reset while ABORTING) is driven in tests/mod-shell.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { initBoard, isProcessAlive, readBoard } from '../supervisor/board-store'
import { main } from '../supervisor/cli'
import { HEARTBEAT_KIND, launchDetached, openRunStream, prepareRunStream, readRunStream, runStreamSupervisor } from '../supervisor/run-stream'
import { readEventLog } from '../supervisor/kernel/log'
import { runStreamDir } from '../supervisor/run-stream'
import { SUPERVISOR_HEARTBEAT_MS } from '../shared/ui-state'
import { anchorOf, missionOf, repoWith } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)
afterEach(() => vi.useRealTimers())

const AT = '2026-12-19T10:00:00.000Z'

/** Runs the CLI in-process; answers its exit code and the JSON lines it wrote. */
async function cli(argv: string[], deps: Parameters<typeof main>[1] = {}): Promise<{ code: number; out: Record<string, unknown>[] }> {
  const lines: string[] = []
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => (lines.push(String(chunk)), true))
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const code = await main(argv, deps)
    return { code, out: lines.join('').split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as Record<string, unknown>) }
  } finally {
    out.mockRestore()
    err.mockRestore()
  }
}

const repo = () => repoWith({ 'src/a.ts': 'export const a = 0\n' }).root

/** A detached child that ignores SIGTERM, as a supervisor wedged in its abort would. */
const stubborn = (root: string) => launchDetached(root, [process.execPath, '-e', "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 60_000)"]).pid

/** Waits (bounded, no timing assertion) until `pid` is gone. */
async function untilDead(pid: number): Promise<void> {
  for (let i = 0; i < 600 && isProcessAlive(pid); i++) await new Promise(resolve => setTimeout(resolve, 50))
}

describe('the supervisor heartbeat (#83)', () => {
  it('writes a HEARTBEAT every period until closed; `events` counts them and answers none as an event', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const root = repo()
    prepareRunStream(root)
    const sink = openRunStream(root)
    sink.append({ type: 'PROGRESS', at: AT, mission_id: 'csv-export', wave_number: 1, message: 'step 1' })
    vi.advanceTimersByTime(3 * SUPERVISOR_HEARTBEAT_MS)
    const page = readRunStream(root, 0)
    sink.close()
    vi.advanceTimersByTime(3 * SUPERVISOR_HEARTBEAT_MS)
    const kinds = [...readEventLog(runStreamDir(root))].map(record => record.kind)
    expect([page.heartbeats, page.events.map(item => item.event.type), page.last_seq]).toEqual([3, ['PROGRESS'], 4])
    // Each beat names this process; none after close.
    expect(kinds).toEqual(['PROGRESS', HEARTBEAT_KIND, HEARTBEAT_KIND, HEARTBEAT_KIND])
    expect([...readEventLog(runStreamDir(root))].filter(record => record.kind === HEARTBEAT_KIND).map(record => record.data.pid)).toEqual([process.pid, process.pid, process.pid])
    // A page after the last beat counts none.
    expect(readRunStream(root, 4).heartbeats).toBe(0)
  })
})

describe('abort --kill (#83, audit F6)', () => {
  it('SIGKILLs a run-stream supervisor that ignores SIGTERM and waits until it is gone', async () => {
    const root = repo()
    const pid = stubborn(root)
    try {
      const run = await cli(['abort', '--repo', root, '--kill', '--json'])
      // No board yet (a launch killed before initBoard): nothing more to end.
      expect([run.code, run.out[0]?.killed, run.out[0]?.survived, run.out[0]?.status]).toEqual([0, [pid], [], 'BOARD_MISSING'])
      expect(runStreamSupervisor(root)).toBeNull()
    } finally {
      if (isProcessAlive(pid)) process.kill(-pid, 'SIGKILL')
    }
  })

  it('then runs the recovery: the board whose supervisor it killed is ended ABORTED, as an orphaned run', async () => {
    const root = repo()
    const pid = stubborn(root)
    try {
      await initBoard({ repoRoot: root, mission: missionOf(anchorOf(['OC-1'], [])), supervisor_pid: pid })
      const run = await cli(['abort', '--repo', root, '--kill', '--json'])
      expect([run.code, run.out[0]?.killed, run.out[0]?.survived, run.out[0]?.status]).toEqual([0, [pid], [], 'ABORTED'])
      expect(readBoard(root).status).toBe('ABORTED')
    } finally {
      if (isProcessAlive(pid)) process.kill(-pid, 'SIGKILL')
    }
  })

  it('a supervisor that outlives SIGKILL is named in `survived` after a bounded wait, and nothing is cleaned under it', async () => {
    const root = repo()
    const pid = stubborn(root)
    try {
      await initBoard({ repoRoot: root, mission: missionOf(anchorOf(['OC-1'], [])), supervisor_pid: pid })
      const before = readBoard(root).status
      const signals: string[] = []
      let waits = 0
      const run = await cli(['abort', '--repo', root, '--kill', '--json'], { killGroup: (target, signal) => void signals.push(`${signal}:${target}`), sleep: async () => void (waits += 1) })
      expect([run.code, run.out[0]?.survived, run.out[0]?.status, signals]).toEqual([0, [pid], 'ABORTING', [`SIGKILL:${pid}`]])
      // 5 s at 100 ms a look: the wait ends.
      expect(waits).toBe(50)
      expect(readBoard(root).status).toBe(before)
    } finally {
      process.kill(-pid, 'SIGKILL')
      await untilDead(pid)
    }
  })
})
