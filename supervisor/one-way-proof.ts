// v0.1.16 audit fix P0-3: what proves a one-way door, by the files the task changed or deleted.
//
// Each changed non-test edit target is logic, config or neutral. config is an allowlist (*.json,
// *.sql, yml / yaml, Dockerfile*, *.sh, *.toml, …) and neutral is docs / assets (*.md, *.txt,
// *.css, images, …); everything else is logic (.js / .ts and .vue / .py / .lua / …), and so is a
// deleted logic module. Any logic file puts the task on the logic path, else the config path.
//
// logic: 0 counted waivers; each kept logic file is pinned by a passing block / seam row
// (exhaustive, or bounded with all sampled mutants killed), or the task's changed-line mutants hold
// (>= 1 tested, every one killed or timed out). config: the micro_mutation waiver is inherent (no
// operator to mutate) and a floor replaces it: a non-trivial verify_cmd or >= 1 non-trivial sole
// PR-*. Both: the strict workflow audit on touched .github files (warnings and `cswarm-waive:`
// count), agent-lint (config) and the sole PR-* commands, which may not modify the worktree.
// Pure: the engine gathers the facts.

import { MUTABLE_CODE_EXTS } from './mutation-gate'

export type OneWayClass = 'logic' | 'config' | 'neutral'
export type OneWayKind = 'logic' | 'config'
export type OneWayChange = { path: string; deleted: boolean }
export type OneWayWaiver = { gate: string; reason: string; excused_files?: readonly string[] }
export type OneWayMutants = { killed: number; tested: number; timedOut: number }
/** A passing block / seam row pinning a changed file: its tier, its own `verify mutate` tally, the files it pins. */
export type OneWayModel = { id: string; tier: string; mutants: { killed: number; tested: number } | undefined; files: readonly string[] }
/** A sole PR-* run: `modified` lists worktree paths it changed (their bytes are already restored). */
export type OneWayProofRun = { id: string; cmd: string; exitCode: number; timedOut: boolean; modified: readonly string[] }
export type OneWayProofs = { runs: readonly OneWayProofRun[]; shared: readonly string[] }
export type OneWayLint = { code: string; file: string; line?: number }
export type OneWayAudit = { warnings: readonly { rule: string; file: string; line: number }[]; waivers: readonly { rule: string; file: string; line: number }[] }
export type OneWayVerdict = { ok: true } | { ok: false; code: 'ONE_WAY_DOOR_WAIVER_REFUSED' | 'ONE_WAY_DOOR_UNPROVEN'; detail: string }

/** Appended to an ONE_WAY_DOOR_UNPROVEN detail no worker can repair (the plan must change): no gatefix pass. */
export const ONE_WAY_PLAN_FIX = 'a plan change, not a worker repair'

