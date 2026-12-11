// Static 1-hop local import scanner: which repository files does an edit target import directly?
// Heuristic by design (no parser): comments are stripped first so commented-out imports never
// count, string literals are kept intact so `'http://x'` is not read as a comment.
//
// Relative imports need no config (TS/JS `./x`, Python `from .x`). Config-aware resolution, read
// once per measurement by loadImportConfig and silently absent when the file is missing or
// malformed: tsconfig.json / jsconfig.json `baseUrl` + `paths` aliases (JSONC, one local `extends`),
// composer.json PSR-4 (`autoload` + `autoload-dev`) for PHP `use`, and go.mod's module path for Go.
// In a monorepo each importer uses its nearest-ancestor config inside the repo (apps/web/tsconfig.json,
// services/billing-go/go.mod, services/api-php/composer.json), falling back to the root config.
// A repo with none of them (a shell, Make or Incus CLI project) gets no assumption and no warning.
import { posix } from 'node:path'

import { normalizeRepoPath } from '../shared/canonical'
import type { RepoReader } from './repo-reader'

export type ImportLanguage = 'js' | 'python' | 'go' | 'php'

const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

export function languageOf(path: string): ImportLanguage | undefined {
  const ext = posix.extname(path)
  if (JS_EXTENSIONS.includes(ext)) return 'js'
  if (ext === '.py') return 'python'
  if (ext === '.go') return 'go'
  if (ext === '.php') return 'php'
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
      // PHP also has `#` line comments (but `#[...]` is an attribute).
      if (language === 'php' && c === '#' && next !== '[') {
        const end = text.indexOf('\n', i)
        const stop = end === -1 ? n : end
        out += blank(text.slice(i, stop))
        i = stop
        continue
      }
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
    if (c === '"' || c === "'" || (c === '`' && language !== 'python' && language !== 'php')) {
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

// W1-A r3 F25: the scan never crosses a newline outside a brace list (a statement is one line or a `{}` list), and a brace
// list is capped, so a 600 KB generated file of `export const K = 1` lines scans in linear time.
// v0.1.16 audit (W1-A F16): a brace list may hold quoted names (`'a-b' as c`); a dynamic import may
// span lines, use a static template (no `${}`) or carry import attributes.
const JS_PATTERNS = [
  /\b(?:import|export)\s(?:[^;'"`{}\n]|\{[^}]{0,4096}\})*?(?:\n\s*)?\bfrom\s*(['"])([^'"\r\n]+)\1/g,
  /\bimport\s*(['"])([^'"\r\n]+)\1/g,
  /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*[,)]/g,
  /\bimport\s*\(\s*(`)([^`$\r\n]+)\1\s*[,)]/g,
  /\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g,
]

/** Every module specifier of a JS/TS file, in order of appearance, deduplicated. */
export function jsSpecifiers(stripped: string): string[] {
  const found = new Map<number, string>()
  for (const pattern of JS_PATTERNS) {
    for (const match of stripped.matchAll(pattern)) found.set(match.index ?? 0, match[2] as string)
  }
  return [...new Set([...found.entries()].sort((a, b) => a[0] - b[0]).map(([, spec]) => spec))]
}

function isRelativeSpecifier(spec: string): boolean {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')
}

/** Local (`./`, `../`) specifiers of a JS/TS file, in order of appearance, deduplicated. */
export function jsLocalSpecifiers(stripped: string): string[] {
  return jsSpecifiers(stripped).filter(isRelativeSpecifier)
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

function scanJs(reader: RepoReader, importer: string, stripped: string, aliases: TsAliases | undefined): string[] {
  const dir = posix.dirname(importer) === '.' ? '' : posix.dirname(importer)
  const fromTs = TS_IMPORTERS.includes(posix.extname(importer))
  const out: string[] = []
  for (const spec of jsSpecifiers(stripped)) {
    if (isRelativeSpecifier(spec)) {
      const base = repoJoin(dir, spec)
      if (base === undefined) continue
      const hit = firstFile(reader, jsCandidates(base, fromTs))
      if (hit !== undefined) out.push(hit)
      continue
    }
    if (aliases === undefined) continue
    const hit = resolveTsAlias(reader, aliases, spec, fromTs)
    if (hit !== undefined) out.push(hit)
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// tsconfig.json / jsconfig.json aliases

/** `compilerOptions.paths` resolved to repo-relative bases (`@/*` -> `src/*`), and `baseUrl` (repo-relative, '' is the root). */
export type TsAliases = { paths: { pattern: string; targets: string[] }[]; baseUrl?: string }

/**
 * JSONC -> JSON: `//` and `/* *\/` comments and trailing commas removed, strings untouched.
 * Undefined when the result still does not parse.
 */
export function parseJsonc(text: string): unknown {
  const stripped = stripComments(text.replace(/^\uFEFF/, ''), 'js')
  let out = ''
  for (let i = 0; i < stripped.length; i++) {
    const c = stripped[i] as string
    if (c === '"') {
      let j = i + 1
      while (j < stripped.length && stripped[j] !== '"') j += stripped[j] === '\\' ? 2 : 1
      out += stripped.slice(i, j + 1)
      i = j
      continue
    }
    if (c === ',') {
      const rest = /^\s*([}\]])/.exec(stripped.slice(i + 1))
      if (rest !== null) continue
    }
    out += c
  }
  try {
    return JSON.parse(out) as unknown
  } catch {
    return undefined
  }
}

function readJsonc(reader: RepoReader, path: string): Record<string, unknown> | undefined {
  if (reader.probe(path) !== 'file') return undefined
  const parsed = parseJsonc(reader.read(path).toString('utf8'))
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
}

type CompilerOptions = { baseUrl?: string; paths?: Record<string, unknown>; dir: string; pathsDir: string }

function compilerOptionsOf(config: Record<string, unknown>, dir: string): CompilerOptions {
  const options = config.compilerOptions
  const out: CompilerOptions = { dir, pathsDir: dir }
  if (typeof options !== 'object' || options === null) return out
  const o = options as Record<string, unknown>
  if (typeof o.baseUrl === 'string') {
    const base = repoJoin(dir, o.baseUrl === '' ? '.' : o.baseUrl)
    out.baseUrl = base ?? (posix.normalize(posix.join(dir === '' ? '.' : dir, o.baseUrl)) === '.' ? '' : undefined)
  }
  if (typeof o.paths === 'object' && o.paths !== null && !Array.isArray(o.paths)) out.paths = o.paths as Record<string, unknown>
  return out
}

/** v0.1.16 audit (W1-A F16): how many `extends` hops a tsconfig chain follows. */
const EXTENDS_MAX_DEPTH = 5

const dirOf = (file: string): string => (posix.dirname(file) === '.' ? '' : posix.dirname(file))

/** A local config file a relative `extends` / `references` entry names (`x`, `x.json`, or `x/tsconfig.json`). */
function configFileOf(reader: RepoReader, dir: string, ref: unknown): string | undefined {
  if (typeof ref !== 'string' || !(ref.startsWith('./') || ref.startsWith('../'))) return undefined
  const path = repoJoin(dir, ref)
  if (path === undefined) return undefined
  return [path, `${path}.json`, `${path}/tsconfig.json`].find(candidate => reader.probe(candidate) === 'file')
}

/** A config's compilerOptions, then its local `extends` chain's (nearest first, at most EXTENDS_MAX_DEPTH hops). */
function optionsChain(reader: RepoReader, file: string, depth: number, seen: Set<string>): CompilerOptions[] {
  if (seen.has(file)) return []
  seen.add(file)
  const config = readJsonc(reader, file)
  if (config === undefined) return []
  const dir = dirOf(file)
  const out = [compilerOptionsOf(config, dir)]
  if (depth >= EXTENDS_MAX_DEPTH) return out
  // A later `extends` entry overrides an earlier one, so it is looked at first.
  const parents = (Array.isArray(config.extends) ? [...config.extends].reverse() : [config.extends]).map(item => configFileOf(reader, dir, item))
  for (const parent of parents) if (parent !== undefined) out.push(...optionsChain(reader, parent, depth + 1, seen))
  return out
}

/** One config file's aliases (its extends chain merged: the nearest baseUrl / paths win). */
function aliasesOfFile(reader: RepoReader, file: string, depth: number, seen: Set<string>): TsAliases | undefined {
  const chain = optionsChain(reader, file, depth, seen)
  const baseUrl = chain.find(item => item.baseUrl !== undefined)?.baseUrl
  const declared = chain.find(item => item.paths !== undefined)
  const pathsBase = baseUrl ?? declared?.dir ?? dirOf(file)
  const paths: TsAliases['paths'] = []
  for (const [pattern, raw] of Object.entries(declared?.paths ?? {})) {
    if ((pattern.match(/\*/g) ?? []).length > 1 || !Array.isArray(raw)) continue
    const targets = raw.filter((item): item is string => typeof item === 'string' && (item.match(/\*/g) ?? []).length <= 1)
    if (targets.length > 0) paths.push({ pattern, targets: targets.map(target => (pathsBase === '' ? target : `${pathsBase}/${target}`)) })
  }
  if (paths.length === 0 && baseUrl === undefined) return undefined
  return { paths, ...(baseUrl === undefined ? {} : { baseUrl }) }
}

/**
 * The repo's TS/JS path aliases: `tsconfig.json` (else `jsconfig.json`) in `dir`, merged over its
 * local relative `extends` chain (up to EXTENDS_MAX_DEPTH hops; the nearest baseUrl / paths win;
 * paths resolve against baseUrl, else against the file that declares them). A solution config with
 * no aliases of its own (Vite's `files: []` + `references`) takes its referenced configs' paths.
 * Package `extends` (`@tsconfig/node20`) is not followed. Undefined with no config, no alias, or
 * anything malformed.
 */
export function readTsAliases(reader: RepoReader, dir = ''): TsAliases | undefined {
  try {
    const name = tsConfigNameIn(reader, dir)
    if (name === undefined) return undefined
    const own = aliasesOfFile(reader, name, 0, new Set())
    if (own !== undefined) return own
    const config = readJsonc(reader, name)
    const references = Array.isArray(config?.references) ? config.references : []
    const paths: TsAliases['paths'] = []
    let baseUrl: string | undefined
    for (const reference of references) {
      const file = configFileOf(reader, dir, typeof reference === 'object' && reference !== null ? (reference as { path?: unknown }).path : undefined)
      const aliases = file === undefined ? undefined : aliasesOfFile(reader, file, 1, new Set([name]))
      if (aliases === undefined) continue
      paths.push(...aliases.paths)
      baseUrl ??= aliases.baseUrl
    }
    if (paths.length === 0 && baseUrl === undefined) return undefined
    return { paths, ...(baseUrl === undefined ? {} : { baseUrl }) }
  } catch {
    return undefined
  }
}

/** `tsconfig.json` (else `jsconfig.json`) directly inside `dir`, as a repo path. */
function tsConfigNameIn(reader: RepoReader, dir: string): string | undefined {
  for (const base of ['tsconfig.json', 'jsconfig.json']) {
    const path = inDir(dir, base)
    if (reader.probe(path) === 'file') return path
  }
  return undefined
}

function inDir(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`
}

/** The repo file a non-relative specifier names through `paths` (then `baseUrl`), if any. */
export function resolveTsAlias(reader: RepoReader, aliases: TsAliases, spec: string, fromTypeScript = true): string | undefined {
  for (const { pattern, targets } of aliases.paths) {
    const star = pattern.indexOf('*')
    let captured: string | undefined
    if (star === -1) captured = spec === pattern ? '' : undefined
    else {
      const prefix = pattern.slice(0, star)
      const suffix = pattern.slice(star + 1)
      if (spec.length >= prefix.length + suffix.length && spec.startsWith(prefix) && spec.endsWith(suffix)) captured = spec.slice(prefix.length, spec.length - suffix.length)
    }
    if (captured === undefined) continue
    for (const target of targets) {
      const base = repoJoin('', target.replace('*', captured))
      if (base === undefined) continue
      const hit = firstFile(reader, jsCandidates(base, fromTypeScript))
      if (hit !== undefined) return hit
    }
  }
  if (aliases.baseUrl !== undefined) {
    const base = repoJoin(aliases.baseUrl, spec)
    if (base !== undefined) return firstFile(reader, jsCandidates(base, fromTypeScript))
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------
// composer.json PSR-4

/** Namespace prefix (`App\\`) -> repo directories, longest prefix first. */
export type Psr4Map = { prefix: string; dirs: string[] }[]

/** composer.json `autoload["psr-4"]` and `autoload-dev["psr-4"]`; undefined when absent or malformed. */
export function readPsr4Map(reader: RepoReader, configDir = ''): Psr4Map | undefined {
  try {
    const name = inDir(configDir, 'composer.json')
    if (reader.probe(name) !== 'file') return undefined
    const parsed = JSON.parse(reader.read(name).toString('utf8')) as Record<string, unknown>
    const map = new Map<string, string[]>()
    for (const section of ['autoload', 'autoload-dev']) {
      const psr4 = (parsed[section] as Record<string, unknown> | undefined)?.['psr-4']
      if (typeof psr4 !== 'object' || psr4 === null) continue
      for (const [prefix, raw] of Object.entries(psr4 as Record<string, unknown>)) {
        const dirs = (Array.isArray(raw) ? raw : [raw]).filter((item): item is string => typeof item === 'string')
        const normalized = prefix.replace(/^\\+/, '')
        const list = map.get(normalized) ?? []
        for (const dir of dirs) {
          const clean = dir.replace(/\/+$/, '')
          const joined = clean === '' || clean === '.' ? configDir : repoJoin(configDir, clean)
          if (joined !== undefined && !list.includes(joined)) list.push(joined)
        }
        if (list.length > 0) map.set(normalized, list)
      }
    }
    if (map.size === 0) return undefined
    return [...map.entries()].map(([prefix, dirs]) => ({ prefix, dirs })).sort((a, b) => b.prefix.length - a.prefix.length || (a.prefix < b.prefix ? -1 : 1))
  } catch {
    return undefined
  }
}

/** Fully qualified class names a PHP file `use`s: plain, aliased, comma-separated and grouped (`use A\\{B, C\\D as E};`). */
export function phpUseNames(stripped: string): string[] {
  const out: string[] = []
  for (const match of stripped.matchAll(/^[ \t]*use[ \t]+(?!function\b|const\b)([^;]+);/gm)) {
    const body = (match[1] as string).replace(/\s+/g, ' ').trim()
    const brace = body.indexOf('{')
    const items = brace === -1 ? body.split(',').map(item => item.trim()) : body.slice(brace + 1, body.lastIndexOf('}')).split(',').map(item => `${body.slice(0, brace).trim()}${item.trim()}`)
    for (const item of items) {
      const name = item.split(/\s+as\s+/i)[0]?.trim().replace(/^\\+/, '') ?? ''
      if (/^[A-Za-z_][\w]*(?:\\[A-Za-z_][\w]*)+$/.test(name)) out.push(name)
    }
  }
  return [...new Set(out)]
}

function scanPhp(reader: RepoReader, stripped: string, psr4: Psr4Map | undefined): string[] {
  if (psr4 === undefined) return []
  const out: string[] = []
  for (const name of phpUseNames(stripped)) {
    const entry = psr4.find(item => item.prefix === '' || name.startsWith(item.prefix))
    if (entry === undefined) continue
    const rest = name.slice(entry.prefix.length).split('\\').join('/')
    for (const dir of entry.dirs) {
      const file = repoJoin(dir, `${rest}.php`)
      if (file !== undefined && reader.probe(file) === 'file') {
        out.push(file)
        break
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Config, read once per measurement

/** What import resolution may know about the repo; every part is optional and absent configs cost nothing. */
export type ImportConfig = { goModule?: string; tsAliases?: TsAliases; psr4?: Psr4Map }

/** tsconfig/jsconfig aliases, composer PSR-4 and the go.mod module; a missing or malformed file is simply left out. */
export function loadImportConfig(reader: RepoReader): ImportConfig {
  let goModule: string | undefined
  try {
    goModule = readGoModule(reader)
  } catch {
    goModule = undefined
  }
  const tsAliases = readTsAliases(reader)
  const psr4 = readPsr4Map(reader)
  return { ...(goModule === undefined ? {} : { goModule }), ...(tsAliases === undefined ? {} : { tsAliases }), ...(psr4 === undefined ? {} : { psr4 }) }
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

/** The `module` line of `<dir>/go.mod` (default: the repo root), if there is one. */
export function readGoModule(reader: RepoReader, dir = ''): string | undefined {
  const name = inDir(dir, 'go.mod')
  if (reader.probe(name) !== 'file') return undefined
  const text = reader.read(name).toString('utf8')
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

function scanGo(reader: RepoReader, importer: string, stripped: string, goModule: string | undefined, moduleDir = ''): string[] {
  if (goModule === undefined) return []
  const out: string[] = []
  const importerDir = posix.dirname(importer) === '.' ? '' : posix.dirname(importer)
  for (const path of goImportPaths(stripped)) {
    let dir: string | undefined
    if (path === goModule) dir = moduleDir
    else if (path.startsWith(`${goModule}/`)) dir = repoJoin(moduleDir, path.slice(goModule.length + 1))
    if (dir === undefined || dir === importerDir) continue
    // A Go import names a package directory: list it, never read it.
    if (dir !== '' && reader.probe(dir) !== 'directory') continue
    for (const file of reader.listFiles(dir)) {
      if (file.endsWith('.go') && !file.endsWith('_test.go')) out.push(file)
    }
  }
  return out
}

/**
 * Existing repository files the importer imports directly (one hop), deduplicated, excluding
 * itself. `config` is loadImportConfig's answer (a bare string is the go.mod module, as before).
 */
export function scanLocalImports(reader: RepoReader, importer: string, text: string, config: ImportConfig | string | undefined): string[] {
  const language = languageOf(importer)
  if (language === undefined) return []
  const resolved: ImportConfig = typeof config === 'string' ? { goModule: config } : (config ?? {})
  const stripped = stripComments(text, language)
  let found: string[]
  if (language === 'js') {
    const dir = nearestConfigDir(reader, importer, 'ts')
    found = scanJs(reader, importer, stripped, dir === undefined || dir === '' ? resolved.tsAliases : (scopedConfig(reader, 'ts', dir) as TsAliases | undefined))
  } else if (language === 'python') found = scanPython(reader, importer, stripped)
  else if (language === 'php') {
    const dir = nearestConfigDir(reader, importer, 'php')
    found = scanPhp(reader, stripped, dir === undefined || dir === '' ? resolved.psr4 : (scopedConfig(reader, 'php', dir) as Psr4Map | undefined))
  } else {
    const dir = nearestConfigDir(reader, importer, 'go')
    const goModule = dir === undefined || dir === '' ? resolved.goModule : (scopedConfig(reader, 'go', dir) as string | undefined)
    found = scanGo(reader, importer, stripped, goModule, dir ?? '')
  }
  return [...new Set(found)].filter(path => path !== importer)
}

// ---------------------------------------------------------------------------------------------
// Nearest-ancestor configs (monorepos)

type ConfigKind = 'ts' | 'go' | 'php'
const CONFIG_FILES: Record<ConfigKind, readonly string[]> = { ts: ['tsconfig.json', 'jsconfig.json'], go: ['go.mod'], php: ['composer.json'] }
/** Per reader: `kind:dir` -> nearest config dir ('' is the root, null none), and `kind@dir` -> parsed config. */
const scopeCache = new WeakMap<RepoReader, Map<string, unknown>>()

function cacheOf(reader: RepoReader): Map<string, unknown> {
  let cache = scopeCache.get(reader)
  if (cache === undefined) {
    cache = new Map()
    scopeCache.set(reader, cache)
  }
  return cache
}

/**
 * The directory of the importer's nearest-ancestor config of `kind` inside the repo ('' is the
 * root), or undefined when no ancestor has one. Each directory is probed once per reader.
 */
export function nearestConfigDir(reader: RepoReader, importer: string, kind: ConfigKind): string | undefined {
  const cache = cacheOf(reader)
  const chain: string[] = []
  let dir = posix.dirname(importer) === '.' ? '' : posix.dirname(importer)
  let found: string | null = null
  for (;;) {
    const key = `${kind}:${dir}`
    if (cache.has(key)) {
      found = cache.get(key) as string | null
      break
    }
    chain.push(key)
    if (CONFIG_FILES[kind].some(name => reader.probe(inDir(dir, name)) === 'file')) {
      found = dir
      break
    }
    if (dir === '') break
    dir = posix.dirname(dir) === '.' ? '' : posix.dirname(dir)
  }
  for (const key of chain) cache.set(key, found)
  return found ?? undefined
}

function scopedConfig(reader: RepoReader, kind: ConfigKind, dir: string): unknown {
  const cache = cacheOf(reader)
  const key = `${kind}@${dir}`
  if (!cache.has(key)) {
    let value: unknown
    try {
      value = kind === 'ts' ? readTsAliases(reader, dir) : kind === 'php' ? readPsr4Map(reader, dir) : readGoModule(reader, dir)
    } catch {
      value = undefined
    }
    cache.set(key, value)
  }
  return cache.get(key)
}
