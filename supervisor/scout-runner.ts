// Bounded Haiku repo scout: one read-only Agent SDK query (Read/Grep/Glob inside the repo, plus a
// read-only git_info tool), at most 8 turns, watched message by message: a request whose context
// passes the scout's 40k hard cap aborts it on the spot. After 6 tool-calling turns or 18 tool
// calls every further tool call is denied with one instruction to answer now, and a run that still
// ends at its turn limit (or with no answer) comes back as a partial ScoutReport built from what it
// inspected, never SCOUT_FAILED. The answer is cut down to a <= 900-token ScoutReport and its
// tokens land in the board's append-only ledger.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import type { HookCallback, McpServerConfig, Options, SdkMcpToolDefinition, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

import { normalizeRepoPath } from '../shared/canonical'
import { deriveCapStatus } from '../shared/context-zone'
import { ErrorClass, classify } from '../shared/errors'
import {
  SCOUT_REPORT_MAX_CHARS,
  TASK_TITLE_MAX_CHARS,
  ledgerCountsFromModelUsage,
  sumTokenCounts,
  validateAgentTokenLedgerEntry,
  validateScoutReport,
  zeroTokenCounts,
} from '../shared/schemas'
import type { AgentTokenLedgerEntry, LedgerTokenCounts, ScoutReport, SdkModelUsage } from '../shared/schemas'
import { boardExists, upsertLedgerEntry } from './board-store'
import { CswarmError, loadPolicy, messageOf, resolveRepoRoot } from './support'
import { NOISE_EXCLUDE_GLOB } from './repo-noise'
import type { ActivityClock, RetryPolicy } from './runtime/activity'
import { SCOUT_ACTIVITY_LIMITS, runAgentActivity, runWithTransientRetry, stopText, untilAborted } from './runtime/agent-activity'
import { scrubSecrets } from './scrub'
import { remoteSlug } from '../shared/gh-policy'


export type SdkQueryFn = typeof sdkQuery

export const SCOUT_MODEL = 'claude-haiku-5-5'
export const SCOUT_EFFORT = 'low'
export const SCOUT_ALLOWED_TOOLS = ['Read', 'Grep', 'Glob'] as const
export const SCOUT_DISALLOWED_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'Agent', 'Task', 'WebFetch', 'WebSearch'] as const
export const SCOUT_QUESTION_MAX_CHARS = 2_000
/**
 * v0.1.16: the scout's turn limit. budget-policy.json (hashed, unchanged) still says 2; that value
 * is a floor here, so a real multi-directory repo gets room to look before it must answer.
 */
export const SCOUT_MAX_TURNS = 8
/** Tool-calling turns, then total tool calls, after which every tool call is denied (2 turns of headroom). */
export const SCOUT_FREEZE_TOOL_TURNS = 6
export const SCOUT_FREEZE_TOOL_CALLS = 18
export const SCOUT_FREEZE_MESSAGE =
  'Scout tool budget reached: do not call more tools. Immediately return your final ScoutReport JSON summarizing everything discovered so far and note any uninspected areas.'
export const SCOUT_MCP_SERVER = 'cswarm-scout'
export const SCOUT_GIT_INFO_TOOL = `mcp__${SCOUT_MCP_SERVER}__git_info`
export const GIT_INFO_ACTIONS = ['status', 'branches', 'branch', 'remotes', 'recent_log', 'diff_stat', 'devops_surface'] as const
export type GitInfoAction = (typeof GIT_INFO_ACTIONS)[number]
const GIT_INFO_MAX_BYTES = 6_000
const GIT_LOG_MAX = 40
const MAX_HINTS = 10
const HINT_MAX_CHARS = 200

// ---------------------------------------------------------------------------------------------
// Environment

const KEPT_NAMES = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LANGUAGE',
  'TZ',
  'SSH_AUTH_SOCK',
  'ANTHROPIC_API_KEY',
  // Where a saved Claude login lives when it is not under HOME.
  'CLAUDE_CONFIG_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
])
const KEPT_PREFIXES = ['XDG_', 'LC_']
const STRIPPED_NAMES = new Set(['CLAUDECODE', 'CLAUDE_EFFORT', 'CLAUDE_SKILL_DIR'])
const STRIPPED_PREFIXES = ['CLAUDE_CODE_', 'CLAUDE_PLUGIN_']

/**
 * The worker/scout environment: an allowlist of OS and login variables (so a saved Claude
 * subscription login still works) and nothing of the parent Claude Code session.
 */
export function buildSanitizedWorkerEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (STRIPPED_NAMES.has(key) || STRIPPED_PREFIXES.some(prefix => key.startsWith(prefix))) continue
    if (KEPT_NAMES.has(key) || KEPT_PREFIXES.some(prefix => key.startsWith(prefix))) env[key] = value
  }
  // Ours, set after the strip: no telemetry, update checks or auxiliary model calls (title or
  // topic detection) that would bill uncached input on every turn.
  return { ...env, ...QUIET_CHILD_ENV }
}

/** Set on every scout / worker child: cuts the CLI's non-essential traffic and auxiliary model calls. */
export const QUIET_CHILD_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
}

// ---------------------------------------------------------------------------------------------
// Tool guard

export type ToolDecision = { allow: true; updatedInput?: Record<string, unknown> } | { allow: false; reason: string }

/** Appended as Grep's `glob` to a repo-root search that names none: ripgrep then never descends into either. */
/** .swarm/ and .git/ (never reachable), plus lockfile/minified/generated/vendor noise (never worth a scan). */
export const ROOT_GREP_EXCLUDE_GLOB = NOISE_EXCLUDE_GLOB

