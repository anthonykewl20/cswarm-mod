// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// v0.1.17 monolith slices: a task that edits a few methods of an 80k-token file names the line
// windows it edits (`edit_slices`), so measure-task charges those windows (padded) instead of the
// whole file, the worker reads and edits inside them, and agent-lint checks every hunk against them
// in base-commit coordinates. Also the one polyglot test-path rule every gate shares.
import { normalizeRepoPath } from './canonical'

export type EditSlice = { start_line: number; end_line: number; label?: string }
export type EditSlices = Record<string, EditSlice[]>
/** A closed 1-based line interval. */
export type LineRange = [number, number]

/** Lines measure-task and the worker's turn 1 add on each side of a slice. */
export const EDIT_SLICE_PAD_LINES = 40
/** Lines agent-lint allows around a slice (base coordinates) before LINT_EDIT_OUTSIDE_SLICE. */
export const EDIT_SLICE_LINT_PAD_LINES = 60
/** The top-of-file header (namespace, use/import block) a sliced edit may always touch. */
export const EDIT_SLICE_HEADER_LINES = 120
/** The edit-growth margin charged once per sliced file. */
export const EDIT_SLICE_GROWTH_MARGIN_TOKENS = 2_000
/** Net added non-test lines a sliced monolith edit may add without LINT_GOD_FILE_GROWTH. */
export const EDIT_SLICE_GROWTH_EXEMPT_LINES = 150
/** The most lines one read_slice of a sliced monolith may return. */
export const READ_SLICE_MAX_LINES = 300
/** Files above this many estimated tokens get a Symbol & Slice Map. */
export const MONOLITH_INDEX_TOKENS = 20_000
export const MONOLITH_INDEX_BYTES = 60_000
/** Above this, a file is a monolith: it must be sliced, and whole reads of it are refused. */
export const MONOLITH_SLICE_TOKENS = 30_000
/** The EOF window an append-only test edit names: the last this-many lines. */
export const EOF_WINDOW_LINES = 60
export const EDIT_SLICES_MAX_PER_FILE = 12
export const EDIT_SLICE_LABEL_MAX_CHARS = 80

