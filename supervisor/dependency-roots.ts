// Dependency roots of a polyglot or monorepo checkout: every directory (depth 0..3) that holds a
// manifest (package.json, composer.json, pyproject.toml) next to an installed dependency tree
// (node_modules, vendor, .venv / venv). Worktrees borrow these trees from the primary checkout
// (see worktree-manager.ts): node_modules and virtualenvs by symlink, Composer vendor/ by a thin
// materialized copy, because PHP resolves __DIR__ through symlinks to the main checkout.
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

/** Dependency directories a worktree borrows from the primary checkout when they are untracked there. */
export const DEPENDENCY_LINK_DIRS = ['node_modules', 'vendor'] as const
/** Names the marker file a materialized vendor/ carries (its content: the source vendor path). */
export const MATERIALIZED_VENDOR_MARKER = '.cswarm-materialized'

/** Directories discovery never descends into. */
export const DEPENDENCY_DISCOVERY_SKIP: ReadonlySet<string> = new Set(['.git', '.swarm', 'node_modules', 'vendor', '.venv', 'venv', 'dist', 'build', 'storage'])
/** Deepest sub-package directory discovery looks at (the repo root is depth 0). */
export const DEPENDENCY_DISCOVERY_MAX_DEPTH = 3

/** Which dependency trees each manifest installs. */
const MANIFEST_DEPS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['package.json', ['node_modules']],
  ['composer.json', ['vendor']],
  ['pyproject.toml', ['.venv', 'venv']],
]

/** One discovered dependency tree: `<relDir>/<dep>` ('' is the repo root). */
export type DependencyRoot = { relDir: string; manifest: string; dep: string }

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

/** `relDir/dep`, or `dep` at the root. */
export function dependencyRelPath(root: Pick<DependencyRoot, 'relDir' | 'dep'>): string {
  return root.relDir === '' ? root.dep : `${root.relDir}/${root.dep}`
}

/**
 * Every manifest directory at depth 0..maxDepth whose dependency tree exists on disk, sorted by
 * path. Hidden directories and DEPENDENCY_DISCOVERY_SKIP are not descended into. Whether git tracks
 * the tree is the caller's question (a tracked vendor/ is never borrowed).
 */
export function discoverDependencyRoots(repoRoot: string, maxDepth: number = DEPENDENCY_DISCOVERY_MAX_DEPTH): DependencyRoot[] {
  const out: DependencyRoot[] = []
  const walk = (relDir: string, depth: number): void => {
    const abs = relDir === '' ? repoRoot : join(repoRoot, ...relDir.split('/'))
    for (const [manifest, deps] of MANIFEST_DEPS) {
      if (!isFile(join(abs, manifest))) continue
      for (const dep of deps) if (isDir(join(abs, dep))) out.push({ relDir, manifest, dep })
    }
    if (depth >= maxDepth) return
    let names: string[]
    try {
      names = readdirSync(abs, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !DEPENDENCY_DISCOVERY_SKIP.has(entry.name))
        .map(entry => entry.name)
        .sort()
    } catch {
      return
    }
    for (const name of names) walk(relDir === '' ? name : `${relDir}/${name}`, depth + 1)
  }
  walk('', 0)
  return out
}

/**
 * v0.1.18 `doctor` lines: Python venvs a worktree cannot borrow. MANIFEST_DEPS links a venv only next
 * to a pyproject.toml inside the repo, so a setup.py/setup.cfg-only package's venv and poetry's venv
 * kept outside the repo (virtualenvs.in-project false) are never linked: verify in a worktree runs
 * without them, or imports the main checkout through their editable install.
 */
export function pythonVenvGaps(repoRoot: string, maxDepth: number = DEPENDENCY_DISCOVERY_MAX_DEPTH): string[] {
  const out: string[] = []
  const walk = (relDir: string, depth: number): void => {
    const abs = relDir === '' ? repoRoot : join(repoRoot, ...relDir.split('/'))
    const at = (name: string) => (relDir === '' ? name : `${relDir}/${name}`)
    const pyproject = isFile(join(abs, 'pyproject.toml'))
    const setup = isFile(join(abs, 'setup.py')) ? 'setup.py' : isFile(join(abs, 'setup.cfg')) ? 'setup.cfg' : undefined
    const venv = ['.venv', 'venv'].find(dep => isDir(join(abs, dep)))
    if (!pyproject && setup !== undefined && venv !== undefined) out.push(`${at(venv)} (${setup}, no pyproject.toml): not linked into worktrees; verify there runs without it`)
    if (pyproject && venv === undefined) {
      let poetry = isFile(join(abs, 'poetry.lock'))
      try {
        poetry ||= /^\[tool\.poetry\]/m.test(readFileSync(join(abs, 'pyproject.toml'), 'utf8'))
      } catch {
        // Unreadable: judged by poetry.lock alone.
      }
      if (poetry) out.push(`${at('pyproject.toml')} (poetry): no in-repo .venv; a venv outside the repo is not linked into worktrees and its editable install imports the main checkout (poetry config virtualenvs.in-project true, then poetry install)`)
    }
    if (depth >= maxDepth) return
    let names: string[]
    try {
      names = readdirSync(abs, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !DEPENDENCY_DISCOVERY_SKIP.has(entry.name))
        .map(entry => entry.name)
        .sort()
    } catch {
      return
    }
    for (const name of names) walk(relDir === '' ? name : `${relDir}/${name}`, depth + 1)
  }
  walk('', 0)
  return out
}

