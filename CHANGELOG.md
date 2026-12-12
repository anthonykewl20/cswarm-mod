# Changelog

All notable changes to cswarm-mod are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.16] - 2026-12-11

Native Claude Code UX by default, plus real-repo GitHub and DevOps work from Main Chat: three `/swarm-mode` modes with `auto` as the default, a flat `propose_mission` plan with a Plan Preview in the Swarm panel, plain-language command replies, a $0 read-only `gh_read`, a hidden `github-devops` skill, a $0 workflow auditor and a scout hardened for large repos. Also TUI and doctor fixes from two live audits, and a rewritten README with SVGs rendered by the real pane renderer. Last, 100x verification: block and seam property models, a git-tracked `verify/ledger.tsv` with `/swarm-verify`, and strict assurance tiers in every wake-up. And the Michelin Kitchen orchestrator: a $0 plan scaffold, spec cards with a plan check, an in-loop agent lint, a post-wave seam check, first-pass-yield telemetry and a lint ratchet. `docs/assets/` is not in the npm package.

Release gate (offline, $0): `npm run review:check` passes 20/20 with 936 unit tests and 99 Mod tests, and strict plugin and marketplace validation reports 0 errors, 0 warnings and 0 advice. The E2E dry run makes 662 assertions per run (`--repeat 5` gives 5 equal digests `ea3f6d51747e05c4` over 3,310 assertions). The soak makes 3,235 assertions per run (`--repeat 2` digest `37400facbf583970`, 6,470 in total). The `npm pack` tarball `cswarm-mod-0.1.16.tgz` has 52 files (1,194,942 bytes packed, 4.9 MB unpacked). Every hermetic-bridge fix was mutation-checked (24 of 24 deliberate reverts make a test fail), so was every verification-hardening fix (9 of 9), every torture fix (13 of 13), every 100x-verification fix (each revert turns a test red) and every Michelin release proof (15 of 15, the `/swarm-verify lints` Mod test included). A live 180x48 tmux run covered the panel, a casual question, the `health-m26-grouped` request shape (refused with `PREFLIGHT_*`, nothing staged) and a valid 2-task batch (DONE, 2 merges on `swarm/<id>`, 75.4k tokens, orchestrator 4/6 turns).

### Michelin Kitchen orchestrator

The plan now carries the spec down to the worker, and the cheapest check catches a fault first. `tier-prompts.ts` and `budget-policy.json` are unchanged, the Sonnet spare stays at 350 tokens, and there are still exactly 9 slash commands.

- **Plan scaffold (`plan-prep`).** `node dist/supervisor-cli.mjs plan-prep --repo <path> [--mission <json-path | ->] [--json]` is $0 and runs in under 100 ms. It returns four things:
  - the mission's verbatim literals (quoted strings, `X-*` headers, `ALL_CAPS_CODES`, HTTP statuses, export names);
  - the import topology, with `package.json` `#subpath` maps, split into core (wave 1), seam and leaf files;
  - the one-way doors (money, schema, auth, public exports, destructive fs, production deploys);
  - the narrowing tools.

  The orchestrator gets the digest as `<PLAN_SCAFFOLD>` on turn 1, in the dynamic tail.
- **`spec_card`.** Every Sonnet candidate carries `{why, playbook, door_type, data_shape, verbatim_literals, boundary_matrix, error_partition, seam_contract?}`.
  - The worker gets it as a `<SPEC_CARD>` block, which holds the Spec-Matrix-First order and the Laziness Protocol.
  - `measure_task` counts it as a `spec_card` piece, and a card edited, added or removed after measurement is `RECEIPT_SPEC_CARD_TAMPERED` (the receipt's HMAC covers `spec_card_sha256`; `plan_waves`, the spawn gate and the engine's wave-boundary and NEED_CONTEXT re-measure all verify it, and a receipt without the field is `INVALID_RECEIPT`: re-measure).
  - `plan_waves` also signs a plan binding, `.swarm/plan-binding.json`. It holds one HMAC per task over the packet, the card, the receipt hash, the mission id and a `plan_generation` that the board stores and that only counts up.
    - Packets have one reader, `loadVerifiedPackets`, which checks every packet's receipt, binding, card and manifest on every read. The spawn gate, wave boundary, seam check, NEED_CONTEXT, fix cycle, review and report all use it.
    - Packets have one writer, `writeBoundPackets`. Every plan, re-plan and engine re-measure re-signs the binding under the next generation, and the binding names exactly the packets written.
    - A swapped receipt, an edited `title`, `depends_on` or `satisfies_outcomes`, a packet replayed from another mission or from before a re-plan, or a missing or extra binding entry is `MANIFEST_RECEIPT_MISMATCH`.
    - A tamper stops the run with `run /swarm-reset and re-plan`, because a BLOCKED board is never resumed.
    - A policy change between waves is no longer refused at the boundary. The boundary re-measures under the new policy, and admit still refuses a receipt measured under the old one.
    - **Known limit:** rolling back the whole `.swarm/` (board, packets and binding together) is not detected.
  - **Upgrade note:** a board planned on v0.1.15 or earlier, or with an older plan binding (no `plan_generation`), cannot be continued. Run `/swarm-reset` and plan it again.
  - Receipts gain up to 6 `assumptions` and 6 `friction_signals`. The reviewer gets the assumptions.
  - `two_way` cards run the worker at medium effort; `one_way`, gatefix and uncarded tasks run at high effort.
  - One-way tasks read `[ONE-WAY DOOR]` in the Plan Preview and the wake-up.
