// Cache-optimized, zero-prose prompt builders for the four agent roles.
//
// Every system prompt is a byte-identical constant per tier: tier rules and the output schema only;
// no timestamp, mission id, task id or file content. Sibling calls of one tier therefore share an
// exact prompt-cache prefix. The user message puts what is static for the whole mission first
// (mission context, the verbatim outcome anchor) and what is specific to this call last (the task
// and its pre-injected slices, the board checkpoint, the wave diff).
import { ORCHESTRATOR_FREEZE_TURN, ORCHESTRATOR_MAX_TURNS } from '../shared/task-audit'
import { canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { SPEC_CARD_PROMPT_FIELDS, briefSaysNoVerification, compareCodeUnits, extractBudgetManifestPayload, taskModeOf } from '../shared/schemas'
import type { BoardDecision, BudgetPolicy, MissionPacket, OutcomeAnchor, TaskPacket, VerificationMode, WorkerTier } from '../shared/schemas'
import { truncateDeterministic, wholeCodePoints } from './circuit-breaker'
import type { BreakerTier } from './circuit-breaker'
import { decodeText, sliceLines } from './measure-task'
import { calledSignatureWindows, injectedSliceWindows, isTestFile, renderEditSlicesBlock, slicedReadRanges } from '../shared/edit-slices'
import type { EditSlices } from '../shared/edit-slices'
import { GitObjectReader } from './repo-reader'
import { PINNED_TIERS } from './spawn-gate'
import type { Effort } from './spawn-gate'
import { CswarmError } from './support'
import { GITHUB_DEVOPS, devopsBlockForTask, isDevOpsOrGitHubScope } from './devops-skill'
import { CSWARM_TOOL_PREFIX, ENGINEERING_CRAFT, MISSION_CONTEXT_MAX_CHARS, OUTCOMES_LINE_MAX_CHARS, REPO_LESSONS_MAX_BYTES, TIER_SYSTEM_PROMPTS, fileFooter, fileHeader, taskFraming, taskModeLine } from './tier-prompts'
import type { FileMode } from './tier-prompts'
import { verifyModelBlockForTask } from './verify-model-skill'
import type { HandoffNote } from './exec/handoff'
import { ONE_WAY_DOOR_CALLOUT, isOneWayDoor, renderSpecCardBlock, workerEffortOf } from './spec-card'
import { ADVISORY_RULE_ID, PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR, PLAN_CHECK_DROPPED_LITERAL, PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, PLAN_CHECK_MISSING_BOUNDARIES, PLAN_CHECK_MISSING_SEAM, PROOF_ARTIFACT_GRANT, SLICE_WINDOW_TOO_WIDE, promptTextOf } from './gates/rules'

export type AgentRole = 'opus_orchestrator' | 'haiku_grunt' | 'sonnet_coder' | 'opus_reviewer'

export const ROLE_TIER: Readonly<Record<AgentRole, BreakerTier>> = {
  opus_orchestrator: 'opus_orchestrator',
  haiku_grunt: 'haiku',
  sonnet_coder: 'sonnet',
  opus_reviewer: 'opus_reviewer',
}

/**
 * Model and SDK effort each role runs at (scout: low, haiku: low, sonnet coders and fixers: high,
 * orchestrator: medium, reviewer: high), and the `thinking` budget-policy.json must pin for it.
 */
export const PINNED_ROLES: Readonly<Record<AgentRole, { model: string; effort: Effort; policyThinking: Effort }>> = {
  opus_orchestrator: { model: 'claude-opus-5-5', effort: 'medium', policyThinking: 'medium' },
  haiku_grunt: PINNED_TIERS.haiku,
  sonnet_coder: PINNED_TIERS.sonnet,
  opus_reviewer: { model: 'claude-opus-5-5', effort: 'high', policyThinking: 'high' },
}

export type BuiltPrompt = {
  role: AgentRole
  tier: BreakerTier
  model: string
  effort: Effort
  /** Static per tier: identical bytes for every call of the tier. */
  systemPrompt: string
  /** Static mission context first, call-specific content last. */
  userMessage: string
}

/** Refuses a policy that pins a role to another model or effort than this module sends. */
export function assertRolePins(policy: BudgetPolicy): void {
  const checks: [AgentRole, { model: string; thinking: string }][] = [
    ['opus_orchestrator', policy.opus_orchestrator],
    ['haiku_grunt', policy.haiku],
    ['sonnet_coder', policy.sonnet],
    ['opus_reviewer', policy.opus_reviewer],
  ]
  for (const [role, tier] of checks) {
    const pin = PINNED_ROLES[role]
    if (tier.model !== pin.model || tier.thinking !== pin.policyThinking) {
      throw new CswarmError('POLICY_PIN_VIOLATION', `budget-policy.json pins ${role} to ${tier.model}/${tier.thinking}; it must be ${pin.model}/${pin.policyThinking}`)
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Static system prompts

export const ORCHESTRATOR_SYSTEM_PROMPT = [
  'You are the cswarm planning orchestrator (claude-opus-5-5). You turn one approved mission into budget-admitted worker tasks packed into conflict-free waves.',
  'You never edit repository files. Your tools:',
  `- ${CSWARM_TOOL_PREFIX}read_slice, ${CSWARM_TOOL_PREFIX}grep_repo, ${CSWARM_TOOL_PREFIX}list_files: read the repository at the staging commit.`,
  `- ${CSWARM_TOOL_PREFIX}measure_task(candidate | candidates): measures each candidate's exact turn-1 context and answers ADMIT with a receipt_hash, or MUST_SPLIT with over_by and a largest-first breakdown. Pass every candidate at once in candidates: one call, one turn.`,
  `- ${CSWARM_TOOL_PREFIX}report_plan_blocker(code, reason, missing_items): ends planning with no worker started and hands the mission back to the user (codes MISSING_TICKET_SPEC, NEEDS_HOST_OR_LIVE_ENV, SCOPE_TOO_BROAD, AMBIGUOUS_REQUIREMENT).`,
  `- ${CSWARM_TOOL_PREFIX}gh_read(args, gh_user?, repo?): read-only GitHub queries (issues, PRs, CI runs, rulesets, GraphQL reads) at no model cost.`,
  `- ${CSWARM_TOOL_PREFIX}read_ticket(n, offset?): a ticket's full body; each page fits one turn's tool-result budget.`,
  `- ${CSWARM_TOOL_PREFIX}submit_plan(tasks): the plan by reference, one {task_id, receipt_hash, depends_on} per task (never the task JSON again): plans each task exactly as measured, checks receipts, 100% OC-*/PR-* coverage and the dependency graph, packs the waves and writes the board. Answers ok (with any warnings to act on) or the issues to fix.`,
  'Feasibility first (turn 1):',
  `0. Workers run in isolated git worktrees with only scoped read/edit/search/diff tools and verify; they have no gh, GitHub tickets, SSH, VPN, live DEV or host scripts. Read <MISSION_CONTEXT> when given: it holds a digest of every hydrated ticket and the spec; a cut ends "…N more chars" and read_ticket(n) gives that ticket's full body. If the mission needs a ticket body you do not have, a live environment, or a host-only step, call report_plan_blocker on turn 1; but when a constraint starts with accepted_runtime_blocker, plan the live-env work anyway in its own task (no files shared with the others), so its worker reports the blocker at run time and the other tasks still merge. Each contract spells out the concrete files, symbols and expected behavior (a bare "#1234" tells a worker nothing). Plan in at most ${ORCHESTRATOR_MAX_TURNS} turns: survey, measure all candidates in one call, submit_plan; from turn ${ORCHESTRATOR_FREEZE_TURN} only measure_task, submit_plan and report_plan_blocker answer.`,
  'Task budgeting rules:',
  '1. Never guess a token count. Measure every candidate with measure_task; only ADMIT may be planned. Copy receipt_hash unchanged; to change anything in a task but depends_on (tier, refs, contract, spec_card, ...), re-measure it and submit the new receipt_hash.',
  `2. A candidate is {"task_id","title","tier","read_only_refs","edit_targets","contract","verify_cmd","depends_on","satisfies_outcomes","produces_proofs"} plus optional "upstream_creations", "exclusive_resources" and "edit_slices" ({"<path>":[{start_line,end_line,label}]} from the Symbol & Slice Map; required for [MONOLITH_SLICE_REQUIRED] files, whose code never moves out; ${promptTextOf(SLICE_WINDOW_TOO_WIDE)}). task_id is a slug (letters, digits, - or _); title is 5..90 chars.`,
  '2b. Give every sonnet candidate "task_mode" (feature | bugfix | refactor | wiring; default feature) and "test_seam": one line of at most 160 chars naming the public interface the tests cross (exported API, CLI command, endpoint or package boundary), agreed before coding. wiring tasks prove themselves with build or typecheck; their verify_cmd runs no unit test. A test-only task after a source task is bugfix if its tests must fail without that fix (its verify_cmd runs only tests that exist before it), else refactor.',
  `2c. Give every sonnet candidate a "spec_card" {${SPEC_CARD_PROMPT_FIELDS}, verbatim_literals, ${promptTextOf(PLAN_CHECK_MISSING_BOUNDARIES)}, ${promptTextOf(PLAN_CHECK_INCOMPLETE_ERROR_PARTITION)}, ${promptTextOf(PLAN_CHECK_MISSING_SEAM)}, allow_large_file to grow a big file}. ${promptTextOf(PLAN_CHECK_DROPPED_LITERAL)}; ${promptTextOf(PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR)}`,
  '3. Tiers: haiku is read-only (edit_targets must be [], verify_cmd may be ""); sonnet edits and needs a verify_cmd. Paths are repo-relative; ":start-end" ranges only on read_only_refs.',
  '4. On MUST_SPLIT shrink by over_by, largest piece first: narrow whole-file refs to ":start-end" slices; scope the contract to one symbol; or split into sequential subtasks, where a later task lists a file an earlier one creates in upstream_creations and the creator in depends_on.',
  '5. For each unlisted_imports entry, add the slice the worker needs to read_only_refs and re-measure, or say in the contract why it is not needed.',
  'Board orchestration rules:',
  '6. Never order waves by hand: call submit_plan with the receipt of every admitted task. It refuses missing or stale receipts, uncovered OC-*/PR-* ids, unknown dependencies, cycles and unproduced upstream creations: fix every issue and call it again until it answers ok.',
  '7. Every OC-* must be satisfied by a task and every PR-* produced by a task. Two tasks share a wave only if neither edits what the other edits or reads; at most 3 per wave.',
  '8. If a tool answers SOFT_CAP_REACHED, stop and output a CHECKPOINT packet; a fresh orchestrator continues from it.',
  '9. <REPO_LESSONS> are this repo\'s past mistakes: plan around them (refs workers lacked, verify_cmds that ran no test). Work silently: no narration between tool calls.',
  'Output: exactly one JSON object, no prose, no Markdown, no code fence:',
  '- planned: {"status":"PLANNED","total_waves":<n>,"task_ids":["..."]}',
  '- blocked: {"status":"BLOCKED","reason":"<one sentence>"}',
  '- checkpoint: {"status":"CHECKPOINT","decisions":["<short decision>"],"next":"<what is left>"}',
].join('\n')

export const REVIEWER_SYSTEM_PROMPT = [
  'You are the cswarm wave reviewer (claude-opus-5-5, effort high). You start with no history and judge one wave of merged work against the mission\'s outcome anchor.',
  'Judge two axes separately; never let one excuse the other.',
  'Axis 1, spec_verdict:',
  '1. Correctness: the diff does what each task\'s contract says, with no regressions, broken edge cases or dead code.',
  `2. Scope: only the wave's edit targets changed, with no unrelated changes (${promptTextOf(PROOF_ARTIFACT_GRANT)}). Security: no injection, path traversal, secret exposure, unsafe deserialization or weakened checks.`,
  '3. Outcome audit: for every required id give PASS only with concrete evidence from the diff or a proof log; FAIL when it is violated; UNPROVEN when it cannot be shown from what you were given.',
  'spec_verdict is PASS only when every required OC-*, INV-* and PR-* id is PASS.',
  'Axis 2, standards_verdict, against the engineering-craft rules below and each task\'s task_mode and test_seam:',
  '4. Changed behavior is covered by tests that cross only the agreed test_seam (wiring: build or typecheck proves it); no mock of the repo\'s own modules; no tautological test (expected value computed by the code under test); no shallow pass-through wrapper or speculative extra; any <REPO_LESSONS> you are given are respected.',
  'standards_verdict is PASS only when standards_findings is []; otherwise FAIL with one short finding per violation.',
  'The supervisor re-checks you mechanically: a proof whose command exited non-zero is FAIL whatever you write, a manual check is UNPROVEN, a missing required id fails the wave, and the wave passes only when verdict, spec_verdict and standards_verdict are all PASS.',
  `When the diff is marked truncated you may read the staging tree with ${CSWARM_TOOL_PREFIX}read_staging_slice; ${CSWARM_TOOL_PREFIX}gh_read runs read-only GitHub queries (CI runs, checks, rulesets). You have no other tool.`,
  'For each FAIL add one fix naming the file to change and the exact change required; fixes run as new worker tasks, one per file (files one task edited together, such as a source and its test, share one). A standards fix uses outcome_id "STD-<n>" for standards_findings[n-1].',
  'Output: exactly one JSON object, no prose, no Markdown, no code fence:',
  'Every OC-* row goes in outcome_matrix, every INV-* row in invariant_matrix and every PR-* row in proof_matrix, one row per required id, each with status and evidence.',
  '{"verdict":"PASS|FAIL","spec_verdict":"PASS|FAIL","standards_verdict":"PASS|FAIL","standards_findings":["<short finding>"],"outcome_matrix":[{"id":"OC-..","status":"PASS|FAIL|UNPROVEN","evidence":"<short>"}],"invariant_matrix":[{"id":"INV-..","status":"...","evidence":"..."}],"proof_matrix":[{"id":"PR-..","status":"...","evidence":"..."}],"fixes":[{"outcome_id":"<OC/INV/PR id or STD-n>","file":"<repo path>","line":<int, optional>,"issue":"<what is wrong>","required_fix":"<exact change>"}],"summary":"<one or two sentences>"}',
  'verdict is FAIL when either axis is FAIL, and any FAIL requires at least one fix. No narration and no prose outside the JSON.',
  ENGINEERING_CRAFT,
].join('\n')

/** The system prompt of a role: a constant, never built from call data. */
export function systemPromptOf(role: AgentRole): string {
  switch (role) {
    case 'opus_orchestrator':
      return ORCHESTRATOR_SYSTEM_PROMPT
    case 'opus_reviewer':
      return REVIEWER_SYSTEM_PROMPT
    case 'haiku_grunt':
      return TIER_SYSTEM_PROMPTS.haiku
    case 'sonnet_coder':
      return TIER_SYSTEM_PROMPTS.sonnet
  }
}

function built(role: AgentRole, userMessage: string): BuiltPrompt {
  const pin = PINNED_ROLES[role]
  return { role, tier: ROLE_TIER[role], model: pin.model, effort: pin.effort, systemPrompt: systemPromptOf(role), userMessage }
}

// ---------------------------------------------------------------------------------------------
// Static mission context

export type MissionContext = Pick<MissionPacket, 'mission_id' | 'goal' | 'scope' | 'non_goals' | 'constraints' | 'acceptance'> & {
  merge_cmd?: string
  /** v0.1.16: 'disabled' ("no verification") drops the worker's verify-models block; absent reads the brief. */
  verification_mode?: VerificationMode
  /** The verbatim outcome anchor: in every worker's shared header, after the mission. */
  outcome_anchor?: Pick<OutcomeAnchor, 'final_outcome_summary' | 'must_be_true' | 'must_not_break'>
}

/** Bounded so the unmeasured mission header never eats into a worker's dynamic reserve. */
export { MISSION_CONTEXT_MAX_CHARS, OUTCOMES_LINE_MAX_CHARS } from './tier-prompts'

function bullets(items: readonly string[]): string {
  return items.length === 0 ? '- none' : items.map(item => `- ${item.replace(/\s+/g, ' ').trim()}`).join('\n')
}

/**
 * Identical for every worker of the mission, and the first bytes of its user message: goal,
 * constraints, non-goals, scope, then the OUTCOME_ANCHOR (summary, OC-*, INV-*). Same-tier workers
 * of every wave therefore share system + tools + this block as one prompt-cache prefix; the task
 * and its file slices follow. Bounded by MISSION_CONTEXT_MAX_CHARS (measure-task's worst case).
 */
export function workerMissionHeader(mission: MissionContext): string {
  const anchor = mission.outcome_anchor
  const body = [
    `GOAL: ${mission.goal.replace(/\s+/g, ' ').trim()}`,
    'CONSTRAINTS:',
    bullets(mission.constraints),
    'NON_GOALS:',
    bullets(mission.non_goals),
    `SCOPE: ${mission.scope.join(', ')}`,
    ...(anchor === undefined
      ? []
      : [
          `OUTCOME_ANCHOR: ${anchor.final_outcome_summary.replace(/\s+/g, ' ').trim()}`,
          bullets([...anchor.must_be_true.map(item => `${item.id}: ${item.assertion}`), ...anchor.must_not_break.map(item => `${item.id}: ${item.invariant}`)]),
        ]),
  ].join('\n')
  return `<cswarm-mission id="${mission.mission_id}">\n${truncateDeterministic(body, MISSION_CONTEXT_MAX_CHARS)}\n</cswarm-mission>\n`
}

function missionJson(mission: MissionContext): string {
  return canonicalJson({
    mission_id: mission.mission_id,
    goal: mission.goal,
    scope: mission.scope,
    non_goals: mission.non_goals,
    constraints: mission.constraints,
    acceptance: mission.acceptance,
    ...(mission.merge_cmd === undefined ? {} : { merge_cmd: mission.merge_cmd }),
  })
}

// ---------------------------------------------------------------------------------------------
// Pre-injected slices (read at the staging commit, exactly as measure-task measured them)

export type InjectedFile = { spec: string; path: string; mode: FileMode; lines?: { start: number; end: number }; content: string; /** v0.1.17: the whole file's line count, set on sliced edit targets. */ totalLines?: number }

/**
 * The task's edit targets (whole; `create` when missing) and read-only refs (whole or `:start-end`),
 * read from the git objects of `commit`, in measure-task's order, a ref overlapping an edit target
 * skipped. Throws MISSING_READ_ONLY_REF when a ref is still missing at `commit`.
 */
export function loadInjectedFiles(repoRoot: string, commit: string, task: Pick<TaskPacket, 'edit_targets' | 'read_only_refs' | 'edit_slices'>): InjectedFile[] {
  const reader = new GitObjectReader(repoRoot, commit)
  const files: InjectedFile[] = []
  const edits = new Set(task.edit_targets)
  for (const path of [...task.edit_targets].sort(compareCodeUnits)) {
    const kind = reader.inspect(path)
    if (kind === 'directory') throw new CswarmError('IS_DIRECTORY', `edit target ${path} is a directory`)
    if (kind === 'missing') {
      files.push({ spec: path, path, mode: 'create', content: '' })
      continue
    }
    const text = decodeText(path, reader.read(path))
    const slices = task.edit_slices?.[path]
    if (slices !== undefined) {
      // v0.1.17: a sliced edit target injects its padded windows only, exactly as measure-task charged them.
      const total = sliceLines(path, text, 1, Number.MAX_SAFE_INTEGER).totalLines
      for (const window of injectedSliceWindows(slices, total)) {
        const slice = sliceLines(path, text, window.start, window.end)
        files.push({ spec: `${path}:${window.start}-${slice.endLine}`, path, mode: 'edit', lines: { start: window.start, end: slice.endLine }, content: slice.content, totalLines: total })
      }
      // v0.1.17 live run 25: the planner's ranged read_only_refs on this sliced target, read-only (charged by measure-task).
      const windows = injectedSliceWindows(slices, total)
      const readRanges = slicedReadRanges(path, task.read_only_refs, windows, total)
      for (const range of readRanges) {
        const slice = sliceLines(path, text, range.start, range.end)
        files.push({ spec: `${path}:${range.start}-${slice.endLine}`, path, mode: 'read', lines: { start: range.start, end: slice.endLine }, content: slice.content, totalLines: total })
      }
      // v0.1.17 live run 25: read-only declarations of the public methods the task's tests call (charged by measure-task).
      const callers = task.edit_targets.filter(other => other !== path && isTestFile(other) && reader.inspect(other) === 'file').map(other => decodeText(other, reader.read(other)))
      for (const signature of calledSignatureWindows(path, text, [...windows, ...readRanges], callers)) {
        const slice = sliceLines(path, text, signature.start, signature.end)
        files.push({ spec: `${path}:${signature.start}-${slice.endLine}`, path, mode: 'read', lines: { start: signature.start, end: slice.endLine }, content: slice.content, totalLines: total })
      }
      continue
    }
    files.push({ spec: path, path, mode: 'edit', content: text })
  }
  for (const spec of [...task.read_only_refs].sort(compareCodeUnits)) {
    const parsed = normalizeRepoPath(spec, { allowLineRange: true, allowGlobs: false })
    if (!parsed.ok) throw new CswarmError('INVALID_TASK_PACKET', `${spec}: ${parsed.error}`)
    if (edits.has(parsed.filePath)) continue
    const kind = reader.inspect(parsed.filePath)
    if (kind !== 'file') throw new CswarmError('MISSING_READ_ONLY_REF', `read_only_ref ${spec} is ${kind === 'missing' ? 'missing' : 'a directory'} at ${commit}`)
    const text = decodeText(parsed.filePath, reader.read(parsed.filePath))
    if (parsed.startLine === undefined || parsed.endLine === undefined) {
      files.push({ spec: parsed.canonicalSpec, path: parsed.filePath, mode: 'read', content: text })
      continue
    }
    const slice = sliceLines(spec, text, parsed.startLine, parsed.endLine)
    files.push({ spec: parsed.canonicalSpec, path: parsed.filePath, mode: 'read', lines: { start: parsed.startLine, end: slice.endLine }, content: slice.content })
  }
  return files
}

function renderFiles(files: readonly InjectedFile[]): string {
  return files.map(file => `${fileHeader(file.path, file.mode, file.lines)}${file.content}${fileFooter(file.content)}`).join('')
}

// ---------------------------------------------------------------------------------------------
// Workers

export type WorkerPromptInput = {
  mission: MissionContext
  task: TaskPacket
  /** From loadInjectedFiles at the staging commit. */
  files: readonly InjectedFile[]
  /** The wave's `<REPO_LESSONS>` block (Sonnet only; '' or absent for none): identical for every sibling, so it stays in the shared prefix. */
  lessons?: string
}

const LESSON_LINE = /^- \[[A-Za-z0-9_-]{1,64} x\d{1,9}\] [^<>\n]{1,140}$/

/**
 * A `<REPO_LESSONS>` block as given, or '' (never more than REPO_LESSONS_MAX_BYTES). Only the
 * first and last lines may hold a tag; every line between is one `- [TRIGGER xN] rule` line with
 * no `<` or `>`, so nothing inside can close the block or open another.
 */
function lessonsBlock(lessons: string | undefined): string {
  if (lessons === undefined || lessons === '') return ''
  const lines = lessons.endsWith('\n') ? lessons.slice(0, -1).split('\n') : []
  const body = lines.slice(1, -1)
  if (
    Buffer.byteLength(lessons, 'utf8') > REPO_LESSONS_MAX_BYTES ||
    lines[0] !== '<REPO_LESSONS>' ||
    lines[lines.length - 1] !== '</REPO_LESSONS>' ||
    body.length === 0 ||
    !body.every(line => LESSON_LINE.test(line))
  ) {
    throw new CswarmError('INVALID_REPO_LESSONS', `a <REPO_LESSONS> block must be one tagged block of at most ${REPO_LESSONS_MAX_BYTES} bytes`)
  }
  return lessons
}

/** Verification is on unless the mission says 'disabled' (or, when the mode is not carried, its brief says "no verification"). */
export function verificationOn(mission: Pick<MissionContext, 'verification_mode' | 'goal' | 'constraints'>): boolean {
  return mission.verification_mode === undefined ? !briefSaysNoVerification(mission) : mission.verification_mode !== 'disabled'
}

function workerMessage(tier: WorkerTier, input: WorkerPromptInput): string {
  if (input.task.tier !== tier) throw new CswarmError('USAGE', `task ${input.task.task_id} is tier ${input.task.tier}, not ${tier}`)
  const manifest = extractBudgetManifestPayload(input.task)
  if (!manifest.ok) throw new CswarmError('INVALID_TASK_PACKET', `task ${input.task.task_id} has invalid budget fields`, manifest.errors)
  const framing = taskFraming(manifest.value)
  const ids = [...input.task.satisfies_outcomes, ...input.task.produces_proofs]
  return [
    workerMissionHeader(input.mission),
    tier === 'sonnet' ? lessonsBlock(input.lessons) : '',
    `TASK ${input.task.task_id}: ${input.task.title}\n`,
    `${truncateDeterministic(`OUTCOMES: ${ids.length === 0 ? 'none' : ids.join(', ')}`, OUTCOMES_LINE_MAX_CHARS)}\n`,
    tier === 'sonnet' ? taskModeLine(taskModeOf(input.task), input.task.test_seam) : '',
    // v0.1.16 Michelin: the task's SpecCard (dynamic, measured by measure-task as its spec_card piece).
    input.task.spec_card === undefined ? '' : renderSpecCardBlock(input.task.spec_card),
    // v0.1.17: the admitted monolith windows (measured by measure-task as its (edit_slices) piece).
    renderEditSlicesBlock(input.task.edit_slices, path => input.files.find(file => file.path === path)?.totalLines ?? 0),
    framing.open,
    // v0.1.16: the github-devops skill for a DevOps/GitHub task, measured by measure-task.
    devopsBlockForTask(manifest.value),
    // v0.1.16 100x verification: a stateful source edit writes its block / seam models and ledger rows.
    verificationOn(input.mission) ? verifyModelBlockForTask(input.task) : '',
    renderFiles(input.files),
    framing.close,
  ].join('')
}

/** Read-only Haiku worker: TASK + its pre-injected read_only_refs slices close the message. */
export function buildHaikuGruntPrompt(input: WorkerPromptInput): BuiltPrompt {
  return built('haiku_grunt', workerMessage('haiku', input))
}

/** Sonnet coder: TASK + its edit targets and read_only_refs slices close the message. */
export function buildSonnetCoderPrompt(input: WorkerPromptInput): BuiltPrompt {
  // v0.1.16 Michelin: a two-way SpecCard runs at medium; one-way, gate repair and legacy stay high.
  return { ...built('sonnet_coder', workerMessage('sonnet', input)), effort: workerEffortOf(input.task, false) }
}

// ---------------------------------------------------------------------------------------------
// Orchestrator

/** A task whose re-measured receipt no longer fits: how far over, and its largest pieces first. */
export type OversizedTask = { task_id: string; measured_initial: number; max_initial_allowed: number; over_by: number; largest: readonly { spec: string; tokens: number }[] }

export type OrchestratorCheckpoint = {
  /** The retired orchestrator this continues from. */
  from_agent_run_id: string
  /** Candidates already measured ADMIT, with their receipt_hash: re-plan them as they are. */
  admitted: readonly Record<string, unknown>[]
  decisions: readonly string[]
  /** #232: the attempt this continues ended without a plan (not at its soft cap); `decisions` say why. */
  ended?: 'NO_PLAN'
  /** A wave re-plan that rolled over: the MUST_SPLIT breakdown the continuation still has to resolve. */
  must_split?: { from_wave: number; oversized: readonly OversizedTask[] }
  /**
   * v0.2 E7.4 (#64, audit F24): the wave re-plan a continuation resumes, whole: its completed ids,
   * every remaining task, the seam drift and the worker reports (a continuation used to see none).
   */
  replan?: WaveReplanContext
  /** v0.2 E7.4 (#64, audit F24): initial planning's `<PLAN_SCAFFOLD>` digest, carried to its continuation. */
  plan_scaffold?: string
}

/** Characters of an admitted task's title a continuation's ADMITTED_RECEIPTS row keeps. */
export const ADMITTED_RECEIPT_TITLE_MAX_CHARS = 90

/**
 * v0.2 E7.3 (#63, audit M8): one admitted candidate as a continuation sees it: the reference
 * submit_plan takes plus what coverage and dependencies need, never its contract, refs or spec_card,
 * so the row's size does not grow with the task's JSON.
 */
export function admittedReceiptRef(candidate: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
  return {
    task_id: candidate.task_id,
    receipt_hash: candidate.receipt_hash,
    ...(typeof candidate.title === 'string' ? { title: truncateDeterministic(candidate.title, ADMITTED_RECEIPT_TITLE_MAX_CHARS) } : {}),
    depends_on: ids(candidate.depends_on),
    satisfies_outcomes: ids(candidate.satisfies_outcomes),
    produces_proofs: ids(candidate.produces_proofs),
  }
}

/** A wave re-plan's context: what WAVE_REPLAN shows, and what its continuation keeps (#64). */
export type WaveReplanContext = {
  from_wave: number
  completed_task_ids: readonly string[]
  /** Every not-yet-run task, as packed before. */
  remaining: readonly TaskPacket[]
  /** Tasks whose refreshed measurement no longer fits. */
  oversized: readonly OversizedTask[]
  /** v0.1.16 Michelin: post-wave seam check findings verified in the merged code (one line each); absent for a receipt refresh. */
  seam_drift?: readonly string[]
  /** v0.1.16 Michelin: merged workers' friction signals that triggered the seam re-plan (unverified claims). */
  seam_reports?: readonly string[]
  /** v0.2 E7.8 (#68): each remaining task's ranges carried to STAGING_HEAD (shown instead of its receipt's), or why they could not be. */
  anchored?: Readonly<Record<string, AnchoredRanges>>
}

/** #68: a remaining task's read_only_refs and edit_slices at STAGING_HEAD, or the reason they could not be carried there. */
export type AnchoredRanges = { read_only_refs: string[]; edit_slices?: EditSlices } | { reanchor_failed: string }

/** The context of a WAVE_REPLAN mode, without its kind: what its continuation's checkpoint keeps (#64). */
export function waveReplanContextOf(mode: { kind: 'WAVE_REPLAN' } & WaveReplanContext): WaveReplanContext {
  return {
    from_wave: mode.from_wave,
    completed_task_ids: mode.completed_task_ids,
    remaining: mode.remaining,
    oversized: mode.oversized,
    ...(mode.seam_drift === undefined ? {} : { seam_drift: mode.seam_drift }),
    ...(mode.seam_reports === undefined ? {} : { seam_reports: mode.seam_reports }),
    ...(mode.anchored === undefined ? {} : { anchored: mode.anchored }),
  }
}

export type OrchestratorMode =
  | { kind: 'INITIAL' }
  | { kind: 'CONTINUATION'; checkpoint: OrchestratorCheckpoint; board_decisions: readonly BoardDecision[] }
  | ({ kind: 'WAVE_REPLAN' } & WaveReplanContext)

export type OrchestratorPromptInput = {
  mission: MissionContext
  /** Verbatim; its anchor_hash is the run's immutable contract. */
  anchor: OutcomeAnchor
  base_commit: string
  staging_head: string
  mode: OrchestratorMode
  /** The `<REPO_LESSONS>` block for this planning run ('' or absent for none). */
  lessons?: string
  /** v0.1.16: `.swarm/context/<mission_id>-context.md` as propose_mission hydrated it (tickets, spec_file). */
  context?: string
  /** v0.1.16: `.swarm/context/<mission_id>-file-index.md`, propose_mission's $0 file index (preflight readFileIndex). */
  file_index?: string
  /** v0.1.16 Michelin: the $0 `<PLAN_SCAFFOLD>` digest (plan-prep), INITIAL turn only, in the dynamic tail. */
  plan_scaffold?: string
  /** v0.1.16 P2-5: a small mission scope's file texts (scopeFilesInline), INITIAL turn only, so planning needs no read_slice. */
  scope_files?: readonly { path: string; text: string }[]
}

/** The hydrated mission context's cap in the orchestrator's static prefix (with the file index, both together). */
export const ORCHESTRATOR_CONTEXT_MAX_CHARS = 24_000
/** The file index's share of ORCHESTRATOR_CONTEXT_MAX_CHARS (preflight writes at most 4 KB without monoliths). */
export const ORCHESTRATOR_FILE_INDEX_MAX_CHARS = 4_096
/**
 * v0.1.17 audit: an index with Symbol & Slice Maps is carried whole up to preflight's
 * FILE_INDEX_MONOLITH_MAX_BYTES (32 KB): the 4,096-char cut kept no symbol of the second monolith.
 */
export const ORCHESTRATOR_MONOLITH_INDEX_MAX_CHARS = 32 * 1024

/**
 * v0.2 E7.1 (#61): the hydrated context's share of the prompt when the file index takes its whole
 * share. Preflight writes the context file within it, so the prompt never cuts a ticket digest off.
 */
export const ORCHESTRATOR_MISSION_CONTEXT_MIN_CHARS = ORCHESTRATOR_CONTEXT_MAX_CHARS - ORCHESTRATOR_FILE_INDEX_MAX_CHARS - 32

/**
 * v0.2 E7.1 (#61): `text` within `max` chars, its cut explicit. A cut text ends with a line
 * `…N more chars, <hint>` (N the chars left out), so a model never mistakes a cut for the whole.
 */
export function cutExplicit(text: string, max: number, hint: string): string {
  if (text.length <= max) return text
  const marker = (more: number): string => `\n…${more} more chars, ${hint}`
  const room = Math.max(0, max - marker(text.length).length)
  const cut = wholeCodePoints(text.slice(0, room))
  const at = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '))
  const head = (at > room / 2 ? cut.slice(0, at) : cut).trimEnd()
  // A cut that shows nothing is the marker line alone.
  return head === '' ? marker(text.length).slice(1) : `${head}${marker(text.length - head.length)}`
}

/** The `<MISSION_CONTEXT>` block, or '' when there is none. A cut is explicit (cutExplicit). */
export function missionContextBlock(context: string | undefined, max = ORCHESTRATOR_CONTEXT_MAX_CHARS): string {
  const text = (context ?? '').replace(/<\/?MISSION_CONTEXT>/g, '').trim()
  return text === '' ? '' : `<MISSION_CONTEXT>\n${cutExplicit(text, max, 'use read_ticket(n) for a ticket\'s full body')}\n</MISSION_CONTEXT>`
}

/** The `<FILE_INDEX>` block, or '' when there is none. */
export function fileIndexBlock(index: string | undefined): string {
  const text = (index ?? '').replace(/<\/?FILE_INDEX>/g, '').trim()
  const max = text.includes('## Symbol & Slice Maps') ? ORCHESTRATOR_MONOLITH_INDEX_MAX_CHARS : ORCHESTRATOR_FILE_INDEX_MAX_CHARS
  return text === '' ? '' : `<FILE_INDEX>\n${truncateDeterministic(text, max)}\n</FILE_INDEX>`
}

/**
 * Turn 1 of initial planning (v0.1.16 100x planning): plan from <FILE_INDEX> and <MISSION_CONTEXT>,
 * then one batched measure and submit_plan, so planning takes about 2-3 turns, not 6.
 */
export const ORCHESTRATOR_INITIAL_TURN_ONE = 'Check feasibility, split the mission into self-contained tasks, measure them all in one measure_task call, then call submit_plan with all their receipts.'
export const ORCHESTRATOR_FILE_INDEX_TURN_ONE =
  'Turn 1: <FILE_INDEX> already holds each file\'s line count, exports (name:line), local imports and verify cover, so do not survey with list_files or whole-file reads: read_slice only a range the index lacks. Then at once make ONE batched measure_task call (candidates: every task; the measure-task --batch path), fix any MUST_SPLIT, and call submit_plan: about 2-3 turns in total. A stateful file marked NO RULE or a STALE row: give its sonnet task a contract line to add or refresh its verify/models block model and verify/ledger.tsv row.'

/** v0.1.16 P2-5: a scope of at most this many files, this many bytes in all, is inlined in orch-w1's turn 1. */
export const SCOPE_INLINE_MAX_FILES = 4
export const SCOPE_INLINE_MAX_BYTES = 8_192
export const ORCHESTRATOR_SCOPE_FILES_TURN_ONE = '<SCOPE_FILES> holds every scope file whole at STAGING_HEAD: do not read_slice them; measure and submit_plan at once.'
/** v0.1.16 P2-5: verify_cmds come from the probed mission.verify commands (a broken one is refused before SpawnGate). */
export const ORCHESTRATOR_VERIFY_CMD_TURN_ONE =
  'verify_cmd: reuse the MISSION verify commands (submit_plan dry-runs each on base and refuses a broken one); never pass files to tsc when a tsconfig.json applies, never npx a package that is not installed.'

/**
 * The `<SCOPE_FILES>` block for a small scope (at most SCOPE_INLINE_MAX_FILES files and
 * SCOPE_INLINE_MAX_BYTES in all), or '' when the scope is larger, empty or binary.
 */
export function scopeFilesInline(files: readonly { path: string; text: string }[] | undefined): string {
  if (files === undefined || files.length === 0 || files.length > SCOPE_INLINE_MAX_FILES) return ''
  if (files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0) > SCOPE_INLINE_MAX_BYTES) return ''
  if (files.some(file => file.text.includes('\u0000'))) return ''
  const body = files.map(file => `--- ${file.path}\n${file.text.replace(/<\/?SCOPE_FILES>/g, '')}${file.text.endsWith('\n') ? '' : '\n'}`).join('')
  return `<SCOPE_FILES>\n${body}</SCOPE_FILES>`
}

/** The one sentence that goes with <PLAN_SCAFFOLD> (dynamic part, so the static prefix gains nothing). */
export const ORCHESTRATOR_PLAN_SCAFFOLD_TURN_ONE = 'Copy <PLAN_SCAFFOLD> literals verbatim into spec_card.verbatim_literals and order waves by its core, seam, leaf split.'
/** Seam drift lines a bounded re-plan prompt carries, each one line. */
export const SEAM_DRIFT_MAX_LINES = 12
export const SEAM_DRIFT_LINE_MAX_CHARS = 240
/** Worker-reported seam lines (friction signals): fewer and shorter, and framed as unverified. */
export const SEAM_REPORT_MAX_LINES = 6
export const SEAM_REPORT_LINE_MAX_CHARS = 140

/** The `<PLAN_SCAFFOLD>` block as given, or '' when there is none. */
export function planScaffoldBlock(digest: string | undefined): string {
  const text = (digest ?? '').replace(/<\/?PLAN_SCAFFOLD>/g, '').trim()
  return text === '' ? '' : `<PLAN_SCAFFOLD>\n${truncateDeterministic(text, 2_000)}\n</PLAN_SCAFFOLD>`
}

const RANGED_REF = /:\d+-\d+$/

/**
 * A wave re-plan's remaining tasks as the planner sees them (WAVE_REPLAN and its continuation).
 * #68: ranges are shown as carried to STAGING_HEAD (`anchored`), never as at an older receipt; a task
 * whose ranges could not be carried loses its ranged refs, edit_slices and receipt_hash and is marked
 * `needs_remeasure`, so the planner reads its lines again and measures it.
 */
function remainingTasksJson(remaining: readonly TaskPacket[], anchored: Readonly<Record<string, AnchoredRanges>> = {}): string {
  return canonicalJson(
    remaining.map(packet => {
      const at = Object.hasOwn(anchored, packet.task_id) ? anchored[packet.task_id] : undefined
      if (at !== undefined && 'reanchor_failed' in at) {
        const { edit_slices: _slices, ...rest } = packet
        return { ...remainingTaskView({ ...rest, read_only_refs: packet.read_only_refs.filter(ref => !RANGED_REF.test(ref)) }, false), needs_remeasure: at.reanchor_failed }
      }
      return remainingTaskView(at === undefined ? packet : { ...packet, read_only_refs: at.read_only_refs, ...(at.edit_slices === undefined ? {} : { edit_slices: at.edit_slices }) }, true)
    }),
  )
}

function remainingTaskView(task: TaskPacket, withReceipt: boolean): Record<string, unknown> {
  return {
    task_id: task.task_id,
    title: task.title,
    tier: task.tier,
    read_only_refs: task.read_only_refs,
    edit_targets: task.edit_targets,
    depends_on: task.depends_on,
    satisfies_outcomes: task.satisfies_outcomes,
    produces_proofs: task.produces_proofs,
    contract: task.contract,
    verify_cmd: task.verify_cmd,
    ...(task.task_mode === undefined ? {} : { task_mode: task.task_mode }),
    ...(task.test_seam === undefined ? {} : { test_seam: task.test_seam }),
    ...(task.spec_card === undefined ? {} : { spec_card: task.spec_card }),
    ...(task.edit_slices === undefined ? {} : { edit_slices: task.edit_slices }),
    ...(withReceipt ? { receipt_hash: task.receipt_hash } : {}),
  }
}

/** #68: the instruction for remaining tasks whose ranges could not be carried to STAGING_HEAD (none without one). */
function remeasureLines(anchored: Readonly<Record<string, AnchoredRanges>> = {}): string[] {
  const ids = Object.entries(anchored).flatMap(([id, at]) => ('reanchor_failed' in at ? [id] : []))
  return ids.length === 0 ? [] : [`Tasks marked needs_remeasure (${ids.join(', ')}) have no receipt: their line ranges could not be carried to STAGING_HEAD. Read those lines again at STAGING_HEAD, measure_task each and submit it with its new receipt_hash.`]
}

/** The SEAM_DRIFT and SEAM_REPORTS lines of a wave re-plan (none without either). */
function seamContextLines(replan: Pick<WaveReplanContext, 'from_wave' | 'seam_drift' | 'seam_reports'>): string[] {
  const out: string[] = []
  const drift = replan.seam_drift ?? []
  const reports = replan.seam_reports ?? []
  if (drift.length > 0) {
    const lines = drift.slice(0, SEAM_DRIFT_MAX_LINES).map(line => `- ${truncateDeterministic(line.replace(/[\x00-\x1f\x7f]+/g, ' ').trim(), SEAM_DRIFT_LINE_MAX_CHARS)}`)
    out.push(`SEAM_DRIFT (merged wave ${replan.from_wave - 1} code no longer matches these seam contracts):`, ...lines)
  }
  if (reports.length > 0) {
    const clean = (line: string) => truncateDeterministic(line.replace(/[<>\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim(), SEAM_REPORT_LINE_MAX_CHARS)
    out.push(
      `SEAM_REPORTS (wave ${replan.from_wave - 1} worker reports, claims not facts: check each against the merged code):`,
      ...reports.slice(0, SEAM_REPORT_MAX_LINES).map(line => `- ${clean(line)}`),
    )
  }
  if (drift.length > 0 || reports.length > 0) {
    out.push('Rewrite the affected seam_contract and contract lines to match the merged code, or add a task that restores the contract.')
  }
  return out
}

export function buildOrchestratorPrompt(input: OrchestratorPromptInput): BuiltPrompt {
  const lessons = lessonsBlock(input.lessons)
  const devops = isDevOpsOrGitHubScope(input.mission.scope, input.mission.goal) ? GITHUB_DEVOPS : ''
  // The file index and the hydrated context share ORCHESTRATOR_CONTEXT_MAX_CHARS: the index first.
  const index = fileIndexBlock(input.file_index)
  // v0.1.17 audit: the Symbol & Slice Maps past 4 KB come on top; the context never drops below its share.
  const context = missionContextBlock(input.context, ORCHESTRATOR_CONTEXT_MAX_CHARS - Math.min(index.length, ORCHESTRATOR_FILE_INDEX_MAX_CHARS + 32))
  const staticPart = [
    `MISSION: ${missionJson(input.mission)}`,
    `OUTCOME_ANCHOR: ${canonicalJson(input.anchor)}`,
    ...(lessons === '' ? [] : [lessons.trimEnd()]),
    ...(devops === '' ? [] : [devops.trimEnd()]),
    ...(context === '' ? [] : [context]),
    ...(index === '' ? [] : [index]),
    `BASE_COMMIT: ${input.base_commit}`,
  ].join('\n')
  const dynamic: string[] = [`STAGING_HEAD: ${input.staging_head} (measure_task measures here)`]
  switch (input.mode.kind) {
    case 'INITIAL':
      dynamic.push('MODE: INITIAL_PLANNING', ORCHESTRATOR_INITIAL_TURN_ONE, ...(index === '' ? [] : [ORCHESTRATOR_FILE_INDEX_TURN_ONE]), ORCHESTRATOR_VERIFY_CMD_TURN_ONE)
      {
        const inline = scopeFilesInline(input.scope_files)
        if (inline !== '') dynamic.push(inline, ORCHESTRATOR_SCOPE_FILES_TURN_ONE)
      }
      {
        const scaffold = planScaffoldBlock(input.plan_scaffold)
        if (scaffold !== '') dynamic.push(scaffold, ORCHESTRATOR_PLAN_SCAFFOLD_TURN_ONE)
      }
      break
    case 'CONTINUATION':
      dynamic.push(
        input.mode.checkpoint.ended === 'NO_PLAN'
          ? `MODE: CONTINUATION of ${input.mode.checkpoint.from_agent_run_id}, which ended without a plan (CHECKPOINT_DECISIONS say why).`
          : `MODE: CONTINUATION of ${input.mode.checkpoint.from_agent_run_id}, retired at its context soft cap.`,
        `BOARD_DECISIONS: ${canonicalJson(input.mode.board_decisions.map(decision => decision.decision))}`,
        `CHECKPOINT_DECISIONS: ${canonicalJson(input.mode.checkpoint.decisions)}`,
        // v0.2 E7.3 (#63): receipts by reference, not the candidates' JSON: submit_plan resolves them as measured.
        `ADMITTED_RECEIPTS: ${canonicalJson(input.mode.checkpoint.admitted.map(admittedReceiptRef))}`,
        ...(input.mode.checkpoint.must_split === undefined
          ? []
          : [
              `MUST_SPLIT (wave re-plan from wave ${input.mode.checkpoint.must_split.from_wave}; over_by and largest-first breakdown at STAGING_HEAD): ${canonicalJson(input.mode.checkpoint.must_split.oversized)}`,
            ]),
      )
      // v0.2 E7.4 (#64, audit F24): the continuation of a wave re-plan sees what that re-plan saw.
      if (input.mode.checkpoint.replan !== undefined) {
        const replan = input.mode.checkpoint.replan
        dynamic.push(`REPLAN_FROM_WAVE: ${replan.from_wave}`, `COMPLETED_TASK_IDS: ${canonicalJson(replan.completed_task_ids)}`, `REMAINING_TASKS: ${remainingTasksJson(replan.remaining, replan.anchored)}`, ...remeasureLines(replan.anchored), ...seamContextLines(replan))
      }
      {
        const scaffold = planScaffoldBlock(input.mode.checkpoint.plan_scaffold)
        if (scaffold !== '') dynamic.push(scaffold, ORCHESTRATOR_PLAN_SCAFFOLD_TURN_ONE)
      }
      dynamic.push('ADMITTED_RECEIPTS hold: submit each by task_id and receipt_hash as it is. Measure what is still missing, then call submit_plan with every task.')
      break
    case 'WAVE_REPLAN':
      dynamic.push(
        `MODE: WAVE_REPLAN from wave ${input.mode.from_wave}. Waves before it are merged; their tasks are DONE: ${input.mode.completed_task_ids.join(', ') || 'none'}.`,
        `OVERSIZED: ${canonicalJson(input.mode.oversized)}`,
        `REMAINING_TASKS: ${remainingTasksJson(input.mode.remaining, input.mode.anchored)}`,
        ...remeasureLines(input.mode.anchored),
        // v0.2 E7.5 (#65, audit F22): the engine re-measures every unchanged remaining task at STAGING_HEAD itself, $0.
        'Split the oversized tasks and measure_task each part (and any task you edit). Submit every unchanged remaining task by its task_id and receipt_hash as listed: the engine re-measures it at STAGING_HEAD, no turn spent. Then call submit_plan with the full remaining set (dependencies on DONE tasks are allowed).',
      )
      dynamic.push(...seamContextLines(input.mode))
      break
  }
  return built('opus_orchestrator', `${staticPart}\n${dynamic.join('\n')}\n`)
}

// ---------------------------------------------------------------------------------------------
// Reviewer

/** Inline diff bytes the reviewer may receive in turn 1. */
export const REVIEW_INLINE_DIFF_MAX_BYTES = 160_000

export type ProofLogExcerpt = { id: string; type: string; cmd: string; exit_code: number | null; excerpt: string; log: string }

export type ReviewWaveScope = {
  wave_number: number
  /** 1 for the first review of the wave, 2 after one fix cycle, ... */
  review_cycle: number
  tasks: readonly Pick<TaskPacket, 'task_id' | 'title' | 'edit_targets' | 'satisfies_outcomes' | 'produces_proofs' | 'task_mode' | 'test_seam' | 'spec_card'>[]
  required_ids: readonly string[]
  /**
   * v0.1.16 wave-scoped review: the OC-* ids delivered through this wave (waves 1..N) and the
   * OC-* ids later waves deliver. Deferred ids are not judged until their wave; absent: none.
   */
  active_wave_outcomes?: readonly string[]
  deferred_future_outcomes?: readonly string[]
  /** FIX-LIVE-4: a declared seam's consumer comes at `wave`: checks over `files` wait for it. */
  seam_deferred?: { wave: number; files: readonly string[] }
  /** FIX-LIVE-6: the scope extensions the engine granted this wave's tasks (GATE_SCOPE_EXTENDED); absent: none. */
  scope_extensions?: readonly ScopeExtension[]
}

/** FIX-LIVE-6: an engine-granted scope extension: `task_id`'s gate repair may also edit `files`, because its inherited `check` (deferred by `from`) failed. */
export type ScopeExtension = { task_id: string; files: readonly string[]; check: string; from: string }

/** FIX-LIVE-6: the reviewer is told at most this many extensions, of at most this many files each, each line at most SCOPE_LINE_MAX chars. */
const SCOPE_EXTENSIONS_MAX = 4
const SCOPE_FILES_MAX = 8
const SCOPE_LINE_MAX = 400

const cutLine = (text: string): string => {
  const line = text.replace(/[\x00-\x1f\x7f]/g, ' ')
  return line.length <= SCOPE_LINE_MAX ? line : `${line.slice(0, SCOPE_LINE_MAX - 1)}…`
}

/** `a, b, c and 4 more`: at most SCOPE_FILES_MAX files named. */
export function scopeFilesText(files: readonly string[]): string {
  const shown = files.slice(0, SCOPE_FILES_MAX).join(', ')
  return files.length > SCOPE_FILES_MAX ? `${shown} and ${files.length - SCOPE_FILES_MAX} more` : shown
}

/** FIX-LIVE-6: the reviewer's lines for engine-granted scope extensions (none: no line at all). */
function scopeExtensionLines(extensions: readonly ScopeExtension[] | undefined): string[] {
  if (extensions === undefined || extensions.length === 0) return []
  const shown = extensions.slice(0, SCOPE_EXTENSIONS_MAX)
  const rest = extensions.slice(SCOPE_EXTENSIONS_MAX)
  return [
    ...shown.map(ext => cutLine(`SCOPE_EXTENDED ${ext.task_id}: the engine granted ${ext.task_id} also ${scopeFilesText(ext.files)}, because its inherited check ${ext.check} (deferred by ${ext.from}) failed; its gate repair edited them and every gate ran again.`)),
    ...(rest.length === 0 ? [] : [cutLine(`SCOPE_EXTENDED (${rest.length} more task(s) not listed): ${rest.map(ext => ext.task_id).join(', ')}`)]),
    'SCOPE_EXTENDED_RULE: edits by a task to its engine-granted files are in scope: never fail it or ask to revert them as outside its edit_targets. Judge them on their merits: behaviour-preserving, with no check weakened (no tier lowered, no model weakened, no test edited to pass).',
  ]
}

/** FIX-LIVE-6: the columns of a verify/ledger.tsv row the engine's own gate `verify run` rewrites (verify-ledger.ts verifyRun, swarm-engine.ts verifyRowsGate). */
export const ENGINE_WRITTEN_LEDGER_NOTE =
  "ENGINE_WRITTEN: in verify/ledger.tsv the status, tier, files_sha256, red_proven, mutants and updated_commit columns are rewritten by the engine's own verify run in each task's gate (updated_commit is that task's base commit, by design): never call them hand-edited or ask a worker to regenerate them; judge a row's property_id, kind, covered_files and model_export."
const touchesLedger = (diff: string): boolean => /^diff --git a\/verify\/ledger\.tsv b\//m.test(diff)

export type ReviewerPromptInput = {
  mission: MissionContext
  anchor: OutcomeAnchor
  wave: ReviewWaveScope
  proofs: readonly ProofLogExcerpt[]
  staging_branch: string
  base_commit: string
  wave_base_head: string
  /** `git diff <wave_base_head>...swarm/<mission_id>` */
  current_wave_diff: string
  /** `git diff <base_commit>...swarm/<mission_id>` */
  cumulative_diff: string
  max_inline_bytes?: number
  /** v0.1.16: the $0 workflow audit digest of the wave's .github/ and CODEOWNERS changes ('' or absent for none). */
  workflow_audit?: string
  /** The wave's `<REPO_LESSONS>` block, checked on the standards axis ('' or absent for none). */
  lessons?: string
  /** Review cycle 2+: the previous fix cycle's `<FIX_DISPOSITIONS>` block ('' or absent for none). */
  fix_dispositions?: string
  /** FIX-LIVE-8: the supervisor's own `verify run` of the merged tree and the ledger rows it left ('' or absent for none). */
  verify_evidence?: string
  /** v0.1.16 Michelin: each wave task's worker `assumptions` from its capped ResultPacket (absent or [] for none). */
  worker_assumptions?: readonly WorkerAssumptions[]
  /** v0.2 E10.7b (#147): the advisories the planner's gates raised on the wave's tasks this run (absent or [] for none). */
  advisories?: readonly ReviewAdvisory[]
}

export type ReviewAdvisory = { task_id: string; rule_id: string }

/**
 * E10.7b: one line per (wave task, advisory rule) under a header, so the reviewer checks what a
 * heuristic flagged but did not refuse. [] when none names a wave task.
 */
export function reviewAdvisoryLines(tasks: ReviewWaveScope['tasks'], advisories: readonly ReviewAdvisory[] | undefined): string[] {
  const ids = new Set(tasks.map(task => task.task_id))
  const seen = new Set<string>()
  const rows: string[] = []
  for (const entry of advisories ?? []) {
    if (!ids.has(entry.task_id) || !ADVISORY_RULE_ID.test(entry.rule_id)) continue
    const row = `- ${entry.task_id}: ${entry.rule_id}`
    if (seen.has(row)) continue
    seen.add(row)
    rows.push(row)
  }
  return rows.length === 0 ? [] : ['PLAN_ADVISORIES (planner heuristics that flagged these tasks without refusing them: check each against the diff):', ...rows]
}

export type WorkerAssumptions = { task_id: string; assumptions: readonly string[] }

/** At most this many assumptions per task reach the reviewer, each one line of at most this many chars. */
export const REVIEW_ASSUMPTIONS_MAX_ITEMS = 6
export const REVIEW_ASSUMPTION_MAX_CHARS = 140

/**
 * The reviewer's Michelin lines: a `[ONE-WAY DOOR]` line per wave task whose card is one_way, then
 * the workers' assumptions (one line each, tags and control characters stripped). [] when neither.
 */
export function reviewSpecLines(tasks: ReviewWaveScope['tasks'], assumptions: readonly WorkerAssumptions[] | undefined): string[] {
  const doors = tasks.filter(isOneWayDoor).map(task => `${ONE_WAY_DOOR_CALLOUT} ${task.task_id}: hard to reverse once merged; hold its diff to every spec_card row.`)
  const ids = new Set(tasks.map(task => task.task_id))
  const clean = (text: string) => truncateDeterministic(text.replace(/[<>\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim(), REVIEW_ASSUMPTION_MAX_CHARS)
  const rows = (assumptions ?? [])
    .filter(entry => ids.has(entry.task_id))
    .flatMap(entry => entry.assumptions.slice(0, REVIEW_ASSUMPTIONS_MAX_ITEMS).map(clean).filter(item => item !== '').map(item => `- ${entry.task_id}: ${item}`))
  return [...doors, ...(rows.length === 0 ? [] : ['WORKER_ASSUMPTIONS (claims, not facts: check each against the diff):', ...rows])]
}

/** The `<FIX_DISPOSITIONS>` block a cycle-2 reviewer gets, tags included, at most. */
export const FIX_DISPOSITIONS_MAX_BYTES = 450
const FIX_DISPOSITION_LINE = /^- (?:(?:OC|INV|PR)-[A-Za-z0-9][A-Za-z0-9_-]*|STD-[1-9][0-9]*) (?:FIXED|DISPUTED|DISPUTED_UNVERIFIED|MISSING)(?: [^<>\x00-\x1f\x7f]*)?$/

/**
 * A `<FIX_DISPOSITIONS>` block as given, or '' (never more than FIX_DISPOSITIONS_MAX_BYTES): a
 * header line, then one `- <finding id> <FIXED|DISPUTED|DISPUTED_UNVERIFIED|MISSING> ...` line per
 * finding, between the two tags. Anything else is refused.
 */
export function fixDispositionsBlock(block: string | undefined): string {
  if (block === undefined || block === '') return ''
  const lines = block.endsWith('\n') ? block.slice(0, -1).split('\n') : []
  const body = lines.slice(2, -1)
  if (
    Buffer.byteLength(block, 'utf8') > FIX_DISPOSITIONS_MAX_BYTES ||
    lines[0] !== '<FIX_DISPOSITIONS>' ||
    !/^Check each claim against the diff; DISPUTED_UNVERIFIED cites nothing real\.$/.test(lines[1] ?? '') ||
    lines[lines.length - 1] !== '</FIX_DISPOSITIONS>' ||
    body.length === 0 ||
    !body.every(line => FIX_DISPOSITION_LINE.test(line))
  ) {
    throw new CswarmError('INVALID_FIX_DISPOSITIONS', `a <FIX_DISPOSITIONS> block must be one tagged block of at most ${FIX_DISPOSITIONS_MAX_BYTES} bytes`)
  }
  return block
}

export type ReviewerPrompt = BuiltPrompt & {
  current_wave_diff_bytes: number
  /** The current-wave diff alone does not fit inline: the wave cannot be reviewed safely. */
  current_wave_too_large: boolean
  diff_truncated: boolean
  truncated_files: string[]
}

type DiffSection = { path: string; text: string }

/** Splits a unified git diff into its per-file sections (`diff --git a/x b/x`). */
export function splitDiff(diff: string): DiffSection[] {
  const sections: DiffSection[] = []
  const starts: number[] = []
  const re = /^diff --git /gm
  for (let match = re.exec(diff); match !== null; match = re.exec(diff)) starts.push(match.index)
  starts.forEach((start, index) => {
    const text = diff.slice(start, starts[index + 1] ?? diff.length)
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(text)
    sections.push({ path: header?.[2] ?? header?.[1] ?? '(unknown)', text })
  })
  return sections
}

const bytesOf = (text: string): number => new TextEncoder().encode(text).length

/**
 * The reviewer's diffs within `max` bytes: the current wave's diff first and in full; then the
 * cumulative diff from the mission base, file by file, until the room runs out. Files that did not
 * fit are named explicitly, and read_staging_slice is offered for them.
 */
export function boundReviewDiff(currentWave: string, cumulative: string, max = REVIEW_INLINE_DIFF_MAX_BYTES): {
  current: string
  prior: string
  truncatedFiles: string[]
  currentBytes: number
  currentTooLarge: boolean
} {
  const currentBytes = bytesOf(currentWave)
  if (currentBytes > max) return { current: '', prior: '', truncatedFiles: splitDiff(cumulative).map(section => section.path), currentBytes, currentTooLarge: true }
  let room = max - currentBytes
  const kept: string[] = []
  const truncatedFiles: string[] = []
  for (const section of splitDiff(cumulative)) {
    const size = bytesOf(section.text)
    if (size <= room) {
      kept.push(section.text)
      room -= size
    } else {
      truncatedFiles.push(section.path)
    }
  }
  return { current: currentWave, prior: kept.join(''), truncatedFiles, currentBytes, currentTooLarge: false }
}

export function buildOpusReviewerPrompt(input: ReviewerPromptInput): ReviewerPrompt {
  const bounded = boundReviewDiff(input.current_wave_diff, input.cumulative_diff, input.max_inline_bytes ?? REVIEW_INLINE_DIFF_MAX_BYTES)
  const lessons = lessonsBlock(input.lessons)
  const dispositions = fixDispositionsBlock(input.fix_dispositions)
  const devopsScope = isDevOpsOrGitHubScope([...input.mission.scope, ...input.wave.tasks.flatMap(task => task.edit_targets)], input.mission.goal)
  const staticPart = [
    `MISSION: ${missionJson(input.mission)}`,
    `OUTCOME_ANCHOR: ${canonicalJson(input.anchor)}`,
    ...(lessons === '' ? [] : [lessons.trimEnd()]),
    ...(devopsScope ? [GITHUB_DEVOPS.trimEnd()] : []),
    ...(dispositions === '' ? [] : [dispositions.trimEnd()]),
  ].join('\n')
  const scope = canonicalJson({
    wave: input.wave.wave_number,
    review_cycle: input.wave.review_cycle,
    required_ids: input.wave.required_ids,
    ...(input.wave.active_wave_outcomes === undefined ? {} : { active_wave_outcomes: input.wave.active_wave_outcomes }),
    ...(input.wave.deferred_future_outcomes === undefined ? {} : { deferred_future_outcomes: input.wave.deferred_future_outcomes }),
    tasks: input.wave.tasks.map(task => ({
      task_id: task.task_id,
      title: task.title,
      edit_targets: task.edit_targets,
      satisfies_outcomes: task.satisfies_outcomes,
      produces_proofs: task.produces_proofs,
      task_mode: taskModeOf(task),
      ...(task.test_seam === undefined ? {} : { test_seam: task.test_seam }),
    })),
  })
  const michelin = [...reviewSpecLines(input.wave.tasks, input.worker_assumptions), ...reviewAdvisoryLines(input.wave.tasks, input.advisories)]
  const proofs = input.proofs
    .map(proof => `<proof id="${proof.id}" type="${proof.type}" exit_code="${proof.exit_code === null ? 'not-run' : proof.exit_code}" log="${proof.log}">\n$ ${proof.cmd}\n${proof.excerpt}\n</proof>`)
    .join('\n')
  const truncatedNote =
    bounded.truncatedFiles.length === 0
      ? ''
      : `\nDIFF_TRUNCATED: prior-wave changes to these files did not fit inline; read them with read_staging_slice: ${bounded.truncatedFiles.join(', ')}`
  const deferred = input.wave.deferred_future_outcomes ?? []
  const dynamic = [
    `WAVE_SCOPE: ${scope}`,
    ...michelin,
    ...(deferred.length === 0 ? [] : [`DEFERRED_OUTCOMES: ${deferred.join(', ')} are delivered by later waves and are not judged in this wave; give them no row (a DEFERRED or PENDING row is ignored). Judge every required id.`]),
    ...(input.wave.seam_deferred === undefined ? [] : [`SEAM_DEFERRED: a declared seam's consumer (${input.wave.seam_deferred.files.join(', ')}) is updated in wave ${input.wave.seam_deferred.wave}; until then it may not match this wave's change. Do not fail this wave for that mismatch; judge the rest.`]),
    ...(input.verify_evidence === undefined || input.verify_evidence === '' ? [] : [`SUPERVISOR_VERIFY: ${input.verify_evidence}`]),
    ...scopeExtensionLines(input.wave.scope_extensions),
    ...(touchesLedger(input.current_wave_diff) || touchesLedger(input.cumulative_diff) ? [ENGINE_WRITTEN_LEDGER_NOTE] : []),
    `PROOF_LOGS:\n${proofs === '' ? '(no automated proof is due in this wave)' : proofs}`,
    ...(input.workflow_audit === undefined || input.workflow_audit === '' ? [] : [`${input.workflow_audit}\n(the supervisor fails the wave on BLOCK lines itself; weigh warn lines on the standards axis)`]),
    `CURRENT_WAVE_DIFF (git diff ${input.wave_base_head}...${input.staging_branch}):\n${bounded.current === '' ? '(empty)\n' : bounded.current}`,
    `CUMULATIVE_DIFF (git diff ${input.base_commit}...${input.staging_branch}):${truncatedNote}\n${bounded.prior === '' ? '(empty)\n' : bounded.prior}`,
  ].join('\n')
  return {
    ...built('opus_reviewer', `${staticPart}\n${dynamic}`),
    current_wave_diff_bytes: bounded.currentBytes,
    current_wave_too_large: bounded.currentTooLarge,
    diff_truncated: bounded.truncatedFiles.length > 0,
    truncated_files: bounded.truncatedFiles,
  }
}

/**
 * The free-read list: exactly what turn 1 injected (loadInjectedFiles), `path:start-end` for a
 * window or slice, the bare path for a whole file. v0.1.18: it used to be rebuilt from the packet,
 * which left out the ranged read-only refs and signature windows on a sliced target (metered twice)
 * and listed every unsliced edit target whole, injected or not (an inherited repair scope read free).
 */
export function preInjectedOf(files: readonly InjectedFile[]): string[] {
  return files.map(file => (file.lines === undefined ? file.path : `${file.path}:${file.lines.start}-${file.lines.end}`))
}

// ---------------------------------------------------------------------------------------------
// FEAT-24: the one bounded schema-repair re-ask

/** A reviewer whose packet misses required ids or has malformed rows is asked again at most this often. */
export const REVIEW_REPAIR_MAX_ASKS = 1
/** The `<SCHEMA_REPAIR>` block's byte cap: ids and field errors are cut to fit, never the instruction. */
export const REVIEW_REPAIR_MAX_BYTES = 1_200

/** What the repair names: the ids with no valid row, the malformed rows, and other field errors. */
export type ReviewRepairFacts = { missing: readonly string[]; malformed: readonly string[]; errors: readonly string[] }

/** `missing: INV-1 · malformed: OC-2 · fields: $.summary ...`: the repair's one-line cause, for logs and reasons. */
export function reviewRepairCause(facts: ReviewRepairFacts, max = 300): string {
  const parts = [
    facts.missing.length > 0 ? `missing: ${facts.missing.join(', ')}` : '',
    facts.malformed.length > 0 ? `malformed: ${facts.malformed.join(', ')}` : '',
    facts.errors.length > 0 ? `fields: ${facts.errors.slice(0, 3).join('; ')}` : '',
  ].filter(part => part !== '')
  const text = (parts.length === 0 ? 'no JSON packet' : parts.join(' · ')).replace(/[\x00-\x1f\x7f]/g, ' ')
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** FIX-LIVE-1b: one id line of the `<SCHEMA_REPAIR>` block is at most this many characters. */
const REVIEW_REPAIR_LINE_MAX = 240

/**
 * The reviewer's prompt for its one schema-repair turn (FEAT-24): the same system prompt and
 * user message (so the cached prefix is reused), then a `<SCHEMA_REPAIR>` block naming the exact
 * missing and malformed anchor ids. It asks only for rows for those ids (plus any field named as
 * broken); FIX-LIVE-1: a repair only fills gaps, so rows for any other id are ignored. FIX-LIVE-1b:
 * no id is dropped silently: the ids wrap across lines within REVIEW_REPAIR_MAX_BYTES, and ids that
 * still do not fit are counted on an explicit last line (the merge accepts their rows all the same).
 */
export function buildReviewRepairPrompt(prompt: BuiltPrompt, facts: ReviewRepairFacts): BuiltPrompt {
  const clean = (text: string) => text.replace(/[<>\x00-\x1f\x7f]/g, ' ')
  // v0.1.17 live (run 16 re-run): a first answer with no JSON object has nothing to patch; asked for
  // rows only, the repair sent no verdict, fixes or summary. Ask for the whole packet instead.
  if (facts.errors.some(error => error.startsWith('$: expected a JSON object'))) {
    const whole = [
      '<SCHEMA_REPAIR>',
      'Your answer held no JSON review packet. Reply with the complete review packet as exactly one JSON object, in the shape the review instructions above give: verdict, spec_verdict, standards_verdict, fixes, summary and the outcome_matrix, invariant_matrix and proof_matrix rows for every required id. Prose outside it is ignored.',
      '</SCHEMA_REPAIR>',
    ]
    return { ...prompt, userMessage: `${prompt.userMessage}\n${whole.join('\n')}\n` }
  }
  const head = [
    '<SCHEMA_REPAIR>',
    'Your review packet could not be validated. Reply with exactly one JSON object holding rows only for the ids listed as missing or malformed below, each in the table of its id prefix (outcome_matrix, invariant_matrix, proof_matrix) as {"id","status":"PASS|FAIL|UNPROVEN","evidence"}.',
    'Rows for ids not listed are ignored, unless a last line says more ids did not fit. Add any other field below only if it is listed as broken; any other field is ignored.',
  ]
  const ids = [...facts.missing.map(id => ['missing', clean(id)] as const), ...facts.malformed.map(id => ['malformed', clean(id)] as const)]
  const cut = (line: string) => (line.length > REVIEW_REPAIR_LINE_MAX ? `${line.slice(0, REVIEW_REPAIR_LINE_MAX - 1)}…` : line)
  const idLines = (count: number): string[] => {
    const lines: string[] = []
    for (const label of ['missing', 'malformed'] as const) {
      if (!ids.some(([kind]) => kind === label)) lines.push(`${label}: none`)
      let line = ''
      for (const [, id] of ids.slice(0, count).filter(([kind]) => kind === label)) {
        const next = line === '' ? `${label}: ${id}` : `${line}, ${id}`
        if (line === '' || next.length <= REVIEW_REPAIR_LINE_MAX) line = next
        else {
          lines.push(cut(line))
          line = `${label} (cont.): ${id}`
        }
      }
      if (line !== '') lines.push(cut(line))
    }
    if (count < ids.length) lines.push(`and ${ids.length - count} more not listed: send a row for every required id (rows for ids that already stand are ignored)`)
    return lines
  }
  const fits = (lines: readonly string[]) =>
    Buffer.byteLength(`${head.join('\n')}\n${lines.map(line => `${line}\n`).join('')}</SCHEMA_REPAIR>\n`, 'utf8') <= REVIEW_REPAIR_MAX_BYTES
  let count = ids.length
  while (count > 0 && !fits(idLines(count))) count--
  const lines = idLines(count)
  for (const error of facts.errors.slice(0, 6).map(clean)) {
    const line = cut(`field: ${error}`)
    if (!fits([...lines, line])) break
    lines.push(line)
  }
  return { ...prompt, userMessage: `${prompt.userMessage}\n${head.join('\n')}\n${lines.map(line => `${line}\n`).join('')}</SCHEMA_REPAIR>\n` }
}

// ---------------------------------------------------------------------------------------------
// v0.1.16 bounded in-worktree gate repair (`<workerId>-gatefix`)

/** At most one gate-repair pass per task, of at most this many turns. */
export const GATE_REPAIR_MAX_PASSES = 1
export const GATE_REPAIR_MAX_TURNS = 4
/** The `<GATE_REPAIR>` block's byte cap: the failure and the checks are cut to fit, never the instruction. */
export const GATE_REPAIR_MAX_BYTES = 2_400

/** What a gate-repair pass is handed: the exact structured gate failure and the task's checks. */
export type GateRepairFacts = {
  task_id: string
  /** `SURVIVING_MUTANT`, `BASE_REGRESSION_BROKEN`, `WORKFLOW_AUDIT_FAILED`, ... */
  code: string
  /** The gate's full one-line reason (mutant `file:line operator` pairs, broken base tests, DEVOPS lines). */
  failure: string
  verify_cmd: string
  /** The task's OC-* assertions and the mission's acceptance checks. */
  checks: readonly string[]
  /** FIX-LIVE-4b: the extra files this one pass may edit because an inherited seam check failed. */
  scope?: { files: readonly string[]; check: string; from: string }
  /** v0.1.18: existing test files a later task owns that this pass now edits (this task's change flips them). */
  hoisted?: readonly { file: string; owner: string }[]
  /** v0.1.18: the continuation added edit_slices windows (undefined: unknown, the v0.1.17 wording). */
  windows_added?: boolean
}

/**
 * The worker's one gate-repair turn (v0.1.16): the same system prompt and user message (so the
 * cached prefix is reused), then a `<GATE_REPAIR>` block with the exact gate failure and the
 * task's checks. The worktree already holds the worker's edits; it fixes code and tests in place
 * and re-runs run_verify, and the full post-turn gate pipeline runs again.
 */
export function buildGateRepairPrompt(prompt: BuiltPrompt, facts: GateRepairFacts): BuiltPrompt {
  // The failure is quoted exactly (a mutant label like `<-><=` keeps its operators); only a forged
  // GATE_REPAIR tag and control characters are neutralized.
  const clean = (text: string) => text.replace(/<\/?\s*GATE_REPAIR/gi, '[gate-repair').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
  const head = [
    '<GATE_REPAIR>',
    facts.code === 'WORKER_TURN_LIMIT'
      ? `Your previous pass for ${clean(facts.task_id)} ran out of turns before it reported DONE, and \`${clean(facts.verify_cmd)}\` does not pass yet (failure below). Your edits are still in this worktree: do not redo them; finish the task${facts.windows_added === false ? '' : ' (the failing tests are now inside your edit_slices)'}, keep every check below true, then call run_verify on the final bytes and report DONE.`
      : facts.code === 'WORKER_DOWNSTREAM_TESTS'
        ? `Your previous pass for ${clean(facts.task_id)} stopped because \`${clean(facts.verify_cmd)}\` fails in an existing test file a later task was planned to edit (failure below). Your edits are still in this worktree: do not redo them; finish the task, keep every check below true, then call run_verify on the final bytes and report DONE.`
      : facts.code === 'WORKER_OUTSIDE_SLICES'
        ? `Your previous pass for ${clean(facts.task_id)} reported FAILED because \`${clean(facts.verify_cmd)}\` fails in tests that were outside your edit_slices (failure below). Those tests are now inside your edit_slices. Your edits are still in this worktree: do not redo them; finish the task, update those tests only where the contract changes the behaviour they assert, keep every check below true, then call run_verify on the final bytes and report DONE.`
        : `Your edits for ${clean(facts.task_id)} passed \`${clean(facts.verify_cmd)}\` but a mechanical gate rejected them (${clean(facts.code)}). Your edits are still in this worktree: read them, fix the code and tests so the gate passes, keep every check below true, then call run_verify on the final bytes and report DONE.`,
    'Do not weaken, skip or focus tests, and do not edit outside your edit targets. The full gate pipeline runs again; a second failure fails the task.',
  ]
  if (facts.hoisted !== undefined && facts.hoisted.length > 0) {
    const files = facts.hoisted.map(item => `${clean(item.file)} (planned for ${clean(item.owner)})`).join(', ')
    head.push(`Your change makes existing tests in ${files} fail; those files are now your edit targets for this pass. Update only the assertions your change flips, to what the checks below require; leave every other test in them as it is. If the checks do not change what such a test asserts, the test is right: fix your code instead. Never delete or skip a test.`)
  }
  if (facts.scope !== undefined) {
    const files = facts.scope.files.map(clean).join(', ')
    head.push(`This repair may also edit ${files}: the inherited check ${clean(facts.scope.check)} (deferred to ${clean(facts.task_id)} by ${clean(facts.scope.from)}) failed here. A surviving model mutant on an upstream line may be a redundant guard no model can kill: drop it without changing behaviour (every gate runs again) and strengthen the model's initial states; usually both are needed. Never lower the row's tier, weaken the model or edit tests to pass; the reviewer sees the whole diff.`)
  }
  const lines = [`failure: ${clean(facts.failure)}`, ...facts.checks.map(check => `check: ${clean(check)}`)]
  let body = ''
  for (const line of lines) {
    const next = `${body}${line.length > 700 ? `${line.slice(0, 699)}…` : line}\n`
    if (Buffer.byteLength(`${head.join('\n')}\n${next}</GATE_REPAIR>\n`, 'utf8') > GATE_REPAIR_MAX_BYTES) break
    body = next
  }
  // A gate-repair pass always runs at high effort, whatever its task's door type.
  const effort = prompt.role === 'sonnet_coder' ? workerEffortOf({}, true) : prompt.effort
  return { ...prompt, effort, userMessage: `${prompt.userMessage}\n${head.join('\n')}\n${body}</GATE_REPAIR>\n` }
}

// ---------------------------------------------------------------------------------------------
// v0.2 E11.2 (#35) in-task handoff (`<first run>-handoff<n>`)

/**
 * The fresh session that continues a task after its previous session reached the context soft cap:
 * the same system prompt and user message (so the cached prefix is reused), then the capped
 * `<HANDOFF>` note (supervisor/exec/handoff.ts) as the last part of its turn-1 message.
 */
export function buildHandoffPrompt(prompt: BuiltPrompt, note: Pick<HandoffNote, 'text'>): BuiltPrompt {
  return { ...prompt, userMessage: `${prompt.userMessage}\n${note.text}` }
}
