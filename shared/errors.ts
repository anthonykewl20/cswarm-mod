// Typed error classes (v0.2 design §3.3), pure and shared: the supervisor's runtime switches on the
// class of a failure, never on its reason text. `classifyCode` maps a failure code to its class
// through one table; `classify` classes any thrown value (a CswarmError, an SDK or API error, git
// stderr, a verify or network error) and reads a usage window's reset time when the text names one.
// No Node, no npm.
//
// Reason strings are never parsed here: a `CODE: message` string is classed by its text alone, so a
// reason prefix can never select a class (the table is reached only through a real code field).

import { thrownText } from './safe-json'

/** The six failure classes. INVARIANT is the only class that stops a milestone. */
export const ErrorClass = {
  /** 429 / 529 / overloaded, network, stream idle, git lock, a busy lock or slot: retry with backoff. */
  TRANSIENT: 'TRANSIENT',
  /** A subscription or usage limit: pause until its reset time (when one is known). */
  USAGE_WINDOW: 'USAGE_WINDOW',
  /** Verify red, a gate fail, a bad plan or tool call, a turn or token budget spent: the task's own retry ladder. */
  TASK_FAULT: 'TASK_FAULT',
  /** A missing env or credential, bad user input, a contradictory spec or leftover state only the user can clear. */
  PREREQUISITE: 'PREREQUISITE',
  /** The base is red, the toolchain or a shared store is broken: every task would fail the same way. */
  SYSTEMIC: 'SYSTEMIC',
  /** Tamper or receipt forgery. Never a default: only a code listed under it reaches this class. */
  INVARIANT: 'INVARIANT',
} as const
export type ErrorClass = (typeof ErrorClass)[keyof typeof ErrorClass]
export const ERROR_CLASSES: readonly ErrorClass[] = Object.values(ErrorClass)

/** The class of a code the table does not list, and of any error nothing recognises. Never INVARIANT. */
export const DEFAULT_ERROR_CLASS: ErrorClass = ErrorClass.TASK_FAULT

/**
 * Every failure code the supervisor emits, by class. A code is listed once (`CODE_CLASSES` refuses a
 * duplicate at load). Templated families are listed expanded: `WORKER_BLOCKER_<KIND>`,
 * `PLAN_BLOCKER_<CODE>`, `WORKER_REPORTED_<STATUS>`. The open families `LINT_RULE_<id>` (user rule
 * ids) and `GH_EXIT_<n>` are not listed and take the default class.
 *
 * Decision (#5 review): MISSION_HASH_MISMATCH is PREREQUISITE, a stale approval the user re-approves.
 * RECEIPT_*_TAMPERED and INVALID_ANCHOR_HASH stay INVARIANT: where they appear in plan-check issue
 * lists they are not thrown errors, and planner refusals are always retried by the planner whatever
 * their class (design §3.6); the class governs only a thrown stop at runtime.
 *
 * Note: the property checker's `INVARIANT_VIOLATED` is a model invariant the changed code breaks, a
 * TASK_FAULT; it is not the INVARIANT class.
 */
