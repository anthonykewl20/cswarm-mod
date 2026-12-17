// v0.2 E10.13 (#219) · the one-way door gate (design §3.8) on the gate interface, as the engine's
// oneWayWaiverGate decides it (0 model tokens). A task whose spec card is a one-way door is proven
// file by file (one-way-proof.ts judgeOneWayDoor): each changed JS file by a passing block / seam
// row, its own changed-line mutants or its revert mutant; the non-JS files together by their revert
// mutant. 0 counted waivers, the strict audit of touched .github files, agent-lint on the non-JS
// files and every task-owned PR-* (fenced) hold for both. A refusal is ONE_WAY_DOOR_WAIVER_REFUSED
// or ONE_WAY_DOOR_UNPROVEN; whether only the plan can fix it goes to `onRefused`.
//
// FIX-LIVE-4b: a file only seam-deferred rows pin has its door verdict deferred with them to the
// consumer (recorded `one-way:<file>` DEFERRED); `oneWayDoorResolver` is the half the verify-models
// gate calls at that consumer.
//
// The checks run through injected runners (the command runner, git, the checkout activity and
// agent-lint), so the gate runs without the engine. It records nothing itself: seam deferrals,
// decisions and progress go to the caller's callbacks, in the engine's order.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { EditSlices } from '../../shared/edit-slices'
import type { TaskMode } from '../../shared/schemas'
import { loadAgentLintRules, runAgentLint } from '../agent-lint'
import { addedLinesOfTargets, isTestFilePath, isTestRunnerCommand } from '../anti-slack'
import { changedEditTargets, findMutationSites, opaqueLinesOf, restoreFiles, snapshotFiles } from '../mutation-gate'
import { classifyOneWayFile, classifyOneWayPath, doorDeferralRecords, doorDeferralsOf, judgeOneWayDoor, oneWayModelRows, resolveDoorDeferralRecords, revertChecksOf, runRevertChecks } from '../one-way-proof'
import type { DoorWait, OneWayAudit, OneWayCheck, OneWayFile, OneWayLint, OneWayModel, OneWayMutants, OneWayProofRun, OneWayRevert, OneWayWaiver } from '../one-way-proof'
import type { SeamDeferral } from '../proof-ledger'
import type { SeamPlanTask } from '../seam-deferral'
import { git } from '../support'
import type { GitResult } from '../support'
import { pinnedFiles, readVerifyLedger, seamRowsOf } from '../verify-ledger'
import { auditDevopsFiles, devopsAuditKind } from '../workflow-audit'
import { fail, gateLine, pass } from './gate'
import type { Gate, GateTask } from './gate'
import { noteSeamDeferrals } from './verify-models'
import type { DoorFailure, SeamDeferralSink, VerifyModelsFacts } from './verify-models'

export const ONE_WAY_GATE_ID = 'one-way-door'

/** A check's exit as the door reads it. */
export type OneWayCommandResult = { exitCode: number; timedOut: boolean }
/** A changed file as agent-lint reads it. */
export type OneWayLintFile = { path: string; before: string; after: string }

/** The runners the gate acts through: injected, so it runs (and is tested) without the engine. */
export type OneWayRunners = {
  /** Runs `cmd` in the worktree (the engine's runDeterministicCommand, its abort check after); `log` names its log. */
  run: (cmd: string, log: string, timeoutMs?: number) => Promise<OneWayCommandResult>
  /** Puts the tracked paths a fenced check changed back to the index (the engine's checkout activity). */
  checkout: (paths: readonly string[]) => Promise<void>
  /** agent-lint over the task's changed non-JS files (see agentLintRunner). */
  lint: (files: readonly OneWayLintFile[]) => readonly OneWayLint[]
  /**
   * git in the worktree; support.ts git by default. It covers only this module's own git calls (base
   * texts, the fence's status, the revert's base bytes): the mutation-gate and anti-slack helpers it
   * uses (changedEditTargets, addedLinesOfTargets) run git in the worktree directly.
   */
  git?: (args: readonly string[]) => GitResult
}

