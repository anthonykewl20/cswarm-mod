// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// v0.1.17 monolith slices: a $0, single-pass line scan of one large source file into its header
// range and its function / method / test declarations with line spans, so the orchestrator can name
// edit_slices for an 80k-token file without reading it, and preflight can tell a sliceable monolith
// from an unsliceable blob (binary, minified, or one undivided block).
import { EOF_WINDOW_LINES, MONOLITH_INDEX_BYTES, MONOLITH_INDEX_TOKENS, MONOLITH_SLICE_TOKENS, estimateTokensOfBytes, isTestFile } from './edit-slices'

/**
 * v0.1.17 audit: in a test file every declaration is a test (`test*`, `#[Test]`, a `@test` docblock,
 * a Pest / JS `test(...)` / `it(...)` closure) or a fixture (setUp / tearDown / beforeEach, data
 * providers and helpers). A fixture is tagged [FIXTURE/SETUP] in the map, so a test edit slices the
 * helpers it needs instead of a half-file block.
 */
export type SymbolKind = 'test' | 'fixture'
export type SymbolSpan = { name: string; start: number; end: number; tokens: number; kind?: SymbolKind }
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
/** v0.1.17 audit: the header (namespace, imports, traits, properties) is at most this many lines, never a half-file block. */
export const SYMBOL_MAP_HEADER_MAX_LINES = 140
/** v0.1.17 audit: a symbol name in the map is at most this many characters (the line range is the key). */
export const SYMBOL_MAP_NAME_MAX_CHARS = 60

/** A file gets a Symbol & Slice Map above MONOLITH_INDEX_TOKENS estimated tokens or MONOLITH_INDEX_BYTES. */
export function needsSliceMap(bytes: number): boolean {
  return estimateTokensOfBytes(bytes) > MONOLITH_INDEX_TOKENS || bytes > MONOLITH_INDEX_BYTES
}

type Lang = 'brace' | 'python'
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'else', 'do', 'try', 'with', 'new', 'typeof', 'await', 'match', 'foreach', 'elseif', 'array', 'isset', 'empty', 'list', 'unset', 'echo', 'print', 'require', 'include', 'fn'])

