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
    // A failure that is not transient is not retried, and still never falls back.
    const refused = endpoint(() => ({ status: 400 }))
    await expectFailure(exact(repo, haiku(['src/big.ts']), refused.fetch), 'UNKNOWN_RETRY', ErrorClass.TRANSIENT)
    expect(refused.calls()).toBe(1)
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
  })
})
