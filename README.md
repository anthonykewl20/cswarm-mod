<p align="center">
  <img src=".claude-plugin/icon.png" width="64" height="64" alt="cswarm-mod icon">
</p>

<h1 align="center">cswarm-mod</h1>

<p align="center"><b>Antigravity-style multi-wave Swarm Mod &amp; zero-trust supervisor for Claude Code.</b></p>

<p align="center">
  <a href="#60-second-quickstart">Quickstart</a> ·
  <a href="#what-changes-when-you-enable-cswarm-mod">What changes</a> ·
  <a href="#try-it-locally-in-90-seconds">Try it</a> ·
  <a href="#dashboard-commands-and-the-proof-pipeline">Dashboard &amp; proofs</a> ·
  <a href="#research-foundation-and-reproducible-telemetry">Research &amp; telemetry</a> ·
  <a href="#security-boundaries-permissions-and-limitations">Security &amp; limits</a> ·
  <a href="#reference">Reference</a>
</p>

<p align="center">
  <img alt="version 0.1.17" src="https://img.shields.io/badge/version-0.1.17-d97757">
  <img alt="Claude Code >= 2.1.340" src="https://img.shields.io/badge/Claude%20Code-%E2%89%A52.1.340-d97757">
  <img alt="Node >= 24" src="https://img.shields.io/badge/node-%E2%89%A524-3c873a">
  <img alt="strict validate 0/0/0" src="https://img.shields.io/badge/strict%20validate-0%2F0%2F0-2ea043">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue">
</p>

Quick questions and one-file edits stay native. For a change across 2+ files, Main Chat stages a short plan (files, checks, verify commands, guards) that the Swarm panel previews; nothing runs until you `/approve`. The plan becomes an explicit outcome anchor (`OC-*` checks, `INV-*` guards, `PR-*` proofs). A local supervisor then runs budgeted Haiku and Sonnet workers in isolated git worktrees, wave by wave, on a staging branch; $0 mechanical gates and a fresh Opus reviewer decide what merges. Main Chat stays quiet until one wake-up says what was proven, what was not, and where the commits are.

![Two cards. Left: Main Chat scouts the repo, stages the plan with a one-line Propose mission row (strings-slugify · 2 files · 4 checks · 2 verify cmds) and a two-line reply ("Staged plan strings-slugify. Review in the Swarm panel, then /approve or reply to adjust.") and starts it with /approve. Right: the docked 72x22 Swarm panel, titled Swarm · Plan ready, previews the goal, files, four numbered checks, two verify commands and two guards above Approve, Dismiss and Hide buttons.](./docs/assets/hero-split-tui.svg)

<sub>Rendered to SVG by the pane's own frame renderer (`paneAsciiFrame`) and the real reply formatters, using the figures of the live `strings-slugify` run.</sub>

## 60-second quickstart

| Requirement | Version |
|---|---|
| Claude Code | 2.1.340 or later |
| Node.js | 24 or later |
| Git | 2.38 or later (the supervisor uses `git worktree`) |

**Option A: git clone (build once).** `dist/` is gitignored, so a fresh clone has no bundles until you build them; until then the scripts answer `BUILD_MISSING`.

```bash
git clone https://github.com/anthonykewl20/cswarm-mod.git
cd cswarm-mod && npm ci && npm run build
cd /your/repo && claude --plugin-dir /path/to/cswarm-mod
```

Then type `/swarm-doctor` in Claude Code. It checks the install and the repo offline and costs 0 tokens.

**Option B: pre-built release tarball (no build step).** Download `cswarm-mod-0.1.17.tgz` (1,505,488 bytes, packed) from the `v0.1.17` GitHub Release; it already contains `dist/`.

```bash
mkdir cswarm-mod && tar -xzf cswarm-mod-0.1.17.tgz -C cswarm-mod --strip-components=1
cd cswarm-mod && npm install --omit=dev
cd /your/repo && claude --plugin-dir /path/to/cswarm-mod
```

**Option C: the marketplace in this repository.** Run `/plugin install cswarm-mod --marketplace anthonykewl20/cswarm-mod`, then `npm ci && npm run build` in the directory Claude Code installed it into (under `~/.claude/plugins/`), and restart Claude Code.

## What changes when you enable cswarm-mod

| Area | Vanilla Claude Code | With cswarm-mod | Tradeoff / when it differs |
|---|---|---|---|
| Main Chat tools | Main Chat reads, edits, runs and delegates directly | In `auto` mode (the default) native tools work as usual while nothing runs: greetings, questions and one-file edits never become a swarm. While a swarm launches or runs, `Edit`/`Write`/`NotebookEdit`/`Bash`/`Agent` wait (`Swarm is running in the background. Wait for completion or run /swarm-abort first.`). `strict` mode also holds `Read`/`Grep`/`Glob`, so Main Chat only plans and scouts; `off` leaves Main Chat fully native. GitHub reads go through `gh_read` (read-only `gh`, $0) and local repo facts through `scout_repo`, a read-only Haiku scout capped at 8 turns and 40k tokens | Main Chat edits pause while a swarm runs, so two writers never touch the tree at once |
| Starting work | The model starts editing when it decides to | For 2+ files, a risky fix or an explicit `/swarm`, `propose_mission` stages a flat plan (`id`, `goal`, `files`, 1–5 `checks`, 1–4 `verify` commands, optional `guards`, `tickets`, `spec_file`, `env_verified`) and answers in two lines. A plan workers cannot carry out is refused before staging with a `PREFLIGHT_*` code: more than 5 tickets or 12 files, a host-only step (gh, safe-merge, SSH, live DEV), an unrunnable verify, or a ticket that can be neither fetched nor found in the spec. A hedge ("starting point", "if unavailable") is staged with an advisory note instead. A literal quoted or backticked in a mission field is mandatory: a plan that drops it is refused. Otherwise the Swarm panel opens on a Plan Preview with `[ Approve ]  [ Dismiss ]`. Only your `/approve` (or an unambiguous reply in a later turn) launches it. Talking about something else sets the draft aside quietly: no nag, no re-proposal. A 1–2-file mission with an automated test proof is planned by the $0 direct planner with 0 Opus orchestrator calls | One extra turn before multi-file changes. `/swarm <goal>` fast-tracks a plan |
| What you see while it runs | Tool calls stream into the chat | 0 mid-run chatter in Main Chat. A docked 72x22 Swarm panel (Progress, Usage) shows a `✓ Plan  ▸ Code  · Verify  · Review  · Merge` stepper and a `4/4 checks · 2/2 guards · 2/2 verified` footer; the status line (`Swarm · Wave 1/2 · Coding · 1/3 tasks · 66.7k tokens`) appears only while background work runs. On a narrow terminal (96x24) the pane falls back to an inline box (`UNPLACED_FALLBACK`) that keeps the title, tab row, footer and buttons | Detail lives in the panel and in `/swarm-status`, not in the chat scrollback |
| Context per agent | One growing conversation | Each task's turn-1 context is measured and admitted by an HMAC-SHA256-signed receipt (at most 46,848 tokens for Sonnet, 59,808 for Haiku), with `path:start-end` line slices. Slices are re-anchored endpoint by endpoint across waves through `git diff -U0`. Up to 3 workers per wave, each in its own git worktree with `node_modules`/`vendor` symlinked and nearest-ancestor `tsconfig`/`jsconfig`/`go.mod`/`composer.json` import resolution; lockfiles, minified and generated files are filtered out of search | A task too big for its tier comes back `MUST_SPLIT` and is split, which can add a wave |
| Where commits land | Your working branch | Merged wave commits go to a staging branch, `swarm/<mission_id>`. Your base branch is untouched until you inspect and merge it yourself, and the wake-up states exactly how far ahead the staging branch is | One `git merge --ff-only swarm/<mission_id>` at the end |
| Verification | Whatever the model chose to run | Zero-trust: every `PR-*` proof is re-run by the supervisor against the final staging tree, bugfix tests must fail on the base, and mutants must be killed. Changed stateful code gets a BFS-checked property model tracked in a git-committed `verify/ledger.tsv`, and each check is reported at its exact tier (`exhaustive`, `bounded`, `sampled`, ...). A run whose brief says "no verification" skips the gates and every report says `NOTHING WAS VERIFIED` | The gates cost wall-clock time (bounded per gate), not model tokens |

## Try it locally in 90 seconds

A scratch repo with one planted boundary bug: `inRange(1, 1, 10)` should be `true` but returns `false`, and the existing test does not notice.

```bash
rm -rf /tmp/cswarm-try && mkdir -p /tmp/cswarm-try/src /tmp/cswarm-try/test && cd /tmp/cswarm-try && git init -q -b main
echo '{ "name": "cswarm-try", "private": true, "type": "module", "scripts": { "test": "node --test" } }' > package.json
printf 'export function inRange(n, lo, hi) {\n  return n > lo && n <= hi\n}\n' > src/range.js
cat > test/range.test.js <<'EOF'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inRange } from '../src/range.js'
test('a value inside the range', () => assert.equal(inRange(5, 1, 10), true))
EOF
git add -A && git commit -qm "scratch repo with a boundary bug" && npm test
claude --plugin-dir /path/to/cswarm-mod
```

In Claude Code:

```text
/swarm-doctor
/swarm inRange(n, lo, hi) in src/range.js must include its lower bound, so inRange(1, 1, 10) is true. Add a regression test to test/range.test.js; npm test proves it.
```

`/swarm` submits the goal as your next turn. If Main Chat asks a question or shows a proposal, answer it or run `/approve`. What to look for:

