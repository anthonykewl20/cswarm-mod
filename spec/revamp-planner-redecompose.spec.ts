// v0.2 E7.7 (#67, design §3.6, audit F22): ADaPT re-decomposition splits only the failing task (its
// children inherit its deps and footprint; its dependents are rewired; the parent is superseded), and
// a MUST_SPLIT loop (the same split result twice) parks the task NEEDS_USER instead of re-planning
// until turns run out. Every planner and measure here is scripted: no model is called.
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { CswarmEvent } from '../shared/events'
import { openTaskMachine } from '../supervisor/exec/task-machine'
import { openEventLog, readEventLog } from '../supervisor/kernel/log'
import type { NormalizeMeasure } from '../supervisor/planner/normalize'
import {
  MUST_SPLIT_LOOP_REPEATS,
  REDECOMPOSE_ATTEMPT_KIND,
  recordRedecomposition,
  redecompose,
  splitFingerprint,
  splitTask,
} from '../supervisor/planner/redecompose'
import type { RedecomposeInput, SplitContext } from '../supervisor/planner/redecompose'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { cleanupTemp, forbidNetwork, tempDir } from './helpers'

forbidNetwork()

const codeOf = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return (error as { code?: unknown }).code
  }
  return 'NO_THROW'
}
afterAll(cleanupTemp)

/** Timeouts never fire; a backoff returns at once. No wall clock is read. */
const clock: ActivityClock = {
  now: () => 0,
  sleep: (ms, signal) =>
    ms >= 60_000
      ? new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true }))
      : Promise.resolve(),
}

const task = (id: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  task_id: id,
  tier: 'sonnet',
  depends_on: [],
  edit_targets: [],
  read_only_refs: [],
  contract: `do ${id}`,
  verify_cmd: 'npm test',
  satisfies_outcomes: [],
  produces_proofs: [],
  receipt_hash: `${id}-receipt`,
  ...fields,
})

/** T1 -> T2 -> T3, T4 independent. T2 (two files) is the one that no longer fits. */
function plan(): Record<string, unknown>[] {
  return [
    task('T1', { edit_targets: ['src/base.ts'] }),
    task('T2', { depends_on: ['T1'], edit_targets: ['src/a.ts', 'src/b.ts'], read_only_refs: ['src/base.ts:1-40'], satisfies_outcomes: ['O-2'], produces_proofs: ['PR-2'] }),
    task('T3', { depends_on: ['T2', 'T1'], edit_targets: ['src/c.ts'], read_only_refs: ['src/a.ts'] }),
    task('T4', { edit_targets: ['src/d.ts'] }),
  ]
}

const halves = (a = 'T2a', b = 'T2b'): Record<string, unknown>[] => [
  { task_id: a, tier: 'sonnet', edit_targets: ['src/a.ts'], read_only_refs: ['src/base.ts:1-20'], contract: 'do a', verify_cmd: 'npm test', satisfies_outcomes: ['O-2'] },
  { task_id: b, tier: 'sonnet', depends_on: [a], edit_targets: ['src/b.ts'], read_only_refs: ['src/a.ts'], contract: 'do b', verify_cmd: 'npm test', produces_proofs: ['PR-2'] },
]

/** ADMIT every candidate, except those whose edit targets include a file in `oversized`. */
function measureBy(oversized: readonly string[] = []): NormalizeMeasure & { calls: string[] } {
  const calls: string[] = []
  const measure = async (candidate: Record<string, unknown>, head: string) => {
    calls.push(`${String(candidate.task_id)}@${head}`)
    const edits = (candidate.edit_targets as string[] | undefined) ?? []
    return edits.some(file => oversized.includes(file))
      ? { verdict: 'MUST_SPLIT', measured_initial: 90_000, max_initial_allowed: 60_000 }
      : { verdict: 'ADMIT', receipt_hash: `${String(candidate.task_id)}@${head}` }
  }
  return Object.assign(measure, { calls })
}

