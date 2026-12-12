// v0.1.16 Michelin: the $0 plan check run on orch-w1's task list before any worker spawns. It holds
// every task that carries a spec_card to the card rules; a legacy plan (no task has a card) passes
// unchanged. planCheckTask is the per-task subset SpawnGate runs (everything but DROPPED_LITERAL,
// which needs the whole plan).
import { normalizeRepoPath } from '../shared/canonical'
import { SPEC_CARD_SEAM_SHAPE, boundarySideOf } from '../shared/schemas'
import type { TaskPacket } from '../shared/schemas'
import { literalCandidatesOf, nearMissOf } from './agent-lint'
import { isTestFilePath, isTestRunnerCommand } from './anti-slack'
import { classifyOneWayPath } from './one-way-proof'
import { ARTIFACT_PATH, CODE_FILE, TEST_PATH, extractLiterals } from './plan-prep'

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

export type PlanCheckTask = Pick<TaskPacket, 'task_id' | 'contract' | 'edit_targets' | 'read_only_refs' | 'depends_on' | 'spec_card'> & { produces_proofs?: readonly string[]; verify_cmd?: string }
export type PlanIssue = { code: PlanCheckCode; message: string; task_id?: string }
/** F8: a plan-wide finding that never blocks; plan_waves returns it beside the written plan. */
export const PLAN_CHECK_SPRAYED_LITERALS = 'PLAN_CHECK_SPRAYED_LITERALS'
export type PlanWarning = { code: typeof PLAN_CHECK_SPRAYED_LITERALS; message: string }
export type PlanCheckContext = {
  /** The whole plan, so depends_on can be resolved; absent means no seam check. */
  tasks?: readonly PlanCheckTask[]
  /** One-way signals of an edited file (from its content); absent means no door check (W1-A F15: never from the path alone). */
  oneWaySignals?: (path: string) => string[]
  /** v0.1.16 P2-5: the signals that keep a `refactor` playbook card one_way (settlement money, schema, auth, destructive-db, prod-deploy). */
  refactorDoorSignals?: (path: string) => string[]
  /** Live Suite 2: a verify/ledger.tsv block / seam row covers the file (it may prove a one_way JS door); absent means none does. */
  modelPinned?: (path: string) => boolean
  /** v0.1.16 audit: a file's 1-hop local imports (repoImportsOf); absent means no import-edge seam check. */
  importsOf?: (path: string) => readonly string[]
  /** v0.1.16 audit: a task's wave from the actual packing; absent (or unknown) means the transitive depends_on closure. */
  waveOf?: (taskId: string) => number | undefined
}
export type PlanCheckInput = { tasks: PlanCheckTask[]; missionLiterals: string[] } & Omit<PlanCheckContext, 'tasks'>

/**
 * Threshold logic in prose or code (v0.1.16 audit W1-A F18): a comparison operator or word, or a
 * bound word (limit, minimum, maximum, threshold, up to) next to a number. "no limits here",
 * "time-limited" and "minimum viable" are not thresholds; "Return up to 10 rows" is (a cap of 10).
 */
export const THRESHOLD_LOGIC =
  />=|<=|≥|≤|<\s*-?\d|(?<!\b[A-Z][\w$.]*<[\w\s,.|\[\]'\"?&]*)>\s*-?\d|\bat (?:least|most)\b|\b(?:more|less|fewer|greater|higher|lower|shorter|longer|smaller|larger|bigger) than\b|\bexceed(?:s|ed|ing)?\b|\b(?:limit(?:s|ed)?|minimum|maximum|thresholds?|up to)\b[\s:=(]*(?:(?:of|is|at|to|=)\s+)?[-$]?\d|\d+\s*(?:[a-z%/-]+\s+){0,2}(?:limit|minimum|maximum|threshold)\b/i

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

/**
 * v0.1.16 audit (W1-A F6, F17): a row marks its side with `kind` (boundarySideOf), a field that is
 * just on/off (point), an on_point/on-point token anywhere in case/input/expected, or a field that
 * starts with "on point"/"off point". "spot on point", "turn it on" and "off points" are prose.
 */
const POINT_TOKEN = /(?<![A-Za-z0-9])(on|off)[_-]point(?![A-Za-z0-9])|^\s*(on|off) point(?![A-Za-z0-9])/gi
const BOUNDARY_HINT = 'mark an on_point row and a different off_point row (kind: "on_point" | "off_point" | "on" | "off", or on_point/on-point and off_point/off-point anywhere in case/input/expected), or give >= 2 rows with different inputs and different expected outcomes (a passing and a rejected case)'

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
    const kind = boundarySideOf(row.kind)
    if (kind !== undefined) return { on: kind === 'on', off: kind === 'off' }
    const marks = new Set<string>()
    for (const field of [row.case, row.input, row.expected]) {
      const whole = boundarySideOf(field)
      if (whole !== undefined) marks.add(whole)
      for (const match of text(field).matchAll(POINT_TOKEN)) marks.add((match[1] ?? match[2] ?? '').toLowerCase())
    }
    return { on: marks.has('on'), off: marks.has('off') }
  })
  const on = sides.filter(side => side.on).length
  const off = sides.filter(side => side.off).length
  const marked = sides.some((a, i) => a.on && sides.some((b, j) => j !== i && b.off))
  const filled = unique.filter(row => norm(row.input) !== '' && norm(row.expected) !== '')
  const pair = filled.some((a, i) => filled.some((b, j) => j > i && norm(a.input) !== norm(b.input) && norm(a.expected) !== norm(b.expected)))
  return { on, off, covered: marked || pair }
}

