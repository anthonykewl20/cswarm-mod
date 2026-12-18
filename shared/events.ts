// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
//
// Event schema `cswarm-event/2` (design §3.1): `{ seq, at, run_id, kind, key, data, v: 2 }`.
// - Readers keep unknown fields: a field this version does not know, on the envelope or inside
//   `data`, is kept unchanged, so a Mod/supervisor version skew never drops or bricks an event.
//   A well-formed kind this version does not know is kept too (`known: false`).
// - Writers stamp `v`. Older events are upgraded on read through EVENT_UPGRADES.
// - Every event has a size cap (EVENT_MAX_BYTES of UTF-8 JSON).
// - The v1 run stream (the supervisor's stdout events, `SwarmEvent`) is never fatal to emit:
//   guardSwarmEvent turns an event that fails validation into a minimal valid one (a terminal
//   DONE / BLOCKED / NEEDS_USER keeps its type, so it always reaches the wire).

import type { CswarmEvent, CswarmEventKind } from '../types'
import { ERROR_CLASSES } from './errors'
import { parseNdjsonLine } from './ndjson'
import { SWARM_EVENT_BASE_FIELDS, SWARM_EVENT_SHAPES, SWARM_EVENT_TYPES, validateSwarmEvent } from './schemas'
import { thrownText } from './safe-json'
import { isStatus, isTerminal } from './status'
import type { SwarmEvent, SwarmEventType, ValidationResult } from './schemas'

export type { CswarmEvent, CswarmEventKind } from '../types'

export const EVENT_SCHEMA = 'cswarm-event/2'
export const EVENT_VERSION = 2
/** The most UTF-8 bytes one serialized event may take: the Mod's NDJSON line limit. */
export const EVENT_MAX_BYTES = 262_144

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const KIND = /^[A-Z][A-Z0-9_]{1,63}$/
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const KEY = /^\S{1,256}$/
const FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/
/** A gate result's outcomes (supervisor/gates/gate.ts GateResult). */
const GATE_OUTCOMES = ['pass', 'fail', 'waive'] as const
const ENVELOPE_FIELDS = ['seq', 'at', 'run_id', 'kind', 'key', 'data', 'v'] as const

type Errors = string[]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIME.test(value) && Number.isFinite(Date.parse(value))
}

function checkText(value: unknown, path: string, errors: Errors, required: boolean, max = 2_000): void {
  if (value === undefined) {
    if (required) errors.push(`${path}: required field missing`)
    return
  }
  if (typeof value !== 'string' || value.trim() === '') errors.push(`${path}: expected non-empty string, got ${describe(value)}`)
  else if (value.length > max) errors.push(`${path}: ${value.length} chars exceeds the ${max}-char limit`)
}

// ---------------------------------------------------------------------------------------------
// Per-kind schemas

/** One kind's documented schema: what `data` holds. Fields not listed are kept, never refused. */
export type EventKindSchema = {
  doc: string
  /** `data` fields the kind requires. */
  required: readonly string[]
  /** `data` fields the kind knows but does not require. */
  optional: readonly string[]
  /** Checks the known fields of `data`; pushes `<path>: <reason>` errors. */
  check: (data: Record<string, unknown>, event: Record<string, unknown>, errors: Errors) => void
}

/** Stands in for the v1 mission_id while the six run-stream kinds' fields are checked. */
const MISSION_PLACEHOLDER = 'run'

/** Re-roots a run-stream error at the v2 field it came from: `at` stays, the rest is in `data`. */
function dataPath(error: string): string {
  if (/^\$\.(at|type)\b/.test(error)) return error
  return error.replace(/^\$/, '$.data')
}

/** A v1 run-stream type carried in `data`: the fields of SwarmEvent minus type / at / mission_id. */
function runStreamKind(type: SwarmEventType, doc: string): EventKindSchema {
  const [required, optional] = SWARM_EVENT_SHAPES[type]
  return {
    doc: `${doc} Fields as the v1 run-stream event (shared/schemas.ts SwarmEvent); run_id is any run id (a v1 event's mission id when upgraded without one).`,
    required,
    optional,
    check: (data, event, errors) => {
      // run_id is checked by the envelope (RUN_ID); a real run id is not a mission slug, so the
      // v1 validator gets a placeholder slug and only judges the kind's own fields.
      const checked = validateSwarmEvent({ ...data, type, at: event.at, mission_id: MISSION_PLACEHOLDER }, { tolerant: true })
      if (!checked.ok) errors.push(...checked.errors.map(dataPath))
    },
  }
}

