// v0.1.16 git-tracked verify ledger: `verify/ledger.tsv` plus the block / seam models under
// `verify/models/*.model.mjs`, committed on `swarm/<mission_id>` with the code they cover.
//
// One row per property, ten tab-separated columns (VERIFY_LEDGER_COLUMNS). The ledger never holds a
// command: `model_export` is one of three closed forms (zero RCE from a committed file):
//   verify/models/<name>.model.mjs#<export>   a BFS model the property checker loads and runs
//   static:workflow-audit                     the $0 DEVOPS audit of the covered files
//   test:anchor                               a test run by the mission's own verify gate (sampled)
// Anything else (a shell metacharacter, `sh -c`, an absolute or `..` path) is refused.
//
// Tiers are strict (v0.1.16): `exhaustive` only for a model whose BFS completed (no state or depth
// bound hit, >= 2 states, no dead transition) and which a planted production mutant made fail;
// `bounded` for a BFS that hit its bound (liveness undecided, "not a proof"); `sampled` for tests
// (never `bounded`); `static_audit`; `waived`; `unverified`.
//
// `files_sha256` pins each row to the bytes of its covered files and (block / seam) its model file:
// an edit to either after the last sync makes the row STALE until `verify run` re-checks it.
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join, sep } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { isVerifyOutputPath, isVerifyScratchPath, MUTANT_BACKUP_FILE, VERIFY_LEDGER_PATH, VERIFY_LOCK_FILE, VERIFY_MODEL_FILE } from '../shared/verify-paths'
import { isTestFilePath } from './anti-slack'
import { adaptiveMutantCap, changedEditTargets, selectStratifiedMutants, siteLabel, wholeFileSites, withMutant } from './mutation-gate'
import type { MutantIo, MutationSite } from './mutation-gate'
import { formatCounterexampleLine } from './property-checker'
import type { PropertyCheckOptions, PropertyCheckResult } from './property-checker'
import { isLayoutOrCopyFile } from './proof-ledger'
import type { SeamDeferral } from './proof-ledger'
import { mutantOutcome, realKills } from './one-way-proof'
import type { MutantOutcome } from './one-way-proof'
import { rowSeamDeferral } from './seam-deferral'
import type { SeamPlanTask } from './seam-deferral'
import { CswarmError, git, messageOf, PLUGIN_ROOT, resolveRepoRoot, sha256Hex, writeFileAtomic } from './support'
import { runGitOp, gitStep } from './runtime/git'
import type { GitOp, GitOptions } from './runtime/git'
import { RUNNER_RESULT_MARK } from './verify-row-runner'
import { auditDevopsFiles } from './workflow-audit'

export const VERIFY_LEDGER_COLUMNS = ['property_id', 'kind', 'tier', 'status', 'covered_files', 'files_sha256', 'model_export', 'red_proven', 'mutants', 'updated_commit'] as const
export const VERIFY_LEDGER_HEADER = VERIFY_LEDGER_COLUMNS.join('\t')
export const VERIFY_LEDGER_MAX_ROWS = 500

export type VerifyKind = 'block' | 'seam' | 'test' | 'static'
export type VerifyTier = 'exhaustive' | 'bounded' | 'sampled' | 'static_audit' | 'waived' | 'unverified'
export const VERIFY_KINDS: readonly VerifyKind[] = ['block', 'seam', 'test', 'static']
export const VERIFY_TIERS: readonly VerifyTier[] = ['exhaustive', 'bounded', 'sampled', 'static_audit', 'waived', 'unverified']
/** The tiers each kind may claim: a test is never `bounded` (no BFS ran), a model never `sampled`. */
const KIND_TIERS: Record<VerifyKind, readonly VerifyTier[]> = {
  block: ['exhaustive', 'bounded', 'unverified'],
  seam: ['exhaustive', 'bounded', 'unverified'],
  test: ['sampled', 'waived', 'unverified'],
  static: ['static_audit', 'unverified'],
}

export type VerifyRow = {
  property_id: string
  kind: VerifyKind
  tier: VerifyTier
  /** `pass`, `fail`, `never_run`, or `waived:<reason>` (tier waived). */
  status: string
  covered_files: string[]
  /** 64 hex over the pinned files' bytes (covered files + model file, pinnedFiles) at the last sync, or `-` before the first. */
  files_sha256: string
  model_export: string
  red_proven: boolean
  /** `<killed>/<tested>/<total_sites>`, or `-` before the first `verify mutate`. */
  mutants: string
  /** The commit the row was last synced at (`-` when unknown). */
  updated_commit: string
}

const PROPERTY_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/
const STATUS = /^(?:pass|fail|never_run|waived:[a-z0-9_]{1,40})$/
const HEX64 = /^[0-9a-f]{64}$/
const MUTANTS = /^(?:-|\d{1,4}\/\d{1,4}\/\d{1,5})$/
const COMMIT = /^(?:-|[0-9a-f]{40,64})$/
const SHELL_META = /[;&|`$<>(){}\\'"\s*?!~]/
const RESERVED = /(?:^|\/)(?:\.git|\.swarm|node_modules|vendor)(?:\/|$)/

/** Every reason `value` is not an allowed model_export ([] when it is). Closed forms only: zero RCE. */
export function modelExportErrors(value: string): string[] {
  if (value === 'static:workflow-audit' || value === 'test:anchor') return []
  if (/(?:^|\s)(?:ba)?sh\s+-c\b|\bnode\s+-e\b/.test(value)) return [`model_export ${JSON.stringify(value.slice(0, 60))} is a shell command; only verify/models/<name>.model.mjs#<export>, static:workflow-audit or test:anchor`]
  if (SHELL_META.test(value)) return [`model_export ${JSON.stringify(value.slice(0, 60))} holds a shell metacharacter`]
  const hash = value.indexOf('#')
  const file = hash === -1 ? value : value.slice(0, hash)
  const name = hash === -1 ? '' : value.slice(hash + 1)
  if (file.startsWith('/') || file.split('/').includes('..')) return [`model_export ${JSON.stringify(value.slice(0, 60))} points outside verify/models/`]
  if (!VERIFY_MODEL_FILE.test(file)) return [`model_export ${JSON.stringify(value.slice(0, 60))} is not verify/models/<name>.model.mjs#<export>`]
  if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name)) return [`model_export ${JSON.stringify(value.slice(0, 60))} needs #<export>, a JavaScript identifier`]
  return []
}

const repoFileError = (path: string): string | undefined => {
  if (path === '' || path.length > 300) return 'an empty or over-long path'
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return `${path} is absolute`
  if (path.split('/').some(part => part === '' || part === '.' || part === '..')) return `${path} is not a normalized repo path`
  if (/[\x00-\x1f\x7f<>\\,\t]/.test(path)) return `${path} holds a control or separator character`
  if (RESERVED.test(path)) return `${path} is inside .git/, .swarm/ or a dependency tree`
  return undefined
}

/** One row's problems ([] when valid). */
export function verifyRowErrors(row: VerifyRow): string[] {
  const errors: string[] = []
  const at = `row ${row.property_id || '?'}`
  if (!PROPERTY_ID.test(row.property_id)) errors.push(`${at}: property_id must match ${PROPERTY_ID.source}`)
  if (!VERIFY_KINDS.includes(row.kind)) errors.push(`${at}: kind is one of ${VERIFY_KINDS.join(', ')}`)
  else if (!KIND_TIERS[row.kind].includes(row.tier)) errors.push(`${at}: a ${row.kind} row's tier is one of ${KIND_TIERS[row.kind].join(', ')} (got ${row.tier})`)
  if (!STATUS.test(row.status)) errors.push(`${at}: status is pass, fail, never_run or waived:<reason>`)
  if ((row.tier === 'waived') !== row.status.startsWith('waived:')) errors.push(`${at}: tier waived goes with status waived:<reason>`)
  if (row.covered_files.length === 0) errors.push(`${at}: covered_files names at least one file`)
  for (const file of row.covered_files) {
    const error = repoFileError(file)
    if (error !== undefined) errors.push(`${at}: covered_files: ${error}`)
  }
  if (row.files_sha256 !== '-' && !HEX64.test(row.files_sha256)) errors.push(`${at}: files_sha256 is 64 hex or -`)
  errors.push(...modelExportErrors(row.model_export).map(error => `${at}: ${error}`))
  const wantsModel = row.kind === 'block' || row.kind === 'seam'
  if (wantsModel !== row.model_export.startsWith('verify/models/')) errors.push(`${at}: block and seam rows (and only they) name a verify/models/ export`)
  if (row.kind === 'static' && row.model_export !== 'static:workflow-audit') errors.push(`${at}: a static row's model_export is static:workflow-audit`)
  if (row.kind === 'test' && row.model_export !== 'test:anchor') errors.push(`${at}: a test row's model_export is test:anchor`)
  if (!MUTANTS.test(row.mutants)) errors.push(`${at}: mutants is <killed>/<tested>/<total_sites> or -`)
  else if (row.mutants !== '-') {
    const [killed, tested, sites] = row.mutants.split('/').map(Number) as [number, number, number]
    if (killed > tested || tested > sites) errors.push(`${at}: mutants needs killed <= tested <= total_sites`)
  }
  if (!COMMIT.test(row.updated_commit)) errors.push(`${at}: updated_commit is a commit OID or -`)
  if (row.tier === 'exhaustive' && !row.red_proven) errors.push(`${at}: exhaustive needs red_proven=true (a planted mutant made the model fail)`)
  return errors
}

export type ParsedVerifyLedger = { rows: VerifyRow[]; errors: string[] }

