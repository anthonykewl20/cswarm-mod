// v0.1.16 Michelin: the $0 plan check run on orch-w1's task list before any worker spawns. It holds
// every task that carries a spec_card to the card rules; a legacy plan (no task has a card) passes
// unchanged. planCheckTask is the per-task subset SpawnGate runs (everything but DROPPED_LITERAL,
// which needs the whole plan).
// v0.2 E10.1 (#24): the rules themselves (ids, checks, messages, prompt text) live in gates/rules.ts;
// this module runs them over a plan. An advisory rule's finding never refuses (planCheckAdvisories).
// v0.2 E7.9 (#69, audit F26): the seam check runs on the dependency graph, never on wave placement.
// A seam is a source file shared with a task in the depends_on closure, or a 1-hop import of a file
// such a task edits. Packing follows measured spec-card bytes, so a wave-based seam let a new
// seam_contract re-pack the plan and raise a new refusal; a context's `waveOf` is dropped here.
import { literalCandidatesOf, nearMissOf } from './agent-lint'
import { extractLiterals } from './plan-prep'
import { DROPPED_HEURISTIC_LITERAL_RULE, DROPPED_LITERAL_RULE, PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR, PLAN_CHECK_DROPPED_HEURISTIC_LITERAL, PLAN_CHECK_DROPPED_LITERAL, PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, PLAN_CHECK_MISSING_BOUNDARIES, PLAN_CHECK_MISSING_SEAM, PLAN_CHECK_ONE_WAY_NEEDS_CHECK, PLAN_CHECK_SPRAYED_LITERALS, SPRAYED_LITERALS_RULE, cardFindings, evaluateRule, isBlocking } from './gates/rules'
import type { PlanCheckContext, PlanCheckTask, RuleKind } from './gates/rules'

export {
  PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR,
  PLAN_CHECK_DROPPED_HEURISTIC_LITERAL,
  PLAN_CHECK_DROPPED_LITERAL,
  PLAN_CHECK_INCOMPLETE_ERROR_PARTITION,
  PLAN_CHECK_MISSING_BOUNDARIES,
  PLAN_CHECK_MISSING_SEAM,
  PLAN_CHECK_ONE_WAY_NEEDS_CHECK,
  PLAN_CHECK_SPRAYED_LITERALS,
  SLICE_WINDOW_ADVICE,
  SLICE_WINDOW_FILE_MIN_TOKENS,
  SLICE_WINDOW_MAX_LINES,
  SLICE_WINDOW_MAX_TOKENS,
  SLICE_WINDOW_TOO_WIDE,
  THRESHOLD_LOGIC,
  containsVerbatim,
  sliceWindowTooWideMessage,
  tooWideSliceWindows,
} from './gates/rules'
export type { PlanCheckContext, PlanCheckTask, SliceWindowFact } from './gates/rules'

export type PlanCheckCode =
  | typeof PLAN_CHECK_DROPPED_LITERAL
  | typeof PLAN_CHECK_DROPPED_HEURISTIC_LITERAL
  | typeof PLAN_CHECK_MISSING_BOUNDARIES
  | typeof PLAN_CHECK_INCOMPLETE_ERROR_PARTITION
  | typeof PLAN_CHECK_MISSING_SEAM
  | typeof PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR
  | typeof PLAN_CHECK_ONE_WAY_NEEDS_CHECK
  | typeof PLAN_CHECK_SPRAYED_LITERALS

export type PlanIssue = { code: PlanCheckCode; message: string; task_id?: string }
/** F8 + D4: a finding that never blocks (literal spray, or a rule the registry marks advisory); plan_waves returns it beside the written plan. */
export type PlanWarning = { code: PlanCheckCode; message: string; task_id?: string }
/**
 * `missionLiterals` are the literals the mission quotes (a dropped one refuses); `heuristicLiterals`
 * (v0.2 E10.7, #30) are the ones guessed from unquoted prose or the ticket context (a dropped one is
 * an advisory). A literal in both is held as a mission literal.
 */
export type PlanCheckInput = { tasks: PlanCheckTask[]; missionLiterals: string[]; heuristicLiterals?: string[] } & Omit<PlanCheckContext, 'tasks' | 'waveOf'>
/** What the plan check reads of a plan and its repo: everything but wave placement (#69). */
export type DagPlanCheckContext = Omit<PlanCheckContext, 'waveOf'>

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

type KindedIssue = PlanIssue & { kind: RuleKind }
const issueOf = ({ kind, ...issue }: KindedIssue): PlanIssue => issue

