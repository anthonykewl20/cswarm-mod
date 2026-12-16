# v0.2.0 revamp: progress

Milestone: **v0.2.0 — Long-horizon revamp** (GitHub milestone 1) · Tracking: #2 · Integration branch: `revamp/v0.2`.
GitHub issue state is the source of truth; this file records waves, PRs and decisions.

## Process
- Ready set: an open sub-issue whose own blocked-by issues are closed; with no blockers of its own, every
  epic its parent epic is blocked by must be closed.
- Each issue: implementer subagent in an isolated worktree → fresh reviewer subagent (issue + diff) →
  fixes → PR into `revamp/v0.2` titled `[E<x.y>] <title>` → squash-merge → close the issue with the merge commit.
- `npm run review:check` runs one at a time: the e2e smoke uses the fixed `/tmp/swarm-sandbox`, so
  parallel runs collide.

## Waves

### Wave 1 (E1: #4, #5, #7)
| Issue | PR | Merge commit |
|---|---|---|
| #7 [E1.4] ADRs (+ design and audit docs) | | |
| #4 [E1.1] Shared status and transition tables | | |
| #5 [E1.2] Typed error classes | | |

## Decisions
- **W1-D1 (#5):** `MISSION_HASH_MISMATCH` is PREREQUISITE (a stale approval; the user re-approves).
  `RECEIPT_*_TAMPERED` and `INVALID_ANCHOR_HASH` stay INVARIANT: plan-check issue lists are not thrown
  errors, and planner refusals are always retried (design §3.6). The class governs only a thrown stop.
- **W1-D2 (#4):** NEEDS_USER is archivable: `/swarm-reset` archives it as NEEDS_USER, and a new `/approve`
  archives an unanswered NEEDS_USER board instead of failing with `ORPHANED_RUN`. The spawn gate and
  re-planning refuse BLOCKED and NEEDS_USER boards (`acceptsWork`).
- **W1-D3 (#4):** status lists written as chained `||` comparisons are not yet caught by the
  `review:check` scan; left for a later issue (follow-up noted on #4).
