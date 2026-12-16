# Architecture decision records

These records fix the v0.2 architecture decisions in one place, so later patches do not drift back to v0.1 behaviour. Change a decision by writing a new ADR that supersedes the old one. Do not edit the decision of an accepted ADR in place.

| ADR | Title | Status |
|---|---|---|
| [0001](0001-event-log-source-of-truth.md) | The event log is the source of truth | Accepted |
| [0002](0002-reconciler-and-activities.md) | A level-triggered reconciler drives activities | Accepted |
| [0003](0003-merge-queue-review-before-merge.md) | A merge queue reviews before it merges | Accepted |
| [0004](0004-failure-scope-cone-default.md) | Failure scope is the dependency cone by default (D1) | Accepted |
| [0005](0005-heuristics-advise-invariants-refuse.md) | Heuristics advise; invariants refuse | Accepted |

## Sources

- **Audit**: [docs/audit-2026-12-16-orchestration.md](../audit-2026-12-16-orchestration.md), the planning and orchestration audit of v0.1.17 at `f35e7d1`. Its findings are numbered #1–#36. These ADRs cite them as F1–F36. Its [§4](../audit-2026-12-16-orchestration.md#4-what-mature-systems-do-research-summary) summarises the research on comparable systems.
- **Design**: [docs/revamp-v0.2-design.md](../revamp-v0.2-design.md), the v0.2 design. Its [§2](../revamp-v0.2-design.md#2-principles) lists the principles and [§4](../revamp-v0.2-design.md#4-decisions) the decisions D1–D4. A copy is in tracking issue [#2](https://github.com/anthonykewl20/cswarm-mod/issues/2).

## Format

Each ADR has these sections: Status, Context, Decision, Consequences, Evidence.
