// v0.2 E8.1 (#72) · the milestone and ticket model (design §3.1, §3.5): the durable ticket ledger.
//
// Progress across batches used to live only in Main Chat context, erased by compaction or /clear.
// Here every change to a milestone or a ticket is one MILESTONE_* / TICKET_* event in the
// milestone's kernel log (`.swarm/milestones/<id>/`), and the ledger is nothing but those events
// folded by the projection's `reduceMilestone` (supervisor/kernel/project.ts). A restart, a lost
// session or a deleted cache rebuilds it exactly by replaying the log.
//
// A change is planned first: the event is folded by the same reducer the projection replays it
// with, so a move the shared/status.ts table refuses (INVARIANT) or a malformed record
// (INVALID_EVENT) throws before anything is written. Only then is it appended and kept.

import type { CswarmEvent } from '../../shared/events'
import type { MilestoneStatus, TicketStatus } from '../../shared/status'
import { openEventLog, readEventLog } from '../kernel/log'
import type { AppendInput, EventLogOptions } from '../kernel/log'
import {
  isMilestoneKind,
  MILESTONE_CREATED_KIND,
  MILESTONE_STATUS_KIND,
  reduceMilestone,
  TICKET_BATCHED_KIND,
  TICKET_EVIDENCE_KIND,
  TICKET_IMPORTED_KIND,
  TICKET_STATUS_KIND,
} from '../kernel/project'
import type { MilestoneState, TicketHints, TicketRecord } from '../kernel/project'

export type { MilestoneState, TicketEvidence, TicketHints, TicketRecord } from '../kernel/project'

/** Where events are written: the kernel event log (`EventLog`) implements it. */
export type MilestoneEventSink = { append(input: AppendInput): CswarmEvent }

/** A ticket as imported (GitHub through Main Chat): its status, attempts, evidence and batch are the ledger's. */
export type TicketImport = {
  number: number
  title: string
  url: string
  body_path: string
  acceptance?: string[]
  deps?: number[]
  parent?: number | null
  epic?: number | null
  /** The batcher's predicted files and size (#190, supervisor/milestone/hints.ts). */
  hints?: TicketHints
}

export type MilestoneModel = {
  /** The ledger, or null before `create`. A copy: changing it changes nothing. */
  state(): MilestoneState | null
  /** One ticket (a copy), or undefined when it was never imported. */
  ticket(number: number): TicketRecord | undefined
  create(id: string, title: string): MilestoneState
  setStatus(to: MilestoneStatus, reason?: string): MilestoneState
  /** Adds a ticket PENDING, or refreshes a known ticket's metadata (status, attempts, evidence and batch kept). */
  importTicket(ticket: TicketImport): TicketRecord
  /** Moves a ticket on the shared ticket table; PLANNING -> RUNNING counts an attempt. */
  moveTicket(number: number, to: TicketStatus, reason?: string): TicketRecord
  addEvidence(number: number, evidence: { kind: string; ref: string; note?: string }): TicketRecord
  /** Puts tickets in a batch, or takes them out of one (null). */
  assignBatch(numbers: number[], batch: string | null): MilestoneState
}

/** The idempotency key of the ledger's n-th event (1: MILESTONE_CREATED). */
export function milestoneEventKey(id: string, revision: number): string {
  return `milestone:${id}:rev:${revision}`
}

function copyState(state: MilestoneState): MilestoneState {
  return JSON.parse(JSON.stringify(state)) as MilestoneState
}

/** The ledger the log's milestone events fold to; any other kind is skipped. Throws as `reduceMilestone` does. */
export function replayMilestone(events: Iterable<CswarmEvent>): MilestoneState | null {
  let state: MilestoneState | null = null
  for (const event of events) if (isMilestoneKind(event.kind)) state = reduceMilestone(state, event)
  return state
}

/** Reads the milestone log in `dir` (lock-free) and rebuilds the ledger from it alone. */
export function loadMilestone(dir: string): MilestoneState | null {
  return replayMilestone(readEventLog(dir))
}

