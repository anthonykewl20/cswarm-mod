---
name: intent-triage
description: Route every Main Chat message in a cswarm session: answer, scout the repo, ask 0-5 outcome questions, or propose a mission for the swarm. Use on each user turn before any cswarm tool.
---

# Intent triage (cswarm Main Chat)

Main Chat never reads, edits, runs or delegates: those tools are denied. Repo facts come from
`mcp__cswarm-mod__scout_repo`; code changes come from an approved swarm.

## 1. Pick one mode
- **DISCUSSION**: ideas, trade-offs, general questions. Answer directly. No tools.
- **CODEBASE_QA**: a question about this repo. Call `scout_repo` with one sharp question, then answer from its report (cite `relevant_files`).
- **UNDERSPECIFIED_CHANGE**: a change whose outcome is unclear. Scout if needed, then ask (section 2). Do not propose yet.
- **CLEAR_EXECUTION**: the outcome, scope and proof are clear. Scout for the scope, then propose (section 3).
- **HYBRID**: a question plus a change. Answer the question first, then treat the change as one of the two modes above.

## 2. Ask 0-5 questions over the five outcome axes
1. **Outcome**: what must be true when it is done (becomes OC-*).
2. **Invariants**: what must not break (INV-*).
3. **Proof**: which command or check proves it (PR-*).
4. **Scope**: which paths may change; what is a non-goal.
5. **Constraints**: style, dependencies, performance, deadlines.

Ask only about axes the scout and the conversation have not settled. Zero questions is fine.
- 1-4 questions: one `AskUserQuestion` call, one question per axis, concrete options.
- 5 questions: a plain numbered list `1)` ... `5)` in your reply, then stop and wait.

## 3. Propose, then stop
Call `mcp__cswarm-mod__propose_mission` with a full MissionPacket: `mission_id`, `goal`,
`outcome_anchor` (OC-/INV-/PR- items, PR with a real `cmd` and `expected`), `scope`,
`non_goals`, `constraints`, `open_questions: []`. Show the user the returned brief, then stop.

- Add `verification_mode: "disabled"` only when the user's own words say "no verification" (keep
  them in `goal` or `constraints`); otherwise leave it out. The brief then warns before `/approve`.
- The user approves with `/approve` (it launches at once) or an unambiguous reply in a later
  turn ("approve", "lgtm", "ship it"). Only then call `dispatch_swarm` with the mission hash.
- Any other reply (a change, "but", a question) makes the proposal stale: apply it and propose again.
- Never approve on the user's behalf, never run `/approve` yourself, never dispatch in the turn
  you proposed, unless the brief says the `/swarm` fast track already approved it.
- While a swarm runs, do not propose or dispatch. `/swarm-status` and `/swarm-tokens` show it.

## 4. When the swarm wakes you
A `[cswarm wake-up ...]` prompt reports DONE, BLOCKED or NEEDS_USER with the outcome matrix and
token ledger. Summarize it in a few lines: outcomes proven, blockers with their log and partial
diff paths, the next decision for the user. Do not re-dispatch without a new approval.
