// v0.2 E2.6 (#14) · audit F32 and the doctor lock check (L2), design §3.2.
//
// - A v0.1 board (board.json, no log) carrying a field this version does not know loads; its next
//   write drops the field (kernel/migrate.ts step 1). A board still invalid after migration fails.
// - Corrupt JSON: `reset` names --force; `reset --force` moves the store to .swarm/quarantine/<ts>/
//   and a new board starts clean. A store whose supervisor is alive (board.json or, when that is
//   torn, the board log names it) is never moved; one that reads again under the lock stays put.
// - A dropped field is said once on stderr, as the next write erases it.
// - doctor FAILs on an unreadable store and names the fix; it WARNs on dropped fields; a lock whose
//   pid now names another process (start ticks differ) is stale, not held.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { BoardState } from '../shared/schemas'
import { boardExists, boardLockPath, boardLogDir, boardPath, initBoard, isProcessAlive, ownProcessStartTicks, processStartTicks, quarantineRoot, quarantineStore, readBoard, updateBoard } from '../supervisor/board-store'
import { main } from '../supervisor/cli'
import { checkBoardLock, checkStore, runDoctor } from '../supervisor/doctor'
import { migrateBoard } from '../supervisor/kernel/migrate'
import { anchorOf, missionOf, repoWith } from './engine-fixtures'
import { cleanupTemp, expectFailure, expectNames } from './helpers'
import type { TempRepo } from './helpers'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

// Real disk I/O and git under machine load: no assertion is on time.
vi.setConfig({ testTimeout: 60_000 })

async function cli(args: string[]): Promise<{ code: number; json: Record<string, unknown> }> {
  let out = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
  const code = await main(args)
  vi.restoreAllMocks()
  return { code, json: JSON.parse(out) as Record<string, unknown> }
}

/** A v0.1 store: board.json alone (no board log), as a pre-v0.2 supervisor left it, with `edit` applied. */
async function v01Board(edit: (board: Record<string, unknown>) => void = () => {}): Promise<TempRepo> {
  const repo = repoWith()
  await initBoard({ repoRoot: repo.root, mission: missionOf(anchorOf(['OC-1'], [])), status: 'DONE' })
  const board = JSON.parse(readFileSync(boardPath(repo.root), 'utf8')) as Record<string, unknown>
  rmSync(join(repo.root, '.swarm', 'milestones'), { recursive: true, force: true })
  edit(board)
  writeFileSync(boardPath(repo.root), `${JSON.stringify(board, null, 2)}\n`)
  return repo
}

const withExtraFields = (board: Record<string, unknown>): void => {
  board.future_field = { added_by: 'a newer supervisor' }
  ;(board.mission as Record<string, unknown>).priority_hint = 3
}

describe('tolerant board read: a store with an unknown field loads (F32)', () => {
  it('a v0.1 board with an extra field at the top and in the mission loads, and its next write drops them', async () => {
    const repo = await v01Board(withExtraFields)
    const board = readBoard(repo.root)
    expect(board.mission.mission_id).toBe('csv-export')
    expect(Object.keys(board)).not.toContain('future_field')
    await updateBoard(repo.root, draft => {
      draft.review_cycles = 1
    })
    const stored = JSON.parse(readFileSync(boardPath(repo.root), 'utf8')) as Record<string, unknown>
    expect(stored.review_cycles).toBe(1)
    expect(Object.keys(stored)).not.toContain('future_field')
    expect(Object.keys(stored.mission as object)).not.toContain('priority_hint')
  })

  it('a dropped field is said once per path on stderr, on the read the next write starts from', async () => {
    const repo = await v01Board(withExtraFields)
    let err = ''
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => ((err += chunk), true)) as never)
    await updateBoard(repo.root, draft => {
      draft.review_cycles = 1
    })
    const notes = err.split('\n').filter(line => line.includes(boardPath(repo.root)))
    expect(notes.map(line => /\$\.[\w.]+/.exec(line)?.[0]).sort()).toEqual(['$.future_field', '$.mission.priority_hint'])
    readBoard(repo.root)
    expect(err.split('\n').filter(line => line.includes(boardPath(repo.root)))).toHaveLength(2)
  })

  it('migration names the dropped paths and still refuses a board whose known fields are wrong', async () => {
    const repo = await v01Board()
    const valid = JSON.parse(readFileSync(boardPath(repo.root), 'utf8')) as Record<string, unknown>
    const extra = structuredClone(valid)
    withExtraFields(extra)
    const migrated = migrateBoard(extra)
    expect(migrated.ok && migrated.applied.flatMap(step => step.changes).sort()).toEqual(['$.future_field', '$.mission.priority_hint'])
    // The input itself is never changed.
    expect(Object.keys(extra)).toContain('future_field')
    const wrong = { ...extra, review_cycles: -1 }
    const refused = migrateBoard(wrong)
    expect(refused.ok).toBe(false)
    // The refusal also names what the migration dropped.
    const errors = (refused as { errors: string[] }).errors
    expect(errors.filter(error => error.includes('dropped')).map(error => error.split(':')[0]).sort()).toEqual(['$.future_field', '$.mission.priority_hint'])
    writeFileSync(boardPath(repo.root), JSON.stringify(wrong))
    await expectFailure(() => readBoard(repo.root), 'INVALID_BOARD', ErrorClass.SYSTEMIC)
  })
})

