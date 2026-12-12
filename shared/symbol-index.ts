// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// v0.1.17 monolith slices: a $0, single-pass line scan of one large source file into its header
// range and its function / method / test declarations with line spans, so the orchestrator can name
// edit_slices for an 80k-token file without reading it, and preflight can tell a sliceable monolith
// from an unsliceable blob (binary, minified, or one undivided block).
import { EOF_WINDOW_LINES, MONOLITH_INDEX_BYTES, MONOLITH_INDEX_TOKENS, MONOLITH_SLICE_TOKENS, estimateTokensOfBytes } from './edit-slices'

export type SymbolSpan = { name: string; start: number; end: number; tokens: number }
export type SymbolMap = {
  path: string
  totalLines: number
  bytes: number
  tokens: number
  header: [number, number] | undefined
  symbols: SymbolSpan[]
  eof: [number, number]
}

/** Turn-1 cap of the whole file (the Sonnet maxInitial); above it a file must be sliceable. */
export const UNSLICEABLE_FILE_TOKENS = 46_848
/** One block with no declaration inside it above this many tokens cannot be sliced to fit. */
export const UNDIVIDED_BLOCK_MAX_TOKENS = 42_000
/** Average bytes per line above which a file is minified (one bundle line is not a slice). */
export const MINIFIED_AVG_LINE_BYTES = 2_000

/** A file gets a Symbol & Slice Map above MONOLITH_INDEX_TOKENS estimated tokens or MONOLITH_INDEX_BYTES. */
export function needsSliceMap(bytes: number): boolean {
  return estimateTokensOfBytes(bytes) > MONOLITH_INDEX_TOKENS || bytes > MONOLITH_INDEX_BYTES
}

type Lang = 'brace' | 'python'
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'else', 'do', 'try', 'with', 'new', 'typeof', 'await', 'match', 'foreach', 'elseif', 'array', 'isset', 'empty', 'list', 'unset', 'echo', 'print', 'require', 'include', 'fn'])

