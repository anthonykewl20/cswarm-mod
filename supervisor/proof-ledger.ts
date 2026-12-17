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
//
// v0.1.14 epistemic tiers: every row says how much its pass proves (assurance_level): exhaustive
// (a property receipt that visited every reachable state), bounded (a truncated state search, or a
// sampled test that also went red on base or killed a mutant), sampled (a test or check command:
// silent outside the cases it ran), waived, or unverified (the brief said "no verification"). Task
// checks record which changed files each passing worker verify covered, and waivers name the exact
// files they excuse (excused_files), so the DONE gate can name any changed non-test file that no
// check and no waiver accounts for (UNCOVERED_CODE_NO_RULE). v0.1.13 ledgers still parse.
import { chmodSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { ASSURANCE_LEVELS, VERIFICATION_MODES } from '../shared/schemas'
import type { AssuranceLevel, MissionPacket, ProofCheckTally, ProofContract, VerificationMode } from '../shared/schemas'
import { isTestFilePath } from './anti-slack'
import { parsePropertyReceipts } from './property-checker'
import { ensureSwarmRoot, errnoOf, git, sha256Hex, writeFileAtomic } from './support'
import type { VerifyRow } from './verify-ledger'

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
  /** v0.1.14: how much the pass proves (absent on v0.1.13 rows). */
  assurance_level?: AssuranceLevel
  /** v0.1.14: a property receipt's liveness verdict. */
  liveness_verdict?: LivenessVerdict
  /** v0.1.14: repo files a property receipt bound to (its real target exports). */
  target_files?: string[]
  /** v0.1.16: the `swarm/<id>` commit OID the row was verified at (a merged wave's checkpoint). */
  commit?: string
  /** v0.1.16 (100x): the row id (always equal to proof_id), the verify-ledger's name for it. */
  id?: string
  /** v0.1.16 (100x): the 64-hex digest of the covered files (the hash of `files:<sha>`, or sha256 of `tree:<id>`). */
  files_sha256?: string
  /** v0.1.16 (100x): one short line on what the run showed (exit, duration, tier, counterexample). */
  details?: string
}

export type LivenessVerdict = 'proved' | 'violated' | 'undecided_on_bounded' | 'none'
export const LIVENESS_VERDICTS: readonly LivenessVerdict[] = ['proved', 'violated', 'undecided_on_bounded', 'none']

export type ProofGate = 'vacuous_test' | 'red_on_base' | 'micro_mutation' | 'layout_or_copy' | 'wiring'
export const PROOF_GATES: readonly ProofGate[] = ['vacuous_test', 'red_on_base', 'micro_mutation', 'layout_or_copy', 'wiring']

/** `excused_files` (v0.1.14): the exact repo paths a waiver excuses from the coverage gate. */
export type ProofWaiver = { scope_id: string; gate: ProofGate; reason: string; excused_files?: string[] }

/**
 * A passing worker verify (v0.1.14): the changed non-test files it covered, at what tier.
 * v0.1.16: a devops/config-only task (.github/**, Dockerfile*, dependabot.yml, CODEOWNERS) is
 * `static_audit`: its proof is the $0 workflow audit (`workflow_audit: 'pass'`, `findings`), not a waiver.
 */
export type TaskCheck = {
  task_id: string
  assurance_level: 'exhaustive' | 'bounded' | 'sampled' | 'static_audit'
  files: string[]
  red_on_base: boolean
  mutants_killed: number
  workflow_audit?: 'pass'
  findings?: number
  /** v0.1.16 (100x): this task's final mutant results (a gate repair replaces its first attempt's). */
  mutants?: TaskMutants
}

/** v0.1.16 (100x): one task's final micro-mutation result. */
export type TaskMutants = { killed: number; tested: number; total_sites: number; self_healed: boolean }

/**
 * v0.1.16 (100x): the final mutant result of one scope (a task id, or a PR-* proof's property
 * cross-check). Recording a scope again replaces it: a gatefix's second run replaces the first
 * attempt's counts instead of adding to them. mutation_summary is derived from these rows.
 */
export type MutantResult = { scope_id: string; killed: number; tested: number; total_sites: number; red_on_base: boolean; self_healed: boolean }
export const MUTANT_RESULTS_MAX = 400
export const TASK_CHECK_LEVELS: readonly TaskCheck['assurance_level'][] = ['exhaustive', 'bounded', 'sampled', 'static_audit']
export const TASK_CHECKS_MAX = 200
export const EXCUSED_FILES_MAX = 50

/**
 * v0.1.16 post-merge combined wave gate rows: what ran on the merged `_staging` tree before the
 * wave's review. `DEVOPS_AUDIT` is the $0 workflow audit of the wave's .github/ and CODEOWNERS files.
 */
export type IntegrationGate = 'PR_COMMANDS' | 'TEST_TAMPER_FOCUS_OR_SKIP' | 'BASE_REGRESSION_BROKEN' | 'DEVOPS_AUDIT' | 'PROPERTY_MODELS'
export const INTEGRATION_GATES: readonly IntegrationGate[] = ['PR_COMMANDS', 'TEST_TAMPER_FOCUS_OR_SKIP', 'BASE_REGRESSION_BROKEN', 'DEVOPS_AUDIT', 'PROPERTY_MODELS']
/** FIX-LIVE-4: DEFERRED: the check waits for a declared seam's consumer wave (seam_deferrals says where). */
export type IntegrationCheck = { wave: number; cycle: number; gate: IntegrationGate; status: 'PASS' | 'FAIL' | 'SKIPPED' | 'DEFERRED'; detail: string }
export const INTEGRATION_CHECKS_MAX = 200

/**
 * FIX-LIVE-4: a check a declared seam deferred, and its resolution. `scope_id` is the task (or
 * `wave-<n>`) that deferred or ran it; `check` is `model:<row>`, `proof:<PR-id>` or `replay:<gate>`;
 * `deferred_to` the consumer task (or `wave-<n>`), `-` on a PASS / FAIL row. One row per (scope_id, check).
 */
