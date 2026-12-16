# cswarm-mod: planning and orchestration audit, and a long-horizon redesign

Date: 2026-12-16 · Scope: v0.1.17 at `f35e7d1` · Method: read-only code audit of planning, engine, state/Mod and history/tests; a survey of comparable systems; spot checks of the main claims by re-reading the code. No model tokens were spent. The unit suite was run once: 63 files, 1,813 tests, all pass, 147 s.

---

## 1. Verdict

cswarm is built to do **one mission of 1–5 tickets with no failures**. It does this well when it works. Each part of the design makes that one mission strict, verified and budgeted. The same choices make long runs fail, because their failure probabilities multiply:

| Property | Today | Effect at 100 tickets |
|---|---|---|
| Unit of failure | the whole mission (first task `Stop` cancels its siblings and ends the run, `swarm-engine.ts:2015-2049`) | P(no stop) = p^N. At 95% per task, 0.95^100 ≈ **0.6%**. At 95% per wave over 34 waves, ≈ **17%** |
| Transient errors | 429 / overloaded / usage limit → `BLOCKED` "reset and approve again" (`support.ts:227-236`). Any other SDK error → `FAILED`. No retry or backoff anywhere | A multi-hour run on a subscription *will* hit a usage window |
| Resume | only between waves, only via CLI `--from-board` (the Mod never uses it, `register.ts:386`). One re-run per mission | Any crash, reload or kill mid-wave loses the mission |
| Planning | one Opus session, 8 turns, ~70 refusal codes, each refusal costs a turn. Turn exhaustion is fatal and not resumable | `PLAN_NOT_WRITTEN` is built into the design. The real-repo gate needed **27 runs**, and 9 of the recorded failures were planner failures |
| Scale ceiling | 5 tickets / 12 files / 5 checks per mission, 3 workers per wave, one board per repo, no milestone concept | 100 tickets = 20+ hand-approved missions in sequence, with progress kept only in Main Chat's context |
| Scheduling | static waves with a hard barrier; all work merges, then review, then fix cycles, then the next wave | ≥34 waves × 20–40 min ≈ 11–23 h of strictly serial wall-clock *with zero failures* |

The history shows the cost: 202 commits in 6 days, **147 (73%) of them fixes**. `swarm-engine.ts` grew from 1,764 to 5,766 lines. 231 comments in the engine cite a live run or a `FIX-LIVE` patch. The same failure classes keep returning (§3) because each live failure got a point patch plus a scripted regression test, not a change of design. The suite is green because the LLM planner and workers are scripted (`ScriptedTransport`, 316 uses). It cannot reproduce the main live failure: a real planner running out of turns.

**Bottom line:** do not raise the caps. Keep the mission engine as the *batch* primitive, wrap it in a durable milestone layer, and make four structural changes:
1. Scope failure to the task, not the mission.
2. Make every step journaled and resumable.
3. Retry transient errors, and pause on usage limits.
4. Take the LLM planner off the critical path of state transitions.

The research in §4 shows that every system that runs long jobs reliably converges on these.

---

## 2. Verified findings

Severity: **C** = can lose or hang a run with no way out; **H** = frequent or structural failure; **M** = a real bug with narrower impact. ✔ = re-read and confirmed by me; the others were confirmed by the auditing agent in code.

### 2.1 Hangs and silent death (fix first, all small)

