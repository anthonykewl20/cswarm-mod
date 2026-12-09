// Reads repository files for measurement in one of two modes, failing closed on anything that
// could inject bytes from outside the repository:
// - git object mode (`--commit`): tree entries and blobs of one commit, never the working tree;
// - working-tree mode: files under the repo root, with realpath containment on every lookup.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'

import { CswarmError, errnoOf, git, messageOf } from './support'

export type EntryKind = 'file' | 'directory' | 'missing'

export interface RepoReader {
  readonly source: 'git_commit' | 'working_tree'
  /** What a canonical repo path names. Throws a CswarmError on escape, symlink (git), submodule or reserved path. */
  inspect(path: string): EntryKind
  /** Like inspect, but never throws: anything unsafe reads as `unsafe` (used to probe import candidates). */
  probe(path: string): EntryKind | 'unsafe'
  /** The bytes of a path `inspect` called a file. */
  read(path: string): Buffer
  /** Regular files directly inside a directory ('' is the root), sorted. */
  listFiles(dir: string): string[]
}

/** `.swarm/` holds the receipt key and `.git/` the object store: neither is ever injected into a prompt. */
function assertNotReserved(path: string): void {
  const first = path.split('/')[0]
  if (first === '.swarm' || first === '.git') {
    throw new CswarmError('RESERVED_PATH', `${path} is inside ${first}/, which is never measured or injected`)
  }
}

function probeWith(inspect: (path: string) => EntryKind, path: string): EntryKind | 'unsafe' {
  try {
    return inspect(path)
  } catch {
    return 'unsafe'
  }
}

export class WorkingTreeReader implements RepoReader {
  readonly source = 'working_tree' as const
  private readonly root: string

  /** `root` must already be a realpath (resolveRepoRoot returns one). */
  constructor(root: string) {
    this.root = root
  }

  private within(real: string): boolean {
    return real.startsWith(this.root + sep)
  }

  private assertRealNotReserved(real: string, path: string): void {
    const rel = real.slice(this.root.length + 1)
    const first = rel.split(sep)[0]
    if (first === '.swarm' || first === '.git') {
      throw new CswarmError('RESERVED_PATH', `${path} resolves into ${first}/, which is never measured or injected`)
    }
  }

  inspect(path: string): EntryKind {
    assertNotReserved(path)
    const abs = join(this.root, path)
    let isLink: boolean
    try {
      isLink = lstatSync(abs).isSymbolicLink()
    } catch (error) {
      const code = errnoOf(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') return this.checkMissing(path)
      throw new CswarmError('IO_ERROR', `cannot stat ${path}: ${messageOf(error)}`)
    }
    let real: string
    try {
      real = realpathSync(abs)
    } catch (error) {
      throw new CswarmError(
        'PATH_ESCAPE',
        `${path} is ${isLink ? 'a dangling symlink' : 'unresolvable'} (${errnoOf(error) ?? messageOf(error)}); refusing to follow it`,
      )
    }
    if (!this.within(real)) throw new CswarmError('PATH_ESCAPE', `${path} resolves outside the repository (${real})`)
    this.assertRealNotReserved(real, path)
    const stat = statSync(real)
    if (stat.isDirectory()) return 'directory'
    if (!stat.isFile()) throw new CswarmError('NOT_REGULAR_FILE', `${path} is not a regular file`)
    return 'file'
  }

  /** A path that does not exist yet: its deepest existing ancestor must be a directory inside the repo. */
  private checkMissing(path: string): EntryKind {
    const parts = path.split('/')
    for (let depth = parts.length - 1; depth >= 0; depth--) {
      const ancestor = parts.slice(0, depth).join('/')
      const abs = ancestor === '' ? this.root : join(this.root, ancestor)
      try {
        lstatSync(abs)
      } catch {
        continue
      }
      let real: string
      try {
        real = realpathSync(abs)
      } catch (error) {
        throw new CswarmError('PATH_ESCAPE', `${path}: ancestor ${ancestor} is a dangling symlink (${errnoOf(error) ?? messageOf(error)})`)
      }
      if (real !== this.root && !this.within(real)) {
        throw new CswarmError('PATH_ESCAPE', `${path}: ancestor ${ancestor} resolves outside the repository (${real})`)
      }
      if (real !== this.root) this.assertRealNotReserved(real, path)
      if (!statSync(real).isDirectory()) {
        throw new CswarmError('PARENT_NOT_DIRECTORY', `${path}: ancestor ${ancestor} is not a directory`)
      }
      return 'missing'
    }
    return 'missing'
  }

  probe(path: string): EntryKind | 'unsafe' {
    return probeWith(p => this.inspect(p), path)
  }

  read(path: string): Buffer {
    if (this.inspect(path) !== 'file') throw new CswarmError('IS_DIRECTORY', `${path} is not a file`)
    try {
      return readFileSync(realpathSync(join(this.root, path)))
    } catch (error) {
      if (errnoOf(error) === 'EISDIR') throw new CswarmError('IS_DIRECTORY', `${path} is a directory`)
      throw new CswarmError('IO_ERROR', `cannot read ${path}: ${messageOf(error)}`)
    }
  }

  listFiles(dir: string): string[] {
    const abs = dir === '' ? this.root : join(this.root, dir)
    let names: string[]
    try {
      names = readdirSync(abs)
    } catch {
      return []
    }
    return names
      .map(name => (dir === '' ? name : `${dir}/${name}`))
      .filter(path => this.probe(path) === 'file')
      .sort()
  }
}

type TreeEntry = { mode: string; type: string; oid: string }

const GIT_SYMLINK_MODE = '120000'
const GIT_SUBMODULE_MODE = '160000'

export class GitObjectReader implements RepoReader {
  readonly source = 'git_commit' as const
  private readonly root: string
  private readonly commit: string
  private readonly tree = new Map<string, TreeEntry>()

