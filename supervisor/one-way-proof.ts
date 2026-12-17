// v0.1.16 audit fix P0-3: what proves a one-way door, one rule per changed file, by its type.
//
// NEUTRAL (tests, docs, verify/**, .swarm/**, whole-file deletions, comment-only JS) needs nothing.
// JS (.js .mjs .cjs .ts .mts .cts .jsx .tsx): a passing block / seam model row pins it, or >= 1 of
// its OWN changed-line mutants was tested and every one detected (>= 1 real kill task-wide), or,
// none of its mutants sampled, its revert mutant (the file restored to base) fails verify_cmd or a
// task-owned PR-*. A refactor with no mutable changed line whose revert survives is labelled unproven.
// NON-JS (everything else, owner P0-3 contract): exactly 0 counted waivers, the strict workflow audit
// on touched .github files, agent-lint on the NON-JS files and every task-owned PR-* exiting 0. Their
// revert mutant is only an advisory note, in a NON-JS-only task and beside JS files alike (F7).
// Both: 0 counted waivers, the strict workflow audit, every task-owned PR-* exits 0 and writes no
// tracked file or edit target. A mutant that crashed or timed out is detected, never a real kill
// (mutantOutcome, shared with verify run/mutate).
// Pure: the engine gathers the facts and runs the revert mutants.
//
// v0.2 E10.13 (#219): the door's own bookkeeping, pure as well, shared by the one-way door gate
// (gates/one-way.ts) and, until #41, mirrored by the engine's inline copy: which PR-* a task owns,
// which doors wait with a seam-deferred row (FIX-LIVE-4b), the seam-deferral rows that record them,
// how a door deferred to a task resolves, and the revert mutant's checks run through an injected runner.

import { isTestFilePath } from './anti-slack'
import type { SeamDeferral } from './proof-ledger'

export type OneWayClass = 'js' | 'non-js' | 'neutral'
/** `crashed`: of `killed`, the mutants whose check died without an assertion verdict (counted killed, never a real kill). */
export type OneWayMutants = { killed: number; tested: number; timedOut: number; crashed?: number }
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
/** A revert mutant's result: `by` = the command whose assertion failed on it (verify_cmd or a PR-* id); `crashed` / `timedOut` = checks that died or hung on it (no real kill). */
export type OneWayRevert = { detected: boolean; by: string; crashed?: number; timedOut?: number }
/** `planFault`: no worker edit can fix it (no gatefix pass). */
export type OneWayVerdict = { ok: true; notes: string[]; deferred?: string[] } | { ok: false; code: 'ONE_WAY_DOOR_WAIVER_REFUSED' | 'ONE_WAY_DOOR_UNPROVEN'; detail: string; planFault: boolean }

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

