// v0.2 E7.5 (#65, design §3.6, audit F22): the $0 plan normalizer. Before a plan is checked, the
// engine fixes what is mechanical instead of spending one of the planner's turns on a refusal:
//   - literal spelling: a quoted mission literal a task carries only as an unambiguous paraphrase is
//     re-spelled canonically in that task's spec_card.verbatim_literals and contract;
//   - receipt rebinding and re-measure at a new head: a task whose signed receipt is genuine but was
//     measured at another commit (every remaining task after a merge), or whose card the literal fix
//     changed, is measured again at the plan's head by the deterministic measure_task (no model) and
//     planned under its fresh receipt.
// Judgement calls stay with the model: an ambiguous paraphrase is left for DROPPED_LITERAL to refuse,
// and a task that no longer fits at the head is reported as unfit (it must be split).
import type { PlanCheckTask } from '../gates/rules'
import { droppedLiteralParaphrases } from '../plan-check'

/** The deterministic measure_task at `head` (offline or exact count: never a model turn). */
export type NormalizeMeasure = (candidate: Record<string, unknown>, head: string) => Promise<{ verdict: string; receipt_hash?: string; measured_initial?: number; max_initial_allowed?: number }>

export type NormalizeInput = {
  /** The plan's tasks, each with its receipt_hash. */
  tasks: readonly Record<string, unknown>[]
  /** The commit every receipt of the plan must be measured at. */
  head: string
  /** The literals the mission quotes (a dropped one refuses); guessed ones are never rewritten. */
  missionLiterals: readonly string[]
  /** Tasks that already ran (a replan's merged waves): they carry literals, but are never rewritten. */
  carriers?: readonly PlanCheckTask[]
  /** The commit `task`'s receipt was measured at when every signed field still matches it; undefined when it is missing, forged or the task was edited after it. */
  receiptHeadOf(task: Record<string, unknown>): string | undefined
  measure: NormalizeMeasure
}

/** One mechanical fix: `literal` re-spelled `from` -> `to`; `receipt` re-measured at `to` (the head), `from` the commit it was measured at. */
export type NormalizeFix = { task_id: string; kind: 'literal' | 'receipt'; field?: string; from: string; to: string }

/** A task whose genuine receipt was measured at another commit and that no longer fits at the head. */
export type UnfitAtHead = { task_id: string; measured_at: string; verdict: string; measured_initial?: number; max_initial_allowed?: number }

export type NormalizeResult = { tasks: Record<string, unknown>[]; fixes: NormalizeFix[]; unfit: UnfitAtHead[] }

const EDGE = /[A-Za-z0-9_-]/

/** `text` with each occurrence of `from` that containsVerbatim would count (no word char, `_` or `-` glued to an end) replaced by `to`. */
export function replaceVerbatim(text: string, from: string, to: string): string {
  if (from === '') return text
  let out = ''
  let at = 0
  for (;;) {
    const hit = text.indexOf(from, at)
    if (hit === -1) return out + text.slice(at)
    const before = text[hit - 1]
    const after = text[hit + from.length]
    const headGlued = before !== undefined && EDGE.test(before) && EDGE.test(from[0] as string)
    const tailGlued = after !== undefined && EDGE.test(after) && EDGE.test(from[from.length - 1] as string)
    if (headGlued || tailGlued) {
      out += text.slice(at, hit + 1)
      at = hit + 1
      continue
    }
    out += text.slice(at, hit) + to
    at = hit + from.length
  }
}

const idOf = (task: Record<string, unknown>): string => (typeof task.task_id === 'string' ? task.task_id : String(task.task_id))
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Re-spells each dropped mission literal whose closest paraphrase is unique, is no mission literal
 * itself and is no other dropped literal's paraphrase, in the tasks that carry it. A tie, a contested
 * paraphrase or one only a merged task carries is left as it is: DROPPED_LITERAL still refuses it.
 */
