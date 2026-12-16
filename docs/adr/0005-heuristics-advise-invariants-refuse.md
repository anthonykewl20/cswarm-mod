# ADR-0005: Heuristics advise; invariants refuse

## Status

Accepted, 2026-12-16. Part of the v0.2 revamp (milestone v0.2.0, epics E7 and E10). Records design decision D4.

## Context

v0.1.17 has about 326 distinct error codes and 72 `new Stop(` sites in the engine. Many refusals come from heuristics, not from precise checks:

- About 30 fix commits address regex classifier false positives: one-way door, red-on-base, and `BASE_REGRESSION_BROKEN` on a requested behaviour change (audit §2.5 and §3). Under mission-wide fail-fast (F10) each one ends the mission.
- Literals the planner never saw are still enforced. ALL_CAPS names from ticket prose become mandatory literals. In live run 2 this caused 8 of 9 refusals (F29).
- Hedge regexes refuse legitimate requirements such as "serve stale data if upstream is down" (F30).
- Each planner refusal costs one of 8 turns, and running out of turns is fatal (F21).
- The same rule is encoded separately in plan-check, measure, spawn-gate, the engine and the reviewer prompt, so agents disagree on one contract (audit §3, about 15 commits).
- Gate strength depends on machine load. The mutant count and red-check timeout come from verify time measured while workers run.

## Decision

- A check may refuse work only if it is precise. Precise means an invariant, a signed receipt, or a failing test.
- Hard invariants refuse: receipt integrity, coverage, conflicting footprints, unknown files, dependency cycles, tamper.
- Heuristic checks become advisories. These include contract word count, behaviour count, crowding, one-way-door heuristics, literal heuristics and hedge detection. An advisory warns, is recorded, and has its precision measured against later outcomes.
- D4: a heuristic may refuse again only if the ablation eval shows a precision of at least 95% on the live eval set.
- Every rule lives once, in a rule registry (`gates/rules.ts`). Plan-check, measure, spawn-gate, executor and reviewer prompt all read it.
- Gate strength is calibrated once per batch on an idle tree, never from timings taken under load.
- Mechanical results still override model judgement. This ADR narrows what refuses. It does not weaken any precise gate.

## Consequences

- Fewer false refusals reach the planner, so fewer turns are wasted.
- A heuristic that is wrong costs a logged warning instead of a run.
- Precision data from advisories shows which checks are worth keeping. Checks that are not load-bearing are removed one at a time against a fixed eval (design §2, principle 8).
- Some true problems that a heuristic used to catch now pass as warnings. Precise gates (tests, mutants, receipts, review) still catch them later.
- Moving a check from refuse to advise needs the ablation harness and the live eval (epic E12).

## Evidence

- Audit findings F21, F29 and F30, and [audit §2.5](../audit-2026-12-16-orchestration.md#25-verification-gates-that-make-runs-nondeterministic) (load-dependent gate strength, regex false positives).
- [Audit §3](../audit-2026-12-16-orchestration.md#3-recurring-failure-classes-from-147-fix-commits-and-live-runs-126): the "gate false positives" and "agents disagreeing on one contract" failure classes.
- [Audit §4](../audit-2026-12-16-orchestration.md#4-what-mature-systems-do-research-summary): Carlini notes the verifier must be nearly perfect. Anthropic's harness-design post removes harness parts one at a time against a fixed eval to find what is load-bearing.
- [Design §2](../revamp-v0.2-design.md#2-principles), principles 7 ("Heuristics advise; invariants refuse") and 8 ("Measure, then remove"), [§3.6](../revamp-v0.2-design.md#36-planner-supervisorplanner) (split refusals), [§3.8](../revamp-v0.2-design.md#38-task-executor-and-gates-supervisorexec-supervisorgates) (rule registry, calibrated gate strength), and [§4](../revamp-v0.2-design.md#4-decisions) decision D4.