const oversized = { kind: 'OVERSIZED_AT_HEAD' as const, measured_at: 'old-head', measured_initial: 90_000, max_initial_allowed: 60_000 }
const ids = (tasks: readonly Record<string, unknown>[]): unknown[] => tasks.map(item => item.task_id)

function input(propose: (ctx: SplitContext) => readonly Record<string, unknown>[], extra: Partial<RedecomposeInput> = {}) {
  const seen: SplitContext[] = []
  const tasks = plan()
  return {
    seen,
    tasks,
    input: {
      tasks,
      task_id: 'T2',
      reason: oversized,
      head: 'new-head',
      propose: async (ctx: SplitContext) => {
        seen.push(ctx)
        return propose(ctx)
      },
      measure: measureBy(),
      run: { clock },
      ...extra,
    } satisfies RedecomposeInput,
  }
}

describe('re-decomposition touches only the failing task and its edges', () => {
  it('an oversized task at a new head is split into 2; its siblings are the same objects, its dependent is rewired', async () => {
    const measure = measureBy()
    const { tasks, input: request } = input(() => halves(), { measure })
    const result = await redecompose(request)
    expect(result.status).toBe('SPLIT')
    if (result.status !== 'SPLIT') throw new Error('not split')
    const out = result.plan.tasks
    expect(ids(out)).toEqual(['T1', 'T2a', 'T2b', 'T3', 'T4'])
    // Siblings untouched: not copies, the very objects given.
    expect(out[0]).toBe(tasks[0])
    expect(out[4]).toBe(tasks[3])
    // The children inherit the parent's deps (T2b keeps its sibling dep too), and are measured at the new head.
    expect(out[1]).toMatchObject({ depends_on: ['T1'], receipt_hash: 'T2a@new-head' })
    expect(out[2]).toMatchObject({ depends_on: ['T1', 'T2a'], receipt_hash: 'T2b@new-head' })
    expect(measure.calls).toEqual(['T2a@new-head', 'T2b@new-head'])
    // The parent's edge: T3 waits on both children now, and on nothing else new.
    expect(out[3]).toEqual({ ...(tasks[2] as object), depends_on: ['T2a', 'T2b', 'T1'] })
    expect(result.plan.rewired).toEqual(['T3'])
    expect(result.plan.superseded).toEqual({ ...(tasks[1] as object), superseded_by: ['T2a', 'T2b'] })
    // The input plan is not changed.
    expect(ids(tasks)).toEqual(['T1', 'T2', 'T3', 'T4'])
    expect(tasks[2]?.depends_on).toEqual(['T2', 'T1'])
  })

  it('a child outside the parent footprint, a foreign dep, a dropped edit target or outcome, a cycle and a lone child are refused by code', () => {
    const codes = (drafts: Record<string, unknown>[]): string[] => {
      const split = splitTask(plan(), 'T2', drafts)
      return split.ok ? [] : split.refusals.map(item => item.code)
    }
    const [a, b] = halves() as [Record<string, unknown>, Record<string, unknown>]
    expect(codes([a, { ...b, edit_targets: ['src/b.ts', 'src/d.ts'] }])).toEqual(['SPLIT_OUTSIDE_FOOTPRINT'])
    expect(codes([a, { ...b, read_only_refs: ['src/secret.ts'] }])).toEqual(['SPLIT_OUTSIDE_FOOTPRINT'])
    expect(codes([a, { ...b, depends_on: ['T4'] }])).toEqual(['SPLIT_FOREIGN_DEPENDENCY'])
    expect(codes([a, { ...b, edit_targets: [] }])).toEqual(['SPLIT_DROPS_COVERAGE'])
    expect(codes([{ ...a, satisfies_outcomes: [] }, b])).toEqual(['SPLIT_DROPS_COVERAGE'])
    expect(codes([{ ...a, depends_on: ['T2b'] }, b])).toEqual(['SPLIT_DEPENDENCY_CYCLE'])
    expect(codes([{ ...a, edit_targets: ['src/a.ts', 'src/b.ts'], produces_proofs: ['PR-2'] }])).toEqual(['SPLIT_TOO_FEW_CHILDREN'])
    expect(codes([a, { ...b, task_id: 'T4' }])).toEqual(['SPLIT_INVALID_CHILD_ID'])
    expect(codes(halves())).toEqual([])
  })

  it('every proof, exclusive resource and generated file stays inside the parent; a child id must be safe and unique; list fields must be lists', () => {
    const tasks = plan().map(item => (item.task_id === 'T2' ? { ...item, exclusive_resources: ['port:3000'], generated_files: ['dist/a.js'] } : item))
    const codes = (drafts: Record<string, unknown>[]): string[] => {
      const split = splitTask(tasks, 'T2', drafts)
      return split.ok ? [] : split.refusals.map(item => item.code)
    }
    const [a, b] = halves() as [Record<string, unknown>, Record<string, unknown>]
    const held = { ...a, exclusive_resources: ['port:3000'], generated_files: ['dist/a.js'] }
    expect(codes([held, b])).toEqual([])
    expect(codes([a, { ...b, produces_proofs: [] }])).toEqual(['SPLIT_DROPS_COVERAGE'])
    expect(codes([{ ...held, exclusive_resources: ['port:4000'] }, b])).toEqual(['SPLIT_OUTSIDE_FOOTPRINT'])
    expect(codes([{ ...held, generated_files: ['dist/z.js'] }, b])).toEqual(['SPLIT_OUTSIDE_FOOTPRINT'])
    // The parent only reads src/base.ts: a child may read it, never edit it.
    expect(codes([{ ...a, edit_targets: ['src/a.ts', 'src/base.ts'] }, b])).toEqual(['SPLIT_OUTSIDE_FOOTPRINT'])
    expect(codes([a, { ...b, task_id: 'T2a', depends_on: [] }])).toEqual(['SPLIT_INVALID_CHILD_ID'])
    expect(codes([{ ...a, task_id: '../a' }, { ...b, depends_on: ['../a'] }])).toEqual(['SPLIT_INVALID_CHILD_ID'])
    expect(codes([{ ...a, edit_targets: 'src/a.ts' }, b])).toEqual(['SPLIT_MALFORMED_CHILD'])
    expect(codes([a, null as unknown as Record<string, unknown>])).toEqual(['SPLIT_MALFORMED_CHILD'])
  })

  it('a refused split is retried with its reasons, and the second, different split is admitted', async () => {
    const { seen, input: request } = input(ctx => (ctx.attempt === 1 ? [halves()[0] as Record<string, unknown>, { ...(halves()[1] as object), edit_targets: ['src/b.ts', 'src/x.ts'] }] : halves()))
    const result = await redecompose(request)
    expect(result).toMatchObject({ status: 'SPLIT', attempts: 2 })
    expect(seen[1]?.reasons[0]).toMatch(/^SPLIT_OUTSIDE_FOOTPRINT/)
    expect(seen.map(ctx => ctx.reason)).toEqual([oversized, oversized])
  })
})

