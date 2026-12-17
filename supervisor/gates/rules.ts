// v0.2 E10.1 (#24, design §3.8): the rule registry. Each rule that plan-check, measure, spawn-gate,
// the executor and the planner/reviewer prompts used to encode on their own is declared here once:
// its id, its kind (an invariant refuses; an advisory is reported and never refuses, D4/ADR-0005),
// when it applies, its check, its message and the prompt text that tells an agent about it. Every
// site evaluates the same entry, so a rule changed here changes every site together. A grant is the
// other kind of entry: a permission the executor gives (never a finding, never refused).
import { normalizeRepoPath } from '../../shared/canonical'
import { SPEC_CARD_SEAM_SHAPE, boundarySideOf } from '../../shared/schemas'
import type { TaskPacket } from '../../shared/schemas'
import { isVerifyOutputPath } from '../../shared/verify-paths'
import { isTestFilePath, isTestRunnerCommand } from '../anti-slack'
import { classifyOneWayPath } from '../one-way-proof'
import { ARTIFACT_PATH, CODE_FILE, TEST_PATH } from '../plan-prep'
import { CswarmError } from '../support'

/** A checked rule's kind: an invariant finding refuses; an advisory one is reported and never refuses. */
export type RuleKind = 'invariant' | 'advisory'
/** Where a rule is checked or told: the sites that used to disagree about it. */
export type RuleSite = 'plan-check' | 'measure' | 'spawn-gate' | 'executor' | 'planner-prompt' | 'reviewer-prompt'

/**
 * One rule. `applies` gates it on the facts, `check` returns the finding's detail (undefined: it
 * holds), `message` renders that detail, and `promptText` (when an agent is told the rule) is the
 * fragment the planner or reviewer prompt is built from.
 */
export type Rule<F, D> = {
  readonly id: string
  kind: RuleKind
  readonly sites: readonly RuleSite[]
  readonly applies: (facts: F) => boolean
  readonly check: (facts: F) => D | undefined
  readonly message: (facts: F, detail: D) => string
  readonly promptText?: string
}

/**
 * A permission, not a check: `grants` holds when the executor allows what the facts describe. A grant
 * has no finding, so evaluateRule, isBlocking and the measure/plan-check enforcers never see one.
 */
export type Grant<F> = {
  readonly id: string
  readonly kind: 'grant'
  readonly sites: readonly RuleSite[]
  readonly applies: (facts: F) => boolean
  readonly grants: (facts: F) => boolean
  readonly promptText?: string
}

/** Does `entry` grant what `facts` describe? */
export const isGranted = <F>(entry: Grant<F>, facts: F): boolean => entry.applies(facts) && entry.grants(facts)

/** A rule's result on one set of facts. */
export type RuleFinding = { id: string; kind: RuleKind; message: string }

const rule = <F, D>(entry: Rule<F, D>): Rule<F, D> => entry

/** The finding of `entry` on `facts`, or undefined when it does not apply or holds. */
export function evaluateRule<F, D>(entry: Rule<F, D>, facts: F): RuleFinding | undefined {
  if (!entry.applies(facts)) return undefined
  const detail = entry.check(facts)
  return detail === undefined ? undefined : { id: entry.id, kind: entry.kind, message: entry.message(facts, detail) }
}

/** An invariant finding refuses; an advisory one never does. */
export const isBlocking = (finding: { kind: RuleKind }): boolean => finding.kind === 'invariant'

/** v0.2 E10.7b (#147): the shape of a rule id (its code), as advisory telemetry and the reviewer prompt accept it. */
export const ADVISORY_RULE_ID = /^[A-Z][A-Z0-9_]*$/

// ---------------------------------------------------------------------------------------------
// Rule ids (each defined here only)

