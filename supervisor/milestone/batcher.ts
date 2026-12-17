// v0.2 E8.3 (#74) · the batcher (design §3.5, decision D2): READY tickets grouped into batches of
// 1–5 tickets touching at most 12 predicted files. A batch is what a single mission used to be;
// the milestone is the new top level, and each batch becomes one planner input.
//
// Grouping, in order of precedence:
// 1. Epic. A batch never mixes epics (tickets with no epic form their own group), so `approval:
//    per-epic` and per-epic delivery see whole batches.
// 2. Predicted file overlap. Inside an epic, the batch grows by the ticket that shares the most
//    predicted files with it, so overlapping edits land in one plan instead of two racing ones.
// 3. Estimated size. A batch is seeded with the largest remaining ticket, and among candidates with
//    equal overlap the larger joins first (first-fit decreasing); the ticket number breaks ties.
// A candidate joins only while the batch stays within MAX_BATCH_TICKETS and its predicted files
// (the union) within MAX_BATCH_FILES. A ticket predicted to touch more than MAX_BATCH_FILES on its
// own is batched alone and marked `oversize`: it waits for the planner to split it (design §3.6),
// so the D2 12-file mission cap must not refuse an oversize batch before that split.
//
// Deps: only READY tickets with no batch whose every dep is DONE are batched. Each other READY,
// unbatched ticket is `held` with the deps it waits on (one not DONE, or not in the ledger). So no
// batch holds a ticket together with one it depends on, and no order inside a batch is implied.
// A dep that is SKIPPED or not in the ledger never becomes DONE, so it holds its ticket forever:
// the #73 import and the #52 reconciler must resolve such deps (import the dep, or drop it).
//
// Predicted files and estimated size are hints from the caller: the import records them on each
// ticket (#190), and `ledgerHints` (./hints.ts) reads them from the ledger, refusing a batchable
// ticket that has none. Here a ticket with no hint predicts no files and has size 1. Predicted
// paths are normalised (`path.posix.normalize`), so `./a.ts` and `a.ts` are one file; hints should
// be repo-relative.
//
// Batch ids: `B<n>`, numbered on from the highest `B<n>` the milestone has used. The ledger shows
// only the batches tickets are in now; `assignBatch(numbers, null)` takes tickets out of one, so the
// caller (#52 reconciler, #75) passes every batch id the milestone has ever used as `usedBatchIds`,
// and a cancelled batch's id is never named again.
//
// Pure: no fs, no git, no clock, no randomness, and no input is changed. Every list is ordered by
// value (ticket number, epic, path), never by input order, so the same ledger and hints always give
// the same batches and batch ids.

import { posix } from 'node:path'

import type { TicketRecord } from './model'

export const MAX_BATCH_TICKETS = 5
export const MAX_BATCH_FILES = 12

/** The ledger fields the batcher reads: pass every ticket of the ledger (deps are looked up in it). */
export type BatchTicket = Pick<TicketRecord, 'number' | 'status' | 'deps' | 'epic' | 'batch'>

/** What the caller predicts for a ticket: the files it will touch and its estimated size (any unit, ≥ 0). */
export type TicketHint = { files?: readonly string[]; size?: number }

export type Batch = {
  /** `B<n>`, numbered on from the highest `B<n>` in the ledger or in `usedBatchIds`. */
  id: string
  epic: number | null
  /** Ascending ticket numbers. */
  tickets: number[]
  /** The union of the tickets' predicted files, sorted. */
  files: string[]
  /** The sum of the tickets' estimated sizes. */
  size: number
  /** One ticket predicted over MAX_BATCH_FILES on its own. */
  oversize: boolean
}

/** A READY ticket not batched yet because a dep is not DONE (or not in the ledger). */
export type HeldTicket = { number: number; waits_on: number[] }

export type BatchPlan = { batches: Batch[]; held: HeldTicket[] }

/** Malformed batcher input: a ticket listed twice, or a hint with a bad size or file. */
export class BatcherError extends Error {
  readonly code = 'INVALID_BATCH_INPUT'
  constructor(
    message: string,
    readonly ticket: number | null = null,
  ) {
    super(message)
    this.name = 'BatcherError'
  }
}

type Candidate = { number: number; epic: number | null; files: string[]; size: number }

const BATCH_ID = /^B([0-9]+)$/

function hintOf(hints: ReadonlyMap<number, TicketHint>, number: number): { files: string[]; size: number } {
  const hint = hints.get(number) ?? {}
  const size = hint.size ?? 1
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) throw new BatcherError(`ticket #${number}: size must be a finite number >= 0`, number)
  const files = new Set<string>()
  for (const file of hint.files ?? []) {
    if (typeof file !== 'string' || file.trim() === '') throw new BatcherError(`ticket #${number}: a predicted file must be a non-empty path`, number)
    files.add(posix.normalize(file))
  }
  return { files: [...files].sort(), size }
}

const byNumber = (a: { number: number }, b: { number: number }): number => a.number - b.number

