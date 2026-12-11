// v0.1.16 Michelin: the $0 plan scaffold orch-w1 reads on turn 1. No model, no network, no shell.
// Bounded so it runs well under 100 ms on a normal repository: the walk skips vendored and build
// trees and stops at WALK_MAX_ENTRIES paths, at most SCAN_MAX_FILES files are read, each capped at
// READ_MAX_BYTES.
//
// - literals: the strings the mission says verbatim (quoted/backticked text, X-* and well-known
//   headers, ALL_CAPS_CODES, HTTP statuses in status context, exported names).
// - topology: the scope's local import DAG (relative, tsconfig paths, composer PSR-4, go.mod,
//   Python, and package.json `imports` `#subpath` maps), each file a core / seam / leaf.
// - oneWayDoors: files with hard-to-reverse signals (money, schema, auth, public exports,
//   destructive fs, production deploys).
// - narrowingTools: the repo's own fast static checks.
import { readdirSync } from 'node:fs'
import { join, posix } from 'node:path'

import { jsCandidates, loadImportConfig, parseJsonc, scanLocalImports, stripComments, languageOf } from './import-scan'
import type { EntryKind, RepoReader } from './repo-reader'
import { loadAgentLintRules } from './agent-lint'
import { readFilePrefix } from './support'
import type { MissionPacket } from '../shared/schemas'

export const WALK_MAX_ENTRIES = 5_000
export const SCAN_MAX_FILES = 400
export const READ_MAX_BYTES = 64 * 1024
export const CONTEXT_MAX_BYTES = 24 * 1024
export const LITERALS_MAX = 40
export const LITERAL_MAX_CHARS = 80
export const ONE_WAY_MAX = 40
const EXPORTS_PER_FILE_MAX = 12

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'vendor', 'build', 'coverage', '.swarm', '.next', 'target', '__pycache__', '.venv', 'venv', '.turbo', '.cache'])
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|php|go|py)$/
/** Test paths: spec/, test(s)/, __tests__/ directories, or *.test.* / *.spec.* / *_test.* files. */
export const TEST_PATH = /(^|\/)(spec|tests?|__tests__)\/|\.(test|spec)\.[^/]+$|_test\.[^/]+$/
/** v0.1.16 audit: verify/** and .swarm/** are harness artifacts (ledger, models, lint rules, plans), never product code. */
export const ARTIFACT_PATH = /^(?:\.\/)?(?:verify|\.swarm)\//

export type MissionLike = {
  mission_id?: unknown
  id?: unknown
  goal?: unknown
  acceptance?: unknown
  checks?: unknown
  constraints?: unknown
  guards?: unknown
  outcome_anchor?: unknown
  scope?: unknown
  files?: unknown
  mission?: unknown
}

export type PlanScaffoldMission = Pick<MissionPacket, 'mission_id' | 'goal' | 'acceptance' | 'constraints' | 'outcome_anchor' | 'scope'> | MissionLike

export type TopologyLayer = 'core' | 'seam' | 'leaf'
export type TopologyFile = { path: string; lines: number; exports: string[]; imports: string[]; layer: TopologyLayer }
export type PlanTopology = { files: TopologyFile[]; waves: { core: string[]; later: string[] } }
export type OneWayDoor = { path: string; signals: string[] }

export type PlanScaffold = {
  literals: string[]
  topology: PlanTopology
  oneWayDoors: OneWayDoor[]
  narrowingTools: string[]
  /** Valid rules in verify/agent-lint.json (0 when absent). */
  agentLintRules: number
}

// ---------------------------------------------------------------------------------------------
// Literals

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const strings = (value: unknown): string[] => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
const fieldsOf = (value: unknown, key: string): string[] => (Array.isArray(value) ? value.flatMap(item => (isRecord(item) ? strings(item[key]) : [])) : [])

