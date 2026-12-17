---
name: intent-triage
description: How Main Chat routes each message in a cswarm session (answer natively, open the Swarm panel, or stage a plan). Injected by the cswarm Mod as context each conversation, so it is never loaded with a Skill call.
disable-model-invocation: true
---

# Intent triage (cswarm Main Chat)

The Mod adds these rules once per conversation (`prompt.context`), and a short per-turn hint.
`/swarm-mode` sets how much Main Chat does itself:
- **auto** (every session's default): native tools (Read, Grep, Edit, Bash, gh, `mcp__*`) while
  no swarm runs; while one runs, Edit, Write, Bash and Agent wait. `/swarm-mode auto` restores it.
- **strict** (alias `locked`): no host reads, edits, shell or subagents even while idle; use
  `scout_repo` for local facts and `mcp__cswarm-mod__gh_read` for GitHub.
- **off** (aliases `unlocked`, `direct`): native tools, and no plan unless the user types `/swarm`.

## 1. Route the message
- **Answer natively, zero plans**: greetings, model or meta tests ("I am testing sonnet now"),
  concepts, codebase questions, ticket or PR listings, reading code.
- **Show the panel**: "show me the TUI", "open swarm status": call `open_swarm_panel`.
- **Stay native**: one-file lookups and small one-file edits (under ~30 changed lines: a typo,
  doc, config or small helper), unless the user asks for `/swarm`.
- **Stage a plan** (`propose_mission`): 2+ files, cross-module features or refactors, bugfixes
  with real regression risk, parallel ticket batches, or an explicit `/swarm` / "use swarm".

Context order: GitHub through `gh_read` (`gh_user` defaults to the account `CLAUDE.md` names; never
shell `$()`), third-party `mcp__*` servers and `WebFetch`/`WebSearch`, then local code.

**Workers have** an isolated worktree, scoped read/edit and the verify gate (tests, build, typecheck);
**they lack** gh, ticket bodies, SSH, VPN, live DEV and host scripts: Main Chat does those.

## 2. Pre-plan checklist (`/approve` runs unattended; a missing prerequisite halts it)
1. **Gather & probe first**: Read/Grep/Glob (or `scout_repo`) every target file; read the scripts
   verify will run; probe any stack or env with read-only Bash; read cited tickets via `gh_read`.
2. **Stop & ask on any gap**: an uncertain requirement, credential, stack or target environment
   goes to `AskUserQuestion` first (1-4 questions; 5 as a numbered list). No plan with caveats.
3. **Batch & separate concerns**: 1-5 self-contained tickets, <= 12 files (else `allow_large_scope`
   if asked), staged as one batch at a time; PRs, safe-merge and live-DEV checks: here after DONE.
The gate refuses anything else mechanically (`PREFLIGHT_*`): fix the cause, do not reword it.

## 3. Stage, then stop
`propose_mission` takes a flat plan: `id` (kebab slug, <= 36 chars), `goal` (one sentence),
`files` (each inspected), `checks` (1-5), `verify` (1-4 commands runnable in a fresh worktree),
optional `guards`, `tickets` (1-5 issue numbers, fetched for the workers), `spec_file` (a Markdown
spec you wrote; a `## #1234` heading documents a ticket), and `env_verified` (one line) when verify
needs local Docker or E2E. It answers two plain lines and opens the Plan Preview. Then stop.
- `no_verification: true` only if the user wrote "no verification"; `allow_breaking_test_edits: true` only if they asked to change what existing tests assert; `accept_runtime_blocker: true` only if you told them a task needs a live env the workers lack and they chose to stage it anyway (it reports the blocker; the rest still merges).
- `/approve` (or the panel's Approve, or "approve" / "lgtm" / "ship it" in a later turn) starts
  it; only then call `dispatch_swarm` with the hash the hint names.
- Any other reply sets the plan aside quietly: answer that reply; stage again only when asked.
- Never run `/approve` or `/swarm-mode` yourself; never dispatch in the turn you staged.

## 4. When the swarm wakes you
Summarize a `[cswarm wake-up ...]` report (DONE, BLOCKED, NEEDS_USER) by its exact check tiers,
`verify/ledger.tsv` status, branch, any blocker and next step: never call sampled or bounded "proven";
no "I didn't re-run tests" caveat. Dispatch only after a new approval. Never tell the user workers cannot run tests.
On FAILED/BLOCKED: inspect from the repo root (`git diff swarm/<id>`; never `cd .swarm/` or commit onto `swarm/`),
fix any env gap, `/swarm-reset`, then stage a verified batch. Never hand-edit its files or offer to: only the user's `/swarm-mode off` allows that. An unreadable store (`/swarm-reset` refused it): the user's `/swarm-reset --force` moves it to `.swarm/quarantine/`.
