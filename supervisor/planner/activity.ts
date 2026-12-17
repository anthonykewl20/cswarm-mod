// v0.2 E7.4 (#64) · batch planning as a checkpointed activity (design §3.6, audit F21).
//
// Planning used to be one bounded session: running out of turns ended the run PLAN_NOT_WRITTEN with
// no checkpoint. Here each planning attempt is one runActivity attempt set (a TRANSIENT throw is
// retried by the runtime, #19), and the attempt's own end decides what comes next:
//   - PLANNED: done;
//   - REFUSED: the plan was refused; the next attempt is told the reasons;
//   - EXHAUSTED: turns or tokens ran out; the next attempt resumes from the PLAN_RECEIPT checkpoint;
//   - STOPPED: something that is not a planning failure (an abort, a hard cap, a plan blocker, an
//     outage) ends the activity as the caller's own stop.
// A thrown failure is routed by its class (design §3.3, as the reconciler routes a task's): TASK_FAULT
// and TRANSIENT (runActivity's retries spent) count as an attempt that did not plan (a turn or token
// budget code as EXHAUSTED); PREREQUISITE and SYSTEMIC park the batch NEEDS_USER at once, since only
// the user can clear them; USAGE_WINDOW pauses planning until the window resets; only INVARIANT and
// the caller's own cancel end the activity FAILED.
// Every attempt's checkpoint is rebuilt from the receipt log (`checkpoint()`), never carried in
// memory, so a fresh process resumes where the last one stopped. After `maxAttempts` attempts that
// did not plan, the batch is NEEDS_USER with every attempt's reasons; `planBatches` then goes on
// with the other batches: a planning failure is never fatal to the milestone.

import { existsSync } from 'node:fs'

import type { CswarmEvent } from '../../shared/events'
import { ErrorClass } from '../../shared/errors'
import { isSafeTaskId } from '../../shared/schemas'
import { transition } from '../../shared/status'
import type { BatchStatus } from '../../shared/status'
import { openEventLog, readEventLog } from '../kernel/log'
import { PLAN_RECEIPT_KIND, planReceiptLogDir } from '../plan-waves'
import type { PlanReceiptRecord } from '../plan-waves'
import { DEFAULT_NON_RETRYABLE, runActivity } from '../runtime/activity'
import type { ActivityResult, RetryPolicy, RunOptions } from '../runtime/activity'
import { CswarmError } from '../support'

/** K: planning attempts one batch gets before it becomes NEEDS_USER. */
export const PLANNER_MAX_ATTEMPTS = 3
/** Reasons a NEEDS_USER batch keeps (the latest), and the characters of each. */
export const PLANNER_REASONS_MAX = 12
export const PLANNER_REASON_MAX_CHARS = 400
/** The wall-clock deadline of one planning attempt; the agent's own caps end it sooner. */
export const PLANNER_ATTEMPT_TIMEOUT_MS = 60 * 60 * 1000
/** Thrown codes that mean an attempt ran out of turns or tokens: the next attempt resumes as EXHAUSTED. */
export const PLANNER_EXHAUSTION_CODES: ReadonlyMap<string, 'TURNS' | 'TOKENS'> = new Map([
  ['WORKER_TURN_LIMIT', 'TURNS'],
  ['WORKER_REPORTED_SOFT_CAPPED', 'TURNS'],
  ['SOFT_CAP_LOCKOUT', 'TURNS'],
  ['ORCHESTRATOR_ROLLOVER_LIMIT', 'TURNS'],
  ['ACTIVITY_TOKEN_BUDGET', 'TOKENS'],
  ['HARD_CAP_BREACH', 'TOKENS'],
  ['WORKER_REPORTED_HARD_CAPPED', 'TOKENS'],
])
/** TRANSIENT throws inside one planning attempt: retried by runActivity with backoff. */
export const PLANNER_TRANSIENT_RETRY: RetryPolicy = { initialMs: 2_000, factor: 2, maxMs: 30_000, maxAttempts: 3, nonRetryable: DEFAULT_NON_RETRYABLE }

// ---------------------------------------------------------------------------------------------
// Checkpoint: the receipt log, folded

/** The event kind that withdraws a task's earlier PLAN_RECEIPTs (#63 note: a later MUST_SPLIT revokes them). */
export const PLAN_RECEIPT_REVOKED_KIND = 'PLAN_RECEIPT_REVOKED'

export type PlanReceiptRevocation = { task_id: string; agent_run_id: string; reason: string }

/**
 * Appends one PLAN_RECEIPT_REVOKED event: `task_id` was measured MUST_SPLIT after an ADMIT, so a
 * resumed attempt must not be told its earlier receipt still holds. Throws INVALID_TASK_ID for an unsafe id.
 */