const KNOWN_HEADERS = ['Retry-After', 'Idempotency-Key', 'Cache-Control', 'Content-Type', 'Content-Length', 'If-Match', 'If-None-Match', 'Set-Cookie', 'Last-Modified', 'WWW-Authenticate', 'ETag', 'Accept-Language', 'Content-Disposition', 'Access-Control-Allow-Origin']
const QUOTED = /(?<![\w\\])(['"`])([^'"`\n\r]{2,80}?)\1(?![\w])/g
const X_HEADER = /(?<![\w-])X-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g
const CAPS_CODE = /(?<![\w-])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![\w-])/g
const EXPORT_NAME = /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g
const STATUS_NUMBER = /(?<![\w.-])([1-5]\d\d)(?![\w.-])/g
const STATUS_BEFORE = /(?:status|http|code|respon\w*|return\w*|repl\w*|answer\w*|fail\w* with|reject\w* with)\W{0,3}(?:code\W{0,3})?(?:of\W{0,2})?(?:an?\W{1,2})?(?:http\W{0,2})?$/i
const STATUS_AFTER = /^\s*(?:status|response|error|conflict|not found|created|accepted|bad request|unauthori[sz]ed|forbidden|too many|unprocessable|ok\b|no content|gone|internal|service unavailable|payment required|precondition|locked|redirect|moved|see other|temporary)/i

/** Verbatim literals of one text, in order of appearance. */
export function extractLiterals(text: string): string[] {
  const found: { at: number; value: string }[] = []
  const add = (at: number, value: string) => {
    const trimmed = value.trim()
    if (trimmed.length >= 2 && trimmed.length <= LITERAL_MAX_CHARS) found.push({ at, value: trimmed })
  }
  for (const hit of text.matchAll(QUOTED)) add(hit.index ?? 0, hit[2] as string)
  for (const hit of text.matchAll(X_HEADER)) add(hit.index ?? 0, hit[0])
  for (const header of KNOWN_HEADERS) {
    const pattern = new RegExp(`(?<![\\w-])${header}(?![\\w-])`, 'g')
    for (const hit of text.matchAll(pattern)) add(hit.index ?? 0, hit[0])
  }
  for (const hit of text.matchAll(CAPS_CODE)) add(hit.index ?? 0, hit[0])
  for (const hit of text.matchAll(EXPORT_NAME)) add(hit.index ?? 0, hit[1] as string)
  for (const hit of text.matchAll(STATUS_NUMBER)) {
    const at = hit.index ?? 0
    const before = text.slice(Math.max(0, at - 32), at)
    const after = text.slice(at + 3, at + 40)
    if (STATUS_BEFORE.test(before) || STATUS_AFTER.test(after)) found.push({ at, value: hit[1] as string })
  }
  found.sort((a, b) => a.at - b.at)
  return [...new Set(found.map(item => item.value))]
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function missionTexts(mission: Record<string, unknown>): string[] {
  const anchor = isRecord(mission.outcome_anchor) ? mission.outcome_anchor : {}
  return [
    ...strings(mission.goal),
    ...strings(mission.acceptance),
    ...strings(mission.checks),
    ...strings(mission.constraints),
    ...strings(mission.guards),
    ...strings(anchor.final_outcome_summary),
    ...fieldsOf(anchor.must_be_true, 'assertion'),
    ...fieldsOf(anchor.must_not_break, 'invariant'),
    ...fieldsOf(anchor.proof_contract, 'expected'),
  ]
}

function readCapped(abs: string, max: number): string | undefined {
  try {
    return readFilePrefix(abs, max).toString('utf8')
  } catch {
    return undefined
  }
}

/** The mission's verbatim literals, then the hydrated context file's, deduplicated, at most LITERALS_MAX. */
export function missionLiteralsOf(repoRoot: string, mission: PlanScaffoldMission): string[] {
  const record = unwrapMission(mission)
  const out = new Set<string>()
  for (const text of missionTexts(record)) for (const literal of extractLiterals(text)) out.add(literal)
  const id = typeof record.mission_id === 'string' ? record.mission_id : typeof record.id === 'string' ? record.id : undefined
  if (id !== undefined && SAFE_ID.test(id) && !id.includes('..')) {
    const context = readCapped(join(repoRoot, '.swarm', 'context', `${id}-context.md`), CONTEXT_MAX_BYTES)
    if (context !== undefined) for (const literal of extractLiterals(context)) out.add(literal)
  }
  return [...out].slice(0, LITERALS_MAX)
}

function unwrapMission(mission: PlanScaffoldMission): Record<string, unknown> {
  const record = mission as Record<string, unknown>
  return isRecord(record.mission) ? record.mission : record
}

// ---------------------------------------------------------------------------------------------
// One-way door signals

// v0.1.16 audit: word-boundary domain matches plus content evidence. A path segment names money
// (escrow/, payments.ts) or a code line does arithmetic on a money identifier (amountCents * feeBps);
// "Escrow" in a header string, a package name or a ledger.tsv is not a money door.
const MONEY_WORDS = new Set(['money', 'cents', 'escrow', 'escrows', 'billing', 'payout', 'payouts', 'payment', 'payments', 'refund', 'refunds', 'invoice', 'invoices', 'currency', 'currencies'])
const MONEY_IDENT = new Set(['money', 'cent', 'cents', 'amount', 'amounts', 'fee', 'fees', 'price', 'prices', 'balance', 'balances', 'payout', 'payouts', 'refund', 'refunds', 'currency', 'tax', 'subtotal'])
const CODE_FILE = /\.(?:[cm]?[jt]sx?|php|go|py|rb|java|kt|cs|rs|swift|scala)$/
const ARITHMETIC = /(?:[\w)\]]\s*(?:[*/%]|\+(?!\+)|-(?![->]))\s*[\w(]|Math\.(?:floor|round|ceil|trunc)\b)/
const IDENT = /[A-Za-z_$][\w$]*/g
const SCHEMA_PATH = /\.sql$|(?:^|\/)migrations?\//i
const SCHEMA = /\b(?:CREATE|ALTER|DROP)\s+TABLE\b/i
const DESTRUCTIVE_DB = /\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b|\bTRUNCATE\s+(?:TABLE\s+)?[\w"`]/i
const AUTH_PATH = /(?:^|[/_.-])(?:auth(?:n|z|entication|orization|orize)?|crypto|tokens?|permissions?|oauth|jwt|sessions?|passwords?|secrets?|acl|rbac)(?=$|[/_.-])/i
const AUTH = /\b(?:jsonwebtoken|bcrypt|argon2|createHmac|createCipheriv|createSign|scrypt|passport|jwt\.sign|jwt\.verify)\b/i
const DESTRUCTIVE = /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bfs\.rm\(|\bfs\.unlink\(|\bunlinkSync\b|\brmSync\b|\brmdirSync\b/
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/
const DEPLOY_NAME = /^(?:deploy|release|publish|cd|prod|production)(?:[-_.][\w.-]*)?\.ya?ml$/i
// Production deploy evidence in a workflow (comments stripped): a production environment, a
// release/tag trigger, or a publish/push/apply step.
const DEPLOY = [
  /\benvironment\s*:\s*['"]?(?:prod|production)\b/i,
  /\benvironment\s*:\s*\n\s+name\s*:\s*['"]?(?:prod|production)\b/i,
  /^on\s*:.*\brelease\b/m,
  /^\s+release\s*:\s*$/m,
  /^\s+tags\s*:/m,
  /\b(?:npm|pnpm|yarn)\s+publish\b|\bgh\s+release\s+create\b|\bdocker\s+push\b|\bkubectl\s+apply\b|\bhelm\s+(?:upgrade|install)\b|\bterraform\s+apply\b|\bdeploy\.sh\b|--prod\b/,
]

const wordsOf = (text: string): string[] => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(word => word !== '')

/** Code lines without comments and with string bodies blanked (best effort, one line at a time). */
function codeLines(content: string): string[] {
  return content.split('\n').map(line => line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, "''").replace(/\/\*.*?\*\/|\/\/.*$|(?:^|\s)#.*$/g, '').trim()).filter(line => line !== '' && !line.startsWith('*'))
}

function moneyOf(path: string, content: string): boolean {
  if (wordsOf(path).some(word => MONEY_WORDS.has(word))) return true
  if (!CODE_FILE.test(path)) return false
  return codeLines(content).some(line => ARITHMETIC.test(line) && (line.match(IDENT) ?? []).some(id => wordsOf(id).some(word => MONEY_IDENT.has(word))))
}

function prodDeployOf(path: string, content: string): boolean {
  if (!WORKFLOW_PATH.test(path)) return false
  if (DEPLOY_NAME.test(posix.basename(path))) return true
  const text = content.split('\n').map(line => line.replace(/(^|\s)#.*$/, '$1')).join('\n')
  return DEPLOY.some(pattern => pattern.test(text))
}

/**
 * Hard-to-reverse signals of one file, by path and (when given) content; empty means two-way.
 * Tests, verify/** and .swarm/** artifacts and *.md are always two-way (v0.1.16 audit).
 */
export function oneWaySignalsOf(path: string, content: string): string[] {
  if (TEST_PATH.test(path) || ARTIFACT_PATH.test(path) || /\.(?:md|mdx|markdown)$/i.test(path)) return []
  const out: string[] = []
  const lower = path.toLowerCase()
  if (moneyOf(path, content)) out.push('money')
  if (SCHEMA_PATH.test(lower) || SCHEMA.test(content)) out.push('schema')
  if (AUTH_PATH.test(lower) || AUTH.test(content)) out.push('auth')
  if (posix.basename(path) === 'package.json' && content !== '') {
    let manifest: unknown
    try {
      manifest = JSON.parse(content)
    } catch {
      manifest = undefined
    }
    if (isRecord(manifest) && (manifest.exports !== undefined || manifest.main !== undefined)) out.push('public-exports')
  }
  if (DESTRUCTIVE.test(content)) out.push('destructive-fs')
  if (DESTRUCTIVE_DB.test(content)) out.push('destructive-db')
  if (prodDeployOf(path, content)) out.push('prod-deploy')
  return out
}

// ---------------------------------------------------------------------------------------------
// Walk + in-memory reader (probes hit a Set, never the disk)

type Walk = { files: string[]; fileSet: Set<string>; dirs: Set<string> }

function walkRepo(repoRoot: string): Walk {
  const files: string[] = []
  const dirs = new Set<string>([''])
  const queue: string[] = ['']
  let entries = 0
  while (queue.length > 0 && entries < WALK_MAX_ENTRIES) {
    const dir = queue.shift() as string
    let list
    try {
      list = readdirSync(dir === '' ? repoRoot : join(repoRoot, dir), { withFileTypes: true })
    } catch {
      continue
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of list) {
      if (++entries > WALK_MAX_ENTRIES) break
      const rel = dir === '' ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        dirs.add(rel)
        queue.push(rel)
      } else if (entry.isFile()) files.push(rel)
    }
  }
  return { files, fileSet: new Set(files), dirs }
}

class WalkReader implements RepoReader {
  readonly source = 'working_tree' as const
  constructor(
    private readonly root: string,
    private readonly walk: Walk,
  ) {}
  inspect(path: string): EntryKind {
    return this.walk.fileSet.has(path) ? 'file' : this.walk.dirs.has(path) ? 'directory' : 'missing'
  }
  probe(path: string): EntryKind | 'unsafe' {
    return this.inspect(path)
  }
  read(path: string): Buffer {
    return readFilePrefix(join(this.root, path), READ_MAX_BYTES)
  }
  listFiles(dir: string): string[] {
    const prefix = dir === '' ? '' : `${dir}/`
    return this.walk.files.filter(file => file.startsWith(prefix) && !file.slice(prefix.length).includes('/'))
  }
}

// ---------------------------------------------------------------------------------------------
// package.json `imports` (#subpath maps)

type SubpathMap = { pattern: string; target: string }[]

function subpathTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(subpathTarget).find(item => item !== undefined)
  if (isRecord(value)) {
    for (const key of ['import', 'node', 'default', 'require']) {
      const hit = subpathTarget(value[key])
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

function readSubpathMap(reader: WalkReader, dir: string): SubpathMap | undefined {
  const name = dir === '' ? 'package.json' : `${dir}/package.json`
  if (reader.probe(name) !== 'file') return undefined
  let manifest: unknown
  try {
    manifest = parseJsonc(reader.read(name).toString('utf8'))
  } catch {
    return undefined
  }
  if (!isRecord(manifest) || !isRecord(manifest.imports)) return undefined
  const out: SubpathMap = []
  for (const [pattern, value] of Object.entries(manifest.imports)) {
    const target = subpathTarget(value)
    if (pattern.startsWith('#') && target !== undefined && target.startsWith('./')) out.push({ pattern, target: posix.normalize(posix.join(dir === '' ? '.' : dir, target)) })
  }
  return out
}

function resolveSubpath(reader: WalkReader, map: SubpathMap, spec: string): string | undefined {
  for (const { pattern, target } of map) {
    let base: string | undefined
    const star = pattern.indexOf('*')
    if (star === -1) base = spec === pattern ? target : undefined
    else {
      const head = pattern.slice(0, star)
      const tail = pattern.slice(star + 1)
      if (spec.startsWith(head) && spec.endsWith(tail) && spec.length >= head.length + tail.length) {
        base = target.replace('*', spec.slice(head.length, spec.length - tail.length))
      }
    }
    if (base === undefined || base.startsWith('..')) continue
    const hit = jsCandidates(base, false).find(candidate => reader.probe(candidate) === 'file')
    if (hit !== undefined) return hit
  }
  return undefined
}

const IMPORTISH = /\b(?:import|require|from|export)\b/
const HASH_SPECIFIER = /\b(?:from\s*|import\s*\(\s*|import\s*|require\s*\(\s*)(['"])(#[^'"\r\n]+)\1/g

function nearestPackageDir(reader: WalkReader, file: string): string | undefined {
  let dir = posix.dirname(file) === '.' ? '' : posix.dirname(file)
  for (;;) {
    if (reader.probe(dir === '' ? 'package.json' : `${dir}/package.json`) === 'file') return dir
    if (dir === '') return undefined
    dir = posix.dirname(dir) === '.' ? '' : posix.dirname(dir)
  }
}

// ---------------------------------------------------------------------------------------------
// Topology

const JS_EXPORT_LIST = /\bexport\s*\{([^}]*)\}/g

function exportsOf(path: string, text: string): string[] {
  const out: string[] = []
  const language = languageOf(path)
  if (language === 'js') {
    for (const hit of text.matchAll(EXPORT_NAME)) out.push(hit[1] as string)
    for (const hit of text.matchAll(JS_EXPORT_LIST)) {
      for (const part of (hit[1] as string).split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim() ?? ''
        if (/^[A-Za-z_$][\w$]*$/.test(name)) out.push(name)
      }
    }
  } else if (language === 'python') {
    for (const hit of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)/gm)) out.push(hit[1] as string)
  } else if (language === 'go') {
    for (const hit of text.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/gm)) out.push(hit[1] as string)
  } else if (language === 'php') {
    for (const hit of text.matchAll(/^\s*(?:final\s+|abstract\s+)?(?:class|interface|trait|enum|function)\s+([A-Za-z_]\w*)/gm)) out.push(hit[1] as string)
  }
  return [...new Set(out)].slice(0, EXPORTS_PER_FILE_MAX)
}

function lineCount(text: string): number {
  if (text === '') return 0
  const parts = text.split('\n').length
  return text.endsWith('\n') ? parts - 1 : parts
}

function scopeSeeds(walk: Walk, scope: string[]): string[] {
  const sources = walk.files.filter(file => SOURCE_FILE.test(file) && !TEST_PATH.test(file))
  if (scope.length === 0) return sources
  const prefixes = scope.map(item => item.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '').replace(/\/+$/, ''))
  return sources.filter(file => prefixes.some(prefix => prefix === '' || prefix === '.' || file === prefix || file.startsWith(`${prefix}/`)))
}

type ImportScan = { reader: WalkReader; config: ReturnType<typeof loadImportConfig>; subpathMaps: Map<string, SubpathMap | undefined> }

function importScanOf(repoRoot: string, walk: Walk): ImportScan {
  const reader = new WalkReader(repoRoot, walk)
  return { reader, config: loadImportConfig(reader), subpathMaps: new Map() }
}

/** 1-hop local imports of one file: relative, tsconfig/jsconfig paths, PSR-4, go.mod, Python, package.json `#subpath`. */
function importsOfText(scan: ImportScan, file: string, text: string): string[] {
  const { reader, config, subpathMaps } = scan
  // JS/TS: only the lines that can carry a specifier are comment-stripped and scanned (a large
  // file is mostly body); Python/Go/PHP import blocks span lines, so they are scanned whole.
  const isJs = languageOf(file) === 'js'
  const importText = isJs ? text.split('\n').filter(line => IMPORTISH.test(line)).join('\n') : text
  let imports: string[] = []
  try {
    imports = scanLocalImports(reader, file, importText, config)
  } catch {
    imports = []
  }
  if (isJs && importText.includes('#')) {
    const dir = nearestPackageDir(reader, file)
    if (dir !== undefined) {
      if (!subpathMaps.has(dir)) subpathMaps.set(dir, readSubpathMap(reader, dir))
      const map = subpathMaps.get(dir)
      if (map !== undefined && map.length > 0) {
        const stripped = stripComments(importText, 'js')
        for (const hit of stripped.matchAll(HASH_SPECIFIER)) {
          const target = resolveSubpath(reader, map, hit[2] as string)
          if (target !== undefined && target !== file) imports.push(target)
        }
      }
    }
  }
  return [...new Set(imports)]
}

/**
 * v0.1.16 audit: the repo's 1-hop import lookup plan-check follows for seams (P0-1a). Lazy: the
 * walk runs on the first call; each file is read once (READ_MAX_BYTES) and cached. Test files are
 * never import targets; an unknown or unreadable file imports nothing.
 */
export function repoImportsOf(repoRoot: string): (path: string) => string[] {
  let scan: ImportScan | undefined
  const cache = new Map<string, string[]>()
  return (path: string) => {
    const file = path.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '')
    const hit = cache.get(file)
    if (hit !== undefined) return hit
    scan ??= importScanOf(repoRoot, walkRepo(repoRoot))
    const text = scan.reader.inspect(file) === 'file' ? readCapped(join(repoRoot, file), READ_MAX_BYTES) : undefined
    const imports = text === undefined ? [] : importsOfText(scan, file, text).filter(target => !TEST_PATH.test(target))
    cache.set(file, imports)
    return imports
  }
}

function buildTopology(repoRoot: string, walk: Walk, scope: string[], texts: Map<string, string>): PlanTopology {
  const scan = importScanOf(repoRoot, walk)
  const importsOf = new Map<string, string[]>()
  const queue = scopeSeeds(walk, scope)
  const queued = new Set(queue)
  while (queue.length > 0 && importsOf.size < SCAN_MAX_FILES) {
    const file = queue.shift() as string
    const text = readCapped(join(repoRoot, file), READ_MAX_BYTES) ?? ''
    texts.set(file, text)
    const imports = importsOfText(scan, file, text).filter(target => !TEST_PATH.test(target))
    importsOf.set(file, imports)
    for (const target of imports) {
      if (!queued.has(target) && SOURCE_FILE.test(target)) {
        queued.add(target)
        queue.push(target)
      }
    }
  }
  const importedBy = new Map<string, number>()
  for (const imports of importsOf.values()) for (const target of imports) importedBy.set(target, (importedBy.get(target) ?? 0) + 1)
  const files: TopologyFile[] = []
  for (const [path, imports] of importsOf) {
    const text = texts.get(path) ?? ''
    const imported = (importedBy.get(path) ?? 0) > 0
    const layer: TopologyLayer = imported && imports.length === 0 ? 'core' : imported ? 'seam' : 'leaf'
    files.push({ path, lines: lineCount(text), exports: exportsOf(path, text), imports, layer })
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return {
    files,
    waves: { core: files.filter(file => file.layer === 'core').map(file => file.path), later: files.filter(file => file.layer !== 'core').map(file => file.path) },
  }
}

// ---------------------------------------------------------------------------------------------
// Narrowing tools

function readJson(abs: string): Record<string, unknown> | undefined {
  const text = readCapped(abs, READ_MAX_BYTES)
  if (text === undefined) return undefined
  try {
    const value = parseJsonc(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function narrowingToolsOf(repoRoot: string, walk: Walk): string[] {
  const has = (path: string) => walk.fileSet.has(path)
  const pkg = has('package.json') ? readJson(join(repoRoot, 'package.json')) : undefined
  const deps = new Set<string>()
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const block = pkg?.[key]
    if (isRecord(block)) for (const name of Object.keys(block)) deps.add(name)
  }
  const scripts = isRecord(pkg?.scripts) ? Object.values(pkg.scripts).filter((item): item is string => typeof item === 'string').join('\n') : ''
  const composer = has('composer.json') ? readJson(join(repoRoot, 'composer.json')) : undefined
  const composerDeps = new Set<string>()
  for (const key of ['require', 'require-dev']) {
    const block = composer?.[key]
    if (isRecord(block)) for (const name of Object.keys(block)) composerDeps.add(name)
  }
  const pyproject = has('pyproject.toml') ? (readCapped(join(repoRoot, 'pyproject.toml'), READ_MAX_BYTES) ?? '') : ''
  const out: string[] = []
  if (has('tsconfig.json') || deps.has('typescript') || /\btsc\b/.test(scripts)) out.push('tsc --noEmit')
  if (has('biome.json') || has('biome.jsonc') || deps.has('@biomejs/biome') || /\bbiome\b/.test(scripts)) out.push('biome check')
  if (deps.has('eslint') || /\beslint\b/.test(scripts) || walk.files.some(file => /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.\w+)?)$/.test(file))) out.push('eslint')
  if (composerDeps.has('phpstan/phpstan') || has('phpstan.neon') || has('phpstan.neon.dist')) out.push('phpstan')
  if (has('go.mod')) out.push('go vet')
  if (has('ruff.toml') || has('.ruff.toml') || /\bruff\b/.test(pyproject)) out.push('ruff')
  return out
}

// ---------------------------------------------------------------------------------------------
// The scaffold

export function preparePlanScaffold(repoRoot: string, mission: PlanScaffoldMission): PlanScaffold {
  const record = unwrapMission(mission)
  const scope = [...strings(record.scope), ...strings(record.files)]
  const walk = walkRepo(repoRoot)
  const texts = new Map<string, string>()
  const topology = buildTopology(repoRoot, walk, scope, texts)

  const candidates = new Set<string>(topology.files.map(file => file.path))
  for (const file of walk.files) {
    if (candidates.size >= SCAN_MAX_FILES + ONE_WAY_MAX) break
    if (WORKFLOW_PATH.test(file) || file === 'package.json' || SCHEMA_PATH.test(file)) candidates.add(file)
  }
  const prefixes = scope.map(item => item.replace(/^\.\//, '').replace(/\/+$/, ''))
  for (const file of walk.files) {
    if (candidates.size >= SCAN_MAX_FILES + ONE_WAY_MAX) break
    if (prefixes.some(prefix => file === prefix || file.startsWith(`${prefix}/`))) candidates.add(file)
  }
  const oneWayDoors: OneWayDoor[] = []
  for (const path of [...candidates].sort()) {
    if (oneWayDoors.length >= ONE_WAY_MAX) break
    let content = texts.get(path)
    if (content === undefined) {
      content = readCapped(join(repoRoot, path), READ_MAX_BYTES) ?? ''
      texts.set(path, content)
    }
    const signals = oneWaySignalsOf(path, content)
    if (signals.length > 0) oneWayDoors.push({ path, signals })
  }

  return {
    literals: missionLiteralsOf(repoRoot, mission),
    topology,
    oneWayDoors,
    narrowingTools: narrowingToolsOf(repoRoot, walk),
    agentLintRules: loadAgentLintRules(repoRoot).rules.length,
  }
}

// ---------------------------------------------------------------------------------------------
// Digest

function listLine(label: string, items: string[], budget: number): string {
  let line = `${label}:`
  let used = 0
  for (const [index, item] of items.entries()) {
    const rest = items.length - index - 1
    const piece = `${used === 0 ? ' ' : ', '}${item}`
    const tail = rest > 0 ? ` (+${rest} more)` : ''
    if (line.length + piece.length + tail.length > budget) {
      return `${line} (+${items.length - index} more)`
    }
    line += piece
    used++
  }
  return used === 0 ? `${line} none` : line
}

/** The compact `<PLAN_SCAFFOLD>` block orch-w1 reads on turn 1, at most `maxChars` characters. */
export function formatPlanScaffoldDigest(s: PlanScaffold, maxChars = 1500): string {
  const open = '<PLAN_SCAFFOLD>'
  const close = '</PLAN_SCAFFOLD>'
  const layer = (name: TopologyLayer) => s.topology.files.filter(file => file.layer === name).map(file => file.path)
  const tail = `narrowing: ${s.narrowingTools.length === 0 ? 'none' : s.narrowingTools.join(', ')}; agent-lint rules: ${s.agentLintRules}`
  const sections: [string, string[]][] = [
    ['literals (verbatim)', s.literals.map(literal => JSON.stringify(literal))],
    ['wave 1 core', s.topology.waves.core],
    ['one-way doors', s.oneWayDoors.map(door => `${door.path} [${door.signals.join('+')}]`)],
    ['seams', layer('seam')],
    ['leaves', layer('leaf')],
  ]
  // Every section keeps at least its `label: (+N more)` line, so a tight budget never hides a section.
  const minimal = sections.map(([label, items]) => (items.length === 0 ? `${label}: none` : `${label}: (+${items.length} more)`).length + 1)
  const lines: string[] = []
  let remaining = maxChars - open.length - close.length - tail.length - 3
  sections.forEach(([label, items], index) => {
    const reserve = minimal.slice(index + 1).reduce((sum, size) => sum + size, 0)
    const line = listLine(label, items, Math.min(remaining - reserve - 1, 600))
    lines.push(line)
    remaining -= line.length + 1
  })
  const out = [open, ...lines, tail, close].join('\n')
  if (out.length <= maxChars) return out
  return `${out.slice(0, Math.max(0, maxChars - close.length - 1))}\n${close}`.slice(-maxChars)
}