export type OneWayFacts = {
  /** The task's spec card is a one-way door (spec-card.ts isOneWayDoor). */
  oneWayDoor: boolean
  /** "no verification" in the brief: the gate is skipped. */
  verificationDisabled?: boolean
  /** The worker's worktree: its edit targets are reverted and restored, its PR-* output fenced. */
  worktree: string
  /** The staging HEAD the worker forked from. */
  base: string
  wave: number
  editTargets: readonly string[]
  verifyCmd: string
  /** The effective task mode: only `refactor` accepts a no-site JS file whose revert mutant survives. */
  mode: TaskMode
  /** The mutation gate's per-file tally (the engine's GateFacts.perFile). */
  perFile: Readonly<Record<string, OneWayMutants>>
  /** The proof ledger's waivers of this task. */
  waivers: readonly OneWayWaiver[]
  /** The runnable PR-* this task owns and those it shares (one-way-proof.ts oneWayOwnProofs). */
  proofs: { own: readonly OneWayCheck[]; shared: readonly string[] }
  /** The plan as seam deferral sees it (the engine's seamPlan). */
  plan: readonly SeamPlanTask[]
  /** The proof ledger's seam_deferrals now (read again after each record, as the engine does). */
  deferrals: () => readonly SeamDeferral[]
  /** A revert mutant's per-check timeout; undefined: the runner's. */
  revertTimeoutMs?: number
  runners: OneWayRunners
  /** Told before each PR-* run and revert mutant (the engine's VERIFYING progress): the action and its note. */
  onProgress?: (action: string, note: string) => Promise<void> | void
  /** Told the seam-deferral rows and decisions to record (the engine's noteSeamDeferrals). */
  onSeamDeferrals?: SeamDeferralSink
  /** Told the ONE_WAY_DOOR decision of a proven door, one line of at most 600 characters. */
  onDecision?: (decision: string) => Promise<void> | void
  /**
   * Told a refusal before the Fail is returned: `planFault` = no worker edit can fix it. The Fail
   * does not carry it, so the engine (#41) must read it here: a plan fault gets no gatefix pass
   * (swarm-engine.ts Stop.planFault).
   */
  onRefused?: (refusal: { code: string; detail: string; planFault: boolean }) => Promise<void> | void
}

/** A file's text at `base`, or null when absent there. */
function baseTextOf(gitOf: (args: readonly string[]) => GitResult, base: string, path: string): string | null {
  const out = gitOf(['show', `${base}:${path}`])
  return out.status === 0 ? out.stdout.toString('utf8') : null
}

function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

const abs = (worktree: string, path: string): string => join(worktree, ...path.split('/'))

/** The gate's git: the injected one, or support.ts git in the worktree. */
const gitIn = (facts: OneWayFacts): ((args: readonly string[]) => GitResult) => facts.runners.git ?? (args => git(facts.worktree, args))

/** The changed edit targets that need a proof (neutral ones dropped), each with its sites and own mutant tally. */
function oneWayFilesOf(facts: OneWayFacts): OneWayFile[] {
  const { worktree, base } = facts
  const gitOf = gitIn(facts)
  const files: OneWayFile[] = []
  for (const { path } of changedEditTargets(worktree, base, facts.editTargets)) {
    const after = readOrNull(abs(worktree, path))
    const sites = after !== null && classifyOneWayPath(path) === 'js' ? findMutationSites(addedLinesOfTargets(worktree, base, [path]), opaqueLinesOf(worktree, [path]), { extended: true }).length : 0
    const cls = classifyOneWayFile({ path, deleted: after === null, before: baseTextOf(gitOf, base, path) ?? '', after: after?.toString('utf8') ?? '', sites })
    if (cls === 'neutral') continue
    files.push({ path, cls, sites, mutants: facts.perFile[path] ?? { killed: 0, tested: 0, timedOut: 0 } })
  }
  return files
}

/** P0-3: every passing block / seam row of the worktree's verify/ledger.tsv pinning a changed file. */
function oneWayModels(worktree: string, changed: readonly string[]): OneWayModel[] {
  return oneWayModelRows((readVerifyLedger(worktree)?.rows ?? []).map(row => ({ ...row, pinned: pinnedFiles(row) })), changed)
}

/** FIX-LIVE-4b: the rows the task's declared seam defers and the files whose door waits with them. */
function doorDeferrals(facts: OneWayFacts, taskId: string): { rows: Set<string>; files: Map<string, DoorWait> } {
  const models = (readVerifyLedger(facts.worktree)?.rows ?? []).filter(row => row.kind === 'block' || row.kind === 'seam')
  if (models.length === 0) return { rows: new Set(), files: new Map() }
  const { own } = seamRowsOf({ plan: facts.plan, deferrals: facts.deferrals(), wave: facts.wave, task_id: taskId, edit_targets: facts.editTargets }, models)
  return doorDeferralsOf(models.map(row => ({ property_id: row.property_id, pinned: pinnedFiles(row) })), own, facts.editTargets)
}

