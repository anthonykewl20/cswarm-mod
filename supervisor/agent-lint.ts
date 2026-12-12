// v0.1.16 Michelin: the $0 agent lint run on a worker's changed files before the gate. No model,
// no eval, no shell. Bounded: each file is analysed up to LINT_MAX_BYTES and at most
// AGENT_LINT_MAX_RULES declarative rules load, so a hostile rule or file cannot stall the loop.
//
// Built-in rules:
// - LINT_MISSING_SPEC_LITERAL: a spec literal absent from every changed non-test file, with a
//   near-miss hint ("found 'X-Fee-Cents'; the spec says 'X-Escrow-Fee-Cents'").
// - LINT_TAUTOLOGICAL_TEST: in added test code, identical operands (`assert.equal(x, x)`,
//   `expect(x).toBe(x)`), a test()/it() body with no assertion, or typeof-only assertions.
// - LINT_GOD_FILE_GROWTH: > 150 net added lines onto a non-test file that had > 500.
// - LINT_EDIT_OUTSIDE_SLICE (v0.1.17): a hunk of a sliced monolith outside its admitted windows (base lines).
// Declarative rules from verify/agent-lint.json report as LINT_RULE_<ID>; fastTscCheck adds LINT_TSC.
// v0.1.16 audit: a bad rules file fails closed (LINT_CONFIG_INVALID, blocking), and the lint never
// scans its own config or .swarm/**.
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { thrownText } from '../shared/safe-json'
import { isVerifyScratchPath } from '../shared/verify-paths'
import { EDIT_SLICE_GROWTH_EXEMPT_LINES, EDIT_SLICE_HEADER_LINES, EDIT_SLICE_LINT_PAD_LINES, formatSliceRanges, hunksOutsideSlices, isTestFile } from '../shared/edit-slices'
import type { EditSlices } from '../shared/edit-slices'

export const AGENT_LINT_FILE = 'verify/agent-lint.json'
export const AGENT_LINT_MAX_RULES = 64
export const LINT_MAX_BYTES = 256 * 1024
export const RULE_REGEX_MAX_CHARS = 500
export const GOD_FILE_BEFORE_LINES = 500
export const GOD_FILE_MAX_GROWTH = 150
export const TSC_MAX_FINDINGS = 20
const MESSAGE_MAX_CHARS = 240
const CANDIDATES_MAX = 4_000

/**
 * Test paths (v0.1.17: the shared polyglot rule, so backend/tests/Unit/FooTest.php and FooTest.php
 * are tests here exactly as in plan-check, mutation-gate and verify-ledger).
 */
export const TEST_FILE = { test: (path: string): boolean => isTestFile(path) }

export type AgentLintRule = {
  id: string
  message: string
  forbid_regex?: string
  /** v0.1.16: a second pattern of the same rule; either one fires it. */
  forbid_regex_also?: string
  require_regex_when?: { when: string; require: string }
  max_file_lines?: number
  /** Glob-ish path prefixes (`src/`, `src/**`, `*.ts`); absent means every changed file. */
  paths?: string[]
}

export type AgentLintFinding = { code: string; file: string; line?: number; message: string }
export type ChangedFile = { path: string; before: string; after: string }

export type AgentLintInput = {
  repoRoot?: string
  cwd: string
  changedFiles: ChangedFile[]
  specLiterals: string[]
  allowLargeFile?: boolean
  /** Declarative rules; absent loads verify/agent-lint.json from repoRoot (or cwd). */
  rules?: AgentLintRule[]
  /** v0.1.16 audit: the load errors of `rules` (from loadAgentLintRules), each a blocking LINT_CONFIG_INVALID. */
  ruleErrors?: readonly string[]
  /** v0.1.17: the task's admitted windows; a hunk outside them (base coordinates) is LINT_EDIT_OUTSIDE_SLICE. */
  editSlices?: EditSlices
}

