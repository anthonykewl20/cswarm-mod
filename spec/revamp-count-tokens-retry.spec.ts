// v0.2 E11.3 (#36, audit F25) · count_tokens is retried on the TRANSIENT policy, the measurement mode
// is pinned per milestone and never mixed, and a count that still fails in exact mode answers
// UNKNOWN_RETRY instead of a bytes/2 fallback that flips the verdict to MUST_SPLIT.
// Injected fetch and clock: no network, no real backoff waits.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { BudgetMeasurement } from '../shared/schemas'
import { COUNT_TOKENS_RETRY, measureBatch, measureTask, pinMeasurementMode } from '../supervisor/measure-task'
import type { FetchLike, MeasureOptions } from '../supervisor/measure-task'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { readBoard } from '../supervisor/board-store'
import { DIRECT_PLANNER_DECISION } from '../supervisor/direct-planner'
import { SwarmEngine } from '../supervisor/swarm-engine'
import type { MeasureSettings } from '../supervisor/swarm-engine'
import type { AgentTransport, AgentTransportRequest } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, forgeBoard, missionOf, planVia, repoWith, reviewPacket, writeText } from './engine-fixtures'
import type { SwarmEvent } from '../shared/schemas'
import { cleanupTemp, expectFailure, forbidNetwork, tempRepo, textOfBytes } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

/** Sleeps settle on the next macrotask (a mocked fetch settles first) and are recorded, never waited out. */
function fakeClock(): ActivityClock & { slept: number[] } {
  let now = 0
  const slept: number[] = []
  return {
    slept,
    now: () => now,
    sleep(ms, signal) {
      slept.push(ms)
      return new Promise<void>((resolve, reject) => {
        if (signal?.aborted === true) return reject(signal.reason)
        const timer = setImmediate(() => {
          now += ms
          resolve()
        })
        signal?.addEventListener('abort', () => {
          clearImmediate(timer)
          reject(signal.reason)
        }, { once: true })
      })
    },
  }
}

type Fault = { status: number } | 'hang' | 'throw'

/** A count_tokens endpoint: ceil(chars / 4) per message, 1,234 for system+tools; `fault(n)` breaks call n (1-based). */
function endpoint(fault: (call: number) => Fault | undefined = () => undefined): { fetch: FetchLike; calls: () => number } {
  let calls = 0
  const fetch: FetchLike = (_url, init) => {
    calls++
    const broken = fault(calls)
    if (broken === 'hang') return new Promise(() => undefined)
    if (broken === 'throw') return Promise.reject(new TypeError('fetch failed'))
    if (broken !== undefined) return Promise.resolve({ status: broken.status, json: async () => ({}) })
    const body = JSON.parse(init.body) as { system?: unknown; messages: { content: string }[] }
    const tokens = body.system !== undefined ? 1_234 : Math.ceil((body.messages[0]?.content.length ?? 0) / 4)
    return Promise.resolve({ status: 200, json: async () => ({ input_tokens: tokens }) })
  }
  return { fetch, calls: () => calls }
}

function haiku(refs: string[], id = 'T-01') {
  return { task_id: id, title: 'Summarize the parser module', tier: 'haiku', read_only_refs: refs, edit_targets: [], contract: 'Explain how the parser tokenizes input', verify_cmd: '' }
}

function exact(repo: TempRepo, manifest: unknown, fetch: FetchLike, extra: Partial<MeasureOptions> = {}) {
  return measureTask({ manifest, repo: repo.root, apiKey: 'sk-test-not-real', fetchImpl: fetch, clock: fakeClock(), random: () => 0.5, ...extra })
}

/**
 * A repo whose src/big.ts ADMITs on exact counts (~chars/4) but is MUST_SPLIT on the bytes/2 bound:
 * the ~2x overstatement F25 names.
 */
async function borderlineRepo(): Promise<TempRepo> {
  const repo = tempRepo()
  repo.write('src/big.ts', 'x\n')
  const probe = await measureTask({ manifest: haiku(['src/big.ts']), repo: repo.root, offlineFallback: true })
  repo.write('src/big.ts', textOfBytes(probe.max_initial_allowed * 2))
  return repo
}

