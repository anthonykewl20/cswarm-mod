// v0.2 E2.2 (#10) · projections rebuilt from the event log (design §3.1, §3.2).
//
// - The legacy board view replayed from the log is byte-identical to the board.json board-store
//   wrote, after every write of a real board history.
// - Deleting every cache file (board.json, milestone.json) and replaying yields byte-identical files.
// - A crash between a logged write and its files is served from the log, not the stale file.
// - Reducers are pure: frozen inputs, and project.ts imports only pure shared/ code.
// - Property: projection(events) is the same from any snapshot point, through a JSON round trip.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { CswarmEvent } from '../shared/events'
import { anchorHashPreimage } from '../shared/schemas'
import type { AgentTokenLedgerEntry, BoardState, MissionPacket, OutcomeAnchor, TaskProgressRecord } from '../shared/schemas'
import {
  archiveTerminalBoard,
  boardExists,
  boardLockPath,
  boardLogDir,
  boardPath,
  initBoard,
  projectionCachePath,
  readBoard,
  rebuildBoardCache,
  updateBoard,
  upsertLedgerEntry,
  withBoardLock,
  writeBoardAtomic,
} from '../supervisor/board-store'
import { lastEventSeq, openEventLog, readEventLog } from '../supervisor/kernel/log'
import * as projectModule from '../supervisor/kernel/project'
import { applyOps, BOARD_WRITE_KIND, boardFileText, boardWriteParts, diffJson, project, reduce } from '../supervisor/kernel/project'
import type { BoardOp, Json, JsonObject, ProjectionState } from '../supervisor/kernel/project'
import { SwarmEngine } from '../supervisor/swarm-engine'
import { sha256Hex } from '../supervisor/support'
import { ScriptedTransport } from './engine-fixtures'
import { cleanupTemp, expectFailure, PLUGIN_ROOT, tempRepo } from './helpers'

// board-store's diff can be made to lie, to prove its bytes self-check catches it.
const sabotage = vi.hoisted(() => ({ on: false }))
vi.mock('../supervisor/kernel/project', async importOriginal => {
  const actual = await importOriginal<typeof projectModule>()
  return {
    ...actual,
    boardWriteParts: (...args: Parameters<typeof actual.boardWriteParts>): BoardOp[][] => {
      const parts = actual.boardWriteParts(...args)
      if (!sabotage.on || args[0] === null || parts.length === 0) return parts
      return [[...(parts[0] as BoardOp[]), ['set', ['sabotaged'], true]], ...parts.slice(1)]
    },
  }
})

afterEach(() => {
  sabotage.on = false
  vi.restoreAllMocks()
  cleanupTemp()
})

// Real disk I/O and git under machine load: no assertion is on time.
vi.setConfig({ testTimeout: 60_000 })

// ---------------------------------------------------------------------------------------------
// Fixtures

function anchor(): OutcomeAnchor {
  const body = {
    final_outcome_summary: 'Users can export any report as a valid CSV file',
    must_be_true: [{ id: 'OC-1', assertion: 'Every report downloads as CSV with a header row' }],
    must_not_break: [{ id: 'INV-1', invariant: 'Existing JSON export output is unchanged' }],
    proof_contract: [{ id: 'PR-1', type: 'automated_test' as const, cmd: 'npm test -- csv', expected: 'CSV suite passes' }],
  }
  return { anchor_hash: sha256Hex(anchorHashPreimage(body)), ...body }
}

function mission(): MissionPacket {
  return {
    mission_id: 'csv-export',
    goal: 'Add CSV export to every report',
    scope: ['src'],
    non_goals: ['PDF export'],
    constraints: ['No new dependencies'],
    acceptance: ['CSV opens in a spreadsheet'],
    open_questions: [],
    outcome_anchor: anchor(),
  }
}

function task(id: string, wave = 1): TaskProgressRecord {
  return {
    task_id: id,
    title: `Build the ${id} slice of CSV export`,
    wave,
    worker_id: `w${wave}-${id}`,
    tier: 'sonnet',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: [],
    measured_initial_tokens: 1_000,
    status: 'QUEUED',
    current_action: '',
    turn: 0,
    max_turns: 8,
    step_context_tokens: 0,
    peak_step_context_tokens: 0,
  }
}

