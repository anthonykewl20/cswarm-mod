// v0.2 E7.9 (#69, audit F26): the plan-time seam check runs on the depends_on graph, never on wave
// placement. Packing follows measured spec-card bytes (admitted tokens) and the wave width, so a
// seam verdict that read the packing could change when a seam_contract re-packed the plan.
import { describe, expect, it } from 'vitest'

import type { SpecCard } from '../shared/schemas'
import { planCheck, planCheckTask } from '../supervisor/plan-check'
import type { PlanCheckInput, PlanCheckTask } from '../supervisor/plan-check'
import { packWaves } from '../supervisor/plan-waves'

type Candidates = Parameters<typeof packWaves>[0]

const CARD: SpecCard = {
  why: 'Payout responses carry the fee header',
  playbook: 'bugfix',
  door_type: 'two_way',
  verbatim_literals: [],
  boundary_matrix: [],
  error_partition: ['ESCROW_HOLD_EXPIRED -> 409', 'otherwise: 500 INTERNAL'],
}

const taskOf = (id: string, edits: string[], deps: string[] = [], card: SpecCard = CARD): PlanCheckTask => ({ task_id: id, contract: 'Wire the handler', edit_targets: edits, read_only_refs: [], depends_on: deps, spec_card: card })

const candidatesOf = (tasks: readonly PlanCheckTask[]): Candidates =>
  tasks.map(task => ({
    task_id: task.task_id,
    title: task.task_id,
    raw: {},
    payload: { edit_targets: [...(task.edit_targets ?? [])], read_only_refs: [...(task.read_only_refs ?? [])] },
    depends_on: [...(task.depends_on ?? [])],
    satisfies_outcomes: [],
    produces_proofs: [],
    receipt_hash: '',
  })) as unknown as Candidates

/** The wave of each task in a packing, as plan_waves and SpawnGate used to hand it to the check. */
function waveOfPacking(tasks: readonly PlanCheckTask[], maxPerWave: number, tokens: ReadonlyMap<string, number>): (id: string) => number | undefined {
  const waves = new Map<string, number>()
  packWaves(candidatesOf(tasks), maxPerWave, tokens).forEach((ids, index) => ids.forEach(id => waves.set(id, index + 1)))
  return id => waves.get(id)
}

/** The ids refused for a missing seam, sorted; `waveOf` rides along as an untyped caller would send it. */
function seamVerdicts(tasks: readonly PlanCheckTask[], importsOf: (path: string) => readonly string[], waveOf?: (id: string) => number | undefined): string[] {
  const input = { tasks: [...tasks], missionLiterals: [], importsOf, ...(waveOf === undefined ? {} : { waveOf }) } as PlanCheckInput
  return planCheck(input)
    .filter(issue => issue.code === 'PLAN_CHECK_MISSING_SEAM')
    .map(issue => issue.task_id as string)
    .sort()
}

/** SpawnGate's per-task path, with the board's waves the same way. */
function spawnVerdicts(tasks: readonly PlanCheckTask[], importsOf: (path: string) => readonly string[], waveOf?: (id: string) => number | undefined): string[] {
  const ctx = { tasks, importsOf, ...(waveOf === undefined ? {} : { waveOf }) } as Parameters<typeof planCheckTask>[1]
  return tasks
    .filter(task => planCheckTask(task, ctx).some(issue => issue.code === 'PLAN_CHECK_MISSING_SEAM'))
    .map(task => task.task_id)
    .sort()
}

/** mulberry32: a seeded generator, so every run checks the same plans. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = <T>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)] as T

function shuffled<T>(next: () => number, items: readonly T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[out[i], out[j]] = [out[j] as T, out[i] as T]
  }
  return out
}

const FILES = Array.from({ length: 8 }, (_, index) => `src/m${index}.ts`)

/** A random acyclic plan (a task depends only on lower-numbered ones) and a random 1-hop import map. */
function randomPlan(next: () => number): { tasks: PlanCheckTask[]; importsOf: (path: string) => readonly string[] } {
  const count = 4 + Math.floor(next() * 5)
  const tasks: PlanCheckTask[] = []
  for (let index = 0; index < count; index++) {
    const id = `T${index + 1}`
    const edits = [...new Set([pick(next, FILES), ...(next() < 0.3 ? [pick(next, FILES)] : [])])]
    const deps = tasks.filter(() => next() < 0.25).map(task => task.task_id)
    tasks.push(taskOf(id, edits, deps))
  }
  const imports = new Map(FILES.map(file => [file, FILES.filter(other => other !== file && next() < 0.3)]))
  return { tasks, importsOf: path => imports.get(path) ?? [] }
}