/** What a milestone path holds, as `milestoneAt` reads it. */
export type MilestoneAt = 'imported' | 'unreadable' | 'none'

/**
 * v0.2 E8.10 (#191), shared with E8.11 (#198): `dir` (`.swarm/milestones/<id>`) holds an imported
 * milestone when its kernel log has a MILESTONE_CREATED event. A missing, empty or wholly malformed
 * log (the reader skips unreadable lines) is no milestone (`'none'`); a log that cannot be read at all
 * is `'unreadable'`, which every caller refuses: the store it guards cannot be restored once replaced.
 */
export function milestoneAt(dir: string): MilestoneAt {
  try {
    for (const event of readEventLog(dir)) if (event.kind === MILESTONE_CREATED_KIND) return 'imported'
    return 'none'
  } catch {
    return 'unreadable'
  }
}

/**
 * Opens the model over a sink. `history` is the log's events so far (e.g. `readEventLog(dir)`):
 * its milestone events are replayed, and a log holding an illegal move throws.
 */
export function openMilestoneModel(sink: MilestoneEventSink, history: Iterable<CswarmEvent> = []): MilestoneModel {
  let current = replayMilestone(history)

  const write = (kind: string, data: Record<string, unknown>): MilestoneState => {
    const plain = JSON.parse(JSON.stringify(data)) as Record<string, unknown>
    const revision = (current?.revision ?? 0) + 1
    const id = kind === MILESTONE_CREATED_KIND ? String(plain.id) : (current?.id ?? '')
    const key = milestoneEventKey(id, revision)
    // Planned with the projection's own reducer: a refused change throws before it is written.
    reduceMilestone(current, { seq: 1, at: new Date(0).toISOString(), run_id: 'plan', kind, key, data: plain, v: 2 } as CswarmEvent)
    const event = sink.append({ kind, key, data: plain })
    current = reduceMilestone(current, event)
    return current
  }
  const ticketCopy = (number: number): TicketRecord | undefined => {
    const key = String(number)
    if (current === null || !Object.prototype.hasOwnProperty.call(current.tickets, key)) return undefined
    return copyState(current).tickets[key]
  }
  const withReason = (reason: string | undefined): Record<string, unknown> => (reason === undefined ? {} : { reason })

  return {
    state: () => (current === null ? null : copyState(current)),
    ticket: ticketCopy,
    create: (id, title) => copyState(write(MILESTONE_CREATED_KIND, { id, title })),
    setStatus: (to, reason) => copyState(write(MILESTONE_STATUS_KIND, { from: current?.status ?? null, to, ...withReason(reason) })),
    importTicket(ticket) {
      write(TICKET_IMPORTED_KIND, { ...ticket })
      return ticketCopy(ticket.number) as TicketRecord
    },
    moveTicket(number, to, reason) {
      write(TICKET_STATUS_KIND, { number, from: ticketCopy(number)?.status ?? null, to, ...withReason(reason) })
      return ticketCopy(number) as TicketRecord
    },
    addEvidence(number, evidence) {
      write(TICKET_EVIDENCE_KIND, { number, ...evidence })
      return ticketCopy(number) as TicketRecord
    },
    assignBatch: (numbers, batch) => copyState(write(TICKET_BATCHED_KIND, { numbers, batch })),
  }
}

export type MilestoneStore = MilestoneModel & {
  readonly dir: string
  /** Closes the log and releases its writer lock. */
  close(): void
}

/**
 * Opens the milestone log in `dir` as its only writer (ALREADY_RUNNING when another holds it) and
 * replays it into the model: what any earlier session wrote is the starting state.
 */
export function openMilestoneStore(dir: string, options: EventLogOptions): MilestoneStore {
  const log = openEventLog(dir, options)
  try {
    const model = openMilestoneModel(log, readEventLog(dir))
    return { ...model, dir, close: () => log.close() }
  } catch (error) {
    log.close()
    throw error
  }
}
