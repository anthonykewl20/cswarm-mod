// #25 (E10.2): the gate interface and pipeline runner. Fake gates only: no git, no model calls.
import { describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { stampEvent } from '../shared/events'
import { digestBytes, fail, GATE_DIGEST_MAX_BYTES, pass, waive } from '../supervisor/gates/gate'
import type { Gate, GateResult } from '../supervisor/gates/gate'
import { runGates } from '../supervisor/gates/pipeline'
import type { GateEvent } from '../supervisor/gates/pipeline'
import { CswarmError } from '../supervisor/support'

type Task = { task_id: string; kind: string }
type Facts = { changed: string[] }

const TASK: Task = { task_id: 'T-12', kind: 'bugfix' }
const FACTS: Facts = { changed: ['src/a.ts'] }
const KEY = 'task:T-12:attempt:1'

/** A fake gate that logs each call to `calls` and returns `result`. */
function fake(id: string, result: GateResult | (() => GateResult), calls: string[], applies: (task: Task, facts: Facts) => boolean = () => true): Gate<Task, Facts> {
  return {
    id,
    applies: (task, facts) => {
      calls.push(`${id}.applies`)
      return applies(task, facts)
    },
    run: async ctx => {
      calls.push(`${id}.run:${ctx.task.task_id}:${ctx.facts.changed.length}`)
      return typeof result === 'function' ? result() : result
    },
  }
}

function journal(): { events: GateEvent[]; record: (event: GateEvent) => void } {
  const events: GateEvent[] = []
  return { events, record: event => events.push(event) }
}

describe('gate pipeline: ordering', () => {
  it('runs applicable gates in the given order and skips the rest without running them', async () => {
    const calls: string[] = []
    const log = journal()
    const gates = [
      fake('lint', pass(), calls),
      fake('red-on-base', pass(), calls, task => task.kind === 'feature'),
      fake('one-way', waive('advisory'), calls),
      fake('tamper', pass(), calls),
    ]
    const result = await runGates(gates, { task: TASK, facts: FACTS, journal: log, keyPrefix: 'task:T-12:attempt:2' })

    expect(calls).toEqual(['lint.applies', 'lint.run:T-12:1', 'red-on-base.applies', 'one-way.applies', 'one-way.run:T-12:1', 'tamper.applies', 'tamper.run:T-12:1'])
    expect(result).toEqual({
      ok: true,
      ran: [
        { gate: 'lint', outcome: 'pass' },
        { gate: 'one-way', outcome: 'waive' },
        { gate: 'tamper', outcome: 'pass' },
      ],
      skipped: ['red-on-base'],
      waived: [{ gate: 'one-way', reason: 'advisory' }],
    })
    expect(log.events.map(event => [event.key, event.data.position, event.data.outcome])).toEqual([
      ['task:T-12:attempt:2:gate:lint', 0, 'pass'],
      ['task:T-12:attempt:2:gate:one-way', 2, 'waive'],
      ['task:T-12:attempt:2:gate:tamper', 3, 'pass'],
    ])
  })

  it('records each result before the next gate runs', async () => {
    const log = journal()
    const seenBySecond: number[] = []
    const second: Gate<Task, Facts> = { id: 'second', applies: () => true, run: () => (seenBySecond.push(log.events.length), pass()) }
    await runGates([fake('first', pass(), []), second], { task: TASK, facts: FACTS, journal: log, keyPrefix: KEY })
    expect(seenBySecond).toEqual([1])
    expect(log.events.map(event => event.key)).toEqual(['task:T-12:attempt:1:gate:first', 'task:T-12:attempt:1:gate:second'])
  })

  it('refuses malformed or repeated gate ids before any gate runs', async () => {
    const calls: string[] = []
    for (const gates of [[fake('lint', pass(), calls), fake('lint', pass(), calls)], [fake('Bad_Id', pass(), calls)]]) {
      const refused = await runGates(gates, { task: TASK, facts: FACTS, journal: journal(), keyPrefix: KEY }).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(CswarmError)
      expect((refused as CswarmError).code).toBe('INVALID_GATE_PIPELINE')
      expect((refused as CswarmError).class).toBe(ErrorClass.SYSTEMIC)
    }
    expect(calls).toEqual([])
  })
})

describe('gate pipeline: short-circuit', () => {
  it('stops at the first Fail: later gates never run and are listed as not run', async () => {
    const calls: string[] = []
    const log = journal()
    const gates = [
      fake('lint', pass(), calls),
      fake('mutants', fail('SURVIVING_MUTANT', 'mutant at src/a.ts:4 survived', ['src/a.ts']), calls),
      fake('tamper', pass(), calls),
      fake('coverage', fail('UNCOVERED_CODE_NO_RULE', 'never reached'), calls),
    ]
    const result = await runGates(gates, { task: TASK, facts: FACTS, journal: log, keyPrefix: KEY })

    expect(calls).toEqual(['lint.applies', 'lint.run:T-12:1', 'mutants.applies', 'mutants.run:T-12:1'])
    expect(result).toMatchObject({ ok: false, failed: 'mutants', not_run: ['tamper', 'coverage'], ran: [{ gate: 'lint', outcome: 'pass' }, { gate: 'mutants', outcome: 'fail' }] })
    if (result.ok) throw new Error('the pipeline must fail')
    expect(result.digest).toEqual({ gate: 'mutants', class: ErrorClass.TASK_FAULT, code: 'SURVIVING_MUTANT', files: ['src/a.ts'], files_omitted: 0, detail: 'mutant at src/a.ts:4 survived' })
    expect(log.events.map(event => event.data.gate)).toEqual(['lint', 'mutants'])
    expect(log.events[1]?.data.failure).toEqual(result.digest)
  })

  it('a Fail takes its class from the shared class table unless the gate names one', async () => {
    const tampered = await runGates([fake('tamper', fail('RECEIPT_EDIT_SLICES_TAMPERED', 'slices changed'), [])], { task: TASK, facts: FACTS, journal: journal(), keyPrefix: KEY })
    expect(tampered.ok ? null : tampered.digest.class).toBe(ErrorClass.INVARIANT)
    const named = await runGates([fake('verify', fail('VERIFY_FAILED', 'red', [], ErrorClass.SYSTEMIC), [])], { task: TASK, facts: FACTS, journal: journal(), keyPrefix: KEY })
    expect(named.ok ? null : named.digest.class).toBe(ErrorClass.SYSTEMIC)
  })

  it('a gate that throws or returns garbage fails; it is never read as a pass or a skip', async () => {
    const cases: { gate: Gate<Task, Facts>; code: string; klass: ErrorClass }[] = [
      { gate: { id: 'run-throws', applies: () => true, run: () => { throw new Error('boom') } }, code: 'GATE_THREW', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'applies-throws', applies: () => { throw new Error('boom') }, run: () => pass() }, code: 'GATE_THREW', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'git-lock', applies: () => true, run: () => { throw new CswarmError('GIT_FAILED', "Unable to create '/r/.git/index.lock': File exists.") } }, code: 'GIT_FAILED', klass: ErrorClass.TRANSIENT },
      { gate: { id: 'garbage', applies: () => true, run: () => ({ outcome: 'ok' }) as unknown as GateResult }, code: 'GATE_INVALID_RESULT', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'bad-class', applies: () => true, run: () => ({ ...fail('VERIFY_FAILED', 'red'), class: 'FLAKY' }) as unknown as GateResult }, code: 'GATE_INVALID_RESULT', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'empty-waive', applies: () => true, run: () => waive(' ') }, code: 'GATE_INVALID_RESULT', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'lowercase-code', applies: () => true, run: () => ({ ...fail('VERIFY_FAILED', 'red'), code: 'verify_failed' }) }, code: 'GATE_INVALID_RESULT', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'files-not-array', applies: () => true, run: () => ({ ...fail('VERIFY_FAILED', 'red'), files: 'src/a.ts' }) as unknown as GateResult }, code: 'GATE_INVALID_RESULT', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'applies-undefined', applies: () => undefined as unknown as boolean, run: () => pass() }, code: 'GATE_INVALID_RESULT', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'applies-promise', applies: () => Promise.resolve(false) as unknown as boolean, run: () => pass() }, code: 'GATE_INVALID_RESULT', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'bad-thrown-code', applies: () => true, run: () => { throw Object.assign(new Error('boom'), { code: 'not a code' }) } }, code: 'GATE_THREW', klass: ErrorClass.SYSTEMIC },
      { gate: { id: 'unlisted-code', applies: () => true, run: () => { throw new CswarmError('MY_GATE_OOPS', 'boom') } }, code: 'GATE_THREW', klass: ErrorClass.SYSTEMIC },
    ]
    for (const { gate, code, klass } of cases) {
      const calls: string[] = []
      const log = journal()
      const ranOwn: string[] = []
      const watched: Gate<Task, Facts> = { ...gate, run: ctx => (ranOwn.push(gate.id), gate.run(ctx)) }
      const result = await runGates([watched, fake('after', pass(), calls)], { task: TASK, facts: FACTS, journal: log, keyPrefix: KEY })
      expect([gate.id, result.ok, result.ok ? null : result.digest.code, result.ok ? null : result.digest.class]).toEqual([gate.id, false, code, klass])
      expect(calls).toEqual([])
      expect(log.events.map(event => [event.data.gate, event.data.outcome])).toEqual([[gate.id, 'fail']])
      // A gate whose applies() is broken never runs.
      expect(ranOwn.length).toBe(gate.id.startsWith('applies-') ? 0 : 1)
    }
  })
})

