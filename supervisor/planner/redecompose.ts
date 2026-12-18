// v0.2 E7.7 (#67) · ADaPT re-decomposition of one task, and MUST_SPLIT loop detection (design §3.6,
// retry ladder rung 3 in §3.8; audit F22).
//
// A task that exhausted its retries, or that no longer fits at a new head (the normalizer's `unfit`,
// #65), used to send the whole remaining plan back to the planner (a WAVE_REPLAN). Here the planner
// splits that task only:
//   - the children inherit the parent's dependencies (a child may add only a sibling) and stay inside
//     its footprint (edit targets, reads, exclusive resources, generated files); together they cover
//     every edit target, outcome and proof the parent had;
//   - every task that depended on the parent depends on all its children instead (its edges);
//   - the parent is superseded (`superseded_by`: the children), and no other task changes at all.
// Each child is measured at the head by the deterministic measure_task; the split is admitted only when
// every child is ADMIT.
//
// Loop detection: every attempt's result (the children's manifests with their verdicts, or the split's
// refusals; child ids are left out, so a renamed copy is the same result) is fingerprinted. The
// second identical result for a task is a MUST_SPLIT loop: re-asking would only repeat it, so the task
// is parked NEEDS_USER (MUST_SPLIT_LOOP) instead of running its turns out. Fingerprints are written as
// REDECOMPOSE_ATTEMPT events and folded back from a log's history, so a loop is seen across restarts;
// a requeue of the task starts a new round, and the attempts before it no longer count.
//
// The attempts run as one planner activity (#64, ./activity.ts): a refused split is retried with its
// reasons, and K attempts that do not split park the task NEEDS_USER (PLAN_NEEDS_USER).

import type { CswarmEvent } from '../../shared/events'
import { canonicalJson } from '../../shared/canonical'
import { classOfCode } from '../../shared/errors'
import { isSafeTaskId } from '../../shared/schemas'
import { planTaskTransition } from '../../shared/status'
import type { TaskFailure, TaskState } from '../../shared/status'
import type { TaskMachine } from '../exec/task-machine'
import type { AppendInput } from '../kernel/log'
import { TASK_TRANSITION_KIND } from '../kernel/project'
import { fileFootprint } from '../plan-waves'
import type { RunOptions } from '../runtime/activity'
import { findDagCycle } from '../schedule/dag'
import { CswarmError, sha256Hex } from '../support'
import { PLANNER_MAX_ATTEMPTS, PLANNER_REASON_MAX_CHARS, runPlannerActivity } from './activity'
import type { PlannerResult } from './activity'
import type { NormalizeMeasure } from './normalize'

/** The event kind of one fingerprinted split attempt. */
export const REDECOMPOSE_ATTEMPT_KIND = 'REDECOMPOSE_ATTEMPT'
/** The n-th identical result of a task's split attempts is a MUST_SPLIT loop. */
export const MUST_SPLIT_LOOP_REPEATS = 2

/** Why the task is split: the ladder's rung 3, or a measure at a new head that no longer fits. */
export type RedecomposeReason =
  | { kind: 'RETRIES_EXHAUSTED'; failure: TaskFailure }
  | { kind: 'OVERSIZED_AT_HEAD'; measured_at: string; measured_initial?: number; max_initial_allowed?: number }

export type SplitRefusalCode =
  | 'SPLIT_TOO_FEW_CHILDREN'
  | 'SPLIT_MALFORMED_CHILD'
  | 'SPLIT_INVALID_CHILD_ID'
  | 'SPLIT_OUTSIDE_FOOTPRINT'
  | 'SPLIT_DROPS_COVERAGE'
  | 'SPLIT_FOREIGN_DEPENDENCY'
  | 'SPLIT_DEPENDENCY_CYCLE'
  | 'SPLIT_CHILD_MUST_SPLIT'

export type SplitRefusal = { code: SplitRefusalCode; message: string }