const shape = (m: BudgetMeasurement) => ({ verdict: m.verdict, measurement_mode: m.measurement_mode, measured_initial: m.measured_initial, breakdown: m.largest_first_breakdown.map(piece => [piece.spec, piece.tokens]) })

describe('#36 count_tokens retry (TRANSIENT policy)', () => {
  it('a fake endpoint failing once then succeeding gives the same verdict as no failure', async () => {
    const cleanEndpoint = endpoint()
    const clean = await exact(await borderlineRepo(), haiku(['src/big.ts']), cleanEndpoint.fetch)
    expect(clean).toMatchObject({ verdict: 'ADMIT', measurement_mode: 'exact_count_tokens' })
    for (const fault of [{ status: 529 }, { status: 429 }, { status: 503 }, 'throw', 'hang'] as Fault[]) {
      const flaky = endpoint(call => (call === 1 ? fault : undefined))
      const clock = fakeClock()
      const measured = await exact(await borderlineRepo(), haiku(['src/big.ts']), flaky.fetch, { clock })
      expect(shape(measured), JSON.stringify(fault)).toEqual(shape(clean))
      expect(measured).not.toHaveProperty('fallback_reason')
      // The first call was retried: one more call than a clean run makes, after one backoff.
      expect(flaky.calls(), JSON.stringify(fault)).toBe(cleanEndpoint.calls() + 1)
      expect(clock.slept, JSON.stringify(fault)).toContain(Math.floor(0.5 * COUNT_TOKENS_RETRY.initialMs))
    }
  })

  it('a transient failure that outlasts the retries never produces MUST_SPLIT: it answers UNKNOWN_RETRY', async () => {
    const repo = await borderlineRepo()
    // The same manifest on the fallback bound is MUST_SPLIT: this is the verdict F25 flipped.
    expect((await measureTask({ manifest: haiku(['src/big.ts']), repo: repo.root, offlineFallback: true })).verdict).toBe('MUST_SPLIT')
    for (const fault of [{ status: 529 }, 'throw', 'hang'] as Fault[]) {
      const down = endpoint(() => fault)
      await expectFailure(exact(repo, haiku(['src/big.ts']), down.fetch), 'UNKNOWN_RETRY', ErrorClass.TRANSIENT)
      expect(down.calls(), JSON.stringify(fault)).toBe(COUNT_TOKENS_RETRY.maxAttempts)
    }
  })

  it('only a transient failure answers UNKNOWN_RETRY: a rejected request, key or answer is classified and not retried', async () => {
    const repo = await borderlineRepo()
    const cases: [string, FetchLike, string, ErrorClass][] = [
      ['400', () => Promise.resolve({ status: 400, json: async () => ({}) }), 'EXACT_COUNT_REJECTED', ErrorClass.TASK_FAULT],
      ['401', () => Promise.resolve({ status: 401, json: async () => ({}) }), 'EXACT_COUNT_UNAVAILABLE', ErrorClass.PREREQUISITE],
      ['403', () => Promise.resolve({ status: 403, json: async () => ({}) }), 'EXACT_COUNT_UNAVAILABLE', ErrorClass.PREREQUISITE],
      ['malformed', () => Promise.resolve({ status: 200, json: async () => ({ input_tokens: 'many' }) }), 'EXACT_COUNT_REJECTED', ErrorClass.TASK_FAULT],
    ]
    for (const [name, answer, code, errorClass] of cases) {
      let calls = 0
      const fetch: FetchLike = (url, init) => {
        calls++
        return answer(url, init)
      }
      await expectFailure(exact(repo, haiku(['src/big.ts']), fetch), code, errorClass)
      expect(calls, name).toBe(1)
      // --strict-exact does not turn a rejection into a transient EXACT_COUNT_FAILED either.
      await expectFailure(exact(repo, haiku(['src/big.ts']), fetch, { strictExact: true }), code, errorClass)
    }
  })

  it('the run signal stops the retries: an aborted run does not keep counting', async () => {
    const repo = await borderlineRepo()
    const down = endpoint(() => ({ status: 529 }))
    const controller = new AbortController()
    const clock = fakeClock()
    const sleep = clock.sleep
    // The run is cancelled during the first backoff (not the per-call timeout sleep).
    clock.sleep = (ms, signal) => {
      if (ms === Math.floor(0.5 * COUNT_TOKENS_RETRY.initialMs)) controller.abort(new Error('run cancelled'))
      return sleep(ms, signal)
    }
    await expectFailure(exact(repo, haiku(['src/big.ts']), down.fetch, { clock, signal: controller.signal }), 'UNKNOWN_RETRY', ErrorClass.TRANSIENT)
    expect(down.calls()).toBe(1)
  })
})