export type SeamDeferral = { wave: number; scope_id: string; check: string; status: 'DEFERRED' | 'PASS' | 'FAIL'; deferred_to: string; detail: string }
export const SEAM_DEFERRALS_MAX = 200

/** `total_mutable_sites` (v0.1.16): mutable sites in the covered files, of which `mutants_tested` ran. */
export type MutationSummary = { tasks_checked: number; mutants_tested: number; mutants_killed: number; red_on_base_verified: number; total_mutable_sites?: number }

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
  /** v0.1.14: 'disabled' when the brief said "no verification". */
  verification_mode?: VerificationMode
  /** v0.1.14: 'NOTHING_WAS_VERIFIED' on a run with verification disabled. */
  summary_verdict?: 'NOTHING_WAS_VERIFIED'
  /** v0.1.14: passing worker verifies and the files they cover (absent on v0.1.13 ledgers: no coverage gate). */
  task_checks?: TaskCheck[]
  /** v0.1.14: the last coverage gate: changed non-test files checked, and any left uncovered. */
  coverage?: { checked_files: number; uncovered: string[] }
  /** v0.1.16: the post-merge combined wave gate, one row per gate per wave cycle. */
  integration_checks?: IntegrationCheck[]
  /** v0.1.16 (100x): final mutant results per scope; mutation_summary is derived from them. */
  mutant_results?: MutantResult[]
  /** v0.1.16 (100x): worker gate failures a bounded gate repair (gatefix) turned green. */
  gate_repairs_succeeded?: number
  /** FIX-LIVE-4: checks a declared seam deferred to the consumer's wave, and how each resolved. */
  seam_deferrals?: SeamDeferral[]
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
    mutation_summary: { tasks_checked: 0, mutants_tested: 0, mutants_killed: 0, red_on_base_verified: 0, total_mutable_sites: 0 },
    waivers: [],
    cached_reuse_count: 0,
    dispositions: [],
    task_checks: [],
    mutant_results: [],
    gate_repairs_succeeded: 0,
  }
}

export const commandSha256 = (cmd: string): string => sha256Hex(cmd)

// ---------------------------------------------------------------------------------------------
// Validation

const HEX64 = /^[0-9a-f]{64}$/
const COVERED = /^(?:files:[0-9a-f]{64}|tree:[0-9a-f]{40,64})$/
const SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const REASON = /^[a-z0-9_]{1,48}$/
const REPO_FILE = (value: unknown): boolean => typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[\x00-\x1f\x7f<>\\]/.test(value) && !value.startsWith('/') && !value.split('/').some(part => part === '' || part === '.' || part === '..')
const fileList = (value: unknown, max: number): boolean => Array.isArray(value) && value.length <= max && value.every(REPO_FILE)
const isInt = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const oneLine = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f<>]/.test(value)
const DETAILS_MAX = 300
const validTaskMutants = (value: unknown): boolean =>
  isObject(value) && isInt(value.killed) && isInt(value.tested) && isInt(value.total_sites) && value.killed <= value.tested && value.tested <= value.total_sites && typeof value.self_healed === 'boolean'

/**
 * #243: every field this version knows, at each depth: `true` a value, an object a nested object, a
 * one-shape tuple an array of such objects. proofLedgerErrors refuses any other field; the tolerant
 * read (readProofLedgerValue) drops it instead.
 */
type FieldShape = { readonly [field: string]: true | FieldShape | readonly [FieldShape] }
type FieldTable<T> = Record<keyof T, true | FieldShape | readonly [FieldShape]>
// Each table `satisfies` its type's keys: a field added to (or removed from) a type but not its table
// fails the build, so a strict save can never refuse a field this version writes.
const ENTRY_SHAPE = {
  proof_id: true,
  command_sha256: true,
  status: true,
  covered_tree_or_files_hash: true,
  last_verified_wave: true,
  exit_code: true,
  duration_ms: true,
  log_path: true,
  assurance_level: true,
  liveness_verdict: true,
  target_files: true,
  commit: true,
  id: true,
  files_sha256: true,
  details: true,
} satisfies Record<keyof ProofLedgerEntry, true>
const MUTATION_SUMMARY_SHAPE = { tasks_checked: true, mutants_tested: true, mutants_killed: true, red_on_base_verified: true, total_mutable_sites: true } satisfies Record<keyof MutationSummary, true>
const WAIVER_SHAPE = { scope_id: true, gate: true, reason: true, excused_files: true } satisfies Record<keyof ProofWaiver, true>
const DISPOSITION_SHAPE = { wave: true, cycle: true, finding_id: true, action: true, ref: true, summary: true, verified: true } satisfies Record<keyof FixDispositionRecord, true>
const TASK_MUTANTS_SHAPE = { killed: true, tested: true, total_sites: true, self_healed: true } satisfies Record<keyof TaskMutants, true>
const TASK_CHECK_SHAPE = {
  task_id: true,
  assurance_level: true,
  files: true,
  red_on_base: true,
  mutants_killed: true,
  workflow_audit: true,
  findings: true,
  mutants: TASK_MUTANTS_SHAPE,
} satisfies FieldTable<TaskCheck>
const COVERAGE_SHAPE = { checked_files: true, uncovered: true } satisfies Record<keyof NonNullable<ProofLedger['coverage']>, true>
const INTEGRATION_CHECK_SHAPE = { wave: true, cycle: true, gate: true, status: true, detail: true } satisfies Record<keyof IntegrationCheck, true>
const MUTANT_RESULT_SHAPE = { scope_id: true, killed: true, tested: true, total_sites: true, red_on_base: true, self_healed: true } satisfies Record<keyof MutantResult, true>
const SEAM_DEFERRAL_SHAPE = { wave: true, scope_id: true, check: true, status: true, deferred_to: true, detail: true } satisfies Record<keyof SeamDeferral, true>
const PROOF_LEDGER_SHAPE = {
  schema_version: true,
  mission_id: true,
  anchor_hash: true,
  entries: [ENTRY_SHAPE],
  mutation_summary: MUTATION_SUMMARY_SHAPE,
  waivers: [WAIVER_SHAPE],
  cached_reuse_count: true,
  dispositions: [DISPOSITION_SHAPE],
  verification_mode: true,
  summary_verdict: true,
  task_checks: [TASK_CHECK_SHAPE],
  coverage: COVERAGE_SHAPE,
  integration_checks: [INTEGRATION_CHECK_SHAPE],
  mutant_results: [MUTANT_RESULT_SHAPE],
  gate_repairs_succeeded: true,
  seam_deferrals: [SEAM_DEFERRAL_SHAPE],
} as const satisfies FieldTable<ProofLedger>

