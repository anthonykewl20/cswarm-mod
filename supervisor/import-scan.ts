// Static 1-hop local import scanner: which repository files does an edit target import directly?
// Heuristic by design (no parser): comments are stripped first so commented-out imports never
// count, string literals are kept intact so `'http://x'` is not read as a comment.
import { posix } from 'node:path'

import { normalizeRepoPath } from '../shared/canonical'
import type { RepoReader } from './repo-reader'

export type ImportLanguage = 'js' | 'python' | 'go'

const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

export function languageOf(path: string): ImportLanguage | undefined {
  const ext = posix.extname(path)
  if (JS_EXTENSIONS.includes(ext)) return 'js'
  if (ext === '.py') return 'python'
  if (ext === '.go') return 'go'
  return undefined
}

/**
 * Replaces comments with spaces (newlines kept, so line structure survives), leaving string
 * literals untouched. C-like (`//`, `/* *\/`) for js/go; `#` for Python, with triple quotes.
 */
export function stripComments(text: string, language: ImportLanguage): string {
  let out = ''
  let i = 0
  const n = text.length
  const blank = (s: string) => s.replace(/[^\n]/g, ' ')
  while (i < n) {
    const c = text[i] as string
    const next = text[i + 1]
    if (language === 'python') {
      if (c === '#') {
        const end = text.indexOf('\n', i)
        const stop = end === -1 ? n : end
        out += blank(text.slice(i, stop))
        i = stop
        continue
      }
      if ((c === '"' || c === "'") && text.startsWith(c.repeat(3), i)) {
        const end = text.indexOf(c.repeat(3), i + 3)
        const stop = end === -1 ? n : end + 3
        out += text.slice(i, stop)
        i = stop
        continue
      }
    } else {
      if (c === '/' && next === '/') {
        const end = text.indexOf('\n', i)
        const stop = end === -1 ? n : end
        out += blank(text.slice(i, stop))
        i = stop
        continue
      }
      if (c === '/' && next === '*') {
        const end = text.indexOf('*/', i + 2)
        const stop = end === -1 ? n : end + 2
        out += blank(text.slice(i, stop))
        i = stop
        continue
      }
    }
    if (c === '"' || c === "'" || (c === '`' && language !== 'python')) {
      // A Go raw string (`...`) has no escapes; everything else honours backslashes.
      const escapes = !(c === '`' && language === 'go')
      let j = i + 1
      while (j < n && text[j] !== c) {
        if (escapes && text[j] === '\\') j++
        else if (c !== '`' && text[j] === '\n') break // unterminated single-line string
        j++
      }
      const stop = Math.min(j + 1, n)
      out += text.slice(i, stop)
      i = stop
      continue
    }
    out += c
    i++
  }
  return out
}

const JS_PATTERNS = [
  /\b(?:import|export)\s[^;'"`]*?\bfrom\s*(['"])([^'"\r\n]+)\1/g,
  /\bimport\s*(['"])([^'"\r\n]+)\1/g,
  /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g,
  /\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g,
]

/** Local (`./`, `../`) specifiers of a JS/TS file, in order of appearance, deduplicated. */
export function jsLocalSpecifiers(stripped: string): string[] {
  const found = new Map<number, string>()
  for (const pattern of JS_PATTERNS) {
    for (const match of stripped.matchAll(pattern)) {
      const spec = match[2] as string
      if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) found.set(match.index ?? 0, spec)
    }
  }
  return [...new Set([...found.entries()].sort((a, b) => a[0] - b[0]).map(([, spec]) => spec))]
}

/** Repo-relative join; undefined when the result leaves the repository or is not a safe path. */
function repoJoin(dir: string, relative: string): string | undefined {
  const joined = posix.normalize(posix.join(dir === '' ? '.' : dir, relative))
  if (joined === '.' || joined.startsWith('../') || joined === '..' || posix.isAbsolute(joined)) return undefined
  const parsed = normalizeRepoPath(joined, { allowLineRange: false, allowGlobs: false })
  return parsed.ok ? parsed.filePath : undefined
}

const TS_REMAP: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
}
const EXTENSIONLESS = ['.ts', '.tsx', '.mts', '.js', '.mjs']

/**
 * Candidate files for a local specifier. A TypeScript importer resolves `./a.js` to `./a.ts`
 * first, as tsc does (TypeScript ESM remapping); a JavaScript importer tries the exact path
 * first. Then extensionless `.ts/.tsx/.mts/.js/.mjs`, then `/index.*`.
 */
export function jsCandidates(base: string, fromTypeScript = true): string[] {
  const ext = posix.extname(base)
  const remapped = (TS_REMAP[ext] ?? []).map(to => base.slice(0, -ext.length) + to)
  const out = fromTypeScript ? [...remapped, base] : [base, ...remapped]
  for (const to of EXTENSIONLESS) out.push(base + to)
  for (const to of EXTENSIONLESS) out.push(`${base}/index${to}`)
  return out
}