describe('a MUST_SPLIT loop is detected and parked', () => {
  it('the same split result twice (renamed children) parks the task NEEDS_USER MUST_SPLIT_LOOP after 2 attempts, not K', async () => {
    const { seen, input: request } = input(ctx => halves(`T2a${ctx.attempt}`, `T2b${ctx.attempt}`), { measure: measureBy(['src/b.ts']), maxAttempts: 5 })
    const result = await redecompose(request)
    expect(result).toMatchObject({ status: 'NEEDS_USER', code: 'MUST_SPLIT_LOOP', attempts: MUST_SPLIT_LOOP_REPEATS })
    expect(seen).toHaveLength(2)
    if (result.status !== 'NEEDS_USER') throw new Error('not parked')
    expect(result.failure).toMatchObject({ class: ErrorClass.PREREQUISITE, code: 'MUST_SPLIT_LOOP' })
    expect(new Set(result.fingerprints).size).toBe(1)
  })

  it('different failing splits are not a loop: K attempts end PLAN_NEEDS_USER', async () => {
    const contracts = ['one', 'two', 'three']
    const { seen, input: request } = input(ctx => halves().map(child => ({ ...child, contract: `${String(child.contract)} ${contracts[ctx.attempt - 1]}` })), { measure: measureBy(['src/b.ts']), maxAttempts: 3 })
    const result = await redecompose(request)
    expect(result).toMatchObject({ status: 'NEEDS_USER', code: 'PLAN_NEEDS_USER', attempts: 3 })
    expect(seen).toHaveLength(3)
    if (result.status !== 'NEEDS_USER') throw new Error('not parked')
    expect(new Set(result.fingerprints).size).toBe(3)
  })

  it('a repeated structural refusal is a loop too', async () => {
    const lone = (): Record<string, unknown>[] => [{ ...(halves()[0] as object), edit_targets: ['src/a.ts', 'src/b.ts'], produces_proofs: ['PR-2'] }]
    const { input: request } = input(lone, { maxAttempts: 5 })
    expect(await redecompose(request)).toMatchObject({ status: 'NEEDS_USER', code: 'MUST_SPLIT_LOOP', attempts: 2 })
  })

  it('a fingerprint written by an earlier run counts: the first repeat after a restart is the loop', async () => {
    const dir = join(tempDir(), 'log')
    const log = openEventLog(dir, { runId: 'run-1' })
    try {
      const first = input(() => halves(), { measure: measureBy(['src/b.ts']), maxAttempts: 1, sink: log })
      expect(await redecompose(first.input)).toMatchObject({ status: 'NEEDS_USER', code: 'PLAN_NEEDS_USER', attempts: 1 })
    } finally {
      log.close()
    }
    const history = [...readEventLog(dir)]
    expect(history.filter(event => event.kind === REDECOMPOSE_ATTEMPT_KIND)).toHaveLength(1)
    const second = input(() => halves('T2x', 'T2y'), { measure: measureBy(['src/b.ts']), maxAttempts: 3, history })
    expect(await redecompose(second.input)).toMatchObject({ status: 'NEEDS_USER', code: 'MUST_SPLIT_LOOP', attempts: 1 })
    // Another task's fingerprints never count.
    const other = input(() => halves('T2x', 'T2y'), { measure: measureBy(['src/b.ts']), maxAttempts: 1, history: history.map(event => ({ ...event, data: { ...event.data, task_id: 'T9' } })) })
    expect(await redecompose(other.input)).toMatchObject({ status: 'NEEDS_USER', code: 'PLAN_NEEDS_USER' })
  })

  it('a fingerprint ignores child ids and order but not a contract, a file or a verdict', () => {
    const base = splitFingerprint({ children: halves(), verdicts: ['ADMIT', 'MUST_SPLIT'] })
    const [a, b] = halves('X1', 'X2') as [Record<string, unknown>, Record<string, unknown>]
    expect(splitFingerprint({ children: [b, a], verdicts: ['MUST_SPLIT', 'ADMIT'] })).toBe(base)
    expect(splitFingerprint({ children: [a, { ...b, contract: 'other' }], verdicts: ['ADMIT', 'MUST_SPLIT'] })).not.toBe(base)
    expect(splitFingerprint({ children: [a, { ...b, read_only_refs: [] }], verdicts: ['ADMIT', 'MUST_SPLIT'] })).not.toBe(base)
    expect(splitFingerprint({ children: halves(), verdicts: ['ADMIT', 'ADMIT'] })).not.toBe(base)
    // Dependencies (a sibling by position), outcomes, proofs and generated files count too.
    for (const change of [{ depends_on: [] }, { satisfies_outcomes: ['O-9'] }, { produces_proofs: [] }, { generated_files: ['dist/b.js'] }]) {
      expect(splitFingerprint({ children: [a, { ...b, ...change }], verdicts: ['ADMIT', 'MUST_SPLIT'] })).not.toBe(base)
    }
  })

  it('a refusal is fingerprinted by its details, child ids normalized away', () => {
    const refused = (first: string, second: string, file: string): string => {
      const drafts = [halves(first, second)[0] as Record<string, unknown>, { ...(halves(first, second)[1] as object), edit_targets: ['src/b.ts', file] }]
      const split = splitTask(plan(), 'T2', drafts)
      if (split.ok) throw new Error('admitted')
      return splitFingerprint({ children: drafts, refusals: split.refusals.map(item => `${item.code}: ${item.message}`) })
    }
    const base = refused('T2a', 'T2b', 'src/d.ts')
    expect(refused('Z1', 'Z22', 'src/d.ts')).toBe(base)
    // Same children, same code, other details: not the same result.
    const [a, b] = halves() as [Record<string, unknown>, Record<string, unknown>]
    const detail = (file: string): string => splitFingerprint({ children: [a, b], refusals: [`SPLIT_OUTSIDE_FOOTPRINT: child T2b edits ${file}`] })
    expect(detail('src/d.ts')).not.toBe(detail('src/e.ts'))
  })

  it('a requeue starts a new round: the attempts before it do not count toward a loop', async () => {
    const dir = join(tempDir(), 'log')
    const log = openEventLog(dir, { runId: 'run-1' })
    let beforeRequeue: CswarmEvent[]
    try {
      const machine = openTaskMachine(log)
      for (const outcome of [{ type: 'PLANNED' }, { type: 'DEPS_MERGED' }, { type: 'STARTED', worker_id: 'w-T2.a1' }, { type: 'REDECOMPOSE', failure: { class: ErrorClass.TASK_FAULT, code: 'VERIFY_FAILED', digest: 'red' } }] as const) machine.apply('T2', outcome)
      const first = await redecompose(input(() => halves(), { measure: measureBy(['src/b.ts']), maxAttempts: 1, sink: log }).input)
      if (first.status !== 'NEEDS_USER') throw new Error('not parked')
      recordRedecomposition(machine, 'T2', first)
      beforeRequeue = [...readEventLog(dir)]
      machine.apply('T2', { type: 'REQUEUED', reason: 'answered' })
    } finally {
      log.close()
    }
    const again = (history: CswarmEvent[]) => redecompose(input(() => halves(), { measure: measureBy(['src/b.ts']), maxAttempts: 1, history }).input)
    expect(await again(beforeRequeue)).toMatchObject({ status: 'NEEDS_USER', code: 'MUST_SPLIT_LOOP' })
    expect(await again([...readEventLog(dir)])).toMatchObject({ status: 'NEEDS_USER', code: 'PLAN_NEEDS_USER' })
  })
})

