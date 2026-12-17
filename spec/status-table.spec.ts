// #4 (v0.2 E1.1): the one status and transition table (shared/status.ts). Every (from, to) pair of
// every domain is checked against the table written out below, the board writer refuses an
// illegal move with INVARIANT, a BLOCKED / NEEDS_USER board is no orphan and refuses /swarm-abort,
// and review:check flags a status list kept anywhere else. No model, no network.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  BATCH_STATUSES,
  BOARD_STATUSES,
  MILESTONE_STATUSES,
  StatusTransitionError,
  TASK_STATUSES,
  TICKET_STATUSES,
  canTransition,
  heldAbortHint,
  heldBoardOfPhase,
  isActive,
  isArchivable,
  isResumable,
  isTerminal,
  needsUser,
  statusesOf,
  transition,
} from '../shared/status'
import type { StatusDomain, StatusOf } from '../shared/status'
import { ErrorClass } from '../shared/errors'
import type { BoardStatus } from '../shared/schemas'
import { archiveIfTerminal, initBoard, readBoard, updateBoard } from '../supervisor/board-store'
import { scanStatusLists, staticAudit } from '../supervisor/code-review-check'
import { modStatus } from '../supervisor/mod-bridge'
import { requestAbort } from '../supervisor/swarm-engine'
import { anchorOf, missionOf, repoWith } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, expectFailure, expectNames, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

