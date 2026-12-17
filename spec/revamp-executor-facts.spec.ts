// v0.2 E2.7 (#15, audit F34, engine M1/M2) · executor facts that lived only in memory (a merged
// task's signals, with its assumptions, and the reviewer's outcome matrix) are TASK_SIGNALS and
// OUTCOME_MATRIX events on the board log, read back through the projection. A resumed run hands
// the seam check and the reviewer the same input as an uninterrupted one, and no PASS row is made
// up for an earlier wave. Injected count_tokens fetch and clock: no model and no network.
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import type { SwarmEvent } from '../shared/schemas'
import { appendBoardFacts, boardLogDir, boardPath, projectBoardLog, projectionCachePath, readBoard } from '../supervisor/board-store'
import { lastEventSeq, openEventLog } from '../supervisor/kernel/log'
import { OUTCOME_MATRIX_KIND, ProjectionError, TASK_SIGNALS_KIND, emptyExecutorFacts, project, reduceExecutorFacts } from '../supervisor/kernel/project'
import type { FetchLike } from '../supervisor/measure-task'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { SwarmEngine } from '../supervisor/swarm-engine'
import type { MeasureSettings } from '../supervisor/swarm-engine'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, planVia, repoWith, reviewPacket } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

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

describe('#15 executor facts: the reducer and the projection', () => {
  it('TASK_SIGNALS keeps the latest record per task and OUTCOME_MATRIX replaces rows by id', () => {
    const state = project([
      fact(1, TASK_SIGNALS_KIND, { task_id: 'T1', files_changed: ['src/a.js'], assumptions: ['old'] }),
      fact(2, TASK_SIGNALS_KIND, { task_id: 'T2', files_changed: ['src/b.js'], friction_signals: ['slow'] }),
      fact(3, TASK_SIGNALS_KIND, { task_id: 'T1', files_changed: ['src/a.js', 'src/x.js'], assumptions: ['new'] }),
      fact(4, OUTCOME_MATRIX_KIND, { entries: [{ id: 'OC-1', status: 'FAIL', evidence: 'e1' }, { id: 'OC-2', status: 'PASS', evidence: 'e2' }] }),
      fact(5, OUTCOME_MATRIX_KIND, { entries: [{ id: 'OC-1', status: 'PASS', evidence: 'e3' }] }),
    ])
    expect(state.seq).toBe(5)
    expect(state.executor_facts.signals).toEqual({
      T1: { task_id: 'T1', files_changed: ['src/a.js', 'src/x.js'], assumptions: ['new'] },
      T2: { task_id: 'T2', files_changed: ['src/b.js'], friction_signals: ['slow'] },
    })
    expect(state.executor_facts.matrix).toEqual({
      'OC-1': { id: 'OC-1', status: 'PASS', evidence: 'e3' },
      'OC-2': { id: 'OC-2', status: 'PASS', evidence: 'e2' },
    })
  })

  it('a malformed fact or another kind is refused as INVALID_EVENT, and the input facts never change', () => {
    const before = emptyExecutorFacts()
    const bad = [
      { kind: TASK_SIGNALS_KIND, data: { files_changed: ['src/a.js'] } },
      { kind: TASK_SIGNALS_KIND, data: { task_id: 'T1' } },
      { kind: TASK_SIGNALS_KIND, data: { task_id: 'T1', files_changed: ['a'], assumptions: [1] } },
      { kind: OUTCOME_MATRIX_KIND, data: { entries: [{ id: 'OC-1', status: 'MAYBE', evidence: 'e' }] } },
      { kind: OUTCOME_MATRIX_KIND, data: {} },
      { kind: 'BOARD_WRITE', data: {} },
    ]
    for (const event of bad) {
      const error = refusal(() => reduceExecutorFacts(before, event))
      expect(error, JSON.stringify(event)).toBeInstanceOf(ProjectionError)
      expect((error as ProjectionError).code).toBe('INVALID_EVENT')
    }
    expect(before).toEqual({ signals: {}, matrix: {} })
    // A replayed log with such a record fails closed too.
    expect((refusal(() => project([fact(1, OUTCOME_MATRIX_KIND, { entries: 'none' })])) as ProjectionError).code).toBe('INVALID_EVENT')
  })
})