export const PLAN_CHECK_DROPPED_LITERAL = 'PLAN_CHECK_DROPPED_LITERAL'
export const PLAN_CHECK_DROPPED_HEURISTIC_LITERAL = 'PLAN_CHECK_DROPPED_HEURISTIC_LITERAL'
export const PLAN_CHECK_MISSING_BOUNDARIES = 'PLAN_CHECK_MISSING_BOUNDARIES'
export const PLAN_CHECK_INCOMPLETE_ERROR_PARTITION = 'PLAN_CHECK_INCOMPLETE_ERROR_PARTITION'
export const PLAN_CHECK_MISSING_SEAM = 'PLAN_CHECK_MISSING_SEAM'
export const PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR = 'PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'
export const PLAN_CHECK_ONE_WAY_NEEDS_CHECK = 'PLAN_CHECK_ONE_WAY_NEEDS_CHECK'
export const SLICE_WINDOW_TOO_WIDE = 'SLICE_WINDOW_TOO_WIDE'
export const TASK_TOO_MUCH_WORK = 'TASK_TOO_MUCH_WORK'
export const TASK_TOO_MANY_BEHAVIOURS = 'TASK_TOO_MANY_BEHAVIOURS'
export const TASK_TOO_CROWDED = 'TASK_TOO_CROWDED'
export const PLAN_CHECK_SPRAYED_LITERALS = 'PLAN_CHECK_SPRAYED_LITERALS'
/** Grant ids are lower-case kebab: a permission, never a failure code. */
export const PROOF_ARTIFACT_GRANT = 'proof-artifact-scope'

// ---------------------------------------------------------------------------------------------
// Spec-card rules (plan-check, measure and spawn-gate; the planner prompt's 2c line)

export type PlanCheckTask = Pick<TaskPacket, 'task_id' | 'contract' | 'edit_targets' | 'read_only_refs' | 'depends_on' | 'spec_card'> & { produces_proofs?: readonly string[]; verify_cmd?: string }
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
}
/** The facts a spec-card rule is checked on: one task and what is known of its plan and repo. */
export type CardFacts = { task: PlanCheckTask; ctx: PlanCheckContext }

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

/** Production source files a task's depends_on closure edits (W1-A F19). */
function upstreamSources(closure: readonly PlanCheckTask[]): Set<string> {
  const out = new Set<string>()
  for (const item of closure) for (const path of list(item.edit_targets).map(filePathOf)) if (isSource(path)) out.add(path)
  return out
}

/**
 * v0.2 E7.13 (#225): a missing seam as data. `owner` and `files` are the seam the refusal names;
 * `via` says how it was found (`edit`: the task edits or reads a file a dependency edits; `import`:
 * a file it edits imports one). For `import`, `imports` lists every 1-hop import edge into a file
 * its depends_on closure edits, one row per (file, owning task), so a caller can tell a seam with a
 * single upstream task from an ambiguous one.
 */
export type SeamGap = {
  task_id: string
  owner: string
  files: readonly string[]
  via: 'edit' | 'import'
  imports: readonly { file: string; owner: string }[]
  message: string
}

/**
 * The first seam a task crosses (source files only): (b) a task in its depends_on closure edits a
 * source file it edits or reads, then (a) a source file it edits imports, 1 hop only, a source file
 * such a task edits. Docs, manifests, lockfiles, json/yml and .d.ts never are. A seam_contract
 * silences it only when its upstream_files name a real upstream production file (W1-A F19).
 * v0.2 E7.9 (#69, audit F26): computed on the dependency graph only, never on wave placement, so
 * re-packing a plan (a seam_contract's bytes change its measured size) cannot add or remove a seam.
 */