- **One-way door proof, per changed file.** Before a `one_way` task merges, each changed file is proven from its own type; there is no deny-list.
  - Tests, docs, `verify/**`, `.swarm/**`, whole-file deletions and comment-only JS edits need no proof. A JS edit is comment-only only when its changed lines have 0 mutation sites; a lone `/` (division or a regex literal) keeps the rest of its line as code.
  - A JS file (`.js .mjs .cjs .ts .mts .cts .jsx .tsx`) is proven by a passing block/seam model row that pins it, or by its own changed-line mutants (at least 1 tested, all killed or timed out; at least 1 real kill across the task), or, when none of its mutants was sampled (no mutable changed line, or, only when the mutation gate ran and stopped on the 12-mutant cap or the time budget with at least 1 real kill task-wide, a mutable one), by its revert mutant: restored to base, verify_cmd or a task-owned PR-* must fail. A check that timed out (the engine's timeout, or exit 124 from a wrapping `timeout`) or crashed (exit 126, 127, or 128 and above: a signal) never counts as detecting a revert mutant; any other exit from 1 to 125 is a real kill.
  - All other files (`package.json`, `*.sql`, YAML, `Dockerfile*`, `*.sh`, ...) need 0 waivers, 0 strict-audit findings on touched `.github` files, a clean agent-lint and every runnable task-owned PR-* exiting 0. That is the proof, alone or beside JS files: their revert mutant (restored to base, new files removed) still runs, and when nothing catches it the decisions log gets an `advisory:` note naming the check that would pin it. The JS files of the same task still need their own JS proof.
  - A task-owned PR-* must exit 0. It runs fenced: a write to an edit target or tracked file is restored and refused as a plan fault; untracked output is removed and noted.
  - `ONE_WAY_DOOR_UNPROVEN` and `ONE_WAY_DOOR_WAIVER_REFUSED` (a `cswarm-waive:` line, flagged when it predates the task) get one gatefix pass. Plan faults get none.
  - A JS file with mutable changed lines never rests on its revert mutant when the mutation gate did not run (a waived gate, a `grep` verify_cmd, 0 mutants tested): it stays `ONE_WAY_DOOR_UNPROVEN`. Its revert must also be detected by the test-runner verify_cmd, not by a PR-* alone.
- **Plan check.** `plan_waves`, the seam replan and the `SpawnGate` (as `PLAN_CHECK_FAILED`) refuse a carded plan with any of six codes: `PLAN_CHECK_DROPPED_LITERAL` (it names the near-miss paraphrase), `PLAN_CHECK_MISSING_BOUNDARIES`, `PLAN_CHECK_INCOMPLETE_ERROR_PARTITION`, `PLAN_CHECK_MISSING_SEAM`, `PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR` and `PLAN_CHECK_ONE_WAY_NEEDS_CHECK`. 3 or more literals each in the cards of 3 or more tasks is the non-blocking warning `PLAN_CHECK_SPRAYED_LITERALS`, returned in the `plan_waves` answer beside the written plan. Plans with no card pass unchanged.
- **In-loop agent lint.** `run_verify` fails on any of these findings, under 50 ms and with no shell:
  - `LINT_MISSING_SPEC_LITERAL`;
  - `LINT_TAUTOLOGICAL_TEST`;
  - `LINT_GOD_FILE_GROWTH`;
  - `LINT_RULE_<ID>`, from `verify/agent-lint.json` rules (`{ "rules": [{ "id", "forbid_regex"?, "require_regex_when"?: {"when","require"}, "max_file_lines"?, "paths"?, "message" }] }`);
  - `LINT_TSC`, the repo's own `tsc --noEmit` on the edit targets.

  The worker fixes the finding on turn 2 with no gatefix pass. `node dist/supervisor-cli.mjs lint --repo <path> [--base <ref>] [--literals-json <json-path>] [--allow-large-file] [--json]` runs the same lint on the working tree.
- **Post-wave seam check.** Wave N+1's `seam_contract` invariants are checked against the merged exports by name and arity.
  - A match costs one `seam check before wave N+1: ... hold (0 tokens)` line.
  - Drift runs a bounded `orch-w<N+1>-replan` (at most 3 turns) with the `SEAM_DRIFT` lines.
- **First-pass yield.** A task's final `outcomes.jsonl` row gains `first_pass_yield`, `rework_tokens`, `rework_ratio` and `fault_attribution` (`NONE`, `PLAN_OMISSION`, `MODEL_DRIFT`, `LINT_CAUGHT_IN_LOOP`). `report.html` gains a First-pass yield section.
- **Lint ratchet.** `node dist/supervisor-cli.mjs mine-lints --repo <path> [--json]` and `/swarm-verify lints` are read-only and never write a file. They propose `verify/agent-lint.json` rules from recurring faults in `outcomes.jsonl` and `.swarm/lessons.jsonl`. For example, a paraphrased-literal lesson becomes `literal-x-fee-cents`, which matches `X-Fee-Cents` but never `X-Escrow-Fee-Cents`.
- **Root-Cause Clustering.** The `board-orchestration` skill starts from the `plan-prep` digest and clusters failures by shared root before it replans. The `engineering-craft` skill fixes a shared root (literal, seam, export) once; it stays at 1,240 bytes.
- **Tests:** `spec/phase16-michelin-orchestrator.spec.ts` has 88 tests. Its 14 `release proof (a)`–`(f)` tests each turn red when their guarding production line is neutralised. There is also 1 new Mod test (`/swarm-verify lints`).

### 100x verification

A stateful block a worker changes now carries a property model and a git-tracked ledger row. Each tier names exactly what was shown, and a wake-up no longer says `N/N outcomes proven`.

- **Block and seam models.** While verification is on, a Sonnet task (not `wiring`) with a production source among its edit targets gets a `<verify-models>` block in its turn-1 task context (`tier-prompts.ts` is unchanged). For JS/TS it writes `verify/models/<block>.model.mjs`, a model that answers six questions: state (`initialStates`), transitions (`actions`), preconditions, postconditions, invariants and liveness. A block model that leaves one unanswered fails with `MODEL_SIX_QUESTIONS_INCOMPLETE`. `targetExports` names the real production exports, and every step calls them through `bind(exports)`; a model that never calls them is `SHADOW_MODEL_NO_TARGET_CALL`. Where two blocks hand off, a composed seam model (`seam: { blocks, handoffInvariant }`) goes through the same BFS. For other languages the worker is told to write a thin execFile JSON harness model or an honest `sampled` row (`test:anchor`).
- **Where models run.** The worker gate re-runs every block, seam and static row the task touched (`verify run <ids>`, synced in the worktree and committed with the task). A model failure stops the task with `PROPERTY_VIOLATED` and the shortest BFS counterexample on one line, for example `FAIL inv:conserves-cents · Steps: createEscrow(10000) -> settleEscrow(refund=2500)`, and the bounded `wN-<task>-gatefix` pass gets that trace with "fix the code, never weaken the model". After a wave merges into `_staging`, the post-merge integration gate re-runs every block, seam and static row on the merged tree as a `PROPERTY_MODELS` row in `integration_checks`. It fails only on a row that fails, is `BROKEN` or `STALE` there (never on a merely unsettled `NEVER_FAILED` or `NEVER_RUN` row), names each as `<id>: <code>`, and routes the wave fixer, with the counterexample, to the files those rows cover.
- **Strict tiers.**
  - `exhaustive`: the BFS completed (no state or depth bound hit, nothing left on the frontier), at least 2 states, 0 dead transitions (`VACUOUS_DEAD_TRANSITION`), and at least one planted production mutant made the model fail.
  - `bounded`: anything less. It reads `bounded (not a proof)` everywhere, and its liveness is `undecided_on_bounded`.
  - `sampled`: tests, with micro-mutation and red-on-base. A killed mutant or a red base run no longer upgrades a test to `bounded`.
  - `static_audit`, `waived` and `unverified`. `report.html`'s tier table gains an **Unverified** row.
- **Wake-ups by tier.** `Swarm finished <id>: 5/5 checks verified (3 exhaustive, 1 seam exhaustive, 1 static_audit).` only when every check passed at a proving tier; otherwise `Swarm finished <id>: 5/5 checks passed (2 exhaustive, 1 bounded (not a proof), 1 sampled, 1 static_audit · 0 waivers).` Waves and commits move to a `Run: 2 waves, 2 commits.` line. Without a tally the line reads `5/5 outcomes passed`.
- **Git-tracked verify ledger.** `verify/ledger.tsv` and `verify/models/*.model.mjs` are committed on `swarm/<mission_id>` with the code they cover. The ledger has 10 tab-separated columns (`property_id`, `kind`, `tier`, `status`, `covered_files`, `files_sha256`, `model_export`, `red_proven`, `mutants`, `updated_commit`) and at most 500 rows. It never holds a command: `model_export` is only `verify/models/<name>.model.mjs#<export>`, `static:workflow-audit` or `test:anchor`, and a shell metacharacter, `sh -c`, `node -e`, an absolute path or `..` is refused. `files_sha256` pins the covered files and the model file. While verification is on, workers may write these files besides their edit targets. The supervisor adds `verify/ledger.tsv merge=union` to `.git/info/attributes`, so parallel workers' rows merge line by line, and duplicate copies of one row are collapsed before the integration gate re-syncs them (a ledger-only commit on `_staging`).
- **`verify` CLI and `/swarm-verify`.** `node dist/supervisor-cli.mjs verify <status | cover [files...] | run [ids...] | mutate [ids...]> [--repo <path>] [--json]`, $0 and offline; `/swarm-verify [status | cover | run | mutate | lints]` (person-only, 0 tokens, `status` by default) runs it in the session repo. All 9 slash commands are Skill-blocked.
  - `status` (under 30 ms for 500 rows) gives each row `pass`, `STALE` (`the covered code changed after the last sync`), `BROKEN` (a missing model or covered file, or an unparsable ledger), `FAIL`, `NEVER_FAILED` (no planted mutant or base run ever made it fail), `NEVER_RUN` or `WAIVED`, then a tally line.
  - `cover` gives each changed (or named) file `COVERED (<ids>)` (every covering row passes now), `WAIVED (<reason>)`, `STALE (<ids>)`, `BROKEN (<ids>)` (also for every file when the ledger does not parse) or `NO RULE (<file>)`; exit 1 unless every file is COVERED or WAIVED.
  - Known limits (0.1.16): the constant-check detector reads one property deep (`s => s.used === s.used` passes it; the mutant kill is the backstop), and a kill is "the model failed on a later run" with no unmutated control run, so a model that cheats through global state can still earn `exhaustive`; a hand-typed `red_proven` on a row whose covered files have 0 mutable sites is not re-checked.
  - `run` re-checks models and static rows (`pass <id>. <kind>, <tier> (<N> states)` or `FAIL <id>. <code>: <counterexample>`) and syncs each row. Every passing model is re-mutated on every run (adaptive cap). The baseline and every mutant run in their own `node` process (`dist/verify-row-runner.mjs`), so ESM, CommonJS and `?query` helpers are re-read from disk each time and nothing accumulates in the caller. A run has a hard timeout: 30 s for the baseline (`FAIL <id>. VERIFY_MODEL_TIMEOUT: the model did not finish within 30000 ms`), and 10x the baseline time for a mutant (at least 2 s, at most 30 s); on timeout the process group is SIGKILLed, and the runner's own watchdog thread kills its group at the deadline plus 1 s even if the caller was SIGKILLed. A mutant that times out or crashes counts as killed only beside at least one real assertion kill (`<K> timed out (counted killed)`, `<C> crashed (counted killed)`, printed by `run` and `mutate`), and such a row stays `bounded`; with no real kill the row is `PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS`. The mutated file is restored in `finally`, and `.cswarm-mutant-backup.<pid>` (git-ignored, written before each mutant, with the original and mutant sha-256) lets the next `run` or `mutate` restore a file left mutated by a killed run, only while the file still holds that mutant (`restored <file> from an interrupted mutant run`); a file edited since is left as is, with a one-line warning and the backup kept as `.stale`; a backup whose run is still alive is skipped, and a backup naming no file in the repo is `BROKEN .cswarm-mutant-backup.<pid>: ...`, exit 1. Ctrl-C or SIGTERM during `run` or `mutate` kills the runners, restores the file, releases the lock and exits 130 or 143. One `run` or `mutate` per tree: each takes `.cswarm-verify.lock` (git-ignored, created exclusively, holding its pid and start time); a second one waits up to 35 s (`CSWARM_VERIFY_LOCK_WAIT_MS`), then exits 1 with `BROKEN VERIFY_LOCKED: another verify run (pid N) holds .cswarm-verify.lock ...`, never running unlocked; a lock whose pid is dead is broken with a one-line warning; while a live run holds it, `status` and `cover` say `VERIFY_LOCKED` and exit 1, never `pass` or `COVERED`. A covered file whose detected mutants all crashed or timed out (crash-only, including a runner that died without a result) fails the row `SURVIVING_MODEL_MUTANT`, so it is never `COVERED`; `mutate` on a `NEVER_FAILED` row prints that status and exits 1. Each covered file with sites gets at least 1 sampled mutant (cap = the larger of the adaptive cap and the number of such files), and a file with no kill gets up to 3 distinct sites until one is detected (`verify mutate` reports `cap <N> + <R> retries`), and a row earns `exhaustive` only when its BFS is complete and every one of its mutable sites was killed (a capped sample, 0 sites or a skipped slow suite is `bounded`). New codes: `SURVIVING_MODEL_MUTANT` (a row claiming `exhaustive` with a surviving mutant, or a covered file none of whose mutants the model detected: `no mutant of <file> was detected by the model`), `VACUOUS_CONSTANT_CHECK` (a constant-true invariant or postcondition, or a model that checks nothing) and `PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS` (0 mutants made the model fail). A missing, directory or symlinked covered file is `BROKEN (missing covered file: <path>)`. `test:anchor` rows run only in the swarm verify gate. The gate tells the worker to strengthen the model for these three codes, and to fix the code only for a genuine `PROPERTY_VIOLATED`.
  - Known limit (0.1.16): a covered file whose every mutable site is an equivalent mutant can never be detected and fails the row `SURVIVING_MODEL_MUTANT`; drop that file from the row's `covered_files`.
  - `mutate` records `mutants=<killed>/<tested>/<total_sites>` and judges the row with the same verdict as `run`, but never raises it: a `FAIL`, `NEVER_RUN`, `STALE` or `BROKEN` row prints that status and exits 1 untouched (run `verify run` first), and otherwise only downgrades are written (a lower tier, `red_proven` true to false, `pass` to `fail`). A row with 0 planted mutants, or with a covered file whose mutants all survived, is `fail`; a bounded partial kill with at least 1 kill per file passes and lists the survivors. `run` exits 1 when a row it synced is not `pass` for `status` (for example `NEVER_FAILED`). A `verify/ledger.tsv` that exists but is not a regular file (a directory or a symlink) is `BROKEN`, exit 1; a missing ledger is still "no ledger".
- **Pre-DONE ledger gate.** A task whose touched rows are not `pass` or `WAIVED` stops: `FAIL`/`STALE` with `VERIFY_LEDGER_STALE`, `BROKEN`/`NEVER_RUN` with `VERIFY_LEDGER_BROKEN`, a red never proven with `VERIFY_LEDGER_RED_UNPROVEN`. These codes and `PROPERTY_VIOLATED` are gate-repair codes, so a worker under its soft cap gets one bounded gatefix pass.
- **Per-task mutant results.** `proof-ledger.json` keeps one `mutant_results` row per task or `PR-*`; a gatefix pass replaces the failed first attempt's counts instead of adding to them. It also records `gate_repairs_succeeded` and `mutation_summary.total_mutable_sites`. The wake-up and `report.html` read `mutants 14/14 killed (14/18 sites · 2 self-healed)`. The mutant cap now adapts to the baseline verify time: under 500 ms 12, up to 2.5 s 6, up to 5 s 3, and above 5 s the gate is skipped with a `slow_verify_suite` waiver.
- **Planning.** `propose_mission` goal, checks and guards take up to 450 characters (was 280); the Plan Preview word-wraps the goal over up to 8 rows and stays within 64 x 20. `propose_mission` writes a $0 file index, `.swarm/context/<id>-file-index.md` (at most 4 KB and 24 files: line counts, exports with lines, local imports, verify cover), which the orchestrator gets as `<FILE_INDEX>` on turn 1. It is told to skip the survey and make one batched `measure_task` call, then call `plan_waves`. `measure_task` counts the verify-models block as its own receipt piece (`verify_models_skill`), so receipts stay exact.
- **Proof ledger and Main Chat.** Proof-ledger entries gain `id` (always equal to `proof_id`), `files_sha256` and a one-line `details`, beside `assurance_level`, `status` and `commit`. The routing policy and `intent-triage` (58 lines) tell Main Chat to cite the exact check tiers and the `verify/ledger.tsv` status, never to call a sampled or bounded result "proven", and to add no "I didn't re-run tests" disclaimer.
- **Tests:** `spec/phase16-100x-verification.spec.ts` (40 tests), `spec/phase16-100x-engine.spec.ts` (13), `spec/phase16-100x-ux.spec.ts` (12), `spec/phase16-100x-planning.spec.ts` (9), `spec/phase16-100x-integration.spec.ts` (3) and 5 new Mod tests in `tests/mod-shell.test.ts`. Every new test fails when its fix is reverted.

### Torture fixes (live 3-wave run `escrow-four-fixes`)

- **Bounded gate repair:** when a post-turn gate rejects a task whose verify passed (`SURVIVING_MUTANT`, `WEAK_TESTS_SURVIVED_ALL_MUTANTS`, `TEST_TAMPER_FOCUS_OR_SKIP`, `BASE_REGRESSION_BROKEN`, `UNCOVERED_CODE_NO_RULE`, `UNVERIFIED_FINAL_EDIT`, `UNFINISHED_STUB_MARKER` or a blocking `DEVOPS-*`) and the worker's peak (the larger of the live breaker peak and the reconciled ledger peak) is under its soft cap, the same worktree gets one repair pass (`GATE_REPAIR_MAX_PASSES` 1, at most 4 turns, ledger row `wN-<task>-gatefix`). The worker is handed a `<GATE_REPAIR>` block with the exact structured failure (`src/x.js:6 <-><=` intact) and the task's OC and acceptance checks, then the full gate pipeline runs again. The task fails only if a gate still fails; a pass that changes no edit target fails with `(gate repair <id> changed no edit target)`.
- **Main Chat stays out of `.swarm/`:** while a FAILED, BLOCKED, ABORTED or NEEDS_USER board is unarchived (on screen or in `.swarm/board.json`), a Main Chat `Bash` call that `cd`s into `.swarm/` or runs `git commit` onto `swarm/<id>` or a `.swarm/` worktree is denied with `Failed swarm: inspect from repo root (git diff swarm/<id>) or run /swarm-reset.` Inspection from the repo root still runs. The routing block and the `intent-triage` skill (58 lines) say the same.
- **Wave-scoped review:** an intermediate wave N < W is reviewed with `active_wave_outcomes` (the OC-* ids its waves 1..N cover) and `deferred_future_outcomes`; it needs verdicts on those OCs, every INV-* and its runnable PR-* only. A later OC is DEFERRED whether the reviewer omits it or labels it DEFERRED or PENDING, so no schema-repair turn is spent. The final wave must PASS every OC, INV and runnable PR explicitly.
- **DEVOPS blocking and an honest ledger:** DEVOPS-03 and DEVOPS-05 block on an edited workflow in the task gate and, with `audit-workflows --strict`, on the whole repo. A task whose non-test edit targets are all devops/config paths (`.github/`, `Dockerfile*`, `dependabot.yml`, `CODEOWNERS`) records a `task_checks` row `{assurance_level: "static_audit", workflow_audit: "pass", findings: N}` instead of wiring waivers, and `report.html` gains a **Static audit** tier row. Each merged wave stamps its `swarm/<id>` commit OID onto every VERIFIED `PR-*` ledger row (a later wave refreshes it), so a later failure leaves an honest checkpoint on disk.
- **Non-contradictory wake-ups:** a stop reason no longer ends with `; nothing was merged`. A stopped run reads `Wave <N> (<task>) did not merge; <k> earlier commit(s) remain on swarm/<id> (<base> untouched).` or `No commits merged onto swarm/<id> (<base> untouched).` Code and proof gates and `REVIEW_REJECTED` get `Next: Inspect the partial diff and log from repo root, run /swarm-reset, and stage a focused follow-up mission for the remaining task(s) on top of the preserved commits (do not cd into .swarm/ or bypass verification).`; env, credential and `PREFLIGHT_*` blockers keep the `gh_read` / env-probe / ask-the-user step. The title reads `Swarm · Failed` for a code gate and `Swarm · Blocked` for an external blocker.
- **Pane:** the red error word-wraps over up to 5 lines of at most 64 columns, breaking at spaces, colons, commas and slashes, with no ellipsis; the stopped wave reads `Wave N · Failed · 0/1` (or `Blocked`) instead of `Verifying`.
- **Tests:** `spec/phase16-torture-fixes.spec.ts` (17 tests) and 2 Mod tests for the `.swarm/` Bash guard. Every fix was mutation-checked: 13 of 13 deliberate reverts make a test fail.

### Verification hardening

A real 2-file mission (`rate-limiter.js` + `http-guard.js`) reached `DONE` with `waivers 3 (wiring)` and `mutants 1/1`. Two causes. The planner's `task_mode: "wiring"` label was trusted as given, so it waived `vacuous_test`, `micro_mutation` and the coverage gate for a file full of logic. And the micro-mutator stopped at its first killed mutant and had no pattern for `Math.floor`, arithmetic or a ternary, so one boundary test "proved" three branches.

- **Strict wiring waiver:** a `wiring` task keeps its three waivers only when its changed non-test lines hold no `if`/`switch`/loop, `??`, ternary, `&&`/`||`, comparison, arithmetic, `Math.` call, `throw` or `catch` (imports, re-exports, types and constants pass). Otherwise the board records `WIRING_WAIVER_DENIED <task>: <file:line marker>, ...` and every gate runs as for a feature.
- **Stratified micro-mutation:** up to 6 mutants per task (`STRATIFIED_MAX_MUTANTS`, 20 s budget; now the adaptive 12/6/3 cap of the 100x verification work above), one per changed file, then per hunk, then per line, boundary flips first; new families `Math.floor`<->`ceil` (and `min`/`max`/`round`/`trunc`), spaced arithmetic and ternary-condition negation. Every chosen mutant runs. Any completed survivor stops the task: `SURVIVING_MUTANT: <task>: ... still passed with N of T mutant(s) applied: <file>:<line> <from>-><to> (operator <op>); add a test that fails on ...`. The board decision reads `MICRO_MUTATION <run>: K killed of T tested (S of C site(s), stratified)`.
- **`TEST_TAMPER_FOCUS_OR_SKIP`:** an added `.only(`, `.skip(`, `.todo(`, `fit(`, `xit(`, `fdescribe(`, `xdescribe(`, `xtest(`, `t.Skip(`, `pytest.mark.skip`, `@unittest.skip`, `{ only: true }` or `{ skip: true }` in a test file stops the task; comments and strings are ignored.
- **`BASE_REGRESSION_BROKEN`:** when a task changes production code and a pre-existing test file together, the base versions of those tests run against the new code in a disposable `_redcheck-<worker>-br` worktree (removed in `finally`, swept on startup). A failure names the failing tests (node:test, TAP, Vitest/Jest, pytest, go test) and nothing merges. Skipped, with a board decision, only for `allow_breaking_test_edits` or an un-negated breaking change or deprecation in the mission. An inconclusive replay fails closed.
- **Post-merge combined wave gate:** on `_staging`, after the wave's merges and before review: `PR-*` commands, the tamper scan of the wave's test files, the cumulative base replay against the mission's `base_commit`, and the DEVOPS workflow audit. Every result is a `proof-ledger.json` `integration_checks` row (`wave`, `cycle`, `gate`, `PASS|FAIL|SKIPPED`, a sanitized 300-character detail) and a **Post-Merge Integration Gate** table in `report.html`. A failure records `INTEGRATION_MERGE_VERIFY_FAILED wave N cycle C: ...; routed to a wave fixer (<files>) before any review` and runs one joint fix task over every implicated file (`runFixCycle(..., { joint: true })`, verify = the owners' distinct commands chained), so a cross-file collision heals in one change. No reviewer token is spent until the merged tree holds; at the cycle limit the run blocks with that code.
- **`_staging` released on every exit:** the supervisor that added the `_staging` worktree removes it (`git worktree remove --force` + `prune`) in an unconditional `finally`, and on a setup failure, and keeps `swarm/<id>`, the partial diffs, `board.json` and `proof-ledger.json`, so `git checkout swarm/<id>` exits 0 right after any `DONE`, `FAILED` or `BLOCKED` run. Resume re-adds the worktree; `/swarm-reset` stays idempotent.
- **Caps:** `propose_mission` goal, checks and guards take up to 280 characters (`FLAT_GOAL_MAX`, `FLAT_CHECK_MAX`; raised to 450 by the 100x verification work above); the Plan Preview word-wraps the goal over up to 5 rows (8 at 450) and stays within 64 x 20.
- **`github-devops` skill** (45 lines): editing an existing workflow fixes blocking DEVOPS-01..06 and the requested items with minimal surgical diffs, and adds no unrequested `concurrency` block, trigger or step rewrite.
- **Fixed:** `failingTestNames` no longer reports node:test's `✖ failing tests:` recap header as a test. The E2E fixture's `clampCases` gains `[42.6, 43]`, since the stratified mutator showed `Math.round` was never pinned.
- **Tests:** `spec/phase16-verification-hardening.spec.ts` (19 tests, real git repos, a real `node --test` suite): Cheat A (wiring escape on `http-guard.js`, `Math.floor`/`200 : 429`), Cheat B (a boundary-only test over 3 branches of `rate-limiter.js`: `SURVIVING_MUTANT` at `:6 <-><=`, 5 of 6 killed; the all-branch control merges), Cheat C (`test.only` / `test.skip`), Cheat D (`createBucket` 10 -> 5 with the old assertion edited: `BASE_REGRESSION_BROKEN` naming `createBucket defaults to a capacity of 10`; the `allow_breaking_test_edits` control merges), Cheat E (a parallel-worker semantic collision healed by one wave fixer, one review after it), Lifecycle F (checkout of `swarm/<id>` after `DONE`, reset twice). Every new test fails when its fix is reverted.

