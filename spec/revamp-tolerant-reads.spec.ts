// v0.2 E2.9 (#206) · the tolerant read of #14 (audit F32, design §3.2) for the other persisted files.
//
// Each store below loads when it holds a field this version does not know: the field is dropped,
// and doctor WARNs naming it. A genuinely invalid value is still refused, and the refusal tells the
// invalid value apart from the field it dropped.
// - task packets (`.swarm/task-packets.json`, packet-store.ts loadVerifiedPackets)
// - archived boards (`.swarm/history/<dir>/board.json`, board-store.ts newestArchivedBoard)
// - lessons (`.swarm/lessons.jsonl`, lessons-store.ts readLessons)

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { ErrorClass } from '../shared/errors'
import { readReceiptKey, sha256Hex } from '../supervisor/support'
import type { CswarmError } from '../supervisor/support'
import { boardPath, historyRoot, initBoard, newestArchivedBoard, readBoard } from '../supervisor/board-store'
import { checkArchivedBoard, checkLessons, checkTaskPackets, runDoctor } from '../supervisor/doctor'
import { lessonsPath, readLessons, recordLesson } from '../supervisor/lessons-store'
import { bindingEntryHmac, loadVerifiedPackets } from '../supervisor/packet-store'
import { ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission } from './engine-fixtures'
import { cleanupTemp, expectFailure, expectNames, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

afterEach(() => cleanupTemp())

// Real missions, git and disk I/O under machine load: no assertion is on time.
vi.setConfig({ testTimeout: 120_000 })

/** Entries of a refusal's details that name a field the tolerant read dropped (`<path>: ... (dropped)`). */
const droppedIn = (details: unknown): string[] => (details as string[]).filter(line => line.endsWith('(dropped)')).map(line => line.split(':')[0] as string)
const keptIn = (details: unknown): string[] => (details as string[]).filter(line => !line.endsWith('(dropped)'))

// ---------------------------------------------------------------------------------------------
// Task packets

/** A planned mission (its one task failed, so its packets, receipts and binding stay on disk). */
async function plannedRepo(): Promise<TempRepo> {
  const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
  const transport = new ScriptedTransport({
    orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
    worker: () => ({ outcome: 'FAILED', finalText: 'verify still red' }) as never,
  })
  await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transport)
  return repo
}

