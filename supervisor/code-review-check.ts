// The $0 mechanical code-review gate (`npm run review:check`): no model, no network of its own.
// It prints a Mechanical Review Scorecard of at most 35 lines, and dumps a check's verbose output
// only when that check fails.
//
//   1. Static Mod & safety audit: the Mod boundary (hooks/, shared/, types/, tests/: no Node
//      built-ins, no npm imports, extensionless relative imports, no `h` / `Fragment` imports, no
//      `$.theme.set/clear`, no `backgroundColor`, a `next.called` guard in every block-bodied
//      `.catch`), skills/*/SKILL.md (< 60 lines, frontmatter, visibility flags), every
//      `current_action` assignment in supervisor/*.ts clamped, `.eval-staging/` gitignored and
//      out of the package, and (check #20, v0.1.14) the prompt audit: skills/*/SKILL.md and the
//      base prompts (supervisor/prompts.ts, supervisor/tier-prompts.ts) hold no ALL-CAPS prose
//      booster, no <thinking> tag and no anxious remaining-token countdown. (#4, v0.2) No module
//      in hooks/, shared/ or supervisor/ but shared/status.ts declares a list of board statuses or
//      UI phases: they import status.ts's predicates instead. (#97, v0.2) No file under spec/ or
//      tests/ holds a prose-pinning assertion count (a matcher against a 3+ word literal) other
//      than its count in spec/prose-assertion-baseline.json (up to PROSE_PIN_THRESHOLD for a new
//      file): a ratchet on a heuristic, escaped by a `prose-pin-ok:` waiver or a baseline edit.
//   2. Build, validator and double-pass test gate: npm run build, both tsc --noEmit, claude plugin
//      validate --strict (0 errors / 0 warnings / 0 advice) for the plugin and the standalone
//      marketplace.json, the Vitest suite, claude plugin test, the E2E dry run twice with digest
//      equality, npm pack --dry-run (0 .eval-staging files), and `git status --porcelain`
//      unchanged by the whole run.
//
// Exit 0: every check passed. Exit 1: a check failed. Exit 2: bad flags.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { BOARD_STATUSES, SWARM_PHASES } from '../shared/status'
import { CSWARM_MOD_VERSION } from '../shared/version'
import { RULES } from './gates/rules'
import { PLUGIN_ROOT, isEntryPoint, messageOf } from './support'

export const REVIEW_USAGE = 'usage: code-review-check [--static-only] [--root <path>]'
export const SCORECARD_MAX_LINES = 35
export const SKILL_MAX_LINES = 60

/** Where the Mod engine loads code: no Node, no npm, extensionless relative imports. */
export const MOD_DIRS = ['hooks', 'shared', 'types', 'tests'] as const
/** Host modules the Mod engine provides (not npm packages). */
const MOD_HOST_MODULES = new Set(['claude-code', 'claude-code/testing'])
const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'fs/promises',
  'http', 'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder',
  'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
])

export type Finding = { check: string; file: string; line: number; message: string }

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length

/** Every module specifier a TS/TSX source names: static and dynamic imports, re-exports, require(). */
export function specifiersOf(text: string): { spec: string; line: number; clause: string }[] {
  const out: { spec: string; line: number; clause: string }[] = []
  const patterns = [/(?:^|\n)\s*(import|export)\s+([^'"`;]*?)\s*from\s*['"]([^'"]+)['"]/g, /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g, /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g, /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g]
  for (const [index, pattern] of patterns.entries()) {
    for (const match of text.matchAll(pattern)) {
      const spec = index === 0 ? (match[3] as string) : (match[1] as string)
      // The pattern may start on the newline before the statement: count from its first non-space.
      const at = (match.index ?? 0) + Math.max(0, match[0].search(/\S/))
      out.push({ spec, line: lineOf(text, at), clause: index === 0 ? (match[2] as string) : '' })
    }
  }
  return out
}

/** The Mod-boundary rules for one file under hooks/, shared/, types/ or tests/. */
export function scanModSource(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  const add = (check: string, index: number, message: string): void => {
    findings.push({ check, file, line: lineOf(text, index), message })
  }
  for (const { spec, line, clause } of specifiersOf(text)) {
    const at = (check: string, message: string) => findings.push({ check, file, line, message })
    if (spec.startsWith('node:') || NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(spec.split('/')[0] as string)) at('mod-imports', `Node built-in import ${JSON.stringify(spec)} in a Mod file`)
    else if (spec.startsWith('.')) {
      if (/\.(?:[cm]?[jt]sx?|d\.ts)$/.test(spec)) at('mod-imports', `relative import ${JSON.stringify(spec)} carries a file extension (keep it extensionless)`)
    } else if (!MOD_HOST_MODULES.has(spec)) at('mod-imports', `npm import ${JSON.stringify(spec)} in a Mod file`)
    if (/^\s*(?:type\s+)?\{[^}]*\b(?:h|Fragment)\b[^}]*\}/.test(clause) || /^\s*(?:h|Fragment)\s*(?:,|$)/.test(clause)) at('mod-jsx', `imports \`h\` or \`Fragment\` from ${JSON.stringify(spec)} (the Mod JSX runtime provides them)`)
  }
  for (const match of text.matchAll(/\$\.theme\.(?:set|clear)\b/g)) add('mod-theme', match.index ?? 0, `${match[0]} changes the person's theme`)
  for (const match of text.matchAll(/\bbackgroundColor\b/g)) add('mod-style', match.index ?? 0, '`backgroundColor` paints over the terminal theme')
  // A block-bodied `.catch(($, e, next) => { ... })` must check `next.called` before answering.
  for (const match of text.matchAll(/\.catch\(\s*(?:async\s*)?\(([^)]*)\)\s*=>\s*\{/g)) {
    const params = (match[1] as string).split(',').map(item => item.trim().replace(/:.*$/, ''))
    if (!params.includes('next')) continue
    let depth = 1
    let i = (match.index ?? 0) + match[0].length
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}') depth--
    }
    const body = text.slice((match.index ?? 0) + match[0].length, i)
    if (!/\bnext\.called\b/.test(body)) add('mod-catch-guard', match.index ?? 0, 'a block-bodied `.catch` handler never checks `next.called`')
  }
  return findings
}

