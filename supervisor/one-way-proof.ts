// v0.1.16 audit fix P0-3: what proves a one-way door, one rule per changed file, by its type.
//
// NEUTRAL (tests, docs, verify/**, .swarm/**, whole-file deletions, comment-only JS) needs nothing.
// JS (.js .mjs .cjs .ts .mts .cts .jsx .tsx): a passing block / seam model row pins it, or >= 1 of
// its OWN changed-line mutants was tested and every one detected (>= 1 real kill), or, with no
// mutable changed line, its revert mutant (the file restored to base) fails verify_cmd or a
// task-owned PR-*. A refactor whose revert survives is accepted and labelled unproven.
// NON-JS (everything else): the revert mutant of all of them together is detected the same way.
// Both: 0 counted waivers, the strict workflow audit on touched .github files, agent-lint on the
// NON-JS files, every task-owned PR-* exits 0 and writes no tracked file or edit target.
// Pure: the engine gathers the facts and runs the revert mutants.

import { isTestFilePath } from './anti-slack'

export type OneWayClass = 'js' | 'non-js' | 'neutral'
export type OneWayMutants = { killed: number; tested: number; timedOut: number }
/** A changed file that needs a proof: its own changed-line mutable sites and mutant tally. */
export type OneWayFile = { path: string; cls: 'js' | 'non-js'; sites: number; mutants: OneWayMutants }
export type OneWayWaiver = { gate: string; reason: string; excused_files?: readonly string[] }
/** A passing block / seam row pinning a changed file: its tier, its own `verify mutate` tally, the files it pins. */
export type OneWayModel = { id: string; tier: string; mutants: { killed: number; tested: number } | undefined; files: readonly string[] }
/** A task-owned PR-* run: `modified` = tracked files / edit targets it wrote (restored), `removed` = untracked output it left (deleted). */
export type OneWayProofRun = { id: string; cmd: string; exitCode: number; timedOut: boolean; modified: readonly string[]; removed: readonly string[] }
export type OneWayProofs = { runs: readonly OneWayProofRun[]; shared: readonly string[] }
export type OneWayLint = { code: string; file: string; line?: number }
export type OneWayAudit = { warnings: readonly { rule: string; file: string; line: number }[]; waivers: readonly { rule: string; file: string; line: number; preexisting: boolean }[] }
/** A revert mutant's result: `by` = the command that failed on it (verify_cmd or a PR-* id). */
export type OneWayRevert = { detected: boolean; by: string }
/** `planFault`: no worker edit can fix it (no gatefix pass). */
export type OneWayVerdict = { ok: true; notes: string[] } | { ok: false; code: 'ONE_WAY_DOOR_WAIVER_REFUSED' | 'ONE_WAY_DOOR_UNPROVEN'; detail: string; planFault: boolean }

const JS_EXTS: ReadonlySet<string> = new Set(['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'jsx', 'tsx'])
const NEUTRAL_EXTS: ReadonlySet<string> = new Set(['md', 'mdx', 'markdown', 'txt', 'rst', 'adoc'])
const NEUTRAL_NAMES: ReadonlySet<string> = new Set(['license', 'licence', 'notice', 'authors', 'changelog', 'readme'])
/** The gates the per-file proof stands in for: their waivers are never counted. */
const REPLACED_GATES: ReadonlySet<string> = new Set(['micro_mutation', 'wiring', 'vacuous_test', 'layout_or_copy'])

const baseOf = (path: string): string => path.split('/').pop() ?? ''
const extOf = (path: string): string => {
  const base = baseOf(path).toLowerCase()
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1)
}
/** `.tf`, or the bare name of a file without one (`Makefile`). */
const kindOf = (path: string): string => (extOf(path) === '' ? baseOf(path) : `.${extOf(path)}`)

/** By path alone: neutral docs and swarm / verify bookkeeping, JS (never a `.d.ts`), else non-JS. */
export function classifyOneWayPath(path: string): OneWayClass {
  const base = baseOf(path).toLowerCase()
  if (path.startsWith('verify/') || path.startsWith('.swarm/') || isTestFilePath(path) || NEUTRAL_EXTS.has(extOf(path)) || NEUTRAL_NAMES.has(base)) return 'neutral'
  return JS_EXTS.has(extOf(path)) && !/\.d\.[cm]?ts$/.test(base) ? 'js' : 'non-js'
}

/** JS source with comments and whitespace outside string literals dropped (regex literals are not parsed). */
export function jsCodeOf(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i] as string
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
    } else {
      if (!/\s/.test(c)) out += c
      i += 1
    }
  }
  return out
}