export function seamGap(task: PlanCheckTask, ctx: PlanCheckContext, tasks: readonly PlanCheckTask[] = ctx.tasks ?? []): SeamGap | undefined {
  const id = task.task_id
  const named = task.spec_card?.seam_contract
  const closure = dependsOnClosure(task, tasks)
  if (named !== undefined) {
    const upstream = upstreamSources(closure)
    if (list(named.upstream_files).some(path => upstream.has(filePathOf(path)))) return undefined
  }
  // FIX-LIVE-2b: a seam_contract that names the wrong file is told which file its seam is, not that it has none.
  const gap = (lead: string, owner: string, files: readonly string[]): string =>
    named === undefined
      ? `${id}: ${lead} but its spec_card has no seam_contract naming an upstream file: add seam_contract ${SPEC_CARD_SEAM_SHAPE}`
      : `${id}: seam_contract.upstream_files names ${list(named.upstream_files).join(', ') || 'nothing'}, but this task's seam with ${owner} is ${files.join(', ')}: put it in upstream_files, shape ${SPEC_CARD_SEAM_SHAPE}`
  const touched = [...new Set([...list(task.edit_targets), ...list(task.read_only_refs)].map(filePathOf))].filter(isSource)
  for (const item of closure) {
    const shared = list(item.edit_targets).map(filePathOf).filter(path => isSource(path) && touched.includes(path))
    if (shared.length > 0) {
      const files = shared.slice(0, 3)
      return { task_id: id, owner: item.task_id, files, via: 'edit', imports: [], message: gap(`builds on ${item.task_id}'s ${files.join(', ')}`, item.task_id, files) }
    }
  }
  if (ctx.importsOf === undefined) return undefined
  const editsOf = new Map<string, string[]>()
  for (const item of closure) {
    for (const path of list(item.edit_targets).map(filePathOf)) {
      if (!isSource(path)) continue
      const owners = editsOf.get(path) ?? []
      if (!owners.includes(item.task_id)) editsOf.set(path, [...owners, item.task_id])
    }
  }
  if (editsOf.size === 0) return undefined
  const imports: { file: string; owner: string; importer: string }[] = []
  for (const file of list(task.edit_targets).map(filePathOf).filter(isSource)) {
    for (const imported of ctx.importsOf(file)) {
      for (const owner of editsOf.get(imported) ?? []) {
        if (!imports.some(edge => edge.file === imported && edge.owner === owner)) imports.push({ file: imported, owner, importer: file })
      }
    }
  }
  const first = imports[0]
  if (first === undefined) return undefined
  const { file: imported, owner, importer } = first
  // v0.1.17 live: an import alone is no dependency. When the task's own depends_on put it after the
  // owner, dropping that edge is a one-turn fix (receipts do not bind depends_on: no re-measure).
  const drop = list(task.depends_on).includes(owner) ? `; or, if ${id} uses nothing ${owner} changes, drop ${owner} from depends_on (no re-measure: file-disjoint tasks share a wave)` : ''
  return {
    task_id: id,
    owner,
    files: [imported],
    via: 'import',
    imports: imports.map(edge => ({ file: edge.file, owner: edge.owner })),
    message: `${gap(`${importer} imports ${imported}, which its dependency ${owner} edits,`, owner, [imported])}${drop}`,
  }
}

/** A repo path without its `:start-end` range, canonical when possible. */
function filePathOf(ref: string): string {
  const parsed = normalizeRepoPath(ref, { allowLineRange: true, allowGlobs: false })
  return parsed.ok ? parsed.filePath : ref.replace(/:\d+(?:-\d+)?$/, '')
}

/** F2: the exact fix, with an example test path beside the first JS file's name. */
function needsCheckMessage(id: string, js: readonly string[]): string {
  const files = `${js.slice(0, 3).join(', ')}${js.length > 3 ? ` (+${js.length - 3})` : ''}`
  const first = (js[0] as string).split('/').pop() as string
  const dot = first.lastIndexOf('.')
  const example = `test/${first.slice(0, dot)}.test${first.slice(dot)}`
  return `${id}: one_way edits JS ${files} with no check that can kill its mutants: add a test file to edit_targets (e.g. ${example}), make verify_cmd a test runner (e.g. node --test), or list in produces_proofs a PR-* no other task lists`
}

const CARD_SITES: readonly RuleSite[] = ['plan-check', 'spawn-gate']
const carded = ({ task }: CardFacts): boolean => task.spec_card !== undefined

