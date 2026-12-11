// gh_read's Main Chat shape (v0.1.16): a one-line `cmd` instead of a JSON argv, and an answer
// whose first line always says what came back, so the host's 3-line preview of a tool result is
// useful whatever gh printed. Pure: no process, no I/O.

import { safeStringify } from './safe-json'

export type GhCommandSplit = { ok: true; argv: string[] } | { ok: false; message: string }

/** Unquoted characters a shell would act on: gh_read runs no shell, so they are refused, not passed. */
const SHELL_META = new Set(['|', ';', '&', '>', '<', '`'])

/**
 * A `cmd` string split the way sh would split words: whitespace separates, '...' is literal,
 * "..." honours \" \\ \$ \` and a backslash outside quotes escapes the next character. No
 * expansion ever happens; unquoted |, ;, &, <, >, ` and $( are refused with a pointer to --jq.
 */
export function splitGhCommand(cmd: string): GhCommandSplit {
  const argv: string[] = []
  let word = ''
  let inWord = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i] as string
    if (quote === "'") {
      if (ch === "'") quote = null
      else word += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '\\' && i + 1 < cmd.length && '"\\$`'.includes(cmd[i + 1] as string)) word += cmd[++i] as string
      else word += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (inWord) argv.push(word)
      word = ''
      inWord = false
      continue
    }
    if (SHELL_META.has(ch) || (ch === '$' && cmd[i + 1] === '(')) {
      return { ok: false, message: `cmd runs no shell: quote ${JSON.stringify(ch === '$' ? '$(' : ch)} or drop it (filter with --jq, not a pipe).` }
    }
    inWord = true
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '\\' && i + 1 < cmd.length) word += cmd[++i] as string
    else word += ch
  }
  if (quote !== null) return { ok: false, message: `cmd has an unterminated ${quote} quote.` }
  if (inWord) argv.push(word)
  if (argv[0] === 'gh') argv.shift()
  if (argv.length === 0) return { ok: false, message: 'cmd is empty: give a gh command, e.g. "issue list --milestone 26".' }
  return { ok: true, argv }
}

/**
 * The argv one gh_read call asks for: exactly one of `cmd` (a string) or `args` (an array).
 * `args` is passed on unchanged so gh-policy reports its own problems.
 */
export function ghArgsOf(input: { args?: unknown; cmd?: unknown }): GhCommandSplit | { ok: true; argv: unknown } {
  const hasCmd = input.cmd !== undefined && input.cmd !== null
  const hasArgs = input.args !== undefined && input.args !== null
  if (hasCmd && hasArgs) return { ok: false, message: 'give cmd or args, not both.' }
  if (hasCmd) return typeof input.cmd === 'string' ? splitGhCommand(input.cmd) : { ok: false, message: 'cmd must be a string, e.g. "issue list --milestone 26".' }
  if (hasArgs) return { ok: true, argv: input.args }
  return { ok: false, message: 'give cmd, e.g. "issue list --milestone 26 --state all".' }
}

// ---------------------------------------------------------------------------------------------
// The answer

/** A short name for the query: `issue list`, `api repos/o/r/milestones/26`, `api graphql`. */
export function ghQueryLabel(argv: readonly string[]): string {
  if (argv[0] === 'api') {
    if (argv.includes('graphql')) return 'api graphql'
    const endpoint = argv.slice(1).find(arg => !arg.startsWith('-') && /[/{]/.test(arg))
    return endpoint === undefined ? 'api' : `api ${endpoint.split('?')[0]}`
  }
  return argv.filter(arg => !arg.startsWith('-')).slice(0, 2).join(' ')
}

/** Fields shown by a person-facing name rather than their whole object. */
const NAMED_FIELDS: Record<string, readonly string[]> = {
  labels: ['name'],
  assignees: ['login'],
  author: ['login'],
  milestone: ['title'],
  reviewRequests: ['login', 'name', 'slug'],
}

function nameOf(value: unknown, keys: readonly string[]): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  for (const key of keys) {
    const got = (value as Record<string, unknown>)[key]
    if (typeof got === 'string') return got
  }
  return undefined
}

/** One field's value on one line: a string as is, named objects by name, anything else as JSON. */
function compactValue(key: string, value: unknown): string {
  if (typeof value === 'string') return value.replace(/\s*\n\s*/g, ' ')
  const keys = NAMED_FIELDS[key]
  if (keys !== undefined) {
    if (Array.isArray(value)) {
      const names = value.map(item => nameOf(item, keys))
      if (names.every(name => name !== undefined)) return names.length === 0 ? '-' : names.join(', ')
    } else {
      const name = nameOf(value, keys)
      if (name !== undefined) return name
    }
  }
  return safeStringify(value)
}

const stateOf = (item: unknown): string | undefined => {
  const state = typeof item === 'object' && item !== null ? (item as Record<string, unknown>).state : undefined
  return typeof state === 'string' ? state.toLowerCase() : undefined
}

/** `30 open / 0 closed` (plus merged) when the rows carry a state; empty otherwise. */
function stateTally(states: readonly (string | undefined)[]): string {
  const known = states.filter((state): state is string => state !== undefined)
  if (known.length === 0) return ''
  const count = (name: string) => known.filter(state => state === name).length
  const parts = [`${count('open')} open`, `${count('closed')} closed`]
  if (known.includes('merged')) parts.push(`${count('merged')} merged`)
  return ` · ${parts.join(' / ')}`
}

