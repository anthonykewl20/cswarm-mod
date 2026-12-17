// v0.2 E12.2 (#91) · the seeded synthetic milestone generator (design §3.13): the same seed gives the
// same DAG and byte-identical repo (pinned by a golden digest), the DAG is valid, the knobs (count,
// dep density, file overlap, dep coupling) do what they say, every ticket's test fails at the base and
// passes with its change and its deps' changes, and epics and tickets fold into the milestone ledger
// as TICKET_IMPORTED events. Tests run with plain node, one process per check.

import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import type { AppendInput } from '../supervisor/kernel/log'
import { openMilestoneModel } from '../supervisor/milestone/model'
import { forbidNetwork } from './helpers'
import {
  DEP_WINDOW,
  GENERATOR_VERSION,
  RUNNER_PATH,
  applyTicketChange,
  dagDigest,
  dagProblems,
  depClosure,
  filesDigest,
  generateMilestone,
  gitIn,
  materializeMilestone,
  toEpicImport,
  toTicketImport,
} from './support/milestone-gen'
import type { GeneratedTicket, MaterializedMilestone, SyntheticMilestone } from './support/milestone-gen'

forbidNetwork()

const made: MaterializedMilestone[] = []
afterEach(() => {
  for (const repo of made.splice(0)) repo.cleanup()
})

function materialize(milestone: SyntheticMilestone): MaterializedMilestone {
  const repo = materializeMilestone(milestone)
  made.push(repo)
  return repo
}

/** Runs the named tickets' tests in one node process: number -> pass | fail. */
function runTests(root: string, numbers: readonly number[]): Record<string, string> {
  const run = spawnSync(process.execPath, [RUNNER_PATH, ...numbers.map(String)], { cwd: root, encoding: 'utf8' })
  try {
    return JSON.parse(run.stdout) as Record<string, string>
  } catch {
    throw new Error(`runner output is not JSON (exit ${run.status}): ${run.stderr}`)
  }
}

function passing(results: Record<string, string>): number[] {
  return Object.entries(results)
    .filter(([, result]) => result === 'pass')
    .map(([number]) => Number(number))
    .sort((a, b) => a - b)
}

const byNumber = (milestone: SyntheticMilestone, number: number) => milestone.tickets.find(ticket => ticket.number === number) as GeneratedTicket
const dagOf = (milestone: SyntheticMilestone) => milestone.tickets.map(ticket => ({ number: ticket.number, epic: ticket.epic, deps: ticket.deps, files: ticket.files, title: ticket.title }))

describe('synthetic milestone generator: seeded and reproducible', () => {
  it('gives the same DAG, the same files and the same git commit for the same seed', () => {
    const first = generateMilestone({ seed: 'gate-1' })
    const second = generateMilestone({ seed: 'gate-1' })
    expect(second).toEqual(first)
    expect(first.tickets).toHaveLength(100)

    const a = materialize(first)
    const b = materialize(second)
    expect(b.tree).toBe(a.tree)
    // Fixed identity and dates: the commit id is content-only too.
    expect(b.head).toBe(a.head)
  })

  it('is pinned: a fixed seed gives these exact digests (bump GENERATOR_VERSION when they change on purpose)', () => {
    const golden = generateMilestone({ seed: 'golden' })
    expect(GENERATOR_VERSION).toBe(1)
    expect(filesDigest(golden.files)).toBe('ff4b1856e83ba434ac28eb1362444b9b8396f8fe6cde0e7202dfdc0b8ef6ad8c')
    expect(dagDigest(golden)).toBe('3ca05cb465d2a5cf39775902763222608e46c8aa17c7c4bfc01016abe1141732')
    // Fixed git identity and dates: the base commit id is pinned too.
    expect(materialize(golden).head).toBe('12a8f68ea02fc05ecbdaee2e275b8fbcc9692a80')
  })

  it('gives a different DAG and different files for a different seed', () => {
    const one = generateMilestone({ seed: 'gate-1' })
    const two = generateMilestone({ seed: 'gate-2' })
    expect(dagOf(two)).not.toEqual(dagOf(one))
    expect(two.tickets.map(ticket => ticket.deps)).not.toEqual(one.tickets.map(ticket => ticket.deps))
    expect(filesDigest(two.files)).not.toBe(filesDigest(one.files))
  })

  it('firstNumber only shifts numbers: the DAG is the same modulo the offset', () => {
    const low = generateMilestone({ seed: 'renumber', firstNumber: 1001 })
    const high = generateMilestone({ seed: 'renumber', firstNumber: 5001 })
    const shift = (milestone: SyntheticMilestone, by: number) =>
      milestone.tickets.map(ticket => ({ number: ticket.number - by, epic: ticket.epic - by, deps: ticket.deps.map(dep => dep - by), files: ticket.files.length, acceptance: ticket.acceptance.length }))
    expect(shift(high, 5001)).toEqual(shift(low, 1001))
    expect(high.epics.map(epic => epic.tickets.map(n => n - 5001))).toEqual(low.epics.map(epic => epic.tickets.map(n => n - 1001)))
  })
})

