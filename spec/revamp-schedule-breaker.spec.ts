// v0.2 E5.6 (#51) · the systemic circuit breaker and the tolerated-failure threshold (design §3.7):
// event sequences give the breaker's actions (open on correlated failures or a red base, one
// question, close on an answer or a green base), and quarantines above tolerated_failure_pct end
// the milestone with a report instead of a throw. No clock: the window counts task outcomes.
import { beforeAll, describe, expect, it } from 'vitest'

import { ErrorClass, classOfCode } from '../shared/errors'
import { SystemicBreaker, exceedsTolerance, failureSignature, normalizeDigest, replayBreaker } from '../supervisor/schedule/breaker'
import type { BreakerAction, BreakerEvent } from '../supervisor/schedule/breaker'
import { CswarmError } from '../supervisor/support'
import { forbidNetwork } from './helpers'

beforeAll(forbidNetwork)

function codeThrown(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return error instanceof CswarmError ? error.code : 'NOT_A_CSWARM_ERROR'
  }
  return undefined
}

/** The same red verify on the base, as three tasks would see it: other worktrees, timings, ids. */
const verifyRed = (task: string, ms: number): BreakerEvent => ({
  kind: 'task_failed',
  task_id: task,
  gate: 'verify',
  code: 'VERIFY_FAILED',
  digest: `FAIL .swarm/worktrees/${task}/spec/base.spec.ts > ${task} boots (${ms}ms) at 0x${(ms * 7919).toString(16)}abc1 Tests 1 failed | 41 passed`,
})
const merged = (task: string): BreakerEvent => ({ kind: 'task_merged', task_id: task })
const kinds = (actions: readonly BreakerAction[]): string[] => actions.map(action => action.kind)
const questions = (actions: readonly BreakerAction[]) => actions.flatMap(action => (action.kind === 'pause' ? [action.question] : []))

describe('correlated failures: open on N same-signature tasks, one question', () => {
  it('three tasks failing the same verify on base pause admission and raise one question', () => {
    const breaker = new SystemicBreaker()
    const actions = [verifyRed('t1', 812), verifyRed('t2', 1204), merged('t9'), verifyRed('t3', 97), verifyRed('t4', 400)].map(event => breaker.record(event))
    expect(kinds(actions)).toEqual(['none', 'none', 'none', 'pause', 'none'])
    const asked = questions(actions)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ code: 'CORRELATED_FAILURES', class: ErrorClass.SYSTEMIC, gate: 'verify', tasks: ['t1', 't2', 't3'] })
    // Any other task's copy of the failure has the same signature.
    const t9 = verifyRed('t9', 5) as Extract<BreakerEvent, { kind: 'task_failed' }>
    expect(asked[0]?.signature).toBe(failureSignature('verify', t9.digest, 't9'))
    expect([breaker.state, breaker.admits, breaker.trip?.code]).toEqual(['open', false, 'CORRELATED_FAILURES'])
  })

  it('different gates or different failures never add up', () => {
    const other: BreakerEvent = { kind: 'task_failed', task_id: 't2', gate: 'verify', code: 'VERIFY_FAILED', digest: 'FAIL spec/a.spec.ts > parses a date' }
    const lint: BreakerEvent = { ...(verifyRed('t3', 5) as Extract<BreakerEvent, { kind: 'task_failed' }>), gate: 'lint' }
    expect(kinds(replayBreaker([verifyRed('t1', 1), other, lint, verifyRed('t4', 9)]).actions)).toEqual(['none', 'none', 'none', 'none'])
  })

  it('one task failing again counts once: N means distinct tasks', () => {
    const { actions, state } = replayBreaker([verifyRed('t1', 1), verifyRed('t1', 2), verifyRed('t1', 3), verifyRed('t2', 4)])
    expect([kinds(actions), state]).toEqual([['none', 'none', 'none', 'none'], 'closed'])
    expect(replayBreaker([verifyRed('t1', 1), verifyRed('t1', 2), verifyRed('t2', 4), verifyRed('t3', 4)]).state).toBe('open')
  })

  it('a failure leaves the window after `window` task outcomes', () => {
    const spread = [verifyRed('t1', 1), merged('m1'), merged('m2'), verifyRed('t2', 2), merged('m3'), verifyRed('t3', 3)]
    // t1 is outcome 1, t3 outcome 6: in a window of 6 all three count, in a window of 5 t1 has left.
    expect(replayBreaker(spread, { window: 6 }).state).toBe('open')
    expect(replayBreaker(spread, { window: 5 }).state).toBe('closed')
    expect(replayBreaker([verifyRed('t1', 1), verifyRed('t2', 2)], { threshold: 2, window: 2 }).state).toBe('open')
  })
})

