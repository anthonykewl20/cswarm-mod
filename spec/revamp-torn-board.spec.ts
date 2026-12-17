// v0.2 E2.11 (#208) · design §3.2 (migrations, tolerance and doctor), split from #14.
//
// - A torn board.json (bytes the log never wrote that no longer read as a board) under a current
//   projection cache is rebuilt from the board log: reads serve the log's board, the next locked
//   pass rewrites board.json byte for byte, and `reset` archives the run instead of quarantining it.
// - Quarantine stays for a store whose board log itself cannot be replayed. JSON that fails
//   validation is not torn: it is judged as it stands (#14), as a planner's draft board is.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { boardLogDir, boardPath, healCacheFromRead, initBoard, inspectBoard, projectBoardLog, quarantineRoot, quarantineStore, readBoard, rebuildBoardCache, updateBoard } from '../supervisor/board-store'
import { main } from '../supervisor/cli'
import { checkStore } from '../supervisor/doctor'
import { lastEventSeq, openEventLog } from '../supervisor/kernel/log'
import { BOARD_WRITE_KIND, boardFileText } from '../supervisor/kernel/project'
import type { JsonObject } from '../supervisor/kernel/project'
import { anchorOf, missionOf, repoWith } from './engine-fixtures'
import { cleanupTemp, expectFailure, expectNames } from './helpers'
import type { TempRepo } from './helpers'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

// Real disk I/O and git under machine load: no assertion is on time.
vi.setConfig({ testTimeout: 60_000 })

const TORN = '{"schema_version": 1, "mission": '
/** JSON that is no board (not torn: it is judged as it stands), naming no supervisor. */
const CORRUPT = JSON.stringify({ schema_version: 1, status: 42 })

async function cli(args: string[]): Promise<{ code: number; json: Record<string, unknown> }> {
  let out = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
  const code = await main(args)
  vi.restoreAllMocks()
  return { code, json: JSON.parse(out) as Record<string, unknown> }
}

function captureStderr(): () => string {
  let err = ''
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => ((err += chunk), true)) as never)
  return () => err
}

/** A finished run whose log holds several board writes; board.json is then torn. Returns the board's bytes before the tear. */
async function tornStore(): Promise<{ repo: TempRepo; before: string }> {
  const repo = repoWith()
  await initBoard({ repoRoot: repo.root, mission: missionOf(anchorOf(['OC-1'], [])), status: 'DONE' })
  await updateBoard(repo.root, draft => void (draft.review_cycles = 2))
  await updateBoard(repo.root, draft => void (draft.deterministic_zero_token_steps = 5))
  const before = readFileSync(boardPath(repo.root), 'utf8')
  writeFileSync(boardPath(repo.root), TORN)
  return { repo, before }
}

/** Appends a board write the projection cannot replay: the log itself is unreadable now. */
function breakLog(repo: TempRepo): void {
  const log = openEventLog(boardLogDir(repo.root), { runId: 'run-1' })
  log.append({ kind: BOARD_WRITE_KIND, key: 'board:bad:0', data: { write: 0 } })
  log.close()
}

