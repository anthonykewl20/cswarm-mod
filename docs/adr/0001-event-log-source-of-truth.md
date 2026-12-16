# ADR-0001: The event log is the source of truth

## Status

Accepted, 2026-12-16. Part of the v0.2 revamp (milestone v0.2.0, epic E2).

## Context

In v0.1.17 run state is a mutable snapshot spread over more than six files. `board.json` is the main one. Git side effects, such as a merge onto `swarm/<id>`, are not journaled. A crash between a merge and its board write is detected and then refused with `STAGING_UNRECORDED_MERGE` (F33). The board schema is closed and has no migration. One unknown field, from version skew after a plugin update or from a short write, makes every recovery path fail with `INVALID_BOARD` (F32). Some state lives only in memory, such as friction signals, triage, the outcome matrix and worker assumptions, and is lost on resume (F34). Nothing stops a DONE task from being written back to RUNNING (F35). Resume works only between waves (F12).

A run of about 100 tickets lasts hours or days. Over that time a crash, reload or kill is expected, not rare.

## Decision

- An append-only event log, `events.jsonl`, is the source of truth for a run. Each record carries `seq`, `at`, `run_id`, `kind`, `key`, `data` and a version `v`.
- The board, the milestone view and every other view are projections. They are pure reducers over the log. A projection cache can always be deleted and rebuilt.
- An intent record is written before every side effect. A done record is written after it. On replay, a step with a done record returns its recorded result. A step with an intent and no done record is reconciled: a merge that git already holds is adopted, and a half-made worktree is discarded.
- Every step is idempotent under a key, for example `task:T-12:attempt:2:merge`.
- Readers keep unknown fields. Writers stamp the version. A numbered migration table upgrades old records on read.
- State that the engine keeps only in memory today is written to the log.
- Task and ticket status changes go through one shared transition table.

## Consequences

- A restart is a replay. Resume works from any phase, not only between waves.
- An unrecorded merge is adopted instead of refused.
- A plugin update that adds a field no longer breaks recovery.
- Every write path must go through the log writer. Direct board writes are removed.
- The log grows. It needs rotation with snapshots and a retention policy (epic E13).
- Old v0.1 boards are read through a legacy projection for status only, or archived on upgrade.
- A crash-injection test must kill the supervisor at every intent/done boundary and check that resume reaches the same final tree (epic E12).

## Evidence

- Audit findings F12, F32, F33, F34 and F35.
- [Audit §4](../audit-2026-12-16-orchestration.md#4-what-mature-systems-do-research-summary): OpenHands SDK keeps one JSON record per event, replays in 4 ms and reports 61% fewer system errors in production. Anthropic Managed Agents keeps a session log. LangGraph keeps pending writes, so successful siblings survive a failed node. Restate and Inngest journal each step.
- [Design §2](../revamp-v0.2-design.md#2-principles), principle 2 ("The log is the truth"), and [§3.1](../revamp-v0.2-design.md#31-data-model)–[3.2](../revamp-v0.2-design.md#32-kernel-supervisorkernel) for the data model and kernel.