export const MISSING_BOUNDARIES_RULE = rule<CardFacts, { match: string; on: number; off: number }>({
  id: PLAN_CHECK_MISSING_BOUNDARIES,
  kind: 'invariant',
  sites: [...CARD_SITES, 'planner-prompt'],
  applies: carded,
  check: ({ task }) => {
    const card = task.spec_card
    if (card === undefined) return undefined
    const threshold = THRESHOLD_LOGIC.exec([task.contract, card.why, card.data_shape ?? ''].join('\n'))
    if (threshold === null) return undefined
    const rows: BoundaryRow[] = Array.isArray(card.boundary_matrix) ? (card.boundary_matrix as unknown[]).filter((row): row is BoundaryRow => typeof row === 'object' && row !== null) : []
    const { on, off, covered } = boundaryCounts(rows)
    return covered ? undefined : { match: threshold[0], on, off }
  },
  message: ({ task }, { match, on, off }) => `${task.task_id}: threshold logic (${JSON.stringify(match)}) needs boundary_matrix rows on both sides: ${BOUNDARY_HINT}; has ${on} on_point, ${off} off_point`,
  promptText: 'boundary_matrix [{case,input,expected,kind}] with kind "on_point"/"off_point" rows for thresholds',
})

export const INCOMPLETE_ERROR_PARTITION_RULE = rule<CardFacts, true>({
  id: PLAN_CHECK_INCOMPLETE_ERROR_PARTITION,
  kind: 'invariant',
  sites: [...CARD_SITES, 'planner-prompt'],
  applies: carded,
  check: ({ task }) => (list(task.spec_card?.error_partition).some(item => /^otherwise:/i.test(item.trim())) ? undefined : true),
  message: ({ task }) => `${task.task_id}: error_partition has no "otherwise:" rule for the errors it does not name`,
  promptText: 'error_partition ending "otherwise: ..."',
})

// v0.1.16 audit (P0-1a, W1-A F1, F19): only source code is a seam: a file a depends_on upstream
// edits, or a 1-hop import of a file such an upstream edits, listed or not (#69: never by wave).
export const MISSING_SEAM_RULE = rule<CardFacts, SeamGap>({
  id: PLAN_CHECK_MISSING_SEAM,
  kind: 'invariant',
  sites: [...CARD_SITES, 'planner-prompt'],
  applies: facts => carded(facts) && facts.ctx.tasks !== undefined,
  check: ({ task, ctx }) => seamGap(task, ctx, ctx.tasks ?? []),
  message: (_facts, gap) => gap.message,
  promptText: `seam_contract ${SPEC_CARD_SEAM_SHAPE} when it builds on an earlier task (upstream_files: that task's edited source files it relies on, not tests; invariant: the contract it relies on; checks over its files then run in its wave, not the earlier one)`,
})

// v0.2 E10.7 (#30, D4): door signals come from regex classifiers over file content (audit: ~30
// false-positive fixes), so a two_way card on a flagged file is an advisory, never a refusal. A card
// the planner marks one_way is still held to ONE_WAY_NEEDS_CHECK and the run-time one-way proof.
export const DOWNGRADED_ONE_WAY_DOOR_RULE = rule<CardFacts, { target: string; signals: string[] }>({
  id: PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR,
  kind: 'advisory',
  sites: [...CARD_SITES, 'measure', 'planner-prompt'],
  applies: ({ task, ctx }) => task.spec_card?.door_type === 'two_way' && ctx.oneWaySignals !== undefined,
  check: ({ task, ctx }) => {
    const signalsOf = task.spec_card?.playbook === 'refactor' && ctx.refactorDoorSignals !== undefined ? ctx.refactorDoorSignals : ctx.oneWaySignals
    if (signalsOf === undefined) return undefined
    for (const target of list(task.edit_targets)) {
      const signals = signalsOf(filePathOf(target))
      if (signals.length > 0) return { target, signals }
    }
    return undefined
  },
  message: ({ task }, { target, signals }) => `${task.task_id}: edits ${target} (${signals.join('+')}) but its spec_card says two_way; mark it one_way`,
  promptText:
    'door_type is one_way for money, migration, auth, public-export, destructive or prod-deploy edits, else two_way; a mission asking for a refactor (same results, new shape across callers) is playbook and task_mode refactor, two_way unless it touches settlement money (charges, escrow, balances; a [money-math] door is not), migrations, auth or prod deploy.',
})