function deny(reason: string): ToolDecision {
  return { allow: false, reason }
}

/** The real path of `abs`, resolving symlinks in its nearest existing ancestor. */
function realOf(abs: string): string {
  let existing = abs
  const rest: string[] = []
  while (!existsSync(existing)) {
    const parent = dirname(existing)
    if (parent === existing) break
    rest.unshift(basename(existing))
    existing = parent
  }
  let real: string
  try {
    real = realpathSync(existing)
  } catch {
    real = existing
  }
  return rest.length === 0 ? real : join(real, ...rest)
}

/** Allowed paths, with whether they name the repository root itself (whose subtree holds .swarm/ and .git/). */
function checkPath(repoRoot: string, raw: unknown, what: string): ToolDecision & { root?: boolean } {
  if (typeof raw !== 'string' || raw.trim() === '') return deny(`${what} must be a non-empty path`)
  if (raw.includes('\0') || raw.startsWith('~')) return deny(`${what} ${JSON.stringify(raw)} is not a plain path`)
  if (mentionsReserved(raw)) return deny(`${what} ${JSON.stringify(raw)} names .git/ or .swarm/`)
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(repoRoot, raw)
  const rel = relative(repoRoot, realOf(abs))
  if (rel === '') return { allow: true, root: true }
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return deny(`${what} ${JSON.stringify(raw)} is outside the repository`)
  const segments = rel.split(sep)
  if (segments[0] === '.swarm') return deny(`${what} ${JSON.stringify(raw)} is inside .swarm/`)
  if (segments.includes('.git')) return deny(`${what} ${JSON.stringify(raw)} is inside .git/`)
  return { allow: true, root: false }
}

/**
 * Names `.swarm` anywhere, or `.git` as a whole name (alone, as a brace alternative, or followed by a
 * wildcard), case-insensitively: `.gitignore` and `.github/` stay readable, `{.git,src}` does not.
 */
function mentionsReserved(text: string): boolean {
  const lower = text.toLowerCase()
  return lower.includes('.swarm') || /(^|[/\\{,!])\.git($|[/\\},*?[])/.test(lower)
}

const GLOB_META = /[*?[\]{}]/

function checkGlob(raw: unknown, what: string): ToolDecision {
  if (raw === undefined) return { allow: true }
  if (typeof raw !== 'string') return deny(`${what} must be a string`)
  if (raw.startsWith('/') || raw.startsWith('~') || /^[A-Za-z]:/.test(raw)) return deny(`${what} ${JSON.stringify(raw)} is absolute`)
  const segments = raw.split(/[/\\]/)
  if (segments.includes('..')) return deny(`${what} ${JSON.stringify(raw)} climbs out of the repository`)
  if (mentionsReserved(raw)) return deny(`${what} ${JSON.stringify(raw)} names .git/ or .swarm/`)
  // A wildcard dot-segment (`.*`, `.s*`, `.[gs]*`) can match a reserved directory without naming it.
  if (segments.some(segment => segment.startsWith('.') && GLOB_META.test(segment))) {
    return deny(`${what} ${JSON.stringify(raw)} has a wildcard dot-directory segment that could match .git/ or .swarm/`)
  }
  return { allow: true }
}

/** A glob that can only match below a literal first directory (`src/**\/*.ts`), never at the root. */
function anchoredBelowRoot(glob: string): boolean {
  const first = glob.split('/')[0] ?? ''
  return glob.includes('/') && first !== '' && !GLOB_META.test(first) && !first.startsWith('!')
}

/**
 * Only Read, Grep and Glob, and only on paths inside the repository and outside .swarm/ and .git/.
 * A Grep over the repository root (no `path`, or the root itself) is the one call that could reach
 * `.swarm/` contents if its `.gitignore` were missing: with no `glob` it is rewritten to exclude
 * both directories; with a glob, that glob must be anchored below a literal top-level directory.
 */
export function checkScoutToolUse(repoRoot: string, toolName: string, input: Record<string, unknown>): ToolDecision {
  switch (toolName) {
    case 'Read':
      return checkPath(repoRoot, input.file_path, 'Read file_path')
    case 'Grep': {
      const path = input.path === undefined ? { allow: true as const, root: true } : checkPath(repoRoot, input.path, 'Grep path')
      if (!path.allow) return path
      const glob = checkGlob(input.glob, 'Grep glob')
      if (!glob.allow) return glob
      if (path.root !== true) return { allow: true }
      if (input.glob === undefined) return { allow: true, updatedInput: { ...input, glob: ROOT_GREP_EXCLUDE_GLOB } }
      if (!anchoredBelowRoot(input.glob as string)) {
        return deny(`Grep glob ${JSON.stringify(input.glob)} at the repository root could match files in .swarm/; pass a path below the root, or a glob that starts with a literal directory`)
      }
      return { allow: true }
    }
    case 'Glob': {
      const path = input.path === undefined ? { allow: true as const } : checkPath(repoRoot, input.path, 'Glob path')
      return path.allow ? checkGlob(input.pattern, 'Glob pattern') : path
    }
    case SCOUT_GIT_INFO_TOOL:
      return { allow: true }
    default:
      return deny(`the scout may use only ${SCOUT_ALLOWED_TOOLS.join(', ')} and git_info; ${JSON.stringify(toolName)} is refused`)
  }
}

/**
 * The scout's one guard, as a PreToolUse hook. `allowedTools` pre-approves Read/Grep/Glob, so a
 * `canUseTool` callback would never be asked about them (the SDK warns
 * CLAUDE_SDK_CAN_USE_TOOL_SHADOWED); the hook sees every call, allowed or not, and denies
 * fail-closed. `tools` holds only the three, and anything else falls to a headless permission
 * check with no one to answer it, so it is refused twice over.
 */
export function makeScoutPreToolUse(repoRoot: string, budget?: ScoutToolBudget): HookCallback {
  return async input => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    const toolInput = typeof input.tool_input === 'object' && input.tool_input !== null ? (input.tool_input as Record<string, unknown>) : {}
    if (budget !== undefined && !budget.admit()) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: SCOUT_FREEZE_MESSAGE } }
    }
    const decision = checkScoutToolUse(repoRoot, input.tool_name, toolInput)
    if (decision.allow) budget?.observe(repoRoot, input.tool_name, toolInput)
    if (decision.allow) {
      return decision.updatedInput === undefined
        ? {}
        : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: decision.updatedInput } }
    }
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } }
  }
}