export function normalizeLiterals(tasks: readonly Record<string, unknown>[], missionLiterals: readonly string[], carriers: readonly PlanCheckTask[] = []): { tasks: Record<string, unknown>[]; fixes: NormalizeFix[] } {
  const required = new Set(missionLiterals)
  const dropped = droppedLiteralParaphrases([...carriers, ...(tasks as unknown as PlanCheckTask[])], [...required])
  const claims = new Map<string, number>()
  for (const item of dropped) for (const near of item.nearest) claims.set(near, (claims.get(near) ?? 0) + 1)
  const renames = dropped.flatMap(item => {
    const near = item.nearest[0]
    return item.nearest.length === 1 && near !== undefined && !required.has(near) && claims.get(near) === 1 ? [{ from: near, to: item.literal }] : []
  })
  const fixes: NormalizeFix[] = []
  const out = tasks.map(task => {
    let next = task
    for (const { from, to } of renames) {
      const card = isRecord(next.spec_card) ? next.spec_card : undefined
      const literals = strings(card?.verbatim_literals)
      const renamed = literals.map(text => replaceVerbatim(text, from, to))
      if (card !== undefined && renamed.some((text, index) => text !== literals[index])) {
        next = { ...next, spec_card: { ...card, verbatim_literals: [...new Set(renamed)] } }
        fixes.push({ task_id: idOf(task), kind: 'literal', field: 'spec_card.verbatim_literals', from, to })
      }
      if (typeof next.contract === 'string') {
        const contract = replaceVerbatim(next.contract, from, to)
        if (contract !== next.contract) {
          next = { ...next, contract }
          fixes.push({ task_id: idOf(task), kind: 'literal', field: 'contract', from, to })
        }
      }
    }
    return next
  })
  return { tasks: out, fixes }
}

/**
 * The normalized plan: literal spelling first, then every task whose genuine receipt was measured at
 * another commit, or whose fields the literal fix changed, measured again at `head` and bound to its
 * fresh receipt. A task whose receipt is not genuine is never touched (the plan check refuses it as
 * before), and a literal fix whose re-measure does not ADMIT is dropped. Measures run one at a time,
 * in plan order.
 */
export async function normalizePlan(input: NormalizeInput): Promise<NormalizeResult> {
  const heads = input.tasks.map(task => input.receiptHeadOf(task))
  // Only a task the engine can rebind is respelled: a fix it could not re-measure would void a receipt that held.
  const fixable = input.tasks.filter((_task, index) => heads[index] !== undefined)
  const respelled = normalizeLiterals(fixable, input.missionLiterals, [...input.carriers ?? [], ...(input.tasks.filter((_task, index) => heads[index] === undefined) as unknown as PlanCheckTask[])])
  const fixedById = new Map(respelled.tasks.map(task => [idOf(task), task]))
  const fixes: NormalizeFix[] = []
  const unfit: UnfitAtHead[] = []
  const out: Record<string, unknown>[] = []
  for (const [index, task] of input.tasks.entries()) {
    const at = heads[index]
    const id = idOf(task)
    const fixed = fixedById.get(id) ?? task
    const literalFixes = respelled.fixes.filter(fix => fix.task_id === id)
    if (at === undefined || (at === input.head && literalFixes.length === 0)) {
      out.push(task)
      continue
    }
    const { receipt_hash: _old, ...candidate } = fixed
    const measured = await input.measure(candidate, input.head)
    if (measured.verdict === 'ADMIT' && typeof measured.receipt_hash === 'string') {
      out.push({ ...fixed, receipt_hash: measured.receipt_hash })
      fixes.push(...literalFixes)
      if (at !== input.head) fixes.push({ task_id: id, kind: 'receipt', from: at, to: input.head })
      continue
    }
    if (at === input.head) {
      // Only the literal fix needed a measure, and it no longer fits: the task stays as measured.
      out.push(task)
      continue
    }
    unfit.push({ task_id: id, measured_at: at, verdict: measured.verdict, ...(measured.measured_initial === undefined ? {} : { measured_initial: measured.measured_initial }), ...(measured.max_initial_allowed === undefined ? {} : { max_initial_allowed: measured.max_initial_allowed }) })
    out.push(task)
  }
  return { tasks: out, fixes, unfit }
}

/** A board packet as the candidate it was measured as (receipt_hash kept; the worker id and worktree are plan-waves' own). */
export function candidateOfPacket(packet: Record<string, unknown>): Record<string, unknown> {
  const { worker_id: _worker, worktree: _worktree, ...candidate } = packet
  return candidate
}
