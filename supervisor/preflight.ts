// The Pre-Proposal Readiness Gate's disk rules ($0, shell: false, well under 100 ms): every file is
// an existing file or a valid greenfield target, every verify command's executable, package script
// and script file exist, and an untracked root .env is noted. The text rules live in
// shared/preflight.ts (the Mod runs those too, before it spawns anything).
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, isAbsolute, join, posix } from 'node:path'

import { UNTRACKED_ENV_NOTE, formatPreflightAdvisory, preflightAdvisories, preflightPlanOf, preflightText } from '../shared/preflight'
import { estimateTokensOfBytes } from '../shared/edit-slices'
import { UNSLICEABLE_FILE_TOKENS, buildSymbolMap, formatSymbolMap, needsSliceMap, unsliceableReason } from '../shared/symbol-index'
import type { PreflightFailure, PreflightPlan } from '../shared/preflight'
import { runGhReadJson } from './gh-read'
import type { GhExec } from './gh-read'
import { discoverRepoProfile } from './repo-profile'
import { scrubSecrets } from './scrub'
import { wholeCodePoints } from './circuit-breaker'
import { CswarmError, git, resolveRepoRoot } from './support'
import { ORCHESTRATOR_MISSION_CONTEXT_MIN_CHARS, cutExplicit } from './prompts'
import { readVerifyLedger, verifyCover, verifyStatus } from './verify-ledger'
import { recordAdvisories } from './advisory-stats'
import { readEventLog } from './kernel/log'
import { MILESTONE_CREATED_KIND } from './kernel/project'

export type PreflightSummary = {
  /** Listed files that exist on disk. */
  existing: string[]
  /** Listed files the mission will create (their directory exists, or a sibling creates it). */
  greenfield: string[]
  /** Listed files that neither exist nor have a valid place to be created. */
  missing: string[]
  /** One-line notes for the receipt and the Plan Preview (the untracked .env). */
  notes: string[]
  /** What Main Chat said it probed, as given (one line). */
  env_verified?: string
  /** The hydrated cross-tier context the orchestrator reads on turn 1 (tickets and spec_file). */
  context?: { path: string; tickets: number[]; bytes: number }
  /** v0.1.16: the $0 file index the orchestrator reads on turn 1 (files indexed, NO RULE and STALE counts). */
  file_index?: { path: string; files: number; bytes: number; no_rule: number; stale: number }
}

export type PreflightResult = { ok: boolean; failures: PreflightFailure[]; summary: PreflightSummary }

/** Directories a repo keeps its own executables in. */
const REPO_BIN_DIRS = ['node_modules/.bin', 'vendor/bin', '.venv/bin'] as const

/** Shell words a verify command may start with that are not files on PATH. */
const SHELL_BUILTINS = new Set(['cd', 'export', 'set', 'true', 'false', 'test', '[', 'echo', 'exit', 'source', '.', 'env', 'command', 'exec', 'printf', ':'])

/** Interpreters whose first non-flag argument is the script they run. */
const INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash', 'node', 'python', 'python3', 'php', 'ruby', 'perl', 'tsx', 'ts-node', 'bun', 'deno'])

/** Subcommands of each package manager that are not package scripts. */
const PM_BUILTINS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(['install', 'i', 'add', 'remove', 'rm', 'update', 'up', 'exec', 'dlx', 'why', 'list', 'ls', 'store', 'create', 'publish', 'pack', 'audit', 'outdated', 'link', 'unlink', 'prune', 'rebuild', 'config', 'env', 'setup', 'import', 'fetch', 'patch', 'patch-commit', 'deploy', 'licenses', 'root', 'bin', 'init', 'install-test', 'it', 'ci']),
  yarn: new Set(['install', 'add', 'remove', 'upgrade', 'up', 'why', 'info', 'init', 'dlx', 'exec', 'workspace', 'workspaces', 'global', 'cache', 'config', 'bin', 'create', 'node', 'pack', 'publish', 'version', 'link', 'unlink', 'audit', 'outdated', 'list', 'licenses', 'set', 'plugin', 'constraints', 'npm', 'explain', 'dedupe', 'import', 'policies', 'tag', 'team', 'owner', 'login', 'logout', 'generate-lock-entry', 'autoclean', 'check', 'help']),
  composer: new Set(['install', 'i', 'update', 'u', 'upgrade', 'require', 'r', 'remove', 'rm', 'dump-autoload', 'dumpautoload', 'validate', 'show', 'info', 'outdated', 'why', 'depends', 'prohibits', 'why-not', 'diagnose', 'self-update', 'selfupdate', 'config', 'create-project', 'global', 'init', 'search', 'status', 'suggests', 'fund', 'licenses', 'list', 'help', 'about', 'archive', 'audit', 'browse', 'home', 'check-platform-reqs', 'clear-cache', 'clearcache', 'exec', 'reinstall', 'bump']),
}

/** Flags that point a package manager at another package (its scripts are not the root's). */
const ELSEWHERE_FLAGS = /^(?:-w|--workspace(?:=.*)?|--workspaces|-ws|--prefix(?:=.*)?|-C|--dir(?:=.*)?|--filter(?:=.*)?|-F|--cwd(?:=.*)?|-d|--working-dir(?:=.*)?|-r|--recursive)$/

function isFile(abs: string): boolean {
  try {
    return statSync(abs).isFile()
  } catch {
    return false
  }
}

function isDir(abs: string): boolean {
  try {
    return statSync(abs).isDirectory()
  } catch {
    return false
  }
}

function exists(abs: string): boolean {
  try {
    lstatSync(abs)
    return true
  } catch {
    return false
  }
}

function isExecutable(abs: string): boolean {
  try {
    accessSync(abs, constants.X_OK)
    return statSync(abs).isFile()
  } catch {
    return false
  }
}

/** Quote-aware split into words, the way `shell: false` argv would see them (no expansion). */
export function splitWords(cmd: string): string[] {
  const words: string[] = []
  let word = ''
  let quoteChar: '"' | "'" | null = null
  let any = false
  for (let index = 0; index < cmd.length; index += 1) {
    const ch = cmd[index] as string
    if (quoteChar !== null) {
      if (ch === quoteChar) quoteChar = null
      else if (ch === '\\' && quoteChar === '"' && index + 1 < cmd.length) word += cmd[++index]
      else word += ch
    } else if (ch === '"' || ch === "'") {
      quoteChar = ch
      any = true
    } else if (ch === '\\' && index + 1 < cmd.length) {
      word += cmd[++index]
      any = true
    } else if (/\s/.test(ch)) {
      if (any || word !== '') words.push(word)
      word = ''
      any = false
    } else {
      word += ch
    }
  }
  if (any || word !== '') words.push(word)
  return words
}