  /** Loads the commit's whole tree once (`ls-tree -r -t -z`): lookups are then map reads. */
  constructor(root: string, commit: string) {
    this.root = root
    this.commit = commit
    const out = git(root, ['ls-tree', '-r', '-t', '-z', '--full-tree', commit])
    if (out.status !== 0) throw new CswarmError('INVALID_GIT_COMMIT', `cannot list the tree of ${commit}: ${out.stderr}`)
    for (const record of out.stdout.toString('utf8').split('\0')) {
      if (record === '') continue
      const tab = record.indexOf('\t')
      const [mode, type, oid] = record.slice(0, tab).split(' ')
      if (mode !== undefined && type !== undefined && oid !== undefined) this.tree.set(record.slice(tab + 1), { mode, type, oid })
    }
  }

  private entryKind(path: string, entry: TreeEntry): EntryKind {
    if (entry.mode === GIT_SYMLINK_MODE) {
      throw new CswarmError('GIT_SYMLINK_UNSUPPORTED', `${path} is a symlink (mode 120000) in ${this.commit}; symlinks are never followed`)
    }
    if (entry.mode === GIT_SUBMODULE_MODE) {
      throw new CswarmError('GIT_SUBMODULE_UNSUPPORTED', `${path} is a submodule (mode 160000) in ${this.commit}`)
    }
    if (entry.type === 'tree') return 'directory'
    if (entry.type === 'blob') return 'file'
    throw new CswarmError('NOT_REGULAR_FILE', `${path} is a ${entry.type} in ${this.commit}`)
  }

  inspect(path: string): EntryKind {
    assertNotReserved(path)
    const entry = this.tree.get(path)
    if (entry !== undefined) return this.entryKind(path, entry)
    // Absent: no ancestor may be a symlink, submodule or file in this commit.
    const parts = path.split('/')
    for (let depth = 1; depth < parts.length; depth++) {
      const ancestor = parts.slice(0, depth).join('/')
      const found = this.tree.get(ancestor)
      if (found === undefined) break
      const kind = this.entryKind(ancestor, found)
      if (kind !== 'directory') throw new CswarmError('PARENT_NOT_DIRECTORY', `${path}: ancestor ${ancestor} is not a directory in ${this.commit}`)
    }
    return 'missing'
  }

  probe(path: string): EntryKind | 'unsafe' {
    return probeWith(p => this.inspect(p), path)
  }

  read(path: string): Buffer {
    if (this.inspect(path) !== 'file') throw new CswarmError('IS_DIRECTORY', `${path} is a directory in ${this.commit}`)
    const entry = this.tree.get(path) as TreeEntry
    const out = git(this.root, ['cat-file', 'blob', entry.oid])
    if (out.status !== 0) throw new CswarmError('IO_ERROR', `cannot read ${this.commit}:${path}: ${out.stderr}`)
    return out.stdout
  }

  listFiles(dir: string): string[] {
    const prefix = dir === '' ? '' : `${dir}/`
    const files: string[] = []
    for (const [path, entry] of this.tree) {
      if (!path.startsWith(prefix) || path.slice(prefix.length).includes('/')) continue
      if (entry.type === 'blob' && entry.mode !== GIT_SYMLINK_MODE) files.push(path)
    }
    return files.sort()
  }
}