/** Parses `verify/ledger.tsv` text: the exact header, then one valid row per line (`#` lines and blanks skipped). */
export function parseVerifyLedger(text: string): ParsedVerifyLedger {
  const lines = text.split(/\r?\n/)
  const errors: string[] = []
  const rows: VerifyRow[] = []
  const header = lines.findIndex(line => line.trim() !== '' && !line.startsWith('#'))
  if (header === -1 || lines[header] !== VERIFY_LEDGER_HEADER) return { rows, errors: [`the first line must be the header: ${VERIFY_LEDGER_HEADER.replace(/\t/g, '<TAB>')}`] }
  const seen = new Set<string>()
  for (let i = header + 1; i < lines.length; i++) {
    const line = lines[i] as string
    if (line.trim() === '' || line.startsWith('#')) continue
    const cells = line.split('\t')
    if (cells.length !== VERIFY_LEDGER_COLUMNS.length) {
      errors.push(`line ${i + 1}: ${cells.length} columns, need ${VERIFY_LEDGER_COLUMNS.length}`)
      continue
    }
    const [property_id, kind, tier, status, covered, files_sha256, model_export, red, mutants, updated_commit] = cells as [string, string, string, string, string, string, string, string, string, string]
    const row: VerifyRow = { property_id, kind: kind as VerifyKind, tier: tier as VerifyTier, status, covered_files: covered === '' ? [] : covered.split(','), files_sha256, model_export, red_proven: red === 'true', mutants, updated_commit }
    const rowErrors = verifyRowErrors(row)
    if (red !== 'true' && red !== 'false') rowErrors.push(`row ${property_id}: red_proven is true or false`)
    if (seen.has(property_id)) rowErrors.push(`row ${property_id}: duplicate property_id`)
    seen.add(property_id)
    errors.push(...rowErrors.map(error => `line ${i + 1}: ${error}`))
    if (rowErrors.length > 0) continue
    if (rows.length >= VERIFY_LEDGER_MAX_ROWS) {
      errors.push(`more than ${VERIFY_LEDGER_MAX_ROWS} rows`)
      break
    }
    rows.push(row)
  }
  return { rows, errors }
}

/** The ledger text: header, then rows sorted by property_id (a union merge of two branches re-sorts here). */
export function serializeVerifyLedger(rows: readonly VerifyRow[]): string {
  const sorted = [...rows].sort((a, b) => (a.property_id < b.property_id ? -1 : a.property_id > b.property_id ? 1 : 0))
  const body = sorted.map(row =>
    [row.property_id, row.kind, row.tier, row.status, [...new Set(row.covered_files)].sort().join(','), row.files_sha256, row.model_export, String(row.red_proven), row.mutants, row.updated_commit].join('\t'),
  )
  return `${[VERIFY_LEDGER_HEADER, ...body].join('\n')}\n`
}

export function verifyLedgerPath(root: string): string {
  return join(root, ...VERIFY_LEDGER_PATH.split('/'))
}

/**
 * The repo's verify ledger: undefined only when absent (ENOENT); a parse with errors when malformed,
 * or when the path exists but is no regular in-repo file (a directory, a symlink, a symlinked
 * directory component, unreadable): v0.1.16, BROKEN, never "nothing is tracked".
 */
export function readVerifyLedger(root: string): ParsedVerifyLedger | undefined {
  const path = verifyLedgerPath(root)
  try {
    lstatSync(path)
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined
    return { rows: [], errors: [`cannot read it: ${messageOf(error)}`] }
  }
  const real = realFileUnder(realRoot(root), VERIFY_LEDGER_PATH)
  if (real === undefined) return { rows: [], errors: ['not a regular file inside the repo (a directory, or a symlink on its path)'] }
  try {
    return parseVerifyLedger(readFileSync(real, 'utf8'))
  } catch (error) {
    return { rows: [], errors: [`cannot read it: ${messageOf(error)}`] }
  }
}

export function writeVerifyLedger(root: string, rows: readonly VerifyRow[]): void {
  const errors = rows.flatMap(verifyRowErrors)
  if (errors.length > 0) throw new CswarmError('VERIFY_LEDGER_INVALID', `refusing to write an invalid verify ledger: ${errors.slice(0, 3).join('; ')}`)
  writeFileAtomic(verifyLedgerPath(root), serializeVerifyLedger(rows), 0o644)
}

/** `root` resolved once per command (realpath is the slow part of a 30 ms status). */
function realRoot(root: string): string {
  try {
    return realpathSync(root)
  } catch {
    return root
  }
}

/** A path under `rootReal` (already realpath'd) that really is a regular file inside it: the path itself is no symlink (in-repo or not) and no component of it is (v0.1.16), or undefined. */
function realFileUnder(rootReal: string, path: string): string | undefined {
  try {
    const abs = join(rootReal, ...path.split('/'))
    if (lstatSync(abs).isSymbolicLink()) return undefined
    const real = realpathSync(abs)
    return real === abs && real.startsWith(rootReal + sep) && statSync(real).isFile() ? real : undefined
  } catch {
    return undefined
  }
}

/** The model file of a block / seam row (`verify/models/<name>.model.mjs`), else undefined. */
export function rowModelFile(row: Pick<VerifyRow, 'model_export'>): string | undefined {
  return row.model_export.startsWith('verify/models/') ? row.model_export.slice(0, row.model_export.indexOf('#')) : undefined
}

/**
 * The files a row's files_sha256 pins: its covered files plus, for a block / seam row, its model
 * file (a model weakened after the last sync makes the row STALE, like an edit to the code).
 */
export function pinnedFiles(row: Pick<VerifyRow, 'covered_files' | 'model_export'>): string[] {
  const model = rowModelFile(row)
  return model === undefined ? [...row.covered_files] : [...row.covered_files, model]
}

/** SHA-256 over `<path>\0<sha256 of its bytes | absent>\n` of each covered file, sorted by path. */
export function filesSha256(root: string, files: readonly string[]): string {
  return fileView(root).sha256(files)
}

/**
 * One command's read-only view of the repo: realpath of the root once, and each file's realpath
 * and byte hash once, however many rows share it (a 500-row status stays well under 30 ms).
 */
type FileView = { rootReal: string; real(path: string): string | undefined; sha256(files: readonly string[]): string }

function fileView(root: string): FileView {
  const rootReal = realRoot(root)
  const reals = new Map<string, string | undefined>()
  const hashes = new Map<string, string>()
  const real = (path: string): string | undefined => {
    if (!reals.has(path)) reals.set(path, realFileUnder(rootReal, path))
    return reals.get(path)
  }
  const hashOf = (path: string): string => {
    let hash = hashes.get(path)
    if (hash === undefined) {
      const abs = real(path)
      hash = abs === undefined ? 'absent' : sha256Hex(readFileSync(abs))
      hashes.set(path, hash)
    }
    return hash
  }
  return { rootReal, real, sha256: files => sha256Hex([...new Set(files)].sort().map(path => `${path}\0${hashOf(path)}\n`).join('')) }
}

function* headCommitOp(root: string): GitOp<string> {
  const out = yield* gitStep(root, ['rev-parse', 'HEAD'])
  const sha = out.stdout.trim()
  return out.status === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : '-'
}

/** v0.2 (#150): HEAD for `updated_commit`, as an async git activity (verifyRun runs on the swarm's wave path); '-' when git cannot say. */
async function headCommit(root: string, gitOptions: GitOptions = {}): Promise<string> {
  try {
    return await runGitOp(headCommitOp(root), gitOptions)
  } catch {
    return '-'
  }
}

// ---------------------------------------------------------------------------------------------
// status

export type RowVerdict = 'pass' | 'STALE' | 'BROKEN' | 'FAIL' | 'NEVER_FAILED' | 'NEVER_RUN' | 'WAIVED'
export type RowStatus = { id: string; verdict: RowVerdict; detail: string }
export const STALE_DETAIL = 'the covered code changed after the last sync'

/** Each row's verdict now: BROKEN (model or covered file missing), FAIL, NEVER_RUN, STALE, NEVER_FAILED (red never proven), WAIVED or pass. */
export function rowStatus(root: string, row: VerifyRow, view: FileView = fileView(root)): RowStatus {
  const id = row.property_id
  const model = rowModelFile(row)
  if (model !== undefined && view.real(model) === undefined) return { id, verdict: 'BROKEN', detail: `${model} is missing` }
  const missing = row.covered_files.filter(path => view.real(path) === undefined)
  if (missing.length > 0) return { id, verdict: 'BROKEN', detail: `covered file ${missing.slice(0, 3).join(', ')} is missing` }
  if (row.status.startsWith('waived:')) return { id, verdict: 'WAIVED', detail: row.status.slice('waived:'.length) }
  if (row.status === 'fail') return { id, verdict: 'FAIL', detail: 'the last run failed' }
  if (row.status === 'never_run' || row.files_sha256 === '-') return { id, verdict: 'NEVER_RUN', detail: 'never synced; run `verify run`' }
  if (view.sha256(pinnedFiles(row)) !== row.files_sha256) return { id, verdict: 'STALE', detail: STALE_DETAIL }
  if (!row.red_proven && row.kind !== 'static') return { id, verdict: 'NEVER_FAILED', detail: 'no planted mutant or base run ever made it fail' }
  return { id, verdict: 'pass', detail: `${row.kind}, ${tierLabel(row.tier)}` }
}

export function tierLabel(tier: VerifyTier): string {
  return tier === 'bounded' ? 'bounded (not a proof)' : tier
}

export type StatusReport = { ok: boolean; rows: RowStatus[]; elapsed_ms: number; lines: string[] }

/** `verify status`: one line per row and a tally; $0, reads files only. ok: every row pass or WAIVED. */
export function verifyStatus(root: string, now: () => number = () => performance.now()): StatusReport {
  const started = now()
  const ledger = readVerifyLedger(root)
  if (ledger === undefined) return { ok: true, rows: [], elapsed_ms: Math.round(now() - started), lines: [`no ${VERIFY_LEDGER_PATH}: nothing is tracked`] }
  const view = fileView(root)
  const rows = ledger.rows.map(row => rowStatus(root, row, view))
  const elapsed = Math.round(now() - started)
  // W1-B r5: a live run may have a mutant on disk right now; nothing is pass until it ends.
  const holder = verifyLockHolder(root)
  const lines = [
    ...(holder === undefined ? [] : [`BROKEN ${lockedLine(holder)}`]),
    ...ledger.errors.map(error => `BROKEN ${VERIFY_LEDGER_PATH}: ${error}`),
    ...rows.map(row => (row.verdict === 'pass' ? `pass ${row.id}. ${row.detail}` : `${row.verdict} ${row.id}. ${row.detail}`)),
  ]
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.verdict, (counts.get(row.verdict) ?? 0) + 1)
  lines.push(`verify status: ${[...counts].map(([verdict, n]) => `${n} ${verdict}`).join(', ') || 'no rows'} · ${elapsed}ms`)
  return { ok: holder === undefined && ledger.errors.length === 0 && rows.every(row => row.verdict === 'pass' || row.verdict === 'WAIVED'), rows, elapsed_ms: elapsed, lines }
}