// v0.1.16 P0-3 (owner contract): a non-JS-only one_way task is proven by 0 waivers, the strict
// audit, agent-lint and its PR-* at run time, so it needs no check here. A task that also edits JS
// logic needs one for the JS files only (F7: its non-JS files are proven by those same four gates,
// their revert advisory): a check that can kill the JS file's mutants, i.e. a test target, a
// test-runner verify_cmd, or a PR-* no other task lists (the run-time proof still demands the kills).
// Live Suite 2 (v0.1.16): a JS-only task too, unless a verify/ledger.tsv block / seam row pins every
// JS file (a seam_contract alone defers nothing): jsProof refuses a JS file with mutable sites and
// no kill, so that plan could only ever block.
export const ONE_WAY_NEEDS_CHECK_RULE = rule<CardFacts, { js: string[]; mathOnly: boolean }>({
  id: PLAN_CHECK_ONE_WAY_NEEDS_CHECK,
  kind: 'invariant',
  sites: CARD_SITES,
  applies: ({ task }) => task.spec_card?.door_type === 'one_way',
  check: ({ task, ctx }) => {
    const id = task.task_id
    const targets = list(task.edit_targets).map(filePathOf)
    const js = targets.filter(path => classifyOneWayPath(path) === 'js')
    const others = (ctx.tasks ?? []).filter(item => item.task_id !== id).flatMap(item => list(item.produces_proofs))
    const owned = list(task.produces_proofs).some(proof => /^PR-/.test(proof) && !others.includes(proof))
    const runner = typeof task.verify_cmd === 'string' && isTestRunnerCommand(task.verify_cmd)
    if (js.length === 0 || js.every(path => ctx.modelPinned?.(path) === true) || targets.some(isTestFilePath) || owned || runner) return undefined
    // Price arithmetic alone (no refactor door signal) also has the refactor route, never settlement code.
    const { oneWaySignals, refactorDoorSignals } = ctx
    const mathOnly = task.spec_card?.playbook !== 'refactor' && oneWaySignals !== undefined && refactorDoorSignals !== undefined && js.every(path => oneWaySignals(path).includes('money') && refactorDoorSignals(path).length === 0)
    return { js, mathOnly }
  },
  message: ({ task }, { js, mathOnly }) => `${needsCheckMessage(task.task_id, js)}${mathOnly ? `; or, if ${js.join(', ')} keeps its results (price arithmetic only), playbook refactor two_way` : ''}`,
})

/** The per-task spec-card rules, in the order their findings are reported. */
export const CARD_RULES = [MISSING_BOUNDARIES_RULE, INCOMPLETE_ERROR_PARTITION_RULE, MISSING_SEAM_RULE, DOWNGRADED_ONE_WAY_DOOR_RULE, ONE_WAY_NEEDS_CHECK_RULE] as readonly Rule<CardFacts, unknown>[]

/** The findings of every spec-card rule on one task (a task without a card has none). */
export function cardFindings(facts: CardFacts): (RuleFinding & { task_id: string })[] {
  return CARD_RULES.flatMap(entry => {
    const finding = evaluateRule(entry, facts)
    return finding === undefined ? [] : [{ ...finding, task_id: facts.task.task_id }]
  })
}

// ---------------------------------------------------------------------------------------------
// Plan-wide literal rule (plan-check; the planner prompt's verbatim_literals line)

/** One mission literal, the texts the plan carries, and the near-miss lookup (built only when needed). */
export type LiteralFacts = { literal: string; carried: readonly string[]; nearMissOf: (literal: string) => string | undefined }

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

export const DROPPED_LITERAL_RULE = rule<LiteralFacts, { near: string | undefined }>({
  id: PLAN_CHECK_DROPPED_LITERAL,
  kind: 'invariant',
  sites: ['plan-check', 'planner-prompt'],
  applies: ({ literal }) => literal !== '',
  check: ({ literal, carried, nearMissOf }) => (carried.some(item => containsVerbatim(item, literal)) ? undefined : { near: nearMissOf(literal) }),
  message: ({ literal }, { near }) =>
    near === undefined
      ? `mission literal ${JSON.stringify(literal)} is in no task's spec_card.verbatim_literals or contract`
      : `mission literal ${JSON.stringify(literal)} is in no task's spec_card.verbatim_literals or contract; ${JSON.stringify(near)} looks like a paraphrase of it`,
  promptText: 'verbatim_literals: ONLY the mission literals the files this task edits must contain, copied exactly',
})