function ledgerEntry(id: string, fresh: number): AgentTokenLedgerEntry {
  return {
    agent_run_id: id,
    role: 'scout',
    wave: 0,
    task_title: 'Scout the export code',
    tier: 'scout',
    primary_model: 'claude-haiku-5-5',
    turns_completed: 1,
    max_turns: 2,
    peak_step_context_tokens: 5_000,
    soft_cap: 40_000,
    hard_cap: 40_000,
    cap_status: 'OK',
    fresh_input_tokens: fresh,
    cache_read_input_tokens: 4_000,
    cache_creation_input_tokens: 900,
    output_tokens: 200,
    total_tokens: fresh + 5_100,
    accounting_source: 'RECONCILED_MODEL_USAGE',
    lifecycle_status: 'DONE',
    started_at: '2026-12-17T10:00:00Z',
    finished_at: '2026-12-17T10:00:30Z',
  }
}

const boardBytes = (root: string): string => readFileSync(boardPath(root), 'utf8')
const replayedBoardText = (root: string): string => {
  const { board } = project(readEventLog(boardLogDir(root)))
  expect(board).not.toBeNull()
  return boardFileText(board as JsonObject)
}

/** A board history through board-store: each step is one write; after each, the log's projection must equal board.json. */
async function boardHistory(root: string, afterEach: (step: number) => void): Promise<void> {
  const at = (minute: number) => ({ now: new Date(Date.UTC(2026, 11, 17, 10, minute)) })
  await initBoard({ repoRoot: root, mission: mission(), now: at(0).now, run_id: 'r20261217T100000Z-abc123' })
  afterEach(0)
  const steps: ((draft: BoardState) => void)[] = [
    draft => {
      draft.waves = [{ wave_number: 1, phase: 'QUEUED', task_ids: ['T1', 'T2'], review_cycles: 0, reviewer_id: 'r1' }]
      draft.total_waves = 1
      draft.tasks = { T1: task('T1'), T2: task('T2') }
    },
    draft => {
      draft.status = 'RUNNING'
      draft.wave_number = 1
      draft.tasks.T1!.status = 'ACTIVE'
      draft.tasks.T1!.current_action = 'editing src/csv.ts'
    },
    draft => {
      draft.escalation = { at: '2026-12-17T10:03:00.000Z', reason: 'waiting on a slot' }
      draft.decisions.push({ at: '2026-12-17T10:03:00.000Z', by: 'supervisor', decision: 'run T2 after T1' })
    },
    draft => {
      delete draft.escalation
      draft.tasks.T1!.status = 'DONE'
      draft.tasks.T1!.current_action = ''
      draft.completed_commits.push('a'.repeat(40))
    },
    // Key order changes: the whole tasks map is rebuilt in another order.
    draft => {
      draft.tasks = { T2: { ...draft.tasks.T2!, status: 'ACTIVE' }, T1: draft.tasks.T1! }
    },
    draft => {
      draft.decisions = []
      draft.review_cycles = 1
    },
  ]
  for (const [i, step] of steps.entries()) {
    await updateBoard(root, step, at(i + 1))
    afterEach(i + 1)
  }
  await upsertLedgerEntry(root, ledgerEntry('worker-1', 100), at(10))
  afterEach(steps.length + 1)
  await upsertLedgerEntry(root, ledgerEntry('worker-1', 250), at(11))
  afterEach(steps.length + 2)
}

// ---------------------------------------------------------------------------------------------
// The legacy board view, through board-store

