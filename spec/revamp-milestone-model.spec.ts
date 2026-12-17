// v0.2 E8.1 (#72) · the milestone and ticket model as event-sourced projections (design §3.1, §3.5).
// Every milestone and ticket change is a MILESTONE_* / TICKET_* event in the milestone's kernel log;
// the ledger is rebuilt from the log alone, so it survives a restart and a lost session. Ticket moves
// follow the one ticket table (shared/status.ts). No model, no network.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import { lastEventSeq, openEventLog, readEventLog } from '../supervisor/kernel/log'
import { BOARD_WRITE_KIND, boardWriteParts, project, reduceMilestone } from '../supervisor/kernel/project'
import type { MilestoneState } from '../supervisor/kernel/project'
import { loadMilestone, openMilestoneModel, openMilestoneStore } from '../supervisor/milestone/model'
import type { MilestoneEventSink, TicketImport } from '../supervisor/milestone/model'
import { expectFailure, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function logDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cswarm-milestone-'))
  dirs.push(dir)
  return dir
}

/** A fake clock: each event one second after the last, so replayed `at` fields are fixed. */
function clock(): () => Date {
  let tick = 0
  return () => new Date(Date.UTC(2026, 11, 17, 0, 0, ++tick))
}

const RUN = 'run-72'

function ticket(number: number, extra: Partial<TicketImport> = {}): TicketImport {
  return {
    number,
    title: `ticket ${number}`,
    url: `https://github.com/acme/repo/issues/${number}`,
    body_path: `.swarm/milestones/m1/tickets/${number}.md`,
    acceptance: [`criterion ${number}a`, `criterion ${number}b`],
    deps: [],
    parent: 71,
    epic: 71,
    ...extra,
  }
}

/** An in-memory sink numbering events as the log would. */
function memorySink(): MilestoneEventSink & { events: CswarmEvent[] } {
  const events: CswarmEvent[] = []
  return {
    events,
    append(input) {
      const event = { seq: events.length + 1, at: new Date(Date.UTC(2026, 11, 17, 0, 0, events.length + 1)).toISOString(), run_id: RUN, v: 2, ...input, data: input.data ?? {} } as CswarmEvent
      events.push(event)
      return event
    },
  }
}