export function revokePlanReceipts(repoRoot: string, missionId: string, runId: string, revocation: PlanReceiptRevocation): CswarmEvent {
  if (!isSafeTaskId(revocation.task_id)) throw new CswarmError('INVALID_TASK_ID', `${PLAN_RECEIPT_REVOKED_KIND} needs a safe task_id, got ${JSON.stringify(revocation.task_id)}`)
  const log = openEventLog(planReceiptLogDir(repoRoot, missionId), { runId })
  try {
    const data = { ...revocation, reason: revocation.reason.slice(0, PLANNER_REASON_MAX_CHARS) }
    return log.append({ kind: PLAN_RECEIPT_REVOKED_KIND, key: `revoke:${revocation.task_id}:${revocation.agent_run_id}`, data })
  } finally {
    log.close()
  }
}

/**
 * The receipts still standing, in log order: a task's latest PLAN_RECEIPT wins, and a later
 * PLAN_RECEIPT_REVOKED withdraws it (until it is admitted again). `owns` keeps only the receipts
 * of one planning activity (by the agent run that wrote them); omitted, every receipt counts.
 */
export function foldPlanReceipts(events: Iterable<CswarmEvent>, owns: (agentRunId: string) => boolean = () => true): PlanReceiptRecord[] {
  const standing = new Map<string, PlanReceiptRecord>()
  for (const event of events) {
    const data = event.data as Partial<PlanReceiptRecord>
    if (typeof data.task_id !== 'string' || typeof data.agent_run_id !== 'string' || !owns(data.agent_run_id)) continue
    if (event.kind === PLAN_RECEIPT_KIND) {
      standing.delete(data.task_id)
      standing.set(data.task_id, data as PlanReceiptRecord)
    } else if (event.kind === PLAN_RECEIPT_REVOKED_KIND) {
      standing.delete(data.task_id)
    }
  }
  return [...standing.values()]
}

/** The mission's standing receipts, rebuilt from its receipt log alone (an absent log is none). */
export function readPlanCheckpoint(repoRoot: string, missionId: string, owns?: (agentRunId: string) => boolean): PlanReceiptRecord[] {
  const dir = planReceiptLogDir(repoRoot, missionId)
  return existsSync(dir) ? foldPlanReceipts(readEventLog(dir), owns) : []
}

// ---------------------------------------------------------------------------------------------
// The activity

/** What one planning attempt is given. */
export type PlannerAttemptContext = {
  readonly key: string
  /** 1-based. */
  readonly attempt: number
  readonly maxAttempts: number
  /** The checkpoint: every receipt standing when this attempt started, rebuilt from the log. */
  readonly admitted: readonly PlanReceiptRecord[]
  /** Why the earlier attempts did not plan, oldest first (empty on attempt 1). */
  readonly reasons: readonly string[]
  /** The previous attempt's end, or undefined on attempt 1: a continuation knows it resumes. */
  readonly resumes?: 'REFUSED' | 'EXHAUSTED'
  readonly signal: AbortSignal
}

/** How one planning attempt ended. `S` is the caller's own stop (the engine's Stop). */
export type PlannerAttemptEnd<S> =
  | { kind: 'PLANNED' }
  | { kind: 'REFUSED'; reasons: readonly string[] }
  | { kind: 'EXHAUSTED'; limit: 'TURNS' | 'TOKENS'; reasons: readonly string[] }
  | { kind: 'STOPPED'; stop: S }

export type PlannerResult<S> =
  | { status: 'PLANNED'; attempts: number }
  /** `maxAttempts` attempts did not plan: the batch waits on the user, with why. */
  /** Also a PREREQUISITE or SYSTEMIC throw, at once: only the user can clear it. */
  | { status: 'NEEDS_USER'; attempts: number; code: 'PLAN_NEEDS_USER'; reasons: string[] }
  | { status: 'STOPPED'; attempts: number; stop: S }
  /** A usage window with no admission gate to wait it out: planning resumes once it resets (`reset_at`, when known). */
  | { status: 'PAUSED'; attempts: number; code: string; reset_at?: string; message: string }
  /** An INVARIANT throw or the caller's own cancel: the runtime's classification. */
  | { status: 'FAILED'; attempts: number; failure: Extract<ActivityResult<unknown>, { ok: false }> }

export type PlannerActivityInput<S> = {
  /** The batch's planning key (the activity journal's key prefix). */
  key: string
  attempt: (ctx: PlannerAttemptContext) => Promise<PlannerAttemptEnd<S>>
  /** Rebuilds the checkpoint from the receipt log, called once before each attempt. */
  checkpoint: () => readonly PlanReceiptRecord[]
  maxAttempts?: number
  timeoutMs?: number
  retry?: RetryPolicy
  /** runActivity's options (clock, journal, signal, admission). */
  run?: RunOptions
}

function clip(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= PLANNER_REASON_MAX_CHARS ? line : `${line.slice(0, PLANNER_REASON_MAX_CHARS - 1)}…`
}