/** A skill: under 60 lines, a name / description frontmatter, and orchestrator-only skills hidden from the model and the person. */
export function scanSkillMd(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  const lines = text.replace(/\n$/, '').split('\n')
  const add = (line: number, message: string) => findings.push({ check: 'skill-md', file, line, message })
  if (lines.length >= SKILL_MAX_LINES) add(lines.length, `${lines.length} lines (must stay under ${SKILL_MAX_LINES})`)
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (front === null) {
    add(1, 'no YAML frontmatter')
    return findings
  }
  const fields = new Map((front[1] as string).split('\n').map(line => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()] as const))
  for (const key of ['name', 'description']) if ((fields.get(key) ?? '') === '') add(1, `frontmatter has no ${key}`)
  for (const key of ['disable-model-invocation', 'user-invocable']) {
    const value = fields.get(key)
    if (value !== undefined && value !== 'true' && value !== 'false') add(1, `${key} must be true or false, got ${JSON.stringify(value)}`)
  }
  // Hidden skills (Main Chat spends 0 tokens on them): the orchestrator's, and those the supervisor preloads into workers.
  if (/(?:orchestrator|supervisor) only/i.test(fields.get('description') ?? '')) {
    if (fields.get('disable-model-invocation') !== 'true') add(1, 'an orchestrator-only skill needs disable-model-invocation: true')
    if (fields.get('user-invocable') !== 'false') add(1, 'an orchestrator-only skill needs user-invocable: false')
  } else if (fields.get('disable-model-invocation') === 'true' && !/injected by the cswarm mod/i.test(fields.get('description') ?? '')) {
    // v0.1.16: a Main Chat skill the Mod injects as context (prompt.context) is hidden on purpose,
    // so Main Chat never shows a Skill call to route a message. Any other must stay model-invocable.
    add(1, 'a Main Chat skill must stay model-invocable (no disable-model-invocation: true) unless the Mod injects it')
  }
  return findings
}

/**
 * Every direct `x.current_action = <value>` in supervisor code is `''` or `clampCurrentAction(...)`,
 * and the patch sinks (setTask / liveProgress / progress / board writes) clamp what they forward.
 */
