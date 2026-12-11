// v0.1.16 Michelin: the $0 plan check run on orch-w1's task list before any worker spawns. It holds
// every task that carries a spec_card to the card rules; a legacy plan (no task has a card) passes
// unchanged. planCheckTask is the per-task subset SpawnGate runs (everything but DROPPED_LITERAL,
// which needs the whole plan).
import { normalizeRepoPath } from '../shared/canonical'
import type { TaskPacket } from '../shared/schemas'
import { literalCandidatesOf, nearMissOf } from './agent-lint'
import { isTestFilePath } from './anti-slack'
import { classifyOneWayPath } from './one-way-proof'
import { extractLiterals, oneWaySignalsOf } from './plan-prep'

export const PLAN_CHECK_DROPPED_LITERAL = 'PLAN_CHECK_DROPPED_LITERAL'
export const PLAN_CHECK_MISSING_BOUNDARIES = 'PLAN_CHECK_MISSING_BOUNDARIES'
export const PLAN_CHECK_INCOMPLETE_ERROR_PARTITION = 'PLAN_CHECK_INCOMPLETE_ERROR_PARTITION'
export const PLAN_CHECK_MISSING_SEAM = 'PLAN_CHECK_MISSING_SEAM'
export const PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR = 'PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'
export const PLAN_CHECK_ONE_WAY_NEEDS_CHECK = 'PLAN_CHECK_ONE_WAY_NEEDS_CHECK'

export type PlanCheckCode =
  | typeof PLAN_CHECK_DROPPED_LITERAL
  | typeof PLAN_CHECK_MISSING_BOUNDARIES
  | typeof PLAN_CHECK_INCOMPLETE_ERROR_PARTITION
  | typeof PLAN_CHECK_MISSING_SEAM
  | typeof PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR
  | typeof PLAN_CHECK_ONE_WAY_NEEDS_CHECK

export type PlanCheckTask = Pick<TaskPacket, 'task_id' | 'contract' | 'edit_targets' | 'read_only_refs' | 'depends_on' | 'spec_card'> & { produces_proofs?: readonly string[] }
export type PlanIssue = { code: PlanCheckCode; message: string; task_id?: string }
export type PlanCheckContext = {
  /** The whole plan, so depends_on can be resolved; absent means no seam check. */
  tasks?: readonly PlanCheckTask[]
  /** One-way signals of a path; default: oneWaySignalsOf(path, '') (path only). */
  oneWaySignals?: (path: string) => string[]
}
export type PlanCheckInput = { tasks: PlanCheckTask[]; missionLiterals: string[]; oneWaySignals?: (path: string) => string[] }

/** Threshold logic in prose or code: comparison operators and bound words. */
export const THRESHOLD_LOGIC = />=|<=|≥|≤|\bat (?:least|most)\b|\b(?:more|less|fewer|greater|higher|lower) than\b|\bthresholds?\b|\blimit(?:s|ed)?\b|\bexceed(?:s|ed|ing)?\b|\bminimum\b|\bmaximum\b|\bup to\b/i

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

/** A repo path without its `:start-end` range, canonical when possible. */
function filePathOf(ref: string): string {
  const parsed = normalizeRepoPath(ref, { allowLineRange: true, allowGlobs: false })
  return parsed.ok ? parsed.filePath : ref.replace(/:\d+(?:-\d+)?$/, '')
}

const EDGE = /[A-Za-z0-9_-]/

/** `literal` occurs in `text` with no word character, `_` or `-` glued to either end. */
export function containsVerbatim(text: string, literal: string): boolean {
  if (literal === '') return false
  let from = 0
  for (;;) {
    const at = text.indexOf(literal, from)
    if (at === -1) return false
    const before = text[at - 1]
    const after = text[at + literal.length]
    const headGlued = before !== undefined && EDGE.test(before) && EDGE.test(literal[0] as string)
    const tailGlued = after !== undefined && EDGE.test(after) && EDGE.test(literal[literal.length - 1] as string)
    if (!headGlued && !tailGlued) return true
    from = at + 1
  }
}

