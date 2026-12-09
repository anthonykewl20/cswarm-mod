// The file-hash-pinned proof ledger: `<repo>/.swarm/proof-ledger.json` (0600, atomic writes).
//
// Zero trust: the ledger never holds a command, only the SHA-256 of one. Proof commands always
// come from the board's anchor (its anchor_hash is checked before every wave), never from a file
// a repository could carry. A ledger for another mission or anchor, one that does not validate,
// or one git tracks is ignored and started afresh, so a committed "VERIFIED" row can never skip
// a proof.
//
// Each PR-* row is pinned to a digest of the files it covers at the `_staging` HEAD: the mission
// scope plus every file changed since the base commit (`files:<sha256>`), or the whole staging
// tree for build proofs (`tree:<id>`). A row whose covered digest changed is STALE; on a non-final
// wave a VERIFIED row whose command and covered digest are unchanged is reused, not re-run. Before
// DONE every automated PR-* must be VERIFIED against the final staging digests.
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import type { MissionPacket, ProofContract } from '../shared/schemas'
import { ensureSwarmRoot, errnoOf, git, sha256Hex, writeFileAtomic } from './support'

export const PROOF_LEDGER_FILE = 'proof-ledger.json'

export type ProofStatus = 'VERIFIED' | 'STALE' | 'FAILED'
export const PROOF_STATUSES: readonly ProofStatus[] = ['VERIFIED', 'STALE', 'FAILED']

export type ProofLedgerEntry = {
  proof_id: string
  command_sha256: string
  status: ProofStatus
  /** `files:<sha256>` over the covered files at the staging HEAD, or `tree:<tree id>`. */
  covered_tree_or_files_hash: string
  last_verified_wave: number
  exit_code: number | null
  duration_ms: number
  log_path: string
}

export type ProofGate = 'vacuous_test' | 'red_on_base' | 'micro_mutation'
export const PROOF_GATES: readonly ProofGate[] = ['vacuous_test', 'red_on_base', 'micro_mutation']

export type ProofWaiver = { scope_id: string; gate: ProofGate; reason: string }

export type MutationSummary = { tasks_checked: number; mutants_tested: number; mutants_killed: number; red_on_base_verified: number }

export type FixDispositionRecord = { wave: number; cycle: number; finding_id: string; action: 'FIXED' | 'DISPUTED'; ref: string; summary: string; verified: boolean }

export type ProofLedger = {
  schema_version: 1
  mission_id: string
  anchor_hash: string
  entries: ProofLedgerEntry[]
  mutation_summary: MutationSummary
  waivers: ProofWaiver[]
  /** Proofs skipped on a non-final wave because their command and covered files were unchanged. */
  cached_reuse_count: number
  /** Fixer dispositions of the run's review cycles, for the report. */
  dispositions: FixDispositionRecord[]
}

export const WAIVERS_MAX = 200
export const DISPOSITIONS_MAX = 100

export function proofLedgerPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', PROOF_LEDGER_FILE)
}

export function emptyProofLedger(missionId: string, anchorHash: string): ProofLedger {
  return {
    schema_version: 1,
    mission_id: missionId,
    anchor_hash: anchorHash,
    entries: [],
    mutation_summary: { tasks_checked: 0, mutants_tested: 0, mutants_killed: 0, red_on_base_verified: 0 },
    waivers: [],
    cached_reuse_count: 0,
    dispositions: [],
  }
}

export const commandSha256 = (cmd: string): string => sha256Hex(cmd)

// ---------------------------------------------------------------------------------------------
// Validation

const HEX64 = /^[0-9a-f]{64}$/
const COVERED = /^(?:files:[0-9a-f]{64}|tree:[0-9a-f]{40,64})$/
const SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const REASON = /^[a-z0-9_]{1,48}$/
const isInt = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const oneLine = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f<>]/.test(value)

