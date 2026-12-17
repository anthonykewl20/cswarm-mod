---
name: board-orchestration
description: Pack admitted cswarm tasks into conflict-free waves, write .swarm/board.json and render the execution plan, with zero model tokens. Used by the cswarm orchestrator only.
disable-model-invocation: true
user-invocable: false
---

# Board orchestration

Never order waves by hand. A deterministic script checks the plan and packs it.

## Run

1. Write every admitted task to `.swarm/tasks.json` as `{ "tasks": [...] }`. Each task has `task_id` (a slug), a human-readable `title` (5..90 chars), `tier`, `read_only_refs`, `edit_targets`, `exclusive_resources` (optional), `depends_on`, `satisfies_outcomes`, `produces_proofs`, `contract`, `verify_cmd` and `receipt_hash`. Give each Sonnet task `task_mode` (`feature` | `bugfix` | `refactor` | `wiring`, default `feature`) and `test_seam`: one line of at most 160 chars naming the public interface its tests cross (exported API, CLI, endpoint, package boundary). A `wiring` task proves itself with build or typecheck.
2. Run: `node "${CLAUDE_SKILL_DIR}/scripts/plan-waves.mjs" --tasks .swarm/tasks.json --board .swarm/board.json --out .swarm/execution-plan.md --max-per-wave 3`
3. Exit 0: the board, `.swarm/task-packets.json` and the plan are written. Exit 1: read `error.details`, fix every issue, run again. Exit 2: bad flags.

## What it refuses

- **Receipts.** Each task needs a valid `ADMIT` receipt in `.swarm/receipts/`. Its HMAC must verify, and its policy, base commit and manifest must all match. Codes: `MISSING_RECEIPT`, `RECEIPT_NOT_ADMITTED`, `INVALID_RECEIPT_SIGNATURE`, `STALE_POLICY_HASH`, `STALE_RECEIPT_COMMIT`, `MANIFEST_RECEIPT_MISMATCH`, `RECEIPT_SPEC_CARD_TAMPERED` (card edited after measuring; pre-0.1.16 receipts are `INVALID_RECEIPT`). Stale codes: re-measure with task-budgeting. Packets are signed to their receipts, mission and plan generation in `.swarm/plan-binding.json` (the previous generation's pair is kept as `.prev` until the board write lands); a tamper code stops the run: `/swarm-reset` and re-plan. Boards planned before this binding need `/swarm-reset`.
- **Anchor.** `anchor_hash` must be the SHA-256 of the canonical anchor (`INVALID_ANCHOR_HASH`).
- **Coverage.** Every `OC-*` must be satisfied by at least one task. Every `PR-*` must be produced by a task, or listed in the board's `wave_proof_gates`. Unknown ids are refused (`UNCOVERED_OUTCOMES`, `UNCOVERED_PROOFS`, `UNKNOWN_OUTCOME_OR_PROOF_ID`).
- **Graph.** `depends_on` ids must exist (`UNKNOWN_DEPENDENCY_ID`) and form no cycle (`DEPENDENCY_CYCLE` gives the exact path). Every `assumed_upstream_creations` file must be an edit target of a transitive dependency (`UNPRODUCED_UPSTREAM_CREATION`).

- **Plan check** (v0.1.16, $0). Each task's `spec_card` keeps every mission literal verbatim, gives threshold logic on_point/off_point rows, ends `error_partition` with an `otherwise:` rule, names a `seam_contract` `{"upstream_files":["<repo path>"],"invariant":"<one line>"}` (the dependency's edited files it relies on, and that contract) when it builds on a dependency's files, and says `one_way` for money, schema, auth, public-export, destructive or deploy files (`PLAN_CHECK_*`). A plan with no `spec_card` skips it.

## Chief-of-Staff Root-Cause Clustering

Start from the $0 pre-planner digest (`supervisor-cli plan-prep`): its literals, core files and one-way doors go into each task's `spec_card`. Before replanning or fixing, cluster the failures and findings by shared root cause: the same literal, seam, upstream export or missing boundary row. Fix the root once, in the task that owns it. Then prefer a rule over a reminder: `supervisor-cli mine-lints` proposes `verify/agent-lint.json` rules, so the class cannot recur.

## How waves are packed

Paths are normalized and `:start-end` ranges stripped before comparing. Two tasks never share a wave when:
- both edit the same file;
- one edits a file the other reads, even a slice of it;
- both claim the same `exclusive_resources` entry (or one claims a path the other edits).

A task runs only after every task it depends on has merged in an earlier wave. Ready tasks fill each wave in `task_id` order, up to 3 per wave.

## Closure gates, every wave, in order

1. `reviewer-w<N>` on `claude-opus-5-5`, starting from a fresh context with no history. It gives two unblended verdicts: `spec_verdict` (every `OC-*`, `INV-*`, `PR-*` id, via the Outcome Audit Matrix) and `standards_verdict` with `standards_findings` (tests only at `test_seam`, no internal mocks or tautological tests, no pass-through bloat). The wave passes only when both are `PASS` and every proof passed; either failing starts a silent fix cycle (at most 2 reviews).
2. The deterministic merge & proof gate: `merge_cmd`, then that wave's `PR-*` proofs.

Wave N's worker contexts retire only after both gates pass. Later waves start with fresh workers and a receipt refresh.
