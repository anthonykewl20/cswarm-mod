// Phase 13 (v0.1.14): epistemic assurance tiers and the zero-trust property receipt in the proof
// ledger (FEAT-39), per-file coverage with code-bound waivers and the "no verification" opt-out
// (FEAT-40), and the unhobbled harness: the $0 direct planner, the prompt audit and Sonnet headroom,
// the tool clock footer, diff_worktree and report_blocker (FEAT-41). No model, no network.
// The checker's own BFS properties are pinned in spec/property-checker.spec.ts.
import { execSync } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { briefSaysNoVerification, saysNoVerification, validateMissionPacket, validateSwarmEvent, validateTelemetryOutcome } from '../shared/schemas'
import type { MissionPacket, TaskPacket } from '../shared/schemas'
import { NOTHING_VERIFIED_PROOFS_LINE, VERIFICATION_DISABLED_BRIEF_LINE, WAKE_PROMPT_MAX_COLUMNS, formatMissionBrief, formatProofsLine, formatWakePrompt, initialUiState } from '../shared/ui-state'
import { addedLinesOfTargets } from '../supervisor/anti-slack'
import { readBoard } from '../supervisor/board-store'
import { PROMPT_AUDIT_SOURCES, scanPromptAudit, staticAudit } from '../supervisor/code-review-check'
import { DIRECT_PLANNER_DECISION, directPlanTask, directScopeFiles, inferTaskMode } from '../supervisor/direct-planner'
import { NOTHING_VERIFIED_BANNER, renderRunReport, reportPath } from '../supervisor/html-report'
import { lessonsPath, readLessons } from '../supervisor/lessons-store'
import { validateMission } from '../supervisor/mission-validate'
import { PROPERTY_MUTANT_BUDGET_MS, PROPERTY_MUTANT_MAX, findMutationSites, opaqueLinesOf, runPropertySensitivityCheck, wholeFileSites } from '../supervisor/mutation-gate'
import {
  addWaiver,
  assuranceOfLog,
  changedNonTestFiles,
  emptyProofLedger,
  isLayoutOrCopyFile,
  loadProofLedger,
  proofLedgerErrors,
  proofLedgerPath,
  propertyTargets,
  recordTaskCheck,
  summarizeProofLedger,
  taskAssurance,
  uncoveredFiles,
} from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { REVIEWER_SYSTEM_PROMPT, ORCHESTRATOR_SYSTEM_PROMPT } from '../supervisor/prompts'
import { PLUGIN_ROOT, loadPolicy } from '../supervisor/support'
import { workerBlockerCode } from '../supervisor/swarm-engine'
import { REPO_LESSONS_MAX_BYTES, TIER_SYSTEM_PROMPTS, TIER_TOOLS, workerHeaderMaxTokens } from '../supervisor/tier-prompts'
import { AGENT_CLOCK_BUDGET_SEC, DIFF_WORKTREE_MAX_BYTES, SdkAgentTransport, clockFooter } from '../supervisor/transport'
import type { AgentTransportRequest, SdkQueryFn } from '../supervisor/transport'
import { SLOW, ScriptedTransport, anchorOf, cand, doneWorker, missionOf, ofType, planVia, repoWith, reviewPacket, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'
import { buildSonnetCoderPrompt, loadInjectedFiles } from '../supervisor/prompts'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const POLICY_HASH = '372f43c77f2d7339356be1037625679cc065a9afba9cc49451fe06cc9a1a8081'
const bytes = (text: string): number => Buffer.byteLength(text, 'utf8')
const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger

// ---------------------------------------------------------------------------------------------
// A bank module with three mutable sites, and two property models of it: one that checks what the
// real export returns, and a mutant-blind one that calls it but trusts its own arithmetic.

const BANK = 'export function withdraw(balance, amount) {\n  if (amount < 1 || amount > balance) return { refused: true }\n  return balance - amount\n}\n'
const model = (blind: boolean): string =>
  [
    'let bank',
    'export default {',
    `  name: '${blind ? 'blind-bank' : 'bank'}',`,
    "  targetExports: [{ modulePath: 'src/bank.mjs', symbols: ['withdraw'] }],",
    "  bind(e) { bank = e['src/bank.mjs'] },",
    '  initialStates: [6],',
    '  actions: {',
    '    withdraw: {',
    "      inputs: { kind: 'integer', values: [2, 3], min: 1, max: 6 },",
    '      precondition: (b, a) => Number.isInteger(a) && a >= 1 && a <= b,',
    blind ? '      step: (b, a) => { bank.withdraw(b, a); return a >= 1 && a <= b ? b - a : { refused: true } },' : '      step: (b, a) => bank.withdraw(b, a),',
    '      postcondition: (before, a, after) => after === before - a,',
    '    },',
    '  },',
    '  invariants: { nonNegative: b => b >= 0 },',
    '}',
    '',
  ].join('\n')
const propCmd = (blind: boolean): string => `node ${join(PLUGIN_ROOT, 'dist', 'property-check.mjs')} --model proofs/${blind ? 'blind' : 'bank'}.model.mjs --repo .`
const bankRepo = () => repoWith({ 'src/bank.mjs': BANK.replace('amount < 1 || ', ''), 'proofs/bank.model.mjs': model(false), 'proofs/blind.model.mjs': model(true) })

/** A worker that writes the given files and reports DONE. */
const writes =
  (files: Record<string, string>) =>
  (req: AgentTransportRequest): Partial_ => {
    for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
    const task = req.task as TaskPacket
    return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
  }

const plan =
  (cands: Record<string, unknown>[]) =>
  (req: AgentTransportRequest) =>
    planVia(req, cands as never)

// ---------------------------------------------------------------------------------------------
// FEAT-39: assurance tiers in the ledger and the property-vs-mutant cross-check

describe('FEAT-39 assurance tiers', () => {
  it('a v0.1.13 ledger (no tiers, no task_checks, no excused_files) still parses and loads', () => {
    const repo = tempRepo()
    const legacy = {
      schema_version: 1,
      mission_id: 'm',
      anchor_hash: 'a'.repeat(64),
      entries: [{ proof_id: 'PR-1', command_sha256: 'c'.repeat(64), status: 'VERIFIED', covered_tree_or_files_hash: `files:${'d'.repeat(64)}`, last_verified_wave: 1, exit_code: 0, duration_ms: 5, log_path: '.swarm/proofs/m/wave-1/PR-1.log' }],
      mutation_summary: { tasks_checked: 1, mutants_tested: 2, mutants_killed: 1, red_on_base_verified: 0 },
      waivers: [{ scope_id: 'T1', gate: 'micro_mutation', reason: 'insufficient_mutable_operators' }],
      cached_reuse_count: 0,
      dispositions: [],
    }
    expect(proofLedgerErrors(legacy)).toEqual([])
    writeText(proofLedgerPath(repo.root), `${canonicalJson(legacy)}\n`)
    const loaded = loadProofLedger(repo.root, 'm', 'a'.repeat(64))
    expect(loaded.entries).toHaveLength(1)
    expect(loaded.task_checks).toBeUndefined()
    // A legacy row counts as sampled: it never claimed more.
    expect(summarizeProofLedger(loaded, [{ id: 'PR-1' }]).tiers).toEqual({ exhaustive: 0, bounded: 0, sampled: 1 })
  })

  it('rejects an unknown tier, a bad excused path and a malformed task check', () => {
    const ledger = emptyProofLedger('m', 'a'.repeat(64))
    expect(proofLedgerErrors(ledger)).toEqual([])
    expect(proofLedgerErrors({ ...ledger, waivers: [{ scope_id: 'T1', gate: 'wiring', reason: 'wiring_task', excused_files: ['../etc/passwd'] }] })).toHaveLength(1)
    expect(proofLedgerErrors({ ...ledger, task_checks: [{ task_id: 'T1', assurance_level: 'proven', files: [], red_on_base: false, mutants_killed: 0 }] })).toHaveLength(1)
    expect(proofLedgerErrors({ ...ledger, verification_mode: 'off' })).toHaveLength(1)
  })

  it('reads tiers from property receipts: exhaustive, bounded, else sampled; red-on-base or a kill never upgrades sampled', () => {
    const receipt = (level: 'exhaustive' | 'bounded') =>
      `[CSWARM_PROPERTY_RECEIPT] ${canonicalJson({
        assurance_level: level,
        code: null,
        frontier_remaining: level === 'bounded' ? 3 : 0,
        liveness_verdict: level === 'bounded' ? 'undecided_on_bounded' : 'proved',
        model: 'bank',
        ok: true,
        refusals_checked: 4,
        schema: 1,
        states_visited: 7,
        target_calls: { 'src/bank.mjs#withdraw': 9 },
        target_files: ['src/bank.mjs'],
        transitions_checked: 12,
        truncated: level === 'bounded',
      })}`
    expect(assuranceOfLog('Tests 3 passed')).toEqual({ level: 'sampled', target_files: [], receipt: false })
    const exhaustive = assuranceOfLog(`noise\n${receipt('exhaustive')}\n`)
    expect([exhaustive.level, exhaustive.liveness_verdict, exhaustive.target_files]).toEqual(['exhaustive', 'proved', ['src/bank.mjs']])
    expect(assuranceOfLog(receipt('bounded')).level).toBe('bounded')
    // v0.1.16: an example test that went red on base or killed a mutant is still a sampled check.
    expect(taskAssurance({ level: 'sampled', target_files: [], receipt: false }, true, 0)).toBe('sampled')
    expect(taskAssurance({ level: 'sampled', target_files: [], receipt: false }, false, 1)).toBe('sampled')
    expect(taskAssurance({ level: 'sampled', target_files: [], receipt: false }, false, 0)).toBe('sampled')
  })

  it('the CLI bundle proves the bank model exhaustively against the real export', () => {
    const repo = bankRepo()
    writeFileSync(join(repo.root, 'src', 'bank.mjs'), BANK)
    const out = execSync(propCmd(false), { cwd: repo.root, encoding: 'utf8' })
    const level = assuranceOfLog(out)
    expect(level).toMatchObject({ level: 'exhaustive', target_files: ['src/bank.mjs'], receipt: true })
  })

  it(`a mutant-blind model fails PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS; a real one kills mutant #1 (<= ${PROPERTY_MUTANT_MAX} mutants, ${PROPERTY_MUTANT_BUDGET_MS} ms)`, { timeout: SLOW }, async () => {
    const repo = bankRepo()
    writeFileSync(join(repo.root, 'src', 'bank.mjs'), BANK)
    expect(wholeFileSites(repo.root, ['src/bank.mjs']).length).toBeGreaterThanOrEqual(2)
    const head = repo.git('rev-parse', 'HEAD')
    const changedSites = findMutationSites(addedLinesOfTargets(repo.root, head, ['src/bank.mjs']), opaqueLinesOf(repo.root, ['src/bank.mjs']))
    expect(changedSites.length).toBeGreaterThanOrEqual(2)
    let round = 0
    const check = (blind: boolean, extra: { cmd?: string; sites?: typeof changedSites } = {}) => {
      const tag = `r${++round}`
      return runPropertySensitivityCheck({
        repoRoot: repo.root,
        worktree: repo.root,
        files: ['src/bank.mjs'],
        models: [blind ? 'blind-bank' : 'bank'],
        changedSites: extra.sites ?? changedSites,
        cmd: extra.cmd ?? propCmd(blind),
        baselineMs: 300,
        logPathOf: n => join(repo.root, '.swarm', 'logs', `${tag}-${n}.log`),
      })
    }
    const sensitive = await check(false)
    expect([sensitive.ran, sensitive.scoped, sensitive.killed, sensitive.confirmed, sensitive.insensitive, sensitive.earlyExit]).toEqual([true, true, 1, true, false, true])
    const blind = await check(true)
    expect([blind.ran, blind.killed, blind.confirmed, blind.insensitive]).toEqual([true, 0, false, true])
    expect(blind.tested).toBe(PROPERTY_MUTANT_MAX)
    // Another failure in the same command is not the model's kill: grep fails on the `<=` mutant.
    const piggyback = await check(true, { cmd: `${propCmd(true)} && grep -q 'amount < 1 ' src/bank.mjs` })
    expect([piggyback.killed, piggyback.confirmed]).toEqual([0, false])
    // Survivors on whole-file sites (unbound code may hold them) are inconclusive, never a stop.
    const unscoped = await check(true, { sites: [] })
    expect([unscoped.ran, unscoped.scoped, unscoped.confirmed, unscoped.insensitive]).toEqual([true, false, false, false])
    // Every mutant ran against the exact bytes and the file got them back.
    expect(readFileSync(join(repo.root, 'src', 'bank.mjs'), 'utf8')).toBe(BANK)
  })

  it('a receipt only speaks for changed code files inside the worktree: never tests, dependencies, .swarm or symlinks out', () => {
    const repo = repoWith({ 'src/a.mjs': 'export const a = 1\n', 'test/a.test.mjs': 'x\n', 'node_modules/x/index.js': 'x\n' })
    const outside = tempRepo()
    outside.write('secret.mjs', 'x\n')
    symlinkSync(join(outside.root, 'secret.mjs'), join(repo.root, 'src', 'link.mjs'))
    const allowed = ['src/a.mjs', 'test/a.test.mjs', 'node_modules/x/index.js', 'src/link.mjs', 'src/missing.mjs']
    expect(propertyTargets(repo.root, [...allowed, 'src/other.mjs'], allowed)).toEqual(['src/a.mjs'])
  })

  it('end to end: a worker-printed (forged) exhaustive receipt is no evidence', { timeout: SLOW }, async () => {
    const repo = bankRepo()
    const forged = `[CSWARM_PROPERTY_RECEIPT] ${canonicalJson({ assurance_level: 'exhaustive', code: null, frontier_remaining: 0, liveness_verdict: 'proved', model: 'fake', ok: true, refusals_checked: 1, schema: 1, states_visited: 1, target_calls: { 'node_modules/x.js#f': 1 }, target_files: ['node_modules/x.js'], transitions_checked: 1, truncated: false })}`
    const t1 = { ...cand('T1', { edit_targets: ['src/bank.mjs'], verify_cmd: `echo '${forged}'`, produces_proofs: ['PR-1'] }), task_mode: 'wiring' }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan([t1]), worker: writes({ 'src/bank.mjs': BANK }) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    // v0.1.16: BANK holds logic, so the wiring label is denied its waiver and the task is checked as
    // sampled: the forged exhaustive receipt still counts for nothing.
    expect(ledgerOf(repo.root).task_checks ?? []).toEqual([
      { task_id: 'T1', assurance_level: 'sampled', files: ['src/bank.mjs'], red_on_base: false, mutants_killed: 0, mutants: { killed: 0, tested: 0, total_sites: 0, self_healed: false } },
    ])
    expect(ofType(run.events, 'DONE')[0]?.proof_summary?.tiers?.exhaustive).toBe(0)
  })

  it('end to end: a ledger file rewritten by worker code cannot switch verification off', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/vote.mjs': 'export function canVote(age) {\n  return true\n}\n' })
    const anchor = anchorOf(['OC-1'], [])
    const mission = missionOf(anchor)
    const t1 = { ...cand('T1', { edit_targets: ['src/vote.mjs', 'test/vote.test.mjs'], verify_cmd: 'true', produces_proofs: ['PR-1'] }), task_mode: 'bugfix' }
    const tamper = (req: AgentTransportRequest): Partial_ => {
      const forged = { ...emptyProofLedger(mission.mission_id, anchor.anchor_hash), verification_mode: 'disabled', summary_verdict: 'NOTHING_WAS_VERIFIED' }
      writeText(proofLedgerPath(repo.root), `${canonicalJson(forged)}\n`)
      return writes({ 'src/vote.mjs': 'export function canVote(age) {\n  return age >= 18\n}\n' })(req)
    }
    const run = await runMission(repo, mission, new ScriptedTransport({ orchestrator: plan([t1]), worker: tamper }))
    expect(run.result.status).not.toBe('DONE')
    expect(run.result.reason).toMatch(/^BUGFIX_MISSING_REGRESSION_TEST/)
    expect(ledgerOf(repo.root).verification_mode).toBeUndefined()
  })

  it('end to end: a PR-* property proof is VERIFIED exhaustive (1E) and the task check covers src/bank.mjs', { timeout: SLOW }, async () => {
    const repo = bankRepo()
    const t1 = { ...cand('T1', { edit_targets: ['src/bank.mjs'], verify_cmd: propCmd(false), produces_proofs: ['PR-1'] }), task_mode: 'feature' }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: propCmd(false) }])), new ScriptedTransport({ orchestrator: plan([t1]), worker: writes({ 'src/bank.mjs': BANK }) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const ledger = ledgerOf(repo.root)
    expect(ledger.entries[0]).toMatchObject({ proof_id: 'PR-1', status: 'VERIFIED', assurance_level: 'exhaustive', target_files: ['src/bank.mjs'] })
    // v0.1.16: the task check carries the property mutant it killed and its own per-task mutant counts.
    expect(ledger.task_checks).toEqual([
      { task_id: 'T1', assurance_level: 'exhaustive', files: ['src/bank.mjs'], red_on_base: false, mutants_killed: 1, mutants: { killed: 1, tested: 1, total_sites: 3, self_healed: false } },
    ])
    expect(ledger.mutation_summary.mutants_killed).toBeGreaterThanOrEqual(1)
    expect(ledger.coverage).toEqual({ checked_files: 1, uncovered: [] })
    const done = ofType(run.events, 'DONE')[0]
    expect(done?.proof_summary?.tiers).toEqual({ exhaustive: 1, bounded: 0, sampled: 0 })
    expect(formatProofsLine(done!.proof_summary!)).toMatch(/^Proofs: 1\/1 verified \(1 exhaustive\) · red-on-base 0\/1 task\nProof gates: mutants [1-9]\d*\/[1-9]\d* killed \([1-9]\d*\/[1-9]\d* sites\) · waivers /)
    expect(run.board.decisions.some(item => item.decision.startsWith('PROPERTY_MUTANTS PR-1: 1 killed'))).toBe(true)
  })

  it('end to end: a task whose exhaustive receipt is mutant-blind stops with PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS', { timeout: SLOW }, async () => {
    const repo = bankRepo()
    const t1 = { ...cand('T1', { edit_targets: ['src/bank.mjs'], verify_cmd: propCmd(true), produces_proofs: ['PR-1'] }), task_mode: 'feature' }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan([t1]), worker: writes({ 'src/bank.mjs': BANK }) }))
    expect(run.result.status).not.toBe('DONE')
    expect(run.result.reason).toMatch(/^PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS: T1: /)
    expect(readLessons(repo.root).lessons.some(item => item.trigger_code === 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS')).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// FEAT-40: per-file coverage, code-bound waivers and the "no verification" opt-out

describe('FEAT-40 coverage gate and waivers', () => {
  it('a changed non-test file no check and no waiver accounts for is UNCOVERED_CODE_NO_RULE', () => {
    const repo = tempRepo()
    const base = repo.git('rev-parse', 'HEAD')
    repo.write('src/logic.ts', 'export const x = 1\n')
    repo.write('src/glue.ts', 'export {}\n')
    repo.write('styles/site.css', 'a{}\n')
    repo.write('test/logic.test.ts', 'it()\n')
    repo.commit('change')
    const changed = changedNonTestFiles(repo.root, base)
    expect(changed).toEqual(['src/glue.ts', 'src/logic.ts', 'styles/site.css'])
    const ledger = emptyProofLedger('m', 'a'.repeat(64))
    expect(uncoveredFiles(changed, ledger)).toEqual(changed)
    recordTaskCheck(ledger, { task_id: 'T1', assurance_level: 'sampled', files: ['src/logic.ts'], red_on_base: false, mutants_killed: 0 })
    addWaiver(ledger, { scope_id: 'T2', gate: 'layout_or_copy', reason: 'layout_or_copy_target', excused_files: ['styles/site.css'] })
    expect(uncoveredFiles(changed, ledger)).toEqual(['src/glue.ts'])
    addWaiver(ledger, { scope_id: 'T3', gate: 'wiring', reason: 'wiring_task', excused_files: ['src/glue.ts'] })
    expect(uncoveredFiles(changed, ledger)).toEqual([])
    // A micro_mutation waiver excuses mutation testing, never coverage.
    const other = emptyProofLedger('m', 'a'.repeat(64))
    addWaiver(other, { scope_id: 'T1', gate: 'micro_mutation', reason: 'insufficient_mutable_operators' })
    expect(uncoveredFiles(['src/logic.ts'], other)).toEqual(['src/logic.ts'])
  })

  it('layout / copy / static files are recognized; an .html with a script is not static', () => {
    for (const path of ['a.css', 'b/c.scss', 'README.md', 'notes.txt', 'icon.svg']) expect(isLayoutOrCopyFile(path)).toBe(true)
    expect(isLayoutOrCopyFile('page.html', () => '<p>hi</p>')).toBe(true)
    expect(isLayoutOrCopyFile('page.html', () => '<script>x()</script>')).toBe(false)
    for (const path of ['src/a.ts', 'main.go', 'Makefile']) expect(isLayoutOrCopyFile(path)).toBe(false)
  })

  it('end to end: .css and wiring excused_files pass the gate and appear by exact path in report.html', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/glue.ts': 'export {}\n', 'styles/site.css': 'a{}\n' })
    const t1 = { ...cand('T1', { edit_targets: ['src/glue.ts'], produces_proofs: ['PR-1'] }), task_mode: 'wiring' }
    const t2 = { ...cand('T2', { edit_targets: ['styles/site.css'] }), task_mode: 'feature' }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan([t1, t2]) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const ledger = ledgerOf(repo.root)
    expect(ledger.waivers).toEqual(
      expect.arrayContaining([
        { scope_id: 'T1', gate: 'wiring', reason: 'wiring_task', excused_files: ['src/glue.ts'] },
        { scope_id: 'T2', gate: 'layout_or_copy', reason: 'layout_or_copy_target', excused_files: ['styles/site.css'] },
      ]),
    )
    expect(ledger.coverage).toEqual({ checked_files: 2, uncovered: [] })
    const html = readFileSync(reportPath(repo.root), 'utf8')
    expect(html).toContain('<h2>Assurance Tiers</h2>')
    expect(html).toContain('Bounded (not a proof)')
    expect(html).toContain('<h2>Waivers &amp; Excused Code</h2>')
    expect(html).toContain('<code>src/glue.ts</code>')
    expect(html).toContain('<code>styles/site.css</code>')
  })

  it('report.html escapes excused paths and reasons', () => {
    const repo = repoWith()
    const board = { ...readBoardLike(repo.root) }
    const ledger = emptyProofLedger(board.mission.mission_id, board.outcome_anchor.anchor_hash)
    addWaiver(ledger, { scope_id: 'T1', gate: 'layout_or_copy', reason: 'layout_or_copy_target', excused_files: ['docs/a&b"c.md'] })
    const html = renderRunReport(board, [], ledger)
    expect(html).toContain('<code>docs/a&amp;b&quot;c.md</code>')
    expect(html).not.toContain('a&b"c')
  })

  it('"no verification" may only come from the brief: a silent opt-out is INVALID_VERIFICATION_OPTOUT', () => {
    const repo = repoWith()
    const anchor = anchorOf(['OC-1'], [])
    const silent = validateMission(repo.root, missionOf(anchor, { verification_mode: 'disabled' }))
    expect(silent.ok).toBe(false)
    expect(silent.errors?.some(item => item.startsWith('INVALID_VERIFICATION_OPTOUT'))).toBe(true)
    expect(validateMission(repo.root, missionOf(anchor, { verification_mode: 'disabled', goal: 'Add CSV export to every report, No Verification' })).ok).toBe(true)
    expect(validateMission(repo.root, missionOf(anchor, { verification_mode: 'disabled', constraints: ['no verification: a throwaway spike'] })).ok).toBe(true)
    expect(validateMission(repo.root, missionOf(anchor, { verification_mode: 'standard' })).ok).toBe(true)
    expect(validateMissionPacket(missionOf(anchor, { verification_mode: 'off' as never })).ok).toBe(false)
  })

  it('"no verification" counts only as an instruction: not negated, questioned or descriptive', () => {
    for (const text of ['Spike it, no verification', 'no verification: a throwaway spike', 'No Verification.', 'Prototype only; no verification please']) expect(saysNoVerification(text), text).toBe(true)
    for (const text of ['login does no verification of the token; fix it', 'no verification is done today, add it', 'should we skip with no verification?', 'do not ship with no verification', "there's no verification step", 'no verifications']) expect(saysNoVerification(text), text).toBe(false)
    expect(briefSaysNoVerification({ goal: 'Fix it: login does no verification of the token', constraints: ['No new dependencies'] })).toBe(false)
  })

  it('the brief warns before /approve when verification is disabled', () => {
    const facts = { mission_hash: 'b'.repeat(64), anchor_hash: 'a'.repeat(64), base_branch: 'main', base_commit: 'c'.repeat(40) }
    const mission = missionOf(anchorOf(['OC-1'], []), { goal: 'Spike it, no verification', verification_mode: 'disabled' })
    const brief = formatMissionBrief(mission, facts)
    expect(VERIFICATION_DISABLED_BRIEF_LINE).toBe('Verification: DISABLED ("no verification"); nothing is verified.')
    expect(brief.indexOf(VERIFICATION_DISABLED_BRIEF_LINE)).toBeGreaterThan(0)
    expect(brief.indexOf(VERIFICATION_DISABLED_BRIEF_LINE)).toBeLessThan(brief.indexOf('/approve'))
    expect(formatMissionBrief(missionOf(anchorOf(['OC-1'], [])), facts)).not.toContain('Verification: DISABLED')
  })

  it('end to end: a "no verification" bugfix skips every gate, stamps NOTHING_WAS_VERIFIED and says so everywhere', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/vote.mjs': 'export function canVote(age) {\n  return true\n}\n' })
    const fixed = 'export function canVote(age, citizen) {\n  return age >= 18 && citizen === true\n}\n'
    // A bugfix with no test file and two mutable sites: standard mode would stop at BUGFIX_MISSING_REGRESSION_TEST.
    const t1 = { ...cand('T1', { edit_targets: ['src/vote.mjs'], verify_cmd: 'npx --no-install vitest run || true', produces_proofs: ['PR-1'] }), task_mode: 'bugfix' }
    const mission = missionOf(anchorOf(['OC-1'], []), { goal: 'Fix canVote quickly, no verification', verification_mode: 'disabled' })
    const run = await runMission(repo, mission, new ScriptedTransport({ orchestrator: plan([t1]), worker: writes({ 'src/vote.mjs': fixed }) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const ledger = ledgerOf(repo.root)
    expect([ledger.verification_mode, ledger.summary_verdict]).toEqual(['disabled', 'NOTHING_WAS_VERIFIED'])
    expect(ledger.entries.map(entry => entry.assurance_level)).toEqual(['unverified'])
    expect(ledger.mutation_summary).toEqual({ tasks_checked: 0, mutants_tested: 0, mutants_killed: 0, red_on_base_verified: 0, total_mutable_sites: 0 })
    expect(ledger.coverage).toBeUndefined()
    const done = ofType(run.events, 'DONE')[0]
    expect(done?.proof_summary?.verification_disabled).toBe(true)
    const line = formatProofsLine(done!.proof_summary!)
    expect(line).toBe(NOTHING_VERIFIED_PROOFS_LINE)
    expect(line).toBe('Proofs: NOTHING WAS VERIFIED (disabled via "no verification" in brief)')
    expect(line.length).toBeLessThanOrEqual(WAKE_PROMPT_MAX_COLUMNS)
    const html = readFileSync(reportPath(repo.root), 'utf8')
    expect(NOTHING_VERIFIED_BANNER).toBe('Nothing was verified — verification was disabled in the mission brief.')
    expect(html).toContain(`<p class="banner">${NOTHING_VERIFIED_BANNER}</p>`)
  })

  it('v0.1.15 live finding: a "no verification" run that ends on a manual check still wakes with NOTHING WAS VERIFIED', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/vote.mjs': 'export function canVote(age) {\n  return true\n}\n' })
    const t1 = { ...cand('T1', { edit_targets: ['src/vote.mjs'], verify_cmd: 'true', produces_proofs: ['PR-1', 'PR-2'] }), task_mode: 'refactor' }
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }, { id: 'PR-2', cmd: 'git diff src/vote.mjs', type: 'manual_check' }])
    const mission = missionOf(anchor, { goal: 'Add a comment to canVote, no verification', verification_mode: 'disabled' })
    const run = await runMission(repo, mission, new ScriptedTransport({ orchestrator: plan([t1]), worker: writes({ 'src/vote.mjs': '// Everyone may vote.\nexport function canVote(age) {\n  return true\n}\n' }) }))
    expect(run.result.status, run.result.reason).toBe('NEEDS_USER')
    const needs = ofType(run.events, 'NEEDS_USER')[0]
    expect(needs?.proof_summary?.verification_disabled).toBe(true)
    expect(validateSwarmEvent({ ...needs }).ok).toBe(true)
    const state = { ...initialUiState(true), missionId: 'm' }
    const wake = formatWakePrompt(needs!, state, 'nonce').split('\n')
    expect(wake).toContain(NOTHING_VERIFIED_PROOFS_LINE)
    for (const line of wake) expect(line.length).toBeLessThanOrEqual(WAKE_PROMPT_MAX_COLUMNS)
  })

  it('the standard wake-up line carries the tiers and stays within 97 columns', () => {
    const lines = formatProofsLine({ verified: 120, total: 120, red: 999, killed: 9999, waivers: 200, tags: ['constraint', 'few-ops', 'layout', 'no-runner', 'slow', 'wiring'], tiers: { exhaustive: 40, bounded: 40, sampled: 40 } }).split('\n')
    expect(lines[0]).toBe('Proofs: 120/120 verified (40 exhaustive, 40 bounded (not a proof), 40 sampled) · red-on-base 999')
    expect(lines[1]?.startsWith('Proof gates: mutants 9999 killed · waivers 200 (')).toBe(true)
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(WAKE_PROMPT_MAX_COLUMNS)
  })
})