/** Every reason `value` is not a ProofLedger ([] when it is). */
export function proofLedgerErrors(value: unknown): string[] {
  if (!isObject(value)) return ['not a JSON object']
  const errors: string[] = []
  if (value.schema_version !== 1) errors.push('schema_version: 1')
  if (typeof value.mission_id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.mission_id)) errors.push('mission_id: a mission slug')
  if (typeof value.anchor_hash !== 'string' || !HEX64.test(value.anchor_hash)) errors.push('anchor_hash: 64 hex')
  if (!Array.isArray(value.entries)) errors.push('entries: an array')
  else
    value.entries.forEach((entry, index) => {
      const at = `entries[${index}]`
      if (!isObject(entry)) return errors.push(`${at}: an object`)
      if (typeof entry.proof_id !== 'string' || !/^PR-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(entry.proof_id)) errors.push(`${at}.proof_id: a PR-* id`)
      if (typeof entry.command_sha256 !== 'string' || !HEX64.test(entry.command_sha256)) errors.push(`${at}.command_sha256: 64 hex`)
      if (!PROOF_STATUSES.includes(entry.status as ProofStatus)) errors.push(`${at}.status: VERIFIED, STALE or FAILED`)
      if (typeof entry.covered_tree_or_files_hash !== 'string' || !COVERED.test(entry.covered_tree_or_files_hash)) errors.push(`${at}.covered_tree_or_files_hash: files:<sha256> or tree:<id>`)
      if (!isInt(entry.last_verified_wave)) errors.push(`${at}.last_verified_wave: an integer >= 0`)
      if (entry.exit_code !== null && !isInt(entry.exit_code)) errors.push(`${at}.exit_code: an integer or null`)
      if (!isInt(entry.duration_ms)) errors.push(`${at}.duration_ms: an integer >= 0`)
      if (!oneLine(entry.log_path, 300) || !entry.log_path.startsWith('.swarm/')) errors.push(`${at}.log_path: a .swarm/ path`)
    })
  const summary = value.mutation_summary
  if (!isObject(summary) || !['tasks_checked', 'mutants_tested', 'mutants_killed', 'red_on_base_verified'].every(key => isInt(summary[key]))) errors.push('mutation_summary: four integers >= 0')
  if (!Array.isArray(value.waivers) || value.waivers.length > WAIVERS_MAX) errors.push(`waivers: an array of at most ${WAIVERS_MAX}`)
  else
    value.waivers.forEach((waiver, index) => {
      if (!isObject(waiver) || typeof waiver.scope_id !== 'string' || !SCOPE_ID.test(waiver.scope_id) || !PROOF_GATES.includes(waiver.gate as ProofGate) || typeof waiver.reason !== 'string' || !REASON.test(waiver.reason)) {
        errors.push(`waivers[${index}]: { scope_id, gate, reason }`)
      }
    })
  if (!isInt(value.cached_reuse_count)) errors.push('cached_reuse_count: an integer >= 0')
  if (!Array.isArray(value.dispositions) || value.dispositions.length > DISPOSITIONS_MAX) errors.push(`dispositions: an array of at most ${DISPOSITIONS_MAX}`)
  else
    value.dispositions.forEach((item, index) => {
      if (
        !isObject(item) ||
        !isInt(item.wave, 1) ||
        !isInt(item.cycle, 1) ||
        typeof item.finding_id !== 'string' ||
        !/^(?:(?:OC|INV|PR)-[A-Za-z0-9][A-Za-z0-9_-]*|STD-[1-9][0-9]*)$/.test(item.finding_id) ||
        (item.action !== 'FIXED' && item.action !== 'DISPUTED') ||
        !oneLine(item.ref, 200) ||
        !oneLine(item.summary, 100) ||
        typeof item.verified !== 'boolean'
      ) {
        errors.push(`dispositions[${index}]: { wave, cycle, finding_id, action, ref, summary, verified }`)
      }
    })
  return errors
}

