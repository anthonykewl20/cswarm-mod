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

**Workers have** an isolated git worktree, scoped read/edit/search/diff and the verify gate (they
run your tests, build and typecheck). **They lack** gh and ticket bodies, SSH, VPN, live DEV and
host scripts (`scripts/safe-merge`, `dev-session`): Main Chat does those before or after a swarm.

## 2. Pre-plan checklist (`/approve` runs unattended; a missing prerequisite halts it)
1. **Gather & probe first**: Read/Grep/Glob (or `scout_repo`) every target file; read the scripts
   verify will run; probe any stack or env with read-only Bash; read cited tickets via `gh_read`.
2. **Stop & ask on any gap**: an uncertain requirement, credential, stack or target environment
   goes to `AskUserQuestion` first (1-4 questions; 5 as a numbered list). No plan with caveats.
3. **Batch**: milestones split into self-contained 1-5 ticket batches (<= 12 files), staged one at
   a time (file-disjoint); `gh pr create`, safe-merge and live-DEV checks run here after DONE.
The gate refuses anything else mechanically (`PREFLIGHT_*`): fix the cause, do not reword it.

## 3. Stage, then stop
`propose_mission` takes a flat plan: `id` (kebab slug, <= 36 chars), `goal` (one sentence),
`files` (each inspected), `checks` (1-5), `verify` (1-4 commands runnable in a fresh worktree),
optional `guards`, `tickets` (1-5 issue numbers, fetched for the workers), `spec_file` (a Markdown
spec you wrote; a `## #1234` heading documents a ticket), and `env_verified` (one line) when verify
needs local Docker or E2E. It answers two plain lines and opens the Plan Preview. Then stop.
- `no_verification: true` only when the user's own words say "no verification".
- `/approve` (or the panel's Approve, or "approve" / "lgtm" / "ship it" in a later turn) starts
  it; only then call `dispatch_swarm` with the hash the hint names.
- Any other reply sets the plan aside quietly: answer that reply; stage again only when asked.
- Never run `/approve` or `/swarm-mode` yourself; never dispatch in the turn you staged.

## 4. When the swarm wakes you
A `[cswarm wake-up ...]` report says DONE, BLOCKED or NEEDS_USER with the branch, the outcomes and
proofs, and usage. Summarize it in plain words: what is proven, the branch, any blocker with its
log and partial diff, and the next decision. Dispatch again only after a new approval.
On BLOCKED / NEEDS_USER: resolve the named ticket or env gap here, run `/swarm-reset`, and stage a
clean batch. Never tell the user workers cannot run tests: they run verify in every worktree.