describe('a torn board.json with an intact board log is rebuilt from the log (#208)', () => {
  it('reads serve the logged board, and board.json is rewritten to the exact bytes the log last wrote', async () => {
    const { repo, before } = await tornStore()
    const err = captureStderr()
    const board = readBoard(repo.root)
    expect([board.review_cycles, board.deterministic_zero_token_steps, board.status]).toEqual([2, 5, 'DONE'])
    // The read healed the cache pair (the lock was free): nothing of the last write is lost.
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(before)
    expect(err()).toContain(boardPath(repo.root))
    expect(err()).toContain('is torn')
  })

  it('a torn board.json is said once per path and seq on stderr, however often it is read', async () => {
    const { repo } = await tornStore()
    const err = captureStderr()
    // inspectBoard never heals, so board.json stays torn across both reads.
    expect(inspectBoard(repo.root)?.board.review_cycles).toBe(2)
    expect(inspectBoard(repo.root)?.board.review_cycles).toBe(2)
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(TORN)
    expect(err().split('\n').filter(line => line.includes('is torn'))).toHaveLength(1)
  })

  it('the heal keeps a board.json changed after the torn read (a hand edit before the lock)', async () => {
    const { repo, before } = await tornStore()
    const state = projectBoardLog(repo.root)
    const data = boardFileText(state.board as JsonObject)
    expect(data).toBe(before)
    // The read saw the torn bytes; a hand edit lands before its heal takes the lock.
    const edited = before.replace('"review_cycles": 2', '"review_cycles": 9')
    expect(edited).not.toBe(before)
    writeFileSync(boardPath(repo.root), edited)
    healCacheFromRead(repo.root, lastEventSeq(boardLogDir(repo.root)), data, TORN)
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(edited)
    // With board.json still the torn bytes it read, the heal rewrites it.
    writeFileSync(boardPath(repo.root), TORN)
    healCacheFromRead(repo.root, lastEventSeq(boardLogDir(repo.root)), data, TORN)
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(before)
  })

  it('rebuildBoardCache (supervisor start / resume) restores board.json under the lock instead of failing', async () => {
    const { repo, before } = await tornStore()
    captureStderr()
    const board = await rebuildBoardCache(repo.root)
    expect(board?.deterministic_zero_token_steps).toBe(5)
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(before)
  })

  it('the next write builds on the logged board, never on the torn bytes', async () => {
    const { repo } = await tornStore()
    captureStderr()
    await updateBoard(repo.root, draft => void (draft.review_cycles = 3))
    const stored = JSON.parse(readFileSync(boardPath(repo.root), 'utf8')) as Record<string, unknown>
    expect([stored.review_cycles, stored.deterministic_zero_token_steps]).toEqual([3, 5])
  })

  it('reset archives the run with the recovered board; no quarantine, even with --force', async () => {
    const { repo, before } = await tornStore()
    const forced = await cli(['reset', '--repo', repo.root, '--force', '--json'])
    expect(forced.code).toBe(0)
    expect(forced.json).toMatchObject({ ok: true, archived: true, status: 'DONE' })
    expect(forced.json.quarantined).toBeUndefined()
    expect(existsSync(quarantineRoot(repo.root))).toBe(false)
    expect(readFileSync(join(repo.root, forced.json.archive_dir as string, 'board.json'), 'utf8')).toBe(before)
  })

  it('quarantineStore moves nothing, and doctor passes the store', async () => {
    const { repo } = await tornStore()
    captureStderr()
    expect(checkStore(repo.root).status).toBe('PASS')
    const result = await quarantineStore(repo.root, 'INVALID_BOARD: seen by an earlier read')
    expect(result).toMatchObject({ quarantined: false, moved: [] })
    expect(existsSync(quarantineRoot(repo.root))).toBe(false)
  })
})

describe('quarantine only when the board log itself cannot be replayed (#208)', () => {
  it('a torn board.json recovers while its log replays; once the log is unreadable the store is quarantined', async () => {
    const { repo, before } = await tornStore()
    captureStderr()
    expect(await quarantineStore(repo.root, 'INVALID_BOARD: seen by an earlier read')).toMatchObject({ quarantined: false, moved: [] })
    expect(readBoard(repo.root).deterministic_zero_token_steps).toBe(5)
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(before)

    // The log can no longer be replayed: the torn board.json fails closed and is left as it is.
    writeFileSync(boardPath(repo.root), TORN)
    breakLog(repo)
    await expectFailure(() => readBoard(repo.root), 'INVALID_BOARD', ErrorClass.SYSTEMIC)
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(TORN)
    vi.restoreAllMocks()
    const plain = await cli(['reset', '--repo', repo.root, '--json'])
    expect(plain.json).toMatchObject({ ok: false, error: { code: 'INVALID_BOARD' } })
    expectNames(JSON.stringify(plain.json), '--force', '.swarm/quarantine/')
    // JSON that names no live supervisor (#14 moves only such a store): the whole store moves, log included.
    writeFileSync(boardPath(repo.root), CORRUPT)
    const forced = await cli(['reset', '--repo', repo.root, '--force', '--json'])
    expect(forced.json).toMatchObject({ ok: true, quarantined: true })
    expect((forced.json.moved as string[]).sort()).toEqual(['board.json', 'milestones/_board/'])
    expect(readFileSync(join(repo.root, forced.json.quarantine_dir as string, 'board.json'), 'utf8')).toBe(CORRUPT)
  })
})
