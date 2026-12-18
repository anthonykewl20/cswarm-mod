// v0.2 E2.12 (#220) · review triage, proof failures and fix dispositions live in the board log.
// The engine kept them in memory, so a supervisor killed between a review FAIL and the next review
// resumed without them: the next reviewer lost the fixer's dispositions and the no-diff /
// identical-proof stall checks lost their baseline. Each is now a TRIAGE / FIX_DISPOSITION /
// PROOF_FAILURE fact the resume path projects back.
//
// Kill point (as in revamp-resume-any-phase): the first fix of the wave arms PR-1, whose next run
// (the cycle-2 proofs, after the fix cycle ended) sleeps; the board is made to name a dead
// supervisor and a second engine resumes it. The same mission without the kill is the baseline.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { serializeEvent } from '../shared/events'
import type { CswarmEvent } from '../shared/events'
import type { BoardState, MissionPacket, ReviewFix, TaskPacket } from '../shared/schemas'
import { projectBoardLog, updateBoard } from '../supervisor/board-store'
import { FIX_DISPOSITION_KIND, PROOF_FAILURE_KIND, ProjectionError, TRIAGE_KIND, emptyReviewFacts, project, reduceReviewFacts } from '../supervisor/kernel/project'
import type { FetchLike } from '../supervisor/measure-task'
import { loadProofLedger } from '../supervisor/proof-ledger'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { SwarmEngine, triageOpenData } from '../supervisor/swarm-engine'
import type { EngineResult } from '../supervisor/swarm-engine'
import type { AgentTransportRequest } from '../supervisor/transport'
import { ScriptedTransport, anchorOf, cand, doneWorker, engineFor, missionOf, planVia, repoWith, reviewPacket } from './engine-fixtures'
import type { Handler, Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempDir } from './helpers'

// Real missions and git on a loaded host: no assertion is on time.
vi.setConfig({ testTimeout: 180_000 })

type Repo = ReturnType<typeof repoWith>