function activityKind(doc: string, extra: readonly string[], optional: readonly string[], check: EventKindSchema['check'] = () => undefined): EventKindSchema {
  return {
    doc,
    required: ['activity', ...extra],
    optional,
    check: (data, event, errors) => {
      checkText(data.activity, '$.data.activity', errors, true, 200)
      check(data, event, errors)
    },
  }
}

/** Every kind this version knows, each with its documented `data` schema. */
export const EVENT_KINDS: Readonly<Record<CswarmEventKind, EventKindSchema>> = {
  PROGRESS: runStreamKind('PROGRESS', 'A wave or task moved: `wave_number`, a one-line `message`, optionally the task record or the approved plan.'),
  WAVE_ROLLOVER: runStreamKind('WAVE_ROLLOVER', 'A fresh orchestrator took over: `from_wave` -> `to_wave` of `total_waves`.'),
  AGENT_USAGE: runStreamKind('AGENT_USAGE', "One agent run's token usage and context gauge."),
  BLOCKED: runStreamKind('BLOCKED', 'Terminal: the run stopped; `reason`, optionally its failure `code` and the board status.'),
  NEEDS_USER: runStreamKind('NEEDS_USER', 'Terminal: the run waits on the person; `question`.'),
  DONE: runStreamKind('DONE', 'Terminal: the run finished; `staging_branch`, `commits`, `summary`, outcomes proven of total.'),
  ACTIVITY_INTENT: activityKind('Written before a side effect: `activity` names it (the event `key` is its idempotency key); optional `attempt` >= 1.', [], ['attempt'], (data, _event, errors) => {
    if (data.attempt !== undefined && !(typeof data.attempt === 'number' && Number.isSafeInteger(data.attempt) && data.attempt >= 1)) {
      errors.push(`$.data.attempt: expected integer >= 1, got ${JSON.stringify(data.attempt) ?? describe(data.attempt)}`)
    }
  }),
  ACTIVITY_DONE: activityKind('Written after a side effect succeeded under the same `key`: `activity`, optional `result` (any JSON) replayed instead of re-running it.', [], ['result']),
  ACTIVITY_FAILED: activityKind(
    'A side effect failed: `activity`, its error `class` (shared/errors.ts), its failure `code` and a `message`; optional `cause_class`, the class of the failures it stands for (e.g. the planning attempts behind PLAN_NEEDS_USER).',
    ['class', 'code', 'message'],
    ['cause_class'],
    (data, _event, errors) => {
      if (data.class === undefined) errors.push('$.data.class: required field missing')
      else if (!(ERROR_CLASSES as readonly unknown[]).includes(data.class)) errors.push(`$.data.class: expected one of ${ERROR_CLASSES.join(' | ')}, got ${JSON.stringify(data.class) ?? describe(data.class)}`)
      if (data.cause_class !== undefined && !(ERROR_CLASSES as readonly unknown[]).includes(data.cause_class)) errors.push(`$.data.cause_class: expected one of ${ERROR_CLASSES.join(' | ')}, got ${JSON.stringify(data.cause_class) ?? describe(data.cause_class)}`)
      if (data.code === undefined) errors.push('$.data.code: required field missing')
      else if (typeof data.code !== 'string' || !FAILURE_CODE.test(data.code)) errors.push(`$.data.code: expected a failure code (A-Z, digits, _), got ${JSON.stringify(data.code) ?? describe(data.code)}`)
      checkText(data.message, '$.data.message', errors, true)
    },
  ),
  PAUSED_UNTIL: {
    doc: 'A usage window paused admission: `until` (ISO-8601) when work resumes, and the `reason`; `probe_ms` when no reset time was known and `until` is a probe.',
    required: ['until', 'reason'],
    optional: ['probe_ms'],
    check: (data, _event, errors) => {
      if (data.until === undefined) errors.push('$.data.until: required field missing')
      else if (!isIsoTime(data.until)) errors.push(`$.data.until: expected ISO-8601 timestamp, got ${JSON.stringify(data.until) ?? describe(data.until)}`)
      checkText(data.reason, '$.data.reason', errors, true)
      if (data.probe_ms !== undefined && !(typeof data.probe_ms === 'number' && Number.isSafeInteger(data.probe_ms) && data.probe_ms >= 1)) {
        errors.push(`$.data.probe_ms: expected integer >= 1, got ${JSON.stringify(data.probe_ms) ?? describe(data.probe_ms)}`)
      }
    },
  },
  GATE_RESULT: {
    doc: 'One gate result of a task attempt (supervisor/gates/pipeline.ts): the `gate` id, `task_id`, its 0-based `position` in the pipeline and its `outcome` (pass | fail | waive); a fail carries its bounded `failure` digest (class, code, files, detail), a waive its `reason`.',
    required: ['gate', 'task_id', 'position', 'outcome'],
    optional: ['failure', 'reason'],
    check: (data, _event, errors) => {
      checkText(data.gate, '$.data.gate', errors, true, 48)
      checkText(data.task_id, '$.data.task_id', errors, true, 200)
      if (data.position === undefined) errors.push('$.data.position: required field missing')
      else if (!(typeof data.position === 'number' && Number.isSafeInteger(data.position) && data.position >= 0)) errors.push(`$.data.position: expected integer >= 0, got ${JSON.stringify(data.position) ?? describe(data.position)}`)
      if (data.outcome === undefined) errors.push('$.data.outcome: required field missing')
      else if (!(GATE_OUTCOMES as readonly unknown[]).includes(data.outcome)) errors.push(`$.data.outcome: expected one of ${GATE_OUTCOMES.join(' | ')}, got ${JSON.stringify(data.outcome) ?? describe(data.outcome)}`)
      if (data.outcome === 'fail' || data.failure !== undefined) {
        const failure = data.failure
        if (failure === undefined) errors.push('$.data.failure: required field missing')
        else if (!isRecord(failure)) errors.push(`$.data.failure: expected object, got ${describe(failure)}`)
        else {
          if (!(ERROR_CLASSES as readonly unknown[]).includes(failure.class)) errors.push(`$.data.failure.class: expected one of ${ERROR_CLASSES.join(' | ')}, got ${JSON.stringify(failure.class) ?? describe(failure.class)}`)
          if (!(typeof failure.code === 'string' && FAILURE_CODE.test(failure.code))) errors.push(`$.data.failure.code: expected a failure code (A-Z, digits, _), got ${JSON.stringify(failure.code) ?? describe(failure.code)}`)
          if (failure.files !== undefined && !(Array.isArray(failure.files) && failure.files.every(file => typeof file === 'string'))) errors.push(`$.data.failure.files: expected an array of strings, got ${describe(failure.files)}`)
        }
      }
      checkText(data.reason, '$.data.reason', errors, data.outcome === 'waive')
    },
  },
  DECISION: {
    doc: 'A recorded decision: `topic` it settles, the `choice` made, optional `by` (who made it).',
    required: ['topic', 'choice'],
    optional: ['by'],
    check: (data, _event, errors) => {
      checkText(data.topic, '$.data.topic', errors, true)
      checkText(data.choice, '$.data.choice', errors, true)
      checkText(data.by, '$.data.by', errors, false, 200)
    },
  },
}