/** A changed file's class: a deletion or a comment-only JS edit is neutral. */
export function classifyOneWayFile(file: { path: string; deleted: boolean; before: string; after: string }): OneWayClass {
  if (file.deleted) return 'neutral'
  const cls = classifyOneWayPath(file.path)
  return cls === 'js' && jsCodeOf(file.before) === jsCodeOf(file.after) ? 'neutral' : cls
}

/** The waivers a one-way door may not pass on: all but those of the gates the per-file proof replaces. */
export function countedOneWayWaivers(waivers: readonly OneWayWaiver[]): OneWayWaiver[] {
  return waivers.filter(waiver => !REPLACED_GATES.has(waiver.gate))
}

/** >= 1 own mutant tested, every one killed or timed out, and >= 1 real kill. */
export function mutantsHold(m: OneWayMutants): boolean {
  return m.tested >= 1 && m.killed >= 1 && m.killed + m.timedOut === m.tested
}

/** Does a passing model row prove its pinned files (exhaustive, or bounded with all its own sampled mutants killed)? */
export function modelProves(model: OneWayModel): boolean {
  if (model.tier === 'exhaustive') return true
  return model.tier === 'bounded' && model.mutants !== undefined && model.mutants.tested >= 1 && model.mutants.killed === model.mutants.tested
}

/** A verify ledger row as the one-way gate reads it: `pinned` = pinnedFiles(row). */
export type OneWayLedgerRow = { property_id: string; kind: string; status: string; tier: string; mutants: string; pinned: readonly string[] }

/** v0.1.16: only a passing block / seam row pinning a changed file is a one-way model (fail / stale / never_run prove nothing). */
export function oneWayModelRows(rows: readonly OneWayLedgerRow[], changed: readonly string[]): OneWayModel[] {
  const set = new Set(changed)
  return rows
    .filter(row => (row.kind === 'block' || row.kind === 'seam') && row.status === 'pass' && row.pinned.some(file => set.has(file)))
    .map(row => {
      const tally = /^(\d+)\/(\d+)\/\d+$/.exec(row.mutants)
      return { id: row.property_id, tier: row.tier, mutants: tally === null ? undefined : { killed: Number(tally[1]), tested: Number(tally[2]) }, files: row.pinned.filter(file => set.has(file)) }
    })
}

/** The ratio a one-way door's mutant failure leads with (sampled mutants; timeouts count as detected). */
export function oneWayRatio(m: OneWayMutants): string {
  return `one-way door: ${m.killed} killed + ${m.timedOut} timed out of ${m.tested} sampled changed-line mutant(s)`
}

/** The ratio guidance of a one-way door's SURVIVING_MUTANT / WEAK_TESTS stop. */
export function oneWayMutantGuidance(m: OneWayMutants, files: readonly string[]): string {
  const file = files[0] === undefined ? '' : ` pinning ${files[0]}${files.length > 1 ? ` (+${files.length - 1})` : ''}`
  return `${oneWayRatio(m)}; needs every sampled mutant killed or timed out, or a passing block/seam verify model row${file}`
}

