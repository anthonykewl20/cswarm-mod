// The Pre-Proposal Readiness Gate's disk rules ($0, shell: false, well under 100 ms): every file is
// an existing file or a valid greenfield target, every verify command's executable, package script
// and script file exist, and an untracked root .env is noted. The text rules live in
// shared/preflight.ts (the Mod runs those too, before it spawns anything).
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, isAbsolute, join, posix } from 'node:path'

import { UNTRACKED_ENV_NOTE, preflightPlanOf, preflightText } from '../shared/preflight'
import type { PreflightFailure, PreflightPlan } from '../shared/preflight'
import { runGhRead } from './gh-read'
import type { GhExec } from './gh-read'
import { discoverRepoProfile } from './repo-profile'
import { scrubSecrets } from './scrub'
import { git, resolveRepoRoot } from './support'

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
  const ctx: VerifyContext = { repoRoot, created: new Set([...files.summary.greenfield]), pathDirs: pathEnv.split(delimiter) }
  plan.verify.forEach((cmd, index) => {
    for (const detail of verifyProblems(ctx, cmd, index)) failures.push({ code: 'PREFLIGHT_VERIFY_INVALID', detail })
  })
  // Keep the codes in the gate's own order (text rules first, then scope, then verify).
  const order = ['PREFLIGHT_UNRESOLVED_REQUIREMENTS', 'PREFLIGHT_HEDGED_PLAN', 'PREFLIGHT_SCOPE_INVALID', 'PREFLIGHT_BATCH_TOO_LARGE', 'PREFLIGHT_OUT_OF_SANDBOX', 'PREFLIGHT_VERIFY_INVALID', 'PREFLIGHT_UNRESOLVED_TICKETS']
  failures.sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code))
  const env = (plan.envVerified ?? '').replace(/\s+/g, ' ').trim()
  return {
    ok: failures.length === 0,
    failures,
    summary: {
      ...files.summary,
      notes: untrackedRootEnv(repoRoot) ? [UNTRACKED_ENV_NOTE] : [],
      ...(env === '' ? {} : { env_verified: env }),
    },
  }
}


/** What travels beside the packet: Main Chat's probe note, the batch override, tickets and spec_file. */
export type PreflightExtras = { env_verified?: string; allow_large_scope?: boolean; tickets?: readonly number[]; spec_file?: string }

/** The hydrated context file's caps: per ticket body, and the whole file the orchestrator reads. */
export const TICKET_BODY_MAX_CHARS = 6_000
export const CONTEXT_FILE_MAX_CHARS = 24_000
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

type FetchedTicket = { number: number; title: string; state: string; labels: string[]; body: string }

function cap(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max - 1)
  const at = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '))
  return `${(at > max / 2 ? cut.slice(0, at) : cut).trimEnd()}…`
}

/**
 * The full gate (v0.1.16 hermetic bridge): the $0 text and disk rules, then ticket hydration. Every
 * issue the plan cites (tickets, or #NNNN / GH-NNNN / issue URLs in goal, checks and guards) is
 * either documented under a heading in spec_file or fetched with gh_read (shell: false, the repo
 * profile's account when Main Chat named none) and written, scrubbed and capped, to
 * `.swarm/context/<mission_id>-context.md` for the orchestrator's first turn. A ticket that is
 * neither is PREFLIGHT_UNRESOLVED_TICKETS. Nothing is fetched when the $0 rules already refused.
 */
export async function preflightAndHydrate(repo: string, input: unknown, extras: PreflightExtras = {}, deps: { exec?: GhExec; env?: Record<string, string | undefined>; pathEnv?: string } = {}): Promise<PreflightResult> {
  const repoRoot = resolveRepoRoot(repo)
  const result = preflightMission(repoRoot, input, extras, deps.pathEnv ?? process.env.PATH ?? '')
  const missionId = missionIdOf(input)
  const tickets = [...new Set([...preflightPlanOf(input).tickets, ...(extras.tickets ?? [])])].filter(n => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b)
  if (!result.ok) return result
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
    const out = await runGhRead({ repoRoot, args: ['issue', 'view', String(n), '--json', 'number,title,state,labels,body'], ...(ghUser === undefined ? {} : { ghUser }), ...(deps.exec === undefined ? {} : { exec: deps.exec }), ...(deps.env === undefined ? {} : { env: deps.env }) })
    let parsed: Record<string, unknown> | undefined
    if (out.ok) {
      try {
        parsed = JSON.parse(out.output) as Record<string, unknown>
      } catch {
        parsed = undefined
      }
    }
    if (parsed === undefined || typeof parsed.title !== 'string') {
      const why = out.ok ? 'gh answered no issue JSON' : `${out.code}: ${out.message}`
      failures.push({ code: 'PREFLIGHT_UNRESOLVED_TICKETS', detail: `#${n} could not be fetched (${why}) and spec_file has no heading for it` })
      continue
    }
    const labels = Array.isArray(parsed.labels) ? parsed.labels.map(item => (typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name : '')).filter(name => name !== '') : []
    fetched.push({ number: n, title: parsed.title, state: typeof parsed.state === 'string' ? parsed.state : '?', labels, body: typeof parsed.body === 'string' ? parsed.body : '' })
  }
  if (failures.length > 0) return { ok: false, failures, summary: result.summary }
  if (missionId === undefined) return result
  const rel = contextFileRel(missionId)
  const abs = join(repoRoot, ...rel.split('/'))
  if (spec === undefined && fetched.length === 0) {
    // A plan with no tickets and no spec leaves no stale context from an earlier plan of the same id.
    rmSync(abs, { force: true })
    return result
  }
  const parts = [`# Mission context: ${missionId}`, '', 'Hydrated by propose_mission (Main Chat). Workers cannot read GitHub: copy the concrete files, symbols and behavior each task needs into its contract.', '']
  if (spec !== undefined) parts.push(`## spec_file: ${extras.spec_file?.trim()}`, '', scrubSecrets(spec).trim(), '')
  for (const ticket of fetched) {
    parts.push(`## #${ticket.number} ${ticket.title.replace(/\s+/g, ' ').trim()} (${ticket.state.toLowerCase()}${ticket.labels.length > 0 ? `; ${ticket.labels.join(', ')}` : ''})`, '', cap(scrubSecrets(ticket.body).trim() || '(no description)', TICKET_BODY_MAX_CHARS), '')
  }
  const text = `${cap(parts.join('\n'), CONTEXT_FILE_MAX_CHARS).trimEnd()}\n`
  mkdirSync(join(repoRoot, '.swarm', 'context'), { recursive: true, mode: 0o700 })
  writeFileSync(abs, text, { mode: 0o600 })
  return { ...result, summary: { ...result.summary, context: { path: rel, tickets, bytes: Buffer.byteLength(text) } } }
}
