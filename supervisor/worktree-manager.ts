// Isolated git worktrees for one mission. Never touches the primary checkout: no checkout, reset
// or merge ever runs in the repo root. Layout (no file-vs-directory ref collision):
//   staging   refs/heads/swarm/<mission_id>                 checked out at <repo>/.swarm/wt/_staging
//   workers   refs/heads/swarm-wt/<mission_id>/<worker_id>  checked out at <repo>/.swarm/wt/<worker_id>
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { constants as fsConstants } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { normalizeRepoPath } from '../shared/canonical'
import type { TaskPacket } from '../shared/schemas'
import { CswarmError, ensureSwarmRoot, resolveRepoRoot } from './support'
import { DEPENDENCY_LINK_DIRS, MATERIALIZED_VENDOR_MARKER, dependencyRelPath, discoverDependencyRoots } from './dependency-roots'
export { DEPENDENCY_LINK_DIRS, MATERIALIZED_VENDOR_MARKER } from './dependency-roots'
import { proofArtifactGranted } from './gates/rules'
import { thrownText } from '../shared/safe-json'
import { git, gitStep, runGitOp, runGitOpSync } from './runtime/git'
import type { GitOp, GitOptions, GitRun } from './runtime/git'

const MISSION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
// v0.2 E4.2 (#40): a worker id is either a plan's `w<wave>-<task>` or an attempt-scoped `<task>.a<attempt>`.
const WORKER_ID = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}|[A-Za-z0-9][A-Za-z0-9_-]{0,47}\.a[1-9]\d{0,8})$/
const ATTEMPT_WORKER_ID = /^([A-Za-z0-9][A-Za-z0-9_-]{0,47})\.a([1-9]\d{0,8})$/
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
/** Pathspec that keeps `.swarm/` out of every status, add and diff. */
const NOT_SWARM = [':(top)', ':(top,exclude).swarm']

export const SUPERVISOR_GIT_NAME = 'cswarm-supervisor'
export const SUPERVISOR_GIT_EMAIL = 'cswarm@local'
export const NO_CHANGES_MARKER = '# no changes'

/**
 * `-c` options for every commit and merge the supervisor makes itself: its own identity, no
 * signing, and no repository hooks (Husky, commitlint, pre-merge-commit, post-commit) at all. The
 * target repo's own checks run explicitly, as verify_cmd and the PR-* proofs.
 */
export const SUPERVISOR_COMMIT_CONFIG: readonly string[] = [
  '-c',
  `user.name=${SUPERVISOR_GIT_NAME}`,
  '-c',
  `user.email=${SUPERVISOR_GIT_EMAIL}`,
  '-c',
  'commit.gpgSign=false',
  '-c',
  'core.hooksPath=/dev/null',
]

// ---------------------------------------------------------------------------------------------
// git
//
// v0.2 (#21, #135): each git sequence is written once as a GitOp (supervisor/runtime/git) and driven
// async (runGitOp): worker worktrees, commits, merges, wave end, staging init and teardown, the
// red-check checkouts, partial diffs and tree hashes. The async runner has a hard timeout, kills the
// process group and retries a held lock. The few sync callers left (runGit, revParse) are read-only
// queries that take no lock; each one says why sync is safe where it is used.

function* gitOp(cwd: string, args: readonly string[], extraEnv?: Record<string, string>): GitOp<GitRun> {
  return yield* gitStep(cwd, args, extraEnv)
}

function* mustGitOp(cwd: string, args: readonly string[], code = 'GIT_FAILED', extraEnv?: Record<string, string>): GitOp<string> {
  const out = yield* gitOp(cwd, args, extraEnv)
  if (out.status !== 0) throw new CswarmError(code, `git ${args.join(' ')} failed in ${cwd}: ${out.stderr}`)
  return out.stdout
}

/** Sync, for read-only queries only (no lock taken, nothing to retry); see each caller. */
function runGit(cwd: string, args: readonly string[], extraEnv?: Record<string, string>): GitRun {
  return runGitOpSync(gitOp(cwd, args, extraEnv))
}

function* revParseOp(cwd: string, rev: string): GitOp<string | undefined> {
  const out = yield* gitOp(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])
  const sha = out.stdout.trim()
  return out.status === 0 && SHA.test(sha) ? sha : undefined
}

/** Sync `rev-parse --verify`: read-only, takes no lock. */
function revParse(cwd: string, rev: string): string | undefined {
  return runGitOpSync(revParseOp(cwd, rev))
}

function* refExistsOp(repoRoot: string, ref: string): GitOp<boolean> {
  return (yield* gitOp(repoRoot, ['show-ref', '--verify', '--quiet', ref])).status === 0
}

function* isAncestorOp(cwd: string, ancestor: string, descendant: string): GitOp<boolean> {
  return (yield* gitOp(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])).status === 0
}

function splitZ(text: string): string[] {
  return text.split('\0').filter(item => item !== '')
}