export function isKnownEventKind(kind: string): kind is CswarmEventKind {
  return Object.prototype.hasOwnProperty.call(EVENT_KINDS, kind)
}

// ---------------------------------------------------------------------------------------------
// Upgrades

export type UpgradeContext = {
  /**
   * The record's position in its log. Required to upgrade a v1 event, which carries no `seq`:
   * its `seq` and idempotency key are derived from where the line sits in the log.
   */
  seq?: number
  /** The supervisor run that wrote a v1 event, when the reader knows it; else its mission id stands in. */
  runId?: string
}

type Upgrade = (event: Record<string, unknown>, context: UpgradeContext) => { ok: true; event: Record<string, unknown> } | { ok: false; errors: string[] }

/**
 * v1 -> v2: a v1 run-stream event `{ type, at, mission_id, ...fields }` becomes
 * `{ seq, at, run_id, kind: type, key: '<mission_id>:<type>:<seq>', data: fields, v: 2 }`.
 * The key is unique only per log position, so the read is refused without `context.seq`.
 * `run_id` is `context.runId` when given; v1 events name only their mission, so the mission id
 * stands in for the run otherwise.
 */
function upgradeV1(event: Record<string, unknown>, context: UpgradeContext): ReturnType<Upgrade> {
  const seq = context.seq
  if (seq === undefined || !Number.isSafeInteger(seq) || seq < 0) {
    return { ok: false, errors: ['$.seq: a v1 event carries no seq; pass its log position as context.seq to upgrade it'] }
  }
  const { type, at, mission_id, v: _v, ...data } = event
  const runId = context.runId ?? mission_id
  return { ok: true, event: { seq, at, run_id: runId, kind: type, key: `${String(mission_id)}:${String(type)}:${seq}`, data, v: 2 } }
}

/** `EVENT_UPGRADES[n]` turns a version-n event into a version-(n+1) event. */
export const EVENT_UPGRADES: Readonly<Record<number, Upgrade>> = {
  1: upgradeV1,
}

/** An event with no `v` is a v1 run-stream event. */
function versionOf(event: Record<string, unknown>): unknown {
  return event.v === undefined ? 1 : event.v
}

