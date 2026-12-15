// v0.1.18 (billing run): who owns a failing test (pure, 0 tokens).
//
// A worker's verify_cmd often runs more tests than its own: the mission's whole filter. A test that
// fails there may be
//   - its own: a file in its edit_targets (its work);
//   - downstream: a file a task that builds on it (depends_on, transitively) edits. The plan gave the
//     new expectation to that later task, but this task's change is what flips it, so this task
//     cannot pass on its own tree. Such an existing test file is handed to this task ("hoisted") when
//     no task outside its dependents edits it;
//   - foreign: a file a task that does not build on it edits (a sibling, or an earlier task);
//   - outside: a file no task may edit. Either the change regresses it, or the mission's scope lacks it.
// The worker is told which is which after a failing run_verify, so it never spends turns on a file
// it cannot edit, and names a needed out-of-scope file with report_blocker kind out_of_scope.

import { normalizeRepoPath } from '../shared/canonical'
import { isTestFilePath } from './anti-slack'

export type OwnershipTask = { task_id: string; edit_targets: readonly string[]; read_only_refs?: readonly string[]; depends_on?: readonly string[] }

/** What a worker needs to place a failing test: its own files and every other planned task's. */
export type TestOwnership = {
  task_id: string
  own: string[]
  others: { task_id: string; files: string[]; downstream: boolean }[]
  /** Files a task that does not build on `task_id` reads: a hoist never takes one (that task may run beside it). */
  read_by_others?: string[]
  /** The mission allows breaking test edits, so a downstream test this change flips can be handed over. */
  hoist_allowed?: boolean
}

export type FailingOwner = { name: string; file: string; owner: string }

export type FailingSplit = {
  own: string[]
  downstream: FailingOwner[]
  foreign: FailingOwner[]
  outside: string[]
}