/**
 * v0.2 E10.7 (#30, F29, D4): a literal the extractor guessed from unquoted prose (an ALL_CAPS word,
 * a header, a status, an export name, anything from the hydrated ticket context) that no task
 * carries. Live run 2: 8 of 9 literal refusals were such guesses (env and log names from ticket
 * prose), so it is reported, never refused. A literal the mission quotes stays DROPPED_LITERAL_RULE.
 */
export const DROPPED_HEURISTIC_LITERAL_RULE = rule<LiteralFacts, { near: string | undefined }>({
  id: PLAN_CHECK_DROPPED_HEURISTIC_LITERAL,
  kind: 'advisory',
  sites: ['plan-check'],
  applies: DROPPED_LITERAL_RULE.applies,
  check: DROPPED_LITERAL_RULE.check,
  message: ({ literal }, { near }) =>
    `literal ${JSON.stringify(literal)} (guessed from unquoted mission or ticket text) is in no task's spec_card.verbatim_literals or contract${near === undefined ? '' : `; ${JSON.stringify(near)} looks like a paraphrase of it`}; carry it only if a task's files must contain it`,
})

/**
 * F3 + F8: >= SPRAY_MIN literals each in the spec_card of >= SPRAY_MIN tasks looks like a copied list,
 * not per-task literals (agent-lint fails each one a task's own files never contain). Tasks may
 * genuinely share literals, so it is an advisory, never a refusal.
 */
export const SPRAY_MIN = 3

/** The carded tasks of a plan: each task's id and its spec_card's verbatim_literals. */
export type SprayFacts = { cards: readonly { id: string; literals: ReadonlySet<string> }[] }

export const SPRAYED_LITERALS_RULE = rule<SprayFacts, { shared: string[]; ids: string[] }>({
  id: PLAN_CHECK_SPRAYED_LITERALS,
  kind: 'advisory',
  sites: ['plan-check'],
  applies: ({ cards }) => cards.length > 0,
  check: ({ cards }) => {
    const all = [...new Set(cards.flatMap(card => [...card.literals]))]
    const shared = all.filter(literal => cards.filter(card => card.literals.has(literal)).length >= SPRAY_MIN)
    if (shared.length < SPRAY_MIN) return undefined
    return { shared, ids: cards.filter(card => shared.some(literal => card.literals.has(literal))).map(card => card.id) }
  },
  message: (_facts, { shared, ids }) => {
    const named = `${shared.slice(0, 5).map(item => JSON.stringify(item)).join(', ')}${shared.length > 5 ? ` (+${shared.length - 5})` : ''}`
    return `${shared.length} literals (${named}) are each in the spec_card.verbatim_literals of ${SPRAY_MIN} or more tasks (${ids.join(', ')}); keep in each task's verbatim_literals only the literals its own edit_targets must contain (agent-lint fails a task whose files lack one)`
  },
})

// ---------------------------------------------------------------------------------------------
// v0.1.17 audit: SLICE_WINDOW_TOO_WIDE. orch-w1 could not see the test monolith's symbols, so it
// asked for ProbeSiteHealthJobTest.php:1-1310 (half the file) and, on MUST_SPLIT, split the task
// into T2a/T2b/T2c that each kept the same half-file block. A window that wide is not a slice.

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

export const SLICE_WINDOW_TOO_WIDE_RULE = rule<{ taskId: string; windows: readonly SliceWindowFact[] }, SliceWindowFact[]>({
  id: SLICE_WINDOW_TOO_WIDE,
  kind: 'invariant',
  sites: ['measure', 'planner-prompt'],
  applies: () => true,
  check: ({ windows }) => {
    const wide = tooWideSliceWindows(windows)
    return wide.length > 0 ? wide : undefined
  },
  message: ({ taskId }, wide) => sliceWindowTooWideMessage(taskId, wide),
  promptText: 'disjoint windows: header, [FIXTURE/SETUP] and target methods, eof_append, never a half-file block',
})

