// #6 [E1.3] Event schema v2: versioned, tolerant reader, emit never fatal.
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EVENT_KINDS, EVENT_MAX_BYTES, EVENT_VERSION, guardSwarmEvent, parseEventLine, readEvent, serializeEvent, stampEvent } from '../shared/events'
import type { CswarmEventKind } from '../shared/events'
import { validateSwarmEvent } from '../shared/schemas'
import type { SwarmEvent } from '../shared/schemas'
import { MISSION_ID, ScriptedTransport, engineFor, repoWith } from './engine-fixtures'

const AT = '2026-12-16T10:00:00.000Z'
const STAGING = {
  branch: `swarm/${MISSION_ID}`,
  base_branch: 'main',
  base_commit: 'a'.repeat(40),
  head_commit: 'b'.repeat(40),
  commits_ahead: 1,
  staged: ['T1'],
  base_untouched: true,
}

/** A valid `data` for every kind this version knows. */
const SAMPLES: Record<CswarmEventKind, Record<string, unknown>> = {
  PROGRESS: { wave_number: 1, message: 'wave 1 coding', wave_phase: 'CODING' },
  WAVE_ROLLOVER: { from_wave: 1, to_wave: 2, total_waves: 2 },
  AGENT_USAGE: {
    agent_run_id: 'w1-T1',
    role: 'worker',
    tier: 'sonnet',
    primary_model: 'claude-sonnet-5-5',
    wave: 1,
    task_id: 'T1',
    task_title: 'Build the T1 part of CSV export',
    turn: 1,
    max_turns: 4,
    step_context_tokens: 30_000,
    soft_cap: 80_000,
    hard_cap: 95_000,
    accounting_source: 'LIVE_STREAM_ESTIMATE',
    lifecycle_status: 'ACTIVE',
    delta: { fresh_input_tokens: 1_000, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 9_000, output_tokens: 400 },
  },
  BLOCKED: { reason: 'VERIFY_FAILED: T1: npm test exited 1', code: 'VERIFY_FAILED', task_id: 'T1', board_status: 'FAILED' },
  NEEDS_USER: { question: 'Confirm PR-2 manually.' },
  DONE: { staging_branch: `swarm/${MISSION_ID}`, commits: ['d'.repeat(40)], summary: 'All outcomes proven.', outcomes_proven: 1, outcomes_total: 1 },
  ACTIVITY_INTENT: { activity: 'merge', attempt: 2 },
  ACTIVITY_DONE: { activity: 'merge', result: { commit: 'c'.repeat(40) } },
  ACTIVITY_FAILED: { activity: 'merge', class: 'TRANSIENT', code: 'GIT_FAILED', message: 'index.lock exists' },
  PAUSED_UNTIL: { until: '2026-12-16T15:00:00Z', reason: 'usage limit reached' },
  DECISION: { topic: 'failure scope', choice: 'dependency cone only', by: 'user' },
}

function v2(kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { seq: 7, at: AT, run_id: MISSION_ID, kind, key: `task:T1:attempt:1:${kind.toLowerCase()}`, data, v: 2, ...extra }
}

describe('cswarm-event/2 tolerant reader', () => {
  it('round-trips unknown fields unchanged, on the envelope and nested inside a known kind', () => {
    const event = v2(
      'DONE',
      { ...SAMPLES.DONE, staging: { ...STAGING, merge_queue_depth: 3 }, review_digest: { score: 0.9 } },
      { trace_id: 'tr-42', origin: { host: 'ci', pid: 7 } },
    )
    const line = JSON.stringify(event)
    const read = parseEventLine(line)
    expect(read).toMatchObject({ ok: true, known: true })
    if (!read.ok) throw new Error(read.errors.join('; '))
    expect(serializeEvent(read.event)).toEqual({ ok: true, line })
    expect(read.event.trace_id).toBe('tr-42')
    expect((read.event.data.staging as Record<string, unknown>).merge_queue_depth).toBe(3)
  })

  it('tolerant v1 validation keeps a field a newer supervisor added; strict validation still refuses it', () => {
    const event = { type: 'BLOCKED', at: AT, mission_id: MISSION_ID, ...SAMPLES.BLOCKED, staging: { ...STAGING, lane: 'fast' }, retry_after: 30 }
    expect(validateSwarmEvent(event).ok).toBe(false)
    const tolerant = validateSwarmEvent(event, { tolerant: true })
    expect(tolerant).toEqual({ ok: true, value: event })
    // The flag does not leak: the next strict read refuses again.
    expect(validateSwarmEvent(event).ok).toBe(false)
  })

  it('still checks the known fields of a known kind', () => {
    const read = readEvent(v2('DONE', { ...SAMPLES.DONE, outcomes_proven: 3, extra: true }))
    expect(read.ok).toBe(false)
    expect(read.ok ? [] : read.errors).toContain('$.data.outcomes_proven: 3 exceeds outcomes_total 1')
  })

  it('keeps a well-formed kind it does not know, data as written', () => {
    const data = { stack: ['T1', 'T2'], depth: 2 }
    const read = readEvent(v2('MERGEQ_STACK_BUILT', data))
    expect(read).toEqual({ ok: true, known: false, event: v2('MERGEQ_STACK_BUILT', data) })
  })

  it('upgrades a v1 run-stream event to v2 on read', () => {
    const v1 = { type: 'BLOCKED', at: AT, mission_id: MISSION_ID, ...SAMPLES.BLOCKED }
    const read = readEvent(v1, { seq: 12 })
    expect(read).toEqual({
      ok: true,
      known: true,
      upgradedFrom: 1,
      event: { seq: 12, at: AT, run_id: MISSION_ID, kind: 'BLOCKED', key: `${MISSION_ID}:BLOCKED:12`, data: SAMPLES.BLOCKED, v: 2 },
    })
  })

  it('refuses an event over the size cap', () => {
    const huge = v2('NEEDS_USER', { question: 'x'.repeat(EVENT_MAX_BYTES) })
    const line = JSON.stringify(huge)
    const read = parseEventLine(line)
    expect(read.ok ? [] : read.errors).toEqual([`$: ${line.length} bytes exceeds the ${EVENT_MAX_BYTES}-byte event limit`])
    const stamped = stampEvent({ seq: 1, at: AT, run_id: MISSION_ID, kind: 'NEEDS_USER', key: 'q:1', data: { question: 'x'.repeat(EVENT_MAX_BYTES) } })
    expect(stamped.ok).toBe(false)
  })

  it('writers stamp v', () => {
    const stamped = stampEvent({ seq: 1, at: AT, run_id: MISSION_ID, kind: 'DECISION', key: 'decision:D1', data: SAMPLES.DECISION })
    expect(stamped.ok ? stamped.value.v : null).toBe(EVENT_VERSION)
  })
})

