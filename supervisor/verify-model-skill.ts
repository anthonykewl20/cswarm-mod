// v0.1.16 100x verification, the worker side: a Sonnet task that edits stateful code while
// verification is on is told, in its turn-1 task context (never the static system prompt:
// tier-prompts.ts stays byte-identical), to write a six-question block model of the code it
// changes, a seam model where blocks hand off, and the verify/ledger.tsv rows the engine syncs.
// A pure function of the task manifest, like the github-devops block, so measure-task can count
// the same bytes into the ADMIT receipt.
import { stripLineRange } from '../shared/schemas'
import type { TaskMode } from '../shared/schemas'
import { VERIFY_LEDGER_PATH, VERIFY_MODELS_DIR } from '../shared/verify-paths'
import { isTestFilePath } from './anti-slack'

/** The breakdown spec of the block's piece in a worker's measurement. */
export const VERIFY_MODELS_SPEC = '(verify-models)'

/** verify/ledger.tsv's header, as verify-ledger.ts writes it (a spec pins the two together). */
export const VERIFY_LEDGER_HEADER_LINE = ['property_id', 'kind', 'tier', 'status', 'covered_files', 'files_sha256', 'model_export', 'red_proven', 'mutants', 'updated_commit'].join('\t')

/** JavaScript / TypeScript sources a block model can import directly. */
const JS_SOURCE = /\.(?:[cm]?[jt]s|jsx|tsx)$/
/** Other languages' sources (a thin execFile JSON harness, or an honest sampled tier). */
const OTHER_SOURCE = /\.(?:py|go|rs|php|rb|java|kt|kts|cs|swift|scala|c|cc|cpp|cxx|h|hpp|ex|exs|erl|dart|lua)$/

/** One edit target is production code a model could cover (not a test, not a declaration file). */
export function isModelableSource(spec: string): boolean {
  const path = stripLineRange(spec)
  if (path.endsWith('.d.ts') || isTestFilePath(path) || path.startsWith(`${VERIFY_MODELS_DIR}/`)) return false
  return JS_SOURCE.test(path) || OTHER_SOURCE.test(path)
}

export const VERIFY_MODELS_BLOCK = [
  '<verify-models>',
  'Verification is on. If this task adds or changes stateful or invariant logic (state, transitions, balances, queues, retries, locks, status flags), prove it beside your edit targets; layout, copy and pure wiring need none.',
  `1. JS/TS/MJS/CJS: write ${VERIFY_MODELS_DIR}/<block>.model.mjs, a default export answering all six questions: state (initialStates), transitions (actions), preconditions (each action's precondition), postconditions (postcondition), invariants, liveness ({ <name>: { isGoal } }). targetExports [{ modulePath, symbols }] name the REAL production exports and every step calls them through bind(exports): a model that never calls the target is refused (SHADOW_MODEL_NO_TARGET_CALL). Where two blocks hand off, add a composed seam model (kind seam) with seam: { blocks, handoffInvariant }.`,
  '2. Other languages: a thin execFile JSON harness model, or an honest sampled tier: a kind test row whose model_export is test:anchor.',
  `3. Add or refresh one row per model in ${VERIFY_LEDGER_PATH} (tab-separated, this header):`,
  VERIFY_LEDGER_HEADER_LINE,
  `model_export is only ${VERIFY_MODELS_DIR}/<name>.model.mjs#<export>, static:workflow-audit or test:anchor. A new row: status never_run, tier unverified, files_sha256 -, red_proven false, mutants -, updated_commit -; the engine syncs them.`,
  '</verify-models>',
  '',
].join('\n')

/**
 * The block for one task ('' when it does not apply): a Sonnet task, not `wiring`, with at least
 * one production source among its edit targets. Whether verification is on is the caller's
 * check (measure-task counts the block whenever this answers it, the worst case).
 */
export function verifyModelBlockForTask(task: { tier: string; edit_targets: readonly string[]; task_mode?: TaskMode }): string {
  if (task.tier !== 'sonnet' || task.task_mode === 'wiring') return ''
  return task.edit_targets.some(isModelableSource) ? VERIFY_MODELS_BLOCK : ''
}
