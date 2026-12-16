# ADR-0002: A level-triggered reconciler drives activities

## Status

Accepted, 2026-12-16. Part of the v0.2 revamp (milestone v0.2.0, epics E2 and E3).

## Context

In v0.1.17 the engine is an edge-triggered `for` loop over waves. Model calls sit on the critical path of state changes:

- No agent has a hard timeout. A stalled SDK stream never settles, so the wave's `Promise.all` hangs until a manual abort (F1).
- A rejection in `Promise.all` orphans sibling workers, which keep spending tokens and writing to a finished board (F3).
- Git calls have no timeout. A transient `index.lock` error is not retried and ends the mission (F9).
- 429, 529, overloaded and usage-window errors are terminal. Other SDK errors become `WORKER_FAILED`. Nothing is retried (F11).
- Control flow parses reason strings. `failureCodeOf(reason)` decides recovery, and the turn-limit check matches the SDK's exact message (F16).
- Planning is one bounded Opus session. Running out of turns is fatal and not resumable (F21).

A restart has no safe meaning in this loop, so it is refused.

## Decision

- Scheduling, state transitions, merging and gating are plain, deterministic code.
- Every model call (plan, implement, review) and every side effect (git, verify) is an activity. An activity has a key, a timeout, an optional idle timeout and heartbeat, a retry policy and a typed result. Its output is validated before it changes state.
- Errors have typed classes: `TRANSIENT`, `USAGE_WINDOW`, `TASK_FAULT`, `PREREQUISITE`, `SYSTEMIC` and `INVARIANT`. Control flow switches on the class, never on reason strings.
- `TRANSIENT` errors retry with exponential backoff and jitter (the runtime row of the [design §3 diagram](../revamp-v0.2-design.md#3-architecture)). A `USAGE_WINDOW` error writes `PAUSED_UNTIL <t>`, and admission resumes on its own after that time.
- A reconciler tick loads the projection (ADR-0001), reads git refs, computes what the milestone needs and what exists, and starts what is missing within the slot window. Then it sleeps until the next event or timer.
- A tick is idempotent and keeps no state outside the log. `run` and `resume` are the same code path.

## Consequences

- A restart is just another tick. No phase is special.
- A stalled agent is aborted by its deadline and retried as `TRANSIENT` instead of hanging the run.
- A usage window pauses the run instead of ending it.
- A planner that runs out of turns resumes from its checkpoint in a fresh activity.
- `failureCodeOf` and string-matched control flow are retired.
- Every activity must declare a timeout and a retry policy.
- The engine needs a fault-injecting (chaos) transport to test retries, timeouts and pauses at $0 (epic E12).

## Evidence

- Audit findings F1, F3, F9, F11, F16 and F21.
- [Audit §4](../audit-2026-12-16-orchestration.md#4-what-mature-systems-do-research-summary): Temporal separates workflow from activity and gives activities retry policies with backoff and non-retryable types. Restate and Inngest journal steps. Anthropic Managed Agents treats the harness as replaceable and wakes a session by id. Kubernetes controllers reconcile desired against actual state, so a restart is free.
- [Design §2](../revamp-v0.2-design.md#2-principles), principles 1 ("Deterministic control, model activities") and 3 ("Level-triggered reconciliation"), and [§3.3](../revamp-v0.2-design.md#33-runtime-supervisorruntime)–[3.4](../revamp-v0.2-design.md#34-reconciler-supervisorreconcile) for the runtime and reconciler.
