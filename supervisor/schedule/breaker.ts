// v0.2 E5.6 (#51) · the systemic circuit breaker and the tolerated-failure threshold (design §3.7,
// §3.4, D1). A failure cone (cones.ts) stops one task's cone; this breaker stops admission when the
// failures are not the tasks' own:
//
// - Correlated failures: N distinct tasks failing with the same signature within a window of recent
//   task outcomes. Signature = (gate id, normalized digest): run-specific noise (numbers, hashes,
//   temp and worktree paths, the task's own id) is stripped, so one broken base or toolchain gives
//   every task the same signature. The breaker opens: admission pauses and ONE question is raised.
// - The base going red opens it the same way, at once. The base going green closes a base-red trip.
// - A failure classed SYSTEMIC (shared/errors.ts) opens it at once; INVARIANT stops the milestone,
//   the only class that does (design §3.3). TRANSIENT and USAGE_WINDOW failures are retried or
//   paused elsewhere and never count.
// - `tolerated_failure_pct`: once the quarantined share of the planned tasks is above it, the
//   milestone ends gracefully with a report (never a throw).
//
// While open, further failures are still recorded but raise no second question. The user's answer
// (`resumed`) closes the breaker and clears the window, so a trip needs N fresh failures.
//
// Pure: no fs, no git, no clock, no randomness. The window counts task outcomes (failed or merged),
// not time, so the same event sequence always gives the same actions.

import { classOfCode } from '../../shared/errors'
import type { ErrorClass } from '../../shared/errors'
import { truncateDeterministic } from '../circuit-breaker'
import { CswarmError } from '../support'

/** Same-signature failures (distinct tasks) that trip the breaker. */
export const DEFAULT_BREAKER_THRESHOLD = 3
/** How many recent task outcomes (failed or merged) a failure stays counted for. */
export const DEFAULT_BREAKER_WINDOW = 10
/** The milestone policy's default (design §3.5). */
export const DEFAULT_TOLERATED_FAILURE_PCT = 5
/** The most characters of a normalized digest a signature keeps. */
export const SIGNATURE_DIGEST_MAX_CHARS = 240

export type BreakerPolicy = {
  threshold: number
  window: number
  tolerated_failure_pct: number
}

export type BreakerEvent =
  /** The tasks the milestone holds now (a re-plan adds more): the denominator of the tolerance. */
  | { kind: 'tasks_planned'; task_ids: readonly string[] }
  /** One gate failed a task. `class` defaults to the code's class in shared/errors.ts. */
  | { kind: 'task_failed'; task_id: string; gate: string; code: string; digest: string; class?: ErrorClass }
  | { kind: 'task_merged'; task_id: string }
  | { kind: 'task_quarantined'; task_id: string }
  /** `/milestone redrive`: the task is no longer quarantined. */
  | { kind: 'task_redriven'; task_id: string }
  | { kind: 'base_red'; gate: string; digest: string }
  | { kind: 'base_green' }
  /** The user answered the breaker's question: admission resumes. */
  | { kind: 'resumed' }

/** Why the breaker opened. Every code is SYSTEMIC in shared/errors.ts, or the failure's own SYSTEMIC code. */
export type BreakerTrip = {
  code: string
  signature: string
  gate: string
  /** The tasks that failed with the signature, sorted (empty for a red base). */
  tasks: string[]
}

export type BreakerQuestion = BreakerTrip & { class: 'SYSTEMIC'; text: string }

export type MilestoneEndReport = {
  code: 'TOLERATED_FAILURES_EXCEEDED'
  quarantined: string[]
  merged: string[]
  total: number
  /** quarantined / total, in percent, two decimals. */
  quarantined_pct: number
  tolerated_failure_pct: number
}

export type BreakerAction =
  | { kind: 'none' }
  | { kind: 'pause'; question: BreakerQuestion }
  | { kind: 'resume' }
  | { kind: 'end_milestone'; report: MilestoneEndReport }
  | { kind: 'stop_milestone'; code: string; task_id: string }

export type BreakerState = 'closed' | 'open' | 'ended' | 'stopped'