/** Paths with uncommitted work (staged, unstaged or untracked), `.swarm/` excluded. */
function* dirtyPathsOp(worktree: string): GitOp<string[]> {
  return porcelainZPaths(yield* mustGitOp(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--', ...NOT_SWARM]))
}

/**
 * v0.1.18 (run 27): the changed paths under `pathspecs`, read from NUL-separated porcelain; [] when
 * git fails (a worktree removed by an abort). The engine trimmed the whole text output, so the
 * first " M path" lost its leading space and its path its first character ("ackend/app/...").
 */
export async function changedPathsIn(worktree: string, pathspecs: readonly string[]): Promise<string[]> {
  const out = await git({ cwd: worktree, args:  ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--', ...pathspecs] })
  return out.status === 0 ? porcelainZPaths(out.stdout) : []
}

function porcelainZPaths(out: string): string[] {
  const entries = splitZ(out)
  const paths: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as string
    paths.push(entry.slice(3))
    // Renames and copies carry their source path as the next NUL-separated field.
    if (entry[0] === 'R' || entry[0] === 'C') i++
  }
  return paths
}

function* currentBranchOfOp(worktree: string): GitOp<string | undefined> {
  const out = yield* gitOp(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return out.status === 0 ? out.stdout.trim() : undefined
}

function* pruneWorktreesOp(repoRoot: string): GitOp<void> {
  yield* gitOp(repoRoot, ['worktree', 'prune'])
}

// ---------------------------------------------------------------------------------------------
// Names and paths

function checkMissionId(missionId: string): void {
  if (!MISSION_ID.test(missionId) || missionId.length > 64) {
    throw new CswarmError('INVALID_MISSION_ID', `${JSON.stringify(missionId)} is not a mission slug`)
  }
}

function checkWorkerId(workerId: string): void {
  if (!WORKER_ID.test(workerId)) throw new CswarmError('INVALID_WORKER_ID', `${JSON.stringify(workerId)} is not a safe worker id`)
}

function checkTaskId(taskId: string): void {
  if (!TASK_ID.test(taskId)) throw new CswarmError('INVALID_TASK_ID', `${JSON.stringify(taskId)} is not a safe task id`)
}

/**
 * v0.2 E4.2 (#40): the attempt-scoped worker id `<task>.a<attempt>` (design §3.8). Attempts are never
 * reused (the task machine only counts up), so a re-run never meets an earlier attempt's worktree or
 * branch. Throws INVALID_WORKER_ID for a task id or attempt outside the format.
 */
export function attemptWorkerId(taskId: string, attempt: number): string {
  const id = `${taskId}.a${attempt}`
  if (!Number.isSafeInteger(attempt) || parseAttemptWorkerId(id) === undefined) throw new CswarmError('INVALID_WORKER_ID', `${JSON.stringify(id)} is not an attempt-scoped worker id (<task>.a<attempt>)`)
  return id
}

/** The task and attempt of an attempt-scoped worker id; undefined for any other id. */
export function parseAttemptWorkerId(workerId: string): { taskId: string; attempt: number } | undefined {
  const match = ATTEMPT_WORKER_ID.exec(workerId)
  return match === null ? undefined : { taskId: match[1] as string, attempt: Number(match[2]) }
}

export function stagingBranchName(missionId: string): string {
  return `swarm/${missionId}`
}

export function workerBranchName(missionId: string, workerId: string): string {
  return `swarm-wt/${missionId}/${workerId}`
}

export function worktreesDir(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'wt')
}

export function stagingWorktreePath(repoRoot: string): string {
  return join(worktreesDir(repoRoot), '_staging')
}

export function workerWorktreePath(repoRoot: string, workerId: string): string {
  return join(worktreesDir(repoRoot), workerId)
}

export function partialDiffPath(repoRoot: string, taskId: string): string {
  return join(repoRoot, '.swarm', 'logs', `${taskId}.partial.diff`)
}

function ensureLayout(repoRoot: string): void {
  ensureSwarmRoot(repoRoot)
  mkdirSync(worktreesDir(repoRoot), { recursive: true, mode: 0o700 })
}

/** The staging worktree's HEAD, after checking it is on `swarm/<mission_id>`. */
function* stagingHeadOfOp(repoRoot: string, missionId: string): GitOp<string> {
  const path = stagingWorktreePath(repoRoot)
  if (!existsSync(path)) throw new CswarmError('STAGING_WORKTREE_MISSING', `${path} does not exist: run initStagingWorktree first`)
  const branch = yield* currentBranchOfOp(path)
  if (branch !== stagingBranchName(missionId)) {
    throw new CswarmError('STAGING_BRANCH_MISMATCH', `${path} is on ${branch ?? 'a detached HEAD'}, not ${stagingBranchName(missionId)}`)
  }
  const head = yield* revParseOp(path, 'HEAD')
  if (head === undefined) throw new CswarmError('STAGING_WORKTREE_MISSING', `${path} has no HEAD commit`)
  return head
}

// ---------------------------------------------------------------------------------------------
// Dependency trees: linked, never copied, never committed, never deleted through the link

/** Marks the block cswarm owns in `info/exclude`. */
export const DEPS_EXCLUDE_MARKER = '# cswarm-worktree-deps'

function lexists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function* isTrackedInOp(repoRoot: string, dir: string): GitOp<boolean> {
  const out = yield* gitOp(repoRoot, ['ls-files', '--cached', '--', literalPathspec(dir)])
  return out.status !== 0 || out.stdout.trim() !== ''
}

/**
 * Borrows every untracked dependency tree of the primary checkout into a worktree: the root's
 * `node_modules` / `vendor` (legacy, no manifest needed) and, to depth 3, each sub-package's
 * `node_modules`, `vendor` and `.venv` / `venv` next to its package.json, composer.json or
 * pyproject.toml (discoverDependencyRoots). node_modules and virtualenvs are symlinked to the
 * realpath of the source. A Composer `vendor/` is never symlinked whole: PHP resolves `__DIR__`
 * through the link, so `$baseDir` would load the main checkout's classes instead of the worker's
 * edits. It is materialized (materializeComposerVendor). Each borrowed path is excluded as
 * `/<path>` (no trailing slash: `node_modules/` never matches a symlink) so status, merges and
 * partial diffs stay clean. Returns the relative paths borrowed. Best effort per entry.
 */
export function linkWorktreeDependencies(repoRoot: string, worktreePath: string): string[] {
  // Sync is safe: its git calls are read-only (`ls-files`, `rev-parse --git-path`) and take no lock;
  // the supervisor itself runs linkWorktreeDependenciesOp async, inside each worktree's setup.
  return runGitOpSync(linkWorktreeDependenciesOp(repoRoot, worktreePath))
}

function* linkWorktreeDependenciesOp(repoRoot: string, worktreePath: string): GitOp<string[]> {
  const linked: string[] = []
  const candidates: { relDir: string; dep: string }[] = DEPENDENCY_LINK_DIRS.map(dep => ({ relDir: '', dep }))
  try {
    for (const root of discoverDependencyRoots(repoRoot)) {
      if (!candidates.some(seen => seen.relDir === root.relDir && seen.dep === root.dep)) candidates.push(root)
    }
  } catch {
    // Discovery is best effort: the root links still work.
  }
  for (const candidate of candidates) {
    const rel = dependencyRelPath(candidate)
    const source = join(repoRoot, ...rel.split('/'))
    const target = join(worktreePath, ...rel.split('/'))
    try {
      if (!statSync(source).isDirectory() || lexists(target) || (yield* isTrackedInOp(repoRoot, rel))) continue
      // The worktree must already have the package directory (its manifest is tracked).
      if (candidate.relDir !== '' && !statSync(join(worktreePath, ...candidate.relDir.split('/'))).isDirectory()) continue
      if (candidate.dep === 'vendor' && isComposerVendor(source)) {
        materializeComposerVendor(source, target, join(repoRoot, ...candidate.relDir.split('/').filter(Boolean)), join(worktreePath, ...candidate.relDir.split('/').filter(Boolean)))
      } else {
        symlinkSync(candidate.relDir === '' ? source : realpathSync(source), target, 'dir')
      }
      linked.push(rel)
    } catch {
      // A filesystem without symlinks just runs without the shortcut.
    }
  }
  if (linked.length > 0) yield* ensureDependencyExcludesOp(worktreePath, linked)
  return linked
}


/** A Composer-installed vendor/: `autoload.php` plus `composer/autoload_real.php`. */
export function isComposerVendor(vendorDir: string): boolean {
  try {
    return statSync(join(vendorDir, 'autoload.php')).isFile() && statSync(join(vendorDir, 'composer', 'autoload_real.php')).isFile()
  } catch {
    return false
  }
}

/** Composer bin proxies and PHP scripts start like this; native binaries do not. */
function isPhpScript(path: string): boolean {
  try {
    const head = readFileSync(path).subarray(0, 512).toString('latin1')
    return head.startsWith('<?php') || /^#!.*\bphp\b/.test(head)
  } catch {
    return false
  }
}

/** A Composer >= 2.2 bin proxy: it points the target at `__DIR__/../autoload.php` itself. */
function isComposerBinProxy(path: string): boolean {
  try {
    const text = readFileSync(path, 'utf8')
    return text.includes('_composer_autoload_path') || (text.includes('Proxy PHP file generated by Composer') && text.includes('autoload.php'))
  } catch {
    return false
  }
}

function rewriteDirs(text: string, pairs: readonly (readonly [string, string])[]): string {
  let out = text
  for (const [from, to] of [...pairs].sort((a, b) => b[0].length - a[0].length)) {
    if (from !== '' && from !== to) out = out.split(from).join(to)
  }
  return out
}

/** A real file at `target` with `source`'s mode: rewritten when it names the source package, else a hard link (copy across filesystems). */
function placeGeneratedFile(source: string, target: string, pairs: readonly (readonly [string, string])[]): void {
  const mode = statSync(source).mode & 0o777
  const text = readFileSync(source, 'latin1')
  const next = rewriteDirs(text, pairs)
  // Never a hard link: it shares the source inode, so a worktree `composer dump-autoload` would
  // write through into the main (or an external, read-only) checkout's vendor/.
  writeFileSync(target, next, { encoding: 'latin1', mode })
  chmodSync(target, mode)
}

/**
 * Composer's static class maps: Composer >= 2.2's autoload_real.php never requires them (it loads
 * autoload_static.php), so they stay symlinks unless this vendor's autoload_real.php names them.
 */
const COMPOSER_STATIC_MAPS = ['autoload_classmap.php', 'autoload_files.php', 'autoload_namespaces.php', 'autoload_psr4.php']

/** A generated file that names an absolute source package path (copied so it names the worktree). */
function namesSourceDir(file: string, pairs: readonly (readonly [string, string])[]): boolean {
  const text = readFileSync(file, 'latin1')
  return rewriteDirs(text, pairs) !== text
}

function composerRuntimeFiles(composerDir: string): (name: string) => boolean {
  let real = ''
  try {
    real = readFileSync(join(composerDir, 'autoload_real.php'), 'utf8')
  } catch {
    real = ''
  }
  return name => name.endsWith('.php') && (!COMPOSER_STATIC_MAPS.includes(name) || real.includes(name))
}

/**
 * A real `<wtPkgDir>/vendor` whose autoloader resolves `$baseDir` to the worktree package: a real
 * `autoload.php`, real `composer/*.php` (absolute source paths rewritten to the worktree; other
 * files and the bundled packages under composer/ symlinked), a real `bin/` (Composer proxies as
 * real executables, legacy PHP symlinks as thin wrappers that set `_composer_autoload_path` and
 * PHPUNIT_COMPOSER_INSTALL, native binaries as symlinks) and one symlink per vendor package dir
 * to its realpath. Only the files PHP loads at run time are copied (never hard-linked: a shared
 * inode would let the worktree write into the source vendor); the static class maps stay links.
 */
export function materializeComposerVendor(srcVendor: string, wtVendor: string, srcPkgDir: string, wtPkgDir: string): void {
  const realSrcPkg = realpathSync(srcPkgDir)
  const realSrcVendor = realpathSync(srcVendor)
  const pairs: (readonly [string, string])[] = [
    [realSrcPkg, wtPkgDir],
    [srcPkgDir, wtPkgDir],
  ]
  mkdirSync(wtVendor)
  writeFileSync(join(wtVendor, MATERIALIZED_VENDOR_MARKER), `${realSrcVendor}\n`)
  const binPackages = composerBinPackages(realSrcVendor)
  for (const entry of readdirSync(realSrcVendor, { withFileTypes: true })) {
    const name = entry.name
    const from = join(realSrcVendor, name)
    const to = join(wtVendor, name)
    if (name === MATERIALIZED_VENDOR_MARKER) continue
    if (name === 'autoload.php' && entry.isFile()) {
      placeGeneratedFile(from, to, pairs)
    } else if (name === 'composer' && entry.isDirectory()) {
      mkdirSync(to)
      const runtime = composerRuntimeFiles(from)
      for (const inner of readdirSync(from, { withFileTypes: true })) {
        const innerFrom = join(from, inner.name)
        const innerTo = join(to, inner.name)
        if (inner.isFile() && inner.name.endsWith('.php') && (runtime(inner.name) || namesSourceDir(innerFrom, pairs))) placeGeneratedFile(innerFrom, innerTo, pairs)
        else symlinkSync(realpathSync(innerFrom), innerTo, inner.isDirectory() ? 'dir' : 'file')
      }
    } else if (name === 'bin' && entry.isDirectory()) {
      mkdirSync(to)
      for (const inner of readdirSync(from, { withFileTypes: true })) {
        const innerFrom = join(from, inner.name)
        const innerTo = join(to, inner.name)
        let resolved: string
        try {
          resolved = realpathSync(innerFrom)
        } catch {
          continue
        }
        if (inner.isSymbolicLink()) {
          // A direct link into a package is never a proxy: wrap it so it loads this vendor's autoloader.
          if (isPhpScript(resolved)) writeFileSync(innerTo, phpBinWrapper(resolved), { mode: 0o755 })
          else symlinkSync(resolved, innerTo, 'file')
        } else if (inner.isFile() && isPhpScript(innerFrom) && isComposerBinProxy(innerFrom)) {
          placeGeneratedFile(innerFrom, innerTo, pairs)
        } else if (inner.isFile() && isPhpScript(innerFrom)) {
          writeFileSync(innerTo, phpBinWrapper(resolved), { mode: 0o755 })
        } else {
          symlinkSync(resolved, innerTo, inner.isDirectory() ? 'dir' : 'file')
        }
      }
    } else if (entry.isDirectory() && binPackages.some(pkg => pkg.dir.startsWith(`${name}/`))) {
      // v0.1.17 live: a package with bin scripts is a real dir, so a launcher that runs
      // vendor/<pkg>/<bin> directly (php artisan test, PHPStan, paratest) loads this vendor's autoloader.
      mkdirSync(to)
      for (const inner of readdirSync(from, { withFileTypes: true })) {
        const pkg = binPackages.find(item => item.dir === `${name}/${inner.name}`)
        const innerFrom = join(from, inner.name)
        if (pkg !== undefined && inner.isDirectory()) materializeBinPackage(innerFrom, join(to, inner.name), pkg.bins)
        else symlinkSync(realpathSync(innerFrom), join(to, inner.name), inner.isDirectory() ? 'dir' : 'file')
      }
    } else {
      symlinkSync(realpathSync(from), to, entry.isDirectory() ? 'dir' : 'file')
    }
  }
}

/** v0.1.17 live: the vendor-relative dirs and bin paths of every installed package that declares `bin` (installed.json). */
export function composerBinPackages(vendorDir: string): { dir: string; bins: string[] }[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(vendorDir, 'composer', 'installed.json'), 'utf8'))
  } catch {
    return []
  }
  const list = Array.isArray(parsed) ? parsed : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { packages?: unknown }).packages) ? (parsed as { packages: unknown[] }).packages : []
  const out: { dir: string; bins: string[] }[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const pkg = item as { name?: unknown; bin?: unknown; 'install-path'?: unknown }
    const bins = Array.isArray(pkg.bin) ? pkg.bin.filter((bin): bin is string => typeof bin === 'string' && bin !== '' && !bin.split('/').includes('..') && !bin.startsWith('/')) : []
    if (bins.length === 0) continue
    const fromInstallPath = typeof pkg['install-path'] === 'string' ? relative(vendorDir, resolve(vendorDir, 'composer', pkg['install-path'])).split(sep).join('/') : undefined
    const dir = fromInstallPath ?? (typeof pkg.name === 'string' ? pkg.name : undefined)
    if (dir === undefined || !/^[^/.][^/]*\/[^/]+$/.test(dir)) continue
    out.push({ dir, bins })
  }
  return out
}

/**
 * A real package dir whose entries link to the source package, except each declared bin file (a
 * real copy: a launcher's `__DIR__` and a phar's `Phar::running()` are then the worktree package,
 * so their autoloader lookup lands on this vendor, as PHPUnit's and PHPStan's do) and the real dirs
 * on the way to one. Copied (reflinked where the filesystem can), never hard-linked: a shared inode
 * would let the worktree write into the source vendor.
 */
function materializeBinPackage(src: string, dst: string, bins: readonly string[]): void {
  mkdirSync(dst)
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name)
    const to = join(dst, entry.name)
    const nested = bins.filter(bin => bin.startsWith(`${entry.name}/`)).map(bin => bin.slice(entry.name.length + 1))
    let resolved: string
    try {
      resolved = realpathSync(from)
    } catch {
      continue
    }
    if (bins.includes(entry.name) && statSync(resolved).isFile()) {
      copyFileSync(resolved, to, fsConstants.COPYFILE_FICLONE)
      chmodSync(to, statSync(resolved).mode & 0o777)
    } else if (nested.length > 0 && statSync(resolved).isDirectory()) materializeBinPackage(resolved, to, nested)
    else symlinkSync(resolved, to, statSync(resolved).isDirectory() ? 'dir' : 'file')
  }
}