/** One row of an object list: `#3942  open  title · key: value · ...`. */
function objectRow(item: Record<string, unknown>): string {
  const head: string[] = []
  if (typeof item.number === 'number' || typeof item.number === 'string') head.push(`#${item.number}`)
  const state = stateOf(item)
  if (state !== undefined) head.push(state)
  const title = typeof item.title === 'string' ? item.title : typeof item.name === 'string' && head.length > 0 ? item.name : undefined
  if (title !== undefined) head.push(title)
  const shown = new Set(['number', 'state', ...(title === undefined ? [] : [title === item.title ? 'title' : 'name'])])
  const rest = Object.entries(item)
    .filter(([key]) => !shown.has(key))
    .map(([key, value]) => `${key}: ${compactValue(key, value)}`)
  if (head.length === 0) return JSON.stringify(item)
  return [head.join('  '), ...rest].join(' · ')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatList(items: readonly unknown[], label: string, repo: string | undefined): string {
  if (items.length === 0) return `0 results · ${label}${repo === undefined ? '' : ` · ${repo}`}`
  const header = `${items.length} ${items.length === 1 ? 'item' : 'items'}${stateTally(items.map(stateOf))}`
  const rows = items.map(item => (isPlainObject(item) ? objectRow(item) : typeof item === 'string' ? item : JSON.stringify(item)))
  return [header, ...rows].join('\n')
}

const OBJECT_ONE_LINE_MAX = 160

function formatObject(value: Record<string, unknown>): string {
  const facts: string[] = []
  const title = typeof value.title === 'string' ? value.title : typeof value.name === 'string' ? value.name : typeof value.full_name === 'string' ? value.full_name : undefined
  if (title !== undefined) facts.push(title)
  const state = stateOf(value)
  if (state !== undefined) facts.push(state)
  if (typeof value.open_issues === 'number' && typeof value.closed_issues === 'number') facts.push(`${value.open_issues} open / ${value.closed_issues} closed`)
  const header = ['object', ...facts].join(' · ')
  const line = JSON.stringify(value)
  if (line.length <= OBJECT_ONE_LINE_MAX) return `${header}\n${line}`
  return [header, ...Object.entries(value).map(([key, field]) => `${key}: ${compactValue(key, field)}`)].join('\n')
}

/** gh's tab-separated `issue list` / `pr list` text (gh prints TSV when not on a terminal). */
const TSV_COLUMNS: Record<string, readonly string[]> = {
  'issue list': ['number', 'state', 'title', 'labels', 'updated'],
  'pr list': ['number', 'title', 'branch', 'state', 'created'],
}

function formatTsv(lines: readonly string[], columns: readonly string[]): string | undefined {
  const rows = lines.map(line => line.split('\t'))
  if (!rows.every(cells => cells.length === columns.length && /^\d+$/.test(cells[0] as string))) return undefined
  const items = rows.map(cells => Object.fromEntries(columns.map((column, index) => [column, cells[index] as string])))
  for (const item of items) for (const key of Object.keys(item)) if (item[key] === '') delete item[key]
  return formatList(items.map(item => ({ ...item, number: Number(item.number) })), '', undefined)
}

/** JSON lines (`--jq '.[]'` over objects) as one list; undefined unless every line is JSON and one is an object. */
function parseJsonLines(lines: readonly string[]): unknown[] | undefined {
  if (lines.length < 2) return undefined
  const values: unknown[] = []
  for (const line of lines) {
    try {
      values.push(JSON.parse(line) as unknown)
    } catch {
      return undefined
    }
  }
  return values.some(isPlainObject) ? values : undefined
}

const TEXT_HEADER_MIN_LINES = 4

/**
 * gh_read's answer for Main Chat: the data unchanged in substance, laid out so its first line
 * says what came back. `0 results · issue list · o/r`; `30 items · 30 open / 0 closed` then one
 * row per item; `object · title · state` then the object; `N lines · label` over long text.
 * Truncated output (a cut-off JSON) stays text.
 */
export function formatGhReadAnswer(output: string, options: { argv: readonly string[]; repo?: string; truncated?: boolean }): string {
  const label = ghQueryLabel(options.argv)
  const text = output.replace(/\s+$/, '')
  if (text.trim() === '') return `0 results · ${label}${options.repo === undefined ? '' : ` · ${options.repo}`} (gh printed nothing)`
  if (options.truncated !== true) {
    let parsed: unknown
    let isJson = true
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      isJson = false
    }
    if (isJson) {
      if (Array.isArray(parsed)) return formatList(parsed, label, options.repo)
      if (isPlainObject(parsed)) return formatObject(parsed)
    }
  }
  const lines = text.split('\n')
  const columns = TSV_COLUMNS[label]
  const tsv = columns === undefined ? undefined : formatTsv(lines, columns)
  if (tsv !== undefined) return tsv
  const jsonLines = options.truncated === true ? undefined : parseJsonLines(lines)
  if (jsonLines !== undefined) return formatList(jsonLines, label, options.repo)
  if (lines.length < TEXT_HEADER_MIN_LINES) return text
  return [`${lines.length} lines · ${label}`, ...lines].join('\n')
}