const SEPARATOR = '␟'

/**
 * A failure digest without run-specific noise: worktree and temp paths, the task's own id, hex
 * hashes (and 0x addresses), ISO times and every number become placeholders; whitespace is collapsed and the result
 * cut to SIGNATURE_DIGEST_MAX_CHARS.
 */
export function normalizeDigest(digest: string, taskId?: string): string {
  let text = digest
  if (taskId !== undefined && taskId !== '') text = text.split(taskId).join('<task>')
  text = text
    .replace(/(?:\.swarm\/worktrees|swarm-wt)\/[^\s/]+\//g, '')
    .replace(/(?:\/private)?\/(?:tmp|var\/folders)\/\S*/g, '<tmp>')
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z?\b/g, '<time>')
    .replace(/\b0x[0-9a-f]+\b|\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return truncateDeterministic(text, SIGNATURE_DIGEST_MAX_CHARS)
}

/** The failure signature: (gate id, normalized digest). */
export function failureSignature(gate: string, digest: string, taskId?: string): string {
  return `${gate}${SEPARATOR}${normalizeDigest(digest, taskId)}`
}

/** True when `quarantined` of `total` planned tasks is above `pct` percent. Integer math; 0 tasks never is. */
export function exceedsTolerance(quarantined: number, total: number, pct: number): boolean {
  return total > 0 && quarantined * 100 > pct * total
}

function policyOf(input: Partial<BreakerPolicy>): BreakerPolicy {
  const policy = {
    threshold: input.threshold ?? DEFAULT_BREAKER_THRESHOLD,
    window: input.window ?? DEFAULT_BREAKER_WINDOW,
    tolerated_failure_pct: input.tolerated_failure_pct ?? DEFAULT_TOLERATED_FAILURE_PCT,
  }
  if (!Number.isSafeInteger(policy.threshold) || policy.threshold < 1) throw new CswarmError('USAGE', `breaker threshold must be a positive integer, got ${policy.threshold}`)
  if (!Number.isSafeInteger(policy.window) || policy.window < policy.threshold) throw new CswarmError('USAGE', `breaker window must be an integer of at least the threshold (${policy.threshold}), got ${policy.window}`)
  if (!Number.isFinite(policy.tolerated_failure_pct) || policy.tolerated_failure_pct < 0 || policy.tolerated_failure_pct > 100) {
    throw new CswarmError('USAGE', `tolerated_failure_pct must be within 0..100, got ${policy.tolerated_failure_pct}`)
  }
  return policy
}

const sorted = (ids: Iterable<string>): string[] => [...ids].sort()

export class SystemicBreaker {
  readonly policy: BreakerPolicy
  private status: BreakerState = 'closed'
  private tripped: BreakerTrip | undefined
  /** Task outcomes seen (failed or merged): the window's clock. */
  private outcomes = 0
  /** signature -> task_id -> the outcome number of its latest failure with it. */
  private readonly failures = new Map<string, Map<string, number>>()
  private readonly planned = new Set<string>()
  private readonly quarantined = new Set<string>()
  private readonly merged = new Set<string>()

  constructor(policy: Partial<BreakerPolicy> = {}) {
    this.policy = policyOf(policy)
  }

  get state(): BreakerState {
    return this.status
  }

  /** Whether a new task may start: only while the breaker is closed. */
  get admits(): boolean {
    return this.status === 'closed'
  }

  /** Why the breaker is open, while it is. */
  get trip(): BreakerTrip | undefined {
    return this.tripped === undefined ? undefined : { ...this.tripped, tasks: [...this.tripped.tasks] }
  }

  /** The distinct tasks whose latest failure with `signature` is still in the window, sorted. */
  tasksFailing(signature: string): string[] {
    const byTask = this.failures.get(signature)
    if (byTask === undefined) return []
    return sorted([...byTask].filter(([, at]) => at > this.outcomes - this.policy.window).map(([id]) => id))
  }

  /** Applies one event and returns what the scheduler must do now. Nothing changes once ended or stopped. */
  record(event: BreakerEvent): BreakerAction {
    if (this.status === 'ended' || this.status === 'stopped') return { kind: 'none' }
    switch (event.kind) {
      case 'tasks_planned':
        for (const id of event.task_ids) this.planned.add(id)
        return this.checkTolerance()
      case 'task_merged':
        this.outcomes += 1
        this.planned.add(event.task_id)
        this.merged.add(event.task_id)
        return { kind: 'none' }
      case 'task_quarantined':
        this.planned.add(event.task_id)
        this.quarantined.add(event.task_id)
        return this.checkTolerance()
      case 'task_redriven':
        this.quarantined.delete(event.task_id)
        return { kind: 'none' }
      case 'task_failed':
        return this.failed(event)
      case 'base_red':
        return this.open({ code: 'BASE_RED', signature: failureSignature(event.gate, event.digest), gate: event.gate, tasks: [] })
      case 'base_green':
        if (this.status === 'open' && this.tripped?.code === 'BASE_RED') return this.close()
        return { kind: 'none' }
      case 'resumed':
        return this.status === 'open' ? this.close() : { kind: 'none' }
    }
  }

  private failed(event: Extract<BreakerEvent, { kind: 'task_failed' }>): BreakerAction {
    this.outcomes += 1
    this.planned.add(event.task_id)
    const klass = event.class ?? classOfCode(event.code)
    if (klass === 'INVARIANT') {
      this.status = 'stopped'
      return { kind: 'stop_milestone', code: event.code, task_id: event.task_id }
    }
    if (klass === 'TRANSIENT' || klass === 'USAGE_WINDOW') return { kind: 'none' }
    const signature = failureSignature(event.gate, event.digest, event.task_id)
    const byTask = this.failures.get(signature) ?? new Map<string, number>()
    byTask.set(event.task_id, this.outcomes)
    this.failures.set(signature, byTask)
    if (klass === 'SYSTEMIC') return this.open({ code: event.code, signature, gate: event.gate, tasks: [event.task_id] })
    const tasks = this.tasksFailing(signature)
    if (tasks.length >= this.policy.threshold) return this.open({ code: 'CORRELATED_FAILURES', signature, gate: event.gate, tasks })
    return { kind: 'none' }
  }

  /** Opens the breaker; only the closed -> open edge raises a question. */
  private open(trip: BreakerTrip): BreakerAction {
    if (this.status !== 'closed') return { kind: 'none' }
    this.status = 'open'
    this.tripped = trip
    const who = trip.tasks.length === 0 ? 'the base' : `${trip.tasks.length} task(s) (${trip.tasks.join(', ')})`
    const detail = trip.signature.slice(trip.gate.length + SEPARATOR.length)
    const text = truncateDeterministic(`${trip.code}: ${who} failed gate ${trip.gate} the same way: ${detail}. Admission is paused; fix the cause and resume.`, 600)
    return { kind: 'pause', question: { ...trip, tasks: [...trip.tasks], class: 'SYSTEMIC', text } }
  }

  private close(): BreakerAction {
    this.status = 'closed'
    this.tripped = undefined
    this.failures.clear()
    return { kind: 'resume' }
  }

  private checkTolerance(): BreakerAction {
    const total = this.planned.size
    if (!exceedsTolerance(this.quarantined.size, total, this.policy.tolerated_failure_pct)) return { kind: 'none' }
    this.status = 'ended'
    return {
      kind: 'end_milestone',
      report: {
        code: 'TOLERATED_FAILURES_EXCEEDED',
        quarantined: sorted(this.quarantined),
        merged: sorted(this.merged),
        total,
        quarantined_pct: Math.round((this.quarantined.size * 10_000) / total) / 100,
        tolerated_failure_pct: this.policy.tolerated_failure_pct,
      },
    }
  }
}

/** Replays `events` through a fresh breaker: every action, in order, and the final state. */
export function replayBreaker(events: readonly BreakerEvent[], policy: Partial<BreakerPolicy> = {}): { actions: BreakerAction[]; state: BreakerState } {
  const breaker = new SystemicBreaker(policy)
  const actions = events.map(event => breaker.record(event))
  return { actions, state: breaker.state }
}