/** Is `.swarm/proof-ledger.json` tracked by git? A committed ledger is someone else's claim: never trusted. */
export function proofLedgerTracked(repoRoot: string): boolean {
  const out = git(repoRoot, ['ls-files', '--cached', '--', `.swarm/${PROOF_LEDGER_FILE}`])
  return out.status !== 0 || out.stdout.toString('utf8').trim() !== ''
}

/**
 * The ledger of this mission and anchor, or a fresh one: a missing, malformed, foreign (another
 * mission or anchor) or git-tracked file is never trusted.
 */
export function loadProofLedger(repoRoot: string, missionId: string, anchorHash: string): ProofLedger {
  const fresh = emptyProofLedger(missionId, anchorHash)
  let text: string
  try {
    text = readFileSync(proofLedgerPath(repoRoot), 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return fresh
    return fresh
  }
  try {
    if (proofLedgerTracked(repoRoot)) return fresh
    const parsed = JSON.parse(text) as unknown
    if (proofLedgerErrors(parsed).length > 0) return fresh
    const ledger = parsed as ProofLedger
    return ledger.mission_id === missionId && ledger.anchor_hash === anchorHash ? ledger : fresh
  } catch {
    return fresh
  }
}

/**
 * This mission's ledger as it is on disk, for a report: null when absent, malformed, git-tracked or
 * another mission's or anchor's (the same trust rules as loadProofLedger). Never runs anything.
 */
export function readProofLedgerFile(repoRoot: string, missionId: string, anchorHash: string): ProofLedger | null {
  if (!existsSync(proofLedgerPath(repoRoot))) return null
  const ledger = loadProofLedger(repoRoot, missionId, anchorHash)
  return ledger.entries.length === 0 && ledger.waivers.length === 0 && ledger.dispositions.length === 0 && ledger.mutation_summary.tasks_checked === 0 && ledger.mutation_summary.red_on_base_verified === 0 ? null : ledger
}

export function saveProofLedger(repoRoot: string, ledger: ProofLedger): void {
  const errors = proofLedgerErrors(ledger)
  if (errors.length > 0) throw new Error(`refusing to write an invalid proof ledger: ${errors.slice(0, 3).join('; ')}`)
  ensureSwarmRoot(repoRoot)
  const path = proofLedgerPath(repoRoot)
  writeFileAtomic(path, `${canonicalJson(ledger)}\n`, 0o600)
  if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
}

// ---------------------------------------------------------------------------------------------
// Covered-file digests

/** Build proofs cover the whole staging tree; any other proof covers the scope plus every changed file. */
export function isRepoWideProof(proof: Pick<ProofContract, 'type'>): boolean {
  return proof.type === 'build'
}

function mustGitText(cwd: string, args: readonly string[]): string {
  const out = git(cwd, args)
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${out.stderr}`)
  return out.stdout.toString('utf8')
}

export function stagingTreeId(stagingPath: string): string {
  return mustGitText(stagingPath, ['rev-parse', 'HEAD^{tree}']).trim()
}

/**
 * `files:<sha256>` over `<path>\0<blob id>\n` of every file at the staging HEAD that lies under a
 * mission scope entry or changed since `baseCommit`, sorted by path; a covered path the HEAD no
 * longer has counts as `absent`.
 */
export function coveredFilesDigest(stagingPath: string, baseCommit: string, scope: MissionPacket['scope']): string {
  const listing = mustGitText(stagingPath, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'])
  const blobs = new Map<string, string>()
  for (const record of listing.split('\0')) {
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const meta = record.slice(0, tab).split(' ')
    blobs.set(record.slice(tab + 1), meta[2] ?? '')
  }
  const changed = mustGitText(stagingPath, ['diff', '--name-only', '-z', '--no-renames', baseCommit, 'HEAD', '--'])
    .split('\0')
    .filter(path => path !== '')
  const prefixes = scope.map(entry => entry.replace(/:\d+-\d+$/, '').replace(/\/+$/, '').replace(/^\.\//, '')).filter(entry => entry !== '')
  const covered = new Set<string>(changed)
  for (const path of blobs.keys()) if (prefixes.some(prefix => prefix === '.' || path === prefix || path.startsWith(`${prefix}/`))) covered.add(path)
  const lines = [...covered].sort().map(path => `${path}\0${blobs.get(path) ?? 'absent'}\n`)
  return `files:${sha256Hex(lines.join(''))}`
}

export function coveredHashOf(proof: Pick<ProofContract, 'type'>, stagingPath: string, baseCommit: string, scope: MissionPacket['scope']): string {
  return isRepoWideProof(proof) ? `tree:${stagingTreeId(stagingPath)}` : coveredFilesDigest(stagingPath, baseCommit, scope)
}

// ---------------------------------------------------------------------------------------------
// Pure ledger operations

/** VERIFIED rows whose covered digest is no longer `current(proof_id)` become STALE. Returns the ids marked. */
export function markStale(ledger: ProofLedger, current: (proofId: string) => string | undefined): string[] {
  const marked: string[] = []
  for (const entry of ledger.entries) {
    const now = current(entry.proof_id)
    if (entry.status === 'VERIFIED' && now !== undefined && now !== entry.covered_tree_or_files_hash) {
      entry.status = 'STALE'
      marked.push(entry.proof_id)
    }
  }
  return marked
}

/** The VERIFIED row a run may reuse: same command, same covered digest. */
export function reusableEntry(ledger: ProofLedger, proof: Pick<ProofContract, 'id' | 'cmd'>, coveredHash: string): ProofLedgerEntry | undefined {
  const entry = ledger.entries.find(item => item.proof_id === proof.id)
  return entry !== undefined && entry.status === 'VERIFIED' && entry.command_sha256 === commandSha256(proof.cmd) && entry.covered_tree_or_files_hash === coveredHash ? entry : undefined
}

export function recordProofRun(ledger: ProofLedger, entry: ProofLedgerEntry): void {
  const at = ledger.entries.findIndex(item => item.proof_id === entry.proof_id)
  if (at === -1) ledger.entries.push(entry)
  else ledger.entries[at] = entry
  ledger.entries.sort((a, b) => (a.proof_id < b.proof_id ? -1 : a.proof_id > b.proof_id ? 1 : 0))
}

export function addWaiver(ledger: ProofLedger, waiver: ProofWaiver): void {
  if (ledger.waivers.length >= WAIVERS_MAX) return
  if (ledger.waivers.some(item => item.scope_id === waiver.scope_id && item.gate === waiver.gate && item.reason === waiver.reason)) return
  ledger.waivers.push(waiver)
}

/** Waiver reasons as short tags for the one-line wake-up summary. */
export function waiverTag(reason: string): string {
  if (reason.startsWith('slow_verify')) return 'slow'
  const tags: Record<string, string> = {
    wiring_task: 'wiring',
    constraint_waiver: 'constraint',
    insufficient_mutable_operators: 'few-ops',
    non_test_verify_cmd: 'no-runner',
    no_baseline_duration: 'no-baseline',
  }
  return tags[reason] ?? (reason.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 12) || 'other')
}

/** The compact proof facts the DONE / BLOCKED event carries to the Mod's wake-up line. */
export type ProofSummary = { verified: number; total: number; red: number; killed: number; waivers: number; tags: string[] }

export function summarizeProofLedger(ledger: ProofLedger, proofs: readonly Pick<ProofContract, 'id'>[]): ProofSummary {
  const verified = proofs.filter(proof => ledger.entries.some(entry => entry.proof_id === proof.id && entry.status === 'VERIFIED')).length
  const tags = [...new Set(ledger.waivers.map(waiver => waiverTag(waiver.reason)))].sort().slice(0, 6)
  return {
    verified,
    total: proofs.length,
    red: ledger.mutation_summary.red_on_base_verified,
    killed: ledger.mutation_summary.mutants_killed,
    waivers: ledger.waivers.length,
    tags,
  }
}