describe('legacy board view: board-store writes, the log replays', () => {
  it('replays to the very bytes of board.json after every write of a board history', async () => {
    const repo = tempRepo()
    const checked: number[] = []
    await boardHistory(repo.root, step => {
      expect(replayedBoardText(repo.root), `step ${step}`).toBe(boardBytes(repo.root))
      checked.push(step)
    })
    expect(checked).toHaveLength(9)
    // Every write is one BOARD_WRITE group; only the first one sets the board whole.
    const events = [...readEventLog(boardLogDir(repo.root))]
    expect(events.map(event => event.kind)).toEqual(Array(9).fill(BOARD_WRITE_KIND))
    const wholeSets = events.filter(event => (event.data.ops as unknown[][]).some(op => op[0] === 'set' && (op[1] as unknown[]).length === 0))
    expect(wholeSets.map(event => event.seq)).toEqual([1])
  })

  it('rebuilds byte-identical board.json and milestone.json after every cache file is deleted', async () => {
    const repo = tempRepo()
    await boardHistory(repo.root, () => undefined)
    const board = boardBytes(repo.root)
    const cache = readFileSync(projectionCachePath(repo.root), 'utf8')
    const before = readBoard(repo.root)
    rmSync(boardPath(repo.root))
    rmSync(projectionCachePath(repo.root))
    // The read path needs no cache: it replays the log.
    expect(boardExists(repo.root)).toBe(true)
    expect(readBoard(repo.root)).toEqual(before)
    await rebuildBoardCache(repo.root)
    expect(boardBytes(repo.root)).toBe(board)
    expect(readFileSync(projectionCachePath(repo.root), 'utf8')).toBe(cache)
    const views = JSON.parse(cache) as { seq: number; tasks: Record<string, { status: string }>; batch: { task_ids: string[] } }
    expect(views.seq).toBe(9)
    expect(views.batch.task_ids).toEqual(['T2', 'T1'])
    expect(views.tasks.T2?.status).toBe('ACTIVE')
  })

  it('serves a write logged before a crash from the log, not the stale board.json', async () => {
    const repo = tempRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    const staleBoard = boardBytes(repo.root)
    const staleCache = readFileSync(projectionCachePath(repo.root), 'utf8')
    await updateBoard(repo.root, draft => void (draft.review_cycles = 3))
    // The crash: the BOARD_WRITE is fsynced, board.json and milestone.json still hold the old board.
    writeFileSync(boardPath(repo.root), staleBoard)
    writeFileSync(projectionCachePath(repo.root), staleCache)
    expect(readBoard(repo.root).review_cycles).toBe(3)
    // The next write builds on the logged board, and the files catch up.
    await updateBoard(repo.root, draft => void (draft.deterministic_zero_token_steps += 1))
    const after = readBoard(repo.root)
    expect([after.review_cycles, after.deterministic_zero_token_steps]).toEqual([3, 1])
    expect(replayedBoardText(repo.root)).toBe(boardBytes(repo.root))
  })

  it('still judges a hand edit of board.json, and logs the edited board whole on the next write', async () => {
    const repo = tempRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    const tampered = JSON.parse(boardBytes(repo.root)) as BoardState
    tampered.outcome_anchor = { ...tampered.outcome_anchor, final_outcome_summary: 'Something else entirely' }
    tampered.mission.outcome_anchor = tampered.outcome_anchor
    writeFileSync(boardPath(repo.root), JSON.stringify(tampered))
    await expectFailure(() => readBoard(repo.root), 'ANCHOR_HASH_TAMPERED', ErrorClass.INVARIANT)

    const edited = JSON.parse(readReplayed(repo.root)) as BoardState
    edited.review_cycles = 7
    writeFileSync(boardPath(repo.root), JSON.stringify(edited))
    expect(readBoard(repo.root).review_cycles).toBe(7)
    await updateBoard(repo.root, draft => void (draft.deterministic_zero_token_steps = 2))
    expect(replayedBoardText(repo.root)).toBe(boardBytes(repo.root))
    const last = [...readEventLog(boardLogDir(repo.root))].at(-1) as CswarmEvent
    expect((last.data.ops as unknown[][])[0]?.slice(0, 2)).toEqual(['set', []])
  })

  it('moves the log with the archived run, so the next mission starts with no board', async () => {
    const repo = tempRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    await updateBoard(repo.root, draft => void (draft.status = 'ABORTED'))
    const archived = await archiveTerminalBoard(repo.root)
    expect(archived.archived && archived.moved).toContain('milestones/_board/')
    expect(existsSync(boardLogDir(repo.root))).toBe(false)
    expect(boardExists(repo.root)).toBe(false)
    const dir = join(repo.root, archived.archived ? archived.archive_dir : 'missing')
    const replayed = project(readEventLog(join(dir, 'milestones', '_board')))
    expect(boardFileText(replayed.board as JsonObject)).toBe(readFileSync(join(dir, 'board.json'), 'utf8'))
  })
})

const cacheSeq = (root: string): number => (JSON.parse(readFileSync(projectionCachePath(root), 'utf8')) as { seq: number }).seq

/** initBoard, then one more write whose board.json and milestone.json a crash lost: the files hold the board before it. */
async function crashAfterLoggedWrite(root: string, change: (draft: BoardState) => void): Promise<void> {
  await initBoard({ repoRoot: root, mission: mission() })
  const staleBoard = boardBytes(root)
  const staleCache = readFileSync(projectionCachePath(root), 'utf8')
  await updateBoard(root, change)
  writeFileSync(boardPath(root), staleBoard)
  writeFileSync(projectionCachePath(root), staleCache)
}

