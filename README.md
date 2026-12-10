# cswarm-mod

A mission-anchored agent swarm for Claude Code. Main Chat triages your request, scouts the repo, and proposes a mission with an explicit outcome anchor (`OC-*` outcomes, `INV-*` invariants, `PR-*` proofs). Once you approve it, an external supervisor runs budgeted Haiku and Sonnet workers in conflict-free waves on a staging branch. Fresh Opus reviewers gate each wave, and progress and a whole-run token ledger appear in a pane and the status line.

## Architecture

```
hooks/register.ts      Mod shell (Claude Code engine): tools, slash commands, pane, status line,
                       Main Chat lockdown, NDJSON event intake -> UI reducer
hooks/pane-view.tsx    the progress / tokens pane
shared/                pure TS shared by the Mod and Node: schemas + validators, canonical JSON,
                       NDJSON line buffer, UI state reducer, context zones
types/index.d.ts       the plugin's public type contract (run data, telemetry, eval suites, UI state)
supervisor/            Node 24 supervisor, bundled to dist/*.mjs:
                       measure-task, plan-waves, SpawnGate, SwarmEngine, worktree manager,
                       circuit breaker, SDK transport, scout, telemetry, eval promotion,
                       anti-slack checks, repo lessons, multi-repo harvest, the $0 review
                       gate, e2e smoke
skills/                intent-triage (Main Chat), task-budgeting + board-orchestration
                       (orchestrator only: not user- or model-invocable from Main Chat),
                       engineering-craft (hidden: preloaded into coder and reviewer prompts)
agents/orchestrator.md the Opus orchestrator
tests/                 claude plugin test suites only ('claude-code/testing')
spec/                  vitest specs for the supervisor and shared code
scripts/               build, vitest setup, thin wrappers (e2e-smoke, harvest-telemetry, code-review-check)
.claude/commands/      contributor-only /code-review protocol (repo-local; not part of the plugin or the package)
```

`hooks/`, `types/`, `tests/` and `shared/` import no Node built-ins and no npm packages, and use extensionless relative imports only. Everything that touches the filesystem, git or the Agent SDK lives in `supervisor/` and runs as a child process (`dist/supervisor-cli.mjs`), which streams NDJSON events back to the Mod.

A run, end to end:

1. **Triage:** Main Chat may use only `AskUserQuestion`, `Skill`, `ToolSearch` and the `mcp__cswarm-mod__*` tools. It answers, calls `scout_repo` (a read-only Haiku scout, capped at 40k tokens), asks up to 5 outcome questions, or calls `propose_mission`.
2. **Approve:** you run `/approve` or reply unambiguously. Then `dispatch_swarm` launches the supervisor.
3. **Plan:** the orchestrator measures each candidate task with `measure-task` (signed `ADMIT` receipt, or `MUST_SPLIT`), and `plan-waves` packs the admitted tasks into waves of 3 or fewer with 100% `OC-*`/`PR-*` coverage.
4. **Waves:** each wave refreshes its receipts at the staging head. Every worker spawns through the `SpawnGate` (HMAC receipt, policy hash, staging commit, manifest, pinned model and tools) into its own `.swarm/wt/<worker_id>`. A mechanical gate runs `verify_cmd` and commits only the edit targets, then proofs run in `.swarm/wt/_staging`. A fresh Opus reviewer checks the outcome matrix, and if it fails, silent fix cycles run (no Main Chat wake-up) before the wave merges into `swarm/<mission_id>`.
5. **Finish:** an optional `merge_cmd` runs on your branch. Exactly one `DONE`, `BLOCKED` or `NEEDS_USER` event wakes Main Chat.

## Enterprise scale and the $0 soak (v0.1.15)