/**
 * #243: the paths (`entries[0].x`, `x`) of every field `shape` does not know in `value`, at any depth.
 * With `drop`, each is also deleted from `value`. A known field of the wrong type is left for the
 * strict checks to refuse.
 */
function unknownFields(value: unknown, shape: FieldShape, at: string, drop: boolean): string[] {
  if (!isObject(value)) return []
  const out: string[] = []
  for (const key of Object.keys(value)) {
    const path = at === '' ? key : `${at}.${key}`
    const known = Object.prototype.hasOwnProperty.call(shape, key) ? shape[key] : undefined
    if (known === undefined) {
      out.push(path)
      if (drop) delete value[key]
    } else if (Array.isArray(known)) {
      const item = (known as readonly [FieldShape])[0]
      const list = value[key]
      if (Array.isArray(list)) list.forEach((element, index) => out.push(...unknownFields(element, item, `${path}[${index}]`, drop)))
    } else if (known !== true) {
      out.push(...unknownFields(value[key], known as FieldShape, path, drop))
    }
  }
  return out
}

/** Every reason `value` is not a ProofLedger ([] when it is). */
export function proofLedgerErrors(value: unknown): string[] {
  if (!isObject(value)) return ['not a JSON object']
  const errors: string[] = unknownFields(value, PROOF_LEDGER_SHAPE, '', false).map(path => `${path}: unknown field`)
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
      if (entry.assurance_level !== undefined && !ASSURANCE_LEVELS.includes(entry.assurance_level as AssuranceLevel)) errors.push(`${at}.assurance_level: one of ${ASSURANCE_LEVELS.join(', ')}`)
      if (entry.liveness_verdict !== undefined && !LIVENESS_VERDICTS.includes(entry.liveness_verdict as LivenessVerdict)) errors.push(`${at}.liveness_verdict: one of ${LIVENESS_VERDICTS.join(', ')}`)
      if (entry.target_files !== undefined && !fileList(entry.target_files, EXCUSED_FILES_MAX)) errors.push(`${at}.target_files: at most ${EXCUSED_FILES_MAX} repo paths`)
      if (entry.commit !== undefined && (typeof entry.commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(entry.commit))) errors.push(`${at}.commit: a commit OID`)
      if (entry.id !== undefined && entry.id !== entry.proof_id) errors.push(`${at}.id: equal to proof_id`)
      if (entry.files_sha256 !== undefined && (typeof entry.files_sha256 !== 'string' || !HEX64.test(entry.files_sha256))) errors.push(`${at}.files_sha256: 64 hex`)
      if (entry.details !== undefined && !oneLine(entry.details, DETAILS_MAX)) errors.push(`${at}.details: one line of at most ${DETAILS_MAX} characters`)
    })
  const summary = value.mutation_summary
  if (!isObject(summary) || !['tasks_checked', 'mutants_tested', 'mutants_killed', 'red_on_base_verified'].every(key => isInt(summary[key]))) errors.push('mutation_summary: four integers >= 0')
  else if (summary.total_mutable_sites !== undefined && !isInt(summary.total_mutable_sites)) errors.push('mutation_summary.total_mutable_sites: an integer >= 0')
  if (value.mutant_results !== undefined) {
    if (!Array.isArray(value.mutant_results) || value.mutant_results.length > MUTANT_RESULTS_MAX) errors.push(`mutant_results: an array of at most ${MUTANT_RESULTS_MAX}`)
    else
      value.mutant_results.forEach((item, index) => {
        if (!isObject(item) || typeof item.scope_id !== 'string' || !SCOPE_ID.test(item.scope_id) || !isInt(item.killed) || !isInt(item.tested) || !isInt(item.total_sites) || item.killed > item.tested || item.tested > item.total_sites || typeof item.red_on_base !== 'boolean' || typeof item.self_healed !== 'boolean') {
          errors.push(`mutant_results[${index}]: { scope_id, killed <= tested <= total_sites, red_on_base, self_healed }`)
        }
      })
  }
  if (value.gate_repairs_succeeded !== undefined && !isInt(value.gate_repairs_succeeded)) errors.push('gate_repairs_succeeded: an integer >= 0')
  if (!Array.isArray(value.waivers) || value.waivers.length > WAIVERS_MAX) errors.push(`waivers: an array of at most ${WAIVERS_MAX}`)
  else
    value.waivers.forEach((waiver, index) => {
      if (!isObject(waiver) || typeof waiver.scope_id !== 'string' || !SCOPE_ID.test(waiver.scope_id) || !PROOF_GATES.includes(waiver.gate as ProofGate) || typeof waiver.reason !== 'string' || !REASON.test(waiver.reason)) {
        errors.push(`waivers[${index}]: { scope_id, gate, reason }`)
      } else if (waiver.excused_files !== undefined && !fileList(waiver.excused_files, EXCUSED_FILES_MAX)) {
        errors.push(`waivers[${index}].excused_files: at most ${EXCUSED_FILES_MAX} repo paths`)
      }
    })
  if (value.verification_mode !== undefined && !VERIFICATION_MODES.includes(value.verification_mode as VerificationMode)) errors.push('verification_mode: standard or disabled')
  if (value.summary_verdict !== undefined && value.summary_verdict !== 'NOTHING_WAS_VERIFIED') errors.push('summary_verdict: NOTHING_WAS_VERIFIED')
  if (value.task_checks !== undefined) {
    if (!Array.isArray(value.task_checks) || value.task_checks.length > TASK_CHECKS_MAX) errors.push(`task_checks: an array of at most ${TASK_CHECKS_MAX}`)
    else
      value.task_checks.forEach((item, index) => {
        if (
          !isObject(item) ||
          typeof item.task_id !== 'string' ||
          !SCOPE_ID.test(item.task_id) ||
          !(TASK_CHECK_LEVELS as readonly string[]).includes(item.assurance_level as string) ||
          !fileList(item.files, EXCUSED_FILES_MAX) ||
          typeof item.red_on_base !== 'boolean' ||
          !isInt(item.mutants_killed) ||
          (item.workflow_audit !== undefined && item.workflow_audit !== 'pass') ||
          (item.findings !== undefined && !isInt(item.findings)) ||
          (item.mutants !== undefined && !validTaskMutants(item.mutants)) ||
          ((item.assurance_level === 'static_audit') !== (item.workflow_audit === 'pass'))
        ) {
          errors.push(`task_checks[${index}]: { task_id, assurance_level, files, red_on_base, mutants_killed }`)
        }
      })
  }
  if (value.coverage !== undefined) {
    const coverage = value.coverage
    if (!isObject(coverage) || !isInt(coverage.checked_files) || !fileList(coverage.uncovered, EXCUSED_FILES_MAX)) errors.push('coverage: { checked_files, uncovered }')
  }
  if (value.integration_checks !== undefined) {
    if (!Array.isArray(value.integration_checks) || value.integration_checks.length > INTEGRATION_CHECKS_MAX) errors.push(`integration_checks: an array of at most ${INTEGRATION_CHECKS_MAX}`)
    else
      value.integration_checks.forEach((item, index) => {
        if (
          !isObject(item) ||
          !isInt(item.wave, 1) ||
          !isInt(item.cycle, 1) ||
          !INTEGRATION_GATES.includes(item.gate as IntegrationGate) ||
          !['PASS', 'FAIL', 'SKIPPED', 'DEFERRED'].includes(item.status as string) ||
          !oneLine(item.detail, 300)
        ) {
          errors.push(`integration_checks[${index}]: { wave, cycle, gate, status, detail }`)
        }
      })
  }
  if (value.seam_deferrals !== undefined) {
    if (!Array.isArray(value.seam_deferrals) || value.seam_deferrals.length > SEAM_DEFERRALS_MAX) errors.push(`seam_deferrals: an array of at most ${SEAM_DEFERRALS_MAX}`)
    else
      value.seam_deferrals.forEach((item, index) => {
        if (
          !isObject(item) ||
          !isInt(item.wave, 1) ||
          typeof item.scope_id !== 'string' ||
          !SCOPE_ID.test(item.scope_id) ||
          !oneLine(item.check, 80) ||
          !['DEFERRED', 'PASS', 'FAIL'].includes(item.status as string) ||
          !oneLine(item.deferred_to, 64) ||
          !oneLine(item.detail, 300)
        ) {
          errors.push(`seam_deferrals[${index}]: { wave, scope_id, check, status, deferred_to, detail }`)
        }
      })
  }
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

