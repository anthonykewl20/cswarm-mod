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
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'

import { isVerifyOutputPath, VERIFY_LEDGER_PATH, VERIFY_MODEL_FILE } from '../shared/verify-paths'
import { isTestFilePath } from './anti-slack'
import { adaptiveMutantCap, selectStratifiedMutants, siteLabel, wholeFileSites, withMutant } from './mutation-gate'
import type { MutationSite } from './mutation-gate'
import { checkPropertyModel, formatCounterexampleLine } from './property-checker'
import type { PropertyCheckResult } from './property-checker'
import { isLayoutOrCopyFile } from './proof-ledger'
import { CswarmError, messageOf, resolveRepoRoot, sha256Hex, writeFileAtomic } from './support'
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

function headCommit(root: string): string {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return /^[0-9a-f]{40,64}$/.test(out) ? out : '-'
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
  const lines = [
    ...ledger.errors.map(error => `BROKEN ${VERIFY_LEDGER_PATH}: ${error}`),
    ...rows.map(row => (row.verdict === 'pass' ? `pass ${row.id}. ${row.detail}` : `${row.verdict} ${row.id}. ${row.detail}`)),
  ]
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.verdict, (counts.get(row.verdict) ?? 0) + 1)
  lines.push(`verify status: ${[...counts].map(([verdict, n]) => `${n} ${verdict}`).join(', ') || 'no rows'} · ${elapsed}ms`)
  return { ok: ledger.errors.length === 0 && rows.every(row => row.verdict === 'pass' || row.verdict === 'WAIVED'), rows, elapsed_ms: elapsed, lines }
}

// ---------------------------------------------------------------------------------------------
// cover

/** v0.1.16: STALE (a covering row's bytes drifted) and BROKEN (FAIL, BROKEN, NEVER_RUN or NEVER_FAILED) are not COVERED. */
export type CoverVerdict = { file: string; verdict: 'COVERED' | 'STALE' | 'BROKEN' | 'WAIVED' | 'NO RULE'; detail: string }

