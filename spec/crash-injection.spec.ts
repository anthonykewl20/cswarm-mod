// v0.2 E12.4 (#93) · crash injection (design §3.13, release gate criterion 2): a scripted two-wave
// milestone is SIGKILLed at every journal boundary (each event-log record, before it is written and
// after it is durable), a fresh supervisor resumes it, and the final tree and ticket states must match
// an unkilled run's. spec/support/kill-points.ts holds the harness; no model and no network.
//
// One gap is known and pinned below (PLAN_BINDING_GAP): plan-waves writes `.swarm/plan-binding.json`
// for generation N+1 before the board write that moves plan_generation to N+1, so a kill between the
// two leaves the binding a generation ahead and resume fails closed. Every other kill point converges.

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { readBoard } from '../supervisor/board-store'
import { MILESTONE_FILES, bundleKillChild, finalStateOf, killPointText, readTrace, runKillChild } from './support/kill-points'
import type { Boundary, FinalState, KillPoint } from './support/kill-points'
import { repoWith } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, tempDir } from './helpers'

// Every kill point is two real supervisors and real git on a loaded host: no assertion is on time.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 1_800_000 })

/** Kill points run this many at a time (each one is two child supervisors in turn). */
const PARALLEL = 4

type Outcome = {
  point: string
  /** The record the kill landed on, as `<log> <kind>`. */
  at?: string
  /** The kill did not land where the unkilled run had that record, or the run was not killed. */
  problem?: string
  /** The plan binding names a later plan generation than the planned board the kill left. */
  bindingAhead?: boolean
  restart?: string
  /** The code of a refused restart. */
  code?: string
  state?: FinalState
}

let script: string
let reference: { boundaries: Boundary[]; state: FinalState; planGeneration: number }
let outcomes: Outcome[]

/** Where a boundary is: its log and kind (keys carry run ids, which differ between runs). */
const where = (boundary: Boundary): string => `${boundary.log} ${boundary.kind}`

/** Whether a planned board's plan binding is signed for a later plan generation than the board's. */
function bindingAhead(root: string): boolean {
  const path = join(root, '.swarm', 'plan-binding.json')
  if (!existsSync(path)) return false
  const board = readBoard(root)
  return board.total_waves > 0 && (JSON.parse(readFileSync(path, 'utf8')) as { plan_generation: number }).plan_generation > (board.plan_generation ?? 0)
}

/** Kills a fresh run at `point`, restarts it, and reports how it ended. Its repo is removed after. */
async function killAndRestart(point: Exclude<KillPoint, 'none'>): Promise<Outcome> {
  const repo = repoWith({ ...MILESTONE_FILES })
  const traceDir = tempDir()
  try {
    return await killAndRestartIn(repo.root, join(traceDir, 'trace'), point)
  } finally {
    // About a hundred repos per sweep: each goes as soon as it is judged.
    rmSync(repo.root, { recursive: true, force: true })
    rmSync(traceDir, { recursive: true, force: true })
  }
}

async function killAndRestartIn(root: string, trace: string, point: Exclude<KillPoint, 'none'>): Promise<Outcome> {
  const name = killPointText(point)
  const killed = await runKillChild(script, ['run', root, name, trace])
  if (killed.signal !== 'SIGKILL') return { point: name, problem: `the run was not killed (exit ${killed.code}, ${JSON.stringify(killed.out)}): ${killed.stderr}` }
  // The kill landed on the record the unkilled run wrote at the same place.
  const seen = readTrace(trace).map(where)
  const expected = reference.boundaries.slice(0, point.n).map(where)
  if (JSON.stringify(seen) !== JSON.stringify(expected)) return { point: name, problem: `killed at ${seen.at(-1)} after ${seen.length} records, expected ${expected.at(-1)}` }
  const ahead = point.side === 'before' && point.n === 1 ? false : bindingAhead(root)
  const restarted = await runKillChild(script, ['restart', root])
  const outcome: Outcome = {
    point: name,
    at: seen.at(-1) as string,
    bindingAhead: ahead,
    ...(restarted.out?.restart === undefined ? {} : { restart: restarted.out.restart }),
    ...(restarted.out?.code === undefined ? {} : { code: restarted.out.code }),
  }
  if (restarted.code !== 0) return restarted.out?.code === undefined ? { ...outcome, problem: `the restart exited ${restarted.code ?? restarted.signal}: ${restarted.stderr}` } : outcome
  return { ...outcome, state: finalStateOf(root) }
}

