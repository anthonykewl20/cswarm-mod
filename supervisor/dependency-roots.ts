// Dependency roots of a polyglot or monorepo checkout: every directory (depth 0..3) that holds a
// manifest (package.json, composer.json, pyproject.toml) next to an installed dependency tree
// (node_modules, vendor, .venv / venv). Worktrees borrow these trees from the primary checkout
// (see worktree-manager.ts): node_modules and virtualenvs by symlink, Composer vendor/ by a thin
// materialized copy, because PHP resolves __DIR__ through symlinks to the main checkout.
import { lstatSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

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
