// v0.2 E2.8 (#205) · a pre-log (v0.1) board.json migrates into the board event log (design §3.2).
//
// - A store holding only board.json opens (rebuildBoardCache, the supervisor's open) as a
//   log-backed store whose projection is the board the v0.1 file held; the file's original bytes
//   are archived as <board log>/v1-board.json, never deleted (archiving the run keeps them).
// - A second open is a no-op: the log, the archive and board.json are byte-for-byte unchanged.
// - Crash safety: a staging directory left by a crash before the log was renamed into place is
//   rebuilt from board.json; a crash after that rename, before board.json was rewritten, is finished
//   from the log without logging the v1 bytes again; a write on a pre-log store archives it first.
// - An unreadable pre-log board.json is left as it is (reset --force quarantines it).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { archiveIfTerminal, boardLogDir, boardLogMigrationDir, boardPath, initBoard, projectBoardLog, readBoard, rebuildBoardCache, updateBoard } from '../supervisor/board-store'
import { lastEventSeq, readEventLog } from '../supervisor/kernel/log'
import { BOARD_WRITE_KIND, boardFileText } from '../supervisor/kernel/project'
import { V1_BOARD_ARCHIVE_FILE } from '../supervisor/kernel/migrate'
import { anchorOf, missionOf, repoWith } from './engine-fixtures'
import { cleanupTemp, failureOf } from './helpers'
import type { TempRepo } from './helpers'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

// Real disk I/O and git under machine load: no assertion is on time.
vi.setConfig({ testTimeout: 60_000 })

/** A v0.1 store: board.json alone (no board log), with a field this version drops so its v1 bytes differ from the projection's. */
async function v01Store(): Promise<{ repo: TempRepo; text: string }> {
  const repo = repoWith()
  await initBoard({ repoRoot: repo.root, mission: missionOf(anchorOf(['OC-1'], [])), status: 'DONE' })
  const board = JSON.parse(readFileSync(boardPath(repo.root), 'utf8')) as Record<string, unknown>
  rmSync(join(repo.root, '.swarm', 'milestones'), { recursive: true, force: true })
  board.review_cycles = 2
  board.future_field = { added_by: 'a newer supervisor' }
  const text = `${JSON.stringify(board)}\n`
  writeFileSync(boardPath(repo.root), text)
  return { repo, text }
}

/** Every file of the board log directory and board.json, by name, as bytes. */
function storeFiles(root: string): Record<string, string> {
  const dir = boardLogDir(root)
  const files: Record<string, string> = { 'board.json': readFileSync(boardPath(root), 'utf8') }
  for (const name of readdirSync(dir).sort()) files[name] = readFileSync(join(dir, name), 'utf8')
  return files
}

const quiet = (): void => {
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
}

describe('a v0.1 store opens as a log-backed store (#205)', () => {
  it('seeds the board log so its projection is the old board, and board.json is the projection', async () => {
    quiet()
    const { repo } = await v01Store()
    const before = readBoard(repo.root)
    const opened = await rebuildBoardCache(repo.root)
    expect(opened).toEqual(before)
    const state = projectBoardLog(repo.root)
    expect(state.board).toEqual(before)
    expect(state.board?.review_cycles).toBe(2)
    expect([...readEventLog(boardLogDir(repo.root))].map(event => event.kind)).toEqual([BOARD_WRITE_KIND])
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe(boardFileText(state.board))
    expect(readBoard(repo.root)).toEqual(before)
  })

  it('archives the v1 board byte-for-byte beside the log, and archiving the run keeps it', async () => {
    quiet()
    const { repo, text } = await v01Store()
    await rebuildBoardCache(repo.root)
    expect(readFileSync(join(boardLogDir(repo.root), V1_BOARD_ARCHIVE_FILE), 'utf8')).toBe(text)
    const archived = await archiveIfTerminal(repo.root)
    expect(archived?.archived).toBe(true)
    const dir = join(repo.root, archived?.archived === true ? archived.archive_dir : '')
    expect(readFileSync(join(dir, 'milestones', '_board', V1_BOARD_ARCHIVE_FILE), 'utf8')).toBe(text)
  })

  it('running the migration twice is a no-op', async () => {
    quiet()
    const { repo } = await v01Store()
    await rebuildBoardCache(repo.root)
    const once = storeFiles(repo.root)
    const seq = lastEventSeq(boardLogDir(repo.root))
    await rebuildBoardCache(repo.root)
    expect(lastEventSeq(boardLogDir(repo.root))).toBe(seq)
    expect(storeFiles(repo.root)).toEqual(once)
  })
})