/** A worktree bin entry for a PHP script the main vendor/bin links to directly (pre-2.2 Composer). */
function phpBinWrapper(target: string): string {
  const quoted = `'${target.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  return [
    '#!/usr/bin/env php',
    '<?php',
    '// cswarm worktree wrapper: the worktree vendor/autoload.php, never the main checkout\'s.',
    "$GLOBALS['_composer_bin_dir'] = __DIR__;",
    "$GLOBALS['_composer_autoload_path'] = __DIR__ . '/../autoload.php';",
    "putenv('PHPUNIT_COMPOSER_INSTALL=' . __DIR__ . '/../autoload.php');",
    "if (!defined('PHPUNIT_COMPOSER_INSTALL')) define('PHPUNIT_COMPOSER_INSTALL', __DIR__ . '/../autoload.php');",
    `return include ${quoted};`,
    '',
  ].join('\n')
}

/** Deletes a materialized vendor/ without ever following a symlink into the source vendor. */
function removeMaterialized(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && !entry.isSymbolicLink()) removeMaterialized(path)
    else unlinkSync(path)
  }
  rmdirSync(dir)
}

/** The relative paths in the cswarm block of a worktree's `info/exclude` (empty outside git). */
function excludedDependencyPaths(worktreePath: string): string[] {
  try {
    // Sync is safe: one read-only `rev-parse --git-path`, no lock (unlinkWorktreeDependencies stays sync).
    const out = runGit(worktreePath, ['rev-parse', '--git-path', 'info/exclude'])
    if (out.status !== 0) return []
    const raw = out.stdout.trim()
    const lines = readFileSync(isAbsolute(raw) ? raw : resolve(worktreePath, raw), 'utf8').split('\n')
    const at = lines.indexOf(DEPS_EXCLUDE_MARKER)
    if (at === -1) return []
    const paths: string[] = []
    for (const line of lines.slice(at + 1)) {
      if (!line.startsWith('/') || line.length < 2) break
      paths.push(line.slice(1))
    }
    return paths
  } catch {
    return []
  }
}

/** Adds `/<dir>` for each name to the worktree's `info/exclude` under DEPS_EXCLUDE_MARKER, once. */
export function ensureDependencyExcludes(worktreePath: string, dirs: readonly string[]): string {
  // Sync is safe: one read-only `rev-parse --git-path`; the supervisor runs ensureDependencyExcludesOp async.
  return runGitOpSync(ensureDependencyExcludesOp(worktreePath, dirs))
}

function* ensureDependencyExcludesOp(worktreePath: string, dirs: readonly string[]): GitOp<string> {
  const raw = (yield* mustGitOp(worktreePath, ['rev-parse', '--git-path', 'info/exclude'])).trim()
  const path = isAbsolute(raw) ? raw : resolve(worktreePath, raw)
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    text = ''
  }
  const lines = text.split('\n')
  const wanted = dirs.map(dir => `/${dir}`)
  const missing = wanted.filter(entry => !lines.includes(entry))
  if (missing.length === 0) return path
  const at = lines.indexOf(DEPS_EXCLUDE_MARKER)
  let next: string
  if (at === -1) next = `${text === '' || text.endsWith('\n') ? text : `${text}\n`}${DEPS_EXCLUDE_MARKER}\n${missing.join('\n')}\n`
  else next = [...lines.slice(0, at + 1), ...missing, ...lines.slice(at + 1)].join('\n')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, next)
  return path
}

/**
 * Removes the borrowed dependency trees of a worktree before the worktree goes: symlinks are
 * unlinked (lstat, never followed) and a materialized vendor/ (MATERIALIZED_VENDOR_MARKER) is
 * deleted entry by entry, its package links unlinked, never walked. Covers the root names and every
 * path in the cswarm exclude block. Returns the relative paths removed.
 */
export function unlinkWorktreeDependencies(worktreePath: string): string[] {
  const removed: string[] = []
  const paths = [...new Set<string>([...DEPENDENCY_LINK_DIRS, ...excludedDependencyPaths(worktreePath)])]
  for (const rel of paths) {
    if (rel.split('/').some(part => part === '..' || part === '' || part === '.')) continue
    const target = join(worktreePath, ...rel.split('/'))
    try {
      const stat = lstatSync(target)
      if (stat.isSymbolicLink()) {
        unlinkSync(target)
        removed.push(rel)
      } else if (stat.isDirectory() && lexists(join(target, MATERIALIZED_VENDOR_MARKER))) {
        removeMaterialized(target)
        removed.push(rel)
      }
    } catch {
      // Absent: nothing to unlink.
    }
  }
  return removed
}

// ---------------------------------------------------------------------------------------------
// Staging

export type StagingWorktree = { worktreePath: string; branchName: string; head: string; reused: boolean; resetFromZeroAhead?: boolean }

/** Commits on `ref` that `base` does not have (`git rev-list --count base..ref`); undefined when git cannot say. */
export async function commitsAhead(repoRootInput: string, base: string, ref: string, gitOptions: GitOptions = {}): Promise<number | undefined> {
  return runGitOp(commitsAheadOp(resolveRepoRoot(repoRootInput), base, ref), gitOptions)
}

function* commitsAheadOp(repoRoot: string, base: string, ref: string): GitOp<number | undefined> {
  const out = yield* gitOp(repoRoot, ['rev-list', '--count', '--end-of-options', `${base}..${ref}`])
  const count = Number.parseInt(out.stdout.trim(), 10)
  return out.status === 0 && Number.isSafeInteger(count) && count >= 0 ? count : undefined
}

/**
 * v0.1.17 audit: deletes `swarm/<missionId>` when it carries no commit `base` lacks (a leftover of a
 * 0-commit NEEDS_USER / BLOCKED / PLAN_NOT_WRITTEN stop); a branch with commits is kept. The staging
 * worktree, if any, goes first (a checked-out branch cannot be deleted).
 */
export async function deleteZeroAheadStagingBranch(repoRootInput: string, missionId: string, base: string, gitOptions: GitOptions = {}): Promise<{ deleted: boolean; ahead: number | undefined }> {
  checkMissionId(missionId)
  return runGitOp(deleteZeroAheadStagingBranchOp(resolveRepoRoot(repoRootInput), missionId, base), gitOptions)
}

function* deleteZeroAheadStagingBranchOp(repoRoot: string, missionId: string, base: string): GitOp<{ deleted: boolean; ahead: number | undefined }> {
  const branch = stagingBranchName(missionId)
  if (!(yield* refExistsOp(repoRoot, `refs/heads/${branch}`))) return { deleted: false, ahead: 0 }
  const ahead = (yield* revParseOp(repoRoot, base)) === undefined ? undefined : yield* commitsAheadOp(repoRoot, base, `refs/heads/${branch}`)
  if (ahead !== 0) return { deleted: false, ahead }
  yield* teardownStagingWorktreeOp(repoRoot, missionId, false)
  const out = yield* gitOp(repoRoot, ['branch', '-D', '--', branch])
  return { deleted: out.status === 0, ahead }
}

/**
 * Creates `<repo>/.swarm/wt/_staging` on a new branch `swarm/<mission_id>` at `baseCommit`.
 * An existing branch with 0 commits over `baseCommit` (v0.1.17 audit) is reset to it; one with
 * commits fails closed (STAGING_BRANCH_EXISTS), unless `reuseExisting`: then the staging worktree
 * must be clean and descend from `baseCommit`.
 */
export async function initStagingWorktree(
  repoRootInput: string,
  missionId: string,
  baseCommit: string,
  options: { reuseExisting?: boolean; git?: GitOptions } = {},
): Promise<StagingWorktree> {
  checkMissionId(missionId)
  return runGitOp(initStagingWorktreeOp(resolveRepoRoot(repoRootInput), missionId, baseCommit, options.reuseExisting === true), options.git)
}

function* initStagingWorktreeOp(repoRoot: string, missionId: string, baseCommit: string, reuseExisting: boolean): GitOp<StagingWorktree> {
  const base = yield* revParseOp(repoRoot, baseCommit)
  if (base === undefined) throw new CswarmError('INVALID_GIT_COMMIT', `${baseCommit} does not name a commit`)
  const branch = stagingBranchName(missionId)
  const path = stagingWorktreePath(repoRoot)
  ensureLayout(repoRoot)
  yield* pruneWorktreesOp(repoRoot)

  if ((yield* refExistsOp(repoRoot, `refs/heads/${branch}`)) && !reuseExisting) {
    // v0.1.17 audit: a branch with 0 commits over base is a leftover of a 0-commit stop: reset it to
    // base. Only real commits (PARTIAL_WAVE_MERGE, DONE) are protected until the user acts on them.
    const ahead = yield* commitsAheadOp(repoRoot, base, `refs/heads/${branch}`)
    if (ahead !== 0) {
      throw new CswarmError(
        'STAGING_BRANCH_EXISTS',
        `refs/heads/${branch} already exists with ${ahead === undefined ? 'unknown' : ahead} commit${ahead === 1 ? '' : 's'} not on ${base.slice(0, 12)}; merge, rename or delete it (git branch -D ${branch}) first, or pass reuseExisting to resume the mission`,
      )
    }
    if (existsSync(path)) {
      unlinkWorktreeDependencies(path)
      const removed = yield* gitOp(repoRoot, ['worktree', 'remove', '--force', '--force', path])
      if (removed.status !== 0) rmSync(path, { recursive: true, force: true })
      yield* pruneWorktreesOp(repoRoot)
    }
    yield* mustGitOp(repoRoot, ['branch', '-f', '--', branch, base], 'STAGING_WORKTREE_FAILED')
    yield* mustGitOp(repoRoot, ['worktree', 'add', '--quiet', path, branch], 'STAGING_WORKTREE_FAILED')
    yield* linkWorktreeDependenciesOp(repoRoot, path)
    return { worktreePath: path, branchName: branch, head: yield* stagingHeadOfOp(repoRoot, missionId), reused: false, resetFromZeroAhead: true }
  }
  if (yield* refExistsOp(repoRoot, `refs/heads/${branch}`)) {
    if (!existsSync(path)) yield* mustGitOp(repoRoot, ['worktree', 'add', '--quiet', path, branch], 'STAGING_WORKTREE_FAILED')
    yield* linkWorktreeDependenciesOp(repoRoot, path)
    const head = yield* stagingHeadOfOp(repoRoot, missionId)
    const dirty = yield* dirtyPathsOp(path)
    if (dirty.length > 0) throw new CswarmError('STAGING_WORKTREE_DIRTY', `${path} has uncommitted changes`, dirty)
    if (!(yield* isAncestorOp(repoRoot, base, head))) {
      throw new CswarmError('STAGING_BASE_NOT_ANCESTOR', `${base} is not an ancestor of ${branch} (${head})`)
    }
    return { worktreePath: path, branchName: branch, head, reused: true }
  }

  if (existsSync(path)) throw new CswarmError('STAGING_WORKTREE_EXISTS', `${path} exists but ${branch} does not; remove it first`)
  yield* mustGitOp(repoRoot, ['worktree', 'add', '--quiet', '-b', branch, path, base], 'STAGING_WORKTREE_FAILED')
  yield* linkWorktreeDependenciesOp(repoRoot, path)
  return { worktreePath: path, branchName: branch, head: yield* stagingHeadOfOp(repoRoot, missionId), reused: false }
}

// ---------------------------------------------------------------------------------------------
// Workers

export type WorkerWorktree = { worktreePath: string; branchName: string; baseCommit: string }

/** Paths a worktree has changed or added against its HEAD (`.swarm/` excluded); empty on any error. */
export async function worktreeChangedPaths(worktreePath: string): Promise<string[]> {
  try {
    return [...new Set(await runGitOp(dirtyPathsOp(worktreePath)))].sort()
  } catch {
    return []
  }
}

/**
 * Puts a clean worktree (the staging tree after a baseline verify probe) back to its HEAD: tracked
 * edits reverted and new untracked files removed; ignored files (caches, the dependency links)
 * stay. Returns the paths that were dirty. Never runs in the primary checkout.
 */
export function restoreCleanWorktree(worktreePath: string): Promise<string[]> {
  return runGitOp(restoreCleanWorktreeOp(worktreePath))
}

function* restoreCleanWorktreeOp(worktreePath: string): GitOp<string[]> {
  const dirty = yield* dirtyPathsOp(worktreePath)
  if (dirty.length === 0) return []
  yield* gitOp(worktreePath, ['checkout', '--quiet', '--', ...NOT_SWARM])
  yield* gitOp(worktreePath, ['clean', '-fdq', '--', ...NOT_SWARM])
  return dirty
}

/**
 * Opens `<repo>/.swarm/wt/<worker_id>` on a fresh `swarm-wt/<mission_id>/<worker_id>` at the staging HEAD.
 * `gitOptions.signal` kills the git command in flight (E4.2: an aborted attempt stops its setup).
 */
export async function createWorkerWorktree(repoRootInput: string, missionId: string, workerId: string, gitOptions: GitOptions = {}): Promise<WorkerWorktree> {
  checkMissionId(missionId)
  checkWorkerId(workerId)
  const repoRoot = resolveRepoRoot(repoRootInput)
  return runGitOp(createWorkerWorktreeOp(repoRoot, missionId, workerId), gitOptions)
}

function* createWorkerWorktreeOp(repoRoot: string, missionId: string, workerId: string): GitOp<WorkerWorktree> {
  const stagingHead = yield* stagingHeadOfOp(repoRoot, missionId)
  const branch = workerBranchName(missionId, workerId)
  const path = workerWorktreePath(repoRoot, workerId)
  yield* pruneWorktreesOp(repoRoot)
  if (yield* refExistsOp(repoRoot, `refs/heads/${branch}`)) throw new CswarmError('WORKER_BRANCH_EXISTS', `refs/heads/${branch} already exists`)
  if (existsSync(path)) throw new CswarmError('WORKER_WORKTREE_EXISTS', `${path} already exists`)
  yield* mustGitOp(repoRoot, ['worktree', 'add', '--quiet', '-b', branch, path, stagingHead], 'WORKER_WORKTREE_FAILED')
  yield* linkWorktreeDependenciesOp(repoRoot, path)
  return { worktreePath: path, branchName: branch, baseCommit: stagingHead }
}

/** `.swarm/wt/_redcheck-<worker_id>`: a throwaway detached checkout for the bugfix red-on-base check. */
export function redCheckWorktreePath(repoRoot: string, workerId: string): string {
  return join(worktreesDir(repoRoot), `_redcheck-${workerId}`)
}

/**
 * Opens `.swarm/wt/_redcheck-<worker_id>` detached at `commit` (the staging HEAD the worker forked
 * from), with the same `node_modules` / `vendor` links as every worker, so verify_cmd runs exactly
 * as it does there. No branch is created, and `_staging` and the other workers are never touched.
 * A leftover from a killed supervisor is removed first. Its `git worktree` commands queue behind the
 * siblings' async worktree setup and cleanup in the same repo instead of racing them.
 */
export function createRedCheckWorktreeAsync(repoRootInput: string, workerId: string, commit: string, gitOptions: GitOptions = {}): Promise<string> {
  checkWorkerId(workerId)
  return runGitOp(createRedCheckWorktreeOp(resolveRepoRoot(repoRootInput), workerId, commit), gitOptions)
}

function* createRedCheckWorktreeOp(repoRoot: string, workerId: string, commit: string): GitOp<string> {
  const base = yield* revParseOp(repoRoot, commit)
  if (base === undefined) throw new CswarmError('INVALID_GIT_COMMIT', `${commit} does not name a commit`)
  ensureLayout(repoRoot)
  const path = redCheckWorktreePath(repoRoot, workerId)
  if (existsSync(path)) yield* removeRedCheckWorktreeOp(repoRoot, workerId)
  yield* pruneWorktreesOp(repoRoot)
  yield* mustGitOp(repoRoot, ['worktree', 'add', '--quiet', '--detach', path, base], 'REDCHECK_WORKTREE_FAILED')
  yield* linkWorktreeDependenciesOp(repoRoot, path)
  return path
}

/** Removes `_redcheck-<worker_id>` (dependency links first, never through them), queued like createRedCheckWorktreeAsync. Never rejects. */
export async function removeRedCheckWorktreeAsync(repoRootInput: string, workerId: string, gitOptions: GitOptions = {}): Promise<boolean> {
  try {
    checkWorkerId(workerId)
    return await runGitOp(removeRedCheckWorktreeOp(resolveRepoRoot(repoRootInput), workerId), gitOptions)
  } catch {
    return false
  }
}

function* removeRedCheckWorktreeOp(repoRoot: string, workerId: string): GitOp<boolean> {
  const path = redCheckWorktreePath(repoRoot, workerId)
  if (!existsSync(path)) return false
  unlinkWorktreeDependencies(path)
  const out = yield* gitOp(repoRoot, ['worktree', 'remove', '--force', '--force', path])
  if (out.status !== 0 || existsSync(path)) rmSync(path, { recursive: true, force: true })
  yield* pruneWorktreesOp(repoRoot)
  return true
}

/**
 * Removes every `.swarm/wt/_redcheck-*` checkout (a supervisor killed mid-check leaves one behind:
 * a registered worktree plus dependency links). Links are unlinked first, one checkout at a time.
 * Never rejects; resolves to the worker ids it removed.
 */
export async function sweepRedCheckWorktrees(repoRootInput: string, gitOptions: GitOptions = {}): Promise<string[]> {
  try {
    const repoRoot = resolveRepoRoot(repoRootInput)
    const dir = worktreesDir(repoRoot)
    if (!existsSync(dir)) return []
    const ids = readdirSync(dir)
      .filter(name => name.startsWith('_redcheck-'))
      .map(name => name.slice('_redcheck-'.length))
      .filter(id => WORKER_ID.test(id))
      .sort()
    const removed: string[] = []
    for (const id of ids) if (await removeRedCheckWorktreeAsync(repoRoot, id, gitOptions)) removed.push(id)
    return removed
  } catch {
    return []
  }
}

export type PartialDiff = { diffPath: string; bytes: number; hasChanges: boolean }

/**
 * Snapshots everything a worker did relative to `baseCommit` (commits, staged and unstaged edits,
 * new untracked files) into `.swarm/logs/<taskId>.partial.diff`, without touching the worktree's
 * own index: a copy of the index takes the `git add -A`.
 */
export function capturePartialDiff(
  repoRootInput: string,
  taskId: string,
  worktreePath: string,
  baseCommit: string,
  editTargets?: readonly string[],
): Promise<PartialDiff> {
  checkTaskId(taskId)
  return runGitOp(capturePartialDiffOp(resolveRepoRoot(repoRootInput), taskId, worktreePath, baseCommit, editTargets))
}

function* capturePartialDiffOp(repoRoot: string, taskId: string, worktreePath: string, baseCommit: string, editTargets?: readonly string[], savePath?: string): GitOp<PartialDiff> {
  ensureSwarmRoot(repoRoot)
  const logsDir = join(repoRoot, '.swarm', 'logs')
  mkdirSync(logsDir, { recursive: true, mode: 0o700 })
  const diffPath = savePath ?? partialDiffPath(repoRoot, taskId)
  if (!existsSync(worktreePath)) throw new CswarmError('WORKER_WORKTREE_MISSING', `${worktreePath} does not exist`)
  const base = yield* revParseOp(worktreePath, baseCommit)
  if (base === undefined) throw new CswarmError('INVALID_GIT_COMMIT', `${baseCommit} does not name a commit`)

  const tmpDir = join(repoRoot, '.swarm', 'tmp')
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  const tempIndex = join(tmpDir, `index.${process.pid}.${randomBytes(6).toString('hex')}`)
  let diff: string
  try {
    const rawIndex = (yield* mustGitOp(worktreePath, ['rev-parse', '--git-path', 'index'])).trim()
    const sourceIndex = isAbsolute(rawIndex) ? rawIndex : resolve(worktreePath, rawIndex)
    const env = { GIT_INDEX_FILE: tempIndex }
    if (existsSync(sourceIndex)) {
      copyFileSync(sourceIndex, tempIndex)
      // Keep the index's own mtime: git trusts a cached stat only for entries older than the index
      // file, so a fresh mtime would hide an edit made in the second the index was last written.
      // Floored to the second: a Date rounds to the millisecond, which can carry .9995s into the next
      // second; an earlier index mtime only makes more entries racy (content-compared), never fewer.
      const { atimeMs, mtimeMs } = statSync(sourceIndex)
      utimesSync(tempIndex, atimeMs / 1000, Math.floor(mtimeMs / 1000))
    } else yield* mustGitOp(worktreePath, ['read-tree', 'HEAD'], 'GIT_FAILED', env)
    yield* mustGitOp(worktreePath, ['add', '-A', '--', ...NOT_SWARM], 'GIT_FAILED', env)
    // A broad .gitignore rule in the target repo must never drop an assigned edit target.
    const forced = existingEditTargets(worktreePath, editTargets ?? [])
    if (forced.length > 0) yield* mustGitOp(worktreePath, ['add', '-f', '--', ...forced.map(literalPathspec)], 'GIT_FAILED', env)
    diff = yield* mustGitOp(
      worktreePath,
      ['diff', '--cached', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', base, '--', ...NOT_SWARM],
      'GIT_FAILED',
      env,
    )
  } finally {
    rmSync(tempIndex, { force: true })
    rmSync(`${tempIndex}.lock`, { force: true })
  }
  const hasChanges = diff !== ''
  const content = hasChanges ? diff : `${NO_CHANGES_MARKER} (task ${taskId}, base ${base})\n`
  writeFileSync(diffPath, content, { mode: 0o600 })
  return { diffPath, bytes: Buffer.byteLength(content), hasChanges }
}

function* hasMergeHeadOp(worktree: string): GitOp<boolean> {
  return (yield* gitOp(worktree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).status === 0
}

/**
 * Puts our own integration worktree back at `head` after a failed merge: `merge --abort` when
 * MERGE_HEAD exists, else (or if that fails) a hard reset, then any leftover file is restored or
 * cleaned. Best effort: returns the first error instead of throwing (a held index.lock).
 */
function* restoreStagingOp(staging: string, head: string): GitOp<string | undefined> {
  const abort = (yield* hasMergeHeadOp(staging)) ? yield* gitOp(staging, ['merge', '--abort']) : { status: 0, stdout: '', stderr: '' }
  if (abort.status !== 0 || (yield* revParseOp(staging, 'HEAD')) !== head || (yield* hasMergeHeadOp(staging))) {
    const reset = yield* gitOp(staging, ['reset', '--hard', '--quiet', head])
    if (reset.status !== 0) return reset.stderr.split('\n')[0]
  }
  try {
    if ((yield* dirtyPathsOp(staging)).length > 0) {
      yield* mustGitOp(staging, ['checkout', '--quiet', head, '--', ...NOT_SWARM])
      yield* mustGitOp(staging, ['clean', '-fdq', '--', ...NOT_SWARM])
    }
  } catch (error) {
    return thrownText(error).split('\n')[0]
  }
  return undefined
}

/** `:(top,literal)<path>`: one exact repo path, never a glob or a magic pathspec. */
function literalPathspec(path: string): string {
  return `:(top,literal)${path}`
}

/** The canonical edit targets that exist in the worktree as a regular file or a symlink (never `.swarm/`). */
function existingEditTargets(worktreePath: string, editTargets: readonly string[]): string[] {
  const out: string[] = []
  for (const spec of editTargets) {
    const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
    if (!parsed.ok) continue
    const path = parsed.filePath
    if (path === '.swarm' || path.startsWith('.swarm/') || path.split('/').includes('.git')) continue
    try {
      const stat = lstatSync(join(worktreePath, ...path.split('/')))
      if (stat.isFile() || stat.isSymbolicLink()) out.push(path)
    } catch {
      // Deleted or never created: `git add -A` already recorded a deletion of a tracked file.
    }
  }
  return [...new Set(out)].sort()
}

function* removeWorkerOp(repoRoot: string, missionId: string, workerId: string): GitOp<{ removedWorktree: boolean; deletedBranch: boolean }> {
  const path = workerWorktreePath(repoRoot, workerId)
  const branch = workerBranchName(missionId, workerId)
  let removedWorktree = false
  if (existsSync(path)) {
    // The links first: removal must never walk into <repoRoot>/node_modules or vendor.
    unlinkWorktreeDependencies(path)
    const out = yield* gitOp(repoRoot, ['worktree', 'remove', '--force', '--force', path])
    if (out.status !== 0) {
      // Not a registered worktree (or its metadata is gone): the directory is ours under .swarm/wt.
      rmSync(path, { recursive: true, force: true })
    }
    removedWorktree = true
  }
  yield* pruneWorktreesOp(repoRoot)
  let deletedBranch = false
  if (yield* refExistsOp(repoRoot, `refs/heads/${branch}`)) {
    yield* mustGitOp(repoRoot, ['branch', '-D', '--', branch], 'GIT_FAILED')
    deletedBranch = true
  }
  return { removedWorktree, deletedBranch }
}

// ---------------------------------------------------------------------------------------------
// Merge

export type MergeFailureCode =
  | 'UNAUTHORIZED_FILE_MODIFICATION'
  | 'DIRTY_WORKER_WORKTREE'
  | 'MERGE_CONFLICT'
  | 'MERGE_FAILED'
  | 'WORKER_WORKTREE_MISSING'
  | 'WORKER_BRANCH_MISMATCH'
  | 'STAGING_WORKTREE_DIRTY'

export type MergeResult =
  | {
      ok: true
      /** A merge commit was made. */
      merged: boolean
      /** Nothing to merge: a read-only task, or a worker that made no commits. */
      noOp: boolean
      /** The staging HEAD after this call (the merge commit when merged). */
      mergedCommit: string
      stagingHead: string
    }
  | {
      ok: false
      code: MergeFailureCode
      message: string
      stagingHead: string
      conflictingFiles?: string[]
      offendingFiles?: string[]
      partialDiff?: PartialDiff
      /** MERGE_FAILED because git itself failed: its code (ACTIVITY_TIMEOUT for a killed merge). */
      causeCode?: string
    }

type ChangedEntry = { path: string; mode: string; status: string }

/** Files the worker's commits changed since the fork point, with their new mode. */
function* changedSinceOp(cwd: string, base: string, head: string): GitOp<ChangedEntry[]> {
  const out = yield* mustGitOp(cwd, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', base, head])
  const fields = splitZ(out)
  const entries: ChangedEntry[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    // :<old mode> <new mode> <old sha> <new sha> <status>
    const meta = (fields[i] as string).replace(/^:/, '').split(' ')
    entries.push({ path: fields[i + 1] as string, mode: meta[1] ?? '', status: meta[4] ?? '' })
  }
  return entries
}

function unauthorizedChanges(entries: readonly ChangedEntry[], editTargets: readonly string[], verifyOutputs = false): string[] {
  const allowed = new Set(
    editTargets.flatMap(spec => {
      const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
      return parsed.ok ? [parsed.filePath] : []
    }),
  )
  const offending: string[] = []
  for (const entry of entries) {
    const parsed = normalizeRepoPath(entry.path, { allowLineRange: false, allowGlobs: true })
    const path = parsed.ok ? parsed.filePath : entry.path
    const inSwarm = path === '.swarm' || path.startsWith('.swarm/')
    // 120000: a symlink; 160000: a gitlink (submodule). Neither may be introduced by a worker.
    const badMode = entry.mode === '120000' || entry.mode === '160000'
    if (!parsed.ok || inSwarm || badMode || !(allowed.has(path) || proofArtifactGranted(path, verifyOutputs))) offending.push(entry.path)
  }
  return [...new Set(offending)].sort()
}

function isReadOnlyTask(task: TaskPacket): boolean {
  return task.tier === 'haiku' || task.edit_targets.length === 0
}

/**
 * Merges a finished worker into `swarm/<mission_id>` inside `.swarm/wt/_staging`. Read-only
 * tasks must have changed nothing. Code workers must leave a clean worktree, touch only their
 * edit targets (no symlinks, nothing under .swarm/), and merge without conflicts; any failure
 * preserves `.swarm/logs/<task_id>.partial.diff` and leaves `_staging` exactly as it was.
 */
export async function mergeWorkerIntoStaging(
  repoRootInput: string,
  missionId: string,
  task: TaskPacket,
  options: { verifyOutputs?: boolean; git?: GitOptions } = {},
): Promise<MergeResult> {
  checkMissionId(missionId)
  checkWorkerId(task.worker_id)
  checkTaskId(task.task_id)
  return runGitOp(mergeWorkerIntoStagingOp(resolveRepoRoot(repoRootInput), missionId, task, options.verifyOutputs === true), options.git)
}

function* mergeWorkerIntoStagingOp(repoRoot: string, missionId: string, task: TaskPacket, verifyOutputs: boolean): GitOp<MergeResult> {
  const staging = stagingWorktreePath(repoRoot)
  const stagingHead = yield* stagingHeadOfOp(repoRoot, missionId)
  const workerPath = workerWorktreePath(repoRoot, task.worker_id)
  const branch = workerBranchName(missionId, task.worker_id)
  const branchRef = `refs/heads/${branch}`
  const workerExists = existsSync(workerPath)
  const workerHead = (yield* refExistsOp(repoRoot, branchRef)) ? yield* revParseOp(repoRoot, branchRef) : undefined

  const fail = (code: MergeFailureCode, message: string, extra: Partial<Extract<MergeResult, { ok: false }>> = {}): MergeResult => ({
    ok: false,
    code,
    message,
    stagingHead,
    ...extra,
  })
  function* forkPoint(): GitOp<string> {
    if (workerHead === undefined) return stagingHead
    const out = yield* gitOp(repoRoot, ['merge-base', stagingHead, workerHead])
    return out.status === 0 && SHA.test(out.stdout.trim()) ? out.stdout.trim() : stagingHead
  }
  function* preserve(): GitOp<PartialDiff | undefined> {
    return workerExists ? yield* capturePartialDiffOp(repoRoot, task.task_id, workerPath, yield* forkPoint(), task.edit_targets) : undefined
  }

  if (workerExists) {
    const onBranch = yield* currentBranchOfOp(workerPath)
    if (onBranch !== branch) {
      return fail('WORKER_BRANCH_MISMATCH', `${workerPath} is on ${onBranch ?? 'a detached HEAD'}, not ${branch}`, { partialDiff: yield* preserve() })
    }
  }

  if (isReadOnlyTask(task)) {
    if (workerExists || workerHead !== undefined) {
      const dirty = workerExists ? yield* dirtyPathsOp(workerPath) : []
      const committed = workerHead !== undefined ? (yield* changedSinceOp(repoRoot, yield* forkPoint(), workerHead)).map(entry => entry.path) : []
      const offending = [...new Set([...dirty, ...committed])].sort()
      if (offending.length > 0) {
        return fail('UNAUTHORIZED_FILE_MODIFICATION', `read-only task ${task.task_id} changed ${offending.length} file(s)`, {
          offendingFiles: offending,
          partialDiff: yield* preserve(),
        })
      }
      yield* removeWorkerOp(repoRoot, missionId, task.worker_id)
    }
    return { ok: true, merged: false, noOp: true, mergedCommit: stagingHead, stagingHead }
  }

  if (!workerExists || workerHead === undefined) {
    return fail('WORKER_WORKTREE_MISSING', `${workerPath} or ${branch} does not exist`)
  }

  const dirty = yield* dirtyPathsOp(workerPath)
  if (dirty.length > 0) {
    return fail('DIRTY_WORKER_WORKTREE', `${workerPath} has ${dirty.length} uncommitted or untracked file(s); workers must commit their work`, {
      offendingFiles: dirty.sort(),
      partialDiff: yield* preserve(),
    })
  }

  const base = yield* forkPoint()
  const offending = unauthorizedChanges(yield* changedSinceOp(repoRoot, base, workerHead), task.edit_targets, verifyOutputs)
  if (offending.length > 0) {
    return fail('UNAUTHORIZED_FILE_MODIFICATION', `task ${task.task_id} changed file(s) outside its edit_targets`, {
      offendingFiles: offending,
      partialDiff: yield* preserve(),
    })
  }

  if (yield* isAncestorOp(repoRoot, workerHead, stagingHead)) {
    // No commits of its own: nothing to merge.
    yield* removeWorkerOp(repoRoot, missionId, task.worker_id)
    return { ok: true, merged: false, noOp: true, mergedCommit: stagingHead, stagingHead }
  }

  // A merge that git itself abandoned earlier (a lock, I/O) may have left MERGE_HEAD behind.
  if (yield* hasMergeHeadOp(staging)) {
    const leftoverError = yield* restoreStagingOp(staging, stagingHead)
    if (leftoverError !== undefined) return fail('MERGE_FAILED', `${staging} holds an unfinished merge that cannot be undone: ${leftoverError}`)
  }
  const stagingDirty = yield* dirtyPathsOp(staging)
  if (stagingDirty.length > 0) {
    return fail('STAGING_WORKTREE_DIRTY', `${staging} has uncommitted changes; refusing to merge`, { offendingFiles: stagingDirty })
  }

  // A merge refused by a held index.lock may already have written MERGE_HEAD: abort it before retrying.
  let merge: GitRun
  try {
    merge = yield {
      cwd: staging,
      args: [...SUPERVISOR_COMMIT_CONFIG, 'merge', '--no-ff', '--no-verify', '-m', `cswarm(${missionId}): merge ${task.task_id} (${task.worker_id})`, branch],
      undoBeforeRetry: ['merge', '--abort'],
    }
  } catch (error) {
    // A merge killed past its timeout (or unable to start): undo what it left and keep the worker's work.
    const causeCode = error instanceof CswarmError ? error.code : 'GIT_FAILED'
    const cleanupError = yield* restoreStagingOp(staging, stagingHead)
    const detail = `${causeCode}: ${thrownText(error).split('\n')[0]}${cleanupError === undefined ? '' : ` (restoring _staging also failed: ${cleanupError}; the next merge retries it)`}`
    return fail('MERGE_FAILED', `git merge of ${branch} into ${stagingBranchName(missionId)} did not finish: ${detail}`, { causeCode, partialDiff: yield* preserve() })
  }
  if (merge.status !== 0) {
    // Unmerged index entries mean a real conflict; none means git itself failed (a hook, a lock, I/O).
    const conflicting = splitZ((yield* gitOp(staging, ['diff', '--name-only', '-z', '--diff-filter=U'])).stdout).sort()
    const cleanupError = yield* restoreStagingOp(staging, stagingHead)
    const detail = `${merge.stderr || merge.stdout.trim()}${cleanupError === undefined ? '' : ` (restoring _staging also failed: ${cleanupError}; the next merge retries it)`}`
    if (conflicting.length > 0) {
      return fail('MERGE_CONFLICT', `merging ${branch} into ${stagingBranchName(missionId)} conflicts: ${detail}`, {
        conflictingFiles: conflicting,
        partialDiff: yield* preserve(),
      })
    }
    return fail('MERGE_FAILED', `git merge of ${branch} into ${stagingBranchName(missionId)} failed without a conflict: ${detail}`, {
      partialDiff: yield* preserve(),
    })
  }

  const mergedCommit = yield* stagingHeadOfOp(repoRoot, missionId)
  yield* removeWorkerOp(repoRoot, missionId, task.worker_id)
  return { ok: true, merged: true, noOp: false, mergedCommit, stagingHead: mergedCommit }
}

// ---------------------------------------------------------------------------------------------
// Wave end, abort and teardown

/** The `swarm/<mission_id>` commit a MERGED wave records, even when the wave made no commits. */
export async function finalizeWaveStagingHead(repoRootInput: string, missionId: string): Promise<string> {
  checkMissionId(missionId)
  return runGitOp(finalizeWaveStagingHeadOp(resolveRepoRoot(repoRootInput), missionId))
}

function* finalizeWaveStagingHeadOp(repoRoot: string, missionId: string): GitOp<string> {
  const head = yield* stagingHeadOfOp(repoRoot, missionId)
  const branchHead = yield* revParseOp(repoRoot, `refs/heads/${stagingBranchName(missionId)}`)
  if (branchHead !== head) throw new CswarmError('STAGING_BRANCH_MISMATCH', `${stagingBranchName(missionId)} is at ${branchHead ?? '?'}, its worktree at ${head}`)
  const dirty = yield* dirtyPathsOp(stagingWorktreePath(repoRoot))
  if (dirty.length > 0) throw new CswarmError('STAGING_WORKTREE_DIRTY', `${stagingWorktreePath(repoRoot)} has uncommitted changes`, dirty)
  return head
}

export type WorkerCleanup = { partialDiff?: PartialDiff; removedWorktree: boolean; deletedBranch: boolean }

/**
 * Saves the worker's partial diff, then removes its worktree and branch. `swarm/<mission_id>` is untouched.
 * `partialDiffAt` saves the diff there instead of the fixed `<task>.partial.diff` (#12: start-up recovery
 * never overwrites the one a failed run already named).
 */
export async function abortAndCleanupWorker(
  repoRootInput: string,
  missionId: string,
  taskId: string,
  workerId: string,
  baseCommit: string,
  editTargets?: readonly string[],
  partialDiffAt?: string,
): Promise<WorkerCleanup> {
  checkMissionId(missionId)
  checkWorkerId(workerId)
  checkTaskId(taskId)
  const repoRoot = resolveRepoRoot(repoRootInput)
  const path = workerWorktreePath(repoRoot, workerId)
  const partialDiff = existsSync(path) ? await runGitOp(capturePartialDiffOp(repoRoot, taskId, path, baseCommit, editTargets, partialDiffAt)) : undefined
  return { ...(partialDiff === undefined ? {} : { partialDiff }), ...(await runGitOp(removeWorkerOp(repoRoot, missionId, workerId))) }
}

/**
 * E4.2 (#40): removes the worker's worktree and branch without saving a partial diff: the fallback
 * when abortAndCleanupWorker cannot read the worktree (a setup killed half way). Never touches staging.
 */
export async function removeWorkerWorktree(repoRootInput: string, missionId: string, workerId: string, gitOptions: GitOptions = {}): Promise<{ removedWorktree: boolean; deletedBranch: boolean }> {
  checkMissionId(missionId)
  checkWorkerId(workerId)
  return runGitOp(removeWorkerOp(resolveRepoRoot(repoRootInput), missionId, workerId), gitOptions)
}

/** Removes `.swarm/wt/_staging`; deletes `swarm/<mission_id>` only when asked. */
export async function teardownStagingWorktree(
  repoRootInput: string,
  missionId: string,
  options: { deleteStagingBranch?: boolean; git?: GitOptions } = {},
): Promise<{ removedWorktree: boolean; deletedBranch: boolean }> {
  checkMissionId(missionId)
  return runGitOp(teardownStagingWorktreeOp(resolveRepoRoot(repoRootInput), missionId, options.deleteStagingBranch === true), options.git)
}

function* teardownStagingWorktreeOp(repoRoot: string, missionId: string, deleteStagingBranch: boolean): GitOp<{ removedWorktree: boolean; deletedBranch: boolean }> {
  const path = stagingWorktreePath(repoRoot)
  let removedWorktree = false
  if (existsSync(path)) {
    unlinkWorktreeDependencies(path)
    const out = yield* gitOp(repoRoot, ['worktree', 'remove', '--force', '--force', path])
    if (out.status !== 0) rmSync(path, { recursive: true, force: true })
    removedWorktree = true
  }
  yield* pruneWorktreesOp(repoRoot)
  let deletedBranch = false
  const branch = stagingBranchName(missionId)
  if (deleteStagingBranch && (yield* refExistsOp(repoRoot, `refs/heads/${branch}`))) {
    yield* mustGitOp(repoRoot, ['branch', '-D', '--', branch])
    deletedBranch = true
  }
  return { removedWorktree, deletedBranch }
}

// ---------------------------------------------------------------------------------------------
// Supervisor-side worker commits (workers have no git access of their own)

export type WorkerCommit = {
  /** True when a commit was made. */
  committed: boolean
  commit?: string
  /** Edit targets with changes, committed. */
  committedPaths: string[]
  /** Other dirty paths (verify artifacts, stray edits) discarded so the worktree is clean. */
  discardedPaths: string[]
}

/**
 * Commits exactly the worker's changed edit targets (force-added, so a .gitignore rule cannot hide
 * one) with `--no-verify` and no repository hooks, then discards every other change in the
 * worktree: build or test artifacts left by verify_cmd never reach `swarm/<mission_id>`.
 */
export async function commitWorkerEditTargets(repoRootInput: string, missionId: string, task: TaskPacket, message?: string, options: { verifyOutputs?: boolean } = {}): Promise<WorkerCommit> {
  checkMissionId(missionId)
  checkWorkerId(task.worker_id)
  checkTaskId(task.task_id)
  return runGitOp(commitWorkerEditTargetsOp(resolveRepoRoot(repoRootInput), missionId, task, message, options.verifyOutputs === true))
}

function* commitWorkerEditTargetsOp(repoRoot: string, missionId: string, task: TaskPacket, message: string | undefined, verifyOutputs: boolean): GitOp<WorkerCommit> {
  const path = workerWorktreePath(repoRoot, task.worker_id)
  if (!existsSync(path)) throw new CswarmError('WORKER_WORKTREE_MISSING', `${path} does not exist`)
  const branch = yield* currentBranchOfOp(path)
  if (branch !== workerBranchName(missionId, task.worker_id)) {
    throw new CswarmError('WORKER_BRANCH_MISMATCH', `${path} is on ${branch ?? 'a detached HEAD'}, not ${workerBranchName(missionId, task.worker_id)}`)
  }
  const targets = new Set(
    task.edit_targets.flatMap(spec => {
      const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
      return parsed.ok ? [parsed.filePath] : []
    }),
  )
  const dirty = yield* dirtyPathsOp(path)
  // Ignored-but-assigned targets never show in `git status`: probe them against HEAD directly.
  const forced = existingEditTargets(path, [...targets])
  const ignoredChanged: string[] = []
  for (const target of forced) {
    if (!dirty.includes(target) && (yield* gitOp(path, ['diff', '--quiet', 'HEAD', '--', literalPathspec(target)])).status !== 0) ignoredChanged.push(target)
  }
  const untrackedIgnored: string[] = []
  for (const target of forced) {
    if ((yield* gitOp(path, ['ls-files', '--error-unmatch', '--', literalPathspec(target)])).status !== 0 && !dirty.includes(target)) untrackedIgnored.push(target)
  }
  // v0.1.16: with verification on, the verify ledger and verify models are outputs too.
  const output = (item: string): boolean => targets.has(item) || proofArtifactGranted(item, verifyOutputs)
  const changedTargets = [...new Set([...dirty.filter(output), ...ignoredChanged, ...untrackedIgnored])].sort()
  const discardedPaths = dirty.filter(item => !output(item)).sort()

  let commit: string | undefined
  if (changedTargets.length > 0) {
    yield* mustGitOp(path, ['add', '-A', '-f', '--', ...changedTargets.map(literalPathspec)], 'GIT_FAILED')
    const staged = (yield* gitOp(path, ['diff', '--cached', '--quiet'])).status !== 0
    if (staged) {
      yield* mustGitOp(
        path,
        [...SUPERVISOR_COMMIT_CONFIG, 'commit', '--no-verify', '--quiet', '-m', message ?? `cswarm(${missionId}): ${task.task_id} (${task.worker_id})`],
        'GIT_FAILED',
      )
      commit = yield* revParseOp(path, 'HEAD')
    }
  }
  if (discardedPaths.length > 0 || (yield* dirtyPathsOp(path)).length > 0) {
    yield* mustGitOp(path, ['checkout', '--quiet', 'HEAD', '--', ...NOT_SWARM], 'GIT_FAILED')
    yield* mustGitOp(path, ['clean', '-fdq', '--', ...NOT_SWARM], 'GIT_FAILED')
  }
  return { committed: commit !== undefined, ...(commit === undefined ? {} : { commit }), committedPaths: commit === undefined ? [] : changedTargets, discardedPaths }
}

/**
 * The tree id the worktree would commit right now (tracked, untracked and assigned-but-ignored
 * edit targets; `.swarm/` excluded), computed in a throwaway index: two equal ids mean identical
 * content, so a verify that passed on one need not run again on the other.
 */
export async function worktreeTreeHash(repoRootInput: string, worktreePath: string, editTargets: readonly string[] = [], gitOptions: GitOptions = {}): Promise<string> {
  const repoRoot = resolveRepoRoot(repoRootInput)
  return runGitOp(worktreeTreeHashOp(repoRoot, worktreePath, editTargets), gitOptions)
}

function* worktreeTreeHashOp(repoRoot: string, worktreePath: string, editTargets: readonly string[]): GitOp<string> {
  ensureSwarmRoot(repoRoot)
  const tmpDir = join(repoRoot, '.swarm', 'tmp')
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  const tempIndex = join(tmpDir, `tree-index.${process.pid}.${randomBytes(6).toString('hex')}`)
  try {
    const env = { GIT_INDEX_FILE: tempIndex }
    yield* mustGitOp(worktreePath, ['read-tree', 'HEAD'], 'GIT_FAILED', env)
    yield* mustGitOp(worktreePath, ['add', '-A', '--', ...NOT_SWARM], 'GIT_FAILED', env)
    const forced = existingEditTargets(worktreePath, editTargets)
    if (forced.length > 0) yield* mustGitOp(worktreePath, ['add', '-f', '--', ...forced.map(literalPathspec)], 'GIT_FAILED', env)
    return (yield* mustGitOp(worktreePath, ['write-tree'], 'GIT_FAILED', env)).trim()
  } finally {
    rmSync(tempIndex, { force: true })
    rmSync(`${tempIndex}.lock`, { force: true })
  }
}

/** Worker worktree directories under `.swarm/wt/` (never `_staging`). */
/**
 * v0.1.18: the worker ids of a mission's `swarm-wt/<mission_id>/<worker>` branches, with or without
 * a worktree (a killed supervisor can leave either), so a reset leaves none for the next run.
 */
export function listWorkerBranchIds(repoRootInput: string, missionId: string): string[] {
  checkMissionId(missionId)
  const repoRoot = resolveRepoRoot(repoRootInput)
  const prefix = `refs/heads/${workerBranchName(missionId, '')}`
  // Sync is safe: a read-only ref listing at reset/abort time, off the hot path; it takes no lock.
  const out = runGit(repoRoot, ['for-each-ref', '--format=%(refname)', prefix])
  if (out.status !== 0) return []
  return out.stdout
    .split('\n')
    .filter(line => line.startsWith(prefix))
    .map(line => line.slice(prefix.length))
    .filter(id => WORKER_ID.test(id))
    .sort()
}

export function listWorkerWorktreeIds(repoRootInput: string): string[] {
  const repoRoot = resolveRepoRoot(repoRootInput)
  const dir = worktreesDir(repoRoot)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== '_staging' && WORKER_ID.test(entry.name))
    .map(entry => entry.name)
    .sort()
}

/** The commit the worker worktree was opened at (its fork point from `swarm/<mission_id>`). */
export function workerForkPoint(repoRootInput: string, missionId: string, workerId: string): string | undefined {
  checkMissionId(missionId)
  checkWorkerId(workerId)
  const repoRoot = resolveRepoRoot(repoRootInput)
  // Sync is safe: read-only rev-parse and merge-base at reset/abort time, off the hot path; no lock.
  const workerHead = revParse(repoRoot, `refs/heads/${workerBranchName(missionId, workerId)}`)
  const stagingHead = revParse(repoRoot, `refs/heads/${stagingBranchName(missionId)}`)
  if (workerHead === undefined || stagingHead === undefined) return workerHead ?? stagingHead
  const out = runGit(repoRoot, ['merge-base', stagingHead, workerHead])
  return out.status === 0 && SHA.test(out.stdout.trim()) ? out.stdout.trim() : stagingHead
}

/**
 * A digest of what a worker's commit would contain: the worktree's HEAD plus the exact bytes (or
 * absence, or symlink target) of every edit target. Only edit targets are ever committed, so two
 * equal fingerprints mean the verify that passed on one would see the same change on the other,
 * whatever build artifacts verify_cmd left beside them.
 */
export function editTargetsFingerprint(worktreePath: string, editTargets: readonly string[]): string {
  // Hot path (once per worker turn). It stays sync because it is a single read-only `rev-parse HEAD`
  // that takes no lock; the rest is file reads. Its transport.ts caller moves under #150.
  const head = revParse(worktreePath, 'HEAD') ?? 'unborn'
  const hash = createHash('sha256').update(`head ${head}\0`)
  const paths = [
    ...new Set(
      editTargets.flatMap(spec => {
        const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
        return parsed.ok ? [parsed.filePath] : []
      }),
    ),
  ].sort()
  for (const path of paths) {
    const abs = join(worktreePath, ...path.split('/'))
    hash.update(`path ${path}\0`)
    try {
      const stat = lstatSync(abs)
      if (stat.isSymbolicLink()) hash.update(`link ${readlinkSync(abs)}\0`)
      else if (stat.isFile()) hash.update('file ').update(readFileSync(abs)).update('\0')
      else hash.update('other\0')
    } catch {
      hash.update('absent\0')
    }
  }
  return hash.digest('hex')
}

// ---------------------------------------------------------------------------------------------
// Start-up recovery helpers (v0.2 E2.4, #12; supervisor/kernel/recover.ts)

/** One supervisor merge (`cswarm(<id>): merge <task> (<worker>)`) on `swarm/<mission_id>`. */
export type StagingMerge = { sha: string; tree: string; parents: string[]; taskId: string; workerId: string; recorded: boolean }

/**
 * The supervisor's `cswarm(<id>): merge <task> (<worker>)` commits on swarm/<id> since `baseCommit`,
 * oldest first, each marked `recorded` when the board lists it in completed_commits. A merge the
 * board never recorded is one a supervisor made and then died before its board write (A5c, F33).
 * No staging branch: none.
 */
export function stagingMerges(repoRootInput: string, missionId: string, baseCommit: string, recorded: readonly string[], gitOptions: GitOptions = {}): Promise<StagingMerge[]> {
  checkMissionId(missionId)
  return runGitOp(stagingMergesOp(resolveRepoRoot(repoRootInput), missionId, baseCommit, recorded), gitOptions)
}

const MERGE_SUBJECT = /^merge ([A-Za-z0-9][A-Za-z0-9._-]{0,63}) \(([A-Za-z0-9][A-Za-z0-9_-]{0,63}|[A-Za-z0-9][A-Za-z0-9_-]{0,47}\.a[1-9]\d{0,8})\)$/

function* stagingMergesOp(repoRoot: string, missionId: string, baseCommit: string, recorded: readonly string[]): GitOp<StagingMerge[]> {
  const out = yield* gitOp(repoRoot, ['log', '--merges', '--reverse', '--format=%H%x00%T%x00%P%x00%s', '--end-of-options', `${baseCommit}..refs/heads/${stagingBranchName(missionId)}`])
  if (out.status !== 0) return []
  const prefix = `cswarm(${missionId}): `
  const known = new Set(recorded)
  const found: StagingMerge[] = []
  for (const line of out.stdout.split('\n')) {
    const [sha, tree, parents, subject] = line.split('\0')
    if (sha === undefined || tree === undefined || parents === undefined || subject === undefined || !subject.startsWith(prefix)) continue
    const match = MERGE_SUBJECT.exec(subject.slice(prefix.length))
    // A subject naming no task still claims to be ours: kept with an empty task id, so it is never adopted.
    found.push({ sha, tree, parents: parents.split(' ').filter(Boolean), taskId: match?.[1] ?? '', workerId: match?.[2] ?? '', recorded: known.has(sha) })
  }
  return found
}

export type MergeProof = { ok: true } | { ok: false; why: string }

/**
 * #12: whether an unrecorded staging merge is provably the supervisor's merge of `task`'s own commit,
 * exactly as mergeWorkerIntoStaging makes it, so recovery may adopt it instead of refusing it:
 *   - its subject names the task and its worker (the plan's, or an attempt `<task>.a<n>`), and it lies on swarm/<id>'s first-parent line;
 *   - its second parent is the task commit commitWorkerEditTargets makes: one parent (a commit of
 *     swarm/<id>, the worker's fork point), the supervisor's identity and the task's subject, and
 *     changes that are not empty and stay inside the task's edit targets;
 *   - its tree is exactly the merge of its two parents (`git merge-tree`), so nothing was added.
 * Anything else is not proof: the merge is refused, as before.
 */
export function proveStagingMerge(repoRootInput: string, missionId: string, baseCommit: string, merge: StagingMerge, task: TaskPacket, options: { verifyOutputs?: boolean; git?: GitOptions } = {}): Promise<MergeProof> {
  checkMissionId(missionId)
  return runGitOp(proveStagingMergeOp(resolveRepoRoot(repoRootInput), missionId, baseCommit, merge, task, options.verifyOutputs === true), options.git)
}

function* proveStagingMergeOp(repoRoot: string, missionId: string, baseCommit: string, merge: StagingMerge, task: TaskPacket, verifyOutputs: boolean): GitOp<MergeProof> {
  const no = (why: string): MergeProof => ({ ok: false, why })
  // E4.2 (#40): the worker is the plan's, or one of the task's own attempt-scoped workers.
  const ownWorker = merge.workerId === task.worker_id || parseAttemptWorkerId(merge.workerId)?.taskId === task.task_id
  if (merge.taskId !== task.task_id || !ownWorker) return no('its subject does not name the task and its worker')
  if (isReadOnlyTask(task)) return no('a read-only task never merges')
  const [ours, theirs, ...more] = merge.parents
  if (ours === undefined || theirs === undefined || more.length > 0) return no('it does not have exactly two parents')
  const line = yield* gitOp(repoRoot, ['rev-list', '--first-parent', '--end-of-options', `${baseCommit}..refs/heads/${stagingBranchName(missionId)}`])
  if (line.status !== 0 || !line.stdout.split('\n').includes(merge.sha)) return no('it is not on the first-parent line of the staging branch')
  const meta = yield* gitOp(repoRoot, ['log', '-1', '--format=%P%x00%ae%x00%ce%x00%s', '--end-of-options', theirs])
  const [forkParents, author, committer, subject] = meta.stdout.replace(/\n$/, '').split('\0')
  const forks = (forkParents ?? '').split(' ').filter(Boolean)
  const fork = forks[0]
  if (meta.status !== 0 || fork === undefined || forks.length !== 1) return no('its task commit does not have exactly one parent')
  if (author !== SUPERVISOR_GIT_EMAIL || committer !== SUPERVISOR_GIT_EMAIL) return no('its task commit is not the supervisor\'s')
  if (!(subject ?? '').startsWith(`cswarm(${missionId}): ${task.task_id} `)) return no('its task commit does not name the task')
  if (!(yield* isAncestorOp(repoRoot, fork, ours))) return no('its task commit did not fork from the staging branch')
  const changes = yield* changedSinceOp(repoRoot, fork, theirs)
  if (changes.length === 0) return no('its task commit changes nothing')
  const outside = unauthorizedChanges(changes, task.edit_targets, verifyOutputs)
  if (outside.length > 0) return no(`its task commit changes file(s) outside the task's edit targets: ${outside.join(', ')}`)
  const merged = yield* gitOp(repoRoot, ['merge-tree', '--write-tree', '--end-of-options', ours, theirs])
  if (merged.status !== 0 || merged.stdout.split('\n')[0] !== merge.tree) return no('its tree is not the merge of its parents')
  return { ok: true }
}