| # | Sev | Finding | Where |
|---|---|---|---|
| 1 | C ✔ | **No hard timeout on any agent.** `AGENT_CLOCK_BUDGET_SEC` is only text in the prompt footer. A stalled SDK stream never settles, so `Promise.all` on the wave hangs forever. Only a manual `/swarm-abort` gets it moving | `transport.ts:210,624`, `:1480-1523`; `swarm-engine.ts:2037` |
| 2 | C ✔ | **The Mod's NDJSON pump dies on any exception and never says so.** `onLine`/`dispatch` throwing skips the reschedule, and the error is swallowed by `.catch(() => undefined)`. `live` stays set, so Main Chat's Edit/Bash/Agent are refused forever, no wake-up arrives, the supervisor fills the stdout pipe and freezes, and `/swarm-reset` refuses while ABORTING | `hooks/register.ts:444-466` |
| 3 | H | **`Promise.all` rejection orphans sibling workers.** `remeasureWithMissing`, `setTask` and `packetOf` can throw outside `runWorker`'s catch. The engine finishes BLOCKED and tears down `_staging` while siblings keep spending tokens and writing to a terminal board | `swarm-engine.ts:2024-2037,2195-2256` |
| 4 | H | **Double approve can launch two supervisors.** The guard reads `phase !== 'STARTING'` across an `await` of ~100 ms | `register.ts:358-381,744-764,1525` |
| 5 | H | **Time-of-check/time-of-use on the approved plan.** `run --mission .swarm/proposed-mission.json` re-reads the file at launch and does not compare it with the approved hash. A concurrent `propose_mission` can swap in an unapproved plan | `register.ts:386`, `cli.ts:370`, `mod-bridge.ts:194-199` |
| 6 | M | No exit from ABORTING: no SIGKILL escalation and no timeout | `register.ts:548-579,1332` |
| 7 | M | `/approve` that fails `check-approval` (ORPHANED_RUN, BOARD_EXISTS, timeout) leaves `pendingApproval=APPROVED`, and Main Chat stays locked | `register.ts:256,371`, `ui-state.ts:826,2630` |
| 8 | M | Hot reload: crash detection is skipped exactly when the UI says "running" but no process exists, so the session stays locked | `register.ts:1020` |
| 9 | M | Git `spawnSync` has no timeout. Transient `index.lock` / "cannot lock ref" are not retried, become `MERGE_FAILED`, and end the mission BLOCKED | `worktree-manager.ts:80-84`; `swarm-engine.ts:2060` |

### 2.2 Failure scope and recovery (the flakiness multiplier)

| # | Sev | Finding | Where |
|---|---|---|---|
| 10 | C ✔ | **Mission-wide fail-fast.** The first `STOP` cancels every sibling, and anything but a prerequisite blocker also discards *verified* siblings, so a re-run pays for them again. v0.1.17 made this a deliberate "user rule". It is the right instinct inside a dependency cone and the wrong one across independent tickets | `swarm-engine.ts:2015-2049` |
| 11 | C ✔ | **No retry for transient errors.** 429, 529, overloaded and usage windows are terminal (`RATE_LIMITED`). Other SDK errors become `WORKER_FAILED`. Reviewer errors also stop the run | `support.ts:227-236`; `swarm-engine.ts:2877,4712` |
| 12 | C ✔ | **Resume only between waves.** Killed while planning, coding, merging, reviewing, fixing or in the final gates means not resumable: abort, then ABORTED, then re-stage, which fails with `STAGING_BRANCH_EXISTS` | `swarm-engine.ts:764-787,694-709`; `worktree-manager.ts:615` |
| 13 | H ✔ | **Code merges onto `swarm/<id>` before review.** `finalizeWaveStagingHead` only reads HEAD. A failed review leaves unreviewed work on the deliverable branch with tasks DONE, and re-run then refuses ("kept verified work"). The README says fixes run "before the wave merges" | `swarm-engine.ts:2059,1917`; `worktree-manager.ts:1085` |
| 14 | H | `maxReviewCycles: 2`, and an integration-gate failure uses one of them | `budget-policy.json`; `swarm-engine.ts:1900-1913` |
| 15 | H | **Worker turn limits** (Sonnet 8, Haiku 4) are the #2 recurring class: ~16 commits and a growing chain of special passes (gatefix, gatefix2, testfix, continuation, slice continuation, a "never a third pass" cap). `runWorker` is 544 lines with 60 `if`s. Still recurring in the first live run after 0.1.17 | `budget-policy.json`; `swarm-engine.ts` `runWorker` |
| 16 | M | Control flow parses strings: `failureCodeOf(reason)` decides prerequisite, repair and re-run eligibility, and `TURN_LIMIT_ERROR` matches the SDK's exact message text | `swarm-engine.ts:280,395,702,2045` |
| 17 | M | BLOCKED and NEEDS_USER boards are treated as orphans. `/swarm-abort` rewrites them to ABORTED, which removes re-run eligibility. NEEDS_USER has no resume path | `mod-bridge.ts:24,260`; `board-store.ts:572` |
| 18 | M | The terminal/active status lists disagree in 6+ places | `mod-bridge.ts:24`, `board-store.ts:572`, `swarm-engine.ts:5630`, `register.ts:216,260`, `ui-state.ts` |

