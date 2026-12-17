// v0.2 E7.5 (#65, design §3.6, audit F22): the $0 plan normalizer. Before a plan is checked, the
// engine fixes what is mechanical instead of spending one of the planner's turns on a refusal:
//   - literal spelling: a quoted mission literal a task carries only as an unambiguous paraphrase is
//     re-spelled canonically in that task's spec_card.verbatim_literals and contract;
//   - receipt rebinding and re-measure at a new head: a task whose signed receipt is genuine but was
//     measured at another commit (every remaining task after a merge), or whose card the literal fix
//     changed, is measured again at the plan's head by the deterministic measure_task (no model) and
//     planned under its fresh receipt;
//   - v0.2 E7.13 (#225): a seam_contract whose upstream_files miss the one upstream task a file it
//     edits imports from gets that task's imported files added (then re-measured like a literal fix).
// Judgement calls stay with the model: an ambiguous paraphrase is left for DROPPED_LITERAL to refuse,
// a seam with no invariant, more than one possible upstream owner or no import edge is left for
// MISSING_SEAM to refuse, and a task that no longer fits at the head is reported as unfit (it must be split).
import { seamGap } from '../gates/rules'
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
  /** A file's 1-hop local imports (repoImportsOf); absent means no seam_contract is filled in. */
  importsOf?: (path: string) => readonly string[]
}

/** One mechanical fix: `literal` re-spelled `from` -> `to`; `seam` upstream_files `from` -> `to` (comma-joined); `receipt` re-measured at `to` (the head), `from` the commit it was measured at. */
export type NormalizeFix = { task_id: string; kind: 'literal' | 'seam' | 'receipt'; field?: string; from: string; to: string }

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

/** shared/schemas.ts's cap on seam_contract.upstream_files: a fill that would pass it is left to the model. */
const SEAM_UPSTREAM_MAX = 8

/**
 * v0.2 E7.13 (#225, audit F22): fills in seam_contract.upstream_files where MISSING_SEAM would refuse
 * a seam it found through imports alone and every import edge leads to one upstream task: that
 * task's imported files are added to what the card names. The invariant is the model's call, so a
 * task with no seam_contract or a blank invariant is left as it is, as is a seam found through a
 * shared file, one with more than one possible upstream owner, or one past the upstream_files cap.
 * `carriers` resolve depends_on (merged or unfixable tasks) but are never rewritten.
 */
export function normalizeSeams(tasks: readonly Record<string, unknown>[], importsOf: (path: string) => readonly string[], carriers: readonly PlanCheckTask[] = []): { tasks: Record<string, unknown>[]; fixes: NormalizeFix[] } {
  const plan = [...carriers, ...(tasks as unknown as PlanCheckTask[])]
  const fixes: NormalizeFix[] = []
  const out = tasks.map(task => {
    const card = isRecord(task.spec_card) ? task.spec_card : undefined
    const seam = isRecord(card?.seam_contract) ? card.seam_contract : undefined
    if (card === undefined || seam === undefined || typeof seam.invariant !== 'string' || seam.invariant.trim() === '') return task
    // The blank-invariant test above is defensive (the schema refuses an empty invariant, so no genuine
    // receipt carries one); via !== 'import' is a live guard: a shared-file seam is not derived from imports.
    const gap = seamGap(task as unknown as PlanCheckTask, { tasks: plan, importsOf })
    if (gap === undefined || gap.via !== 'import' || new Set(gap.imports.map(edge => edge.owner)).size !== 1) return task
    const named = strings(seam.upstream_files)
    const upstream = [...new Set([...named, ...gap.imports.map(edge => edge.file)])]
    if (upstream.length > SEAM_UPSTREAM_MAX) return task
    fixes.push({ task_id: idOf(task), kind: 'seam', field: 'spec_card.seam_contract.upstream_files', from: named.join(', '), to: upstream.join(', ') })
    return { ...task, spec_card: { ...card, seam_contract: { ...seam, upstream_files: upstream } } }
  })
  return { tasks: out, fixes }
}

/**
 * The normalized plan: literal spelling first, then seam_contract upstream_files derived from imports, then every task whose genuine receipt was measured at
 * another commit, or whose fields the literal or seam fix changed, measured again at `head` and bound to its
 * fresh receipt. A task whose receipt is not genuine is never touched (the plan check refuses it as
 * before), and a literal fix whose re-measure does not ADMIT is dropped. Measures run one at a time,
 * in plan order.
 */
export async function normalizePlan(input: NormalizeInput): Promise<NormalizeResult> {
  const heads = input.tasks.map(task => input.receiptHeadOf(task))
  // Only a task the engine can rebind is respelled: a fix it could not re-measure would void a receipt that held.
  const fixable = input.tasks.filter((_task, index) => heads[index] !== undefined)
  const unfixable = input.tasks.filter((_task, index) => heads[index] === undefined) as unknown as PlanCheckTask[]
  const respelled = normalizeLiterals(fixable, input.missionLiterals, [...input.carriers ?? [], ...unfixable])
  const seamed = input.importsOf === undefined ? { tasks: respelled.tasks, fixes: [] } : normalizeSeams(respelled.tasks, input.importsOf, [...input.carriers ?? [], ...unfixable])
  const cardFixes = [...respelled.fixes, ...seamed.fixes]
  const fixedById = new Map(seamed.tasks.map(task => [idOf(task), task]))
  const fixes: NormalizeFix[] = []
  const unfit: UnfitAtHead[] = []
  const out: Record<string, unknown>[] = []
  for (const [index, task] of input.tasks.entries()) {
    const at = heads[index]
    const id = idOf(task)
    const fixed = fixedById.get(id) ?? task
    const taskFixes = cardFixes.filter(fix => fix.task_id === id)
    if (at === undefined || (at === input.head && taskFixes.length === 0)) {
      out.push(task)
      continue
    }
    const { receipt_hash: _old, ...candidate } = fixed
    const measured = await input.measure(candidate, input.head)
    if (measured.verdict === 'ADMIT' && typeof measured.receipt_hash === 'string') {
      out.push({ ...fixed, receipt_hash: measured.receipt_hash })
      fixes.push(...taskFixes)
      if (at !== input.head) fixes.push({ task_id: id, kind: 'receipt', from: at, to: input.head })
      continue
    }
    if (at === input.head) {
      // Only the literal or seam fix needed a measure, and it no longer fits: the task stays as measured.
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