/** A command line split at `&&`, `||`, `;` and `|` (outside quotes), each part as words. */
export function commandSegments(cmd: string): string[][] {
  const parts: string[] = []
  let current = ''
  let quoteChar: string | null = null
  for (let index = 0; index < cmd.length; index += 1) {
    const ch = cmd[index] as string
    if (quoteChar !== null) {
      current += ch
      if (ch === quoteChar) quoteChar = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '|' || (ch === '&' && cmd[index + 1] === '&')) {
      parts.push(current)
      current = ''
      if ((ch === '&' || ch === '|') && cmd[index + 1] === ch) index += 1
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts.map(splitWords).filter(words => words.length > 0)
}

function scriptsOf(abs: string): Set<string> | null {
  try {
    const json = JSON.parse(readFileSync(abs, 'utf8')) as { scripts?: unknown }
    return new Set(typeof json.scripts === 'object' && json.scripts !== null ? Object.keys(json.scripts) : [])
  } catch {
    return null
  }
}

type VerifyContext = { repoRoot: string; created: ReadonlySet<string>; pathDirs: readonly string[] }

/** A repo-relative path that exists on disk, or that this mission creates. */
function repoPathOk(ctx: VerifyContext, cwd: string, rel: string): boolean {
  const joined = posix.normalize(posix.join(cwd, rel.replace(/^\.\//, '')))
  if (ctx.created.has(joined)) return true
  return exists(join(ctx.repoRoot, ...joined.split('/')))
}

function onPath(ctx: VerifyContext, cwd: string, exe: string): boolean {
  const roots = new Set([cwd, ''])
  for (const root of roots) {
    for (const dir of REPO_BIN_DIRS) {
      if (isExecutable(join(ctx.repoRoot, ...root.split('/').filter(Boolean), ...dir.split('/'), exe))) return true
    }
  }
  return ctx.pathDirs.some(dir => dir !== '' && isExecutable(join(dir, exe)))
}

/** The package script a package-manager command runs, if it names one in the root package. */
function packageScript(words: readonly string[]): { manager: 'npm' | 'pnpm' | 'yarn' | 'composer'; name: string } | null {
  const [exe, ...args] = words
  if (exe !== 'npm' && exe !== 'pnpm' && exe !== 'yarn' && exe !== 'composer') return null
  if (args.some(arg => ELSEWHERE_FLAGS.test(arg))) return null
  const positional = args.filter(arg => !arg.startsWith('-'))
  const [first, second] = positional
  if (first === undefined) return null
  if (exe === 'npm') {
    if (first === 'run' || first === 'run-script' || first === 'rum' || first === 'urn') return second === undefined ? null : { manager: 'npm', name: second }
    if (first === 'test' || first === 't' || first === 'tst') return { manager: 'npm', name: 'test' }
    if (first === 'start') return { manager: 'npm', name: 'start' }
    return null
  }
  if (exe === 'composer') {
    if (first === 'run-script' || first === 'run') return second === undefined ? null : { manager: 'composer', name: second }
    return PM_BUILTINS.composer?.has(first) === true ? null : { manager: 'composer', name: first }
  }
  if (first === 'run') return second === undefined ? null : { manager: exe, name: second }
  if (first === 'test' || first === 't') return { manager: exe, name: 'test' }
  return PM_BUILTINS[exe]?.has(first) === true ? null : { manager: exe, name: first }
}

/** What is wrong with one verify command, if anything (one line each). */
export function verifyProblems(ctx: VerifyContext, cmd: string, index: number): string[] {
  const problems: string[] = []
  const where = `verify[${index}] ${JSON.stringify(cmd)}`
  let cwd = ''
  for (const segment of commandSegments(cmd)) {
    // Leading `NAME=value` assignments set the environment; the command starts after them.
    const firstWord = segment.findIndex(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
    const words = firstWord < 0 ? [] : segment.slice(firstWord)
    const [exe, ...args] = words
    if (exe === undefined || exe === '') continue
    if (exe === 'cd') {
      const target = args[0]
      if (target === undefined || isAbsolute(target) || !isDir(join(ctx.repoRoot, ...posix.join(cwd, target).split('/')))) {
        problems.push(`${where}: cd ${JSON.stringify(target ?? '')} is not a directory of this repository`)
        return problems
      }
      cwd = posix.normalize(posix.join(cwd, target))
      if (cwd === '.') cwd = ''
      continue
    }
    if (SHELL_BUILTINS.has(exe)) continue
    if (exe.includes('/')) {
      if (isAbsolute(exe)) {
        if (!isExecutable(exe)) problems.push(`${where}: ${exe} is not an executable file`)
      } else if (!repoPathOk(ctx, cwd, exe)) {
        problems.push(`${where}: ${exe} does not exist in the repository`)
      }
      continue
    }
    if (!onPath(ctx, cwd, exe)) {
      problems.push(`${where}: ${exe} is not on PATH or in ${REPO_BIN_DIRS.join(', ')}`)
      continue
    }
    if (INTERPRETERS.has(exe)) {
      const script = args.find(arg => !arg.startsWith('-'))
      // `node -e`, `python -m`, `php -r`: the code is inline, not a file.
      const inline = args.some(arg => arg === '-e' || arg === '-c' || arg === '-m' || arg === '-r' || arg === '--eval' || arg === '-p')
      if (!inline && script !== undefined && !(exe === 'deno' && script === 'run') && /[/.]/.test(script) && !repoPathOk(ctx, cwd, script)) {
        problems.push(`${where}: ${script} does not exist in the repository`)
      }
      continue
    }
    const named = packageScript(words)
    if (named !== null) {
      const file = named.manager === 'composer' ? 'composer.json' : 'package.json'
      const scripts = scriptsOf(join(ctx.repoRoot, ...cwd.split('/').filter(Boolean), file))
      const at = cwd === '' ? file : `${cwd}/${file}`
      if (scripts === null) problems.push(`${where}: ${at} is missing or unreadable, so script "${named.name}" cannot run`)
      else if (!scripts.has(named.name)) problems.push(`${where}: ${at} has no "${named.name}" script${scripts.size > 0 ? ` (scripts: ${[...scripts].slice(0, 8).join(', ')})` : ''}`)
    }
  }
  return problems
}

/** A root .env the worktrees will not have: present on disk, not tracked by git. */
export function untrackedRootEnv(repoRoot: string): boolean {
  if (!isFile(join(repoRoot, '.env'))) return false
  try {
    const tracked = git(repoRoot, ['ls-files', '--', '.env'])
    return tracked.status === 0 && tracked.stdout.toString('utf8').trim() === ''
  } catch {
    return false
  }
}

/**
 * Each listed file: an existing file (good), a directory (refused), or a new file whose directory
 * exists, or whose new directory sits under an existing non-root directory, or that another listed
 * file shares (greenfield). Anything else is a typo or a guess (missing).
 */
function classifyFiles(repoRoot: string, files: readonly string[]): { summary: Pick<PreflightSummary, 'existing' | 'greenfield' | 'missing'>; problems: string[] } {
  const existing: string[] = []
  const greenfield: string[] = []
  const missing: string[] = []
  const problems: string[] = []
  const clean = files.map(file => file.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, ''))
  clean.forEach((file, index) => {
    if (file === '' || /[*?[\]]|\.\.\.|…/.test(file) || file.endsWith('/')) return // reported by the text rules
    const abs = join(repoRoot, ...file.split('/'))
    if (isDir(abs)) {
      problems.push(`files[${index}] ${JSON.stringify(files[index])} is a directory; list the files in it the workers will edit`)
      return
    }
    if (exists(abs)) {
      existing.push(file)
      return
    }
    const parent = posix.dirname(file)
    if (parent === '.' || isDir(join(repoRoot, ...parent.split('/')))) {
      greenfield.push(file)
      return
    }
    // The nearest existing ancestor of a new directory.
    let ancestor = parent
    while (ancestor !== '.' && !exists(join(repoRoot, ...ancestor.split('/')))) ancestor = posix.dirname(ancestor)
    const ancestorIsDir = ancestor === '.' || isDir(join(repoRoot, ...ancestor.split('/')))
    const newTop = parent.split('/').slice(0, ancestor === '.' ? 1 : ancestor.split('/').length + 1).join('/')
    const shared = clean.some((other, at) => at !== index && (other === newTop || other.startsWith(`${newTop}/`)))
    if (ancestorIsDir && (ancestor !== '.' || shared)) {
      greenfield.push(file)
      return
    }
    missing.push(file)
    problems.push(
      ancestorIsDir
        ? `files[${index}] ${JSON.stringify(files[index])} does not exist and its directory ${parent}/ does not either (a typo? inspect the tree, or list the other files of the new ${newTop}/ too)`
        : `files[${index}] ${JSON.stringify(files[index])} goes through ${ancestor}, which is not a directory`,
    )
  })
  return { summary: { existing, greenfield, missing }, problems }
}

/**
 * The whole gate over a plan (flat, legacy `{ mission }` or a bare MissionPacket): the text rules,
 * then the files, the verify commands and the .env note. `extras` carries env_verified and
 * allow_large_scope when they travel apart from the packet (the Mod sends the packet it built).
 */
export function preflightMission(repo: string, input: unknown, extras: PreflightExtras = {}, pathEnv: string = process.env.PATH ?? ''): PreflightResult {
  const repoRoot = resolveRepoRoot(repo)
  const base = preflightPlanOf(input)
  const plan: PreflightPlan = {
    ...base,
    tickets: [...new Set([...base.tickets, ...(extras.tickets ?? []).filter(n => Number.isSafeInteger(n) && n > 0)])].sort((a, b) => a - b),
    ...(extras.env_verified === undefined ? {} : { envVerified: extras.env_verified }),
    ...(extras.allow_large_scope === true ? { allowLargeScope: true } : {}),
  }
  const failures = preflightText(plan)
  const files = classifyFiles(repoRoot, plan.files)
  for (const detail of files.problems) failures.push({ code: 'PREFLIGHT_SCOPE_INVALID', detail })
  // v0.1.17: a large file is fine when it can be sliced (edit_slices); a blob no slice can hold is refused at $0.
  for (const file of files.summary.existing) {
    const abs = join(repoRoot, ...file.split('/'))
    let size = 0
    try {
      size = statSync(abs).size
    } catch {
      continue
    }
    if (estimateTokensOfBytes(size) <= UNSLICEABLE_FILE_TOKENS) continue
    const reason = unsliceableReason(file, readFileSync(abs))
    if (reason !== undefined) failures.push({ code: 'PREFLIGHT_UNSLICEABLE_MONOLITH', detail: reason })
  }
  const ctx: VerifyContext = { repoRoot, created: new Set([...files.summary.greenfield]), pathDirs: pathEnv.split(delimiter) }
  plan.verify.forEach((cmd, index) => {
    for (const detail of verifyProblems(ctx, cmd, index)) failures.push({ code: 'PREFLIGHT_VERIFY_INVALID', detail })
  })
  // Keep the codes in the gate's own order (text rules first, then scope, then verify).
  const order = ['PREFLIGHT_UNRESOLVED_REQUIREMENTS', 'PREFLIGHT_HEDGED_PLAN', 'PREFLIGHT_SCOPE_INVALID', 'PREFLIGHT_UNSLICEABLE_MONOLITH', 'PREFLIGHT_BATCH_TOO_LARGE', 'PREFLIGHT_OUT_OF_SANDBOX', 'PREFLIGHT_VERIFY_INVALID', 'PREFLIGHT_UNRESOLVED_TICKETS']
  failures.sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code))
  const env = (plan.envVerified ?? '').replace(/\s+/g, ' ').trim()
  return {
    ok: failures.length === 0,
    failures,
    summary: {
      ...files.summary,
      // v0.2 E10.7 (#30): hedge phrases are advisories the staged plan shows, never a refusal.
      notes: [...(untrackedRootEnv(repoRoot) ? [UNTRACKED_ENV_NOTE] : []), ...preflightAdvisories(plan).map(formatPreflightAdvisory)],
      ...(env === '' ? {} : { env_verified: env }),
    },
  }
}


/** What travels beside the packet: Main Chat's probe note, the batch override, tickets and spec_file. */
export type PreflightExtras = { env_verified?: string; allow_large_scope?: boolean; tickets?: readonly number[]; spec_file?: string }

/**
 * The hydrated context file's caps (v0.2 E7.1, #61): one ticket's digest, and the whole file, which fits the orchestrator prompt's share so the prompt never cuts it again.
 * Ticket bodies themselves are never cut: they live whole in the ticket store (read_ticket).
 */
export const TICKET_DIGEST_MAX_CHARS = 6_000
export const CONTEXT_FILE_MAX_CHARS = ORCHESTRATOR_MISSION_CONTEXT_MIN_CHARS
/** A ticket fetch's answer cap: gh_read's 24 KB default would cut a large body's JSON (#61). */
export const TICKET_FETCH_MAX_BYTES = 1024 * 1024
/** The most chars one read_ticket call answers (under the Opus per-turn tool result bound). */
export const READ_TICKET_PAGE_CHARS = 6_000

/** v0.2 E7.1 (#61): `.swarm/milestones/<mission_id>/tickets`, repo-relative: one untruncated body per ticket. */
export function ticketStoreRel(missionId: string): string {
  return `.swarm/milestones/${missionId}/tickets`
}

/** `.swarm/milestones/<mission_id>/tickets/<n>.md`, repo-relative. */
export function ticketFileRel(missionId: string, n: number): string {
  return `${ticketStoreRel(missionId)}/${n}.md`
}

/**
 * read_ticket (v0.2 E7.1, #61): chars offset..offset+max_chars of ticket #n's stored body, at most
 * READ_TICKET_PAGE_CHARS. A page that stops short of the end says so and names the next offset.
 */
export function readTicketPage(repoRoot: string, missionId: string, n: number, offset = 0, maxChars = READ_TICKET_PAGE_CHARS): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(missionId)) throw new CswarmError('USAGE', `mission id ${JSON.stringify(missionId)} has no ticket store`)
  if (!Number.isSafeInteger(n) || n <= 0) throw new CswarmError('USAGE', 'n must be a positive ticket number')
  let body: string
  try {
    body = readFileSync(join(repoRoot, ...ticketFileRel(missionId, n).split('/')), 'utf8')
  } catch {
    throw new CswarmError('FILE_NOT_FOUND', `#${n} is not in this mission's ticket store: only the tickets propose_mission fetched from GitHub are stored, not the ones spec_file documents`)
  }
  let start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0
  // A model-chosen offset inside a surrogate pair snaps back to the pair's start.
  if (start > 0 && start < body.length && /[\udc00-\udfff]/.test(body.charAt(start)) && /[\ud800-\udbff]/.test(body.charAt(start - 1))) start -= 1
  if (start >= body.length && body.length > 0) throw new CswarmError('USAGE', `offset ${start} is past the end of #${n} (${body.length} chars)`)
  const page = wholeCodePoints(body.slice(start, start + Math.max(2, Math.min(READ_TICKET_PAGE_CHARS, Number.isSafeInteger(maxChars) ? maxChars : READ_TICKET_PAGE_CHARS))))
  const more = body.length - start - page.length
  return more > 0 ? `${page}\n…${more} more chars, use read_ticket(${n}, offset=${start + page.length})` : page
}
export const SPEC_FILE_MAX_BYTES = 64 * 1024

/** `.swarm/context/<mission_id>-context.md`, repo-relative. */
export function contextFileRel(missionId: string): string {
  return `.swarm/context/${missionId}-context.md`
}

/** The issue numbers a spec file documents under a Markdown heading (`## #3923 ...`, `### GH-3923`). */
export function documentedTickets(spec: string): Set<number> {
  const out = new Set<number>()
  for (const line of spec.split('\n')) {
    if (!/^#{1,6}\s/.test(line)) continue
    for (const hit of line.matchAll(/(?:#|GH-|issues\/)(\d{1,7})\b/g)) out.add(Number(hit[1]))
  }
  return out
}

function missionIdOf(input: unknown): string | undefined {
  const top = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  const packet = typeof top.mission === 'object' && top.mission !== null ? (top.mission as Record<string, unknown>) : top
  const id = typeof packet.mission_id === 'string' ? packet.mission_id : typeof packet.id === 'string' ? packet.id : undefined
  return id !== undefined && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) ? id : undefined
}

/** A spec_file: repo-relative, inside the repo, a file of at most SPEC_FILE_MAX_BYTES. */
function readSpecFile(repoRoot: string, rel: string): { ok: true; text: string } | { ok: false; detail: string } {
  const clean = rel.replace(/^\.\//, '')
  if (clean === '' || isAbsolute(clean) || clean.split('/').includes('..')) return { ok: false, detail: `spec_file ${JSON.stringify(rel)} must be a repo-relative path (e.g. .swarm/specs/batch-1.md)` }
  const abs = join(repoRoot, ...clean.split('/'))
  if (!isFile(abs)) return { ok: false, detail: `spec_file ${JSON.stringify(rel)} does not exist: write it first (Write tool), then call propose_mission` }
  const size = statSync(abs).size
  if (size > SPEC_FILE_MAX_BYTES) return { ok: false, detail: `spec_file ${JSON.stringify(rel)} is ${size} bytes; keep it under ${SPEC_FILE_MAX_BYTES}` }
  return { ok: true, text: readFileSync(abs, 'utf8') }
}

/** The most chars of gh's (already scrubbed) failure message a refusal detail carries (#193). */
export const TICKET_FAILURE_DETAIL_MAX_CHARS = 200

function capDetail(message: string): string {
  return message.length <= TICKET_FAILURE_DETAIL_MAX_CHARS ? message : `${message.slice(0, TICKET_FAILURE_DETAIL_MAX_CHARS)}…`
}

type FetchedTicket = { number: number; title: string; state: string; labels: string[]; body: string }

/**
 * The full gate (v0.1.16 hermetic bridge): the $0 text and disk rules, then ticket hydration. Every
 * issue the plan cites (tickets, or #NNNN / GH-NNNN / issue URLs in goal, checks and guards) is
 * either documented under a heading in spec_file or fetched with gh_read (shell: false, the repo
 * profile's account when Main Chat named none). Each body is stored whole and scrubbed in the ticket
 * store (ticketStoreRel, read by read_ticket), and a digest of each, cut explicitly, goes to
 * `.swarm/context/<mission_id>-context.md` for the orchestrator's first turn. A ticket that is
 * neither is PREFLIGHT_UNRESOLVED_TICKETS. Nothing is fetched when the $0 rules already refused.
 */
export async function preflightAndHydrate(repo: string, input: unknown, extras: PreflightExtras = {}, deps: PreflightDeps = {}): Promise<PreflightResult> {
  const { result, repoRoot } = await hydrate(repo, input, extras, deps)
  // E10.7b (#147): a plan that passes with hedge advisories records them for the mission's next run;
  // telemetry never changes the gate's answer.
  if (result.ok) {
    try {
      recordAdvisories(repoRoot, missionIdOf(input), preflightAdvisories(preflightPlanOf(input)).map(advisory => ({ rule_id: advisory.code })))
    } catch {
      // Recording is best effort.
    }
  }
  return result
}

type PreflightDeps = { exec?: GhExec; env?: Record<string, string | undefined>; pathEnv?: string }

async function hydrate(repo: string, input: unknown, extras: PreflightExtras, deps: PreflightDeps): Promise<{ result: PreflightResult; repoRoot: string }> {
  const repoRoot = resolveRepoRoot(repo)
  return { result: await hydrateAt(repoRoot, input, extras, deps), repoRoot }
}

/**
 * v0.2 E8.10 (#191): `supervisor-cli milestone import` keeps a milestone's bodies in the same
 * `.swarm/milestones/<id>/tickets` a mission's hydration replaces. The id names an imported
 * milestone when its kernel log holds a MILESTONE_CREATED event. A missing, empty or wholly
 * malformed log (the reader skips unreadable lines) is no milestone (`'none'`); a log that cannot be
 * read at all is `'unreadable'` and refused too, since the store it guards cannot be restored once deleted.
 */
function milestoneAt(repoRoot: string, missionId: string): 'imported' | 'unreadable' | 'none' {
  try {
    for (const event of readEventLog(join(repoRoot, '.swarm', 'milestones', missionId))) if (event.kind === MILESTONE_CREATED_KIND) return 'imported'
    return 'none'
  } catch {
    return 'unreadable'
  }
}

async function hydrateAt(repoRoot: string, input: unknown, extras: PreflightExtras, deps: PreflightDeps): Promise<PreflightResult> {
  const result = preflightMission(repoRoot, input, extras, deps.pathEnv ?? process.env.PATH ?? '')
  const missionId = missionIdOf(input)
  const tickets = [...new Set([...preflightPlanOf(input).tickets, ...(extras.tickets ?? [])])].filter(n => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b)
  if (!result.ok) return result
  // #191: checked before anything is fetched, written or deleted.
  // A `milestone import` racing this check could still land after it: accepted, both are user-driven.
  const milestone = missionId === undefined ? 'none' : milestoneAt(repoRoot, missionId)
  if (milestone !== 'none') {
    const at = `.swarm/milestones/${missionId}/`
    const detail = milestone === 'imported' ? `mission id ${JSON.stringify(missionId)} is an imported milestone's id (${at}): hydrating it would replace that milestone's ticket store` : `${JSON.stringify(missionId)}'s milestone store ${at} could not be read: refusing to replace its ticket store`
    return { ok: false, failures: [{ code: 'PREFLIGHT_MILESTONE_ID_TAKEN', detail }], summary: result.summary }
  }
  let spec: string | undefined
  if (extras.spec_file !== undefined && extras.spec_file.trim() !== '') {
    const read = readSpecFile(repoRoot, extras.spec_file.trim())
    if (!read.ok) return { ok: false, failures: [{ code: 'PREFLIGHT_UNRESOLVED_TICKETS', detail: read.detail }], summary: result.summary }
    spec = read.text
  }
  const documented = spec === undefined ? new Set<number>() : documentedTickets(spec)
  const fetched: FetchedTicket[] = []
  const failures: PreflightFailure[] = []
  const ghUser = discoverRepoProfile(repoRoot).defaultGhUser
  for (const n of tickets.filter(t => !documented.has(t))) {
    // #193: parsed before it is scrubbed (runGhReadJson), so a secret-like string in a body can no
    // longer eat the JSON's quotes; every string of the answer is scrubbed after the parse.
    const out = await runGhReadJson({ repoRoot, args: ['issue', 'view', String(n), '--json', 'number,title,state,labels,body'], maxOutputBytes: TICKET_FETCH_MAX_BYTES, ...(ghUser === undefined ? {} : { ghUser }), ...(deps.exec === undefined ? {} : { exec: deps.exec }), ...(deps.env === undefined ? {} : { env: deps.env }) })
    const parsed = out.ok && typeof out.value === 'object' && out.value !== null && !Array.isArray(out.value) ? (out.value as Record<string, unknown>) : undefined
    if (parsed === undefined || typeof parsed.title !== 'string') {
      const why = out.ok || out.code === 'GH_ANSWER_INVALID' ? 'gh answered no issue JSON' : `${out.code}: ${capDetail(out.message)}`
      failures.push({ code: 'PREFLIGHT_UNRESOLVED_TICKETS', detail: `#${n} could not be fetched (${why}) and spec_file has no heading for it` })
      continue
    }
    const labels = Array.isArray(parsed.labels) ? parsed.labels.map(item => (typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name : '')).filter(name => name !== '') : []
    fetched.push({ number: n, title: parsed.title, state: typeof parsed.state === 'string' ? parsed.state : '?', labels, body: typeof parsed.body === 'string' ? parsed.body : '' })
  }
  if (failures.length > 0) return { ok: false, failures, summary: result.summary }
  if (missionId === undefined) return result
  // v0.1.16: the $0 file index (regex only) for the orchestrator's turn 1, beside the context file.
  const named = [preflightPlanOf(input).goal, ...preflightPlanOf(input).checks, spec ?? '', ...fetched.map(ticket => ticket.body)].join('\n')
  const index = buildFileIndex(repoRoot, missionId, [...result.summary.existing, ...result.summary.greenfield], named)
  mkdirSync(join(repoRoot, '.swarm', 'context'), { recursive: true, mode: 0o700 })
  writeFileSync(join(repoRoot, ...fileIndexRel(missionId).split('/')), index.text, { mode: 0o600 })
  result.summary.file_index = { path: fileIndexRel(missionId), files: index.files, bytes: Buffer.byteLength(index.text), no_rule: index.noRule.length, stale: index.stale.length }
  const rel = contextFileRel(missionId)
  const abs = join(repoRoot, ...rel.split('/'))
  // v0.2 E7.1 (#61): each fetched body is stored whole (scrubbed) for read_ticket; an earlier plan's store goes first.
  const store = join(repoRoot, ...ticketStoreRel(missionId).split('/'))
  rmSync(store, { recursive: true, force: true })
  if (spec === undefined && fetched.length === 0) {
    // A plan with no tickets and no spec leaves no stale context from an earlier plan of the same id.
    rmSync(abs, { force: true })
    return result
  }
  // Defence in depth: runGhReadJson already scrubbed each body; a second pass costs nothing.
  const bodies = fetched.map(ticket => scrubSecrets(ticket.body).trim())
  if (fetched.length > 0) mkdirSync(store, { recursive: true, mode: 0o700 })
  fetched.forEach((ticket, i) => writeFileSync(join(store, `${ticket.number}.md`), bodies[i] as string, { mode: 0o600 }))
  // The file within CONTEXT_FILE_MAX_CHARS, by priority: every ticket's heading and read_ticket line
  // (its body is pageable), then the spec_file (its rest is readable nowhere), then the digests.
  const headings = fetched.map(ticket => `## #${ticket.number} ${ticket.title.replace(/\s+/g, ' ').trim()} (${ticket.state.toLowerCase()}${ticket.labels.length > 0 ? `; ${ticket.labels.join(', ')}` : ''})`)
  const digestOf = (i: number, max: number): string => ((bodies[i] as string) === '' ? '(no description)' : cutExplicit(bodies[i] as string, Math.min(TICKET_DIGEST_MAX_CHARS, max), `use read_ticket(${(fetched[i] as FetchedTicket).number})`))
  const render = (specShown: string | undefined, digests: readonly string[]): string => {
    const parts = [`# Mission context: ${missionId}`, '', 'Hydrated by propose_mission (Main Chat). Workers cannot read GitHub: copy the concrete files, symbols and behavior each task needs into its contract.', '']
    if (specShown !== undefined) parts.push(`## spec_file: ${extras.spec_file?.trim()}`, '', specShown, '')
    headings.forEach((heading, i) => parts.push(heading, '', digests[i] as string, ''))
    return `${parts.join('\n').trimEnd()}\n`
  }
  const digests = fetched.map((_, i) => digestOf(i, 0))
  let specShown: string | undefined
  if (spec !== undefined) {
    const whole = scrubSecrets(spec).trim()
    // Measured with a 1-char spec: an empty one, as the last section, would lose its blank lines to trimEnd.
    specShown = cutExplicit(whole, Math.max(0, CONTEXT_FILE_MAX_CHARS - (render('x', digests).length - 1)), 'the rest of spec_file is not shown (Main Chat can split it into smaller batches)')
  }
  // The room left goes to the digests, shortest body first, each taking at most an even share of what remains.
  let left = CONTEXT_FILE_MAX_CHARS - render(specShown, digests).length
  const order = fetched.map((_, i) => i).sort((a, b) => (bodies[a] as string).length - (bodies[b] as string).length)
  order.forEach((i, k) => {
    const minimal = digests[i] as string
    const grown = digestOf(i, minimal.length + Math.max(0, Math.floor(left / (order.length - k))))
    if (grown.length >= minimal.length && grown.length - minimal.length <= left) {
      left -= grown.length - minimal.length
      digests[i] = grown
    }
  })
  const rendered = render(specShown, digests)
  // Last resort, for any input: when even the headings and read_ticket lines overflow (hundreds of
  // tickets), the file itself is cut, explicitly, so it never exceeds CONTEXT_FILE_MAX_CHARS.
  const text = rendered.length <= CONTEXT_FILE_MAX_CHARS ? rendered : `${cutExplicit(rendered.trimEnd(), CONTEXT_FILE_MAX_CHARS - 1, 'the rest of the ticket list is not shown; read_ticket(n) reads any fetched ticket')}\n`
  mkdirSync(join(repoRoot, '.swarm', 'context'), { recursive: true, mode: 0o700 })
  writeFileSync(abs, text, { mode: 0o600 })
  return { ...result, summary: { ...result.summary, context: { path: rel, tickets, bytes: Buffer.byteLength(text) } } }
}

// ---------------------------------------------------------------------------------------------
// The $0 file index (v0.1.16 100x planning): what the orchestrator would otherwise spend its first
// turns reading. Pure regex over the files on disk, no parser, no dependency, no model call.

/** The file index's hard cap: the orchestrator's turn 1 carries all of it. */
export const FILE_INDEX_MAX_BYTES = 4 * 1024
/**
 * v0.1.17: the cap when the index carries Symbol & Slice Maps of monolith files. v0.1.17 audit: 8 KB
 * held 68 of the 318 symbols of the three #4150 monoliths (and the prompt kept only 4 KB of it), so
 * orch-w1 saw no symbol of ProbeSiteHealthJobTest.php and sliced it 1-1310; 32 KB holds every one.
 */
export const FILE_INDEX_MONOLITH_MAX_BYTES = 32 * 1024
/** At most this many files are indexed: the plan's files first, then the ones its text names. */
export const FILE_INDEX_MAX_FILES = 24
/** The marker the last line of a cut index is. */
export const FILE_INDEX_TRUNCATED = '… (truncated)'
const INDEX_READ_MAX_BYTES = 1024 * 1024
const INDEX_MAX_EXPORTS = 16
const INDEX_MAX_IMPORTS = 12

/** `.swarm/context/<mission_id>-file-index.md`, repo-relative. */
export function fileIndexRel(missionId: string): string {
  return `.swarm/context/${missionId}-file-index.md`
}

/** The file index propose_mission wrote for `missionId`, or undefined (absent or empty). */
export function readFileIndex(repoRoot: string, missionId: string): string | undefined {
  try {
    const text = readFileSync(join(repoRoot, ...fileIndexRel(missionId).split('/')), 'utf8')
    return text.trim() === '' ? undefined : text
  } catch {
    return undefined
  }
}

const JS_FAMILY = /\.(?:[cm]?[jt]sx?)$/
const NAMED_PATH = /(?:^|[\s`'"(\[])((?:\.\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.[A-Za-z0-9]{1,8})(?::\d+(?:-\d+)?)?(?=$|[\s`'"),:;\]])/gm

/** Repo files a text names (`src/a.ts`, `lib/b.py:12-30`) that exist and are not under .git/.swarm/node_modules. */
export function namedRepoFiles(repoRoot: string, text: string): string[] {
  const out = new Set<string>()
  for (const hit of text.matchAll(NAMED_PATH)) {
    const path = (hit[1] ?? '').replace(/^\.\//, '')
    const parts = path.split('/')
    if (parts.some(part => part === '..' || part === '.' || part === '') || /^(?:\.git|\.swarm|node_modules)$/.test(parts[0] ?? '')) continue
    if (isFile(join(repoRoot, ...parts))) out.add(path)
  }
  return [...out].sort()
}

export type IndexedFile = { path: string; lines: number | null; exports: string[]; imports: string[]; /** v0.1.17: set when the file needs a Symbol & Slice Map. */ text?: string }

/** 1-based line numbers of offsets, one pass over the text (offsets sorted ascending). */
function linesAt(text: string, offsets: readonly number[]): number[] {
  let line = 1
  let from = 0
  return offsets.map(offset => {
    for (let index = text.indexOf('\n', from); index !== -1 && index < offset; index = text.indexOf('\n', index + 1)) {
      line += 1
      from = index + 1
    }
    return line
  })
}

/** Exported declarations (`name:line`, `type Name:line`) and local imports (`./x`, `../y`, `#sub/path`, `.mod`) of one file's text. */
export function indexSource(path: string, text: string): Pick<IndexedFile, 'exports' | 'imports'> {
  const exports: Array<{ name: string; at: number }> = []
  const imports: string[] = []
  const add = (name: string, at: number) => {
    if (!exports.some(item => item.name === name)) exports.push({ name, at })
  }
  if (JS_FAMILY.test(path)) {
    for (const hit of text.matchAll(/^[ \t]*export[ \t]+(default[ \t]+)?(?:declare[ \t]+)?(?:abstract[ \t]+)?(?:async[ \t]+)?(function\*?|class|const|let|var|type|interface|enum|namespace)[ \t]+([A-Za-z_$][\w$]*)/gm)) {
      const kind = hit[2] === 'type' || hit[2] === 'interface' ? 'type ' : ''
      add(`${kind}${hit[3]}`, hit.index)
    }
    for (const hit of text.matchAll(/^[ \t]*export[ \t]+default\b(?![ \t]+(?:async[ \t]+)?(?:function|class|abstract)\b[ \t*]*[A-Za-z_$])/gm)) add('default', hit.index)
    for (const hit of text.matchAll(/^[ \t]*export[ \t]+(type[ \t]+)?\{([^}]*)\}/gm)) {
      for (const part of (hit[2] ?? '').split(',')) {
        const words = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)
        const name = (words[words.length - 1] ?? '').trim()
        if (/^[A-Za-z_$][\w$]*$/.test(name)) add(`${hit[1] === undefined ? '' : 'type '}${name}`, hit.index)
      }
    }
    for (const hit of text.matchAll(/^[ \t]*export[ \t]*\*[ \t]*(?:as[ \t]+([A-Za-z_$][\w$]*)[ \t]+)?from[ \t]*['"]([^'"\n]+)['"]/gm)) add(hit[1] ?? `* from ${hit[2]}`, hit.index)
    for (const hit of text.matchAll(/^[ \t]*(?:module\.)?exports\.([A-Za-z_$][\w$]*)[ \t]*=/gm)) add(hit[1] as string, hit.index)
    for (const hit of text.matchAll(/^[ \t]*module\.exports[ \t]*=/gm)) add('module.exports', hit.index)
    for (const hit of text.matchAll(/(?:^|\n)[ \t]*(?:import|export)\b[^'";]*?\bfrom[ \t]*['"]([^'"\n]+)['"]|(?:^|\n)[ \t]*import[ \t]*['"]([^'"\n]+)['"]|\b(?:require|import)\(\s*['"]([^'"\n]+)['"]\s*\)/g)) {
      const spec = hit[1] ?? hit[2] ?? hit[3] ?? ''
      if ((spec.startsWith('.') || spec.startsWith('#')) && !imports.includes(spec)) imports.push(spec)
    }
  } else if (/\.py$/.test(path)) {
    for (const hit of text.matchAll(/^(?:async[ \t]+)?(?:def|class)[ \t]+([A-Za-z]\w*)/gm)) add(hit[1] as string, hit.index)
    for (const hit of text.matchAll(/^[ \t]*from[ \t]+(\.+[\w.]*)[ \t]+import\b/gm)) if (!imports.includes(hit[1] as string)) imports.push(hit[1] as string)
  } else if (/\.go$/.test(path)) {
    for (const hit of text.matchAll(/^(?:func[ \t]+(?:\([^)\n]*\)[ \t]*)?|(?:type|var|const)[ \t]+)([A-Z]\w*)/gm)) add(hit[1] as string, hit.index)
  } else if (/\.rs$/.test(path)) {
    for (const hit of text.matchAll(/^[ \t]*pub(?:\([^)\n]*\))?[ \t]+(?:async[ \t]+)?(?:fn|struct|enum|trait|type|const|static|mod)[ \t]+([A-Za-z_]\w*)/gm)) add(hit[1] as string, hit.index)
  } else if (/\.php$/.test(path)) {
    for (const hit of text.matchAll(/^[ \t]*(?:final[ \t]+|abstract[ \t]+|readonly[ \t]+)*(?:class|interface|trait|enum)[ \t]+([A-Za-z_]\w*)|^function[ \t]+([A-Za-z_]\w*)/gm)) add((hit[1] ?? hit[2]) as string, hit.index)
  }
  exports.sort((a, b) => a.at - b.at)
  const at = linesAt(text, exports.map(item => item.at))
  return { exports: exports.map((item, index) => `${item.name}:${at[index]}`), imports }
}

function indexFile(repoRoot: string, path: string): IndexedFile {
  const abs = join(repoRoot, ...path.split('/'))
  if (!isFile(abs)) return { path, lines: null, exports: [], imports: [] }
  let buffer: Buffer
  try {
    buffer = readFileSync(abs)
  } catch {
    return { path, lines: null, exports: [], imports: [] }
  }
  const head = buffer.subarray(0, INDEX_READ_MAX_BYTES)
  if (head.includes(0)) return { path, lines: 0, exports: ['(binary)'], imports: [] }
  const text = head.toString('utf8')
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  return { path, lines, ...indexSource(path, text), ...(needsSliceMap(buffer.length) ? { text } : {}) }
}

const listed = (items: readonly string[], max: number): string => (items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')}, +${items.length - max} more`)

/**
 * The file index's Markdown, at most FILE_INDEX_MAX_BYTES (cut at a whole line, then the
 * FILE_INDEX_TRUNCATED marker): NO RULE files and STALE ledger rows first, then per file its line
 * count, verify cover, exported declarations with line numbers and local imports. The plan's files
 * come first in their order, then the files its text names, sorted: the same input gives the same bytes.
 */
export function buildFileIndex(repoRoot: string, missionId: string, planFiles: readonly string[], namedText = ''): { text: string; files: number; noRule: string[]; stale: string[] } {
  const ordered = [...new Set([...planFiles.map(file => file.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '')).filter(file => file !== ''), ...namedRepoFiles(repoRoot, namedText)])].slice(0, FILE_INDEX_MAX_FILES)
  const indexed = ordered.map(path => indexFile(repoRoot, path))
  let cover: Map<string, { verdict: string; detail: string }> | undefined
  let stale: Array<{ id: string; files: string[] }> = []
  try {
    cover = new Map(ordered.length === 0 ? [] : verifyCover(repoRoot, ordered).verdicts.map(item => [item.file, { verdict: item.verdict, detail: item.detail }]))
    const covered = new Map((readVerifyLedger(repoRoot)?.rows ?? []).map(row => [row.property_id, row.covered_files]))
    stale = verifyStatus(repoRoot)
      .rows.filter(row => row.verdict === 'STALE')
      .map(row => ({ id: row.id, files: covered.get(row.id) ?? [] }))
      // The rows over this plan's files first, then the rest, each by id.
      .sort((a, b) => Number(!a.files.some(file => ordered.includes(file))) - Number(!b.files.some(file => ordered.includes(file))) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  } catch {
    cover = undefined
  }
  const coverOf = (path: string): string => {
    const item = cover?.get(path)
    if (item === undefined) return 'cover unknown'
    return item.verdict === 'NO RULE' ? 'NO RULE' : `${item.verdict} (${item.detail})`
  }
  const noRule = ordered.filter(path => cover?.get(path)?.verdict === 'NO RULE')
  const lines = [
    `# File index: ${missionId}`,
    '$0 regex index by propose_mission: line counts, exports (name:line), local imports, verify cover. Plan from it; read_slice only what it lacks.',
    `NO RULE (no verify/ledger.tsv row covers it; a stateful one needs a block model + ledger row): ${noRule.length === 0 ? 'none' : noRule.join(', ')}`,
    `STALE rows (covered code changed since the last sync): ${stale.length === 0 ? 'none' : stale.map(row => `${row.id} [${listed(row.files, 3)}]`).join('; ')}`,
    ...(cover === undefined ? ['verify cover: unavailable (verify/ledger.tsv unreadable)'] : []),
  ]
  for (const file of indexed) {
    lines.push('', `## ${file.path} · ${file.lines === null ? 'new file' : `${file.lines} lines`} · ${coverOf(file.path)}`)
    if (file.exports.length > 0) lines.push(`exports: ${listed(file.exports, INDEX_MAX_EXPORTS)}`)
    if (file.imports.length > 0) lines.push(`imports: ${listed(file.imports, INDEX_MAX_IMPORTS)}`)
  }
  // v0.1.17: Symbol & Slice Maps of the monoliths, the mission's own symbols first, in one shared budget.
  const monoliths = indexed.filter(file => file.text !== undefined)
  if (monoliths.length === 0) return { text: capLines(lines, FILE_INDEX_MAX_BYTES), files: indexed.length, noRule, stale: stale.map(row => row.id) }
  const base = capLines(lines, FILE_INDEX_MAX_BYTES)
  const room = FILE_INDEX_MONOLITH_MAX_BYTES - Buffer.byteLength(base) - 256
  // v0.1.17 audit: a map smaller than its fair share leaves the rest to the bigger ones.
  const built = monoliths.map(file => buildSymbolMap(file.path, file.text as string))
  const full = built.map(map => Buffer.byteLength(formatSymbolMap(map, namedText, Number.MAX_SAFE_INTEGER)))
  const shares = new Array<number>(built.length).fill(0)
  let left = room
  let open = built.map((_, index) => index)
  while (open.length > 0) {
    const fair = Math.max(400, Math.floor(left / open.length))
    const fits = open.filter(index => (full[index] as number) <= fair)
    if (fits.length === 0) {
      for (const index of open) shares[index] = fair
      break
    }
    for (const index of fits) {
      shares[index] = full[index] as number
      left -= full[index] as number
    }
    open = open.filter(index => !fits.includes(index))
  }
  const maps = built.map((map, index) => formatSymbolMap(map, namedText, shares[index] as number).trimEnd())
  const out = capLines([...base.trimEnd().split('\n'), '', '## Symbol & Slice Maps (edit_slices: {"<path>":[{"start_line":a,"end_line":b,"label":"<symbol>"}]})', ...maps.flatMap(map => ['', ...map.split('\n')])], FILE_INDEX_MONOLITH_MAX_BYTES)
  return { text: out, files: indexed.length, noRule, stale: stale.map(row => row.id) }
}

/** `lines` joined, at most `max` bytes: cut after the last whole line that fits with the marker. */
function capLines(lines: readonly string[], max: number): string {
  const whole = `${lines.join('\n')}\n`
  if (Buffer.byteLength(whole) <= max) return whole
  const room = max - Buffer.byteLength(`${FILE_INDEX_TRUNCATED}\n`)
  let used = 0
  const kept: string[] = []
  for (const line of lines) {
    const bytes = Buffer.byteLength(`${line}\n`)
    if (used + bytes > room) break
    kept.push(line)
    used += bytes
  }
  return `${[...kept, FILE_INDEX_TRUNCATED].join('\n')}\n`
}