/** The pessimistic token estimate every $0 gate shares: ceil(bytes / 2). */
export function estimateTokensOfBytes(bytes: number): number {
  return Math.ceil(bytes / 2)
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isLine = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

/**
 * Shape errors of an `edit_slices` value (`$`-rooted under `path`): an object of canonical repo
 * file paths to 1..12 slices `{ start_line >= 1, end_line >= start_line, label? }`. When
 * `editTargets` is given every key must be one of them.
 */
export function editSlicesErrors(value: unknown, path: string, editTargets?: readonly string[]): string[] {
  const errors: string[] = []
  if (!isRecord(value)) return [`${path}: expected an object of file path -> [{ start_line, end_line, label? }]`]
  const keys = Object.keys(value)
  if (keys.length === 0) errors.push(`${path}: must name at least one file (omit edit_slices otherwise)`)
  for (const key of keys) {
    const at = `${path}[${JSON.stringify(key)}]`
    const parsed = normalizeRepoPath(key, { allowLineRange: false, allowGlobs: false })
    if (!parsed.ok) errors.push(`${at}: ${parsed.error}`)
    else if (parsed.filePath !== key) errors.push(`${at}: use the canonical path ${JSON.stringify(parsed.filePath)}`)
    else if (editTargets !== undefined && !editTargets.includes(key)) errors.push(`${at}: not one of edit_targets; slice only files the task edits`)
    const list = value[key]
    if (!Array.isArray(list) || list.length === 0) {
      errors.push(`${at}: expected a non-empty array of { start_line, end_line, label? }`)
      continue
    }
    if (list.length > EDIT_SLICES_MAX_PER_FILE) errors.push(`${at}: at most ${EDIT_SLICES_MAX_PER_FILE} slices per file`)
    list.forEach((item, index) => {
      const p = `${at}[${index}]`
      if (!isRecord(item)) return errors.push(`${p}: expected { start_line, end_line, label? }`)
      for (const name of Object.keys(item)) if (name !== 'start_line' && name !== 'end_line' && name !== 'label') errors.push(`${p}.${name}: unknown field`)
      if (!isLine(item.start_line)) errors.push(`${p}.start_line: expected an integer >= 1`)
      if (!isLine(item.end_line)) errors.push(`${p}.end_line: expected an integer >= 1`)
      if (isLine(item.start_line) && isLine(item.end_line) && item.end_line < item.start_line) errors.push(`${p}: end_line ${item.end_line} is before start_line ${item.start_line}`)
      if (item.label !== undefined && (typeof item.label !== 'string' || item.label.trim() === '' || item.label.length > EDIT_SLICE_LABEL_MAX_CHARS || /[\x00-\x1f\x7f]/.test(item.label))) {
        errors.push(`${p}.label: a one-line string of 1..${EDIT_SLICE_LABEL_MAX_CHARS} chars`)
      }
      return undefined
    })
  }
  return errors
}

/** Sorted, overlapping or adjacent intervals merged. */
export function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out: LineRange[] = []
  for (const [start, end] of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

/** Lines around a reviewer's finding line that a monolith fix task may edit. */
export const FIX_FINDING_LINES = 20

/**
 * v0.1.17 live run 2: a review fix of a monolith gets windows, never the whole file (FIX_OVERSIZED):
 * the owner's slices (already re-anchored), the lines the wave changed (new-side hunks) and the
 * reviewer's finding lines, merged and capped at EDIT_SLICES_MAX_PER_FILE. undefined: nothing to anchor.
 */
export function fixEditSlices(input: { totalLines: number; ownerSlices: readonly EditSlice[]; changed: readonly Hunk[]; findingLines: readonly number[] }): EditSlice[] | undefined {
  const last = input.totalLines + 1
  const clamp = ([start, end]: LineRange): LineRange => [Math.min(Math.max(1, start), last), Math.min(Math.max(1, end), last)]
  const raw: LineRange[] = [
    ...input.ownerSlices.map(slice => [slice.start_line, slice.end_line] as LineRange),
    ...input.changed.map(hunk => [hunk.newStart, hunk.newStart + Math.max(1, hunk.newCount) - 1] as LineRange),
    ...input.findingLines.filter(line => Number.isInteger(line) && line > 0).map(line => [line - FIX_FINDING_LINES, line + FIX_FINDING_LINES] as LineRange),
  ]
  const merged = mergeRanges(raw.map(clamp).filter(([start, end]) => start <= end))
  while (merged.length > EDIT_SLICES_MAX_PER_FILE) {
    let at = 0
    for (let index = 1; index < merged.length - 1; index++) if ((merged[index + 1] as LineRange)[0] - (merged[index] as LineRange)[1] < (merged[at + 1] as LineRange)[0] - (merged[at] as LineRange)[1]) at = index
    merged.splice(at, 2, [(merged[at] as LineRange)[0], (merged[at + 1] as LineRange)[1]])
  }
  return merged.length === 0 ? undefined : merged.map(([start_line, end_line]) => ({ start_line, end_line, label: 'review fix' }))
}

/**
 * What a receipt binds: paths sorted, each file's raw slices merged (overlapping or adjacent)
 * into `[start, end]` tuples. Labels are advice, not scope, so they are not bound.
 */
export function canonicalEditSlices(slices: EditSlices): Record<string, LineRange[]> {
  const out: Record<string, LineRange[]> = {}
  for (const path of Object.keys(slices).sort()) out[path] = mergeRanges((slices[path] ?? []).map(slice => [slice.start_line, slice.end_line] as LineRange))
  return out
}

/** Each slice padded by `pad` lines, clamped to 1..totalLines, then merged. */
export function paddedRanges(slices: readonly EditSlice[], totalLines: number, pad: number = EDIT_SLICE_PAD_LINES): LineRange[] {
  const last = Math.max(1, totalLines)
  return mergeRanges(slices.map(slice => [Math.max(1, slice.start_line - pad), Math.min(last, Math.max(1, slice.end_line + pad))] as LineRange))
}

/** Bounds a measurement refuses: every slice must lie in 1..totalLines + 1 (the +1 is an append at EOF). */
export function sliceBoundsErrors(path: string, slices: readonly EditSlice[], totalLines: number): string[] {
  return slices.flatMap((slice, index) =>
    slice.end_line > totalLines + 1 ? [`edit_slices[${JSON.stringify(path)}][${index}]: lines ${slice.start_line}..${slice.end_line} run past the file's ${totalLines} lines (at most ${totalLines + 1}, an append at EOF)`] : [],
  )
}

/** `file: a..b (label), c..d` for prompts and refusals. */
export function formatSliceRanges(slices: readonly EditSlice[]): string {
  return slices.map(slice => `${slice.start_line}..${slice.end_line}${slice.label === undefined ? '' : ` (${slice.label})`}`).join(', ')
}

// ---------------------------------------------------------------------------------------------
// Base-anchored hunks (a line diff with `git diff -U0` coordinates)

/** One hunk: `oldCount` base lines from `oldStart` replaced by `newCount` lines (a pure insertion has oldCount 0 and sits after line oldStart). */
export type Hunk = { oldStart: number; oldCount: number; newStart: number; newCount: number }

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Edit-script cost past which the diff gives up and reports one whole-file hunk. */
export const HUNK_DIFF_MAX_COST = 6_000

/**
 * The hunks of `after` against `before`, with git's `-U0` numbering (Myers O((N+M)·D) on lines,
 * common prefix and suffix trimmed first). A diff costlier than HUNK_DIFF_MAX_COST is one hunk
 * over the whole changed middle, so a rewritten file is never mistaken for a small edit.
 */
export function lineHunks(before: string, after: string): Hunk[] {
  const a = splitLines(before)
  const b = splitLines(after)
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  const A = a.slice(prefix, a.length - suffix)
  const B = b.slice(prefix, b.length - suffix)
  if (A.length === 0 && B.length === 0) return []
  const whole = (): Hunk[] => [hunkOf(prefix, A.length, prefix, B.length)]
  if (A.length === 0 || B.length === 0) return whole()
  const n = A.length
  const m = B.length
  const max = Math.min(n + m, HUNK_DIFF_MAX_COST)
  const offset = max + 1
  let v: Int32Array = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number)) ? (v[offset + k + 1] as number) : (v[offset + k - 1] as number) + 1
      let y = x - k
      while (x < n && y < m && A[x] === B[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
  }
  if (found < 0) return whole()
  // Backtrack the snake path into a list of kept (equal) line pairs.
  const pairs: Array<[number, number]> = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    v = trace[d] as Int32Array
    const k = x - y
    const prevK = k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number)) ? k + 1 : k - 1
    const prevX = v[offset + prevK] as number
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      pairs.push([x, y])
    }
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) {
    x--
    y--
    pairs.push([x, y])
  }
  pairs.reverse()
  const hunks: Hunk[] = []
  let ai = 0
  let bi = 0
  for (const [pa, pb] of [...pairs, [n, m] as [number, number]]) {
    if (pa > ai || pb > bi) hunks.push(hunkOf(prefix + ai, pa - ai, prefix + bi, pb - bi))
    ai = pa + 1
    bi = pb + 1
  }
  return hunks
}