describe('breaker close and re-open', () => {
  it('the answer closes it and clears the window: a re-trip needs N fresh failures', () => {
    const { actions, state } = replayBreaker([
      verifyRed('t1', 1), verifyRed('t2', 2), verifyRed('t3', 3), // open
      { kind: 'resumed' },
      verifyRed('t4', 4), verifyRed('t5', 5), // two fresh: still closed
      verifyRed('t6', 6), // three fresh: open again
      { kind: 'resumed' },
    ])
    expect(kinds(actions)).toEqual(['none', 'none', 'pause', 'resume', 'none', 'none', 'pause', 'resume'])
    expect(questions(actions).map(q => q.tasks)).toEqual([['t1', 't2', 't3'], ['t4', 't5', 't6']])
    expect(state).toBe('closed')
  })

  it('a red base opens it at once; a green base closes only a base-red trip', () => {
    const red: BreakerEvent = { kind: 'base_red', gate: 'verify', digest: 'Tests 3 failed' }
    const based = replayBreaker([red, verifyRed('t1', 1), red, { kind: 'base_green' }, verifyRed('t2', 2)])
    expect(kinds(based.actions)).toEqual(['pause', 'none', 'none', 'resume', 'none'])
    expect(questions(based.actions).map(q => [q.code, q.tasks])).toEqual([['BASE_RED', []]])

    const correlated = replayBreaker([verifyRed('t1', 1), verifyRed('t2', 2), verifyRed('t3', 3), { kind: 'base_green' }])
    expect([kinds(correlated.actions).at(-1), correlated.state]).toEqual(['none', 'open'])
    expect(kinds(replayBreaker([{ kind: 'resumed' }, { kind: 'base_green' }]).actions)).toEqual(['none', 'none'])
  })

  it('a SYSTEMIC failure opens it at once, INVARIANT stops the milestone, TRANSIENT never counts', () => {
    const fail = (task: string, code: string): BreakerEvent => ({ kind: 'task_failed', task_id: task, gate: 'worker', code, digest: 'x' })
    const systemic = replayBreaker([fail('t1', 'WORKER_BLOCKER_BROKEN_TOOLCHAIN')])
    expect(questions(systemic.actions).map(q => [q.code, q.tasks])).toEqual([['WORKER_BLOCKER_BROKEN_TOOLCHAIN', ['t1']]])

    const stopped = replayBreaker([fail('t1', 'RECEIPT_SPEC_CARD_TAMPERED'), fail('t2', 'WORKER_BLOCKER_BROKEN_TOOLCHAIN'), { kind: 'resumed' }])
    expect(stopped.actions).toEqual([{ kind: 'stop_milestone', code: 'RECEIPT_SPEC_CARD_TAMPERED', task_id: 't1' }, { kind: 'none' }, { kind: 'none' }])
    expect(stopped.state).toBe('stopped')

    const transient = replayBreaker(['t1', 't2', 't3', 't4'].map(task => fail(task, 'ACTIVITY_TIMEOUT')))
    expect(transient.state).toBe('closed')
    // An explicit class outranks the code's table class.
    expect(replayBreaker([{ ...(fail('t1', 'VERIFY_FAILED') as Extract<BreakerEvent, { kind: 'task_failed' }>), class: ErrorClass.SYSTEMIC }]).state).toBe('open')
  })
})

