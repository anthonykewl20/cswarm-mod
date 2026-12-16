# ADR-0004: Failure scope is the dependency cone by default (D1)

## Status

Accepted, 2026-12-16. The user approved decision D1 on 2026-12-16. Part of the v0.2 revamp (milestone v0.2.0, epic E5). This ADR replaces the v0.1.17 mission-wide fail-fast rule as the default.

## Context

v0.1.17 made mission-wide fail-fast a deliberate user rule (`swarm-engine.ts`, "v0.1.17 fail-fast (user rule)"). The first task `Stop` cancels every running or queued sibling and ends the run. Any stop that is not a prerequisite blocker also discards verified siblings, so a re-run pays for them again (F10).

The rule has a sound intent: nothing should keep spending tokens after a failure makes that spending useless. Inside a dependency cone that is true. Across independent tickets it is not. At 100 tickets the cost multiplies. With 95% success per task, the chance that no task stops is 0.95^100, about 0.6%. With 95% per wave over 34 waves it is about 17%. Gate false positives make this worse, because each one ends the whole mission ([audit §2.5](../audit-2026-12-16-orchestration.md#25-verification-gates-that-make-runs-nondeterministic) and [§3](../audit-2026-12-16-orchestration.md#3-recurring-failure-classes-from-147-fix-commits-and-live-runs-126)).

## Decision

D1: v0.1.17's mission-wide fail-fast is replaced by `failure_scope: cone` as the default.

- `failure_scope` is a milestone policy, set at approval.
- `cone` (default): a task that reaches QUARANTINED or NEEDS_USER cancels and parks only its transitive dependents and the siblings whose footprints overlap it. Independent tickets keep running.
- `milestone` (optional): keeps the v0.1.17 fail-fast behaviour. The first stop cancels every sibling and ends the run.
- A failed task first runs its own retry ladder: retry with the failure digest, then retry fresh, then re-decompose, then quarantine.
- `tolerated_failure_pct` (default 5) ends the milestone gracefully with a report when too many tickets are quarantined.
- A circuit breaker treats correlated failures (the same failure signature N times, or a red base) as `SYSTEMIC`. It pauses admission for the whole milestone and raises one question.
- `INVARIANT` errors (tamper, receipt forgery) still stop the whole milestone, whatever the scope.
- Verified work is never discarded. It waits in the merge queue (ADR-0003).

## Approval

The user approved D1 on 2026-12-16, together with the whole-code v0.2 revamp: `failure_scope: cone` is the default, and `failure_scope: milestone` keeps the v0.1.17 fail-fast behaviour for anyone who wants it.

## Consequences

- One failing task costs its own retries and parks its cone. It does not end the milestone.
- The v0.1.17 rule's intent survives where it matters: work that depends on the failure stops spending.
- Systemic faults still stop admission quickly, through the circuit breaker rather than through one task.
- The scheduler must know each task's dependents and file footprint (epic E5).
- Users who relied on fail-fast must set `failure_scope: milestone`. The changelog and README must say so (epic E14).
- Future patches must not bring back mission-wide cancellation as the default. Such a change needs a new ADR that supersedes this one.

## Evidence

- Audit finding F10, including its note that a stop discards verified siblings.
- [Audit §1](../audit-2026-12-16-orchestration.md#1-verdict): the probability table for mission-wide failure at 100 tickets.
- [Audit §4](../audit-2026-12-16-orchestration.md#4-what-mature-systems-do-research-summary): AWS Step Functions Distributed Map has `ToleratedFailurePercentage` and redrives only failed children. Airflow retries per task. Magentic-One replans only the stalled part. ADaPT re-decomposes only what failed. Counter-example: Factory halts the whole mission on a block, which is acceptable for 16 hours of serial work and not for a multi-day backlog.
- [Design §2](../revamp-v0.2-design.md#2-principles), principle 4 ("Failures stay where they happen"), [§3.5](../revamp-v0.2-design.md#35-milestone-layer-supervisormilestone) (policies), [§3.7](../revamp-v0.2-design.md#37-scheduler-supervisorschedule) (failure cones and circuit breaker), and [§4](../revamp-v0.2-design.md#4-decisions) decision D1.