const TS_IMPORTERS = ['.ts', '.tsx', '.mts', '.cts']

function firstFile(reader: RepoReader, candidates: readonly string[]): string | undefined {
  return candidates.find(candidate => reader.probe(candidate) === 'file')
}

function scanJs(reader: RepoReader, importer: string, stripped: string): string[] {
  const dir = posix.dirname(importer) === '.' ? '' : posix.dirname(importer)
  const out: string[] = []
  for (const spec of jsLocalSpecifiers(stripped)) {
    const base = repoJoin(dir, spec)
    if (base === undefined) continue
    const hit = firstFile(reader, jsCandidates(base, TS_IMPORTERS.includes(posix.extname(importer))))
    if (hit !== undefined) out.push(hit)
  }
  return out
}

const PY_FROM = /^[ \t]*from[ \t]+(\.+)([A-Za-z_][\w.]*)?[ \t]+import[ \t]+(\([^)]*\)|[^\n]+)/gm

function scanPython(reader: RepoReader, importer: string, stripped: string): string[] {
  const out: string[] = []
  for (const match of stripped.matchAll(PY_FROM)) {
    const dots = (match[1] as string).length
    const module = match[2]
    let base = posix.dirname(importer) === '.' ? '' : posix.dirname(importer)
    let escaped = false
    for (let up = 1; up < dots; up++) {
      if (base === '') {
        escaped = true
        break
      }
      base = posix.dirname(base) === '.' ? '' : posix.dirname(base)
    }
    if (escaped) continue
    if (module !== undefined) {
      const path = repoJoin(base, module.split('.').join('/'))
      if (path === undefined) continue
      const hit = firstFile(reader, [`${path}.py`, `${path}/__init__.py`])
      if (hit !== undefined) out.push(hit)
      continue
    }
    const names = (match[3] as string)
      .replace(/[()]/g, ' ')
      .split(',')
      .map(name => name.trim().split(/\s+as\s+/)[0]?.trim() ?? '')
      .filter(name => /^[A-Za-z_]\w*$/.test(name))
    for (const name of names) {
      const path = repoJoin(base, name)
      if (path === undefined) continue
      const hit = firstFile(reader, [`${path}.py`, `${path}/__init__.py`])
      if (hit !== undefined) out.push(hit)
    }
  }
  return out
}

/** The `module` line of `<repo>/go.mod`, if there is one. */
export function readGoModule(reader: RepoReader): string | undefined {
  if (reader.probe('go.mod') !== 'file') return undefined
  const text = reader.read('go.mod').toString('utf8')
  const match = /^\s*module\s+("?)([^\s"]+)\1\s*$/m.exec(stripComments(text, 'go'))
  return match?.[2]
}

export function goImportPaths(stripped: string): string[] {
  const out: string[] = []
  for (const block of stripped.matchAll(/\bimport\s*\(([^)]*)\)/g)) {
    for (const item of (block[1] as string).matchAll(/"([^"\n]+)"|`([^`\n]+)`/g)) out.push((item[1] ?? item[2]) as string)
  }
  for (const single of stripped.matchAll(/\bimport\s+(?:[\w.]+\s+)?(?:"([^"\n]+)"|`([^`\n]+)`)/g)) {
    out.push((single[1] ?? single[2]) as string)
  }
  return [...new Set(out)]
}

function scanGo(reader: RepoReader, importer: string, stripped: string, goModule: string | undefined): string[] {
  if (goModule === undefined) return []
  const out: string[] = []
  const importerDir = posix.dirname(importer) === '.' ? '' : posix.dirname(importer)
  for (const path of goImportPaths(stripped)) {
    let dir: string | undefined
    if (path === goModule) dir = ''
    else if (path.startsWith(`${goModule}/`)) dir = repoJoin('', path.slice(goModule.length + 1))
    if (dir === undefined || dir === importerDir) continue
    // A Go import names a package directory: list it, never read it.
    if (dir !== '' && reader.probe(dir) !== 'directory') continue
    for (const file of reader.listFiles(dir)) {
      if (file.endsWith('.go') && !file.endsWith('_test.go')) out.push(file)
    }
  }
  return out
}

/** Existing repository files the importer imports directly (one hop), deduplicated, excluding itself. */
export function scanLocalImports(
  reader: RepoReader,
  importer: string,
  text: string,
  goModule: string | undefined,
): string[] {
  const language = languageOf(importer)
  if (language === undefined) return []
  const stripped = stripComments(text, language)
  const found =
    language === 'js' ? scanJs(reader, importer, stripped) : language === 'python' ? scanPython(reader, importer, stripped) : scanGo(reader, importer, stripped, goModule)
  return [...new Set(found)].filter(path => path !== importer)
}