describe('#36 measurement mode pinned per milestone', () => {
  it('is pinned from configuration only: exact with an API key, the fallback offline or without one', () => {
    expect(pinMeasurementMode({ apiKey: 'sk-test-not-real' })).toBe('exact_count_tokens')
    expect(pinMeasurementMode({ apiKey: 'sk-test-not-real', offlineFallback: true })).toBe('pessimistic_fallback')
    expect(pinMeasurementMode({ apiKey: '' })).toBe('pessimistic_fallback')
    expect(pinMeasurementMode({})).toBe('pessimistic_fallback')
  })

  it('an exact milestone never yields a fallback measurement, even when one count fails for good', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    repo.write('src/b.ts', 'export const b = 2\n')
    // Every count of b.ts's content fails; the rest of the milestone counts fine.
    let bCalls = 0
    const fetch: FetchLike = (url, init) => {
      if (init.body.includes('export const b')) {
        bCalls++
        return Promise.resolve({ status: 529, json: async () => ({}) })
      }
      return endpoint().fetch(url, init)
    }
    const batch = await measureBatch({ manifests: [haiku(['src/a.ts'], 'T-01'), haiku(['src/b.ts'], 'T-02')], repo: repo.root, apiKey: 'sk-test-not-real', fetchImpl: fetch, clock: fakeClock(), random: () => 0.5 })
    expect(batch.map(item => (item.ok ? item.result.measurement_mode : item.error.code))).toEqual(['exact_count_tokens', 'UNKNOWN_RETRY'])
    expect(bCalls).toBe(COUNT_TOKENS_RETRY.maxAttempts)
  })

  it('a fallback milestone never calls count_tokens, even with an API key', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const counter = endpoint()
    const pinned = await exact(repo, haiku(['src/a.ts']), counter.fetch, { measurementMode: 'pessimistic_fallback' })
    expect(pinned.measurement_mode).toBe('pessimistic_fallback')
    expect(counter.calls()).toBe(0)
    const batch = await measureBatch({ manifests: [haiku(['src/a.ts'])], repo: repo.root, apiKey: 'sk-test-not-real', fetchImpl: counter.fetch, measurementMode: 'pessimistic_fallback' })
    expect(batch.map(item => (item.ok ? item.result.measurement_mode : item.error.code))).toEqual(['pessimistic_fallback'])
    expect(counter.calls()).toBe(0)
    // An exact pin with no key to count with refuses instead of measuring on the fallback bound.
    await expectFailure(measureTask({ manifest: haiku(['src/a.ts']), repo: repo.root, measurementMode: 'exact_count_tokens' }), 'EXACT_COUNT_UNAVAILABLE', ErrorClass.PREREQUISITE)
    // An exact pin with --offline-fallback is a contradiction, refused like the reverse case.
    await expectFailure(exact(repo, haiku(['src/a.ts']), counter.fetch, { measurementMode: 'exact_count_tokens', offlineFallback: true }), 'USAGE', ErrorClass.PREREQUISITE)
    expect(counter.calls()).toBe(0)
  })
})

