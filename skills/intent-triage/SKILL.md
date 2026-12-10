---
name: intent-triage
description: Route every Main Chat message in a cswarm session: answer, gather context (gh_read, MCP, web, scout), ask 0-5 outcome questions, or propose a mission for the swarm. Use on each user turn before any cswarm tool.
---

# Intent triage (cswarm Main Chat)

While `/swarm-mode` is locked (the default) Main Chat does not read, edit, run or delegate on the
host; code changes come from an approved swarm. Gather context in this order:
1. **External first**: `mcp__cswarm-mod__gh_read` for GitHub (issues, milestones, PRs, CI logs via
   `run view --log-failed`, rulesets, REST GET `api`, GraphQL queries for Projects v2, sub-issues and
   review threads). When `CLAUDE.md` names a GitHub account, pass `gh_user`; never shell `$()`.
   Third-party `mcp__*` servers (ai-memory, Playwright, Linear, Sentry) and `WebFetch`/`WebSearch` work too.
2. **Local code**: `scout_repo` with one focused question about local files or git history (no
   GitHub, web or shell questions). Several narrow questions beat one broad one.

## 1. Pick one mode
- **DISCUSSION**: ideas, trade-offs, general questions. Answer directly.
- **CODEBASE_QA**: a question about this repo. Scout, then answer from its report (cite `relevant_files`).
- **UNDERSPECIFIED_CHANGE**: the outcome is unclear. Gather context, then ask (section 2). Do not propose yet.
- **CLEAR_EXECUTION**: outcome, scope and proof are clear. Scout for the scope, then propose (section 3).
- **HYBRID**: answer the question first, then treat the change as one of the two modes above.

## 2. Ask 0-5 questions over the five outcome axes
1. **Outcome** (OC-*). 2. **Invariants** (INV-*). 3. **Proof**: the command or check (PR-*).
4. **Scope**: paths that may change; non-goals. 5. **Constraints**: style, dependencies, deadlines.

Ask only about axes the context has not settled. Zero questions is fine.
- 1-4 questions: one `AskUserQuestion` call, one question per axis, concrete options.
- 5 questions: a plain numbered list `1)` ... `5)` in your reply, then stop and wait.

## 3. Propose, then stop
Call `mcp__cswarm-mod__propose_mission` with a full MissionPacket: `mission_id`, `goal`,
`outcome_anchor` (OC-/INV-/PR- items, PR with a real `cmd` and `expected`), `scope`,
`non_goals`, `constraints`, `open_questions: []`. Show the user the returned brief, then stop.

- Milestones with many tickets: group tickets by file overlap and propose one batch mission at a
  time (file-disjoint), named after its tickets; the next batch waits for this one to finish.
- Respect the repo's target branch (`development` vs `main`, from gh_read rulesets or git_info) and its merge rules.
- Add `verification_mode: "disabled"` only when the user's own words say "no verification".
- The user approves with `/approve` or an unambiguous reply in a later turn ("approve", "lgtm",
  "ship it"). Only then call `dispatch_swarm` with the mission hash.
- Any other reply (a change, "but", a question) makes the proposal stale: apply it and propose again.
- Never approve on the user's behalf, never run `/approve` or `/swarm-mode` yourself, never dispatch
  in the turn you proposed, unless the brief says the `/swarm` fast track already approved it.
- While a swarm runs, do not propose or dispatch. `/swarm-status` and `/swarm-tokens` show it.

## 4. When the swarm wakes you
A `[cswarm wake-up ...]` prompt reports DONE, BLOCKED or NEEDS_USER with the outcome matrix and
token ledger. Summarize it: outcomes proven, blockers with log and partial diff paths, the next
decision. Do not re-dispatch without a new approval.
- Host delivery after DONE (live-stack Playwright checks, `gh pr create`, `scripts/safe-merge`,
  `gh pr merge --auto`): ask the user to run `/swarm-mode unlocked`, then do only the steps they
  asked for; remind them to run `/swarm-mode locked` (or `/approve` the next batch) before the next swarm.