// ---------------------------------------------------------------------------------------------
// Tool budget (the soft freeze) and what the scout looked at

/**
 * Counts tool calls by the turn that made them (`currentTurn`: the API request id the call came
 * from) and freezes all tools after SCOUT_FREEZE_TOOL_TURNS tool-calling turns or
 * SCOUT_FREEZE_TOOL_CALLS calls. It also keeps what the scout inspected, for a partial report.
 */
export class ScoutToolBudget {
  private readonly turns = new Set<string>()
  calls = 0
  frozen = false
  readonly inspected: string[] = []
  readonly observations: string[] = []

  constructor(private readonly currentTurn: () => string) {}

  get toolTurns(): number {
    return this.turns.size
  }

  /** One tool call: true to let it run, false once the budget is spent (it stays spent). */
  admit(): boolean {
    const turn = this.currentTurn()
    const fresh = !this.turns.has(turn)
    if (this.frozen || this.calls >= SCOUT_FREEZE_TOOL_CALLS || (fresh && this.turns.size >= SCOUT_FREEZE_TOOL_TURNS)) {
      this.frozen = true
      return false
    }
    this.turns.add(turn)
    this.calls++
    return true
  }

  /** Records an allowed call: the file read, or the search / git question asked. */
  observe(repoRoot: string, toolName: string, input: Record<string, unknown>): void {
    const rel = (raw: unknown): string | undefined => {
      if (typeof raw !== 'string' || raw.trim() === '') return undefined
      const abs = isAbsolute(raw) ? resolve(raw) : resolve(repoRoot, raw)
      const path = relative(repoRoot, abs).split(sep).join('/')
      return path === '' || path.startsWith('..') ? undefined : path
    }
    const note = (text: string) => {
      if (!this.observations.includes(text)) this.observations.push(text)
    }
    if (toolName === 'Read') {
      const path = rel(input.file_path)
      if (path !== undefined && !this.inspected.includes(path)) this.inspected.push(path)
    } else if (toolName === 'Grep') {
      note(`searched: grep ${JSON.stringify(String(input.pattern ?? ''))}${typeof input.path === 'string' ? ` in ${rel(input.path) ?? input.path}` : ''}`)
    } else if (toolName === 'Glob') {
      note(`listed: glob ${JSON.stringify(String(input.pattern ?? ''))}${typeof input.path === 'string' ? ` in ${rel(input.path) ?? input.path}` : ''}`)
    } else if (toolName === SCOUT_GIT_INFO_TOOL) {
      note(`checked: git_info ${String(input.action ?? '')}${typeof input.grep === 'string' ? ` grep ${JSON.stringify(input.grep)}` : ''}`)
    }
  }
}

/** The partial report a scout that hit its turn limit (or answered nothing) still hands back. */
export function partialScoutReport(budget: ScoutToolBudget, why: string): ScoutReport | undefined {
  const files = budget.inspected.length
  return normalizeScoutReport({
    answer: `Partial scout report (${why}): the scout inspected ${files} file${files === 1 ? '' : 's'} in ${budget.calls} tool call${budget.calls === 1 ? '' : 's'} before it could write its answer. Treat relevant_files as starting points, not conclusions.`,
    relevant_files: budget.inspected,
    existing_patterns: budget.observations,
    unknowns: [
      'The scout stopped before answering: areas outside relevant_files were not inspected.',
      'Ask scout_repo a narrower question (one module, directory or symbol) to finish.',
    ],
  })
}

// ---------------------------------------------------------------------------------------------
// git_info: bounded, read-only git facts (execFile, never a shell)

function runGit(repoRoot: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      ['--no-pager', '-C', repoRoot, ...args],
      { shell: false, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', env: { ...buildSanitizedWorkerEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', LC_ALL: 'C' } },
      (error, stdout, stderr) => (error === null ? resolvePromise(String(stdout)) : reject(new CswarmError('GIT_FAILED', `git ${args[0] ?? ''} failed: ${String(stderr).trim().slice(0, 200) || messageOf(error)}`))),
    )
  })
}

const capText = (text: string): string => {
  const clean = scrubSecrets(text).replace(/\n{3,}/g, '\n\n').trimEnd()
  return clean.length <= GIT_INFO_MAX_BYTES ? clean : `${clean.slice(0, GIT_INFO_MAX_BYTES)}\n… cut at ${GIT_INFO_MAX_BYTES} chars`
}
const hidesReserved = (line: string) => !/(^|\s|\/)\.swarm(\/|$)/.test(line)

const DEVOPS_SURFACE = /^(?:\.github\/(?:workflows\/[^/]+\.ya?ml|actions\/.+\/action\.ya?ml|dependabot\.ya?ml|CODEOWNERS|(?:PULL_REQUEST_TEMPLATE|pull_request_template)(?:\.md|\/.+)|ISSUE_TEMPLATE\/.+|actionlint\.ya?ml|zizmor\.ya?ml)|CODEOWNERS|docs\/CODEOWNERS|\.?zizmor\.ya?ml|(?:.+\/)?(?:Dockerfile[^/]*|Containerfile[^/]*|[^/]*compose[^/]*\.ya?ml)|Makefile|\.goreleaser[^/]*|scripts\/(?:.+\/)?[^/]*(?:merge|deploy|release)[^/]*)$/

