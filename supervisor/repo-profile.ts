// v0.1.16 hermetic bridge: the repo's operational profile, discovered at $0 (no model, no process,
// no network): a pure read of CLAUDE.md / AGENTS.md, the root package.json / composer.json, the
// scripts/ directory, local git refs and the env files. gh_read falls back to its GitHub account,
// preflight checks its scripts, and the Plan Preview notes its worktree env facts.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** How much of each instruction file is read (the rules live at the top). */
export const PROFILE_DOC_MAX_BYTES = 24 * 1024
const GH_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const BRANCHES = ['development', 'main', 'master', 'staging'] as const

export type RepoProfile = {
  /** The GitHub account CLAUDE.md / AGENTS.md tells gh to use (`gh auth token --user X`, `gh_user: X`). */
  defaultGhUser?: string
  /** The branch work integrates into: named in the docs, else the first local one of development/main/master/staging. */
  integrationBranch?: string
  /** `.env` exists and git does not track it, so worktrees lack it; with the test env files that do exist. */
  untrackedEnvFiles: { rootEnvUntracked: boolean; testEnvFiles: string[] }
  /** Script names a verify command can run: `npm:test`, `composer:analyse`, `scripts/safe-merge`. */
  definedScripts: string[]
  /** The instruction files read. */
  sources: string[]
}

function readHead(path: string): string | undefined {
  try {
    const buffer = readFileSync(path)
    return buffer.subarray(0, PROFILE_DOC_MAX_BYTES).toString('utf8')
  } catch {
    return undefined
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** `gh auth token --user X` / `--user=X` / `gh_user: X` / `GH_USER=X`, first valid login wins. */
export function ghUserOf(text: string): string | undefined {
  const patterns = [/gh\s+auth\s+(?:token|switch|status)\b[^\n`]*?--user[= ]["']?([A-Za-z0-9][A-Za-z0-9-]{0,38})/g, /\bgh_user\s*[:=]\s*["'`]?([A-Za-z0-9][A-Za-z0-9-]{0,38})/gi, /\bGH_USER\s*=\s*["']?([A-Za-z0-9][A-Za-z0-9-]{0,38})/g]
  for (const pattern of patterns) {
    const hit = pattern.exec(text)
    if (hit?.[1] !== undefined && GH_LOGIN.test(hit[1])) return hit[1]
  }
  return undefined
}

/** A branch the docs name as the PR / merge target, e.g. "PRs target `development`". */
function docBranchOf(text: string): string | undefined {
  const near = /(?:target|base|integration|merge(?:s|d)? (?:in)?to|PRs? (?:go |goes )?(?:in)?to|branch(?:es)? off|default branch)[^\n.]{0,40}?[`'"]?\b(development|main|master|staging)\b/i.exec(text)
  return near?.[1]?.toLowerCase()
}

function localBranches(repoRoot: string): Set<string> {
  const out = new Set<string>()
  const gitDir = (() => {
    const dotGit = join(repoRoot, '.git')
    try {
      if (statSync(dotGit).isDirectory()) return dotGit
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim()
      if (pointer === undefined) return undefined
      const worktreeGit = pointer.startsWith('/') ? pointer : join(repoRoot, pointer)
      // A linked worktree's refs live in the common dir.
      const common = readHead(join(worktreeGit, 'commondir'))?.trim()
      return common === undefined ? worktreeGit : common.startsWith('/') ? common : join(worktreeGit, common)
    } catch {
      return undefined
    }
  })()
  if (gitDir === undefined) return out
  for (const name of BRANCHES) {
    if (existsSync(join(gitDir, 'refs', 'heads', name)) || existsSync(join(gitDir, 'refs', 'remotes', 'origin', name))) out.add(name)
  }
  const packed = readHead(join(gitDir, 'packed-refs')) ?? ''
  for (const name of BRANCHES) if (new RegExp(`refs/(?:heads|remotes/origin)/${name}$`, 'm').test(packed)) out.add(name)
  return out
}

/** `.env` is untracked when no index entry names it (the index is read as bytes, no git process). */
function envUntracked(repoRoot: string): boolean {
  if (!isFile(join(repoRoot, '.env'))) return false
  let index: Buffer
  try {
    index = readFileSync(join(repoRoot, '.git', 'index'))
  } catch {
    // A linked worktree or no index: the .gitignore decides.
    const gitignore = readHead(join(repoRoot, '.gitignore')) ?? ''
    return /^\/?\.env\*?\s*$/m.test(gitignore)
  }
  // An index entry's path follows its 16-bit flags, whose low 12 bits are the path length (4).
  const needle = Buffer.from('.env\0')
  for (let at = index.indexOf(needle); at !== -1; at = index.indexOf(needle, at + 1)) {
    if (at >= 2 && index[at - 1] === 4 && ((index[at - 2] ?? 0xff) & 0x0f) === 0) return false
  }
  return true
}

function scriptsOf(path: string, prefix: string): string[] {
  try {
    const json = JSON.parse(readFileSync(path, 'utf8')) as { scripts?: unknown }
    return typeof json.scripts === 'object' && json.scripts !== null ? Object.keys(json.scripts).map(name => `${prefix}:${name}`) : []
  } catch {
    return []
  }
}

/** The $0 profile of a repository root. Never throws; fields it cannot read are left out. */
export function discoverRepoProfile(repoRoot: string): RepoProfile {
  const sources: string[] = []
  let docs = ''
  for (const name of ['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md']) {
    const text = readHead(join(repoRoot, name))
    if (text !== undefined) {
      sources.push(name)
      docs += `${text}\n`
    }
  }
  const defaultGhUser = ghUserOf(docs)
  const branches = localBranches(repoRoot)
  const named = docBranchOf(docs)
  const integrationBranch = named ?? BRANCHES.find(name => branches.has(name))
  const testEnvFiles = ['.env.testing', '.env.test', 'phpunit.xml', 'phpunit.xml.dist', 'vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'jest.config.js', 'jest.config.ts'].filter(name => isFile(join(repoRoot, name)))
  let scriptFiles: string[] = []
  try {
    scriptFiles = readdirSync(join(repoRoot, 'scripts'), { withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => `scripts/${entry.name}`)
      .sort()
  } catch {
    scriptFiles = []
  }
  return {
    ...(defaultGhUser === undefined ? {} : { defaultGhUser }),
    ...(integrationBranch === undefined ? {} : { integrationBranch }),
    untrackedEnvFiles: { rootEnvUntracked: envUntracked(repoRoot), testEnvFiles },
    definedScripts: [...scriptsOf(join(repoRoot, 'package.json'), 'npm'), ...scriptsOf(join(repoRoot, 'composer.json'), 'composer'), ...scriptFiles],
    sources,
  }
}