### Native tool rows

- cswarm tools register a transcript `title` (`Scout`, `GitHub`, `Propose mission`, `Dispatch swarm`, `Swarm panel`). The host had drawn a `propose_mission` call as `cswarm-mod - propose_mission (MCP)(id: ..., goal: ..., files: [...], checks: [...], ...)`, wrapping every argument under the long name with a wide blank column on the left.
- A `ToolUse` render hook (`shared/tool-row.ts`, `hooks/tool-row-view.tsx`) draws a finished, collapsed terminal row as a native one: `● Propose mission(rate-limiter-headers-ci · 4 files · 5 checks)`, with a green dot, or a red dot on an error. `dispatch_swarm` shows the first 12 characters of the hash, and `scout_repo` shows the question on one line. While a call runs, after an interrupt and on other surfaces, the host still draws the row, with the one-line input. ctrl+o shows the full input.
- The `propose_mission` reply fits an 80-column result preview, which the host cuts at the terminal width mid-word (`… 1 verify cmd` / `).`). Every line is at most `PROPOSAL_REPLY_MAX_COLUMNS` (64) characters, even for a 36-character id: `Staged plan "<id>".` (the counts are on the row above it), `Note: root .env untracked; worktrees get tracked files + deps.`, `Verification: DISABLED ("no verification"); nothing is verified.` and `Review in the Swarm panel, then /approve or reply to adjust.` The fast-track line still carries the 64-hex mission_hash for the model, so it can still wrap.

### Pre-Proposal Readiness Gate

A real-project dry run staged 30 tickets at once with a guessed 17-file scope ("only a starting point... workers will touch more files"), an unprobed `scripts/run-e2e.sh` and `scripts/safe-merge` in worker verify, and the caveat "If either is unavailable, workers should report the ticket as unvalidated". `/approve` is unattended execution, so such a plan is now refused mechanically ($0, `shell: false`, under 100 ms) before `PENDING_APPROVAL` is written.