export type StagingRestore = { restored: boolean; paths: string[]; mergeAborted: boolean; patch?: string }

/**
 * #12: puts a dirty `.swarm/wt/_staging` (a verify probe's leftovers, a merge a killed supervisor
 * left half done) back at its own HEAD, so a resume does not stop on STAGING_WORKTREE_DIRTY. Only
 * the staging worktree is touched, and only while it is on swarm/<mission_id>; its commits stay. What
 * is discarded is first saved, binary-safe, to `patchPath` (untracked files included).
 */
export function restoreDirtyStaging(repoRootInput: string, missionId: string, patchPath: string, gitOptions: GitOptions = {}): Promise<StagingRestore> {
  checkMissionId(missionId)
  return runGitOp(restoreDirtyStagingOp(resolveRepoRoot(repoRootInput), missionId, patchPath), gitOptions)
}

function* restoreDirtyStagingOp(repoRoot: string, missionId: string, patchPath: string): GitOp<StagingRestore> {
  const path = stagingWorktreePath(repoRoot)
  const untouched: StagingRestore = { restored: false, paths: [], mergeAborted: false }
  if (!existsSync(path) || (yield* currentBranchOfOp(path)) !== stagingBranchName(missionId)) return untouched
  const head = yield* revParseOp(path, 'HEAD')
  if (head === undefined) return untouched
  const merging = yield* hasMergeHeadOp(path)
  const dirty = [...new Set(yield* dirtyPathsOp(path))].sort()
  if (!merging && dirty.length === 0) return untouched
  const patch = yield* savedChangesOp(repoRoot, path, patchPath)
  const failed = yield* restoreStagingOp(path, head)
  if (failed !== undefined) throw new CswarmError('STAGING_WORKTREE_DIRTY', `${path} could not be put back at ${head.slice(0, 12)}: ${failed}`, dirty)
  return { restored: true, paths: dirty, mergeAborted: merging, ...(patch === undefined ? {} : { patch }) }
}