describe('#36 a count_tokens outage in the engine', () => {
  /** count_tokens answers ceil(chars / 4) while `up`; down, it answers 529 forever. */
  function switchable(): { fetch: FetchLike; set: (up: boolean) => void; failed: () => number } {
    let up = true
    let failed = 0
    const fetch: FetchLike = (_url, init) => {
      if (!up) {
        failed++
        return Promise.resolve({ status: 529, json: async () => ({}) })
      }
      return Promise.resolve({ status: 200, json: async () => ({ input_tokens: Math.ceil(init.body.length / 4) }) })
    }
    return { fetch, set: value => { up = value }, failed: () => failed }
  }

  const engineOf = (root: string, transport: AgentTransport, measure: MeasureSettings) => new SwarmEngine({ repoRoot: root, transport, cacheWarmupTimeoutMs: 0, measure })

  it('ends a run stopped at a wave boundary FAILED with UNKNOWN_RETRY, and a re-run with count_tokens back proceeds', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        const planned = await planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })])
        // count_tokens goes down once the plan is admitted; the wave-1 re-measure cannot reuse a cached count.
        counts.set(false)
        rmSync(join(repo.root, '.swarm', 'cache'), { recursive: true, force: true })
        return planned
      },
      worker: req => doneWorker(req),
    })
    const exactSettings = { apiKey: 'sk-test-not-real', fetchImpl: counts.fetch, clock: fakeClock(), random: () => 0.5 }
    const first = await engineOf(repo.root, transport, exactSettings).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(first.status, first.reason).toBe('FAILED')
    expect(first.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    expect(counts.failed()).toBe(COUNT_TOKENS_RETRY.maxAttempts)
    const stopped = readBoard(repo.root)
    expect(stopped.status).toBe('FAILED')
    expect(stopped.measurement_mode).toBe('exact_count_tokens')
    expect(stopped.tasks.T1?.status).not.toBe('DONE')

    // The pinned exact mode is never resumed on the fallback bound: refused, and the board is untouched.
    await expectFailure(engineOf(repo.root, transport, { offlineFallback: true }).rerunFailed(), 'EXACT_COUNT_UNAVAILABLE', ErrorClass.PREREQUISITE)
    await expectFailure(engineOf(repo.root, transport, {}).runFromBoard(), 'EXACT_COUNT_UNAVAILABLE', ErrorClass.PREREQUISITE)
    expect(readBoard(repo.root).status).toBe('FAILED')

    counts.set(true)
    const second = await engineOf(repo.root, transport, exactSettings).rerunFailed()
    expect(second.status, second.reason).toBe('DONE')
    expect(readBoard(repo.root).measurement_mode).toBe('exact_count_tokens')
  })

  /** Down from now on, with no cached count to fall back on. */
  const goDown = (root: string, counts: ReturnType<typeof switchable>) => {
    counts.set(false)
    rmSync(join(root, '.swarm', 'cache'), { recursive: true, force: true })
  }

  it('an outage in a turn-limit continuation re-measure ends the run FAILED with UNKNOWN_RETRY, not a worker error', { timeout: SLOW }, async () => {
    const A = 'src/a.js'
    const repo = repoWith({ [A]: 'export function one(x) {\n  return x + 1\n}\n\nexport function two(x) {\n  return x + 2\n}\n' })
    const counts = switchable()
    // Verify fails pointing into two(), outside the task's one() slice: the continuation widens it and re-measures.
    const verify = `echo "failure at ${A}:6"; grep -q done ${A}`
    const inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [A], verify_cmd: verify, produces_proofs: ['PR-1'] }), edit_slices: { [A]: [{ start_line: 1, end_line: 3, label: 'one' }] } } as never]),
      worker: req => {
        writeText(join(req.cwd, A), `export function one(x) {\n  return x + 10\n}\n\nexport function two(x) {\n  return x + 2\n}\n`)
        goDown(repo.root, counts)
        return { outcome: 'FAILED', finalText: 'Now let me run verify.' }
      },
    })
    const transport: AgentTransport = {
      runAgent: async (request: AgentTransportRequest) => {
        const result = await inner.runAgent(request)
        return request.role === 'sonnet_coder' ? { ...result, error: 'Claude Code returned an error result: Reached maximum number of turns (8)' } : result
      },
    }
    const result = await engineOf(repo.root, transport, { apiKey: 'sk-test-not-real', fetchImpl: counts.fetch, clock: fakeClock(), random: () => 0.5 }).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(counts.failed(), result.reason).toBe(COUNT_TOKENS_RETRY.maxAttempts)
    expect(result.status, result.reason).toBe('FAILED')
    expect(result.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    expect(readBoard(repo.root).status).toBe('FAILED')
  })

  it('an outage in a NEED_CONTEXT re-measure stops that worker: its running sibling is cancelled, the run ends FAILED UNKNOWN_RETRY', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n', 'src/c.js': 'export const c = 1\n' })
    const counts = switchable()
    let siblingStarted: () => void = () => undefined
    const started = new Promise<void>(resolve => { siblingStarted = resolve })
    let siblingAborted = false
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.js'], produces_proofs: ['PR-1'] })]),
      worker: async req => {
        if ((req.task as { task_id: string }).task_id === 'T2') {
          siblingStarted()
          // Runs until the engine cancels it.
          await new Promise<void>(resolve => {
            if (req.signal?.aborted === true) return resolve()
            req.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          siblingAborted = true
          return { outcome: 'ABORTED' }
        }
        await started
        goDown(repo.root, counts)
        return { outcome: 'NEED_CONTEXT', missingFiles: ['src/c.js'] }
      },
    })
    const result = await engineOf(repo.root, transport, { apiKey: 'sk-test-not-real', fetchImpl: counts.fetch, clock: fakeClock(), random: () => 0.5 }).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(result.status, result.reason).toBe('FAILED')
    expect(result.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    expect(siblingAborted).toBe(true)
    expect(readBoard(repo.root).tasks.T2?.status).toBe('ABORTED')
  })

  it('aborting the run while a count is retrying stops the retries', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    let engine: SwarmEngine | undefined
    const clock = fakeClock()
    const sleep = clock.sleep
    // The user stops the run during the first backoff of the wave-1 re-measure.
    clock.sleep = (ms, signal) => {
      if (ms === Math.floor(0.5 * COUNT_TOKENS_RETRY.initialMs)) engine?.abort()
      return sleep(ms, signal)
    }
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        const planned = await planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })])
        goDown(repo.root, counts)
        return planned
      },
      worker: req => doneWorker(req),
    })
    engine = engineOf(repo.root, transport, { apiKey: 'sk-test-not-real', fetchImpl: counts.fetch, clock, random: () => 0.5 })
    const result = await engine.runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(result.status).toBe('ABORTED')
    expect(counts.failed()).toBe(1)
  })

  it('the direct planner falling back to the orchestrator over an outage records why', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    counts.set(false)
    const transport = new ScriptedTransport({
      orchestrator: req => {
        counts.set(true)
        return planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })])
      },
      worker: req => doneWorker(req),
    })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', type: 'automated_test', cmd: 'true' }]), { scope: ['src/a.js'] })
    const result = await engineOf(repo.root, transport, { apiKey: 'sk-test-not-real', fetchImpl: counts.fetch, clock: fakeClock(), random: () => 0.5 }).runMission(mission)
    expect(result.status, result.reason).toBe('DONE')
    const skipped = readBoard(repo.root).decisions.filter(item => item.decision.startsWith(DIRECT_PLANNER_DECISION))
    expect(skipped).toHaveLength(1)
    expect(skipped[0]?.decision).toContain('UNKNOWN_RETRY')
  })
})