/** #69: the context without wave placement, so the seam rule reads the depends_on graph only (even from an untyped caller). */
function onGraph(ctx: PlanCheckContext): DagPlanCheckContext {
  const { waveOf: _placement, ...rest } = ctx
  return rest
}

/** Every spec-card rule's finding on one task, invariant or advisory. */
function cardIssues(task: PlanCheckTask, ctx: PlanCheckContext): KindedIssue[] {
  return cardFindings({ task, ctx: onGraph(ctx) }).map(finding => ({ code: finding.id as PlanCheckCode, task_id: finding.task_id, message: finding.message, kind: finding.kind }))
}

/** F3 + F8: the literal-spray finding (SPRAYED_LITERALS_RULE, an advisory) over a plan's carded tasks. */
function sprayedIssue(tasks: readonly PlanCheckTask[]): KindedIssue | undefined {
  const cards = tasks.filter(task => task.spec_card !== undefined).map(task => ({ id: task.task_id, literals: new Set(list(task.spec_card?.verbatim_literals)) }))
  const finding = evaluateRule(SPRAYED_LITERALS_RULE, { cards })
  return finding === undefined ? undefined : { code: PLAN_CHECK_SPRAYED_LITERALS, message: finding.message, kind: finding.kind }
}

/** F8: the non-blocking plan-wide warnings (literal spray while its rule is advisory); none for a plan with no spec_card. */
export function planCheckWarnings(input: Pick<PlanCheckInput, 'tasks'> & Partial<PlanCheckInput>): PlanWarning[] {
  const sprayed = sprayedIssue(input.tasks)
  return sprayed === undefined || isBlocking(sprayed) ? [] : [issueOf(sprayed)]
}

/** The per-task card checks (all but DROPPED_LITERAL) whose rule is an invariant; a task without a spec_card has none. */
export function planCheckTask(task: PlanCheckTask, ctx: DagPlanCheckContext = {}): PlanIssue[] {
  return cardIssues(task, ctx).filter(isBlocking).map(issueOf)
}

/** Every card and literal finding, invariant or advisory, in report order. */
function planFindings(input: PlanCheckInput): KindedIssue[] {
  const carded = input.tasks.filter(task => task.spec_card !== undefined)
  if (carded.length === 0) return []
  const { missionLiterals: _literals, heuristicLiterals: _guessed, ...rest } = input
  const ctx: PlanCheckContext = { ...rest, tasks: input.tasks }
  const out: KindedIssue[] = input.tasks.flatMap(task => cardIssues(task, ctx))

  const carried = input.tasks.flatMap(task => [...list(task.spec_card?.verbatim_literals), typeof task.contract === 'string' ? task.contract : ''])
  let candidates: Set<string> | undefined
  const nearMiss = (literal: string): string | undefined => {
    if (candidates === undefined) {
      candidates = new Set<string>()
      for (const text of carried) {
        for (const value of extractLiterals(text)) candidates.add(value)
        literalCandidatesOf(text, candidates)
      }
      for (const task of input.tasks) for (const value of list(task.spec_card?.verbatim_literals)) candidates.add(value)
    }
    return nearMissOf(literal, candidates)
  }
  const required = new Set(input.missionLiterals)
  for (const literal of required) {
    const finding = evaluateRule(DROPPED_LITERAL_RULE, { literal, carried, nearMissOf: nearMiss })
    if (finding !== undefined) out.push({ code: PLAN_CHECK_DROPPED_LITERAL, message: finding.message, kind: finding.kind })
  }
  for (const literal of new Set((input.heuristicLiterals ?? []).filter(item => !required.has(item)))) {
    const finding = evaluateRule(DROPPED_HEURISTIC_LITERAL_RULE, { literal, carried, nearMissOf: nearMiss })
    if (finding !== undefined) out.push({ code: PLAN_CHECK_DROPPED_HEURISTIC_LITERAL, message: finding.message, kind: finding.kind })
  }
  return out
}

/** Every blocking plan issue: per-task card checks, then mission literals no task carries verbatim (warnings: planCheckWarnings). */
export function planCheck(input: PlanCheckInput): PlanIssue[] {
  const sprayed = sprayedIssue(input.tasks)
  return [...planFindings(input), ...(sprayed === undefined ? [] : [sprayed])].filter(isBlocking).map(issueOf)
}

/** D4: the card and literal findings of rules the registry marks advisory; reported, never refused (literal spray: planCheckWarnings). */
export function planCheckAdvisories(input: PlanCheckInput): PlanIssue[] {
  return planFindings(input).filter(issue => !isBlocking(issue)).map(issueOf)
}