- **Text rules (`shared/preflight.ts`, run by the Mod before any CLI call and again by the supervisor):** `PREFLIGHT_UNRESOLVED_REQUIREMENTS` for a non-empty legacy `open_questions`; `PREFLIGHT_HEDGED_PLAN` for scope guesses (`starting point`, `touch more files`, `additional files as needed`, `etc.` in files or checks, `TBD`, `TODO:`) and deferred prerequisites (`if unavailable`, `if blocked`, `if docker`, `if vpn`, `when available`, `report/mark as unvalidated`, `skip verification if`) in the goal, checks, verify or guards; `PREFLIGHT_SCOPE_INVALID` for empty files, directories, globs and `...`; `PREFLIGHT_BATCH_TOO_LARGE` above 12 files without `allow_large_scope: true`; `PREFLIGHT_OUT_OF_SANDBOX` (was `PREFLIGHT_HOST_DELIVERY_IN_WORKER`; widened by the hermetic bridge below) for `gh pr create|merge|close`, `gh issue close`, `git push` or `safe-merge` in verify or checks; `PREFLIGHT_VERIFY_INVALID` (was `PREFLIGHT_ENV_UNPROBED`) when verify uses Playwright, Cypress, E2E, Docker, VPN, `curl`, a URL or `--target/--env=dev` and `env_verified` (at most 120 characters) is missing.
- **Disk rules (`supervisor/preflight.ts`):** each file is existing, greenfield (its directory exists, its new directory sits under an existing one, or another listed file shares it) or missing; the summary lists all three. Each verify segment (split at `&&`, `||`, `;`, `|`, following `cd` and `NAME=value`) needs its executable on `PATH` or in `node_modules/.bin`, `vendor/bin` or `.venv/bin`, its `npm run`/`npm test`/`pnpm`/`yarn`/`composer` script in that directory's `package.json` or `composer.json` (workspace and filter flags skipped), and its script path on disk or in the file list (`PREFLIGHT_VERIFY_INVALID`). An untracked root `.env` adds a one-line note.
- **Wiring:** `propose_mission` gains optional `env_verified` and `allow_large_scope`; `validate-mission --stdin | --mission-json` runs the gate (`--preflight-json` carries the two fields) after the structural gate and reports both; `--mission <file>` (a person's file, Mode A) is not gated. New `supervisor-cli propose --repo <path> (--stdin | --plan-json <json>)`. Refusals read `propose_mission refused: <CODES> (nothing was staged).`, one `CODE: detail` bullet per problem and one `Next (CODE):` bullet per code.
- **Main Chat checklist:** the `prompt.context` routing policy and `intent-triage` (58 lines) carry the pre-plan `/approve` checklist: gather and probe first, stop and ask on any gap, batch 1–5 tickets (12 files at most) and keep PR creation, `safe-merge` and live-DEV checks in Main Chat after `DONE`.
- **Pane:** a set-aside draft reads `Draft set aside · <id>` (at most 54 characters for a 36-character id; it used to clip as `not appr...` at 64 columns); the Plan Preview adds muted `Env` rows (the probe summary word-wrapped to 2 rows, and `root .env untracked · not in worktrees`) and cuts long rows at a word boundary, so no word is clipped mid-way.
- **Fixed:** the supervisor event pump catches a rejection after its session is gone, which made a Mod test fail intermittently with `$.clock.now refused`.

### Hermetic bridge

Fixes from the `health-m26-grouped` autopsy: 525.9k tokens and 0 commits. Main Chat staged seven bare ticket numbers (`#3923..#3939`) and host-only steps (`scripts/safe-merge`, `scripts/dev-session.sh`, SSH to `mb-dev`) for workers that run in isolated worktrees. The wake-up then wrapped an 87-column table and cut the blocker mid-word.

- **$0 repo profile** (`supervisor/repo-profile.ts`). `discoverRepoProfile` reads `CLAUDE.md`, `AGENTS.md` and `.claude/CLAUDE.md` for the GitHub account (`gh auth token --user X`, `gh_user: X`, `GH_USER=X`). It also finds the integration branch, whether the root `.env` is tracked, test env files, and the defined npm/composer scripts plus `scripts/*`. `gh_read` uses that account when `gh_user` is omitted.
- **The readiness gate, extended.** `propose_mission` also takes `tickets[]` and `spec_file`, carried in `--preflight-json`. The codes changed:
  - `PREFLIGHT_BATCH_TOO_LARGE` also counts tickets: more than 5 tickets or 12 files, unless `allow_large_scope`. Every `#NNNN` in the goal, checks and guards counts.
  - `PREFLIGHT_OUT_OF_SANDBOX` replaces `PREFLIGHT_HOST_DELIVERY_IN_WORKER` and also covers any gh call, dev-session, SSH/SCP/VPN, live DEV and dev servers.
  - `PREFLIGHT_VERIFY_INVALID` absorbs `PREFLIGHT_ENV_UNPROBED`: a Docker, Playwright or E2E verify needs `env_verified`.
  - New: `PREFLIGHT_UNRESOLVED_TICKETS` for a cited ticket that can be neither fetched nor found under a heading in `spec_file`.

  The $0 rules run first, so a refused plan makes 0 gh calls. Refusal lines wrap at word boundaries within 88 columns.
- **Ticket hydration.** Each ticket that `spec_file` does not document under a `## #N` heading is fetched read-only with `gh issue view` through the profile account. The text is scrubbed and capped, then written to `.swarm/context/<id>-context.md` (0600). The orchestrator gets it as `<MISSION_CONTEXT>` in its cacheable prefix.
- **Self-contained task packets.** `plan_waves` and the SpawnGate refuse:
  - `TASK_PACKET_OUT_OF_SANDBOX`: a contract or verify that needs a host tool or a remote URL.
  - `TASK_PACKET_UNEXPANDED_TICKET_REF`: a contract that cites tickets with fewer than 80 characters of behavior beyond the references.
- **Bounded planning.** `measure_task` takes `candidates[]` (up to 12 in one call), and `measure-task --batch <file>` signs up to 32 receipts in one run. A new orchestrator tool, `report_plan_blocker` (`MISSING_TICKET_SPEC`, `NEEDS_HOST_OR_LIVE_ENV`, `SCOPE_TOO_BROAD`, `AMBIGUOUS_REQUIREMENT`), ends planning with `NEEDS_USER`, and no worker starts. The orchestrator runs at most 6 turns. From turn 5 only `measure_task`, `plan_waves` and `report_plan_blocker` answer; the others return `TURN_FREEZE`.
- **Fast cancel and partial wave merge.** A systemic worker blocker (`missing_env_or_cred`, `broken_toolchain`, `contradictory_spec`) cancels siblings that have not edited a file yet. Siblings that already passed verify are merged onto `swarm/<id>` (`PARTIAL_WAVE_MERGE` decision). A failing verify or a gate error still merges nothing.
- **Split-screen wake-ups.**
  - The ledger table has 5 columns (`| Agent | Model | Trn | Peak | Tokens |`) and is at most 58 columns wide.
  - Prose wraps at 74, and `Whole run:` and `Tiers:` lines follow the table.
  - Blocker text is cut at a word boundary within 500 characters, without the old "the worker stopped and nothing was merged" suffix.
  - `BLOCKED` and `NEEDS_USER` wake-ups end with a `Next:` line.
- **Pane.**
  - The run subheader reads `swarm/<id> · 0/6 tasks`.
  - A narrower pane body redraws the progress rule exactly and keeps the task status word whole.
- **Main Chat knows the worker sandbox.** The routing block and `intent-triage` say what workers have (an isolated worktree, the repo's tests, build and typecheck) and lack (gh, ticket bodies, SSH, VPN, live DEV, host scripts). They also cover how to recover from `BLOCKED` with `/swarm-reset`.
- **Fixed from the live run:** after `/clear`, tools read the host's `$.session.cwd()` instead of failing with "the session has not started".

### Native UX

- **`/swarm-mode auto | strict | off`**, `auto` by default. `auto` leaves native tools alone while nothing runs; while a swarm launches or runs, `Edit`/`Write`/`NotebookEdit`/`Bash`/`Agent` get `Swarm is running in the background. Wait for completion or run /swarm-abort first.` `strict` (alias `locked`) is the surgical lockdown below, with refusals of at most 90 characters that name `/swarm-mode auto`. `off` (aliases `unlocked`, `direct`) leaves Main Chat native. The mode is never changed by `/approve` or `/swarm`, and every mode keeps all 8 slash commands Skill-blocked and the workers' `mcp__cswarm-tools__*` out of Main Chat (`Swarm worker tools run only inside the swarm.`). Replies read `Swarm mode set to auto (native tools for quick tasks, swarm for multi-file changes)`.
- **Flat `propose_mission`.** Input is `id` (at most 36, kebab case), `goal` (at most 140), `files[]`, `checks[]` (1–5, at most 100 characters, become `OC-1..N`), `verify[]` (1–4 commands, become `PR-1..N`) and optional `guards[]` (1–3, become `INV-1..N`; a scope guard by default), plus `fast_track` and `no_verification`. `shared/flat-mission.ts` builds the full MissionPacket; the legacy `{mission}` form is still accepted by `validate-mission` and `propose_mission`. The reply is two lines (`Staged plan "strings-slugify" (2 files, 4 checks, 2 verify cmds).` / `Review in the Swarm panel — run /approve to start, or reply to adjust.`) and the panel opens on a Plan Preview with `[ Approve ]  [ Dismiss ]  [ Hide (Esc) ]`.
- **Quiet drafts.** A draft the person does not approve is set aside silently: the routing hint tells Main Chat to answer the new message on its own and propose again only when asked, and the pane's Dismiss drops it.
- **Calibrated routing, no visible skill call.** The policy reaches Main Chat as a `cswarmRouting` block through the `prompt.context` hook; `intent-triage` is `disable-model-invocation: true` (58 lines with the readiness checklist), so no `Skill(cswarm-mod:intent-triage)` call shows. Greetings, model tests and questions are answered natively; one-file edits stay native; 2+ files, risky fixes and an explicit `/swarm` go to `propose_mission`.
- **`open_swarm_panel`** (`mcp__cswarm-mod__open_swarm_panel`, `{tab?: "progress" | "usage"}`, 0 tokens) opens the 72x22 panel and answers `Opened Swarm panel.`
- **`scout_repo`** answers plain text (`answer`, then `Files: …`, optional `Patterns:` and `Unknown:`), not JSON.
- **Status line only for background work:** `Swarm · Wave 1/2 · Coding · 1/3 tasks · 66.7k tokens` or `Scout · scanning repo`; cleared while idle, awaiting approval, blocked or done.
- **Swarm panel restyle** (72x22 outer, 64x20 inner, sentence case, no grey backgrounds, no `[[`): header `Swarm · Ready | Plan ready | Wave 1/2 · Verifying | Done` over a muted line, tabs `[ ▸ Progress ]  [ Usage · 32.2k ]`, a slim bar, the stepper `✓ Plan  ▸ Code  · Verify  · Review  · Merge` and the footer `4/4 checks · 2/2 guards · 2/2 verified`. Usage shows `32.2k tokens · 99.9% warm cache · 66.0% net`, an agent table (Agent, Model, Turns, Peak / cap, Tokens, Warm) and one split line `Opus 21% · Sonnet 55% · Haiku 24%`.
- **Plain command replies:** `Swarm doctor passed (12/12 checks, 11 ms)` or `Swarm doctor found 2 issues (10/12 passed, 12 ms)` with one item per line within 88 columns; `Archived swarm board and reset panel to ready`; `Opened Swarm panel (Progress)`; `Nothing to abort: no swarm is running`. Claude Code itself still prefixes command output with `cswarm-mod: `.
- **Calm wake-ups:** `Swarm finished <id>: …`, `Branch: swarm/<id> (1 commit ahead of main; main untouched)`, `Outcomes and proofs:` and `Token usage · <id> · DONE`, with no `##` headings and every line within 97 columns.

### Added

- **Surgical Main Chat lockdown** (now `strict` mode). Main Chat keeps `AskUserQuestion`, `ToolSearch`, `WebFetch`, `WebSearch`, the todo and task-list tools, every `mcp__cswarm-mod__*` tool, every third-party `mcp__*` server (never the workers' `mcp__cswarm-tools__*`) and non-cswarm skills. A blocked call gets one of three refusals of at most 90 characters: `gh` in Bash names `gh_read`, host edits and other shell commands name `propose_mission`, and `Read`/`Grep`/`Glob`/`Agent` name `scout_repo`; each also names `/swarm-mode auto`. The Skill block covers all 8 slash commands in every mode.
- **`gh_read`** (`mcp__cswarm-mod__gh_read`, `supervisor-cli gh-read`; also an in-process tool for the Opus orchestrator and reviewer, never for workers). Input is `{args, gh_user?, repo?}` and it runs through `execFile` only. Policy (`shared/gh-policy.ts`):
  - **Allowed reads:** issue, pr (including `checks` and `diff`), run, workflow, release, repo view/autolink/deploy-key, ruleset, project, cache, attestation, label, variable, secret names, search and status.
  - **Refused:** write verbs, `auth`/`config`/`alias`/`extension`/`gist`/`codespace`/key commands, interactive flags (`--web`, `--watch`, `--editor`) and a whole-run `--log` without `--job`.
  - **REST:** `api` is forced to `--method GET`. Other methods, `-f`/`-F`/`--field`/`--raw-field`/`--input` and method-override headers are refused.
  - **GraphQL:** `api graphql` documents are lexed with strings, block strings and comments stripped, and must hold at least one query and no mutation or subscription. `-F query=@file` and `--input` are refused.
  - **Repo:** defaults to the `upstream` or `origin` remote, SSH host aliases included, with `-R` added and `{owner}/{repo}` filled.
  - **Accounts:** `gh_user` (validated login) fetches its token with `gh auth token --user`. The token is used only in the child environment and scrubbed from all output.
  - **Hints:** on 401/403/404, missing-scope hints (`read:project`, `security_events`) and, with several logged-in accounts and no `gh_user`, a multi-account hint.
  - **Output:** scrubbed by the secret scrubber and capped at 24 KB with a narrowing hint. Run logs are compacted around error blocks.
- **`github-devops` skill** (`skills/github-devops/SKILL.md`, 43 lines, hidden: `disable-model-invocation: true`, `user-invocable: false`). It covers CI/CD workflows, supply chain and secrets, the GitHub platform (rulesets, merge queue, Projects v2 pagination, CI logs) and DevOps craft. `isDevOpsOrGitHubScope(paths, goal)` preloads it into the Opus orchestrator and reviewer prompts and injects it into a matching worker's turn-1 task context. `measure-task` accounts for it as its own `devops_skill` piece (exact `count_tokens` or bytes/2), so receipts stay exact. `tier-prompts.ts` adds 0 static tokens.
- **Workflow audit** (`supervisor/workflow-audit.ts`, `supervisor-cli audit-workflows --repo <path> [--files-json <json>] [--json] [--no-linters]`, $0). It applies DEVOPS-01..08 to `.github/workflows/*.y*ml`, `.github/actions/**/action.y*ml`, `.github/dependabot.yml` and CODEOWNERS:
  - DEVOPS-01: `${{ }}` injection of untrusted context into `run:`/`script:`.
  - DEVOPS-02: untrusted PR-head checkout under `pull_request_target`/`workflow_run`.
  - DEVOPS-03: missing `permissions:`.
  - DEVOPS-04: mutable action refs (SHA pins required once the repo uses them).
  - DEVOPS-05: missing `timeout-minutes`.
  - DEVOPS-06: `cancel-in-progress` on deploys.
  - DEVOPS-07: cache poisoning and credential persistence.
  - DEVOPS-08: malformed YAML, Dependabot or CODEOWNERS.

  It runs in worker verification and before review for touched files. Blocking findings fail the worker gate (`WORKFLOW_AUDIT_FAILED`) or the review on the standards axis. `# cswarm-waive: DEVOPS-0N` downgrades a rule to a warning. `actionlint` and `zizmor` are chained when on `PATH`, and `/swarm-doctor` adds an informational `devops_tools` line (always PASS).
- **Scout `git_info`** (`mcp__cswarm-scout__git_info`). Actions: remotes with owner/repo, branches with `development`/`staging`/`main` highlighted, status, a recent log (at most 40, with grep), diff stat and DevOps surface.

### Changed

- **Scout on real repos.** `maxTurns` 8, while the policy's 40k cap and Haiku 5.5 at low effort are unchanged. A PreToolUse soft freeze at 6 tool-calling turns or 18 calls asks for the final report. `error_max_turns` and the SDK's turn-limit error return a partial ScoutReport instead of failing. The report budget is 3,600 characters (900 tokens). The tool description scopes it to local files and git history.
- **`intent-triage`** (48 lines, injected as context). Context is gathered external first (`gh_read` with `gh_user` from `CLAUDE.md`, REST and GraphQL, third-party MCP, web), then focused `scout_repo` questions. Milestones are split into sequential, file-disjoint batch missions that respect the target branch (`development` vs `main`) and rulesets. The skill covers the three modes and the quiet set-aside of an unapproved draft.
- **Reviewer prompt.** The reviewer prompt names `gh_read`, and a `WORKFLOW_AUDIT` digest goes into its dynamic part when DevOps files changed. The `review:check` Skill-block check expects 9 commands (with `/swarm-verify`).

Fixes from the TUI and doctor audit (`.eval-staging/TUI_DOCTOR_AUDIT.md`) and its live re-verification (`.eval-staging/TUI_DOCTOR_REVERIFY.md`). `budget-policy.json` is unchanged (policy hash `9da97320…651a5b`). The Sonnet worker prefix is unchanged: its worst case is 4,650 tokens, leaving 350 spare. The Opus reviewer system prompt gains two lines, review repair and `gh_read` (3,704 → 3,957 bytes), and the orchestrator's names `gh_read` (3,385 bytes).

### Fixed

- **The orchestrator is told the seam_contract shape (FIX-LIVE-2, live seam-live Run 2):** plan-check demands a `seam_contract` on a task that builds on an earlier task's source files, but rule 2c never gave its shape. Opus guessed `{from_task, symbol, ...}`, measure_task refused it field by field, and the run blocked `PLAN_NOT_WRITTEN` after 6 turns with 0 tasks. Rule 2c, the board-orchestration skill and the `PLAN_CHECK_MISSING_SEAM` message now all give `{"upstream_files":["<repo path>"],"invariant":"<one line>"}`. A wrong shape is refused with one hint line `$.spec_card.seam_contract: expected <shape>`, placed first among the card errors so it survives the clip on the tool result. The per-field errors stay, and unknown keys are still refused. FIX-LIVE-2b: rule 2c also states `playbook (bugfix|feature|refactor|migration|devops)`, `why (<= 140 chars)` and `data_shape (required for feature and migration)`, all built from the constants the validator enforces (`SPEC_CARD_PROMPT_FIELDS`). A seam_contract that names the wrong file (the task's own, or the upstream's test) is told `seam_contract.upstream_files names <x>, but this task's seam with <task> is <file>` instead of "has no seam_contract". The shape's placeholders `<repo path>` and `<one line>`, copied literally, are refused at measure_task rather than one turn later at plan_waves; other angle brackets such as `Promise<Result>` pass. The hint now leads the whole measure_task refusal, ahead of candidate-level errors.
- **Tolerant review parsing (FEAT-24):**
  - Review rows are routed by id prefix (`OC-`/`INV-`/`PR-`) whichever table they sit in.
  - Unknown ids are dropped and can never fill a missing one.
  - Conflicting duplicate rows fail closed.
  - Status case is ignored.
  - A packet that still misses or mangles a required id gets exactly one `<SCHEMA_REPAIR>` re-ask (`reviewer-wN-repair`, which appears in `agent_ledger`) before `REVIEW_INVALID`.
  - A schema repair only fills gaps (FIX-LIVE-1, FIX-LIVE-1b and FIX-LIVE-1c, live torture Run 4). The re-ask asks only for the missing and malformed ids. The ids wrap across lines and are never cut silently: any that do not fit are counted on a last line that asks for a row for every required id (the head line says such a line may follow). A repair row for an id the first packet gave validly is ignored, and the first verdict stands. An id that was also malformed or a conflicting duplicate does not count as given: the repair row joins the first one, and the duplicate rule fails closed. A repair may set a top-level field (`verdict`, `spec_verdict`, `standards_verdict`, `standards_findings`, `fixes`, `summary`) only when the first packet left it out or its validation named it broken. So a repair cannot turn a FAIL into a PASS or empty the fixes. The decision note names what was ignored: `repair restated (first verdict stands): OC-3 PASS (repair said UNPROVEN, ignored)` and `repair fields ignored (first value stands): verdict`. It also keeps the first packet's conflict and reroute notes. Top-level verdicts are read as row statuses are, before validation and merging: trimmed, upper-cased, `FAILED` read as `FAIL` and `PASSED` as `PASS`. So a first `verdict: "fail"` is a valid FAIL that a repair's PASS cannot replace, and its fixes stay. It fails closed: any other verdict string naming FAIL, REJECT or BLOCK is read as FAIL. Any other unrecognised verdict (`LGTM`, `maybe`) stays broken, and the repair may supply it. A repair key outside the review packet's nine fields is dropped, not merged, and named in the note (`repair unknown fields dropped: note`). Before, such a key made the review `REVIEW_INVALID`. Prototype names (`constructor`, `__proto__`) are neither merged nor noted. Before this fix, a restated OC-3 (PASS, then UNPROVEN) was forced to FAIL with no fix, and the wave blocked as `REVIEW_FAILED`. Conflicting duplicates inside one packet still fail closed.
  - Mechanical proof overrides still win over the reviewer.
- **Wake-ups (FEAT-12/20/35):**
  - Every terminal wake-up carries a `Branch:` line of at most 97 columns giving the commits ahead and whether the base branch moved.
  - The model trailer, the duplicate DONE sentence, `commit(s)`/`wave(s)` and the empty matrix heading are gone.
  - The proofs line is plain words (`Proofs: 1/1 verified (1 sampled) · mutants 1/1 killed · waivers 0`).
  - Ledger table columns align, and reviewers read `rev-wN`.
- **Doctor (FEAT-38):**
  - The `lessons` check also validates every `.swarm/lessons.jsonl` line (`INVALID_REPO_LESSONS`).
  - WARN and FAIL list every issue: FAIL items (`✗`) come first, then WARN items (`⚠`). Every line is at most 88 columns, the host's `cswarm-mod: ` prefix included, so with Claude Code's 5-column `  ⎿  ` indent a 96-column terminal never re-wraps one (no orphan `JSON);` line).
  - `INVALID_REPO_LESSONS` agrees in number: one bad line `is invalid (…); it is never injected. Fix or delete it`; two or more `are invalid (…); they are never injected. Fix or delete them`.
  - WARN and FAIL raise a bar toast; FAIL also exits 1. PASS stays one line.
- **Pane (FEAT-09/11/43):**
  - Every open is 72x22. The frame is a fixed 20 rows: the 3-row head and the tab row are pinned, the bar and wave stepper lead the Progress body, the Active slot has a fixed height, and the button row comes last.
  - The header shows Launching after `/approve` and Verifying while the worker verifies.
  - VERIFYING is latched per wave: when the verifying worker's card retires, the header, stepper and wave row stay on VERIFYING instead of dipping to CODING for one frame before the supervisor's own VERIFYING arrives. Only a new review-fix cycle that codes again reads CODING.
  - `[ Abort ]` shows only while a supervisor runs.
  - `scout_repo` keeps the panel on Ready.
  - Only the active tab is highlighted, and task titles are cut at one fixed column.
  - The 96x24 inline (`UNPLACED_FALLBACK`) box keeps the title, the tab row, the checks/guards/verified footer and the button row; the bar, stepper and body rows fold first into `+N more lines`.
- **Anchor tallies:** DONE, BLOCKED and NEEDS_USER carry the engine's exact `anchor_progress`, and the board records it at every merge and stop. The footer reads `y/y guards` on a real DONE even when INV rows were rerouted or repaired, when a PROGRESS event was missed, and when a fresh session hydrates the board from disk.
- **Usage tab:** every agent row shows before anything folds, so DONE never hides `scout-1` behind `+N more`. The Agent column is 15 wide, so `rev-w1-repair` shows in full.

### Changed

- **README:** a scannable front page: a quickstart that avoids the `dist/` build trap (clone and build, or the pre-built release tarball with `npm install --omit=dev`), a vanilla-vs-cswarm comparison table, a 90-second scratch-repo demo, the 9 commands and the proof tiers, research sources with calibrated claims, the $0 release-gate and live telemetry figures, and security boundaries. The per-release feature reference moved into `<details>` blocks.
- **`docs/assets/`:** `hero-split-tui.svg` (Main Chat and the Plan Preview), `pane-tabs-and-doctor.svg` (Progress, Usage and the slash-command replies) and `wakeup-and-proof-report.svg`, rendered by the real pane renderer and formatters from the live `strings-slugify` run's figures, with real `/swarm-doctor` output and the run's real `report.html` summary (each under 45 kB, text contrast of at least 4.5:1).

### Audit fixes

Fixes from the v0.1.16 audit blocks (W1-A r2/r3, W1-C r2, P1-9) and their integration.

#### Fixed

- **Plan check refuses only on evidence (W1-A r2).**
  - **One-way signals come from content only.** A path alone no longer signals; `money` and `tax` are not money words; a role check is not auth. Tests, fixtures, mocks, e2e, stories and test-utils are excluded before `.sql` and `migrations/`. Docs are always two-way, and comments and strings are masked. New true positives: payment APIs, balance mutations, `DROP COLUMN`, `ALTER TABLE ... DROP`, `dropTable`/`deleteMany`, `prisma migrate reset`, `fs.promises.rm`, and `wrangler`/`gcloud`/`serverless`/`git push heroku` deploys. `SpawnGate` now runs the same content door check as `plan_waves`.
  - **Import seams are read from the edited file only, whole up to 1 MB, with no repo walk.** The scan understands multi-line and dynamic imports, template specifiers, quoted aliases, tsconfig `extends` chains (up to 5) and `references`, and Vue/Svelte `<script>` blocks. A `.d.ts` file never makes a seam. A `seam_contract` silences a seam only when it names an upstream source file.
  - **Boundary rows accept `on`/`off`, `on_point`, `on-point` or `on point` in any case**, in both the plan check and the validator. Threshold logic needs a comparison, or a bound word next to a number.
  - **Error details use one safe serializer (`shared/safe-json.ts`).** It handles cycles, BigInt, Errors with non-string messages, a hostile `toJSON`, throwing getters (only that field is marked `[unreadable]`) and Map/Set, so error output never shows `[object Object]` and `errorJson` never throws.

- **Plan check, round 3 (W1-A r3): door precision and recall, linear scans, one safe serializer.**
  - **Precision.** The product's own `proof-ledger.ts`, `mission-validate.ts` and `plan-prep.ts` are no longer one-way doors: `Scope` left the permission pattern, `ledger`/`accounts` paths no longer arm `total`/`balance` on counter arithmetic (`+= 1`, `Math.ceil(total / n)`), a plain `balance` assignment needs a money path, `createToken(` needs a qualifier, and regex literals are masked. A path alone never makes a file schema (`migration(s)/` needs SQL or migration-API content; a `.sql` file needs a real DDL/DML statement). UI text such as `'Delete from cart'` is not `destructive-db`; an aliased `DELETE FROM`, and `TRUNCATE a, b;` in `.sql`, are. `e2e/`, `cypress/`, `playwright/`, `__tests__/`, `testing/` and `mocks/` are test dirs at any depth, plus `*.e2e.ts`, `conftest.py`, `setupTests.ts`, `jest.setup.ts`, `*_spec.rb` and `*Test.java`.
  - **Recall restored.** Auth: named imports of `jsonwebtoken`, `jose`, `bcrypt`, `argon2`, `passport` and `next-auth`, `SignJWT`/`jwtVerify`, `verifyToken(`, `crypto.subtle.sign`, `.permissions.includes(`, `chargeCard(`. Destructive: named `rm`/`rmdir`/`unlink` imports from `fs`, fs-extra `remove`/`emptyDir`, `spawnSync('rm', ['-rf', ...])`, `sync({ force: true })`.
  - **Linear scans.** The import regex no longer crosses a newline outside a brace list, and `SQL_BALANCE`/`ALTER ... DROP` are capped: a 30,000-line generated file scans in well under a second (it took 41 s).
  - **One safe serializer everywhere.** The last `error instanceof Error ? error.message : String(error)` sites (CLI health checks, agent lint, workflow audit, verify ledger, worktree manager, NDJSON, deterministic runner, gh formatting) use `thrownText`, so a thrown plain object never prints `[object Object]`. `formatErrorDetail(s)`, `CswarmError`, `messageOf` and `errorJson` survive a revoked Proxy. Threshold logic no longer fires on `Promise<number> 3`.

- **Integration of the audit blocks (INTEG-1, INTEG-2).**
  - A packet-load stop names `/swarm-reset` once, not twice.
  - `describeRefusal` uses the shared serializer.
  - A review lesson carries the task that owns its files.
  - The Bash advisory strips control characters from the board's mission id and cuts it to 64.
  - The `spawnSync('rm', [` argv read is bounded, so the scan is linear: a 900 KB line took 25 s.
  - The one-way classifier (W1-A) and the one-way proof gate (P0-3) compose: plan time asks for a check exactly where the runtime needs one (see the final fixes below).
  - One-way refusals are exact: a test-runner verify_cmd that tested none of a file's mutants is told so instead of being told to become a test runner; a revert caught only by a PR-* names that PR-* as the check that failed; a JS file that contains JSX (`</`) is neutral only when its non-comment lines are unchanged, whatever its extension.
  - The dead `re-measure` strip on packet-load stops is gone; the stop names `/swarm-reset` exactly once.

- **Final fixes 3 (FIX-FINAL-3, final judge round 2 F7-F12).**
  - **F7: a mixed task is proven per file type.** In a one_way task that edits JS and non-JS files, the JS files need the JS proof (real kills on their own mutants, or their revert caught by the test-runner verify_cmd) and the non-JS files the four non-JS gates; an uncaught non-JS revert is an `advisory:` note, as in a non-JS-only task. `escrow.js` + `package.json` verified by `node --test` with a test that only exercises `escrow.js` is DONE with an advisory naming `package.json`. Plan time asks a mixed task only for the JS check (`PLAN_CHECK_ONE_WAY_NEEDS_CHECK` is unchanged); a JS change verified by `grep` is still `ONE_WAY_DOOR_UNPROVEN`.
  - **F8: literal spray warns, never blocks.** 3 or more literals each in the `spec_card.verbatim_literals` of 3 or more tasks (not only all of them) is `PLAN_CHECK_SPRAYED_LITERALS`, a warning in the `plan_waves` and seam-replan answer (`warnings`) naming the literals, the tasks and `keep in each task's verbatim_literals only the literals its own edit_targets must contain`. The torture draft now plans, with that warning. Prompt plus tool schemas: 5,306 tokens (bytes/3).
  - **F10: exit 124 is a timeout.** A check wrapped in `timeout N` that exits 124 on a mutant or revert counts as timed out, never a real kill.
  - **F12.** Tests pin the spray threshold at exactly 3 and that crashed kills do not count as the mutation gate having run.

- **Final fixes (FIX-FINAL, final judge F1-F6, matrix rows Y2 and 5a).**
  - **F1/Y2: no deadlock for non-JS doors.** A one_way task that changes only non-JS files (`package.json`, SQL, YAML, `Dockerfile*`, shell) is proven by 0 waivers, the strict workflow audit, agent-lint and its PR-* exiting 0; an uncaught revert is an advisory note, never a refusal. A release.yml-only task verified by `npm test` is DONE. `PLAN_CHECK_ONE_WAY_NEEDS_CHECK` now fires only for a one_way task that edits JS and non-JS files with no test file in `edit_targets`, no test-runner verify_cmd and no PR-* only it produces; a JS fee change verified by `grep` is still `ONE_WAY_DOOR_UNPROVEN`.
  - **F2: the refusal says what to add.** `T1: one_way edits JS <files> with no check that can kill its mutants: add a test file to edit_targets (e.g. test/<stem>.test<ext>), make verify_cmd a test runner (e.g. node --test), or list in produces_proofs a PR-* no other task lists`, and `plan_waves` now says to fix `edit_targets`, `verify_cmd` or `produces_proofs`, not the spec_card.
  - **F3: literals stay with the task that writes them.** Rule 2c, the `plan_waves` description and the candidate `spec_card` say `verbatim_literals` holds only the literals the task's own files must contain. Literal spray is reported plan-wide before agent-lint fails each task that lacks them (a refusal here, a non-blocking `PLAN_CHECK_SPRAYED_LITERALS` warning since FIX-FINAL-3 F8). The orchestrator prompt plus tool schemas measures 5,296 tokens (bytes/3; 5,150 before).
  - **F4: one crash classifier.** The verify ledger, the one-way mutants and the one-way revert share `mutantOutcome` (killed, timed out, crashed, survived). A revert caught only by checks that crashed or timed out is not caught and is named (`N check(s) crashed or timed out on it: no real kill`), and crashed mutants never count as a real kill.
  - **5a: strong money words in a path.** Production code under a path word `escrow`, `payment(s)`, `billing`, `payout`, `refund`, `wallet` or `invoice`, singular or plural (whole path segment words, not camelCase parts) is a money door by path alone, so a stub `packages/ledger/escrow.js` marked two_way is `PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR`. `ledger`, `account(s)` and `balance` still need money content; tests, `.d.ts`, `verify/**` and `.swarm/**` stay excluded. The false-positive scan stays at 11 of 163 files.
  - **F6.** Multi-digit pid mutant backups (`.cswarm-mutant-backup.12345`) are verify scratch and restored by the sweep, and a backup left after the `info/exclude` line was lost is never a changed code file; both are pinned by tests.

#### Changed
- **Bash is advised, not blocked** (W1-C r2). The Bash deny arm and its write-target parser are gone. While a blocked board exists in auto or strict, a command that names a scope path, a parent of one, or the `swarm/<id>` branch gets a never-deny advisory of at most 300 characters. The Edit/Write guard compares paths case-insensitively.
- **One tautology rule.** `mine-lints` proposes a single `no-tautological-assertion` rule (key, "seen Nx") carrying two patterns of at most 80 columns; `verify/agent-lint.json` rules may add `forbid_regex_also`.
- **Distinct-pair recurrence.** Lessons keep a bounded `seen` list (at most 20) of distinct `mission/task` pairs. A retry of the same pair adds nothing; legacy lines without `seen` count once.

#### Added
- **Mission rows in `outcomes.jsonl`.** Each mission run that ends writes one `record_kind: "mission"` row (run_seq, terminal status, failure code, plan-check rejections, orchestrator tokens, first-pass yield, rework), including blocked plans, setup stops after the board exists and an `abort` from outside the supervisor (ABORTED). The row is written before `report.html`, so the report shows this run's outcome. First-pass yield, rework, rejections and orchestrator tokens span every run of the mission; a NEEDS_USER run on manual checks records `MANUAL_CHECKS`; the validator rejects a DONE row with a failure code, any other status without one, and a bad `recorded_at`. `analyze-telemetry` and the HTML report read them. Readers older than this release count the new rows as malformed (`analyze-telemetry --strict` throws `MALFORMED_TELEMETRY` on a file written by this version), so downgrade or merge a mixed-version harvest only after removing `"record_kind":"mission"` lines.

### Known limits

Every item the v0.1.16 audit blocks left as a known limit or deferred, in one place.

- **Plan check (W1-A).**
  - Seams are 1-hop only, read from the edited file. Workspace packages, a package's own name and non-JS languages are not followed.
  - A string literal can make a false import edge, and a re-plan does not use the staging-head import graph.
  - One-way doors are found by a high-precision heuristic, not by analysis. Gaps: Python/Ruby file removal, Python/Go auth, deploys outside the known CI files, lowercase SQL strings, and an empty new migration (two-way).
  - Recall traded for precision: `this.balance = this.balance + amount` outside a money path is two-way, and `generateToken(user)`/`createToken(user)` are not auth (a qualifier such as `Access` or `Session` is needed).
  - The generic-type guard on `>` is loose both ways (`Record<string, Array<number>> 3` still reads as a threshold).
- **Packets and binding (P0-2).**
  - Rolling back the whole `.swarm/` (board, packets and binding together) is not detected.
  - A board planned on v0.1.15 or earlier, or with a schema-1 binding (no `plan_generation`), needs `/swarm-reset` and a new plan.
  - The static grep spec that keeps every packet read and write in `packet-store.ts` is a tripwire, not a proof: it catches the known spellings of a packet read, not every possible one.
  - `RECEIPT_NOT_ADMITTED` carries no `/swarm-reset` advice.
- **Plan-not-written stop (P2-15).**
  - An orchestrator that stops by itself without writing a plan ends `FAILED` on the board but `DONE` in the `/swarm-status` ledger. True turn exhaustion shows `FAILED` in both, and the wake-up names the last refusal either way.
  - The `MUST_SPLIT` code list can reach 518 characters.
  - A value shared twice in one refusal prints `[Circular]` the second time.
  - Five plant survivors in the refusal text are untested; none is a defect in the shipped code.
- **Lessons, lint ratchet and Main Chat guard (W1-C).**
  - Bash is advised, never blocked, and the advisory is lexical. It is silent on whole-tree commands (`rm -rf .`, `git reset --hard`, `git stash`), globs, `$PWD` paths and `find -delete`. It speaks on reads and plain mentions, and it matches a branch name by substring.
  - A review lesson whose files span tasks of one wave counts once per mission.
  - A legacy lesson line and a new line of the same mission count as two sightings.
  - "seen 20x" is a floor once a lesson passes 20 distinct pairs.
  - Dedupe checks only a proposal's `forbid_regex`.
  - `assert.notEqual(a, a)` is reported as a tautology (it always fails).
  - A board that is not valid JSON switches the Edit guard and the advisory off.
- **Mission rows (P1-9).**
  - Readers older than v0.1.16 count mission rows as malformed. Remove `"record_kind":"mission"` lines before a downgrade or a mixed-version harvest.
  - `mine-lints` and the harvest do not read mission rows.
  - The DONE row is written before the rest of `finish()` (report, proof summary, final event). An error after it ends the run BLOCKED but leaves the DONE row in the file.
  - An orphaned run ended by `/swarm-reset` (not `/swarm-abort`) writes no row.
  - Readers keep only a mission's latest run, so an aborted mission's earlier failure code leaves `Failure codes` (`mission_runs` keeps it).
  - Orchestrator tokens can be counted twice in three cases:
    - a killed resumed run after a setup stop;
    - a board write between a stop row and an abort (a scout run on a stopped board);
    - a clock stepped back between the last board write and the row.
  - A prior row dated ahead of the board drops that board's tokens.
- **One-way door proof (P0-3).**
  - A file past the 12-mutant cap or the time budget rests on its revert mutant, so a verify_cmd that is a test runner but also byte-compares that file (or never calls it yet asserts its bytes changed) vouches for it; the mutant standard holds only for sampled files.
  - In a JS file whose text contains `</` (JSX, any extension) only whole-line comments are neutral; a trailing comment on a code line makes the file non-neutral (fail closed). A code line that starts with `*` (a wrapped multiplication) in such a file is read as a comment line.
  - In `refactor` mode, a JS file with no mutable changed line whose revert mutant survives is accepted and labelled `behaviour-preserving refactor (unproven)` in the decisions log.
  - A task-owned PR-* of type `manual_check` is never run, so a one-way task whose only owned check is one passes plan time and fails honestly with `ONE_WAY_DOOR_UNPROVEN` after one gatefix pass.
  - Non-JS files of a one-way task rest on their four gates (waivers, strict audit, agent-lint, PR-*), alone or beside JS; their revert is advisory, so a release.yml or `package.json` edit that no check reads ships with an `advisory:` note. `.vue` and `.svelte` files are non-JS here, so the logic in their `<script>` blocks is never mutated and rests on those gates too.
  - A shell check counts as crashed, never a kill, only when a signal killed it (exit 128 or more) or it could not run (126 or 127); exit 124 is a timeout. Every other non-zero exit, 1 to 125, is an assertion verdict and a real kill, so a runner that exits with its failure count (mocha) or a `set -e` script passing through a failing command's code still proves a one-way door.
  - The literal-spray warning is a count rule (3 or more literals each in 3 or more cards), so a plan where 3 tasks genuinely write the same 3 literals gets it too; it never blocks.
  - Money by path uses 7 strong words on path-segment boundaries; `src/escrowed.js` and `PaymentIcon.tsx` do not match. The same words also mark UI and config files as one-way doors by path alone: `src/components/invoice-table.tsx`, `src/components/invoice/Table.tsx`, `src/components/wallet-connect/index.tsx`, `src/routes/billing.tsx`, `src/i18n/billing.ts`, `src/billing/types.ts` and `config/payment.config.js` (fail-safe: a two_way card on them is refused with the fix).
- **Verify honesty (W1-B: P1-4, P1-5, P1-7, P1-8).**
  - The constant-check detector reads one property deep (`s => s.used === s.used` passes it); deeper AST tautology analysis is out of scope, and the mutant kill is the backstop.
  - A kill is "the model failed on a later run", with no unmutated control run, so a model that deliberately cheats through global state can still earn `exhaustive`.
  - A hand-typed `red_proven` on a row whose covered files have 0 mutable sites is not re-checked (the ledger is git-tracked and reviewed).
  - A covered file whose every mutable site is an equivalent mutant can never be detected and fails the row `SURVIVING_MODEL_MUTANT`; drop it from the row's `covered_files`.
  - One `verify run` or `mutate` per tree (`.cswarm-verify.lock`): a second waits up to 35 s, then exits 1 `VERIFY_LOCKED`; the lock and the mutant backups are excluded from agent-lint, `cover` and the changed-file list.
- **Integration (INTEG-1, INTEG-2).**
  - The `spawnSync('rm', [...])` argv read stops at 2,000 characters and allows at most 64 spaces around the comma, so an `rm` argv past that is not seen as destructive.
  - The Edit/Write guard and the Bash advisory read `.swarm/board.json` and `.swarm/task-packets.json` without the receipt and binding checks of `loadVerifiedPackets`. They only advise or guard scope; they never admit work.
  - Two static specs are tripwires, not proofs: one forbids `String(error)` in supervisor, shared and hook sources (F1), the other pins `restoreStaging` to `thrownText` (Q12). Both catch the known spellings only.
- **Pane size (P2-16).** The pane registers 72x22 and the README says so, but the audit saw a 72x44 frame in a tall terminal. This stays open until a live run captures the real geometry.

## [0.1.15] - 2026-12-10

Enterprise scale hardening and a $0 soak suite. `skill_version` stays `0.1.0` and `budget-policy.json` is unchanged, so the policy hash (`9da97320…651a5b`) and existing `ADMIT` receipts stay valid; the Sonnet base prompt keeps its 350 spare tokens.

Release gate (offline, $0): `npm run review:check` passes 20/20 with 562 unit tests and 54 Mod tests. The E2E dry run makes 1,358 assertions (`--repeat 2` digest `f691d5cb10aff4ed`; `--repeat 20` gives 20 equal digests over 13,580 assertions), and the soak makes 3,207 assertions per run (`--repeat 2` digest `77be93e914f4beca`). The `npm pack` tarball holds 43 files (907.2 kB packed, 4.0 MB unpacked).

### Added

- **`npm run test:soak`** (`supervisor/enterprise-soak.ts`, `dist/enterprise-soak.mjs`, `scripts/enterprise-soak.mjs`; contributor tooling, not packaged): an offline $0 soak with a fetch tripwire and `--repeat 2` digest equality. It covers:
  - an 8-wave, 20-task milestone with 28 ledger rows, rendered through `hooks/pane-view.tsx` at every wave on both tabs: at most 20 inner rows, 64 columns, the header first and Abort last;
  - ledger and wake-up lines of at most 97 columns;
  - 3,500-line monolith slice drift through real `git diff -U0` (a +120-line insert, an end-straddling rewrite and a fully deleted slice);
  - the real `SwarmEngine` at $0, driven by a scripted transport: `orch-w1` soft-caps at 120,800 tokens and `orch-w1-cont` plans from its checkpoint, then a wave-boundary re-plan of a task that outgrew its budget soft-caps `orch-w2` and `orch-w2-cont` splits it. `CircuitBreaker` soft-cap and `WRAP_UP` transitions are also stepped for 6 waves x 3 orchestrator instances (breaker level, not engine runs);
  - fault injection: a lock left by a genuinely exited child process and a torn lock, each with 6 concurrent holders, the `_redcheck-*` sweep, both STALLED breakers through real engine runs (`REVIEW_STALLED_NO_DIFF`, `REVIEW_STALLED_IDENTICAL_PROOF_FAILURE`, one reviewer run each), red-on-base rejection, mutant byte restoration after a crash, and BFS exhaustive vs. bounded liveness;
  - a 5,000-file polyglot monorepo benchmark.
- **`supervisor/slice-drift.ts`:** `git diff -U0` hunk math that re-anchors `:start-end` refs (`shifted`, `overlap`, `deleted`). Each endpoint is mapped through its own hunk; a slice whose lines were all deleted is dropped from the refs and reported as `-> dropped (deleted)`.
- **`supervisor/repo-noise.ts`:** a deterministic lockfile, minified, generated and vendor classifier, and the scout's single negated noise glob, which gives the same verdict as the classifier for every path.
- **Eval target grader (`shared/schemas.ts`):** `parseEvalTarget`, `resolveEvalTarget` and `gradeFieldCheck` evaluate `field_equals`/`field_at_most`/`field_at_least` targets (`.field`, `[N]`, `[-N]`, `[*]`, `[key=value]`, `.length`). `validateEvalSuite` refuses a field-check target outside that grammar, and the two board-orchestration plan cases, `wave-cap` included, are graded against `packWaves` in Vitest.
- **Eval cases:** 6 new cases bring the suites to 26: an ambiguous P1 ticket, a multi-service monorepo mission, a 20-task chain packed into 8 waves, monorepo read-after-write separation, a nested tsconfig alias import, and a Go service bugfix with red-on-base. The board and budgeting expectations are re-derived from `packWaves` and `measureTask` in Vitest.

### Changed

- **Nearest-ancestor import configs (`FEAT-33`):** imports resolve through the nearest `tsconfig.json`/`jsconfig.json`, `go.mod` and `composer.json` inside the repo. Root-only repos behave exactly as before.
- **`grep_repo`, `list_files` and the scout's root `Grep`** skip repository noise. `list_files` reports how many files it hid. Naming a noise directory, or a noise file itself (`composer.lock`, `schema.generated.ts`), as `path_prefix` still lists and searches it.
- **`coveredFilesDigest`** lists only the covered subtrees' blob OIDs. The digest is unchanged.
- **Wave-boundary receipt refresh (`FEAT-22`)** re-anchors ranged refs before re-measuring, and stores the moved refs with the new receipt.
- **Dashboard:** `paneBodyLines` windows Tab 1 and Tab 2 to the 72x22 pane, with a `+N more` summary row.
- **Tool errors:** nine `cswarm-tools` errors now say how to fix the call: `FILE_NOT_FOUND`, `INVALID_RANGE`, two `INVALID_PATTERN` cases, `EDIT_NOT_FOUND`, `INVALID_EDIT`, `NO_VERIFY_CMD`, `INVALID_BLOCKER`, and `UNAUTHORIZED_EDIT` for read-only agents.

### Fixed

- **Missing proofs line on manual-check stops:** a run that finished with manual checks due sent a `NEEDS_USER` event with no `proof_summary`, so the wake-up had no `Proofs:` line. A "no verification" run, which always lists a manual check, never said `NOTHING WAS VERIFIED` in its wake-up. `NEEDS_USER` now carries an optional `proof_summary`, validated like `DONE`'s (found in a live tmux run).
- **Pane height:** a run with more than 20 body rows (for example 26 ledger rows, which take 52 lines on Tab 2) overflowed the 20-row pane, and the Abort controls could scroll out of view.
- **Slice drift:** a later wave's line-ranged read-only refs were re-sliced by stale line numbers after an earlier wave inserted or removed lines above them, so the worker silently received shifted code.
- **Slice drift endpoints (review):** a hunk straddling a slice's end applied its post-end delta to the end, so `Mono.ts:10-20` with old 18..30 rewritten to 3 lines became `10-10`, and a slice whose lines were all deleted collapsed to a one-line anchor. Both endpoints are now mapped independently, and a deleted slice is dropped.
- **Slice drift paths (review):** `git diff` quoted non-ASCII names (`café.ts`), and the `diff --git` header regex could not split paths with spaces, so those refs were never re-anchored. The diff now runs with `core.quotePath=false` and explicit `a/`/`b/` prefixes (so `diff.noprefix` in user config cannot change the keys), and paths come from `+++ b/<path>` (`--- a/<path>` for a deleted file).
- **Racy proof-ledger waiver order:** `addWaiver` appended waivers in worker completion order, so two concurrent wave-1 workers wrote `T-01, T-02` in one run and `T-02, T-01` in the next. `proof-ledger.json`, the report's waiver table and the E2E proof-ledger note all differed between equal runs, and about 1 in 20 `e2e-smoke --repeat` runs exited 1 after every assertion had passed. Waivers are now stably sorted by `scope_id`, like `entries` and `task_checks`; one task's waivers keep the order its gates ran in.
- **Silent post-assertion failures in the $0 runners (contributor tooling):** a digest mismatch or a cleanup error in `e2e-smoke` set exit 1 without printing why, so the last line only said `FAILED after 1358 assertions`. Both runners now print the reason on their last line. A digest mismatch also names the first diverging line of the normalized input (`line N col C: "…" != "…"`). Sandbox and temp-tree removal is retried (`maxRetries: 5`, `retryDelay: 50`), and a failed removal is reported instead of thrown out of the soak's `finally`. `--compact` no longer cuts the digest-equality and PASSED lines at 25 lines: it elides the middle runs instead. `e2e-smoke --repeat` now accepts 1..20.
- **Noise prefixes and `.map` (review):** a `path_prefix` naming a lockfile or generated file returned `(no matches)`, and the scout glob hid every `*.map` while `list_files` showed first-party ones such as `src/routes.map`. Only source maps (`*.{js,mjs,cjs,css}.map`) are noise now, everywhere. `grep_repo` searches a file named exactly as `path_prefix` past the 1 MiB per-file cap and names any other file it skipped for size.

## [0.1.14] - 2026-12-10

Epistemic verification tiers, a zero-trust BFS property checker and an unhobbled worker harness. `skill_version` stays `0.1.0` and `budget-policy.json` is unchanged, so the policy hash (`9da97320…651a5b`) and existing `ADMIT` receipts stay valid. The Sonnet base prompt (system + tools + worst-case header) is 4,650 of 5,000 tokens, with 350 spare.

### Added

- **`FEAT-39` assurance tiers:**
  - Ledger rows gain `assurance_level` (`exhaustive`, `bounded`, `sampled`, `waived`, `unverified`), `liveness_verdict` and `target_files`.
  - The ledger gains `task_checks` (at most 200), `verification_mode`, `summary_verdict` and `coverage`. v0.1.13 ledgers still load, and their rows count as sampled.
  - `proof_summary` gains `tiers` and `verification_disabled`.
- **`FEAT-39` property checker** (`supervisor/property-checker.ts`, `dist/property-check.mjs`, `scripts/property-check.mjs`, 0 tokens):
  - BFS over a model's states, with boundary-value injection and real-export binding (`SHADOW_MODEL_NO_TARGET_CALL`).
  - Refusal immutability (`SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION`) and the `VACUOUS_*` non-vacuity gates.
  - Tarjan-SCC liveness (`LIVENESS_DEAD_END_OR_TRAP_SCC`, `BOUNDED_CANNOT_DECIDE_LIVENESS` with `undecided_on_bounded`).
  - A strict canonical `[CSWARM_PROPERTY_RECEIPT]` line.
- **`FEAT-39` receipts are claims:**
  - Target files count only if they are changed non-test code inside the worktree. Test, dependency, `.swarm/` and `.git/` paths and out-of-tree symlinks are dropped, and a receipt left with no target is ignored.
  - An exhaustive receipt runs up to 2 single-site mutants of its targets (changed lines first) in at most 6,000 ms. A kill counts only when the same model's receipt turns `ok:false`, so another failing test in the command does not count.
  - With no kill the tier is downgraded to `bounded`. A survivor on a changed line with budget left stops with `PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS`, recorded with a closed-template lesson.
- **`FEAT-40` coverage gate:** `UNCOVERED_CODE_NO_RULE` names every changed non-test file that no passing check covers and no waiver excuses. New waiver gates `wiring` and `layout_or_copy` carry `excused_files` (at most 50).
- **`FEAT-40` report sections:** `report.html` gains "Assurance Tiers", "Waivers & Excused Code" and an Assurance column.
- **`FEAT-40` `verification_mode`** (`standard` | `disabled`):
  - `disabled` is allowed only when the goal or a constraint says "no verification" as an instruction (not negated, questioned or descriptive); otherwise `INVALID_VERIFICATION_OPTOUT`. The engine reads the mode from the anchor-checked mission, never from the ledger file.
  - When disabled: the brief shows a warning line before `/approve`, the ledger is stamped `NOTHING_WAS_VERIFIED`, `report.html` opens with a banner, and the wake-up line reads `Proofs: NOTHING WAS VERIFIED (disabled via "no verification" in brief)`.
- **`FEAT-41` direct planner** (`supervisor/direct-planner.ts`): a 1–2 explicit-file scope with an automated test proof is planned as a single `ADMIT` wave at $0, with 0 orchestrator turns.
- **`FEAT-41` worker tools:**
  - A `[clock: <elapsed>s/<budget>s | turn <n>/<max>]` footer on every executed tool result.
  - Sonnet `diff_worktree`, at most 2,400 bytes.
  - Sonnet `report_blocker`, with kinds `missing_slice`, `broken_toolchain`, `missing_env_or_cred` and `contradictory_spec`. `WORKER_BLOCKER_<KIND>` stops the wave, and telemetry records `blocker_kind`.
- **`FEAT-41` review check #20 `prompt-audit`:** flags ALL-CAPS boosters, `<thinking>` tags, token countdowns, and skills of 60 lines or more.
- **E2E:** a third mission runs the direct planner, real worker tools, a property receipt that is red on base and exhaustive after the fix, and a real mutant kill.

### Changed

- The wake-up line is now `Proofs: <ok>/<total> PRs (<E>E/<B>B/<S>S) · Red/Mut: <R>R/<K>K · Waived: <W>` (at most 97 columns).
- Prompts lost their ALL-CAPS boosters, and the Sonnet rules and result shape are shorter. `engineering-craft` was trimmed.

## [0.1.13] - 2026-12-10

Zero-trust proof gates, a proof ledger, stalled-review triage, risk-first waves and `/swarm-doctor`. `skill_version` stays `0.1.0` and `budget-policy.json` is unchanged, so the policy hash (`9da97320…651a5b`) and existing `ADMIT` receipts stay valid. No system prompt changed. The `<FIX_DISPOSITIONS>` block (at most 450 bytes) goes only to the cycle-2 reviewer, and fixer instructions travel in the fix task's contract.

### Added

- **`FEAT-34` red-on-base bugfix gate** (`supervisor/mutation-gate.ts`, 0 tokens):
  - `BUGFIX_MISSING_REGRESSION_TEST`: a `bugfix` task changed or added no test file (`*.test.*`, `*.spec.*`, `*_test.go`, `*Test.php`, `test/`, `tests/`, `spec/`, `__tests__/`) among its edit targets. Waived only by an approved mission constraint, never by anchor assertions or invariants. A sentence with any other negation, or a question, does not waive (fail-closed). Mutation waivers must name mutation testing, so "no mutation of the input" does not count.
  - Test files are recognized by convention: `*.test.*` / `*.spec.*`, `*_test.go` / `.py` / `.rb`, `test_*.py`, `tests.py`, `conftest.py`, `*_spec.rb`, `*Test` / `*Tests` classes, and `test/`, `tests/`, `spec/`, `__tests__/`. Rust's inline `#[cfg(test)]` modules have no file of their own, so put the regression test in `tests/`.
  - The check runs `verify_cmd` on `.swarm/wt/_redcheck-<worker_id>` at the staging head, with only the worker's test files copied in, for at most `min(verifyTimeoutMs, 15 s)`. If it exits 0, the stop is `BUGFIX_TEST_PASSED_ON_BASE`. Only a completed run with a non-zero exit counts as red; it is logged as a `RED_ON_BASE` decision. A timeout, a signal, an abort, or exit 126/127 (the command could not run) is `BUGFIX_RED_CHECK_INCONCLUSIVE`, which blocks the task (fail-closed). The checkout is removed in `finally`, dependency symlinks first, even when its creation failed partway. Checkouts left behind by a killed supervisor are swept on resume, abort and `/swarm-reset`.
- **`FEAT-34` bounded micro-mutator:**
  - Runs for `feature` and `bugfix` tasks: up to 4 single-token mutants (equality, boundary, boolean and logical operators, chosen round-robin) on added non-comment, non-string, non-logging, non-type lines of non-test edit targets. `==`/`!=` are mutated only in `.go`, `.php` and `.py`.
  - Only source files are mutated (JS/TS, Python, Go, PHP, Ruby, JVM, C#, Rust, Swift, C/C++, Dart), never Markdown, YAML, CSS or HTML. Each file is lexed whole, so lines inside template literals, docstrings, text blocks, Go raw strings and block comments are skipped.
  - Mutant and red-on-base runs set `PYTHONDONTWRITEBYTECODE=1` and a fresh `PYTHONPYCACHEPREFIX`, so stale bytecode can never stand in for a mutant.
  - Every edit target is snapshotted before the first mutant and put back byte for byte afterwards. A `verify_cmd` that regenerates files therefore never leaves a mutant-built copy to be committed.
  - Limits: 10 s in total, `clamp(3 × baseline + 1 s, 1.5 s, 8 s)` per mutant. Each file is snapshotted and restored by SHA-256, and a mismatch throws `MUTATION_RESTORE_FAILED`. It stops at the first kill.
  - If 2 or more mutants complete and none is killed, the stop is `WEAK_TESTS_SURVIVED_ALL_MUTANTS`, listing each surviving `path:line from->to`.
  - Every skip is recorded as a waiver: `wiring_task`, `slow_verify` (baseline over 5 s), `constraint_waiver`, `non_test_verify_cmd`, `no_baseline_duration`, and `insufficient_mutable_operators` (fewer than 2 sites, informational only).
- **`FEAT-35` proof ledger** (`supervisor/proof-ledger.ts`):
  - Stored in `.swarm/proof-ledger.json` (`0600`, atomic, validated on read). A file that belongs to another mission or anchor, or that git tracks, starts fresh, and `report.html` applies the same rule. Commands come only from the anchor-hash-checked board.
  - Each entry holds `proof_id`, `command_sha256`, `status` (`VERIFIED`/`STALE`/`FAILED`), `covered_tree_or_files_hash` (`files:` over the scope plus the files changed since base, or `tree:` for `build` proofs), `last_verified_wave`, `exit_code`, `duration_ms` and `log_path`. The ledger also keeps `mutation_summary`, `waivers`, `cached_reuse_count` and the fixers' dispositions.
  - A non-final wave reuses an unchanged `VERIFIED` row. Covered changes mark rows `STALE`.
  - Before `DONE`, every `PR-*` must be freshly `VERIFIED` against the final staging tree. Rows that are stale or missing are re-run, and any failure blocks with `PROOF_LEDGER_UNVERIFIED`.
  - `DONE` and `BLOCKED` events carry `proof_summary`, and the wake-up adds `Proofs: <v>/<t> PRs · Red/Mut: <r>R/<k>K · Waivers: <n> (<tags | none>)` within 97 columns.
- **`FEAT-36` stalled-review triage:**
  - The fix contract lists the failed finding ids (`OC`/`INV`/`PR`/`STD`), and the fixer's result packet gains `dispositions: [{finding_id, action FIXED|DISPUTED, ref, summary ≤ 100 chars}]`. The result cap bounds and cleans them.
  - A `DISPUTED` ref must be an anchor `PR-*`, or one of the finding's fix files or the wave's own edit targets and read refs that exists in `_staging` with that many lines. Only the fixer that was handed a finding can answer it.
  - Before the next Opus review, the supervisor blocks with `REVIEW_STALLED_NO_DIFF` (staging tree unchanged and not every finding verifiably disputed) or `REVIEW_STALLED_IDENTICAL_PROOF_FAILURE` (same exit code and sha256 of the normalized failure log).
  - Otherwise the cycle-2 reviewer gets `<FIX_DISPOSITIONS>` (at most 450 bytes, `DISPUTED_UNVERIFIED` and `MISSING` marked) after `<REPO_LESSONS>`.
- **`FEAT-37` risk-first waves:** `plan-waves` computes `transitive_dependents_count` and `architectural_risk_score`, and sorts ready tasks by unlocks, then risk, then admitted initial tokens (all descending), then `task_id`. Conflict rules and the 3-per-wave limit are unchanged. `execution-plan.md` task lines end with `unlocks: <N>`.
- **`FEAT-38` `/swarm-doctor`** and `supervisor-cli doctor [--repo <path>] [--json]`:
  - Runs offline in under 500 ms and exits 1 only on a FAIL.
  - Install checks: missing `dist/*.mjs` (FAIL) or bundles older than `supervisor/*.ts` / `shared/*.ts` (WARN, "Run npm run build in <pluginRoot>"), Node >= 24, git >= 2.38, matching versions, measurement mode and the policy hash.
  - With `--repo`: git repo, stale `board.json.lock` with a dead PID, board state, git-tracked `lessons.jsonl`, toolchains.
  - The Mod registers `/swarm-doctor` (one-line reply, 0 LLM turns), and it is in the Skill block.
- **`FEAT-38` `report.html`** (`supervisor/html-report.ts`):
  - Written on every terminal run (`DONE`, `BLOCKED`, `FAILED`, `ABORTED`, including orphaned runs ended by abort or reset) and on `NEEDS_USER`. `0600`, under 45 KB (row caps tighten to fit), no script and no external assets (`default-src 'none'`), and `escapeHtml` on every value.
  - Covers the mission and anchor, waves and tasks with `task_mode`, `test_seam`, `unlocks` and status, review decisions and dispositions, the proof ledger with red-on-base, mutation and waivers, and the token ledger with Warm % and Net %.
  - `/swarm-reset` archives it with `proof-ledger.json`.
- `npm run review:check` gains three static rows: `report.html` escaping with no http(s) or external assets, all 7 slash commands in the Skill block, and lessons built only from closed templates.

### Changed

- **Closed-template lessons:** `lessons-store` builds every rule from a fixed table keyed by (category, template). Its only parameters are the validated trigger code, sanitized extensions and tokens matching `/^[A-Za-z0-9_.:/-]{1,40}$/` (or a closed list). Reviewer findings only choose which standards sentence applies and are never copied. Standards lessons use the trigger `STD` (was `STD-<n>`). Stored rules that are not a template are malformed on read, so a hand-written or harvested free-text lesson never reaches a prompt or the harvest corpus.
- `VerifyRecord` keeps `durationMs`, which the micro-mutator uses as its baseline.
- E2E smoke: stage 5 also checks the proof ledger (every `PR-*` `VERIFIED` at `DONE`, the `DONE` event's `proof_summary`, the 97-column Proofs line), `report.html` (sections, `0600`, < 45 KB, no external references), `doctor --repo --json`, and that `/swarm-reset` archives both files. Digests stay equal under `--repeat 2`.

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

[0.1.16]: https://github.com/anthonykewl20/cswarm-mod/compare/v0.1.15...v0.1.16
[0.1.15]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.15
[0.1.14]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.14
[0.1.13]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.13
[0.1.12]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.12
[0.1.11]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.11
[0.1.10]: https://github.com/anthonykewl20/cswarm-mod/releases/tag/v0.1.10
