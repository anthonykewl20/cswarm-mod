// v0.1.16 Michelin: the $0 plan check run on orch-w1's task list before any worker spawns. It holds
// every task that carries a spec_card to the card rules; a legacy plan (no task has a card) passes
// unchanged. planCheckTask is the per-task subset SpawnGate runs (everything but DROPPED_LITERAL,
// which needs the whole plan).
// v0.2 E10.1 (#24): the rules themselves (ids, checks, messages, prompt text) live in gates/rules.ts;
// this module runs them over a plan. An advisory rule's finding never refuses (planCheckAdvisories).
// v0.2 E7.9 (#69, audit F26): the seam rule reads the depends_on graph, never wave placement, so
// callers pass no packing (a seam_contract's bytes re-pack a plan; the verdict must not move).
import { literalCandidatesOf, nearMissOf, nearMissScore } from './agent-lint'
import { extractLiterals } from './plan-prep'
import { DROPPED_HEURISTIC_LITERAL_RULE, DROPPED_LITERAL_RULE, PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR, PLAN_CHECK_DROPPED_HEURISTIC_LITERAL, PLAN_CHECK_DROPPED_LITERAL, PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, PLAN_CHECK_MISSING_BOUNDARIES, PLAN_CHECK_MISSING_SEAM, PLAN_CHECK_ONE_WAY_NEEDS_CHECK, PLAN_CHECK_SPRAYED_LITERALS, SPRAYED_LITERALS_RULE, cardFindings, containsVerbatim, evaluateRule, isBlocking } from './gates/rules'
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
/** #242: plan_waves' warning that the draft board held fields this version does not know (not a plan-check rule); `ids` lists them. */
export const PLAN_DRAFT_FIELDS_DROPPED = 'PLAN_DRAFT_FIELDS_DROPPED'
/**
 * F8 + D4: a finding that never blocks (literal spray, or a rule the registry marks advisory); plan_waves
 * returns it beside the written plan, with the draft's dropped fields (#242: `ids`, the dropped paths).
 */
export type PlanWarning = { code: PlanCheckCode | typeof PLAN_DRAFT_FIELDS_DROPPED; message: string; task_id?: string; ids?: string[] }
/**
 * `missionLiterals` are the literals the mission quotes (a dropped one refuses); `heuristicLiterals`
 * (v0.2 E10.7, #30) are the ones guessed from unquoted prose or the ticket context (a dropped one is
 * an advisory). A literal in both is held as a mission literal.
 */
export type PlanCheckInput = { tasks: PlanCheckTask[]; missionLiterals: string[]; heuristicLiterals?: string[] } & Omit<PlanCheckContext, 'tasks'>

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

type KindedIssue = PlanIssue & { kind: RuleKind }
const issueOf = ({ kind, ...issue }: KindedIssue): PlanIssue => issue

/** Every spec-card rule's finding on one task, invariant or advisory. */
function cardIssues(task: PlanCheckTask, ctx: PlanCheckContext): KindedIssue[] {
  return cardFindings({ task, ctx }).map(finding => ({ code: finding.id as PlanCheckCode, task_id: finding.task_id, message: finding.message, kind: finding.kind }))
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
export function planCheckTask(task: PlanCheckTask, ctx: PlanCheckContext = {}): PlanIssue[] {
  return cardIssues(task, ctx).filter(isBlocking).map(issueOf)
}

/** The texts a plan carries literals in (each card's verbatim_literals and each contract), and their literal-shaped tokens, built once on demand. */
function literalCorpus(tasks: readonly PlanCheckTask[]): { carried: string[]; candidates: () => Set<string> } {
  const carried = tasks.flatMap(task => [...list(task.spec_card?.verbatim_literals), typeof task.contract === 'string' ? task.contract : ''])
  let candidates: Set<string> | undefined
  return {
    carried,
    candidates: () => {
      if (candidates === undefined) {
        candidates = new Set<string>()
        for (const text of carried) {
          for (const value of extractLiterals(text)) candidates.add(value)
          literalCandidatesOf(text, candidates)
        }
        for (const task of tasks) for (const value of list(task.spec_card?.verbatim_literals)) candidates.add(value)
      }
      return candidates
    },
  }
}

/**
 * v0.2 E7.5 (#65): each of `literals` that no task carries verbatim, with every paraphrase of it at
 * the closest near-miss score (two or more is a tie the engine cannot settle). The same corpus and
 * score DROPPED_LITERAL reports its paraphrase from; a plan with no spec_card has none.
 */
export function droppedLiteralParaphrases(tasks: readonly PlanCheckTask[], literals: readonly string[]): { literal: string; nearest: string[] }[] {
  if (!tasks.some(task => task.spec_card !== undefined)) return []
  const corpus = literalCorpus(tasks)
  const out: { literal: string; nearest: string[] }[] = []
  for (const literal of new Set(literals)) {
    if (literal === '' || corpus.carried.some(text => containsVerbatim(text, literal))) continue
    let best = Number.POSITIVE_INFINITY
    let nearest: string[] = []
    for (const candidate of corpus.candidates()) {
      const score = nearMissScore(literal, candidate)
      if (score === undefined || score > best) continue
      if (score < best) [best, nearest] = [score, []]
      nearest.push(candidate)
    }
    out.push({ literal, nearest })
  }
  return out
}

/** Every card and literal finding, invariant or advisory, in report order. */
function planFindings(input: PlanCheckInput): KindedIssue[] {
  const carded = input.tasks.filter(task => task.spec_card !== undefined)
  if (carded.length === 0) return []
  const { missionLiterals: _literals, heuristicLiterals: _guessed, ...rest } = input
  const ctx: PlanCheckContext = { ...rest, tasks: input.tasks }
  const out: KindedIssue[] = input.tasks.flatMap(task => cardIssues(task, ctx))

  const { carried, candidates } = literalCorpus(input.tasks)
  const nearMiss = (literal: string): string | undefined => nearMissOf(literal, candidates())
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
