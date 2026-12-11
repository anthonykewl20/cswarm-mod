// v0.1.16 Michelin: the $0 plan check run on orch-w1's task list before any worker spawns. It holds
// every task that carries a spec_card to the card rules; a legacy plan (no task has a card) passes
// unchanged. planCheckTask is the per-task subset SpawnGate runs (everything but DROPPED_LITERAL,
// which needs the whole plan).
import { normalizeRepoPath } from '../shared/canonical'
import type { TaskPacket } from '../shared/schemas'
import { literalCandidatesOf, nearMissOf } from './agent-lint'
import { ARTIFACT_PATH, CODE_FILE, TEST_PATH, extractLiterals, oneWaySignalsOf } from './plan-prep'

export const PLAN_CHECK_DROPPED_LITERAL = 'PLAN_CHECK_DROPPED_LITERAL'
export const PLAN_CHECK_MISSING_BOUNDARIES = 'PLAN_CHECK_MISSING_BOUNDARIES'
export const PLAN_CHECK_INCOMPLETE_ERROR_PARTITION = 'PLAN_CHECK_INCOMPLETE_ERROR_PARTITION'
export const PLAN_CHECK_MISSING_SEAM = 'PLAN_CHECK_MISSING_SEAM'
export const PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR = 'PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'

export type PlanCheckCode =
  | typeof PLAN_CHECK_DROPPED_LITERAL
  | typeof PLAN_CHECK_MISSING_BOUNDARIES
  | typeof PLAN_CHECK_INCOMPLETE_ERROR_PARTITION
  | typeof PLAN_CHECK_MISSING_SEAM
  | typeof PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR

export type PlanCheckTask = Pick<TaskPacket, 'task_id' | 'contract' | 'edit_targets' | 'read_only_refs' | 'depends_on' | 'spec_card'>
export type PlanIssue = { code: PlanCheckCode; message: string; task_id?: string }
export type PlanCheckContext = {
  /** The whole plan, so depends_on can be resolved; absent means no seam check. */
  tasks?: readonly PlanCheckTask[]
  /** One-way signals of a path; default: oneWaySignalsOf(path, '') (path only). */
  oneWaySignals?: (path: string) => string[]
  /** v0.1.16 audit: a file's 1-hop local imports (repoImportsOf); absent means no import-edge seam check. */
  importsOf?: (path: string) => readonly string[]
  /** v0.1.16 audit: a task's wave from the actual packing; absent (or unknown) means the transitive depends_on closure. */
  waveOf?: (taskId: string) => number | undefined
}
export type PlanCheckInput = { tasks: PlanCheckTask[]; missionLiterals: string[] } & Omit<PlanCheckContext, 'tasks'>

/** Threshold logic in prose or code: comparison operators and bound words. */
export const THRESHOLD_LOGIC = />=|<=|≥|≤|\bat (?:least|most)\b|\b(?:more|less|fewer|greater|higher|lower) than\b|\bthresholds?\b|\blimit(?:s|ed)?\b|\bexceed(?:s|ed|ing)?\b|\bminimum\b|\bmaximum\b|\bup to\b/i

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

/**
 * v0.1.16 audit: boundary rows mark their side with `kind` (any case) or an on/off point token
 * anywhere in the row; "on points" / "off points" prose is not a token.
 */
const ON_POINT = /(?<![A-Za-z0-9])on[ _-]?point(?![A-Za-z0-9])/i
const OFF_POINT = /(?<![A-Za-z0-9])off[ _-]?point(?![A-Za-z0-9])/i
const BOUNDARY_HINT = 'mark an on_point row and a different off_point row (kind: "on_point" | "off_point", or on_point/on-point/on point and off_point/off-point/off point anywhere in case/input/expected), or give >= 2 rows with different inputs and different expected outcomes (a passing and a rejected case)'

type BoundaryRow = { case?: unknown; input?: unknown; expected?: unknown; kind?: unknown }
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const norm = (value: unknown): string => text(value).toLowerCase().replace(/\s+/g, ' ').trim()

/**
 * Covered when distinct rows carry the on and the off marker, or (W1-A triage F7, no keyword
 * lexicon) two rows differ in both input and expected outcome. Identical rows count once.
 */
function boundaryCounts(rows: readonly BoundaryRow[]): { on: number; off: number; covered: boolean } {
  const unique = [...new Map(rows.map(row => [JSON.stringify([norm(row.case), norm(row.input), norm(row.expected), norm(row.kind)]), row])).values()]
  const sides = unique.map(row => {
    const kind = norm(row.kind)
    if (kind === 'on_point' || kind === 'off_point') return { on: kind === 'on_point', off: kind === 'off_point' }
    const all = [text(row.case), text(row.input), text(row.expected)].join('\n')
    return { on: ON_POINT.test(all), off: OFF_POINT.test(all) }
  })
  const on = sides.filter(side => side.on).length
  const off = sides.filter(side => side.off).length
  const marked = sides.some((a, i) => a.on && sides.some((b, j) => j !== i && b.off))
  const filled = unique.filter(row => norm(row.input) !== '' && norm(row.expected) !== '')
  const pair = filled.some((a, i) => filled.some((b, j) => j > i && norm(a.input) !== norm(b.input) && norm(a.expected) !== norm(b.expected)))
  return { on, off, covered: marked || pair }
}

