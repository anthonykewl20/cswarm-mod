// v0.2 E8.9 (#190) · batcher hints: the import derives each ticket's predicted files and size from
// its body and acceptance items and records them on its TICKET_IMPORTED event; the batcher reads
// them from the ledger alone, so a replayed log gives the same hints and the same batches.
// Pure: no fs, no git, no model, no network.
import { beforeAll, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import { project } from '../supervisor/kernel/project'
import { planBatches } from '../supervisor/milestone/batcher'
import { HINT_MAX_FILES, LINE_MAX_CHARS, ledgerHints, predictedFiles, ticketHints } from '../supervisor/milestone/hints'
import { openMilestoneModel } from '../supervisor/milestone/model'
import type { MilestoneEventSink, MilestoneState } from '../supervisor/milestone/model'
import { expectFailure, forbidNetwork } from './helpers'
import { generateMilestone, toEpicImport, toTicketImport } from './support/milestone-gen'

beforeAll(forbidNetwork)

function memorySink(): MilestoneEventSink & { events: CswarmEvent[] } {
  const events: CswarmEvent[] = []
  return {
    events,
    append(input) {
      const event = { seq: events.length + 1, at: new Date(Date.UTC(2026, 11, 17, 0, 0, events.length + 1)).toISOString(), run_id: 'run-190', v: 2, ...input, data: input.data ?? {} } as CswarmEvent
      events.push(event)
      return event
    },
  }
}

describe('#190 predicted files from a ticket body', () => {
  it('names backticked and bare repo paths, sorted and once each, and nothing else', () => {
    const body = [
      'Fix `supervisor/milestone/batcher.ts` and `./README.md`, then supervisor/kernel/project.ts.',
      'Also touch `hints.ts`; see https://github.com/acme/widgets/blob/main/docs/page.md and docs/design.md.',
      'Not files: `v0.2.0`, `npm run build`, `/etc/app.conf`, `../outside.ts`, `src/*.ts`, `owner/name`, e.g. this.',
      'A query is no path: https://example.com/view?f=docs/query.md, but `lib/trailing.ts,` is one.',
      '```',
      'scripts/fenced.mjs',
      '```',
      'Again supervisor/kernel/project.ts.',
    ].join('\n')
    expect(predictedFiles(body, ['`spec/revamp-milestone-hints.spec.ts` passes'])).toEqual([
      'README.md',
      'docs/design.md',
      'hints.ts',
      'lib/trailing.ts',
      'spec/revamp-milestone-hints.spec.ts',
      'supervisor/kernel/project.ts',
      'supervisor/milestone/batcher.ts',
    ])
  })

  it('size is predicted files plus acceptance items, at least 1', () => {
    expect(ticketHints('Edit `a.ts` and `b.ts`.', ['one', 'two', 'three'])).toEqual({ files: ['a.ts', 'b.ts'], size: 5 })
    expect(ticketHints('Nothing named here.')).toEqual({ files: [], size: 1 })
  })

  it('caps the recorded files at HINT_MAX_FILES', () => {
    const body = Array.from({ length: HINT_MAX_FILES + 20 }, (_, i) => `\`f${String(i).padStart(4, '0')}.ts\``).join('\n')
    const files = predictedFiles(body)
    expect(files).toHaveLength(HINT_MAX_FILES)
    expect(files[0]).toBe('f0000.ts')
  })

  it('scans at most LINE_MAX_CHARS of a line, dropping the token the cap cuts', () => {
    const cut = `${' '.repeat(LINE_MAX_CHARS - 9)}src/cut.tsx src/far.ts`
    expect(predictedFiles(cut)).toEqual([])
    expect(predictedFiles(cut.trimStart())).toEqual(['src/cut.tsx', 'src/far.ts'])
  })

  // #190 review: an unbounded URL scheme rescanned the rest of the line from every word start, so a
  // 256 KB `a.a.a…` line took about 48 s. Bounded, it is linear: well inside the default test timeout.
  it('a 256 KB line of word starts is scanned in linear time and names nothing', () => {
    const line = 'a.'.repeat(128 * 1024)
    expect(predictedFiles(line, [line.slice(0, 500)])).toEqual([])
  })

  it('recovers exactly the files a synthetic milestone ticket edits (#91 generator ground truth)', () => {
    const milestone = generateMilestone({ seed: 'hints-190', tickets: 40, fileOverlap: 0.5 })
    for (const ticket of milestone.tickets) expect(predictedFiles(ticket.body, ticket.acceptance), `#${ticket.number}`).toEqual(ticket.files)
  })
})

describe('#190 hints are recorded in the ledger and replay to the same batches', () => {
  /** The synthetic milestone imported with recorded hints, every ticket READY. */
  function importedLedger(): { sink: ReturnType<typeof memorySink>; state: MilestoneState } {
    const milestone = generateMilestone({ seed: 'hints-190-ledger', tickets: 30, epics: 2, depDensity: 0, fileOverlap: 0.6 })
    const sink = memorySink()
    const model = openMilestoneModel(sink)
    model.create('m1', 'Hints')
    for (const epic of milestone.epics) model.importTicket(toEpicImport(epic, `b${epic.number}`))
    for (const ticket of milestone.tickets) {
      model.importTicket({ ...toTicketImport(ticket, `b${ticket.number}`), hints: ticketHints(ticket.body, ticket.acceptance) })
      model.moveTicket(ticket.number, 'READY')
    }
    return { sink, state: model.state() as MilestoneState }
  }

  it('every READY ticket carries its recorded files and size, and the batcher uses them', () => {
    const { state } = importedLedger()
    const ready = Object.values(state.tickets).filter(ticket => ticket.status === 'READY')
    expect(ready).toHaveLength(30)
    for (const ticket of ready) expect(ticket.hints?.files.length, `#${ticket.number}`).toBeGreaterThan(0)
    const hints = ledgerHints(state)
    const plan = planBatches(Object.values(state.tickets), hints)
    // With the recorded hints the batches carry the predicted files; with none they would carry no file at all.
    expect(plan.batches.every(batch => batch.files.length > 0)).toBe(true)
    expect(plan.batches.map(batch => batch.size)).not.toEqual(planBatches(Object.values(state.tickets)).batches.map(batch => batch.size))
  })

  it('a replay of the same log gives the same hints and the same batches', () => {
    const { sink, state } = importedLedger()
    const replayed = project(sink.events).milestone_state as MilestoneState
    expect(ledgerHints(replayed)).toEqual(ledgerHints(state))
    expect(planBatches(Object.values(replayed.tickets), ledgerHints(replayed))).toEqual(planBatches(Object.values(state.tickets), ledgerHints(state)))
  })

  it('the recorded hint wins over the body: the batcher never recomputes it', () => {
    const sink = memorySink()
    const model = openMilestoneModel(sink)
    model.create('m1', 'Hints')
    model.importTicket({ number: 5, title: 't5', url: 'u5', body_path: 'b5', hints: { files: ['z.ts', 'a.ts'], size: 7 } })
    model.moveTicket(5, 'READY')
    expect(ledgerHints(project(sink.events).milestone_state as MilestoneState).get(5)).toEqual({ files: ['a.ts', 'z.ts'], size: 7 })
  })

  it('refuses to batch a READY ticket with no recorded hint; others need none', async () => {
    const model = openMilestoneModel(memorySink())
    model.create('m1', 'Hints')
    for (const number of [1, 2, 3]) model.importTicket({ number, title: `t${number}`, url: `u${number}`, body_path: `b${number}` })
    model.moveTicket(2, 'READY')
    model.assignBatch([2], 'B1')
    // #2 is READY but already batched, #1 and #3 are PENDING: nothing to batch, nothing refused.
    expect(ledgerHints(model.state() as MilestoneState).size).toBe(0)
    model.moveTicket(1, 'READY')
    const error = await expectFailure(() => ledgerHints(model.state() as MilestoneState), 'INVALID_BATCH_INPUT', 'TASK_FAULT')
    expect(error).toMatchObject({ ticket: 1 })
  })

  it('a malformed recorded hint is refused before it is written', async () => {
    const sink = memorySink()
    const model = openMilestoneModel(sink)
    model.create('m1', 'Hints')
    await expectFailure(() => model.importTicket({ number: 1, title: 't', url: 'u', body_path: 'b', hints: { files: [''], size: 1 } }), 'INVALID_EVENT', 'SYSTEMIC')
    await expectFailure(() => model.importTicket({ number: 1, title: 't', url: 'u', body_path: 'b', hints: { files: [], size: -1 } }), 'INVALID_EVENT', 'SYSTEMIC')
    expect(sink.events).toHaveLength(1)
  })
})