export const ERROR_CLASS_CODES: Readonly<Record<ErrorClass, readonly string[]>> = {
  TRANSIENT: [
    'ABORTED',
    // A runtime activity attempt aborted past its wall-clock deadline or its heartbeat idle window (§3.3).
    'ACTIVITY_IDLE',
    // #12: start-up recovery found that a journaled activity's effect never happened; the key may run again.
    'ACTIVITY_NOT_APPLIED',
    // #54: a merge queue activity (build, branch removal) an earlier run left open; it is safe to run again, and is.
    'MERGEQ_ACTIVITY_INTERRUPTED',
    'ACTIVITY_TIMEOUT',
    'ALREADY_RUNNING',
    'BOARD_LOCK_TIMEOUT',
    'EXACT_COUNT_FAILED',
    'GH_TIMEOUT',
    // #73: gh answered a JSON query with text that does not parse (a glitch: the milestone import re-runs it).
    'GH_ANSWER_INVALID',
    'MAX_CONCURRENCY_EXCEEDED',
    'SCOUT_ABORTED',
    'SUPERVISOR_FINISHING',
    'SWARM_ALREADY_RUNNING',
    'TELEMETRY_LOCK_TIMEOUT',
    // measure-task in exact mode: count_tokens still failed after its retries; measure again (#36).
    'UNKNOWN_RETRY',
    'VERIFY_LOCKED',
    // #27: a proof gate's unmutated control run timed out in its throwaway checkout (load, not the task).
    'PROOF_CONTROL_TIMEOUT',
  ],
  USAGE_WINDOW: [
    'RATE_LIMITED',
  ],
  TASK_FAULT: [
    // #54: a queued task branch does not merge onto the integration stack below it, or is gone.
    'MERGEQ_BUILD_CONFLICT',
    'MERGEQ_ENTRY_MISSING',
    // Agent runs, budgets and worker reports.
    'BLOCKED',
    'ERROR',
    'MODEL_FAILED',
    // Every attempt of a model run failed TRANSIENT (429, 529, overloaded, network): the task's fault, never a mission stop (#19).
    'MODEL_RETRIES_EXHAUSTED',
    // A worker's agent activity stopped it at its token budget (policy maxTokens): re-running spends it again (#34).
    'ACTIVITY_TOKEN_BUDGET',
    'TOOL_ERROR',
    'EXTRA_READ_BUDGET_EXCEEDED',
    'HARD_CAP_BREACH',
    'INVALID_BLOCKER',
    'INVALID_FIX_DISPOSITIONS',
    'INVALID_REPO_LESSONS',
    'INVALID_RESULT_PACKET',
    'NEED_CONTEXT',
    'NEED_CONTEXT_FAST_FAIL',
    'NON_JSON_OUTPUT',
    'OVERSIZED_NEED_CONTEXT',
    'REPEATED_NEED_CONTEXT',
    'SCOUT_FAILED',
    'SCOUT_HARD_CAPPED',
    'SCOUT_INVALID_REPORT',
    'SOFT_CAP_LOCKOUT',
    // measure-task in exact mode: count_tokens rejected the request or answered malformed; never retried (#36).
    'EXACT_COUNT_REJECTED',
    'WORKER_BLOCKER_MISSING_SLICE',
    'WORKER_BLOCKER_OUT_OF_SCOPE',
    'WORKER_DOWNSTREAM_TESTS',
    'WORKER_ERROR',
    'WORKER_FAILED',
    'WORKER_OUTSIDE_SLICES',
    'WORKER_REPORTED_FAILED',
    'WORKER_REPORTED_HARD_CAPPED',
    'WORKER_REPORTED_NEED_CONTEXT',
    'WORKER_REPORTED_SOFT_CAPPED',
    'WORKER_TURN_LIMIT',
    'CONTINUATION_PROGRESS',
    'CONTINUATION_TOO_LARGE',
    'ORCHESTRATOR_ROLLOVER_LIMIT',
    // Tool calls an agent made.
    'BINARY_FILE_UNSUPPORTED',
    'EDIT_NOT_FOUND',
    'EDIT_NOT_UNIQUE',
    'EMPTY_FILE_LINE_SLICE',
    'FILE_NOT_FOUND',
    'GIT_SUBMODULE_UNSUPPORTED',
    'GIT_SYMLINK_UNSUPPORTED',
    'INVALID_ACTION',
    'INVALID_EDIT',
    'INVALID_PATTERN',
    'INVALID_RANGE',
    'IS_DIRECTORY',
    'LINE_RANGE_PAST_EOF',
    'MISSING_READ_ONLY_REF',
    'MONOLITH_SLICE_GUARD',
    'MONOLITH_WRITE_FORBIDDEN',
    'NOT_REGULAR_FILE',
    'PARENT_NOT_DIRECTORY',
    'PATH_ESCAPE',
    'PATH_REFUSED',
    'RESERVED_PATH',
    'UNAUTHORIZED_EDIT',
    // Plans, packets and receipts the planner wrote.
    'BOARD_NOT_PLANNABLE',
    'DEPENDENCY_CYCLE',
    'DUPLICATE_ACTIVE_TASK',
    'DUPLICATE_TASK_ID',
    'DUPLICATE_WORKER_ID',
    'EFFORT_OVERRIDE_FORBIDDEN',
    'EMPTY_COMMAND',
    'EMPTY_TASKS',
    'HAIKU_EDIT_FORBIDDEN',
    'INVALID_ANCHOR',
    'INVALID_MANIFEST',
    'INVALID_PRIORITY_INPUT',
    // The milestone batcher got a ticket twice or a malformed predicted-files/size hint (#74).
    'INVALID_BATCH_INPUT',
    // #52: the reconciler refused an activity's result: a batch plan (ids, paths, a cyclic graph) or a
    // run/merge result whose task outcomes the task table refuses or that leave the task where it was.
    'INVALID_BATCH_PLAN',
    // #66: a batch plan left a ticket with no task, or an acceptance item with no check (planner/coverage.ts).
    'UNCOVERED_TICKET',
    'UNCOVERED_ACCEPTANCE',
    'INVALID_ACTIVITY_RESULT',
    'INVALID_RECEIPT',
    'INVALID_RUN_ID',
    'INVALID_TASK',
    'INVALID_TASK_ID',
    'INVALID_TASK_PACKET',
    'INVALID_TASKS',
    'INVALID_WAVE_PROOF_GATES',
    'INVALID_WORKER_ID',
    'MISSING_RECEIPT',
    'MODEL_OVERRIDE_FORBIDDEN',
    'MUST_SPLIT',
    'NO_VERIFY_CMD',
    'PLAN_BUGFIX_WITHOUT_TEST',
    'PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR',
    'PLAN_CHECK_DROPPED_HEURISTIC_LITERAL',
    'PLAN_CHECK_DROPPED_LITERAL',
    'PLAN_CHECK_FAILED',
    'PLAN_CHECK_INCOMPLETE_ERROR_PARTITION',
    'PLAN_CHECK_MISSING_BOUNDARIES',
    'PLAN_CHECK_MISSING_SEAM',
    'PLAN_CHECK_ONE_WAY_NEEDS_CHECK',
    'PLAN_CHECK_REFUSED',
    'PLAN_CHECK_SPRAYED_LITERALS',
    // #242: a plan warning, never a refusal: the draft board had fields this version does not know.
    'PLAN_DRAFT_FIELDS_DROPPED',
    'PLAN_NOT_WRITTEN',
    'PLAN_TEST_ONLY_FEATURE_AFTER_FIX',
    'RECEIPT_NOT_ADMITTED',
    'RECEIPT_OVER_BUDGET',
    // E7.8 (#68): a task's line ranges could not be carried to the plan's head: it is measured again there.
    'REANCHOR_FAILED',
    // E7.3 (#63): submit_plan references ADMIT receipts; a reference it cannot resolve as measured is refused.
    'PLAN_REFS_REFUSED',
    'PLAN_REF_NOT_MEASURED',
    'PLAN_REF_STALE_RECEIPT',
    'PLAN_REF_UNMEASURED_FIELD',
    'SLICE_WINDOW_TOO_WIDE',
    'STALE_GIT_HEAD',
    'STALE_POLICY_HASH',
    'STALE_RECEIPT_COMMIT',
    'TASK_ALREADY_ACTIVE',
    'TASK_ALREADY_COMPLETED',
    'TASK_TOO_CROWDED',
    'TASK_TOO_MANY_BEHAVIOURS',
    'TASK_TOO_MUCH_WORK',
    'TOOL_OVERRIDE_FORBIDDEN',
    'UNCOVERED_OUTCOMES',
    'UNCOVERED_PROOFS',
    'UNKNOWN_DEPENDENCY_ID',
    'UNKNOWN_OUTCOME_OR_PROOF_ID',
    'UNKNOWN_TASK',
    'UNMET_DEPENDENCY',
    'UNPRODUCED_UPSTREAM_CREATION',
    'WRONG_WAVE',
    'BOARD_NOT_RUNNING',
    // Verify, gates, proofs and lints.
    'BASE_REGRESSION_BROKEN',
    'BOUNDED_CANNOT_DECIDE_LIVENESS',
    'BUGFIX_MISSING_REGRESSION_TEST',
    'BUGFIX_RED_CHECK_INCONCLUSIVE',
    'BUGFIX_TEST_PASSED_ON_BASE',
    'INVARIANT_VIOLATED',
    'LINT_CONFIG_INVALID',
    'LINT_EDIT_OUTSIDE_SLICE',
    'LINT_GOD_FILE_GROWTH',
    'LINT_MISSING_SPEC_LITERAL',
    'LINT_TAUTOLOGICAL_TEST',
    'LINT_TSC',
    'LIVENESS_DEAD_END_OR_TRAP_SCC',
    'MODEL_INVALID',
    'MODEL_SIX_QUESTIONS_INCOMPLETE',
    'ONE_WAY_DOOR_UNPROVEN',
    'ONE_WAY_DOOR_WAIVER_REFUSED',
    'POSTCONDITION_FAILED',
    'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS',
    'PROPERTY_VIOLATED',
    'SEAM_HANDOFF_VIOLATED',
    'SHADOW_MODEL_NO_TARGET_CALL',
    'SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION',
    'STEP_REFUSED_ON_VALID_PRECONDITION',
    'STEP_THREW_ON_VALID_PRECONDITION',
    'SURVIVING_MODEL_MUTANT',
    'SURVIVING_MUTANT',
    'TARGET_EXPORT_INVALID_PATH',
    'TEST_TAMPER_FOCUS_OR_SKIP',
    'UNCOVERED_CODE_NO_RULE',
    'UNFINISHED_STUB_MARKER',
    'UNVERIFIED_FINAL_EDIT',
    'VACUOUS_CONSTANT_CHECK',
    'VACUOUS_DEAD_TRANSITION',
    'VACUOUS_STATE_SPACE',
    'VACUOUS_UNEXERCISED_GUARD',
    'VACUOUS_VERIFY_NO_TESTS',
    'VERIFY_FAILED',
    'VERIFY_LEDGER_BROKEN',
    'VERIFY_LEDGER_INVALID',
    'VERIFY_LEDGER_RED_UNPROVEN',
    'VERIFY_LEDGER_STALE',
    'VERIFY_MODEL_MISSING',
    'VERIFY_MODEL_TIMEOUT',
    'WEAK_TESTS_SURVIVED_ALL_MUTANTS',
    'WORKFLOW_AUDIT_FAILED',
    // Merges and reviews.
    'DIRTY_WORKER_WORKTREE',
    'FIX_OUT_OF_SCOPE',
    'FIX_OVERSIZED',
    'INTEGRATION_MERGE_VERIFY_FAILED',
    'MERGE_CMD_FAILED',
    'MERGE_CONFLICT',
    'MERGE_FAILED',
    'PROOF_LEDGER_UNVERIFIED',
    'REVIEW_DIFF_TOO_LARGE',
    'REVIEW_FAILED',
    'REVIEW_INVALID',
    'REVIEW_STALLED_IDENTICAL_PROOF_FAILURE',
    'REVIEW_STALLED_NO_DIFF',
    'SEAM_DEFERRED_UNVERIFIED',
    'SPAWN_REFUSED',
    'UNAUTHORIZED_FILE_MODIFICATION',
    'DEPENDENCY_DIR_WRITE',
    'WORKER_BRANCH_MISMATCH',
    'WORKER_WORKTREE_MISSING',
    // Verify-ledger and model-check rows used as codes (verify-ledger.ts, swarm-engine.ts).
    'BROKEN',
    'FAIL',
    'STALE',
    // Task packet audit (shared/task-audit.ts): the planner fixes these.
    'TASK_PACKET_UNEXPANDED_TICKET_REF',
    'TASK_VERIFY_NPX_NETWORK_INSTALL',
    'TASK_VERIFY_TSC_FILE_WITH_TSCONFIG',
    // E7.7 (#67): a refused re-decomposition of one task (supervisor/planner/redecompose.ts); the planner retries with them.
    'SPLIT_CHILD_MUST_SPLIT',
    'SPLIT_DEPENDENCY_CYCLE',
    'SPLIT_DROPS_COVERAGE',
    'SPLIT_FOREIGN_DEPENDENCY',
    'SPLIT_INVALID_CHILD_ID',
    'SPLIT_MALFORMED_CHILD',
    'SPLIT_OUTSIDE_FOOTPRINT',
    'SPLIT_TOO_FEW_CHILDREN',
  ],
  PREREQUISITE: [
    // A stale approval: the plan changed after the user approved it, so the user re-approves.
    'MISSION_HASH_MISMATCH',
    // /swarm-abort on a held (BLOCKED/NEEDS_USER) board: the user answers or resets instead (#4).
    'ABORT_REFUSED',
    // Plan blockers as report_plan_blocker records them (bare) and the task audit's sandbox refusal.
    'AMBIGUOUS_REQUIREMENT',
    'MISSING_TICKET_SPEC',
    'NEEDS_HOST_OR_LIVE_ENV',
    'SCOPE_TOO_BROAD',
    'TASK_PACKET_OUT_OF_SANDBOX',
    // gh_read refusals (shared/gh-policy.ts): the request must change, a retry is refused again.
    'GH_API_ARGS',
    'GH_API_BODY',
    'GH_API_FLAG',
    'GH_API_METHOD',
    'GH_BLOCKED_COMMAND',
    'GH_EMPTY_ARGS',
    'GH_GRAPHQL_AMBIGUOUS',
    'GH_GRAPHQL_INVALID',
    'GH_GRAPHQL_MUTATION',
    'GH_GRAPHQL_NO_QUERY',
    'GH_INTERACTIVE_FLAG',
    'GH_INVALID_ARGS',
    'GH_INVALID_REPO',
    'GH_INVALID_USER',
    'GH_RUN_LOG_ARCHIVE',
    'GH_UNSUPPORTED_COMMAND',
    'GH_WRITE_VERB',
    // Preflight refusals (shared/preflight.ts), like PREFLIGHT_SCOPE_INVALID below.
    'PREFLIGHT_BATCH_TOO_LARGE',
    'PREFLIGHT_HEDGED_PLAN',
    'PREFLIGHT_OUT_OF_SANDBOX',
    'PREFLIGHT_UNRESOLVED_REQUIREMENTS',
    // #191: the mission id is an imported milestone's; the user picks another id.
    'PREFLIGHT_MILESTONE_ID_TAKEN',
    // #198, the reverse: `milestone import` into an id holding a mission's ticket store; the user picks another milestone id.
    'MILESTONE_IMPORT_ID_TAKEN',
    // #52: `milestone tick` named a milestone with no imported log (run `milestone import` first).
    'MILESTONE_NOT_IMPORTED',
    // #84: `run --approved-hash` refuses a proposal swapped after check-approval, or one never snapshotted.
    'APPROVAL_SNAPSHOT_MISSING',
    'APPROVED_PLAN_CHANGED',
    'BASE_COMMIT_DRIFT',
    'BOARD_EXISTS',
    'BOARD_MISSING',
    'BOARD_NOT_PLANNED',
    'BOARD_NOT_RESUMABLE',
    'EXACT_COUNT_UNAVAILABLE',
    // #73: a gh answer over the import's cap, or JSON without the fields an issue needs: re-running gets the same.
    'GH_ANSWER_SHAPE',
    'GH_ANSWER_TOO_LARGE',
    'GH_NOT_FOUND',
    'GH_USER_UNKNOWN',
    'INVALID_GIT_COMMIT',
    'INVALID_GIT_REPO',
    'INVALID_MISSION',
    'INVALID_MISSION_ID',
    'INVALID_POLICY',
    'INVALID_PROPOSAL',
    'INVALID_QUESTION',
    'INVALID_RECEIPT_KEY',
    'INVALID_STAGING',
    'INVALID_VERIFICATION_OPTOUT',
    'MISSING_RECEIPT_KEY',
    'MISSION_PROOF_PREEXISTING_RED',
    'NO_PROPOSAL',
    'ORPHANED_RUN',
    'PLAN_BLOCKER_AMBIGUOUS_REQUIREMENT',
    'PLAN_BLOCKER_MISSING_TICKET_SPEC',
    'PLAN_BLOCKER_NEEDS_HOST_OR_LIVE_ENV',
    'PLAN_BLOCKER_SCOPE_TOO_BROAD',
    // E7.4 (#64): a batch whose planning did not plan in K attempts waits on the user, with the reasons.
    'PLAN_NEEDS_USER',
    // E7.7 (#67): the same split result came back twice; re-asking would only repeat it, so the task waits on the user.
    'MUST_SPLIT_LOOP',
    'POLICY_PIN_VIOLATION',
    'PREFLIGHT_SCOPE_INVALID',
    'PREFLIGHT_UNRESOLVED_TICKETS',
    'PREFLIGHT_UNSLICEABLE_MONOLITH',
    'PREFLIGHT_VERIFY_INVALID',
    'RERUN_NOT_ALLOWED',
    'STAGING_BRANCH_EXISTS',
    'STAGING_WORKTREE_EXISTS',
    'USAGE',
    'WORKER_BLOCKER_CONTRADICTORY_SPEC',
    'WORKER_BLOCKER_MISSING_ENV_OR_CRED',
    'WORKER_BRANCH_EXISTS',
    'WORKER_WORKTREE_EXISTS',
    // #51: quarantines rose above the milestone's tolerated_failure_pct; it ended with a report, and
    // only the user's redrive or a new approval moves it on.
    'TOLERATED_FAILURES_EXCEEDED',
    // #76: the milestone policy holds work for the person: a planned batch (per-batch / per-epic
    // approval) waits for its approval; a spent token budget or a passed deadline holds the milestone
    // until the policy is changed.
    'BATCH_AWAITING_APPROVAL',
    'MILESTONE_DEADLINE_PASSED',
    'MILESTONE_TOKEN_BUDGET_SPENT',
  ],
  SYSTEMIC: [
    'BUILD_MISSING',
    // #82: `run --detach` could not start the detached supervisor (node or the host refused the spawn).
    'SUPERVISOR_START_FAILED',
    // Event log (supervisor/kernel/log.ts): an append after close or a failed write, bad writer
    // options, an event the supervisor built that fails its v2 schema or size cap (no task's fault).
    'EVENT_LOG_CLOSED',
    'INVALID_EVENT',
    'INVALID_EVENT_LOG_OPTIONS',
    // E7.3 (#63): an ADMITted task whose PLAN_RECEIPT event could not be written (io, lock, size cap).
    'PLAN_RECEIPT_WRITE_FAILED',
    // Journal (supervisor/kernel/journal.ts): an intent with no done record (whether its effect ran is
    // unknown; only the reconciler may settle it, a retry must not re-run it), a malformed journal key.
    'ACTIVITY_INTENT_UNRESOLVED',
    'INVALID_JOURNAL_KEY',
    // E4.2 (#40): a worker attempt whose worktree the journal already records as made: attempts are
    // never reused, so a caller asking for one again is a supervisor bug, not the task's fault.
    'WORKER_ATTEMPT_REUSED',
    // #52: a reconciler tick that keeps writing or starting past its round guard (a reconciler bug).
    'RECONCILE_NO_FIXPOINT',
    // #54: an integration branch asked for with no active merge queue group (a caller bug), or one
    // whose branch already names another commit (something else wrote the queue's ref; it is left alone).
    'MERGEQ_BRANCH_DIVERGED',
    'MERGEQ_NO_GROUP',
    'SUPERVISOR_UNEXPECTED_EXIT',
    // Gate pipeline (supervisor/gates/pipeline.ts): a gate that threw an error whose code this table
    // does not list, or returned a malformed result, is broken for every task; a bad or repeated gate id.
    'GATE_INVALID_RESULT',
    'GATE_THREW',
    'INVALID_GATE_PIPELINE',
    // #27: a proof gate's verify is red unmutated in its throwaway checkout (an ignored file, git
    // state): no mutant there proves anything, and every task of the repo would stop the same way.
    'PROOF_CHECKOUT_DIVERGED',
    'E2E_MUST_SPLIT',
    'E2E_NO_TOOLS',
    'E2E_UNEXPECTED_AGENT',
    'GIT_FAILED',
    'INTERNAL_ERROR',
    'INVALID_BOARD',
    'INVALID_BOARD_STATE',
    'INVALID_EVAL_SUITE',
    'INVALID_LEDGER_ENTRY',
    'INVALID_TASK_PACKETS',
    'INVALID_TELEMETRY',
    'INVALID_TEMPLATE',
    'IO_ERROR',
    'MALFORMED_TELEMETRY',
    'MISSING_CWD',
    'MODEL_ERROR',
    'MUTATION_RESTORE_FAILED',
    'NO_PLANNER',
    'PLAN_VERIFY_CMD_BROKEN_ON_BASE',
    'PLAN_VERIFY_CMD_PREEXISTING_RED',
    'REDCHECK_WORKTREE_FAILED',
    'STAGING_BASE_NOT_ANCESTOR',
    'STAGING_BRANCH_MISMATCH',
    'STAGING_BRANCH_MISSING',
    'STAGING_UNRECORDED_MERGE',
    'STAGING_WORKTREE_DIRTY',
    'STAGING_WORKTREE_FAILED',
    'STAGING_WORKTREE_MISSING',
    'TASK_PACKETS_MISSING',
    'UNEXPECTED_NETWORK_IN_DRY_RUN',
    // E10.9 (#32): verify-probe advisories (never thrown): a flaky base test, a dry run that proved nothing.
    'VERIFY_PROBE_FLAKY',
    'VERIFY_PROBE_INCONCLUSIVE',
    'VERIFY_RUNNER_MISSING',
    'WORKER_BLOCKER_BROKEN_TOOLCHAIN',
    'WORKER_WORKTREE_FAILED',
    // #51 (supervisor/schedule/breaker.ts): the base went red, or N tasks failed with one signature in
    // the window. Admission pauses and one question is raised.
    'BASE_RED',
    'CORRELATED_FAILURES',
  ],
  INVARIANT: [
    'ANCHOR_HASH_TAMPERED',
    'IMMUTABLE_BOARD_FIELD_MUTATION',
    'INVALID_ANCHOR_HASH',
    'INVALID_RECEIPT_SIGNATURE',
    'LEDGER_ENTRY_DELETED',
    'MANIFEST_RECEIPT_MISMATCH',
    'PLAN_GENERATION_ROLLBACK',
    'RECEIPT_EDIT_SLICES_TAMPERED',
    'RECEIPT_SPEC_CARD_TAMPERED',
    // An illegal status transition refused by shared/status.ts (#4).
    'INVARIANT',
    // E7.7 (#67): re-decomposing a task the plan does not hold, or recording a child id the task machine already held (supervisor/planner/redecompose.ts).
    'REDECOMPOSE_CHILD_ID_TAKEN',
    'REDECOMPOSE_UNKNOWN_TASK',
  ],
}