// ---------------------------------------------------------------------------------------------
// Reader

export type EventRead =
  | {
      ok: true
      event: CswarmEvent
      /** False for a kind (or a newer version) this reader has no schema for: kept as read. */
      known: boolean
      /** The version the record was written at, when it was upgraded on read. */
      upgradedFrom?: number
    }
  | { ok: false; errors: string[] }

function checkEnvelope(event: Record<string, unknown>, errors: Errors): void {
  for (const field of ENVELOPE_FIELDS) if (event[field] === undefined) errors.push(`$.${field}: required field missing`)
  if (event.seq !== undefined && !(typeof event.seq === 'number' && Number.isSafeInteger(event.seq) && event.seq >= 0)) {
    errors.push(`$.seq: expected integer >= 0, got ${JSON.stringify(event.seq) ?? describe(event.seq)}`)
  }
  if (event.at !== undefined && !isIsoTime(event.at)) errors.push(`$.at: expected ISO-8601 timestamp, got ${JSON.stringify(event.at) ?? describe(event.at)}`)
  if (event.run_id !== undefined && !(typeof event.run_id === 'string' && RUN_ID.test(event.run_id))) {
    errors.push(`$.run_id: ${JSON.stringify(event.run_id) ?? describe(event.run_id)} is not a valid run id`)
  }
  if (event.kind !== undefined && !(typeof event.kind === 'string' && KIND.test(event.kind))) {
    errors.push(`$.kind: ${JSON.stringify(event.kind) ?? describe(event.kind)} is not a valid kind (A-Z, digits, _)`)
  }
  if (event.key !== undefined && !(typeof event.key === 'string' && KEY.test(event.key))) {
    errors.push(`$.key: expected 1-256 non-space characters, got ${JSON.stringify(event.key) ?? describe(event.key)}`)
  }
  if (event.data !== undefined && !isRecord(event.data)) errors.push(`$.data: expected object, got ${describe(event.data)}`)
}

/**
 * Reads one event of any version: upgrades it to v2, checks the envelope and, for a known kind,
 * the known fields of `data`. Unknown fields are kept unchanged on the returned event.
 */
export function readEvent(value: unknown, context: UpgradeContext = {}): EventRead {
  if (!isRecord(value)) return { ok: false, errors: [`$: expected object, got ${describe(value)}`] }
  const written = versionOf(value)
  if (typeof written !== 'number' || !Number.isSafeInteger(written) || written < 1) {
    return { ok: false, errors: [`$.v: expected integer >= 1, got ${JSON.stringify(written) ?? describe(written)}`] }
  }
  let event: Record<string, unknown> = value
  for (let version = written; version < EVENT_VERSION; version += 1) {
    const upgrade = EVENT_UPGRADES[version]
    if (upgrade === undefined) return { ok: false, errors: [`$.v: no upgrade from version ${version}`] }
    const upgraded = upgrade(event, context)
    if (!upgraded.ok) return upgraded
    event = upgraded.event
  }
  const errors: Errors = []
  checkEnvelope(event, errors)
  if (errors.length > 0) return { ok: false, errors }
  const kind = event.kind as string
  // A newer writer's event: the envelope is readable, its data is kept as written.
  const known = written <= EVENT_VERSION && isKnownEventKind(kind)
  if (known) EVENT_KINDS[kind as CswarmEventKind].check(event.data as Record<string, unknown>, event, errors)
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)] }
  return { ok: true, event: event as CswarmEvent, known, ...(written < EVENT_VERSION ? { upgradedFrom: written } : {}) }
}

/** Reads one serialized event (one NDJSON line); a line over EVENT_MAX_BYTES is refused unread. */
export function parseEventLine(line: string, context: UpgradeContext = {}): EventRead {
  const bytes = utf8Bytes(line)
  if (bytes > EVENT_MAX_BYTES) return { ok: false, errors: [`$: ${bytes} bytes exceeds the ${EVENT_MAX_BYTES}-byte event limit`] }
  const parsed = parseNdjsonLine(line)
  if (!parsed.ok) return { ok: false, errors: [`$: not JSON: ${parsed.error}`] }
  return readEvent(parsed.value, context)
}

// ---------------------------------------------------------------------------------------------
// Writer

/** Stamps `v` on an event and checks it as a reader would. */
export function stampEvent(fields: Omit<CswarmEvent, 'v'>): ValidationResult<CswarmEvent> {
  const read = readEvent({ ...fields, v: EVENT_VERSION })
  if (!read.ok) return read
  const size = serializeEvent(read.event)
  return size.ok ? { ok: true, value: read.event } : size
}