- **Monorepo imports.** `measure-task` resolves each edit target's imports through its nearest-ancestor `tsconfig.json`/`jsconfig.json`, `go.mod` and `composer.json` inside the repo (for example `apps/web/tsconfig.json` or `services/billing-go/go.mod`), falling back to the root config. Nothing outside the repo is ever read.
- **Repository noise.** `grep_repo`, `list_files` and the scout's root `Grep` skip lockfiles, minified bundles and source maps, `*.generated.*`/`*.pb.go` files and vendored trees (`node_modules/`, `vendor/`, …). The rules are deterministic, path-only checks. `list_files` says how many files it hid. Passing one of those directories, or a noise file itself, as `path_prefix` lists and searches it on purpose. Only source maps (`*.js.map`, `*.css.map`, …) count as `.map` noise; a first-party `src/routes.map` is source.
- **Proof ledger on large repos.** The covered-files digest asks git for blob OIDs of only the covered subtrees (`git ls-tree` with pathspecs). It falls back to one full-tree listing for a whole-repo scope. The digest is identical either way.
- **Cross-wave slice drift.** At each wave boundary, every `path:start-end` ref is carried from its receipt's commit to the staging head through `git diff -U0` hunks before re-measuring. Each endpoint is mapped on its own: a ref below an edit is shifted; an endpoint inside a rewritten hunk lands on the edge of its replacement; a ref whose lines were all deleted is dropped. Every move is reported in a progress line (`-> 620-840 (shifted)`, `-> dropped (deleted)`), so a worker never gets shifted lines.
- **Pane height.** Both dashboard tabs are windowed to the 72x22 pane's 20 inner rows. Live agents, the current wave and live tasks come first on Tab 1, and live and newest ledger rows first on Tab 2. A `+N more (…)` row counts what was folded, so a 20-task, 8-wave milestone never pushes the header or the Abort button out of view.
- **`npm run test:soak`** (`scripts/enterprise-soak.mjs`, $0, offline, fetch tripwire, `--repeat 2` digest equality):
  - an 8-wave, 20-task, 28-row milestone rendered through the real `hooks/pane-view.tsx`;
  - a 3,500-line monolith with +120 lines of drift, an end-straddling rewrite and a deleted slice;
  - the real engine at $0 rolling its orchestrator over at the 120k soft cap twice (initial planning, then a wave-boundary re-plan);
  - fault injection: a lock left by an exited process, `_redcheck-*`, both STALLED breakers through real engine runs, red-on-base, mutator and BFS liveness;
  - a 5,000-file polyglot monorepo benchmark.

## Epistemic verification and an unhobbled harness (v0.1.14)