/**
 * W1-A triage F1, F19: only production source (code extensions or a Vue/Svelte SFC; not tests, not
 * `.d.ts` declarations, not verify/** or .swarm/**) is ever a seam.
 */
const isSource = (path: string): boolean => (CODE_FILE.test(path) || /\.(?:vue|svelte)$/.test(path)) && !/\.d\.[cm]?ts$/.test(path) && !TEST_PATH.test(path) && !ARTIFACT_PATH.test(path)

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

/**
 * Tasks in an earlier wave of the actual packing, else the depends_on closure. A task whose wave is
 * unknown (waveOf undefined) is never earlier (W1-A F19).
 */
function earlierWaves(task: PlanCheckTask, ctx: PlanCheckContext, tasks: readonly PlanCheckTask[]): PlanCheckTask[] {
  const mine = ctx.waveOf?.(task.task_id)
  if (mine === undefined) return dependsOnClosure(task, tasks)
  return tasks.filter(item => {
    const wave = ctx.waveOf?.(item.task_id)
    return item.task_id !== task.task_id && wave !== undefined && wave < mine
  })
}

/** Production source files a task's depends_on closure or an earlier wave edits (W1-A F19). */
function upstreamSources(task: PlanCheckTask, ctx: PlanCheckContext, tasks: readonly PlanCheckTask[]): Set<string> {
  const out = new Set<string>()
  for (const item of [...dependsOnClosure(task, tasks), ...earlierWaves(task, ctx, tasks)]) for (const path of list(item.edit_targets).map(filePathOf)) if (isSource(path)) out.add(path)
  return out
}

/**
 * The first seam a task crosses (source files only): (b) a depends_on upstream edits a source file
 * it edits or reads, then (a) a source file it edits imports, 1 hop only, a source file an earlier
 * wave edits. Docs, manifests, lockfiles, json/yml and .d.ts never are. A seam_contract silences it
 * only when its upstream_files name a real upstream production file (W1-A F19).
 */