describe('every event kind has a documented schema', () => {
  const kinds = Object.keys(EVENT_KINDS) as CswarmEventKind[]

  it.each(kinds)('%s: documented, its sample reads, and each required field is enforced', kind => {
    const schema = EVENT_KINDS[kind]
    expect(schema.doc.length).toBeGreaterThan(20)
    expect(schema.required.length).toBeGreaterThan(0)
    expect(readEvent(v2(kind, SAMPLES[kind]))).toMatchObject({ ok: true, known: true })
    for (const field of schema.required) {
      const { [field]: _dropped, ...rest } = SAMPLES[kind]
      const read = readEvent(v2(kind, rest))
      expect(read.ok ? [] : read.errors).toContain(`$.data.${field}: required field missing`)
    }
  })

  it('ACTIVITY_FAILED takes its class from shared/errors.ts', () => {
    const read = readEvent(v2('ACTIVITY_FAILED', { ...SAMPLES.ACTIVITY_FAILED, class: 'FLAKY' }))
    expect(read.ok ? [] : read.errors.join('\n')).toMatch(/^\$\.data\.class: expected one of TRANSIENT \| USAGE_WINDOW/)
  })
})

describe('emit never fatal (v1 run stream)', () => {
  const base = { at: AT, mission_id: MISSION_ID }

  it('an invalid DONE becomes a minimal valid DONE that keeps every field that still validates', () => {
    const candidate = { ...base, type: 'DONE', staging_branch: `swarm/${MISSION_ID}`, commits: ['not-a-sha'], summary: 'All outcomes proven.', outcomes_proven: 2, outcomes_total: 3, staging: STAGING }
    const guarded = guardSwarmEvent(candidate)
    expect(guarded.degraded).toBe(true)
    expect(guarded.errors.join('\n')).toContain('$.commits[0]')
    expect(guarded.event).toEqual({ ...base, type: 'DONE', staging_branch: `swarm/${MISSION_ID}`, commits: [], summary: 'All outcomes proven.', outcomes_proven: 2, outcomes_total: 3, staging: STAGING })
    expect(validateSwarmEvent(guarded.event).ok).toBe(true)
  })

  it('an oversized BLOCKED keeps its type and a cut reason', () => {
    const guarded = guardSwarmEvent({ ...base, type: 'BLOCKED', reason: `VERIFY_FAILED ${'y'.repeat(EVENT_MAX_BYTES)}`, code: 'VERIFY_FAILED' })
    expect(guarded.event?.type).toBe('BLOCKED')
    const event = guarded.event as Extract<SwarmEvent, { type: 'BLOCKED' }>
    expect(event.code).toBe('VERIFY_FAILED')
    expect(event.reason.length).toBe(2_000)
    expect(event.reason.startsWith('VERIFY_FAILED yyy')).toBe(true)
  })

  it('an invalid non-terminal event becomes a PROGRESS note naming it', () => {
    const guarded = guardSwarmEvent({ ...base, type: 'WAVE_ROLLOVER', from_wave: 1, to_wave: 3, total_waves: 3 })
    expect(guarded.event).toEqual({ ...base, type: 'PROGRESS', wave_number: 0, message: 'WAVE_ROLLOVER event failed validation: $.to_wave: expected 2, got 3' })
  })

  it('an invalid DONE emitted by the engine still puts a terminal DONE on the wire; the run goes on', () => {
    const events: SwarmEvent[] = []
    const engine = engineFor(repoWith(), new ScriptedTransport({}), events) as unknown as {
      missionId: string
      emit(event: Record<string, unknown>): void
      emitTerminalBlocked(fields: Record<string, unknown>): void
    }
    engine.missionId = MISSION_ID
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(() => engine.emit({ type: 'DONE', staging_branch: `swarm/${MISSION_ID}`, commits: ['zz'], summary: 'Merged two tasks.', outcomes_proven: 4, outcomes_total: 2 })).not.toThrow()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'DONE', mission_id: MISSION_ID, commits: [], summary: 'Merged two tasks.', outcomes_proven: 0, outcomes_total: 2 })
    const logged = stderr.mock.calls.map(call => String(call[0])).join('')
    expect(logged).toContain('invalid DONE event')
    expect(logged).toContain('emitted a minimal DONE instead')
    // The terminal event counts: no second terminal event follows.
    engine.emitTerminalBlocked({ reason: 'late failure', code: 'VERIFY_FAILED' })
    expect(events).toHaveLength(1)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})