/** `doctor` lines: one per discovered dependency tree, e.g. `backend/vendor (composer.json)`. */
export function describeDependencyRoots(repoRoot: string): string[] {
  return discoverDependencyRoots(repoRoot).map(root => `${dependencyRelPath(root)} (${root.relDir === '' ? '' : `${root.relDir}/`}${root.manifest})`)
}

/**
 * The repo facts the verify_cmd pitfall lints need (shared/task-audit.ts VerifyCmdEnv): directories
 * (depth 0..3, '' the root) holding a tsconfig.json, and each directory's node_modules/.bin names.
 */
export function verifyCmdEnvOf(repoRoot: string, maxDepth: number = DEPENDENCY_DISCOVERY_MAX_DEPTH): { tsconfigDirs: string[]; localBins: Record<string, string[]> } {
  const tsconfigDirs: string[] = []
  const localBins: Record<string, string[]> = {}
  const walk = (relDir: string, depth: number): void => {
    const abs = relDir === '' ? repoRoot : join(repoRoot, ...relDir.split('/'))
    if (isFile(join(abs, 'tsconfig.json'))) tsconfigDirs.push(relDir)
    try {
      const bins = readdirSync(join(abs, 'node_modules', '.bin'))
      if (bins.length > 0) localBins[relDir] = bins.sort()
    } catch {
      // No installed node bins here.
    }
    if (depth >= maxDepth) return
    let names: string[]
    try {
      names = readdirSync(abs, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !DEPENDENCY_DISCOVERY_SKIP.has(entry.name))
        .map(entry => entry.name)
        .sort()
    } catch {
      return
    }
    for (const name of names) walk(relDir === '' ? name : `${relDir}/${name}`, depth + 1)
  }
  walk('', 0)
  return { tsconfigDirs, localBins }
}

/**
 * v0.1.18: the directories an editable Python install (pip / uv / poetry `-e`) points into, as paths
 * relative to the repo root: absolute lines of each borrowed virtualenv's site-packages `*.pth` and the
 * parent dirs of setuptools' editable-finder MAPPING, kept only when inside the repo. A worktree that
 * borrows the venv by symlink otherwise imports the main checkout's source, never the worker's edits.
 * Cached per repo root: the venvs do not change during a run.
 */
const editableCache = new Map<string, string[]>()
export function editableSourceDirs(repoRoot: string): string[] {
  const hit = editableCache.get(repoRoot)
  if (hit !== undefined) return hit
  const out: string[] = []
  let real: string
  try {
    real = realpathSync(repoRoot)
  } catch {
    return []
  }
  const inside = (path: string): string | undefined => {
    if (!isAbsolute(path)) return undefined
    const rel = relative(real, path)
    return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? undefined : rel.split(sep).join('/')
  }
  const venvs = discoverDependencyRoots(repoRoot).filter(root => root.dep === '.venv' || root.dep === 'venv')
  for (const root of venvs) {
    const lib = join(repoRoot, ...root.relDir.split('/').filter(Boolean), root.dep, 'lib')
    let sites: string[] = []
    try {
      sites = readdirSync(lib).filter(name => /^python\d/.test(name)).map(name => join(lib, name, 'site-packages'))
    } catch {
      continue
    }
    for (const site of sites) {
      let names: string[] = []
      try {
        names = readdirSync(site)
      } catch {
        continue
      }
      for (const name of names.sort()) {
        let text = ''
        try {
          if (name.endsWith('.pth') || (name.startsWith('__editable__') && name.endsWith('_finder.py'))) text = readFileSync(join(site, name), 'utf8')
        } catch {
          continue
        }
        const found = name.endsWith('.pth')
          ? text.split('\n').map(line => line.trim()).filter(line => line !== '' && !line.startsWith('#') && !line.startsWith('import'))
          : [...text.matchAll(/'[^'\n]+'\s*:\s*'([^'\n]+)'/g)].map(match => dirname(match[1] as string))
        for (const path of found) {
          const rel = inside(path)
          if (rel !== undefined && !out.includes(rel)) out.push(rel)
        }
      }
    }
  }
  editableCache.set(repoRoot, out)
  return out
}
