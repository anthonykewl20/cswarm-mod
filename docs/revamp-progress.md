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
| #97 E12.8 Test hygiene (part 1) | #116 | fb77804 |

Epic E1 (#3) closed after #6. Split: #115 (E12.9, the remaining prose pins and fix-ID names).
End of wave 2 on fb77804: npm run check exit 0; review:check PASS 22/22 (vitest 2375) on the second run;
the first run failed one wall-clock assertion (phase16-hermetic-bridge 5-6, 8.3s > 7s at load ~28), which passes alone in 3.3s.

### Wave 3 (ready: #9, #18, #21, #24, #31, #36, #81, #90, #115)
Batches by non-overlapping files: A = #9, #18, #24; then #81, #90; then #21, #36, #31 (after #24: shared
worktree-manager.ts / measure-task.ts); #115 parts last.
| Issue | PR | Merge commit |
|---|---|---|
| (gate) hermetic-bridge 5-6 wall-clock flake | #117 | ab8022f |
| #18 E3.2 Agent activity | #118 | eda1293 |
| #9 E2.1 Event log | #119 | 51b12e3 |
| (gate) event-log rotation sweep fsync timeout | #120 | 69e38fd |
| #24 E10.1 Rule registry | #121 | 7fcac14 |
| (gate) F9 SIGTERM race with Node startup | #122 | 311b2fa |
| #81 E9.1 Event intake hardening | #123 | f3bf88d |
| (gate) event-log spec disk latency (no-op flush, 30 s file timeout) | #124 | 380c47e |
| #90 E12.1 Seeded chaos transport | #125 | 1858f15 |
| #115 E12.9 Prose-pin migration, batch a (split: #126–#130 batches b–f) | #132 | abd4776 |
| #36 E11.3 count_tokens retry, measurement mode pinned (follow-up #131) | #133 | cdc3f0d |
| (gate) phase8 warm-up release measured from the leader's end | #134 | 33d12a9 |
| #126 E12.9b Prose-pin migration, batch b | #136 | 19dab82 |
| #128 E12.9d Prose-pin migration, batch d | #137 | 032ec2c |
| #21 E3.5 Git activities (follow-up #135) | #138 | b0a1b14 |
| #127 E12.9c Prose-pin migration, batch c | #141 | 1dc269f |
| #31 E10.8 Per-worktree dependency caches (split: #139 Vite cacheDir, #140 read-only links) | #142 | 4bf634b |
| #129 E12.9e Prose-pin migration, batch e (carried over, landed after the gate run) | #143 | ab69909 |

End of wave 3 on 4bf634b: `npm run check` exit 0 (vitest 2469); `review:check` PASS 23/23 (vitest 2469). No epic complete.
Splits in wave 3: #115 → #126–#130; #36 → #131; #21 → #135; #31 → #139, #140.

### Wave 4 (ready: #10, #11, #19, #20, #25, #30, #34, #61, #84, #103, #130, #131, #135, #139, #140)
Batches by non-overlapping files:
- 4A: #10, #11, #25 (kernel projection and journal, gate interface)
- 4B: #19, #20, #30 (transport retry, usage pause, advisories)
- 4C: #135, #139, #84
- 4D: #140, #34, #103
- 4E: #131, #61, #130
| Issue | PR | Merge commit |
|---|---|---|
| #11 | #145 | f579564 |
| #25 | #146 | 1bbf347 |
| #10 | #148 | 9186fff |
| #20 | #149 | ca30fcc |
| #19 | #151 | 67334b0 |
| #30 | #152 | 5034f61 |
| #139 | #153 | 5f0f5bd |
| #84 | #154 | f673df4 |
| (gate) partial-diff racy index copy | #155 | c4326e5 |
| #135 | #156 | f28e22f |
| #34 | #157 | 4d0473b |
| #130 | #158 | 5704248 |
| #103 | #159 | 5ab8e21 |
| #140 | #160 | fb7e6da |
| #131 | #161 | 8841159 |
| #150 | #163 | ca5720e |
| #61 | #164 | 39a1972 |
| #162 | #165 | 3b4536d |
| #147 | #166 | 585522f |