describe('stale cache files are healed', () => {
  it('archiving after a crash archives the board the log replays, not the stale board.json', async () => {
    const repo = tempRepo()
    await crashAfterLoggedWrite(repo.root, draft => void (draft.status = 'ABORTED'))
    const archived = await archiveTerminalBoard(repo.root)
    const dir = join(repo.root, archived.archived ? archived.archive_dir : 'missing')
    const replayed = project(readEventLog(join(dir, 'milestones', '_board')))
    const archivedBoard = readFileSync(join(dir, 'board.json'), 'utf8')
    expect(archivedBoard).toBe(boardFileText(replayed.board as JsonObject))
    expect((JSON.parse(archivedBoard) as BoardState).status).toBe('ABORTED')
  })

  it('a supervisor starting over a dead supervisor\'s lock rewrites the files from the log first', async () => {
    const repo = tempRepo()
    await crashAfterLoggedWrite(repo.root, draft => void (draft.status = 'ABORTED'))
    // The crashed supervisor's lock is still on disk, so no read can heal the files on its own.
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid as number
    writeFileSync(boardLockPath(repo.root), `${JSON.stringify({ pid: deadPid, token: 'd'.repeat(32), acquired_at_ms: 0 })}\n`)
    expect(readBoard(repo.root).status).toBe('ABORTED')
    expect(cacheSeq(repo.root)).toBe(1)
    await expect(new SwarmEngine({ repoRoot: repo.root, transport: new ScriptedTransport({}) }).runFromBoard()).rejects.toMatchObject({ code: 'BOARD_NOT_PLANNED' })
    expect(boardBytes(repo.root)).toBe(replayedBoardText(repo.root))
    expect(cacheSeq(repo.root)).toBe(lastEventSeq(boardLogDir(repo.root)))
  })

  it('one read of a stale cache heals it, so the next read uses the cache instead of replaying', async () => {
    const repo = tempRepo()
    await crashAfterLoggedWrite(repo.root, draft => void (draft.review_cycles = 3))
    expect(cacheSeq(repo.root)).toBe(1)
    expect(readBoard(repo.root).review_cycles).toBe(3)
    expect(cacheSeq(repo.root)).toBe(2)
    expect(boardBytes(repo.root)).toBe(replayedBoardText(repo.root))
  })

  it('a cache file that cannot be written is reported on stderr, not swallowed', async () => {
    const repo = tempRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    rmSync(projectionCachePath(repo.root))
    mkdirSync(projectionCachePath(repo.root))
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    await updateBoard(repo.root, draft => void (draft.review_cycles = 2))
    const lines = stderr.mock.calls.map(call => String(call[0]))
    expect(lines.filter(line => line.includes(projectionCachePath(repo.root)))).toHaveLength(1)
    expect(readBoard(repo.root).review_cycles).toBe(2)
  })
})

describe('board-store write and read edges', () => {
  it('a log that holds no complete board falls back to board.json', async () => {
    const repo = tempRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    const before = boardBytes(repo.root)
    rmSync(boardLogDir(repo.root), { recursive: true })
    const log = openEventLog(boardLogDir(repo.root), { runId: 'run-1' })
    log.append({ kind: 'DECISION', key: 'decision:1', data: { topic: 't', choice: 'c' } })
    log.close()
    expect(boardExists(repo.root)).toBe(true)
    expect(boardFileText(readBoard(repo.root) as unknown as JsonObject)).toBe(before)
  })

  it('logs the board whole when its diff would not rebuild the very bytes of board.json', async () => {
    const repo = tempRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    sabotage.on = true
    await updateBoard(repo.root, draft => void (draft.review_cycles = 4))
    sabotage.on = false
    expect(replayedBoardText(repo.root)).toBe(boardBytes(repo.root))
    const last = [...readEventLog(boardLogDir(repo.root))].at(-1) as CswarmEvent
    expect((last.data.ops as unknown[][]).map(op => op.slice(0, 2))).toEqual([['set', []]])
  })

  it('a write that changes nothing appends nothing to the log', async () => {
    const repo = tempRepo()
    await initBoard({ repoRoot: repo.root, mission: mission() })
    const seq = lastEventSeq(boardLogDir(repo.root))
    await withBoardLock(repo.root, () => writeBoardAtomic(repo.root, readBoard(repo.root)))
    expect(lastEventSeq(boardLogDir(repo.root))).toBe(seq)
  })
})

function readReplayed(root: string): string {
  return replayedBoardText(root)
}

// ---------------------------------------------------------------------------------------------
// Pure reducers

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