// ---------------------------------------------------------------------------------------------
// FEAT-41: the $0 direct planner

const noOrchestrator = (): Partial_ => {
  throw new Error('the direct planner must not spawn opus_orchestrator')
}

describe('FEAT-41 direct single-wave planner', () => {
  it('plans a 1-file ADMIT scope as one wave with 0 orchestrator turns and runs it to DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': "import { x } from './util'\nexport const a = x\n", 'src/util.ts': 'export const x = 1\n' })
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/a.ts' }])
    const transport = new ScriptedTransport({ orchestrator: noOrchestrator })
    const run = await runMission(repo, missionOf(anchor, { scope: ['src/a.ts'] }), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.calls.filter(call => call.role === 'opus_orchestrator')).toHaveLength(0)
    expect(run.board.agent_ledger.some(entry => entry.role === 'orchestrator')).toBe(false)
    expect(run.board.total_waves).toBe(1)
    expect(run.board.decisions.some(item => item.decision.startsWith(DIRECT_PLANNER_DECISION))).toBe(true)
    const worker = transport.calls.find(call => call.role === 'sonnet_coder')
    expect(worker?.task?.edit_targets).toEqual(['src/a.ts'])
    // The 1-hop local import became a read-only ref.
    expect(worker?.task?.read_only_refs).toEqual(['src/util.ts'])
    expect(worker?.task?.task_mode).toBe('feature')
    expect(existsSync(join(repo.root, '.swarm', 'execution-plan.md'))).toBe(true)
  })

  it('falls back to opus_orchestrator on > 2 files, a directory, a glob, open questions or no automated test', async () => {
    const repo = repoWith({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'src/c.ts': 'c\n' })
    const head = repo.git('rev-parse', 'HEAD')
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])
    const scope = (paths: string[], extra: Partial<MissionPacket> = {}) => directScopeFiles(repo.root, missionOf(anchor, { scope: paths, ...extra }), head)
    expect(scope(['src/a.ts', 'src/b.ts'])).toEqual({ ok: true, files: ['src/a.ts', 'src/b.ts'] })
    expect(scope(['src/new.ts'])).toEqual({ ok: true, files: ['src/new.ts'] })
    expect(scope(['src/a.ts', 'src/b.ts', 'src/c.ts']).ok).toBe(false)
    expect(scope(['src']).ok).toBe(false)
    expect(scope(['src/*.ts']).ok).toBe(false)
    expect(scope([]).ok).toBe(false)
    expect(scope(['src/a.ts'], { open_questions: ['which format?'] }).ok).toBe(false)
    const admit = async () => ({ verdict: 'ADMIT', measured_initial: 9_000, receipt_hash: 'r'.repeat(64), unlisted_imports: [] })
    const manual = anchorOf(['OC-1'], [{ id: 'PR-1', type: 'manual_check', cmd: '' }])
    expect((await directPlanTask({ repoRoot: repo.root, mission: missionOf(manual, { scope: ['src/a.ts'] }), commit: head, measure: admit })).ok).toBe(false)
    const split = async () => ({ verdict: 'MUST_SPLIT', measured_initial: 60_000 })
    expect(await directPlanTask({ repoRoot: repo.root, mission: missionOf(anchor, { scope: ['src/a.ts'] }), commit: head, measure: split })).toEqual({ ok: false, reason: 'measure_task says MUST_SPLIT (60000 tokens)' })
  })

  it('infers bugfix only for explicit bug wording paired with a test target', () => {
    const anchor = anchorOf(['OC-1'], [])
    expect(inferTaskMode(missionOf(anchor, { goal: 'Fix the off-by-one regression in paging' }), ['src/page.ts', 'test/page.test.ts'])).toBe('bugfix')
    expect(inferTaskMode(missionOf(anchor, { goal: 'Fix the off-by-one regression in paging' }), ['src/page.ts'])).toBe('feature')
    expect(inferTaskMode(missionOf(anchor, { goal: 'Add paging' }), ['src/page.ts', 'test/page.test.ts'])).toBe('feature')
  })

  it('a MUST_SPLIT scope falls back to the orchestrator, which plans it', { timeout: SLOW }, async () => {
    const big = `${'export const filler = "'}${'x'.repeat(120_000)}"\n`
    const repo = repoWith({ 'src/big.ts': big, 'src/a.ts': 'export const a = 0\n' })
    const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q done src/a.ts' }])
    const transport = new ScriptedTransport({ orchestrator: plan([cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }) as never]) })
    const run = await runMission(repo, missionOf(anchor, { scope: ['src/big.ts', 'src/a.ts'] }), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(transport.calls.filter(call => call.role === 'opus_orchestrator')).toHaveLength(1)
    expect(run.board.decisions.some(item => item.decision.startsWith(DIRECT_PLANNER_DECISION))).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// FEAT-41: prompt audit and Sonnet headroom

describe('FEAT-41 prompt audit and headroom', () => {
  it('Sonnet keeps >= 350 spare pessimistic tokens under 5,000 with an unchanged policy_hash', () => {
    const { policy, policyHash } = loadPolicy()
    expect(policyHash).toBe(POLICY_HASH)
    expect(policy.skill_version).toBe('0.2.0')
    const system = Math.ceil(bytes(TIER_SYSTEM_PROMPTS.sonnet) / 2)
    const tools = Math.ceil(bytes(canonicalJson(TIER_TOOLS.sonnet)) / 2)
    expect(workerHeaderMaxTokens('sonnet')).toBe(workerHeaderMaxTokens('haiku') + Math.ceil(REPO_LESSONS_MAX_BYTES / 2))
    const worst = system + tools + workerHeaderMaxTokens('sonnet')
    expect(policy.sonnet.basePromptFallbackTokens).toBe(5_000)
    expect(worst).toBeLessThanOrEqual(4_650)
    expect(policy.sonnet.basePromptFallbackTokens - worst).toBeGreaterThanOrEqual(350)
    // The measured tools are the ones registered: diff_worktree and report_blocker included.
    expect(TIER_TOOLS.sonnet.map(tool => tool.name.replace('mcp__cswarm-tools__', ''))).toEqual(['read_slice', 'grep_repo', 'list_files', 'surgical_edit', 'write_target', 'run_verify', 'diff_worktree', 'report_blocker'])
  })

  it('the base prompts hold no <thinking> tag, no token countdown and no ALL-CAPS booster', () => {
    for (const prompt of [TIER_SYSTEM_PROMPTS.haiku, TIER_SYSTEM_PROMPTS.sonnet, ORCHESTRATOR_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT]) {
      expect(prompt).not.toMatch(/<\/?thinking>/i)
      expect(prompt).not.toMatch(/\b\d[\d,]*\s*tokens?\s+(?:left|remaining)\b/i)
      expect(prompt).not.toMatch(/\b(?:CRITICAL|MANDATORY|IMPORTANT)\b|MUST NOT|NEVER /)
    }
    expect(staticAudit(PLUGIN_ROOT).rows.find(row => row.label.startsWith('#20 prompt-audit'))?.findings).toEqual([])
    expect(PROMPT_AUDIT_SOURCES).toEqual(['supervisor/prompts.ts', 'supervisor/tier-prompts.ts'])
  })

  it('check #20 catches synthetic boosters, <thinking> tags, countdowns and long skills', () => {
    const findings = scanPromptAudit('skills/x/SKILL.md', ['---', 'name: x', '---', 'IMPORTANT: read this.', 'You MUST NOT skip.', 'NEVER guess.', '<thinking>plan</thinking>', 'You have 1200 tokens left.', 'Keep `NEVER_CACHE` and `IMPORTANT` as code.'].join('\n'))
    expect(findings.map(item => `${item.line}:${item.message}`)).toEqual([
      '4:ALL-CAPS booster: IMPORTANT',
      '5:ALL-CAPS booster: MUST NOT',
      '6:ALL-CAPS booster: NEVER',
      '7:<thinking> tag in a prompt',
      '8:anxious token countdown: You have 1200 tokens',
    ])
    expect(scanPromptAudit('skills/y/SKILL.md', Array.from({ length: 61 }, (_, i) => `line ${i}`).join('\n')).some(item => item.message.includes('lines'))).toBe(true)
    // In a prompt source, comments are not prompts; an error code is not a booster.
    expect(scanPromptAudit('supervisor/prompts.ts', "// IMPORTANT: comment\nconst a = 'MISSING_READ_ONLY_REF'\n")).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// FEAT-41: clock footer, diff_worktree and report_blocker through the real transport

type FakeTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }

function fakeSdk(script: (call: (name: string, args: Record<string, unknown>) => Promise<string>) => Promise<void>, final = '{"status":"DONE","files_changed":["src/a.ts"],"verify":{"cmd":"x","exit_code":0,"passed":true,"summary":"ok"},"notes":"n"}') {
  let tools: FakeTool[] = []
  const factory = (_name: string, list: unknown[]) => {
    tools = list as FakeTool[]
    return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
  }
  const query = ((args: { prompt: AsyncIterable<unknown> }) =>
    (async function* () {
      const iterator = args.prompt[Symbol.asyncIterator]()
      await iterator.next()
      const call = async (name: string, input: Record<string, unknown>) => (await (tools.find(item => item.name === name) as FakeTool).handler(input, {})).content.map(part => part.text).join('')
      await script(call)
      await new Promise(resolve => setImmediate(resolve))
      yield { type: 'result', subtype: 'success', is_error: false, result: final, modelUsage: {} }
    })()) as unknown as SdkQueryFn
  return { query, factory, names: () => tools.map(tool => tool.name) }
}

function workerRequest(repo: { root: string; git: (...args: string[]) => string }, task: TaskPacket): AgentTransportRequest {
  const head = repo.git('rev-parse', 'HEAD')
  const prompt = buildSonnetCoderPrompt({ mission: missionOf(anchorOf(['OC-1'], [])), task, files: loadInjectedFiles(repo.root, head, { ...task, read_only_refs: [] }) })
  return { role: 'sonnet_coder', agentRunId: 'w1-T1', ledgerRole: 'worker', missionId: 'csv-export', wave: 1, taskId: task.task_id, taskTitle: task.title, prompt, repoRoot: repo.root, cwd: repo.root, task, preInjected: task.edit_targets, maxTurns: 8 }
}

const packet = (extra: Partial<TaskPacket> = {}): TaskPacket =>
  ({ task_id: 'T1', title: 'Quote CSV fields', worker_id: 'w1-T1', worktree: '.swarm/wt/w1-T1', tier: 'sonnet', read_only_refs: [], edit_targets: ['src/a.ts'], contract: 'Quote fields that hold commas', verify_cmd: 'true', depends_on: [], satisfies_outcomes: ['OC-1'], produces_proofs: [], receipt_hash: 'r'.repeat(64), ...extra }) as TaskPacket

describe('FEAT-41 worker pacing tools', () => {
  it('every executed cswarm tool result ends with the [clock: ...] footer; the turn-1 prompt has none', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n' })
    const outputs: string[] = []
    const fake = fakeSdk(async call => {
      outputs.push(await call('read_slice', { path: 'src/a.ts' }))
      outputs.push(await call('list_files', {}))
    })
    const request = workerRequest(repo, packet())
    await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(request)
    for (const text of outputs) expect(text).toMatch(/\n\[clock: \d+s\/900s \| turn \d+\/8\]$/)
    expect(clockFooter(12.9, AGENT_CLOCK_BUDGET_SEC.sonnet_coder, 3, 8)).toBe('\n[clock: 12s/900s | turn 3/8]')
    expect(request.prompt.systemPrompt).not.toContain('[clock:')
    expect(request.prompt.userMessage).not.toContain('[clock:')
  })

  it('diff_worktree shows status and diff, bounded to 2,400 bytes, and refuses .swarm/', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n' })
    const outputs: string[] = []
    const fake = fakeSdk(async call => {
      writeFileSync(join(repo.root, 'src', 'a.ts'), 'export const a = 2\n')
      writeFileSync(join(repo.root, 'src', 'big.ts'), '')
      outputs.push(await call('diff_worktree', {}))
      outputs.push(await call('diff_worktree', { stat_only: true }))
      writeFileSync(join(repo.root, 'src', 'a.ts'), `${'export const z = "y"\n'.repeat(400)}`)
      outputs.push(await call('diff_worktree', { path: 'src/a.ts' }))
      outputs.push(await call('diff_worktree', { path: '.swarm' }))
    })
    await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(workerRequest(repo, packet()))
    expect(fake.names()).toEqual(expect.arrayContaining(['diff_worktree', 'report_blocker']))
    expect(outputs[0]).toContain(' M src/a.ts')
    expect(outputs[0]).toContain('?? src/big.ts')
    expect(outputs[0]).toContain('+export const a = 2')
    expect(outputs[1]).toContain('src/a.ts | 2 +-')
    const body = (outputs[2] as string).replace(/\n\[clock: [^\]]*\]$/, '')
    expect(bytes(body)).toBeLessThanOrEqual(DIFF_WORKTREE_MAX_BYTES)
    expect(body).toContain('[truncated at 2400 bytes')
    expect(outputs[3]).toContain('PATH_REFUSED')
  })

  it('report_blocker ends the turn: missing_slice becomes NEED_CONTEXT, broken_toolchain FAILED with the blocker', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n' })
    const answers: string[] = []
    const slice = fakeSdk(async call => {
      answers.push(await call('report_blocker', { kind: 'missing_slice', summary: 'need the CSV writer', requested_paths: ['src/csv.ts:1-40', '../etc/passwd'] }))
    })
    const sliced = await new SdkAgentTransport({ sdkQueryFn: slice.query, mcpServerFactory: slice.factory }).runAgent(workerRequest(repo, packet()))
    expect(answers[0]).toMatch(/^BLOCKER_RECORDED: missing_slice\./)
    expect(sliced.outcome).toBe('NEED_CONTEXT')
    expect(sliced.blocker).toEqual({ kind: 'missing_slice', summary: 'need the CSV writer', requested_paths: ['src/csv.ts:1-40'] })
    const broken = fakeSdk(async call => {
      await call('report_blocker', { kind: 'broken_toolchain', summary: 'node_modules is missing\nvitest not found' })
    })
    const halted = await new SdkAgentTransport({ sdkQueryFn: broken.query, mcpServerFactory: broken.factory }).runAgent(workerRequest(repo, packet()))
    expect(halted.outcome).toBe('FAILED')
    expect(halted.blocker).toEqual({ kind: 'broken_toolchain', summary: 'node_modules is missing vitest not found', requested_paths: [] })
  })

  it('engine: a missing_slice blocker takes the bounded NEED_CONTEXT retry and the run ends DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/csv.ts': 'export const csv = 1\n' })
    const worker = (req: AgentTransportRequest, nth: number): Partial_ =>
      nth === 1 ? { outcome: 'NEED_CONTEXT', blocker: { kind: 'missing_slice', summary: 'need csv', requested_paths: ['src/csv.ts'] } } : doneWorker(req)
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan([cand('T1', { produces_proofs: ['PR-1'] }) as never]), worker }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(run.board.decisions.some(item => item.decision.startsWith('NEED_CONTEXT T1: re-measured with src/csv.ts'))).toBe(true)
  })

  it('engine: a broken_toolchain blocker halts the wave BLOCKED at once, with telemetry and a closed-template lesson', { timeout: SLOW }, async () => {
    const repo = repoWith()
    let calls = 0
    const worker = (): Partial_ => {
      calls += 1
      return { outcome: 'FAILED', blocker: { kind: 'broken_toolchain', summary: 'vitest is not installed', requested_paths: [] } }
    }
    // v0.1.16: the task reuses the mission's own verify command (PR-1 `true`), so the broken
    // toolchain is the repo's lesson; an invented verify_cmd is the planner's (phase16 polyglot spec).
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator: plan([cand('T1', { produces_proofs: ['PR-1'], verify_cmd: 'true' }) as never]), worker }))
    expect(calls).toBe(1)
    expect(run.result.status).toBe('BLOCKED')
    expect(workerBlockerCode('broken_toolchain')).toBe('WORKER_BLOCKER_BROKEN_TOOLCHAIN')
    expect(run.result.reason).toBe('WORKER_BLOCKER_BROKEN_TOOLCHAIN: T1: vitest is not installed')
    const blocked = ofType(run.events, 'BLOCKED')
    expect(blocked).toHaveLength(1)
    expect(blocked[0]?.code).toBe('WORKER_BLOCKER_BROKEN_TOOLCHAIN')
    for (const event of run.events) expect(validateSwarmEvent(event).ok).toBe(true)
    const rows = readFileSync(join(repo.root, '.swarm', 'telemetry', 'outcomes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.record_kind !== 'mission')
    // One attempt: its provisional row and its final (stopped) row, both naming the blocker.
    expect(new Set(rows.map(row => row.record_id)).size).toBe(1)
    expect(rows.map(row => row.blocker_kind)).toEqual(rows.map(() => 'broken_toolchain'))
    for (const row of rows) expect(validateTelemetryOutcome(row).ok).toBe(true)
    expect(existsSync(lessonsPath(repo.root))).toBe(true)
    expect(readLessons(repo.root).lessons.find(item => item.trigger_code === 'WORKER_BLOCKER_BROKEN_TOOLCHAIN')?.rule).toBe('.ts tasks stopped on a broken-toolchain blocker: fix it in the repo or brief before the next run.')
    expect(readBoard(repo.root).tasks.T1?.status).toBe('FAILED')
  })
})

// ---------------------------------------------------------------------------------------------
// Helpers

/** A minimal valid board for report rendering, from a planned run's shape. */
function readBoardLike(_root: string) {
  const anchor = anchorOf(['OC-1'], [])
  const mission = missionOf(anchor)
  return {
    schema_version: 1,
    mission,
    outcome_anchor: anchor,
    status: 'DONE',
    base_branch: 'main',
    base_commit: 'c'.repeat(40),
    staging_branch: 'swarm/csv-export',
    wave_number: 1,
    total_waves: 1,
    waves: [],
    tasks: {},
    agent_ledger: [],
    decisions: [],
    completed_commits: [],
    deterministic_zero_token_steps: 0,
    created_at: '2026-12-10T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    supervisor_pid: 1,
  } as unknown as Parameters<typeof renderRunReport>[0]
}

void reviewPacket
