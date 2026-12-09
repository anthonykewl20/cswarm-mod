// Cross-wave line-slice drift (FEAT-22 hardening). A later wave's `Monolith.ts:500-720` ref names
// lines at the commit its receipt was measured at. Once an earlier wave inserts 120 lines above
// them, the same numbers name different code. Before re-measuring at a wave boundary, every
// ranged read-only ref is carried from its receipt's commit to the staging head through
// `git diff -U0` hunk offsets: shifted when only lines above moved, widened over an edit inside
// the range, collapsed to its new anchor when the range was deleted. Pure apart from one git diff.
import { normalizeRepoPath } from '../shared/canonical'
import { git } from './support'

export type Hunk = { oldStart: number; oldCount: number; newStart: number; newCount: number }
export type DriftKind = 'unchanged' | 'shifted' | 'overlap' | 'deleted'
export type Reanchored = { kind: DriftKind; start: number; end: number }
export type RefDrift = { from: string; to: string; kind: Exclude<DriftKind, 'unchanged'> }

/** `@@ -a,b +c,d @@` headers of a `git diff -U0` for one file, in order. */
export function parseHunks(diff: string): Hunk[] {
  const out: Hunk[] = []
  for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    out.push({
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
    })
  }
  return out
}

/** Old lines a hunk replaces: [first, last], or undefined for a pure insertion (oldCount 0). */
function oldSpan(hunk: Hunk): [number, number] | undefined {
  return hunk.oldCount === 0 ? undefined : [hunk.oldStart, hunk.oldStart + hunk.oldCount - 1]
}

/**
 * Carries the 1-based inclusive range [start, end] through `hunks` (old -> new). A pure insertion
 * after line N sits between N and N+1: above the range when N < start, inside when
 * start <= N < end.
 */
export function reanchorRange(start: number, end: number, hunks: readonly Hunk[]): Reanchored {
  let before = 0
  let inside = 0
  let touched = false
  let deletedLines = 0
  let firstNew: number | undefined
  for (const hunk of hunks) {
    const delta = hunk.newCount - hunk.oldCount
    const span = oldSpan(hunk)
    if (span === undefined) {
      // Insertion after old line `oldStart`.
      if (hunk.oldStart < start) before += delta
      else if (hunk.oldStart < end) {
        inside += delta
        touched = true
      }
      continue
    }
    const [first, last] = span
    if (last < start) {
      before += delta
      continue
    }
    if (first > end) continue
    touched = true
    // Lines of the range this hunk rewrites, and where the range's start lands when the hunk covers it.
    deletedLines += Math.min(last, end) - Math.max(first, start) + 1
    if (first <= start) firstNew ??= hunk.newStart
    inside += delta
  }
  if (!touched) return before === 0 ? { kind: 'unchanged', start, end } : { kind: 'shifted', start: start + before, end: end + before }
  const newStart = firstNew !== undefined ? Math.max(1, Math.min(firstNew, start + before)) : start + before
  const newEnd = end + before + inside
  if (deletedLines >= end - start + 1 && end - start + 1 + inside <= 0) return { kind: 'deleted', start: Math.max(1, newStart), end: Math.max(1, newStart) }
  return { kind: 'overlap', start: Math.max(1, newStart), end: Math.max(Math.max(1, newStart), newEnd) }
}

/** `path:start-end` -> parts, or undefined for an unranged ref. */
function rangedRef(ref: string): { path: string; start: number; end: number } | undefined {
  const match = /^(.*):(\d+)-(\d+)$/.exec(ref)
  if (match === null) return undefined
  const parsed = normalizeRepoPath(match[1] as string, { allowLineRange: false, allowGlobs: false })
  if (!parsed.ok) return undefined
  return { path: parsed.filePath, start: Number(match[2]), end: Number(match[3]) }
}

/**
 * Re-anchors every ranged ref from `fromCommit` to `toCommit`. Unranged refs and files the two
 * commits agree on come back unchanged; `drift` lists each ref that moved and how.
 */
export function reanchorRefs(repoRoot: string, fromCommit: string, toCommit: string, refs: readonly string[]): { refs: string[]; drift: RefDrift[] } {
  if (fromCommit === toCommit) return { refs: [...refs], drift: [] }
  const ranged = refs.map(rangedRef)
  const files = [...new Set(ranged.filter((item): item is NonNullable<typeof item> => item !== undefined).map(item => item.path))]
  if (files.length === 0) return { refs: [...refs], drift: [] }
  const hunksByFile = new Map<string, Hunk[]>()
  const out = git(repoRoot, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', fromCommit, toCommit, '--', ...files])
  if (out.status !== 0) return { refs: [...refs], drift: [] }
  let current: string | undefined
  let chunk = ''
  const flush = () => {
    if (current !== undefined) hunksByFile.set(current, parseHunks(chunk))
  }
  for (const line of out.stdout.toString('utf8').split('\n')) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
    if (header !== null) {
      flush()
      current = header[2] as string
      chunk = ''
      continue
    }
    if (line.startsWith('@@')) chunk += `${line}\n`
  }
  flush()
  const drift: RefDrift[] = []
  const next = refs.map((ref, index) => {
    const item = ranged[index]
    if (item === undefined) return ref
    const hunks = hunksByFile.get(item.path)
    if (hunks === undefined || hunks.length === 0) return ref
    const moved = reanchorRange(item.start, item.end, hunks)
    if (moved.kind === 'unchanged') return ref
    const to = `${item.path}:${moved.start}-${moved.end}`
    drift.push({ from: ref, to, kind: moved.kind })
    return to
  })
  return { refs: next, drift }
}