/** v0.1.16 audit: the lint's own config, the swarm's run state and the verify lock / mutant backups are never scanned (no self-lint). */
export function isLintExcluded(path: string): boolean {
  const parts: string[] = []
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts.join('/') === AGENT_LINT_FILE || parts.includes('.swarm') || isVerifyScratchPath(parts.join('/'))
}

/** The most LINT_CONFIG_INVALID findings one run reports (the rest fold into the last one). */
const CONFIG_FINDINGS_MAX = 8

/** v0.1.16 audit: every rule-file load error as a blocking LINT_CONFIG_INVALID finding (fail closed). */
export function lintConfigFindings(errors: readonly string[]): AgentLintFinding[] {
  const shown = errors.slice(0, CONFIG_FINDINGS_MAX)
  const rest = errors.length - shown.length
  return shown.map((error, index) => ({
    code: 'LINT_CONFIG_INVALID',
    file: AGENT_LINT_FILE,
    message: clip(`${error}${rest > 0 && index === shown.length - 1 ? ` (+${rest} more)` : ''}; fix ${AGENT_LINT_FILE} (it fails closed)`),
  }))
}

const clip = (text: string, max = MESSAGE_MAX_CHARS) => (text.length <= max ? text : `${text.slice(0, max - 3)}...`)
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export function lineCountOf(text: string): number {
  if (text === '') return 0
  const parts = text.split('\n').length
  return text.endsWith('\n') ? parts - 1 : parts
}

function lineAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

/** 1-based line numbers of `after` lines that are new relative to `before` (multiset line diff). */
export function addedLines(before: string, after: string): Set<number> {
  const counts = new Map<string, number>()
  for (const line of before.split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1)
  const out = new Set<number>()
  after.split('\n').forEach((line, index) => {
    const left = counts.get(line) ?? 0
    if (left > 0) counts.set(line, left - 1)
    else out.add(index + 1)
  })
  return out
}

// ---------------------------------------------------------------------------------------------
// Near misses (shared with plan-check)

const tokensOf = (text: string) => text.toLowerCase().split(/[-_\s./:]+/).filter(token => token !== '')