function cardIssues(task: PlanCheckTask, ctx: PlanCheckContext): PlanIssue[] {
  const card = task.spec_card
  if (card === undefined) return []
  const out: PlanIssue[] = []
  const id = task.task_id

  const prose = [task.contract, card.why, card.data_shape ?? ''].join('\n')
  const threshold = THRESHOLD_LOGIC.exec(prose)
  if (threshold !== null) {
    const rows = Array.isArray(card.boundary_matrix) ? card.boundary_matrix : []
    const on = rows.filter(row => typeof row?.case === 'string' && /^on_point/i.test(row.case.trim())).length
    const off = rows.filter(row => typeof row?.case === 'string' && /^off_point/i.test(row.case.trim())).length
    if (on === 0 || off === 0 || on + off < 2) {
      out.push({ code: PLAN_CHECK_MISSING_BOUNDARIES, task_id: id, message: `${id}: threshold logic (${JSON.stringify(threshold[0])}) needs an on_point/off_point pair in boundary_matrix; has ${on} on_point, ${off} off_point` })
    }
  }

  if (!list(card.error_partition).some(item => /^otherwise:/i.test(item.trim()))) {
    out.push({ code: PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, task_id: id, message: `${id}: error_partition has no "otherwise:" rule for the errors it does not name` })
  }

  if (ctx.tasks !== undefined && card.seam_contract === undefined) {
    const touched = new Set([...list(task.edit_targets), ...list(task.read_only_refs)].map(filePathOf))
    const byId = new Map(ctx.tasks.map(item => [item.task_id, item]))
    for (const upstreamId of list(task.depends_on)) {
      const upstream = byId.get(upstreamId)
      if (upstream === undefined) continue
      const shared = list(upstream.edit_targets).map(filePathOf).filter(path => touched.has(path))
      if (shared.length > 0) {
        out.push({ code: PLAN_CHECK_MISSING_SEAM, task_id: id, message: `${id}: builds on ${upstreamId}'s ${shared.slice(0, 3).join(', ')} but its spec_card has no seam_contract (upstream_files + invariant)` })
        break
      }
    }
  }

  if (card.door_type === 'two_way') {
    const signalsOf = ctx.oneWaySignals ?? ((path: string) => oneWaySignalsOf(path, ''))
    for (const target of list(task.edit_targets)) {
      const signals = signalsOf(filePathOf(target))
      if (signals.length > 0) {
        out.push({ code: PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR, task_id: id, message: `${id}: edits ${target} (${signals.join('+')}) but its spec_card says two_way; mark it one_way` })
        break
      }
    }
  }

  // v0.1.16 P0-3 r3b: a gatefix can only strengthen a test among the targets, so a one-way door
  // with NON-JS targets gets its check here: a test path in edit_targets or a PR-* no other task lists.
  if (card.door_type === 'one_way') {
    const targets = list(task.edit_targets).map(filePathOf)
    const nonJs = targets.filter(path => classifyOneWayPath(path) === 'non-js')
    const others = (ctx.tasks ?? []).filter(item => item.task_id !== id).flatMap(item => list(item.produces_proofs))
    const owned = list(task.produces_proofs).some(proof => /^PR-/.test(proof) && !others.includes(proof))
    if (nonJs.length > 0 && !targets.some(isTestFilePath) && !owned) {
      const files = `${nonJs.slice(0, 3).join(', ')}${nonJs.length > 3 ? ` (+${nonJs.length - 3})` : ''}`
      out.push({ code: PLAN_CHECK_ONE_WAY_NEEDS_CHECK, task_id: id, message: `${id}: one_way edits non-JS ${files} with no check: add a test file that reads ${files} to edit_targets, or a PR-* this task owns` })
    }
  }
  return out
}

/** The per-task card checks (all but DROPPED_LITERAL); a task without a spec_card has none. */
export function planCheckTask(task: PlanCheckTask, ctx: PlanCheckContext = {}): PlanIssue[] {
  return cardIssues(task, ctx)
}

/** Every plan issue: per-task card checks, then mission literals no task carries verbatim. */
export function planCheck(input: PlanCheckInput): PlanIssue[] {
  const carded = input.tasks.filter(task => task.spec_card !== undefined)
  if (carded.length === 0) return []
  const ctx: PlanCheckContext = { tasks: input.tasks, ...(input.oneWaySignals === undefined ? {} : { oneWaySignals: input.oneWaySignals }) }
  const out: PlanIssue[] = input.tasks.flatMap(task => cardIssues(task, ctx))

  const carried = input.tasks.flatMap(task => [...list(task.spec_card?.verbatim_literals), typeof task.contract === 'string' ? task.contract : ''])
  let candidates: Set<string> | undefined
  for (const literal of [...new Set(input.missionLiterals)]) {
    if (literal === '' || carried.some(text => containsVerbatim(text, literal))) continue
    if (candidates === undefined) {
      candidates = new Set<string>()
      for (const text of carried) {
        for (const value of extractLiterals(text)) candidates.add(value)
        literalCandidatesOf(text, candidates)
      }
      for (const task of input.tasks) for (const value of list(task.spec_card?.verbatim_literals)) candidates.add(value)
    }
    const near = nearMissOf(literal, candidates)
    out.push({
      code: PLAN_CHECK_DROPPED_LITERAL,
      message:
        near === undefined
          ? `mission literal ${JSON.stringify(literal)} is in no task's spec_card.verbatim_literals or contract`
          : `mission literal ${JSON.stringify(literal)} is in no task's spec_card.verbatim_literals or contract; ${JSON.stringify(near)} looks like a paraphrase of it`,
    })
  }
  return out
}