// ---------------------------------------------------------------------------------------------
// cover

/** v0.1.16: STALE (a covering row's bytes drifted) and BROKEN (FAIL, BROKEN, NEVER_RUN or NEVER_FAILED) are not COVERED. */
export type CoverVerdict = { file: string; verdict: 'COVERED' | 'STALE' | 'BROKEN' | 'WAIVED' | 'NO RULE'; detail: string }

/** Code files git shows as changed against HEAD (staged, unstaged, untracked), test and verify files left out. */
export function changedCodeFiles(root: string): string[] {
  try {
    // Sync is safe: one `git status` per `verify cover` (the $0 CLI and the preflight check, both off the
    // wave path). Its index refresh lock is optional, so a held lock never fails it; nothing to retry.
    const out = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const entries = out.split('\0')
    const paths: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i] as string
      if (entry.length < 4) continue
      if (entry[0] !== 'D' && entry[1] !== 'D') paths.push(entry.slice(3))
      if (entry[0] === 'R' || entry[0] === 'C') i++
    }
    return paths.filter(path => !isTestFilePath(path) && !isVerifyOutputPath(path) && !isVerifyScratchPath(path) && !RESERVED.test(path)).sort()
  } catch {
    return []
  }
}

/**
 * `verify cover`: for each file, COVERED only when every live row covering it passes now (status
 * pass, bytes match files_sha256, red proven); else STALE or BROKEN naming those rows. A waiver is
 * WAIVED, an uncovered file NO RULE. ok: every file COVERED or WAIVED (v0.1.16).
 */
export function verifyCover(root: string, files?: readonly string[]): { ok: boolean; verdicts: CoverVerdict[]; lines: string[] } {
  const ledger = readVerifyLedger(root)
  const rows = ledger?.rows ?? []
  const asked = files === undefined || files.length === 0 ? changedCodeFiles(root) : files.filter(file => !isVerifyScratchPath(file))
  if (ledger !== undefined && ledger.errors.length > 0) {
    const detail = ledger.errors.slice(0, 2).join('; ')
    const verdicts: CoverVerdict[] = asked.map(raw => ({ file: raw.replace(/^\.\//, ''), verdict: 'BROKEN', detail: VERIFY_LEDGER_PATH }))
    return { ok: false, verdicts, lines: [`BROKEN ${VERIFY_LEDGER_PATH}: ${detail}`, ...verdicts.map(item => `BROKEN (${item.detail}) ${item.file}`)] }
  }
  // W1-B r5: while another run holds the tree's lock a covered file may hold a mutant: never COVERED.
  const holder = verifyLockHolder(root)
  if (holder !== undefined) {
    const verdicts: CoverVerdict[] = asked.map(raw => ({ file: raw.replace(/^\.\//, ''), verdict: 'BROKEN', detail: 'VERIFY_LOCKED' }))
    return { ok: false, verdicts, lines: [`BROKEN ${lockedLine(holder)}`, ...verdicts.map(item => `BROKEN (${item.detail}) ${item.file}`)] }
  }
  const view = fileView(root)
  const read = (path: string): string | undefined => {
    const real = view.real(path)
    return real === undefined ? undefined : readFileSync(real, 'utf8')
  }
  const verdicts: CoverVerdict[] = asked.map(raw => {
    const file = raw.replace(/^\.\//, '')
    const covering = rows.filter(row => row.covered_files.includes(file))
    const live = covering.filter(row => row.tier !== 'waived')
    if (live.length > 0) {
      const states = live.map(row => rowStatus(root, row, view))
      const broken = states.filter(state => state.verdict !== 'pass' && state.verdict !== 'STALE')
      if (broken.length > 0) return { file, verdict: 'BROKEN', detail: broken.map(state => state.id).join(', ') }
      const stale = states.filter(state => state.verdict === 'STALE')
      if (stale.length > 0) return { file, verdict: 'STALE', detail: stale.map(state => state.id).join(', ') }
      return { file, verdict: 'COVERED', detail: live.map(row => row.property_id).join(', ') }
    }
    const waived = covering.find(row => row.tier === 'waived')
    if (waived !== undefined) return { file, verdict: 'WAIVED', detail: waived.status.slice('waived:'.length) }
    if (isTestFilePath(file)) return { file, verdict: 'WAIVED', detail: 'test file' }
    if (isLayoutOrCopyFile(file, read)) return { file, verdict: 'WAIVED', detail: 'layout_or_copy' }
    return { file, verdict: 'NO RULE', detail: file }
  })
  const lines = verdicts.map(item => (item.verdict === 'NO RULE' ? `NO RULE (${item.file})` : `${item.verdict} (${item.detail}) ${item.file}`))
  if (verdicts.length === 0) lines.push('verify cover: no changed code file')
  return { ok: verdicts.every(item => item.verdict === 'COVERED' || item.verdict === 'WAIVED'), verdicts, lines }
}

// ---------------------------------------------------------------------------------------------
// run and mutate

/** v0.1.16 the hard wall-clock limit of one model run (baseline or mutant); a run past it is SIGKILLed with its process group. */
export const VERIFY_MODEL_TIMEOUT_MS = 30_000
const RUNNER = join(PLUGIN_ROOT, 'dist', 'verify-row-runner.mjs')
const RUNNER_OUTPUT_CAP = 8 * 1024 * 1024
/** W1-B r4: the runner's own watchdog fires this long after the parent's timeout, so an orphaned runner never outlives a killed parent. */
export const RUNNER_WATCHDOG_SLACK_MS = 1_000
/** Runner process groups in flight, for the CLI's SIGINT/SIGTERM cleanup. */
const liveRunners = new Set<number>()

/** requireCoveredCall (v0.1.16, `verify run`): a model that never calls an export of the row's covered files is SHADOW_MODEL_NO_TARGET_CALL. timeoutMs: VERIFY_MODEL_TIMEOUT_MS. */
export type ModelRunOptions = { maxStates?: number; maxDepth?: number; requireCoveredCall?: boolean; timeoutMs?: number }

/**
 * Runs one block / seam row's model in `root` (block models must answer all six questions).
 * v0.1.16: always in a child process (dist/verify-row-runner.mjs), so the model and everything it
 * imports (ESM, CommonJS, `?query` specifiers) is read fresh from disk, nothing stays in this
 * process's module cache or heap, and a run that never returns is SIGKILLed (its whole process
 * group) after timeoutMs and throws VERIFY_MODEL_TIMEOUT.
 */
export async function runRowModel(root: string, row: VerifyRow, options: ModelRunOptions = {}): Promise<PropertyCheckResult> {
  const hash = row.model_export.indexOf('#')
  const file = row.model_export.slice(0, hash)
  const real = realFileUnder(realRoot(root), file)
  if (real === undefined) throw new CswarmError('VERIFY_MODEL_MISSING', `${file} is missing`)
  return runModelProcess(
    {
      modelPath: real,
      repo: root,
      exportName: row.model_export.slice(hash + 1),
      requireSixQuestions: row.kind === 'block',
      ...(options.requireCoveredCall === true ? { coveredFiles: row.covered_files } : {}),
      ...(options.maxStates === undefined ? {} : { maxStates: options.maxStates }),
      ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
    },
    options.timeoutMs ?? VERIFY_MODEL_TIMEOUT_MS,
  )
}

function runModelProcess(check: PropertyCheckOptions, timeoutMs: number): Promise<PropertyCheckResult> {
  if (!existsSync(RUNNER)) throw new CswarmError('VERIFY_RUNNER_MISSING', `${RUNNER} is missing; rebuild the plugin (npm run build)`)
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER, JSON.stringify(check), String(timeoutMs + RUNNER_WATCHDOG_SLACK_MS)], { cwd: check.repo, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    if (child.pid !== undefined) liveRunners.add(child.pid)
    const killGroup = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // ESRCH: the group is already gone.
      }
    }
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out = (out + chunk).slice(-RUNNER_OUTPUT_CAP)))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (err = (err + chunk).slice(-4_000)))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killGroup()
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      if (child.pid !== undefined) liveRunners.delete(child.pid)
      reject(new CswarmError('MODEL_ERROR', `the model process could not start: ${messageOf(error)}`))
    })
    // A grandchild the model left behind is killed with the runner's group: by the runner itself at
    // exit (verify-row-runner), by this timeout when it hangs, by its own watchdog when we are gone.
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (child.pid !== undefined) liveRunners.delete(child.pid)
      if (timedOut) return reject(new CswarmError('VERIFY_MODEL_TIMEOUT', `the model did not finish within ${timeoutMs} ms`))
      const at = out.lastIndexOf(RUNNER_RESULT_MARK)
      if (at < 0) return reject(new CswarmError('MODEL_ERROR', `the model process exited ${code ?? signal} without a result${err.trim() === '' ? '' : `: ${err.trim().split('\n').slice(-3).join(' ')}`}`))
      try {
        const payload = JSON.parse(out.slice(at + RUNNER_RESULT_MARK.length).split('\n')[0] as string) as { result?: PropertyCheckResult; error?: { code: string; message: string } }
        if (payload.result !== undefined) resolve(payload.result)
        else reject(new CswarmError(payload.error?.code ?? 'MODEL_ERROR', payload.error?.message ?? 'the model process gave no result'))
      } catch (error) {
        reject(new CswarmError('MODEL_ERROR', `the model process result does not parse: ${messageOf(error)}`))
      }
    })
  })
}

/** v0.1.16 a mutant's timeout: 10x the baseline BFS, at least 2 s, at most VERIFY_MODEL_TIMEOUT_MS. */
export function mutantTimeoutMs(baselineMs: number): number {
  return Math.min(VERIFY_MODEL_TIMEOUT_MS, Math.max(2_000, 10 * baselineMs))
}