- **Assurance tiers.** Every proof-ledger row and every task check carries an `assurance_level`: `exhaustive` (a property model's state space was fully explored), `bounded` (explored up to a state or depth limit; not a proof), `sampled` (ordinary example tests), `waived` or `unverified`. Red-on-base or a killed mutant upgrades a sampled task to `bounded`. Liveness on a truncated search is reported as `undecided_on_bounded` (`BOUNDED_CANNOT_DECIDE_LIVENESS`), never as proved. `report.html` has an **Assurance Tiers** table.
- **Zero-trust BFS property checker ($0).** `node scripts/property-check.mjs --model <model.mjs> [--repo <dir>] [--max-states 5000] [--max-depth 30] [--require-liveness] [--json]` explores a model's states breadth-first and prints one canonical `[CSWARM_PROPERTY_RECEIPT] {...}` line (exit 0 ok, 1 failed, 2 usage). It is hardened six ways:
  1. the model must bind real exports of the repo (`targetExports`), and only calls made inside `step` count (`SHADOW_MODEL_NO_TARGET_CALL`);
  2. boundary values around each input range are injected;
  3. a step on a refused precondition must refuse without mutating state (`SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION`);
  4. a model with no reachable transition, no refusal or no invariant fails a `VACUOUS_*` gate;
  5. liveness goals are checked with Tarjan SCCs, and a dead end or trap component fails `LIVENESS_DEAD_END_OR_TRAP_SCC`;
  6. the receipt is strict canonical JSON, and an ok receipt must name its target files and count at least one real call.
- **Property vs mutants ($0).** A receipt is only a claim printed by a command. Its target files count only if they are changed, non-test code files that resolve inside the worktree (never `node_modules/`, `.swarm/`, `.git/` or a symlink out); otherwise the receipt is ignored. An exhaustive receipt then has to earn its tier: the supervisor runs up to 2 single-site mutants of those files (changed lines first, 6 s in total), and a mutant counts as killed only when the same model's own receipt turns `ok:false`. With a kill the proof is `exhaustive`. With none it is downgraded to `bounded`. If a mutant on a changed line completes and survives with budget left, the model cannot tell broken code from working code: `PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS`.
- **Coverage gate.** Before `DONE`, every non-test file changed since the base must be covered by a passing task check or a `PR-*` receipt, or excused by a waiver that names it: `wiring` (wiring tasks) or `layout_or_copy` (CSS, Markdown, text, SVG, script-free HTML). Anything else stops with `UNCOVERED_CODE_NO_RULE: <paths>`. `report.html` lists every excused path under **Waivers & Excused Code**. A sampled task check means only that the task's own verify passed after it changed the file; it is not line coverage. The verification mode is read from the anchor-checked mission, never from the ledger file, and the gate also runs on a resumed run, so a run started before v0.1.14 that merged waves without task checks blocks here (fail-closed).
- **"no verification" opt-out.** A mission may set `verification_mode: "disabled"` only if its goal or a constraint says "no verification" as an instruction (`INVALID_VERIFICATION_OPTOUT` otherwise). A question, another negation in the same clause, or a description such as "login does no verification of the token" does not count. The brief then shows `Verification: DISABLED ("no verification" — report will state nothing was verified)` before `/approve`. The gates are skipped, ledger rows are `unverified`, the ledger is stamped `NOTHING_WAS_VERIFIED`, `report.html` opens with a banner, and the wake-up line reads `Proofs: NOTHING WAS VERIFIED (disabled via "no verification" in brief)`. Otherwise it reads, for example, `Proofs: 3/3 PRs (1E/0B/2S) · Red/Mut: 1R/2K · Waived: 2 (few-ops,wiring)` (at most 97 columns).
- **$0 direct planner.** A mission whose scope is 1–2 explicit files (no directories or globs, no open questions) with an `automated_test` proof is planned as one `ADMIT` wave by `measure_task` and `plan_waves` alone, without an Opus orchestrator. Local 1-hop imports become read-only refs. Anything else falls back to the orchestrator.
- **Unhobbled worker harness.** Every executed tool result ends with `[clock: <elapsed>s/<budget>s | turn <n>/<max>]`. Sonnet workers gain `diff_worktree` (status and diff, at most 2,400 bytes) and `report_blocker` (`missing_slice` takes the bounded NEED_CONTEXT retry; `broken_toolchain`, `missing_env_or_cred` and `contradictory_spec` halt the wave with `WORKER_BLOCKER_<KIND>`, telemetry `blocker_kind` and a closed-template lesson). The prompts lost their ALL-CAPS boosters, and review check #20 `prompt-audit` keeps them out (no booster words, `<thinking>` tags or token countdowns; skills under 60 lines). The Sonnet base prompt now has 350 tokens of headroom under 5,000.

## Zero-trust proofs (v0.1.13)

- **Red-on-base bugfix gate ($0).** A `bugfix` task must change or add a test file among its edit targets (`BUGFIX_MISSING_REGRESSION_TEST`), unless a mission constraint you approved waives regression tests (anchor assertions never waive a gate, and a negated or questioned phrase does not count). The supervisor then checks out `.swarm/wt/_redcheck-<worker_id>` at the staging head, copies in only the worker's test files, and runs `verify_cmd` with a timeout of at most 15 s. If it exits 0 without the fix, the test does not catch the bug (`BUGFIX_TEST_PASSED_ON_BASE`). Only a run that completes with a non-zero exit counts as red. A timeout, a signal, or a command that could not run (exit 126/127) proves nothing and blocks the task (`BUGFIX_RED_CHECK_INCONCLUSIVE`). The checkout is always removed, dependency symlinks first.
- **Bounded micro-mutator ($0).** For `feature` and `bugfix` tasks whose `verify_cmd` is a test runner, the supervisor flips one token at a time on up to 4 added code lines of the non-test edit targets: equality (`===`/`!==`, plus `==`/`!=` in Go, PHP and Python), boundary (`>=`/`>`, `<=`/`<`), boolean (`return true`/`false`) and logical (`&&`/`||`). Only source files are mutated. Comments, strings (multi-line ones included), logging, imports and type lines are skipped. It stops at the first killed mutant. If at least 2 mutants complete and none is killed, the task stops with `WEAK_TESTS_SURVIVED_ALL_MUTANTS`, listing each surviving `path:line` flip. The run is capped at 10 s, each mutant gets `clamp(3 × baseline + 1 s, 1.5 s, 8 s)`, every mutated file is restored and checked by SHA-256 (`MUTATION_RESTORE_FAILED` otherwise), and any edit target a run regenerated is put back to its verified bytes. Wiring tasks, verifies slower than 5 s, non-test verify commands, constraint waivers ("mutation testing is waived") and edits with fewer than 2 sites are skipped, and each skip is recorded as a waiver.
- **Proof ledger.** `.swarm/proof-ledger.json` (`0600`, atomic) records each `PR-*` run: `VERIFIED`, `STALE` or `FAILED`, the command's sha256, the digest of the files it covers (scope plus changed files, or the whole tree for `build` proofs), wave, exit code, duration and log. It also records the red-on-base and mutation counts and every waiver. Commands always come from the anchor-hash-checked board. An intermediate wave reuses a `VERIFIED` proof whose covered files did not change. Before `DONE`, every `PR-*` must be freshly `VERIFIED` against the final staging tree (`PROOF_LEDGER_UNVERIFIED` otherwise). The wake-up adds one line (its v0.1.14 format is above).
- **Stalled-review triage ($0).** After a failed review, the fixer is given the failed finding ids and must answer each with `FIXED` or `DISPUTED` plus a citation (`path:line` or a `PR-*` id). The supervisor checks every citation against `_staging`: it must name the finding's own files (or the wave's) or an anchor proof, and only the fixer handed a finding can answer it. Before paying for another Opus review, it blocks with `REVIEW_STALLED_NO_DIFF` if the fix cycle left the staging tree unchanged without a verified dispute for every finding, and with `REVIEW_STALLED_IDENTICAL_PROOF_FAILURE` if a `PR-*` fails with the same exit code and normalized failure digest as before. Otherwise the cycle-2 reviewer gets a `<FIX_DISPOSITIONS>` block (at most 450 bytes) after `<REPO_LESSONS>`.
- **Risk-first waves.** `plan-waves` orders ready tasks by how many tasks they unlock (transitive dependents), then by an architectural risk score (feature/bugfix +2; +1 per covered `OC`/`INV`, at most +4; +2 when a downstream task reads or edits a non-test edit target), then admitted tokens, then id. Conflict rules and the 3-per-wave limit still apply, and `.swarm/execution-plan.md` shows `unlocks: <N>` on each task.
- **Closed-template lessons.** A lesson's rule is now always one of a fixed set of sentences. Its only parameters are the trigger code, file extensions and strict code tokens, so no reviewer, worker or log prose ever reaches a prompt. Standards findings are recorded under the trigger `STD`, and stored rules that are not a template are rejected on read.
- **`/swarm-doctor`.** An offline check that takes under 500 ms and costs 0 tokens. It reports: whether `dist/` is missing or older than the sources ("Run npm run build in <pluginRoot>"), Node >= 24, git >= 2.38, matching versions, `count_tokens` vs `pessimistic_fallback`, the policy hash, and, for the repo, a stale `board.json.lock`, the board state, a git-tracked `lessons.jsonl` and the detected toolchains. The Mod replies in one line.
- **`report.html`.** On `DONE`, `BLOCKED`, `ABORTED` or `NEEDS_USER`, the supervisor writes `.swarm/report.html` (`0600`, under 45 KB, no scripts or external assets, `default-src 'none'`). It holds the mission and anchor, waves and tasks (`task_mode`, `test_seam`, `unlocks`, status), review decisions and fixer dispositions, the proof ledger with red-on-base, mutation and waivers, and the token ledger with Warm % and Net %. `/swarm-reset` archives it with the ledger.