/** `git diff -U0` numbering: a deletion/insertion's start is the line before it when its count is 0. */
function hunkOf(oldFrom0: number, oldCount: number, newFrom0: number, newCount: number): Hunk {
  return { oldStart: oldCount === 0 ? oldFrom0 : oldFrom0 + 1, oldCount, newStart: newCount === 0 ? newFrom0 : newFrom0 + 1, newCount }
}

/** The base-line span a hunk touches: oldStart .. oldStart + max(oldCount - 1, 0). */
export function hunkBaseSpan(hunk: Hunk): LineRange {
  return [hunk.oldStart, hunk.oldStart + Math.max(hunk.oldCount - 1, 0)]
}

export type OutsideHunk = { hunk: Hunk; span: LineRange }

/**
 * Hunks whose base span is not inside the admitted windows: each slice padded by
 * EDIT_SLICE_LINT_PAD_LINES, the 1..EDIT_SLICE_HEADER_LINES header, and the base file's last line
 * when a slice reaches EOF (an append). Base coordinates: an insertion in slice #1 never moves slice #2.
 */
export function hunksOutsideSlices(before: string, after: string, slices: readonly EditSlice[]): OutsideHunk[] {
  const baseLines = splitLines(before).length
  const allowed = paddedRanges(slices, baseLines, EDIT_SLICE_LINT_PAD_LINES)
  allowed.push([1, EDIT_SLICE_HEADER_LINES])
  if (slices.some(slice => slice.end_line >= baseLines)) allowed.push([Math.max(1, baseLines), baseLines + 1])
  const windows = mergeRanges(allowed)
  const out: OutsideHunk[] = []
  for (const hunk of lineHunks(before, after)) {
    const span = hunkBaseSpan(hunk)
    // An insertion after line 0 is at the very top: inside the header.
    const [from, to] = [Math.max(1, span[0]), Math.max(1, span[1])]
    if (!windows.some(([start, end]) => from >= start && to <= end)) out.push({ hunk, span })
  }
  return out
}