describe('#131 count_tokens outage edges: review phase, planning, abort and the slot signal', () => {
  /** count_tokens answers ceil(chars / 4) while `up`; down, it answers 529 forever. */
  function switchable(): { fetch: FetchLike; set: (up: boolean) => void; failed: () => number } {
    let up = true
    let failed = 0
    const fetch: FetchLike = (_url, init) => {
      if (!up) {
        failed++
        return Promise.resolve({ status: 529, json: async () => ({}) })
      }
      return Promise.resolve({ status: 200, json: async () => ({ input_tokens: Math.ceil(init.body.length / 4) }) })
    }
    return { fetch, set: value => { up = value }, failed: () => failed }
  }
  const goDown = (root: string, counts: ReturnType<typeof switchable>) => {
    counts.set(false)
    rmSync(join(root, '.swarm', 'cache'), { recursive: true, force: true })
  }
  const engineOf = (root: string, transport: AgentTransport, measure: MeasureSettings, onEvent?: (event: SwarmEvent) => void) =>
    new SwarmEngine({ repoRoot: root, transport, cacheWarmupTimeoutMs: 0, measure, ...(onEvent === undefined ? {} : { onEvent }) })
  const exactWith = (counts: ReturnType<typeof switchable>, clock: ActivityClock = fakeClock()): MeasureSettings => ({ apiKey: 'sk-test-not-real', fetchImpl: counts.fetch, clock, random: () => 0.5 })
  const workerRuns = (transport: ScriptedTransport, taskId: string) => transport.calls.filter(call => (call.task as { task_id?: string } | undefined)?.task_id === taskId).length

  it('a fix-cycle outage is resumed by --rerun-failed from the review: the merged task is not run again', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
      worker: req => doneWorker(req),
      reviewer: (req, nth) => {
        if (nth > 1) return { packet: reviewPacket(req, 'PASS') }
        goDown(repo.root, counts)
        return { packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-1', file: 'src/a.js', issue: 'header row missing', required_fix: 'emit the header row' }]) }
      },
    })
    const first = await engineOf(repo.root, transport, exactWith(counts)).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(first.status, first.reason).toBe('FAILED')
    expect(first.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    expect(first.reason).toContain('--rerun-failed')
    expect(readBoard(repo.root).tasks.T1?.status).toBe('DONE')
    expect(workerRuns(transport, 'T1')).toBe(1)

    counts.set(true)
    const second = await engineOf(repo.root, transport, exactWith(counts)).rerunFailed()
    expect(second.status, second.reason).toBe('DONE')
    // The DONE task kept its merge: no worker ran again, only the review (cycle 2) did.
    expect(workerRuns(transport, 'T1')).toBe(1)
    expect(transport.ids().filter(id => id.startsWith('reviewer-w1'))).toEqual(['reviewer-w1', 'reviewer-w1-c2'])
    const board = readBoard(repo.root)
    expect([board.waves[0]?.phase, board.waves[0]?.review_cycles, board.waves[0]?.review_verdict]).toEqual(['MERGED', 2, 'PASS'])
  })

  it("a fix task's NEED_CONTEXT re-measure outage does not advise --rerun-failed, which refuses it", { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n' })
    const counts = switchable()
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]),
      worker: req => {
        if (!(req.task as { task_id: string }).task_id.startsWith('fix-')) return doneWorker(req)
        goDown(repo.root, counts)
        return { outcome: 'NEED_CONTEXT', missingFiles: ['src/b.js'] }
      },
      reviewer: req => ({ packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-1', file: 'src/a.js', issue: 'header row missing', required_fix: 'emit the header row' }]) }),
    })
    const first = await engineOf(repo.root, transport, exactWith(counts)).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(first.status, first.reason).toBe('FAILED')
    expect(first.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    expect(readBoard(repo.root).tasks['fix-w1-c1-1']?.status).not.toBe('DONE')
    expect(first.reason).not.toContain('--rerun-failed')
    counts.set(true)
    const refused = await engineOf(repo.root, transport, exactWith(counts)).rerunFailed().then(() => undefined, (error: unknown) => error as { code?: string; message?: string })
    expect(refused?.code).toBe('RERUN_NOT_ALLOWED')
    expect(refused?.message).toContain('PARTIAL_WAVE_MERGE')
  })

  it('a seam re-plan outage is a NEEDS_USER PLAN_NEEDS_USER stop (#232) that --rerun-failed refuses, not a resume past the seam check', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const counts = switchable()
    const invariant = 'computeEscrowFee(amountCents, rateBps) returns integer cents'
    const card = { why: 'Wave 2 calls the wave 1 fee helper.', playbook: 'refactor', door_type: 'two_way', verbatim_literals: [], boundary_matrix: [{ case: 'zero rate', input: 'rateBps=0', expected: '0' }], error_partition: ['otherwise: 500'], seam_contract: { upstream_files: ['src/rate.js'], invariant } }
    const t2 = { ...cand('T2', { depends_on: ['T1'] }), spec_card: card } as never
    const transport = new ScriptedTransport({
      orchestrator: (req, nth) => {
        if (nth === 1) return planVia(req, [cand('T1', { edit_targets: ['src/rate.js'], produces_proofs: ['PR-1'] }), t2])
        // The seam re-plan's measure_task finds count_tokens down.
        goDown(repo.root, counts)
        return planVia(req, [t2])
      },
      worker: req => {
        const task = req.task as { task_id: string; verify_cmd: string }
        if (task.task_id !== 'T1') return doneWorker(req)
        // A 1-param export where the invariant says 2: seam drift after wave 1.
        writeText(join(req.cwd, 'src/rate.js'), "export function computeEscrowFee(amount) {\n  return Math.round(amount / 50)\n}\nexport const marker_T1 = 'done T1'\n")
        return { packet: { status: 'DONE', files_changed: ['src/rate.js'], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
      },
    })
    const first = await engineOf(repo.root, transport, exactWith(counts)).runMission(missionOf(anchorOf(['OC-1'], [])))
    expect(transport.ids().filter(id => id.startsWith('orch-'))).toEqual(['orch-w1', 'orch-w2-replan'])
    expect(first.status, first.reason).toBe('NEEDS_USER')
    expect(first.reason?.split(': ').slice(0, 2)).toEqual(['PLAN_NEEDS_USER', 'orch-w2-replan'])
    expect(first.reason).toContain('UNKNOWN_RETRY')
    expect(first.reason).not.toContain('--rerun-failed')
    counts.set(true)
    const refused = await engineOf(repo.root, transport, exactWith(counts)).rerunFailed().then(() => undefined, (error: unknown) => error as { code?: string })
    expect(refused?.code).toBe('RERUN_NOT_ALLOWED')
    expect(readBoard(repo.root).status).toBe('NEEDS_USER')
    expect(transport.ids()).not.toContain('w2-T2')
  })

  it('a planning outage ends FAILED UNKNOWN_RETRY after one planner turn, and --rerun-failed plans again', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    counts.set(false)
    let measureCalls = 0
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        const tools = req.orchestrator
        if (tools === undefined) throw new Error('no orchestrator tools')
        // A planner that retries a refused measure_task on every turn, as a model given the tool error would.
        for (let turn = 0; turn < 20; turn++) {
          if (req.signal?.aborted === true) return { outcome: 'ABORTED' }
          try {
            measureCalls++
            const measured = (await tools.measureTask({ ...cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }) })) as { receipt_hash?: string }
            await tools.planWaves([{ ...cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }), receipt_hash: measured.receipt_hash }])
            return { packet: { status: 'PLANNED', total_waves: 1, task_ids: ['T1'] }, planned: true }
          } catch {
            // The tool error goes back to the model, which tries again.
          }
        }
        return { packet: { status: 'BLOCKED', reason: 'measure_task kept failing' } }
      },
      worker: req => doneWorker(req),
    })
    const first = await engineOf(repo.root, transport, exactWith(counts)).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(first.status, first.reason).toBe('FAILED')
    expect(first.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    expect(measureCalls).toBe(1)
    expect(readBoard(repo.root).total_waves).toBe(0)

    counts.set(true)
    const second = await engineOf(repo.root, transport, exactWith(counts)).rerunFailed()
    expect(second.status, second.reason).toBe('DONE')
    expect(readBoard(repo.root).tasks.T1?.status).toBe('DONE')
  })

  it('a user abort during a direct-planner count records no UNKNOWN_RETRY decision', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    counts.set(false)
    let engine: SwarmEngine | undefined
    const clock = fakeClock()
    const sleep = clock.sleep
    // The user stops the run during the first backoff of the direct planner's count.
    clock.sleep = (ms, signal) => {
      if (ms === Math.floor(0.5 * COUNT_TOKENS_RETRY.initialMs)) engine?.abort()
      return sleep(ms, signal)
    }
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })]) })
    engine = engineOf(repo.root, transport, exactWith(counts, clock))
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', type: 'automated_test', cmd: 'true' }]), { scope: ['src/a.js'] })
    const result = await engine.runMission(mission)
    expect(result.status).toBe('ABORTED')
    expect(counts.failed()).toBe(1)
    const unknown = readBoard(repo.root).decisions.filter(item => item.decision.includes('UNKNOWN_RETRY'))
    expect(unknown).toEqual([])
  })

  it("a sibling's stop cancels a NEED_CONTEXT re-measure that is retrying its count", { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n', 'src/c.js': 'export const c = 1\n' })
    const counts = switchable()
    let outageSeen: () => void = () => undefined
    const outage = new Promise<void>(resolve => { outageSeen = resolve })
    let cancelSeen: () => void = () => undefined
    const cancelled = new Promise<void>(resolve => { cancelSeen = resolve })
    const clock = fakeClock()
    const sleep = clock.sleep
    // Each retry backoff of T1's re-measure waits until T2's stop has cancelled T1's slot.
    clock.sleep = (ms, signal) => {
      if (ms !== Math.floor(0.5 * COUNT_TOKENS_RETRY.initialMs) && ms >= COUNT_TOKENS_RETRY.initialMs) return sleep(ms, signal)
      outageSeen()
      return cancelled.then(() => sleep(ms, signal))
    }
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.js'], produces_proofs: ['PR-1'] })]),
      worker: async req => {
        if ((req.task as { task_id: string }).task_id === 'T2') {
          await outage
          return { packet: { status: 'FAILED', files_changed: [], verify: { cmd: '', exit_code: null, passed: false, summary: 'no' }, notes: 'cannot do it' } }
        }
        goDown(repo.root, counts)
        return { outcome: 'NEED_CONTEXT', missingFiles: ['src/c.js'] }
      },
    })
    const onEvent = (event: SwarmEvent) => {
      if (event.type === 'PROGRESS' && /cancelled sibling\(s\) T1/.test(event.message ?? '')) cancelSeen()
    }
    const result = await engineOf(repo.root, transport, exactWith(counts, clock), onEvent).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    // T1's count stopped at its first failure: the cancel reached it, so it never retried to UNKNOWN_RETRY.
    expect(counts.failed(), result.reason).toBe(1)
    expect(result.reason?.split(':')[0]).not.toBe('UNKNOWN_RETRY')
    expect(readBoard(repo.root).tasks.T1?.status).toBe('ABORTED')
  })

  it('an old board without measurement_mode adopts the resuming run\'s mode when it is resumed', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
    const counts = switchable()
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        const planned = await planVia(req, [cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] })])
        goDown(repo.root, counts)
        return planned
      },
      worker: req => doneWorker(req),
    })
    const first = await engineOf(repo.root, transport, exactWith(counts)).runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(first.reason?.split(':')[0]).toBe('UNKNOWN_RETRY')
    // A board written before #36 pinned the mode: no measurement_mode at all.
    forgeBoard(repo.root, draft => {
      delete draft.measurement_mode
    })
    const resumed = await engineOf(repo.root, transport, { offlineFallback: true }).rerunFailed()
    expect(resumed.status, resumed.reason).toBe('DONE')
    expect(counts.failed()).toBe(COUNT_TOKENS_RETRY.maxAttempts)
    expect(readBoard(repo.root).measurement_mode).toBe('pessimistic_fallback')
  })
})