/** One code → one class, built from ERROR_CLASS_CODES. A code listed under two classes throws at load. */
export const CODE_CLASSES: ReadonlyMap<string, ErrorClass> = buildCodeClasses(ERROR_CLASS_CODES)

export function buildCodeClasses(groups: Readonly<Record<ErrorClass, readonly string[]>>): ReadonlyMap<string, ErrorClass> {
  const map = new Map<string, ErrorClass>()
  for (const errorClass of ERROR_CLASSES) {
    for (const code of groups[errorClass]) {
      const seen = map.get(code)
      if (seen !== undefined) throw new Error(`error code ${code} is listed as both ${seen} and ${errorClass}`)
      map.set(code, errorClass)
    }
  }
  return map
}

/**
 * #14 / #207: the codes a read of a store nobody can use fails with. Only these let `reset --force`
 * move the store to `.swarm/quarantine/<ts>/`; the Mod names `/swarm-reset --force` for them alone.
 * A torn board.json whose board log replays never fails with them: reads rebuild it (#208).
 */
export const UNREADABLE_STORE_CODES: ReadonlySet<string> = new Set(['INVALID_BOARD', 'ANCHOR_HASH_TAMPERED'])
/** #207: the CLI's own way out, appended (`<headline>. <hint>`) to a plain `reset`'s refusal of an unreadable store; the Mod swaps it for `/swarm-reset --force`. */
export const FORCE_RESET_HINT = 'reset --force moves the unreadable store to .swarm/quarantine/'

