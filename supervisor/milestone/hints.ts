// v0.2 E8.9 (#190) · batcher hints (design §3.5): each ticket's predicted files and estimated size,
// recorded in the ledger so a replay gives the same hints and so the same batches.
//
// Decision (W5-D23, #190): hints come from the import (#73), not from a measure step. The import
// already holds each ticket's body and acceptance items, so it derives the hint there ($0: no model,
// no fs, no git) and records it on the ticket's TICKET_IMPORTED event (`hints`). The batcher then reads
// hints only from the ledger (`ledgerHints`): no hint is ever recomputed at batch time, so the same
// log always gives the same hints and batches, even after the extraction rules change. A re-import
// whose body gives another hint writes a new TICKET_IMPORTED event like any other changed field.
// `planBatches` alone still accepts an empty or partial hints map (a ticket with none is size 1 with
// no files), so the #52 reconciler must build its map with `ledgerHints`, never pass its own.
//
// Predicted files: every repo-relative path the body or its acceptance items name, outside fenced
// code: a backticked token that looks like a path (`a.ts`, `src/a.ts`), or a bare token with a
// folder and an extension (src/a.ts). URLs, absolute paths, `..` escapes and globs are not files,
// nor is a script a command runs (`node test/run.mjs 3 exits 0` names a runner, not an edit).
// Only the first LINE_MAX_CHARS of a line are scanned (a token cut by the cap is dropped), and every
// pattern is linear in the line, so a hostile body cannot stall the import.
// Estimated size: predicted files + acceptance items, at least 1 (a ticket that names nothing still
// costs one unit of work).
//
// A ledger written before #190 has tickets with no recorded hint. `ledgerHints` refuses a batchable
// ticket (READY, no batch) with none (INVALID_BATCH_INPUT): batching it as "size 1, no files" would
// silently disable the file-overlap and 12-file rules. Re-import the milestone to record them.

import { posix } from 'node:path'

import { BatcherError } from './batcher'
import type { TicketHint } from './batcher'
import type { MilestoneState, TicketHints } from './model'

/** The most predicted files recorded per ticket (anything past MAX_BATCH_FILES is oversize anyway). */
export const HINT_MAX_FILES = 200
const PATH_MAX_CHARS = 300
/** The most chars of one body line or acceptance item scanned for paths (#190 review: bounds the work). */
export const LINE_MAX_CHARS = 2_000

const FENCE = /^\s*(?:```|~~~)/
/** The scheme is bounded: an unbounded one rescans the rest of the line from every word start (quadratic). */
const URL = /\b[a-z][a-z0-9+.-]{0,31}:\/\/\S+/gi
/** A runner word and the script it runs: the script is run, not edited (`a.tsx b.ts` is no run). */
const RUN = /(?<![\w./-])(?:node|npx|tsx|ts-node|bash|sh|zsh|python3?|deno|bun)\s+\S+/g
const BACKTICKED = /`([^`\s]+)`/g
/** A bare path: at least one folder, a final segment with a letter-led extension. */
const BARE = /(?<![\w./@-])((?:[\w-][\w.-]*\/)+[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?![\w/-])/g
const FILE_NAME = /^[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7}$/

/** The repo-relative path a token names, or null when it is not one. */
function pathOf(token: string): string | null {
  const raw = token.replace(/[.,;:]+$/, '')
  if (raw === '' || raw.length > PATH_MAX_CHARS || raw.startsWith('/') || raw.startsWith('~')) return null
  if (/[*?{}[\]<>|\\:$"'()]/.test(raw)) return null
  const path = posix.normalize(raw)
  if (path === '.' || path.startsWith('..') || path.endsWith('/')) return null
  const last = path.slice(path.lastIndexOf('/') + 1)
  return FILE_NAME.test(last) ? path : null
}

function pathsIn(text: string, into: Set<string>): void {
  const line = text.length > LINE_MAX_CHARS ? text.slice(0, LINE_MAX_CHARS).replace(/\S*$/, '') : text
  const plain = line.replace(URL, ' ').replace(RUN, ' ')
  for (const match of plain.matchAll(BACKTICKED)) {
    const path = pathOf(match[1] as string)
    if (path !== null) into.add(path)
  }
  for (const match of plain.replace(BACKTICKED, ' ').matchAll(BARE)) {
    const path = pathOf(match[1] as string)
    if (path !== null) into.add(path)
  }
}

/** The files a ticket's body and acceptance items name, sorted, at most HINT_MAX_FILES. */
export function predictedFiles(body: string, acceptance: readonly string[] = []): string[] {
  const files = new Set<string>()
  let fenced = false
  for (const line of body.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      fenced = !fenced
      continue
    }
    if (!fenced) pathsIn(line, files)
  }
  for (const item of acceptance) pathsIn(item, files)
  return [...files].sort().slice(0, HINT_MAX_FILES)
}

/** A ticket's hint as the import records it: its predicted files and estimated size. Pure. */
export function ticketHints(body: string, acceptance: readonly string[] = []): TicketHints {
  const files = predictedFiles(body, acceptance)
  return { files, size: Math.max(1, files.length + acceptance.length) }
}

/**
 * The batcher's hints map, read from the ledger alone (no recomputation). Throws BatcherError
 * (INVALID_BATCH_INPUT) for a batchable ticket (READY, no batch) with no recorded hint.
 */
export function ledgerHints(state: MilestoneState): Map<number, TicketHint> {
  const hints = new Map<number, TicketHint>()
  for (const ticket of Object.values(state.tickets)) {
    if (ticket.hints !== undefined) hints.set(ticket.number, { files: [...ticket.hints.files], size: ticket.hints.size })
    else if (ticket.status === 'READY' && ticket.batch === null) throw new BatcherError(`ticket #${ticket.number} has no recorded hints: re-import the milestone to record them`, ticket.number)
  }
  return hints
}