describe('tolerated_failure_pct: end with a report, not a crash', () => {
  const planned: BreakerEvent = { kind: 'tasks_planned', task_ids: Array.from({ length: 20 }, (_, i) => `t${String(i + 1).padStart(2, '0')}`) }
  const quarantine = (task: string): BreakerEvent => ({ kind: 'task_quarantined', task_id: task })

  it('quarantines above the threshold end the milestone with a report', () => {
    const breaker = new SystemicBreaker() // tolerated_failure_pct 5: 1 of 20 is at it, 2 of 20 above it
    const actions = [planned, merged('t03'), quarantine('t07'), merged('t04'), quarantine('t01'), quarantine('t02'), { kind: 'resumed' } as const].map(event => breaker.record(event))
    expect(kinds(actions)).toEqual(['none', 'none', 'none', 'none', 'end_milestone', 'none', 'none'])
    expect(actions[4]).toEqual({
      kind: 'end_milestone',
      report: { code: 'TOLERATED_FAILURES_EXCEEDED', quarantined: ['t01', 't07'], merged: ['t03', 't04'], total: 20, quarantined_pct: 10, tolerated_failure_pct: 5 },
    })
    expect([breaker.state, breaker.admits]).toEqual(['ended', false])
  })

  it('a redrive takes a task out of the count; a re-plan grows the denominator', () => {
    expect(replayBreaker([planned, quarantine('t01'), { kind: 'task_redriven', task_id: 't01' }, quarantine('t02')]).state).toBe('closed')
    const replanned = replayBreaker([{ kind: 'tasks_planned', task_ids: ['a', 'b'] }, quarantine('a')], { tolerated_failure_pct: 50 })
    expect(replanned.state).toBe('closed')
    const shrunk = replayBreaker([{ kind: 'tasks_planned', task_ids: ['a', 'b', 'c'] }, quarantine('a'), quarantine('b')], { tolerated_failure_pct: 50 })
    expect(kinds(shrunk.actions)).toEqual(['none', 'none', 'end_milestone'])
  })

  it('exceedsTolerance is strict and never ends an empty milestone', () => {
    expect([exceedsTolerance(1, 20, 5), exceedsTolerance(2, 20, 5), exceedsTolerance(0, 0, 0), exceedsTolerance(1, 1, 100), exceedsTolerance(1, 3, 33)]).toEqual([false, true, false, false, true])
  })
})

describe('signatures and policy', () => {
  it('normalizes run noise away and keeps the failure', () => {
    const a = normalizeDigest('FAIL .swarm/worktrees/auth-login/spec/x.spec.ts:12:4 auth-login in 812ms (deadbeef12) /tmp/vitest-9/a.log', 'auth-login')
    const b = normalizeDigest('FAIL .swarm/worktrees/cart-total/spec/x.spec.ts:40:9 cart-total in 3ms (cafe0042ff) /tmp/vitest-1/b.log', 'cart-total')
    expect(a).toBe(b)
    expect(a).not.toContain('worktrees')
    expect(normalizeDigest('FAIL spec/x.spec.ts')).not.toBe(normalizeDigest('FAIL spec/y.spec.ts'))
    expect(normalizeDigest('x'.repeat(5_000)).length).toBeLessThanOrEqual(240)
  })

  it('refuses a malformed policy with USAGE', () => {
    expect(codeThrown(() => new SystemicBreaker({ threshold: 0 }))).toBe('USAGE')
    expect(codeThrown(() => new SystemicBreaker({ threshold: 4, window: 3 }))).toBe('USAGE')
    expect(codeThrown(() => new SystemicBreaker({ tolerated_failure_pct: 101 }))).toBe('USAGE')
    expect(codeThrown(() => new SystemicBreaker({ tolerated_failure_pct: Number.NaN }))).toBe('USAGE')
    expect(new SystemicBreaker().policy).toEqual({ threshold: 3, window: 10, tolerated_failure_pct: 5 })
  })

  it('classes its codes: the trips are SYSTEMIC, the graceful end is PREREQUISITE', () => {
    expect(['BASE_RED', 'CORRELATED_FAILURES', 'TOLERATED_FAILURES_EXCEEDED'].map(classOfCode)).toEqual([ErrorClass.SYSTEMIC, ErrorClass.SYSTEMIC, ErrorClass.PREREQUISITE])
  })
})