/**
 * JS source with comments and whitespace outside string literals dropped. Regex literals are not
 * parsed: fail closed, a lone `/` (division or a regex) keeps the rest of its line verbatim.
 */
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
    } else if (c === '/') {
      const end = text.indexOf('\n', i)
      out += text.slice(i, end < 0 ? text.length : end)
      i = end < 0 ? text.length : end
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

/** A changed file's class: a deletion, or a comment-only JS edit whose changed lines have 0 mutation `sites`, is neutral. */
export function classifyOneWayFile(file: { path: string; deleted: boolean; before: string; after: string; sites: number }): OneWayClass {
  if (file.deleted) return 'neutral'
  const cls = classifyOneWayPath(file.path)
  return cls === 'js' && file.sites === 0 && jsCodeOf(file.before) === jsCodeOf(file.after) && jsxLinesHold(file) ? 'neutral' : cls
}

/**
 * F33: JSX text may hold an apostrophe that flips `jsCodeOf`'s string state, so in any JS file with a
 * closing tag `</` (JSX text needs one; INTEG-2 F35: `.js` / `.ts` hold JSX too, not only `.jsx` /
 * `.tsx`) the raw lines that are not whole-line comments must also be equal. A line is a whole-line
 * comment only when no code follows a closing `*\/` on it.
 */
function jsxLinesHold(file: { before: string; after: string }): boolean {
  if (!(file.before + file.after).includes('</')) return true
  const comment = (line: string): boolean => line.startsWith('//') || (/^(\/\*|\*)/.test(line) && !/\*\/\s*\S/.test(line))
  const raw = (text: string): string => text.split('\n').map(line => line.trim()).filter(line => line !== '' && !comment(line)).join('\n')
  return raw(file.before) === raw(file.after)
}

/** The waivers a one-way door may not pass on: all but those of the gates the per-file proof replaces. */
export function countedOneWayWaivers(waivers: readonly OneWayWaiver[]): OneWayWaiver[] {
  return waivers.filter(waiver => !REPLACED_GATES.has(waiver.gate))
}

export type MutantOutcome = 'survived' | 'killed' | 'timed_out' | 'crashed'

/**
 * F4: the one mutant-run classifier, used by verify run/mutate (a model process: a crash is a throw,
 * no result or a CRASH_CODES result) and by the one-way proof (a shell check: see shellCheckCrashed).
 * A timeout or a crash is detected but never a real kill.
 */
export function mutantOutcome(run: { failed: boolean; timedOut: boolean; crashed: boolean }): MutantOutcome {
  if (run.timedOut) return 'timed_out'
  if (!run.failed) return 'survived'
  return run.crashed ? 'crashed' : 'killed'
}

/**
 * A shell check's failing exit that is no assertion verdict: it was killed by a signal (the runner
 * reports 128 + n, so >= 128) or could not run (126 not executable, 127 not found). Every other
 * non-zero code, 1 to 125 but 124 (the `timeout` utility's timeout, see revertOutcome), is an assertion verdict and a real kill: mocha exits with its failure
 * count and a `set -e` script passes through the failing command's own code.
 */
export function shellCheckCrashed(exitCode: number): boolean {
  return exitCode === 126 || exitCode === 127 || exitCode >= 128
}

/**
 * The one real-kill rule, shared by the one-way proof (P0-3 F28) and verify run/mutate (W1-B r4/r5),
 * both classifying each mutant with mutantOutcome: of the detected mutants, a timeout or a crash is
 * detected but never a real kill; a real kill is a check that failed an assertion. A detected-only
 * tally proves nothing without >= 1 real kill. The one-way door applies it task-wide, verify per file.
 */
export function realKills(m: { detected: number; timedOut: number; crashed?: number }): number {
  return m.detected - m.timedOut - (m.crashed ?? 0)
}

/** >= 1 mutant tested, every one killed or timed out, and >= 1 real kill: crashes and timeouts excluded (applied to the task-wide tally). */
export function mutantsHold(m: OneWayMutants): boolean {
  return m.tested >= 1 && realKills({ detected: m.killed + m.timedOut, timedOut: m.timedOut, crashed: m.crashed ?? 0 }) >= 1 && m.killed + m.timedOut === m.tested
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

/** Why a JS file's own facts do not prove it, or undefined when its mutants do; 'model' / 'revert': a model row proves it / none of its mutants was sampled. */
function jsProof(file: OneWayFile, models: readonly OneWayModel[]): string | 'revert' | 'model' | undefined {
  if (models.some(model => model.files.includes(file.path) && modelProves(model))) return 'model'
  const m = file.mutants
  if (m.tested === 0) return 'revert'
  return m.killed + m.timedOut === m.tested ? undefined : oneWayMutantGuidance(m, [file.path])
}

/**
 * P0-3 r3 (F24): why a JS file resting on its revert mutant is unproven. `gate`: 'none' = verify_cmd is
 * no test runner; 'idle' = it is one, but the mutation gate tested none of its mutants (INTEG-2 F34);
 * 'unsampled' = the gate ran and did not sample it. `caughtBy`: a PR-* alone detected the revert (F36).
 */
function jsRevertSurvived(file: OneWayFile, gate: 'none' | 'idle' | 'unsampled', caughtBy?: string): string {
  const restored = `restoring ${file.path} (${kindOf(file.path)}`
  const passing = "to base leaves verify_cmd and the task's PR-* passing"
  if (file.sites === 0) return `one-way door: ${restored}, no mutable changed line) ${passing}; add a test that fails on its old bytes`
  const untested = `one-way door: ${file.path} (${kindOf(file.path)}, ${file.sites} mutable changed-line site(s), 0 own mutants tested)`
  if (gate === 'none') return `${untested}: make verify_cmd a test runner that kills its changed-line mutants, or add a passing block/seam verify model row pinning it`
  if (gate === 'idle') return `${untested}: the test-runner verify_cmd tested none of its mutants (time budget, slow suite or a waiver); add a faster test that kills one, or a passing block/seam verify model row pinning it`
  const sampled = `${restored}, ${file.sites} mutable changed-line site(s) not sampled by the mutation gate)`
  if (caughtBy !== undefined) return `one-way door: ${sampled} to base fails only ${caughtBy}, not the test-runner verify_cmd; add that assertion to a verify_cmd test, or a passing block/seam verify model row pinning it`
  return `one-way door: ${sampled} ${passing}; add a test that fails on its old bytes, or a passing block/seam verify model row pinning it`
}

/** The `timeout` utility's exit code when the command it wraps hangs (F10): a timeout, not a verdict. */
export const SHELL_TIMEOUT_EXIT = 124

/** P0-3 r3 (J8, F4): a revert mutant is detected only by a check that failed an assertion; a timed-out (engine timeout or exit 124) or crashed run proves nothing. */
export function revertOutcome(run: { exitCode: number; timedOut: boolean }): MutantOutcome {
  return mutantOutcome({ failed: run.exitCode !== 0, timedOut: run.timedOut || run.exitCode === SHELL_TIMEOUT_EXIT, crashed: shellCheckCrashed(run.exitCode) })
}

export function revertCaught(run: { exitCode: number; timedOut: boolean }): boolean {
  return revertOutcome(run) === 'killed'
}

/** F4: a revert mutant is caught only on >= 1 real kill (realKills, as verify counts it). */
function revertHeld(revert: OneWayRevert): boolean {
  const timedOut = revert.timedOut ?? 0
  const crashed = revert.crashed ?? 0
  return revert.detected && realKills({ detected: 1 + timedOut + crashed, timedOut, crashed }) >= 1
}

/** ` (2 check(s) crashed or timed out on it: no real kill)`, or ''. */
function deadChecks(revert: OneWayRevert): string {
  const dead = (revert.crashed ?? 0) + (revert.timedOut ?? 0)
  return dead === 0 ? '' : ` (${dead} check(s) crashed or timed out on it: no real kill)`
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
  /** The task mode: only `refactor` accepts a no-site JS file whose revert mutant survives. */
  mode: string
  /** verify_cmd is a test runner (the mutation gate can run). With >= 1 real kill task-wide, a JS file with sites and 0 tested mutants was not sampled (cap or budget). */
  testRunner?: boolean
  audit: OneWayAudit
  lint: () => readonly OneWayLint[]
  proofs: () => Promise<OneWayProofs>
  revert: (paths: readonly string[]) => Promise<OneWayRevert>
  /** P0-3 r3b: the task's test-path edit targets, the check a gatefix strengthens for NON-JS files. */
  tests?: readonly string[]
  /** FIX-LIVE-4b: JS files whose only possible model rows a declared seam defers: unproven here, their verdict waits with the row. */
  deferred?: readonly string[]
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
  const revertJs: OneWayFile[] = []
  const sampled: OneWayFile[] = []
  const deferred: string[] = []
  const waits = (file: OneWayFile): boolean => {
    if (input.deferred?.includes(file.path) !== true) return false
    deferred.push(file.path)
    return true
  }
  for (const file of js) {
    const why = jsProof(file, input.models)
    if (why !== undefined && why !== 'model' && why !== 'revert' && waits(file)) continue
    if (why === 'revert') revertJs.push(file)
    else if (why === undefined) sampled.push(file)
    else if (why !== 'model') return unproven(why)
  }
  // F28: timeouts count as detected, but >= 1 real kill task-wide among the files their mutants prove.
  const tally = sampled.reduce((sum, file) => ({ killed: sum.killed + file.mutants.killed, tested: sum.tested + file.mutants.tested, timedOut: sum.timedOut + file.mutants.timedOut, crashed: sum.crashed + (file.mutants.crashed ?? 0) }), { killed: 0, tested: 0, timedOut: 0, crashed: 0 })
  if (sampled.length > 0 && !mutantsHold(tally)) {
    const crashedNote = tally.crashed > 0 ? ` (${tally.crashed} of the killed crashed: not a real kill)` : ''
    return unproven(`${oneWayRatio(tally)}${crashedNote} of ${listOf(sampled.map(file => file.path))}; needs >= 1 real kill: add a test that fails fast on one of its mutants`)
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
  // F30: a file with mutable sites and 0 tested mutants may rest on its revert mutant only when the
  // mutation gate ran and stopped on the cap or the time budget (>= 1 real kill task-wide).
  const gateRan = input.testRunner === true && js.reduce((sum, file) => sum + file.mutants.killed - (file.mutants.crashed ?? 0), 0) >= 1
  for (const file of revertJs) {
    if (file.sites > 0 && !gateRan) {
      if (waits(file)) continue
      return unproven(jsRevertSurvived(file, input.testRunner === true ? 'idle' : 'none'))
    }
    const revert = await input.revert([file.path])
    const held = revertHeld(revert)
    // F31: the detecting check must be the test-runner verify_cmd that made the real kill, not a PR-* alone.
    if (held && (file.sites === 0 || revert.by === 'verify_cmd')) continue
    if (waits(file)) continue
    if (input.mode === 'refactor' && file.sites === 0) notes.push(`behaviour-preserving refactor (unproven): ${file.path}`)
    else return unproven(`${jsRevertSurvived(file, 'unsampled', held ? revert.by : undefined)}${deadChecks(revert)}`)
  }
  // Owner P0-3 contract, per file type (F7): NON-JS files are proven by the gates above, so their
  // surviving revert is advisory, alone or beside JS files (whose own proof ran above).
  if (other.length > 0) {
    const revert = await input.revert(other)
    if (!revertHeld(revert)) {
      const list = listOf(other)
      const test = input.tests?.[0]
      const restored = `restoring ${list} to base leaves verify_cmd and the task's PR-* passing${deadChecks(revert)}`
      const when = `when ${list} ${other.length > 1 ? 'are' : 'is'} restored to base`
      notes.push(`advisory: ${restored}; ${test === undefined ? 'a check (test or PR-*) that fails' : `${test} (an edit target) failing`} ${when} would pin it`)
    }
  }
  if (input.files.length === 0) notes.push('neutral-only: no file needs a proof')
  if (deferred.length > 0) notes.push(`deferred with its seam model row: ${listOf(deferred)}`)
  return deferred.length === 0 ? { ok: true, notes } : { ok: true, notes, deferred }
}

// ---------------------------------------------------------------------------------------------
// v0.2 E10.13 (#219): the door's bookkeeping (the engine's oneWayOwnProofs, doorDeferrals,
// noteDoorDeferrals, resolveDoorDeferrals and oneWayRevert's check loop), pure.

/** A runnable proof command: a PR-* id (or `verify_cmd`) and its command. */
export type OneWayCheck = { id: string; cmd: string }
/** A proof of the outcome anchor's contract as the door reads it. */
export type OneWayContractProof = { id: string; type: string; cmd: string }

/** P0-3: the runnable PR-* commands this task produces alone; a PR-* another board task lists is shared (the post-merge wave gate runs it). */
export function oneWayOwnProofs(input: { taskId: string; producesProofs: readonly string[]; tasks: Readonly<Record<string, { produces_proofs?: readonly string[] }>>; contract: readonly OneWayContractProof[] }): { own: OneWayCheck[]; shared: string[] } {
  const ids = new Set(input.producesProofs)
  const others = new Set(Object.entries(input.tasks).filter(([id]) => id !== input.taskId).flatMap(([, task]) => task.produces_proofs ?? []))
  const runnable = input.contract.filter(proof => ids.has(proof.id) && proof.type !== 'manual_check' && proof.cmd.trim() !== '')
  return { own: runnable.filter(proof => !others.has(proof.id)).map(proof => ({ id: proof.id, cmd: proof.cmd })), shared: runnable.filter(proof => others.has(proof.id)).map(proof => proof.id) }
}

/** A block / seam ledger row as door deferral reads it: its id and the files it pins. */
export type DoorModelRow = { property_id: string; pinned: readonly string[] }
/** A door that waits: the deferred rows pinning its file and the consumer they wait for. */
export type DoorWait = { rows: string[]; to: string }

/**
 * FIX-LIVE-4b: `rows`: the block / seam rows the task's declared seam defers (`own`; they never ran
 * on its tree); `files`: its edit targets every block / seam row pinning which is such a row, to one
 * consumer (the door on them can only be proven by those rows, at the consumer they wait for).
 */
export function doorDeferralsOf(models: readonly DoorModelRow[], own: ReadonlyMap<string, { to: string }>, editTargets: readonly string[]): { rows: Set<string>; files: Map<string, DoorWait> } {
  const files = new Map<string, DoorWait>()
  if (models.length === 0) return { rows: new Set(), files }
  for (const path of new Set(editTargets.map(target => target.replace(/:\d+(?:-\d+)?$/, '')))) {
    const pinning = models.filter(row => row.pinned.includes(path))
    const to = own.get(pinning[0]?.property_id ?? '')?.to
    if (to !== undefined && pinning.every(row => own.get(row.property_id)?.to === to)) files.set(path, { rows: pinning.map(row => row.property_id), to })
  }
  return { rows: new Set(own.keys()), files }
}

/** FIX-LIVE-4b: the record of each deferred door (`one-way:<file>`); a file proven on a later pass of the same task clears its deferral. */
export function doorDeferralRecords(input: { wave: number; taskId: string; waiting: ReadonlyMap<string, DoorWait>; deferred: readonly string[]; earlier: readonly SeamDeferral[] }): { rows: SeamDeferral[]; decisions: string[] } {
  const { wave, taskId } = input
  const rows: SeamDeferral[] = []
  const decisions: string[] = []
  for (const [file, wait] of input.waiting) {
    const check = `one-way:${file}`
    if (input.deferred.includes(file)) {
      const detail = `one-way door on ${file} deferred with ${wait.rows.map(id => `model:${id}`).join(', ')} to ${wait.to}`
      rows.push({ wave, scope_id: taskId, check, status: 'DEFERRED', deferred_to: wait.to, detail })
      decisions.push(`SEAM_DEFERRED ${taskId}: ${detail}`)
    } else if (input.earlier.some(item => item.scope_id === taskId && item.check === check && item.status === 'DEFERRED')) {
      rows.push({ wave, scope_id: taskId, check, status: 'PASS', deferred_to: '-', detail: `one-way door on ${file} proven by ${taskId} itself` })
    }
  }
  return { rows, decisions }
}

/** A door deferred to this task that it did not prove: the file, the task that deferred it and the rows pinning it. */
export type DoorFailureOf<R> = { file: string; from: string; rows: R[] }

/**
 * FIX-LIVE-4b: the one-way doors deferred to this task resolve as the door rule would have: a
 * passing block / seam row pinning the file that proves it (modelProves) satisfies the door,
 * anything else fails it. Recorded PASS / FAIL; the first failure is returned. FIX-LIVE-4c: only a
 * row that RAN and passed (`ran`) proves a door; when every row pinning the file is deferred again
 * by this task (`own`, to one consumer), the door goes with them. `rows`: the ledger's block / seam rows.
 */
export function resolveDoorDeferralRecords<R extends Omit<OneWayLedgerRow, 'pinned'>>(input: {
  wave: number
  taskId: string
  deferrals: readonly SeamDeferral[]
  rows: readonly R[]
  pinned: (row: R) => readonly string[]
  violated: string | undefined
  ran: ReadonlySet<string>
  own: ReadonlyMap<string, { to: string }>
}): { rows: SeamDeferral[]; decisions: string[]; failed: DoorFailureOf<R> | undefined } {
  const { wave, taskId, own } = input
  const rows: SeamDeferral[] = []
  const decisions: string[] = []
  let failed: DoorFailureOf<R> | undefined
  const doors = input.deferrals.filter(item => item.status === 'DEFERRED' && item.deferred_to === taskId && item.check.startsWith('one-way:'))
  if (doors.length === 0) return { rows, decisions, failed }
  const models = input.rows.filter(row => row.kind === 'block' || row.kind === 'seam')
  for (const door of doors) {
    const file = door.check.slice('one-way:'.length)
    const pinning = models.filter(row => input.pinned(row).includes(file))
    const by = pinning.map(row => `model:${row.property_id}`).join(', ') || 'no block/seam row'
    const to = own.get(pinning[0]?.property_id ?? '')?.to
    if (to !== undefined && pinning.every(row => own.get(row.property_id)?.to === to)) {
      const detail = `one-way door on ${file} (deferred by ${door.scope_id}) deferred again with ${by} to ${to}`
      rows.push({ wave, scope_id: taskId, check: door.check, status: 'DEFERRED', deferred_to: to, detail })
      decisions.push(`SEAM_DEFERRED ${taskId}: ${detail}`)
      continue
    }
    const proven = input.violated === undefined && oneWayModelRows(input.rows.map(row => ({ ...row, pinned: input.pinned(row) })), [file]).some(model => model.files.includes(file) && input.ran.has(model.id) && modelProves(model))
    rows.push({ wave, scope_id: taskId, check: door.check, status: proven ? 'PASS' : 'FAIL', deferred_to: '-', detail: `one-way door on ${file} ${proven ? 'proven' : 'unproven'} by ${by} (deferred by ${door.scope_id})` })
    if (!proven) failed ??= { file, from: door.scope_id, rows: pinning }
  }
  return { rows, decisions, failed }
}

/** The checks a revert mutant runs, in order: verify_cmd, then each task-owned PR-* that is not verify_cmd itself. */
export function revertChecksOf(verifyCmd: string, own: readonly OneWayCheck[]): OneWayCheck[] {
  return [{ id: 'verify_cmd', cmd: verifyCmd }, ...own.filter(proof => proof.cmd.trim() !== verifyCmd.trim())]
}

/**
 * P0-3: a revert mutant's verdict: its checks run in order (through `run`, the paths already
 * restored to base) until one fails an assertion; F4: a crash or a hang is counted, never a kill.
 */
export async function runRevertChecks(checks: readonly OneWayCheck[], run: (check: OneWayCheck, index: number) => Promise<{ exitCode: number; timedOut: boolean }>): Promise<OneWayRevert> {
  const dead = { crashed: 0, timedOut: 0 }
  for (const [n, check] of checks.entries()) {
    const outcome = revertOutcome(await run(check, n))
    if (outcome === 'killed') return { detected: true, by: check.id, ...dead }
    if (outcome === 'crashed') dead.crashed += 1
    if (outcome === 'timed_out') dead.timedOut += 1
  }
  return { detected: false, by: '', ...dead }
}
