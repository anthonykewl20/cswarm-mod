---
name: task-budgeting
description: Measure a candidate worker task's exact turn-1 context and get a signed ADMIT receipt before it may join a wave. Used by the cswarm orchestrator only.
disable-model-invocation: true
user-invocable: false
---

# Task budgeting

Never guess a token count. Every task is measured by a deterministic script, and only an `ADMIT` receipt lets it into a wave.

## Measure

1. Write one candidate to `.swarm/candidate.json`:
   `{ "task_id", "title", "tier", "read_only_refs", "edit_targets", "contract", "verify_cmd", "depends_on", "satisfies_outcomes", "produces_proofs" }`, plus `upstream_creations` and `exclusive_resources` when needed.
2. Run: `node "${CLAUDE_SKILL_DIR}/scripts/measure-task.mjs" --manifest .swarm/candidate.json --repo .`
   Several candidates: put them in one JSON array and pass `--batch <file>` instead (one receipt each, one call).
3. Read the JSON on stdout. Exit 1 or 2 means the manifest, a file or a flag is invalid: fix the cause it names, never work around it.

## Caps (soft/hard)

| Tier | Caps | maxInitial | Rules |
|---|---|---|---|
| Haiku | 80k/95k | 59,808 | read-only: `edit_targets` must be `[]` |
| Sonnet | 120k/150k | 46,848 | edits; `verify_cmd` required |

`measured_initial` must be at most `maxInitial`; the rest of the soft cap is the reserve for turns, tool results and extra reads.

## Verdicts

- `ADMIT`: copy `receipt_hash` into the task unchanged. Any later change to tier, refs, targets, contract or verify_cmd voids it; re-measure.
- `MUST_SPLIT`: shrink by `over_by`, starting with the top of `largest_first_breakdown`:
  1. Narrow whole-file refs to `path:start-end` slices around the symbols the task needs.
  2. Scope the contract to one symbol or one function instead of a whole module.
  3. Split into sequential subtasks. When a later task reads a file an earlier one creates, list it in the reader's `upstream_creations` and add the creator to its `depends_on`.

## unlisted_imports

These are files your edit targets import that the manifest does not cover, largest first. For each one, add the slice the worker needs to `read_only_refs` and re-measure, or state in the contract why it is not needed. Never ignore one silently.

## Rules

- Paths are repo-relative. Ranges (`:start-end`) are allowed only on `read_only_refs`.
- Missing `read_only_refs` fail closed unless they are listed in `upstream_creations`. New Sonnet `edit_targets` are fine.
- Binary files, symlinks out of the repo and `.swarm/`/`.git/` paths are refused.
- Every task handed to board-orchestration carries its verified `receipt_hash`.