describe('#69: seam verdicts are invariant under re-packing', () => {
  it('property: permuting the tasks and re-packing them (wave width, measured tokens) never changes a seam verdict', () => {
    const next = rng(69)
    let wavesOnlySeams = 0
    for (let plan = 0; plan < 60; plan++) {
      const { tasks, importsOf } = randomPlan(next)
      const reference = seamVerdicts(tasks, importsOf)
      expect(spawnVerdicts(tasks, importsOf), `plan ${plan}: spawn path`).toEqual(reference)
      for (let trial = 0; trial < 6; trial++) {
        const permuted = shuffled(next, tasks)
        const tokens = new Map(tasks.map(task => [task.task_id, Math.floor(next() * 50_000)]))
        const waveOf = waveOfPacking(permuted, 1 + Math.floor(next() * 3), tokens)
        // Generator coverage: an importer packed after a task it does not depend on, editing what it imports.
        if (permuted.some(task => permuted.some(other => (waveOf(other.task_id) ?? 0) < (waveOf(task.task_id) ?? 0) && !(task.depends_on ?? []).includes(other.task_id) && (task.edit_targets ?? []).some(file => importsOf(file).some(path => (other.edit_targets ?? []).includes(path)))))) wavesOnlySeams++
        expect(seamVerdicts(permuted, importsOf, waveOf), `plan ${plan} trial ${trial}`).toEqual(reference)
        expect(spawnVerdicts(permuted, importsOf, waveOf), `plan ${plan} trial ${trial}: spawn path`).toEqual(reference)
      }
    }
    expect(wavesOnlySeams).toBeGreaterThan(20)
  })

  it('F26: the importer of a file an independent task edits is no seam, before or after it in the packing', () => {
    const store = taskOf('T1', ['src/store.ts'])
    const handler = taskOf('T2', ['src/handler.ts'])
    const importsOf = (path: string) => (path === 'src/handler.ts' ? ['src/store.ts'] : [])
    // One task per wave; the bigger task packs first (a seam_contract's bytes can flip this order).
    const storeFirst = waveOfPacking([store, handler], 1, new Map([['T1', 9_000], ['T2', 1_000]]))
    const handlerFirst = waveOfPacking([store, handler], 1, new Map([['T1', 1_000], ['T2', 9_000]]))
    expect([storeFirst('T1'), storeFirst('T2'), handlerFirst('T1'), handlerFirst('T2')]).toEqual([1, 2, 2, 1])
    expect(seamVerdicts([store, handler], importsOf, storeFirst)).toEqual([])
    expect(seamVerdicts([store, handler], importsOf, handlerFirst)).toEqual([])
  })

  it('a depends_on seam stays in every packing: a seam_contract naming an independent task\'s file never silences it', () => {
    const store = taskOf('T1', ['src/store.ts'])
    const other = taskOf('T3', ['src/other.ts'])
    const importsOf = (path: string) => (path === 'src/handler.ts' ? ['src/store.ts'] : [])
    const misnamed = taskOf('T2', ['src/handler.ts'], ['T1'], { ...CARD, seam_contract: { upstream_files: ['src/other.ts'], invariant: 'load(id) returns the row' } })
    const plan = [store, misnamed, other]
    for (const width of [1, 2, 3]) {
      for (const tokens of [new Map([['T3', 50_000]]), new Map([['T2', 50_000]])]) {
        expect(seamVerdicts(plan, importsOf, waveOfPacking(plan, width, tokens)), `width ${width}`).toEqual(['T2'])
      }
    }
  })
})