const CONFIG_EXTS: ReadonlySet<string> = new Set(['json', 'jsonc', 'json5', 'sql', 'yml', 'yaml', 'sh', 'bash', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env', 'lock'])
const CONFIG_NAMES: ReadonlySet<string> = new Set(['.gitignore', '.gitattributes', '.npmrc', '.nvmrc', '.node-version', '.editorconfig', '.dockerignore', '.prettierignore', '.eslintignore', 'codeowners'])
const NEUTRAL_EXTS: ReadonlySet<string> = new Set(['md', 'mdx', 'markdown', 'txt', 'rst', 'adoc', 'css', 'scss', 'sass', 'less', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'pdf', 'woff', 'woff2', 'ttf', 'otf'])
const NEUTRAL_NAMES: ReadonlySet<string> = new Set(['license', 'licence', 'notice', 'authors', 'changelog', 'readme'])

const baseOf = (path: string): string => (path.split('/').pop() ?? '').toLowerCase()
const extOf = (path: string): string => {
  const base = baseOf(path)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1)
}

/** logic, config (allowlist) or neutral (docs / assets); a `.d.ts` declaration is config. Anything unknown is logic. */
export function classifyOneWayPath(path: string): OneWayClass {
  const base = baseOf(path)
  const ext = extOf(path)
  if (/\.d\.[cm]?ts$/.test(base) || /^dockerfile(?:[.-][\w.-]+)?$/.test(base) || CONFIG_NAMES.has(base) || base.startsWith('.env') || CONFIG_EXTS.has(ext)) return 'config'
  if (NEUTRAL_EXTS.has(ext) || NEUTRAL_NAMES.has(base)) return 'neutral'
  return 'logic'
}

/** A logic file the micro-mutator can mutate (`.js`, `.ts`, `.tsx`, `.cjs`, `.py`, … never `.d.ts`). */
export function isLogicModulePath(path: string): boolean {
  return classifyOneWayPath(path) === 'logic' && MUTABLE_CODE_EXTS.has(extOf(path))
}

/** 'logic' when any changed or deleted non-test file is logic, else 'config'. */
export function oneWayKindOf(changed: readonly OneWayChange[]): OneWayKind {
  return changed.some(item => classifyOneWayPath(item.path) === 'logic') ? 'logic' : 'config'
}

/** A verify / PR-* command that proves nothing: empty, `true`, `:`, `exit 0` or echo / printf only. */
export function isTrivialCommand(cmd: string): boolean {
  return cmd
    .split(/&&|\|\||;|\n/)
    .map(part => part.trim())
    .every(part => part === '' || part === 'true' || part === ':' || /^exit(?:\s+0)?$/.test(part) || /^(?:echo|printf)\b/.test(part))
}

/** >= 1 changed-line mutant tested and every tested one killed or timed out (a hang is detected, as proofGates treats it). */
export function mutantsHold(m: OneWayMutants): boolean {
  return m.tested >= 1 && m.killed + m.timedOut === m.tested
}

/** Does a passing model row prove its pinned files (exhaustive, or bounded with all its or the task's sampled mutants killed)? */
export function modelProves(model: OneWayModel, task: OneWayMutants): boolean {
  if (model.tier === 'exhaustive') return true
  const own = model.mutants !== undefined && model.mutants.tested >= 1 && model.mutants.killed === model.mutants.tested
  return model.tier === 'bounded' && (own || mutantsHold(task))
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

/** The kept logic files no passing model row proves: each needs the changed-line mutant path. */
export function unpinnedLogic(changed: readonly OneWayChange[], models: readonly OneWayModel[], mutants: OneWayMutants): string[] {
  const pinned = new Set(models.filter(model => modelProves(model, mutants)).flatMap(model => model.files))
  return changed.filter(item => !item.deleted && classifyOneWayPath(item.path) === 'logic' && !pinned.has(item.path)).map(item => item.path)
}

/** The ratio a one-way door's mutant failure leads with (sampled mutants; timeouts count as detected). */
export function oneWayRatio(m: OneWayMutants): string {
  return `one-way door: ${m.killed} killed + ${m.timedOut} timed out of ${m.tested} sampled changed-line mutant(s)`
}

/** The ratio guidance of a one-way door's SURVIVING_MUTANT / WEAK_TESTS stop. */
export function oneWayMutantGuidance(m: OneWayMutants, logic: readonly string[]): string {
  const file = logic[0] === undefined ? '' : ` pinning ${logic[0]}${logic.length > 1 ? ` (+${logic.length - 1})` : ''}`
  return `${oneWayRatio(m)}; needs every sampled mutant killed or timed out, or a passing block/seam verify model row${file}`
}

/** `.py logic src/pay.py`: the label names the file's own extension. */
const labelOf = (path: string): string => `${extOf(path) === '' ? baseOf(path) : `.${extOf(path)}`} logic ${path}`

/** The waivers a one-way door may not pass on. */
export function refusedOneWayWaivers(changed: readonly OneWayChange[], waivers: readonly OneWayWaiver[], models: readonly OneWayModel[], mutants: OneWayMutants): OneWayWaiver[] {
  const kind = oneWayKindOf(changed)
  const unpinned = unpinnedLogic(changed, models, mutants)
  return waivers.filter(waiver => {
    if (waiver.reason === 'wiring_task') return true
    if (waiver.gate === 'micro_mutation') return kind === 'logic' && unpinned.length > 0 && !mutantsHold(mutants)
    if (waiver.gate === 'layout_or_copy') {
      const files = waiver.excused_files ?? []
      return files.length === 0 || !files.every(path => classifyOneWayPath(path) === 'neutral')
    }
    return true
  })
}

/** Why the refused waivers cannot stand, and the way out. Ratio first, so the 400-char cap never cuts it. */
function refusalGuidance(changed: readonly OneWayChange[], refused: readonly OneWayWaiver[], models: readonly OneWayModel[], m: OneWayMutants): string {
  const ways: string[] = []
  if (refused.some(waiver => waiver.reason === 'wiring_task')) ways.push('plan one-way tasks with task_mode feature or bugfix (a wiring task waives its proofs)')
  if (refused.some(waiver => waiver.gate === 'micro_mutation')) {
    const unpinned = unpinnedLogic(changed, models, m)
    const opaque = unpinned.filter(path => !isLogicModulePath(path))
    if (opaque.length > 0) ways.push(`one-way change in .${extOf(opaque[0] as string) || baseOf(opaque[0] as string)} needs a block/seam verify model row pinning ${opaque[0]} (no mutant can be generated)`)
    else ways.push(`${unpinned.slice(0, 2).map(labelOf).join(', ')}: add a passing block/seam verify model row pinning it, or a test verify_cmd that kills every sampled changed-line mutant`)
  }
  if (refused.some(waiver => waiver.gate === 'workflow_audit')) ways.push('remove the `cswarm-waive:` comment and fix the finding (a one-way door takes no audit waiver)')
  const other = refused.filter(waiver => waiver.reason !== 'wiring_task' && waiver.gate !== 'micro_mutation' && waiver.gate !== 'workflow_audit')
  if (other.length > 0 && ways.length === 0) ways.push('prove the change with a test verify_cmd and its PR-* commands instead')
  return ways.join('; ')
}

const unproven = (detail: string): OneWayVerdict => ({ ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', detail })

/**
 * The verdict. `proofs` and `lint` are only read once the waivers and the audit clear, so the engine
 * may pass thunks for the PR-* runs.
 */
export async function judgeOneWayDoor(input: {
  changed: readonly OneWayChange[]
  waivers: readonly OneWayWaiver[]
  models: readonly OneWayModel[]
  mutants: OneWayMutants
  verifyCmd: string
  audit: OneWayAudit
  proofs: () => Promise<OneWayProofs>
  lint: () => readonly OneWayLint[]
}): Promise<OneWayVerdict> {
  const { changed, models, mutants } = input
  const kind = oneWayKindOf(changed)
  const auditWaivers: OneWayWaiver[] = input.audit.waivers.map(item => ({ gate: 'workflow_audit', reason: `cswarm-waive ${item.rule} ${item.file}:${item.line}` }))
  const refused = [...refusedOneWayWaivers(changed, input.waivers, models, mutants), ...auditWaivers]
  if (refused.length > 0) {
    const ratio = mutants.tested >= 1 && refused.some(waiver => waiver.gate === 'micro_mutation') ? `${oneWayRatio(mutants)}; ` : ''
    const list = refused.map(waiver => `${waiver.gate} (${waiver.reason})`).join(', ')
    return { ok: false, code: 'ONE_WAY_DOOR_WAIVER_REFUSED', detail: `${ratio}a one-way door task cannot pass on waived gates: ${list}; ${refusalGuidance(changed, refused, models, mutants)}` }
  }
  const label = kind === 'config' ? 'config-only one-way door' : `one-way door (${labelOf(changed.find(item => classifyOneWayPath(item.path) === 'logic')?.path ?? '')})`
  if (input.audit.warnings.length > 0) {
    const where = input.audit.warnings.slice(0, 3).map(item => `${item.rule} ${item.file}:${item.line}`).join(', ')
    return unproven(`${label}: the strict workflow audit found ${input.audit.warnings.length} warning(s) on touched files: ${where}; fix them (a one-way door needs 0 findings)`)
  }
  const unpinned = kind === 'logic' ? unpinnedLogic(changed, models, mutants) : []
  if (unpinned.length > 0 && !mutantsHold(mutants)) return unproven(oneWayMutantGuidance(mutants, unpinned))
  if (kind === 'config') {
    const lint = input.lint()
    if (lint.length > 0) {
      const where = lint.slice(0, 3).map(item => `${item.code} ${item.file}${item.line === undefined ? '' : `:${item.line}`}`).join(', ')
      return unproven(`${label}: agent-lint found ${lint.length} finding(s): ${where}; fix them`)
    }
  }
  const proofs = await input.proofs()
  const shared = proofs.shared.length === 0 ? '' : `; shared ${proofs.shared.join(', ')} left to the post-merge wave gate`
  const modified = proofs.runs.find(run => run.modified.length > 0)
  if (modified !== undefined) {
    return unproven(`${label}: ${modified.id} modified ${modified.modified.slice(0, 3).join(', ')} (bytes restored); a PR-* command must not write the worktree, which needs ${ONE_WAY_PLAN_FIX}`)
  }
  const failed = proofs.runs.filter(run => run.exitCode !== 0 || run.timedOut)
  if (failed.length > 0) {
    const what = failed.slice(0, 3).map(run => `${run.id} \`${run.cmd}\` ${run.timedOut ? 'timed out' : `exited ${run.exitCode}`}`).join(', ')
    return unproven(`${label}: ${what}; make every sole runnable PR-* command exit 0 on the task's bytes${shared}`)
  }
  // The floor: no mutant and no model stands for a config change or a deleted module.
  const deletedOnly = kind === 'logic' && changed.filter(item => classifyOneWayPath(item.path) === 'logic').every(item => item.deleted)
  const solid = proofs.runs.some(run => !isTrivialCommand(run.cmd))
  if (kind === 'config' && isTrivialCommand(input.verifyCmd) && !solid) {
    return unproven(`${label}: verify_cmd \`${input.verifyCmd}\` and its sole PR-* prove nothing${shared}; plan a verify_cmd or a sole PR-* that checks the changed files, which needs ${ONE_WAY_PLAN_FIX}`)
  }
  if (deletedOnly && isTrivialCommand(input.verifyCmd)) {
    const gone = changed.filter(item => item.deleted).map(item => item.path)
    return unproven(`${label}: deleting ${gone.slice(0, 2).join(', ')} needs a non-trivial verify_cmd (now \`${input.verifyCmd}\`) and passing sole PR-*, which needs ${ONE_WAY_PLAN_FIX}`)
  }
  return { ok: true }
}