/** An admitted split: the plan with the parent replaced by its children. */
export type SplitPlan = {
  parent: string
  /** The parent as it was, with `superseded_by`: it leaves the plan. */
  superseded: Record<string, unknown> & { superseded_by: string[] }
  /** The children, in the order proposed, each with the parent's deps (plus its sibling deps). */
  children: Record<string, unknown>[]
  /** The whole plan: the children in the parent's place; a dependent's `depends_on` rewired; every other task the same object. */
  tasks: Record<string, unknown>[]
  /** The tasks whose `depends_on` named the parent and now names the children. */
  rewired: string[]
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
const idOf = (task: Record<string, unknown>): string => (typeof task.task_id === 'string' ? task.task_id : String(task.task_id))
const unique = (items: readonly string[]): string[] => [...new Set(items)]
/** The list fields of a task: each, when given, must be an array of strings. */
const LIST_FIELDS = ['depends_on', 'edit_targets', 'read_only_refs', 'exclusive_resources', 'generated_files', 'satisfies_outcomes', 'produces_proofs'] as const
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function footprintOf(task: Record<string, unknown>) {
  const base = fileFootprint({ edit_targets: strings(task.edit_targets), read_only_refs: strings(task.read_only_refs), exclusive_resources: strings(task.exclusive_resources) })
  return { ...base, generated: new Set(strings(task.generated_files)) }
}

/**
 * Splits `parentId` in `tasks` into `drafts` (pure). Refuses (with every reason found) a split of fewer
 * than 2 children, a bad, duplicate or taken child id, a child outside the parent's footprint, children
 * that drop an edit target, outcome or proof of the parent, a dependency on anything but the parent's
 * deps or a sibling, and a cycle among the siblings. A child that is not an object, or whose list
 * field is not a list of strings, is refused (SPLIT_MALFORMED_CHILD) before anything else is checked.
 * A child's verify outputs (the ledger rows its writes re-sync) need no check of their own: they are
 * reached from its writes, which stay inside the parent's. Throws REDECOMPOSE_UNKNOWN_TASK when the plan has
 * no such task.
 */
export function splitTask(tasks: readonly Record<string, unknown>[], parentId: string, drafts: readonly Record<string, unknown>[]): { ok: true; plan: SplitPlan } | { ok: false; refusals: SplitRefusal[] } {
  const index = tasks.findIndex(task => idOf(task) === parentId)
  if (index === -1) throw new CswarmError('REDECOMPOSE_UNKNOWN_TASK', `task ${JSON.stringify(parentId)} is not in the plan`)
  const parent = tasks[index] as Record<string, unknown>
  const refusals: SplitRefusal[] = []
  if (drafts.length < 2) refusals.push({ code: 'SPLIT_TOO_FEW_CHILDREN', message: `${parentId} split into ${drafts.length} task(s); a split needs 2 or more` })

  for (const [at, draft] of drafts.entries()) {
    if (!isRecord(draft)) {
      refusals.push({ code: 'SPLIT_MALFORMED_CHILD', message: `child ${at + 1} is not an object` })
      continue
    }
    const bad = LIST_FIELDS.filter(field => draft[field] !== undefined && !(Array.isArray(draft[field]) && (draft[field] as unknown[]).every(item => typeof item === 'string')))
    if (bad.length > 0) refusals.push({ code: 'SPLIT_MALFORMED_CHILD', message: `child ${idOf(draft)} ${bad.join(', ')}: expected a list of strings` })
  }
  if (refusals.some(item => item.code === 'SPLIT_MALFORMED_CHILD')) return { ok: false, refusals }

  const taken = new Set(tasks.map(idOf))
  const childIds = drafts.map(idOf)
  const seen = new Set<string>()
  for (const id of childIds) {
    if (!isSafeTaskId(id)) refusals.push({ code: 'SPLIT_INVALID_CHILD_ID', message: `child id ${JSON.stringify(id)} is not a safe task id` })
    else if (taken.has(id)) refusals.push({ code: 'SPLIT_INVALID_CHILD_ID', message: `child id ${id} is already a task of the plan` })
    else if (seen.has(id)) refusals.push({ code: 'SPLIT_INVALID_CHILD_ID', message: `child id ${id} is given twice` })
    seen.add(id)
  }

  const home = footprintOf(parent)
  const parentDeps = strings(parent.depends_on)
  const siblings = new Set(childIds)
  const siblingDeps = new Map<string, string[]>()
  for (const draft of drafts) {
    const id = idOf(draft)
    const own = footprintOf(draft)
    const outside = [
      ...[...own.edits].filter(path => !home.edits.has(path)).map(path => `edits ${path}`),
      ...[...own.reads].filter(path => !home.reads.has(path) && !home.edits.has(path)).map(path => `reads ${path}`),
      ...[...own.exclusive].filter(resource => !home.exclusive.has(resource)).map(resource => `holds ${resource}`),
      ...[...own.generated].filter(path => !home.generated.has(path) && !home.edits.has(path)).map(path => `generates ${path}`),
    ]
    if (outside.length > 0) refusals.push({ code: 'SPLIT_OUTSIDE_FOOTPRINT', message: `child ${id} ${outside.join(', ')}: outside ${parentId}'s footprint` })
    const deps = strings(draft.depends_on)
    const foreign = deps.filter(dep => !parentDeps.includes(dep) && !(siblings.has(dep) && dep !== id))
    if (foreign.length > 0) refusals.push({ code: 'SPLIT_FOREIGN_DEPENDENCY', message: `child ${id} depends on ${foreign.join(', ')}: only ${parentId}'s deps or a sibling` })
    siblingDeps.set(id, deps.filter(dep => siblings.has(dep) && dep !== id))
  }

  for (const field of ['edit_targets', 'satisfies_outcomes', 'produces_proofs'] as const) {
    const covered = new Set(drafts.flatMap(draft => strings(draft[field])))
    const dropped = strings(parent[field]).filter(item => !covered.has(item))
    if (dropped.length > 0) refusals.push({ code: 'SPLIT_DROPS_COVERAGE', message: `no child of ${parentId} keeps its ${field} ${dropped.join(', ')}` })
  }
  // #66: the acceptance items the parent's check proved (numbers) must each stay with a child.
  const numbersOf = (value: unknown): number[] => (Array.isArray(value) ? value.filter((item): item is number => Number.isSafeInteger(item)) : [])
  const keptItems = new Set(drafts.flatMap(draft => numbersOf(draft.acceptance)))
  const droppedItems = numbersOf(parent.acceptance).filter(item => !keptItems.has(item))
  if (droppedItems.length > 0) refusals.push({ code: 'SPLIT_DROPS_COVERAGE', message: `no child of ${parentId} keeps its acceptance ${droppedItems.join(', ')}` })

  const cycle = findDagCycle(siblingDeps)
  if (cycle !== undefined) refusals.push({ code: 'SPLIT_DEPENDENCY_CYCLE', message: `the children of ${parentId} depend in a cycle: ${cycle.join(' -> ')}` })
  if (refusals.length > 0) return { ok: false, refusals }

  const children = drafts.map(draft => ({ ...draft, depends_on: unique([...parentDeps, ...(siblingDeps.get(idOf(draft)) ?? [])]) }))
  const rewired: string[] = []
  const out: Record<string, unknown>[] = []
  for (const [at, task] of tasks.entries()) {
    if (at === index) {
      out.push(...children)
      continue
    }
    const deps = strings(task.depends_on)
    if (!deps.includes(parentId)) {
      out.push(task)
      continue
    }
    rewired.push(idOf(task))
    out.push({ ...task, depends_on: unique(deps.flatMap(dep => (dep === parentId ? childIds : [dep]))) })
  }
  return { ok: true, plan: { parent: parentId, superseded: { ...parent, superseded_by: childIds }, children, tasks: out, rewired } }
}

// ---------------------------------------------------------------------------------------------
// Fingerprints

/**
 * One attempt's result, for its fingerprint: each child's verdict, or the split's refusals
 * (`CODE: details`; child ids in the details are normalized away).
 */
export type SplitAttemptResult = { children: readonly Record<string, unknown>[]; verdicts?: readonly string[]; refusals?: readonly string[] }

const sorted = (value: unknown): string[] => [...strings(value)].sort()

/** A child's manifest without its dependencies (they name siblings, which need positions first). */
function manifestOf(task: Record<string, unknown>): Record<string, unknown> {
  return {
    tier: task.tier ?? null,
    edit_targets: sorted(task.edit_targets),
    read_only_refs: sorted(task.read_only_refs),
    exclusive_resources: sorted(task.exclusive_resources),
    generated_files: sorted(task.generated_files),
    satisfies_outcomes: sorted(task.satisfies_outcomes),
    produces_proofs: sorted(task.produces_proofs),
    contract: typeof task.contract === 'string' ? task.contract : null,
    verify_cmd: typeof task.verify_cmd === 'string' ? task.verify_cmd : null,
  }
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The fingerprint of one split attempt's result: sha256 of the children's manifests (tier, edit
 * targets, reads, exclusive resources, generated files, outcomes, proofs, contract, verify command,
 * and dependencies), each with its verdict, plus the refusals. Child ids and the order the children
 * were given in are left out: each child gets a position by its manifest, and a sibling named in a
 * dependency or a refusal is written as that position (`child#n`).
 */
export function splitFingerprint(result: SplitAttemptResult): string {
  const base = result.children.map((child, at) => canonicalJson({ manifest: manifestOf(isRecord(child) ? child : {}), verdict: result.verdicts?.[at] ?? null }))
  const order = base.map((_, at) => at).sort((x, y) => ((base[x] as string) < (base[y] as string) ? -1 : (base[x] as string) > (base[y] as string) ? 1 : x - y))
  const position = new Map<string, string>()
  for (const [rank, at] of order.entries()) {
    const child = result.children[at]
    const id = isRecord(child) && child.task_id !== undefined ? idOf(child) : undefined
    if (id !== undefined && id !== '' && !position.has(id)) position.set(id, `child#${rank}`)
  }
  const named = (id: string): string => position.get(id) ?? id
  const rows = order.map(at => {
    const child = result.children[at]
    return canonicalJson({ row: base[at], depends_on: strings(isRecord(child) ? child.depends_on : undefined).map(named).sort() })
  })
  // Longest ids first, so an id that is a prefix of another never eats part of it.
  const ids = [...position.keys()].sort((x, y) => y.length - x.length)
  const pattern = ids.length === 0 ? undefined : new RegExp(`(?<![A-Za-z0-9._-])(?:${ids.map(escapeRegExp).join('|')})(?![A-Za-z0-9._-])`, 'g')
  const refusals = (result.refusals ?? []).map(text => (pattern === undefined ? text : text.replace(pattern, id => named(id)))).sort()
  return sha256Hex(canonicalJson({ children: rows, refusals }))
}

/**
 * The fingerprints of `taskId`'s split attempts since its last requeue, in log order
 * (REDECOMPOSE_ATTEMPT events). A requeue (its TASK_TRANSITION with outcome REQUEUED) starts a new
 * round: the attempts before it never count toward a loop.
 */
export function foldSplitFingerprints(events: Iterable<CswarmEvent>, taskId: string): string[] {
  const out: string[] = []
  for (const event of events) {
    if (event.data.task_id !== taskId) continue
    if (event.kind === TASK_TRANSITION_KIND) {
      const outcome = event.data.outcome
      if (isRecord(outcome) && outcome.type === 'REQUEUED') out.length = 0
      continue
    }
    if (event.kind !== REDECOMPOSE_ATTEMPT_KIND || typeof event.data.fingerprint !== 'string') continue
    out.push(event.data.fingerprint)
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// The activity

/** What the planner model is given to split the task. */
export type SplitContext = {
  readonly task: Readonly<Record<string, unknown>>
  readonly reason: RedecomposeReason
  readonly head: string
  /** 1-based. */
  readonly attempt: number
  /** Why the earlier attempts were refused, oldest first. */
  readonly reasons: readonly string[]
  readonly signal: AbortSignal
}

export type RedecomposeInput = {
  /** The whole plan (every task with task_id, depends_on, edit_targets, read_only_refs, ...). */
  tasks: readonly Record<string, unknown>[]
  task_id: string
  reason: RedecomposeReason
  /** The commit every child is measured at. */
  head: string
  /** The planner: the children it proposes for the task (drafts; deps are inherited by the engine). */
  propose: (ctx: SplitContext) => Promise<readonly Record<string, unknown>[]>
  /** The deterministic measure_task (never a model turn). */
  measure: NormalizeMeasure
  /** The log's events so far: earlier REDECOMPOSE_ATTEMPT fingerprints of this task count toward a loop. */
  history?: Iterable<CswarmEvent>
  /** Where each attempt's fingerprint is written (the kernel event log). */
  sink?: { append(input: AppendInput): CswarmEvent }
  maxAttempts?: number
  /** runActivity's options (clock, journal, signal, admission). */
  run?: RunOptions
}

type LoopStop = { kind: 'MUST_SPLIT_LOOP'; fingerprint: string; reasons: string[] }

export type RedecomposeResult =
  | { status: 'SPLIT'; attempts: number; plan: SplitPlan; fingerprints: string[] }
  /** The task waits on the user: a MUST_SPLIT loop, or K attempts that did not split. `failure` is its ASK_USER failure. */
  | { status: 'NEEDS_USER'; attempts: number; code: 'MUST_SPLIT_LOOP' | 'PLAN_NEEDS_USER'; reasons: string[]; failure: TaskFailure; fingerprints: string[] }
  /** The planner activity paused (usage window) or failed (INVARIANT, cancel): nothing was decided. */
  | { status: 'NOT_DECIDED'; planner: Extract<PlannerResult<LoopStop>, { status: 'PAUSED' | 'FAILED' }>; fingerprints: string[] }

function clip(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= PLANNER_REASON_MAX_CHARS ? line : `${line.slice(0, PLANNER_REASON_MAX_CHARS - 1)}…`
}

function failureOf(code: 'MUST_SPLIT_LOOP' | 'PLAN_NEEDS_USER', reasons: readonly string[]): TaskFailure {
  return { class: classOfCode(code), code, digest: clip(reasons.join('; ')) }
}

/**
 * Re-decomposes one task (see the file header). Never rewrites another task beyond the dependents'
 * edges, never throws for a refused or looping split: those end SPLIT or NEEDS_USER.
 */
export async function redecompose(input: RedecomposeInput): Promise<RedecomposeResult> {
  const parent = input.tasks.find(task => idOf(task) === input.task_id)
  if (parent === undefined) throw new CswarmError('REDECOMPOSE_UNKNOWN_TASK', `task ${JSON.stringify(input.task_id)} is not in the plan`)
  const fingerprints = foldSplitFingerprints(input.history ?? [], input.task_id)
  const ours: string[] = []
  let admitted: SplitPlan | undefined

  const record = (fingerprint: string, outcome: 'ADMITTED' | 'REFUSED', codes: readonly string[]): number => {
    const repeats = fingerprints.filter(item => item === fingerprint).length + 1
    fingerprints.push(fingerprint)
    ours.push(fingerprint)
    input.sink?.append({ kind: REDECOMPOSE_ATTEMPT_KIND, key: `redecompose:${input.task_id}:${fingerprint}:${repeats}`, data: { task_id: input.task_id, fingerprint, outcome, codes: [...codes] } })
    return repeats
  }

  const result = await runPlannerActivity<LoopStop>({
    key: `task:${input.task_id}:redecompose`,
    checkpoint: () => [],
    maxAttempts: input.maxAttempts ?? PLANNER_MAX_ATTEMPTS,
    ...(input.run === undefined ? {} : { run: input.run }),
    attempt: async ctx => {
      const drafts = await input.propose({ task: parent, reason: input.reason, head: input.head, attempt: ctx.attempt, reasons: ctx.reasons, signal: ctx.signal })
      const split = splitTask(input.tasks, input.task_id, drafts)
      let reasons: string[]
      let fingerprint: string
      if (!split.ok) {
        reasons = split.refusals.map(item => `${item.code}: ${item.message}`)
        fingerprint = splitFingerprint({ children: drafts, refusals: reasons })
        if (record(fingerprint, 'REFUSED', split.refusals.map(item => item.code)) >= MUST_SPLIT_LOOP_REPEATS) return { kind: 'STOPPED', stop: { kind: 'MUST_SPLIT_LOOP', fingerprint, reasons } }
        return { kind: 'REFUSED', reasons }
      }
      const measured = await Promise.all(split.plan.children.map(child => input.measure(child, input.head)))
      fingerprint = splitFingerprint({ children: split.plan.children, verdicts: measured.map(item => item.verdict) })
      const unfit = split.plan.children.flatMap((child, at) => {
        const verdict = measured[at] as Awaited<ReturnType<NormalizeMeasure>>
        if (verdict.verdict === 'ADMIT' && typeof verdict.receipt_hash === 'string') return []
        const size = verdict.measured_initial === undefined ? '' : ` (${verdict.measured_initial} > ${verdict.max_initial_allowed ?? '?'})`
        return [{ code: 'SPLIT_CHILD_MUST_SPLIT' as const, message: `child ${idOf(child)} measured ${verdict.verdict} at ${input.head}${size}` }]
      })
      const repeats = record(fingerprint, unfit.length === 0 ? 'ADMITTED' : 'REFUSED', unfit.map(item => item.code))
      if (unfit.length === 0) {
        const children = split.plan.children.map((child, at) => ({ ...child, receipt_hash: (measured[at] as { receipt_hash: string }).receipt_hash }))
        const byId = new Map(children.map(child => [idOf(child), child]))
        admitted = { ...split.plan, children, tasks: split.plan.tasks.map(task => byId.get(idOf(task)) ?? task) }
        return { kind: 'PLANNED' }
      }
      reasons = unfit.map(item => `${item.code}: ${item.message}`)
      if (repeats >= MUST_SPLIT_LOOP_REPEATS) return { kind: 'STOPPED', stop: { kind: 'MUST_SPLIT_LOOP', fingerprint, reasons } }
      return { kind: 'REFUSED', reasons }
    },
  })

  switch (result.status) {
    case 'PLANNED':
      return { status: 'SPLIT', attempts: result.attempts, plan: admitted as SplitPlan, fingerprints: ours }
    case 'STOPPED': {
      const reasons = [`${input.task_id}: the same split result came back ${MUST_SPLIT_LOOP_REPEATS} times`, ...result.stop.reasons].map(clip)
      return { status: 'NEEDS_USER', attempts: result.attempts, code: 'MUST_SPLIT_LOOP', reasons, failure: failureOf('MUST_SPLIT_LOOP', reasons), fingerprints: ours }
    }
    case 'NEEDS_USER':
      return { status: 'NEEDS_USER', attempts: result.attempts, code: 'PLAN_NEEDS_USER', reasons: result.reasons, failure: failureOf('PLAN_NEEDS_USER', result.reasons), fingerprints: ours }
    default:
      return { status: 'NOT_DECIDED', planner: result, fingerprints: ours }
  }
}

/** Each task's recorded SPLIT children (its last SPLIT TASK_TRANSITION's `outcome.children`), by task id. */
function recordedSplits(history: Iterable<CswarmEvent>): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const event of history) {
    if (event.kind !== TASK_TRANSITION_KIND) continue
    const outcome = event.data.outcome
    if (isRecord(outcome) && outcome.type === 'SPLIT') out.set(String(event.data.task_id), strings(outcome.children))
  }
  return out
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((item, at) => item === b[at])

/**
 * Records a decided re-decomposition on the task machine. A split ends the parent `SPLIT`
 * (REDECOMPOSING -> CANCELLED; the transition records the child ids), then plans each child; a parked
 * task is asked (`ASK_USER`, REDECOMPOSING -> NEEDS_USER). A parent the machine has no state for (a
 * plan not yet admitted) has no move: a split only plans its children, a parked task writes nothing
 * (both return undefined).
 *
 * `history` is the machine's log so far (e.g. `readEventLog(dir)`): the SPLIT transitions already
 * recorded there say which parent owns which child ids. Nothing is written unless every move is
 * valid. A child id the machine has held, or another task's SPLIT names, is refused
 * (REDECOMPOSE_CHILD_ID_TAKEN), before any append. The one exception is this parent's own split: a
 * parent that already ended SPLIT with exactly these children (in `history`) only plans the children
 * still missing (a call cut short after the parent's move) and returns its state, so a repeat of the
 * same split writes nothing. A parent that ended SPLIT with other children is refused as an illegal move.
 */
export function recordRedecomposition(
  machine: TaskMachine,
  taskId: string,
  result: Extract<RedecomposeResult, { status: 'SPLIT' | 'NEEDS_USER' }>,
  history: Iterable<CswarmEvent> = [],
): TaskState | undefined {
  const current = machine.state(taskId)
  if (result.status === 'NEEDS_USER') return current === undefined ? undefined : machine.apply(taskId, { type: 'ASK_USER', failure: result.failure })
  const children = result.plan.children.map(idOf)
  const splits = recordedSplits(history)
  const own = current?.status === 'CANCELLED' && current.outcome === 'SPLIT' && sameList(splits.get(taskId) ?? [], children)
  if (!own && current !== undefined) planTaskTransition(current, taskId, { type: 'SPLIT', children })
  if (!own) {
    const claimed = new Set([...splits].flatMap(([parent, ids]) => (parent === taskId ? [] : ids)))
    const taken = children.filter(child => machine.state(child) !== undefined || claimed.has(child))
    if (taken.length > 0) throw new CswarmError('REDECOMPOSE_CHILD_ID_TAKEN', `task ${taskId}: child id(s) ${taken.join(', ')} already held by the task machine`)
  }
  const todo = children.filter(child => machine.state(child) === undefined)
  for (const child of todo) planTaskTransition(undefined, child, { type: 'PLANNED' })
  const parent = own || current === undefined ? current : machine.apply(taskId, { type: 'SPLIT', children })
  for (const child of todo) machine.apply(child, { type: 'PLANNED' })
  return parent
}