/**
 * Generic wrapper codes whose message carries the underlying failure (git stderr, an fs or child
 * error). For these, a TRANSIENT or USAGE_WINDOW signal in the message outranks the table: a
 * `GIT_FAILED` on a held index.lock is a lock to retry, not a broken toolchain.
 */
export const TEXT_REFINED_CODES: ReadonlySet<string> = new Set(['GIT_FAILED', 'IO_ERROR', 'MODEL_ERROR', 'REDCHECK_WORKTREE_FAILED', 'STAGING_WORKTREE_FAILED', 'WORKER_WORKTREE_FAILED'])

export type ErrorClassification = {
  class: ErrorClass
  /** Which rule decided: `code`, a text rule id (`usage_limit`, `overloaded`, `git_lock`, ...) or `default`. */
  rule: string
  /** The failure code, when the error carried one. */
  code?: string
  /** USAGE_WINDOW only: when the window resets (ISO-8601 UTC), when the text names it. */
  resetAt?: string
}

export type ClassifyOptions = {
  /** The clock a wall-clock reset ("resets 3pm") is read against. Default: now. */
  now?: Date
  /** The zone a reset time without one is read in. Default: this process's local zone. */
  timeZone?: string
}

/** The class of a failure code: the table's, else the default (TASK_FAULT). */
export function classOfCode(code: string): ErrorClass {
  return CODE_CLASSES.get(code) ?? DEFAULT_ERROR_CLASS
}