let clock = 0
function event(seq: number, kind: string, data: Record<string, unknown>): CswarmEvent {
  clock += 1
  return { seq, at: new Date(Date.UTC(2026, 11, 17, 0, 0, clock)).toISOString(), run_id: 'run-1', kind, key: `k:${seq}`, data, v: 2 } as CswarmEvent
}

/** The events of one write from `base` to `next`, numbered from `seq`. */
function writeEvents(seq: number, base: JsonObject | null, next: JsonObject, budget?: number): CswarmEvent[] {
  const parts = boardWriteParts(base, next, budget)
  return parts.map((ops, part) => event(seq + part, BOARD_WRITE_KIND, { write: seq, part, parts: parts.length, ops }))
}

describe('reducers are pure', () => {
  it('imports nothing but pure shared/ code (no fs, no git, no supervisor module)', () => {
    const source = readFileSync(join(PLUGIN_ROOT, 'supervisor', 'kernel', 'project.ts'), 'utf8')
    const specifiers = [...source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map(match => match[1])
    expect(specifiers.length).toBeGreaterThan(0)
    expect(specifiers.filter(specifier => !specifier!.startsWith('../../shared/'))).toEqual([])
  })

  it('never mutates the state or the event it reduces, and gives the same state twice', () => {
    const a: JsonObject = { status: 'RUNNING', tasks: { T1: { status: 'ACTIVE' } }, ledger: [1, 2, 3] }
    const b: JsonObject = { status: 'RUNNING', tasks: { T1: { status: 'DONE' }, T2: { status: 'QUEUED' } }, ledger: [1, 2] }
    const first = deepFreeze(project(writeEvents(1, null, a)))
    const second = deepFreeze(writeEvents(2, a, b))
    const once = project(second, first)
    const twice = project(second, first)
    expect(once).toEqual(twice)
    expect(boardFileText(once.board as JsonObject)).toBe(boardFileText(b))
    expect(boardFileText(first.board as JsonObject)).toBe(boardFileText(a))
  })

  it('applies a group only when its last part is read; a group cut by a crash leaves the board before it', () => {
    const a: JsonObject = { n: 1, items: [] }
    const big: JsonObject = { n: 2, items: Array.from({ length: 30 }, (_, i) => ({ id: `item-${i}`, text: 'x'.repeat(40) })) }
    const group = writeEvents(2, a, big, 400)
    expect(group.length).toBeGreaterThan(2)
    const cut = project([...writeEvents(1, null, a), ...group.slice(0, -1)])
    expect(cut.board).toEqual(a)
    expect(cut.pending).not.toBeNull()
    const whole = project([...writeEvents(1, null, a), ...group])
    expect(boardFileText(whole.board as JsonObject)).toBe(boardFileText(big))
    // After the crash the writer logs the board whole; the cut group is dropped.
    const resumed = project([...writeEvents(1, null, a), ...group.slice(0, -1), ...writeEvents(2 + group.length, null, { n: 3 })])
    expect([resumed.board, resumed.pending]).toEqual([{ n: 3 }, null])
  })

  it('refuses a malformed board op as INVALID_EVENT', () => {
    const state = project(writeEvents(1, null, { n: 1 }))
    expect(() => reduce(state, event(2, BOARD_WRITE_KIND, { write: 2, part: 0, parts: 1, ops: [['del', ['n', 0]]] }))).toThrow(expect.objectContaining({ code: 'INVALID_EVENT' }))
    expect(() => reduce(state, event(2, BOARD_WRITE_KIND, { write: 2, part: 0, parts: 1, ops: [['move', ['n']]] }))).toThrow(expect.objectContaining({ code: 'INVALID_EVENT' }))
  })
})

// ---------------------------------------------------------------------------------------------
// Properties over seeded random histories

function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const KEYS = ['a', 'b', 'c', 'tasks', 'ledger', '__proto__', '7', '12', 'status']

function randomValue(rand: () => number, depth: number): Json {
  const pick = rand()
  if (depth > 2 || pick < 0.4) return [null, true, false, Math.floor(rand() * 1000) - 500, 0.5, `s${Math.floor(rand() * 50)}`, 'é ☃ "q"'][Math.floor(rand() * 7)] as Json
  if (pick < 0.7) return Array.from({ length: Math.floor(rand() * 4) }, () => randomValue(rand, depth + 1))
  const object: JsonObject = {}
  for (let i = Math.floor(rand() * 4); i > 0; i--) Object.defineProperty(object, KEYS[Math.floor(rand() * KEYS.length)]!, { value: randomValue(rand, depth + 1), enumerable: true, writable: true, configurable: true })
  return object
}

/** A random change: set, delete, push, truncate, reorder keys, or nest. Returns a new document (JSON round trip). */
function mutate(doc: JsonObject, rand: () => number): JsonObject {
  const copy = JSON.parse(JSON.stringify(doc)) as JsonObject
  const containers: (JsonObject | Json[])[] = [copy]
  const walk = (value: Json) => {
    if (typeof value === 'object' && value !== null) {
      containers.push(value as JsonObject | Json[])
      for (const child of Object.values(value)) walk(child as Json)
    }
  }
  for (const value of Object.values(copy)) walk(value)
  const target = containers[Math.floor(rand() * containers.length)]!
  const action = rand()
  if (Array.isArray(target)) {
    if (action < 0.4) target.push(randomValue(rand, 1))
    else if (action < 0.6) target.length = Math.floor(target.length / 2)
    else if (target.length > 0) target[Math.floor(rand() * target.length)] = randomValue(rand, 1)
    else target.push(randomValue(rand, 1))
    return copy
  }
  const keys = Object.keys(target)
  if (action < 0.35) Object.defineProperty(target, KEYS[Math.floor(rand() * KEYS.length)]!, { value: randomValue(rand, 1), enumerable: true, writable: true, configurable: true })
  else if (action < 0.55 && keys.length > 0) delete target[keys[Math.floor(rand() * keys.length)]!]
  else if (action < 0.75 && keys.length > 1) {
    const entries = Object.entries(target)
    for (const key of keys) delete target[key]
    for (const [key, value] of entries.reverse()) Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  } else if (keys.length > 0) target[keys[Math.floor(rand() * keys.length)]!] = randomValue(rand, 1)
  return copy
}

/** A random log: board writes (some multi-part, some whole, some cut by a crash) between other kinds. */
function randomHistory(seed: number): { events: CswarmEvent[]; finalBoard: JsonObject } {
  const rand = prng(seed)
  const events: CswarmEvent[] = []
  let committed: JsonObject = { status: 'APPROVED', tasks: {}, ledger: [] }
  events.push(...writeEvents(1, null, committed))
  for (let step = 0; step < 40; step++) {
    const seq = events.length + 1
    const roll = rand()
    if (roll < 0.15) {
      events.push(event(seq, 'DECISION', { topic: `t${step}`, choice: 'c' }))
      continue
    }
    const next = mutate(committed, rand)
    const budget = rand() < 0.3 ? 120 : undefined
    if (roll < 0.25) {
      // A crash mid-group: its last part never reached the log. The next write logs the board whole.
      const group = writeEvents(seq, committed, next, 120)
      if (group.length > 1) {
        events.push(...group.slice(0, -1))
        const after = mutate(committed, rand)
        events.push(...writeEvents(events.length + 1, null, after))
        committed = after
        continue
      }
    }
    events.push(...writeEvents(seq, rand() < 0.1 ? null : committed, next, budget))
    committed = next
  }
  return { events, finalBoard: committed }
}

const roundTrip = (state: ProjectionState): ProjectionState => JSON.parse(JSON.stringify(state)) as ProjectionState

describe('properties', () => {
  it('diff then apply rebuilds the exact bytes, key order included', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed)
      const before = randomValue(rand, 0)
      let after = before
      for (let i = 0; i < 5; i++) after = (mutate({ root: after }, rand).root ?? null) as Json
      const ops = diffJson(before, after)
      expect(JSON.stringify(applyOps(before, ops)), `seed ${seed}`).toBe(JSON.stringify(after))
    }
  })

  it('replays every random history to its last committed board', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { events, finalBoard } = randomHistory(seed)
      expect(boardFileText(project(events).board as JsonObject), `seed ${seed}`).toBe(boardFileText(finalBoard))
    }
  })

  it('projection(events) is independent of the snapshot point', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const { events } = randomHistory(seed)
      const whole = project(events)
      for (let k = 0; k <= events.length; k++) {
        const snapshot = roundTrip(project(events.slice(0, k)))
        const resumed = project(events.slice(k), snapshot)
        expect(JSON.stringify(resumed), `seed ${seed} snapshot at ${k}`).toBe(JSON.stringify(whole))
      }
      // A snapshot taken past some events skips them when the log is replayed from its start.
      expect(JSON.stringify(project(events, roundTrip(whole)))).toBe(JSON.stringify(whole))
    }
  })
})