/** Lines `after` adds net of lines it removes, against `before`. */
export function netAddedLines(before: string, after: string): number {
  return splitLines(after).length - splitLines(before).length
}

// ---------------------------------------------------------------------------------------------
// Polyglot test paths (v0.1.17: one rule for plan-check, agent-lint, mutation-gate, verify-ledger)

const TEST_DIR = /(^|\/)(tests?|specs?|__tests__)\//i
const TEST_NAMES: readonly RegExp[] = [
  /\.(?:test|spec)\.[A-Za-z0-9]+$/,
  /_test\.(?:go|py|rb|exs)$/,
  /^test_[^/]*\.py$/,
  /^(?:tests|conftest)\.py$/,
  /_spec\.rb$/,
  /Tests?\.(?:php|java|kt|kts|cs|swift|scala)$/,
]

/**
 * A test file in any language: under a tests/, test/, specs/, spec/ or __tests__/ directory at any
 * depth (backend/tests/Unit/...), or named like one: *.test.*, *.spec.*, *Test.php, *Tests.php,
 * *_test.go, test_*.py, *_test.py, conftest.py, *_spec.rb. A `:a-b` range suffix is ignored.
 */
export function isTestFile(path: string): boolean {
  const clean = path.replace(/\\/g, '/').replace(/:\d+-\d+$/, '')
  const base = clean.slice(clean.lastIndexOf('/') + 1)
  return TEST_NAMES.some(pattern => pattern.test(base)) || TEST_DIR.test(clean)
}

/** The windows a sliced edit target injects on turn 1 (padded by EDIT_SLICE_PAD_LINES, merged), as measure-task charges them. */
export function injectedSliceWindows(slices: readonly EditSlice[], totalLines: number): Array<{ start: number; end: number }> {
  return paddedRanges(slices, totalLines, EDIT_SLICE_PAD_LINES).map(([start, end]) => ({ start, end }))
}

/**
 * v0.1.17 live run 25 (#4150 T1a: the planner's read_only_refs SiteHealthService.php:1060-1100 and
 * :3228-3315 were dropped because the file was a sliced edit target, so the worker never saw
 * computeHealth's $disabledSignals or consecutiveProbeRounds): the ranged read_only_refs on a sliced
 * edit target, minus the lines its injected windows already hold, sorted and merged. A whole-file ref
 * of a sliced target stays dropped (it would undo the slicing).
 */
export function slicedReadRanges(path: string, refs: readonly string[], windows: ReadonlyArray<{ start: number; end: number }>, totalLines: number): Array<{ start: number; end: number }> {
  const wanted: Array<[number, number]> = []
  for (const spec of refs) {
    const match = /^(.*):(\d+)-(\d+)$/.exec(spec)
    if (match === null || match[1] !== path) continue
    const start = Math.max(1, Number(match[2]))
    const end = Math.min(totalLines, Number(match[3]))
    if (start <= end) wanted.push([start, end])
  }
  wanted.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out: Array<{ start: number; end: number }> = []
  for (const [from, to] of wanted) {
    let cursor = from
    for (const window of [...windows].sort((a, b) => a.start - b.start)) {
      if (window.end < cursor || window.start > to) continue
      if (window.start > cursor) out.push({ start: cursor, end: window.start - 1 })
      cursor = Math.max(cursor, window.end + 1)
    }
    if (cursor <= to) out.push({ start: cursor, end: to })
  }
  const merged: Array<{ start: number; end: number }> = []
  for (const range of out.sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range.start <= last.end + 1) last.end = Math.max(last.end, range.end)
    else merged.push({ ...range })
  }
  return merged
}