/**
 * v0.1.16 `<root>/.cswarm-mutant-backup.<pid>`: the original bytes of the file a mutant is planted
 * in, with the sha256 of the original and of the mutant, written before the mutant and removed once
 * the exact bytes are back. A run killed mid-mutant (SIGKILL, power loss) leaves it; the next `verify
 * run` / `verify mutate` restores from it before anything else, but only while the file still holds
 * that mutant (W1-B r4): a file changed since is left as is and the backup kept as `<name>.stale`.
 * A backup whose pid is alive belongs to a run in progress and is never touched. Its name pattern is
 * added to `.git/info/exclude` before the first mutant is planted, and every changed-file scan also
 * skips it by name (isVerifyScratchPath), so a backup left after that line is lost is never code.
 */
export const MUTANT_BACKUP = MUTANT_BACKUP_FILE
const BACKUP_NAME = /^\.cswarm-mutant-backup(?:\.(\d+))?$/

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export type BackupSweep = { restored: string[]; warnings: string[]; error?: string }

/** Restores interrupted mutants from their backups (see MUTANT_BACKUP); a backup naming no regular file in the repo is an error, nothing written. */
export function restoreMutantBackup(root: string): BackupSweep {
  const sweep: BackupSweep = { restored: [], warnings: [] }
  let names: string[]
  try {
    names = readdirSync(root).filter(name => BACKUP_NAME.test(name)).sort()
  } catch (error) {
    return { ...sweep, error: `${MUTANT_BACKUP}: ${messageOf(error)}` }
  }
  for (const name of names) {
    const pid = Number(BACKUP_NAME.exec(name)?.[1] ?? NaN)
    if (Number.isInteger(pid) && pidAlive(pid)) continue
    const failed = (why: string): BackupSweep => ({ ...sweep, error: `${name}: ${why}` })
    const path = join(root, name)
    let text: string
    try {
      if (lstatSync(path).isSymbolicLink()) return failed('is a symlink; remove it by hand')
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return failed(messageOf(error))
    }
    let parsed: { file?: unknown; bytes?: unknown; mutant_sha256?: unknown; original_sha256?: unknown }
    try {
      parsed = JSON.parse(text) as typeof parsed
    } catch {
      return failed('does not parse; restore the mutated file from git and remove it')
    }
    const { file, bytes } = parsed
    if (typeof file !== 'string' || typeof bytes !== 'string' || file === '' || file.startsWith('/') || file.split('/').some(part => part === '..' || part === '' || part === '.')) {
      return failed(`names no file in the repo (${JSON.stringify(String(file).slice(0, 80))}); restore by hand and remove it`)
    }
    const real = realFileUnder(realRoot(root), file)
    if (real === undefined) return failed(`${file} is not a regular file in the repo; restore by hand and remove it`)
    const now = sha256Hex(readFileSync(real))
    if (typeof parsed.mutant_sha256 === 'string' && now === parsed.mutant_sha256) {
      writeFileSync(real, Buffer.from(bytes, 'base64'))
      rmSync(path, { force: true })
      sweep.restored.push(file)
    } else if (now === parsed.original_sha256) rmSync(path, { force: true })
    else {
      renameSync(path, `${path}.stale`)
      sweep.warnings.push(`warning ${name}: ${file} changed since the interrupted mutant run; left as is (its pre-mutant bytes are in ${name}.stale)`)
    }
  }
  return sweep
}

/**
 * W1-B r5 `<root>/.cswarm-verify.lock`: one `verify run` / `verify mutate` (and any direct mutateRow)
 * per tree. Created with O_EXCL ('wx') holding `{pid, started_at, token}`, git-ignored, released in
 * `finally` and by the SIGINT/SIGTERM cleanup. A lock whose pid is dead is broken with a warning; a
 * live one is waited for (VERIFY_LOCK_WAIT_MS, or CSWARM_VERIFY_LOCK_WAIT_MS in the CLI), then the run
 * refuses with VERIFY_LOCKED. Nothing that plants a mutant, writes a backup or writes the ledger runs
 * without it. `status` and `cover` report VERIFY_LOCKED while a live run holds it (a mutant may be on disk).
 */
export const VERIFY_LOCK = VERIFY_LOCK_FILE
export const VERIFY_LOCK_WAIT_MS = VERIFY_MODEL_TIMEOUT_MS + 5_000
const LOCK_POLL_MS = 100
/** A lock file that does not parse yet is a creator between open and write; past this age it is stale. */
const LOCK_UNWRITTEN_GRACE_MS = 10_000
type LockBody = { pid: number; started_at: string; token: string }
/** Locks this process holds: path -> token, for release and the signal cleanup. */
const heldLocks = new Map<string, string>()

function readLock(path: string): { body?: LockBody; ageMs: number } | undefined {
  try {
    const text = readFileSync(path, 'utf8')
    const ageMs = Date.now() - statSync(path).mtimeMs
    try {
      const body = JSON.parse(text) as LockBody
      return Number.isInteger(body.pid) && body.pid > 0 ? { body, ageMs } : { ageMs }
    } catch {
      return { ageMs }
    }
  } catch {
    return undefined
  }
}

/** The live run holding the tree's lock (not this process's own hold), or undefined. */
export function verifyLockHolder(root: string): LockBody | undefined {
  const path = join(root, VERIFY_LOCK)
  if (heldLocks.has(path)) return undefined
  const seen = readLock(path)
  if (seen === undefined) return undefined
  if (seen.body === undefined) return seen.ageMs < LOCK_UNWRITTEN_GRACE_MS ? { pid: 0, started_at: '?', token: '' } : undefined
  return pidAlive(seen.body.pid) ? seen.body : undefined
}

const lockedLine = (holder: LockBody, waitedMs?: number): string =>
  `VERIFY_LOCKED: another verify run (pid ${holder.pid}) holds ${VERIFY_LOCK} since ${holder.started_at}${waitedMs === undefined ? '' : `; waited ${waitedMs} ms`}; rerun when it ends`

/** Takes the tree's lock, waiting up to waitMs for a live holder; throws VERIFY_LOCKED past it. Returns the stale-break warnings. */
async function acquireVerifyLock(root: string, waitMs: number): Promise<{ path: string; token: string; warnings: string[] }> {
  const path = join(root, VERIFY_LOCK)
  const warnings: string[] = []
  const started = Date.now()
  ensureGitInfoLine(root, 'exclude', VERIFY_LOCK)
  for (;;) {
    const token = `${process.pid}-${started}-${Math.random().toString(36).slice(2)}`
    try {
      const fd = openSync(path, 'wx', 0o644)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), token }))
      } finally {
        closeSync(fd)
      }
      heldLocks.set(path, token)
      return { path, token, warnings }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new CswarmError('VERIFY_LOCKED', `${VERIFY_LOCK}: ${messageOf(error)}`)
    }
    const seen = readLock(path)
    if (seen === undefined) {
      // W1-B r6: gone between open and read is a race (retry at once); a path that stays but cannot be read
      // (directory, dangling symlink, unreadable file) is never followed or removed: wait out waitMs, then refuse.
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
        await new Promise(resolve => setTimeout(resolve, 1))
        continue
      }
      const waitedInvalid = Date.now() - started
      if (waitedInvalid >= waitMs) throw new CswarmError('VERIFY_LOCKED', `VERIFY_LOCKED: ${path} is not a readable lock file (a directory, a dangling symlink or an unreadable file); waited ${waitedInvalid} ms; remove it by hand once no verify run is using this tree`)
      await new Promise(resolve => setTimeout(resolve, Math.min(LOCK_POLL_MS, Math.max(1, waitMs - waitedInvalid))))
      continue
    }
    const stale = seen.body === undefined ? seen.ageMs >= LOCK_UNWRITTEN_GRACE_MS : !pidAlive(seen.body.pid)
    if (stale) {
      // Break it by rename (atomic), then check what was moved: a fresh lock taken meanwhile goes back.
      const grave = `${path}.broken-${process.pid}`
      try {
        renameSync(path, grave)
      } catch {
        continue
      }
      const moved = readLock(grave)
      if (moved?.body?.token !== seen.body?.token) {
        try {
          linkSync(grave, path)
        } catch {
          // Someone took the tree meanwhile; theirs stands.
        }
      } else warnings.push(`warning ${VERIFY_LOCK}: broke a stale lock of pid ${seen.body?.pid ?? '?'} (${seen.body === undefined ? 'never written' : 'not alive'})`)
      rmSync(grave, { force: true })
      continue
    }
    const waited = Date.now() - started
    if (waited >= waitMs) throw new CswarmError('VERIFY_LOCKED', lockedLine(seen.body ?? { pid: 0, started_at: '?', token: '' }, waited))
    await new Promise(resolve => setTimeout(resolve, Math.min(LOCK_POLL_MS, Math.max(1, waitMs - waited))))
  }
}

/** Removes the lock only while it is still this hold's (its token). */
function releaseVerifyLock(path: string): void {
  const token = heldLocks.get(path)
  heldLocks.delete(path)
  if (token !== undefined && readLock(path)?.body?.token === token) rmSync(path, { force: true })
}

/** Runs `work` holding the tree's lock; a VERIFY_LOCKED refusal comes back as `locked`, never runs `work`. */
async function withVerifyLock<T>(root: string, waitMs: number | undefined, work: (warnings: string[]) => Promise<T>): Promise<{ value: T; locked?: undefined } | { locked: string; warnings: string[] }> {
  let lock: { path: string; warnings: string[] }
  try {
    lock = await acquireVerifyLock(root, waitMs ?? VERIFY_LOCK_WAIT_MS)
  } catch (error) {
    if (error instanceof CswarmError && error.code === 'VERIFY_LOCKED') return { locked: error.message.startsWith('VERIFY_LOCKED') ? error.message : `VERIFY_LOCKED: ${error.message}`, warnings: [] }
    throw error
  }
  try {
    return { value: await work(lock.warnings) }
  } finally {
    releaseVerifyLock(lock.path)
  }
}