export type ProofLedgerRead = { ok: true; ledger: ProofLedger; dropped: string[] } | { ok: false; errors: string[]; dropped: string[] }

/**
 * #243 (as #14 for the board, #206 for the other stores): a stored ledger as this version reads it.
 * A field it does not know (written by a newer Mod, or by hand), at the top, in `entries[]` or in
 * any other array or object, is dropped (`dropped`: `$.x`, `$.entries[0].x`), never a reason to
 * ignore the ledger; every known field is still validated strictly, so an invalid value is still
 * refused. The input is never changed.
 */
export function readProofLedgerValue(value: unknown): ProofLedgerRead {
  const copy: unknown = value === undefined ? undefined : JSON.parse(JSON.stringify(value))
  const dropped = unknownFields(copy, PROOF_LEDGER_SHAPE, '', true).map(path => `$.${path}`)
  const errors = proofLedgerErrors(copy)
  return errors.length > 0 ? { ok: false, errors, dropped } : { ok: true, ledger: copy as ProofLedger, dropped }
}

const notedDroppedFields = new Set<string>()

/**
 * #243 (as board-store's note for #14): a field the tolerant read dropped is said once per ledger
 * and path on stderr, since the next ledger write stores it without the field.
 */
function noteDroppedFields(path: string, dropped: readonly string[]): void {
  for (const field of dropped) {
    const key = `${path}\u0000${field}`
    if (notedDroppedFields.has(key)) continue
    notedDroppedFields.add(key)
    process.stderr.write(`cswarm proofs: ${path} has ${field}, a field this version does not know; it is dropped, and the next ledger write stores it without the field\n`)
  }
}

/**
 * The ledger of this mission and anchor, or a fresh one: a missing, malformed, foreign (another
 * mission or anchor) or git-tracked file is never trusted. A field this version does not know is
 * dropped (#243), so the next save never writes it back.
 */
export function loadProofLedger(repoRoot: string, missionId: string, anchorHash: string): ProofLedger {
  const fresh = emptyProofLedger(missionId, anchorHash)
  const path = proofLedgerPath(repoRoot)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return fresh
    return fresh
  }
  try {
    if (proofLedgerTracked(repoRoot)) return fresh
    const read = readProofLedgerValue(JSON.parse(text) as unknown)
    if (!read.ok) return fresh
    if (read.ledger.mission_id !== missionId || read.ledger.anchor_hash !== anchorHash) return fresh
    noteDroppedFields(path, read.dropped)
    return read.ledger
  } catch {
    return fresh
  }
}