const refuse = (code: 'ONE_WAY_DOOR_WAIVER_REFUSED' | 'ONE_WAY_DOOR_UNPROVEN', detail: string, planFault = false): OneWayVerdict => ({ ok: false, code, detail, planFault })
const unproven = (detail: string, planFault = false): OneWayVerdict => refuse('ONE_WAY_DOOR_UNPROVEN', detail, planFault)
const listOf = (paths: readonly string[]): string => `${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3})` : ''}`

/** Why a JS file's own facts do not prove it, or undefined when they do; 'revert' when only its revert mutant can. */
function jsProof(file: OneWayFile, models: readonly OneWayModel[]): string | 'revert' | undefined {
  if (models.some(model => model.files.includes(file.path) && modelProves(model))) return undefined
  const m = file.mutants
  if (m.tested >= 1) {
    if (mutantsHold(m)) return undefined
    if (m.killed === 0 && m.killed + m.timedOut === m.tested) return `${oneWayRatio(m)} of ${file.path}; needs >= 1 real kill: add a test that fails fast on one of its mutants`
    return oneWayMutantGuidance(m, [file.path])
  }
  if (file.sites > 0) return `one-way door: ${file.path} (${kindOf(file.path)}, ${file.sites} mutable changed-line site(s), 0 own mutants tested): make verify_cmd a test runner that kills its changed-line mutants, or add a passing block/seam verify model row pinning it`
  return 'revert'
}

/**
 * The verdict. The cheap facts are read first; `proofs` (the fenced PR-* runs) and `revert` (a
 * revert mutant: does verify_cmd or a task-owned PR-* fail with these files restored to base?) run
 * only once they clear.
 */
export async function judgeOneWayDoor(input: {
  files: readonly OneWayFile[]
  waivers: readonly OneWayWaiver[]
  models: readonly OneWayModel[]
  verifyCmd: string
  refactor: boolean
  audit: OneWayAudit
  lint: () => readonly OneWayLint[]
  proofs: () => Promise<OneWayProofs>
  revert: (paths: readonly string[]) => Promise<OneWayRevert>
  /** P0-3 r3b: the task's test-path edit targets, the check a gatefix strengthens for NON-JS files. */
  tests?: readonly string[]
}): Promise<OneWayVerdict> {
  const js = input.files.filter(file => file.cls === 'js')
  const other = input.files.filter(file => file.cls === 'non-js').map(file => file.path)
  const label = js.length === 0 ? 'non-JS one-way door' : 'one-way door'
  const counted = countedOneWayWaivers(input.waivers)
  if (counted.length > 0) {
    const list = counted.map(waiver => `${waiver.gate} (${waiver.reason})`).join(', ')
    return refuse('ONE_WAY_DOOR_WAIVER_REFUSED', `a one-way door task cannot pass on waived gates: ${list}; plan it without the constraint or mode that waives them`, true)
  }
  if (input.audit.waivers.length > 0) {
    const list = input.audit.waivers.map(item => `workflow_audit (cswarm-waive ${item.rule} ${item.file}:${item.line}${item.preexisting ? ', predates the task' : ''})`).join(', ')
    return refuse('ONE_WAY_DOOR_WAIVER_REFUSED', `a one-way door task cannot pass on waived gates: ${list}; remove the \`cswarm-waive:\` comment and fix the finding (a one-way door takes no audit waiver)`)
  }
  if (input.audit.warnings.length > 0) {
    const where = input.audit.warnings.slice(0, 3).map(item => `${item.rule} ${item.file}:${item.line}`).join(', ')
    return unproven(`${label}: the strict workflow audit found ${input.audit.warnings.length} warning(s) on touched files: ${where}; fix them (a one-way door needs 0 findings)`)
  }
  if (other.length > 0) {
    const lint = input.lint()
    if (lint.length > 0) {
      const where = lint.slice(0, 3).map(item => `${item.code} ${item.file}${item.line === undefined ? '' : `:${item.line}`}`).join(', ')
      return unproven(`${label}: agent-lint found ${lint.length} finding(s): ${where}; fix them`)
    }
  }
  const revertJs: string[] = []
  for (const file of js) {
    const why = jsProof(file, input.models)
    if (why === 'revert') revertJs.push(file.path)
    else if (why !== undefined) return unproven(why)
  }
  const proofs = await input.proofs()
  const wrote = proofs.runs.find(run => run.modified.length > 0)
  if (wrote !== undefined) {
    return unproven(`${label}: ${wrote.id} modified ${listOf(wrote.modified)} (bytes restored); a PR-* command must not write tracked files or edit targets: a plan change, not a worker repair`, true)
  }
  const failed = proofs.runs.filter(run => run.exitCode !== 0 || run.timedOut)
  if (failed.length > 0) {
    const what = failed.slice(0, 3).map(run => `${run.id} \`${run.cmd}\` ${run.timedOut ? 'timed out' : `exited ${run.exitCode}`}`).join(', ')
    const shared = proofs.shared.length === 0 ? '' : `; shared ${proofs.shared.join(', ')} left to the post-merge wave gate`
    return unproven(`${label}: ${what}; make every task-owned runnable PR-* command exit 0 on the task's bytes${shared}`)
  }
  const notes = proofs.runs.filter(run => run.removed.length > 0).map(run => `${run.id} output removed: ${listOf(run.removed)}`)
  for (const path of revertJs) {
    if ((await input.revert([path])).detected) continue
    if (input.refactor) notes.push(`behaviour-preserving refactor (unproven): ${path}`)
    else return unproven(`one-way door: restoring ${path} (${kindOf(path)}, no mutable changed line) to base leaves verify_cmd and the task's PR-* passing; add a test that fails on its old bytes`)
  }
  if (other.length > 0 && !(await input.revert(other)).detected) {
    const list = listOf(other)
    const test = input.tests?.[0]
    const fix = test === undefined ? 'add a check (test or PR-*) that fails' : `make ${test} (an edit target) fail`
    return unproven(`non-JS one-way door: restoring ${list} to base leaves verify_cmd and the task's PR-* passing; ${fix} when ${list} ${other.length > 1 ? 'are' : 'is'} restored to base`)
  }
  if (input.files.length === 0) notes.push('neutral-only: no file needs a proof')
  return { ok: true, notes }
}