/** The class of a code and its message (what CswarmError carries): the table, refined by text for wrapper codes. */
export function classifyCode(code: string, message = '', options: ClassifyOptions = {}): ErrorClassification {
  if (TEXT_REFINED_CODES.has(code)) {
    const byText = classifyText(message, options)
    if (byText !== undefined && (byText.class === ErrorClass.TRANSIENT || byText.class === ErrorClass.USAGE_WINDOW)) return { ...byText, code }
  }
  const listed = CODE_CLASSES.get(code)
  return listed === undefined ? { class: DEFAULT_ERROR_CLASS, rule: 'default', code } : { class: listed, rule: 'code', code }
}

/**
 * The class of any thrown value or error text. An object that already carries a valid `class` (a
 * CswarmError) keeps it; an object whose `code` the table lists is classed by it; an errno code
 * (ECONNRESET, ENOSPC, ...) and then the message text are read next. Anything unrecognised is
 * TASK_FAULT. A plain string is classed by its text only: a `CODE: message` prefix is never read.
 */
export function classify(error: unknown, options: ClassifyOptions = {}): ErrorClassification {
  const text = textOf(error)
  if (typeof error === 'object' && error !== null) {
    const carried = (error as { class?: unknown }).class
    const code = (error as { code?: unknown }).code
    const codeField = typeof code === 'string' ? { code } : {}
    if (typeof carried === 'string' && (ERROR_CLASSES as readonly string[]).includes(carried)) {
      const usage = carried === ErrorClass.USAGE_WINDOW ? usageResetOf(text, options) : undefined
      return { class: carried as ErrorClass, rule: 'carried', ...codeField, ...(usage === undefined ? {} : { resetAt: usage }) }
    }
    if (typeof code === 'string' && CODE_CLASSES.has(code)) return classifyCode(code, text, options)
    if (typeof code === 'string') {
      const errno = ERRNO_CLASSES.get(code)
      if (errno !== undefined) return { class: errno, rule: 'errno', code }
    }
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number' && TRANSIENT_HTTP_STATUSES.has(status)) {
      const byText = classifyText(text, options)
      if (byText?.class === ErrorClass.USAGE_WINDOW) return { ...byText, ...codeField }
      return { class: ErrorClass.TRANSIENT, rule: `http_${status}`, ...codeField }
    }
    const byText = classifyText(text, options)
    return byText === undefined ? { class: DEFAULT_ERROR_CLASS, rule: 'default', ...codeField } : { ...byText, ...codeField }
  }
  return classifyText(text, options) ?? { class: DEFAULT_ERROR_CLASS, rule: 'default' }
}