// ---------------------------------------------------------------------------------------------
// Measure's planner gates (v0.1.17 live runs): work, behaviours and crowding of an admitted task.
// v0.2 E7.2 (#62, D4): their limits were tuned on 21 tasks in one repo, so they are advisories: the
// task is admitted and the finding is shown with its receipt and recorded in advisory telemetry.

/** v0.1.17: the share of max_initial_allowed a task over 2+ sliced monoliths may fill (TASK_TOO_CROWDED above it). */
export const CROWDED_SLICED_RATIO = 0.85
/** v0.1.17: the longest sonnet contract admitted (live: finished <= 243 words, out of turns >= 320). */
export const CONTRACT_WORK_MAX_WORDS = 280
/**
 * v0.1.17 live runs 13/15/19/21: the most "X -> Y" input->outcome rules a sonnet contract may
 * specify. Every finished sonnet task had <= 5; every #4150 task that ran out of turns had 8-10
 * (run 21's T1 at only 220 words had 8). A heuristic from 21 live tasks, between the two groups.
 * v0.2 E7.2 (#62): counted as distinct X -> Y changes (countOutcomeRules in measure-task).
 */
export const CONTRACT_MAX_OUTCOME_RULES = 6

/** What measure knows of an ADMIT candidate when its planner gates run (`plannerGated` false: an engine-authored or MUST_SPLIT task). */
export type WorkloadFacts = {
  taskId: string
  tier: string
  plannerGated: boolean
  maxTurns: number
  contractWords: number
  outcomeRules: number
  /** Each sliced edit target with the tokens of its injected windows. */
  sliced: readonly { path: string; tokens: number }[]
  measuredInitial: number
  maxInitialAllowed: number
  /** How TASK_TOO_CROWDED asks the planner to split: measure owns the wording (spec/phase17 #25 pins it there). */
  crowdedSplitAdvice: string
}

const plannerSonnet = (facts: WorkloadFacts): boolean => facts.plannerGated && facts.tier === 'sonnet'

export const TASK_TOO_MUCH_WORK_RULE = rule<WorkloadFacts, number>({
  id: TASK_TOO_MUCH_WORK,
  kind: 'advisory',
  sites: ['measure'],
  applies: plannerSonnet,
  check: ({ contractWords }) => (contractWords > CONTRACT_WORK_MAX_WORDS ? contractWords : undefined),
  message: ({ taskId, maxTurns }, words) =>
    `${taskId}'s contract is ${words} words (over ${CONTRACT_WORK_MAX_WORDS}): more work than one ${maxTurns}-turn worker finished in any live run; split the work into tasks of one behavior each (the later ones depends_on the earlier), do not shorten the contract by dropping detail, then measure each`,
})

export const TASK_TOO_MANY_BEHAVIOURS_RULE = rule<WorkloadFacts, number>({
  id: TASK_TOO_MANY_BEHAVIOURS,
  kind: 'advisory',
  sites: ['measure'],
  applies: plannerSonnet,
  check: ({ outcomeRules }) => (outcomeRules > CONTRACT_MAX_OUTCOME_RULES ? outcomeRules : undefined),
  message: ({ taskId, maxTurns }, rules) =>
    `${taskId}'s contract specifies ${rules} input->outcome rules (over ${CONTRACT_MAX_OUTCOME_RULES}): no ${maxTurns}-turn worker finished that many in any live run; split it into tasks of at most ${CONTRACT_MAX_OUTCOME_RULES} rules each, one behaviour group per task with the tests that prove it (a refactor its own first task; each later task depends_on the one whose code it builds on), then measure each`,
})

export const TASK_TOO_CROWDED_RULE = rule<WorkloadFacts, true>({
  id: TASK_TOO_CROWDED,
  kind: 'advisory',
  sites: ['measure'],
  applies: facts => facts.plannerGated && facts.sliced.length >= 2,
  check: ({ measuredInitial, maxInitialAllowed }) => (measuredInitial > Math.floor(maxInitialAllowed * CROWDED_SLICED_RATIO) ? true : undefined),
  message: ({ taskId, sliced, measuredInitial, maxInitialAllowed, crowdedSplitAdvice }) =>
    `${taskId} edits ${sliced.length} sliced monoliths (${sliced.map(item => `${item.path} ~${item.tokens} tokens`).join(', ')}) and its starting context measures ${measuredInitial} of the ${maxInitialAllowed}-token context window allowance (over ${Math.round(CROWDED_SLICED_RATIO * 100)}%), leaving a worker no room to work: ${crowdedSplitAdvice}`,
})

