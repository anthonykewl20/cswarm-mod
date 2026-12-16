# cswarm-mod v0.2: long-horizon revamp design

Status: approved direction (2026-12-16) · Supersedes the roadmap in [audit-2026-12-16-orchestration.md](audit-2026-12-16-orchestration.md) §6 · Tracking: [milestone v0.2.0](https://github.com/anthonykewl20/cswarm-mod/milestone/1), [tracking issue #2](https://github.com/anthonykewl20/cswarm-mod/issues/2)

## 1. Goal

Run a **whole GitHub milestone of about 100 tickets** to completion, unattended, over hours or days, with these properties:

- **Reliable**: no single task, transient API error, usage window, crash, reload or kill can lose the milestone. A failure costs one task's retry, not the run.
- **Verified**: every merged change keeps today's zero-trust gates. Mechanical results still override model judgement. Assurance tiers stay honest.
- **Bounded**: token spend, wall-clock and concurrency are budgeted and adapt to failures and rate limits.
- **Observable and steerable**: the user sees progress per ticket, answers questions asynchronously, and can pause, resume, redrive or abort at any time.

**Non-goals**
- Raising the per-mission caps. The 1–5-ticket mission stays as the *batch* unit.
- Removing verification.
- Auto-merging into the user's base branch. The user still merges `swarm/<milestone>`.

**Success criteria (release gate for v0.2.0)**
1. A synthetic 100-ticket milestone with seeded faults completes at $0: chaos transport with 10% task faults, 5% transient errors, 2 usage windows and 3 supervisor kills. At least 95% of tickets merge, the rest are quarantined with reasons, and zero tickets are lost.
2. Kill -9 at every journal point resumes to the same final tree.
3. The live reliability eval: at least 90% batch success over ≥50 live batches across ≥5 fixture repos, and a planner failure rate below 2% per batch.
4. One real milestone of at least 30 tickets runs end to end on a real repo.

## 2. Principles

These come from the research in the audit, §4.

1. **Deterministic control, model activities.** Scheduling, state transitions, merging and gating are plain code. Every model call (plan, implement, review) and every side effect (git, verify) is an *activity*. An activity has a timeout, a retry policy and a typed result, and its output is validated before it changes state. This is the Temporal and Managed Agents split.
2. **The log is the truth.** An append-only event log is the source of truth. Boards and views are projections built from it. An intent record is written before every side effect, and a done record after it. Every step is idempotent under a key (OpenHands, Temporal).
3. **Level-triggered reconciliation.** The supervisor repeatedly compares what the milestone needs against what exists (events plus git refs) and starts what is missing. A restart is just another tick (Kubernetes).
4. **Failures stay where they happen.** A failure runs its own task's retry ladder: retry with digest, then re-decompose, then quarantine. Only the task's dependency cone pauses. Independent tickets keep going (Step Functions tolerated failures, Magentic-One stall replan, ADaPT).
5. **Plan lazily, one batch at a time.** A durable ticket ledger sits at the top. Each batch of 1–5 ready tickets is planned just before it runs, and only failed tasks are re-decomposed (Anthropic feature list, Beads, Factory, Cursor, ADaPT).
6. **Review before merge, through a merge queue.** Speculative stacks are tested, a failing stack is bisected, and the culprit is ejected back to its owning task. The deliverable branch only holds reviewed, gated work (SubmitQueue, Zuul, Bors).
7. **Heuristics advise; invariants refuse.** A check may refuse work only if it is precise: an invariant, a signed receipt, a failing test. Heuristic checks such as size rules, regex classifiers and hedge detection produce advisories and log their measured precision.
8. **Measure, then remove.** Releases are gated on live success rates over repeated runs. Harness components are removed one at a time against a fixed eval set, not added per incident.

## 3. Architecture

```
┌──────────────────────────── Mod (hooks/, shared/) ─────────────────────────────┐
│ /milestone import|approve|status|pause|resume|redrive|answer|abort, /approve…  │
│ propose_mission (single batch, unchanged UX) · import_milestone · gh_read      │
│ Pane: milestone burn-down · async question queue · liveness watchdog           │
│ Follows the supervisor by `supervisor-cli events --since <seq>` (no stdout pipe)│
└───────────────▲──────────────────────────────────────────────┬────────────────┘
                │ events (poll)                                │ commands (CLI)
┌───────────────┴──────────────── Supervisor (detached) ───────▼────────────────┐
│ kernel/      event log · projections · journal · idempotency · migrations     │
│ runtime/     activities: agent · git · verify — timeout · heartbeat · retry   │
│              backoff+jitter · usage-window pause · error classes              │
│ reconcile/   tick: desired (milestone DAG) vs actual (log + git) → actions     │
│ milestone/   ticket ledger · import · batcher · branch chaining · policies    │
│ planner/     batch-plan activity · normalizer ($0 fixes) · coverage · ADaPT    │
│ schedule/    DAG ready-set · footprints · slots · adaptive window · cones      │
│ exec/        task state machine · retry ladder · gate pipeline (gates/*)       │
│ mergeq/      speculative stack · integration gate · review · ff · bisect       │
│ gates/       existing zero-trust gates behind one Gate interface + rule registry│
│ obs/         traces · histograms · milestone report · retention               │
└────────────────────────────────────────────────────────────────────────────────┘
```

Module boundaries replace the 4,550-line `SwarmEngine`. `swarm-engine.ts`, `runWorker` and the wave loop are retired once their replacements land.

### 3.1 Data model

**Event** (`kernel/events.ts`, schema `cswarm-event/2`):

```
{ seq, at, run_id, kind, key, data, v: 2 }
```

- `kind` is one of: `MILESTONE_*`, `TICKET_*`, `BATCH_*`, `PLAN_*`, `TASK_*`, `ACTIVITY_INTENT`, `ACTIVITY_DONE`, `ACTIVITY_FAILED`, `MERGEQ_*`, `PAUSED_UNTIL`, `QUESTION_*`, `DECISION`.
- `key` is an idempotency key, for example `task:T-12:attempt:2:merge`.
- **Readers keep unknown fields.** Writers stamp `v`. A migration table upgrades old events on read.

**Storage**
- Files live in `.swarm/milestones/<id>/`: `events.jsonl` (append-only, fsync per record, one writer process), periodic `snapshot.json`, and `milestone.json`, a projection cache that can always be deleted and rebuilt.
- A single-mission run is a one-batch milestone. Old `board.json` reads are served by a projection (§3.10).

**Ticket**

```
{ number, title, url, body_path, acceptance[], deps[], parent?, epic?,
  status: PENDING|READY|PLANNING|RUNNING|IN_QUEUE|DONE|QUARANTINED|NEEDS_USER|SKIPPED,
  attempts, evidence[], batch? }
```

**Task**
- Fields as today's packet, plus `ticket_refs[]`, `attempt`, `ladder_step`, `footprint`, `deps`.
- States (one shared transition table): `QUEUED → READY → RUNNING → GATED → IN_QUEUE → MERGED | RETRYING | REDECOMPOSING | QUARANTINED | NEEDS_USER | CANCELLED`.

### 3.2 Kernel (`supervisor/kernel/`)
- **Writer** (`log.ts`):
  - append, fsync, rotation at N MB with a snapshot;
  - a single-writer lock keyed by pid and start ticks, replacing the 5 s board lock;
  - `writeSync` is looped to completion.
- **Projections** (`project.ts`): pure reducers from events to the milestone, batch, task and legacy-board views, cached with the `seq` they were built at.
- **Journal** (`journal.ts`): `withIntent(key, effect)` writes `ACTIVITY_INTENT`, runs the effect and writes `ACTIVITY_DONE` with its result. On replay, a done key returns the recorded result. An intent with no done record is *reconciled*: a merge already in git is adopted, a half-made worktree is discarded.
- **Git reconciliation on start**: adopt merges that are recorded in git but not in the log, garbage-collect orphan worktrees and branches, clean a dirty queue worktree. This replaces the `STAGING_UNRECORDED_MERGE` refusal.
- **Migrations, tolerance and doctor**: `migrate.ts` with numbered steps. `reset --force` moves an unreadable store aside, and doctor validates the store instead of just parsing it.

### 3.3 Runtime (`supervisor/runtime/`)
- **`Activity<T>`**: `{ key, run(ctx), timeoutMs, idleMs?, heartbeat?, retry: { initialMs, factor, maxMs, maxAttempts, nonRetryable[] } }`.
- **Error classes** (`shared/errors.ts`):
  - `TRANSIENT`: 429/529/overloaded, network, stream idle, git lock;
  - `USAGE_WINDOW`: subscription or usage limit, with a reset time when one is known;
  - `TASK_FAULT`: verify red, gate fail, turn or token budget exhausted;
  - `PREREQUISITE`: missing env or credential, contradictory spec;
  - `SYSTEMIC`: base red, toolchain broken, correlated failures;
  - `INVARIANT`: tamper or receipt forgery. This is the only class that stops the milestone.

  Control flow switches on the class, never on reason strings (`failureCodeOf` is retired).
- **Agent activity**: the SDK `query()` with an `AbortController`, a hard wall-clock deadline per role, and a stream idle timeout. An abort is classed `TRANSIENT`.
- **Usage windows**: the activity emits `PAUSED_UNTIL <t>`. Admission sleeps until then, running activities finish or checkpoint, and work resumes on its own. The Mod shows "paused until HH:MM".
- **Git activity**: `spawnSync` gets a timeout, `index.lock` and `cannot lock ref` are retried with backoff, and process-group kill is used.
- **Verify activity**: the existing `deterministic-runner` with process groups, output spill and timeout, plus calibration (§3.8).

### 3.4 Reconciler (`supervisor/reconcile/`)
- Each tick:
  1. load the projection;
  2. read git refs;
  3. compute desired actions: ready tickets with no batch, batches with no plan, ready tasks, queue heads, due retries, the paused-until time, pending questions;
  4. start what is missing, within the slot window;
  5. sleep until the next event or timer.
- A tick is idempotent and holds no state outside the log. `supervisor-cli run --milestone <id>` and `resume` are the same code path.

### 3.5 Milestone layer (`supervisor/milestone/`)
- **Import** (Main Chat, through `gh_read`): from a milestone, label or issue list.
  - Pulls title, body, sub-issues and `blocked_by` dependencies.
  - Writes each body to `.swarm/milestones/<id>/tickets/<n>.md`, **untruncated**.
  - Extracts acceptance items (checkboxes and "must/should" lines) and a short digest.
  - Workers still never see GitHub.
- **Batcher**: groups READY tickets, 1–5 per batch, by epic, then file overlap, then estimated size, and previews them.
- **Milestone branch**: `swarm/<milestone>`.
  - Batches build on it, so there is no `BASE_COMMIT_DRIFT` between batches.
  - Base drift is reconciled by merging the base into the milestone branch. A conflict becomes a task.
- **Policies** (set at approval):
  - `approval: auto | per-batch | per-epic`;
  - `failure_scope: cone` (the default; `milestone` keeps the v0.1.17 fail-fast behaviour);
  - `tolerated_failure_pct` (default 5);
  - `max_slots`;
  - `token_budget`;
  - `deadline`.
- **Quarantine and redrive**: once a ticket's ladder is exhausted it is QUARANTINED with its evidence. `/milestone redrive [#n]` requeues it after the user fixes something.
- **Milestone validation contract**: acceptance items written at import time are rechecked every N merges and at the end, catching incoherence across tickets.
- **Delivery handoff**: per batch or epic, the supervisor writes PR text and evidence. Main Chat opens the PRs.

### 3.6 Planner (`supervisor/planner/`)
- **Batch-plan activity**:
  - Opus sees one batch (1–5 tickets in full) plus a milestone digest.
  - It has the tools `read_ticket(n)`, `read_slice`, `measure_task` (≤12 per call, as documented) and `submit_plan` (tasks by `task_id + receipt_hash`; no full JSON resend).
- **Checkpointing**: each admitted receipt is an event. Running out of turns or tokens resumes in a fresh activity from that checkpoint. A plan refusal retries with its reasons. Planning failure is never fatal to the milestone: after K attempts the batch becomes NEEDS_USER with the reasons, and other batches continue.
- **Normalizer ($0)**: the engine fixes mechanical issues itself before asking the model:
  - literal spelling;
  - missing seam fields derivable from imports;
  - receipt rebinding;
  - re-measuring all future tasks at a new head;
  - re-anchoring every ref and slice, failing loudly when re-anchoring fails.
- **Refusals are split in two.**
  - *Hard invariants* (refuse): receipt integrity, coverage, conflicting footprints, unknown files, cycles.
  - *Advisories* (warn and record precision): contract word count, behaviour count, crowding, one-way-door heuristics, literal heuristics.
  - The behaviour counter counts **distinct** `X → Y` changes, so one change across 7 files counts as 1.
  - `measure_task` never throws for a task-level problem; it returns a verdict with reasons.
- **Coverage per ticket and acceptance item**: every ticket in a batch maps to at least one task, and every acceptance item to a check. Removing a task requires `superseded_by`.
- **ADaPT re-decomposition**: when a task exhausts its retries or is oversized at a new head, the planner splits *that task only*. MUST_SPLIT loops are detected by fingerprint.
- **The seam check runs on the dependency graph**, not on wave placement, which ends the packing↔seam coupling.

### 3.7 Scheduler (`supervisor/schedule/`)
- **DAG ready-set** over tasks across all running batches. A task is ready when its deps are merged and its footprint does not overlap a running task.
- **Footprint** = edit targets ∪ verify outputs (`verify/models/*`, ledger rows) ∪ declared generated files.
- **Priority**: critical path length, then risk score (today's formula), then age (no starvation).
- **Slots**: `max_slots` (default 3, configurable) with a Zuul-style adaptive window. The window grows by 1 per clean merge and halves on a failure or rate limit, with a floor of 1.
- **Failure cones**: QUARANTINED or NEEDS_USER cancels and parks only the task's transitive dependents and footprint-overlapping siblings.
- **Circuit breaker**:
  - N tasks failing with the same failure signature within a window, or the base going red, means SYSTEMIC. Admission pauses and one question is raised.
  - `tolerated_failure_pct` ends the milestone gracefully, with a report.

### 3.8 Task executor and gates (`supervisor/exec/`, `supervisor/gates/`)
- **Task state machine**: spawn through the SpawnGate (unchanged security), then the worker activity, then the gate pipeline, then IN_QUEUE.
- **Gate interface**: `{ id, applies(task, facts), run(ctx) → Pass | Fail{class, digest, files} | Waive{reason} }`. Today's gates are ported unchanged in behaviour first: lint, tamper, red-on-base, mutants, base replay, one-way, verify models and rows, coverage, workflow audit.
- **Retry ladder** (one path, replacing gatefix, gatefix2, testfix, turn and slice continuations and repair passes):
  1. retry in the same worktree with the failure digest;
  2. retry fresh with the digest and widened context;
  3. ADaPT re-decompose;
  4. quarantine.

  Each rung is budgeted. Worker ids are attempt-scoped (`T-12.a2`), so leftover worktrees never collide.
- **Rule registry** (`gates/rules.ts`): one source for every rule that plan-check, measure, spawn-gate, executor and reviewer prompt each encode today.
- **Deterministic gate strength**: the mutant count and red-check timeouts come from a baseline calibrated once per batch on an idle tree, never from timing under load. Proof and mutant runs happen only in throwaway worktrees.
- **Dependency isolation**: per-worktree cache dirs (`.vite`, `.cache` and similar via env) and read-only `node_modules` links.

### 3.9 Merge queue (`supervisor/mergeq/`)
- **Entry**: a gated task branch.
- **Head group**: up to G entries (adaptive), stacked speculatively on `swarm/<milestone>`.
- **Integration gate**: `PR-*` commands, tamper, base replay, models and the workflow audit, run on the stack; each entry is verified against the merged state.
- **Review**: the Opus review (dual axis, tolerant schema, one repair) is *scoped to the group's diff*, with a milestone digest instead of a cumulative 160 KB diff.
- **Pass**: fast-forward `swarm/<milestone>`.
- **Fail**: bisect the group, eject the culprit to its retry ladder with the log, and rebuild the rest.
- **Invariant**: `swarm/<milestone>` only contains reviewed, gated commits. This is verified on every fast-forward.

### 3.10 Mod (`hooks/`, `shared/`)
- **Detached supervisor**: it survives session exit or reload. The Mod follows it with `events --since <seq>` polling, which removes the stdout pipe and with it the pipe-full freeze and the SIGHUP death.
- **Liveness**: comes from the supervisor heartbeat event plus pid and start ticks, never from the UI atom. A watchdog clears stale UI. ABORTING escalates SIGTERM → SIGKILL after a timeout.
- **Intake**: a try/catch per event, the poll is always rescheduled, and drops are logged and counted to a debug log.
- **Approval**:
  - a `launching` latch is set before the first await;
  - the approved plan is snapshotted by hash and passed as `--approved-hash`;
  - a refused launch clears `pendingApproval`;
  - scout ledger rows never block a re-approve.
- **Narrow lockdown**: during multi-day runs, Main Chat keeps native tools. Only swarm-owned paths (`.swarm/`) and branches (`swarm/*`) are guarded.
- **Commands**: `/milestone import|approve|status|pause|resume|redrive|answer|abort`. `/approve`, `/swarm-*` and `propose_mission` stay for single batches.
- **Questions**: NEEDS_USER for a ticket goes into a queue. Main Chat gets one digest wake-up, the user answers with `/milestone answer`, and the run never blocks.
- **Pane**:
  - a milestone burn-down (ready, running, queue, quarantined, done), windowed for 100+ tickets;
  - ETA from median task time;
  - "paused until";
  - one shared status table drives the reducer.

### 3.11 Budgets
- **Turn caps become a backstop**: Sonnet 8 → token and wall-clock budgets, with a high turn cap (about 40).
- **Admission stays**: today's signed turn-1 receipt is unchanged.
- **Long tasks**: an in-task handoff (a fresh session given a handoff note), instead of more special passes.
- **`count_tokens`**: retried. The measurement mode is pinned per milestone and never mixed. A fallback verdict reads "unknown, retry".
- **Policy**: recalibrated from telemetry, with policy versioning and a receipt migration.

### 3.12 Observability
- `supervisor-cli trace <ticket|task>` shows every event of a ticket's life.
- Failure-code histogram, gate precision (advisory hit rate against later outcomes), and cost by role.
- Milestone `report.html`.
- Log retention and disk garbage collection, and the telemetry lock fix.

### 3.13 Testing and evaluation
- **Chaos transport** (seeded): faults, timeouts, 429, usage windows, malformed output, turn exhaustion, wrong edits.
- **Synthetic milestone generator**: a repo plus a 100-ticket DAG.
- **$0 100-ticket soak** through the real kernel, scheduler, executor and merge queue.
- **Crash injection**: SIGKILL at every intent/done boundary, then resume, then assert that the final tree and ticket states match an unkilled run.
- **Property tests** for the transition tables, scheduler, cones and bisect.
- **Live reliability eval**: K=5 runs × fixtures per release, gating the release.
- **Ablation harness** for every advisory and gate.
- **Test hygiene**: assert behaviour, not prompt prose. Every new test fails when its fix is reverted.

### 3.14 Migration and release
- **Old boards**: a v0.1 `board.json` is archived on upgrade, or read through the legacy projection for status only.
- **Removed**: `--rerun-failed`, the special repair passes, the wave loop and stale `agents/orchestrator.md` protocol text (it is generated from `prompts.ts` instead).
- **Docs and tooling**: README, ARCHITECTURE.md and CHANGELOG rewritten; doctor gains v0.2 checks; `review:check` is updated.
- **Version**: 0.2.0.

## 4. Decisions

- **D1: failure scope.** v0.1.17's mission-wide fail-fast is replaced by `failure_scope: cone` as the default. The old behaviour stays available as `failure_scope: milestone`.
- **D2: the mission becomes the batch.** A single-batch `propose_mission` keeps its UX and caps (5 tickets, 12 files). Milestones are the new top level.
- **D3: the deliverable branch.** `swarm/<milestone>` holds only reviewed work. The user merges it; cswarm never pushes or merges into the base.
- **D4: heuristic refusals.** They become advisories unless the ablation eval shows precision of at least 95% on the live eval set.

## 5. Traceability: audit finding → epic

The audit (§2) numbers its findings #1–#36. Every finding maps to an epic:

| Finding | Epic |
|---|---|
| #1 no agent timeout | E3 Runtime |
| #2, #36 Mod pump dies or drops events silently | E9 Mod |
| #3 orphaned siblings on rejection | E4 Executor |
| #4, #5, #7 approval races, unapproved plan, stuck approval | E9 Mod |
| #6, #8 ABORTING / hot-reload lock | E9 Mod |
| #9 git timeouts and locks | E3 Runtime |
| #10 mission-wide fail-fast | E5 Scheduler (cones), D1 |
| #11 no transient retry, rate limit terminal | E3 Runtime |
| #12 resume only between waves | E2 Kernel |
| #13, #14 merge before review, 2 review cycles | E6 Merge queue |
| #15 worker turn limits, special passes | E4 retry ladder, E11 Budgets |
| #16 string-parsed control flow | E1 Foundations |
| #17, #18, #35 status lists and transitions | E1 Foundations |
| #19 ticket truncation | E7 Planner, E8 Milestone import |
| #20 coverage per outcome | E7 Planner |
| #21, #24, #27, #28 one-session planning, lost continuation, reverted fixes, batch limits | E7 Planner |
| #22, #26 re-plan re-measures everything, seam/packing coupling | E7 Planner |
| #23 measure throws | E7 Planner |
| #25 count_tokens fallback | E11 Budgets |
| #29, #30 literal and hedge heuristics | E10 Gates |
| #31 stale orchestrator.md | E14 Release |
| #32 closed schema, no migration | E2 Kernel |
| #33, #34 unjournaled side effects, lost in-memory state | E2 Kernel, E4 Executor |
| §2.5 load-dependent gate strength, regex false positives, shared caches | E10 Gates |
| Behaviour counter counting arrows (`TASK_TOO_MANY_BEHAVIOURS`) | E7 Planner |
| Re-run worker-id collision, abort worktree leaks | E4 Executor |
| Proofs mutating `_staging`, unmerged-state verification, 160 KB review diff | E6 Merge queue |
| Verify outputs missing from footprint | E5 Scheduler |
| Lost or duplicate wake-ups, scout blocking re-approve, reducer flip, MCP lockdown bypass | E9 Mod |
| Disk growth, telemetry lock | E13 Observability |
| Scripted tests cannot reproduce live failures, string-pinned tests, no scale or crash tests | E12 Testing |
| Feature-per-incident process, unmeasured variance | E12 live eval and ablation, E14 release gate |

Issue numbers for every epic and sub-issue are listed in the tracking issue on GitHub.