/** v0.1.17 live run 25: at most this many signature windows per sliced source edit target. */
export const SIGNATURE_WINDOWS_MAX = 12
/** A declaration whose parameters run on: at most this many lines, up to its closing parenthesis. */
const SIGNATURE_MAX_LINES = 12

/**
 * v0.1.18: the callable declarations a test can reach: PHP public methods with their modifiers in any
 * order (`final public static`, `static public`, `abstract public`), JS/TS `export [default] [async]
 * function` and `export const f = (` / `= async (`, Python `def` / `async def` at any indent (methods).
 */
const SIGNATURE_DECLARATIONS: readonly RegExp[] = [
  /^\s*(?:(?:final|abstract|static|readonly)\s+)*public\s+(?:(?:static|final)\s+)*function\s+&?([A-Za-z_]\w*)\s*\(/,
  /^\s*export\s+(?:default\s+)?(?:async\s+)?function\*?\s*([A-Za-z_$][\w$]*)\s*[(<]/,
  /^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|function\b)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
]

/**
 * v0.1.18: a TS/JS class method (indented, any public/static/async/get/set/override modifiers, never
 * private/protected/#name). Accepted only when its parentheses close and the line then ends in `{` or
 * `: Type {` (signatureClose), so an overload or abstract signature (`;`) and a call statement never are.
 */
const CLASS_METHOD_DECLARATION = /^\s+(?:(?:public|static|async|override|readonly|get|set)\s+)*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>()]*>)?\s*\(/
const CLASS_METHOD_PATH = /\.(?:[cm]?[jt]sx?)$/
/** Words CLASS_METHOD_DECLARATION would read as a method name: control flow and calls, never declarations. */
const NOT_METHOD_NAMES: ReadonlySet<string> = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function', 'await', 'typeof', 'new', 'super', 'this', 'do', 'else', 'yield', 'throw', 'delete', 'void'])
/** A class declaration (PHP, TS/JS, Python): its name. */
const CLASS_DECLARATION = /^\s*(?:export\s+)?(?:default\s+)?(?:(?:final|abstract|readonly|declare)\s+)*class\s+([A-Za-z_$][\w$]*)/

/** v0.1.18: where the parentheses opened on `from` close: the 0-based line and the text after them on it. */
function signatureClose(lines: readonly string[], from: number): { line: number; rest: string } | undefined {
  let depth = 0
  let opened = false
  for (let end = from; end < lines.length && end - from < SIGNATURE_MAX_LINES; end++) {
    const text = lines[end] as string
    for (let column = 0; column < text.length; column++) {
      const char = text[column]
      if (char === '(') {
        depth++
        opened = true
      } else if (char === ')') depth--
      if (opened && depth <= 0) return { line: end, rest: text.slice(column + 1) }
    }
  }
  return undefined
}

/** v0.1.18: the 0-based line where the parentheses opened on `from` close (a default `new Site()` no longer ends it). */
function signatureEnd(lines: readonly string[], from: number): number {
  return signatureClose(lines, from)?.line ?? Math.min(lines.length - 1, from + SIGNATURE_MAX_LINES - 1)
}

/** The method name a TS/JS class-method line declares, or undefined (a call, a statement, an overload). */
function classMethodName(lines: readonly string[], index: number): string | undefined {
  const line = lines[index] as string
  if (/^\s*(?:private|protected)\b/.test(line) || /^\s*#/.test(line)) return undefined
  const name = CLASS_METHOD_DECLARATION.exec(line)?.[1]
  if (name === undefined || NOT_METHOD_NAMES.has(name)) return undefined
  const close = signatureClose(lines, index)
  return close !== undefined && /^\s*(?::\s*[^;{}=]+?)?\s*\{\s*(?:\/\/.*)?$/.test(close.rest) ? name : undefined
}

/**
 * v0.1.17 live run 25 (#4150 T1a: its tests called computeHealth($site, ['application_health']); the
 * second parameter is $disabledSignals, declared outside every slice, so every new test disabled the
 * signal it checked): the declarations of a sliced SOURCE edit target's public methods (PHP `public
 * function` in any modifier order, JS/TS exported functions and arrow constants, Python `def` / `async def`) that the task's test files call, outside
 * the injected windows. Read-only, charged by measure-task and injected by the prompt the same way.
 */
export function calledSignatureWindows(path: string, text: string, windows: ReadonlyArray<{ start: number; end: number }>, callerTexts: readonly string[]): Array<{ start: number; end: number }> {
  if (isTestFile(path) || callerTexts.length === 0) return []
  const lines = text.split('\n')
  const callers = callerTexts.join('\n')
  const inside = (line: number) => windows.some(window => line >= window.start && line <= window.end)
  // v0.1.18: with two or more classes in the file, an indented (member) declaration counts only in a
  // class the callers name; callers that name none keep every declaration (no guess).
  const classOf: (string | undefined)[] = []
  let current: string | undefined
  const classes = new Set<string>()
  for (const line of lines) {
    const declared = CLASS_DECLARATION.exec(line)?.[1]
    if (declared !== undefined) {
      current = declared
      classes.add(declared)
    }
    classOf.push(current)
  }
  const named = new Set([...classes].filter(name => new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(callers)))
  const inScope = (index: number) => classes.size < 2 || named.size === 0 || !/^\s/.test(lines[index] as string) || named.has(classOf[index] ?? '')
  const methods = CLASS_METHOD_PATH.test(path)
  const out: Array<{ start: number; end: number }> = []
  for (let index = 0; index < lines.length && out.length < SIGNATURE_WINDOWS_MAX; index++) {
    const line = lines[index] as string
    const name = SIGNATURE_DECLARATIONS.map(pattern => pattern.exec(line)?.[1]).find(found => found !== undefined) ?? (methods ? classMethodName(lines, index) : undefined)
    if (name === undefined || inside(index + 1) || !inScope(index)) continue
    if (!new RegExp(`(?:->|::|\\.|\\b)${name.replace(/\$/g, '\\$')}\\s*\\(`).test(callers)) continue
    out.push({ start: index + 1, end: signatureEnd(lines, index) + 1 })
  }
  return out
}

/** The breakdown spec of a task's `<EDIT_SLICES>` instruction block. */
export const EDIT_SLICES_SPEC = '(edit_slices)'

/**
 * The worker's turn-1 `<EDIT_SLICES>` block (dynamic context, measured by measure-task byte for
 * byte; '' for an unsliced task): the admitted windows per file and how to read and edit them.
 */
export function renderEditSlicesBlock(slices: EditSlices | undefined, totalLinesOf: (path: string) => number): string {
  if (slices === undefined) return ''
  const paths = Object.keys(slices).sort()
  if (paths.length === 0) return ''
  const lines = [
    '<EDIT_SLICES>',
    'These edit targets are monoliths: only these windows (base-commit lines) are injected below and in scope.',
    ...paths.map(path => `- ${path} (${totalLinesOf(path)} lines): ${formatSliceRanges(slices[path] ?? [])}`),
    `Read more only with read_slice start_line..end_line (<= ${READ_SLICE_MAX_LINES} lines) or grep_repo, never the whole file. Edit with surgical_edit inside a window (+-${EDIT_SLICE_LINT_PAD_LINES} lines) or the top ${EDIT_SLICE_HEADER_LINES} import lines; never write_target these files or move code out of them. A hunk elsewhere fails run_verify (LINT_EDIT_OUTSIDE_SLICE).`,
    '</EDIT_SLICES>',
  ]
  return `${lines.join('\n')}\n`
}