describe('gate pipeline: the failure digest', () => {
  it('is at most GATE_DIGEST_MAX_BYTES of JSON however large the gate output, and counts dropped files', async () => {
    const files = Array.from({ length: 200 }, (_, i) => `src/module-${i}/very/deep/path/file-${i}.ts`)
    const detail = `${'é漢🙂"\\\n'.repeat(5_000)}tail`
    const result = await runGates([fake('lint', fail('LINT_TSC', detail, files), [])], { task: TASK, facts: FACTS, journal: journal(), keyPrefix: KEY })
    if (result.ok) throw new Error('the pipeline must fail')
    const { digest } = result
    expect(digestBytes(digest)).toBeLessThanOrEqual(GATE_DIGEST_MAX_BYTES)
    expect(new TextEncoder().encode(JSON.stringify(digest)).length).toBeLessThanOrEqual(1_000)
    expect(digest.files.length + digest.files_omitted).toBe(200)
    expect(digest.files).toEqual(files.slice(0, digest.files.length))
    expect(digest.files_omitted).toBeGreaterThan(0)
    expect(digest.detail.length).toBeGreaterThan(100)
    expect(digest.detail.endsWith('…')).toBe(true)
    expect(detail.startsWith(digest.detail.slice(0, -1))).toBe(true)
    expect(digest.code).toBe('LINT_TSC')
  })

  it('a gate output that fits is kept whole', async () => {
    const files = ['a.ts', 'b.ts']
    const detail = 'x'.repeat(700)
    const result = await runGates([fake('lint', fail('LINT_TSC', detail, files), [])], { task: TASK, facts: FACTS, journal: journal(), keyPrefix: KEY })
    expect(result.ok ? null : [result.digest.detail, result.digest.files, result.digest.files_omitted]).toEqual([detail, files, 0])
  })

  it('a waive reason in the event is bounded too', async () => {
    const log = journal()
    await runGates([fake('one-way', waive('y'.repeat(5_000)), [])], { task: TASK, facts: FACTS, journal: log, keyPrefix: KEY })
    const reason = log.events[0]?.data.reason ?? ''
    expect(new TextEncoder().encode(reason).length).toBeLessThanOrEqual(GATE_DIGEST_MAX_BYTES)
    expect(reason.startsWith('yyyy')).toBe(true)
  })
})