describe('the task machine records the decision', () => {
  function redecomposing(parents: readonly string[] = ['T2']) {
    const dir = join(tempDir(), 'kernel')
    const log = openEventLog(dir, { runId: 'run-1' })
    const machine = openTaskMachine(log)
    for (const id of parents) {
      machine.apply(id, { type: 'PLANNED' })
      machine.apply(id, { type: 'DEPS_MERGED' })
      machine.apply(id, { type: 'STARTED', worker_id: `w-${id}.a1` })
      machine.apply(id, { type: 'REDECOMPOSE', failure: { class: ErrorClass.TASK_FAULT, code: 'VERIFY_FAILED', digest: 'red' } })
    }
    return { dir, log, machine }
  }

  it('a split plans the children and ends the parent SPLIT (CANCELLED)', async () => {
    const { log, machine } = redecomposing()
    const { input: request } = input(() => halves(), { reason: { kind: 'RETRIES_EXHAUSTED', failure: { class: ErrorClass.TASK_FAULT, code: 'VERIFY_FAILED', digest: 'red' } } })
    const result = await redecompose(request)
    if (result.status !== 'SPLIT') throw new Error('not split')
    expect(recordRedecomposition(machine, 'T2', result)).toMatchObject({ status: 'CANCELLED', outcome: 'SPLIT' })
    expect(machine.state('T2a')?.status).toBe('QUEUED')
    expect(machine.state('T2b')?.status).toBe('QUEUED')
    log.close()
  })

  it('a loop parks the task NEEDS_USER with the MUST_SPLIT_LOOP failure', async () => {
    const { log, machine } = redecomposing()
    const { input: request } = input(() => halves(), { measure: measureBy(['src/a.ts']) })
    const result = await redecompose(request)
    if (result.status !== 'NEEDS_USER') throw new Error('not parked')
    expect(recordRedecomposition(machine, 'T2', result)).toMatchObject({ status: 'NEEDS_USER', failure: { code: 'MUST_SPLIT_LOOP' } })
    log.close()
  })

  it('a parent that is not REDECOMPOSING writes nothing', async () => {
    const log = openEventLog(join(tempDir(), 'kernel'), { runId: 'run-1' })
    const machine = openTaskMachine(log)
    machine.apply('T2', { type: 'PLANNED' })
    const result = await redecompose(input(() => halves()).input)
    if (result.status !== 'SPLIT') throw new Error('not split')
    expect(() => recordRedecomposition(machine, 'T2', result)).toThrow()
    expect(machine.state('T2a')).toBeUndefined()
    expect(machine.state('T2')?.status).toBe('QUEUED')
    log.close()
  })

  it('a child id the machine already held is refused before anything is written', async () => {
    const { log, machine } = redecomposing()
    machine.apply('T2b', { type: 'PLANNED' })
    machine.apply('T2b', { type: 'DEPS_MERGED' })
    const result = await redecompose(input(() => halves()).input)
    if (result.status !== 'SPLIT') throw new Error('not split')
    expect(codeOf(() => recordRedecomposition(machine, 'T2', result))).toBe('REDECOMPOSE_CHILD_ID_TAKEN')
    expect(machine.state('T2a')).toBeUndefined()
    expect(machine.state('T2')?.status).toBe('REDECOMPOSING')
    log.close()
  })

  it('recording the same split again writes nothing; one cut short after a child completes the rest', async () => {
    const { dir, log, machine } = redecomposing()
    const result = await redecompose(input(() => halves()).input)
    if (result.status !== 'SPLIT') throw new Error('not split')
    // Cut short: the parent's SPLIT and the first child landed, the second did not.
    machine.apply('T2', { type: 'SPLIT', children: ['T2a', 'T2b'] })
    machine.apply('T2a', { type: 'PLANNED' })
    const done = recordRedecomposition(machine, 'T2', result, readEventLog(dir))
    expect(done).toMatchObject({ status: 'CANCELLED', outcome: 'SPLIT' })
    expect(machine.state('T2a')?.transitions).toBe(1)
    expect(machine.state('T2b')?.status).toBe('QUEUED')
    const next = log.nextSeq
    expect(recordRedecomposition(machine, 'T2', result, readEventLog(dir))).toEqual(done)
    expect(log.nextSeq).toBe(next)
    log.close()
  })

  it('two parents split into the same child ids: the second is refused, never recorded as split into the first one\'s children', async () => {
    const { dir, log, machine } = redecomposing(['T2', 'T5'])
    const result = await redecompose(input(() => halves('part-1', 'part-2')).input)
    if (result.status !== 'SPLIT') throw new Error('not split')
    recordRedecomposition(machine, 'T2', result, readEventLog(dir))
    const other = { ...result, plan: { ...result.plan, parent: 'T5' } }
    const next = log.nextSeq
    expect(codeOf(() => recordRedecomposition(machine, 'T5', other, readEventLog(dir)))).toBe('REDECOMPOSE_CHILD_ID_TAKEN')
    expect(machine.state('T5')?.status).toBe('REDECOMPOSING')
    expect(log.nextSeq).toBe(next)
    log.close()
  })

  it('a parked parent the machine has no state for writes nothing, as a split of one does not move it', async () => {
    const log = openEventLog(join(tempDir(), 'kernel'), { runId: 'run-1' })
    const machine = openTaskMachine(log)
    const result = await redecompose(input(() => halves(), { measure: measureBy(['src/a.ts']) }).input)
    if (result.status !== 'NEEDS_USER') throw new Error('not parked')
    const next = log.nextSeq
    expect(recordRedecomposition(machine, 'T2', result)).toBeUndefined()
    expect(log.nextSeq).toBe(next)
    expect(machine.state('T2')).toBeUndefined()
    log.close()
  })
})
