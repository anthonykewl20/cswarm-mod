// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.

/** Thrown by `canonicalJson` for any value JSON cannot represent deterministically. */
export class CanonicalJsonError extends Error {
  readonly path: string

  constructor(path: string, reason: string) {
    super(`${path}: ${reason}`)
    this.name = 'CanonicalJsonError'
    this.path = path
  }
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function keyPath(parent: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`
}

function encode(value: unknown, path: string, ancestors: Set<object>): string {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError(path, `non-finite number (${String(value)})`)
      }
      return JSON.stringify(value)
    case 'bigint':
      throw new CanonicalJsonError(path, 'BigInt is not JSON')
    case 'function':
      throw new CanonicalJsonError(path, 'function is not JSON')
    case 'symbol':
      throw new CanonicalJsonError(path, 'symbol is not JSON')
    case 'undefined':
      throw new CanonicalJsonError(path, 'undefined is not JSON')
    case 'object':
      break
  }

  if (value === null) {
    return 'null'
  }

  const object = value as object
  if (ancestors.has(object)) {
    throw new CanonicalJsonError(path, 'circular reference')
  }

  ancestors.add(object)
  try {
    if (Array.isArray(object)) {
      const items: string[] = []
      for (let index = 0; index < object.length; index++) {
        // A hole reads as undefined and is refused like an explicit undefined.
        items.push(encode((object as unknown[])[index], `${path}[${index}]`, ancestors))
      }
      return `[${items.join(',')}]`
    }

    if (!isPlainObject(object)) {
      const name = (object as { constructor?: { name?: unknown } }).constructor?.name
      throw new CanonicalJsonError(path, `non-plain object (${typeof name === 'string' ? name : 'unknown'})`)
    }

    const record = object as Record<string, unknown>
    const members: string[] = []
    for (const key of Object.keys(record).sort()) {
      const member = record[key]
      if (member === undefined) {
        continue // JSON semantics: an undefined member is omitted.
      }
      members.push(`${JSON.stringify(key)}:${encode(member, keyPath(path, key), ancestors)}`)
    }
    return `{${members.join(',')}}`
  } finally {
    ancestors.delete(object)
  }
}

/**
 * Deterministic JSON: object keys sorted by UTF-16 code unit at every depth, no whitespace.
 * Throws `CanonicalJsonError` (with the offending path) on NaN, ±Infinity, BigInt, functions,
 * symbols, top-level undefined, undefined (or holes) in arrays, non-plain objects and cycles.
 * Repeated non-circular references are allowed.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, '$', new Set())
}

export type RepoPathOptions = {
  /** Accept a `:start-end` line range suffix. Default true. */
  allowLineRange?: boolean
  /** Accept `*`, `?`, `[`, `]`, `{`, `}`. Default false. */
  allowGlobs?: boolean
}

export type RepoPathResult =
  | { ok: true; filePath: string; startLine?: number; endLine?: number; canonicalSpec: string }
  | { ok: false; error: string }

const MAX_LINE = 1_000_000_000
const LINE_NUMBER = /^[1-9][0-9]*$/
const GLOB_CHARS = /[*?[\]{}]/

function parseLine(text: string): number | undefined {
  if (!LINE_NUMBER.test(text)) {
    return undefined
  }
  const line = Number(text)
  return line <= MAX_LINE ? line : undefined
}

/**
 * Parses a repository-relative path spec (`src/a.ts` or `src/a.ts:10-20`) with no filesystem
 * access, failing closed on anything that could name a file outside the repository or be
 * ambiguous. `./a//b.ts` normalizes to `a/b.ts`.
 */
export function normalizeRepoPath(rawSpec: unknown, options: RepoPathOptions = {}): RepoPathResult {
  const allowLineRange = options.allowLineRange ?? true
  const allowGlobs = options.allowGlobs ?? false

  if (typeof rawSpec !== 'string') {
    return { ok: false, error: 'path must be a string' }
  }
  if (rawSpec.trim() === '') {
    return { ok: false, error: 'path is empty' }
  }
  if (rawSpec !== rawSpec.trim()) {
    return { ok: false, error: 'path has leading or trailing whitespace' }
  }
  if (rawSpec.includes('\0')) {
    return { ok: false, error: 'path contains a NUL byte' }
  }
  if (/[\x00-\x1f\x7f]/.test(rawSpec)) {
    return { ok: false, error: 'path contains a control character' }
  }
  if (rawSpec.includes('\\')) {
    return { ok: false, error: 'path contains a backslash' }
  }
  if (/^[A-Za-z]:/.test(rawSpec)) {
    return { ok: false, error: 'path is an absolute Windows path' }
  }

  const colons = rawSpec.split(':').length - 1
  if (colons > 1) {
    return { ok: false, error: 'path has more than one colon' }
  }

  let pathPart = rawSpec
  let startLine: number | undefined
  let endLine: number | undefined

  if (colons === 1) {
    const at = rawSpec.indexOf(':')
    pathPart = rawSpec.slice(0, at)
    const range = rawSpec.slice(at + 1)
    if (range === '') {
      return { ok: false, error: 'path has a trailing colon' }
    }
    if (!allowLineRange) {
      return { ok: false, error: 'line range is not allowed here' }
    }
    const match = /^([^-]+)-([^-]+)$/.exec(range)
    const start = match?.[1] === undefined ? undefined : parseLine(match[1])
    const end = match?.[2] === undefined ? undefined : parseLine(match[2])
    if (start === undefined || end === undefined) {
      return { ok: false, error: `invalid line range "${range}": expected start-end with positive integers` }
    }
    if (start > end) {
      return { ok: false, error: `reversed line range ${start}-${end}` }
    }
    startLine = start
    endLine = end
  }

  if (pathPart === '') {
    return { ok: false, error: 'path is empty' }
  }
  if (pathPart.startsWith('/')) {
    return { ok: false, error: 'path is absolute' }
  }
  if (pathPart.startsWith('~')) {
    return { ok: false, error: 'path starts with ~' }
  }
  if (!allowGlobs && GLOB_CHARS.test(pathPart)) {
    return { ok: false, error: 'path contains a glob character' }
  }

  const segments: string[] = []
  for (const segment of pathPart.split('/')) {
    if (segment === '' || segment === '.') {
      continue
    }
    if (segment === '..') {
      return { ok: false, error: 'path contains a parent traversal (..)' }
    }
    if (segment === '.git') {
      return { ok: false, error: 'path enters .git' }
    }
    segments.push(segment)
  }

  if (segments.length === 0) {
    return { ok: false, error: 'path resolves to the repository root' }
  }

  const filePath = segments.join('/')
  if (startLine !== undefined && endLine !== undefined) {
    return { ok: true, filePath, startLine, endLine, canonicalSpec: `${filePath}:${startLine}-${endLine}` }
  }
  return { ok: true, filePath, canonicalSpec: filePath }
}