/** The lock wait the CLI uses: CSWARM_VERIFY_LOCK_WAIT_MS when set to a number of ms, else VERIFY_LOCK_WAIT_MS. */
function cliLockWaitMs(): number {
  const raw = Number(process.env.CSWARM_VERIFY_LOCK_WAIT_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : VERIFY_LOCK_WAIT_MS
}

/** The mutant on disk right now (this process), for the CLI's SIGINT/SIGTERM cleanup. */
const liveMutants = new Map<string, { abs: string; original: Buffer; mutantSha: string }>()

/** SIGINT/SIGTERM mid-run: kills every runner group in flight and puts each planted mutant's original bytes back. */
export function abortLiveMutants(): void {
  for (const pid of liveRunners) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // Gone.
    }
  }
  for (const [backup, live] of liveMutants) {
    try {
      if (sha256Hex(readFileSync(live.abs)) === live.mutantSha) writeFileSync(live.abs, live.original)
      rmSync(backup, { force: true })
    } catch {
      // The backup stays for the next run's sweep.
    }
  }
  for (const path of [...heldLocks.keys()]) releaseVerifyLock(path)
}

/**
 * timed_out: mutants killed by the timeout; crashed: mutants whose run threw, gave no result, or failed
 * with a model-independent code (CRASH_CODES), e.g. a throw at import. Both are counted in killed, but
 * only on top of at least one real assertion kill (W1-B r4). retries: mutants beyond the cap, planted
 * in a file that had no real kill yet. crash_only (W1-B r5): covered files whose detected mutants all
 * crashed or timed out (no real kill of that file): the row is not proven for them.
 */
export type MutantTally = { killed: number; tested: number; total_sites: number; survivors: string[]; baseline_ms: number; cap: number; skipped?: 'slow_verify_suite'; undetected?: string[]; crash_only?: string[]; timed_out?: number; crashed?: number; retries?: number }

/** Failures any model reports, whatever it checks: a mutant that only trips one of these proves nothing about the model. */
const CRASH_CODES: ReadonlySet<string> = new Set(['MODEL_INVALID', 'TARGET_EXPORT_INVALID_PATH', 'SHADOW_MODEL_NO_TARGET_CALL', 'MODEL_SIX_QUESTIONS_INCOMPLETE', 'STEP_THREW_ON_VALID_PRECONDITION'])

/** v0.1.16 a covered file is called undetected only after this many of its mutants (or all it has) survived. */
export const MUTANTS_PER_FILE_BEFORE_UNDETECTED = 3

/**
 * Planted production mutants against one model row: stratified single-token mutants of EVERY
 * covered file, each run in its own process (verify-row-runner: every helper is re-read from
 * disk) through the same BFS. A mutant the model rejects (ok:false, a throw, or no result within
 * mutantTimeoutMs: timed_out, counted killed) is killed; its file is restored in `finally` and
 * MUTANT_BACKUP covers a killed run. The cap
 * adapts to the baseline BFS time (adaptiveMutantCap) but is never below the number of covered
 * files with mutable sites, so each gets at least one; a file whose mutants all survive gets up to
 * MUTANTS_PER_FILE_BEFORE_UNDETECTED distinct sites (retries, beyond the cap) until one is
 * detected, and is then `undetected` (v0.1.16). A model slower than
 * 5 s skips with `slow_verify_suite`.
 */
export async function mutateRow(root: string, row: VerifyRow, baseline: PropertyCheckResult, baselineMs: number, max?: number): Promise<MutantTally> {
  const held = await withVerifyLock(root, undefined, () => plantMutants(root, row, baseline, baselineMs, max))
  if (held.locked !== undefined) throw new CswarmError('VERIFY_LOCKED', held.locked)
  return held.value
}

/** mutateRow under the tree's lock (the caller holds it). */
async function plantMutants(root: string, row: VerifyRow, _baseline: PropertyCheckResult, baselineMs: number, max?: number): Promise<MutantTally> {
  const sites: MutationSite[] = wholeFileSites(root, row.covered_files)
  const files = [...new Set(sites.map(site => site.file))].sort()
  const adaptive = max ?? adaptiveMutantCap(baselineMs)
  if (adaptive === 0) return { killed: 0, tested: 0, total_sites: sites.length, survivors: [], baseline_ms: baselineMs, cap: 0, skipped: 'slow_verify_suite' }
  const cap = Math.max(adaptive, files.length)
  const chosen = selectStratifiedMutants(sites, [], cap)
  const perFile = new Map<string, { killed: number; real: number; tested: number }>(files.map(file => [file, { killed: 0, real: 0, tested: 0 }]))
  let killed = 0
  let tested = 0
  const survivors: string[] = []
  let timedOut = 0
  let crashed = 0
  let retries = 0
  const tried = new Set<MutationSite>()
  const timeoutMs = mutantTimeoutMs(baselineMs)
  const backup = join(root, `${MUTANT_BACKUP}.${process.pid}`)
  if (sites.length > 0) ensureGitInfoLine(root, 'exclude', `${MUTANT_BACKUP}*`)
  const plant = async (site: MutationSite): Promise<void> => {
    tried.add(site)
    // The backup (original bytes and both sha256s) lands before the mutant does.
    const io: MutantIo = {
      read: path => readFileSync(path),
      write: (path, data) => {
        if (!liveMutants.has(backup)) {
          const original = readFileSync(path)
          const mutantSha = sha256Hex(data)
          writeFileSync(backup, JSON.stringify({ file: site.file, bytes: original.toString('base64'), original_sha256: sha256Hex(original), mutant_sha256: mutantSha, pid: process.pid }))
          liveMutants.set(backup, { abs: path, original, mutantSha })
        }
        writeFileSync(path, data)
      },
    }
    let outcome: boolean | undefined
    // A kill is real only when the model failed an assertion: not a timeout, a crash or a runner that died without a result.
    let counted = false
    try {
      outcome = await withMutant(
        root,
        site,
        async () => {
          // F4: mutantOutcome is the one-way proof's classifier too. A mutant that never finishes (or
          // whose run crashes) is detected, but counts only beside a real kill.
          let run: MutantOutcome
          try {
            const result = await runRowModel(root, row, { timeoutMs })
            run = mutantOutcome({ failed: !result.ok, timedOut: false, crashed: CRASH_CODES.has(result.code ?? '') })
          } catch (error) {
            const hung = error instanceof CswarmError && error.code === 'VERIFY_MODEL_TIMEOUT'
            run = mutantOutcome({ failed: true, timedOut: hung, crashed: !hung })
          }
          if (run === 'timed_out') timedOut += 1
          if (run === 'crashed') crashed += 1
          counted = run === 'timed_out' || run === 'crashed'
          return run === 'survived'
        },
        io,
      )
    } finally {
      liveMutants.delete(backup)
    }
    // Kept when the restore itself failed (MUTATION_RESTORE_FAILED): the next sweep has the bytes.
    rmSync(backup, { force: true })
    if (outcome === undefined) return
    const count = perFile.get(site.file) as { killed: number; real: number; tested: number }
    tested += 1
    count.tested += 1
    if (outcome === false) {
      killed += 1
      count.killed += 1
      if (!counted) count.real += 1
    } else survivors.push(siteLabel(site))
  }
  for (const site of chosen) await plant(site)
  // A file with no real kill yet gets more tries before it is called undetected or crash-only (an equivalent mutant is not a verdict).
  for (const file of files) {
    const count = perFile.get(file) as { killed: number; real: number; tested: number }
    const more = selectStratifiedMutants(sites.filter(site => site.file === file && !tried.has(site)), [], MUTANTS_PER_FILE_BEFORE_UNDETECTED)
    for (const site of more) {
      if (count.real > 0 || count.tested >= MUTANTS_PER_FILE_BEFORE_UNDETECTED) break
      retries += 1
      await plant(site)
    }
  }
  const counts = (file: string): { killed: number; real: number; tested: number } => perFile.get(file) as { killed: number; real: number; tested: number }
  const undetected = files.filter(file => counts(file).tested > 0 && counts(file).killed === 0)
  const crashOnly = files.filter(file => counts(file).killed > 0 && counts(file).real === 0)
  return { killed, tested, total_sites: sites.length, survivors, baseline_ms: baselineMs, cap, undetected, crash_only: crashOnly, timed_out: timedOut, crashed, retries }
}

/** The strict tier a passing BFS earns: exhaustive only when complete and a planted mutant was killed. */
export function modelTier(result: Pick<PropertyCheckResult, 'ok' | 'assurance_level' | 'truncated' | 'states_visited'>, mutantKilled: boolean): VerifyTier {
  if (!result.ok) return 'unverified'
  if (result.assurance_level === 'exhaustive' && !result.truncated && result.states_visited >= 2 && mutantKilled) return 'exhaustive'
  return 'bounded'
}

