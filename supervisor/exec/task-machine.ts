// v0.2 E4.1 (#39) · the task state machine (design §3.8): QUEUED → READY → RUNNING → GATED → IN_QUEUE
// → MERGED | RETRYING | REDECOMPOSING | QUARANTINED | NEEDS_USER | CANCELLED, on the one task table
// (shared/status.ts). A task moves only by a typed outcome (`TaskOutcome`), and every move is one
// TASK_TRANSITION event in the kernel log.
//
// A move is planned first (`planTaskTransition`: the table, the outcome's own sources and the retry
// ladder), checked by the same `applyTaskTransition` the projection replays it with, then appended,
// and only then kept as the machine's state. So a refused move throws (INVARIANT) before
// anything is written, and the log, the machine and the projection always agree.
//
// CANCELLED is final, with one reason-gated exception (#181): a task cancelled `CANCEL { reason:
// CONE_OF <root> }` (a milestone-scope fail-fast, supervisor/schedule/cones.ts) takes `REQUEUED`
// with that same reason when its root is redriven. The state keeps the CANCEL's `cancel_reason` so
// both the plan and the replay can check it; every other cancelled task still refuses the move.
//
// The machine owns no clock and no file: it appends through the log it is given and is rebuilt from
// that log's TASK_TRANSITION events.

import type { CswarmEvent } from '../../shared/events'
import { applyTaskTransition, planTaskTransition } from '../../shared/status'
import type { TaskOutcome, TaskState, TaskTransition } from '../../shared/status'
import type { AppendInput } from '../kernel/log'
import { TASK_TRANSITION_KIND } from '../kernel/project'

export { TASK_TRANSITION_KIND }

/** Where moves are written: the kernel event log (`EventLog`) implements it. */
export type TaskEventSink = { append(input: AppendInput): CswarmEvent }

export type TaskMachine = {
  /** The task's state, or undefined before it is planned. A copy: changing it changes nothing. */
  state(taskId: string): TaskState | undefined
  /** Every task's state, by task id (copies). */
  states(): Record<string, TaskState>
  /**
   * Moves the task by `outcome`: plans the move, appends its TASK_TRANSITION event, then returns the
   * new state. A move the table or the ladder refuses throws INVARIANT and writes nothing; a
   * malformed outcome throws INVALID_EVENT. A failed append leaves the state as it was.
   */
  apply(taskId: string, outcome: TaskOutcome): TaskState
}

/** The idempotency key of a task's n-th move (1-based). */
export function taskTransitionKey(taskId: string, transition: number): string {
  return `task:${taskId}:transition:${transition}`
}

function copy(state: TaskState): TaskState {
  return { ...state, ...(state.failure === undefined ? {} : { failure: { ...state.failure } }) }
}

/**
 * Opens the machine over a log. `history` is the log's events so far (e.g. `readEventLog(dir)`):
 * every TASK_TRANSITION among them is replayed, and a log holding an illegal move throws.
 */
export function openTaskMachine(sink: TaskEventSink, history: Iterable<CswarmEvent> = []): TaskMachine {
  const tasks = new Map<string, TaskState>()
  for (const event of history) {
    if (event.kind !== TASK_TRANSITION_KIND) continue
    const taskId = String(event.data.task_id)
    tasks.set(taskId, applyTaskTransition(tasks.get(taskId), event.data))
  }

  return {
    state(taskId) {
      const state = tasks.get(taskId)
      return state === undefined ? undefined : copy(state)
    },
    states() {
      const out: Record<string, TaskState> = {}
      for (const [taskId, state] of tasks) Object.defineProperty(out, taskId, { value: copy(state), writable: true, enumerable: true, configurable: true })
      return out
    },
    apply(taskId, outcome) {
      const current = tasks.get(taskId)
      const move: TaskTransition = planTaskTransition(current, taskId, outcome)
      const data = JSON.parse(JSON.stringify(move)) as TaskTransition
      const next = applyTaskTransition(current, data)
      sink.append({ kind: TASK_TRANSITION_KIND, key: taskTransitionKey(taskId, next.transitions), data: data as unknown as Record<string, unknown> })
      tasks.set(taskId, next)
      return copy(next)
    },
  }
}