/** Code files git shows as changed against HEAD (staged, unstaged, untracked), test and verify files left out. */
export function changedCodeFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const entries = out.split('\0')
    const paths: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i] as string
      if (entry.length < 4) continue
      if (entry[0] !== 'D' && entry[1] !== 'D') paths.push(entry.slice(3))
      if (entry[0] === 'R' || entry[0] === 'C') i++
    }
    return paths.filter(path => !isTestFilePath(path) && !isVerifyOutputPath(path) && !RESERVED.test(path)).sort()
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
  const asked = files === undefined || files.length === 0 ? changedCodeFiles(root) : [...files]
  if (ledger !== undefined && ledger.errors.length > 0) {
    const detail = ledger.errors.slice(0, 2).join('; ')
    const verdicts: CoverVerdict[] = asked.map(raw => ({ file: raw.replace(/^\.\//, ''), verdict: 'BROKEN', detail: VERIFY_LEDGER_PATH }))
    return { ok: false, verdicts, lines: [`BROKEN ${VERIFY_LEDGER_PATH}: ${detail}`, ...verdicts.map(item => `BROKEN (${item.detail}) ${item.file}`)] }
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

/** requireCoveredCall (v0.1.16, `verify run`): a model that never calls an export of the row's covered files is SHADOW_MODEL_NO_TARGET_CALL. */
export type ModelRunOptions = { importNonce?: string; maxStates?: number; maxDepth?: number; requireCoveredCall?: boolean }

/** Runs one block / seam row's model in `root` (block models must answer all six questions). */
export async function runRowModel(root: string, row: VerifyRow, options: ModelRunOptions = {}): Promise<PropertyCheckResult> {
  const hash = row.model_export.indexOf('#')
  const file = row.model_export.slice(0, hash)
  const real = realFileUnder(realRoot(root), file)
  if (real === undefined) throw new CswarmError('VERIFY_MODEL_MISSING', `${file} is missing`)
  return checkPropertyModel({
    modelPath: real,
    repo: root,
    exportName: row.model_export.slice(hash + 1),
    requireSixQuestions: row.kind === 'block',
    ...(options.requireCoveredCall === true ? { coveredFiles: row.covered_files } : {}),
    ...(options.importNonce === undefined ? {} : { importNonce: options.importNonce }),
    ...(options.maxStates === undefined ? {} : { maxStates: options.maxStates }),
    ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
  })
}

let nonceCounter = 0
const nextNonce = (): string => `${process.pid}-${Date.now()}-${++nonceCounter}`

export type MutantTally = { killed: number; tested: number; total_sites: number; survivors: string[]; baseline_ms: number; cap: number; skipped?: 'slow_verify_suite'; undetected?: string[] }

/** v0.1.16 a covered file is called undetected only after this many of its mutants (or all it has) survived. */
export const MUTANTS_PER_FILE_BEFORE_UNDETECTED = 3

/**
 * Planted production mutants against one model row: stratified single-token mutants of EVERY
 * covered file, each run on a fresh module graph (a helper the target imports is re-read too)
 * through the same BFS. A mutant the model rejects (ok:false, or a throw) is killed. The cap
 * adapts to the baseline BFS time (adaptiveMutantCap) but is never below the number of covered
 * files with mutable sites, so each gets at least one; a file whose mutants all survive gets up to
 * MUTANTS_PER_FILE_BEFORE_UNDETECTED tries and is then `undetected` (v0.1.16). A model slower than
 * 5 s skips with `slow_verify_suite`.
 */
export async function mutateRow(root: string, row: VerifyRow, _baseline: PropertyCheckResult, baselineMs: number, max?: number): Promise<MutantTally> {
  const sites: MutationSite[] = wholeFileSites(root, row.covered_files)
  const files = [...new Set(sites.map(site => site.file))].sort()
  const adaptive = max ?? adaptiveMutantCap(baselineMs)
  if (adaptive === 0) return { killed: 0, tested: 0, total_sites: sites.length, survivors: [], baseline_ms: baselineMs, cap: 0, skipped: 'slow_verify_suite' }
  const cap = Math.max(adaptive, files.length)
  const chosen = selectStratifiedMutants(sites, [], cap)
  const perFile = new Map<string, { killed: number; tested: number }>(files.map(file => [file, { killed: 0, tested: 0 }]))
  let killed = 0
  let tested = 0
  const survivors: string[] = []
  const tried = new Set<MutationSite>()
  const plant = async (site: MutationSite): Promise<void> => {
    tried.add(site)
    const outcome = await withMutant(root, site, async () => {
      try {
        return (await runRowModel(root, row, { importNonce: nextNonce() })).ok
      } catch {
        return false
      }
    })
    if (outcome === undefined) return
    const count = perFile.get(site.file) as { killed: number; tested: number }
    tested += 1
    count.tested += 1
    if (outcome === false) {
      killed += 1
      count.killed += 1
    } else survivors.push(siteLabel(site))
  }
  for (const site of chosen) await plant(site)
  // A file none of whose sampled mutants died gets more tries before it is called undetected (an equivalent mutant is not a verdict).
  for (const file of files) {
    const count = perFile.get(file) as { killed: number; tested: number }
    const more = selectStratifiedMutants(sites.filter(site => site.file === file && !tried.has(site)), [], MUTANTS_PER_FILE_BEFORE_UNDETECTED)
    for (const site of more) {
      if (count.killed > 0 || count.tested >= MUTANTS_PER_FILE_BEFORE_UNDETECTED) break
      await plant(site)
    }
  }
  const undetected = files.filter(file => {
    const count = perFile.get(file) as { killed: number; tested: number }
    return count.tested > 0 && count.killed === 0
  })
  return { killed, tested, total_sites: sites.length, survivors, baseline_ms: baselineMs, cap, undetected }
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
  if (tally.killed === 0) return { ok: false, status: 'fail', tier: 'unverified', red_proven: false, code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', note: `0/${tally.tested} planted mutants made the model fail (${tally.tested}/${tally.total_sites} sites); ${survived}; the model never checks what the code returns` }
  const undetected = tally.undetected ?? []
  if (undetected.length > 0) return { ok: false, status: 'fail', tier: 'unverified', red_proven: false, code: 'SURVIVING_MODEL_MUTANT', note: `${undetectedNote(undetected)}; ${survived}; make the model fail when that file is wrong, or drop it from covered_files` }
  if (tally.killed < tally.tested) {
    if (row.tier === 'exhaustive') return { ok: false, status: 'fail', tier: 'exhaustive', red_proven: true, code: 'SURVIVING_MODEL_MUTANT', note: `${tally.killed}/${tally.tested} mutants killed; ${survived}; strengthen the model or set the row's tier to bounded` }
    return pass('bounded', true, `${tally.killed}/${tally.tested} mutants killed; ${survived}`)
  }
  if (complete && tally.tested === tally.total_sites) return pass('exhaustive', true)
  return pass('bounded', true, notes.length > 0 ? undefined : complete ? `${tally.killed}/${tally.tested} mutants killed, sampled from ${tally.total_sites} sites` : 'no planted mutant failed it')
}

/** v0.1.16 names the covered files none of whose planted mutants the model detected. */
function undetectedNote(files: readonly string[]): string {
  return `no mutant of ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` (+${files.length - 3} more)` : ''} was detected by the model`
}

/** A typo'd id must not pass as "nothing to run". */
function unknownIds(rows: readonly VerifyRow[], ids: readonly string[]): string[] {
  const known = new Set(rows.map(row => row.property_id))
  return ids.filter(id => !known.has(id)).map(id => `no row ${JSON.stringify(id.slice(0, 80))} in ${VERIFY_LEDGER_PATH}`)
}

export type RunLine = { id: string; ok: boolean; line: string; counterexample?: string }

/**
 * `verify run`: re-runs every block / seam model (or the ids given), audits static rows, and syncs
 * each row's files_sha256, status, tier and updated_commit. v0.1.16: a row whose covered file is
 * missing (or a symlink out of the repo, or a directory) is BROKEN before anything runs; each
 * passing model is re-mutated every run (adaptive cap; mutantVerdict), so a STALE row never gets
 * exhaustive back without its mutants being killed again.
 * test:anchor rows are run by the swarm's verify gate, never from the ledger (zero RCE).
 */
export async function verifyRun(root: string, ids: readonly string[] = [], options: { write?: boolean } = {}): Promise<{ ok: boolean; lines: RunLine[]; errors: string[]; unsettled?: RowStatus[] }> {
  const ledger = readVerifyLedger(root)
  if (ledger === undefined) return { ok: true, lines: [], errors: [] }
  if (ledger.errors.length > 0) return { ok: false, lines: [], errors: ledger.errors }
  const unknown = unknownIds(ledger.rows, ids)
  if (unknown.length > 0) return { ok: false, lines: [], errors: unknown }
  const commit = headCommit(root)
  const out: RunLine[] = []
  const rows = ledger.rows.map(row => ({ ...row }))
  const view = fileView(root)
  for (const row of rows) {
    if (ids.length > 0 && !ids.includes(row.property_id)) continue
    const missing = row.covered_files.find(path => view.real(path) === undefined)
    if (missing !== undefined) {
      if (row.tier !== 'waived') Object.assign(row, { status: 'fail', tier: 'unverified', updated_commit: commit })
      out.push({ id: row.property_id, ok: false, line: `BROKEN (missing covered file: ${missing}) ${row.property_id}` })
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
      out.push({ id: row.property_id, ok, line: ok ? `pass ${row.property_id}. static, static_audit (${row.covered_files.length} file(s), 0 blocking)` : `FAIL ${row.property_id}. ${report.blocking} blocking workflow-audit finding(s)` })
      continue
    }
    const started = performance.now()
    let result: PropertyCheckResult
    try {
      result = await runRowModel(root, row, { importNonce: nextNonce(), requireCoveredCall: true })
    } catch (error) {
      Object.assign(row, { status: 'fail', tier: 'unverified', updated_commit: commit })
      out.push({ id: row.property_id, ok: false, line: `FAIL ${row.property_id}. ${error instanceof Error ? error.message : String(error)}` })
      continue
    }
    const elapsed = Math.round(performance.now() - started)
    if (!result.ok) {
      const cx = formatCounterexampleLine(result) ?? `FAIL ${result.code ?? 'unknown'}`
      Object.assign(row, { status: 'fail', tier: 'unverified', files_sha256: filesSha256(root, pinnedFiles(row)), updated_commit: commit })
      out.push({ id: row.property_id, ok: false, line: `FAIL ${row.property_id}. ${result.code}: ${cx.replace(/^FAIL /, '')}`, counterexample: cx })
      continue
    }
    const tally = await mutateRow(root, row, result, elapsed)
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
        : { id: row.property_id, ok: false, line: `FAIL ${row.property_id}. ${verdict.code}: ${verdict.note}` },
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
  return { ok: out.every(line => line.ok) && unsettled.length === 0, lines: out, errors: [], unsettled }
}

/**
 * `verify mutate`: the full stratified tally per model row, written back to the row with the same
 * verdict `verify run` gives (mutantVerdict), so mutate, status and cover agree (v0.1.16): a FAIL
 * line here leaves the row fail; a bounded partial kill where every covered file had a kill is a
 * pass line (survivors listed), and a sampled or partial kill never keeps an exhaustive tier.
 */
export async function verifyMutate(root: string, ids: readonly string[] = []): Promise<{ ok: boolean; lines: string[]; errors: string[] }> {
  const ledger = readVerifyLedger(root)
  if (ledger === undefined) return { ok: true, lines: [], errors: [] }
  if (ledger.errors.length > 0) return { ok: false, lines: [], errors: ledger.errors }
  const unknown = unknownIds(ledger.rows, ids)
  if (unknown.length > 0) return { ok: false, lines: [], errors: unknown }
  const rows = ledger.rows.map(row => ({ ...row }))
  const lines: string[] = []
  let ok = true
  for (const row of rows) {
    if ((ids.length > 0 && !ids.includes(row.property_id)) || (row.kind !== 'block' && row.kind !== 'seam')) continue
    const started = performance.now()
    const baseline = await runRowModel(root, row, { importNonce: nextNonce() }).catch(() => undefined)
    if (baseline === undefined || !baseline.ok) {
      ok = false
      Object.assign(row, { status: 'fail', tier: 'unverified' })
      lines.push(`FAIL ${row.property_id}. the model fails unmutated; run \`verify run\` first`)
      continue
    }
    const tally = await mutateRow(root, row, baseline, Math.round(performance.now() - started))
    if (tally.skipped !== undefined) {
      if (row.tier === 'exhaustive') row.tier = 'bounded'
      lines.push(`skip ${row.property_id}. ${tally.skipped} (baseline ${tally.baseline_ms}ms > 5000ms)`)
      continue
    }
    row.mutants = `${tally.killed}/${tally.tested}/${tally.total_sites}`
    const counts = `mutants ${tally.killed}/${tally.tested} killed (${tally.tested}/${tally.total_sites} sites, cap ${tally.cap})${tally.survivors.length > 0 ? `; survived: ${tally.survivors.slice(0, 3).join(', ')}` : ''}`
    if (tally.tested === 0) {
      // Zero mutants run is no evidence: the covered files hold no mutable token.
      ok = false
      Object.assign(row, { status: 'fail', tier: 'unverified' })
      lines.push(`FAIL ${row.property_id}. no mutant could be planted (${tally.total_sites} site(s) in the covered files)`)
      continue
    }
    const verdict = mutantVerdict(row, baseline, tally)
    row.red_proven = verdict.red_proven
    if (!verdict.ok) {
      ok = false
      Object.assign(row, { status: 'fail', tier: verdict.tier })
      lines.push(`FAIL ${row.property_id}. ${counts}; ${verdict.code}: ${verdict.note}`)
      continue
    }
    row.tier = verdict.tier
    lines.push(`pass ${row.property_id}. ${counts}`)
  }
  writeVerifyLedger(root, rows)
  return { ok, lines, errors: [] }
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

/** `verify/ledger.tsv merge=union` in the repo's `.git/info/attributes`, so parallel workers' rows merge (re-sorted on the next sync). */
export function ensureLedgerUnionMerge(repoRoot: string): void {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const dir = join(common.startsWith('/') ? common : join(repoRoot, common), 'info')
    const path = join(dir, 'attributes')
    mkdirSync(dir, { recursive: true })
    const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (text.split('\n').some(line => line.trim() === `${VERIFY_LEDGER_PATH} merge=union`)) return
    writeFileAtomic(path, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${VERIFY_LEDGER_PATH} merge=union\n`, 0o644)
  } catch {
    // A missing info/ dir or a read-only .git only costs merge conflicts on the ledger, never safety.
  }
}

// ---------------------------------------------------------------------------------------------
// CLI: verify <status|cover|run|mutate> [--repo <path>] [--json] [args...]

export const VERIFY_USAGE = 'supervisor-cli verify <status | cover [files...] | run [ids...] | mutate [ids...]> [--repo <path>] [--json]'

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
      const report = await verifyRun(repo, params)
      const unsettled = (report.unsettled ?? []).map(state => `${state.verdict} ${state.id}. ${state.detail}`)
      return emit(report.ok, [...report.errors.map(error => `BROKEN ${VERIFY_LEDGER_PATH}: ${error}`), ...report.lines.map(line => line.line), ...unsettled, ...(report.lines.length === 0 && report.errors.length === 0 ? ['verify run: no row to run'] : [])])
    }
    case 'mutate': {
      const report = await verifyMutate(repo, params)
      return emit(report.ok, [...report.errors.map(error => `BROKEN ${VERIFY_LEDGER_PATH}: ${error}`), ...report.lines, ...(report.lines.length === 0 && report.errors.length === 0 ? ['verify mutate: no model row'] : [])])
    }
    default:
      throw new CswarmError('USAGE', `verify needs status, cover, run or mutate (${VERIFY_USAGE})`)
  }
}