/** P0-3: the strict audit of the touched .github files: warnings and `cswarm-waive:` lines (preexisting: the base has the line). */
function oneWayAudit(facts: OneWayFacts, changed: readonly string[]): OneWayAudit {
  const touched = changed.filter(path => devopsAuditKind(path) !== undefined)
  if (touched.length === 0) return { warnings: [], waivers: [] }
  const gitOf = gitIn(facts)
  const audit = auditDevopsFiles(facts.worktree, touched, { touched: true })
  const waivers = touched.flatMap(file => {
    const old = new Set((baseTextOf(gitOf, facts.base, file) ?? '').split('\n').map(text => text.trim()))
    return readFileSync(abs(facts.worktree, file), 'utf8')
      .split('\n')
      .flatMap((text, index) => (/cswarm-waive:/.test(text) ? [{ rule: /DEVOPS-\d\d/.exec(text)?.[0] ?? 'DEVOPS', file, line: index + 1, preexisting: old.has(text.trim()) }] : []))
  })
  return { warnings: audit.findings.filter(item => item.severity !== 'blocking').map(item => ({ rule: item.rule, file: item.file, line: item.line })), waivers }
}

/**
 * P0-3 fence: run `cmd` in the worktree; an edit target or tracked file it changed is restored
 * (`modified`), an untracked file it left is deleted (`removed`).
 */
async function fencedRun(facts: OneWayFacts, cmd: string, log: string, timeoutMs?: number): Promise<OneWayCommandResult & { modified: string[]; removed: string[] }> {
  const { worktree } = facts
  const gitOf = gitIn(facts)
  const status = (): Set<string> => new Set(gitOf(['status', '--porcelain', '-uall', '-z']).stdout.toString('utf8').split('\0').filter(line => line !== ''))
  const bytes = snapshotFiles(worktree, facts.editTargets)
  const before = status()
  const run = await facts.runners.run(cmd, log, timeoutMs)
  const modified = restoreFiles(worktree, bytes)
  const removed: string[] = []
  const checkout: string[] = []
  for (const line of status()) {
    const path = line.slice(3)
    if (before.has(line) || bytes.has(path)) continue
    if (line.startsWith('??')) {
      rmSync(abs(worktree, path), { force: true, recursive: true })
      removed.push(path)
    } else {
      checkout.push(path)
      modified.push(path)
    }
  }
  await facts.runners.checkout(checkout)
  return { exitCode: run.exitCode, timedOut: run.timedOut, modified, removed }
}

/**
 * P0-3: a revert mutant: `paths` restored to base (absent there: removed), then verify_cmd and
 * each task-owned PR-* (fenced) until one fails; the worker's bytes come back either way.
 */
async function oneWayRevert(facts: OneWayFacts, taskId: string, paths: readonly string[]): Promise<OneWayRevert> {
  await facts.onProgress?.(`one-way door: revert ${paths.join(', ')}`, `${taskId}: one-way revert`)
  const { worktree } = facts
  const gitOf = gitIn(facts)
  const snapshot = snapshotFiles(worktree, [...facts.editTargets, ...paths])
  try {
    for (const path of paths) {
      const file = abs(worktree, path)
      const old = gitOf(['show', `${facts.base}:${path}`])
      if (old.status !== 0) {
        rmSync(file, { force: true })
        continue
      }
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, old.stdout)
    }
    return await runRevertChecks(revertChecksOf(facts.verifyCmd, facts.proofs.own), (check, n) => fencedRun(facts, check.cmd, `${taskId}-oneway-revert-${n + 1}`, facts.revertTimeoutMs))
  } finally {
    restoreFiles(worktree, snapshot)
  }
}

/** P0-3: agent-lint on the task's final changed bytes; a finding counts on a file the task changed, or a missing spec literal. */
function oneWayLint(facts: OneWayFacts, changed: readonly string[]): OneWayLint[] {
  const gitOf = gitIn(facts)
  const read = (path: string): string => readOrNull(abs(facts.worktree, path))?.toString('utf8') ?? ''
  const files = changed.map(path => ({ path, before: baseTextOf(gitOf, facts.base, path) ?? '', after: read(path) }))
  const touched = new Set(files.filter(file => file.before !== file.after).map(file => file.path))
  return facts.runners.lint(files).filter(finding => finding.code === 'LINT_MISSING_SPEC_LITERAL' || touched.has(finding.file))
}