describe('reset --force quarantines an unreadable store (F32)', () => {
  it('corrupt JSON: reset names --force; reset --force moves the store to .swarm/quarantine/<ts>/ and a new board starts clean', async () => {
    const repo = await v01Board()
    writeFileSync(join(repo.root, '.swarm', 'task-packets.json'), '{}\n')
    const torn = '{"schema_version": 1, "mission": '
    writeFileSync(boardPath(repo.root), torn)

    const plain = await cli(['reset', '--repo', repo.root, '--json'])
    expect(plain.code).toBe(1)
    expect(plain.json).toMatchObject({ ok: false, error: { code: 'INVALID_BOARD' } })
    expectNames(JSON.stringify(plain.json), '--force', '.swarm/quarantine/')
    expect(existsSync(boardPath(repo.root))).toBe(true)

    const forced = await cli(['reset', '--repo', repo.root, '--force', '--json'])
    expect(forced.code).toBe(0)
    expect(forced.json).toMatchObject({ ok: true, quarantined: true })
    const dir = join(repo.root, forced.json.quarantine_dir as string)
    expect(readdirSync(quarantineRoot(repo.root))).toHaveLength(1)
    expect(readFileSync(join(dir, 'board.json'), 'utf8')).toBe(torn)
    expect((forced.json.moved as string[]).sort()).toEqual(['board.json', 'task-packets.json'])
    expect(boardExists(repo.root)).toBe(false)
    expect(existsSync(boardLockPath(repo.root))).toBe(false)

    // Clean start: a new mission's board is created and read back.
    await initBoard({ repoRoot: repo.root, mission: missionOf(anchorOf(['OC-1'], [])) })
    expect(readBoard(repo.root).status).toBe('APPROVED')
  })

  it('a store with a board log that cannot be replayed moves whole, log included', async () => {
    const repo = repoWith()
    await initBoard({ repoRoot: repo.root, mission: missionOf(anchorOf(['OC-1'], [])) })
    // A hand edit that breaks a known field, under a current cache: board.json is read as it stands.
    const board = JSON.parse(readFileSync(boardPath(repo.root), 'utf8')) as BoardState
    writeFileSync(boardPath(repo.root), JSON.stringify({ ...board, status: 'NOT_A_STATUS' }))
    const forced = await cli(['reset', '--repo', repo.root, '--force', '--json'])
    expect(forced.json).toMatchObject({ ok: true, quarantined: true })
    expect((forced.json.moved as string[]).sort()).toEqual(['board.json', 'milestones/_board/'])
    expect(existsSync(boardLogDir(repo.root))).toBe(false)
    expect(boardExists(repo.root)).toBe(false)
  })

  it('never moves an unreadable store whose supervisor is alive', async () => {
    const repo = repoWith()
    mkdirSync(join(repo.root, '.swarm'), { recursive: true })
    // The parent process is alive and is not this one.
    writeFileSync(boardPath(repo.root), JSON.stringify({ supervisor_pid: process.ppid, status: 42 }))
    const forced = await cli(['reset', '--repo', repo.root, '--force', '--json'])
    expect(forced.json).toMatchObject({ ok: false, error: { code: 'SWARM_ALREADY_RUNNING' } })
    expect(existsSync(boardPath(repo.root))).toBe(true)
    expect(existsSync(quarantineRoot(repo.root))).toBe(false)
  })
})