const sleepers: number[] = []
beforeAll(forbidNetwork)
afterEach(() => {
  for (const pid of sleepers.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  cleanupTemp()
})

function fact(seq: number, kind: string, data: Record<string, unknown>): CswarmEvent {
  return { seq, at: '2026-12-17T00:00:00.000Z', run_id: 'r-test', kind, key: `${kind.toLowerCase()}:r-test:${seq}`, data, v: 2 }
}

function refusal(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

const OPEN = { action: 'OPEN', wave: 1, cycle: 1, pre_fix_tree: 'a'.repeat(40), findings: ['OC-1'], failed_proofs: { 'PR-1': { exit: 3, digest: 'd1' } }, wave_files: ['src/a.js', 'src/b.js'], citable: { 'OC-1': ['src/c.js'] } }
const DISPUTE = { finding_id: 'OC-1', action: 'DISPUTED', ref: 'src/a.js:1', summary: 'already exported' }

describe('#220 review facts: the reducer and the projection', () => {
  it('a triage opens, collects its fixes, is marked fixed and cleared; proof failures are replaced whole', () => {
    const state = project([
      fact(1, PROOF_FAILURE_KIND, { wave: 1, failures: [{ id: 'PR-1', exit: 3, digest: 'd1' }, { id: 'PR-2', exit: null, digest: 'd2' }] }),
      fact(2, TRIAGE_KIND, OPEN),
      fact(3, FIX_DISPOSITION_KIND, { wave: 1, cycle: 1, task_id: 'fix-w1-c1-1', findings: ['OC-1'] }),
      fact(4, FIX_DISPOSITION_KIND, { wave: 1, cycle: 1, task_id: 'fix-w1-c1-1', dispositions: [DISPUTE] }),
      // Another cycle's record changes nothing.
      fact(5, FIX_DISPOSITION_KIND, { wave: 1, cycle: 2, task_id: 'fix-w1-c2-1', findings: ['OC-9'] }),
      fact(6, TRIAGE_KIND, { action: 'FIXED', wave: 1, cycle: 2 }),
      fact(7, PROOF_FAILURE_KIND, { wave: 1, failures: [{ id: 'PR-1', exit: 3, digest: 'd1' }] }),
    ])
    expect(state.review_facts.proof_failures).toEqual({ 'PR-1': { exit: 3, digest: 'd1' } })
    expect(state.review_facts.triage).toEqual({
      wave: 1,
      cycle: 1,
      pre_fix_tree: 'a'.repeat(40),
      findings: ['OC-1'],
      failed_proofs: { 'PR-1': { exit: 3, digest: 'd1' } },
      wave_files: ['src/a.js', 'src/b.js'],
      citable: { 'OC-1': ['src/c.js'] },
      fixes: { 'fix-w1-c1-1': { findings: ['OC-1'], dispositions: [DISPUTE] } },
      fixed: false,
    })
    const fixed = project([fact(8, TRIAGE_KIND, { action: 'FIXED', wave: 1, cycle: 1 })], state)
    expect(fixed.review_facts.triage?.fixed).toBe(true)
    // A new OPEN replaces the triage whole: no fix of the old cycle survives.
    const reopened = project([fact(9, TRIAGE_KIND, { ...OPEN, cycle: 2, findings: ['OC-2'] })], fixed)
    expect(reopened.review_facts.triage).toMatchObject({ cycle: 2, findings: ['OC-2'], fixes: {}, fixed: false })
    expect(project([fact(10, TRIAGE_KIND, { action: 'CLEARED' })], reopened).review_facts.triage).toBeNull()
  })

  it('a malformed review fact is refused as INVALID_EVENT, and the input facts never change', () => {
    const before = emptyReviewFacts()
    const bad = [
      { kind: TRIAGE_KIND, data: { action: 'MAYBE' } },
      { kind: TRIAGE_KIND, data: { ...OPEN, wave: 0 } },
      { kind: TRIAGE_KIND, data: { ...OPEN, failed_proofs: { 'PR-1': { exit: 'x', digest: 'd' } } } },
      { kind: TRIAGE_KIND, data: { action: 'FIXED', wave: 1 } },
      { kind: TRIAGE_KIND, data: { ...OPEN, wave_files: undefined } },
      { kind: FIX_DISPOSITION_KIND, data: { wave: 1, cycle: 1, task_id: 'fix-w1-c1-1', dispositions: [{ ...DISPUTE, action: 'IGNORED' }] } },
      { kind: FIX_DISPOSITION_KIND, data: { wave: 1, cycle: 1 } },
      { kind: PROOF_FAILURE_KIND, data: { wave: 1, failures: [{ exit: 1, digest: 'd' }] } },
      { kind: 'TASK_SIGNALS', data: {} },
    ]
    for (const event of bad) {
      const error = refusal(() => reduceReviewFacts(before, event))
      expect(error, JSON.stringify(event)).toBeInstanceOf(ProjectionError)
      expect((error as ProjectionError).code).toBe('INVALID_EVENT')
    }
    expect(before).toEqual({ triage: null, proof_failures: {} })
    expect((refusal(() => project([fact(1, PROOF_FAILURE_KIND, { wave: 1, failures: 'none' })])) as ProjectionError).code).toBe('INVALID_EVENT')
  })
})

/** A frozen PR-1: once `arm` exists, its next run sleeps (pid in `pid`); every other run exits `exit`. */
function armedProof(repo: Repo, exit: number): { arm: string; pid: string } {
  const dir = tempDir()
  const arm = join(dir, 'arm')
  const pid = join(dir, 'pr1.pid')
  repo.write('pr1.sh', `if [ -e '${arm}' ] && [ ! -e '${pid}' ]; then echo $$ > '${pid}'; exec sleep 600; fi\necho 'PR-1 header check'\nexit ${exit}\n`)
  repo.commit('add pr1.sh')
  return { arm, pid }
}

async function waitForPid(path: string): Promise<void> {
  await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 150_000, interval: 50 })
  await vi.waitFor(() => expect(readFileSync(path, 'utf8').trim()).not.toBe(''), { timeout: 10_000, interval: 20 })
  sleepers.push(Number(readFileSync(path, 'utf8').trim()))
}

/** The SIGKILL: the board names a supervisor that is gone. */
async function killSupervisor(repo: Repo): Promise<BoardState> {
  const dead = spawnSync(process.execPath, ['-e', '']).pid as number
  return updateBoard(repo.root, draft => {
    draft.supervisor_pid = dead
    delete draft.supervisor_start_ticks
  })
}

