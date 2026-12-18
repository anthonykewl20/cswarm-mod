// v0.2 E4.3 (#41) · the task executor (design §3.8, audit F15). One run of a task is:
//   1. the worker attempt (./worker.ts): its own `<task>.a<n>` worktree, under the attempt's deadline,
//      idle window and cancel signal;
//   2. the gate pipeline (../gates/pipeline.ts) over what the worker left, in that same activity, each
//      gate result recorded as a GATE_RESULT event before the next gate runs;
//   3. the hand-off: a run whose gates all pass or waive keeps its worktree and branch and ends IN_QUEUE
//      with a queue entry naming them. The executor never merges: the merge queue (E6) does.
//
// Every path after the attempt opens ends in a typed `ExecutorOutcome`. Before anything runs,
// `runExecutor` throws instead: a gate list `checkGates` refuses (INVALID_GATE_PIPELINE), and what
// runWorkerAttempt refuses (WORKER_ATTEMPT_REUSED, ACTIVITY_INTENT_UNRESOLVED, INVALID_WORKER_ID,
// INVALID_JOURNAL_KEY). The typed outcomes:
//   - IN_QUEUE: outcomes WORKER_FINISHED, GATES_PASSED; the gated branch is handed to the queue.
//   - GATE_FAILED: a gate failed with a class the ladder answers here. Outcomes WORKER_FINISHED and the
//     rung `ladderOutcome` picks; the rung's `failure.digest` is the pipeline's bounded GateDigest as
//     JSON (`GATE_DIGEST_FORMAT`), which `gateDigestOf` reads back for the next rung's prompt. Every
//     rung runs as a new attempt in a fresh `<task>.a<n+1>` worktree (#40 refuses a reused one):
//     RETRY_SAME_WORKTREE carries the digest and this attempt's partial diff (`cleanup.partialDiff`).
//   - GATE_ESCALATED: a gate failed with a class the reconciler routes itself (INVARIANT fails the
//     milestone, USAGE_WINDOW pauses it): no outcomes; `taskResultOf` throws it, classed.
//   - ATTEMPT_FAILED: the attempt itself did not finish (opening refused, the worker threw, a timeout,
//     an abort, a gate result that could not be recorded): no outcomes. Once the attempt's signal is
//     aborted (deadline, idle stop, cancel) no further gate runs and no GATE_RESULT is recorded; `taskResultOf` rethrows the
//     attempt's error, so the reconciler routes it by its class as before.
// A run that does not reach IN_QUEUE removes its worktree (its partial diff is kept per attempt).
//
// Outcomes are returned, never written: the reconciler is the only writer of task events. The gate
// results are written through the injected gate journal (the kernel event log implements it).

import { ErrorClass } from '../../shared/errors'
import type { TaskFailure, TaskOutcome } from '../../shared/status'
import type { GateDigest, Gate, GateTask } from '../gates/gate'
import { checkGates, runGates } from '../gates/pipeline'
import type { GateJournal, PipelineResult } from '../gates/pipeline'
import type { Journal } from '../kernel/journal'
import type { ActivityClock, ActivityContext } from '../runtime/activity'
import type { GitOptions } from '../runtime/git'
import type { WorkerCleanup } from '../worktree-manager'
import { runWorkerAttempt } from './worker'
import type { WorkerAttemptWorktree } from './worker'

/** `failure.digest` of a gate rung is a GateDigest serialized as JSON, tagged with this format. */
export const GATE_DIGEST_FORMAT = 'gate-digest/1'

export type PassedGates = Extract<PipelineResult, { ok: true }>
export type FailedGates = Extract<PipelineResult, { ok: false }>

/** What the merge queue takes: the gated branch, its worktree and the commit it forked from. */
export type QueueEntry = {
  task_id: string
  attempt: number
  worker_id: string
  branch: string
  worktree_path: string
  base_commit: string
}

export type ExecutorOutcome<W> =
  | { kind: 'IN_QUEUE'; outcomes: TaskOutcome[]; queue: QueueEntry; gates: PassedGates; work: W }
  | { kind: 'GATE_FAILED'; outcomes: TaskOutcome[]; failure: TaskFailure; digest: GateDigest; gates: FailedGates; work: W; cleanup?: WorkerCleanup; cleanupError?: unknown }
  | { kind: 'GATE_ESCALATED'; failure: TaskFailure; digest: GateDigest; gates: FailedGates; work: W; cleanup?: WorkerCleanup; cleanupError?: unknown }
  | { kind: 'ATTEMPT_FAILED'; failure: TaskFailure; error: unknown; cleanup?: WorkerCleanup; cleanupError?: unknown }