- **$0 direct planner:** two explicit files and an `automated_test` proof, so the plan is one wave with no `orch-w1` row in Tab 2.
- **Red-on-base:** the supervisor copies only the new test into `.swarm/wt/_redcheck-*` at the base and requires it to fail there; a test that passes without the fix is rejected (`BUGFIX_TEST_PASSED_ON_BASE`).
- **Mutant kill:** one token on the changed line is flipped (for example `>` to `>=`) and the tests must catch it.
- **Report:** `.swarm/report.html` lists the proof ledger, assurance tiers, mutants and waivers. `git log --oneline main..swarm/<mission_id>` shows the staged commit; `main` has not moved.

This spends real model tokens (a Haiku scout, one Sonnet worker and one Opus review; the 2-file slugify mission in the captures used 32.2k tokens in about 18.5 s).

## Dashboard, commands and the proof pipeline

![Three cards. Left: the Progress tab during wave 1 (Swarm · Wave 1/1 · Coding, the stepper, the live Sonnet worker editing src/strings.js, and the 0/4 checks · 0/2 guards · 0/2 verified footer). Middle: the Usage tab for the finished strings-slugify run: 32.2k tokens · 99.9% warm cache · 66.0% net, a per-agent table for scout-1, w1-T-01 and rev-w1, and the split Opus 21% · Sonnet 55% · Haiku 24%. Right: plain-language replies from /swarm-mode strict, /swarm-doctor (passed, 12 of 12 checks; then 2 issues on a repo with a stale lock and a git-tracked lessons file) and /swarm-reset.](./docs/assets/pane-tabs-and-doctor.svg)