function editPackets(repo: TempRepo, edit: (file: { packets: Record<string, unknown>[] } & Record<string, unknown>) => void): void {
  const path = join(repo.root, '.swarm', 'task-packets.json')
  const file = JSON.parse(readFileSync(path, 'utf8')) as { packets: Record<string, unknown>[] } & Record<string, unknown>
  edit(file)
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`)
}

describe('task packets: an unknown field loads, an invalid value is refused (#206)', () => {
  it('a packets file with a field this version does not know, at the top and in a packet, loads every packet; doctor WARNs naming both', async () => {
    const repo = await plannedRepo()
    const board = readBoard(repo.root)
    const before = loadVerifiedPackets(repo.root, board).packets
    editPackets(repo, file => {
      file.writer_note = 'added by a newer supervisor'
      ;(file.packets[0] as Record<string, unknown>).priority_hint = 3
    })
    expect(loadVerifiedPackets(repo.root, board).packets).toEqual(before)
    const check = checkTaskPackets(repo.root)
    expect(check?.status).toBe('WARN')
    expectNames(check?.detail ?? '', '$.writer_note', '$.packets[0].priority_hint')
    expect(runDoctor({ repo: repo.root }).checks.filter(item => item.id === 'task_packets')).toHaveLength(1)
  })

  it('a packet whose known field is invalid is still refused; the refusal names only the invalid value as an error', async () => {
    const repo = await plannedRepo()
    const board = readBoard(repo.root)
    editPackets(repo, file => {
      const packet = file.packets[0] as Record<string, unknown>
      packet.priority_hint = 3
      packet.worker_id = 'not a token'
    })
    const error = (await expectFailure(() => loadVerifiedPackets(repo.root, board), 'INVALID_TASK_PACKETS', ErrorClass.SYSTEMIC)) as CswarmError
    expect(droppedIn(error.details)).toEqual(['$.packets[0].priority_hint'])
    expect(keptIn(error.details).map(line => line.split(':')[0])).toEqual(['$.packets[0].worker_id'])
    // Doctor leaves an invalid file to the loader's refusal.
    expect(checkTaskPackets(repo.root)).toBeUndefined()
  })

  it('a packet a newer writer hashed and signed with its new field is refused naming that field, not as a hand edit', async () => {
    const repo = await plannedRepo()
    const board = readBoard(repo.root)
    let taskId = ''
    editPackets(repo, file => {
      const packet = file.packets[0] as Record<string, unknown>
      packet.priority_hint = 3
      taskId = packet.task_id as string
      // Re-sign the binding as a newer writer would: its packet hash covers the field it added.
      const { receipt_hash: _receipt, ...rest } = packet
      const bindingPath = join(repo.root, '.swarm', 'plan-binding.json')
      const binding = JSON.parse(readFileSync(bindingPath, 'utf8')) as { mission_id: string; plan_generation: number; tasks: Record<string, Record<string, string>> }
      const entry = { ...binding.tasks[taskId], packet_sha256: sha256Hex(canonicalJson(rest)) } as { packet_sha256: string; spec_card_sha256: string; receipt_hash: string }
      binding.tasks[taskId] = { ...entry, hmac: bindingEntryHmac(readReceiptKey(repo.root), binding, taskId, entry) }
      writeFileSync(bindingPath, `${canonicalJson(binding)}\n`)
    })
    const error = (await expectFailure(() => loadVerifiedPackets(repo.root, board), 'MANIFEST_RECEIPT_MISMATCH', ErrorClass.INVARIANT)) as CswarmError
    expectNames(error.message, taskId, '$.packets[0].priority_hint', '/swarm-reset')
    expect(error.message).not.toContain('edited after planning')
  })

  it('the dropped fields are noted on stderr once per file and field, however often the packets are loaded', async () => {
    const repo = await plannedRepo()
    const board = readBoard(repo.root)
    editPackets(repo, file => {
      ;(file.packets[0] as Record<string, unknown>).priority_hint = 3
    })
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      loadVerifiedPackets(repo.root, board)
      loadVerifiedPackets(repo.root, board)
      const notes = stderr.mock.calls.map(call => String(call[0])).filter(line => line.includes('$.packets[0].priority_hint'))
      expect(notes).toHaveLength(1)
      expectNames(notes[0] ?? '', join(repo.root, '.swarm', 'task-packets.json'))
    } finally {
      stderr.mockRestore()
    }
  })

  it('doctor inspects the packets file the loader picks: the kept pair when only it declares the board (#226)', async () => {
    const repo = await plannedRepo()
    const swarm = join(repo.root, '.swarm')
    copyFileSync(join(swarm, 'task-packets.json'), join(swarm, 'task-packets.prev.json'))
    copyFileSync(join(swarm, 'plan-binding.json'), join(swarm, 'plan-binding.prev.json'))
    // A kill between the writer and the board write: the current pair is a generation ahead.
    const bindingPath = join(swarm, 'plan-binding.json')
    const binding = JSON.parse(readFileSync(bindingPath, 'utf8')) as { plan_generation: number }
    writeFileSync(bindingPath, `${canonicalJson({ ...binding, plan_generation: binding.plan_generation + 1 })}\n`)
    const prevPath = join(swarm, 'task-packets.prev.json')
    const prev = JSON.parse(readFileSync(prevPath, 'utf8')) as { packets: Record<string, unknown>[] }
    ;(prev.packets[0] as Record<string, unknown>).priority_hint = 3
    writeFileSync(prevPath, `${JSON.stringify(prev, null, 2)}\n`)
    editPackets(repo, file => {
      file.writer_note = 'only in the pair the board does not point at'
    })
    const check = checkTaskPackets(repo.root)
    expect(check?.status).toBe('WARN')
    expectNames(check?.detail ?? '', '$.packets[0].priority_hint')
    expect(check?.detail).not.toContain('$.writer_note')
  })
})

// ---------------------------------------------------------------------------------------------
// Archived boards

/** A DONE board's JSON, as a terminal run archives it. */
async function doneBoard(): Promise<{ repo: TempRepo; board: Record<string, unknown> }> {
  const repo = repoWith()
  await initBoard({ repoRoot: repo.root, mission: missionOf(anchorOf(['OC-1'], [])), status: 'DONE' })
  return { repo, board: JSON.parse(readFileSync(boardPath(repo.root), 'utf8')) as Record<string, unknown> }
}

function archive(repo: TempRepo, name: string, board: Record<string, unknown>): string {
  const dir = join(historyRoot(repo.root), name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'board.json'), `${JSON.stringify(board, null, 2)}\n`)
  return `.swarm/history/${name}`
}

const withExtraFields = (board: Record<string, unknown>): Record<string, unknown> => {
  const copy = structuredClone(board)
  copy.future_field = { added_by: 'a newer supervisor' }
  ;(copy.mission as Record<string, unknown>).priority_hint = 3
  return copy
}

describe('archived boards: an unknown field loads, an invalid value is skipped (#206)', () => {
  it('the newest archive with fields this version does not know is the one read; doctor WARNs naming them', async () => {
    const { repo, board } = await doneBoard()
    archive(repo, '20260101T000000Z-csv-export-r1', board)
    const newest = archive(repo, '20260201T000000Z-csv-export-r2', withExtraFields(board))
    const read = newestArchivedBoard(repo.root)
    expect(read?.archive_dir).toBe(newest)
    expect(read?.dropped.sort()).toEqual(['$.future_field', '$.mission.priority_hint'])
    expect(Object.keys(read?.board ?? {})).not.toContain('future_field')
    const check = checkArchivedBoard(repo.root)
    expect(check?.status).toBe('WARN')
    expectNames(check?.detail ?? '', newest, '$.future_field', '$.mission.priority_hint')
  })

  it('runDoctor lists exactly one archived_board check when the newest archive loads by dropping a field', async () => {
    const { repo, board } = await doneBoard()
    archive(repo, '20260201T000000Z-csv-export-r2', withExtraFields(board))
    expect(runDoctor({ repo: repo.root }).checks.filter(item => item.id === 'archived_board')).toHaveLength(1)
  })

  it('an archive whose known field is invalid is still skipped, for an older one that only adds a field', async () => {
    const { repo, board } = await doneBoard()
    const older = archive(repo, '20260101T000000Z-csv-export-r1', withExtraFields(board))
    archive(repo, '20260201T000000Z-csv-export-r2', { ...withExtraFields(board), review_cycles: -1 })
    const read = newestArchivedBoard(repo.root)
    expect(read?.archive_dir).toBe(older)
    expect(read?.board.review_cycles).toBe(board.review_cycles)
  })
})

// ---------------------------------------------------------------------------------------------
// Lessons

const NOW = new Date('2026-12-01T00:00:00.000Z')

async function lessonLine(repo: TempRepo): Promise<Record<string, unknown>> {
  await recordLesson(repo.root, { category: 'standards_review', trigger_code: 'STD', edit_targets: ['src/a.js'], template: 'std_tautology', params: {}, mission_id: 'm1', task_id: 'T1' } as never, { now: NOW })
  return JSON.parse(readFileSync(lessonsPath(repo.root), 'utf8').trim()) as Record<string, unknown>
}

describe('lessons: an unknown field loads, an invalid value is refused (#206)', () => {
  it('a line with a field this version does not know is read and injected without it; doctor WARNs naming the line and field', async () => {
    const repo = tempRepo()
    const lesson = await lessonLine(repo)
    writeFileSync(lessonsPath(repo.root), `${JSON.stringify({ ...lesson, weight: 2 })}\n`)
    const read = readLessons(repo.root)
    expect(read).toEqual({ lessons: [lesson], malformed: 0 })
    const check = checkLessons(repo.root)
    expect(check.status).toBe('WARN')
    expectNames(check.detail, '.swarm/lessons.jsonl', '$.weight')
    expect(check.detail).not.toContain('INVALID_REPO_LESSONS')
    // The next recorded lesson rewrites the line without the field.
    await lessonLine(repo)
    expect(Object.keys(JSON.parse(readFileSync(lessonsPath(repo.root), 'utf8').trim()) as object)).not.toContain('weight')
  })

  it('a line whose known field is invalid is still refused, while a line that only adds a field loads', async () => {
    const repo = tempRepo()
    const lesson = await lessonLine(repo)
    const forged = { ...lesson, signature: 'another signature', lesson_id: 'L-00000000', weight: 2 }
    writeFileSync(lessonsPath(repo.root), `${JSON.stringify({ ...lesson, weight: 2 })}\n${JSON.stringify(forged)}\n`)
    expect(readLessons(repo.root)).toEqual({ lessons: [lesson], malformed: 1 })
    const check = checkLessons(repo.root)
    expect(check.status).toBe('WARN')
    // Line 2 alone is invalid; line 1 is only named for its dropped field.
    expect(check.detail).toMatch(/^INVALID_REPO_LESSONS: line 2 /)
    expectNames(check.issues?.join(' ') ?? '', '$.weight')
  })
})
