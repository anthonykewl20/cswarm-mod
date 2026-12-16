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
| #7 [E1.4] ADRs (+ design and audit docs) | #110 | 783d26f |
| #5 [E1.2] Typed error classes | #111 | 9fbd3a6 |
| #4 [E1.1] Shared status and transition tables | #112 | 61f1dfd |

End of wave 1 on `61f1dfd`: `npm run check` exit 0; `review:check` PASS 21/21 (vitest 2324).

### Wave 2 (#6 E1.3, #17 E3.1, #97 E12.8)
| Issue | PR | Merge commit |
|---|---|---|
| #6 E1.3 Event schema v2 | #113 | 06a805c |
| #17 E3.1 Activity abstraction | #114 | 04fe7a6 |
| #97 E12.8 Test hygiene (part 1) | this PR | — |

Epic E1 (#3) closed after #6.

## Decisions
- **W1-D1 (#5):** `MISSION_HASH_MISMATCH` is PREREQUISITE (a stale approval; the user re-approves).
  `RECEIPT_*_TAMPERED` and `INVALID_ANCHOR_HASH` stay INVARIANT: plan-check issue lists are not thrown
  errors, and planner refusals are always retried (design §3.6). The class governs only a thrown stop.
- **W1-D2 (#4):** NEEDS_USER is archivable: `/swarm-reset` archives it as NEEDS_USER, and a new `/approve`
  archives an unanswered NEEDS_USER board instead of failing with `ORPHANED_RUN`. The spawn gate and
  re-planning refuse BLOCKED and NEEDS_USER boards (`acceptsWork`).
- **W1-D3 (#4):** status lists written as chained `||` comparisons are not yet caught by the
  `review:check` scan; left for a later issue (follow-up noted on #4).
- **W2-D1 (#6):** a v1 event upgrades to v2 only with its log position (`seq`); the key depends on it.
  An invalid non-terminal event that cannot be rebuilt is dropped (logged); a terminal one still throws.
- **W2-D2 (#17):** USAGE_WINDOW is never retried by an activity, whatever the policy says; it returns
  with `resetAt`. The error-code completeness scan now recurses into `supervisor/` and `shared/` subfolders.
- **W2-D3 (#97):** prose pins are held by an exact-count ratchet (`spec/prose-assertion-baseline.json`);
  the remaining ~1,000 pins and the fix-ID test names moved to a follow-up sub-issue under #89.