export function scanCurrentAction(file: string, text: string): { findings: Finding[]; sites: number } {
  const findings: Finding[] = []
  let sites = 0
  // Comments are prose, not code: blank them (keeping line numbers) before matching.
  text = text.replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1')
  for (const match of text.matchAll(/\.current_action\s*=(?!=)\s*([^\n;]+)/g)) {
    sites++
    const value = (match[1] as string).trim()
    if (value === "''" || value === '""' || value.startsWith('clampCurrentAction(')) continue
    findings.push({ check: 'current-action', file, line: lineOf(text, match.index ?? 0), message: `current_action assigned without clampCurrentAction(): ${value.slice(0, 60)}` })
  }
  for (const match of text.matchAll(/\bcurrent_action:\s*(?!''|""|clampCurrentAction\()/g)) {
    // Object-literal patches flow through a clamping sink; count them so the scorecard shows coverage.
    if (!/^\s*\w+\??:\s*string/.test(text.slice(match.index ?? 0, (match.index ?? 0) + 40))) sites++
  }
  return { findings, sites }
}

/** The sinks that every `current_action` patch goes through clamp it. */
export function scanCurrentActionSinks(files: Record<string, string>): Finding[] {
  const required: [string, RegExp, string][] = [
    ['supervisor/swarm-engine.ts', /current_action:\s*clampCurrentAction\(patch\.current_action\)/, 'setTask must clamp patch.current_action'],
    ['supervisor/swarm-engine.ts', /live\.current_action\s*=\s*clampCurrentAction\(patch\.current_action\)/, 'liveProgress must clamp patch.current_action'],
    ['supervisor/transport.ts', /patch\.current_action\s*=\s*clampCurrentAction\(patch\.current_action\)/, 'progress() must clamp patch.current_action'],
  ]
  return required.flatMap(([file, pattern, message]) => (pattern.test(files[file] ?? '') ? [] : [{ check: 'current-action', file, line: 1, message }]))
}

/** Raw values an HTML interpolation may carry: escaped calls, or fragments built from them. */
const HTML_SAFE_INTERPOLATION = /^(?:(?:esc|escapeHtml|table|more)\(|(?:css|cell)\}|(?:head|rows|row|reviews)\.map\()/

/**
 * `supervisor/html-report.ts` (v0.1.13): escapeHtml maps all of `& < > " '`; every interpolation
 * that sits next to markup is escaped (or a fragment built only from escaped values); and the page
 * names no http(s) URL, script, external stylesheet or `src=` asset.
 */
export function scanHtmlReport(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  if (text === '') return [{ check: 'html-report', file, line: 1, message: 'html-report.ts is missing' }]
  for (const [ch, entity] of [['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['"', '&quot;'], ["'", '&#39;']] as const) {
    const key = ch === "'" ? `"'": '${entity}'` : `'${ch}': '${entity}'`
    if (!text.includes(key)) findings.push({ check: 'html-report', file, line: 1, message: `escapeHtml does not map ${ch} to ${entity}` })
  }
  for (const match of text.matchAll(/https?:\/\/|<script\b|<link\b|\bsrc=|@import\b|url\(/gi)) {
    findings.push({ check: 'html-report', file, line: lineOf(text, match.index ?? 0), message: `external reference ${JSON.stringify(match[0])} in the report` })
  }
  for (const match of text.matchAll(/\$\{/g)) {
    const at = match.index ?? 0
    let start = at
    while (start > 0 && text[start - 1] !== '`' && text[start - 1] !== '}' && text[start - 1] !== '\n') start--
    if (!/[<>]/.test(text.slice(start, at))) continue
    const expr = text.slice(at + 2, at + 40)
    if (!HTML_SAFE_INTERPOLATION.test(expr)) findings.push({ check: 'html-report', file, line: lineOf(text, at), message: `unescaped interpolation \${${expr.split(/[\s,)]/)[0]}…} next to markup` })
  }
  return findings
}

/** Every slash command the Mod registers is in PERSON_ONLY_COMMANDS (the Skill block), and there are 8 (v0.1.16: /swarm-mode). */
export function scanSkillBlock(file: string, text: string): Finding[] {
  const registered = [...text.matchAll(/\.register\(\{\s*name:\s*'([a-z-]+)'/g)].map(match => match[1] as string)
  const set = /PERSON_ONLY_COMMANDS[^=]*=\s*new Set\(\[([^\]]*)\]\)/.exec(text)
  const blocked = set === null ? [] : [...(set[1] as string).matchAll(/'([a-z-]+)'/g)].map(match => match[1] as string)
  const findings: Finding[] = []
  if (set === null) findings.push({ check: 'skill-block', file, line: 1, message: 'PERSON_ONLY_COMMANDS not found' })
  for (const name of registered) if (!blocked.includes(name)) findings.push({ check: 'skill-block', file, line: lineOf(text, text.indexOf(`name: '${name}'`)), message: `/${name} is registered but the model may run it through Skill` })
  if (registered.length !== 9) findings.push({ check: 'skill-block', file, line: 1, message: `expected 9 slash commands, found ${registered.length}` })
  return findings
}

/**
 * lessons-store builds a rule only from its closed template table: no interpolation of reviewer,
 * worker or log prose, the rule rendered by renderLessonTemplate, every stored rule re-checked.
 */
export function scanLessonsStore(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  if (text === '') return [{ check: 'lessons-templates', file, line: 1, message: 'lessons-store.ts is missing' }]
  for (const match of text.matchAll(/\$\{[^}]*\b(?:finding|issue|notes|log_text|evidence|required_fix|summary|marker|missing)\b/g)) {
    findings.push({ check: 'lessons-templates', file, line: lineOf(text, match.index ?? 0), message: `raw prose interpolated: ${match[0].slice(0, 40)}` })
  }
  if (!/const rule = oneLineRule\(scrub\(renderLessonTemplate\(/.test(text)) findings.push({ check: 'lessons-templates', file, line: 1, message: 'synthesizeLesson does not render the rule from renderLessonTemplate' })
  if (!/isTemplateRule\((?:String\()?record\.category/.test(text)) findings.push({ check: 'lessons-templates', file, line: 1, message: 'lessonRecordErrors does not check stored rules against the template table' })
  const table = /export const LESSON_TEMPLATES = \{([\s\S]*?)\n\} as const/.exec(text)
  if (table === null || (table[1] as string).includes('${')) findings.push({ check: 'lessons-templates', file, line: 1, message: 'LESSON_TEMPLATES is missing or interpolates' })
  return findings
}

/** Prose boosters: always flagged when they stand as words (an identifier like `IMPORTANT_X` does not). */
const BOOSTER_WORDS = /(?<![A-Za-z0-9_`'"])(?:CRITICAL|MANDATORY|IMPORTANT)(?![A-Za-z0-9_`'"])/g
/** Shouted rules: `MUST NOT` and `NEVER ` (an error code, a quoted token or an identifier does not count). */
const SHOUTED_RULES = /(?<![A-Za-z0-9_`'"])(?:MUST NOT|NEVER )/g
/** Anxious countdowns: a remaining-token count in a base prompt (warnings belong only in the soft-cap wrap-up). */
const COUNTDOWN = /\b\d[\d,_]*\s*tokens?\s+(?:left|remaining)\b|\bremaining[- ]tokens?\b|\btokens? (?:left|remaining)\b|\byou have \d[\d,_]*\s*tokens?\b/gi

/**
 * Check #20, prompt-audit (v0.1.14): a SKILL.md under SKILL_MAX_LINES lines, and in it or a base
 * prompt source no `<thinking>` tag, no anxious token countdown and no ALL-CAPS prose booster.
 * Markdown code spans are skipped; in a prompt source, comments are skipped.
 */
export function scanPromptAudit(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  const add = (line: number, message: string) => findings.push({ check: 'prompt-audit', file, line, message })
  const markdown = file.endsWith('.md')
  const lines = text.replace(/\n$/, '').split('\n')
  if (markdown && lines.length >= SKILL_MAX_LINES) add(lines.length, `${lines.length} lines (must stay under ${SKILL_MAX_LINES})`)
  let fenced = false
  lines.forEach((raw, index) => {
    if (markdown && /^\s*```/.test(raw)) {
      fenced = !fenced
      return
    }
    if (fenced || (!markdown && /^\s*(?:\/\/|\*|\/\*)/.test(raw))) return
    const line = markdown ? raw.replace(/`[^`]*`/g, '``') : raw
    if (/<\/?thinking>/i.test(line)) add(index + 1, '<thinking> tag in a prompt')
    for (const hit of line.matchAll(COUNTDOWN)) add(index + 1, `anxious token countdown: ${hit[0]}`)
    for (const hit of line.matchAll(BOOSTER_WORDS)) add(index + 1, `ALL-CAPS booster: ${hit[0]}`)
    for (const hit of line.matchAll(SHOUTED_RULES)) add(index + 1, `ALL-CAPS booster: ${hit[0].trim()}`)
  })
  return findings
}

/** The base prompt sources check #20 audits besides skills/*\/SKILL.md. */
export const PROMPT_AUDIT_SOURCES = ['supervisor/prompts.ts', 'supervisor/tier-prompts.ts'] as const

/** `.eval-staging/` is gitignored and can never enter the npm package. */
export function scanPackaging(gitignore: string, packageJson: string): Finding[] {
  const findings: Finding[] = []
  const ignored = gitignore.split('\n').map(line => line.trim())
  if (!ignored.some(line => line === '.eval-staging/' || line === '.eval-staging' || line === '/.eval-staging/' || line === '/.eval-staging')) {
    findings.push({ check: 'eval-staging', file: '.gitignore', line: 1, message: '.eval-staging/ is not gitignored' })
  }
  let files: unknown
  try {
    files = (JSON.parse(packageJson) as { files?: unknown }).files
  } catch (error) {
    return [...findings, { check: 'eval-staging', file: 'package.json', line: 1, message: `package.json does not parse: ${messageOf(error)}` }]
  }
  if (!Array.isArray(files) || files.length === 0) findings.push({ check: 'eval-staging', file: 'package.json', line: 1, message: 'package.json needs an explicit "files" allowlist' })
  else {
    for (const entry of files) {
      const text = String(entry)
      if (text.startsWith('!')) continue
      if (/\.eval-staging/.test(text) || ['.', './', '*', '**', '**/*', '/'].includes(text)) findings.push({ check: 'eval-staging', file: 'package.json', line: 1, message: `"files" entry ${JSON.stringify(text)} would ship .eval-staging/` })
    }
  }
  return findings
}

/** #4: the one module that may list statuses, the dirs scanned, and the comment that waives a list of other names (event types). */
export const STATUS_TABLE_FILE = 'shared/status.ts'
export const STATUS_LIST_DIRS = ['hooks', 'shared', 'supervisor'] as const
export const STATUS_LIST_WAIVER = 'status-list-ok:'
const STATUS_NAMES: ReadonlySet<string> = new Set<string>([...BOARD_STATUSES, ...SWARM_PHASES])
const QUOTED_LIST = /\[\s*(?:(['"])[A-Z][A-Z_]*\1\s*,\s*)+(['"])[A-Z][A-Z_]*\2\s*,?\s*\]/g

/**
 * #4 (audit F18): a literal list of 2+ quoted names that are all board statuses or UI phases (the
 * old terminal list of ABORTED, DONE and FAILED), outside shared/status.ts. A list whose line, or the line above,
 * carries `status-list-ok: <why>` is waived (for names that only look like statuses).
 */
export function scanStatusLists(file: string, text: string): Finding[] {
  if (file === STATUS_TABLE_FILE) return []
  const lines = text.split('\n')
  const findings: Finding[] = []
  for (const match of text.matchAll(QUOTED_LIST)) {
    const names = [...match[0].matchAll(/['"]([A-Z_]+)['"]/g)].map(item => item[1] as string)
    if (!names.every(name => STATUS_NAMES.has(name))) continue
    const line = lineOf(text, match.index ?? 0)
    if ([lines[line - 1], lines[line - 2]].some(near => near?.includes(STATUS_LIST_WAIVER) === true)) continue
    findings.push({ check: 'status-lists', file, line, message: `status list ${names.join(', ')}: import a predicate from ${STATUS_TABLE_FILE}` })
  }
  return findings
}

/** #24 (design §3.8): the one file a rule id may be defined in. */
export const RULES_FILE = 'supervisor/gates/rules.ts'

/**
 * #24 (E10.1): each registry rule id is defined exactly once, in RULES_FILE: a `const X = 'ID'` or an
 * `id: 'ID'` anywhere else is a second copy of the rule that can drift from the registry.
 */
export function scanRuleDefinitions(texts: ReadonlyMap<string, string>, ids: readonly string[]): Finding[] {
  const findings: Finding[] = []
  for (const id of ids) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const definition = new RegExp(`(?:\\bconst\\s+[A-Za-z_$][\\w$]*\\s*=|\\bid:)\\s*(['"\`])${escaped}\\1`, 'g')
    const sites = [...texts].flatMap(([file, text]) => [...text.matchAll(definition)].map(match => ({ file, line: lineOf(text, match.index ?? 0) })))
    if (sites.length === 1 && sites[0]?.file === RULES_FILE) continue
    const first = sites.find(site => site.file !== RULES_FILE) ?? sites[0]
    const where = sites.map(site => `${site.file}:${site.line}`).join(', ')
    findings.push({ check: 'rule-registry', file: first?.file ?? RULES_FILE, line: first?.line ?? 1, message: sites.length === 0 ? `rule ${id} is not defined in ${RULES_FILE}` : `rule ${id} is defined at ${where}; define it once, in ${RULES_FILE}` })
  }
  return findings
}

/**
 * #97 (design §3.13): the test dirs scanned, the per-file baseline, how many a file with no baseline
 * entry may hold, and the comment that waives one assertion. The row is a ratchet on a heuristic
 * (design principle 7, ADR-0005: heuristics advise): "prose" is a word count, not a proof, so it has
 * two visible escapes, a `prose-pin-ok: <why>` comment on the assertion's line (or the line above)
 * and an edit to the baseline file that a reviewer sees in the diff.
 */
export const PROSE_PIN_DIRS = ['spec', 'tests'] as const
export const PROSE_PIN_BASELINE_FILE = 'spec/prose-assertion-baseline.json'
export const PROSE_PIN_THRESHOLD = 2
export const PROSE_PIN_WAIVER = 'prose-pin-ok:'
/** A matcher whose first argument, when it is a literal, pins the text it is compared with. */
const PINNING_MATCHER = /\b(?:toContain|toMatch|toThrow|toThrowError|toBe|toEqual|toStrictEqual|stringContaining|stringMatching)\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|\/(?:[^/\\\n]|\\.)+\/[a-z]*)/g

/**
 * #97: a literal is prose when it holds three or more words (a whitespace-separated token with two
 * letters in a row). A code, status, path, command or single identifier is not prose; a sentence of
 * a refusal, prompt or report is. In a regex, `\s`, `\s+` and `\s*` count as spaces.
 */
export function isProseLiteral(literal: string): boolean {
  const body = literal.startsWith('/') ? literal.slice(1, literal.lastIndexOf('/')).replace(/\\s[+*?]?/g, ' ') : literal.slice(1, -1)
  return body.split(/\s+/).filter(token => /[A-Za-z]{2}/.test(token)).length >= 3
}

/** #97: the prose-pinning assertions of one test file (a matcher compared with a prose literal); comment lines and waived lines skipped. */
export function proseAssertionsOf(text: string): { line: number; literal: string }[] {
  const lines = text.split('\n')
  const out: { line: number; literal: string }[] = []
  for (const match of text.matchAll(PINNING_MATCHER)) {
    const literal = match[1] as string
    const line = lineOf(text, match.index ?? 0)
    if (/^\s*(?:\/\/|\*|\/\*)/.test(lines[line - 1] ?? '') || !isProseLiteral(literal)) continue
    if ([lines[line - 1], lines[line - 2]].some(near => near?.includes(PROSE_PIN_WAIVER) === true)) continue
    out.push({ line, literal })
  }
  return out
}

/**
 * #97: the ratchet. A baselined test file holds exactly its baseline count: more is a new prose pin
 * (assert a code, class or event instead, spec/helpers.ts), fewer means the baseline must come down
 * so the gain is kept. A file with no entry may hold up to PROSE_PIN_THRESHOLD. An entry for a file
 * that no longer exists is stale.
 */
export function scanProsePins(files: ReadonlyMap<string, string>, baseline: Readonly<Record<string, number>>): Finding[] {
  const findings: Finding[] = []
  for (const [file, text] of files) {
    const pins = proseAssertionsOf(text)
    const recorded = baseline[file]
    const allowed = recorded ?? PROSE_PIN_THRESHOLD
    if (pins.length > allowed) {
      const first = pins[allowed] as { line: number; literal: string }
      findings.push({ check: 'prose-pins', file, line: first.line, message: `${pins.length} prose-pinning assertions (allowed ${allowed}), e.g. ${first.literal.slice(0, 60)}: assert a code, class or event (spec/helpers.ts)` })
    } else if (recorded !== undefined && pins.length < recorded) {
      const action = pins.length === 0 ? `remove ${file} from ${PROSE_PIN_BASELINE_FILE}` : `lower ${PROSE_PIN_BASELINE_FILE} for ${file} to ${pins.length}`
      findings.push({ check: 'prose-pins', file, line: 1, message: `${pins.length} prose-pinning assertions, below the baseline ${recorded}: ${action}` })
    }
  }
  for (const file of Object.keys(baseline)) {
    if (!files.has(file)) findings.push({ check: 'prose-pins', file: PROSE_PIN_BASELINE_FILE, line: 1, message: `baseline entry for ${file}, which is not a test file: remove it` })
  }
  return findings
}

/** #97: the baseline JSON (file -> count); an unreadable or malformed one is itself a finding. */
export function proseBaselineOf(text: string): { baseline: Record<string, number>; findings: Finding[] } {
  const bad = (message: string) => ({ baseline: {}, findings: [{ check: 'prose-pins', file: PROSE_PIN_BASELINE_FILE, line: 1, message }] })
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return bad(`baseline does not parse: ${messageOf(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return bad('baseline must be an object of file -> count')
  const baseline: Record<string, number> = {}
  for (const [file, count] of Object.entries(parsed)) {
    if (!Number.isInteger(count) || (count as number) < 0) return bad(`baseline count for ${file} is not a whole number`)
    baseline[file] = count as number
  }
  return { baseline, findings: [] }
}

function listFiles(dir: string, filter: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...listFiles(path, filter))
    } else if (filter(entry.name)) out.push(path)
  }
  return out.sort()
}

export type StaticAudit = { rows: { label: string; findings: Finding[]; detail: string }[] }

export function staticAudit(root: string): StaticAudit {
  const rel = (path: string) => relative(root, path)
  const modFiles = MOD_DIRS.flatMap(dir => listFiles(join(root, dir), name => /\.(?:tsx?|d\.ts|mts|js|mjs)$/.test(name)))
  const modFindings = modFiles.flatMap(path => scanModSource(rel(path), readFileSync(path, 'utf8')))
  const skills = listFiles(join(root, 'skills'), name => name === 'SKILL.md')
  const skillFindings = skills.flatMap(path => scanSkillMd(rel(path), readFileSync(path, 'utf8')))
  const supervisor = listFiles(join(root, 'supervisor'), name => name.endsWith('.ts'))
  const texts = Object.fromEntries(supervisor.map(path => [rel(path), readFileSync(path, 'utf8')]))
  let sites = 0
  const actionFindings: Finding[] = []
  for (const [file, text] of Object.entries(texts)) {
    const scanned = scanCurrentAction(file, text)
    sites += scanned.sites
    actionFindings.push(...scanned.findings)
  }
  actionFindings.push(...scanCurrentActionSinks(texts))
  const read = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '')
  const packaging = scanPackaging(read('.gitignore'), read('package.json'))
  const htmlReport = scanHtmlReport('supervisor/html-report.ts', read('supervisor/html-report.ts'))
  const skillBlock = scanSkillBlock('hooks/register.ts', read('hooks/register.ts'))
  const lessonTemplates = scanLessonsStore('supervisor/lessons-store.ts', read('supervisor/lessons-store.ts'))
  const promptAudit = [...skills.flatMap(path => scanPromptAudit(rel(path), readFileSync(path, 'utf8'))), ...PROMPT_AUDIT_SOURCES.flatMap(name => scanPromptAudit(name, read(name))), ...scanPromptAudit(RULES_FILE, RULES.map(entry => entry.promptText ?? '').join('\n'))]
  const statusFiles = STATUS_LIST_DIRS.flatMap(dir => listFiles(join(root, dir), name => /\.(?:tsx?|mts|mjs|js)$/.test(name)))
  const statusLists = statusFiles.flatMap(path => scanStatusLists(rel(path), readFileSync(path, 'utf8')))
  const ruleDefinitions = scanRuleDefinitions(new Map(statusFiles.map(path => [rel(path), readFileSync(path, 'utf8')])), RULES.map(entry => entry.id))
  const testFiles = PROSE_PIN_DIRS.flatMap(dir => listFiles(join(root, dir), name => /\.(?:tsx?|mts)$/.test(name)))
  const proseBaseline = proseBaselineOf(read(PROSE_PIN_BASELINE_FILE))
  const prosePins = [...proseBaseline.findings, ...scanProsePins(new Map(testFiles.map(path => [rel(path), readFileSync(path, 'utf8')])), proseBaseline.baseline)]
  const byCheck = (ids: string[]) => modFindings.filter(item => ids.includes(item.check))
  return {
    rows: [
      { label: 'Mod imports (no node:/npm, no .ts/.js)', findings: byCheck(['mod-imports']), detail: `${modFiles.length} files` },
      { label: 'Mod JSX/theme/style (h, Fragment, ...)', findings: byCheck(['mod-jsx', 'mod-theme', 'mod-style']), detail: 'h/Fragment/theme/bgColor' },
      { label: 'next.called .catch guards', findings: byCheck(['mod-catch-guard']), detail: 'block-bodied .catch' },
      { label: 'SKILL.md < 60 lines + visibility', findings: skillFindings, detail: `${skills.length} skills` },
      { label: 'current_action via clampCurrentAction', findings: actionFindings, detail: `${sites} sites, 3 sinks` },
      { label: '.eval-staging gitignored + unpacked', findings: packaging, detail: '.gitignore + files' },
      { label: 'report.html escaped, no http(s)/assets', findings: htmlReport, detail: 'escapeHtml & < > " \'' },
      { label: 'All 9 slash commands Skill-blocked', findings: skillBlock, detail: 'PERSON_ONLY_COMMANDS' },
      { label: 'Lessons from closed templates only', findings: lessonTemplates, detail: 'no raw prose' },
      { label: '#20 prompt-audit (caps/thinking/countdown)', findings: promptAudit, detail: `${skills.length + PROMPT_AUDIT_SOURCES.length} prompt files + rule fragments` },
      { label: 'Status lists only in shared/status.ts', findings: statusLists, detail: `${statusFiles.length} files` },
      { label: 'Rule ids defined once (gates/rules.ts)', findings: ruleDefinitions, detail: `${RULES.length} rules` },
      { label: 'Prose-pinning asserts within baseline', findings: prosePins, detail: `${testFiles.length} test files` },
    ],
  }
}

// ---------------------------------------------------------------------------------------------
// The build, validator and double-pass test gate

export type GateResult = { label: string; ok: boolean; detail: string; output: string; ms: number }

/**
 * The child environment: no model credentials, no Claude Code session markers, UTC, and the
 * opt-outs that keep the `claude` and `npm` children off the network (no update checks,
 * telemetry, audit or fund lookups). Nothing the gate runs needs a model or the network.
 */
export function gateEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' }
  for (const key of Object.keys(env)) {
    if (key === 'ANTHROPIC_API_KEY' || key === 'ANTHROPIC_AUTH_TOKEN' || key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_')) delete env[key]
  }
  return {
    ...env,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_offline: 'true',
  }
}

function run(cmd: string, args: readonly string[], cwd: string): { code: number; output: string; ms: number } {
  const started = Date.now()
  const out = spawnSync(cmd, args, { cwd, env: gateEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return { code: out.status ?? -1, output: `${out.stdout ?? ''}${out.stderr ?? ''}${out.error === undefined ? '' : `\n${out.error.message}`}`, ms: Date.now() - started }
}

/** errors / warnings / advice of a `claude plugin validate --json` report. */
export function validatorCounts(json: string): { errors: number; warnings: number; advice: number; success: boolean } | undefined {
  try {
    const report = JSON.parse(json) as { success?: boolean; manifest?: { errors?: unknown[]; warnings?: unknown[] }; contents?: { errors?: unknown[]; warnings?: unknown[] }[]; advice?: unknown[]; directory?: { findings?: unknown[] } | null }
    const parts = [report.manifest ?? {}, ...(report.contents ?? [])]
    return {
      success: report.success === true,
      errors: parts.reduce((sum, part) => sum + (part.errors?.length ?? 0), 0),
      warnings: parts.reduce((sum, part) => sum + (part.warnings?.length ?? 0), 0),
      advice: (report.advice?.length ?? 0) + (report.directory?.findings?.length ?? 0),
    }
  } catch {
    return undefined
  }
}

function gate(label: string, cmd: string, args: readonly string[], root: string, judge: (code: number, output: string) => { ok: boolean; detail: string }): GateResult {
  const result = run(cmd, args, root)
  const verdict = judge(result.code, result.output)
  return { label, ok: verdict.ok, detail: verdict.detail, output: result.output, ms: result.ms }
}

const exitJudge = (code: number): { ok: boolean; detail: string } => ({ ok: code === 0, detail: code === 0 ? 'exit 0' : `exit ${code}` })

function validateJudge(code: number, output: string): { ok: boolean; detail: string } {
  const counts = validatorCounts(output.slice(output.indexOf('{')))
  if (counts === undefined) return { ok: false, detail: `exit ${code}, unreadable --json report` }
  const ok = code === 0 && counts.success && counts.errors === 0 && counts.warnings === 0 && counts.advice === 0
  return { ok, detail: `${counts.errors} errors · ${counts.warnings} warnings · ${counts.advice} advice` }
}

export function runGate(root: string): GateResult[] {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const tsc = join(root, 'node_modules', '.bin', 'tsc')
  const results: GateResult[] = []
  const status = () => run('git', ['status', '--porcelain'], root).output
  const before = status()
  const build = gate('npm run build', npm, ['run', 'build'], root, exitJudge)
  results.push(build)
  if (!build.ok) return results
  results.push(gate('tsc --noEmit (Mod tsconfig)', tsc, ['--noEmit', '-p', 'tsconfig.json'], root, exitJudge))
  results.push(gate('tsc --noEmit (Node tsconfig)', tsc, ['--noEmit', '-p', 'tsconfig.node.json'], root, exitJudge))
  results.push(gate('plugin validate --strict .', 'claude', ['plugin', 'validate', '--strict', '--json', '.'], root, validateJudge))
  results.push(gate('marketplace.json validate --strict', 'claude', ['plugin', 'validate', '--strict', '--json', '.claude-plugin/marketplace.json'], root, validateJudge))
  results.push(
    gate('vitest unit suite', npm, ['run', 'test:unit'], root, (code, output) => {
      const tests = /Tests\s+(\d+) passed(?: \((\d+)\))?/.exec(output)
      const files = /Test Files\s+(\d+) passed/.exec(output)
      const failed = /Tests\s+.*?(\d+) failed/.exec(output)
      return { ok: code === 0 && tests !== null && failed === null, detail: tests === null ? `exit ${code}` : `${tests[1]} passed (${files?.[1] ?? '?'} files)` }
    }),
  )
  results.push(
    gate('claude plugin test (Mod)', 'claude', ['plugin', 'test', '.'], root, (code, output) => {
      const pass = /(\d+) pass\b/.exec(output)
      const fail = /(\d+) fail\b/.exec(output)
      return { ok: code === 0 && pass !== null && (fail === null || fail[1] === '0'), detail: `${pass?.[1] ?? '?'} pass · ${fail?.[1] ?? '?'} fail` }
    }),
  )
  results.push(
    gate('e2e --dry-run --repeat 2', process.execPath, [join(root, 'scripts', 'e2e-smoke.mjs'), '--dry-run', '--repeat', '2', '--compact'], root, (code, output) => {
      const digests = /digest equality: (\d+) runs, all equal \(([0-9a-f]+)\)/.exec(output)
      const passed = /PASSED: \d+ run\(s\), (\d+) assertions/.exec(output)
      return { ok: code === 0 && digests !== null, detail: digests === null ? `exit ${code}` : `${passed?.[1] ?? '?'} asserts, digest ${digests[2]} x${digests[1]}` }
    }),
  )
  results.push(
    gate('npm pack --dry-run', npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], root, (code, output) => {
      try {
        const packed = JSON.parse(output.slice(output.indexOf('['))) as { filename: string; files: { path: string }[] }[]
        const files = packed[0]?.files ?? []
        const staged = files.filter(item => item.path.startsWith('.eval-staging') || item.path.startsWith('.claude/')).length
        return { ok: code === 0 && staged === 0 && files.length > 0, detail: `${files.length} files, ${staged} .eval-staging/.claude` }
      } catch {
        return { ok: false, detail: `exit ${code}, unreadable --json` }
      }
    }),
  )
  const after = status()
  results.push({ label: 'git status --porcelain unchanged', ok: after === before, detail: after === before ? `${before.split('\n').filter(Boolean).length} entries, same` : 'CHANGED', output: `before:\n${before}\nafter:\n${after}`, ms: 0 })
  return results
}

// ---------------------------------------------------------------------------------------------
// Scorecard

const mark = (ok: boolean): string => (ok ? 'PASS' : 'FAIL')
const pad = (text: string, width: number): string => (text.length >= width ? `${text.slice(0, width - 1)}…` : text.padEnd(width))

export function renderScorecard(audit: StaticAudit, gateResults: readonly GateResult[] | undefined, ms: number): { lines: string[]; failures: string[] } {
  const lines = [`cswarm-mod ${CSWARM_MOD_VERSION} · Mechanical Review Scorecard · $0 LLM · 0 network calls`, '[1] Static Mod & safety audit']
  const failures: string[] = []
  for (const row of audit.rows) {
    const ok = row.findings.length === 0
    lines.push(`  ${mark(ok)}  ${pad(row.label, 40)} ${ok ? row.detail : `${row.findings.length} finding(s)`}`)
    if (!ok) failures.push(`--- ${row.label} ---`, ...row.findings.slice(0, 40).map(item => `${item.file}:${item.line}: [${item.check}] ${item.message}`))
  }
  if (gateResults !== undefined) {
    lines.push('[2] Build, validator & double-pass test gate')
    for (const result of gateResults) {
      lines.push(`  ${mark(result.ok)}  ${pad(result.label, 40)} ${result.detail}${result.ms > 0 ? ` (${(result.ms / 1000).toFixed(1)}s)` : ''}`)
      if (!result.ok) failures.push(`--- ${result.label} (last 60 lines) ---`, ...result.output.trimEnd().split('\n').slice(-60))
    }
  }
  const all = [...audit.rows.map(row => row.findings.length === 0), ...(gateResults ?? []).map(result => result.ok)]
  const passed = all.filter(Boolean).length
  lines.push(`RESULT: ${passed === all.length ? 'PASS' : 'FAIL'} · ${passed}/${all.length} checks · ${(ms / 1000).toFixed(1)}s${gateResults === undefined ? ' (static only)' : ''}`)
  return { lines: lines.slice(0, SCORECARD_MAX_LINES), failures }
}

export async function main(argv: readonly string[]): Promise<number> {
  let staticOnly = false
  let root = PLUGIN_ROOT
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--static-only') staticOnly = true
    else if (arg === '--root' && argv[i + 1] !== undefined) root = argv[++i] as string
    else {
      process.stderr.write(`unknown argument ${JSON.stringify(arg)}\n${REVIEW_USAGE}\n`)
      return 2
    }
  }
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    process.stderr.write(`no such directory: ${root}\n`)
    return 2
  }
  const started = Date.now()
  const audit = staticAudit(root)
  const gateResults = staticOnly ? undefined : runGate(root)
  const { lines, failures } = renderScorecard(audit, gateResults, Date.now() - started)
  process.stdout.write(`${lines.join('\n')}\n`)
  if (failures.length > 0) process.stdout.write(`\nFailure details:\n${failures.join('\n')}\n`)
  return failures.length === 0 ? 0 : 1
}

if (isEntryPoint(import.meta.url, ['code-review-check'])) {
  process.exitCode = await main(process.argv.slice(2))
}
