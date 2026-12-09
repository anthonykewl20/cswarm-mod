# Changelog

All notable changes to cswarm-mod are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.11] - 2026-12-09

Production estimator instrumentation, a multi-repo $0 telemetry and eval harvester, and a $0 mechanical review gate. `skill_version` stays `0.1.0`, so the `budget-policy` hash and existing `ADMIT` receipts remain valid.

### Added

- **Turn-1 calibration fields in `outcomes.jsonl`:** each worker or fixer attempt now records `estimate_mode`, `admitted_initial_tokens`, `admitted_slice_bytes`, `turn1_actual_tokens`, `verify_duration_ms`, `need_context_category` and `file_extensions`. `need_context_category` comes from the shape of the specifier, never a path, and `file_extensions` lists extensions only, never file names. Every field is optional, so v0.1.10 rows still validate and read.
- **Turn-1 estimator accuracy in `analyze-telemetry`:** `inflation_ratio = admitted_initial_tokens / turn1_actual_tokens`, reported as p50, p95, min and max by estimate mode and primary extension. It flags `FALLBACK_OVERCONSERVATIVE` (with a safe bytes-per-token divisor) and `FALLBACK_UNDERESTIMATING`. Legacy rows report `ratio_samples: 0` and still pass `--strict`.
- **`npm run telemetry:harvest`** (`dist/harvest-telemetry.mjs`): finds cswarm telemetry in repos and `.swarm` backups (`--repo`, and `--scan-root` bounded by `--max-depth`; no symlinks, no dependency or build directories). It stages a deduplicated, anonymized corpus (`repo_<hash>` tags, hashed commit ids), `skill-creator` candidate suites and a cross-repo calibration report under `.eval-staging/`, with `0700` directories and `0600` files. Staged text is scrubbed, then re-checked by a leak verifier that quarantines what is left (`--strict` exits 1). A second harvest adds nothing, and `--ignore-candidate` makes a dismissal stick.
- **`npm run review:check`** (`dist/code-review-check.mjs`): a $0 mechanical review gate with a scorecard of at most 35 lines. It runs a static Mod and safety audit, then the build, both typechecks, strict validation of the plugin and the marketplace (0 errors, 0 warnings, 0 advice), Vitest, `claude plugin test`, the E2E smoke twice with equal digests, `npm pack --dry-run`, and a check that `git status` is unchanged.
- **`.claude/commands/code-review.md`:** the contributor review protocol (the mechanical gate, then a read-only Opus diff review). It is repo-local, the validator reports nothing for it, and it is not packaged.
- **E2E smoke:** `--repeat <N>` (equal scenario digests across runs from scratch), `--compact` (25 lines or fewer unless something fails), and `npm run test:e2e:idempotent`. New dry-run stages cover a `verify_cmd` over 450 characters, the turn-1 fields, `/swarm-reset` followed by a second mission, a two-repo harvest with leak quarantine, and the TUI geometry invariants.

### Changed

- The E2E smoke now removes model credentials and `CLAUDECODE` / `CLAUDE_CODE_*` from its environment, pins `TZ=UTC`, makes any `fetch` throw `UNEXPECTED_NETWORK_IN_DRY_RUN`, and always removes its sandbox and temp directories (unless `--keep-sandbox` is given).
- The secret and path scrubber moved to `supervisor/scrub.ts`, shared by `promote-failure-to-eval` and the harvester. It now also replaces any `/home/<u>`, `/Users/<u>` or `C:\Users\<u>` path and a bare `/tmp/`.
- `package.json` `"files"` names each shipped bundle, so the contributor-only `dist/code-review-check.mjs` stays out of the package.

### Fixed

- Wake-up prompts now wrap Markdown prose at 97 columns. The DONE headline could run past it, to 107 columns in the E2E run. Tables and code fences are left as they are.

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

[0.1.11]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.11
[0.1.10]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.10
