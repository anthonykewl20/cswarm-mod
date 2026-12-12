// FIX-LIVE-4: seam-scoped deferral (pure, 0 tokens).
//
// A later-wave task whose spec_card.seam_contract.upstream_files names a file an earlier task edits
// is that task's declared consumer: a breaking upstream change is planned upstream first, consumer
// second. A check over the consumer's files (a verify-ledger row, the base-regression replay, a
// PR-* command) cannot hold on the upstream task's tree alone, so it is DEFERRED to the consumer's
// wave and run there, never skipped. Only a declared seam_contract defers; without one nothing changes.

import { normalizeRepoPath } from '../shared/canonical'
import { isVerifyOutputPath } from '../shared/verify-paths'

export type SeamPlanTask = {
  task_id: string
  wave: number
  edit_targets: readonly string[]
  spec_card?: { seam_contract?: { upstream_files?: readonly string[]; invariant?: string } } | undefined
}

/** One declared consumer of `task`: its wave, its files (verify outputs and `task`'s own files left out), the seam files. */
export type SeamDownstream = { task_id: string; wave: number; files: string[]; upstream: string[] }

const pathOf = (ref: string): string => {
  const parsed = normalizeRepoPath(ref, { allowLineRange: true, allowGlobs: false })
  return parsed.ok ? parsed.filePath : ref.replace(/:\d+(?:-\d+)?$/, '')
}
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const uniqSorted = (items: Iterable<string>): string[] => [...new Set(items)].sort(byText)

/** The later-wave tasks whose declared seam_contract.upstream_files meet `task`'s edit_targets. */
export function seamDownstreamOf(plan: readonly SeamPlanTask[], task: SeamPlanTask): SeamDownstream[] {
  const own = new Set(task.edit_targets.map(pathOf))
  const out: SeamDownstream[] = []
  for (const other of plan) {
    if (other.task_id === task.task_id || other.wave <= task.wave) continue
    const upstream = uniqSorted((other.spec_card?.seam_contract?.upstream_files ?? []).map(pathOf)).filter(file => own.has(file))
    if (upstream.length === 0) continue
    const files = uniqSorted(other.edit_targets.map(pathOf)).filter(file => !isVerifyOutputPath(file) && !own.has(file))
    if (files.length > 0) out.push({ task_id: other.task_id, wave: other.wave, files, upstream })
  }
  return out.sort((a, b) => a.wave - b.wave || byText(a.task_id, b.task_id))
}

/** The files whose checks `task`'s gates defer: the union of its declared consumers' files. */
export function seamDeferredFiles(plan: readonly SeamPlanTask[], task: SeamPlanTask): string[] {
  return uniqSorted(seamDownstreamOf(plan, task).flatMap(item => item.files))
}

/** Where a check over `covered` goes when `task` runs: its latest consumer touching those files, or undefined (run now). */
export function rowSeamDeferral(plan: readonly SeamPlanTask[], task: SeamPlanTask, covered: readonly string[]): { task_id: string; wave: number; upstream: string[] } | undefined {
  const set = new Set(covered.map(pathOf))
  const hit = seamDownstreamOf(plan, task).filter(item => item.files.some(file => set.has(file)))
  const last = hit[hit.length - 1]
  return last === undefined ? undefined : { task_id: last.task_id, wave: last.wave, upstream: last.upstream }
}

/**
 * The wave checks of wave `wave` that wait: every task of waves 1..wave with a declared consumer
 * after `wave`. Undefined: nothing waits. Otherwise the latest consumer wave (where the deferred
 * wave checks run), the consumers' files, and the upstream tasks.
 */
export function waveSeamTargets(plan: readonly SeamPlanTask[], wave: number): { wave: number; files: string[]; tasks: string[] } | undefined {
  let target = 0
  const files: string[] = []
  const tasks: string[] = []
  for (const task of plan) {
    if (task.wave > wave) continue
    const later = seamDownstreamOf(plan, task).filter(item => item.wave > wave)
    if (later.length === 0) continue
    tasks.push(task.task_id)
    for (const item of later) {
      target = Math.max(target, item.wave)
      files.push(...item.files)
    }
  }
  return target === 0 ? undefined : { wave: target, files: uniqSorted(files), tasks: uniqSorted(tasks) }
}