End of wave 4 on 585522f: `npm run check` exit 0 (vitest 2682); `review:check` PASS 23/23. No epic complete (E3 #16 waits on #22).

### Wave 5 (ready: #12, #14, #15, #22, #26, #27, #28, #35, #37, #39, #62, #63, #72, #99)

| Issue | PR | Merge commit |
|---|---|---|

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
- **W3-D1 (#18):** the enforced agent deadline is the same `AGENT_CLOCK_BUDGET_SEC` as the footer, but it budgets
  model wall-clock: the clock pauses while a cswarm tool call (verify etc., each with its own timeout) is in flight.
  An activity stop (ACTIVITY_TIMEOUT/IDLE) ends the task FAILED and re-runnable, never ABORTED (which stays a user abort).
- **W3-D2 (gates):** under sustained load (average 20–40), timing-only failures in the unit suite get fixed in their own
  PR, never retried away. Each fix waits on a real readiness signal or removes I/O that the test doesn't cover. Timeouts
  are raised only where no assertion is about time. Every such fix is mutation-checked so it still catches its bug.
- **W3-D3 (#24):** `PROOF_ARTIFACT_SCOPE` is a `grant` rule (`proof-artifact-scope`) read by the in-session write
  check; the spawn gate picks up the registry through `planCheckTask`, so `spawn-gate.ts` itself is unchanged.
- **W3-D4 (#36):** a persistent count_tokens outage is `UNKNOWN_RETRY` (TRANSIENT). It becomes a FAILED stop that `--rerun-failed` can resume at the wave boundary; a thrown Stop inside a worker keeps its code. 400/malformed → `EXACT_COUNT_REJECTED` (TASK_FAULT); 401/403 → `EXACT_COUNT_UNAVAILABLE` (PREREQUISITE). The board stores `measurement_mode`, and a run in a different mode is refused. A review-phase outage is not yet re-runnable; that is #131.
- **W3-D5 (#115):** split into batches by file (#115 a, #126–#129 b–e, #130 f holds the below-300 target). A prose pin stays only where the wording is the contract, with a `prose-pin-ok` reason.
- **W3-D6 (#21):** the hot path is split. #21 makes the per-worker git calls async activities: worktree setup, cleanup and discard, the merge, the verify restore, changed paths and mid-wave red-check worktrees.
  - Each call has a timeout and a process-group kill. A held `*.lock` is retried with backoff; a timeout is never retried.
  - Async `git worktree` commands are serialized per repo (the commondir race). A failed command doesn't block the queue.
  - The remaining sync call sites are #135.
  - The sibling warm-up window opens when the leader's request is sent (`leaderStarted`), not when its setup starts. Async git setup had started the timer too early.
- **W3-D7 (#31):** only per-project write caches are isolated per worktree: `CACHE_DIR` (find-cache-dir) and `VITEST_FS_MODULE_CACHE_PATH`. They live under `.git/worktrees/<name>/cswarm-cache` (mode 0700) and go with the worktree.
  - Global caches (`XDG_CACHE_HOME`, npm, yarn and composer, `HOME`) stay shared. Overriding them hid Playwright browsers and the npx cache.
  - Split out: #139 (Vite and Vitest `cacheDir`) and #140 (read-only linked dependency dirs; Linux has no `lchmod`, and the user's real `node_modules` must not change).
- **W3-D8 (wave boundary):** prose-pin batches #129 (e) and #130 (f) are split follow-ups of #115, carried into wave 4. Wave 3 closes on its original ready set.
- **W4-D1 (#30 split):** precision telemetry, `supervisor-cli stats` and reviewer-prompt advisories moved to #147 (blocked by #30, #19); about 10 files in all. #30 keeps only the three heuristics as advisories. Quoted mission literals still refuse (`plan-prep.ts` `QUOTED`); heuristic ones become advisories.
- **W4-D2 (#135 split):** the issue already planned two PRs. #135 keeps `worktree-manager.ts` and `board-store.ts`. The other modules (`support.ts`, `transport.ts`, `verify-ledger.ts`, `cli.ts`) are #150, blocked by #135 and #19.
- **W4-D3 (#34 kept whole at 8 files):** raising `maxTurns` to 40/16 would have pushed the turn-derived reserve above the soft cap, so the reserve rule had to move off `maxTurns` (schemas, measure-task, analyze-telemetry). It is one behaviour, so it lands as one PR. The reserve stays at 73,152 (Sonnet) and 20,192 (Haiku), so admission numbers do not change.
- **W4-D4 (#140 detect-and-refuse):** worker worktrees cannot make the linked dependency dirs read-only without privileges, so a write into them is detected (`DEPENDENCY_DIR_WRITE`, TASK_FAULT, re-runnable) rather than prevented. Deep in-place rewrites and the pnpm store are documented blind spots.
- **W4-D5 (#150 → #162):** the swarm-engine `support.git()` write calls stayed sync, because #131 was editing that file. They were filed as #162 (E3.5d), blocked by #150.