describe('#15 a resumed run reads back the facts an uninterrupted run kept in memory', () => {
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
  const exactWith = (counts: ReturnType<typeof switchable>): MeasureSettings => ({ apiKey: 'sk-test-not-real', fetchImpl: counts.fetch, clock: fakeClock(), random: () => 0.5 })
  const engineOf = (root: string, transport: ScriptedTransport, counts: ReturnType<typeof switchable>, events: SwarmEvent[]) =>
    new SwarmEngine({ repoRoot: root, transport, cacheWarmupTimeoutMs: 0, measure: exactWith(counts), onEvent: event => { events.push(event) } })

  const ASSUMPTIONS = ['T1_exports_a_named_const', 'callers_import_b_by_path']
  const FRICTION = ['the a module had no tests']
  const mission = () =>
    missionOf(anchorOf(['OC-1', 'OC-2', 'OC-3'], [{ id: 'PR-1', cmd: 'true' }]), { scope: ['src'] })

  /** Three chained waves; T2 reports assumptions and friction; wave 2's first review asks for a fix. */
  function scenario(onWave2Review: () => void) {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n', 'src/c.js': 'export const c = 1\n' })
    const transport = new ScriptedTransport({
      orchestrator: req =>
        planVia(req, [
          cand('T1', { edit_targets: ['src/a.js'], satisfies_outcomes: ['OC-1'], produces_proofs: ['PR-1'] }),
          cand('T2', { edit_targets: ['src/b.js'], satisfies_outcomes: ['OC-2'], depends_on: ['T1'] }),
          cand('T3', { edit_targets: ['src/c.js'], satisfies_outcomes: ['OC-3'], depends_on: ['T2'] }),
        ]),
      worker: req => {
        const done = doneWorker(req)
        if ((req.task as { task_id: string }).task_id !== 'T2') return done
        return { ...done, packet: { ...(done.packet as Record<string, unknown>), assumptions: ASSUMPTIONS, friction_signals: FRICTION } }
      },
      reviewer: req => {
        if (req.agentRunId !== 'reviewer-w2') return { packet: reviewPacket(req, 'PASS') }
        onWave2Review()
        return { packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-2', file: 'src/b.js', issue: 'b misses its header', required_fix: 'emit the header row' }]) }
      },
    })
    return { repo, transport }
  }

  const promptOf = (transport: ScriptedTransport, runId: string): AgentTransportRequest | undefined => transport.calls.find(call => call.agentRunId === runId)
  const assumptionLines = (request: AgentTransportRequest | undefined) => (request?.prompt.userMessage ?? '').split('\n').filter(line => /^- T\d+: /.test(line))
  const seamChecked = (events: readonly SwarmEvent[]) => events.some(event => event.type === 'PROGRESS' && event.message.startsWith('seam check before wave 3'))
  const doneOf = (events: readonly SwarmEvent[]) => events.find((event): event is Extract<SwarmEvent, { type: 'DONE' }> => event.type === 'DONE')
  const matrixOf = (summary: string | undefined) => (summary ?? '').split('\n').filter(line => /^- (OC|INV|PR)-/.test(line))

  it('the review packet, the seam check input and the outcome matrix match with and without a mid-run restart', { timeout: SLOW * 3 }, async () => {
    // Uninterrupted.
    const steady = switchable()
    const a = scenario(() => undefined)
    const aEvents: SwarmEvent[] = []
    const straight = await engineOf(a.repo.root, a.transport, steady, aEvents).runMission(mission())
    expect(straight.status, straight.reason).toBe('DONE')

    // Interrupted: count_tokens goes down during wave 2's first review, then the run is resumed.
    const counts = switchable()
    let root = ''
    const b = scenario(() => {
      counts.set(false)
      rmSync(join(root, '.swarm', 'cache'), { recursive: true, force: true })
    })
    root = b.repo.root
    const bEvents: SwarmEvent[] = []
    const first = await engineOf(root, b.transport, counts, bEvents).runMission(mission())
    expect(first.status, first.reason).toBe('FAILED')
    expect(first.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    counts.set(true)
    const resumedEvents: SwarmEvent[] = []
    const second = await engineOf(root, b.transport, counts, resumedEvents).rerunFailed()
    expect(second.status, second.reason).toBe('DONE')
    // The resumed engine ran the cycle-2 review; T2's worker did not run again.
    expect(b.transport.ids().filter(id => id.startsWith('reviewer-w2'))).toEqual(['reviewer-w2', 'reviewer-w2-c2'])

    // 1. The cycle-2 reviewer is handed T2's assumptions in both runs.
    const steadyLines = assumptionLines(promptOf(a.transport, 'reviewer-w2-c2'))
    expect(steadyLines).toEqual(ASSUMPTIONS.map(item => `- T2: ${item}`))
    expect.soft(assumptionLines(promptOf(b.transport, 'reviewer-w2-c2'))).toEqual(steadyLines)

    // 2. The seam check before wave 3 reads T2's friction in both runs.
    expect.soft([seamChecked(aEvents), seamChecked(resumedEvents)]).toEqual([true, true])

    // 3. The DONE matrix is the reviewers' own, row for row: nothing is rebuilt as a blanket PASS.
    const steadyMatrix = matrixOf(doneOf(aEvents)?.summary)
    expect(steadyMatrix.length).toBeGreaterThanOrEqual(5)
    expect.soft(matrixOf(doneOf(resumedEvents)?.summary)).toEqual(steadyMatrix)
    expect(steadyMatrix.find(line => line.startsWith('- OC-1:'))).toBe('- OC-1: PASS - OC-1 checked in the diff')
    expect.soft([doneOf(aEvents)?.outcomes_proven, doneOf(resumedEvents)?.outcomes_proven]).toEqual([3, 3])

    // The facts are on the board log, and the projection cache still matches its last event.
    const facts = projectBoardLog(root).executor_facts
    expect(facts.signals.T2?.assumptions).toEqual(ASSUMPTIONS)
    expect(facts.matrix['OC-1']?.status).toBe('PASS')
  })

  it('appendBoardFacts keeps the projection cache on the log head, so reads stay on the fast path', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]) })
    const run = await engineOf(repo.root, transport, counts, []).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(run.status, run.reason).toBe('DONE')
    const head = lastEventSeq(boardLogDir(repo.root))
    const appended = appendBoardFacts(repo.root, 'r-test', [{ kind: TASK_SIGNALS_KIND, key: 'task_signals:r-test:x1', data: { task_id: 'T9', files_changed: ['src/z.js'] } }])
    expect(appended.map(event => event.seq)).toEqual([head + 1])
    const cache = JSON.parse(readFileSync(projectionCachePath(repo.root), 'utf8')) as { seq: number }
    expect(cache.seq).toBe(head + 1)
    expect(projectBoardLog(repo.root).executor_facts.signals.T9?.files_changed).toEqual(['src/z.js'])
  })

  it('appendBoardFacts leaves a stale projection cache behind, so reads replay the log, not a stray board.json', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]) })
    const run = await engineOf(repo.root, transport, counts, []).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(run.status, run.reason).toBe('DONE')
    const cacheSeq = () => (JSON.parse(readFileSync(projectionCachePath(repo.root), 'utf8')) as { seq: number }).seq
    const signal = (n: number) => ({ kind: TASK_SIGNALS_KIND, key: `task_signals:r-test:s${n}`, data: { task_id: `T${n}`, files_changed: [] } })
    const logged = readBoard(repo.root)

    // board.json edited behind the log's back: its sha no longer matches the cache.
    const head = lastEventSeq(boardLogDir(repo.root))
    expect(cacheSeq()).toBe(head)
    writeFileSync(boardPath(repo.root), JSON.stringify({ ...logged, base_branch: 'stray-edit' }, null, 2))
    appendBoardFacts(repo.root, 'r-test', [signal(1)])
    expect.soft(cacheSeq()).toBe(head)
    expect([readBoard(repo.root).base_branch, logged.base_branch === 'stray-edit']).toEqual([logged.base_branch, false])

    // A log event the cache never saw: the cache is behind the head before the append.
    const lagging = cacheSeq()
    const log = openEventLog(boardLogDir(repo.root), { runId: 'r-test' })
    try {
      log.append(signal(2))
    } finally {
      log.close()
    }
    appendBoardFacts(repo.root, 'r-test', [signal(3)])
    expect(cacheSeq()).toBe(lagging)
    expect(lastEventSeq(boardLogDir(repo.root))).toBeGreaterThan(lagging)
  })
})
