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
                       circuit breaker, SDK transport, scout, telemetry, eval promotion, e2e smoke
skills/                intent-triage (Main Chat), task-budgeting + board-orchestration
                       (orchestrator only: not user- or model-invocable from Main Chat)
agents/orchestrator.md the Opus orchestrator
tests/                 claude plugin test suites only ('claude-code/testing')
spec/                  vitest specs for the supervisor and shared code
scripts/               build, vitest setup, e2e-smoke wrapper
```

`hooks/`, `types/`, `tests/` and `shared/` import no Node built-ins and no npm packages, and use extensionless relative imports only. Everything that touches the filesystem, git or the Agent SDK lives in `supervisor/` and runs as a child process (`dist/supervisor-cli.mjs`), which streams NDJSON events back to the Mod.

A run, end to end:

1. **Triage:** Main Chat may use only `AskUserQuestion`, `Skill`, `ToolSearch` and the `mcp__cswarm-mod__*` tools. It answers, calls `scout_repo` (a read-only Haiku scout, capped at 40k tokens), asks up to 5 outcome questions, or calls `propose_mission`.
2. **Approve:** you run `/approve` or reply unambiguously. Then `dispatch_swarm` launches the supervisor.
3. **Plan:** the orchestrator measures each candidate task with `measure-task` (signed `ADMIT` receipt, or `MUST_SPLIT`), and `plan-waves` packs the admitted tasks into waves of 3 or fewer with 100% `OC-*`/`PR-*` coverage.
4. **Waves:** each wave refreshes its receipts at the staging head. Every worker spawns through the `SpawnGate` (HMAC receipt, policy hash, staging commit, manifest, pinned model and tools) into its own `.swarm/wt/<worker_id>`. A mechanical gate runs `verify_cmd` and commits only the edit targets, then proofs run in `.swarm/wt/_staging`. A fresh Opus reviewer checks the outcome matrix, and if it fails, silent fix cycles run (no Main Chat wake-up) before the wave merges into `swarm/<mission_id>`.
5. **Finish:** an optional `merge_cmd` runs on your branch. Exactly one `DONE`, `BLOCKED` or `NEEDS_USER` event wakes Main Chat.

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
npm run check      # build (typecheck + bundle) -> test:unit -> test:mod -> test:e2e -> validate:mod
npm run test:e2e   # node scripts/e2e-smoke.mjs --dry-run
```

| Script | What it runs |
|---|---|
| `npm run build` | `tsc` for the Mod and Node configs, then esbuild bundles `supervisor/*` into `dist/*.mjs` |
| `npm run test:unit` | `vitest run` over `spec/**/*.spec.ts` |
| `npm run test:mod` | `claude plugin test .` over `tests/` |
| `npm run test:e2e` | sandbox end-to-end smoke, offline (below) |
| `npm run validate:mod` | `claude plugin validate --strict .` |

### The E2E smoke (`scripts/e2e-smoke.mjs`)

`--dry-run` is the default. It makes zero model calls and zero network calls (no API key reaches any child, and `fetch` is disabled). It rebuilds a real git repository at `<realpath /tmp>/swarm-sandbox` on branch `trunk`, then:

- checks admission (`MUST_SPLIT` for a ~270 KB module on both tiers, `unlisted_imports`, line-range slices) and wave planning;
- proves the `SpawnGate` rejects an unreceipted task and a manifest mutated after it was measured;
- runs a 2-wave `SwarmEngine` whose scripted agents make real edits. That includes one silent review-fix cycle, real `npm test` gates, a receipt refresh before wave 2, and `git merge --ff-only swarm/<id> && npm test` on `trunk`;
- streams the NDJSON through the UI reducer and checks the telemetry, eval promotion, and the archival of a finished board before the next mission.

The sandbox is removed after a passing run.

```bash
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
| `/swarm-reset` | archive a finished or orphaned run into `.swarm/archive/` and return to idle; refuses while a run is live ("a swarm is RUNNING; /swarm-abort it first"), and the supervisor's own `reset` refuses a live supervisor PID with `SWARM_ALREADY_RUNNING` |

## Context caps per tier

From `skills/task-budgeting/config/budget-policy.json`. `maxInitial` is the most a task's measured turn-1 context may be: `softCap - dynamicReserve`.

| Tier | Model / effort | maxInitial | Soft cap | Hard cap | Max turns |
|---|---|---|---|---|---|
| Scout | claude-haiku-5-5 / low | n/a | n/a | 40,000 | 2 |
| Haiku worker (read-only) | claude-haiku-5-5 / low | 59,808 | 80,000 | 95,000 | 4 |
| Sonnet worker | claude-sonnet-5-5 / medium | 46,848 | 120,000 | 150,000 | 8 |
| Opus orchestrator | claude-opus-5-5 / medium | n/a | 120,000 | 150,000 | n/a |
| Opus reviewer | claude-opus-5-5 / high | n/a | 120,000 | 150,000 | 2 review cycles |

A Haiku task is admitted only if its worst case (`measured_initial + dynamicReserve`) is 80,000 tokens or less.

## $0 telemetry calibration

Every worker attempt appends one row to `<repo>/.swarm/telemetry/outcomes.jsonl`, outside `skills/`. Two scripts read it and never call a model:

```bash
node skills/task-budgeting/scripts/analyze-telemetry.mjs --repo <repo> [--strict] [--format json|markdown|both] [--out <path>]
node skills/task-budgeting/scripts/promote-failure-to-eval.mjs --repo <repo> [--skill all|task-budgeting|board-orchestration|intent-triage] [--out <path>]
```

- **`analyze-telemetry`** groups attempts by skill version, policy hash and tier. It proposes budget-policy changes as validated JSON diffs for a person to apply, and never writes `budget-policy.json` itself.
- **`promote-failure-to-eval`** turns failed or risky attempts into eval cases for the skill that should have prevented them. It scrubs secrets and machine paths (`<REPO_ROOT>`, `<HOME>`, `<TMP_PATH>`), and it refuses to write into a committed `evals.json`.

## Skill evals

`skills/*/evals/evals.json` follows the format Claude Code's local `skill-creator` reads. Each case has `id`, `name`, `prompt`, `expected_output` and `files`. `assertions` is a list of concrete, objective text statements, and each one becomes a grader. Structured deterministic checks live in `machine_checks: { id, type, target, expected }[]`. `validateEvalSuite` in `shared/schemas.ts` enforces this shape.