/**
 * The production lint runner: the in-loop agent-lint rules of `repoRoot`, spec literals from the
 * task's card. #41 must pass the engine's own large-file value as `allowLargeFile` (the one its
 * inline oneWayLint gives runAgentLint), not a constant.
 */
export function agentLintRunner(input: { repoRoot: string; worktree: string; specLiterals: readonly string[]; allowLargeFile: boolean; editSlices?: EditSlices }): OneWayRunners['lint'] {
  return files =>
    runAgentLint({
      repoRoot: input.repoRoot,
      cwd: input.worktree,
      changedFiles: [...files],
      specLiterals: [...input.specLiterals],
      allowLargeFile: input.allowLargeFile,
      rules: loadAgentLintRules(input.repoRoot).rules,
      ...(input.editSlices === undefined ? {} : { editSlices: input.editSlices }),
    })
}

export function oneWayGate<T extends GateTask = GateTask>(): Gate<T, OneWayFacts> {
  return {
    id: ONE_WAY_GATE_ID,
    applies: (_task, facts) => facts.oneWayDoor && facts.verificationDisabled !== true,
    async run({ task, facts }) {
      const taskId = task.task_id
      // FIX-LIVE-4b: a seam-deferred row never ran on this tree, so it proves nothing here.
      const waiting = doorDeferrals(facts, taskId)
      const files = oneWayFilesOf(facts)
      const paths = files.map(file => file.path)
      const verdict = await judgeOneWayDoor({
        files,
        waivers: facts.waivers,
        models: oneWayModels(facts.worktree, paths).filter(model => !waiting.rows.has(model.id)),
        verifyCmd: facts.verifyCmd,
        mode: facts.mode,
        testRunner: isTestRunnerCommand(facts.verifyCmd),
        audit: oneWayAudit(facts, paths),
        proofs: async () => {
          const runs: OneWayProofRun[] = []
          for (const proof of facts.proofs.own) {
            await facts.onProgress?.(`one-way door: ${proof.id}`, `${taskId}: one-way ${proof.id}`)
            runs.push({ id: proof.id, cmd: proof.cmd, ...(await fencedRun(facts, proof.cmd, `${taskId}-oneway-${proof.id}`)) })
          }
          return { runs, shared: facts.proofs.shared }
        },
        lint: () => oneWayLint(facts, files.filter(file => file.cls === 'non-js').map(file => file.path)),
        revert: revertPaths => oneWayRevert(facts, taskId, revertPaths),
        tests: facts.editTargets.filter(path => isTestFilePath(path)),
        deferred: [...waiting.files.keys()],
      })
      if (verdict.ok) {
        const records = doorDeferralRecords({ wave: facts.wave, taskId, waiting: waiting.files, deferred: verdict.deferred ?? [], earlier: facts.deferrals() })
        await noteSeamDeferrals(facts, records.rows, records.decisions)
        await facts.onDecision?.(gateLine(`ONE_WAY_DOOR ${taskId}: proven${verdict.notes.length === 0 ? '' : `; ${verdict.notes.join('; ')}`}`, 600))
        return pass()
      }
      await facts.onRefused?.({ code: verdict.code, detail: verdict.detail, planFault: verdict.planFault })
      return fail(verdict.code, gateLine(verdict.detail, 400), paths)
    },
  }
}

/**
 * FIX-LIVE-4b: the verify-models gate's `resolveDoors` (the engine's resolveDoorDeferrals): the
 * one-way doors deferred to this task resolve after its rows ran, recorded through `onSeamDeferrals`.
 */
export function oneWayDoorResolver(facts: { wave: number; taskId: string; worktree: string; deferrals: () => readonly SeamDeferral[]; onSeamDeferrals?: SeamDeferralSink }): NonNullable<VerifyModelsFacts['resolveDoors']> {
  return async (violated, ran, own): Promise<DoorFailure | undefined> => {
    const deferrals = facts.deferrals()
    if (!deferrals.some(item => item.status === 'DEFERRED' && item.deferred_to === facts.taskId && item.check.startsWith('one-way:'))) return undefined
    const out = resolveDoorDeferralRecords({ wave: facts.wave, taskId: facts.taskId, deferrals, rows: readVerifyLedger(facts.worktree)?.rows ?? [], pinned: pinnedFiles, violated, ran, own })
    await noteSeamDeferrals(facts, out.rows, out.decisions)
    return out.failed
  }
}