export type MutantVerdict = { ok: boolean; status: 'pass' | 'fail'; tier: VerifyTier; red_proven: boolean; code?: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS' | 'SURVIVING_MODEL_MUTANT'; note: string }

/**
 * v0.1.16 the verdict a passing BFS earns after its mutants ran (`verify run` re-mutates every time).
 * Mutable sites but 0 killed: PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS (fail). Some survived: a row
 * whose ledger tier claims exhaustive fails SURVIVING_MODEL_MUTANT (naming the survivors; tier kept,
 * so it holds until the model is strengthened or the tier is lowered in a reviewable diff), any other
 * row passes as bounded. A covered file none of whose planted mutants the model detected fails
 * SURVIVING_MODEL_MUTANT naming it (per-file accounting, whatever targetExports declares). exhaustive only for a complete BFS that killed every one of its mutable
 * sites (killed === tested === total_sites > 0, so no hit bound); 0 sites, a sample or a skipped
 * suite is bounded whatever the ledger's red_proven flag says.
 */
export function mutantVerdict(row: Pick<VerifyRow, 'tier' | 'red_proven'>, result: Pick<PropertyCheckResult, 'ok' | 'assurance_level' | 'truncated' | 'states_visited' | 'liveness_verdict'>, tally: MutantTally): MutantVerdict {
  const complete = result.ok && result.assurance_level === 'exhaustive' && !result.truncated && result.states_visited >= 2
  const notes: string[] = result.truncated ? [`liveness ${result.liveness_verdict}`] : []
  const survived = `survived: ${tally.survivors.slice(0, 3).join(', ')}`
  const pass = (tier: VerifyTier, red: boolean, note?: string): MutantVerdict => ({ ok: true, status: 'pass', tier, red_proven: red, note: [...notes, ...(note === undefined ? [] : [note])].join(', ') })
  if (tally.skipped !== undefined) return pass('bounded', row.red_proven, `mutants skipped (${tally.skipped})`)
  if (tally.tested === 0) {
    return pass('bounded', row.red_proven, notes.length > 0 ? undefined : 'no planted mutant failed it')
  }
  // W1-B r4 (P1-5): a timeout or a crash is detected only on top of a real assertion kill.
  const counted = (tally.timed_out ?? 0) + (tally.crashed ?? 0)
  const countedNote = countedKills(tally)
  if (realKills({ detected: tally.killed, timedOut: tally.timed_out ?? 0, crashed: tally.crashed ?? 0 }) <= 0) {
    const not = counted > 0 ? `; ${countedNote.replaceAll('(counted killed)', 'not counted')} without a real kill` : ''
    return { ok: false, status: 'fail', tier: 'unverified', red_proven: false, code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', note: `0/${tally.tested} planted mutants made the model fail an assertion (${tally.tested}/${tally.total_sites} sites${not}); ${survived}; the model never checks what the code returns` }
  }
  const withCounted = (note: string): string => (countedNote === '' ? note : `${note}; ${countedNote}`)
  const undetected = tally.undetected ?? []
  if (undetected.length > 0) return { ok: false, status: 'fail', tier: 'unverified', red_proven: false, code: 'SURVIVING_MODEL_MUTANT', note: `${undetectedNote(undetected)}; ${survived}; make the model fail when that file is wrong, or drop it from covered_files` }
  // W1-B r5: the real-kill rule per file too: a file whose only detected mutants crashed or timed out is not proven.
  const crashOnly = tally.crash_only ?? []
  if (crashOnly.length > 0) return { ok: false, status: 'fail', tier: 'unverified', red_proven: false, code: 'SURVIVING_MODEL_MUTANT', note: `${crashOnlyNote(crashOnly)}; ${countedNote.replaceAll('(counted killed)', 'not counted')} without a real kill of that file${tally.survivors.length > 0 ? `; ${survived}` : ''}; make the model fail an assertion when that file is wrong, or drop it from covered_files` }
  if (tally.killed < tally.tested) {
    if (row.tier === 'exhaustive') return { ok: false, status: 'fail', tier: 'exhaustive', red_proven: true, code: 'SURVIVING_MODEL_MUTANT', note: `${tally.killed}/${tally.tested} mutants killed; ${survived}; strengthen the model or set the row's tier to bounded` }
    return pass('bounded', true, withCounted(`${tally.killed}/${tally.tested} mutants killed; ${survived}`))
  }
  if (complete && tally.tested === tally.total_sites && counted === 0) return pass('exhaustive', true)
  if (counted > 0) return pass('bounded', true, withCounted(`${tally.killed}/${tally.tested} mutants killed`))
  return pass('bounded', true, notes.length > 0 ? undefined : complete ? `${tally.killed}/${tally.tested} mutants killed, sampled from ${tally.total_sites} sites` : 'no planted mutant failed it')
}

/** `1 timed out (counted killed); 1 crashed (counted killed)`, or '' when every kill was a real one. */
function countedKills(tally: MutantTally): string {
  return [(tally.timed_out ?? 0) > 0 ? `${tally.timed_out} timed out (counted killed)` : '', (tally.crashed ?? 0) > 0 ? `${tally.crashed} crashed (counted killed)` : ''].filter(Boolean).join('; ')
}

/** v0.1.16 names the covered files none of whose planted mutants the model detected. */
function undetectedNote(files: readonly string[]): string {
  return `no mutant of ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` (+${files.length - 3} more)` : ''} was detected by the model`
}

/** v0.1.16 W1-B r5 names the covered files whose detected mutants all crashed or timed out. */
function crashOnlyNote(files: readonly string[]): string {
  return `the mutants of ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` (+${files.length - 3} more)` : ''} the model detected only crashed or timed out (crash-only)`
}

/** A typo'd id must not pass as "nothing to run". */
function unknownIds(rows: readonly VerifyRow[], ids: readonly string[]): string[] {
  const known = new Set(rows.map(row => row.property_id))
  return ids.filter(id => !known.has(id)).map(id => `no row ${JSON.stringify(id.slice(0, 80))} in ${VERIFY_LEDGER_PATH}`)
}

/** code (v0.1.16): BROKEN, the model's failure code, the verdict code, a CswarmError code (VERIFY_MODEL_TIMEOUT) or WORKFLOW_AUDIT_FAILED on a failed line. */
export type RunLine = { id: string; ok: boolean; line: string; counterexample?: string; code?: string }

/** Lower of two model tiers (exhaustive > bounded > unverified): `verify mutate` only ever lowers a row. */
function lowerTier(a: VerifyTier, b: VerifyTier): VerifyTier {
  const rank = (tier: VerifyTier): number => (tier === 'exhaustive' ? 2 : tier === 'bounded' ? 1 : 0)
  return rank(a) <= rank(b) ? a : b
}

/**
 * `verify run`: re-runs every block / seam model (or the ids given), audits static rows, and syncs
 * each row's files_sha256, status, tier and updated_commit. v0.1.16: a row whose covered file is
 * missing (or a symlink out of the repo, or a directory) is BROKEN before anything runs; each
 * passing model is re-mutated every run (adaptive cap; mutantVerdict), so a STALE row never gets
 * exhaustive back without its mutants being killed again.
 * test:anchor rows are run by the swarm's verify gate, never from the ledger (zero RCE).
 */
type VerifyRunReport = { ok: boolean; lines: RunLine[]; errors: string[]; unsettled?: RowStatus[]; restored?: string[]; warnings?: string[] }
/** lockWaitMs (W1-B r5): how long to wait for another run's lock before VERIFY_LOCKED (default VERIFY_LOCK_WAIT_MS). */
export type VerifyRunOptions = {
  write?: boolean
  modelTimeoutMs?: number
  lockWaitMs?: number
  /** Fixed micro-mutation cap in place of the adaptive one (a spec's seam: the measured baseline varies with machine load). */
  mutantCap?: number
  /** The git activity options of its HEAD lookup (a spec's fake git or clock). */
  gitOptions?: GitOptions
}

export async function verifyRun(root: string, ids: readonly string[] = [], options: VerifyRunOptions = {}): Promise<VerifyRunReport> {
  const held = await withVerifyLock(root, options.lockWaitMs, async warnings => {
    const report = await verifyRunLocked(root, ids, options)
    return warnings.length === 0 ? report : { ...report, warnings: [...warnings, ...(report.warnings ?? [])] }
  })
  return held.locked === undefined ? held.value : { ok: false, lines: [], errors: [held.locked] }
}

async function verifyRunLocked(root: string, ids: readonly string[], options: VerifyRunOptions): Promise<VerifyRunReport> {
  const backup = restoreMutantBackup(root)
  const restored = { restored: backup.restored, warnings: backup.warnings }
  if (backup.error !== undefined) return { ok: false, lines: [], errors: [backup.error], ...restored }
  const ledger = readVerifyLedger(root)
  if (ledger === undefined) return { ok: true, lines: [], errors: [], ...restored }
  if (ledger.errors.length > 0) return { ok: false, lines: [], errors: ledger.errors, ...restored }
  const unknown = unknownIds(ledger.rows, ids)
  if (unknown.length > 0) return { ok: false, lines: [], errors: unknown, ...restored }
  const commit = await headCommit(root, options.gitOptions)
  const out: RunLine[] = []
  const rows = ledger.rows.map(row => ({ ...row }))
  const view = fileView(root)
  for (const row of rows) {
    if (ids.length > 0 && !ids.includes(row.property_id)) continue
    const missing = row.covered_files.find(path => view.real(path) === undefined)
    if (missing !== undefined) {
      if (row.tier !== 'waived') Object.assign(row, { status: 'fail', tier: 'unverified', updated_commit: commit })
      out.push({ id: row.property_id, ok: false, line: `BROKEN (missing covered file: ${missing}) ${row.property_id}`, code: 'BROKEN' })
      continue
    }
    if (row.kind === 'test') {
      out.push({ id: row.property_id, ok: true, line: `skip ${row.property_id}. test:anchor rows run in the swarm verify gate` })
      continue
    }
    if (row.kind === 'static') {
      const report = auditDevopsFiles(root, row.covered_files, { touched: true, linters: false })
      const ok = report.blocking === 0
      Object.assign(row, { status: ok ? 'pass' : 'fail', tier: ok ? 'static_audit' : 'unverified', files_sha256: filesSha256(root, pinnedFiles(row)), updated_commit: commit })
      out.push({ id: row.property_id, ok, line: ok ? `pass ${row.property_id}. static, static_audit (${row.covered_files.length} file(s), 0 blocking)` : `FAIL ${row.property_id}. ${report.blocking} blocking workflow-audit finding(s)`, ...(ok ? {} : { code: 'WORKFLOW_AUDIT_FAILED' }) })
      continue
    }
    const started = performance.now()
    let result: PropertyCheckResult
    try {
      result = await runRowModel(root, row, { requireCoveredCall: true, ...(options.modelTimeoutMs === undefined ? {} : { timeoutMs: options.modelTimeoutMs }) })
    } catch (error) {
      Object.assign(row, { status: 'fail', tier: 'unverified', updated_commit: commit })
      const code = error instanceof CswarmError ? error.code : 'MODEL_ERROR'
      out.push({ id: row.property_id, ok: false, line: `FAIL ${row.property_id}. ${code === 'VERIFY_MODEL_TIMEOUT' ? `${code}: ` : ''}${messageOf(error)}`, code })
      continue
    }
    const elapsed = Math.round(performance.now() - started)
    if (!result.ok) {
      const cx = formatCounterexampleLine(result) ?? `FAIL ${result.code ?? 'unknown'}`
      Object.assign(row, { status: 'fail', tier: 'unverified', files_sha256: filesSha256(root, pinnedFiles(row)), updated_commit: commit })
      out.push({ id: row.property_id, ok: false, line: `FAIL ${row.property_id}. ${result.code}: ${cx.replace(/^FAIL /, '')}`, counterexample: cx, code: result.code ?? 'MODEL_FAILED' })
      continue
    }
    const tally = await plantMutants(root, row, result, elapsed, options.mutantCap)
    const verdict = mutantVerdict(row, result, tally)
    Object.assign(row, {
      status: verdict.status,
      tier: verdict.tier,
      red_proven: verdict.red_proven,
      ...(tally.skipped === undefined ? { mutants: `${tally.killed}/${tally.tested}/${tally.total_sites}` } : {}),
      files_sha256: filesSha256(root, pinnedFiles(row)),
      updated_commit: commit,
    })
    const note = verdict.note === '' ? '' : `, ${verdict.note}`
    out.push(
      verdict.ok
        ? { id: row.property_id, ok: true, line: `pass ${row.property_id}. ${row.kind}, ${tierLabel(verdict.tier)} (${result.states_visited} states${note})` }
        : { id: row.property_id, ok: false, line: `FAIL ${row.property_id}. ${verdict.code}: ${verdict.note}`, code: verdict.code ?? 'MODEL_FAILED' },
    )
  }
  if (options.write !== false) writeVerifyLedger(root, rows)
  // v0.1.16: the exit code agrees with `verify status` on every row this run synced (a 0-site row with no red proven is NEVER_FAILED).
  const after = fileView(root)
  const unsettled = out
    .filter(line => line.ok)
    .map(line => rows.find(row => row.property_id === line.id) as VerifyRow)
    .filter(row => row.kind !== 'test')
    .map(row => rowStatus(root, row, after))
    .filter(state => state.verdict !== 'pass' && state.verdict !== 'WAIVED')
  return { ok: out.every(line => line.ok) && unsettled.length === 0, lines: out, errors: [], unsettled, ...restored }
}

/**
 * `verify mutate`: the full stratified tally per model row, judged with the same verdict `verify
 * run` gives (mutantVerdict). v0.1.16: it never raises a row. A row that is not pass now (FAIL,
 * NEVER_RUN, NEVER_FAILED, STALE, BROKEN) prints that status and exits 1 untouched (`verify run`
 * syncs it, and only it can prove a red); otherwise only the mutants column and downgrades are
 * written: tier lowered, red_proven true -> false, status pass -> fail.
 */
type VerifyMutateReport = { ok: boolean; lines: string[]; errors: string[]; restored?: string[]; warnings?: string[] }
export async function verifyMutate(root: string, ids: readonly string[] = [], options: { lockWaitMs?: number; mutantCap?: number } = {}): Promise<VerifyMutateReport> {
  const held = await withVerifyLock(root, options.lockWaitMs, async warnings => {
    const report = await verifyMutateLocked(root, ids, options.mutantCap)
    return warnings.length === 0 ? report : { ...report, warnings: [...warnings, ...(report.warnings ?? [])] }
  })
  return held.locked === undefined ? held.value : { ok: false, lines: [], errors: [held.locked] }
}

async function verifyMutateLocked(root: string, ids: readonly string[], mutantCap?: number): Promise<VerifyMutateReport> {
  const backup = restoreMutantBackup(root)
  const restored = { restored: backup.restored, warnings: backup.warnings }
  if (backup.error !== undefined) return { ok: false, lines: [], errors: [backup.error], ...restored }
  const ledger = readVerifyLedger(root)
  if (ledger === undefined) return { ok: true, lines: [], errors: [], ...restored }
  if (ledger.errors.length > 0) return { ok: false, lines: [], errors: ledger.errors, ...restored }
  const unknown = unknownIds(ledger.rows, ids)
  if (unknown.length > 0) return { ok: false, lines: [], errors: unknown, ...restored }
  const rows = ledger.rows.map(row => ({ ...row }))
  const view = fileView(root)
  const lines: string[] = []
  let ok = true
  for (const row of rows) {
    if ((ids.length > 0 && !ids.includes(row.property_id)) || (row.kind !== 'block' && row.kind !== 'seam')) continue
    const state = rowStatus(root, row, view)
    if (state.verdict === 'WAIVED') {
      lines.push(`skip ${row.property_id}. waived (${state.detail})`)
      continue
    }
    if (state.verdict !== 'pass') {
      ok = false
      lines.push(`${state.verdict} ${row.property_id}. ${state.detail}${state.detail.includes('verify run') ? '' : '; run `verify run` first'}`)
      continue
    }
    const started = performance.now()
    let baseline: PropertyCheckResult | undefined
    let thrown = ''
    try {
      baseline = await runRowModel(root, row)
    } catch (error) {
      thrown = ` (${error instanceof CswarmError ? `${error.code}: ` : ''}${messageOf(error)})`
    }
    if (baseline === undefined || !baseline.ok) {
      ok = false
      Object.assign(row, { status: 'fail', tier: 'unverified' })
      lines.push(`FAIL ${row.property_id}. the model fails unmutated${thrown}; run \`verify run\` first`)
      continue
    }
    const tally = await plantMutants(root, row, baseline, Math.round(performance.now() - started), mutantCap)
    if (tally.skipped !== undefined) {
      row.tier = lowerTier(row.tier, 'bounded')
      lines.push(`skip ${row.property_id}. ${tally.skipped} (baseline ${tally.baseline_ms}ms > 5000ms)`)
      continue
    }
    row.mutants = `${tally.killed}/${tally.tested}/${tally.total_sites}`
    const retries = (tally.retries ?? 0) > 0 ? ` + ${tally.retries} retries` : ''
    const timedOut = countedKills(tally) === '' ? '' : `; ${countedKills(tally)}`
    const counts = `mutants ${tally.killed}/${tally.tested} killed (${tally.tested}/${tally.total_sites} sites, cap ${tally.cap}${retries})${timedOut}${tally.survivors.length > 0 ? `; survived: ${tally.survivors.slice(0, 3).join(', ')}` : ''}`
    if (tally.tested === 0) {
      // Zero mutants run is no evidence: the covered files hold no mutable token.
      ok = false
      Object.assign(row, { status: 'fail', tier: 'unverified' })
      lines.push(`FAIL ${row.property_id}. no mutant could be planted (${tally.total_sites} site(s) in the covered files)`)
      continue
    }
    const verdict = mutantVerdict(row, baseline, tally)
    row.red_proven = row.red_proven && verdict.red_proven
    row.tier = lowerTier(row.tier, verdict.tier)
    if (!verdict.ok) {
      ok = false
      row.status = 'fail'
      lines.push(`FAIL ${row.property_id}. ${counts}; ${verdict.code}: ${verdict.note}`)
      continue
    }
    lines.push(`pass ${row.property_id}. ${counts}`)
  }
  writeVerifyLedger(root, rows)
  return { ok, lines, errors: [], ...restored }
}

// ---------------------------------------------------------------------------------------------
// The swarm's gate

/**
 * Before a task is DONE: the rows covering any of `touched` that are STALE, FAIL, BROKEN, never
 * run, or whose red was never proven. [] when every touched row holds (or no row covers them).
 */
export function touchedRowProblems(root: string, touched: readonly string[]): RowStatus[] {
  const ledger = readVerifyLedger(root)
  if (ledger === undefined) return []
  if (ledger.errors.length > 0) return [{ id: VERIFY_LEDGER_PATH, verdict: 'BROKEN', detail: ledger.errors.slice(0, 2).join('; ') }]
  const set = new Set(touched)
  const view = fileView(root)
  return ledger.rows
    .filter(row => pinnedFiles(row).some(file => set.has(file)))
    .map(row => rowStatus(root, row, view))
    .filter(row => row.verdict !== 'pass' && row.verdict !== 'WAIVED')
}

/** v0.1.16 (100x): the gate code for touched verify-ledger rows that do not hold (the worst verdict wins). */
export function verifyLedgerCodeOf(problems: readonly RowStatus[]): 'VERIFY_LEDGER_BROKEN' | 'VERIFY_LEDGER_STALE' | 'VERIFY_LEDGER_RED_UNPROVEN' {
  if (problems.some(item => item.verdict === 'BROKEN' || item.verdict === 'NEVER_RUN')) return 'VERIFY_LEDGER_BROKEN'
  if (problems.some(item => item.verdict === 'FAIL' || item.verdict === 'STALE')) return 'VERIFY_LEDGER_STALE'
  return 'VERIFY_LEDGER_RED_UNPROVEN'
}

/** The first four row problems, one per `<VERDICT> <id> (<detail>)`, then `and <n> more`. */
export const formatRowProblems = (problems: readonly RowStatus[]): string => problems.slice(0, 4).map(item => `${item.verdict} ${item.id} (${item.detail})`).join(', ') + (problems.length > 4 ? ` and ${problems.length - 4} more` : '')

/**
 * v0.1.16 the repair advice for a failed `verify run` line: a model the mutants slip past (or one
 * that checks nothing) is the defect, not the code, so the worker strengthens the model.
 */
export function modelRepairAdvice(line: string, inherited = false): string {
  if (!/\b(PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS|SURVIVING_MODEL_MUTANT|VACUOUS_CONSTANT_CHECK)\b/.test(line)) return 'Fix the code (never weaken the model)'
  // FIX-LIVE-4c: a seam row inherited from an upstream task may survive on that task's redundant
  // guard (an equivalent mutant no model kills); its repair may edit that code (inheritedRepairScope).
  return inherited
    ? "Its mutants may survive on a redundant upstream guard: drop it (behaviour-preserving) and strengthen the model's initial states, usually both; never lower the row's tier"
    : 'Strengthen the model, not the code: make it fail when any covered file returns a wrong answer, asserting the real postconditions and invariants of what it returns'
}
/** FIX-LIVE-4c: verify's own advice for a surviving model mutant, dropped from an inherited row's stop (a lower tier never proves a deferred door). */
export const BOUNDED_ADVICE = /; strengthen the model or set the row's tier to bounded$/

// ---------------------------------------------------------------------------------------------
// Touched and seam-deferred rows (v0.2 #218: moved out of the engine; handed the plan, the
// deferrals and the base rows instead of reading the board)

/** v0.1.16 (100x): the repo files a task touched, verify outputs included (changed against `base`, deletions left out). */
export function touchedFiles(worktree: string, base: string, editTargets: readonly string[], rows: readonly VerifyRow[]): string[] {
  const models = rows.flatMap(row => pinnedFiles(row).filter(isVerifyOutputPath))
  return changedEditTargets(worktree, base, [...new Set([...editTargets, VERIFY_LEDGER_PATH, ...models])]).map(item => item.path)
}

/** The rows of verify/ledger.tsv at `base` ([] when it has none or it cannot be read there). */
export function baseLedgerRows(worktree: string, base: string): VerifyRow[] {
  const before = git(worktree, ['show', `${base}:${VERIFY_LEDGER_PATH}`])
  return before.status === 0 ? parseVerifyLedger(before.stdout.toString('utf8')).rows : []
}

/** v0.1.16 (100x): the rows a task touched: a pinned file changed, or the row itself is new or edited against `baseRows`. */
export function touchedRows(rows: readonly VerifyRow[], touched: readonly string[], baseRows: readonly VerifyRow[]): VerifyRow[] {
  const set = new Set(touched)
  const same = (row: VerifyRow): boolean => baseRows.some(item => canonicalJson(item) === canonicalJson(row))
  return rows.filter(row => pinnedFiles(row).some(file => set.has(file)) || !same(row))
}

/** FIX-LIVE-4: the ledger check name of a verify-ledger row. */
export function seamCheckOf(row: Pick<VerifyRow, 'kind' | 'property_id'>): string {
  return `${row.kind === 'test' ? 'test' : 'model'}:${row.property_id}`
}

/** One task as seam deferral sees it, with the plan and the recorded deferrals it is judged against. */
export type SeamView = {
  /** The plan: every planned packet at its wave (fix tasks are not planned). */
  plan: readonly SeamPlanTask[]
  /** The proof ledger's seam_deferrals as they stand. */
  deferrals: readonly SeamDeferral[]
  wave: number
  task_id: string
  /** The task's edit targets (used when the task is not in the plan, e.g. a fixer). */
  edit_targets: readonly string[]
}

export type SeamRows = { own: Map<string, { to: string; detail: string }>; pending: Set<string>; inherited: VerifyRow[] }

/**
 * FIX-LIVE-4: which verify-ledger rows a task's gates leave to a later wave, and which deferred
 * rows it inherits. `own`: rows over files of this task's declared seam consumer (deferred now);
 * `pending`: rows an earlier task or wave deferred to a wave after this one (a fixer or a middle
 * task never runs them early); `inherited`: rows deferred to this very task (run here, gating).
 */
export function seamRowsOf(view: SeamView, rows: readonly VerifyRow[]): SeamRows {
  const own = new Map<string, { to: string; detail: string }>()
  const { plan, wave } = view
  const me = plan.find(task => task.task_id === view.task_id) ?? { task_id: view.task_id, wave, edit_targets: view.edit_targets }
  for (const row of rows) {
    const to = rowSeamDeferral(plan, me, row.covered_files)
    if (to !== undefined) own.set(row.property_id, { to: to.task_id, detail: `deferred to ${to.task_id} (seam on ${to.upstream.join(', ')})` })
  }
  const waveOfTarget = (target: string): number => (/^wave-\d+$/.test(target) ? Number(target.slice(5)) : (plan.find(task => task.task_id === target)?.wave ?? 0))
  const deferred = view.deferrals.filter(item => item.status === 'DEFERRED')
  const inheritedChecks = new Set(deferred.filter(item => item.deferred_to === view.task_id).map(item => item.check))
  const laterChecks = new Set(deferred.filter(item => !inheritedChecks.has(item.check) && waveOfTarget(item.deferred_to) > wave).map(item => item.check))
  const inherited = rows.filter(row => inheritedChecks.has(seamCheckOf(row)) && !own.has(row.property_id))
  const pending = new Set(rows.filter(row => laterChecks.has(seamCheckOf(row)) && !own.has(row.property_id)).map(row => row.property_id))
  return { own, pending, inherited }
}

/** What noteSeamDeferrals records: the seam-deferral rows and a decision per new deferral. */
export type SeamNotes = { rows: SeamDeferral[]; decisions: string[] }

/** FIX-LIVE-4: the DEFERRED rows (and SEAM_DEFERRED decisions) for the touched `rows` a declared seam defers now. */
export function seamDeferralNotes(wave: number, taskId: string, rows: readonly VerifyRow[], own: ReadonlyMap<string, { to: string; detail: string }>): SeamNotes {
  const deferredNow = rows.filter(row => own.has(row.property_id))
  const deferral = (row: VerifyRow): { to: string; detail: string } => own.get(row.property_id) ?? { to: '-', detail: '' }
  return {
    rows: deferredNow.map(row => ({ wave, scope_id: taskId, check: seamCheckOf(row), status: 'DEFERRED', deferred_to: deferral(row).to, detail: deferral(row).detail })),
    decisions: deferredNow.map(row => `SEAM_DEFERRED ${taskId}: ${row.property_id} ${deferral(row).detail}`),
  }
}

/** `verify/ledger.tsv merge=union` in the repo's `.git/info/attributes`, so parallel workers' rows merge (re-sorted on the next sync). */
export function ensureLedgerUnionMerge(repoRoot: string): void {
  ensureGitInfoLine(repoRoot, 'attributes', `${VERIFY_LEDGER_PATH} merge=union`)
}

/** Appends `line` to the repo's `.git/info/<file>` (shared by every worktree) unless it is there. */
function ensureGitInfoLine(repoRoot: string, file: 'attributes' | 'exclude', line: string): void {
  try {
    // Sync is safe: one read-only `rev-parse --git-common-dir` that takes no lock, once per verify run,
    // mutate run or swarm start; ensureLedgerUnionMerge, its synchronous caller, stays sync.
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const dir = join(common.startsWith('/') ? common : join(repoRoot, common), 'info')
    const path = join(dir, file)
    mkdirSync(dir, { recursive: true })
    const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (text.split('\n').some(have => have.trim() === line)) return
    writeFileAtomic(path, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`, 0o644)
  } catch {
    // Not a git repo, or a read-only .git: costs merge conflicts on the ledger or an untracked backup, never safety.
  }
}

// ---------------------------------------------------------------------------------------------
// CLI: verify <status|cover|run|mutate> [--repo <path>] [--json] [args...]

export const VERIFY_USAGE = 'supervisor-cli verify <status | cover [files...] | run [ids...] | mutate [ids...]> [--repo <path>] [--json]'

const brokenLine = (error: string): string => (error.startsWith(MUTANT_BACKUP) || error.startsWith('VERIFY_LOCKED') ? `BROKEN ${error}` : `BROKEN ${VERIFY_LEDGER_PATH}: ${error}`)
const restoredLine = (report: { restored?: string[]; warnings?: string[] }): string[] => [...(report.restored ?? []).map(file => `restored ${file} from an interrupted mutant run`), ...(report.warnings ?? [])]

/** W1-B r4: Ctrl-C / SIGTERM during `verify run` / `verify mutate` kills the runner groups, restores the mutated file, releases the tree's lock (r5), exits 130 / 143. */
async function withSignalCleanup<T>(work: () => Promise<T>): Promise<T> {
  const handlers = (['SIGINT', 'SIGTERM'] as const).map(signal => {
    const handler = (): void => {
      abortLiveMutants()
      process.exit(signal === 'SIGINT' ? 130 : 143)
    }
    process.on(signal, handler)
    return [signal, handler] as const
  })
  try {
    return await work()
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}

export async function verifyMain(argv: readonly string[], write: (text: string) => void, cwd: string): Promise<number> {
  const args = [...argv]
  let repo = cwd
  let json = false
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === '--repo') {
      const value = args[++i]
      if (value === undefined) throw new CswarmError('USAGE', '--repo needs a path')
      repo = value
    } else if (arg === '--json') json = true
    else rest.push(arg)
  }
  const [sub, ...params] = rest
  // Sync is safe: one read-only `rev-parse --show-toplevel` at CLI entry; it takes no lock.
  repo = resolveRepoRoot(repo)
  const emit = (ok: boolean, lines: readonly string[], extra: Record<string, unknown> = {}): number => {
    write(json ? JSON.stringify({ ok, lines, ...extra }) : lines.join('\n'))
    return ok ? 0 : 1
  }
  switch (sub) {
    case 'status': {
      const report = verifyStatus(repo)
      return emit(report.ok, report.lines, { rows: report.rows, elapsed_ms: report.elapsed_ms })
    }
    case 'cover': {
      const report = verifyCover(repo, params)
      return emit(report.ok, report.lines, { verdicts: report.verdicts })
    }
    case 'run': {
      const report = await withSignalCleanup(() => verifyRun(repo, params, { lockWaitMs: cliLockWaitMs() }))
      const unsettled = (report.unsettled ?? []).map(state => `${state.verdict} ${state.id}. ${state.detail}`)
      return emit(report.ok, [...restoredLine(report), ...report.errors.map(brokenLine), ...report.lines.map(line => line.line), ...unsettled, ...(report.lines.length === 0 && report.errors.length === 0 ? ['verify run: no row to run'] : [])])
    }
    case 'mutate': {
      const report = await withSignalCleanup(() => verifyMutate(repo, params, { lockWaitMs: cliLockWaitMs() }))
      return emit(report.ok, [...restoredLine(report), ...report.errors.map(brokenLine), ...report.lines, ...(report.lines.length === 0 && report.errors.length === 0 ? ['verify mutate: no model row'] : [])])
    }
    default:
      throw new CswarmError('USAGE', `verify needs status, cover, run or mutate (${VERIFY_USAGE})`)
  }
}