/** Writes the worktree's changes against HEAD (untracked files too) to `patchPath`; undefined when there are none. */
function* savedChangesOp(repoRoot: string, worktree: string, patchPath: string): GitOp<string | undefined> {
  ensureSwarmRoot(repoRoot)
  const tmpDir = join(repoRoot, '.swarm', 'tmp')
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  const tempIndex = join(tmpDir, `restore-index.${process.pid}.${randomBytes(6).toString('hex')}`)
  try {
    const env = { GIT_INDEX_FILE: tempIndex }
    yield* mustGitOp(worktree, ['read-tree', 'HEAD'], 'GIT_FAILED', env)
    yield* mustGitOp(worktree, ['add', '-A', '--', ...NOT_SWARM], 'GIT_FAILED', env)
    const diff = yield* mustGitOp(worktree, ['diff', '--cached', '--binary', '--no-ext-diff', 'HEAD', '--', ...NOT_SWARM], 'GIT_FAILED', env)
    if (diff === '') return undefined
    mkdirSync(dirname(patchPath), { recursive: true, mode: 0o700 })
    writeFileSync(patchPath, diff, { mode: 0o600 })
    return patchPath
  } finally {
    rmSync(tempIndex, { force: true })
    rmSync(`${tempIndex}.lock`, { force: true })
  }
}