export type ExecutorInput<W, T extends GateTask, F> = {
  repoRoot: string
  missionId: string
  task: T
  /** 1-based, from the task machine (TaskState.attempt after STARTED). */
  attempt: number
  /** The task's ladder step before this run (TaskState.ladder_step): the rung a gate Fail takes climbs from it. */
  ladderStep: number
  /** The worker's work in its worktree (an agent session); its value feeds `facts`. */
  work(worktree: WorkerAttemptWorktree, ctx: ActivityContext): Promise<W>
  /** What the gates judge, read from the worktree once the worker finished. */
  facts(worktree: WorkerAttemptWorktree, work: W, ctx: ActivityContext): F | Promise<F>
  gates: readonly Gate<T, F>[]
  /** Where each gate result is recorded (GATE_RESULT). */
  gateJournal: GateJournal
  editTargets?: readonly string[]
  /** The activity journal: the worktree opening and removal are journaled with it. */
  journal?: Journal
  signal?: AbortSignal
  timeoutMs?: number
  idleMs?: number
  clock?: ActivityClock
  git?: Omit<GitOptions, 'signal'>
}

/** The pipeline's key prefix for one attempt: `task:<id>:attempt:<n>`, so each attempt keeps its own GATE_RESULT keys. */
export const gateKeyPrefix = (taskId: string, attempt: number): string => `task:${taskId}:attempt:${attempt}`

/** Classes the ladder climbs on; any other class is routed by the reconciler (ask, pause, fail). */
const LADDER_CLASSES: ReadonlySet<ErrorClass> = new Set([ErrorClass.TASK_FAULT, ErrorClass.TRANSIENT])
/** Classes a gate Fail asks the person about. */
const ASK_CLASSES: ReadonlySet<ErrorClass> = new Set([ErrorClass.PREREQUISITE, ErrorClass.SYSTEMIC])

/**
 * The outcome a gate Fail takes from GATED, or undefined when the reconciler must route it (INVARIANT,
 * USAGE_WINDOW). A ladder class climbs one rung from `ladderStep`: the first failure takes
 * RETRY_SAME_WORKTREE (the executor's rung: a new attempt in a fresh worktree, given the digest and the
 * failed attempt's partial diff path), the next RETRY_FRESH (the digest and widened context, no
 * partial diff), and a spent ladder quarantines. Rung 3 (REDECOMPOSE) is the planner's, never taken here.
 */
export function ladderOutcome(failure: TaskFailure, ladderStep: number): TaskOutcome | undefined {
  if (ASK_CLASSES.has(failure.class)) return { type: 'ASK_USER', failure }
  if (!LADDER_CLASSES.has(failure.class)) return undefined
  if (ladderStep < 1) return { type: 'RETRY_SAME_WORKTREE', failure }
  if (ladderStep < 2) return { type: 'RETRY_FRESH', failure }
  return { type: 'QUARANTINE', failure }
}

/** The ladder's failure of a gate digest: the digest's class and code, the whole digest as tagged JSON. */
export function gateFailure(digest: GateDigest): TaskFailure {
  return { class: digest.class, code: digest.code, digest: JSON.stringify({ format: GATE_DIGEST_FORMAT, ...digest }) }
}

/** The GateDigest a gate rung's failure carries, or undefined for a failure that is not a gate's. */
export function gateDigestOf(failure: TaskFailure): GateDigest | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(failure.digest)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { format, ...digest } = parsed as Record<string, unknown>
  if (format !== GATE_DIGEST_FORMAT) return undefined
  const ok = typeof digest.gate === 'string' && digest.class === failure.class && digest.code === failure.code && Array.isArray(digest.files) && typeof digest.files_omitted === 'number' && typeof digest.detail === 'string'
  return ok ? (digest as unknown as GateDigest) : undefined
}

/** A gate Fail the reconciler routes: thrown by `taskResultOf`, it carries the digest's class and code. */
export class GateEscalation extends Error {
  readonly code: string
  readonly class: ErrorClass
  readonly digest: GateDigest
  constructor(digest: GateDigest) {
    super(`gate ${digest.gate} failed ${digest.code}: ${digest.detail}`)
    this.name = 'GateEscalation'
    this.code = digest.code
    this.class = digest.class
    this.digest = digest
  }
}