const T1 = () => cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })
const plan: Handler = req => planVia(req, [T1()])
/** T1 also reads src/b.js: a wave file that is no finding's fix file. */
const planReadingB: Handler = req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], read_only_refs: ['src/b.js'], produces_proofs: ['PR-1'] })])
const mission = (): MissionPacket => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'sh pr1.sh' }]))

/** Fails the first review with one OC-1 fix on src/a.js; passes every later one. */
function reviewer(): Handler {
  let failed = false
  return req => {
    if (failed) return { packet: reviewPacket(req, 'PASS') }
    failed = true
    return { packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-1', file: 'src/a.js', issue: 'the header is missing', required_fix: 'export the header' }]) }
  }
}

/** The fix worker: arms PR-1 (when asked), edits src/a.js or leaves it, and reports its disposition. */
function fixer(options: { arm?: string; edit: boolean; ref?: string }): Handler {
  return (req): Partial_ => {
    if (!req.agentRunId.includes('fix-w')) return doneWorker(req)
    if (options.arm !== undefined) writeFileSync(options.arm, 'armed\n')
    const task = req.task as TaskPacket
    if (options.edit) writeFileSync(join(req.cwd, 'src/a.js'), `${readFileSync(join(req.cwd, 'src/a.js'), 'utf8')}export const header = 'id'\n`)
    const disposition = options.edit ? { finding_id: 'OC-1', action: 'FIXED', ref: 'src/a.js:1', summary: 'header exported' } : { ...DISPUTE, ref: options.ref ?? DISPUTE.ref }
    return {
      packet: {
        status: 'DONE',
        files_changed: options.edit ? ['src/a.js'] : [],
        verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' },
        notes: 'fixed',
        dispositions: [disposition],
      },
    }
  }
}

function ledgerDispositions(repo: Repo): unknown[] {
  const m = mission()
  return loadProofLedger(repo.root, m.mission_id, m.outcome_anchor.anchor_hash).dispositions
}

type Outcome = { result: EngineResult; reviews: AgentTransportRequest[]; dispositions: unknown[] }

/** A no-diff fixer's DISPUTED citation of src/b.js, a wave file read by T1 (not the fix file). */
type CiteB = { citeB?: boolean }
const files = { 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 2\n' }

/** The mission run straight through. */
async function uninterrupted(proofExit: number, edit: boolean, { citeB = false }: CiteB = {}): Promise<Outcome> {
  const repo = repoWith(files)
  armedProof(repo, proofExit)
  const transport = new ScriptedTransport({ orchestrator: citeB ? planReadingB : plan, worker: fixer({ edit, ref: citeB ? 'src/b.js:1' : undefined }), reviewer: reviewer() })
  const result = await engineFor(repo, transport, []).runMission(mission())
  return { result, reviews: transport.calls.filter(call => call.role === 'opus_reviewer'), dispositions: ledgerDispositions(repo) }
}

/** The same mission, killed in the cycle-2 proofs (after the fix cycle ended) and resumed by a second engine. */
async function restarted(proofExit: number, edit: boolean, { citeB = false }: CiteB = {}): Promise<Outcome> {
  const repo = repoWith(files)
  const { arm, pid } = armedProof(repo, proofExit)
  const ref = citeB ? 'src/b.js:1' : undefined
  const firstTransport = new ScriptedTransport({ orchestrator: citeB ? planReadingB : plan, worker: fixer({ arm, edit, ref }), reviewer: reviewer() })
  const first = engineFor(repo, firstTransport, [])
  const done = first.runMission(mission()).catch(() => undefined)
  await waitForPid(pid)
  const killed = await killSupervisor(repo)
  expect(killed.waves[0]?.phase).not.toBe('FIXING')
  // The resumed reviewer would pass anything: only the recorded facts can change the outcome.
  const second = new ScriptedTransport({ orchestrator: citeB ? planReadingB : plan, worker: fixer({ edit, ref }), reviewer: req => ({ packet: reviewPacket(req, 'PASS') }) })
  const result = await engineFor(repo, second, []).runFromBoard()
  // Read before the frozen first engine is aborted: only the resumed run's own writes count.
  const dispositions = ledgerDispositions(repo)
  first.abort()
  await done
  return { result, reviews: [...firstTransport.calls, ...second.calls].filter(call => call.role === 'opus_reviewer'), dispositions }
}

const dispositionsBlock = (req: AgentTransportRequest | undefined): string | undefined => /<FIX_DISPOSITIONS>[\s\S]*?<\/FIX_DISPOSITIONS>/.exec(req?.prompt.userMessage ?? '')?.[0]

describe('#220 a restart between a review FAIL and the next review keeps the triage', () => {
  it('the cycle-2 reviewer gets the same fix dispositions, and the disputed no-diff fix does not stall', async () => {
    const straight = await uninterrupted(0, false)
    expect(straight.result.status, straight.result.reason).toBe('DONE')
    const block = dispositionsBlock(straight.reviews[1])
    expect(block).toContain('OC-1 DISPUTED')
    expect(straight.dispositions).toMatchObject([{ wave: 1, cycle: 1, finding_id: 'OC-1', action: 'DISPUTED', verified: true }])

    const resumed = await restarted(0, false)
    // No REVIEW_STALLED_NO_DIFF the uninterrupted run did not raise: the dispute was read back.
    expect(resumed.result.status, resumed.result.reason).toBe('DONE')
    expect(resumed.reviews).toHaveLength(2)
    expect(dispositionsBlock(resumed.reviews[1])).toBe(block)
    // The proof ledger keeps one disposition row, as uninterrupted.
    expect(resumed.dispositions).toEqual(straight.dispositions)
  })

  it('a DISPUTED citation of a wave file that is not the fix file is verified, straight through and resumed', async () => {
    const straight = await uninterrupted(0, false, { citeB: true })
    expect(straight.result.status, straight.result.reason).toBe('DONE')
    expect(straight.dispositions).toMatchObject([{ wave: 1, cycle: 1, finding_id: 'OC-1', action: 'DISPUTED', ref: 'src/b.js:1', verified: true }])

    const resumed = await restarted(0, false, { citeB: true })
    expect(resumed.result.status, resumed.result.reason).toBe('DONE')
    expect(resumed.reviews).toHaveLength(2)
    expect(resumed.dispositions).toEqual(straight.dispositions)
  })

  it('a proof that fails exactly as before the fix stops the resumed run as it stops the uninterrupted one', async () => {
    const straight = await uninterrupted(3, true)
    expect(straight.result.status).toBe('BLOCKED')
    expect(straight.result.reason).toMatch(/^REVIEW_STALLED_IDENTICAL_PROOF_FAILURE: /)

    const resumed = await restarted(3, true)
    expect(resumed.result.status).toBe(straight.result.status)
    expect(resumed.result.reason).toBe(straight.result.reason)
    expect(resumed.reviews).toHaveLength(1)
  })
})

describe('#220 a large review stays one loggable TRIAGE event', () => {
  it('the wave files are held once, not copied into every finding (100 findings x 50 wave files)', () => {
    const waveFiles = Array.from({ length: 50 }, (_, i) => `src/reports/exporters/csv/columns/module-${String(i).padStart(3, '0')}/index.generated.ts`)
    const fixes: ReviewFix[] = Array.from({ length: 100 }, (_, i) => ({ outcome_id: `OC-${i + 1}`, file: waveFiles[i % 50] as string, issue: 'a column is missing', required_fix: 'emit the column' }))
    const event = fact(1, TRIAGE_KIND, triageOpenData({ wave: 1, cycle: 1, preFixTree: 'a'.repeat(40), fixes, failedProofs: {}, waveFiles }))
    // Each finding carrying the wave's files would be ~100 x 50 x 75 bytes, over EVENT_MAX_BYTES.
    expect(serializeEvent(event).ok).toBe(true)
    const triage = project([event]).review_facts.triage
    expect(triage?.findings).toHaveLength(100)
    expect(triage?.wave_files).toEqual(waveFiles)
    expect(triage?.citable['OC-7']).toEqual([waveFiles[6]])
  })
})

/** A point the first supervisor freezes at: `freeze()` never answers until `release()`. */
function killPoint(): { reached: Promise<void>; freeze: () => Promise<never>; release: () => void } {
  let reach = (): void => undefined
  const reached = new Promise<void>(resolve => (reach = resolve))
  let fail = (_error: Error): void => undefined
  const frozen = new Promise<never>((_resolve, reject) => (fail = reject))
  frozen.catch(() => undefined)
  return {
    reached,
    freeze: () => {
      reach()
      return frozen
    },
    release: () => fail(new Error('released after the test')),
  }
}

describe('#220 a resumed review applies only the triage of the fix cycle just before it, run to its end', () => {
  it('killed in its cycle-2 review, the run resumes at cycle 3 without the stale cycle-1 triage', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    armedProof(repo, 0)
    const kill = killPoint()
    const failOnce = reviewer()
    let reviews = 0
    const firstTransport = new ScriptedTransport({ orchestrator: plan, worker: fixer({ edit: false }), reviewer: (req, nth) => (++reviews === 1 ? failOnce(req, nth) : kill.freeze()) })
    const first = engineFor(repo, firstTransport, [])
    const done = first.runMission(mission()).catch(() => undefined)
    await kill.reached
    await killSupervisor(repo)
    // The killed cycle-2 reviewer was handed the cycle-1 dispositions.
    expect(dispositionsBlock(firstTransport.calls.filter(call => call.role === 'opus_reviewer')[1])).toContain('OC-1 DISPUTED')

    const second = new ScriptedTransport({ orchestrator: plan, worker: fixer({ edit: false }), reviewer: req => ({ packet: reviewPacket(req, 'PASS') }) })
    const result = await engineFor(repo, second, []).runFromBoard()
    first.abort()
    kill.release()
    await done
    expect(result.status, result.reason).toBe('DONE')
    const resumedReviews = second.calls.filter(call => call.role === 'opus_reviewer')
    expect(resumedReviews.map(call => call.agentRunId)).toEqual(['reviewer-w1-c3'])
    // Cycle 3 follows the spent cycle-2 review, not the cycle-1 fix cycle.
    expect(dispositionsBlock(resumedReviews[0])).toBeUndefined()
  })

  /** count_tokens answers ceil(chars / 4) while `up`; down, it answers 529 forever. */
  function switchable(): { fetch: FetchLike; set: (up: boolean) => void } {
    let up = true
    const fetch: FetchLike = (_url, init) =>
      Promise.resolve(up ? { status: 200, json: async () => ({ input_tokens: Math.ceil(init.body.length / 4) }) } : { status: 529, json: async () => ({}) })
    return { fetch, set: value => { up = value } }
  }
  function fakeClock(): ActivityClock {
    let now = 0
    return {
      now: () => now,
      sleep: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted === true) return reject(signal.reason)
          const timer = setImmediate(() => {
            now += ms
            resolve()
          })
          signal?.addEventListener('abort', () => {
            clearImmediate(timer)
            reject(signal.reason)
          }, { once: true })
        }),
    }
  }

  it('a fix cycle that never ran to its end (UNKNOWN_RETRY at its measure) is re-reviewed, never stalled on no diff', async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    armedProof(repo, 0)
    const counts = switchable()
    const failOnce = reviewer()
    const transport = new ScriptedTransport({
      orchestrator: plan,
      worker: fixer({ edit: false }),
      reviewer: (req, nth) => {
        if (nth === 1) {
          // count_tokens goes down: the fix task cannot be measured, the run fails UNKNOWN_RETRY.
          counts.set(false)
          rmSync(join(repo.root, '.swarm', 'cache'), { recursive: true, force: true })
        }
        return failOnce(req, nth)
      },
    })
    const engine = () => new SwarmEngine({ repoRoot: repo.root, transport, cacheWarmupTimeoutMs: 0, measure: { apiKey: 'sk-test-not-real', fetchImpl: counts.fetch, clock: fakeClock(), random: () => 0.5 } })
    const first = await engine().runMission(mission())
    expect(first.status, first.reason).toBe('FAILED')
    expect(first.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    expect(projectBoardLog(repo.root).review_facts.triage).toMatchObject({ wave: 1, cycle: 1, fixed: false })

    counts.set(true)
    const second = await engine().rerunFailed()
    expect(second.status, second.reason).toBe('DONE')
    expect(transport.calls.filter(call => call.role === 'opus_reviewer').map(call => call.agentRunId)).toEqual(['reviewer-w1', 'reviewer-w1-c2'])
    expect(transport.calls.some(call => call.agentRunId.includes('fix-w'))).toBe(false)
  })
})