/** One event as an NDJSON line (no newline), refused when it exceeds EVENT_MAX_BYTES. */
export function serializeEvent(event: CswarmEvent | SwarmEvent | Record<string, unknown>): { ok: true; line: string } | { ok: false; errors: string[] } {
  let line: string
  try {
    line = JSON.stringify(event)
  } catch (error) {
    return { ok: false, errors: [`$: not serializable: ${thrownText(error)}`] }
  }
  const bytes = utf8Bytes(line)
  if (bytes > EVENT_MAX_BYTES) return { ok: false, errors: [`$: ${bytes} bytes exceeds the ${EVENT_MAX_BYTES}-byte event limit`] }
  return { ok: true, line }
}

// ---------------------------------------------------------------------------------------------
// Emit guard for the v1 run stream

export type GuardedSwarmEvent = {
  /** The event to put on the wire; null only when even a minimal event cannot be built (bad `at` or `mission_id`). */
  event: SwarmEvent | null
  /** True when `event` is not the candidate as given. */
  degraded: boolean
  /** Why the candidate was refused; empty when it was emitted as given. */
  errors: string[]
}

/** DONE / BLOCKED / NEEDS_USER: the run-stream types that are also terminal board statuses. */
function isTerminalEventType(type: unknown): type is SwarmEventType {
  return (SWARM_EVENT_TYPES as readonly unknown[]).includes(type) && isStatus('board', type) && isTerminal('board', type)
}
const MESSAGE_MAX = 200
const TEXT_MAX = 2_000

function checkCandidate(candidate: Record<string, unknown>): string[] {
  const checked = validateSwarmEvent(candidate)
  if (!checked.ok) return checked.errors
  const size = serializeEvent(candidate)
  return size.ok ? [] : size.errors
}

function textOr(value: unknown, fallback: string, max: number): string {
  if (typeof value !== 'string') return fallback
  const text = value.replace(/\s+/g, ' ').trim()
  if (text === '') return fallback
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

/** The least event of a type that still validates, built from the candidate's own text where it can be. */
function minimalSwarmEvent(type: SwarmEventType, candidate: Record<string, unknown>, firstError: string): Record<string, unknown> {
  const base = { type, at: candidate.at, mission_id: candidate.mission_id }
  switch (type) {
    case 'DONE':
      return {
        ...base,
        staging_branch: `swarm/${String(candidate.mission_id)}`,
        commits: [],
        summary: textOr(candidate.summary, 'the run finished; its DONE event failed validation', TEXT_MAX),
        outcomes_proven: 0,
        outcomes_total: 1,
      }
    case 'BLOCKED':
      return { ...base, reason: textOr(candidate.reason, 'the run stopped; its BLOCKED event failed validation', TEXT_MAX) }
    case 'NEEDS_USER':
      return { ...base, question: textOr(candidate.question, 'the run needs you; its NEEDS_USER event failed validation', TEXT_MAX) }
    default:
      return { ...base, wave_number: 0, message: textOr(`${String(candidate.type)} event failed validation: ${firstError}`, 'an event failed validation', MESSAGE_MAX) }
  }
}

/**
 * Checks a v1 run-stream event before it is emitted. A valid one passes unchanged. An invalid or
 * oversized one is replaced by a minimal valid event: a terminal type (DONE / BLOCKED / NEEDS_USER)
 * keeps its type, any other becomes a PROGRESS note. Every field of the candidate that still
 * validates is then put back, so only the offending fields are lost. Never throws.
 */
export function guardSwarmEvent(candidate: Record<string, unknown>): GuardedSwarmEvent {
  const errors = checkCandidate(candidate)
  if (errors.length === 0) return { event: candidate as SwarmEvent, degraded: false, errors }
  const type = candidate.type
  const kept: SwarmEventType = isTerminalEventType(type) ? type : 'PROGRESS'
  let event = minimalSwarmEvent(kept, candidate, errors[0] as string)
  if (checkCandidate(event).length > 0) return { event: null, degraded: true, errors }
  if (kept === type) {
    // Put back every field that still validates; repeat, since one field can unlock another (outcomes_total before outcomes_proven).
    const fields = Object.keys(candidate).filter(field => !SWARM_EVENT_BASE_FIELDS.includes(field))
    for (let changed = true; changed; ) {
      changed = false
      for (const field of fields) {
        if (event[field] === candidate[field]) continue
        const next = { ...event, [field]: candidate[field] }
        if (checkCandidate(next).length === 0) {
          event = next
          changed = true
        }
      }
    }
  }
  return { event: event as SwarmEvent, degraded: true, errors }
}