describe('synthetic milestone generator: a valid DAG', () => {
  it('has only existing, earlier, in-window, non-self deps and no cycle, across seeds and densities', () => {
    for (const [seed, depDensity] of [
      [1, 0.3],
      [2, 1],
      ['dense', 1],
      ['sparse', 0.05],
    ] as const) {
      const { tickets, epics } = generateMilestone({ seed, depDensity })
      expect(dagProblems(tickets)).toEqual([])
      const numbers = new Set(tickets.map(ticket => ticket.number))
      for (const ticket of tickets) {
        for (const dep of ticket.deps) {
          expect(numbers.has(dep)).toBe(true)
          expect(dep).toBeLessThan(ticket.number)
          expect(ticket.number - dep).toBeLessThanOrEqual(DEP_WINDOW)
        }
        expect(new Set(ticket.deps).size).toBe(ticket.deps.length)
      }
      // Every ticket sits in exactly one epic, as a run of consecutive numbers, and epics are not tickets.
      expect(epics.flatMap(epic => epic.tickets).sort((a, b) => a - b)).toEqual([...numbers].sort((a, b) => a - b))
      for (const epic of epics) {
        expect(numbers.has(epic.number)).toBe(false)
        expect(epic.tickets).toEqual(epic.tickets.map((_, index) => (epic.tickets[0] as number) + index))
      }
    }
  })

  it('the validator names self, unknown and cyclic deps (so a clean result means something)', () => {
    expect(dagProblems([{ number: 5, deps: [5] }])).toEqual(['self:5'])
    expect(dagProblems([{ number: 5, deps: [9] }])).toEqual(['unknown:5->9'])
    expect(dagProblems([
      { number: 1, deps: [3] },
      { number: 2, deps: [1] },
      { number: 3, deps: [2] },
      { number: 4, deps: [] },
    ])).toEqual(['cycle:3'])
    // A repeated dep is one edge, not a cycle.
    expect(dagProblems([
      { number: 1, deps: [] },
      { number: 2, deps: [1, 1] },
    ])).toEqual([])
  })

  it('writes each ticket body with its acceptance checkboxes, files and deps', () => {
    const { tickets } = generateMilestone({ seed: 'bodies', depDensity: 1 })
    for (const ticket of tickets) {
      const boxes = ticket.body.split('\n').filter(line => line.startsWith('- [ ] '))
      expect(boxes).toEqual(ticket.acceptance.map(item => `- [ ] ${item}`))
      expect(ticket.acceptance.length).toBeGreaterThanOrEqual(2)
      for (const file of ticket.files) expect(ticket.body).toContain(`\`${file}\``)
      for (const dep of ticket.deps) expect(ticket.body).toContain(`#${dep}`)
    }
  })
})