const pathOf = (ref: string): string => {
  const parsed = normalizeRepoPath(ref, { allowLineRange: true, allowGlobs: false })
  return parsed.ok ? parsed.filePath : ref.replace(/:\d+(?:-\d+)?$/, '')
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** The ids of every task that depends on `taskId`, directly or through others. */
export function dependentsOf(plan: readonly OwnershipTask[], taskId: string): Set<string> {
  const out = new Set<string>()
  let grew = true
  while (grew) {
    grew = false
    for (const task of plan) {
      if (task.task_id === taskId || out.has(task.task_id)) continue
      if ((task.depends_on ?? []).some(dep => dep === taskId || out.has(dep))) {
        out.add(task.task_id)
        grew = true
      }
    }
  }
  return out
}

/** `taskId`'s view of the plan: its own edit targets, and each other task's with whether it builds on `taskId`. */
export function testOwnershipOf(plan: readonly OwnershipTask[], taskId: string, ownTargets: readonly string[], options: { hoistAllowed?: boolean } = {}): TestOwnership {
  const downstream = dependentsOf(plan, taskId)
  const others = plan
    .filter(task => task.task_id !== taskId && task.edit_targets.length > 0)
    .map(task => ({ task_id: task.task_id, files: [...new Set(task.edit_targets.map(pathOf))].sort(byText), downstream: downstream.has(task.task_id) }))
    .sort((a, b) => byText(a.task_id, b.task_id))
  const readers = plan.filter(task => task.task_id !== taskId && !downstream.has(task.task_id)).flatMap(task => (task.read_only_refs ?? []).map(pathOf))
  return {
    task_id: taskId,
    own: [...new Set(ownTargets.map(pathOf))].sort(byText),
    others,
    ...(readers.length === 0 ? {} : { read_by_others: [...new Set(readers)].sort(byText) }),
    ...(options.hoistAllowed === undefined ? {} : { hoist_allowed: options.hoistAllowed }),
  }
}

const baseName = (path: string): string => path.split(/[\\/]/).pop() ?? path
const stemOf = (path: string): string => baseName(path).replace(/\.[^.]+$/, '')

/**
 * Does a failing test `name` (a runner's file path, relative to wherever the command ran, or a PHP
 * class's short name) refer to repo file `file`? The same path, a path suffix, or the same stem.
 */
export function testNameMatchesFile(name: string, file: string): boolean {
  const clean = name.replace(/\\/g, '/').replace(/^file:\/\//, '').replace(/^\.\//, '')
  // A path relative to a subdirectory the command ran in (`cd backend && ...`), or an absolute one.
  if (clean === file || file.endsWith(`/${clean}`) || clean.endsWith(`/${file}`)) return true
  return stemOf(clean) !== '' && stemOf(clean) === stemOf(file)
}

/** Places each failing test name: own first, then a downstream owner, then any other owner, else outside. */
export function splitFailingTests(names: readonly string[], ownership: TestOwnership): FailingSplit {
  const split: FailingSplit = { own: [], downstream: [], foreign: [], outside: [] }
  for (const name of names) {
    if (ownership.own.some(file => testNameMatchesFile(name, file))) {
      split.own.push(name)
      continue
    }
    const hits = ownership.others.flatMap(other => other.files.filter(file => testNameMatchesFile(name, file)).map(file => ({ name, file, owner: other.task_id, downstream: other.downstream })))
    const down = hits.find(hit => hit.downstream)
    const hit = down ?? hits[0]
    if (hit === undefined) split.outside.push(name)
    else (down !== undefined ? split.downstream : split.foreign).push({ name, file: hit.file, owner: hit.owner })
  }
  return split
}

/**
 * The downstream-owned failing test files this task may take over: an existing test file (per
 * `exists`) that only its dependents edit and no other task reads, so no task running beside or
 * before it touches the file.
 */
export function hoistableTestFiles(split: FailingSplit, ownership: TestOwnership, exists: (file: string) => boolean): FailingOwner[] {
  const out = new Map<string, FailingOwner>()
  const readers = new Set(ownership.read_by_others ?? [])
  for (const item of split.downstream) {
    if (out.has(item.file) || readers.has(item.file) || !isTestFilePath(item.file) || !exists(item.file)) continue
    const owners = ownership.others.filter(other => other.files.includes(item.file))
    if (owners.length > 0 && owners.every(other => other.downstream)) out.set(item.file, item)
  }
  return [...out.values()].sort((a, b) => byText(a.file, b.file))
}

const list = (items: readonly string[]): string => [...new Set(items)].join(', ')

/**
 * The note a failing run_verify answer carries when some failing tests are not the worker's own.
 * '' when every failing test is its own, or none could be named.
 */
export function failingOwnershipNote(split: FailingSplit, hoistAllowed = true): string {
  const lines: string[] = []
  if (split.downstream.length > 0) {
    const owned = list(split.downstream.map(item => `${item.file} (${item.owner})`))
    lines.push(
      hoistAllowed
        ? `NOT_YOUR_FILE: ${owned} fail(s). A task that builds on yours edits that file later; you cannot edit it now. Make your own tests pass first. If only these still fail because your change flips what they assert, return your JSON packet with status FAILED and notes "downstream: <file>": the supervisor then hands you that file for one short pass to update exactly those assertions.`
        : `NOT_YOUR_FILE: ${owned} fail(s). A task that builds on yours edits that file later, and this mission does not allow breaking existing tests: keep them passing by fixing your own code. If the mission really changes what they assert, report_blocker kind contradictory_spec naming the file.`,
    )
  }
  if (split.foreign.length > 0) {
    lines.push(
      `NOT_YOUR_FILE: ${list(split.foreign.map(item => `${item.file} (${item.owner})`))} fail(s) and belong to a task that does not build on yours: your change most likely regresses them. Fix your own code; if the mission really changes what they assert, report_blocker kind contradictory_spec naming the file.`,
    )
  }
  if (split.outside.length > 0) {
    lines.push(
      `OUTSIDE_SCOPE: ${list(split.outside)} fail(s) and no task may edit that file. Keep it passing by fixing your own code. If the fix needs a file outside your edit_targets (a filter, an allowlist, a config the behaviour passes through), or the mission changes what that test asserts, stop now: report_blocker kind out_of_scope with requested_paths naming the file(s).`,
    )
  }
  return lines.join('\n')
}
