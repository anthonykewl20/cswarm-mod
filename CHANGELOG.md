# Changelog

All notable changes to cswarm-mod are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.12] - 2026-12-10

Production craft, verify compaction, repo lessons and polyglot calibration. `skill_version` stays `0.1.0` and `budget-policy.json` is byte-for-byte unchanged, so the policy hash (`9da97320…651a5b`) and every v0.1.10 / v0.1.11 `ADMIT` receipt remain valid.

### Added

- **`FEAT-30` hidden `engineering-craft` skill** (`disable-model-invocation: true`, `user-invocable: false`; 27 lines, 4 evals). Main Chat spends 0 tokens on it. The supervisor reads it once and appends it to the static system prompt of Sonnet coders, fixers and the Opus reviewer, so it stays inside the cached prefix. It covers deep modules and the deletion test, testing only at the agreed `test_seam`, red-green slices, independent expected values, mocking only external boundaries, and a zero-filler output contract. The deep-module, seam, TDD and dual-axis review ideas draw on the MIT-licensed [`mattpocock/skills`](https://github.com/mattpocock/skills).
- **`task_mode` and `test_seam` on task packets:** `task_mode` is `feature` (the default), `bugfix`, `refactor` or `wiring`; `test_seam` is one line of at most 160 characters. Both are optional, are outside the budget manifest (receipts ignore them), reach the Sonnet worker as a `MODE: ... | TEST_SEAM: ...` line counted in `WORKER_HEADER_MAX_CHARS`, and carry over to fix tasks and wave re-plans.
- **Dual-axis review:** the reviewer packet gains `spec_verdict`, `standards_verdict` and `standards_findings`, and a standards fix may cite `STD-<n>`. A wave passes only when both axes and every mechanical `OC-*`/`INV-*`/`PR-*` check are `PASS`, so neither axis can mask the other. A failed proof forces `spec_verdict` to `FAIL`. Packets without the axes still parse but never pass.
- **Mechanical anti-slacking checks** (`supervisor/anti-slack.ts`, 0 tokens):
  - `UNVERIFIED_FINAL_EDIT`: the worker edited after its last passing `run_verify`, so the gate verifies the final bytes itself. A failure is charged to the edit, and a pass is logged in the board's decisions.
  - `VACUOUS_VERIFY_NO_TESTS`: a test runner (Vitest, Jest, Mocha, `node --test`, pytest, unittest, Go, Cargo, .NET, Maven/Gradle, RSpec, PHPUnit, ...) exited 0 but ran no test. This never applies to `wiring` tasks, and a `go test ./...` run where any package ran tests is not vacuous. `run_verify` says so, and the run never counts as passing.
  - `UNFINISHED_STUB_MARKER`: lines added to the edit targets carry `TODO:`, `FIXME:`, `XXX:` or a "not implemented" stub. Test description lines are skipped, and the check is waived only when the anchor or the mission constraints explicitly allow placeholders.

- **`FEAT-31` `run_verify` compaction:** every run spills 100% of its raw output to `.swarm/logs/verify-<agent_run_id>-<seq>.log` (`0600`). The model gets a compact answer instead: ANSI codes, `\r` spinner overwrites and progress bars are stripped, and framework stack frames (`node_modules/`, `vendor/`, `pkg/mod/`, `site-packages/`, `node:internal/*`) fold into `... (<N> internal frames omitted)`. A pass is a one-line receipt of at most 160 bytes (`EXIT 0 (<ms>ms) | <runner summary> | raw_log: ...`). A failure is a digest of at most 1,000 bytes (hard cap 2,000): the `EXIT <code>` line, then the prioritized diagnostics (failure headers, compiler errors, assertions, repo-local frames), then the cleaned tail. The vacuous-run check still reads the raw log.
- **`FEAT-31` duplicate-read guard:** each agent session keeps a `read_slice` ledger (path to mutation epoch and merged line ranges; a whole-file read covers every line). A re-read the ledger already covers returns `ALREADY_IN_CONTEXT: <path>:<start>-<end> is unchanged since your earlier read in this session. Use the slice already in context.` and costs nothing. A successful `surgical_edit` or `write_target` bumps the epoch and clears the ranges. `read_staging_slice` shares the guard.
- **`FEAT-32` repo lessons (`supervisor/lessons-store.ts`):** `.swarm/lessons.jsonl` (`0600`, lockfile, atomic rewrite) records lessons at $0 from anti-slack stops, verify failures, `NEED_CONTEXT` escalations and failed review axes (spec ids and `STD-<n>` findings). Each lesson is keyed by a signature (`L-` + 8 hex of its sha256), deduplicated into an occurrence count, scrubbed and cut to a 140-character rule, and tagged with at most 6 file extensions. `/swarm-reset` keeps the file.
- **`FEAT-32` `<REPO_LESSONS>` injection:** once per wave the supervisor snapshots the best 6 lessons for the wave's extensions (overlap, then occurrences, then recency, then id), at most 700 bytes / 350 tokens. It injects that one block right after `MISSION` + `OUTCOME_ANCHOR` for the orchestrator (initial plan and wave re-plan), Sonnet workers and fixers, and the reviewer. Haiku never gets it, and an empty store adds nothing. The Sonnet worker's worst-case header budget includes the full block, so `measure-task` never underestimates. The store is checked on read as strictly as on write: a rule must be one normalized line with no `<` or `>`, rules are re-normalized when rendered, the prompt builders accept only `- [TRIGGER xN] rule` lines between the two tags, and a `.swarm/lessons.jsonl` tracked by git is never injected.
- **`FEAT-32` lessons harvest:** `telemetry:harvest` also finds `lessons.jsonl` in repos and `.swarm` backups (a repo with only lessons counts as a source). It scrubs each lesson, quarantines anything the leak verifier still flags (`--strict` exits 1), and merges by signature into `.eval-staging/corpus/lessons.merged.jsonl` (`0600`, `repo_tags`, no mission ids). The manifest records occurrences already merged per source lesson, so a second harvest, or a backup of the same `.swarm`, adds nothing.
- **`FEAT-33` config-aware import calibration:** `measure-task`'s unlisted-import scan reads the repo's config once per measurement: `tsconfig.json` / `jsconfig.json` (JSONC, at most one local `extends`, `baseUrl` and `paths` wildcards), `composer.json` PSR-4 (`autoload` and `autoload-dev`; plain, aliased and grouped `use`; PHP `#` comments), and `go.mod` module packages. A repo with none of them is a no-op.
- **`FEAT-33` worktree toolchain:** staging and worker worktrees symlink `node_modules` / `vendor` from the repo root when it has them, the worktree does not, and git does not track them. `/node_modules` and `/vendor` go into the worktree's `info/exclude` under one idempotent `# cswarm-worktree-deps` block, and teardown unlinks the symlinks (lstat, then unlink) before removing the worktree. `run_verify`, the gate's re-verify and wave proofs put `<wt>/node_modules/.bin`, `<root>/node_modules/.bin`, `<wt>/vendor/bin` and `<root>/vendor/bin` first on `PATH`.

### Changed

- **`FEAT-31` effort routing:** workers and agents now pass an SDK `effort` per role: scout and Haiku `low`, Sonnet `high`, the Opus orchestrator `medium`, the Opus reviewer `high`. The policy's `thinking` fields are unchanged; the spawn gate checks them against a separate `policyThinking` pin.
- **`FEAT-31` zero-filler prompts:** the Sonnet system prompt is shorter, the orchestrator, worker, fixer and reviewer prompts forbid narration between tool calls and prose echoes of code, and `engineering-craft` ends with the compact receipt only.
- `run_verify` answers with the compact receipt or digest instead of `exit_code: N` plus an excerpt.
- `surgical_edit` / `write_target` refuse paths inside `node_modules/` or `vendor/`, both by spelling and by realpath, in the tool and in the `PreToolUse` hook.
- `code-review-check` accepts hidden skills whose description ends "Used by the cswarm supervisor only."
- E2E smoke: the two-wave run now checks that the wave-1 review miss becomes a lesson that only wave-2 prompts carry, compacts the real wave-2 gate log, and exports lessons in the harvest stage (equal digests under `--repeat 2`).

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

[0.1.12]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.12
[0.1.11]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.11
[0.1.10]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.10