/**
 * #12: a worker branch with no worktree (a supervisor killed after `git worktree remove`, before
 * `branch -D`) keeps commits the staging branch may lack. When it has any, their diff from the
 * worker's fork point is written to `patchPath` (binary-safe) so deleting the branch loses nothing;
 * undefined when there is nothing to save (no branch, or every commit already on swarm/<id>).
 */
export function saveWorkerBranchDiff(repoRootInput: string, missionId: string, workerId: string, forkCommit: string, patchPath: string, gitOptions: GitOptions = {}): Promise<string | undefined> {
  checkMissionId(missionId)
  checkWorkerId(workerId)
  return runGitOp(saveWorkerBranchDiffOp(resolveRepoRoot(repoRootInput), missionId, workerId, forkCommit, patchPath), gitOptions)
}

function* saveWorkerBranchDiffOp(repoRoot: string, missionId: string, workerId: string, forkCommit: string, patchPath: string): GitOp<string | undefined> {
  const ref = `refs/heads/${workerBranchName(missionId, workerId)}`
  if (!(yield* refExistsOp(repoRoot, ref))) return undefined
  const staging = `refs/heads/${stagingBranchName(missionId)}`
  const ahead = (yield* refExistsOp(repoRoot, staging)) ? yield* commitsAheadOp(repoRoot, staging, ref) : yield* commitsAheadOp(repoRoot, forkCommit, ref)
  if (ahead === 0) return undefined
  const diff = yield* mustGitOp(repoRoot, ['diff', '--binary', '--no-color', '--no-ext-diff', '--end-of-options', forkCommit, ref, '--', ...NOT_SWARM])
  if (diff === '') return undefined
  mkdirSync(dirname(patchPath), { recursive: true, mode: 0o700 })
  writeFileSync(patchPath, diff, { mode: 0o600 })
  return patchPath
}