const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 425, 429, 500, 502, 503, 504, 529])

/** Node errno codes on an error object (`error.code`). */
const ERRNO_CLASSES: ReadonlyMap<string, ErrorClass> = new Map<string, ErrorClass>([
  ...['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'ESOCKETTIMEDOUT', 'EBUSY', 'EAGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].map(code => [code, ErrorClass.TRANSIENT] as const),
  ...['ENOSPC', 'EMFILE', 'ENFILE', 'ENOMEM', 'EDQUOT', 'EROFS'].map(code => [code, ErrorClass.SYSTEMIC] as const),
])

type TextRule = { id: string; class: ErrorClass; pattern: RegExp }

/** An HTTP status as error text states it ("API Error: 529", "status 429", "429 Too Many Requests"), not any number. */
const HTTP = (codes: string): string => `(?:\\b(?:api error|status(?: code)?|http(?:/[\\d.]+)?|error|code)[:\\s]+(?:${codes})\\b|\\b(?:${codes}) (?:too many|overloaded|unauthorized|internal|bad gateway|service unavailable|gateway timeout))`

/**
 * Text rules, first match wins. Usage windows come before throttling: a subscription limit names a
 * reset and is waited out, a 429 / 529 is retried. Nothing here yields INVARIANT.
 */
const TEXT_RULES: readonly TextRule[] = [
  { id: 'usage_limit', class: ErrorClass.USAGE_WINDOW, pattern: /usage limit|\b\d+-hour limit\b|\b(?:session|weekly|daily|opus|sonnet|monthly) limit reached|you(?:'|’)ve hit your (?:usage )?limit|out of extra usage|spending (?:cap|limit) reached/i },
  { id: 'overloaded', class: ErrorClass.TRANSIENT, pattern: new RegExp(`overloaded_error|(?<![\\w./-])overloaded(?!\\.?[\\w/-])|${HTTP('529')}`, 'i') },
  { id: 'rate_limit', class: ErrorClass.TRANSIENT, pattern: new RegExp(`rate[ _-]?limit|too many requests|${HTTP('429')}`, 'i') },
  { id: 'stream_idle', class: ErrorClass.TRANSIENT, pattern: /stream idle|idle timeout|stream (?:closed|ended) (?:unexpectedly|prematurely)|premature close/i },
  { id: 'git_lock', class: ErrorClass.TRANSIENT, pattern: /index\.lock|cannot lock ref|unable to create '[^']*\.lock'|another git process seems to be running|shallow file has changed/i },
  { id: 'network', class: ErrorClass.TRANSIENT, pattern: /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH)\b|socket hang up|fetch failed|network error|connection error|connection (?:reset|refused|timed out)|request timed out|could not resolve host|temporary failure in name resolution|the remote end hung up unexpectedly|TLS handshake timeout|\bapi_error\b|internal server error|bad gateway|service unavailable|gateway timeout/i },
  { id: 'server_error', class: ErrorClass.TRANSIENT, pattern: new RegExp(HTTP('500|502|503|504|408'), 'i') },
  { id: 'credential', class: ErrorClass.PREREQUISITE, pattern: /invalid api key|authentication_error|\b(?:api error|status(?: code)?|error)[:\s]+401\b|\b401 unauthorized\b|please run \/login|not logged in|oauth token (?:has )?expired|credit balance is too low|permission denied \(publickey\)|could not read username|authentication failed|ANTHROPIC_API_KEY\b[^\n]{0,24}?\b(?:is )?(?:missing|not set|not found|invalid|unset|empty|required)\b|\b(?:missing|invalid|no|unset) ANTHROPIC_API_KEY\b/i },
  { id: 'toolchain', class: ErrorClass.SYSTEMIC, pattern: /\b(?:ENOSPC|EMFILE|ENFILE|ENOMEM)\b|no space left on device|too many open files|out of memory|heap out of memory|command not found|(?:^|[\s/])(?:ba|z|da|k)?sh: (?:line )?(?:\d+: )?[^\s:]+: not found\b|spawn \S+ ENOENT|not a git repository|is not recognized as an internal or external command/i },
  { id: 'turn_limit', class: ErrorClass.TASK_FAULT, pattern: /reached maximum number of turns/i },
  { id: 'context_budget', class: ErrorClass.TASK_FAULT, pattern: /prompt is too long|context (?:length|window) exceeded|maximum context length/i },
]

function classifyText(text: string, options: ClassifyOptions): ErrorClassification | undefined {
  for (const rule of TEXT_RULES) {
    if (!rule.pattern.test(text)) continue
    if (rule.class !== ErrorClass.USAGE_WINDOW) return { class: rule.class, rule: rule.id }
    const resetAt = usageResetOf(text, options)
    return { class: rule.class, rule: rule.id, ...(resetAt === undefined ? {} : { resetAt }) }
  }
  return undefined
}

function textOf(error: unknown): string {
  try {
    if (typeof error === 'string') return error
    if (error instanceof Error) {
      const extra = (error as { stderr?: unknown }).stderr
      return typeof extra === 'string' && extra !== '' ? `${error.message}\n${extra}` : error.message
    }
    if (typeof error === 'object' && error !== null) {
      const parts = ['message', 'error', 'stderr', 'reason'].map(key => (error as Record<string, unknown>)[key]).filter((part): part is string => typeof part === 'string')
      const nested = (error as { error?: unknown }).error
      if (typeof nested === 'object' && nested !== null) {
        const inner = (nested as { type?: unknown; message?: unknown })
        for (const value of [inner.type, inner.message]) if (typeof value === 'string') parts.push(value)
      }
      return parts.join('\n')
    }
    return thrownText(error)
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------------------------
// Usage-window reset times

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const EPOCH_RESET = /\|\s*(\d{10}|\d{13})\b/
const ISO_TIME = '(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2}))'
/** An ISO time the reset wording names ("resets at 2026-03-04T05:06:07Z"): preferred over a stray timestamp. */
const ISO_AFTER_RESET = new RegExp(`\\breset(?:s|ting)?(?:\\s+(?:at|on))?:?\\s+${ISO_TIME}`, 'i')
const ISO_RESET = new RegExp(`\\b${ISO_TIME}`)
const CLOCK_RESET = /\breset(?:s|ting)?(?:\s+at|\s+on)?\s+(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\))?/i

/**
 * When a usage window resets, as ISO-8601 UTC, or undefined when the text names no reset time (or
 * names a zone this runtime does not know). Reads `limit reached|<epoch>`, an ISO timestamp, or a
 * wall clock ("resets 3pm", "resets Oct 9, 10am (Europe/Berlin)") taken as its next occurrence.
 * Precedence: `|<epoch>`, an ISO time after "resets", the "resets <clock>" phrase, then any ISO
 * time. An impossible date (Feb 31) gives undefined.
 *
 * Known limitation: a wall clock that falls in a DST gap or overlap (e.g. 2:30am on a spring-forward
 * night) resolves to one of the candidate instants, not a defined one; reset times are on the hour
 * in practice, so this is left as is.
 */
export function usageResetOf(text: string, options: ClassifyOptions = {}): string | undefined {
  const epoch = EPOCH_RESET.exec(text)
  if (epoch?.[1] !== undefined) {
    const n = Number(epoch[1])
    return new Date(epoch[1].length === 13 ? n : n * 1000).toISOString()
  }
  const named = isoInstant(ISO_AFTER_RESET.exec(text)?.[1])
  if (named !== undefined) return named
  const clock = CLOCK_RESET.exec(text)
  if (clock === null) return isoInstant(ISO_RESET.exec(text)?.[1])
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = clock
  const hour12 = Number(hourText)
  const minute = minuteText === undefined ? 0 : Number(minuteText)
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined
  const hour = (hour12 % 12) + ((meridiem ?? '').toLowerCase() === 'pm' ? 12 : 0)
  const now = options.now ?? new Date()
  const zone = zoneText ?? options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  try {
    const today = wallClockIn(now.getTime(), zone)
    if (monthName !== undefined && dayText !== undefined) {
      const month = MONTHS.indexOf(monthName.toLowerCase().slice(0, 3))
      const day = Number(dayText)
      let year = today.year
      if (instantOf(year, month, day, hour, minute, zone) < now.getTime() - 24 * 3600_000) year += 1
      if (day < 1 || day > daysIn(year, month)) return undefined
      return new Date(instantOf(year, month, day, hour, minute, zone)).toISOString()
    }
    let at = instantOf(today.year, today.month, today.day, hour, minute, zone)
    if (at <= now.getTime()) at = instantOf(today.year, today.month, today.day + 1, hour, minute, zone)
    return new Date(at).toISOString()
  } catch {
    return undefined
  }
}

function isoInstant(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const at = Date.parse(text)
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined
}

function daysIn(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
}

type WallClock = { year: number; month: number; day: number; hour: number; minute: number; second: number }

function wallClockIn(at: number, zone: string): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(at))
  const part = (type: string): number => Number(parts.find(item => item.type === type)?.value ?? NaN)
  return { year: part('year'), month: part('month') - 1, day: part('day'), hour: part('hour'), minute: part('minute'), second: part('second') }
}

/** The UTC offset (ms) of a zone at an instant. */
function offsetAt(at: number, zone: string): number {
  const w = wallClockIn(at, zone)
  return Date.UTC(w.year, w.month, w.day, w.hour, w.minute, w.second) - Math.floor(at / 1000) * 1000
}

/** The instant a wall-clock time in a zone names (month 0-based; day may overflow into the next month). */
function instantOf(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const guess = Date.UTC(year, month, day, hour, minute)
  const first = guess - offsetAt(guess, zone)
  return guess - offsetAt(first, zone)
}
