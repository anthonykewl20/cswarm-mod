// v0.2 E5.2 (#47) · conflict footprints (design §3.7, audit engine M11): edit targets, generated files,
// verify/models outputs and verify ledger rows. An overlap matrix including model outputs, a seeded
// parity check (shared DAG keys <=> conflict; no ledger => plan-waves' rule unchanged), and a seeded
// scheduling run in which two overlapping tasks are never running together. No model, network or clock.
import { beforeAll, describe, expect, it } from 'vitest'

import { fileFootprint, tasksConflict } from '../supervisor/plan-waves'
import { buildDag, readySet } from '../supervisor/schedule/dag'
import type { DagTask } from '../supervisor/schedule/dag'
import { footprintKeys, footprintsConflict, taskFootprint } from '../supervisor/schedule/footprint'
import type { FootprintLedgerRow, FootprintTask } from '../supervisor/schedule/footprint'
import { forbidNetwork } from './helpers'

beforeAll(forbidNetwork)

function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const MODEL = 'verify/models/bank.model.mjs'

const ROWS: FootprintLedgerRow[] = [
  { property_id: 'bank-conservation', covered_files: ['src/a.ts', 'src/b.ts'], model_export: `${MODEL}#model` },
  { property_id: 'anchor-ef', covered_files: ['src/e.ts', 'src/f.ts'], model_export: 'test:anchor' },
]

const task = (task_id: string, fields: Partial<FootprintTask> = {}): FootprintTask => ({ task_id, edit_targets: [], read_only_refs: [], ...fields })

const MATRIX: FootprintTask[] = [
  task('A', { edit_targets: ['src/a.ts'] }),
  task('B', { edit_targets: ['src/b.ts'] }),
  task('C', { read_only_refs: ['src/a.ts'] }),
  task('D', { read_only_refs: ['src/a.ts:1-5'] }),
  task('E', { edit_targets: ['src/e.ts'] }),
  task('F', { edit_targets: ['src/f.ts'] }),
  task('G', { edit_targets: [MODEL] }),
  task('H', { read_only_refs: [MODEL] }),
  task('I', { exclusive_resources: ['src/e.ts', 'db'] }),
  task('J', { edit_targets: ['src/j.ts'], generated_files: ['dist/out.json'] }),
  task('K', { read_only_refs: ['dist/out.json'] }),
  task('L', { edit_targets: ['src/l.ts'], read_only_refs: ['src/c.ts'] }),
]

function pairs(tasks: readonly FootprintTask[], conflict: (u: FootprintTask, v: FootprintTask) => boolean): string[] {
  const out: string[] = []
  tasks.forEach((u, i) => tasks.slice(i + 1).forEach(v => conflict(u, v) && out.push(`${u.task_id}-${v.task_id}`)))
  return out
}

function keysShare(keys: ReadonlyMap<string, readonly string[]>, u: string, v: string): boolean {
  const mine = new Set(keys.get(u))
  return (keys.get(v) ?? []).some(key => mine.has(key))
}

describe('E5.2 footprint overlap matrix', () => {
  const expected = ['A-B', 'A-C', 'A-D', 'A-G', 'A-H', 'B-G', 'B-H', 'E-F', 'E-I', 'G-H', 'J-K']

  it('conflicts on shared ledger rows and their model files, not only on shared edit targets', () => {
    expect(pairs(MATRIX, (u, v) => footprintsConflict(taskFootprint(u, ROWS), taskFootprint(v, ROWS)))).toEqual(expected)
  })

  it('gives two tasks a shared DAG key exactly when they conflict', () => {
    const keys = footprintKeys(MATRIX, ROWS)
    expect([...keys.keys()]).toEqual(MATRIX.map(t => t.task_id))
    expect(pairs(MATRIX, (u, v) => keysShare(keys, u.task_id, v.task_id))).toEqual(expected)
  })

  it('a task editing covered code writes the row and its model; a test-anchor row adds no model', () => {
    const a = taskFootprint(MATRIX[0] as FootprintTask, ROWS)
    expect([...a.edits].sort()).toEqual(['src/a.ts', MODEL])
    expect([...a.rows]).toEqual(['bank-conservation'])
    const e = taskFootprint(MATRIX[4] as FootprintTask, ROWS)
    expect([...e.edits]).toEqual(['src/e.ts'])
    expect([...e.rows]).toEqual(['anchor-ef'])
  })

  it('M11: siblings editing different files under one model row did not conflict under the edit-target rule alone', () => {
    const [a, b] = MATRIX as [FootprintTask, FootprintTask]
    expect(tasksConflict(fileFootprint(a), fileFootprint(b))).toBe(false)
    const keys = footprintKeys([a, b], ROWS)
    const dag = buildDag([a, b].map(t => ({ task_id: t.task_id, deps: [], footprint: keys.get(t.task_id) ?? [] })))
    expect(readySet(dag, { task_states: { A: { status: 'RUNNING' }, B: { status: 'QUEUED' } } })).toEqual([])
    expect(readySet(dag, { task_states: { A: { status: 'MERGED' }, B: { status: 'QUEUED' } } })).toEqual(['B'])
  })

  it('a row reached through a shared model file is touched too', () => {
    const rows: FootprintLedgerRow[] = [
      { property_id: 'm-one', covered_files: ['src/m.ts'], model_export: 'verify/models/m.model.mjs#one' },
      { property_id: 'm-two', covered_files: ['src/n.ts'], model_export: 'verify/models/m.model.mjs#two' },
    ]
    expect([...taskFootprint(task('M', { edit_targets: ['src/m.ts'] }), rows).rows]).toEqual(['m-one', 'm-two'])
    // Listed before the row that adds its model: only a closure to a fixpoint reaches it.
    expect([...taskFootprint(task('M', { edit_targets: ['src/m.ts'] }), [...rows].reverse()).rows].sort()).toEqual(['m-one', 'm-two'])
  })
})