/** W1-A triage F1: only source code (code extensions, not tests, not verify/** or .swarm/**) is ever a seam. */
const isSource = (path: string): boolean => CODE_FILE.test(path) && !TEST_PATH.test(path) && !ARTIFACT_PATH.test(path)

/** The transitive depends_on closure of `task` (direct deps first). */
function dependsOnClosure(task: PlanCheckTask, tasks: readonly PlanCheckTask[]): PlanCheckTask[] {
  const byId = new Map(tasks.map(item => [item.task_id, item]))
  const seen = new Set<string>([task.task_id])
  const out: PlanCheckTask[] = []
  const queue = [...list(task.depends_on)]
  while (queue.length > 0) {
    const id = queue.shift() as string
    if (seen.has(id)) continue
    seen.add(id)
    const upstream = byId.get(id)
    if (upstream === undefined) continue
    out.push(upstream)
    queue.push(...list(upstream.depends_on))
  }
  return out
}

/** Tasks in an earlier wave of the actual packing, else the depends_on closure. */
function earlierWaves(task: PlanCheckTask, ctx: PlanCheckContext, tasks: readonly PlanCheckTask[]): PlanCheckTask[] {
  const mine = ctx.waveOf?.(task.task_id)
  if (mine === undefined) return dependsOnClosure(task, tasks)
  return tasks.filter(item => {
    const wave = ctx.waveOf?.(item.task_id)
    return item.task_id !== task.task_id && wave !== undefined && wave < mine
  })
}

/**
 * The first seam a task crosses without a seam_contract (source files only): (b) a depends_on
 * upstream edits a source file it edits or reads, then (a) a source file it edits 1-hop imports a
 * source file an earlier wave edits. Docs, manifests, lockfiles, json/yml never are.
 */
function seamGap(task: PlanCheckTask, ctx: PlanCheckContext, tasks: readonly PlanCheckTask[]): string | undefined {
  const id = task.task_id
  const touched = [...new Set([...list(task.edit_targets), ...list(task.read_only_refs)].map(filePathOf))].filter(isSource)
  for (const item of dependsOnClosure(task, tasks)) {
    const shared = list(item.edit_targets).map(filePathOf).filter(path => isSource(path) && touched.includes(path))
    if (shared.length > 0) return `${id}: builds on ${item.task_id}'s ${shared.slice(0, 3).join(', ')} but its spec_card has no seam_contract (upstream_files + invariant)`
  }
  if (ctx.importsOf === undefined) return undefined
  const editsOf = new Map<string, string>()
  for (const item of earlierWaves(task, ctx, tasks)) for (const path of list(item.edit_targets).map(filePathOf)) if (isSource(path) && !editsOf.has(path)) editsOf.set(path, item.task_id)
  if (editsOf.size === 0) return undefined
  for (const file of list(task.edit_targets).map(filePathOf).filter(isSource)) {
    for (const imported of ctx.importsOf(file)) {
      const owner = editsOf.get(imported)
      if (owner !== undefined) return `${id}: ${file} imports ${imported}, which ${owner} edits in an earlier wave, but its spec_card has no seam_contract (upstream_files + invariant)`
    }
  }
  return undefined
}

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
    const rows: BoundaryRow[] = Array.isArray(card.boundary_matrix) ? (card.boundary_matrix as unknown[]).filter((row): row is BoundaryRow => typeof row === 'object' && row !== null) : []
    const { on, off, covered } = boundaryCounts(rows)
    if (!covered) {
      out.push({ code: PLAN_CHECK_MISSING_BOUNDARIES, task_id: id, message: `${id}: threshold logic (${JSON.stringify(threshold[0])}) needs boundary_matrix rows on both sides: ${BOUNDARY_HINT}; has ${on} on_point, ${off} off_point` })
    }
  }

  if (!list(card.error_partition).some(item => /^otherwise:/i.test(item.trim()))) {
    out.push({ code: PLAN_CHECK_INCOMPLETE_ERROR_PARTITION, task_id: id, message: `${id}: error_partition has no "otherwise:" rule for the errors it does not name` })
  }

  // v0.1.16 audit (P0-1a, W1-A F1): only source code is a seam: a file a depends_on upstream edits,
  // or a 1-hop import of a file an earlier wave edits, listed or not.
  if (ctx.tasks !== undefined && card.seam_contract === undefined) {
    const gap = seamGap(task, ctx, ctx.tasks)
    if (gap !== undefined) out.push({ code: PLAN_CHECK_MISSING_SEAM, task_id: id, message: gap })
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
  const { missionLiterals: _literals, ...rest } = input
  const ctx: PlanCheckContext = { ...rest, tasks: input.tasks }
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