/** The documented tables, written out independently of shared/status.ts: from -> every legal next status. */
const EXPECTED: { [D in StatusDomain]: Record<string, string[]> } = {
  board: {
    PROPOSED: ['APPROVED', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
    APPROVED: ['RUNNING', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
    RUNNING: ['REVIEWING', 'WAVE_ROLLOVER', 'DONE', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
    REVIEWING: ['RUNNING', 'WAVE_ROLLOVER', 'DONE', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
    WAVE_ROLLOVER: ['RUNNING', 'DONE', 'ABORTING', 'ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
    ABORTING: ['ABORTED', 'FAILED', 'BLOCKED', 'NEEDS_USER'],
    FAILED: ['APPROVED', 'WAVE_ROLLOVER'],
    BLOCKED: ['APPROVED', 'WAVE_ROLLOVER'],
    NEEDS_USER: ['APPROVED'],
    ABORTED: [],
    DONE: [],
  },
  milestone: {
    PROPOSED: ['APPROVED', 'ABORTED'],
    APPROVED: ['RUNNING', 'ABORTED'],
    RUNNING: ['PAUSED', 'NEEDS_USER', 'DONE', 'FAILED', 'ABORTED'],
    PAUSED: ['RUNNING', 'ABORTED'],
    NEEDS_USER: ['RUNNING'],
    FAILED: ['RUNNING'],
    DONE: [],
    ABORTED: [],
  },
  batch: {
    PENDING: ['PLANNING', 'CANCELLED'],
    PLANNING: ['AWAITING_APPROVAL', 'NEEDS_USER', 'CANCELLED'],
    AWAITING_APPROVAL: ['RUNNING', 'PLANNING', 'CANCELLED'],
    RUNNING: ['DONE', 'NEEDS_USER', 'CANCELLED'],
    NEEDS_USER: ['PLANNING', 'CANCELLED'],
    DONE: [],
    CANCELLED: [],
  },
  ticket: {
    PENDING: ['READY', 'SKIPPED'],
    READY: ['PLANNING', 'SKIPPED'],
    PLANNING: ['RUNNING', 'READY', 'NEEDS_USER'],
    RUNNING: ['IN_QUEUE', 'READY', 'QUARANTINED', 'NEEDS_USER'],
    IN_QUEUE: ['DONE', 'RUNNING', 'QUARANTINED'],
    QUARANTINED: ['READY'],
    NEEDS_USER: ['READY'],
    DONE: [],
    SKIPPED: [],
  },
  task: {
    QUEUED: ['READY', 'CANCELLED'],
    READY: ['RUNNING', 'CANCELLED'],
    RUNNING: ['GATED', 'RETRYING', 'REDECOMPOSING', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED'],
    GATED: ['IN_QUEUE', 'RETRYING', 'REDECOMPOSING', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED'],
    IN_QUEUE: ['MERGED', 'RETRYING', 'CANCELLED'],
    RETRYING: ['READY', 'QUARANTINED', 'CANCELLED'],
    REDECOMPOSING: ['CANCELLED', 'QUARANTINED', 'NEEDS_USER'],
    QUARANTINED: ['QUEUED'],
    NEEDS_USER: ['QUEUED'],
    MERGED: [],
    CANCELLED: [],
  },
}

/** The documented predicate sets: terminal, resumable (terminal with a way out), needs-user. */
const EXPECTED_SETS: { [D in StatusDomain]: { terminal: string[]; resumable: string[]; needsUser: string[] } } = {
  board: { terminal: ['DONE', 'FAILED', 'BLOCKED', 'NEEDS_USER', 'ABORTED'], resumable: ['FAILED', 'BLOCKED'], needsUser: ['NEEDS_USER'] },
  milestone: { terminal: ['DONE', 'FAILED', 'NEEDS_USER', 'ABORTED'], resumable: ['FAILED', 'NEEDS_USER'], needsUser: ['NEEDS_USER'] },
  batch: { terminal: ['DONE', 'NEEDS_USER', 'CANCELLED'], resumable: ['NEEDS_USER'], needsUser: ['NEEDS_USER'] },
  ticket: { terminal: ['DONE', 'QUARANTINED', 'NEEDS_USER', 'SKIPPED'], resumable: ['QUARANTINED', 'NEEDS_USER'], needsUser: ['NEEDS_USER'] },
  task: { terminal: ['MERGED', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED'], resumable: ['QUARANTINED', 'NEEDS_USER'], needsUser: ['NEEDS_USER'] },
}

const LISTS: { [D in StatusDomain]: readonly string[] } = {
  board: BOARD_STATUSES,
  milestone: MILESTONE_STATUSES,
  batch: BATCH_STATUSES,
  ticket: TICKET_STATUSES,
  task: TASK_STATUSES,
}

const DOMAINS = Object.keys(EXPECTED) as StatusDomain[]

// #4 (E1.1); named by behaviour and asserted by code and class since #97.
describe('the transition table allows exactly the documented (from, to) pairs', () => {
  for (const domain of DOMAINS) {
    it(`${domain}: the table names exactly the documented statuses`, () => {
      expect([...statusesOf(domain)].sort()).toEqual(Object.keys(EXPECTED[domain]).sort())
      expect([...LISTS[domain]].sort()).toEqual(Object.keys(EXPECTED[domain]).sort())
    })

    const statuses = Object.keys(EXPECTED[domain])
    for (const from of statuses) {
      for (const to of statuses) {
        const legal = from === to || (EXPECTED[domain][from] as string[]).includes(to)
        it(`${domain}: ${from} -> ${to} is ${legal ? 'legal' : 'an INVARIANT'}`, async () => {
          const f = from as StatusOf<typeof domain>
          const t = to as StatusOf<typeof domain>
          expect(canTransition(domain, f, t)).toBe(legal)
          if (legal) {
            expect(transition(domain, f, t)).toBe(to)
          } else {
            const thrown = await expectFailure(() => transition(domain, f, t), 'INVARIANT', ErrorClass.INVARIANT)
            expect(thrown).toBeInstanceOf(StatusTransitionError)
            expect(thrown).toMatchObject({ domain, from, to })
          }
        })
      }
    }

    it(`${domain}: terminal, active, resumable, archivable and needs-user sets`, () => {
      const pick = (predicate: (status: StatusOf<typeof domain>) => boolean) => statuses.filter(status => predicate(status as StatusOf<typeof domain>)).sort()
      const { terminal, resumable, needsUser: asking } = EXPECTED_SETS[domain]
      expect(pick(status => isTerminal(domain, status))).toEqual([...terminal].sort())
      expect(pick(status => isActive(domain, status))).toEqual(statuses.filter(status => !terminal.includes(status)).sort())
      expect(pick(status => isResumable(domain, status))).toEqual([...resumable].sort())
      expect(pick(status => isArchivable(domain, status))).toEqual([...terminal].sort())
      expect(pick(status => needsUser(domain, status))).toEqual([...asking].sort())
    })
  }

  it('a status outside the domain never transitions', () => {
    expect(canTransition('board', 'MERGED' as BoardStatus, 'DONE')).toBe(false)
    expect(() => transition('task', 'QUEUED', 'DONE' as StatusOf<'task'>)).toThrow(StatusTransitionError)
  })
})

describe('a stopped run on screen is held for the person only when its board waits on them', () => {
  it('NEEDS_USER always; BLOCKED only when its board is BLOCKED or NEEDS_USER', () => {
    expect(heldBoardOfPhase('NEEDS_USER', null)).toBe('NEEDS_USER')
    expect(heldBoardOfPhase('BLOCKED', 'BLOCKED')).toBe('BLOCKED')
    expect(heldBoardOfPhase('BLOCKED', 'NEEDS_USER')).toBe('NEEDS_USER')
    expect(heldBoardOfPhase('BLOCKED', 'FAILED')).toBeNull()
    expect(heldBoardOfPhase('BLOCKED', 'ABORTED')).toBeNull()
    expect(heldBoardOfPhase('BLOCKED', null)).toBeNull()
    expect(heldBoardOfPhase('BLOCKED', 'NOT_A_STATUS')).toBeNull()
    expect(heldBoardOfPhase('RUNNING', 'BLOCKED')).toBeNull()
  })
})

const mission = () => missionOf(anchorOf(['OC-1'], []))
const boardAt = async (status: BoardStatus) => {
  const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
  await initBoard({ repoRoot: repo.root, mission: mission(), status })
  return repo
}

describe('the board writer refuses an illegal status move', () => {
  it('DONE -> RUNNING is rejected with INVARIANT and the board stays DONE', async () => {
    const repo = await boardAt('RUNNING')
    await updateBoard(repo.root, draft => {
      draft.status = 'DONE'
    })
    await expectFailure(
      updateBoard(repo.root, draft => {
        draft.status = 'RUNNING'
      }),
      'INVARIANT',
      ErrorClass.INVARIANT,
    )
    expect(readBoard(repo.root).status).toBe('DONE')
  })

  it('a legal move (APPROVED -> RUNNING) and a same-status write still pass', { timeout: 30_000 }, async () => {
    const repo = await boardAt('APPROVED')
    await updateBoard(repo.root, draft => {
      draft.status = 'RUNNING'
    })
    await updateBoard(repo.root, draft => {
      draft.review_cycles = 1
    })
    expect(readBoard(repo.root)).toMatchObject({ status: 'RUNNING', review_cycles: 1 })
  })
})

// Audit F17.
describe('a BLOCKED or NEEDS_USER board is no orphan and refuses abort', () => {
  for (const status of ['BLOCKED', 'NEEDS_USER'] as const) {
    it(`${status}, no supervisor: status is not orphaned (no ORPHAN_RECOVERY on session start)`, async () => {
      const repo = await boardAt(status)
      expect(modStatus(repo.root)).toMatchObject({ hasBoard: true, isOrphaned: false, supervisorAlive: false })
    })

    it(`${status}: requestAbort is refused with a hint and the board keeps its status`, async () => {
      const repo = await boardAt(status)
      const before = readBoard(repo.root)
      const refused = await expectFailure(requestAbort(repo.root), 'ABORT_REFUSED', ErrorClass.PREREQUISITE)
      // The refusal is the hint /swarm-abort shows, and it names the command that archives the run.
      expect(refused).toMatchObject({ headline: heldAbortHint(status, before.mission.mission_id) })
      expectNames(refused.message, before.mission.mission_id, status, '/swarm-reset')
      expect(readBoard(repo.root)).toEqual(before)
    })
  }

  it('control: a RUNNING board with no supervisor is still an orphan', async () => {
    const repo = await boardAt('RUNNING')
    expect(modStatus(repo.root)).toMatchObject({ isOrphaned: true, supervisorAlive: false })
  })

  it('NEEDS_USER is archivable as it is (it was rewritten ABORTED as an orphan before)', async () => {
    const repo = await boardAt('NEEDS_USER')
    expect(await archiveIfTerminal(repo.root)).toMatchObject({ archived: true, status: 'NEEDS_USER', orphaned: false })
  })
})

describe('review:check keeps status lists in shared/status.ts', () => {
  it('flags a literal board-status list elsewhere, waives a marked one, and ignores lists of other names', () => {
    const text = [
      "const ENDED = ['DONE', 'FAILED', 'ABORTED']",
      "// status-list-ok: event types",
      "const WAKE = ['BLOCKED', 'DONE']",
      "const VERDICTS = ['PASS', 'FAIL']",
      "const MIXED = ['DONE', 'NEED_CONTEXT']",
      'const PHASES = new Set(["ORPHAN_RECOVERY", "IDLE"])',
    ].join('\n')
    expect(scanStatusLists('supervisor/x.ts', text).map(finding => [finding.line, finding.check])).toEqual([
      [1, 'status-lists'],
      [6, 'status-lists'],
    ])
    expect(scanStatusLists('shared/status.ts', text)).toEqual([])
  })

  it('the repository has no status list outside shared/status.ts', () => {
    const row = staticAudit(PLUGIN_ROOT).rows.find(item => item.label === 'Status lists only in shared/status.ts')
    expect(row?.findings).toEqual([])
  })
})