## Production craft (v0.1.12)

- **Engineering craft.** The hidden `engineering-craft` skill (never visible to Main Chat) is appended to the cached system prompt of Sonnet coders, fixers and the Opus reviewer: deep modules, tests only at the task's `test_seam`, red-green slices, no filler. Task packets may carry `task_mode` (`feature`, `bugfix`, `refactor`, `wiring`) and a one-line `test_seam`.
- **Dual-axis review.** The reviewer returns `spec_verdict` and `standards_verdict`; a wave passes only when both, and every mechanical `OC-*`/`INV-*`/`PR-*` check, pass. Standards fixes cite `STD-<n>`.
- **Anti-slacking gates ($0).** `UNVERIFIED_FINAL_EDIT` (an edit after the last passing verify), `VACUOUS_VERIFY_NO_TESTS` (a test runner that ran nothing) and `UNFINISHED_STUB_MARKER` (`TODO:` / `FIXME:` / stubs in added lines, unless the anchor or the mission constraints allow placeholders) stop a task before it merges.
- **`run_verify` compaction.** The raw output goes to `.swarm/logs/verify-<agent>-<seq>.log` (`0600`). The worker sees a one-line pass receipt of at most 160 bytes (`EXIT 0 (812ms) | Tests 12 passed (12) | raw_log: .swarm/logs/verify-w1-T1-1.log`) or a failure digest of at most 1,000 bytes (hard cap 2,000): exit line, diagnostics first, then the cleaned tail. ANSI codes, spinners and progress bars are stripped, and framework stack frames fold into one line.
- **Duplicate-read guard.** Re-reading lines already read in the same session, with no edit in between, returns `ALREADY_IN_CONTEXT: <path>:<start>-<end> ...` instead of the bytes again (`read_slice` and `read_staging_slice`).
- **Effort routing.** The SDK `effort` is `low` for the scout and Haiku, `high` for Sonnet coders and fixers, `medium` for the Opus orchestrator and `high` for the Opus reviewer. `budget-policy.json` is unchanged, so its hash and existing receipts stay valid.
- **Repo lessons.** Anti-slack stops, verify failures, `NEED_CONTEXT` escalations and failed review axes become lessons in `.swarm/lessons.jsonl` (`0600`, deduplicated by signature, scrubbed, rules of at most 140 characters). `/swarm-reset` keeps the file. Once per wave the best 6 lessons for the wave's file extensions become a `<REPO_LESSONS>` block (at most 700 bytes), placed right after the mission and outcome anchor in the orchestrator, Sonnet worker and fixer, and reviewer prompts. The Sonnet header budget includes the full block, so `measure-task` never underestimates.
- **Polyglot import calibration.** `measure-task` flags unlisted imports through `tsconfig.json` / `jsconfig.json` aliases (JSONC, one local `extends`, `baseUrl`, `paths`), `composer.json` PSR-4 (`use`, grouped `use`) and `go.mod` packages, plus relative TS/JS/Python imports. Repos without these configs are left alone.
- **Worktree toolchain.** Worktrees symlink an untracked `node_modules` / `vendor` from the repo root (excluded as `/node_modules`, `/vendor` in `info/exclude`; unlinked before teardown), and verify commands find `node_modules/.bin` and `vendor/bin` first on `PATH`. Workers can never edit inside a dependency tree.