describe('synthetic milestone generator: the knobs', () => {
  it('ticket and epic counts follow the options', () => {
    const milestone = generateMilestone({ seed: 'count', tickets: 37, epics: 4, firstNumber: 50 })
    expect(milestone.tickets).toHaveLength(37)
    expect(milestone.epics.map(epic => epic.number)).toEqual([50, 51, 52, 53])
    expect(milestone.tickets[0]?.number).toBe(54)
    expect(milestone.epics.every(epic => epic.tickets.length >= 9)).toBe(true)
    expect(Object.keys(milestone.files).filter(path => path.endsWith('.test.mjs'))).toHaveLength(37)
  })

  it('dep density 0 gives no deps; density 1 gives every ticket but the first at least one', () => {
    expect(generateMilestone({ seed: 'd', depDensity: 0 }).tickets.flatMap(ticket => ticket.deps)).toEqual([])
    const dense = generateMilestone({ seed: 'd', depDensity: 1 }).tickets
    expect(dense.slice(1).every(ticket => ticket.deps.length > 0)).toBe(true)
    const mid = generateMilestone({ seed: 'd', depDensity: 0.3 }).tickets.flatMap(ticket => ticket.deps).length
    expect(mid).toBeGreaterThan(0)
    expect(mid).toBeLessThan(dense.flatMap(ticket => ticket.deps).length)
  })

  it('file overlap 0 gives disjoint file sets; overlap 1 makes tickets share files', () => {
    const owners = (tickets: GeneratedTicket[]) => {
      const byFile = new Map<string, number>()
      for (const ticket of tickets) for (const file of ticket.files) byFile.set(file, (byFile.get(file) ?? 0) + 1)
      return [...byFile.values()]
    }
    const disjoint = generateMilestone({ seed: 'o', fileOverlap: 0 }).tickets
    expect(owners(disjoint).every(count => count === 1)).toBe(true)
    expect(disjoint.every(ticket => ticket.files.length === 1)).toBe(true)
    const shared = owners(generateMilestone({ seed: 'o', fileOverlap: 1 }).tickets)
    expect(shared.filter(count => count >= 2).length).toBeGreaterThan(0)
  })

  it('refuses knobs out of range', () => {
    expect(() => generateMilestone({ seed: 1, depDensity: 1.5 })).toThrow(RangeError)
    expect(() => generateMilestone({ seed: 1, fileOverlap: -0.1 })).toThrow(RangeError)
    expect(() => generateMilestone({ seed: 1, tickets: 0 })).toThrow(RangeError)
  })

  it('dep coupling: a ticket whose dep change is missing fails with coupling on and passes with it off', { timeout: 30_000 }, () => {
    for (const [depCoupling, expected] of [
      [true, 'fail'],
      [false, 'pass'],
    ] as const) {
      const milestone = generateMilestone({ seed: 'coupling', tickets: 20, depDensity: 1, depCoupling })
      const ticket = milestone.tickets.find(candidate => candidate.deps.length > 0) as GeneratedTicket
      const { root } = materialize(milestone)
      applyTicketChange(root, ticket)
      expect(runTests(root, [ticket.number])[String(ticket.number)]).toBe(expected)
      // With every dep's change in too, it passes either way.
      for (const dep of depClosure(milestone, ticket.number)) if (dep !== ticket.number) applyTicketChange(root, byNumber(milestone, dep))
      expect(runTests(root, [ticket.number])[String(ticket.number)]).toBe('pass')
    }
  })
})