describe('ticket lifecycle projection', () => {
  it('folds a full ticket lifecycle into status, attempts, evidence and batch', () => {
    const sink = memorySink()
    const model = openMilestoneModel(sink)
    model.create('m1', 'Long-horizon revamp')
    model.importTicket(ticket(72))
    model.importTicket(ticket(73, { deps: [72] }))
    model.assignBatch([72, 73], 'b1')
    for (const to of ['READY', 'PLANNING', 'RUNNING', 'IN_QUEUE', 'RUNNING', 'QUARANTINED'] as const) model.moveTicket(72, to)
    model.addEvidence(72, { kind: 'verify', ref: 'ledger.tsv:3' })
    // Redrive: QUARANTINED -> READY, planned and run again: a second attempt.
    for (const to of ['READY', 'PLANNING', 'RUNNING', 'IN_QUEUE', 'DONE'] as const) model.moveTicket(72, to)
    model.addEvidence(72, { kind: 'commit', ref: 'abc1234', note: 'merged' })

    const state = model.state() as MilestoneState
    const evidenceAt = sink.events.filter(event => event.kind === 'TICKET_EVIDENCE').map(event => event.at)
    expect(evidenceAt).toHaveLength(2)
    expect(state.status).toBe('PROPOSED')
    expect(Object.keys(state.tickets)).toEqual(['72', '73'])
    expect(state.tickets['72']).toEqual({
      ...ticket(72),
      status: 'DONE',
      attempts: 2,
      evidence: [
        { kind: 'verify', ref: 'ledger.tsv:3', at: evidenceAt[0] },
        { kind: 'commit', ref: 'abc1234', note: 'merged', at: evidenceAt[1] },
      ],
      batch: 'b1',
    })
    expect(state.tickets['73']).toMatchObject({ status: 'PENDING', attempts: 0, deps: [72], evidence: [], batch: 'b1' })
    // The projection over the same events gives the same ledger, and every event got its own key.
    expect(project(sink.events).milestone_state).toEqual(state)
    expect(new Set(sink.events.map(event => event.key)).size).toBe(sink.events.length)
    expect(state.revision).toBe(sink.events.length)
  })

  it('refuses a move the ticket table does not allow, and writes nothing', async () => {
    const sink = memorySink()
    const model = openMilestoneModel(sink)
    model.create('m1', 'Long-horizon revamp')
    model.importTicket(ticket(72))
    const written = sink.events.length
    await expectFailure(() => model.moveTicket(72, 'DONE'), 'INVARIANT', 'INVARIANT')
    await expectFailure(() => model.moveTicket(72, 'RUNNING'), 'INVARIANT', 'INVARIANT')
    await expectFailure(() => model.setStatus('DONE'), 'INVARIANT', 'INVARIANT')
    await expectFailure(() => model.moveTicket(99, 'READY'), 'INVALID_EVENT', 'SYSTEMIC')
    await expectFailure(() => model.importTicket(ticket(74, { deps: [74] })), 'INVALID_EVENT', 'SYSTEMIC')
    await expectFailure(() => model.create('m2', 'again'), 'INVALID_EVENT', 'SYSTEMIC')
    await expectFailure(() => model.assignBatch([72, 99], 'b1'), 'INVALID_EVENT', 'SYSTEMIC')
    expect(sink.events.length).toBe(written)
    expect(model.ticket(99)).toBeUndefined()
    expect(model.ticket(72)?.status).toBe('PENDING')
  })

  it('a re-import refreshes metadata and keeps status, attempts, evidence and batch', () => {
    const model = openMilestoneModel(memorySink())
    model.create('m1', 'Long-horizon revamp')
    model.importTicket(ticket(72))
    model.assignBatch([72], 'b1')
    for (const to of ['READY', 'PLANNING', 'RUNNING'] as const) model.moveTicket(72, to)
    model.addEvidence(72, { kind: 'verify', ref: 'row-1' })
    const again = model.importTicket(ticket(72, { title: 'renamed', acceptance: ['only one'], deps: [70] }))
    expect(again).toMatchObject({ title: 'renamed', acceptance: ['only one'], deps: [70], status: 'RUNNING', attempts: 1, batch: 'b1' })
    expect(again.evidence.map(item => item.ref)).toEqual(['row-1'])
    expect(model.assignBatch([72], null).tickets['72']?.batch).toBeNull()
  })

  it('replay refuses a log out of order: a ticket event before the milestone, or a move from the wrong status', async () => {
    const at = '2026-12-17T00:00:00.000Z'
    const ev = (seq: number, kind: string, data: Record<string, unknown>) => ({ seq, at, run_id: RUN, kind, key: `k:${seq}`, data, v: 2 }) as CswarmEvent
    await expectFailure(() => project([ev(1, 'TICKET_IMPORTED', { ...ticket(72) })]), 'INVALID_EVENT', 'SYSTEMIC')
    const created = ev(1, 'MILESTONE_CREATED', { id: 'm1', title: 'Long-horizon revamp' })
    const imported = ev(2, 'TICKET_IMPORTED', { ...ticket(72) })
    await expectFailure(() => project([created, imported, ev(3, 'TICKET_STATUS', { number: 72, from: 'READY', to: 'PLANNING' })]), 'INVALID_EVENT', 'SYSTEMIC')
    await expectFailure(() => project([created, imported, ev(3, 'TICKET_STATUS', { number: 72, from: 'PENDING', to: 'IN_QUEUE' })]), 'INVARIANT', 'INVARIANT')
    await expectFailure(() => project([created, ev(2, 'MILESTONE_STATUS', { from: 'RUNNING', to: 'APPROVED' })]), 'INVALID_EVENT', 'SYSTEMIC')
  })

  it('is pure: a frozen ledger and event are never changed', () => {
    const sink = memorySink()
    const model = openMilestoneModel(sink)
    model.create('m1', 'Long-horizon revamp')
    model.importTicket(ticket(72))
    const before = deepFreeze(model.state() as MilestoneState)
    const move = deepFreeze({ seq: 9, at: '2026-12-17T01:00:00.000Z', run_id: RUN, kind: 'TICKET_STATUS', key: 'k:9', data: { number: 72, from: 'PENDING', to: 'READY' }, v: 2 } as CswarmEvent)
    const after = reduceMilestone(before, move)
    expect(after.tickets['72']?.status).toBe('READY')
    expect(before.tickets['72']?.status).toBe('PENDING')
  })

  it('a board write after milestone events keeps the ledger in the projection', () => {
    const sink = memorySink()
    const model = openMilestoneModel(sink)
    model.create('m1', 'Long-horizon revamp')
    model.importTicket(ticket(72))
    const seq = sink.events.length + 1
    const parts = boardWriteParts(null, { status: 'RUNNING' })
    const board = parts.map((ops, part) => ({ seq: seq + part, at: '2026-12-17T02:00:00.000Z', run_id: RUN, kind: BOARD_WRITE_KIND, key: `board:${seq}:${part}`, data: { write: seq, part, parts: parts.length, ops }, v: 2 }) as CswarmEvent)
    const state = project([...sink.events, ...board])
    expect(state.board).toEqual({ status: 'RUNNING' })
    expect(state.milestone_state).toEqual(model.state())
  })
})