## Requirements

| Requirement | Version |
|---|---|
| Claude Code | 2.1.340 or later (tested on 2.1.340) |
| Node.js | 24 or later (`engines.node` is `>=24`; the bundles target `node24`; tested on v24.18.0) |
| Git | 2.38 or later (tested on 2.43.0); the supervisor uses `git worktree` |
| Agent SDK | `@anthropic-ai/claude-agent-sdk@0.3.339`, pinned exactly and kept external to the bundles, so it must be present in `node_modules/` |

## Build and test

```bash
npm ci
npm run check          # build (typecheck + bundle) -> test:unit -> test:mod -> test:e2e -> validate:mod
npm run test:e2e       # node scripts/e2e-smoke.mjs --dry-run
npm run review:check   # the $0 mechanical review gate (below)
```

| Script | What it runs |
|---|---|
| `npm run build` | `tsc` for the Mod and Node configs, then esbuild bundles `supervisor/*` into `dist/*.mjs` |
| `npm run test:unit` | `vitest run` over `spec/**/*.spec.ts` |
| `npm run test:mod` | `claude plugin test .` over `tests/` |
| `npm run test:e2e` | sandbox end-to-end smoke, offline (below) |
| `npm run test:e2e:idempotent` | the same smoke twice from scratch (`--repeat 2 --compact`), requiring equal scenario digests |
| `npm run validate:mod` | `claude plugin validate --strict .` |
| `npm run telemetry:harvest` | the multi-repo $0 telemetry and eval harvester (below) |
| `npm run review:check` | the $0 mechanical review gate (below) |

### The E2E smoke (`scripts/e2e-smoke.mjs`)

`--dry-run` is the default, also when no flag is given. It makes zero model calls and zero network calls: model credentials and `CLAUDECODE` / `CLAUDE_CODE_*` are removed from the environment, `TZ` is pinned to UTC, and any `fetch` throws `UNEXPECTED_NETWORK_IN_DRY_RUN`. It rebuilds a real git repository at `<realpath /tmp>/swarm-sandbox` on branch `trunk`, then:

- checks admission (`MUST_SPLIT` for a ~270 KB module on both tiers, `unlisted_imports`, line-range slices) and wave planning;
- proves the `SpawnGate` rejects an unreceipted task and a manifest mutated after it was measured;
- runs a 2-wave `SwarmEngine` whose scripted agents make real edits. That includes one silent review-fix cycle, real `npm test` gates, a `verify_cmd` over 450 characters that the gate clamps in every `current_action` write, a receipt refresh before wave 2, and `git merge --ff-only swarm/<id> && npm test` on `trunk`;
- streams the NDJSON through the UI reducer and checks the telemetry (with the turn-1 estimator fields), eval promotion, the proof ledger (every `PR-*` `VERIFIED` at `DONE`, `0600`), `report.html`, `supervisor-cli doctor --repo`, and `/swarm-reset` (which archives the ledger and the report);
- runs a second mission end to end on the same repo after the reset;
- runs a third mission through the $0 direct planner (0 orchestrator calls): the worker goes through the real cswarm tools (clock footer on every result, `diff_worktree`), its `PR-1` is a property model that fails on the base and earns an exhaustive receipt after the fix, and the property-vs-mutant check kills at least one mutant;
- harvests two temp repos with `telemetry:harvest`, twice: the second pass adds nothing, and a secret the scrubber cannot parse is quarantined (`--strict` exits 1);
- checks the TUI geometry: pane text within 64 columns, the ledger and wake-up Markdown within 97, the lockdown refusal within 95 characters, no `U+FFFD` and no `[[`.

The sandbox and every temp directory it made are removed afterwards, pass or fail.

```bash
node scripts/e2e-smoke.mjs --dry-run --repeat 2 --compact  # twice from scratch, equal digests, <= 25 lines
node scripts/e2e-smoke.mjs --dry-run --keep-sandbox   # keep /tmp/swarm-sandbox for inspection
node scripts/e2e-smoke.mjs --live-smoke               # MANUAL, billed: 1 real Haiku scout + 1 one-turn SDK worker
```

`--live-smoke` is never run by `npm run check`.

## Install

`dist/` and `node_modules/` are not committed. Wherever the plugin's files end up, run `npm ci && npm run build` in that directory once (and again after each update) before the first run. Until you do, the skill scripts reply `BUILD_MISSING` and the supervisor cannot start.

**Local checkout (development):**

```bash
git clone https://github.com/anthonykewl20/cswarm-mod.git
cd cswarm-mod
npm ci && npm run build
claude --plugin-dir /path/to/cswarm-mod
```

**From the marketplace in this repository** (`.claude-plugin/marketplace.json`):

```
/plugin install cswarm-mod --marketplace anthonykewl20/cswarm-mod
```

Then run `npm ci && npm run build` in the directory Claude Code installed the plugin into (under `~/.claude/plugins/`), and restart Claude Code.

## Token measurement modes

`measure-task` measures every task's turn-1 context before admitting it. It has two modes and records which one it used in the receipt's `measurement_mode`:

- **`exact_count_tokens`:** when `ANTHROPIC_API_KEY` is set in the supervisor's environment, the slices are counted with the Messages `count_tokens` endpoint. Counting costs no model tokens.
- **`pessimistic_fallback` (deterministic):** without an API key, for example under a Claude subscription login, each piece is estimated as `ceil(bytes / 2.0)` tokens and the tier's `basePromptFallbackTokens` (3,000 to 6,000, from `budget-policy.json`) is added. This overestimates on purpose, so more tasks come back `MUST_SPLIT` than under exact counting.

## Prompt caching

Every orchestrator, worker and reviewer CLI child runs in one shared, git-free directory
(`.swarm/cache/agent-cwd`, mode 0700) with a static per-tier system prompt, so the CLI's
working-directory and git context is identical across agents. Worker messages open with the
mission and its outcome anchor before the task and its file slices. Within a wave, the first worker
of each tier starts at once and its same-tier siblings start as soon as its turn-1 usage arrives
(its prompt prefix is cached by then), when it ends, or after 12 s. The token ledger shows two
cache figures: **Warm Reuse** (`hit / (hit + in)`) and **Net Cache** (`hit / (in + hit + wr)`).

## Slash commands

The Mod handles each of these itself, without a model call. The person must run them: the model cannot reach them through the Skill tool.

| Command | Effect |
|---|---|
| `/swarm <goal>` | fast-track a goal: it is submitted as your next turn for triage, and a proposal with no open questions launches as approved |
| `/approve` | approve the pending proposal and launch the supervisor; refuses a proposal marked `STALE_ON_EDIT` (you asked for a change after it was proposed) |
| `/swarm-status` | show the progress dashboard |
| `/swarm-tokens` | show the whole-run token ledger |
| `/swarm-abort` | abort the running swarm now (uncommitted worker edits are saved to `.swarm/logs/<task_id>.partial.diff`; streamed token rows close as `PARTIAL_ON_ABORT`) |
| `/swarm-reset` | archive a finished or orphaned run (board, plan, proof ledger, `report.html`) into `.swarm/archive/` and return to idle; refuses while a run is live ("a swarm is RUNNING; /swarm-abort it first"), and the supervisor's own `reset` refuses a live supervisor PID with `SWARM_ALREADY_RUNNING` |
| `/swarm-doctor` | check the install and this repo offline in one line: dist freshness, Node, git, versions, measurement mode, policy hash, board lock and state, tracked lessons, toolchains (`node dist/supervisor-cli.mjs doctor --repo . [--json]` from a shell) |