describe('synthetic milestone generator: the repo', () => {
  it('every test fails at the base, a dep closure passes exactly itself, and all changes pass all', { timeout: 30_000 }, () => {
    const milestone = generateMilestone({ seed: 'repo', fileOverlap: 0.5 })
    const { root } = materialize(milestone)
    const all = milestone.tickets.map(ticket => ticket.number)
    const base = runTests(root, all)
    expect(Object.keys(base)).toHaveLength(100)
    expect(passing(base)).toEqual([])

    // A fixed sample (every 9th ticket, plain and shared-file changes), each with its dep closure.
    const sample = milestone.tickets.filter((_, index) => index % 9 === 0)
    expect(sample.some(ticket => ticket.change.length > 1)).toBe(true)
    expect(sample.some(ticket => ticket.change.length === 1)).toBe(true)
    const first = sample[0] as GeneratedTicket
    applyTicketChange(root, first)
    // The change edits exactly the predicted files, never the test.
    expect(gitIn(root, 'diff', '--name-only').split('\n').sort()).toEqual(first.files)
    const applied = new Set<number>([first.number])
    for (const ticket of sample.slice(1)) {
      for (const n of depClosure(milestone, ticket.number)) {
        if (applied.has(n)) continue
        applyTicketChange(root, byNumber(milestone, n))
        applied.add(n)
      }
    }
    expect(sample.flatMap(ticket => ticket.deps).length).toBeGreaterThan(0)
    expect(passing(runTests(root, all))).toEqual([...applied].sort((a, b) => a - b))

    // The rest, applied in reverse order: changes compose whatever the order.
    for (const ticket of [...milestone.tickets].reverse()) if (!applied.has(ticket.number)) applyTicketChange(root, ticket)
    expect(passing(runTests(root, all))).toEqual(all)
    // A ticket's verify_cmd is the runner on its own number.
    expect(first.verify_cmd.split(' ')).toEqual(['node', RUNNER_PATH, String(first.number)])
    // A change applies once: a second time finds nothing to edit.
    expect(() => applyTicketChange(root, first)).toThrow(Error)
  })

  it('refuses an edit whose find text occurs twice', () => {
    const { root } = materialize(generateMilestone({ seed: 'twice', tickets: 3 }))
    const edit = { path: 'twice.txt', find: 'x\n', replace: 'y\n' }
    writeFileSync(join(root, edit.path), 'x\nx\n')
    expect(() => applyTicketChange(root, { number: 1, change: [edit] })).toThrow(Error)
    writeFileSync(join(root, edit.path), 'x\n')
    applyTicketChange(root, { number: 1, change: [edit] })
    // cleanup removes the temp repo it made.
    made.splice(0).forEach(repo => repo.cleanup())
    expect(existsSync(root)).toBe(false)
  })

  it('two tickets editing the same shared module on parallel branches merge cleanly', () => {
    const milestone = generateMilestone({ seed: 'merge', fileOverlap: 1, depDensity: 0, tickets: 20 })
    const [x, y] = milestone.tickets.filter(ticket => ticket.files.includes('src/shared/s0.mjs')) as [GeneratedTicket, GeneratedTicket]
    expect(y).toBeDefined()
    const { root } = materialize(milestone)
    gitIn(root, 'checkout', '-q', '-b', 'tx')
    applyTicketChange(root, x)
    gitIn(root, 'commit', '-qam', 'tx')
    gitIn(root, 'checkout', '-q', 'main')
    applyTicketChange(root, y)
    gitIn(root, 'commit', '-qam', 'ty')
    gitIn(root, 'merge', '-q', '--no-edit', 'tx')
    expect(passing(runTests(root, [x.number, y.number]))).toEqual([x.number, y.number])
  })
})

describe('synthetic milestone generator: ledger shape', () => {
  it('imports the epics, then every ticket under its epic, with its deps and acceptance', () => {
    const milestone = generateMilestone({ seed: 'ledger', depDensity: 0.5 })
    let seq = 0
    const sink = {
      append: (input: AppendInput): CswarmEvent => ({ seq: ++seq, at: new Date(0).toISOString(), run_id: 'gen', v: 2, ...input }) as CswarmEvent,
    }
    const model = openMilestoneModel(sink)
    model.create('synthetic-ledger', 'synthetic')
    for (const epic of milestone.epics) model.importTicket(toEpicImport(epic, `tickets/${epic.number}.md`))
    for (const ticket of milestone.tickets) model.importTicket(toTicketImport(ticket, `tickets/${ticket.number}.md`))
    const state = model.state()
    expect(Object.keys(state?.tickets ?? {})).toHaveLength(105)
    for (const epic of milestone.epics) {
      const record = state?.tickets[String(epic.number)]
      expect(record?.parent).toBeNull()
      expect(record?.title).toBe(epic.title)
    }
    for (const ticket of milestone.tickets) {
      const record = state?.tickets[String(ticket.number)]
      expect(record?.deps).toEqual(ticket.deps)
      expect(record?.parent).toBe(ticket.epic)
      expect(record?.epic).toBe(ticket.epic)
      expect(state?.tickets[String(record?.parent)]?.number).toBe(ticket.epic)
      expect(record?.acceptance).toEqual(ticket.acceptance)
      expect(record?.status).toBe('PENDING')
    }
  })
})