/** Epics ascending, the no-epic group last. */
function epicOrder(a: number | null, b: number | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a - b
}

function overlap(files: ReadonlySet<string>, candidate: Candidate): number {
  let shared = 0
  for (const file of candidate.files) if (files.has(file)) shared += 1
  return shared
}

function unionSize(files: ReadonlySet<string>, candidate: Candidate): number {
  return files.size + candidate.files.length - overlap(files, candidate)
}

/** One epic's tickets into batches (ids assigned later). */
function packEpic(group: Candidate[]): Omit<Batch, 'id'>[] {
  const remaining = [...group].sort((a, b) => b.size - a.size || a.number - b.number)
  const out: Omit<Batch, 'id'>[] = []
  while (remaining.length > 0) {
    const seed = remaining.shift() as Candidate
    if (seed.files.length > MAX_BATCH_FILES) {
      out.push({ epic: seed.epic, tickets: [seed.number], files: [...seed.files], size: seed.size, oversize: true })
      continue
    }
    const members = [seed]
    const files = new Set(seed.files)
    while (members.length < MAX_BATCH_TICKETS) {
      let best = -1
      let bestOverlap = -1
      for (let i = 0; i < remaining.length; i += 1) {
        const candidate = remaining[i] as Candidate
        if (unionSize(files, candidate) > MAX_BATCH_FILES) continue
        const shared = overlap(files, candidate)
        // `remaining` is in size-desc, number-asc order: the first of equal overlap wins.
        if (shared > bestOverlap) {
          best = i
          bestOverlap = shared
        }
      }
      if (best < 0) break
      const [next] = remaining.splice(best, 1) as [Candidate]
      members.push(next)
      for (const file of next.files) files.add(file)
    }
    out.push({
      epic: seed.epic,
      tickets: members.map(member => member.number).sort((a, b) => a - b),
      files: [...files].sort(),
      size: members.reduce((sum, member) => sum + member.size, 0),
      oversize: false,
    })
  }
  return out
}

/**
 * Groups the ledger's batchable tickets (READY, no batch, every dep DONE) into batches. `tickets` is
 * the whole ledger, in any order; `hints` gives predicted files and estimated sizes by ticket number.
 * Throws BatcherError (INVALID_BATCH_INPUT) for a ticket listed twice or a malformed hint.
 */
export function planBatches(
  tickets: readonly BatchTicket[],
  hints: ReadonlyMap<number, TicketHint> = new Map(),
  usedBatchIds: ReadonlySet<string> = new Set(),
): BatchPlan {
  const ledger = new Map<number, BatchTicket>()
  for (const ticket of tickets) {
    if (ledger.has(ticket.number)) throw new BatcherError(`ticket #${ticket.number} is listed twice`, ticket.number)
    ledger.set(ticket.number, ticket)
  }

  const ready: Candidate[] = []
  const held: HeldTicket[] = []
  let lastIndex = 0
  const seeIndex = (id: string | null): void => {
    const match = id === null ? null : BATCH_ID.exec(id)
    if (match) lastIndex = Math.max(lastIndex, Number(match[1]))
  }
  for (const id of usedBatchIds) seeIndex(id)
  for (const ticket of [...ledger.values()].sort(byNumber)) {
    seeIndex(ticket.batch)
    if (ticket.status !== 'READY' || ticket.batch !== null) continue
    const waitsOn = [...new Set(ticket.deps)].filter(dep => ledger.get(dep)?.status !== 'DONE').sort((a, b) => a - b)
    if (waitsOn.length > 0) {
      held.push({ number: ticket.number, waits_on: waitsOn })
      continue
    }
    ready.push({ number: ticket.number, epic: ticket.epic, ...hintOf(hints, ticket.number) })
  }

  const epics = [...new Set(ready.map(ticket => ticket.epic))].sort(epicOrder)
  const batches: Batch[] = []
  for (const epic of epics) {
    for (const batch of packEpic(ready.filter(ticket => ticket.epic === epic))) {
      lastIndex += 1
      batches.push({ id: `B${lastIndex}`, ...batch })
    }
  }
  return { batches, held }
}

/** The plan as preview lines, one per batch and one per held ticket. */
export function formatBatchPreview(plan: BatchPlan): string[] {
  const lines = plan.batches.map(batch => {
    const epic = batch.epic === null ? 'epic -' : `epic #${batch.epic}`
    const tickets = batch.tickets.map(number => `#${number}`).join(' ')
    const flag = batch.oversize ? ' OVERSIZE' : ''
    return `${batch.id} · ${epic} · ${batch.tickets.length}/${MAX_BATCH_TICKETS} tickets · ${batch.files.length}/${MAX_BATCH_FILES} files · size ${batch.size}${flag}: ${tickets}`
  })
  for (const ticket of plan.held) lines.push(`held #${ticket.number} · waits on ${ticket.waits_on.map(dep => `#${dep}`).join(' ')}`)
  return lines
}
