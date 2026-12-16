// v0.2 E10.2 (#25) · the gate pipeline (design §3.8). Runs the gates that apply to a task, in the
// order given, and stops at the first Fail. Every gate result (pass, fail, waive) is recorded as a
// `GATE_RESULT` event through an injected journal (the kernel event log implements it), before the
// next gate runs. The result carries one bounded digest (≤ GATE_DIGEST_MAX_BYTES) for the retry ladder.
//
// Zero trust: a gate whose `applies` or `run` throws, or returns a malformed result (`applies` anything
// but a boolean), FAILS: it is never read as a skip or a pass. A thrown failure whose code the class
// table lists keeps its class and code (a held git lock stays TRANSIENT); anything else is GATE_THREW /
// GATE_INVALID_RESULT, a broken gate (SYSTEMIC).

import { classify, classOfCode, CODE_CLASSES } from '../../shared/errors'
import { thrownText } from '../../shared/safe-json'
import { CswarmError } from '../support'
import { failureDigest, GATE_DIGEST_MAX_BYTES, GATE_ID, gateResultProblem, longestFitting, utf8Bytes } from './gate'
import type { Fail, Gate, GateDigest, GateResult, GateTask } from './gate'

export const GATE_RESULT_EVENT = 'GATE_RESULT'

/** One gate result as an event-log append (`kind`, `key`, `data`); the log stamps seq, at and v. */
export type GateEvent = {
  kind: typeof GATE_RESULT_EVENT
  /** `<keyPrefix>:gate:<gate id>`, unique per gate per attempt. */
  key: string
  data: GateEventData
}

export type GateEventData = {
  gate: string
  task_id: string
  /** 0-based position of the gate in the pipeline. */
  position: number
  outcome: GateResult['outcome']
  /** Fail only: the bounded digest (its class, code, files and detail). */
  failure?: GateDigest
  /** Waive only: why the gate waived, cut to GATE_DIGEST_MAX_BYTES. */
  reason?: string
}

/**
 * Where gate results are recorded; an async journal is awaited. A throw or rejection here is not
 * caught: a result that cannot be recorded stops the pipeline with the journal's own error.
 */
export type GateJournal = { record(event: GateEvent): void | Promise<void> }

export type PipelineOptions<T extends GateTask, F> = {
  task: T
  facts: F
  journal: GateJournal
  /** Prefix of every event key: `task:<task_id>:attempt:<n>`, so each attempt's results keep their own keys. */
  keyPrefix: string
}

export type GateRun = { gate: string; outcome: GateResult['outcome'] }

export type PipelineResult =
  | { ok: true; ran: GateRun[]; skipped: string[]; waived: { gate: string; reason: string }[] }
  | {
      ok: false
      ran: GateRun[]
      skipped: string[]
      waived: { gate: string; reason: string }[]
      /** The gate that failed. */
      failed: string
      /** For the retry ladder: its JSON is at most GATE_DIGEST_MAX_BYTES. */
      digest: GateDigest
      /** Gates after the failure that never ran. */
      not_run: string[]
    }

/** Refuses a gate list whose ids are malformed or repeated (each id keys its events). */
export function checkGates(gates: readonly Gate<never, never>[]): void {
  const seen = new Set<string>()
  for (const gate of gates) {
    if (typeof gate.id !== 'string' || !GATE_ID.test(gate.id)) throw new CswarmError('INVALID_GATE_PIPELINE', `gate id ${JSON.stringify(gate.id)} must match ${GATE_ID.source}`)
    if (seen.has(gate.id)) throw new CswarmError('INVALID_GATE_PIPELINE', `gate id ${gate.id} appears twice in the pipeline`)
    seen.add(gate.id)
  }
}

/**
 * A thrown value as a Fail. Its own code and class are kept only when the class table in
 * shared/errors.ts lists that code (a held git lock stays TRANSIENT); anything else is a broken gate.
 */
function thrownFailure(error: unknown, where: string): Fail {
  const known = classify(error)
  const listed = known.code !== undefined && CODE_CLASSES.has(known.code)
  const code = listed ? (known.code as string) : 'GATE_THREW'
  return { outcome: 'fail', class: listed ? known.class : classOfCode(code), code, digest: `${where} threw: ${thrownText(error)}`, files: [] }
}

function invalidResult(where: string, problem: string): Fail {
  return { outcome: 'fail', class: classOfCode('GATE_INVALID_RESULT'), code: 'GATE_INVALID_RESULT', digest: `${where} returned no valid result: ${problem}`, files: [] }
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function') return 'a Promise'
  return typeof value
}

/** Runs the applicable gates in order, records each result, and stops at the first Fail. */
export async function runGates<T extends GateTask, F>(gates: readonly Gate<T, F>[], options: PipelineOptions<T, F>): Promise<PipelineResult> {
  checkGates(gates as readonly Gate<never, never>[])
  const { task, facts, journal, keyPrefix } = options
  const ran: GateRun[] = []
  const skipped: string[] = []
  const waived: { gate: string; reason: string }[] = []

  for (const [position, gate] of gates.entries()) {
    let result: GateResult | undefined
    let applies: boolean
    try {
      const answer: unknown = gate.applies(task, facts)
      // Only a real `false` skips a gate; undefined, a Promise or anything else fails it.
      if (typeof answer === 'boolean') applies = answer
      else {
        applies = true
        result = invalidResult(`${gate.id}.applies()`, `expected a boolean, got ${describe(answer)}`)
      }
    } catch (error) {
      applies = true
      result = thrownFailure(error, `${gate.id}.applies()`)
    }
    if (!applies) {
      skipped.push(gate.id)
      continue
    }
    result ??= await runOne(gate, task, facts)

    const data: GateEventData = { gate: gate.id, task_id: task.task_id, position, outcome: result.outcome }
    let digest: GateDigest | undefined
    if (result.outcome === 'fail') {
      digest = failureDigest(gate.id, result)
      data.failure = digest
    } else if (result.outcome === 'waive') {
      const reason = longestFitting(result.reason, text => utf8Bytes(text) <= GATE_DIGEST_MAX_BYTES)
      data.reason = reason
      waived.push({ gate: gate.id, reason })
    }
    await journal.record({ kind: GATE_RESULT_EVENT, key: `${keyPrefix}:gate:${gate.id}`, data })
    ran.push({ gate: gate.id, outcome: result.outcome })

    if (digest !== undefined) {
      return { ok: false, ran, skipped, waived, failed: gate.id, digest, not_run: gates.slice(position + 1).map(next => next.id) }
    }
  }
  return { ok: true, ran, skipped, waived }
}

async function runOne<T extends GateTask, F>(gate: Gate<T, F>, task: T, facts: F): Promise<GateResult> {
  let value: unknown
  try {
    value = await gate.run({ task, facts })
  } catch (error) {
    return thrownFailure(error, `${gate.id}.run()`)
  }
  const problem = gateResultProblem(value)
  return problem === undefined ? (value as GateResult) : invalidResult(`${gate.id}.run()`, problem)
}