function declOf(path: string, line: string): string | undefined {
  if (/\.php$/i.test(path)) {
    const hit = /^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*function\s+&?([A-Za-z_]\w*)\s*\(/.exec(line)
    if (hit !== null) return hit[1]
    // Pest: test('...', function () { ... }) / it('...') and its hooks.
    const pest = /^\s*(test|it)\(\s*(['"])(.{1,80}?)\2/.exec(line)
    if (pest !== null) return `${pest[1]}: ${pest[3]}`
    return /^\s*(beforeEach|afterEach|beforeAll|afterAll)\(/.exec(line)?.[1]
  }
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    let hit = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (hit !== null) return hit[1]
    hit = /^\s*(describe|it|test)(?:\.\w+)?\(\s*(['"`])(.{1,60}?)\2/.exec(line)
    if (hit !== null) return `${hit[1]}: ${hit[3]}`
    hit = /^\s*(beforeEach|afterEach|beforeAll|afterAll)\(/.exec(line)
    if (hit !== null) return hit[1]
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

const FIXTURE_NAMES = /^(?:setUp|tearDown|setUpBeforeClass|tearDownAfterClass|beforeEach|afterEach|beforeAll|afterAll|setup_method|teardown_method|setUpClass|tearDownClass)$/
const TEST_NAME = /^(?:test(?:_|[A-Z0-9])|(?:test|it): )/

/** A declaration's kind in a test file: a test (by name, `#[Test]` or a `@test` docblock just above it) or a fixture. */
function kindOf(name: string, lines: readonly string[], start: number, testFile: boolean): SymbolKind | undefined {
  if (FIXTURE_NAMES.test(name)) return 'fixture'
  if (!testFile) return undefined
  if (TEST_NAME.test(name)) return 'test'
  // Walk up over attributes, a docblock and blank lines (at most 12).
  for (let n = start - 1; n >= 1 && n >= start - 12; n--) {
    const line = (lines[n - 1] as string).trim()
    if (/^#\[(?:\\?PHPUnit\\Framework\\Attributes\\)?Test\b/.test(line) || /^(?:\/\*\*|\*)\s*@test\b/.test(line)) return 'test'
    if (line === '' || line.startsWith('#[') || line.startsWith('*') || line.startsWith('/**') || line.startsWith('*/') || line.startsWith('@')) continue
    break
  }
  return 'fixture'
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
  const testFile = isTestFile(path)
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
      // v0.1.18: the body starts after the signature's closing parenthesis (black puts `) -> int:` at
      // the def's indent), and a comment-only line (even at column 0) never ends the body.
      let open = 0
      let bodyFrom = decl.start + 1
      for (let n = decl.start; n <= totalLines && n < decl.start + 40; n++) {
        for (const char of lines[n - 1] as string) open += char === '(' ? 1 : char === ')' ? -1 : 0
        if (open <= 0) {
          bodyFrom = n + 1
          break
        }
      }
      for (let n = bodyFrom; n <= totalLines; n++) {
        const line = lines[n - 1] as string
        if (line.trim() !== '' && !line.trimStart().startsWith('#') && indentOf(line) <= base) {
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
    const kind = kindOf(decl.name, lines, decl.start, testFile)
    symbols.push({ name: decl.name, start: decl.start, end, tokens: estimateTokensOfBytes(sum), ...(kind === undefined ? {} : { kind }) })
  }
  // v0.1.17 audit: 1 .. the line before the first declaration, at most SYMBOL_MAP_HEADER_MAX_LINES.
  const first = symbols[0]?.start
  const header: [number, number] | undefined = first === undefined || first <= 1 ? undefined : [1, Math.min(first - 1, SYMBOL_MAP_HEADER_MAX_LINES)]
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
 * v0.1.17 audit: the map as compact Markdown, EVERY declaration in line order, one line each:
 * `L<start>-<end>: <name> (~<tok> tok)` with [MATCH] on the symbols the mission text names and
 * [FIXTURE/SETUP] on a test file's setUp / helpers / providers, after the MONOLITH_SLICE_REQUIRED
 * marker (over MONOLITH_SLICE_TOKENS), the header (<= SYMBOL_MAP_HEADER_MAX_LINES lines) and the
 * eof_append window. Over `maxBytes`, runs of untagged neighbours collapse into one range line
 * (longest run first), so every line of the file stays mapped: the map is never cut blind.
 */
export function formatSymbolMap(map: SymbolMap, missionText: string, maxBytes: number): string {
  const wanted = identifiersOf(missionText)
  const named = (symbol: SymbolSpan) => wanted.has(symbol.name.toLowerCase().replace(/^(?:describe|it|test): /, ''))
  const clip = (name: string) => (name.length <= SYMBOL_MAP_NAME_MAX_CHARS ? name : `${name.slice(0, SYMBOL_MAP_NAME_MAX_CHARS - 1)}…`)
  const head = [
    `### Symbol & Slice Map: ${map.path} · ${map.totalLines} lines · ~${map.tokens} tokens${map.tokens > MONOLITH_SLICE_TOKENS ? ' [MONOLITH_SLICE_REQUIRED: pass edit_slices to measure-task]' : ''}`,
    `header: ${map.header === undefined ? 'none' : `L${map.header[0]}-${map.header[1]}`} · eof_append: L${map.eof[0]}-${map.eof[1]} · symbols: ${map.symbols.length} (slice disjoint windows: header + [FIXTURE/SETUP] + target methods + eof_append)`,
  ]
  type Item = { text: string; tagged: boolean; symbols: SymbolSpan[] }
  const items: Item[] = map.symbols.map(symbol => {
    const tags = [...(named(symbol) ? ['[MATCH]'] : []), ...(symbol.kind === 'fixture' ? ['[FIXTURE/SETUP]'] : [])]
    return { text: `L${symbol.start}-${symbol.end}: ${clip(symbol.name)} (~${symbol.tokens} tok)${tags.length === 0 ? '' : ` ${tags.join(' ')}`}`, tagged: tags.length > 0, symbols: [symbol] }
  })
  const enc = (text: string) => new TextEncoder().encode(text).length
  const size = () => enc(`${[...head, ...items.map(item => item.text)].join('\n')}\n`)
  const collapsed = (run: readonly Item[]): Item => {
    const all = run.flatMap(item => item.symbols)
    const first = all[0] as SymbolSpan
    const last = all[all.length - 1] as SymbolSpan
    const tokens = all.reduce((sum, symbol) => sum + symbol.tokens, 0)
    return { text: `L${first.start}-${last.end}: ${all.length} symbols ${clip(first.name).slice(0, 28)} .. ${clip(last.name).slice(0, 28)} (~${tokens} tok; read_slice to list)`, tagged: false, symbols: all }
  }
  // Collapse the longest run of untagged neighbours (then any neighbours) until the map fits.
  for (const allowTagged of [false, true]) {
    while (size() > maxBytes) {
      let best: [number, number] | undefined
      for (let at = 0; at < items.length; ) {
        if (!allowTagged && (items[at] as Item).tagged) {
          at++
          continue
        }
        let end = at
        while (end + 1 < items.length && (allowTagged || !(items[end + 1] as Item).tagged)) end++
        if (end > at && (best === undefined || end - at > best[1] - best[0])) best = [at, end]
        at = end + 1
      }
      if (best === undefined) break
      // A run of the whole list halves at most per step, so a collapse never hides more than it must.
      const span = allowTagged ? Math.max(1, Math.ceil((best[1] - best[0]) / 2)) : best[1] - best[0]
      items.splice(best[0], span + 1, collapsed(items.slice(best[0], best[0] + span + 1)))
      if (items.length <= 1) break
    }
  }
  const out = [...head, ...items.map(item => item.text)]
  let text = `${out.join('\n')}\n`
  while (enc(text) > maxBytes && out.length > head.length) {
    out.pop()
    text = `${out.join('\n')}\n`
  }
  return text
}