![Two cards. Left: the DONE wake-up Main Chat receives: Swarm finished strings-slugify: 4/4 outcomes proven, 1 wave, 1 commit. Branch: swarm/strings-slugify (1 commit ahead of main; main untouched), outcomes and proofs, the proofs line and token usage, with no ## headings. Right: the live run's .swarm/report.html: both proofs VERIFIED and sampled, assurance tiers, 1 of 1 mutants killed; below it, an exhaustive 7-state BFS receipt from a separate live run.](./docs/assets/wakeup-and-proof-report.svg)

<sub>Both images are rendered by the real renderers and formatters from the live run's figures; the `/swarm-doctor` lines are real CLI output.</sub>

All 9 commands are handled by the Mod itself: **0 model tokens**, and the model cannot run them through the Skill tool.

| Command | Effect |
|---|---|
| `/approve` | approve the pending proposal and launch the supervisor; refuses a proposal marked `STALE_ON_EDIT` |
| `/swarm <goal>` | fast-track a goal: it is submitted as your next turn, and a proposal with no open questions launches as approved |
| `/swarm-status` | open the Swarm panel on Progress (`Opened Swarm panel (Progress)`) |
| `/swarm-tokens` | open the Swarm panel on Usage: totals, a per-agent table and the Opus/Sonnet/Haiku split |
| `/swarm-abort` | abort now; uncommitted worker edits are saved to `.swarm/logs/<task_id>.partial.diff` |
| `/swarm-reset` | archive a finished or orphaned run into `.swarm/history/<ts>-<mission>-<run_id>/` and return to ready (`Archived swarm board and reset panel to ready`); refuses while a run is live. `/swarm-reset --force` also moves a store nobody can read (a board whose event log cannot be replayed either) to `.swarm/quarantine/<ts>/`; the plain reset names it when it refuses |
| `/swarm-doctor` | offline install and repo check (dist freshness, Node, git, versions, measurement mode, policy hash, board lock, lessons store, toolchains, and an informational `gh`/`actionlint`/`zizmor` and workflow-audit line): `Swarm doctor passed (12/12 checks, 12 ms)`, or `Swarm doctor found 2 issues (10/12 passed, 13 ms)` with one line per issue within 88 columns |
| `/swarm-verify [status \| cover \| run \| mutate \| lints]` | the git-tracked verify ledger (`verify/ledger.tsv`), $0 and offline: `status` (the default, under 30 ms) gives each row `pass`, `STALE`, `BROKEN`, `FAIL`, `NEVER_FAILED`, `NEVER_RUN` or `WAIVED`; `cover` gives each changed file `COVERED`, `WAIVED`, `NO RULE`, `STALE` or `BROKEN` (exit 1 unless every file is COVERED or WAIVED); `run` re-checks the models and mutates each one on every run with an adaptive cap (`pass <id>. <kind>, <tier> (<N> states)` or `FAIL <id>. ...`, with `SURVIVING_MODEL_MUTANT`, `VACUOUS_CONSTANT_CHECK` and `PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS` when the model is too weak: strengthen it until a mutant of every covered file makes it fail; a file whose every mutant is equivalent cannot be detected: drop it from `covered_files`); each model run and each mutant runs in its own process with a hard timeout (30 s; a runner watchdog kills its own process group even if the caller dies; a mutant that times out or crashes counts as killed only beside at least one real assertion kill, and keeps the row `bounded`; its file is restored in `finally`, or by the next `run` or `mutate` from `.cswarm-mutant-backup.<pid>` only if the file still holds that mutant: an edited file is left as is, with a warning; Ctrl-C or SIGTERM kills the runners, restores the file and exits 130/143; one `run`/`mutate` per tree holds `.cswarm-verify.lock`, a second waits up to 35 s then exits 1 `VERIFY_LOCKED`, and `status`/`cover` say `VERIFY_LOCKED` while it is held; a covered file whose only detected mutants crashed or timed out is never `COVERED`); known limit: a constant-check one property deep, or a model cheating via global state, is not caught; `mutate` records `mutants=<killed>/<tested>/<total_sites>` and only ever lowers a row (a `FAIL`, `NEVER_RUN`, `NEVER_FAILED` or `STALE` row prints its status, exit 1: run `verify run` first). The same as `node dist/supervisor-cli.mjs verify <status\|cover\|run\|mutate>`. `lints` shows the read-only `verify/agent-lint.json` rule proposals mined from outcomes and lessons (`supervisor-cli mine-lints`) |
| `/swarm-mode [auto \| strict \| off]` | `auto` (default): native tools for quick tasks, swarm for multi-file changes, edits wait while a swarm runs. `strict` (alias `locked`): Main Chat plans and scouts only. Bash is advised, not blocked: while a blocked board exists, a command naming its scope or `swarm/<id>` branch gets a short advisory, never a denial. `off` (aliases `unlocked`, `direct`): native tools only, a swarm runs only when you type `/swarm`. No argument shows the mode |

Claude can also open the panel itself with `open_swarm_panel` (`{tab?: "progress" \| "usage"}`, 0 tokens), for example when you ask to see the TUI.

**How a claim becomes "proven".**

- **Assurance tiers.** Every proof and task check carries a tier:
  - `exhaustive`: the BFS `property-check` of a model bound to real exports of the changed code completed (no state or depth bound hit, at least 2 states, 0 dead transitions), and at least one planted production mutant made the model fail;
  - `bounded`: anything less from a model, shown as `bounded (not a proof)`. **Bounded is not a proof**, and its liveness is `undecided_on_bounded` (`BOUNDED_CANNOT_DECIDE_LIVENESS`);
  - `sampled`: example tests passed on the cases they ran, with micro-mutation and red-on-base; never shown as `bounded`;
  - `static_audit`: the $0 workflow audit passed on devops/config files;
  - `waived`: a named waiver excused it, and `report.html` lists the excused files;
  - `unverified`: nothing ran.
- **Red-on-base.** A bugfix's new test must fail on the base in an isolated `_redcheck-*` worktree. A timeout or a command that could not run counts as inconclusive, not as red.
- **Micro-mutation.** Up to 12 single-token flips (12 for a verify under 500 ms, 6 up to 2.5 s, 3 up to 5 s; slower suites are skipped with a `slow_verify_suite` waiver) spread over the changed files and hunks, boundary flips first (`>=`/`>`, `===`/`!==`, `Math.floor`/`Math.ceil`, `&&`/`||`, `a ? b : c` negation, `+`/`-`, `return true`/`false`). Every mutant runs: if all survive the task stops with `WEAK_TESTS_SURVIVED_ALL_MUTANTS`, and if any survives with `SURVIVING_MUTANT` naming its `path:line`, flip and operator.
- **Tamper and base replay.** An added `.only(`/`.skip(`/`xit(` stops the task (`TEST_TAMPER_FOCUS_OR_SKIP`). When code and pre-existing tests change together, the old tests run against the new code in a throwaway `_redcheck-*` checkout (`BASE_REGRESSION_BROKEN`).
- **Post-merge wave gate.** After a wave merges into `_staging`, and before any reviewer token, the `PR-*` commands, the tamper scan, the base replay and the workflow audit run again on the merged tree. A failure (`INTEGRATION_MERGE_VERIFY_FAILED`) goes straight to one wave fixer.
- **Real-export BFS `property-check`.** A property receipt counts only if the model calls real exports of changed files, refused preconditions leave state untouched, and its own mutants are killed.
- **Block and seam models.** While verification is on, a Sonnet task that changes stateful source writes `verify/models/<block>.model.mjs`, a model that answers six questions (state, transitions, preconditions, postconditions, invariants, liveness) by calling the real exports (`SHADOW_MODEL_NO_TARGET_CALL` otherwise), plus a composed seam model where two blocks hand off. Other languages use a thin execFile JSON harness or an honest `sampled` `test:anchor` row. The worker gate runs them: a failure is `PROPERTY_VIOLATED` with the shortest BFS counterexample (`FAIL inv:conserves-cents · Steps: createEscrow(10000) -> settleEscrow(refund=2500)`), handed to the task's bounded `wN-<task>-gatefix` repair. The post-merge gate runs them again on `_staging` (`PROPERTY_MODELS`) and sends a failure to the wave fixer.
- **Verify ledger.** `verify/ledger.tsv` (10 tab-separated columns) and the models are committed on `swarm/<mission_id>` with the code. A row's `model_export` is only `verify/models/<name>.model.mjs#<export>`, `static:workflow-audit` or `test:anchor`, never a command. `files_sha256` pins the covered files and the model, so an edit to either makes the row `STALE` (`the covered code changed after the last sync`). A task whose touched rows are stale, failing, broken or never shown to fail stops before `DONE` (`VERIFY_LEDGER_STALE`, `VERIFY_LEDGER_BROKEN`, `VERIFY_LEDGER_RED_UNPROVEN`). Parallel workers' rows merge with git's `union` driver.
- **Honest wake-ups.** `Swarm finished <id>: 5/5 checks verified (3 exhaustive, 1 seam exhaustive, 1 static_audit).` only when every check passed at a proving tier; otherwise `5/5 checks passed (2 exhaustive, 1 bounded (not a proof), 1 sampled, 1 static_audit · 0 waivers)`. Mutants read per task: `mutants 14/14 killed (14/18 sites · 2 self-healed)`.
- **Anti-slack gates.** `VACUOUS_VERIFY_NO_TESTS` (a test runner that ran nothing), `UNVERIFIED_FINAL_EDIT` (an edit after the last passing verify) and `UNFINISHED_STUB_MARKER` (`TODO:`/`FIXME:`/stubs in added lines).
- **`STALLED` breaker.** A fix cycle that changes nothing, or reproduces the identical proof failure, stops (`REVIEW_STALLED_NO_DIFF`, `REVIEW_STALLED_IDENTICAL_PROOF_FAILURE`) before another Opus review is paid for.
- **Review.** A tolerant two-axis Opus review (`spec_verdict` and `standards_verdict`) routes rows by id prefix and gets at most one `SCHEMA_REPAIR` re-ask for a missing or mangled required id. Mechanical proof results always override the reviewer.

## Research foundation and reproducible telemetry

The design choices map to published findings. Each study's figures come from its own experimental setup and do not transfer one-to-one to this tool.

| Finding | Source | What cswarm-mod does about it |
|---|---|---|
| **Context rot:** accuracy drops when relevant facts sit in the middle of a long context, and becomes less reliable as input grows, even on simple tasks | Liu et al., [*Lost in the Middle*](https://arxiv.org/abs/2307.03172), TACL 2024; Chroma Research, [*Context Rot*](https://research.trychroma.com/context-rot), 2025 (18 LLMs, inputs up to about 113k tokens) | A fresh agent per task, a measured turn-1 budget per tier, and line slices instead of whole files |
| **Harness tax:** scaffolding written for weaker models (per-step LLM judges, forced sub-agent hand-offs, ritual prose, hidden clocks) can cost more than it returns | Anthropic, Lance Martin, *Unhobbling agent harnesses*, Dec 8, 2026 | $0 mechanical gates instead of per-step judges; the direct planner skips the orchestrator for small missions; a visible `[clock: …]` footer on every tool result; review check #20 keeps ALL-CAPS boosters and countdowns out of the prompts |
| **Prompt caching economics:** a 5-minute cache write costs 1.25x the input price; a cache read costs 0.05x on Sonnet 5.5 and Opus 5.5 (95% lower) and 0.10x on Haiku 5.5 (90% lower) | Claude Platform docs, [*Prompt caching*](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) | One static system prompt per tier, one shared agent working directory, and same-tier siblings started after the first one's prefix is cached |
| **Mutant–fault coupling:** detecting mutants correlates with detecting real faults (a coupling effect for 73% of 357 real faults), but some real faults are not coupled to any mutant | Just et al., [*Are Mutants a Valid Substitute for Real Faults in Software Testing?*](https://homes.cs.washington.edu/~mernst/pubs/mutation-effectiveness-fse2014-abstract.html), ACM SIGSOFT FSE 2014 (357 real faults, 230,000 mutants) | Micro-mutation is one gate among several, never the only evidence |
| **Reward hacking and test tampering:** agents may edit tests or scoring code, or recover answers from repository history, instead of solving the task | METR, [*Recent Frontier Models Are Reward Hacking*](https://metr.org/blog/2025-06-05-recent-reward-hacking), 2025; Anthropic model system cards; [*Coding or Cheating?*](https://arxiv.org/abs/2611.10404), arXiv:2611.10404, Nov 2026 | Proof commands come from the anchor-hash-checked board, are re-run by the supervisor, and override the reviewer; red-on-base and mutants check that tests can fail |

**Verification you can rerun locally at $0** (0 model tokens, no network):

| Command | Latest result (v0.1.17 release gate) |
|---|---|
| `npm run review:check` | 20/20 checks · 1,677 unit tests · 117 Mod tests · strict plugin and marketplace validation 0 errors / 0 warnings / 0 advice · E2E 1,324 assertions, digest `6899114fb2c9ea3f` x2 · `npm pack` 58 files · 0 `/tmp/cswarm-*` left |
| `node scripts/e2e-smoke.mjs --dry-run --repeat 5 --compact` | 5/5 equal digests `6899114fb2c9ea3f` · 3,310 assertions |
| `npm run test:soak` | 6,470 assertions over 2 runs · digest `37400facbf583970` x2 |

**Measured in live sessions** (Claude Code 2.1.341, Opus 5.5 Main Chat, Claude Max, so `pessimistic_fallback` measurement):

| Metric | Result |
|---|---|
| TUI stability, 50 ms sampler (v0.1.16 re-verification) | 5,751 samples over 288 s · 0 A-B-A flicker (frame, pane, status line) · pane divider locked at column 107 in all 312 open frames · 0 tab-row or button-row moves. The one 50 ms VERIFYING → CODING header flip it found is fixed in this release |
| Cache, 3 live missions (board ledgers) | Warm reuse 99.9%–100.0% · Net cache 50.6%–83.8% |
| Cache, cross-repo Sonnet workers (harvest, 10 attempts) | Net 72.9% |
| `todo-cli` mission (2 waves, 4 Sonnet tasks) | 121.2k tokens in total, of which 36 were fresh (uncached) input tokens |
| `health-confirm-missing-site-jobs` on a clone of a real Laravel monorepo (v0.1.17 live gate, issues #4150 and #4151; 3,475-line 158 KB `SiteHealthService.php`, a 111 KB and a 124 KB `*Test.php`; run 27 of 27) | DONE · 2.26M tokens (orchestrator 275.4k, 7/8 turns, peak 52.3k) · 3 waves, 4 Sonnet tasks, 3 Opus reviews PASS · worker peaks 26.0k–40.6k · mutants 9/9 killed (9 of 10 sites sampled) · red-on-base 1 · 0 waivers · +304/-15 over 7 files · PHPUnit 212 tests pass in the clone's checkout. Runs 1–26 stopped short (`PLAN_NOT_WRITTEN`, `FAILED` or `BLOCKED`); CHANGELOG.md lists the fix each one led to |
| `health-flap` PHP monolith mission (v0.1.17 fixture run, a Laravel-shaped fixture repo: 5,477-line 99.9k-token service, two ~50k-token `*Test.php` files) | DONE · 161.2k tokens · orchestrator 5/6 turns, 0 refusals, 0 `NEEDS_USER` · turn-1 admission 9.0k–14.2k via `edit_slices` · worker peaks 6.3k–9.7k · PHP mutants 2/2 killed · Opus review PASS after 1 sliced fix task · +34/-4, no file moved out · `development` untouched |
| `slug-title-utils` mission (v0.1.16 hermetic-bridge live run, 1 wave, 2 Sonnet tasks) | 75.4k tokens · orchestrator 4/6 turns · DONE with 2 merges on `swarm/slug-title-utils` · the `health-m26-grouped` request shape was refused with `PREFLIGHT_*` codes and nothing was staged |
| `strings-slugify` mission (1 wave) | 32.2k tokens · about 18.5 s from `/approve` to DONE · OC 4/4, INV 2/2, PR 2/2 |
| Turn-1 admission vs actual (`pessimistic_fallback`) | `.go` 1.1688 · `.mjs` p50 1.1812, p95 1.2563 (n=4, too few samples to change the policy). It over-admits by 17–26%, with 0 cap breaches |
| Verified live (unmocked 180x48 `tmux` sessions: 3 missions in the v0.1.15 audit, plus the v0.1.16 TUI re-verification and the readiness-gate session) | Happy path and diagnostics: a casual message with 0 `Skill(...)` calls and 0 plans, an ambiguous E2E request probed and asked about (`AskUserQuestion`) before `propose_mission`, `CLEAR_EXECUTION` triage, scout, `propose_mission` and the `/approve` gate, signed spawn receipts, the $0 direct planner, 1- and 2-wave missions with worktrees and merges, a wave-boundary receipt refresh, nearest-ancestor import resolution in a monorepo, `run_verify` log spills, red-on-base and the micro-mutator, an `exhaustive` property receipt, Cycle-1 Opus review passes, the proof ledger and `report.html`, `verification_mode: disabled`, the pane, status line and wake-ups, and `/swarm-doctor` |
| Verified only by the $0 automated suites (unit, E2E and enterprise soak) | Sad-path and scale breakers that live runs did not reach: the 120k/150k context circuit-breaker rollovers (live runs stayed well under the caps, with 0 cap hits), the Cycle-2 silent review-fix loop (every live review passed in Cycle 1), the `STALLED` review breaker, and `.swarm/lessons.jsonl` emission (no live review failed). Also: the worker `[clock]` footer and the `diff_worktree` and `report_blocker` tools (worker sessions keep no transcript), the `UNDERSPECIFIED_CHANGE`, `DISCUSSION` and `HYBRID` triage paths, and 1-hop `unlisted_imports` warnings |

## Security boundaries, permissions and limitations

- **Mod sandbox.** `hooks/`, `shared/`, `types/` and `tests/` import no Node built-ins and no npm packages (checked by `npm run review:check`). Everything that touches the filesystem, git or the Agent SDK runs in `supervisor/` as a local child process that streams NDJSON back to the Mod.
- **Capability footprint.** A UI pane and status line, one local supervisor subprocess, and local git worktrees under `.swarm/`. Run data (board, ledgers, logs, `report.html`, telemetry) stays in the repo's `.swarm/` directory, and no telemetry is sent anywhere. The only network calls are the model calls the Agent SDK makes and, with an API key, the `count_tokens` endpoint.
- **What workers can touch.** Each worker runs in its own worktree; the mechanical gate commits only its task's edit targets, and workers cannot edit inside a dependency tree (`node_modules/`, `vendor/`). Nothing is merged into your base branch.
- **Token measurement.** On a Claude subscription login (for example Claude Max) there is no API key, so admission uses `pessimistic_fallback`: a deliberate overestimate, so more tasks come back `MUST_SPLIT` than with exact counting. With `ANTHROPIC_API_KEY` set in the supervisor's environment, slices are counted with the `count_tokens` endpoint (`exact_count_tokens`).
- **Terminal geometry.** 180x48 or larger shows the docked 72x22 pane beside Main Chat. At 96x24 the pane falls back to the inline box. In `-p` (print) mode there is no pane, and a `/swarm-doctor` FAIL exits 1 when it is the whole prompt.
- **GitHub reads.** `gh_read` runs `gh` through `execFile` (no shell) with an allow-list of read verbs. `api` is forced to `--method GET` and refuses body flags; `api graphql` documents are lexed and must hold only queries. A `gh_user` token is fetched with `gh auth token --user`, placed only in the child's environment and scrubbed from output. It never reaches a log, the ledger or the model. Workers have no `gh_read`; only the Opus orchestrator and reviewer do.
- **Limits.** The proofs are only as strong as their commands: a `sampled` tier means the tests passed on the cases they ran, nothing more. Missions cost real model tokens. The Agent SDK version is pinned (`@anthropic-ai/claude-agent-sdk@0.3.339`).

## Reference

<details>
<summary><b>Architecture and a run, end to end</b></summary>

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

1. **Triage:** the routing policy reaches Main Chat as injected context (no visible skill call). Greetings, tests of the model and questions are answered natively; a one-file edit is done natively in `auto`/`off`; 2+ files, a risky fix or an explicit `/swarm` go to `propose_mission`. Main Chat may read GitHub with `gh_read`, call `scout_repo` (a read-only Haiku scout, 8 turns, capped at 40k tokens) and use third-party `mcp__*` servers (never the workers' `mcp__cswarm-tools__*`). In `strict` mode only those, `AskUserQuestion`, `ToolSearch`, `WebFetch`/`WebSearch` and the todo/task tools are allowed.
2. **Pre-proposal readiness gate ($0):** `/approve` starts unattended worktree execution, so Main Chat first inspects every target file, reads the scripts `verify` runs and probes any stack, service or VPN, and asks you (`AskUserQuestion`) about any gap. `propose_mission` then refuses, before anything is staged, a plan that is not ready: `PREFLIGHT_UNRESOLVED_REQUIREMENTS` (open questions), `PREFLIGHT_SCOPE_INVALID` (no files, a directory, a glob, or a typoed path whose directory does not exist), `PREFLIGHT_BATCH_TOO_LARGE` (more than 12 files or 5 tickets without `allow_large_scope: true`), `PREFLIGHT_OUT_OF_SANDBOX` (gh, `git push`, `safe-merge`, dev-session, SSH, VPN or live DEV in worker `verify` or checks; those run in Main Chat), `PREFLIGHT_UNRESOLVED_TICKETS` (a cited ticket that can be neither fetched nor found in `spec_file`), `PREFLIGHT_MILESTONE_ID_TAKEN` (the mission id is a milestone imported with `supervisor-cli milestone import`, or its milestone log cannot be read: hydrating it would replace that milestone's ticket bodies, so pick another id), `PREFLIGHT_VERIFY_INVALID` (an executable not on `PATH` or in `node_modules/.bin`, `vendor/bin` or `.venv/bin`, a missing npm/pnpm/yarn/composer script, a missing script file, or Playwright, Cypress, E2E, Docker, `curl` or a URL in `verify` without a one-line `env_verified` of what was probed). An untracked root `.env` adds `Note: root .env is untracked; worktrees only contain tracked files + symlinked deps` to the reply, and the Plan Preview shows `Env` rows. A hedge (`PREFLIGHT_HEDGED_PLAN`: "starting point", "touch more files", "if unavailable", "report as unvalidated", `TBD`) is not refused: it is staged with an `Advisory PREFLIGHT_HEDGED_PLAN` note (at most 3 notes in the reply, each wrapped to 64 columns). A literal you quote or backtick in a mission field is mandatory (`PLAN_CHECK_DROPPED_LITERAL` if the plan drops it); one guessed from unquoted text is only an advisory. `supervisor-cli propose --repo <path> --plan-json <json>` runs the same gate.
3. **Approve:** you run `/approve` or reply unambiguously. Then `dispatch_swarm` launches the supervisor.
4. **Plan:** the orchestrator reads the hydrated tickets (`.swarm/context/<id>-context.md`) as `<MISSION_CONTEXT>`. If the mission is not workable, it stops on turn 1 with `report_plan_blocker`, and you are asked. Otherwise it measures all candidate tasks in one `measure_task` call (signed `ADMIT` receipt, or `MUST_SPLIT`), within at most 8 turns, and `plan-waves` packs the admitted tasks into waves of 3 or fewer with 100% `OC-*`/`PR-*` coverage.
5. **Waves:** each wave refreshes its receipts at the staging head. Every worker spawns through the `SpawnGate` (HMAC receipt, policy hash, staging commit, manifest, pinned model and tools) into its own `.swarm/wt/<worker_id>`. A mechanical gate runs `verify_cmd` and commits only the edit targets, then proofs run in `.swarm/wt/_staging`. A fresh Opus reviewer checks the outcome matrix, and if it fails, silent fix cycles run (no Main Chat wake-up) before the wave merges into `swarm/<mission_id>`.
6. **Finish:** an optional `merge_cmd` runs on your branch. Exactly one `DONE`, `BLOCKED` or `NEEDS_USER` event wakes Main Chat.

</details>

<details>
<summary><b>Feature reference: monolith slices (v0.1.17)</b></summary>

- **Symbol & Slice Map ($0).** Files over 20,000 tokens or 60 KB get a map in the file index and the plan scaffold: header range, symbol spans with token estimates, an `eof_append` window, and `[MONOLITH_SLICE_REQUIRED]` above 30,000 tokens. Symbols the mission names come first.
- **`edit_slices`.** A task names the line windows it edits. `measure-task` charges only those windows (±40 lines) plus a 2,000-token growth margin per file. The signed receipt binds them, and `plan_waves` and the spawn gate refuse any change (`RECEIPT_EDIT_SLICES_TAMPERED`). Later waves and review fixes re-anchor them.
- **Enforcement.** Worker turn 1 holds only the windows. On a monolith, a whole-file read, a read over 300 lines or a whole-file write is refused (`MONOLITH_SLICE_GUARD`, `MONOLITH_WRITE_FORBIDDEN`). A hunk outside the windows (±60 lines, plus the 120 import lines and the EOF window) fails `LINT_EDIT_OUTSIDE_SLICE`.
- **`PREFLIGHT_UNSLICEABLE_MONOLITH`.** A binary, minified or undivided file over 46,848 tokens is refused before anything is staged.

</details>

<details>
<summary><b>Feature reference: the Michelin Kitchen orchestrator (v0.1.16)</b></summary>

Seven upgrades make the plan carry the spec down to the worker, and make the cheapest check catch a fault first. Each costs $0 in tokens unless it says otherwise.

- **Plan scaffold** (`supervisor-cli plan-prep --repo <path> [--mission <json-path | ->] [--json]`, under 100 ms, no model). It reads the mission and `.swarm/context/<id>-context.md` and returns four things:
  - the verbatim literals: quoted strings, `X-*` headers, `Retry-After`, `Idempotency-Key`, `ALL_CAPS_CODES`, HTTP statuses and export names;
  - the import topology, including `package.json` `#subpath` maps such as `#ledger/*`, split into core (wave 1), seam and leaf files;
  - the one-way doors: money, schema and migrations, auth and crypto, public package exports, destructive fs calls and production deploy workflows;
  - the narrowing tools (`tsc --noEmit`, `eslint`, `biome check`, `phpstan`, `go vet`, `ruff`).

  The orchestrator gets it as `<PLAN_SCAFFOLD>` on turn 1. It sits in the dynamic tail, so the static prefix gains nothing.
- **`spec_card`.** Every Sonnet candidate carries `{why, playbook, door_type, data_shape, verbatim_literals, boundary_matrix, error_partition, seam_contract?}`.
  - The worker gets it as a `<SPEC_CARD>` block in its turn-1 message, and `measure_task` counts that block as a `spec_card` receipt piece with the same bytes.
  - The block holds the Spec-Matrix-First order (write the matrix rows as tests first) and the Laziness Protocol (no stubs, no skipped rows, no paraphrased literals, `run_verify` after the last edit).
  - The receipt gains `assumptions` and `friction_signals`, at most 6 lines each. The reviewer sees the assumptions.
  - A `two_way` card runs the worker at medium effort. A `one_way` card, a gatefix pass or a task with no card runs at high effort.
  - A `one_way` task is marked `[ONE-WAY DOOR]` in the Plan Preview and the wake-up.
  - A `one_way` task merges only when each changed file is proven from its own type. A JS file needs a passing block/seam model row, its own changed-line mutants all detected, or (with no mutable changed line) a revert to base that fails verify_cmd or a task-owned PR-*. Other files need one shared revert mutant that is detected. Tests, docs, deletions and comment-only edits need nothing. Known limit: a `refactor` task with no mutable changed line whose revert survives passes as `behaviour-preserving refactor (unproven)`.
- **Plan check.** `plan_waves`, a replan and the `SpawnGate` refuse a carded plan that breaks any of five rules:
  - `PLAN_CHECK_DROPPED_LITERAL` names a paraphrase, such as `'X-Fee-Cents'` for `'X-Escrow-Fee-Cents'`;
  - `PLAN_CHECK_MISSING_BOUNDARIES` fires on threshold logic with no `on_point`/`off_point` rows;
  - `PLAN_CHECK_INCOMPLETE_ERROR_PARTITION` fires when `error_partition` has no `otherwise:` rule;
  - `PLAN_CHECK_MISSING_SEAM` fires when a task builds on a dependency's files without a `seam_contract`;
  - `PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR` fires when a `two_way` card edits a one-way file.

  A plan with no `spec_card` passes unchanged.

  Precision comes first, so the plan check refuses only on evidence:
  - **One-way signals come from content only.** A path alone never makes a file one-way, so an empty `migrations/001.sql` or `src/auth/login.ts` is two-way. Tests, fixtures, mocks, `verify/**`, `.swarm/**`, build output and docs (`.md`, `.mdx`, `.markdown`, `README`, in any case) are always two-way. Comments and string bodies are masked before matching. SQL and shell text count only where they run: `.sql` files, shell scripts, `package.json` scripts, and code string literals that start with an SQL verb or an `rm`/`git` command. A `DELETE FROM` counts only as a whole statement: `DELETE FROM t;`, `DELETE FROM t WHERE`, `USING` or `RETURNING`.
  - **Threshold logic needs a bound.** The bound is a comparison, or a bound word (`limit`, `minimum`, `maximum`, `threshold`, `up to`) next to a number. `no limits here` does not trigger; `Return up to 10 rows` does.
  - **Seams are 1-hop.** A seam is a shared source file in the `depends_on` closure, or an edited file that directly imports a file a task in that closure edits (never by wave placement). Only the edited file is read, whole up to 1 MB, with no repo walk. That covers relative imports, dynamic and template imports, `#subpath` maps, tsconfig/jsconfig `paths` (including `extends` chains up to 5 deep and `references`), PSR-4, `go.mod`, Python, and Vue/Svelte `<script>` blocks.
  - **A `seam_contract` silences the seam only if its `upstream_files` names an upstream source file.** A `.d.ts` file never makes a seam.
  - **Known gaps.** These are deliberate, because the check prefers precision:
    - no import is followed more than 1 hop;
    - workspace packages, a package's own name and non-JS module systems beyond those listed above are not followed;
    - Python/Ruby file removal, ORMs other than knex/Prisma/TypeORM-style `dropTable`/`deleteMany`, and deploy CLIs not on the list do not signal;
    - an empty new migration is two-way until it has SQL, and a file under `migration(s)/` needs SQL or a migration-API call (knex, Sequelize `queryInterface`, Rails, alembic `op.*`) to count as schema;
    - run commands in quoted YAML strings are masked;
    - auth is detected for JS/TS only (the `jsonwebtoken`, `jose`, `bcrypt(js)`, `argon2`, `passport` and `next-auth` imports, `SignJWT`/`jwtVerify`, `verifyToken(`, `crypto.subtle.sign`, `.permissions.includes(`); Python and Go auth (`@login_required`, Go jwt/bcrypt), `isAdmin`/403 guards and OAuth token exchanges do not signal;
    - deploys are read only in `.github/workflows/*.yml`, `.gitlab-ci.yml` and `scripts/deploy*.sh`; a Makefile deploy target, a `package.json` `wrangler deploy`, CircleCI and `deploy-prod.sh` do not signal;
    - SQL inside a code string counts only when it starts with an UPPERCASE keyword; `'DELETE FROM ' + table`, lowercase SQL strings and Django `.all().delete()` do not signal.
- **In-loop agent lint** (`supervisor-cli lint --repo <path> [--base <ref>] [--literals-json <json-path>] [--allow-large-file] [--json]`, under 50 ms, no shell). `run_verify` runs it after the verify command, and any finding fails that run with one `LINT_*` line per finding:
  - `LINT_MISSING_SPEC_LITERAL`: `found "X-Fee-Cents"; the spec says "X-Escrow-Fee-Cents" (verbatim)`;
  - `LINT_TAUTOLOGICAL_TEST`: `assert.equal(x, x)`, an `it()` with no assertion, or a typeof-only check;
  - `LINT_GOD_FILE_GROWTH`: more than 150 lines added to a file that already had over 500;
  - `LINT_RULE_<ID>`: a rule from `verify/agent-lint.json`;
  - `LINT_TSC`: the repo's own `tsc --noEmit` on the edit targets.

  The worker fixes the finding on its next turn, so the run needs no gatefix pass.
- **Post-wave seam check.** After wave N merges, each `seam_contract` invariant in wave N+1, such as `computeEscrowFee(amount, rate)`, is checked against the merged exports by name and arity.
  - The fast path is one `seam check before wave N+1: ... hold (0 tokens)` progress line.
  - On drift, a bounded `orch-w<N+1>-replan` runs (at most 3 turns, no rollover). It gets the `SEAM_DRIFT` lines and refuses the same plan-check codes.
- **First-pass yield.** The final `.swarm/telemetry/outcomes.jsonl` row for each task gains four fields:
  - `first_pass_yield`: DONE with no gatefix, no fix cycle and a first-cycle review PASS;
  - `rework_tokens`: the billed tokens of its gatefix and fix workers;
  - `rework_ratio`;
  - `fault_attribution`: `NONE`, `PLAN_OMISSION`, `MODEL_DRIFT` or `LINT_CAUGHT_IN_LOOP`.

  `report.html` adds a First-pass yield section.
- **Lint ratchet** (`supervisor-cli mine-lints --repo <path> [--json]`, or `/swarm-verify lints`, read-only). It turns recurring faults in `outcomes.jsonl` and `.swarm/lessons.jsonl` into proposed `verify/agent-lint.json` rules, which you paste in yourself; it never writes a file. Recurrence counts distinct `mission/task` pairs from each lesson's bounded `seen` list, so a retry never inflates it, and the tautology faults give one `no-tautological-assertion` proposal (two patterns, `forbid_regex_also`).
  - A paraphrased-literal lesson becomes, for example, `literal-x-fee-cents`, which matches `X-Fee-Cents` and never `X-Escrow-Fee-Cents`.
  - The `board-orchestration` skill's Chief-of-Staff Root-Cause Clustering and the `engineering-craft` skill fix a shared root (literal, seam, export) once.

**`verify/agent-lint.json`** has this shape:

```json
{ "rules": [{ "id": "no-console", "forbid_regex": "console\\.log", "paths": ["src/"], "message": "use the logger" }] }
```

Each rule has an `id` and a `message`, plus any of these:
- `forbid_regex`;
- `require_regex_when: {"when", "require"}`;
- `max_file_lines`;
- `paths`, up to 32 path prefixes or `*` globs (default: every changed file).

A finding's code is `LINT_RULE_<ID>`: the id is uppercased, and each character that is not a letter or digit becomes `_`. A bad regex is reported as a rule error and never thrown.

</details>

<details>
<summary><b>Feature reference: GitHub, DevOps and real-repo triage (v0.1.16)</b></summary>

- **`/swarm-mode auto | strict | off`** (0 tokens, person-only). `auto` is the default: native tools while idle, and only `Edit`/`Write`/`NotebookEdit`/`Bash`/`Agent` wait while a swarm launches or runs. `strict` (alias `locked`) is the surgical lockdown: Main Chat keeps third-party MCP servers (memory, Playwright, Linear, Sentry), `WebFetch`/`WebSearch` and the todo/task tools, and a blocked call gets one of three refusals of at most 90 characters (`gh` in Bash points to `gh_read`, host edits and shell to `propose_mission`, local reads to `scout_repo`, each also naming `/swarm-mode auto`). `off` (aliases `unlocked`, `direct`) leaves Main Chat native. No mode parks a status line, and `/approve` and `/swarm` never change the mode.
- **Hermetic bridge.** Workers run in isolated worktrees with no gh, SSH, VPN, live DEV or host scripts, and Main Chat is told so. The $0 repo profile reads the GitHub account from `CLAUDE.md` (`gh auth token --user X`). `propose_mission` refuses plans workers cannot carry out (`PREFLIGHT_*`), and it writes ticket bodies to `.swarm/context/<id>-context.md` for the orchestrator. `plan_waves` and the SpawnGate refuse packets that cite tickets without spelling out the behavior, or that need a host tool. A systemic worker blocker cancels unedited siblings and keeps the siblings that already passed verify, merged on `swarm/<id>`.
- **`gh_read`** (`mcp__cswarm-mod__gh_read`, `supervisor-cli gh-read`). It serves issues, PRs and checks, runs (`--log-failed`, or `--log` with `--job`, compacted around errors to 24 KB), workflows, releases, repo views, rulesets, Projects, caches, attestations, labels, variables, secret names, search and status. It also takes REST `GET` (`--paginate`, `--slurp`, `--jq`, `-H`) and read-only GraphQL. The repo defaults to the `upstream` or `origin` remote, SSH host aliases included (`git@github-work:o/r.git` gives `o/r`). A 401/403/404 adds a missing-scope hint (`read:project`, `security_events`) and, when several gh accounts are logged in, a `gh_user` hint.
- **`github-devops` skill** (hidden, 43 lines). It holds CI/CD, supply-chain, GitHub-platform and DevOps-craft rules. When the mission's scope or goal is DevOps or GitHub work, it is preloaded into the Opus orchestrator and reviewer prompts and into a matching worker's turn-1 task context. It is measured as its own `devops_skill` receipt piece. `tier-prompts.ts` is unchanged, so the Sonnet prefix keeps its 350 spare tokens.
- **Workflow audit** (`supervisor-cli audit-workflows`, $0). Rules DEVOPS-01..08: expression injection in `run:`/`script:`, untrusted checkout under `pull_request_target`/`workflow_run`, missing `permissions:`, mutable action refs, missing `timeout-minutes`, cancelled deploys, cache poisoning and `persist-credentials`, and malformed YAML, Dependabot or CODEOWNERS. It runs in worker verification and before review for touched `.github/` files and CODEOWNERS. Blocking findings fail the gate, or the review on the standards axis. `# cswarm-waive: DEVOPS-0N` downgrades a rule to a warning. `actionlint` and `zizmor` are chained when installed.
- **Scout on real repos.** The scout gets 8 turns (the policy's 40k cap and Haiku 5.5 at low effort are unchanged) and a `git_info` tool (remotes with owner/repo, branches with `development`/`staging`/`main` highlighted, status, a recent log of at most 40 with grep, diff stat, DevOps surface). A soft freeze at 6 tool-calling turns or 18 calls asks for the report, and a turn-capped run returns a partial ScoutReport (at most 900 tokens) instead of an error.

</details>

<details>
<summary><b>Feature reference: enterprise scale and the $0 soak (v0.1.15)</b></summary>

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

</details>

<details>
<summary><b>Feature reference: epistemic verification and an unhobbled harness (v0.1.14)</b></summary>

- **Assurance tiers.** Every proof-ledger row and every task check carries an `assurance_level`: `exhaustive` (a property model's state space was fully explored), `bounded` (explored up to a state or depth limit; not a proof), `sampled` (ordinary example tests), `waived` or `unverified`. Red-on-base or a killed mutant upgraded a sampled task to `bounded` until v0.1.16, where tests stay `sampled` and `exhaustive` also needs a killed planted mutant. Liveness on a truncated search is reported as `undecided_on_bounded` (`BOUNDED_CANNOT_DECIDE_LIVENESS`), never as proved. `report.html` has an **Assurance Tiers** table.
- **Zero-trust BFS property checker ($0).** `node scripts/property-check.mjs --model <model.mjs> [--repo <dir>] [--max-states 5000] [--max-depth 30] [--require-liveness] [--json]` explores a model's states breadth-first and prints one canonical `[CSWARM_PROPERTY_RECEIPT] {...}` line (exit 0 ok, 1 failed, 2 usage). It is hardened six ways:
  1. the model must bind real exports of the repo (`targetExports`), and only calls made inside `step` count (`SHADOW_MODEL_NO_TARGET_CALL`);
  2. boundary values around each input range are injected;
  3. a step on a refused precondition must refuse without mutating state (`SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION`);
  4. a model with no reachable transition, no refusal or no invariant fails a `VACUOUS_*` gate;
  5. liveness goals are checked with Tarjan SCCs, and a dead end or trap component fails `LIVENESS_DEAD_END_OR_TRAP_SCC`;
  6. the receipt is strict canonical JSON, and an ok receipt must name its target files and count at least one real call.
- **Property vs mutants ($0).** A receipt is only a claim printed by a command. Its target files count only if they are changed, non-test code files that resolve inside the worktree (never `node_modules/`, `.swarm/`, `.git/` or a symlink out); otherwise the receipt is ignored. An exhaustive receipt then has to earn its tier: the supervisor runs up to 2 single-site mutants of those files (changed lines first, 6 s in total), and a mutant counts as killed only when the same model's own receipt turns `ok:false`. With a kill the proof is `exhaustive`. With none it is downgraded to `bounded`. If a mutant on a changed line completes and survives with budget left, the model cannot tell broken code from working code: `PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS`.
- **Coverage gate.** Before `DONE`, every non-test file changed since the base must be covered by a passing task check or a `PR-*` receipt, or excused by a waiver that names it: `wiring` (wiring tasks whose changed lines hold no logic) or `layout_or_copy` (CSS, Markdown, text, SVG, script-free HTML). Anything else stops with `UNCOVERED_CODE_NO_RULE: <paths>`. `report.html` lists every excused path under **Waivers & Excused Code**. A sampled task check means only that the task's own verify passed after it changed the file; it is not line coverage. The verification mode is read from the anchor-checked mission, never from the ledger file, and the gate also runs on a resumed run, so a run started before v0.1.14 that merged waves without task checks blocks here (fail-closed).
- **"no verification" opt-out.** A mission may set `verification_mode: "disabled"` only if its goal or a constraint says "no verification" as an instruction (`INVALID_VERIFICATION_OPTOUT` otherwise). A question, another negation in the same clause, or a description such as "login does no verification of the token" does not count. The brief then shows `Verification: DISABLED ("no verification" — report will state nothing was verified)` before `/approve`. The gates are skipped, ledger rows are `unverified`, the ledger is stamped `NOTHING_WAS_VERIFIED`, `report.html` opens with a banner, and the wake-up line reads `Proofs: NOTHING WAS VERIFIED (disabled via "no verification" in brief)`. Otherwise it reads, for example, `Proofs: 3/3 PRs (1E/0B/2S) · Red/Mut: 1R/2K · Waived: 2 (few-ops,wiring)` (at most 97 columns).
- **$0 direct planner.** A mission whose scope is 1–2 explicit files (no directories or globs, no open questions) with an `automated_test` proof is planned as one `ADMIT` wave by `measure_task` and `plan_waves` alone, without an Opus orchestrator. Local 1-hop imports become read-only refs. Anything else falls back to the orchestrator.
- **Unhobbled worker harness.** Every executed tool result ends with `[clock: <elapsed>s/<budget>s | turn <n>/<max>]`. Sonnet workers gain `diff_worktree` (status and diff, at most 2,400 bytes) and `report_blocker` (`missing_slice` takes the bounded NEED_CONTEXT retry; `broken_toolchain`, `missing_env_or_cred` and `contradictory_spec` halt the wave with `WORKER_BLOCKER_<KIND>`, telemetry `blocker_kind` and a closed-template lesson). The prompts lost their ALL-CAPS boosters, and review check #20 `prompt-audit` keeps them out (no booster words, `<thinking>` tags or token countdowns; skills under 60 lines). The Sonnet base prompt now has 350 tokens of headroom under 5,000.

</details>

<details>
<summary><b>Feature reference: zero-trust proofs (v0.1.13)</b></summary>

- **Red-on-base bugfix gate ($0).** A `bugfix` task must change or add a test file among its edit targets (`BUGFIX_MISSING_REGRESSION_TEST`), unless a mission constraint you approved waives regression tests (anchor assertions never waive a gate, and a negated or questioned phrase does not count). The supervisor then checks out `.swarm/wt/_redcheck-<worker_id>` at the staging head, copies in only the worker's test files, and runs `verify_cmd` with a timeout of at most 15 s. If it exits 0 without the fix, the test does not catch the bug (`BUGFIX_TEST_PASSED_ON_BASE`). Only a run that completes with a non-zero exit counts as red. A timeout, a signal, or a command that could not run (exit 126/127) proves nothing and blocks the task (`BUGFIX_RED_CHECK_INCONCLUSIVE`). The checkout is always removed, dependency symlinks first.
- **Bounded micro-mutator ($0).** For `feature` and `bugfix` tasks whose `verify_cmd` is a test runner, the supervisor flips one token at a time on the added code lines of the non-test edit targets: equality (`===`/`!==`, plus `==`/`!=` in Go, PHP and Python), boundary (`>=`/`>`, `<=`/`<`), boolean (`return true`/`false`) and logical (`&&`/`||`). Only source files are mutated. Comments, strings (multi-line ones included), logging, imports and type lines are skipped. Since v0.1.16 it picks up to 12, 6 or 3 sites (by baseline verify time: under 500 ms, up to 2.5 s, up to 5 s) stratified over the changed files and hunks (one per file, then per hunk, then per line, boundary flips first), adds `Math.floor`/`ceil`/`min`/`max`/`round`, spaced arithmetic and ternary-condition negation, and runs every chosen mutant within a 20 s budget instead of stopping at the first kill. If at least 2 mutants complete and none is killed, the task stops with `WEAK_TESTS_SURVIVED_ALL_MUTANTS`; if any completed mutant survives, with `SURVIVING_MUTANT: <path>:<line> <from>-><to> (operator <op>)`. Each mutant gets `clamp(3 × baseline + 1 s, 1.5 s, 8 s)`, every mutated file is restored and checked by SHA-256 (`MUTATION_RESTORE_FAILED` otherwise), and any edit target a run regenerated is put back to its verified bytes. Wiring tasks (only when their changed lines hold no branch, comparison, arithmetic, `Math` call, `throw` or `catch`; otherwise `WIRING_WAIVER_DENIED` and they are proved as features), verifies slower than 5 s, non-test verify commands and constraint waivers ("mutation testing is waived") are skipped, and each skip is recorded as a waiver. An edit with fewer than 2 sites is recorded as `insufficient_mutable_operators`, but its one mutant still runs and must be killed.
- **Test tamper and base-regression replay ($0, v0.1.16).** Added lines of test files may not focus or skip tests (`.only(`, `.skip(`, `.todo(`, `fit(`, `xit(`, `fdescribe(`, `t.Skip(`, `pytest.mark.skip`, `{ skip: true }`; comments and strings ignored): `TEST_TAMPER_FOCUS_OR_SKIP`. When a task changes production code and a pre-existing test file together, the supervisor checks out `_redcheck-<worker_id>-br` at the staging head, copies in the worker's other changes, puts the old tests back at their base versions and runs `verify_cmd`. If they fail, the task stops with `BASE_REGRESSION_BROKEN`, naming the failing tests; editing an old assertion cannot hide a regression. The checkout is removed in `finally`. The replay is skipped only when the mission says `allow_breaking_test_edits` or names an intentional breaking change or deprecation, and that skip is recorded.
- **Accepted runtime blocker (v0.1.16).** When a task needs a live environment the workers lack and the user chooses to stage it anyway, Main Chat sets `accept_runtime_blocker: true` on `propose_mission`. The orchestrator plans that task on its own instead of blocking the mission. At run time its worker reports `WORKER_BLOCKER_MISSING_ENV_OR_CRED`, and siblings that passed verify merge onto `swarm/<id>` (`PARTIAL_WAVE_MERGE`). The flag waives no gate.
- **Post-merge integration gate ($0, v0.1.16).** Once every worker branch of a wave has merged into `_staging`, and before any reviewer token, the merged tree runs the `PR-*` commands, the tamper scan of the wave's test files, the base replay of the mission's pre-existing tests (with the first `automated_test` proof command) and the workflow audit of changed `.github/` files. Each result is a row in `proof-ledger.json` (`integration_checks`) and in the **Post-Merge Integration Gate** table of `report.html`. A failure is `INTEGRATION_MERGE_VERIFY_FAILED`. It goes to one wave fixer that owns every implicated file, with a compacted log tail, and the gate runs again on the next cycle. A `PR-*` failure counts as a merge collision only when 2 or more worker branches merged; a single worker's failing proof keeps the reviewer path.
- **`_staging` release (v0.1.16).** On any terminal exit (`DONE`, `BLOCKED`, `FAILED`, `ABORTED`, `NEEDS_USER`) the `_staging` worktree is removed (`git worktree remove --force` + `prune`) and the `swarm/<id>` branch is kept, so `git checkout swarm/<id>` works in your checkout straight away. A resumed run adds the worktree back, and `/swarm-reset` stays idempotent.
- **Proof ledger.** `.swarm/proof-ledger.json` (`0600`, atomic) records each `PR-*` run: `VERIFIED`, `STALE` or `FAILED`, the command's sha256, the digest of the files it covers (scope plus changed files, or the whole tree for `build` proofs), wave, exit code, duration and log. It also records the red-on-base and mutation counts and every waiver. Commands always come from the anchor-hash-checked board. An intermediate wave reuses a `VERIFIED` proof whose covered files did not change. Before `DONE`, every `PR-*` must be freshly `VERIFIED` against the final staging tree (`PROOF_LEDGER_UNVERIFIED` otherwise). The wake-up adds one line (its v0.1.14 format is above).
- **Stalled-review triage ($0).** After a failed review, the fixer is given the failed finding ids and must answer each with `FIXED` or `DISPUTED` plus a citation (`path:line` or a `PR-*` id). The supervisor checks every citation against `_staging`: it must name the finding's own files (or the wave's) or an anchor proof, and only the fixer handed a finding can answer it. Before paying for another Opus review, it blocks with `REVIEW_STALLED_NO_DIFF` if the fix cycle left the staging tree unchanged without a verified dispute for every finding, and with `REVIEW_STALLED_IDENTICAL_PROOF_FAILURE` if a `PR-*` fails with the same exit code and normalized failure digest as before. Otherwise the cycle-2 reviewer gets a `<FIX_DISPOSITIONS>` block (at most 450 bytes) after `<REPO_LESSONS>`.
- **Risk-first waves.** `plan-waves` orders ready tasks by how many tasks they unlock (transitive dependents), then by an architectural risk score (feature/bugfix +2; +1 per covered `OC`/`INV`, at most +4; +2 when a downstream task reads or edits a non-test edit target), then admitted tokens, then id. Conflict rules and the 3-per-wave limit still apply, and `.swarm/execution-plan.md` shows `unlocks: <N>` on each task.
- **Closed-template lessons.** A lesson's rule is now always one of a fixed set of sentences. Its only parameters are the trigger code, file extensions and strict code tokens, so no reviewer, worker or log prose ever reaches a prompt. Standards findings are recorded under the trigger `STD`, and stored rules that are not a template are rejected on read.
- **`/swarm-doctor`.** An offline check that takes under 500 ms and costs 0 tokens. It reports: whether `dist/` is missing or older than the sources ("Run npm run build in <pluginRoot>"), Node >= 24, git >= 2.38, matching versions, `count_tokens` vs `pessimistic_fallback`, the policy hash, and, for the repo, a stale `board.json.lock`, the board state, a git-tracked `lessons.jsonl` and the detected toolchains. The Mod replies in one line.
- **`report.html`.** On `DONE`, `BLOCKED`, `ABORTED` or `NEEDS_USER`, the supervisor writes `.swarm/report.html` (`0600`, under 45 KB, no scripts or external assets, `default-src 'none'`). It holds the mission and anchor, waves and tasks (`task_mode`, `test_seam`, `unlocks`, status), review decisions and fixer dispositions, the proof ledger with red-on-base, mutation and waivers, and the token ledger with Warm % and Net %. `/swarm-reset` archives it with the ledger.

</details>

<details>
<summary><b>Feature reference: production craft (v0.1.12)</b></summary>

- **Engineering craft.** The hidden `engineering-craft` skill (never visible to Main Chat) is appended to the cached system prompt of Sonnet coders, fixers and the Opus reviewer: deep modules, tests only at the task's `test_seam`, red-green slices, no filler. Task packets may carry `task_mode` (`feature`, `bugfix`, `refactor`, `wiring`) and a one-line `test_seam`.
- **Dual-axis review.** The reviewer returns `spec_verdict` and `standards_verdict`; a wave passes only when both, and every mechanical `OC-*`/`INV-*`/`PR-*` check, pass. Standards fixes cite `STD-<n>`.
- **Anti-slacking gates ($0).** `UNVERIFIED_FINAL_EDIT` (an edit after the last passing verify), `VACUOUS_VERIFY_NO_TESTS` (a test runner that ran nothing) and `UNFINISHED_STUB_MARKER` (`TODO:` / `FIXME:` / stubs in added lines, unless the anchor or the mission constraints allow placeholders) stop a task before it merges.
- **`run_verify` compaction.** The raw output goes to `.swarm/logs/verify-<agent>-<seq>.log` (`0600`). The worker sees a one-line pass receipt of at most 160 bytes (`EXIT 0 (812ms) | Tests 12 passed (12) | raw_log: .swarm/logs/verify-w1-T1-1.log`) or a failure digest of at most 1,000 bytes (hard cap 2,000): exit line, diagnostics first, then the cleaned tail. ANSI codes, spinners and progress bars are stripped, and framework stack frames fold into one line.
- **Duplicate-read guard.** Re-reading lines already read in the same session, with no edit in between, returns `ALREADY_IN_CONTEXT: <path>:<start>-<end> ...` instead of the bytes again (`read_slice` and `read_staging_slice`).
- **Effort routing.** The SDK `effort` is `low` for the scout and Haiku, `high` for Sonnet coders and fixers, `medium` for the Opus orchestrator and `high` for the Opus reviewer. `budget-policy.json` is unchanged, so its hash and existing receipts stay valid.
- **Repo lessons.** Anti-slack stops, verify failures, `NEED_CONTEXT` escalations and failed review axes become lessons in `.swarm/lessons.jsonl` (`0600`, deduplicated by signature, scrubbed, rules of at most 140 characters). `/swarm-reset` keeps the file. Once per wave the best 6 lessons for the wave's file extensions become a `<REPO_LESSONS>` block (at most 700 bytes), placed right after the mission and outcome anchor in the orchestrator, Sonnet worker and fixer, and reviewer prompts. The Sonnet header budget includes the full block, so `measure-task` never underestimates.
- **Polyglot import calibration.** `measure-task` flags unlisted imports through `tsconfig.json` / `jsconfig.json` aliases (JSONC, one local `extends`, `baseUrl`, `paths`), `composer.json` PSR-4 (`use`, grouped `use`) and `go.mod` packages, plus relative TS/JS/Python imports. Repos without these configs are left alone.
- **Worktree toolchain.** Worktrees symlink an untracked `node_modules` / `vendor` from the repo root (excluded as `/node_modules`, `/vendor` in `info/exclude`; unlinked before teardown), and verify commands find `node_modules/.bin` and `vendor/bin` first on `PATH`. Workers can never edit inside a dependency tree.

</details>

<details>
<summary><b>Build, test and the E2E smoke</b></summary>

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

#### The E2E smoke (`scripts/e2e-smoke.mjs`)

`--dry-run` is the default, also when no flag is given. It makes zero model calls and zero network calls: model credentials and `CLAUDECODE` / `CLAUDE_CODE_*` are removed from the environment, `TZ` is pinned to UTC, and any `fetch` throws `UNEXPECTED_NETWORK_IN_DRY_RUN`. It rebuilds a real git repository at `<realpath /tmp>/swarm-sandbox` on branch `trunk`, then:

- checks admission (`MUST_SPLIT` for a ~270 KB module on both tiers, `unlisted_imports`, line-range slices) and wave planning;
- proves the `SpawnGate` rejects an unreceipted task and a manifest mutated after it was measured;
- runs a 2-wave `SwarmEngine` whose scripted agents make real edits. That includes one silent review-fix cycle, real `npm test` gates, a `verify_cmd` over 450 characters that the gate clamps in every `current_action` write, a receipt refresh before wave 2, and `git merge --ff-only swarm/<id> && npm test` on `trunk`;
- streams the NDJSON through the UI reducer and checks the telemetry (with the turn-1 estimator fields), eval promotion, the proof ledger (every `PR-*` `VERIFIED` at `DONE`, `0600`), `report.html`, `supervisor-cli doctor --repo`, and `/swarm-reset` (which archives the ledger and the report);
- runs a second mission end to end on the same repo after the reset;
- runs a third mission through the $0 direct planner (0 orchestrator calls): the worker goes through the real cswarm tools (clock footer on every result, `diff_worktree`), its `PR-1` is a property model that fails on the base and earns an exhaustive receipt after the fix, and the property-vs-mutant check kills at least one mutant;
- harvests two temp repos with `telemetry:harvest`, twice: the second pass adds nothing, and a secret the scrubber cannot parse is quarantined (`--strict` exits 1);
- checks the TUI geometry: pane text within 64 columns, the `/swarm-tokens` ledger within 97, wake-up prose within 74 with its 5-column table within 58, the lockdown refusal within 95 characters, no `U+FFFD` and no `[[`.

The sandbox and every temp directory it made are removed afterwards, pass or fail.

```bash
node scripts/e2e-smoke.mjs --dry-run --repeat 2 --compact  # twice from scratch, equal digests, <= 25 lines
node scripts/e2e-smoke.mjs --dry-run --keep-sandbox   # keep /tmp/swarm-sandbox for inspection
node scripts/e2e-smoke.mjs --live-smoke               # MANUAL, billed: 1 real Haiku scout + 1 one-turn SDK worker
```

`--live-smoke` is never run by `npm run check`.

</details>

<details>
<summary><b>Token measurement, prompt caching and context caps per tier</b></summary>

#### Token measurement modes

`measure-task` measures every task's turn-1 context before admitting it. It has two modes and records which one it used in the receipt's `measurement_mode`:

- **`exact_count_tokens`:** when `ANTHROPIC_API_KEY` is set in the supervisor's environment, the slices are counted with the Messages `count_tokens` endpoint. Counting costs no model tokens.
- **`pessimistic_fallback` (deterministic):** without an API key, for example under a Claude subscription login, each piece is estimated as `ceil(bytes / 2.0)` tokens and the tier's `basePromptFallbackTokens` (3,000 to 6,000, from `budget-policy.json`) is added. This overestimates on purpose, so more tasks come back `MUST_SPLIT` than under exact counting.

#### Prompt caching

Every orchestrator, worker and reviewer CLI child runs in one shared, git-free directory
(`.swarm/cache/agent-cwd`, mode 0700) with a static per-tier system prompt, so the CLI's
working-directory and git context is identical across agents. Worker messages open with the
mission and its outcome anchor before the task and its file slices. Within a wave, the first worker
of each tier starts at once and its same-tier siblings start as soon as its turn-1 usage arrives
(its prompt prefix is cached by then), when it ends, or after 12 s. The token ledger shows two
cache figures: **Warm Reuse** (`hit / (hit + in)`) and **Net Cache** (`hit / (in + hit + wr)`).

#### Context caps per tier

From `skills/task-budgeting/config/budget-policy.json`. `maxInitial` is the most a task's measured turn-1 context may be: `softCap - dynamicReserve`.

| Tier | Model / effort | maxInitial | Soft cap | Hard cap | Max turns |
|---|---|---|---|---|---|
| Scout | claude-haiku-5-5 / low | n/a | n/a | 40,000 | 2 |
| Haiku worker (read-only) | claude-haiku-5-5 / low | 59,808 | 80,000 | 95,000 | 4 |
| Sonnet worker | claude-sonnet-5-5 / high | 46,848 | 120,000 | 150,000 | 8 |
| Opus orchestrator | claude-opus-5-5 / medium | n/a | 120,000 | 150,000 | n/a |
| Opus reviewer | claude-opus-5-5 / high | n/a | 120,000 | 150,000 | 2 review cycles |

A Haiku task is admitted only if its worst case (`measured_initial + dynamicReserve`) is 80,000 tokens or less. The effort column is the SDK `effort` each role runs at; the policy's `thinking` field for Sonnet stays `medium` (the spawn gate checks it separately), so the policy hash is unchanged.

</details>

<details>
<summary><b>$0 telemetry calibration and the multi-repo harvest</b></summary>

Every worker attempt appends one row to `<repo>/.swarm/telemetry/outcomes.jsonl`, outside `skills/`. Every mission run that ends (DONE, FAILED, BLOCKED, NEEDS_USER or ABORTED, including a plan that was never written and a setup stop after the board exists) also appends one `record_kind: "mission"` row with a `run_seq`, the failure code, `plan_check_rejections` (only `PLAN_CHECK_*` refusals), `orch_tokens` (fresh + cache read + cache write + output, like `total_billed_tokens`), first-pass yield and rework tokens, all cumulative over the mission's runs; the row is written before `report.html`, and `supervisor-cli abort` writes the ABORTED row when it ends a board itself. `analyze-telemetry` and the HTML report show them; readers older than v0.1.16 count these rows as malformed. Two scripts read the file and never call a model:

```bash
node skills/task-budgeting/scripts/analyze-telemetry.mjs --repo <repo> [--strict] [--format json|markdown|both] [--out <path>]
node skills/task-budgeting/scripts/promote-failure-to-eval.mjs --repo <repo> [--skill all|task-budgeting|board-orchestration|intent-triage] [--out <path>]
```

- **`analyze-telemetry`** groups attempts by skill version, policy hash and tier. It proposes budget-policy changes as validated JSON diffs for a person to apply, and never writes `budget-policy.json` itself.
- **`promote-failure-to-eval`** turns failed or risky attempts into eval cases for the skill that should have prevented them. It scrubs secrets and machine paths (`<REPO_ROOT>`, `<HOME>`, `<TMP_PATH>`), and it refuses to write into a committed `evals.json`.

Since v0.1.11 each attempt also records production-calibration fields (all optional, so v0.1.10 rows still read): `estimate_mode` (`count_tokens` or `pessimistic_fallback`), `admitted_initial_tokens`, `admitted_slice_bytes`, `turn1_actual_tokens` (fresh input + cache read + cache write on turn 1), `verify_duration_ms`, `need_context_category` (from the shape of what a `NEED_CONTEXT` asked for, never the path) and `file_extensions` (of the edit targets, no file names). `analyze-telemetry` turns them into **turn-1 estimator accuracy**: `inflation_ratio = admitted_initial_tokens / turn1_actual_tokens` by mode and primary extension (p50, p95, min, max). It flags `FALLBACK_OVERCONSERVATIVE` (at least `--min-samples` rows, p50 above 1.45, no cap breach; it names a safe bytes-per-token divisor) and `FALLBACK_UNDERESTIMATING` (any ratio under 0.90). Rows without the fields count as legacy rows (`ratio_samples: 0`).

#### Multi-repo harvest (`npm run telemetry:harvest`)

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

</details>

<details>
<summary><b>Contributor review and skill evals</b></summary>

#### Contributor review (`npm run review:check`, `/code-review`)

`npm run review:check` is the $0 mechanical review gate. It makes no model calls, and its children run with network opt-outs. It prints a scorecard of at most 35 lines, and shows a check's full output only if that check fails:

1. **Static Mod and safety audit.** `hooks/`, `shared/`, `types/` and `tests/` must have no Node or npm imports, no `.ts`/`.js` import suffixes, no `h`/`Fragment` imports, no `$.theme.set/clear`, no `backgroundColor`, and a `next.called` check in every block-bodied `.catch`. Each `skills/*/SKILL.md` must be under 60 lines with the right visibility flags. Every `current_action` write in `supervisor/` must go through `clampCurrentAction`, and `.eval-staging/` must be gitignored and outside `"files"`. `supervisor/html-report.ts` must escape `& < > " '` in every interpolation next to markup and name no http(s) URL or external asset. All 9 slash commands must be in the Skill block, and `lessons-store` must build rules only from its closed template table. Check #20 `prompt-audit` scans the skills and `supervisor/prompts.ts` / `tier-prompts.ts` for ALL-CAPS boosters, `<thinking>` tags and token countdowns.
2. **Build, validator and double-pass test gate.** It runs `npm run build`, both `tsc --noEmit` configs, and `claude plugin validate --strict` for the plugin and the standalone `marketplace.json` (0 errors, 0 warnings, 0 advice). Then the Vitest suite, `claude plugin test .`, the E2E dry run twice with equal digests, and `npm pack --dry-run` (no `.eval-staging/`). Last, it checks that `git status --porcelain` is unchanged.

`.claude/commands/code-review.md` is the contributor protocol for `/code-review`. Step 1 runs `npm run review:check` and stops on any failure. Step 2 is a fresh, read-only Opus review of the diff. The file is repo-local: `claude plugin validate --strict .` reports nothing for it (0 errors, 0 warnings, 0 advice), and it is not in the package. In this repo it takes the place of Claude Code's built-in `/code-review`. `dist/code-review-check.mjs` and `scripts/code-review-check.mjs` are contributor tooling and are not shipped either.

#### Skill evals

`skills/*/evals/evals.json` follows the format Claude Code's local `skill-creator` reads. Each case has `id`, `name`, `prompt`, `expected_output` and `files`. `assertions` is a list of concrete, objective text statements, and each one becomes a grader. Structured deterministic checks live in `machine_checks: { id, type, target, expected }[]`. `validateEvalSuite` in `shared/schemas.ts` enforces this shape.

</details>

## License and attribution

MIT. See [LICENSE](./LICENSE).

The deep-module, test-seam, red-green and dual-axis review ideas in `skills/engineering-craft/` draw on [`mattpocock/skills`](https://github.com/mattpocock/skills) by Matt Pocock, used under the MIT License.

The zero-trust proof gates (red-on-base regression checks, mutation-based test-strength checks and the proof ledger) draw on [`DeadInternetStudios/100x-engineer-skill`](https://github.com/DeadInternetStudios/100x-engineer-skill), used under the MIT License.