describe('the migration is crash-safe (#205)', () => {
  it('a staging directory a crash left before the rename is rebuilt from board.json', async () => {
    quiet()
    const { repo, text } = await v01Store()
    const before = readBoard(repo.root)
    // A complete seed from another migrated store: appended to rather than cleared, the log would run past seq 1.
    const other = await v01Store()
    await rebuildBoardCache(other.repo.root)
    const staging = boardLogMigrationDir(repo.root)
    mkdirSync(staging, { recursive: true })
    writeFileSync(join(staging, 'events.jsonl'), readFileSync(join(boardLogDir(other.repo.root), 'events.jsonl')))
    writeFileSync(join(staging, V1_BOARD_ARCHIVE_FILE), 'partial')
    await rebuildBoardCache(repo.root)
    expect(existsSync(staging)).toBe(false)
    expect(lastEventSeq(boardLogDir(repo.root))).toBe(1)
    expect(projectBoardLog(repo.root).board).toEqual(before)
    expect(readFileSync(join(boardLogDir(repo.root), V1_BOARD_ARCHIVE_FILE), 'utf8')).toBe(text)
  })

  it('a crash after the rename, before board.json was rewritten, is finished from the log without a second write', async () => {
    quiet()
    const { repo, text } = await v01Store()
    await rebuildBoardCache(repo.root)
    const migrated = storeFiles(repo.root)
    const seq = lastEventSeq(boardLogDir(repo.root))
    writeFileSync(boardPath(repo.root), text)
    await rebuildBoardCache(repo.root)
    expect(lastEventSeq(boardLogDir(repo.root))).toBe(seq)
    expect(storeFiles(repo.root)).toEqual(migrated)
  })

  it('board.json restored to the v1 bytes after later writes is a hand edit, not a crashed migration', async () => {
    quiet()
    const { repo, text } = await v01Store()
    await rebuildBoardCache(repo.root)
    await updateBoard(repo.root, draft => {
      draft.review_cycles = 3
    })
    writeFileSync(boardPath(repo.root), text)
    await rebuildBoardCache(repo.root)
    expect(readBoard(repo.root).review_cycles).toBe(2)
  })

  it('a staging directory left beside a log already in place is removed, and the log stands', async () => {
    quiet()
    const { repo } = await v01Store()
    await rebuildBoardCache(repo.root)
    const migrated = storeFiles(repo.root)
    const staging = boardLogMigrationDir(repo.root)
    mkdirSync(staging, { recursive: true })
    writeFileSync(join(staging, V1_BOARD_ARCHIVE_FILE), 'partial')
    await rebuildBoardCache(repo.root)
    expect(existsSync(staging)).toBe(false)
    expect(storeFiles(repo.root)).toEqual(migrated)
  })

  it('a write on a pre-log store archives the v1 board and logs it before the write', async () => {
    quiet()
    const { repo, text } = await v01Store()
    await updateBoard(repo.root, draft => {
      draft.review_cycles = 3
    })
    expect(readFileSync(join(boardLogDir(repo.root), V1_BOARD_ARCHIVE_FILE), 'utf8')).toBe(text)
    const writes = [...readEventLog(boardLogDir(repo.root))].map(event => (event.data as { write: number }).write)
    expect(new Set(writes).size).toBe(2)
    expect(projectBoardLog(repo.root).board?.review_cycles).toBe(3)
  })

  it('an unreadable pre-log board.json is left as it is, with no log', async () => {
    quiet()
    const { repo } = await v01Store()
    writeFileSync(boardPath(repo.root), '{"torn":')
    expect(await failureOf(rebuildBoardCache(repo.root))).toMatchObject({ code: 'INVALID_BOARD' })
    expect(existsSync(boardLogDir(repo.root))).toBe(false)
    expect(readFileSync(boardPath(repo.root), 'utf8')).toBe('{"torn":')
  })
})