describe('gate pipeline: every result is an event', () => {
  it('each recorded result is a valid cswarm-event/2 append', async () => {
    const log = journal()
    const gates = [fake('lint', pass(), []), fake('one-way', waive('advisory'), []), fake('mutants', fail('SURVIVING_MUTANT', 'survived', ['src/a.ts']), [])]
    await runGates(gates, { task: TASK, facts: FACTS, journal: log, keyPrefix: 'task:T-12:attempt:1' })
    expect(log.events.map(event => [event.kind, event.data.outcome])).toEqual([
      ['GATE_RESULT', 'pass'],
      ['GATE_RESULT', 'waive'],
      ['GATE_RESULT', 'fail'],
    ])
    for (const [seq, event] of log.events.entries()) {
      const stamped = stampEvent({ seq, at: '2026-12-17T10:00:00Z', run_id: 'run-1', ...event, data: { ...event.data } })
      expect(stamped.ok).toBe(true)
    }
    expect(log.events.every(event => event.data.task_id === 'T-12')).toBe(true)
  })

  it('a journal that cannot record stops the pipeline', async () => {
    const calls: string[] = []
    const broken = { record: () => { throw new CswarmError('EVENT_LOG_CLOSED', 'closed') } }
    const refused = await runGates([fake('lint', pass(), calls), fake('tamper', pass(), calls)], { task: TASK, facts: FACTS, journal: broken, keyPrefix: KEY }).catch((error: unknown) => error)
    expect((refused as CswarmError).code).toBe('EVENT_LOG_CLOSED')
    expect(calls).toEqual(['lint.applies', 'lint.run:T-12:1'])
  })

  it('an async journal is awaited: a rejection stops the pipeline with the journal error unchanged', async () => {
    const calls: string[] = []
    const closed = new CswarmError('EVENT_LOG_CLOSED', 'closed')
    const rejecting = { record: async () => { await Promise.resolve(); throw closed } }
    const refused = await runGates([fake('lint', pass(), calls), fake('tamper', pass(), calls)], { task: TASK, facts: FACTS, journal: rejecting, keyPrefix: KEY }).catch((error: unknown) => error)
    expect(refused).toBe(closed)
    expect(calls).toEqual(['lint.applies', 'lint.run:T-12:1'])
  })

  it('each attempt keys its events by attempt number', async () => {
    const first = journal()
    const second = journal()
    await runGates([fake('lint', pass(), [])], { task: TASK, facts: FACTS, journal: first, keyPrefix: 'task:T-12:attempt:1' })
    await runGates([fake('lint', pass(), [])], { task: TASK, facts: FACTS, journal: second, keyPrefix: 'task:T-12:attempt:2' })
    expect([first.events[0]?.key, second.events[0]?.key]).toEqual(['task:T-12:attempt:1:gate:lint', 'task:T-12:attempt:2:gate:lint'])
  })
})