function seamGap(task: PlanCheckTask, ctx: PlanCheckContext, tasks: readonly PlanCheckTask[]): string | undefined {
  const id = task.task_id
  const named = task.spec_card?.seam_contract
  if (named !== undefined) {
    const upstream = upstreamSources(task, ctx, tasks)
    if (list(named.upstream_files).some(path => upstream.has(filePathOf(path)))) return undefined
  }
  // FIX-LIVE-2b: a seam_contract that names the wrong file is told which file its seam is, not that it has none.
  const gap = (lead: string, owner: string, files: readonly string[]): string =>
    named === undefined
      ? `${id}: ${lead} but its spec_card has no seam_contract naming an upstream file: add seam_contract ${SPEC_CARD_SEAM_SHAPE}`
      : `${id}: seam_contract.upstream_files names ${list(named.upstream_files).join(', ') || 'nothing'}, but this task's seam with ${owner} is ${files.join(', ')}: put it in upstream_files, shape ${SPEC_CARD_SEAM_SHAPE}`
  const touched = [...new Set([...list(task.edit_targets), ...list(task.read_only_refs)].map(filePathOf))].filter(isSource)
  for (const item of dependsOnClosure(task, tasks)) {
    const shared = list(item.edit_targets).map(filePathOf).filter(path => isSource(path) && touched.includes(path))
    if (shared.length > 0) return gap(`builds on ${item.task_id}'s ${shared.slice(0, 3).join(', ')}`, item.task_id, shared.slice(0, 3))
  }
  if (ctx.importsOf === undefined) return undefined
  const editsOf = new Map<string, string>()
  for (const item of earlierWaves(task, ctx, tasks)) for (const path of list(item.edit_targets).map(filePathOf)) if (isSource(path) && !editsOf.has(path)) editsOf.set(path, item.task_id)
  if (editsOf.size === 0) return undefined
  for (const file of list(task.edit_targets).map(filePathOf).filter(isSource)) {
    for (const imported of ctx.importsOf(file)) {
      const owner = editsOf.get(imported)
      if (owner === undefined) continue
      // v0.1.17 live: an import alone is no dependency. When the task's own depends_on put it after the
      // owner, dropping that edge is a one-turn fix (receipts do not bind depends_on: no re-measure).
      const drop = list(task.depends_on).includes(owner) ? `; or, if ${id} uses nothing ${owner} changes, drop ${owner} from depends_on (no re-measure: file-disjoint tasks share a wave)` : ''
      return `${gap(`${file} imports ${imported}, which ${owner} edits in an earlier wave,`, owner, [imported])}${drop}`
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

  // v0.1.16 audit (P0-1a, W1-A F1, F19): only source code is a seam: a file a depends_on upstream
  // edits, or a 1-hop import of a file an earlier wave edits, listed or not.
  if (ctx.tasks !== undefined) {
    const gap = seamGap(task, ctx, ctx.tasks)
    if (gap !== undefined) out.push({ code: PLAN_CHECK_MISSING_SEAM, task_id: id, message: gap })
  }

  if (card.door_type === 'two_way' && ctx.oneWaySignals !== undefined) {
    const signalsOf = card.playbook === 'refactor' && ctx.refactorDoorSignals !== undefined ? ctx.refactorDoorSignals : ctx.oneWaySignals
    for (const target of list(task.edit_targets)) {
      const signals = signalsOf(filePathOf(target))
      if (signals.length > 0) {
        out.push({ code: PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR, task_id: id, message: `${id}: edits ${target} (${signals.join('+')}) but its spec_card says two_way; mark it one_way` })
        break
      }
    }
  }

  // v0.1.16 P0-3 (owner contract): a non-JS-only one_way task is proven by 0 waivers, the strict
  // audit, agent-lint and its PR-* at run time, so it needs no check here. A task that also edits JS
  // logic needs one for the JS files only (F7: its non-JS files are proven by those same four gates,
  // their revert advisory): a check that can kill the JS file's mutants, i.e. a test target, a
  // test-runner verify_cmd, or a PR-* no other task lists (the run-time proof still demands the kills).
  // Live Suite 2 (v0.1.16): a JS-only task too, unless a verify/ledger.tsv block / seam row pins every
  // JS file (a seam_contract alone defers nothing): jsProof refuses a JS file with mutable sites and
  // no kill, so that plan could only ever block.
  if (card.door_type === 'one_way') {
    const targets = list(task.edit_targets).map(filePathOf)
    const js = targets.filter(path => classifyOneWayPath(path) === 'js')
    const others = (ctx.tasks ?? []).filter(item => item.task_id !== id).flatMap(item => list(item.produces_proofs))
    const owned = list(task.produces_proofs).some(proof => /^PR-/.test(proof) && !others.includes(proof))
    const runner = typeof task.verify_cmd === 'string' && isTestRunnerCommand(task.verify_cmd)
    if (js.length > 0 && !js.every(path => ctx.modelPinned?.(path) === true) && !targets.some(isTestFilePath) && !owned && !runner) {
      // Price arithmetic alone (no refactor door signal) also has the refactor route, never settlement code.
      const { oneWaySignals, refactorDoorSignals } = ctx
      const mathOnly = card.playbook !== 'refactor' && oneWaySignals !== undefined && refactorDoorSignals !== undefined && js.every(path => oneWaySignals(path).includes('money') && refactorDoorSignals(path).length === 0)
      out.push({ code: PLAN_CHECK_ONE_WAY_NEEDS_CHECK, task_id: id, message: `${needsCheckMessage(id, js)}${mathOnly ? `; or, if ${js.join(', ')} keeps its results (price arithmetic only), playbook refactor two_way` : ''}` })
    }
  }
  return out
}

/** F2: the exact fix, with an example test path beside the first JS file's name. */
function needsCheckMessage(id: string, js: readonly string[]): string {
  const files = `${js.slice(0, 3).join(', ')}${js.length > 3 ? ` (+${js.length - 3})` : ''}`
  const first = (js[0] as string).split('/').pop() as string
  const dot = first.lastIndexOf('.')
  const example = `test/${first.slice(0, dot)}.test${first.slice(dot)}`
  return `${id}: one_way edits JS ${files} with no check that can kill its mutants: add a test file to edit_targets (e.g. ${example}), make verify_cmd a test runner (e.g. node --test), or list in produces_proofs a PR-* no other task lists`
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

// ---------------------------------------------------------------------------------------------
// v0.1.17 audit: SLICE_WINDOW_TOO_WIDE. orch-w1 could not see the test monolith's symbols, so it
// asked for ProbeSiteHealthJobTest.php:1-1310 (half the file) and, on MUST_SPLIT, split the task
// into T2a/T2b/T2c that each kept the same half-file block. A window that wide is not a slice.

export const SLICE_WINDOW_TOO_WIDE = 'SLICE_WINDOW_TOO_WIDE'
/** A sliced file above this many estimated tokens has its windows held to the two caps below. */
export const SLICE_WINDOW_FILE_MIN_TOKENS = 30_000
export const SLICE_WINDOW_MAX_LINES = 400
export const SLICE_WINDOW_MAX_TOKENS = 14_000
export const SLICE_WINDOW_ADVICE =
  'Narrow `edit_slices` to disjoint surgical windows (`header` + specific `[FIXTURE/SETUP]` / target methods + `eof_append`, typically <= 300 combined lines) instead of splitting into T2a/T2b/T2c with the same half-file block.'

/** One injected window of a sliced file: its lines, its ~tokens and the declarations that start inside it. */
export type SliceWindowFact = { path: string; fileTokens: number; start: number; end: number; tokens: number; symbols: readonly { name: string; start: number; end: number }[] }

/** The windows over SLICE_WINDOW_MAX_LINES lines or SLICE_WINDOW_MAX_TOKENS tokens of a file over SLICE_WINDOW_FILE_MIN_TOKENS. */
export function tooWideSliceWindows(windows: readonly SliceWindowFact[]): SliceWindowFact[] {
  return windows.filter(window => window.fileTokens > SLICE_WINDOW_FILE_MIN_TOKENS && (window.end - window.start + 1 > SLICE_WINDOW_MAX_LINES || window.tokens > SLICE_WINDOW_MAX_TOKENS))
}

/** The refusal text (no code prefix) naming each window (path:a-b, lines, tokens, the symbol ranges inside it) and the fix. */
export function sliceWindowTooWideMessage(taskId: string, wide: readonly SliceWindowFact[]): string {
  const named = wide.map(window => {
    const inside = window.symbols.map(symbol => `${symbol.name} L${symbol.start}-${symbol.end}`)
    const list = inside.length <= 6 ? inside.join(', ') : `${inside.slice(0, 6).join(', ')} +${inside.length - 6} more`
    return `${window.path}:${window.start}-${window.end} is ${window.end - window.start + 1} lines (~${window.tokens.toLocaleString('en-US')} tokens; cap ${SLICE_WINDOW_MAX_LINES} lines / ${SLICE_WINDOW_MAX_TOKENS.toLocaleString('en-US')} tokens on a file of ~${window.fileTokens.toLocaleString('en-US')} tokens) holding ${inside.length} symbols${list === '' ? '' : ` (${list})`}`
  })
  return `${taskId}: ${named.join('; ')}. ${SLICE_WINDOW_ADVICE}`
}

/** F8: the non-blocking plan-wide warnings (literal spray); none for a plan with no spec_card. */
export function planCheckWarnings(input: Pick<PlanCheckInput, 'tasks'> & Partial<PlanCheckInput>): PlanWarning[] {
  const sprayed = sprayedLiterals(input.tasks)
  return sprayed === undefined ? [] : [sprayed]
}

/** The per-task card checks (all but DROPPED_LITERAL); a task without a spec_card has none. */
export function planCheckTask(task: PlanCheckTask, ctx: PlanCheckContext = {}): PlanIssue[] {
  return cardIssues(task, ctx)
}

/** Every blocking plan issue: per-task card checks, then mission literals no task carries verbatim (warnings: planCheckWarnings). */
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
