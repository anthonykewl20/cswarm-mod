# Changelog

All notable changes to cswarm-mod are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.10] - 2026-12-09

First public release. The version is below 1.0.0, so under Semantic Versioning the public API is not yet stable and a minor release may include breaking changes.

### Added

- **Main Chat governance:** Main Chat is limited to an allowlist (`AskUserQuestion`, `Skill`, `ToolSearch` and the `mcp__cswarm-mod__*` tools). The `intent-triage` skill picks one of five modes: `DISCUSSION`, `CODEBASE_QA`, `UNDERSPECIFIED_CHANGE`, `CLEAR_EXECUTION` or `HYBRID`. A proposal edited after it was made is marked `STALE_ON_EDIT` and cannot be approved.
- **Deterministic admission and planning:** `measure-task` admits a task with an HMAC-SHA256-signed `ADMIT` receipt or returns `MUST_SPLIT`, using exact `count_tokens` when `ANTHROPIC_API_KEY` is set and a deterministic `pessimistic_fallback` otherwise. `plan-waves` packs admitted tasks into a dependency DAG of waves of 3 or fewer, with full `OC-*`/`PR-*` coverage. Receipts are refreshed at the staging head before each wave.
- **Isolation and prompt caching:** each worker runs in its own git worktree under `.swarm/wt/`, behind a `SpawnGate` that checks the receipt, policy hash, staging commit, manifest, model and tools. All orchestrator, worker and reviewer children share one git-free working directory, `.swarm/cache/agent-cwd`, so their prompt prefixes can be cached.
- **2-stage token circuit breaker:** the soft cap locks mutating tools and allows one wrap-up turn, and the hard cap aborts the run (`HARD_CAPPED`).
- **Wave review:** a fresh Opus reviewer with no prior history checks each wave's outcome matrix, with up to 2 silent fix cycles before the wave merges into `swarm/<mission_id>`.
- **Dashboard:** a reactive JSX pane (72x22, text kept to 64 columns) with two tabs, Progress and Tokens, plus a status line. The token ledger closes aborted agents' rows as `PARTIAL_ON_ABORT`.
- **Six zero-token slash commands:** `/swarm <goal>`, `/approve`, `/swarm-status`, `/swarm-tokens`, `/swarm-abort` and `/swarm-reset`. `/swarm-reset` refuses while a run is live (the supervisor's `reset` answers `SWARM_ALREADY_RUNNING` for a live supervisor PID), and `/swarm-abort` saves uncommitted worker edits as `.swarm/logs/<task_id>.partial.diff`.
- **$0 telemetry and evals:** `analyze-telemetry` proposes budget-policy diffs from `.swarm/telemetry/outcomes.jsonl`, and `promote-failure-to-eval` turns failed attempts into secret-scrubbed eval candidates. Neither calls a model.
- An offline end-to-end smoke test (`npm run test:e2e`) that makes zero model calls.

[0.1.10]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.10