// ---------------------------------------------------------------------------------------------
// #237: worktrees and branches a quarantined store leaves behind (`reset --force --remove-worktrees`)

/** A worktree git lists under `.swarm/wt/` (repo-relative POSIX path), with the branch it has checked out. */
export type LeftoverWorktree = { path: string; branch: string | null; locked: boolean }
/** The branch namespaces a run owns: its staging branch `swarm/<id>`, its workers' `swarm-wt/<id>/<worker>` and its merge queue's integration branches `swarm-q/<milestone>/<n>` (#54). */
const RUN_BRANCH_PREFIXES = ['refs/heads/swarm/', 'refs/heads/swarm-wt/', 'refs/heads/swarm-q/'] as const
const isRunBranchRef = (ref: string): boolean => RUN_BRANCH_PREFIXES.some(prefix => ref.startsWith(prefix))

/**
 * A `refs/heads/swarm/*`, `refs/heads/swarm-wt/*` or `refs/heads/swarm-q/*` branch, named without `refs/heads/`, with the commit it
 * pointed at (to restore it by hand). `symref`: the ref a symbolic branch points to; such a branch is never deleted.
 */
export type LeftoverBranch = { branch: string; sha: string; symref?: string }
export type SwarmLeftovers = { worktrees: LeftoverWorktree[]; branches: LeftoverBranch[] }
export type SwarmLeftoverRemoval = {
  removed: { worktrees: string[]; branches: LeftoverBranch[] }
  /** What was listed but kept, and why (a locked, dirty or mid-operation worktree, a branch still in use, a symbolic ref). */
  kept: { item: string; why: string }[]
  /** Set when the removal stopped part way (`CODE: message`); `removed` and `kept` hold what was done until then. */
  error?: string
}

