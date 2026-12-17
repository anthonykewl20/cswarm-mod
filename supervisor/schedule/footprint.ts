// v0.2 E5.2 (#47) · conflict footprints for the scheduler (design §3.7, audit engine M11).
//
// A task's footprint is what it may change at merge: its edit targets, its declared generated files,
// and the verify outputs those edits drag in: every verify/ledger.tsv row that pins one of the files
// it writes (the row is re-synced, so two such tasks write the same ledger line) and that row's
// verify/models/*.model.mjs file. Plan-waves' rules (supervisor/plan-waves.ts `tasksConflict`) still
// decide the file overlaps: write/write, write/read, and exclusive resources.
//
// The DAG ready-set (./dag.ts) compares footprint keys as exact strings, so `footprintKeys` encodes the
// pairwise conflict relation as keys: two tasks share a key exactly when `footprintsConflict` holds.
// Readers of a file get a key per reader (shared only with that file's writers), so two tasks that
// merely read the same file never block each other.
//
// Pure: no fs, no git, no clock. The ledger rows are passed in; the order of the tasks given is kept.

import { compareCodeUnits } from '../../shared/schemas'
import { fileFootprint, tasksConflict } from '../plan-waves'
import type { Footprint, FootprintFields } from '../plan-waves'
import { pinnedFiles, rowModelFile } from '../verify-ledger'
import type { VerifyRow } from '../verify-ledger'

/** A task as the footprint needs it: its packet paths, exclusive resources and declared generated files. */
export type FootprintTask = FootprintFields & { task_id: string; generated_files?: readonly string[] }

/** The ledger columns the footprint reads. */
export type FootprintLedgerRow = Pick<VerifyRow, 'property_id' | 'covered_files' | 'model_export'>

/** Plan-waves' footprint with the verify outputs folded into `edits`, plus the ledger rows the task re-syncs. */
export type TaskFootprint = Footprint & { rows: Set<string> }

/**
 * The task's full footprint against `rows`. Writes are its edit targets and generated files; every
 * row pinning a written file is touched, and its model file becomes a write too (repeated until no
 * new row is reached, since a model file may be pinned by another row).
 */
export function taskFootprint(task: FootprintTask, rows: readonly FootprintLedgerRow[]): TaskFootprint {
  const base = fileFootprint(task)
  const edits = new Set([...base.edits, ...(task.generated_files ?? [])])
  const touched = new Set<string>()
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows) {
      if (touched.has(row.property_id) || !pinnedFiles(row).some(file => edits.has(file))) continue
      touched.add(row.property_id)
      grew = true
      // The re-sync rewrites the row and may rewrite its model; the covered code is not an output.
      const model = rowModelFile(row)
      if (model !== undefined) edits.add(model)
    }
  }
  return { ...base, edits, rows: touched }
}

/** u and v may not run together: plan-waves' file rules over the widened writes, or a shared ledger row. */
export function footprintsConflict(u: TaskFootprint, v: TaskFootprint): boolean {
  if (tasksConflict(u, v)) return true
  for (const row of u.rows) if (v.rows.has(row)) return true
  return false
}

const key = (...parts: string[]): string => JSON.stringify(parts)

/**
 * The DAG footprint keys of every task (dag.ts `DagTask.footprint`), keyed by task id in the order
 * given. Two tasks share a key exactly when their footprints conflict:
 * - `file`: every task writing or exclusively claiming the path (plan-waves compares both in one namespace);
 * - `read`: one key per (path, reader), held by the reader and by every task writing that path;
 * - `row`: every task re-syncing that ledger row.
 * Sorted, deduplicated. O(total footprint size + writers x readers per path).
 */
export function footprintKeys(tasks: readonly FootprintTask[], rows: readonly FootprintLedgerRow[]): Map<string, string[]> {
  const footprints = tasks.map(task => ({ id: task.task_id, footprint: taskFootprint(task, rows) }))
  const writers = new Map<string, string[]>()
  for (const { id, footprint } of footprints) {
    for (const file of footprint.edits) {
      const ids = writers.get(file)
      if (ids === undefined) writers.set(file, [id])
      else ids.push(id)
    }
  }
  const keys = new Map<string, Set<string>>(footprints.map(({ id }) => [id, new Set<string>()]))
  for (const { id, footprint } of footprints) {
    const own = keys.get(id) as Set<string>
    for (const file of footprint.edits) own.add(key('file', file))
    for (const resource of footprint.exclusive) own.add(key('file', resource))
    for (const row of footprint.rows) own.add(key('row', row))
    for (const file of footprint.reads) {
      const readKey = key('read', file, id)
      own.add(readKey)
      for (const writer of writers.get(file) ?? []) keys.get(writer)?.add(readKey)
    }
  }
  return new Map([...keys].map(([id, set]) => [id, [...set].sort(compareCodeUnits)]))
}