function editDistance<T>(a: readonly T[], b: readonly T[]): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min((previous[j] as number) + 1, (current[j - 1] as number) + 1, (previous[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[b.length] as number
}

function isSubsequence(short: readonly string[], long: readonly string[]): boolean {
  let at = 0
  for (const token of long) if (token === short[at]) at++
  return at === short.length
}

/** How close `candidate` is to being a paraphrase of `literal` (lower is closer), or undefined if it is not one. */
export function nearMissScore(literal: string, candidate: string): number | undefined {
  if (candidate === literal || candidate === '') return undefined
  if (candidate.toLowerCase() === literal.toLowerCase()) return 0
  const a = tokensOf(literal)
  const b = tokensOf(candidate)
  if (a.length >= 2 && b.length >= 2 && Math.abs(a.length - b.length) <= 2) {
    const distance = editDistance(a, b)
    if (distance <= 1) return 1
    const [short, long] = a.length <= b.length ? [a, b] : [b, a]
    if (distance <= 2 && long.length >= 3 && a[0] === b[0] && a[a.length - 1] === b[b.length - 1] && isSubsequence(short, long)) return 2
  }
  if (Math.min(literal.length, candidate.length) >= 6 && Math.abs(literal.length - candidate.length) <= 2) {
    const distance = editDistance([...literal.toLowerCase()], [...candidate.toLowerCase()])
    if (distance <= 2) return 2 + distance
  }
  return undefined
}

/** The closest paraphrase of `literal` among `candidates` (first wins a tie), or undefined. */
export function nearMissOf(literal: string, candidates: Iterable<string>): string | undefined {
  let best: { value: string; score: number } | undefined
  for (const candidate of candidates) {
    const score = nearMissScore(literal, candidate)
    if (score !== undefined && (best === undefined || score < best.score)) best = { value: candidate, score }
  }
  return best?.value
}

const COMPOUND = /[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+/g
const QUOTED = /(['"`])([^'"`\n\r]{2,80}?)\1/g

/** Literal-shaped tokens of a text (compound words and short quoted strings), deduplicated, capped. */
export function literalCandidatesOf(text: string, into = new Set<string>()): Set<string> {
  for (const pattern of [COMPOUND, QUOTED]) {
    for (const hit of text.matchAll(pattern)) {
      if (into.size >= CANDIDATES_MAX) return into
      into.add(pattern === QUOTED ? (hit[2] as string) : hit[0])
    }
  }
  return into
}

// ---------------------------------------------------------------------------------------------
// Declarative rules

/** The code a declarative rule reports as: `LINT_RULE_<ID>`, id uppercased, non-alphanumerics `_`. */
export function ruleCodeOf(id: string): string {
  return `LINT_RULE_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
}

/** Every declarative rule regex runs on one line at a time, cut to this many chars. */
export const RULE_LINE_MAX_CHARS = 2_000

/**
 * The backtracking shape of a rule regex, or undefined when it has none: a group holding an
 * unbounded quantifier (`+`, `*`, `{n,}`) under any quantifier (`(a+)+`, `(\w*)*`, `(a{1,}){2,}`),
 * or a group holding `|` under an unbounded one (`(a|a)+`, `(\w|\d)*`). Both are refused at load.
 */
export function backtrackingShapeOf(pattern: string): 'nested quantifier' | 'alternation under a quantifier' | undefined {
  type Group = { unbounded: boolean; alternation: boolean }
  const stack: Group[] = [{ unbounded: false, alternation: false }]
  /** The quantifier at `at`: its length and whether it is unbounded; length 0 when none. */
  const quantifierAt = (at: number): { length: number; unbounded: boolean } => {
    const c = pattern[at]
    if (c === '+' || c === '*') return { length: 1, unbounded: true }
    if (c === '?') return { length: 1, unbounded: false }
    const brace = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(at, at + 24))
    if (brace === null) return { length: 0, unbounded: false }
    return { length: brace[0].length, unbounded: brace[2] !== undefined && brace[3] === '' }
  }
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string
    const top = stack[stack.length - 1] as Group
    if (c === '\\') {
      i++
    } else if (c === '[') {
      for (i++; i < pattern.length && pattern[i] !== ']'; i++) if (pattern[i] === '\\') i++
    } else if (c === '(') {
      stack.push({ unbounded: false, alternation: false })
      continue
    } else if (c === '|') {
      top.alternation = true
      continue
    } else if (c === ')' && stack.length > 1) {
      stack.pop()
      const parent = stack[stack.length - 1] as Group
      const quantifier = quantifierAt(i + 1)
      if (quantifier.unbounded && top.alternation) return 'alternation under a quantifier'
      if (top.unbounded && (quantifier.unbounded || pattern[i + 1] === '{')) return 'nested quantifier'
      parent.unbounded ||= top.unbounded || quantifier.unbounded
      parent.alternation ||= top.alternation
      i += quantifier.length
      continue
    }
    const quantifier = quantifierAt(i + 1)
    if (quantifier.unbounded) top.unbounded = true
    i += quantifier.length
  }
  return undefined
}

function checkRegex(value: unknown, at: string, errors: string[]): string | undefined {
  if (typeof value !== 'string' || value === '') {
    errors.push(`${at}: must be a non-empty string`)
    return undefined
  }
  if (value.length > RULE_REGEX_MAX_CHARS) {
    errors.push(`${at}: at most ${RULE_REGEX_MAX_CHARS} characters`)
    return undefined
  }
  try {
    new RegExp(value)
  } catch (error) {
    errors.push(`${at}: invalid regex: ${clip(thrownText(error), 120)}`)
    return undefined
  }
  const shape = backtrackingShapeOf(value)
  if (shape !== undefined) {
    errors.push(`${at}: ${shape} (catastrophic backtracking)`)
    return undefined
  }
  return value
}

const RULE_KEYS = new Set(['id', 'message', 'forbid_regex', 'forbid_regex_also', 'require_regex_when', 'max_file_lines', 'paths'])

/** Validates the parsed `verify/agent-lint.json` body: valid rules kept, every problem an error string (never thrown). */
export function parseAgentLintRules(value: unknown): { rules: AgentLintRule[]; errors: string[] } {
  const errors: string[] = []
  const rules: AgentLintRule[] = []
  if (!isRecord(value) || !Array.isArray(value.rules)) return { rules, errors: [`${AGENT_LINT_FILE}: expected { "rules": [...] }`] }
  if (value.rules.length > AGENT_LINT_MAX_RULES) errors.push(`rules: at most ${AGENT_LINT_MAX_RULES} rules, got ${value.rules.length}; the rest are ignored`)
  const seen = new Set<string>()
  value.rules.slice(0, AGENT_LINT_MAX_RULES).forEach((raw, index) => {
    const at = `rules[${index}]`
    const before = errors.length
    if (!isRecord(raw)) {
      errors.push(`${at}: must be an object`)
      return
    }
    for (const key of Object.keys(raw)) if (!RULE_KEYS.has(key)) errors.push(`${at}.${key}: unknown field`)
    const id = raw.id
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/.test(id)) errors.push(`${at}.id: 1-48 chars of [A-Za-z0-9_.-]`)
    else if (seen.has(ruleCodeOf(id))) errors.push(`${at}.id: duplicate rule ${JSON.stringify(id)}`)
    if (typeof raw.message !== 'string' || raw.message.trim() === '' || raw.message.length > 200) errors.push(`${at}.message: a non-empty string of at most 200 chars`)
    const rule: AgentLintRule = { id: id as string, message: raw.message as string }
    if (raw.forbid_regex !== undefined) {
      const regex = checkRegex(raw.forbid_regex, `${at}.forbid_regex`, errors)
      if (regex !== undefined) rule.forbid_regex = regex
    }
    if (raw.forbid_regex_also !== undefined) {
      const regex = checkRegex(raw.forbid_regex_also, `${at}.forbid_regex_also`, errors)
      if (regex !== undefined) rule.forbid_regex_also = regex
      if (raw.forbid_regex === undefined) errors.push(`${at}.forbid_regex_also: needs forbid_regex`)
    }
    if (raw.require_regex_when !== undefined) {
      const pair = raw.require_regex_when
      if (!isRecord(pair)) errors.push(`${at}.require_regex_when: must be { "when", "require" }`)
      else {
        const when = checkRegex(pair.when, `${at}.require_regex_when.when`, errors)
        const require = checkRegex(pair.require, `${at}.require_regex_when.require`, errors)
        if (when !== undefined && require !== undefined) rule.require_regex_when = { when, require }
      }
    }
    if (raw.max_file_lines !== undefined) {
      if (typeof raw.max_file_lines !== 'number' || !Number.isSafeInteger(raw.max_file_lines) || raw.max_file_lines < 1) errors.push(`${at}.max_file_lines: a positive integer`)
      else rule.max_file_lines = raw.max_file_lines
    }
    if (raw.paths !== undefined) {
      if (!Array.isArray(raw.paths) || raw.paths.length > 32 || !raw.paths.every(item => typeof item === 'string' && item !== '' && item.length <= 200)) {
        errors.push(`${at}.paths: at most 32 non-empty strings`)
      } else rule.paths = raw.paths as string[]
    }
    if (raw.forbid_regex === undefined && raw.require_regex_when === undefined && raw.max_file_lines === undefined) {
      errors.push(`${at}: needs forbid_regex, require_regex_when or max_file_lines`)
    }
    if (errors.length > before) return
    seen.add(ruleCodeOf(rule.id))
    rules.push(rule)
  })
  return { rules, errors }
}

/** True when something (a dangling symlink included) sits at `path`. */
function lstatPresent(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * `verify/agent-lint.json` under repoRoot: absent is `{rules: [], errors: []}`; a bad file or rule is
 * an error, never a throw. Any error makes the lint fail closed (LINT_CONFIG_INVALID, v0.1.16 audit).
 */
export function loadAgentLintRules(repoRoot: string): { rules: AgentLintRule[]; errors: string[] } {
  let text: string
  try {
    text = readFileSync(join(repoRoot, AGENT_LINT_FILE), 'utf8')
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT' && !lstatPresent(join(repoRoot, AGENT_LINT_FILE))) return { rules: [], errors: [] }
    return { rules: [], errors: [`${AGENT_LINT_FILE}: unreadable: ${clip(thrownText(error), 120)}`] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { rules: [], errors: [`${AGENT_LINT_FILE}: invalid JSON: ${clip(thrownText(error), 120)}`] }
  }
  return parseAgentLintRules(parsed)
}

function globToRegex(glob: string): RegExp {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === '*' && glob[i + 1] === '*') {
      out += '.*'
      i++
      if (glob[i + 1] === '/') i++
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}(?:/.*)?$`)
}

function pathMatches(path: string, patterns: readonly string[] | undefined): boolean {
  if (patterns === undefined || patterns.length === 0) return true
  return patterns.some(pattern => {
    const clean = pattern.replace(/^\.\//, '')
    if (/[*?]/.test(clean)) return globToRegex(clean).test(path)
    return path === clean || path.startsWith(clean.endsWith('/') ? clean : `${clean}/`)
  })
}

function applyRule(rule: AgentLintRule, file: ChangedFile, text: string, added: Set<number>, out: AgentLintFinding[]): void {
  if (!pathMatches(file.path, rule.paths)) return
  const code = ruleCodeOf(rule.id)
  // One line at a time, each cut to RULE_LINE_MAX_CHARS: even an accepted regex only sees short input.
  const lines = rule.forbid_regex === undefined && rule.require_regex_when === undefined ? [] : text.split('\n').map(line => line.slice(0, RULE_LINE_MAX_CHARS))
  if (rule.forbid_regex !== undefined) {
    const regexes = [rule.forbid_regex, ...(rule.forbid_regex_also === undefined ? [] : [rule.forbid_regex_also])].map(source => new RegExp(source))
    for (const line of [...added].sort((a, b) => a - b)) {
      if (regexes.some(regex => regex.test(lines[line - 1] ?? ''))) {
        out.push({ code, file: file.path, line, message: clip(rule.message) })
        break
      }
    }
  }
  if (rule.require_regex_when !== undefined) {
    // The first line `when` matches needs `require` to match some line of the file.
    const when = new RegExp(rule.require_regex_when.when)
    const require = new RegExp(rule.require_regex_when.require)
    const hit = lines.findIndex(line => when.test(line))
    if (hit !== -1 && !lines.some(line => require.test(line))) out.push({ code, file: file.path, line: hit + 1, message: clip(rule.message) })
  }
  if (rule.max_file_lines !== undefined) {
    const after = lineCountOf(file.after)
    if (after > rule.max_file_lines && after > lineCountOf(file.before)) out.push({ code, file: file.path, message: clip(`${rule.message} (${after} lines > ${rule.max_file_lines})`) })
  }
}

// ---------------------------------------------------------------------------------------------
// Tautological tests

/** Index of the `)` closing the `(` at `open`, skipping strings, template literals and nested brackets; -1 if unbalanced. */
function closeOf(text: string, open: number): number {
  const stack: string[] = []
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  for (let i = open; i < text.length; i++) {
    const c = text[i] as string
    if (c === "'" || c === '"' || c === '`') {
      i++
      while (i < text.length && text[i] !== c) {
        if (text[i] === '\\') i++
        i++
      }
      continue
    }
    if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i)
      if (end === -1) return -1
      i = end
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) return -1
      i = end + 1
      continue
    }
    if (c in pairs) stack.push(pairs[c] as string)
    else if (c === ')' || c === ']' || c === '}') {
      if (stack.pop() !== c) return -1
      if (stack.length === 0) return i
    }
  }
  return -1
}

/** Top-level comma-separated arguments of the call whose `(` is at `open`. */
function argsOf(text: string, open: number): { args: string[]; end: number } | undefined {
  const end = closeOf(text, open)
  if (end === -1) return undefined
  const args: string[] = []
  let depth = 0
  let start = open + 1
  for (let i = open + 1; i < end; i++) {
    const c = text[i] as string
    if (c === "'" || c === '"' || c === '`') {
      i++
      while (i < end && text[i] !== c) {
        if (text[i] === '\\') i++
        i++
      }
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) {
      args.push(text.slice(start, i))
      start = i + 1
    }
  }
  const last = text.slice(start, end)
  if (last.trim() !== '' || args.length > 0) args.push(last)
  return { args: args.map(arg => arg.trim()).filter((arg, index, all) => arg !== '' || index < all.length - 1), end }
}

const normalize = (expr: string) => expr.replace(/\s+/g, '')

// Bare calls cover `import { strictEqual } from 'node:assert'`.
const ASSERT_CALL = /(?<![\w$.])(?:(?:assert|t)\.(?:equal|strictEqual|deepEqual|deepStrictEqual|is|same|eq)|(?:equal|strictEqual|deepEqual|deepStrictEqual))\s*\(/g
const EXPECT_CALL = /(?<![\w$.])expect\s*\(/g
const MATCHER = /^\s*\.\s*(?:toBe|toEqual|toStrictEqual|to\s*\.\s*(?:equal|eql|deep\s*\.\s*equal))\s*\(/
const TEST_CALL = /(?<![\w$.])(?:it|test)(?:\.only|\.concurrent)?\s*\(/g
const ASSERTION = /(?<![\w$])(?:assert\w*|expect\w*|should\w*|check\w*|verify\w*|must\w*)\s*[.(]|(?<![\w$])t\.\w+\s*\(|\.should\b|(?<![\w$.])(?:equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|notDeepStrictEqual|ok|throws|rejects|doesNotThrow|doesNotReject|match|fail)\s*\(/
const FUNCTION_HEAD = /^(?:async\s+)?(?:function\b[^(]*\([^)]*\)\s*|\([^)]*\)\s*=>\s*|[\w$]+\s*=>\s*)/

function identicalOperandFindings(path: string, text: string, added: Set<number>, out: AgentLintFinding[]): void {
  for (const hit of text.matchAll(ASSERT_CALL)) {
    const at = hit.index ?? 0
    const line = lineAt(text, at)
    if (!added.has(line)) continue
    const call = argsOf(text, at + hit[0].length - 1)
    if (call === undefined || call.args.length < 2) continue
    if (normalize(call.args[0] as string) === normalize(call.args[1] as string)) {
      out.push({ code: 'LINT_TAUTOLOGICAL_TEST', file: path, line, message: clip(`assert compares ${call.args[0]} with itself; it can never fail`) })
    }
  }
  for (const hit of text.matchAll(EXPECT_CALL)) {
    const at = hit.index ?? 0
    const line = lineAt(text, at)
    if (!added.has(line)) continue
    const subject = argsOf(text, at + hit[0].length - 1)
    if (subject === undefined || subject.args.length !== 1) continue
    const matcher = MATCHER.exec(text.slice(subject.end + 1, subject.end + 80))
    if (matcher === null) continue
    const expected = argsOf(text, subject.end + 1 + matcher[0].length - 1)
    if (expected === undefined || expected.args.length < 1) continue
    if (normalize(subject.args[0] as string) === normalize(expected.args[0] as string)) {
      out.push({ code: 'LINT_TAUTOLOGICAL_TEST', file: path, line, message: clip(`expect(${subject.args[0]}) is matched against itself; it can never fail`) })
    }
  }
}

function testBodyFindings(path: string, text: string, added: Set<number>, out: AgentLintFinding[]): void {
  for (const hit of text.matchAll(TEST_CALL)) {
    const at = hit.index ?? 0
    const open = at + hit[0].length - 1
    if (!/^\s*['"`]/.test(text.slice(open + 1, open + 40))) continue
    const call = argsOf(text, open)
    if (call === undefined) continue
    const startLine = lineAt(text, at)
    const endLine = lineAt(text, call.end)
    let touched = false
    for (let line = startLine; line <= endLine && !touched; line++) touched = added.has(line)
    if (!touched) continue
    const fn = [...call.args].reverse().find(arg => FUNCTION_HEAD.test(arg))
    if (fn === undefined) continue
    let body = fn.replace(FUNCTION_HEAD, '')
    if (body.startsWith('{')) body = body.slice(1, body.lastIndexOf('}'))
    const name = (call.args[0] as string).slice(0, 60)
    const statements = body.split('\n').filter(line => ASSERTION.test(line))
    if (statements.length === 0) {
      out.push({ code: 'LINT_TAUTOLOGICAL_TEST', file: path, line: startLine, message: clip(`test ${name} has no assert/expect; it passes whatever the code does`) })
    } else if (statements.every(line => /\btypeof\b/.test(line))) {
      out.push({ code: 'LINT_TAUTOLOGICAL_TEST', file: path, line: startLine, message: clip(`test ${name} only checks typeof; assert the behaviour`) })
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The lint

export function runAgentLint(input: AgentLintInput): AgentLintFinding[] {
  const loaded = input.rules === undefined ? loadAgentLintRules(input.repoRoot ?? input.cwd) : { rules: input.rules, errors: input.ruleErrors ?? [] }
  const out: AgentLintFinding[] = lintConfigFindings(loaded.errors)
  const rules = loaded.rules.slice(0, AGENT_LINT_MAX_RULES)
  const present = input.changedFiles.filter(file => file.after !== '' && !isLintExcluded(file.path))
  const code = present.filter(file => !TEST_FILE.test(file.path))

  // Spec literals, searched in changed non-test files (or every changed file when only tests changed).
  const haystack = code.length > 0 ? code : present
  if (haystack.length > 0) {
    let candidates: { file: string; values: Set<string> }[] | undefined
    for (const literal of input.specLiterals) {
      if (literal === '' || haystack.some(file => file.after.includes(literal))) continue
      candidates ??= haystack.map(file => ({ file: file.path, values: literalCandidatesOf(file.after.slice(0, LINT_MAX_BYTES)) }))
      let hint: { file: string; value: string } | undefined
      for (const group of candidates) {
        const value = nearMissOf(literal, group.values)
        if (value !== undefined) {
          hint = { file: group.file, value }
          break
        }
      }
      if (hint !== undefined) {
        const text = haystack.find(file => file.path === hint.file)?.after ?? ''
        out.push({ code: 'LINT_MISSING_SPEC_LITERAL', file: hint.file, line: lineAt(text, text.indexOf(hint.value)), message: clip(`found ${JSON.stringify(hint.value)}; the spec says ${JSON.stringify(literal)} (verbatim)`) })
      } else {
        out.push({ code: 'LINT_MISSING_SPEC_LITERAL', file: (haystack[0] as ChangedFile).path, message: clip(`spec literal ${JSON.stringify(literal)} is missing from the changed code`) })
      }
    }
  }

  for (const file of present) {
    const text = file.after.slice(0, LINT_MAX_BYTES)
    const added = addedLines(file.before.slice(0, LINT_MAX_BYTES), text)
    const isTest = TEST_FILE.test(file.path)
    if (isTest && added.size > 0) {
      identicalOperandFindings(file.path, text, added, out)
      testBodyFindings(file.path, text, added, out)
    }
    const slices = input.editSlices?.[file.path]
    if (slices !== undefined && file.before !== '') {
      // v0.1.17: every hunk's base span inside a padded window, the import header, or an admitted EOF append.
      for (const { span } of hunksOutsideSlices(file.before, file.after, slices).slice(0, 4)) {
        out.push({ code: 'LINT_EDIT_OUTSIDE_SLICE', file: file.path, line: span[0], message: clip(`base lines ${span[0]}..${span[1]} are outside the admitted edit_slices (${formatSliceRanges(slices)}, +-${EDIT_SLICE_LINT_PAD_LINES} lines, or lines 1..${EDIT_SLICE_HEADER_LINES}); revert that hunk`) })
      }
    }
    if (!isTest && input.allowLargeFile !== true) {
      const before = lineCountOf(file.before)
      const growth = lineCountOf(file.after) - before
      // v0.1.17: a surgical edit of a sliced monolith (<= 150 net added lines) is exempt; past that it stays surgical, never moved out.
      const exempt = slices !== undefined && growth <= EDIT_SLICE_GROWTH_EXEMPT_LINES
      if (!exempt && before > GOD_FILE_BEFORE_LINES && growth > GOD_FILE_MAX_GROWTH) {
        out.push({ code: 'LINT_GOD_FILE_GROWTH', file: file.path, message: slices !== undefined ? `+${growth} lines onto a sliced ${before}-line monolith; keep the edit surgical (<= ${EDIT_SLICE_GROWTH_EXEMPT_LINES} net lines) inside its edit_slices` : `+${growth} lines onto a ${before}-line file; split the new code into its own module (or the plan sets spec_card.allow_large_file)` })
      }
    }
    for (const rule of rules) applyRule(rule, file, text, added, out)
  }
  return out
}

/** One finding per line, `CODE file:line message`, at most `maxChars` (a `+N more` tail when cut). */
export function formatAgentLintFindings(findings: readonly AgentLintFinding[], maxChars = 1200): string {
  const lines: string[] = []
  let used = 0
  for (const [index, finding] of findings.entries()) {
    const line = `${finding.code} ${finding.file}${finding.line === undefined ? '' : `:${finding.line}`} ${finding.message}`
    const rest = findings.length - index - 1
    const tail = rest > 0 ? `\n(+${rest} more)`.length : 0
    if (used + line.length + 1 + tail > maxChars) {
      const more = `(+${findings.length - index} more)`
      if (used + more.length <= maxChars) lines.push(more)
      break
    }
    lines.push(line)
    used += line.length + 1
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------------------------
// Fast tsc

const TSC_LINE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/

/** `file(line,col): error TSxxxx: msg` lines as LINT_TSC findings, at most TSC_MAX_FINDINGS. */
export function parseTscOutput(output: string): AgentLintFinding[] {
  const out: AgentLintFinding[] = []
  for (const line of output.split(/\r?\n/)) {
    if (out.length >= TSC_MAX_FINDINGS) break
    const hit = TSC_LINE.exec(line.trim())
    if (hit !== null) out.push({ code: 'LINT_TSC', file: hit[1] as string, line: Number(hit[2]), message: clip(`${hit[4]}: ${hit[5]}`) })
  }
  return out
}

/**
 * The repo's own `node_modules/.bin/tsc --noEmit -p tsconfig.json` (execFile, no shell), only when
 * tsconfig.json and a local tsc exist and verify_cmd does not already run tsc. A timeout or a
 * spawn failure yields no findings: this check is advisory, the verify gate is the authority.
 */
export function fastTscCheck(cwd: string, verifyCmd: string, timeoutMs = 5000): Promise<AgentLintFinding[]> {
  const tsc = join(cwd, 'node_modules', '.bin', 'tsc')
  if (/\btsc\b/.test(verifyCmd) || !existsSync(join(cwd, 'tsconfig.json')) || !existsSync(tsc)) return Promise.resolve([])
  // Async (execFile, no shell): a slow tsc never blocks the event loop the parallel workers share.
  return new Promise(resolve => {
    try {
      execFile(tsc, ['--noEmit', '-p', 'tsconfig.json'], { cwd, timeout: timeoutMs, encoding: 'utf8', shell: false, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        // tsc exits non-zero on type errors (a numeric code); a kill, a timeout or a spawn failure yields nothing.
        if (error !== null && (typeof error.code !== 'number' || error.killed === true || error.signal != null)) return resolve([])
        resolve(parseTscOutput(`${stdout ?? ''}\n${stderr ?? ''}`))
      })
    } catch {
      resolve([])
    }
  })
}