/** Measure's planner gates, in the order they are checked. */
export const WORKLOAD_RULES = [TASK_TOO_MUCH_WORK_RULE, TASK_TOO_MANY_BEHAVIOURS_RULE, TASK_TOO_CROWDED_RULE] as readonly Rule<WorkloadFacts, unknown>[]

// ---------------------------------------------------------------------------------------------
// Proof-artifact scope (executor grants it; the reviewer prompt tells the reviewer)

/**
 * v0.1.16: with verification on, a worker may write verify/ledger.tsv and verify/models/*.model.mjs
 * besides its edit targets (the executor's `verifyOutputs`). The executor's scope check allows them
 * through this grant, and the reviewer prompt says so. `isVerifyOutputPath` (shared/verify-paths,
 * pure so shared/ code can use it too) is the one definition of which paths these are.
 */
export const PROOF_ARTIFACT_GRANT_RULE: Grant<{ file: string; verifyOutputs: boolean }> = {
  id: PROOF_ARTIFACT_GRANT,
  kind: 'grant',
  sites: ['executor', 'reviewer-prompt'],
  applies: ({ verifyOutputs }) => verifyOutputs,
  grants: ({ file }) => isVerifyOutputPath(file),
  promptText: 'verify/ledger.tsv and verify/models/*.model.mjs are proof artifacts any worker may edit, never a scope violation; never ask to revert or weaken a model or hand-edit a ledger row',
}

/** The executor's scope check: may a worker write `file` besides its edit targets? */
export const proofArtifactGranted = (file: string, verifyOutputs: boolean): boolean => isGranted(PROOF_ARTIFACT_GRANT_RULE, { file, verifyOutputs })

// ---------------------------------------------------------------------------------------------
// The registry

/** A registry entry: a checked rule or a grant. */
export type RegistryEntry = Rule<never, never> | Grant<never>

/** Every rule and grant, each once. */
export const RULES: readonly RegistryEntry[] = [
  ...CARD_RULES,
  DROPPED_LITERAL_RULE,
  DROPPED_HEURISTIC_LITERAL_RULE,
  SPRAYED_LITERALS_RULE,
  SLICE_WINDOW_TOO_WIDE_RULE,
  ...WORKLOAD_RULES,
  PROOF_ARTIFACT_GRANT_RULE,
] as unknown as readonly RegistryEntry[]

/** The entry with this id; throws on an unknown id (a typo is a bug, never a silent pass). */
export function ruleById(id: string): RegistryEntry {
  const found = RULES.find(entry => entry.id === id)
  if (found === undefined) throw new CswarmError('INTERNAL_ERROR', `unknown rule id ${id}`)
  return found
}

/**
 * TEST-ONLY: changes a checked rule's kind for every site at once and returns the previous kind, so
 * a spec can show that every site follows the registry. It mutates the process-wide registry, so a
 * long-running engine must never call it (it would leak into every later mission); a rule's real
 * kind is changed by editing its entry here (D4: #30 demotes heuristics to advisory). A grant has no
 * kind to change.
 */
export function setRuleKind(id: string, kind: RuleKind): RuleKind {
  const entry = ruleById(id)
  if (entry.kind === 'grant') throw new CswarmError('INTERNAL_ERROR', `${id} is a grant, not a checked rule`)
  const previous = entry.kind
  ;(entry as Rule<never, never>).kind = kind
  return previous
}

/** The prompt fragment that tells an agent about rule `id`; throws when the rule has none. */
export function promptTextOf(id: string): string {
  const fragment = ruleById(id).promptText
  if (fragment === undefined) throw new CswarmError('INTERNAL_ERROR', `rule ${id} has no prompt text`)
  return fragment
}
