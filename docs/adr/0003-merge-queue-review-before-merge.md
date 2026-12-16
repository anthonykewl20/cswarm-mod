# ADR-0003: A merge queue reviews before it merges

## Status

Accepted, 2026-12-16. Part of the v0.2 revamp (milestone v0.2.0, epic E6). Records design decision D3.

## Context

In v0.1.17 a wave's work merges onto `swarm/<id>` before the Opus review runs. `finalizeWaveStagingHead` only reads HEAD. When the review fails, unreviewed work stays on the deliverable branch, its tasks read DONE, and a re-run refuses because it "kept verified work". The README says fixes run "before the wave merges", which is not what the code does (F13). A wave gets two review cycles, and an integration-gate failure uses one of them (F14). A review failure blocks the whole wave. The design also notes that the reviewer sees a cumulative diff of up to 160 KB ([design §3.9](../revamp-v0.2-design.md#39-merge-queue-supervisormergeq)).

## Decision

- Each task's gated branch enters a merge queue.
- The queue stacks up to G entries speculatively on `swarm/<milestone>`. G adapts to results.
- On the stack it runs the integration gate, then the Opus review scoped to that group's diff with a milestone digest.
- When both pass, the queue fast-forwards `swarm/<milestone>`.
- When either fails, the queue bisects the group, ejects the culprit to its task's retry ladder with the log, and rebuilds the entries behind it.
- Invariant: `swarm/<milestone>` holds only reviewed, gated commits. This is checked on every fast-forward.
- cswarm never pushes or merges into the user's base branch. The user merges `swarm/<milestone>` (D3).

## Consequences

- The deliverable branch never holds unreviewed work.
- A review failure costs one task a retry, not the wave.
- Verified work is not discarded. It waits in the queue.
- Review runs per group, so the reviewer sees a smaller diff.
- Bisecting costs extra gate and review runs when a group fails. The adaptive group size keeps that cost low after failures.
- The fixed limit of two review cycles per wave goes away. Retries are budgeted per task instead.

## Evidence

- Audit findings F13 and F14. The [design's traceability table](../revamp-v0.2-design.md#5-traceability-audit-finding--epic) also maps "proofs mutating `_staging`", "unmerged-state verification" and "160 KB review diff" to this epic.
- [Audit §4](../audit-2026-12-16-orchestration.md#4-what-mature-systems-do-research-summary): Uber SubmitQueue raised main-branch green from 52% to about 100% with speculative stacking. Zuul grows its window by 1 per success and halves it per failure. Bors bisects a failing batch. GitHub merge queue works the same way. Counter-example: Gas Town stopped gating main under a backlog of 160 and lost attribution, so the queue keeps gating.
- [Design §2](../revamp-v0.2-design.md#2-principles), principle 6 ("Review before merge, through a merge queue"), [§3.9](../revamp-v0.2-design.md#39-merge-queue-supervisormergeq) for the merge queue, and [§4](../revamp-v0.2-design.md#4-decisions) decision D3.
