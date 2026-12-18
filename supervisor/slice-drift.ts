// Cross-wave line-slice drift (FEAT-22 hardening). A later wave's `Monolith.ts:500-720` ref names
// lines at the commit its receipt was measured at. Once an earlier wave inserts 120 lines above
// them, the same numbers name different code. Before re-measuring at a wave boundary, every
// ranged read-only ref is carried from its receipt's commit to the staging head through
// `git diff -U0` hunk offsets. Each endpoint is mapped on its own: a surviving line moves by the
// net delta of every hunk above it; an endpoint inside a rewritten hunk lands on the first (start)
// or last (end) line of that hunk's replacement. A slice whose every line was deleted maps to
// start > end: it is reported `deleted` and dropped from the refs, never collapsed to a bogus
// one-line anchor. Pure apart from one git diff.
import { normalizeRepoPath } from '../shared/canonical'
import { git } from './support'

export type Hunk = { oldStart: number; oldCount: number; newStart: number; newCount: number }
export type DriftKind = 'unchanged' | 'shifted' | 'overlap' | 'deleted'
/** For `deleted`, start > end: `start` is the new line where the slice used to begin. */
export type Reanchored = { kind: DriftKind; start: number; end: number }
/** `to` is null when the slice was deleted outright and the ref was dropped. */
export type RefDrift = { from: string; to: string | null; kind: Exclude<DriftKind, 'unchanged'> }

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

/**
 * Where old line `line` lands, given the hunks (sorted, non-overlapping, as git emits them).
 * `side` picks the edge of a hunk that rewrites the line: its replacement's first line for a
 * slice start, its last line for a slice end (one before the replacement for a pure deletion).
 * A pure insertion after old line N (oldCount 0) moves every line after N.
 */
function mapLine(line: number, side: 'start' | 'end', hunks: readonly Hunk[]): { line: number; inHunk: boolean } {
  let delta = 0
  for (const hunk of hunks) {
    if (hunk.oldCount === 0) {
      if (hunk.oldStart < line) delta += hunk.newCount
      continue
    }
    const last = hunk.oldStart + hunk.oldCount - 1
    if (last < line) {
      delta += hunk.newCount - hunk.oldCount
      continue
    }
    if (hunk.oldStart > line) break
    const first = hunk.oldStart + delta
    return { line: side === 'start' ? first : first + hunk.newCount - 1, inHunk: true }
  }
  return { line: line + delta, inHunk: false }
}

/** True when some hunk rewrites a line of [start, end], or inserts between two of its lines. */
function touches(start: number, end: number, hunks: readonly Hunk[]): boolean {
  return hunks.some(hunk => (hunk.oldCount === 0 ? hunk.oldStart >= start && hunk.oldStart < end : hunk.oldStart <= end && hunk.oldStart + hunk.oldCount - 1 >= start))
}

/**
 * Carries the 1-based inclusive range [start, end] through `hunks` (old -> new), each endpoint on
 * its own. A pure insertion after line N sits between N and N+1: above the range when N < start,
 * inside when start <= N < end, below when N >= end.
 */
export function reanchorRange(start: number, end: number, hunks: readonly Hunk[]): Reanchored {
  const from = mapLine(start, 'start', hunks)
  const to = mapLine(end, 'end', hunks)
  const newStart = Math.max(1, from.line)
  const newEnd = to.line
  if (newEnd < newStart) return { kind: 'deleted', start: newStart, end: Math.max(0, newEnd) }
  if (!touches(start, end, hunks)) return newStart === start ? { kind: 'unchanged', start, end } : { kind: 'shifted', start: newStart, end: newEnd }
  return { kind: 'overlap', start: newStart, end: newEnd }
}

/** Undoes git's C-style quoting of a path (`"src/caf\303\251.ts"`); an unquoted path is returned as-is. */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw
  const bytes: number[] = []
  const body = raw.slice(1, -1)
  const escapes: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 }
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'))
      continue
    }
    const next = body[i + 1] ?? ''
    if (/[0-7]/.test(next)) {
      const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1))?.[0] ?? '0'
      bytes.push(Number.parseInt(octal, 8))
      i += octal.length
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0))
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** The path of a `--- a/<path>` / `+++ b/<path>` line, or undefined for /dev/null. */
function sidePath(line: string, prefix: '--- ' | '+++ '): string | undefined {
  // git appends a TAB after a name that holds a space, so patch(1) can tell where it ends.
  const raw = line.slice(prefix.length).replace(/\t$/, '')
  if (raw === '/dev/null') return undefined
  // reanchorRefs passes --src-prefix=a/ --dst-prefix=b/, so the prefix is always there.
  return unquoteGitPath(raw).slice(2)
}

/** Hunks per target path of a `git diff -U0` (deleted files keyed by their old path). */
export function hunksByPath(diff: string): Map<string, Hunk[]> {
  const out = new Map<string, Hunk[]>()
  let minus: string | undefined
  let current: string | undefined
  let chunk = ''
  const flush = () => {
    if (current !== undefined) out.set(current, parseHunks(chunk))
    current = undefined
    chunk = ''
  }
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      minus = undefined
    } else if (line.startsWith('--- ') && current === undefined && chunk === '') minus = sidePath(line, '--- ')
    else if (line.startsWith('+++ ') && current === undefined && chunk === '') current = sidePath(line, '+++ ') ?? minus
    else if (line.startsWith('@@')) chunk += `${line}\n`
  }
  flush()
  return out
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
 * v0.2 E7.8 (#68): when the diff cannot be read, `failed` says why and the refs come back as given:
 * they still name lines at `fromCommit`, so a caller must not bind them at `toCommit`.
 */
export function reanchorRefs(repoRoot: string, fromCommit: string, toCommit: string, refs: readonly string[]): { refs: string[]; drift: RefDrift[]; failed?: string } {
  if (fromCommit === toCommit) return { refs: [...refs], drift: [] }
  const ranged = refs.map(rangedRef)
  const files = [...new Set(ranged.filter((item): item is NonNullable<typeof item> => item !== undefined).map(item => item.path))]
  if (files.length === 0) return { refs: [...refs], drift: [] }
  // core.quotePath=false keeps non-ASCII names raw; `+++ b/<path>` is read rather than the
  // ambiguous `diff --git a/<x> b/<y>` header, which cannot be split when a path holds " b/".
  // Explicit a/ and b/ prefixes override diff.noprefix and diff.srcPrefix/dstPrefix in user config.
  const out = git(repoRoot, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', fromCommit, toCommit, '--', ...files])
  if (out.status !== 0) return { refs: [...refs], drift: [], failed: `git diff ${fromCommit.slice(0, 12)}..${toCommit.slice(0, 12)} exited ${out.status}${out.stderr === '' ? '' : `: ${out.stderr.split('\n')[0]}`}` }
  const hunksByFile = hunksByPath(out.stdout.toString('utf8'))
  const drift: RefDrift[] = []
  const next: string[] = []
  refs.forEach((ref, index) => {
    const item = ranged[index]
    const hunks = item === undefined ? undefined : hunksByFile.get(item.path)
    if (item === undefined || hunks === undefined || hunks.length === 0) {
      next.push(ref)
      return
    }
    const moved = reanchorRange(item.start, item.end, hunks)
    if (moved.kind === 'unchanged') {
      next.push(ref)
      return
    }
    // Every line of the slice is gone: drop the ref rather than hand a worker unrelated lines.
    const to = moved.kind === 'deleted' ? null : `${item.path}:${moved.start}-${moved.end}`
    drift.push({ from: ref, to, kind: moved.kind })
    if (to !== null) next.push(to)
  })
  return { refs: next, drift }
}
