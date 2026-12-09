---
description: Contributor review protocol for cswarm-mod ($0 mechanical gate, then a read-only Opus diff review)
argument-hint: "[base ref, default main]"
model: opus
allowed-tools: Bash(npm run review:check), Bash(git diff:*), Bash(git log:*), Bash(git status:*), Bash(git show:*), Read, Grep, Glob
---

# cswarm-mod contributor review

Review the change against `$ARGUMENTS` (default `main`). This command is repo-local contributor
tooling: it is not part of the plugin and never ships in the npm package.

## Step 1: the $0 mechanical gate (hard stop)

Run `npm run review:check` once. It makes no model calls and no network calls of its own, and
prints a Mechanical Review Scorecard of at most 35 lines.

- If the last line is not `RESULT: PASS`, stop here. Report the failing rows and the failure
  details exactly as printed, and do not start Step 2. Do not edit anything.
- If it passes, quote the scorecard's `RESULT:` line and continue.

## Step 2: read-only Opus diff review

Read the diff with `git diff <base>...HEAD` (and `git diff` for uncommitted work). Do not edit,
build, test or run the swarm: Step 1 already did the mechanical work. Check, and cite `file:line`:

1. **Mod boundary.** Nothing new in `hooks/`, `shared/`, `types/` or `tests/` reaches Node, npm or
   the filesystem directly; Node code lives in `supervisor/` and is bundled to `dist/*.mjs`.
2. **Budget invariants.** `skill_version` and `budget-policy.json` are unchanged unless the change
   says why (a change invalidates every signed `ADMIT` receipt). No path lets a worker start
   without a receipt, or past its soft or hard cap.
3. **Telemetry compatibility.** New `outcomes.jsonl` fields are optional, so v0.1.10 rows still
   validate, and nothing derived from a repo (paths, names, secrets) reaches `.eval-staging/`
   unscrubbed.
4. **Zero-token claims.** Anything described as `$0` calls no model and opens no network
   connection, in its tests as well.
5. **Main Chat lockdown and wake-ups.** The tool allowlist is not widened, deny reasons stay within
   95 characters, pane text within 64 columns and wake-up Markdown within 97.
6. **Correctness.** Error paths, concurrency (board lock, telemetry append lock), cleanup of
   worktrees and temp directories, and tests that would fail without the change.

Report findings ranked by severity: what is wrong, where, and the concrete failure scenario. If
nothing survives, say so plainly. Report only; do not fix.