describe('reset --force: who holds the store, and a store that healed', () => {
  it('torn board.json with an intact board log naming a live supervisor: refused, nothing moved', async () => {
    const repo = repoWith()
    // The parent process is alive and is not this one.
    await initBoard({ repoRoot: repo.root, mission: missionOf(anchorOf(['OC-1'], [])), supervisor_pid: process.ppid })
    const torn = '{"schema_version": 1, "mission": '
    writeFileSync(boardPath(repo.root), torn)
    const forced = await cli(['reset', '--repo', repo.root, '--force', '--json'])
    expect(forced.json).toMatchObject({ ok: false, error: { code: 'SWARM_ALREADY_RUNNING' } })
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(torn)
    expect(existsSync(boardLogDir(repo.root))).toBe(true)
    expect(existsSync(quarantineRoot(repo.root))).toBe(false)
  })

  it.skipIf(processStartTicks(process.ppid) === undefined)('a supervisor pid whose start ticks differ is a reused pid, so the store moves', async () => {
    const repo = repoWith()
    mkdirSync(join(repo.root, '.swarm'), { recursive: true })
    const ticks = processStartTicks(process.ppid) as number
    writeFileSync(boardPath(repo.root), JSON.stringify({ supervisor_pid: process.ppid, supervisor_start_ticks: ticks + 1, status: 42 }))
    const forced = await cli(['reset', '--repo', repo.root, '--force', '--json'])
    expect(forced.json).toMatchObject({ ok: true, quarantined: true })
    expect(existsSync(boardPath(repo.root))).toBe(false)
  })

  it('a store that reads cleanly once the lock is held is left in place', async () => {
    const repo = await v01Board()
    const before = readFileSync(boardPath(repo.root), 'utf8')
    const result = await quarantineStore(repo.root, 'INVALID_BOARD: seen by an earlier read')
    expect(result).toMatchObject({ quarantined: false, moved: [] })
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(before)
    expect(existsSync(quarantineRoot(repo.root))).toBe(false)
  })
})

describe('doctor validates the store and the lock (F32, L2)', () => {
  it('FAILs on an unreadable store and names the fix', async () => {
    const repo = await v01Board()
    writeFileSync(boardPath(repo.root), '{ not json')
    const report = runDoctor({ repo: repo.root })
    expect(report.status).toBe('FAIL')
    const check = report.checks.find(item => item.id === 'board')
    expect(check?.status).toBe('FAIL')
    expectNames(check?.detail ?? '', 'INVALID_BOARD', 'reset', '--force', '.swarm/quarantine/')
  })

  it('FAILs on a board that parses but fails validation, listing its errors', async () => {
    const repo = await v01Board(board => {
      board.wave_number = -2
    })
    const check = checkStore(repo.root)
    expect(check.status).toBe('FAIL')
    expect(check.issues?.some(issue => issue.startsWith('$.wave_number'))).toBe(true)
  })

  it('WARNs, naming the paths, when the store loads only by dropping unknown fields; PASS when valid', async () => {
    const repo = await v01Board(withExtraFields)
    const check = checkStore(repo.root)
    expect(check.status).toBe('WARN')
    expect(check.issues?.sort()).toEqual(['$.future_field', '$.mission.priority_hint'])
    // Doctor never writes: board.json still holds the field.
    expect(Object.keys(JSON.parse(readFileSync(boardPath(repo.root), 'utf8')) as object)).toContain('future_field')
    const clean = await v01Board()
    expect(checkStore(clean.root).status).toBe('PASS')
  })

  it.skipIf(ownProcessStartTicks() === undefined)('a lock whose pid now names another process (start ticks differ) is stale, not held', () => {
    const ticks = ownProcessStartTicks()
    const repo = repoWith()
    mkdirSync(join(repo.root, '.swarm'), { recursive: true })
    const lock = (startTicks: number) => writeFileSync(boardLockPath(repo.root), JSON.stringify({ pid: process.pid, token: 'a'.repeat(32), acquired_at_ms: 1, start_ticks: startTicks }))
    lock((ticks as number) + 1)
    expect(isProcessAlive(process.pid, (ticks as number) + 1)).toBe(false)
    expect(checkBoardLock(repo.root).status).toBe('WARN')
    lock(ticks as number)
    expect(checkBoardLock(repo.root).status).toBe('PASS')
  })
})