/**
 * Plans one batch: attempts until one plans, stops, or `maxAttempts` attempts did not plan
 * (NEEDS_USER with their reasons). A throw is routed by class (see the file header): only INVARIANT
 * or the caller's cancel ends it FAILED. Never throws for a planning failure.
 */
export async function runPlannerActivity<S>(input: PlannerActivityInput<S>): Promise<PlannerResult<S>> {
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? PLANNER_MAX_ATTEMPTS))
  const reasons: string[] = []
  let resumes: PlannerAttemptContext['resumes']
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const admitted = input.checkpoint()
    const seen = [...reasons]
    const prior = resumes
    const result = await runActivity<PlannerAttemptEnd<S>>(
      {
        key: `${input.key}:attempt:${attempt}`,
        timeoutMs: input.timeoutMs ?? PLANNER_ATTEMPT_TIMEOUT_MS,
        retry: input.retry ?? PLANNER_TRANSIENT_RETRY,
        run: ctx => input.attempt({ key: input.key, attempt, maxAttempts, admitted, reasons: seen, ...(prior === undefined ? {} : { resumes: prior }), signal: ctx.signal }),
      },
      input.run,
    )
    if (!result.ok) {
      const why = clip(`attempt ${attempt}: ${result.code === undefined ? '' : `${result.code}: `}${result.message}`)
      if (result.class === ErrorClass.INVARIANT || input.run?.signal?.aborted === true) return { status: 'FAILED', attempts: attempt, failure: result }
      if (result.class === ErrorClass.USAGE_WINDOW) return { status: 'PAUSED', attempts: attempt, code: result.code ?? 'RATE_LIMITED', ...(result.resetAt === undefined ? {} : { reset_at: result.resetAt }), message: why }
      reasons.push(why)
      if (result.class === ErrorClass.PREREQUISITE || result.class === ErrorClass.SYSTEMIC) return { status: 'NEEDS_USER', attempts: attempt, code: 'PLAN_NEEDS_USER', reasons: reasons.slice(-PLANNER_REASONS_MAX) }
      // TASK_FAULT, and TRANSIENT once runActivity's retries are spent: an attempt that did not plan.
      resumes = result.code !== undefined && PLANNER_EXHAUSTION_CODES.has(result.code) ? 'EXHAUSTED' : 'REFUSED'
      continue
    }
    const end = result.value
    if (end.kind === 'PLANNED') return { status: 'PLANNED', attempts: attempt }
    if (end.kind === 'STOPPED') return { status: 'STOPPED', attempts: attempt, stop: end.stop }
    const why = end.kind === 'EXHAUSTED' ? [`attempt ${attempt}: ran out of ${end.limit === 'TURNS' ? 'turns' : 'tokens'}`, ...end.reasons] : end.reasons.length === 0 ? [`attempt ${attempt}: plan refused`] : end.reasons
    for (const reason of why) reasons.push(clip(reason))
    resumes = end.kind
  }
  return { status: 'NEEDS_USER', attempts: maxAttempts, code: 'PLAN_NEEDS_USER', reasons: reasons.slice(-PLANNER_REASONS_MAX) }
}

// ---------------------------------------------------------------------------------------------
// Batches

export type BatchPlanOutcome<S> = PlannerResult<S> & {
  batch: string
  /** The batch's status after planning (shared/status.ts batch table): PLANNED awaits approval. */
  batch_status: BatchStatus
}

export type BatchesPlanned<S> = {
  outcomes: BatchPlanOutcome<S>[]
  /** Batches never planned because a STOPPED, PAUSED or FAILED batch ended planning first. */
  not_started: string[]
}

/**
 * Plans each batch in turn. A batch whose planning ends NEEDS_USER (K attempts that did not plan, or
 * a PREREQUISITE/SYSTEMIC failure) is parked with its reasons and the next batch is planned all the
 * same. Only these stop the batches after it: STOPPED (the caller's own stop: an abort, a hard cap),
 * PAUSED (the usage window is shared, so every later batch would hit it too) and FAILED (an
 * INVARIANT or the caller's cancel).
 */
export async function planBatches<S>(batches: readonly string[], plan: (batch: string) => Promise<PlannerResult<S>>): Promise<BatchesPlanned<S>> {
  const outcomes: BatchPlanOutcome<S>[] = []
  for (const [index, batch] of batches.entries()) {
    const result = await plan(batch)
    const to: BatchStatus = result.status === 'PLANNED' ? 'AWAITING_APPROVAL' : result.status === 'NEEDS_USER' ? 'NEEDS_USER' : 'PLANNING'
    outcomes.push({ ...result, batch, batch_status: transition('batch', 'PLANNING', to) })
    if (result.status === 'STOPPED' || result.status === 'PAUSED' || result.status === 'FAILED') return { outcomes, not_started: batches.slice(index + 1) }
  }
  return { outcomes, not_started: [] }
}
