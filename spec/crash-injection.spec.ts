// v0.2 E12.4 (#93) · crash injection (design §3.13, release gate criterion 2): a scripted two-wave
// milestone is SIGKILLed at every journal boundary (each event-log record, before it is written and
// after it is durable), a fresh supervisor resumes it, and the final tree and ticket states must match
// an unkilled run's. spec/support/kill-points.ts holds the harness; no model and no network.
//
// The default run (test:unit) kills at a fixed handful of points (subsetPoints); `npm run test:crash`
// (CSWARM_CRASH_FULL=1) kills at every boundary.
//
// Two gaps are known and pinned below; every other kill point converges.
//   - PLAN_BINDING_GAP (#226): plan-waves writes `.swarm/plan-binding.json` for generation N+1 before
//     the board write that moves plan_generation to N+1, so a kill between the two leaves the binding
//     a generation ahead and resume fails closed.
//   - STAGING_LEAK_GAP: a kill after the board write that sets DONE, before the run removes
//     `.swarm/wt/_staging`, leaves that worktree (it holds swarm/<id> checked out); a DONE board is
//     not resumed, so nothing removes it. Tracked in #228.

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { readBoard, stagingBranchOf } from '../supervisor/board-store'
import { CHILD_DEADLINE_MS, MILESTONE_FILES, bundleKillChild, finalStateOf, killPointText, milestoneMission, readTrace, runKillChild } from './support/kill-points'
import type { Boundary, FinalState, KillPoint } from './support/kill-points'
import { repoWith } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, tempDir } from './helpers'

/** `npm run test:crash`: kill at every boundary, not only the default subset. */
const FULL = process.env.CSWARM_CRASH_FULL === '1'

// All the work is in beforeAll: two real supervisors per kill point, real git, a loaded host. No
// assertion is on time; each child has its own deadline (CHILD_DEADLINE_MS), so a hang ends as a problem.
vi.setConfig({ hookTimeout: FULL ? 1_800_000 : 600_000 })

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
let reference: { boundaries: Boundary[]; state: FinalState }
let points: Exclude<KillPoint, 'none'>[]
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
  } catch (error) {
    // Reading what the restart left failed (no staging branch, an unreadable board): a problem of this point.
    return { point: killPointText(point), problem: `the harness could not judge it: ${(error as Error).message}` }
  } finally {
    // About a hundred repos per sweep: each goes as soon as it is judged.
    rmSync(repo.root, { recursive: true, force: true })
    rmSync(traceDir, { recursive: true, force: true })
  }
}

async function killAndRestartIn(root: string, trace: string, point: Exclude<KillPoint, 'none'>): Promise<Outcome> {
  const name = killPointText(point)
  const killed = await runKillChild(script, ['run', root, name, trace])
  if (killed.hung === true) return { point: name, problem: `the run hung past ${CHILD_DEADLINE_MS} ms and was SIGKILLed` }
  if (killed.signal !== 'SIGKILL') return { point: name, problem: `the run was not killed (exit ${killed.code}, ${JSON.stringify(killed.out)}): ${killed.stderr}` }
  // The kill landed on the record the unkilled run wrote at the same place.
  const seen = readTrace(trace).map(where)
  const expected = reference.boundaries.slice(0, point.n).map(where)
  if (JSON.stringify(seen) !== JSON.stringify(expected)) return { point: name, problem: `killed at ${seen.at(-1)} after ${seen.length} records, expected ${expected.at(-1)}` }
  const ahead = point.side === 'before' && point.n === 1 ? false : bindingAhead(root)
  const restarted = await runKillChild(script, ['restart', root])
  if (restarted.hung === true) return { point: name, at: seen.at(-1) as string, problem: `the restart hung past ${CHILD_DEADLINE_MS} ms and was SIGKILLed` }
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

/**
 * Runs `work` over `items`, `limit` at a time. A throw stops new work, waits for the lanes still
 * running (so no child outlives the sweep's temp dirs), then rethrows.
 */
async function pool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  let failure: { error: unknown } | undefined
  const lane = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const index = next++
      try {
        results[index] = await work(items[index] as T)
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, lane))
  if (failure !== undefined) throw failure.error
  return results
}

/**
 * A BOARD_WRITE that moves a planned board to a new plan generation: a re-plan. (Generation 1 is the
 * first plan; a board killed before it has no waves, and resume plans it again.)
 */
const raisesGeneration = (boundary: Boundary): boolean => boundary.kind === 'BOARD_WRITE' && (boundary.planGeneration ?? 0) > 1

/**
 * The default subset, fixed by the milestone's shape: before the first record (a fresh run), every
 * kill point named in RESUME_POINTS (resumed boards), before each plan-generation write and after the
 * DONE write (the two known gaps), and after the last record (a finished board).
 */