type ListedWorktree = { path: string; branch: string | null; locked: boolean }

/** `git worktree list --porcelain -z`, every entry (the main checkout first). */
async function listedWorktrees(repoRoot: string, gitOptions: GitOptions = {}): Promise<ListedWorktree[]> {
  const out = await git({ cwd: repoRoot, args: ['worktree', 'list', '--porcelain', '-z'] }, gitOptions)
  if (out.status !== 0) throw new CswarmError('GIT_FAILED', `git worktree list failed: ${out.stderr.trim()}`)
  const entries: ListedWorktree[] = []
  let current: ListedWorktree | undefined
  for (const field of out.stdout.split('\0')) {
    if (field.startsWith('worktree ')) {
      current = { path: field.slice('worktree '.length), branch: null, locked: false }
      entries.push(current)
    } else if (current !== undefined && field.startsWith('branch ')) current.branch = field.slice('branch '.length)
    else if (current !== undefined && (field === 'locked' || field.startsWith('locked '))) current.locked = true
  }
  return entries
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** The git-dir files that mark an operation in progress in a worktree (its HEAD may be detached meanwhile). */
const IN_PROGRESS_MARKERS = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'] as const

/**
 * The operation in progress in the worktree at `path` (its first marker) and, for a rebase, the branch
 * being rebased (`refs/heads/...`, which git lists as detached meanwhile). Empty for none or an unreadable one.
 */
async function inProgressOf(path: string, gitOptions: GitOptions): Promise<{ marker?: string; headName?: string }> {
  if (!existsSync(path)) return {}
  const out = await git({ cwd: path, args: ['rev-parse', '--absolute-git-dir'] }, gitOptions)
  if (out.status !== 0) return {}
  const gitDir = out.stdout.trim()
  const marker = IN_PROGRESS_MARKERS.find(name => existsSync(join(gitDir, name)))
  let headName: string | undefined
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    try {
      const name = readFileSync(join(gitDir, dir, 'head-name'), 'utf8').trim()
      if (name.startsWith('refs/heads/')) headName = name
    } catch {
      // No rebase of a branch here.
    }
  }
  return { ...(marker === undefined ? {} : { marker }), ...(headName === undefined ? {} : { headName }) }
}

/**
 * What `reset --force --remove-worktrees` would remove: every worktree git lists strictly under
 * `<repo>/.swarm/wt/` (never the main checkout) and every `refs/heads/swarm/*`, `refs/heads/swarm-wt/*` and
 * `refs/heads/swarm-q/*` branch. Read-only. Directories under `.swarm/wt/` that git does not list, and every other branch
 * (`swarmy/*` included), are not listed. The caller must hold the board lock and have ruled out a live supervisor.
 */
export async function listSwarmLeftovers(repoRootInput: string, gitOptions: GitOptions = {}): Promise<SwarmLeftovers> {
  const repoRoot = resolveRepoRoot(repoRootInput)
  const listed = await listedWorktrees(repoRoot, gitOptions)
  const root = realOrResolved(repoRoot)
  const wtRoot = realOrResolved(worktreesDir(repoRoot))
  const worktrees: LeftoverWorktree[] = []
  for (const [index, entry] of listed.entries()) {
    const real = realOrResolved(entry.path)
    const rel = relative(wtRoot, real)
    if (index === 0 || real === root || rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
    worktrees.push({ path: ['.swarm', 'wt', ...rel.split(sep)].join('/'), branch: entry.branch === null ? null : entry.branch.replace(/^refs\/heads\//, ''), locked: entry.locked })
  }
  const refs = await git({ cwd: repoRoot, args: ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ...RUN_BRANCH_PREFIXES] }, gitOptions)
  if (refs.status !== 0) throw new CswarmError('GIT_FAILED', `git for-each-ref failed: ${refs.stderr.trim()}`)
  const branches: LeftoverBranch[] = []
  for (const line of refs.stdout.split('\n')) {
    const [ref, sha, symref] = line.split('\0')
    if (ref === undefined || sha === undefined || !isRunBranchRef(ref)) continue
    branches.push({ branch: ref.slice('refs/heads/'.length), sha, ...(symref === undefined || symref === '' ? {} : { symref }) })
  }
  // Code-unit order, as git sorts refs: the same on every locale.
  const byText = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0)
  worktrees.sort((a, b) => byText(a.path, b.path))
  branches.sort((a, b) => byText(a.branch, b.branch))
  return { worktrees, branches }
}

/**
 * Removes what `listSwarmLeftovers` listed, worktrees first, then branches. Never forces: a locked
 * worktree, one with uncommitted or untracked changes or an operation in progress (rebase, merge,
 * cherry-pick, revert, bisect), and a branch still checked out or being rebased anywhere (the main
 * checkout, a kept worktree) are kept and named in `kept`, as is a symbolic ref. Each worktree is
 * checked again against git's own list, so nothing outside `.swarm/wt/` is removed even if `leftovers`
 * was edited; with `.swarm/wt` itself a symlink nothing is removed. `git worktree remove` deletes a
 * clean worktree's git-ignored files with it. Never rejects: a failure part way returns what was done
 * until then, with `error`.
 */
export async function removeSwarmLeftovers(repoRootInput: string, leftovers: SwarmLeftovers, gitOptions: GitOptions = {}): Promise<SwarmLeftoverRemoval> {
  const result: SwarmLeftoverRemoval = { removed: { worktrees: [], branches: [] }, kept: [] }
  try {
    await removeLeftoversInto(resolveRepoRoot(repoRootInput), leftovers, gitOptions, result)
  } catch (error) {
    result.error = error instanceof CswarmError ? `${error.code}: ${error.message}` : `IO_ERROR: ${thrownText(error)}`
  }
  return result
}

/** removeSwarmLeftovers' work, recorded into `result` step by step so a failure keeps what was done. */
async function removeLeftoversInto(repoRoot: string, leftovers: SwarmLeftovers, gitOptions: GitOptions, result: SwarmLeftoverRemoval): Promise<void> {
  let wtIsLink = false
  try {
    wtIsLink = lstatSync(worktreesDir(repoRoot)).isSymbolicLink()
  } catch {
    // Absent: no worktree under it.
  }
  if (wtIsLink) {
    // A symlinked .swarm/wt/ points outside the repo: nothing under it is the run's to remove.
    for (const item of [...leftovers.worktrees.map(worktree => worktree.path), ...leftovers.branches.map(branch => branch.branch)]) {
      result.kept.push({ item, why: '.swarm/wt is a symlink' })
    }
    return
  }
  const still = await listSwarmLeftovers(repoRoot, gitOptions)
  // Branches being rebased in any worktree (git lists those as detached) stay with it.
  const inUse = new Set<string>()
  for (const entry of await listedWorktrees(repoRoot, gitOptions)) {
    const { headName } = await inProgressOf(entry.path, gitOptions)
    if (headName !== undefined) inUse.add(headName)
  }
  for (const worktree of leftovers.worktrees) {
    const current = still.worktrees.find(item => item.path === worktree.path)
    if (current === undefined) {
      result.kept.push({ item: worktree.path, why: 'git no longer lists it under .swarm/wt/' })
      continue
    }
    // Belt and braces: an unforced `git worktree remove` refuses a locked worktree itself.
    if (current.locked) {
      result.kept.push({ item: current.path, why: 'the worktree is locked' })
      continue
    }
    const path = join(repoRoot, ...current.path.split('/'))
    if (existsSync(path)) {
      // Belt and braces: an unforced `git worktree remove` refuses a dirty worktree itself.
      const status = await git({ cwd: path, args: ['status', '--porcelain', '--untracked-files=all'] }, gitOptions)
      if (status.status !== 0 || status.stdout.trim() !== '') {
        result.kept.push({ item: current.path, why: status.status !== 0 ? 'git status failed in it' : 'it has uncommitted or untracked changes' })
        continue
      }
      // git does not refuse this one: a rebase stopped on an edit step is clean and detached.
      const { marker } = await inProgressOf(path, gitOptions)
      if (marker !== undefined) {
        result.kept.push({ item: current.path, why: `an operation is in progress in it (${marker})` })
        continue
      }
      // The links first: removal must never walk into <repoRoot>/node_modules or vendor.
      unlinkWorktreeDependencies(path)
    }
    const out = await git({ cwd: repoRoot, args: ['worktree', 'remove', path] }, gitOptions)
    if (out.status === 0) {
      result.removed.worktrees.push(current.path)
      continue
    }
    result.kept.push({ item: current.path, why: out.stderr.trim().split('\n')[0] || 'git worktree remove failed' })
    // Kept: its dependency links go back, so it works as before.
    if (existsSync(path)) {
      try {
        linkWorktreeDependencies(repoRoot, path)
      } catch {
        // Best effort: the worktree itself is intact.
      }
    }
  }
  for (const entry of await listedWorktrees(repoRoot, gitOptions)) if (entry.branch !== null) inUse.add(entry.branch)
  for (const branch of leftovers.branches) {
    const listed = still.branches.find(item => item.branch === branch.branch)
    if (!isRunBranchRef(`refs/heads/${branch.branch}`) || listed === undefined) {
      result.kept.push({ item: branch.branch, why: 'it is no longer a swarm/*, swarm-wt/* or swarm-q/* branch' })
      continue
    }
    if (branch.symref !== undefined || listed.symref !== undefined) {
      result.kept.push({ item: branch.branch, why: `it is a symbolic ref to ${listed.symref ?? branch.symref}` })
      continue
    }
    if (inUse.has(`refs/heads/${branch.branch}`)) {
      result.kept.push({ item: branch.branch, why: 'it is checked out or being rebased in a worktree that stays' })
      continue
    }
    // Deleted only while it still points where it was listed (a moved branch is kept), and never through a symbolic ref.
    const out = await git({ cwd: repoRoot, args: ['update-ref', '--no-deref', '-d', `refs/heads/${branch.branch}`, branch.sha] }, gitOptions)
    if (out.status === 0) result.removed.branches.push(branch)
    else result.kept.push({ item: branch.branch, why: out.stderr.trim().split('\n')[0] || 'git update-ref -d failed' })
  }
}
