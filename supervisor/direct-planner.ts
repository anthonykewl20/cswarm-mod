// The $0 direct single-wave planner (v0.1.14). A mission whose scope names one or two concrete
// repo files, with no open question, is one task: the supervisor builds that task itself, measures
// it deterministically (the 1-hop local imports of the files become read_only_refs), and, when it
// is ADMITted under the Sonnet budget, the engine plans it with plan_waves without paying for an
// Opus orchestrator. Everything after planning (worktree isolation, the SpawnGate, the post-worker
// gate, the proof ledger and the 0-history Opus reviewer) is unchanged.
//
// It never guesses: a directory, a glob, more than two files, a mission without an automated test
// proof to verify with, or a MUST_SPLIT measurement all fall back to the orchestrator.
import { normalizeRepoPath } from '../shared/canonical'
import { isGenericPlaceholder } from '../shared/schemas'
import type { MissionPacket, TaskMode } from '../shared/schemas'
import { isTestFilePath } from './anti-slack'
import { git } from './support'

export const DIRECT_PLANNER_MAX_FILES = 2
export const DIRECT_TASK_ID = 'T-01'
export const DIRECT_PLANNER_DECISION = 'direct_planner: 1-wave ADMIT without opus_orchestrator'
const TITLE_MAX = 90
const CONTRACT_MAX = 3_000

export type DirectPlanVerdict = { ok: true; task: Record<string, unknown>; mode: TaskMode; measured: number } | { ok: false; reason: string }

/** Measures one candidate at the staging head (the engine's measure: ADMIT with receipt_hash, or MUST_SPLIT). */
export type DirectMeasure = (candidate: Record<string, unknown>) => Promise<{ verdict: string; measured_initial: number; receipt_hash?: string; unlisted_imports?: readonly { path: string }[] }>

/** Explicit bug / regression wording in the goal or a constraint. */
const BUG_WORDS = /\b(?:bug ?fix(?:es)?|bugs?|regressions?|defects?|crash(?:es)?)\b/i

const oneLine = (text: string): string => text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`)

/**
 * The mission's scope as one or two concrete files, or why it is not: each entry canonical, no glob
 * or line range, and at `commit` either a file (blob) or absent (a greenfield file the task creates),
 * never a directory.
 */
export function directScopeFiles(repoRoot: string, mission: Pick<MissionPacket, 'scope' | 'open_questions'>, commit: string): { ok: true; files: string[] } | { ok: false; reason: string } {
  if (mission.open_questions.length > 0) return { ok: false, reason: 'open questions remain' }
  if (mission.scope.length === 0) return { ok: false, reason: 'the scope is empty' }
  if (mission.scope.length > DIRECT_PLANNER_MAX_FILES) return { ok: false, reason: `the scope lists ${mission.scope.length} entries (more than ${DIRECT_PLANNER_MAX_FILES})` }
  const files: string[] = []
  for (const spec of mission.scope) {
    if (/[*?[\]{}]/.test(spec) || spec.endsWith('/')) return { ok: false, reason: `${spec} is a glob or a directory` }
    const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
    if (!parsed.ok || parsed.filePath === '.' || parsed.filePath === '') return { ok: false, reason: `${spec} is not a concrete repo path` }
    const type = git(repoRoot, ['cat-file', '-t', `${commit}:${parsed.filePath}`])
    const kind = type.status === 0 ? type.stdout.toString('utf8').trim() : 'missing'
    if (kind !== 'blob' && kind !== 'missing') return { ok: false, reason: `${parsed.filePath} is a directory` }
    // A path git does not have may still be an untracked directory on disk.
    if (kind === 'missing' && git(repoRoot, ['ls-files', '--others', '--', `${parsed.filePath}/`]).stdout.toString('utf8').trim() !== '') return { ok: false, reason: `${parsed.filePath} is a directory` }
    files.push(parsed.filePath)
  }
  return { ok: true, files: [...new Set(files)] }
}

/** 'bugfix' when the brief explicitly targets a bug or regression and a scope file is a test to pair with it; else 'feature'. */
export function inferTaskMode(mission: Pick<MissionPacket, 'goal' | 'constraints'>, files: readonly string[]): TaskMode {
  const bug = BUG_WORDS.test(mission.goal) || mission.constraints.some(item => BUG_WORDS.test(item))
  return bug && files.some(isTestFilePath) ? 'bugfix' : 'feature'
}

/** The single task of a direct plan, before measurement. */
export function directCandidate(mission: MissionPacket, files: readonly string[], mode: TaskMode, verifyCmd: string, refs: readonly string[] = []): Record<string, unknown> {
  const goal = oneLine(mission.goal)
  const title = cut(goal.length >= 5 ? goal : `Implement ${goal}`, TITLE_MAX)
  const contract = cut(
    oneLine(
      [
        mission.goal,
        mission.acceptance.length === 0 ? '' : `Acceptance: ${mission.acceptance.join('; ')}.`,
        mission.constraints.length === 0 ? '' : `Constraints: ${mission.constraints.join('; ')}.`,
        `Non-goals: ${mission.non_goals.join('; ')}.`,
      ].join(' '),
    ),
    CONTRACT_MAX,
  )
  const anchor = mission.outcome_anchor
  return {
    task_id: DIRECT_TASK_ID,
    title,
    tier: 'sonnet',
    read_only_refs: [...refs],
    edit_targets: [...files],
    contract: isGenericPlaceholder(contract) ? `Implement: ${contract}` : contract,
    verify_cmd: verifyCmd,
    depends_on: [],
    satisfies_outcomes: anchor.must_be_true.map(item => item.id),
    produces_proofs: anchor.proof_contract.map(item => item.id),
    task_mode: mode,
  }
}

/**
 * The direct plan of a mission, or why the orchestrator must plan it. Measures at most twice (the
 * files alone, then with their 1-hop local imports as read_only_refs); 0 model tokens.
 */
export async function directPlanTask(input: { repoRoot: string; mission: MissionPacket; commit: string; measure: DirectMeasure }): Promise<DirectPlanVerdict> {
  const scope = directScopeFiles(input.repoRoot, input.mission, input.commit)
  if (!scope.ok) return scope
  const verify = input.mission.outcome_anchor.proof_contract.find(proof => proof.type === 'automated_test' && proof.cmd.trim() !== '')
  if (verify === undefined) return { ok: false, reason: 'no automated_test proof to verify with' }
  const mode = inferTaskMode(input.mission, scope.files)
  const first = directCandidate(input.mission, scope.files, mode, verify.cmd)
  const bare = await input.measure(first)
  if (bare.verdict !== 'ADMIT' || typeof bare.receipt_hash !== 'string') return { ok: false, reason: `measure_task says ${bare.verdict} (${bare.measured_initial} tokens)` }
  const refs = [...new Set((bare.unlisted_imports ?? []).map(item => item.path))].filter(path => !scope.files.includes(path)).sort()
  if (refs.length === 0) return { ok: true, task: { ...first, receipt_hash: bare.receipt_hash }, mode, measured: bare.measured_initial }
  const withRefs = directCandidate(input.mission, scope.files, mode, verify.cmd, refs)
  const full = await input.measure(withRefs)
  if (full.verdict !== 'ADMIT' || typeof full.receipt_hash !== 'string') return { ok: false, reason: `measure_task says ${full.verdict} with the 1-hop imports (${full.measured_initial} tokens)` }
  return { ok: true, task: { ...withRefs, receipt_hash: full.receipt_hash }, mode, measured: full.measured_initial }
}