### 2.3 Planning

| # | Sev | Finding | Where |
|---|---|---|---|
| 19 | C ✔ | **Ticket bodies are cut without notice**: 6,000 chars per ticket and 24,000 for the whole context file, then about 19.9k in the prompt. At 100 tickets, most bodies never reach the planner | `preflight.ts:367-368,476`; `prompts.ts:398,469` |
| 20 | C | **Coverage is checked per outcome (≤5 OC/PR ids), never per ticket.** A plan, or a re-plan's `removed_task_ids`, can drop work and pass every gate | `plan-waves.ts:344-368,1127,1250`; `flat-mission.ts:11,131` |
| 21 | C | **Planning is one bounded session.** 8 turns, freeze at turn 7, ≤12 candidates per `measure_task`, and every deterministic refusal costs a turn. Turn exhaustion means `PLAN_NOT_WRITTEN`, with no checkpoint and no re-run ("stopped before a wave ran") | `task-audit.ts:269`; `transport.ts:1225,1539`; `swarm-engine.ts:707,1609` |
| 22 | C | **Re-plans must re-measure all remaining work**, because receipts are pinned to the exact staging head. The seam re-plan gets 3 turns and 0 rollovers, and it can be triggered by an unverified worker "friction" line | `plan-waves.ts:1166`; `prompts.ts:528`; `swarm-engine.ts:1957,1993,5413` |
| 23 | H ✔ | **The wave-boundary re-measure throws** for `MISSING_READ_ONLY_REF`, `SLICE_WINDOW_TOO_WIDE`, `TASK_TOO_CROWDED` and one-way downgrades, instead of returning MUST_SPLIT. The result is `BLOCKED INTERNAL_ERROR` rather than a re-plan | `measure-task.ts:334,446,497,650`; `swarm-engine.ts:1824` |
| 24 | H | A re-plan continuation after rollover loses the remaining tasks, the completed ids, the seam drift and the plan scaffold, so tasks can disappear (see #20) | `prompts.ts:481-505` |
| 25 | H | `count_tokens` failure silently falls back to bytes/2 per measurement, overstating by ~1.75–2×, so a network blip flips a verdict to MUST_SPLIT and triggers a full re-plan | `measure-task.ts:66,591-605` |
| 26 | H | Seam check ↔ packing ↔ measurement ↔ spec-card bytes are coupled. Adding a `seam_contract` changes token size, which changes packing, which can create a new missing-seam refusal. Oscillation is plausible but UNCONFIRMED | `plan-waves.ts:586,953`; `plan-check.ts:124-176` |
| 27 | M | Restoring receipt-bound fields silently reverts a planner's spec-card fix that was not re-measured, so the same refusal comes back | `transport.ts:1159-1184` |
| 28 | M | The prompt says "measure all in one call", but the schema allows ≤12 and one bad candidate rejects the batch | `prompts.ts:80`; `transport.ts:1225,1280` |
| 29 | M | Literals the planner never saw (context cut) are still enforced, and ALL_CAPS env/log names from ticket prose become mandatory literals (live run 2: 8 of 9 refusals) | `plan-prep.ts:95,165,1119` |
| 30 | M | Hedge regexes refuse legitimate requirements ("serve stale data if upstream is down", "429 if blocked") | `shared/preflight.ts:62-70` |
| 31 | L | `agents/orchestrator.md` and the SKILL.md files describe a protocol the runtime no longer uses (candidate.json and Bash scripts versus in-process tools in `prompts.ts`) | — |

### 2.4 State and persistence

The storage primitives are sound: temp file + fsync + rename + dir fsync, and a PID lock with start-time ticks. Board size is not a bottleneck (measured 11 ms per write at 100 tasks). The problems are semantic:

| # | Sev | Finding | Where |
|---|---|---|---|
| 32 | H | **A closed-world board schema with no migration.** One unknown field (version skew between Mod and supervisor after a plugin update, a hand edit, a short write) makes every recovery path fail with INVALID_BOARD. `doctor` still says PASS | `schemas.ts:170,1991`; `board-store.ts:298,325`; `doctor.ts:271` |
| 33 | H | **No journal before git side effects.** A crash between a merge and its board write is detected and *refused* (`STAGING_UNRECORDED_MERGE`), not reconciled | `swarm-engine.ts:758,2059-2066` |
| 34 | M | Losing in-memory state on resume: `taskSignals` (so the seam check is skipped), triage, the outcome matrix (rebuilt as blanket PASS), the worker assumptions the reviewer sees | `swarm-engine.ts:623,1016,1937` |
| 35 | M | No status transition table: DONE→RUNNING writes are accepted (this is how #3's orphans write to a terminal board) | `board-store.ts:447-482` |
| 36 | M | Dropped NDJSON events (overflow, parse, validation) are never logged. A dropped DONE reads as SUPERVISOR_UNEXPECTED_EXIT | `register.ts:454-472` |

### 2.5 Verification gates that make runs nondeterministic

- **How strong the gates are depends on the machine's load.** The adaptive mutant count (12, 6, 3 or 0) and the red-check timeout depend on verify time, which is measured while 3 workers and their mutants run at once. The flake fixes injected a fixed cap in *tests* only (`mutation-gate.ts:34-62`; commits 8a5c7a0, f50c39c).
- **Regex classifiers raise false positives.** These are about 30 fix commits (one-way door, red-on-base, `BASE_REGRESSION_BROKEN` on a requested behaviour change), and each one ends the whole mission because of #10.
- **Worktrees share `node_modules` and its caches.** `node_modules` is symlinked into all worktrees, so `.vite`/`.cache` writes are shared between parallel verifies. That this causes flakes is UNCONFIRMED.

---

## 3. Recurring failure classes (from 147 fix commits and live runs 1–26)

| Class | ≈ Commits | Representative evidence | Root cause (design, not bug) |
|---|---|---|---|
| Planner cannot write a plan in its turns | 25 | Runs 1, 2, 3, 10, 12, 20 `PLAN_NOT_WRITTEN`; turn cap raised 6→8 after the planner used 6/6 in 6 of 7 runs | Planning by trial and rejection under a hard turn cap, with refusals the engine could have fixed itself |
| Worker turn limits and repair passes | 16 + 5 measure-time refusals | Runs 5, 15, 16, 19, 21, 26; still recurring after 0.1.17 | Turn count as the budget; each new way a worker ends gets its own special pass, with no general retry or decomposition |
| Gate false positives | ~30 | One-way door P0-3 r1–5, W1-A r1–4; red-on-base ×7 | Regex heuristics plus a mission-wide blast radius |
| Agents disagreeing on one contract | ~15 | FIX-LIVE-1 a–d (4 patches in 35 min); run 23 the engine's own fix task refused by the planner's gates | The same rule encoded separately in plan-check, measure, spawn-gate, engine and reviewer prompt |
| Lifecycle and resume | ~15 (mostly Dec 14–15) | Orphan board, reused pid, unrecorded merge, concurrent re-run | Snapshot state with side effects that are not journaled; two sources of truth for "is it running" |

Error-code inventory: about **326 distinct codes**, 72 `new Stop(` sites in the engine. None is recoverable on its own per task: every recovery is a bounded, special-cased pass, and anything beyond it ends the mission.

---

## 4. What mature systems do (research summary)

Full sources are in the research appendix (§8). These are the patterns that transfer most directly:

| Pattern | Who does it, with evidence | cswarm today |
|---|---|---|
| **Deterministic control loop; LLM calls are retryable "activities" whose output is validated before it changes state** | Temporal (workflow vs activity, retry policy: 1 s × 2 backoff, non-retryable types), Restate/Inngest (journaled steps), Anthropic Managed Agents ("harness is cattle", `wake(sessionId)`) | The LLM planner is on the critical path; one bad session ends the mission |
| **Append-only event log as source of truth; state is a projection** | OpenHands SDK (one JSON per event, replay 4 ms, **−61% system errors** in production), Managed Agents session log, LangGraph pending writes (successful siblings survive a failed node) | A mutable snapshot across 6+ files, side effects not journaled |
| **Level-triggered reconcile loop** (compare desired with actual, start what is missing; restart is free) | Kubernetes controllers | Edge-triggered `for` loop over waves; restart = refuse |
| **Durable ticket ledger above the work; agents flip only status/evidence fields** | Anthropic long-running harness (200+ feature JSON, only `passes` mutable), Beads (`bd ready`, atomic `--claim`, hash ids), Taskmaster, Factory `features.json`, Copilot (issue = queue) | Nothing above one mission; progress lives in Main Chat context |
| **Hierarchical, lazy decomposition** (milestone → batch → task; decompose the next batch just in time; re-decompose only what failed) | ADaPT (+28/+27/+33 pts on ALFWorld/WebShop/TextCraft), Cursor recursive planners (hundreds of agents, weeks), Factory milestones (orchestration only **2.3%** of runtime), Magentic-One outer/inner ledgers | All tasks planned up front in one session; turn limit ⇒ fail rather than decompose |
| **Failure scoped to the task; quarantine and redrive; tolerated-failure threshold** | AWS Step Functions Distributed Map (`ToleratedFailurePercentage`, redrive only the failed children), Airflow task retries, Magentic-One stall counter (>2 → replan that part) | Mission-wide fail-fast |
| **Retry with backoff and error classes; circuit breaker on correlated failures** | Temporal non-retryable types; Nx flaky retry on another agent | No retry anywhere |
| **Merge queue: speculative stacking, bisect a failing batch, eject the culprit back to its owner** | Uber SubmitQueue (main green 52% → ~100%), Zuul (window +1 per success, halved per failure), Bors (O(E log N)), GitHub merge queue | Merge into staging before review; a failure blocks the wave |
| **Conflict prediction from overlapping files or targets** | SubmitQueue conflict analyzer; Spec Kit `[P]` = disjoint files; agent teams "each teammate owns different files" | Already present in wave packing (good); missing verify outputs (`verify/models/*`) from the footprint |
| **Validation contract written before implementation; milestone-level validation** | Factory (validation 37% of runtime, 34% fix features, every milestone green within 2–4 rounds), Anthropic sprint contracts, Carlini "verifier must be nearly perfect" | Strong per-task gates; nothing at milestone level |
| **Fresh context per task with a handoff artifact; no long-lived agents** | Anthropic, Cursor, Amp (replaced compaction with handoff), Devin | Already done (good) |
| **Remove harness parts one at a time against a fixed eval to find what is load-bearing** | Anthropic harness-design post (dropped sprints on Opus 4.6) | Parts are added per live run, never removed; run-to-run variance never measured |

**Counter-examples worth heeding:**
- **Factory halts the whole mission on a block.** Fine for 16 h of serial work, fatal for a multi-day backlog.
- **Gas Town stopped gating main** under a merge-queue backlog of 160 and lost attribution.
- **Cursor's lock-file claiming collapsed** 20 agents to the throughput of 2–3, and its LLM integrator became a chokepoint and was removed.

Keep the merge mechanical, keep gating, and assign work from one scheduler rather than through locks agents hold.

---

## 5. Target architecture (adapted to cswarm)

Keep what is genuinely good: worktree isolation, budgeted fresh-context workers, signed receipts as admission control, mechanical gates that override the reviewer, honest assurance tiers, and the $0 direct planner. Change the skeleton around them.

```
                 ┌──────────────────────── Main Chat (Mod) ────────────────────────┐
                 │  /milestone import #M26  → gh_read → milestone.json (ticket DAG)│
                 │  /milestone approve [--auto-batches]   /milestone status        │
                 └───────────────┬─────────────────────────────────────────────────┘
                                 │ (one approval, or per-batch)
   .swarm/milestones/<id>/       ▼
     milestone.json   ← projection   ┌───────────── Supervisor (detached, resumable) ─────────────┐
     events.jsonl     ← source of    │ Reconciler tick (level-triggered, idempotent):             │
                        truth        │   desired = ticket DAG; actual = events + git refs          │
                                     │   1. ready tickets (deps done, not quarantined)             │
                                     │   2. batcher: group 1–5 ready tickets by file overlap       │
                                     │   3. lazy planner activity for that batch only (Opus)       │
                                     │   4. scheduler: DAG ready-set, N slots, adaptive window     │
                                     │   5. task executor: worker → gates (existing)               │
                                     │   6. merge queue → swarm/<milestone> (review, then merge)   │
                                     │   7. failures: retry → re-decompose → quarantine            │
                                     └─────────────────────────────────────────────────────────────┘
```

### 5.1 Durable core: event log + reconciler (fixes #1–3, 12, 17, 32–35)
- **`events.jsonl` is append-only.** Each record carries `{seq, at, kind, key, data}`. An *intent* record (`MERGE_INTENT T-12 <sha>`) is written before every git side effect, and a *done* record after it. `board.json` becomes a projection rebuilt from the log. Readers tolerate unknown fields, and `schema_version` has a migration function.
- **Every step is idempotent under a key** `(ticket, task, phase, attempt)`. For example, a merge first checks whether `swarm/<id>` already contains the task's commit, and if so records DONE instead of refusing (it replaces the refusal in #33).
- **Resume = replay + reconcile from any phase.** Completed steps return their recorded results. In-flight steps re-run: their worktree is discarded and recreated from the recorded base. `--from-board` becomes the normal start path. The Mod auto-reattaches on session start and reads `terminal-event.json`.
- **Persist what the engine keeps in memory today**: friction signals, triage, assumptions, the outcome matrix.
- **One status table** in `shared/` (terminal, resumable, active, archivable) with an explicit transition function. Every list in #18 imports it.

### 5.2 Error policy (fixes #9, 11, 14–16)
- **Classify errors with typed codes, not reason-string prefixes:**
  - `TRANSIENT` (429/529/network/git lock/stream idle) → exponential backoff with jitter, up to *k* attempts.
  - `USAGE_WINDOW` → a `PAUSED_UNTIL <reset>` event. The supervisor sleeps and resumes on its own, and the Mod shows "paused until 14:05".
  - `TASK_FAULT` (verify red, gate fail, turn limit) → the task's retry budget, carrying the failure digest into the retry (Reflexion).
  - `PREREQUISITE` (missing env, credential, contradictory spec) → park the ticket and ask the user asynchronously.
  - `SYSTEMIC` (base red, toolchain broken, N tasks failing the same check) → circuit-break admission globally.
- **Hard limits on every agent**: a wall-clock deadline and a stream idle timeout that abort the controller and classify as TRANSIENT. Git calls get timeouts and lock retries.
- **Replace the special repair passes with one ladder:** retry with the failure digest → ADaPT re-decompose (split the task through the planner activity) → quarantine. `runWorker` shrinks back to one path.

### 5.3 Failure isolated to its dependency cone (fixes #10, 13)
- **Keep fail-fast, but scope it.** A failed task cancels and parks only the tasks that depend on it (its transitive dependents) and siblings that edit the same files. Independent tickets keep running. This keeps the v0.1.17 rule's intent ("nothing keeps spending after a failure") where spending would be wasted.
- **Tasks pass through explicit states:** `READY → RUNNING → GATED → QUEUED_FOR_MERGE → MERGED | RETRYING | QUARANTINED | NEEDS_USER`.
- **A milestone tolerated-failure threshold** (e.g. ≤5% of tickets quarantined → finish with a report and a redrive command).
- **Verified work is never discarded**; it waits in the merge queue.

### 5.4 Scheduling: DAG ready-set instead of wave barriers
- **Replace static waves with a ready-set scheduler.** Any task whose dependencies are merged and whose file footprint does not overlap running tasks may start. Keep the existing conflict rules and risk-first ordering.
- **Concurrency is a slot count (default 3, configurable up to the account's practical limit) with a Zuul-style adaptive window**: grow by 1 per clean merge, halve on a failure or rate limit.
- **No "the wave waits for its slowest task"**: a slow task holds only its own slot.

### 5.5 Merge queue: review before merge (fixes #13, 14)
- **Each task's gated branch enters a queue.** The queue tests base + entries ahead (speculative stack), runs the existing integration gate on the stack, then the Opus review per batch, then fast-forwards `swarm/<milestone>`.
- **On a failure the queue bisects the batch and ejects the culprit back to its task's retry ladder with the log.** Entries behind it rebuild. The deliverable branch only ever holds reviewed, gated work.
- **Add a milestone-level validation step** (Factory-style contract written at import) that runs every N merges and at the end.

### 5.6 Planning: lazy, bounded and deterministic where possible (fixes #19–31)
- **Plan one batch at a time.** The planner sees only the 1–5 tickets of the next batch (full bodies, no cutting) plus a compact milestone summary. Ticket bodies stay on disk, with a `read_ticket(n)` tool.
- **The planner becomes an activity:** propose tasks, then the engine validates. On refusal the activity retries with the reasons; turn exhaustion → checkpoint the admitted receipts and continue in a fresh activity. Never `PLAN_NOT_WRITTEN` for the milestone.
- **Fix mechanical refusals for free.** Literal spelling, seam fields, receipt re-binding and re-measuring remaining work at a new head are mechanical. The engine fixes them at $0 and the LLM is asked only about judgement calls. `plan_waves` takes tasks by `task_id + receipt_hash` instead of full re-sent JSON.
- **Receipts survive merges.** Re-measure at the new head is done by the engine. A task over budget gets an ADaPT split *of that task only*.
- **Coverage per ticket and per acceptance item.** Every ticket in the batch must map to ≥1 task, and task removal must be declared `superseded_by`.
- **`measure_task` never throws for a task-level problem**; it returns MUST_SPLIT with the reason.
- **Delete the stale `agents/orchestrator.md` protocol**, or make it generated from `prompts.ts`.

### 5.7 Milestone layer in the Mod
- **`/milestone import <milestone|label|issue list>`** runs `gh_read` in Main Chat, writes `.swarm/milestones/<id>/milestone.json` (tickets, deps from "blocked by"/task lists, acceptance items, status, attempts, evidence, owning batch), and previews the DAG and batches in the pane.
- **One approval** of the milestone with a policy: `auto` (batches run as they become ready), or `per-batch` (each batch's plan waits for `/approve`).
- **Batches chain on `swarm/<milestone>`**, not on the user's base, so there is no BASE_COMMIT_DRIFT between batches. The user merges the milestone branch once (or per epic).
- **The pane shows a burn-down**: ready / running / in merge queue / quarantined / done, tokens per role, and an ETA from the median task time.

---

## 6. Roadmap

> **Superseded (2026-12-16):** the user chose a whole-code revamp rather than phased patching. The binding plan is [revamp-v0.2-design.md](revamp-v0.2-design.md) and the GitHub milestone **v0.2.0 — Long-horizon revamp**, where every finding below maps to a sub-issue. The phases below are kept for reference.

Ordered by value per unit of risk. Each phase can ship and be measured on its own.

**Phase 0: stop the hangs (days, small diffs).**
- [ ] `pump`: try/catch per line, always reschedule, debug-log dropped events (#2, #36)
- [ ] Agent wall-clock deadline + stream idle timeout → abort → TRANSIENT (#1)
- [ ] `Promise.allSettled` in `runAndMerge`; abort every slot on rejection (#3)
- [ ] `launching` flag set before the first await; pass `--mission-hash` to `run` and compare it (#4, #5)
- [ ] SIGKILL escalation from ABORTING after a timeout (#6); clear `pendingApproval` when a launch is refused (#7)
- [ ] `measureTask` returns MUST_SPLIT instead of throwing at the wave boundary (#23)
- [ ] One shared status table (#17, #18)
- [ ] Tolerant board reader + `schema_version` migration; `reset --force` moves a bad board aside; doctor validates the board (#32)
- [ ] Mutant cap and red-check timeout from a calibrated baseline measured once on an idle tree, not under live load (§2.5)

**Phase 1: durability.**
- [ ] `events.jsonl` with intent/done records around every git side effect; board as projection
- [ ] Idempotent merge (adopt an unrecorded merge); resume from any phase; Mod reattaches and resumes automatically
- [ ] Persist the in-memory engine state (#34); transition table (#35)
- [ ] **Test:** a crash-injection harness that SIGKILLs the supervisor at every phase boundary of a scripted 3-wave run and asserts that resume reaches the same final tree (no such test exists today)

**Phase 2: error policy and failure isolation.**
- [ ] Typed error classes; backoff with jitter; `PAUSED_UNTIL` for usage windows
- [ ] Retry ladder per task (digest → re-decompose → quarantine) replacing gatefix/gatefix2/testfix/continuation special cases
- [ ] Fail-fast limited to the dependency cone; tolerated-failure threshold; circuit breaker for systemic faults

**Phase 3: scheduler and merge queue.**
- [ ] DAG ready-set scheduler with an adaptive slot window
- [ ] Merge queue: review before fast-forward, bisect on failure, eject to owner; add verify outputs to the conflict footprint

**Phase 4: milestone layer and lazy planning.**
- [ ] `milestone.json` + `/milestone import|approve|status|redrive`; per-ticket coverage
- [ ] Batch-at-a-time planner activity with `read_ticket`, receipt references and engine-side mechanical fixes
- [ ] Milestone validation contract

**Phase 5, continuous: measure instead of patching.**
- [ ] A **live reliability eval**: 5–10 fixture missions (including the Laravel monolith shape), each run *K* = 5 times per release. Track success rate, tokens, wall-clock and failure-code histogram. Gate releases on success rate, not on a single green live run.
- [ ] **Ablate one harness component at a time** (one-way-door gate, seam re-plan, literal check, spec-card size rules) against that eval. Delete what is not load-bearing; each of these has produced repeated false positives.
- [ ] **Feature freeze while Phases 0–2 land.** 73% of commits being fixes, and every live failure becoming a new special case, is the pattern to break.

**Success criteria for "handles a 100-ticket milestone":**
- ≥95% of tickets merged without human help.
- No milestone-level failure from a single task.
- A survives-`kill -9`-at-any-point test green.
- A usage-window pause/resume demonstrated.
- Planner failures < 2% per batch measured over ≥50 live batches.

---

## 7. Unconfirmed or open

- Whether the NDJSON pump's exception path has actually fired live (the lack of recovery is confirmed; a real trigger is not).
- Oscillation between the seam check and packing (#26): the mechanism is confirmed, a live occurrence is not.
- `node_modules` cache sharing as a flake source; SIGHUP delivery under `$.process.open`; the SDK output-size ceiling on `plan_waves` arguments.
- Runs 7, 11, 14 and 22 have no recorded cause in CHANGELOG.md.
- Error-code counts and function lengths come from approximate scans; commit categories were assigned from commit subjects.
- From the research side: Gas Town Refinery internals, Spec Kit `[P]` exact semantics and the Taskmaster complexity scale are from secondary sources. No published system reports success rates at exactly 100-ticket scale.

## 8. Research appendix: primary sources

- Anthropic: [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents), [Building a C compiler with parallel Claudes](https://www.anthropic.com/engineering/building-c-compiler), [Harness design for long-running apps](https://www.anthropic.com/engineering/harness-design-long-running-apps), [Scaling Managed Agents](https://www.anthropic.com/engineering/managed-agents), [Multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system), [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)
- Cursor: [Scaling long-running autonomous coding](https://cursor.com/blog/scaling-agents), [Towards self-driving codebases](https://cursor.com/blog/self-driving-codebases)
- Factory: [Missions architecture](https://factory.com/news/missions-architecture) · Cognition: [Devin can now manage Devins](https://cognition.com/blog/devin-can-now-manage-devins)
- [Beads](https://github.com/steveyegge/beads) · [Gas Town overview](https://maggieappleton.com/gastown) · [Danjou critique](https://julien.danjou.info/blog/steve-yegge-deleted-the-wrong-thing)
- [OpenHands SDK paper](https://arxiv.org/html/2511.03690v2) · [Magentic-One](https://arxiv.org/html/2411.04468v1) · [MAST: Why do multi-agent LLM systems fail?](https://arxiv.org/abs/2503.13657) · [ADaPT](https://arxiv.org/abs/2311.05772) · [SWE-EVO](https://arxiv.org/abs/2512.18470) · [METR Q4 2026 update](https://metr.org/blog/2026-11-20-q4-2026-capability-update/)
- [Temporal retry policies](https://docs.temporal.io/encyclopedia/retry-policies) · [Restate durable agents](https://docs.restate.dev/ai/patterns/durable-agents.md) · [Step Functions Distributed Map](https://docs.aws.amazon.com/step-functions/latest/dg/state-map-distributed.html) · [LangGraph durable execution](https://docs.langchain.com/oss/python/langgraph/durable-execution)
- [Uber SubmitQueue (summary)](https://blog.acolyer.org/2019/04/18/keeping-master-green-at-scale/) · [Zuul gating](https://zuul-ci.org/docs/zuul/latest/gating.html) · [Bors-ng](https://github.com/bors-ng/bors-ng) · [GitHub merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) · [Nx flaky tasks](https://nx.dev/docs/kb/flaky-tasks)
- [Kiro specs](https://kiro.dev/docs/specs/concepts) · [GitHub Spec Kit](https://github.com/github/spec-kit) · [BMAD](https://github.com/bmad-code-org/BMAD-METHOD) · [Amp handoff](https://ampcode.com/news/handoff)
