// v0.2 E10.2 (#25) · the gate interface (design §3.8). A gate is one mechanical check of a worker's
// result: `applies(task, facts)` says whether it runs for this task, `run(ctx)` returns Pass, Fail or
// Waive. Every gate has the same return shape, so the pipeline (./pipeline.ts) can run them in order,
// record each result as an event and hand the retry ladder one bounded failure digest.
//
// A Fail carries its failure class (shared/errors.ts). When a gate names only a code, the class comes
// from the one class table, so a tamper code is INVARIANT wherever it is raised.

import { classOfCode, ERROR_CLASSES } from '../../shared/errors'
import type { ErrorClass } from '../../shared/errors'
import { truncateDeterministic } from '../circuit-breaker'

/** The least a task must carry for the pipeline: its id names it in events. */
export type GateTask = { task_id: string }

export type Pass = { outcome: 'pass' }
export type Fail = {
  outcome: 'fail'
  class: ErrorClass
  /** The failure code (A-Z, digits, _), listed in shared/errors.ts. */
  code: string
  /** What failed, for the retry ladder. Bounded by the pipeline (GATE_DIGEST_MAX_BYTES). */
  digest: string
  /** Files the failure points at (repo-relative). */
  files: readonly string[]
}
export type Waive = { outcome: 'waive'; reason: string }
export type GateResult = Pass | Fail | Waive

export type GateContext<T extends GateTask = GateTask, F = unknown> = {
  readonly task: T
  readonly facts: F
}

export type Gate<T extends GateTask = GateTask, F = unknown> = {
  /** Stable id: lowercase letters, digits and `-`, at most 48 characters. Unique in a pipeline. */
  readonly id: string
  /** Whether the gate runs for this task. A throw here fails the gate; it is never read as "skip". */
  applies(task: T, facts: F): boolean
  run(ctx: GateContext<T, F>): GateResult | Promise<GateResult>
}

export const GATE_ID = /^[a-z][a-z0-9-]{0,47}$/
export const FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/

export const pass = (): Pass => ({ outcome: 'pass' })

/** A Fail; `class` defaults to the code's class in shared/errors.ts. */
export function fail(code: string, digest: string, files: readonly string[] = [], klass: ErrorClass = classOfCode(code)): Fail {
  return { outcome: 'fail', class: klass, code, digest, files: [...files] }
}

export const waive = (reason: string): Waive => ({ outcome: 'waive', reason })

/** #26: text on one line (control and bidi characters as spaces), cut to `max` as the engine's stop reasons are. */
export function gateLine(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()
  return truncateDeterministic(flat === '' ? '-' : flat, max)
}

/** Why a value is not a well-formed GateResult, or undefined when it is one. */
export function gateResultProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return `expected a gate result object, got ${value === null ? 'null' : typeof value}`
  const result = value as Record<string, unknown>
  switch (result.outcome) {
    case 'pass':
      return undefined
    case 'waive':
      return typeof result.reason === 'string' && result.reason.trim() !== '' ? undefined : 'a waive needs a non-empty reason'
    case 'fail':
      if (!(ERROR_CLASSES as readonly unknown[]).includes(result.class)) return `fail.class ${JSON.stringify(result.class)} is not an error class`
      if (typeof result.code !== 'string' || !FAILURE_CODE.test(result.code)) return `fail.code ${JSON.stringify(result.code)} is not a failure code`
      if (typeof result.digest !== 'string') return 'fail.digest must be a string'
      if (!Array.isArray(result.files) || !result.files.every(file => typeof file === 'string')) return 'fail.files must be an array of strings'
      return undefined
    default:
      return `unknown outcome ${JSON.stringify(result.outcome)}`
  }
}

// ---------------------------------------------------------------------------------------------
// The failure digest handed to the retry ladder

/** The most UTF-8 bytes a failure digest takes, serialized as JSON. */
export const GATE_DIGEST_MAX_BYTES = 1_000
/** Bytes kept for `detail` before file paths are dropped to make room. */
const DETAIL_RESERVE_BYTES = 400
const ELLIPSIS = '…'

export type GateDigest = {
  gate: string
  class: ErrorClass
  code: string
  /** The failing files that fit, in the gate's order. */
  files: string[]
  /** How many of the gate's files were left out to fit the cap. */
  files_omitted: number
  /** The gate's digest text, cut to fit (ending in `…` when cut). */
  detail: string
}

const encoder = new TextEncoder()
export const utf8Bytes = (text: string): number => encoder.encode(text).length
export const digestBytes = (digest: GateDigest): number => utf8Bytes(JSON.stringify(digest))

/** The longest prefix of `text` (whole code points, `…` appended when cut) that `fits`. */
export function longestFitting(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text
  const points = Array.from(text)
  let lo = 0
  let hi = points.length - 1
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(points.slice(0, mid).join('') + ELLIPSIS)) lo = mid
    else hi = mid - 1
  }
  const cut = points.slice(0, lo).join('') + ELLIPSIS
  return fits(cut) ? cut : ''
}

/**
 * The digest of one Fail, whose JSON is at most GATE_DIGEST_MAX_BYTES. Files are dropped from the
 * end until `detail` has room (up to DETAIL_RESERVE_BYTES), then `detail` takes what is left.
 */
export function failureDigest(gate: string, failure: Fail, maxBytes = GATE_DIGEST_MAX_BYTES): GateDigest {
  const all = [...failure.files]
  const make = (files: string[], detail: string): GateDigest => ({ gate, class: failure.class, code: failure.code, files, files_omitted: all.length - files.length, detail })
  const reserve = Math.min(utf8Bytes(failure.digest), DETAIL_RESERVE_BYTES)
  const files = [...all]
  while (files.length > 0 && digestBytes(make(files, '')) + reserve > maxBytes) files.pop()
  return make(files, longestFitting(failure.digest, detail => digestBytes(make(files, detail)) <= maxBytes))
}