const FILES = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', MODEL, 'verify/models/x.model.mjs', 'dist/g.json']

function randomTasks(rand: () => number, n: number): FootprintTask[] {
  const some = (p: number): string[] => FILES.filter(() => rand() < p)
  return Array.from({ length: n }, (_, i) =>
    task(`t${i}`, {
      edit_targets: some(0.15),
      read_only_refs: some(0.2).map(file => (rand() < 0.3 ? `${file}:1-9` : file)),
      ...(rand() < 0.3 ? { exclusive_resources: rand() < 0.5 ? ['db'] : some(0.15) } : {}),
      ...(rand() < 0.2 ? { generated_files: ['dist/g.json'] } : {}),
    }),
  )
}

function randomRows(rand: () => number): FootprintLedgerRow[] {
  return Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) => ({
    property_id: `p${i}`,
    covered_files: FILES.slice(0, 5).filter(() => rand() < 0.3),
    model_export: rand() < 0.5 ? `${rand() < 0.5 ? MODEL : 'verify/models/x.model.mjs'}#m` : 'test:anchor',
  }))
}

describe('E5.2 footprint parity (seeded)', () => {
  it('shared keys <=> footprintsConflict, and with no ledger the plan-waves rule is unchanged', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed)
      const tasks = randomTasks(rand, 7)
      const rows = randomRows(rand)
      const keys = footprintKeys(tasks, rows)
      const bare = footprintKeys(tasks, [])
      for (const [i, u] of tasks.entries()) {
        for (const v of tasks.slice(i + 1)) {
          const conflict = footprintsConflict(taskFootprint(u, rows), taskFootprint(v, rows))
          expect(keysShare(keys, u.task_id, v.task_id), `seed ${seed}: ${u.task_id}/${v.task_id}`).toBe(conflict)
          const plain = tasksConflict(
            { ...fileFootprint(u), edits: new Set([...u.edit_targets, ...(u.generated_files ?? [])]) },
            { ...fileFootprint(v), edits: new Set([...v.edit_targets, ...(v.generated_files ?? [])]) },
          )
          expect(keysShare(bare, u.task_id, v.task_id), `seed ${seed}: bare ${u.task_id}/${v.task_id}`).toBe(plain)
        }
      }
    }
  })

  it('two tasks whose footprints overlap never run concurrently', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const rand = prng(seed)
      const tasks = randomTasks(rand, 8)
      const rows = randomRows(rand)
      const keys = footprintKeys(tasks, rows)
      const dag = buildDag(tasks.map((t): DagTask => ({ task_id: t.task_id, deps: [], footprint: keys.get(t.task_id) ?? [] })))
      const fp = new Map(tasks.map(t => [t.task_id, taskFootprint(t, rows)]))
      const states: Record<string, { status: 'QUEUED' | 'RUNNING' | 'MERGED' }> = Object.fromEntries(tasks.map(t => [t.task_id, { status: 'QUEUED' as const }]))
      let steps = 0
      while (Object.values(states).some(s => s.status !== 'MERGED')) {
        expect(++steps, `seed ${seed}: no progress`).toBeLessThan(100)
        // Start every task the ready-set allows, one at a time against a fresh ready-set.
        for (let next = readySet(dag, { task_states: states })[0]; next !== undefined; next = readySet(dag, { task_states: states })[0]) {
          states[next] = { status: 'RUNNING' }
        }
        const running = tasks.filter(t => states[t.task_id]?.status === 'RUNNING').map(t => t.task_id)
        const clashes = running.flatMap((u, i) => running.slice(i + 1).filter(v => footprintsConflict(fp.get(u)!, fp.get(v)!)).map(v => `${u}-${v}`))
        expect(clashes, `seed ${seed}`).toEqual([])
        const done = running[Math.floor(rand() * running.length)] as string
        states[done] = { status: 'MERGED' }
      }
    }
  })
})