## Context caps per tier

From `skills/task-budgeting/config/budget-policy.json`. `maxInitial` is the most a task's measured turn-1 context may be: `softCap - dynamicReserve`.

| Tier | Model / effort | maxInitial | Soft cap | Hard cap | Max turns |
|---|---|---|---|---|---|
| Scout | claude-haiku-5-5 / low | n/a | n/a | 40,000 | 2 |
| Haiku worker (read-only) | claude-haiku-5-5 / low | 59,808 | 80,000 | 95,000 | 4 |
| Sonnet worker | claude-sonnet-5-5 / high | 46,848 | 120,000 | 150,000 | 8 |
| Opus orchestrator | claude-opus-5-5 / medium | n/a | 120,000 | 150,000 | n/a |
| Opus reviewer | claude-opus-5-5 / high | n/a | 120,000 | 150,000 | 2 review cycles |

A Haiku task is admitted only if its worst case (`measured_initial + dynamicReserve`) is 80,000 tokens or less. The effort column is the SDK `effort` each role runs at; the policy's `thinking` field for Sonnet stays `medium` (the spawn gate checks it separately), so the policy hash is unchanged.

## $0 telemetry calibration

Every worker attempt appends one row to `<repo>/.swarm/telemetry/outcomes.jsonl`, outside `skills/`. Two scripts read it and never call a model:

```bash
node skills/task-budgeting/scripts/analyze-telemetry.mjs --repo <repo> [--strict] [--format json|markdown|both] [--out <path>]
node skills/task-budgeting/scripts/promote-failure-to-eval.mjs --repo <repo> [--skill all|task-budgeting|board-orchestration|intent-triage] [--out <path>]
```

- **`analyze-telemetry`** groups attempts by skill version, policy hash and tier. It proposes budget-policy changes as validated JSON diffs for a person to apply, and never writes `budget-policy.json` itself.
- **`promote-failure-to-eval`** turns failed or risky attempts into eval cases for the skill that should have prevented them. It scrubs secrets and machine paths (`<REPO_ROOT>`, `<HOME>`, `<TMP_PATH>`), and it refuses to write into a committed `evals.json`.

Since v0.1.11 each attempt also records production-calibration fields (all optional, so v0.1.10 rows still read): `estimate_mode` (`count_tokens` or `pessimistic_fallback`), `admitted_initial_tokens`, `admitted_slice_bytes`, `turn1_actual_tokens` (fresh input + cache read + cache write on turn 1), `verify_duration_ms`, `need_context_category` (from the shape of what a `NEED_CONTEXT` asked for, never the path) and `file_extensions` (of the edit targets, no file names). `analyze-telemetry` turns them into **turn-1 estimator accuracy**: `inflation_ratio = admitted_initial_tokens / turn1_actual_tokens` by mode and primary extension (p50, p95, min, max). It flags `FALLBACK_OVERCONSERVATIVE` (at least `--min-samples` rows, p50 above 1.45, no cap breach; it names a safe bytes-per-token divisor) and `FALLBACK_UNDERESTIMATING` (any ratio under 0.90). Rows without the fields count as legacy rows (`ratio_samples: 0`).

### Multi-repo harvest (`npm run telemetry:harvest`)

```bash
npm run telemetry:harvest -- --repo <repo-or-.swarm-backup> --scan-root <dir> [--max-depth 3] \
  [--out-dir .eval-staging] [--min-samples 5] [--ignore-candidate <cand_id>] [--dry-run] [--json] [--strict]
```