type Gated<W> = { work: W; gates: PipelineResult }

/**
 * Runs one attempt of a task: worker, gates, hand-off (see the header). Throws only before anything
 * runs: a gate list checkGates refuses (before the worker spends a token), and what runWorkerAttempt
 * refuses (a reused or unsettled attempt, a malformed id).
 */
export async function runExecutor<W, T extends GateTask, F>(input: ExecutorInput<W, T, F>): Promise<ExecutorOutcome<W>> {
  const { task, attempt } = input
  const taskId = task.task_id
  checkGates(input.gates as readonly Gate<never, never>[])
  const run = await runWorkerAttempt<Gated<W>>({
    repoRoot: input.repoRoot,
    missionId: input.missionId,
    taskId,
    attempt,
    ...(input.editTargets === undefined ? {} : { editTargets: input.editTargets }),
    ...(input.journal === undefined ? {} : { journal: input.journal }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.idleMs === undefined ? {} : { idleMs: input.idleMs }),
    ...(input.clock === undefined ? {} : { clock: input.clock }),
    ...(input.git === undefined ? {} : { git: input.git }),
    run: async (worktree, ctx) => {
      const work = await input.work(worktree, ctx)
      ctx.signal.throwIfAborted()
      const facts = await input.facts(worktree, work, ctx)
      ctx.signal.throwIfAborted()
      // runActivity returns at once on a deadline, idle stop or cancel, while a gate may still be
      // running: once the signal is aborted, recording refuses, so the pipeline stops there and no
      // GATE_RESULT lands after the attempt ended.
      const journal: GateJournal = {
        record: event => {
          ctx.signal.throwIfAborted()
          return input.gateJournal.record(event)
        },
      }
      const gates = await runGates(input.gates, { task, facts, journal, keyPrefix: gateKeyPrefix(taskId, attempt) })
      ctx.signal.throwIfAborted()
      return { work, gates }
    },
    // Only a gated branch outlives its attempt: it is the merge queue's now.
    keep: value => value.gates.ok,
  })
  const removal = { ...(run.cleanup === undefined ? {} : { cleanup: run.cleanup }), ...(run.cleanupError === undefined ? {} : { cleanupError: run.cleanupError }) }

  if (!run.result.ok) {
    const failure: TaskFailure = { class: run.result.class, code: run.result.code ?? 'WORKER_ERROR', digest: run.result.message }
    return { kind: 'ATTEMPT_FAILED', failure, error: run.result.error, ...removal }
  }
  const { work, gates } = run.result.value
  if (gates.ok) {
    const worktree = run.worktree as WorkerAttemptWorktree
    const queue: QueueEntry = { task_id: taskId, attempt, worker_id: run.workerId, branch: worktree.branchName, worktree_path: worktree.worktreePath, base_commit: worktree.baseCommit }
    return { kind: 'IN_QUEUE', outcomes: [{ type: 'WORKER_FINISHED' }, { type: 'GATES_PASSED' }], queue, gates, work }
  }
  const failure = gateFailure(gates.digest)
  const rung = ladderOutcome(failure, input.ladderStep)
  if (rung === undefined) return { kind: 'GATE_ESCALATED', failure, digest: gates.digest, gates, work, ...removal }
  return { kind: 'GATE_FAILED', outcomes: [{ type: 'WORKER_FINISHED' }, rung], failure, digest: gates.digest, gates, work, ...removal }
}

/**
 * The reconciler's run result (reconcile/tick.ts `TaskResult`) of an executor outcome: its outcomes,
 * or a throw the reconciler routes by class (an escalated gate Fail, a failed attempt).
 */
export function taskResultOf<W>(outcome: ExecutorOutcome<W>): { outcomes: TaskOutcome[] } {
  switch (outcome.kind) {
    case 'IN_QUEUE':
    case 'GATE_FAILED':
      return { outcomes: outcome.outcomes }
    case 'GATE_ESCALATED':
      throw new GateEscalation(outcome.digest)
    case 'ATTEMPT_FAILED': {
      // The attempt's own error keeps its class; a non-error value is classed as it was recorded.
      if (outcome.error instanceof Error) throw outcome.error
      throw Object.assign(new Error(outcome.failure.digest), { code: outcome.failure.code, class: outcome.failure.class })
    }
  }
}