async function pool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return results
}

/**
 * The known gap (a follow-up of #93, not fixed here): killed just before the board write that commits
 * a new plan generation, after plan-binding.json was signed for it. Resume refuses the packets.
 */
const PLAN_BINDING_GAP = (outcome: Outcome): boolean => outcome.bindingAhead === true && outcome.point.startsWith('before:')

beforeAll(async () => {
  script = await bundleKillChild(tempDir(), PLUGIN_ROOT)
  const repo = repoWith({ ...MILESTONE_FILES })
  const trace = join(tempDir(), 'trace')
  const run = await runKillChild(script, ['run', repo.root, 'none', trace])
  expect(run.code, run.stderr).toBe(0)
  reference = { boundaries: readTrace(trace), state: finalStateOf(repo.root), planGeneration: readBoard(repo.root).plan_generation ?? 0 }
  const points = reference.boundaries.flatMap(boundary => [
    { side: 'before' as const, n: boundary.n },
    { side: 'after' as const, n: boundary.n },
  ])
  outcomes = await pool(points, PARALLEL, killAndRestart)
})

afterAll(() => cleanupTemp())

describe('#93 crash injection: SIGKILL at every journal boundary, then resume', () => {
  it('the unkilled run finishes the milestone and crosses the board and plan-receipt logs', () => {
    expect(reference.state).toMatchObject({ board: 'DONE', tasks: { T1: 'DONE', T2: 'DONE' } })
    expect(reference.state.waves.map(wave => wave.phase)).toEqual(['MERGED', 'MERGED'])
    expect(new Set(reference.boundaries.map(boundary => boundary.kind))).toEqual(new Set(['BOARD_WRITE', 'PLAN_RECEIPT', 'TASK_SIGNALS', 'OUTCOME_MATRIX']))
    expect(reference.boundaries.map(boundary => boundary.n)).toEqual(reference.boundaries.map((_, index) => index + 1))
  })

  it('every kill point lands on its boundary: SIGKILLed before or after the record the unkilled run wrote there', () => {
    expect(outcomes).toHaveLength(2 * reference.boundaries.length)
    expect(outcomes.filter(outcome => outcome.problem !== undefined)).toEqual([])
  })

  it('every kill point outside the known plan-binding gap converges to the same final tree and ticket states', () => {
    const diverged = outcomes.filter(outcome => !PLAN_BINDING_GAP(outcome) && JSON.stringify(outcome.state) !== JSON.stringify(reference.state))
    expect(diverged).toEqual([])
    // Every way back was taken: a run killed before its first record, resumed boards, and a finished one.
    expect(new Set(outcomes.map(outcome => outcome.restart))).toEqual(new Set(['run', 'resume', 'finished']))
  })

  it('the known plan-binding gap: each kill there is refused with MANIFEST_RECEIPT_MISMATCH before a board write (fixing it moves these into convergence)', () => {
    const gap = outcomes.filter(PLAN_BINDING_GAP)
    expect(gap.map(outcome => ({ at: outcome.at, code: outcome.code }))).toEqual(gap.map(() => ({ at: '.swarm/milestones/_board BOARD_WRITE', code: 'MANIFEST_RECEIPT_MISMATCH' })))
    // One per re-plan after the first plan (the orchestrator's own, and the wave-2 rollover).
    expect(gap).toHaveLength(reference.planGeneration - 1)
  })
})
