// v0.1.16 Michelin: the $0 plan check run on orch-w1's task list before any worker spawns. It holds
// every task that carries a spec_card to the card rules; a legacy plan (no task has a card) passes
// unchanged. planCheckTask is the per-task subset SpawnGate runs (everything but DROPPED_LITERAL,
// which needs the whole plan).
// v0.2 E10.1 (#24): the rules themselves (ids, checks, messages, prompt text) live in gates/rules.ts;
// this module runs them over a plan. An advisory rule's finding never refuses (planCheckAdvisories).
import { literalCandidatesOf, nearMissOf } from './agent-lint'
import { extractLiterals } from './plan-prep'
import { DROPPED_LITERAL_RULE, PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR, PLAN_CHECK_DROPPED_LITERAL, PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, PLAN_CHECK_MISSING_BOUNDARIES, PLAN_CHECK_MISSING_SEAM, PLAN_CHECK_ONE_WAY_NEEDS_CHECK, cardFindings, evaluateRule, isBlocking } from './gates/rules'
import type { PlanCheckContext, PlanCheckTask, RuleKind } from './gates/rules'

export {
  PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR,
  PLAN_CHECK_DROPPED_LITERAL,
  PLAN_CHECK_INCOMPLETE_ERROR_PARTITION,
  PLAN_CHECK_MISSING_BOUNDARIES,
  PLAN_CHECK_MISSING_SEAM,
  PLAN_CHECK_ONE_WAY_NEEDS_CHECK,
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
  | typeof PLAN_CHECK_MISSING_BOUNDARIES
  | typeof PLAN_CHECK_INCOMPLETE_ERROR_PARTITION
  | typeof PLAN_CHECK_MISSING_SEAM
  | typeof PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR
  | typeof PLAN_CHECK_ONE_WAY_NEEDS_CHECK

export type PlanIssue = { code: PlanCheckCode; message: string; task_id?: string }
/** F8: a plan-wide finding that never blocks; plan_waves returns it beside the written plan. */
export const PLAN_CHECK_SPRAYED_LITERALS = 'PLAN_CHECK_SPRAYED_LITERALS'
export type PlanWarning = { code: typeof PLAN_CHECK_SPRAYED_LITERALS; message: string }
export type PlanCheckInput = { tasks: PlanCheckTask[]; missionLiterals: string[] } & Omit<PlanCheckContext, 'tasks'>

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

type KindedIssue = PlanIssue & { kind: RuleKind }
const issueOf = ({ kind, ...issue }: KindedIssue): PlanIssue => issue

/** Every spec-card rule's finding on one task, invariant or advisory. */
function cardIssues(task: PlanCheckTask, ctx: PlanCheckContext): KindedIssue[] {
  return cardFindings({ task, ctx }).map(finding => ({ code: finding.id as PlanCheckCode, task_id: finding.task_id, message: finding.message, kind: finding.kind }))
}

/**
 * F3 + F8: >= SPRAY_MIN literals each in the spec_card of >= SPRAY_MIN tasks looks like a copied list,
 * not per-task literals (agent-lint fails each one a task's own files never contain). Tasks may
 * genuinely share literals, so it is a warning, never a refusal.
 */
const SPRAY_MIN = 3

function sprayedLiterals(tasks: readonly PlanCheckTask[]): PlanWarning | undefined {
  const cards = tasks.filter(task => task.spec_card !== undefined).map(task => ({ id: task.task_id, literals: new Set(list(task.spec_card?.verbatim_literals)) }))
  const all = [...new Set(cards.flatMap(card => [...card.literals]))]
  const shared = all.filter(literal => cards.filter(card => card.literals.has(literal)).length >= SPRAY_MIN)
  if (shared.length < SPRAY_MIN) return undefined
  const ids = cards.filter(card => shared.some(literal => card.literals.has(literal))).map(card => card.id)
  const named = `${shared.slice(0, 5).map(item => JSON.stringify(item)).join(', ')}${shared.length > 5 ? ` (+${shared.length - 5})` : ''}`
  return { code: PLAN_CHECK_SPRAYED_LITERALS, message: `${shared.length} literals (${named}) are each in the spec_card.verbatim_literals of ${SPRAY_MIN} or more tasks (${ids.join(', ')}); keep in each task's verbatim_literals only the literals its own edit_targets must contain (agent-lint fails a task whose files lack one)` }
}

/** F8: the non-blocking plan-wide warnings (literal spray); none for a plan with no spec_card. */
export function planCheckWarnings(input: Pick<PlanCheckInput, 'tasks'> & Partial<PlanCheckInput>): PlanWarning[] {
  const sprayed = sprayedLiterals(input.tasks)
  return sprayed === undefined ? [] : [sprayed]
}

/** The per-task card checks (all but DROPPED_LITERAL) whose rule is an invariant; a task without a spec_card has none. */
export function planCheckTask(task: PlanCheckTask, ctx: PlanCheckContext = {}): PlanIssue[] {
  return cardIssues(task, ctx).filter(isBlocking).map(issueOf)
}

/** Every card and literal finding, invariant or advisory, in report order. */
function planFindings(input: PlanCheckInput): KindedIssue[] {
  const carded = input.tasks.filter(task => task.spec_card !== undefined)
  if (carded.length === 0) return []
  const { missionLiterals: _literals, ...rest } = input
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
  for (const literal of [...new Set(input.missionLiterals)]) {
    const finding = evaluateRule(DROPPED_LITERAL_RULE, { literal, carried, nearMissOf: nearMiss })
    if (finding !== undefined) out.push({ code: PLAN_CHECK_DROPPED_LITERAL, message: finding.message, kind: finding.kind })
  }
  return out
}

/** Every blocking plan issue: per-task card checks, then mission literals no task carries verbatim (warnings: planCheckWarnings). */
export function planCheck(input: PlanCheckInput): PlanIssue[] {
  return planFindings(input).filter(isBlocking).map(issueOf)
}

/** D4: the findings of rules the registry marks advisory; they are reported and never refuse a plan. */
export function planCheckAdvisories(input: PlanCheckInput): PlanIssue[] {
  return planFindings(input).filter(issue => !isBlocking(issue)).map(issueOf)
}
