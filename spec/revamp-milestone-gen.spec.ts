// v0.2 E12.2 (#91) · the seeded synthetic milestone generator (design §3.13): the same seed gives the
// same DAG and byte-identical repo, the DAG is valid, the knobs (count, dep density, file overlap) do
// what they say, every ticket's test fails at the base and passes with its change, and the tickets
// fold into the milestone ledger as TICKET_IMPORTED events. Tests run with plain node, one process
// per check.

import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import { openMilestoneModel } from '../supervisor/milestone/model'
import type { AppendInput } from '../supervisor/kernel/log'
import { forbidNetwork } from './helpers'
import { RUNNER_PATH, applyTicketChange, dagProblems, filesDigest, generateMilestone, materializeMilestone, toTicketImport } from './support/milestone-gen'
import type { GeneratedTicket, SyntheticMilestone } from './support/milestone-gen'

forbidNetwork()

/** Runs the named tickets' tests in one node process: number -> pass | fail. */
function runTests(root: string, numbers: readonly number[]): Record<string, string> {
  const run = spawnSync(process.execPath, [RUNNER_PATH, ...numbers.map(String)], { cwd: root, encoding: 'utf8' })
  return JSON.parse(run.stdout) as Record<string, string>
}

function passing(results: Record<string, string>): number[] {
  return Object.entries(results)
    .filter(([, result]) => result === 'pass')
    .map(([number]) => Number(number))
    .sort((a, b) => a - b)
}

const dagOf = (milestone: SyntheticMilestone) => milestone.tickets.map(ticket => ({ number: ticket.number, epic: ticket.epic, deps: ticket.deps, files: ticket.files, title: ticket.title }))

describe('synthetic milestone generator: seeded and reproducible', () => {
  it('gives the same DAG, the same files and the same git tree for the same seed', () => {
    const first = generateMilestone({ seed: 'gate-1' })
    const second = generateMilestone({ seed: 'gate-1' })
    expect(second).toEqual(first)
    expect(first.tickets).toHaveLength(100)

    const a = materializeMilestone(first)
    const b = materializeMilestone(second)
    // The tree id is content-only (no author or commit time), unlike the commit sha.
    expect(b.tree).toBe(a.tree)
    expect(b.repo.git('ls-tree', '-r', 'HEAD')).toBe(a.repo.git('ls-tree', '-r', 'HEAD'))
  })

  it('gives a different DAG and different files for a different seed', () => {
    const one = generateMilestone({ seed: 'gate-1' })
    const two = generateMilestone({ seed: 'gate-2' })
    expect(dagOf(two)).not.toEqual(dagOf(one))
    expect(two.tickets.map(ticket => ticket.deps)).not.toEqual(one.tickets.map(ticket => ticket.deps))
    expect(filesDigest(two.files)).not.toBe(filesDigest(one.files))
    // Numbering is a knob, not seeded: both start at the same first ticket.
    expect(two.tickets[0]?.number).toBe(one.tickets[0]?.number)
  })
})

describe('synthetic milestone generator: a valid DAG', () => {
  it('has only existing, earlier, non-self deps and no cycle, across seeds and densities', () => {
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
        }
        expect(new Set(ticket.deps).size).toBe(ticket.deps.length)
      }
      // Every ticket sits in exactly one epic, and epics are not tickets.
      expect(epics.flatMap(epic => epic.tickets).sort((a, b) => a - b)).toEqual([...numbers].sort((a, b) => a - b))
      for (const epic of epics) expect(numbers.has(epic.number)).toBe(false)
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
})

describe('synthetic milestone generator: the repo', () => {
  it('every test fails at the base, a change passes exactly its own ticket, and all changes pass all', () => {
    const milestone = generateMilestone({ seed: 'repo', fileOverlap: 0.5 })
    const { root, repo } = materializeMilestone(milestone)
    const all = milestone.tickets.map(ticket => ticket.number)
    expect(passing(runTests(root, all))).toEqual([])
    expect(Object.keys(runTests(root, all))).toHaveLength(100)

    // A fixed sample: every 9th ticket, holding both plain and shared-file changes.
    const sample = milestone.tickets.filter((_, index) => index % 9 === 0)
    expect(sample.some(ticket => ticket.change.length > 1)).toBe(true)
    expect(sample.some(ticket => ticket.change.length === 1)).toBe(true)
    const first = sample[0] as GeneratedTicket
    applyTicketChange(root, first)
    // The change edits exactly the predicted files, never the test.
    expect(repo.git('diff', '--name-only').split('\n').sort()).toEqual(first.files)
    for (const ticket of sample.slice(1)) applyTicketChange(root, ticket)
    expect(passing(runTests(root, all))).toEqual(sample.map(ticket => ticket.number))

    // The rest, applied in reverse order: changes compose whatever the order.
    for (const ticket of [...milestone.tickets].reverse()) if (!sample.includes(ticket)) applyTicketChange(root, ticket)
    expect(passing(runTests(root, all))).toEqual(all)
    // A ticket's verify_cmd is the runner on its own number.
    expect(first.verify_cmd.split(' ')).toEqual(['node', RUNNER_PATH, String(first.number)])
    // A change applies once: a second time finds nothing to edit.
    expect(() => applyTicketChange(root, first)).toThrow(Error)
  })
})

describe('synthetic milestone generator: shared files merge', () => {
  it('two tickets editing the same shared module on parallel branches merge cleanly', () => {
    const milestone = generateMilestone({ seed: 'merge', fileOverlap: 1, tickets: 20 })
    const [x, y] = milestone.tickets.filter(ticket => ticket.files.includes('src/shared/s0.mjs'))
    expect(y).toBeDefined()
    const { root, repo } = materializeMilestone(milestone)
    repo.git('checkout', '-q', '-b', 'tx')
    applyTicketChange(root, x as GeneratedTicket)
    repo.commit('tx')
    repo.git('checkout', '-q', 'main')
    applyTicketChange(root, y as GeneratedTicket)
    repo.commit('ty')
    const merge = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'merge', '-q', '--no-edit', 'tx'], { encoding: 'utf8' })
    expect(merge.status).toBe(0)
    expect(passing(runTests(root, [(x as GeneratedTicket).number, (y as GeneratedTicket).number]))).toHaveLength(2)
  })
})

describe('synthetic milestone generator: ledger shape', () => {
  it('imports every ticket into the milestone model with its deps, epic and acceptance', () => {
    const milestone = generateMilestone({ seed: 'ledger', depDensity: 0.5 })
    let seq = 0
    const sink = {
      append: (input: AppendInput): CswarmEvent => ({ seq: ++seq, at: new Date(0).toISOString(), run_id: 'gen', v: 2, ...input }) as CswarmEvent,
    }
    const model = openMilestoneModel(sink)
    model.create('synthetic-ledger', 'synthetic')
    for (const ticket of milestone.tickets) model.importTicket(toTicketImport(ticket, `tickets/${ticket.number}.md`, milestone.options.seed))
    const state = model.state()
    expect(Object.keys(state?.tickets ?? {})).toHaveLength(100)
    for (const ticket of milestone.tickets) {
      const record = state?.tickets[String(ticket.number)]
      expect(record?.deps).toEqual(ticket.deps)
      expect(record?.epic).toBe(ticket.epic)
      expect(record?.acceptance).toEqual(ticket.acceptance)
      expect(record?.status).toBe('PENDING')
    }
  })
})