function declOf(path: string, line: string): string | undefined {
  if (/\.php$/i.test(path)) {
    const hit = /^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*function\s+&?([A-Za-z_]\w*)\s*\(/.exec(line)
    return hit?.[1]
  }
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    let hit = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (hit !== null) return hit[1]
    hit = /^\s*(describe|it|test)(?:\.\w+)?\(\s*(['"`])(.{1,60}?)\2/.exec(line)
    if (hit !== null) return `${hit[1]}: ${hit[3]}`
    hit = /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/.exec(line)
    if (hit !== null) return hit[1]
    hit = /^\s+(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::[^{;]+)?\{\s*$/.exec(line)
    if (hit !== null && !KEYWORDS.has(hit[1] as string)) return hit[1]
    return undefined
  }
  if (/\.py$/i.test(path)) return /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/.exec(line)?.[1]
  if (/\.go$/i.test(path)) return /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(line)?.[1]
  if (/\.rs$/i.test(path)) return /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/.exec(line)?.[1]
  return undefined
}

/** Net `{` minus `}` of one line, outside strings and comments (state carried across lines). */
function braceDelta(line: string, state: { block: boolean }, syntax: { hash: boolean; apostrophe: boolean }): { delta: number; opened: boolean } {
  let delta = 0
  let opened = false
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string
    const next = line[i + 1]
    if (state.block) {
      if (ch === '*' && next === '/') {
        state.block = false
        i++
      }
      continue
    }
    if (quote !== '') {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '/' && next === '/') break
    if (syntax.hash && ch === '#' && next !== '[') break
    if (ch === '/' && next === '*') {
      state.block = true
      i++
      continue
    }
    if (ch === '"' || (ch === "'" && syntax.apostrophe) || ch === '`') quote = ch
    else if (ch === '{') {
      delta++
      opened = true
    } else if (ch === '}') delta--
  }
  return { delta, opened }
}

function indentOf(line: string): number {
  return /^\s*/.exec(line)?.[0].length ?? 0
}

/**
 * The map of one file's text: lines, ~tokens (bytes / 2), the header (1 .. the line before the
 * first declaration), every declaration with its span (brace-matched, or indentation for Python;
 * at most up to the next same-level declaration), and the EOF append window.
 */
export function buildSymbolMap(path: string, text: string): SymbolMap {
  const lines = text === '' ? [] : text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const totalLines = lines.length
  const encoder = new TextEncoder()
  const bytes = encoder.encode(text).length
  const lineBytes = lines.map(line => encoder.encode(line).length + 1)
  const syntax = { hash: /\.php$/i.test(path), apostrophe: !/\.rs$/i.test(path) }
  const lang: Lang = /\.py$/i.test(path) ? 'python' : 'brace'
  const starts: Array<{ name: string; start: number }> = []
  lines.forEach((line, index) => {
    if (line.length > 4_000) return
    const name = declOf(path, line)
    if (name !== undefined) starts.push({ name, start: index + 1 })
  })
  const symbols: SymbolSpan[] = []
  for (const [at, decl] of starts.entries()) {
    let end = totalLines
    if (lang === 'python') {
      const base = indentOf(lines[decl.start - 1] as string)
      for (let n = decl.start + 1; n <= totalLines; n++) {
        const line = lines[n - 1] as string
        if (line.trim() !== '' && indentOf(line) <= base) {
          end = n - 1
          break
        }
      }
    } else {
      const state = { block: false }
      let depth = 0
      let seen = false
      for (let n = decl.start; n <= totalLines; n++) {
        const { delta, opened } = braceDelta(lines[n - 1] as string, state, syntax)
        depth += delta
        if (opened) seen = true
        if (seen && depth <= 0) {
          end = n
          break
        }
        // An abstract / interface method (`;` before any `{`) is one line.
        if (!seen && /;\s*$/.test(lines[n - 1] as string)) {
          end = n
          break
        }
      }
      if (!seen && end === totalLines) end = (starts[at + 1]?.start ?? totalLines + 1) - 1
    }
    while (end > decl.start && (lines[end - 1] as string).trim() === '') end--
    let sum = 0
    for (let n = decl.start; n <= end; n++) sum += lineBytes[n - 1] as number
    symbols.push({ name: decl.name, start: decl.start, end, tokens: estimateTokensOfBytes(sum) })
  }
  const first = symbols[0]?.start
  const header: [number, number] | undefined = first === undefined || first <= 1 ? undefined : [1, first - 1]
  return { path, totalLines, bytes, tokens: estimateTokensOfBytes(bytes), header, symbols, eof: [Math.max(1, totalLines - EOF_WINDOW_LINES), totalLines] }
}

/** Why a large file cannot be sliced (binary, minified, one undivided block), or undefined. */
export function unsliceableReason(path: string, content: Uint8Array): string | undefined {
  const tokens = estimateTokensOfBytes(content.length)
  if (tokens <= UNSLICEABLE_FILE_TOKENS) return undefined
  if (content.subarray(0, 8192).includes(0)) return `${path} is binary (~${tokens} tokens over the ${UNSLICEABLE_FILE_TOKENS}-token turn-1 cap); no line slice can hold it`
  const text = new TextDecoder('utf-8').decode(content)
  let newlines = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) newlines++
  const lineCount = Math.max(1, newlines + (text.endsWith('\n') ? 0 : 1))
  const avg = Math.round(content.length / lineCount)
  if (avg > MINIFIED_AVG_LINE_BYTES) return `${path} is minified (${lineCount} lines, ${avg} bytes/line, ~${tokens} tokens); edit its source, not the bundle`
  const map = buildSymbolMap(path, text)
  const undivided = map.symbols.find(symbol => symbol.tokens > UNDIVIDED_BLOCK_MAX_TOKENS && !map.symbols.some(other => other !== symbol && other.start > symbol.start && other.start <= symbol.end))
  if (undivided !== undefined) return `${path}: ${undivided.name} (lines ${undivided.start}..${undivided.end}) is one undivided ~${undivided.tokens}-token block with no declaration inside it to slice at`
  return undefined
}

const identifiersOf = (text: string): Set<string> => new Set([...text.matchAll(/[A-Za-z_][A-Za-z0-9_]{3,}/g)].map(hit => (hit[0] as string).toLowerCase()))

/**
 * The map as compact Markdown, at most `maxBytes`: the MONOLITH_SLICE_REQUIRED marker (over
 * MONOLITH_SLICE_TOKENS), header, EOF window, then the declarations the mission text names, then the
 * rest in line order until the budget, ending with how many were left out.
 */
export function formatSymbolMap(map: SymbolMap, missionText: string, maxBytes: number): string {
  const wanted = identifiersOf(missionText)
  const named = (symbol: SymbolSpan) => wanted.has(symbol.name.toLowerCase().replace(/^(?:describe|it|test): /, ''))
  const head = [
    `### Symbol & Slice Map: ${map.path} · ${map.totalLines} lines · ~${map.tokens} tokens${map.tokens > MONOLITH_SLICE_TOKENS ? ' [MONOLITH_SLICE_REQUIRED: pass edit_slices to measure-task]' : ''}`,
    `header: ${map.header === undefined ? 'none' : `${map.header[0]}..${map.header[1]}`} · eof_append: ${map.eof[0]}..${map.eof[1]} · symbols: ${map.symbols.length}`,
  ]
  const fmt = (symbol: SymbolSpan, mark: string) => `- ${mark}${symbol.name} ${symbol.start}..${symbol.end} ~${symbol.tokens}t`
  const ordered = [...map.symbols.filter(named).map(symbol => fmt(symbol, '* ')), ...map.symbols.filter(symbol => !named(symbol)).map(symbol => fmt(symbol, ''))]
  const enc = (text: string) => new TextEncoder().encode(text).length
  const out = [...head]
  let used = enc(`${out.join('\n')}\n`)
  for (const [index, line] of ordered.entries()) {
    const tail = `- (+${ordered.length - index} more; grep_repo "function <name>" for the rest)`
    if (used + enc(`${line}\n`) + enc(`${tail}\n`) > maxBytes) {
      out.push(tail)
      return `${out.join('\n')}\n`
    }
    out.push(line)
    used += enc(`${line}\n`)
  }
  return `${out.join('\n')}\n`
}