/**
 * #243: doctor's read of `.swarm/proof-ledger.json`, as loadProofLedger reads it but for any mission
 * and never written: the fields its tolerant read drops, and the strict errors left (non-empty: the
 * ledger is ignored and started afresh). Undefined when there is none or git tracks it (never
 * trusted, so nothing of it is read); throws on an unreadable file or invalid JSON.
 */
export function inspectProofLedger(repoRoot: string): { dropped: string[]; errors: string[] } | undefined {
  const path = proofLedgerPath(repoRoot)
  if (!existsSync(path)) return undefined
  if (proofLedgerTracked(repoRoot)) return undefined
  const read = readProofLedgerValue(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  return { dropped: read.dropped, errors: read.ok ? [] : read.errors }
}

/**
 * This mission's ledger as it is on disk, for a report: null when absent, malformed, git-tracked or
 * another mission's or anchor's (the same trust rules as loadProofLedger). Never runs anything.
 */
export function readProofLedgerFile(repoRoot: string, missionId: string, anchorHash: string): ProofLedger | null {
  if (!existsSync(proofLedgerPath(repoRoot))) return null
  const ledger = loadProofLedger(repoRoot, missionId, anchorHash)
  const empty =
    ledger.entries.length === 0 &&
    ledger.waivers.length === 0 &&
    ledger.dispositions.length === 0 &&
    ledger.mutation_summary.tasks_checked === 0 &&
    ledger.mutation_summary.red_on_base_verified === 0 &&
    (ledger.mutant_results ?? []).length === 0 &&
    (ledger.task_checks ?? []).length === 0 &&
    (ledger.integration_checks ?? []).length === 0 &&
    ledger.verification_mode === undefined
  return empty ? null : ledger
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

/** Above this many scope + changed paths, coveredFilesDigest lists the full tree once instead. */
export const COVERED_PATHSPEC_MAX = 2_000

/**
 * `files:<sha256>` over `<path>\0<blob id>\n` of every file at the staging HEAD that lies under a
 * mission scope entry or changed since `baseCommit`, sorted by path; a covered path the HEAD no
 * longer has counts as `absent`.
 */
export function coveredFilesDigest(stagingPath: string, baseCommit: string, scope: MissionPacket['scope']): string {
  const changed = mustGitText(stagingPath, ['diff', '--name-only', '-z', '--no-renames', baseCommit, 'HEAD', '--'])
    .split('\0')
    .filter(path => path !== '')
  const prefixes = scope.map(entry => entry.replace(/:\d+-\d+$/, '').replace(/\/+$/, '').replace(/^\.\//, '')).filter(entry => entry !== '')
  // Only the covered subtrees' blob OIDs: git reads them from the tree objects, never the files.
  // A whole-repo scope ('.') or a very long path list falls back to one full-tree listing.
  const narrow = !prefixes.includes('.') && prefixes.length + changed.length <= COVERED_PATHSPEC_MAX
  const listing = mustGitText(stagingPath, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD', ...(narrow ? ['--', ...new Set([...prefixes, ...changed])] : [])])
  const blobs = new Map<string, string>()
  for (const record of listing.split('\0')) {
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const meta = record.slice(0, tab).split(' ')
    blobs.set(record.slice(tab + 1), meta[2] ?? '')
  }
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

/** The 64-hex covered digest a row carries as files_sha256: the hash of `files:<sha>`, or sha256 of `tree:<id>`. */
export function filesSha256Of(coveredHash: string): string {
  return coveredHash.startsWith('files:') ? coveredHash.slice('files:'.length) : sha256Hex(coveredHash)
}

/** Records (or replaces) a PR-* row; v0.1.16 fills `id` (= proof_id) and `files_sha256` from the covered digest. */
export function recordProofRun(ledger: ProofLedger, entry: ProofLedgerEntry): void {
  const row: ProofLedgerEntry = { ...entry, id: entry.proof_id, files_sha256: filesSha256Of(entry.covered_tree_or_files_hash) }
  if (row.details !== undefined) row.details = row.details.replace(/[\x00-\x1f\x7f<>]/g, ' ').slice(0, DETAILS_MAX)
  const at = ledger.entries.findIndex(item => item.proof_id === entry.proof_id)
  if (at === -1) ledger.entries.push(row)
  else ledger.entries[at] = row
  ledger.entries.sort((a, b) => (a.proof_id < b.proof_id ? -1 : a.proof_id > b.proof_id ? 1 : 0))
}

/**
 * Adds a waiver once per (scope, gate, reason); a repeat only merges its excused_files. The list
 * is kept stably sorted by scope_id: concurrent workers of one wave finish in any order, and the
 * ledger (and every line rendered from it) must not depend on that. Within one scope the order
 * stays the order its gates ran in, which is sequential and so already deterministic.
 */
export function addWaiver(ledger: ProofLedger, waiver: ProofWaiver): void {
  const same = ledger.waivers.find(item => item.scope_id === waiver.scope_id && item.gate === waiver.gate && item.reason === waiver.reason)
  if (same !== undefined) {
    if (waiver.excused_files !== undefined && waiver.excused_files.length > 0) same.excused_files = [...new Set([...(same.excused_files ?? []), ...waiver.excused_files])].sort().slice(0, EXCUSED_FILES_MAX)
    return
  }
  if (ledger.waivers.length >= WAIVERS_MAX) return
  const files = waiver.excused_files === undefined ? undefined : [...new Set(waiver.excused_files)].sort().slice(0, EXCUSED_FILES_MAX)
  ledger.waivers.push({ scope_id: waiver.scope_id, gate: waiver.gate, reason: waiver.reason, ...(files === undefined || files.length === 0 ? {} : { excused_files: files }) })
  ledger.waivers.sort((a, b) => (a.scope_id < b.scope_id ? -1 : a.scope_id > b.scope_id ? 1 : 0))
}

/**
 * v0.1.16: a merged wave's checkpoint. Every VERIFIED PR-* row is stamped with the wave's
 * `swarm/<id>` commit OID (a later wave refreshes it), so the ledger on disk says which commit each
 * proof held at even when a later wave fails. Returns how many rows were stamped.
 */
export function stampVerifiedCommit(ledger: ProofLedger, commit: string): number {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return 0
  let stamped = 0
  for (const entry of ledger.entries) {
    if (entry.status !== 'VERIFIED') continue
    entry.commit = commit
    stamped += 1
  }
  return stamped
}

/**
 * v0.1.16 (100x): records (or REPLACES) one scope's final mutant result and re-derives
 * mutation_summary. A gate repair re-runs the gates under the same task id, so its counts replace
 * the failed attempt's instead of adding to them. `total_sites` is never below `tested`.
 */
export function recordMutantResult(ledger: ProofLedger, result: MutantResult): void {
  const list = ledger.mutant_results ?? (ledger.mutant_results = [])
  const tested = Math.max(0, result.tested)
  const row: MutantResult = { ...result, tested, killed: Math.min(Math.max(0, result.killed), tested), total_sites: Math.max(result.total_sites, tested) }
  const at = list.findIndex(item => item.scope_id === result.scope_id)
  if (at !== -1) list[at] = row
  else if (list.length < MUTANT_RESULTS_MAX) list.push(row)
  list.sort((a, b) => (a.scope_id < b.scope_id ? -1 : a.scope_id > b.scope_id ? 1 : 0))
  ledger.mutation_summary = deriveMutationSummary(list)
}

/** mutation_summary as a pure function of the per-scope results (PR-* scopes are not tasks). */
export function deriveMutationSummary(results: readonly MutantResult[]): MutationSummary {
  const sum = (pick: (item: MutantResult) => number): number => results.reduce((total, item) => total + pick(item), 0)
  return {
    tasks_checked: results.filter(item => !item.scope_id.startsWith('PR-') && item.tested > 0).length,
    mutants_tested: sum(item => item.tested),
    mutants_killed: sum(item => item.killed),
    red_on_base_verified: results.filter(item => item.red_on_base).length,
    total_mutable_sites: sum(item => item.total_sites),
  }
}

/** Records (or replaces) a task's passing verify and the files it covered. */
export function recordTaskCheck(ledger: ProofLedger, check: TaskCheck): void {
  const list = ledger.task_checks ?? (ledger.task_checks = [])
  const at = list.findIndex(item => item.task_id === check.task_id)
  const row = { ...check, files: [...new Set(check.files)].sort().slice(0, EXCUSED_FILES_MAX) }
  if (at !== -1) list[at] = row
  else if (list.length < TASK_CHECKS_MAX) list.push(row)
  list.sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0))
}

// ---------------------------------------------------------------------------------------------
// Assurance tiers (v0.1.14)

export type RunAssurance = {
  level: 'exhaustive' | 'bounded' | 'sampled'
  liveness_verdict?: LivenessVerdict
  target_files: string[]
  receipt: boolean
  /** The models whose ok receipts gave `level` (the mutant cross-check attributes kills to them). */
  models?: string[]
}

/**
 * What a passing command's log proves: its strongest ok property receipt (exhaustive when every
 * reachable state was visited, bounded when the search was cut), else sampled. A receipt is only
 * a claim: an exhaustive one is cross-checked against production mutants before it counts.
 * v0.1.16 (100x): a receipt claims exhaustive only for a complete search (not truncated, nothing
 * left on the frontier) over at least 2 states and 1 transition; anything less is bounded. (A dead
 * transition already fails the check: VACUOUS_DEAD_TRANSITION, so an ok receipt has none.)
 */
export function assuranceOfLog(logText: string): RunAssurance {
  const receipts = parsePropertyReceipts(logText)
    .filter(receipt => receipt.ok)
    .map(receipt => ({ ...receipt, assurance_level: receipt.assurance_level === 'exhaustive' && completeSearch(receipt) ? ('exhaustive' as const) : ('bounded' as const) }))
  const best = receipts.find(receipt => receipt.assurance_level === 'exhaustive') ?? receipts.find(receipt => receipt.assurance_level === 'bounded')
  if (best === undefined) return { level: 'sampled', target_files: [], receipt: false }
  const files = [...new Set(receipts.filter(receipt => receipt.assurance_level === best.assurance_level).flatMap(receipt => receipt.target_files))].filter(REPO_FILE).sort().slice(0, EXCUSED_FILES_MAX)
  const models = [...new Set(receipts.filter(receipt => receipt.assurance_level === best.assurance_level).map(receipt => receipt.model))].sort()
  const exhaustive = best.assurance_level === 'exhaustive'
  const liveness = (best.liveness_verdict as LivenessVerdict) === 'proved' && !exhaustive ? 'undecided_on_bounded' : (best.liveness_verdict as LivenessVerdict)
  return { level: exhaustive ? 'exhaustive' : 'bounded', liveness_verdict: liveness, target_files: files, receipt: true, models }
}

const completeSearch = (receipt: { truncated: boolean; frontier_remaining: number; states_visited: number; transitions_checked: number }): boolean =>
  !receipt.truncated && receipt.frontier_remaining === 0 && receipt.states_visited >= 2 && receipt.transitions_checked >= 1

/** No receipt evidence: what a log without a usable receipt proves. */
export const SAMPLED_ONLY: RunAssurance = { level: 'sampled', target_files: [], receipt: false }

const RESERVED_TARGET = /(?:^|\/)(?:node_modules|\.swarm|\.git|vendor)(?:\/|$)/

/**
 * A receipt's target files are only a claim printed by a command the worker may have written. A
 * file counts only if it is one of `allowed` (the changed non-test code the receipt may speak
 * for), is not a test or dependency path, and resolves to a regular file inside `cwd`.
 */
export function propertyTargets(cwd: string, files: readonly string[], allowed: readonly string[]): string[] {
  const allow = new Set(allowed)
  let root: string
  try {
    root = realpathSync(cwd)
  } catch {
    return []
  }
  return files.filter(path => {
    if (!allow.has(path) || RESERVED_TARGET.test(path) || isTestFilePath(path)) return false
    try {
      const real = realpathSync(join(cwd, ...path.split('/')))
      return real.startsWith(root + sep) && statSync(real).isFile()
    } catch {
      return false
    }
  })
}

/**
 * v0.1.16 (100x, strict tier honesty): a task's tier is what its evidence proves, never upgraded.
 * Tests stay `sampled` however many mutants they kill or whether they went red on base (that is a
 * stronger sampled check, recorded in red_on_base / mutants, not a bound). `exhaustive` needs a
 * complete search (assuranceOfLog) and at least one planted mutant killed (confirmReceipt);
 * an exhaustive claim with no kill on record is `bounded`.
 */
export function taskAssurance(run: RunAssurance, redOnBase: boolean, mutantsKilled: number): TaskCheck['assurance_level'] {
  void redOnBase
  if (run.level === 'exhaustive') return mutantsKilled >= 1 ? 'exhaustive' : 'bounded'
  return run.level
}

const LAYOUT_OR_COPY_EXTS: ReadonlySet<string> = new Set(['css', 'scss', 'sass', 'less', 'md', 'mdx', 'markdown', 'txt', 'rst', 'svg', 'html', 'htm'])

/**
 * Layout, copy, static and doc files (`.css`, `.scss`, `.md`, `.txt`, `.svg`, static `.html`):
 * nothing a test could pin. An `.html` file is static only when `read` shows no `<script`.
 */
export function isLayoutOrCopyFile(path: string, read?: (path: string) => string | undefined): boolean {
  const base = path.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  const ext = dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
  if (!LAYOUT_OR_COPY_EXTS.has(ext)) return false
  if (ext !== 'html' && ext !== 'htm') return true
  const text = read?.(path)
  return text !== undefined && !/<script\b/i.test(text)
}

/** Changed or added files of `_staging` since `baseCommit` (deletions left out), test files excluded. */
export function changedNonTestFiles(stagingPath: string, baseCommit: string): string[] {
  return mustGitText(stagingPath, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', baseCommit, 'HEAD', '--'])
    .split('\0')
    .filter(path => path !== '' && !isTestFilePath(path))
    .sort()
}

/**
 * The changed non-test files nothing accounts for: not covered by a passing task verify, not a
 * VERIFIED PR-* receipt's target, and not in any waiver's excused_files.
 */
export function uncoveredFiles(changed: readonly string[], ledger: ProofLedger): string[] {
  const covered = new Set<string>([
    ...(ledger.task_checks ?? []).flatMap(check => check.files),
    ...ledger.entries.filter(entry => entry.status === 'VERIFIED').flatMap(entry => entry.target_files ?? []),
    ...ledger.waivers.flatMap(waiver => waiver.excused_files ?? []),
  ])
  return changed.filter(path => !covered.has(path))
}

/** Records one combined-gate row (a row for the same wave, cycle and gate is replaced). */
export function recordIntegrationCheck(ledger: ProofLedger, check: IntegrationCheck): void {
  const list = ledger.integration_checks ?? (ledger.integration_checks = [])
  const row: IntegrationCheck = { ...check, detail: check.detail.replace(/[\x00-\x1f\x7f<>]/g, ' ').slice(0, 300) }
  const index = list.findIndex(item => item.wave === check.wave && item.cycle === check.cycle && item.gate === check.gate)
  if (index >= 0) list[index] = row
  else if (list.length < INTEGRATION_CHECKS_MAX) list.push(row)
}

/** FIX-LIVE-4: records one seam-deferral row, replacing the row of the same (scope_id, check). */
export function recordSeamDeferral(ledger: ProofLedger, row: SeamDeferral): void {
  const list = ledger.seam_deferrals ?? (ledger.seam_deferrals = [])
  const clean = (text: string, max: number): string => text.replace(/[\x00-\x1f\x7f<>]/g, ' ').slice(0, max)
  const item: SeamDeferral = { ...row, check: clean(row.check, 80), deferred_to: clean(row.deferred_to, 64), detail: clean(row.detail, 300) }
  const index = list.findIndex(entry => entry.scope_id === row.scope_id && entry.check === row.check)
  if (index >= 0) list[index] = item
  else if (list.length < SEAM_DEFERRALS_MAX) list.push(item)
}

/**
 * FIX-LIVE-4: the DEFERRED rows no later PASS resolved: a check is resolved only by a PASS row of a
 * later wave than its last deferral, with no FAIL row at or after that PASS's wave. A consumer that
 * never ran, or failed, leaves its deferred checks here, and the run cannot reach DONE.
 */
export function unresolvedSeamDeferrals(ledger: ProofLedger): SeamDeferral[] {
  const rows = ledger.seam_deferrals ?? []
  const out: SeamDeferral[] = []
  for (const check of [...new Set(rows.map(row => row.check))]) {
    const deferred = rows.filter(row => row.check === check && row.status === 'DEFERRED')
    if (deferred.length === 0) continue
    const after = Math.max(...deferred.map(row => row.wave))
    const passed = rows.filter(row => row.check === check && row.status === 'PASS' && row.wave > after).map(row => row.wave)
    const failed = rows.filter(row => row.check === check && row.status === 'FAIL' && row.wave > after).map(row => row.wave)
    const resolved = passed.length > 0 && (failed.length === 0 || Math.max(...passed) > Math.max(...failed))
    if (!resolved) out.push(deferred[deferred.length - 1] as SeamDeferral)
  }
  return out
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
    layout_or_copy_target: 'layout',
    verification_disabled: 'disabled',
  }
  return tags[reason] ?? (reason.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 12) || 'other')
}

/** The compact proof facts the DONE / BLOCKED event carries to the Mod's wake-up line. */

export type ProofSummary = ProofSummaryBase & {
  tiers: { exhaustive: number; bounded: number; sampled: number }
  verification_disabled?: true
  /** v0.1.16 (100x): every check by tier (task checks plus the verify ledger's block / seam rows). */
  checks: ProofCheckTally
  /** v0.1.16 (100x): mutable sites in the covered files (>= mutants_tested). */
  mutant_sites: number
  /** v0.1.16 (100x): worker gate failures a gatefix turned green. */
  self_healed: number
  /** v0.1.18 (run 27): tasks the proof gates checked, and those of them with no red-on-base proof. */
  gated_tasks: number
  no_red_tasks: string[]
  /** v0.1.18 (run 27): SKIPPED integration gates, e.g. `BASE_REGRESSION_BROKEN in waves 1, 2, 3 (…)`. */
  skipped_gates: string[]
}
type ProofSummaryBase = { verified: number; total: number; red: number; killed: number; mutants_tested: number; waivers: number; tags: string[] }

/**
 * v0.1.16 (100x): every check of the run by tier. A task check counts once at its tier (all are
 * passing verifies); a verify-ledger block / seam row counts at its tier (a seam row's exhaustive is
 * `seam_exhaustive`) and passes when its status is `pass`; each waiver that excuses files counts as
 * one `waived` check (never passed).
 */
export function checkTally(ledger: ProofLedger, verifyRows: readonly VerifyRow[] = []): ProofCheckTally {
  const tally: ProofCheckTally = { total: 0, passed: 0, exhaustive: 0, seam_exhaustive: 0, bounded: 0, sampled: 0, static_audit: 0, waived: 0, unverified: 0 }
  for (const check of ledger.task_checks ?? []) {
    tally.total += 1
    tally.passed += 1
    tally[check.assurance_level] += 1
  }
  for (const row of verifyRows) {
    if (row.kind !== 'block' && row.kind !== 'seam') continue
    tally.total += 1
    if (row.status === 'pass') tally.passed += 1
    if (row.kind === 'seam' && row.tier === 'exhaustive') tally.seam_exhaustive += 1
    else if (row.tier === 'exhaustive' || row.tier === 'bounded' || row.tier === 'unverified') tally[row.tier] += 1
    else tally.unverified += 1
  }
  for (const waiver of ledger.waivers) {
    if ((waiver.excused_files ?? []).length === 0) continue
    tally.total += 1
    tally.waived += 1
  }
  return tally
}

export function summarizeProofLedger(ledger: ProofLedger, proofs: readonly Pick<ProofContract, 'id'>[], verifyRows: readonly VerifyRow[] = []): ProofSummary {
  const rows = proofs.map(proof => ledger.entries.find(entry => entry.proof_id === proof.id && entry.status === 'VERIFIED')).filter(entry => entry !== undefined)
  const tags = [...new Set(ledger.waivers.map(waiver => waiverTag(waiver.reason)))].sort().slice(0, 6)
  const level = (entry: ProofLedgerEntry): AssuranceLevel => entry.assurance_level ?? 'sampled'
  const summary = ledger.mutant_results === undefined ? ledger.mutation_summary : deriveMutationSummary(ledger.mutant_results)
  const tested = summary.mutants_tested
  return {
    verified: rows.length,
    total: proofs.length,
    red: summary.red_on_base_verified,
    killed: Math.min(summary.mutants_killed, tested),
    mutants_tested: tested,
    waivers: ledger.waivers.length,
    tags,
    tiers: { exhaustive: rows.filter(row => level(row) === 'exhaustive').length, bounded: rows.filter(row => level(row) === 'bounded').length, sampled: rows.filter(row => level(row) === 'sampled').length },
    ...(ledger.verification_mode === 'disabled' ? { verification_disabled: true as const } : {}),
    checks: checkTally(ledger, verifyRows),
    mutant_sites: Math.max(summary.total_mutable_sites ?? 0, tested),
    self_healed: ledger.gate_repairs_succeeded ?? 0,
    ...redCoverage(ledger),
    skipped_gates: skippedGates(ledger),
  }
}

/**
 * v0.1.18 (run 27): of the tasks the proof gates checked, those with no red-on-base proof. Run 27's
 * wake-up said "red-on-base 1" and Main Chat told the user the new proof failed on base for both
 * tickets; #4150's task was a feature and had none.
 */
function redCoverage(ledger: ProofLedger): { gated_tasks: number; no_red_tasks: string[] } {
  const ids = [...new Set((ledger.task_checks ?? []).map(check => check.task_id))]
  const red = new Set((ledger.mutant_results ?? []).filter(result => result.red_on_base).map(result => result.scope_id))
  return { gated_tasks: ids.length, no_red_tasks: ids.filter(id => !red.has(id)).slice(0, 12) }
}

/** v0.1.18 (run 27): every SKIPPED integration gate, grouped by gate and reason, never hidden. */
function skippedGates(ledger: ProofLedger): string[] {
  const groups = new Map<string, { gate: string; detail: string; waves: Set<number> }>()
  for (const item of ledger.integration_checks ?? []) {
    if (item.status !== 'SKIPPED') continue
    const key = `${item.gate}\0${item.detail}`
    const group = groups.get(key) ?? { gate: item.gate, detail: item.detail, waves: new Set<number>() }
    group.waves.add(item.wave)
    groups.set(key, group)
  }
  return [...groups.values()].slice(0, 12).map(({ gate, detail, waves }) => {
    const list = [...waves].sort((a, b) => a - b)
    return `${gate} in ${list.length === 1 ? 'wave' : 'waves'} ${list.join(', ')} (${detail})`.slice(0, 300)
  })
}