function subsetPoints(boundaries: readonly Boundary[]): Exclude<KillPoint, 'none'>[] {
  const last = boundaries.at(-1) as Boundary
  return [
    { side: 'before', n: 1 },
    ...RESUME_POINTS(boundaries),
    ...boundaries.filter(raisesGeneration).map(boundary => ({ side: 'before' as const, n: boundary.n })),
    { side: 'after', n: doneWriteOf(boundaries).n },
    { side: 'after', n: last.n },
  ]
}

/** The n-th record (1-based) of `kind` in the unkilled run. */
function nthOf(boundaries: readonly Boundary[], kind: string, nth: number): Boundary {
  const found = boundaries.filter(boundary => boundary.kind === kind)[nth - 1]
  if (found === undefined) throw new Error(`the unkilled run wrote no record ${nth} of ${kind}`)
  return found
}

/**
 * Resumed boards: just after each wave's worker signals are durable (the worker ran, its merge has
 * not). A wrong resume point or a skipped start-up recovery diverges at both (shown when #93 landed).
 */
const RESUME_POINTS = (boundaries: readonly Boundary[]): Exclude<KillPoint, 'none'>[] => [
  { side: 'after', n: nthOf(boundaries, 'TASK_SIGNALS', 1).n },
  { side: 'after', n: nthOf(boundaries, 'TASK_SIGNALS', 2).n },
]

/**
 * The known gap (a follow-up of #93, not fixed here): killed just before the board write that commits
 * a new plan generation, after plan-binding.json was signed for it. Resume refuses the packets.
 */
const PLAN_BINDING_GAP = (outcome: Outcome): boolean => outcome.bindingAhead === true && outcome.point.startsWith('before:')

/** The board write that sets status DONE. */
function doneWriteOf(boundaries: readonly Boundary[]): Boundary {
  const found = boundaries.find(boundary => boundary.kind === 'BOARD_WRITE' && boundary.status === 'DONE')
  if (found === undefined) throw new Error('the unkilled run wrote no DONE board')
  return found
}

/** The second known gap (a follow-up of #93, not fixed here): killed just after the DONE board write. */
const STAGING_LEAK_GAP = (outcome: Outcome): boolean => outcome.point === `after:${doneWriteOf(reference.boundaries).n}`

beforeAll(async () => {
  script = await bundleKillChild(tempDir(), PLUGIN_ROOT)
  const repo = repoWith({ ...MILESTONE_FILES })
  const trace = join(tempDir(), 'trace')
  const run = await runKillChild(script, ['run', repo.root, 'none', trace])
  expect(run.code, run.stderr).toBe(0)
  reference = { boundaries: readTrace(trace), state: finalStateOf(repo.root) }
  points = FULL
    ? reference.boundaries.flatMap(boundary => [
        { side: 'before' as const, n: boundary.n },
        { side: 'after' as const, n: boundary.n },
      ])
    : subsetPoints(reference.boundaries)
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
    expect(outcomes.map(outcome => outcome.point)).toEqual(points.map(killPointText))
    expect(outcomes.filter(outcome => outcome.problem !== undefined)).toEqual([])
  })

  it('every kill point outside the two known gaps converges to the same final tree and ticket states', () => {
    const diverged = outcomes.filter(outcome => !PLAN_BINDING_GAP(outcome) && !STAGING_LEAK_GAP(outcome) && JSON.stringify(outcome.state) !== JSON.stringify(reference.state))
    expect(diverged).toEqual([])
    // Every way back was taken: a run killed before its first record, resumed boards, and a finished one.
    expect(new Set(outcomes.map(outcome => outcome.restart))).toEqual(new Set(['run', 'resume', 'finished']))
  })

  it('the known plan-binding gap: each kill there is refused with MANIFEST_RECEIPT_MISMATCH before a board write (fixing it moves these into convergence)', () => {
    // The kills just before each record that sets a new plan generation: the orchestrator's plan and the wave-2 rollover.
    const expected = reference.boundaries.filter(raisesGeneration).map(boundary => `before:${boundary.n}`)
    expect(expected).toHaveLength(2)
    expect(outcomes.filter(PLAN_BINDING_GAP).map(outcome => ({ point: outcome.point, at: outcome.at, code: outcome.code }))).toEqual(
      expected.map(point => ({ point, at: '.swarm/milestones/_board BOARD_WRITE', code: 'MANIFEST_RECEIPT_MISMATCH' })),
    )
  })

  it('the known staging-worktree leak: a kill just after the DONE board write leaves .swarm/wt/_staging, and nothing else differs', () => {
    const staging = `.swarm/wt/_staging refs/heads/${stagingBranchOf(milestoneMission().mission_id)}`
    const leaked = { ...reference.state, worktrees: [...reference.state.worktrees, staging].sort() }
    expect(outcomes.filter(STAGING_LEAK_GAP).map(outcome => ({ point: outcome.point, restart: outcome.restart, state: outcome.state }))).toEqual([
      { point: `after:${doneWriteOf(reference.boundaries).n}`, restart: 'finished', state: leaked },
    ])
  })
})
