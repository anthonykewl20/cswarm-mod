// v0.2 E8.3 (#74) · the batcher (design §3.5, D2): READY tickets grouped 1–5 per batch, at most 12
// predicted files, by epic, then predicted file overlap, then estimated size. Deps are respected
// (only tickets whose deps are DONE are batched), and the same ledger always gives the same batches.
// Pure: no fs, no git, no model, no network.
import { beforeAll, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import type { TicketStatus } from '../shared/status'
import { formatBatchPreview, MAX_BATCH_FILES, MAX_BATCH_TICKETS, planBatches } from '../supervisor/milestone/batcher'
import type { Batch, BatchPlan, BatchTicket, TicketHint } from '../supervisor/milestone/batcher'
import { openMilestoneModel } from '../supervisor/milestone/model'
import type { MilestoneEventSink } from '../supervisor/milestone/model'
import { expectFailure, expectNames, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)

function t(number: number, extra: Partial<BatchTicket> = {}): BatchTicket {
  return { number, status: 'READY', deps: [], epic: 1, batch: null, ...extra }
}

function hints(entries: Record<number, TicketHint>): Map<number, TicketHint> {
  return new Map(Object.entries(entries).map(([key, hint]) => [Number(key), hint]))
}

/** A seeded generator (mulberry32): the fixture and the shuffles are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const random = rng(seed)
  const out = [...items]
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j] as T, out[i] as T]
  }
  return out
}

/**
 * 100 tickets over 8 epics (and some with none). Each predicts 1–6 files from its epic's pool of
 * 14 (#41 and #77, READY with no deps, predict 14 and 13: over the limit), a size of 1–8, and 0–2 deps on lower tickets.
 * About a third are DONE; the rest READY, a few already in a batch from an earlier run.
 */
function fixture(): { tickets: BatchTicket[]; hints: Map<number, TicketHint> } {
  const random = rng(74)
  const pick = (n: number): number => Math.floor(random() * n)
  const tickets: BatchTicket[] = []
  const hintMap = new Map<number, TicketHint>()
  for (let number = 1; number <= 100; number += 1) {
    const epicIndex = pick(9)
    const epic = epicIndex === 8 ? null : 100 + epicIndex
    const pool = Array.from({ length: 14 }, (_, i) => `src/e${epic ?? 'x'}/f${i}.ts`)
    const count = number === 41 || number === 77 ? 13 + (number % 2) : 1 + pick(6)
    const files = shuffled(pool, number).slice(0, count)
    const big = number === 41 || number === 77
    const deps = big ? [] : number > 3 ? [...new Set(Array.from({ length: pick(3) }, () => 1 + pick(number - 1)))] : []
    const roll = random()
    const status: TicketStatus = roll < 0.33 && !big ? 'DONE' : 'READY'
    const batch = status === 'DONE' && roll < 0.1 ? `B${1 + pick(4)}` : number % 23 === 0 && status === 'READY' && !big ? 'B3' : null
    tickets.push({ number, status, deps, epic, batch })
    hintMap.set(number, { files, size: 1 + pick(8) })
  }
  return { tickets, hints: hintMap }
}

function batchedNumbers(plan: BatchPlan): number[] {
  return plan.batches.flatMap(batch => batch.tickets)
}

describe('100-ticket fixture DAG', () => {
  const { tickets, hints: fixtureHints } = fixture()
  const plan = planBatches(tickets, fixtureHints)
  const byNumber = new Map(tickets.map(ticket => [ticket.number, ticket]))

  it('batches every READY, unbatched ticket whose deps are DONE, exactly once, and holds the rest', () => {
    const eligible = tickets.filter(ticket => ticket.status === 'READY' && ticket.batch === null)
    const depsDone = (ticket: BatchTicket): boolean => ticket.deps.every(dep => byNumber.get(dep)?.status === 'DONE')
    const batched = batchedNumbers(plan)
    expect(new Set(batched).size).toBe(batched.length)
    expect([...batched].sort((a, b) => a - b)).toEqual(eligible.filter(depsDone).map(ticket => ticket.number))
    expect(plan.held.map(held => held.number)).toEqual(eligible.filter(ticket => !depsDone(ticket)).map(ticket => ticket.number))
    for (const held of plan.held) {
      expect(held.waits_on.length).toBeGreaterThan(0)
      for (const dep of held.waits_on) expect(byNumber.get(dep)?.status).not.toBe('DONE')
    }
    // The fixture exercises both sides: real packing and real holds.
    expect(batched.length).toBeGreaterThan(plan.batches.length)
    expect(plan.held.length).toBeGreaterThan(0)
  })

  it('keeps every batch within 5 tickets and 12 files, one epic each; an over-limit ticket is alone', () => {
    let oversize = 0
    for (const batch of plan.batches) {
      expect(batch.tickets.length).toBeGreaterThanOrEqual(1)
      expect(batch.tickets.length).toBeLessThanOrEqual(MAX_BATCH_TICKETS)
      expect(new Set(batch.tickets.map(number => byNumber.get(number)?.epic))).toEqual(new Set([batch.epic]))
      const union = new Set(batch.tickets.flatMap(number => fixtureHints.get(number)?.files ?? []))
      expect([...union].sort()).toEqual(batch.files)
      expect(batch.size).toBe(batch.tickets.reduce((sum, number) => sum + (fixtureHints.get(number)?.size ?? 0), 0))
      expect(batch.oversize).toBe(batch.files.length > MAX_BATCH_FILES)
      oversize += Number(batch.oversize)
    }
    expect(oversize).toBe(2)
  })

  it('closes a batch only when no later ticket of its epic would still fit', () => {
    const packed = plan.batches.filter(batch => !batch.oversize)
    packed.forEach((batch, index) => {
      for (const later of packed.slice(index + 1).filter(other => other.epic === batch.epic)) {
        for (const number of later.tickets) {
          const files = fixtureHints.get(number)?.files ?? []
          const fits = batch.tickets.length < MAX_BATCH_TICKETS && new Set([...batch.files, ...files]).size <= MAX_BATCH_FILES
          expect(fits, `#${number} of ${later.id} fits ${batch.id}`).toBe(false)
        }
      }
    })
  })

  it('orders batches by epic (no epic last) and numbers them on from the ledger', () => {
    const epics = plan.batches.map(batch => batch.epic)
    const rank = (epic: number | null): number => epic ?? Number.MAX_SAFE_INTEGER
    expect(epics.map(rank)).toEqual([...epics].map(rank).sort((a, b) => a - b))
    expect(epics.at(-1)).toBeNull()
    const highest = Math.max(...tickets.map(ticket => Number(/^B(\d+)$/.exec(ticket.batch ?? '')?.[1] ?? 0)))
    expect(plan.batches.map(batch => batch.id)).toEqual(plan.batches.map((_, i) => `B${highest + 1 + i}`))
  })

  it('gives stable batches: the fixture batches are pinned', () => {
    expect(plan.batches.map(batch => [batch.id, batch.epic, batch.tickets])).toEqual([
      ['B5', 100, [15]],
      ['B6', 101, [1, 42]],
      ['B7', 101, [77]],
      ['B8', 102, [59]],
      ['B9', 103, [76]],
      ['B10', 104, [41]],
      ['B11', 104, [56, 65, 97]],
      ['B12', 105, [2, 25, 30, 90]],
      ['B13', 105, [47]],
      ['B14', 106, [14, 18, 53, 71]],
      ['B15', 107, [3, 50, 52, 82, 98]],
      ['B16', null, [7, 21, 32, 99]],
    ])
    expect(plan.held).toHaveLength(43)
  })

  it('gives the same batches for the same ledger, whatever the input order', () => {
    const shuffledHints = (seed: number): Map<number, TicketHint> =>
      new Map(shuffled([...fixtureHints.entries()], seed).map(([number, hint]) => [number, { ...hint, files: shuffled(hint.files ?? [], seed + number) }]))
    for (const seed of [1, 2, 3, 4, 5]) {
      const ticketsShuffled = shuffled(tickets, seed).map(ticket => ({ ...ticket, deps: shuffled(ticket.deps, seed) }))
      expect(planBatches(ticketsShuffled, shuffledHints(seed))).toEqual(plan)
    }
    expect(planBatches(tickets, fixtureHints)).toEqual(plan)
  })
})

describe('deps', () => {
  it('holds a ticket while a dep is not DONE, and batches it once the dep is DONE', () => {
    const files = hints({ 1: { files: ['a.ts'] }, 2: { files: ['a.ts'] } })
    const before = planBatches([t(1), t(2, { deps: [1] })], files)
    expect(before.batches.map(batch => batch.tickets)).toEqual([[1]])
    expect(before.held).toEqual([{ number: 2, waits_on: [1] }])

    const after = planBatches([t(1, { status: 'DONE', batch: 'B1' }), t(2, { deps: [1] })], files)
    expect(after.batches).toMatchObject([{ id: 'B2', tickets: [2] }])
    expect(after.held).toEqual([])
  })

  it('holds a ticket on a dep missing from the ledger, or one that is IN_QUEUE or SKIPPED', () => {
    const plan = planBatches([t(1, { status: 'IN_QUEUE' }), t(2, { status: 'SKIPPED' }), t(3, { deps: [9, 2, 1, 1] }), t(4, { deps: [] })])
    expect(plan.held).toEqual([{ number: 3, waits_on: [1, 2, 9] }])
    expect(plan.batches.map(batch => batch.tickets)).toEqual([[4]])
  })

  it('skips tickets that are not READY or already in a batch', () => {
    const plan = planBatches([t(1, { status: 'PENDING' }), t(2, { status: 'PLANNING' }), t(3, { batch: 'B4' }), t(4)])
    expect(plan.batches).toEqual([{ id: 'B5', epic: 1, tickets: [4], files: [], size: 1, oversize: false }])
  })
})

describe('batch ids', () => {
  it('numbers on from the highest id in the ledger, by number not by order or text', () => {
    const plan = planBatches([t(1, { status: 'DONE', batch: 'B10' }), t(2, { status: 'DONE', batch: 'B9' }), t(3)])
    expect(plan.batches.map(batch => batch.id)).toEqual(['B11'])
  })

  it('never reuses an id the milestone used before, even when no ticket is in it now', () => {
    expect(planBatches([t(1, { status: 'DONE', batch: 'B2' }), t(2)], new Map(), new Set(['B5'])).batches.map(batch => batch.id)).toEqual(['B6'])
  })
})

describe('limits', () => {
  it('batches a ticket predicted over 12 files alone, even when others share its files', () => {
    const big = Array.from({ length: 13 }, (_, i) => `f${i}.ts`)
    const plan = planBatches([t(1), t(2), t(3)], hints({ 1: { files: ['f0.ts'] }, 2: { files: big, size: 1 }, 3: { files: ['f1.ts'] } }))
    const alone = plan.batches.find(batch => batch.tickets.includes(2)) as Batch
    expect(alone).toMatchObject({ tickets: [2], oversize: true })
    expect(alone.files).toHaveLength(13)
    expect(plan.batches.find(batch => batch.tickets.includes(1))).toMatchObject({ tickets: [1, 3], oversize: false })
  })

  it('splits 6 tickets of one epic into 5 and 1', () => {
    const plan = planBatches([1, 2, 3, 4, 5, 6].map(number => t(number)))
    expect(plan.batches.map(batch => batch.tickets.length)).toEqual([5, 1])
    expect(plan.batches.map(batch => batch.id)).toEqual(['B1', 'B2'])
  })

  it('starts a new batch when the next ticket would take the batch over 12 files', () => {
    const five = (prefix: string): string[] => Array.from({ length: 5 }, (_, i) => `${prefix}${i}.ts`)
    const plan = planBatches([t(1), t(2), t(3)], hints({ 1: { files: five('a') }, 2: { files: five('b') }, 3: { files: five('c') } }))
    expect(plan.batches.map(batch => batch.tickets)).toEqual([[1, 2], [3]])
    expect(plan.batches.map(batch => batch.files.length)).toEqual([10, 5])
  })

  it('exactly 12 files and exactly 5 tickets still fit one batch', () => {
    const plan = planBatches([1, 2, 3, 4, 5].map(number => t(number)), hints({ 1: { files: ['a', 'b', 'c', 'd'] }, 2: { files: ['e', 'f'] }, 3: { files: ['g', 'h'] }, 4: { files: ['i', 'j'] }, 5: { files: ['k', 'l'] } }))
    expect(plan.batches).toHaveLength(1)
    expect(plan.batches[0]?.files).toHaveLength(12)
  })
})

describe('grouping order', () => {
  it('never mixes epics, even when tickets of two epics share every file', () => {
    const plan = planBatches([t(1, { epic: 2 }), t(2, { epic: 1 }), t(3, { epic: null }), t(4, { epic: 2 })], hints({ 1: { files: ['x.ts'] }, 2: { files: ['x.ts'] }, 3: { files: ['x.ts'] }, 4: { files: ['y.ts'] } }))
    expect(plan.batches.map(batch => [batch.epic, batch.tickets])).toEqual([[1, [2]], [2, [1, 4]], [null, [3]]])
  })

  it('fills a batch by file overlap first: the small overlapping ticket beats bigger ones', () => {
    const plan = planBatches([1, 2, 3, 4, 5, 6].map(number => t(number)), hints({
      1: { files: ['x.ts', 'y.ts'], size: 9 },
      2: { files: ['b.ts'], size: 6 },
      3: { files: ['c.ts'], size: 5 },
      4: { files: ['d.ts'], size: 4 },
      5: { files: ['e.ts'], size: 3 },
      6: { files: ['x.ts'], size: 1 },
    }))
    expect(plan.batches.map(batch => batch.tickets)).toEqual([[1, 2, 3, 4, 6], [5]])
  })

  it('among equal overlap, the larger ticket joins first', () => {
    const sizes = { 1: 2, 2: 1, 3: 7, 4: 3, 5: 9, 6: 4 } as Record<number, number>
    const plan = planBatches([1, 2, 3, 4, 5, 6].map(number => t(number)), hints(Object.fromEntries(Object.entries(sizes).map(([n, size]) => [n, { files: [`f${n}.ts`], size }]))))
    expect(plan.batches.map(batch => batch.tickets)).toEqual([[1, 3, 4, 5, 6], [2]])
    expect(plan.batches.map(batch => batch.size)).toEqual([25, 1])
  })

  it('seeds a batch with the largest ticket, so overlap is measured against it', () => {
    // Seeded with #3 (largest), nothing overlaps it, so the size order fills it; #1 and #2 (sharing q.ts) pair up after.
    const plan = planBatches([1, 2, 3, 4, 5, 6, 7].map(number => t(number)), hints({
      1: { files: ['q.ts'], size: 1 },
      2: { files: ['q.ts'], size: 1 },
      3: { files: ['s.ts'], size: 9 },
      4: { files: ['d.ts'], size: 5 },
      5: { files: ['e.ts'], size: 5 },
      6: { files: ['f.ts'], size: 5 },
      7: { files: ['g.ts'], size: 5 },
    }))
    expect(plan.batches.map(batch => batch.tickets)).toEqual([[3, 4, 5, 6, 7], [1, 2]])
  })
})

describe('ledger input and preview', () => {
  /** An in-memory sink numbering events as the log would. */
  function memorySink(): MilestoneEventSink {
    let seq = 0
    return {
      append(input) {
        seq += 1
        return { seq, at: new Date(Date.UTC(2026, 11, 17, 0, 0, seq)).toISOString(), run_id: 'run-74', v: 2, ...input, data: input.data ?? {} } as CswarmEvent
      },
    }
  }

  it('batches straight from the milestone ledger (#72) and previews each batch and hold', () => {
    const model = openMilestoneModel(memorySink())
    model.create('m1', 'Long-horizon revamp')
    for (const number of [72, 73, 74, 75]) model.importTicket({ number, title: `t${number}`, url: `u${number}`, body_path: `b${number}`, epic: 71, deps: number === 75 ? [74] : number === 74 ? [72] : [] })
    for (const to of ['READY', 'PLANNING', 'RUNNING', 'IN_QUEUE', 'DONE'] as const) model.moveTicket(72, to)
    model.assignBatch([72], 'B1')
    for (const number of [73, 74, 75]) model.moveTicket(number, 'READY')

    const state = model.state()
    const plan = planBatches(Object.values(state?.tickets ?? {}), hints({ 73: { files: ['a.ts'], size: 2 }, 74: { files: ['a.ts', 'b.ts'], size: 3 } }))
    expect(plan.batches).toEqual([{ id: 'B2', epic: 71, tickets: [73, 74], files: ['a.ts', 'b.ts'], size: 5, oversize: false }])
    expect(plan.held).toEqual([{ number: 75, waits_on: [74] }])

    const lines = formatBatchPreview(plan)
    expect(lines).toHaveLength(2)
    expectNames(lines[0] ?? '', 'B2', '#71', '#73', '#74', '2/5', '2/12')
    expectNames(lines[1] ?? '', '#75', '#74')
  })

  it('flags an oversize batch in the preview', () => {
    const plan = planBatches([t(1), t(2)], hints({ 1: { files: Array.from({ length: 14 }, (_, i) => `f${i}`) }, 2: { files: ['g'] } }))
    const lines = formatBatchPreview(plan)
    expect(lines.filter(line => line.includes('OVERSIZE'))).toHaveLength(1)
    expectNames(lines.find(line => line.includes('OVERSIZE')) ?? '', '#1', '14/12')
  })
})

describe('input validation', () => {
  it('refuses a ticket listed twice and malformed hints (INVALID_BATCH_INPUT)', async () => {
    await expectFailure(() => planBatches([t(1), t(1)]), 'INVALID_BATCH_INPUT', 'TASK_FAULT')
    await expectFailure(() => planBatches([t(1)], hints({ 1: { size: Number.NaN } })), 'INVALID_BATCH_INPUT', 'TASK_FAULT')
    await expectFailure(() => planBatches([t(1)], hints({ 1: { size: -1 } })), 'INVALID_BATCH_INPUT', 'TASK_FAULT')
    await expectFailure(() => planBatches([t(1)], hints({ 1: { files: [' '] } })), 'INVALID_BATCH_INPUT', 'TASK_FAULT')
    await expectFailure(() => planBatches([t(1)], hints({ 1: { files: [5 as unknown as string] } })), 'INVALID_BATCH_INPUT', 'TASK_FAULT')
  })

  it('counts a file predicted twice once, however its path is spelled', () => {
    const plan = planBatches([t(1)], hints({ 1: { files: ['a.ts', 'a.ts', './a.ts', 'src//b.ts', 'src/x/../b.ts'] } }))
    expect(plan.batches[0]?.files).toEqual(['a.ts', 'src/b.ts'])
  })
})