The harvester finds `.swarm/telemetry/outcomes.jsonl` and `.swarm/lessons.jsonl` in repos, and `telemetry/outcomes.jsonl` and `lessons.jsonl` in `.swarm` backups, under each `--scan-root`. The walk is bounded by depth. It never follows symlinks, skips `.git`, `node_modules`, `.swarm`, `dist`, `build`, `coverage`, `vendor`, `.next`, `target` and `.eval-staging`, and counts unreadable directories and malformed lines instead of failing. Each source is staged only as `repo_<sha256(realpath)[:10]>`, and commit ids are hashed. Every staged string is scrubbed, then checked again by a leak verifier. A record that still holds a secret prefix, a host path (`/home/`, `/Users/`, `/tmp/`, `C:\Users\`), an email or the local username is quarantined, and `--strict` then exits 1. It writes, with `0700` directories and `0600` files:

- `.eval-staging/manifest.json`: anonymous repo stats, harvested outcome ids, and each candidate's status (`pending_review`, `promoted` or `ignored`);
- `.eval-staging/corpus/outcomes.merged.jsonl`: deduplicated across repos, so the same attempt in a repo and its backup is stored once;
- `.eval-staging/corpus/lessons.merged.jsonl`: repo lessons merged by signature (occurrences summed once per source lesson, `repo_tags`, no mission ids);
- `.eval-staging/candidates/<skill>.candidates.json`: `skill-creator` suites, deduplicated against the committed `skills/<skill>/evals/evals.json` and against everything already staged or ignored (`--ignore-candidate` makes a dismissal stick);
- `.eval-staging/calibration/calibration-report.{json,md}`: cross-repo groups, turn-1 estimator accuracy, Warm Reuse % and Net Cache % per tier, and read-only `budget-policy.json` diff proposals.

A second harvest of the same sources adds nothing. `.eval-staging/` is gitignored and never in the npm package.

## Contributor review (`npm run review:check`, `/code-review`)

`npm run review:check` is the $0 mechanical review gate. It makes no model calls, and its children run with network opt-outs. It prints a scorecard of at most 35 lines, and shows a check's full output only if that check fails:

1. **Static Mod and safety audit.** `hooks/`, `shared/`, `types/` and `tests/` must have no Node or npm imports, no `.ts`/`.js` import suffixes, no `h`/`Fragment` imports, no `$.theme.set/clear`, no `backgroundColor`, and a `next.called` check in every block-bodied `.catch`. Each `skills/*/SKILL.md` must be under 60 lines with the right visibility flags. Every `current_action` write in `supervisor/` must go through `clampCurrentAction`, and `.eval-staging/` must be gitignored and outside `"files"`. `supervisor/html-report.ts` must escape `& < > " '` in every interpolation next to markup and name no http(s) URL or external asset. All 7 slash commands must be in the Skill block, and `lessons-store` must build rules only from its closed template table. Check #20 `prompt-audit` scans the skills and `supervisor/prompts.ts` / `tier-prompts.ts` for ALL-CAPS boosters, `<thinking>` tags and token countdowns.
2. **Build, validator and double-pass test gate.** It runs `npm run build`, both `tsc --noEmit` configs, and `claude plugin validate --strict` for the plugin and the standalone `marketplace.json` (0 errors, 0 warnings, 0 advice). Then the Vitest suite, `claude plugin test .`, the E2E dry run twice with equal digests, and `npm pack --dry-run` (no `.eval-staging/`). Last, it checks that `git status --porcelain` is unchanged.

`.claude/commands/code-review.md` is the contributor protocol for `/code-review`. Step 1 runs `npm run review:check` and stops on any failure. Step 2 is a fresh, read-only Opus review of the diff. The file is repo-local: `claude plugin validate --strict .` reports nothing for it (0 errors, 0 warnings, 0 advice), and it is not in the package. In this repo it takes the place of Claude Code's built-in `/code-review`. `dist/code-review-check.mjs` and `scripts/code-review-check.mjs` are contributor tooling and are not shipped either.

## Skill evals

`skills/*/evals/evals.json` follows the format Claude Code's local `skill-creator` reads. Each case has `id`, `name`, `prompt`, `expected_output` and `files`. `assertions` is a list of concrete, objective text statements, and each one becomes a grader. Structured deterministic checks live in `machine_checks: { id, type, target, expected }[]`. `validateEvalSuite` in `shared/schemas.ts` enforces this shape.

## License and attribution

The deep-module, test-seam, red-green and dual-axis review ideas in `skills/engineering-craft/` draw on [`mattpocock/skills`](https://github.com/mattpocock/skills) by Matt Pocock, used under the MIT License.

The zero-trust proof gates of v0.1.13 (red-on-base regression checks, mutation-based test-strength checks and the proof ledger) draw on [`DeadInternetStudios/100x-engineer-skill`](https://github.com/DeadInternetStudios/100x-engineer-skill), used under the MIT License.