/**
 * One bounded git question: status, branches (development/staging/main flagged), remotes (with
 * their GitHub owner/repo), recent_log (<= 40 commits, optional fixed-string grep), diff_stat, or
 * devops_surface (workflows, actions, CODEOWNERS, dependabot, PR templates, linter configs,
 * container files and merge/deploy/release scripts git tracks). Scrubbed of secrets; <= 6,000 chars.
 */
export async function gitInfo(repoRoot: string, input: { action: GitInfoAction; limit?: number; grep?: string }): Promise<string> {
  const action = input.action
  if (!(GIT_INFO_ACTIONS as readonly string[]).includes(action)) throw new CswarmError('INVALID_ACTION', `git_info action must be status, branches, remotes, recent_log, diff_stat or devops_surface (got ${JSON.stringify(action)})`)
  switch (action) {
    case 'status':
      return capText((await runGit(repoRoot, ['status', '--short', '--branch', '--untracked-files=normal'])).split('\n').filter(hidesReserved).join('\n'))
    case 'branch':
    case 'branches': {
      const current = (await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD')).trim()
      const lines = (await runGit(repoRoot, ['for-each-ref', '--sort=-committerdate', '--count=60', '--format=%(refname:short)\t%(objectname:short)\t%(committerdate:short)\t%(contents:subject)', 'refs/heads', 'refs/remotes']))
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const name = line.split('\t')[0] ?? ''
          const flag = name === current ? '* ' : /(?:^|\/)(?:development|develop|staging|main|master|production|release)$/.test(name) ? '! ' : '  '
          return `${flag}${line}`
        })
      return capText([`current: ${current}  (! marks integration branches: development/staging/main)`, ...lines].join('\n'))
    }
    case 'remotes': {
      const lines = (await runGit(repoRoot, ['remote', '-v'])).split('\n').filter(line => line.endsWith('(fetch)'))
      return capText(lines.map(line => {
        const [name, url] = line.split(/\s+/)
        const slug = url === undefined ? undefined : remoteSlug(url)
        return `${name ?? '?'}\t${url ?? '?'}${slug === undefined ? '' : `\tgithub: ${slug}`}`
      }).join('\n') || '(no remotes)')
    }
    case 'recent_log': {
      const limit = Math.max(1, Math.min(GIT_LOG_MAX, Math.floor(Number(input.limit ?? 20)) || 20))
      const grep = typeof input.grep === 'string' && input.grep.trim() !== '' ? input.grep.trim().slice(0, 200) : undefined
      return capText(await runGit(repoRoot, ['log', `--max-count=${limit}`, '--no-color', '--date=short', '--pretty=format:%h %ad %an %s', ...(grep === undefined ? [] : ['--regexp-ignore-case', '--fixed-strings', `--grep=${grep}`])]))
    }
    case 'diff_stat':
      return capText((await runGit(repoRoot, ['diff', '--stat', '--no-color', 'HEAD'])).split('\n').filter(hidesReserved).join('\n') || '(no changes against HEAD)')
    case 'devops_surface': {
      const files = (await runGit(repoRoot, ['ls-files'])).split('\n').filter(path => DEVOPS_SURFACE.test(path))
      return capText(files.length === 0 ? '(no workflows, actions, CODEOWNERS, container files or release scripts tracked)' : files.slice(0, 200).join('\n'))
    }
  }
}

/** The scout's git_info tool for the in-process MCP server. */
export function scoutGitInfoTool(repoRoot: string): SdkMcpToolDefinition {
  return {
    name: 'git_info',
    description: 'Read-only git facts for this repository: status, branches, remotes (with owner/repo), recent_log (<= 40 commits, optional grep), diff_stat, or devops_surface (workflows, CODEOWNERS, container and release files).',
    inputSchema: { action: z.enum(GIT_INFO_ACTIONS), limit: z.number().int().min(1).max(GIT_LOG_MAX).optional(), grep: z.string().max(200).optional() },
    handler: (async (args: { action: GitInfoAction; limit?: number; grep?: string }) => {
      try {
        return { content: [{ type: 'text', text: await gitInfo(repoRoot, args) }] }
      } catch (error) {
        return { content: [{ type: 'text', text: messageOf(error) }], isError: true }
      }
    }) as unknown as SdkMcpToolDefinition['handler'],
  } as SdkMcpToolDefinition
}

// ---------------------------------------------------------------------------------------------
// Report

function cleanString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim()
  if (text === '') return undefined
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

function cleanList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const text = cleanString(item, maxChars)
    if (text !== undefined && !out.includes(text)) out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

/** The first JSON object in the model's answer: bare, fenced or embedded in prose. */
export function extractJsonObject(text: string): unknown {
  const attempts = [text.trim()]
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fenced?.[1] !== undefined) attempts.push(fenced[1].trim())
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first !== -1 && last > first) attempts.push(text.slice(first, last + 1))
  for (const attempt of attempts) {
    try {
      const value = JSON.parse(attempt) as unknown
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value
    } catch {
      // Try the next shape.
    }
  }
  return undefined
}

function reportChars(report: ScoutReport): number {
  return [report.answer, ...report.relevant_files, ...report.existing_patterns, ...report.unknowns].reduce((sum, text) => sum + text.length, 0)
}