describe('milestone state survives restarts and session loss', () => {
  it('rebuilds the same ledger from the log alone after the writer closes, and keeps writing after a reopen', () => {
    const dir = logDir()
    const now = clock()
    const first = openMilestoneStore(dir, { runId: RUN, now })
    first.create('m1', 'Long-horizon revamp')
    for (const number of [72, 73, 74]) first.importTicket(ticket(number, number === 72 ? {} : { deps: [72] }))
    first.setStatus('APPROVED')
    first.setStatus('RUNNING')
    first.assignBatch([72, 73], 'b1')
    for (const to of ['READY', 'PLANNING', 'RUNNING'] as const) first.moveTicket(72, to)
    first.addEvidence(72, { kind: 'verify', ref: 'ledger.tsv:1' })
    const before = first.state()
    first.close()

    // Session lost: nothing in memory. The log alone rebuilds it, read-only and through a new writer.
    expect(loadMilestone(dir)).toEqual(before)
    expect(project(readEventLog(dir)).milestone_state).toEqual(before)
    const second = openMilestoneStore(dir, { runId: RUN, now })
    expect(second.state()).toEqual(before)

    second.moveTicket(72, 'IN_QUEUE')
    second.moveTicket(72, 'DONE')
    second.moveTicket(73, 'READY')
    const after = second.state() as MilestoneState
    second.close()
    expect(after.tickets['72']).toMatchObject({ status: 'DONE', attempts: 1, batch: 'b1' })
    expect(after.status).toBe('RUNNING')
    expect(loadMilestone(dir)).toEqual(after)
    const keys = [...readEventLog(dir)].map(event => event.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('a refused move leaves the log untouched, so the next session sees the last good state', async () => {
    const dir = logDir()
    const store = openMilestoneStore(dir, { runId: RUN, now: clock() })
    store.create('m1', 'Long-horizon revamp')
    store.importTicket(ticket(72))
    const seq = lastEventSeq(dir)
    await expectFailure(() => store.moveTicket(72, 'DONE'), 'INVARIANT', 'INVARIANT')
    store.close()
    expect(lastEventSeq(dir)).toBe(seq)
    expect(loadMilestone(dir)?.tickets['72']?.status).toBe('PENDING')
  })

  it('a log holding an illegal move refuses to open, rather than serving a wrong ledger', async () => {
    const dir = logDir()
    const log = openEventLog(dir, { runId: RUN, now: clock() })
    log.append({ kind: 'MILESTONE_CREATED', key: 'milestone:m1:rev:1', data: { id: 'm1', title: 'Long-horizon revamp' } })
    log.append({ kind: 'TICKET_IMPORTED', key: 'milestone:m1:rev:2', data: { ...ticket(72) } })
    log.append({ kind: 'TICKET_STATUS', key: 'milestone:m1:rev:3', data: { number: 72, from: 'PENDING', to: 'DONE' } })
    log.close()
    await expectFailure(() => openMilestoneStore(dir, { runId: RUN }), 'INVARIANT', 'INVARIANT')
    // The writer lock was released: a later open is not refused as ALREADY_RUNNING.
    openEventLog(dir, { runId: RUN }).close()
  })
})

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}