/**
 * Normalizes a raw report: canonical in-repo paths only (invalid ones, and .swarm/, dropped),
 * unknown fields dropped, then trimmed (unknowns, patterns, files, then the answer) until it
 * fits 3,600 chars / 900 tokens. Undefined when no usable answer remains.
 */
export function normalizeScoutReport(raw: unknown): ScoutReport | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const answer = cleanString(record.answer, 1_800)
  if (answer === undefined) return undefined
  const files: string[] = []
  if (Array.isArray(record.relevant_files)) {
    for (const item of record.relevant_files) {
      const parsed = normalizeRepoPath(typeof item === 'string' ? item.trim().replace(/^\.\//, '') : item, { allowLineRange: true, allowGlobs: false })
      if (!parsed.ok) continue
      if (parsed.filePath === '.swarm' || parsed.filePath.startsWith('.swarm/')) continue
      if (!files.includes(parsed.canonicalSpec)) files.push(parsed.canonicalSpec)
      if (files.length >= 20) break
    }
  }
  const report: ScoutReport = {
    answer,
    relevant_files: files,
    existing_patterns: cleanList(record.existing_patterns, 10, 200),
    unknowns: cleanList(record.unknowns, 8, 200),
  }
  while (reportChars(report) > SCOUT_REPORT_MAX_CHARS) {
    if (report.unknowns.length > 0) report.unknowns.pop()
    else if (report.existing_patterns.length > 0) report.existing_patterns.pop()
    else if (report.relevant_files.length > 0) report.relevant_files.pop()
    else {
      report.answer = cleanString(report.answer, SCOUT_REPORT_MAX_CHARS) ?? report.answer.slice(0, SCOUT_REPORT_MAX_CHARS)
      break
    }
  }
  return validateScoutReport(report).ok ? report : undefined
}

// ---------------------------------------------------------------------------------------------
// Run

export type ScoutOptions = {
  repoRoot: string
  question: string
  hints?: string[]
  scoutRunId?: string
  wave?: number
  signal?: AbortSignal
  sdkQueryFn?: SdkQueryFn
  /** For offline tests: how git_info becomes an MCP server. Defaults to the SDK's createSdkMcpServer. */
  mcpServerFactory?: (name: string, tools: SdkMcpToolDefinition[]) => McpServerConfig | Promise<McpServerConfig>
  policyPath?: string
  now?: () => Date
  /** For offline tests: the clock of the scout's deadline and idle window (runtime/agent-activity). */
  activityClock?: ActivityClock
  /** v0.2 (#19): the TRANSIENT retry (429, 529, overloaded, network); absent, MODEL_TRANSIENT_RETRY on the system clock. */
  retry?: { policy?: RetryPolicy; clock?: ActivityClock; random?: () => number }
}

export type ScoutFailureCode = 'SCOUT_HARD_CAPPED' | 'SCOUT_ABORTED' | 'SCOUT_FAILED' | 'SCOUT_INVALID_REPORT'

/** `attempts` (v0.2, #19): set when a TRANSIENT failure was retried; `retriesExhausted` when every attempt failed so. */
export type ScoutResult = (
  | { ok: true; report: ScoutReport; partial?: true; ledgerEntry: AgentTokenLedgerEntry; ledgerRecorded: boolean; ledgerError?: string }
  | { ok: false; code: ScoutFailureCode; message: string; ledgerEntry: AgentTokenLedgerEntry; ledgerRecorded: boolean; ledgerError?: string }
) & { attempts?: number; retriesExhausted?: true }

type Usage = { input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; output_tokens?: unknown }

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

/** Live per-request usage, keyed by API message id so stream events and assistant frames count once. */
class LiveUsage {
  private readonly requests = new Map<string, LedgerTokenCounts>()
  peak = 0

  /** Records a request's usage; returns its step context (input + cache read + cache creation). */
  record(id: string, usage: Usage, outputOnly = false): number {
    const current = this.requests.get(id) ?? zeroTokenCounts()
    if (!outputOnly) {
      current.fresh_input_tokens = Math.max(current.fresh_input_tokens, num(usage.input_tokens))
      current.cache_read_input_tokens = Math.max(current.cache_read_input_tokens, num(usage.cache_read_input_tokens))
      current.cache_creation_input_tokens = Math.max(current.cache_creation_input_tokens, num(usage.cache_creation_input_tokens))
    }
    current.output_tokens = Math.max(current.output_tokens, num(usage.output_tokens))
    this.requests.set(id, current)
    const step = current.fresh_input_tokens + current.cache_read_input_tokens + current.cache_creation_input_tokens
    this.peak = Math.max(this.peak, step)
    return step
  }

  get turns(): number {
    return this.requests.size
  }

  /** The request a usage-only delta belongs to: the latest one started. */
  get lastId(): string | undefined {
    return [...this.requests.keys()].pop()
  }

  totals(): LedgerTokenCounts {
    let totals = zeroTokenCounts()
    for (const counts of this.requests.values()) {
      totals = {
        fresh_input_tokens: totals.fresh_input_tokens + counts.fresh_input_tokens,
        cache_read_input_tokens: totals.cache_read_input_tokens + counts.cache_read_input_tokens,
        cache_creation_input_tokens: totals.cache_creation_input_tokens + counts.cache_creation_input_tokens,
        output_tokens: totals.output_tokens + counts.output_tokens,
      }
    }
    return totals
  }
}

function buildPrompt(question: string, hints: readonly string[], maxTurns: number): string {
  return [
    'You are a read-only repository scout: local repository files and git history only (no internet, no GitHub API, no shell).',
    `Answer the question below with Read, Grep, Glob and git_info (status, branches, remotes, recent_log, diff_stat, devops_surface), in at most ${maxTurns} turns.`,
    'Start broad (Glob the top-level layout, git_info devops_surface for CI/CD), then read only the files that answer the question; batch independent calls in one turn.',
    'Leave .swarm/ and .git/ alone. If a tool answers that the tool budget is reached, answer at once from what you have.',
    'Reply with only one JSON object (no prose, no code fence) of this shape:',
    '{"answer": "<answer>", "relevant_files": ["<repo-relative path or path:start-end>"], "existing_patterns": ["<pattern>"], "unknowns": ["<open point or area you did not inspect>"]}',
    'Keep the whole object under 3,600 characters (about 900 tokens); multi-module repos may use all of it.',
    '',
    `Question: ${question}`,
    ...(hints.length === 0 ? [] : ['Hints:', ...hints.map(hint => `- ${hint}`)]),
  ].join('\n')
}

function newScoutRunId(): string {
  return `scout-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
}

/**
 * v0.2 (#19): a scout that failed on a TRANSIENT model error (429, 529, overloaded, network) runs
 * again under the same run id after a backoff; each failed attempt keeps its ledger row as
 * `<id>-tryN`. Exhausted, the last SCOUT_FAILED comes back with `retriesExhausted`.
 */
export async function runScout(options: ScoutOptions): Promise<ScoutResult> {
  const scoutRunId = options.scoutRunId ?? newScoutRunId()
  const retry = options.retry ?? {}
  const run = await runWithTransientRetry(() => runScoutOnce({ ...options, scoutRunId }), {
    key: scoutRunId,
    failureOf: result => (!result.ok && result.code === 'SCOUT_FAILED' ? { ...classify(result.message), message: result.message } : undefined),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(retry.policy === undefined ? {} : { policy: retry.policy }),
    ...(retry.clock === undefined ? {} : { clock: retry.clock }),
    ...(retry.random === undefined ? {} : { random: retry.random }),
    onRetry: async previous => {
      if (previous.value === undefined || !previous.value.ledgerRecorded) return
      const suffix = `-try${previous.attempt}`
      await upsertLedgerEntry(resolveRepoRoot(options.repoRoot), { ...previous.value.ledgerEntry, agent_run_id: `${scoutRunId.slice(0, 64 - suffix.length)}${suffix}` })
    },
  })
  if (run.attempts <= 1 && !run.exhausted) return run.value
  return { ...run.value, attempts: run.attempts, ...(run.exhausted ? { retriesExhausted: true as const } : {}) }
}

async function runScoutOnce(options: ScoutOptions): Promise<ScoutResult> {
  const repoRoot = resolveRepoRoot(options.repoRoot)
  const { policy } = loadPolicy(options.policyPath)
  const scout = policy.scout
  if (scout.model !== SCOUT_MODEL || scout.thinking !== SCOUT_EFFORT) {
    throw new CswarmError('POLICY_PIN_VIOLATION', `budget-policy.json pins the scout to ${scout.model}/${scout.thinking}; it must be ${SCOUT_MODEL}/${SCOUT_EFFORT}`)
  }
  const question = typeof options.question === 'string' ? options.question.trim() : ''
  if (question === '') throw new CswarmError('INVALID_QUESTION', 'the scout needs a non-empty question')
  if (question.length > SCOUT_QUESTION_MAX_CHARS) {
    throw new CswarmError('INVALID_QUESTION', `the question is ${question.length} chars; the limit is ${SCOUT_QUESTION_MAX_CHARS}`)
  }
  const hints = cleanList(options.hints ?? [], MAX_HINTS, HINT_MAX_CHARS)
  const scoutRunId = options.scoutRunId ?? newScoutRunId()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(scoutRunId)) throw new CswarmError('INVALID_RUN_ID', `${JSON.stringify(scoutRunId)} is not a valid agent run id`)
  const wave = options.wave ?? 0
  if (!Number.isSafeInteger(wave) || wave < 0) throw new CswarmError('USAGE', `wave must be a non-negative integer, got ${wave}`)

  const now = options.now ?? (() => new Date())
  const startedAt = now().toISOString()
  const hardCap = scout.hardCap
  const maxTurns = Math.max(scout.maxTurns, SCOUT_MAX_TURNS)
  const abortController = new AbortController()
  const onOuterAbort = (): void => abortController.abort()
  if (options.signal?.aborted === true) abortController.abort()
  else options.signal?.addEventListener('abort', onOuterAbort, { once: true })

  const live = new LiveUsage()
  const budget = new ScoutToolBudget(() => live.lastId ?? 'turn-0')
  let gitServer: McpServerConfig | undefined
  try {
    const factory = options.mcpServerFactory ?? (async (name: string, list: SdkMcpToolDefinition[]) => (await import('@anthropic-ai/claude-agent-sdk')).createSdkMcpServer({ name, version: '1.0.0', tools: list }))
    gitServer = await factory(SCOUT_MCP_SERVER, [scoutGitInfoTool(repoRoot)])
  } catch {
    // Without the in-process server the scout still has Read, Grep and Glob.
    gitServer = undefined
  }
  const sdkOptions: Options = {
    model: SCOUT_MODEL,
    effort: SCOUT_EFFORT,
    maxTurns,
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    includePartialMessages: true,
    cwd: repoRoot,
    env: buildSanitizedWorkerEnv(),
    abortController,
    tools: [...SCOUT_ALLOWED_TOOLS],
    allowedTools: [...SCOUT_ALLOWED_TOOLS, ...(gitServer === undefined ? [] : [SCOUT_GIT_INFO_TOOL])],
    disallowedTools: [...SCOUT_DISALLOWED_TOOLS],
    ...(gitServer === undefined ? {} : { mcpServers: { [SCOUT_MCP_SERVER]: gitServer } }),
    hooks: { PreToolUse: [{ hooks: [makeScoutPreToolUse(repoRoot, budget)] }] },
  }

  let capReason: string | undefined
  let failure: string | undefined
  let turnLimited = false
  let resultMessage: Record<string, unknown> | undefined

  // Pre-spawn: with a board on disk, the scout's ACTIVE row (0 tokens) lands before the SDK starts,
  // so a supervisor killed mid-scout leaves a row that abort / orphan cleanup can close.
  if (boardExists(repoRoot)) {
    const title = cleanString(`Scout: ${question.replace(/\s+/g, ' ')}`, TASK_TITLE_MAX_CHARS) ?? 'Scout'
    const active: AgentTokenLedgerEntry = {
      agent_run_id: scoutRunId,
      role: 'scout',
      wave,
      task_title: title,
      tier: 'scout',
      primary_model: SCOUT_MODEL,
      turns_completed: 0,
      max_turns: maxTurns,
      peak_step_context_tokens: 0,
      soft_cap: hardCap,
      hard_cap: hardCap,
      cap_status: 'OK',
      ...zeroTokenCounts(),
      total_tokens: 0,
      accounting_source: 'LIVE_STREAM_ESTIMATE',
      lifecycle_status: 'ACTIVE',
      started_at: startedAt,
    }
    try {
      await upsertLedgerEntry(repoRoot, active)
    } catch {
      // The final row is recorded (or its error reported) after the run either way.
    }
  }

  const queryFn: SdkQueryFn = options.sdkQueryFn ?? (await import('@anthropic-ai/claude-agent-sdk')).query
  // v0.2 (#18): the scout is an agent activity. Past its deadline or idle window the query is aborted
  // and the stream abandoned; the run ends SCOUT_ABORTED with its PARTIAL_ON_ABORT record.
  const activity = await runAgentActivity({ key: scoutRunId, ...SCOUT_ACTIVITY_LIMITS, ...(options.activityClock === undefined ? {} : { clock: options.activityClock }) }, async ctx => {
    const onStop = (): void => abortController.abort(ctx.signal.reason)
    ctx.signal.addEventListener('abort', onStop, { once: true })
    try {
      const stream = queryFn({ prompt: buildPrompt(question, hints, maxTurns), options: sdkOptions })
      for await (const raw of untilAborted(stream as AsyncIterable<unknown>, abortController.signal)) {
        ctx.heartbeat()
        if (abortController.signal.aborted) break
        const message = raw as Record<string, unknown>
        let step: number | undefined
        if (message.type === 'stream_event' && message.parent_tool_use_id == null) {
          const event = message.event as Record<string, unknown> | undefined
          if (event?.type === 'message_start') {
            const msg = event.message as { id?: unknown; usage?: Usage } | undefined
            step = live.record(String(msg?.id ?? `req-${live.turns + 1}`), msg?.usage ?? {})
          } else if (event?.type === 'message_delta') {
            const usage = (event.usage ?? {}) as Usage
            const lastId = live.lastId
            if (lastId !== undefined) step = live.record(lastId, usage, usage.input_tokens === undefined)
          }
        } else if (message.type === 'assistant' && message.parent_tool_use_id == null) {
          const msg = message.message as { id?: unknown; usage?: Usage } | undefined
          if (msg?.usage !== undefined) step = live.record(String(msg.id ?? `req-${live.turns + 1}`), msg.usage)
        } else if (message.type === 'result') {
          resultMessage = message
        }
        if (step !== undefined && step > hardCap) {
          capReason = `a request reached ${step} context tokens, over the scout hard cap of ${hardCap}`
        } else if (live.turns > maxTurns) {
          capReason = `the scout started turn ${live.turns}; it may take ${maxTurns}`
        }
        if (capReason !== undefined) {
          abortController.abort()
          break
        }
      }
    } catch (error) {
      if (!abortController.signal.aborted) {
        // The SDK throws "Reached maximum number of turns (N)" at its turn limit: not a failure of the scout's work.
        if (/maximum number of turns|max(?:imum)?[_ ]turns/i.test(messageOf(error))) turnLimited = true
        else failure = messageOf(error)
      }
    } finally {
      options.signal?.removeEventListener('abort', onOuterAbort)
      ctx.signal.removeEventListener('abort', onStop)
    }
  })
  const stopped = activity.stopped

  const finishedAt = (() => {
    const at = now().toISOString()
    return Date.parse(at) < Date.parse(startedAt) ? startedAt : at
  })()
  const title = cleanString(`Scout: ${question.replace(/\s+/g, ' ')}`, TASK_TITLE_MAX_CHARS) ?? 'Scout'
  const entryOf = (
    counts: LedgerTokenCounts,
    auxiliary: Record<string, LedgerTokenCounts>,
    source: AgentTokenLedgerEntry['accounting_source'],
    lifecycle: AgentTokenLedgerEntry['lifecycle_status'],
    turns: number,
  ): AgentTokenLedgerEntry => ({
    agent_run_id: scoutRunId,
    role: 'scout',
    wave,
    task_title: title,
    tier: 'scout',
    primary_model: SCOUT_MODEL,
    turns_completed: Math.min(turns, maxTurns),
    max_turns: maxTurns,
    peak_step_context_tokens: live.peak,
    // The scout has a hard cap only: soft == hard (no WRAP_UP band).
    soft_cap: hardCap,
    hard_cap: hardCap,
    cap_status: deriveCapStatus('scout', live.peak, hardCap, hardCap),
    ...counts,
    total_tokens: sumTokenCounts(counts),
    ...(Object.keys(auxiliary).length === 0 ? {} : { auxiliary_by_model: auxiliary }),
    accounting_source: source,
    lifecycle_status: lifecycle,
    started_at: startedAt,
    finished_at: finishedAt,
  })

  const record = async (entry: AgentTokenLedgerEntry): Promise<{ ledgerRecorded: boolean; ledgerError?: string }> => {
    const check = validateAgentTokenLedgerEntry(entry)
    if (!check.ok) throw new CswarmError('INTERNAL_ERROR', 'the scout built an invalid ledger entry', check.errors)
    if (!boardExists(repoRoot)) return { ledgerRecorded: false }
    try {
      await upsertLedgerEntry(repoRoot, entry)
      return { ledgerRecorded: true }
    } catch (error) {
      return { ledgerRecorded: false, ledgerError: messageOf(error) }
    }
  }

  // v0.1.16: a run that hit its turn limit hands back what it inspected, never SCOUT_FAILED.
  if (turnLimited && capReason === undefined && failure === undefined && (resultMessage === undefined || resultMessage.subtype !== 'success')) {
    const partial = partialScoutReport(budget, `turn limit of ${maxTurns} reached`)
    if (partial !== undefined) {
      const modelUsage = (resultMessage?.modelUsage ?? {}) as Record<string, SdkModelUsage>
      const reconciled = resultMessage !== undefined && Object.keys(modelUsage).length > 0 ? ledgerCountsFromModelUsage(modelUsage, SCOUT_MODEL) : undefined
      const ledgerEntry = reconciled === undefined
        ? entryOf(live.totals(), {}, 'PARTIAL_ON_ABORT', 'HARD_CAPPED', live.turns)
        : entryOf(reconciled.totals, reconciled.auxiliaryByModel, 'RECONCILED_MODEL_USAGE', 'HARD_CAPPED', num(resultMessage?.num_turns) || live.turns)
      return { ok: true, report: partial, partial: true, ledgerEntry, ...(await record(ledgerEntry)) }
    }
  }

  // A cap breach or an abort keeps the last streamed totals.
  if (capReason !== undefined || failure !== undefined || resultMessage === undefined) {
    const lifecycle = capReason !== undefined ? 'HARD_CAPPED' : failure !== undefined || !abortController.signal.aborted ? 'FAILED' : 'ABORTED'
    const code: ScoutFailureCode = capReason !== undefined ? 'SCOUT_HARD_CAPPED' : lifecycle === 'ABORTED' ? 'SCOUT_ABORTED' : 'SCOUT_FAILED'
    const ledgerEntry = entryOf(live.totals(), {}, 'PARTIAL_ON_ABORT', lifecycle, live.turns)
    const message = capReason ?? failure ?? (lifecycle === 'ABORTED' ? (stopped === undefined ? 'the scout was aborted' : stopText(stopped)) : 'the scout ended without a result')
    return { ok: false, code, message, ledgerEntry, ...(await record(ledgerEntry)) }
  }

  // Reconcile against modelUsage over every model key (auxiliary calls included).
  const modelUsage = (resultMessage.modelUsage ?? {}) as Record<string, SdkModelUsage>
  const reconciled = Object.keys(modelUsage).length > 0 ? ledgerCountsFromModelUsage(modelUsage, SCOUT_MODEL) : { totals: live.totals(), auxiliaryByModel: {} }
  const turns = num(resultMessage.num_turns) || live.turns
  const resultOk = resultMessage.subtype === 'success' && resultMessage.is_error !== true
  const text = typeof resultMessage.result === 'string' ? resultMessage.result : ''
  const report = resultOk ? normalizeScoutReport(resultMessage.structured_output ?? extractJsonObject(text)) : undefined
  // v0.1.16: the turn limit (error_max_turns) or an empty answer: a partial report from what was inspected.
  const maxTurnsHit = resultMessage.subtype === 'error_max_turns'
  if (report === undefined && (maxTurnsHit || (resultOk && text.trim() === '' && resultMessage.structured_output === undefined))) {
    const partial = partialScoutReport(budget, maxTurnsHit ? `turn limit of ${maxTurns} reached` : 'no final answer')
    if (partial !== undefined) {
      const ledgerEntry = entryOf(reconciled.totals, reconciled.auxiliaryByModel, 'RECONCILED_MODEL_USAGE', maxTurnsHit ? 'HARD_CAPPED' : 'RETIRED', turns)
      return { ok: true, report: partial, partial: true, ledgerEntry, ...(await record(ledgerEntry)) }
    }
  }
  if (report === undefined) {
    const ledgerEntry = entryOf(reconciled.totals, reconciled.auxiliaryByModel, 'RECONCILED_MODEL_USAGE', 'FAILED', turns)
    // v0.2 (#19): an API error the CLI gave up on (429, 529, overloaded) is named, so the run is retried.
    const apiError = !resultOk && text !== '' && classify(text).class === ErrorClass.TRANSIENT ? `: ${text.replace(/\s+/g, ' ').slice(0, 300)}` : ''
    const message = resultOk ? 'the scout answered without a usable ScoutReport JSON object' : `the scout run ended with ${String(resultMessage.subtype)}${apiError}`
    return { ok: false, code: resultOk ? 'SCOUT_INVALID_REPORT' : 'SCOUT_FAILED', message, ledgerEntry, ...(await record(ledgerEntry)) }
  }
  const ledgerEntry = entryOf(reconciled.totals, reconciled.auxiliaryByModel, 'RECONCILED_MODEL_USAGE', 'DONE', turns)
  return { ok: true, report, ledgerEntry, ...(await record(ledgerEntry)) }
}
