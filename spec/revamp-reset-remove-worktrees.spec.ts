// v0.2 E2.16 (#237) · `reset --force --remove-worktrees`, design §3.2.
//
// A store nobody can read is quarantined by `reset --force` (#14) with its worktrees and branches left
// behind. The opt-in `--remove-worktrees` also removes what git lists under `.swarm/wt/` and on
// `refs/heads/swarm/*` and `refs/heads/swarm-wt/*`: listed before any removal (a `cleanup_plan` line), then again as removed or
// kept. It never forces (a dirty or locked worktree stays, and so does a branch still checked out),
// never touches the main checkout, a worktree outside `.swarm/wt/` or a branch outside `swarm/*` and
// `swarm-wt/*` (`swarmy/x` included), and with a live supervisor nothing moves at all. Without the flag
// nothing but the store moves; a readable store is archived instead, and the result says nothing was removed.
// Real git repos and worktrees in temp dirs.

import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { boardPath, initBoard, quarantineStore } from '../supervisor/board-store'
import { main } from '../supervisor/cli'
import type { SwarmLeftovers } from '../supervisor/worktree-manager'
import { anchorOf, missionOf, repoWith } from './engine-fixtures'
import { cleanupTemp, expectNames, tempDir } from './helpers'
import type { TempRepo } from './helpers'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

// Real disk I/O and git under machine load: no assertion is on time.
vi.setConfig({ testTimeout: 60_000 })

const TORN = '{"schema_version": 1, "mission": '

/** Each stdout line of one CLI run, parsed. */
async function cli(args: string[]): Promise<{ code: number; lines: Record<string, unknown>[] }> {
  let out = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
  const code = await main(args)
  vi.restoreAllMocks()
  return { code, lines: out.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>) }
}

type Fixture = { repo: TempRepo; outside: string; outsideWorker: string }

/**
 * An unreadable store (torn board.json, no board log) beside what a run leaves: `_staging` on swarm/m1,
 * a worker on swarm-wt/m1/w1, a swarm/* branch with no worktree, the user's `feature` branch, a worktree
 * outside `.swarm/wt/` on swarm/outside, another on the worker branch swarm-wt/m1/w9, the branch
 * `swarmy/x` (prefixed swarm, outside both namespaces), and a directory under `.swarm/wt/` git does not list.
 * `board`: board.json's text (default torn); null writes none.
 */
function leftovers(board: string | null = TORN): Fixture {
  const repo = repoWith()
  mkdirSync(join(repo.root, '.swarm'), { recursive: true })
  if (board !== null) writeFileSync(boardPath(repo.root), board)
  repo.git('worktree', 'add', '-q', join(repo.root, '.swarm', 'wt', '_staging'), '-b', 'swarm/m1')
  repo.git('worktree', 'add', '-q', join(repo.root, '.swarm', 'wt', 'w1'), '-b', 'swarm-wt/m1/w1')
  repo.git('branch', 'swarm/m0-old')
  repo.git('branch', 'feature')
  repo.git('branch', 'swarmy/x')
  const outside = join(tempDir(), 'outside')
  repo.git('worktree', 'add', '-q', outside, '-b', 'swarm/outside')
  const outsideWorker = join(tempDir(), 'outside-worker')
  repo.git('worktree', 'add', '-q', outsideWorker, '-b', 'swarm-wt/m1/w9')
  mkdirSync(join(repo.root, '.swarm', 'wt', 'stray'), { recursive: true })
  writeFileSync(join(repo.root, '.swarm', 'wt', 'stray', 'kept.txt'), 'not a worktree\n')
  return { repo, outside, outsideWorker }
}

/** What git reports: every worktree path and every local branch. */
function gitState(repo: TempRepo): { worktrees: string[]; branches: string[] } {
  const worktrees = repo
    .git('worktree', 'list', '--porcelain')
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length))
    .sort()
  const branches = repo.git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort()
  return { worktrees, branches }
}

describe('reset --force --remove-worktrees (#237)', () => {
  it('is off by default: without it the quarantine removes no worktree or branch; with it, they go', async () => {
    const plain = leftovers()
    const before = gitState(plain.repo)
    const forced = await cli(['reset', '--repo', plain.repo.root, '--force', '--json'])
    expect(forced.code).toBe(0)
    expect(forced.lines).toHaveLength(1)
    expect(forced.lines[0]).toMatchObject({ ok: true, quarantined: true })
    expect(Object.keys(forced.lines[0] as object)).not.toContain('cleanup')
    expect(gitState(plain.repo)).toEqual(before)

    // The flag needs --force: alone it is refused and nothing is touched.
    const opted = leftovers()
    const untouched = gitState(opted.repo)
    const alone = await cli(['reset', '--repo', opted.repo.root, '--remove-worktrees', '--json'])
    expect(alone.code).toBe(2)
    expect(alone.lines[0]).toMatchObject({ ok: false, error: { code: 'USAGE' } })
    expectNames(JSON.stringify(alone.lines[0]), '--force', '--remove-worktrees')
    expect(gitState(opted.repo)).toEqual(untouched)
    expect(existsSync(boardPath(opted.repo.root))).toBe(true)

    // The same leftovers with the flag: the .swarm/wt/ worktrees are gone.
    const removed = await cli(['reset', '--repo', opted.repo.root, '--force', '--remove-worktrees', '--json'])
    expect(removed.code).toBe(0)
    expect(gitState(opted.repo).worktrees).toEqual([opted.outside, opted.outsideWorker, opted.repo.root].sort())
  })

  it('lists every worktree and branch before removing any, lists them again after, and touches nothing outside .swarm/wt/, swarm/* and swarm-wt/*', async () => {
    const { repo, outside, outsideWorker } = leftovers()
    // An extra commit on swarm/m0-old, so each listed sha is the branch's own.
    repo.git('worktree', 'add', '-q', join(repo.root, '.swarm', 'wt', 'tmp'), 'swarm/m0-old')
    repo.git('-C', join(repo.root, '.swarm', 'wt', 'tmp'), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'old')
    repo.git('worktree', 'remove', join(repo.root, '.swarm', 'wt', 'tmp'))
    const shas = new Map(['swarm-wt/m1/w1', 'swarm-wt/m1/w9', 'swarm/m0-old', 'swarm/m1', 'swarm/outside'].map(branch => [branch, repo.git('rev-parse', `refs/heads/${branch}`)]))
    const sha = (branch: string): string => shas.get(branch) as string
    expect(sha('swarm/m0-old')).not.toBe(sha('swarm/m1'))
    const run = await cli(['reset', '--repo', repo.root, '--force', '--remove-worktrees', '--json'])
    expect(run.code).toBe(0)
    expect(run.lines).toHaveLength(2)

    // 1. The plan, written before any removal.
    const plan = run.lines[0]?.cleanup_plan as SwarmLeftovers
    expect(plan.worktrees.map(item => [item.path, item.branch])).toEqual([
      ['.swarm/wt/_staging', 'swarm/m1'],
      ['.swarm/wt/w1', 'swarm-wt/m1/w1'],
    ])
    expect(plan.branches).toEqual([
      { branch: 'swarm-wt/m1/w1', sha: sha('swarm-wt/m1/w1') },
      { branch: 'swarm-wt/m1/w9', sha: sha('swarm-wt/m1/w9') },
      { branch: 'swarm/m0-old', sha: sha('swarm/m0-old') },
      { branch: 'swarm/m1', sha: sha('swarm/m1') },
      { branch: 'swarm/outside', sha: sha('swarm/outside') },
    ])

    // 2. The result: what was removed and what was kept, beside the quarantine itself.
    const result = run.lines[1] as Record<string, unknown> & { cleanup: { planned: SwarmLeftovers; removed: { worktrees: string[]; branches: { branch: string }[] }; kept: { item: string }[] } }
    expect(result).toMatchObject({ ok: true, quarantined: true, moved: ['board.json'] })
    expect(result.cleanup.planned).toEqual(plan)
    expect(result.cleanup.removed.worktrees).toEqual(['.swarm/wt/_staging', '.swarm/wt/w1'])
    // The worker's worktree and its swarm-wt/ branch both go.
    expect(result.cleanup.removed.branches.map(item => item.branch)).toEqual(['swarm-wt/m1/w1', 'swarm/m0-old', 'swarm/m1'])
    // swarm-wt/m1/w9 and swarm/outside are checked out in worktrees outside .swarm/wt/, which stay.
    expect(result.cleanup.kept.map(item => item.item)).toEqual(['swarm-wt/m1/w9', 'swarm/outside'])

    // 3. What git reports now: the main checkout, the outside worktree and every non-swarm/* branch are as they were.
    expect(gitState(repo)).toEqual({ worktrees: [outside, outsideWorker, repo.root].sort(), branches: ['feature', 'main', 'swarm-wt/m1/w9', 'swarm/outside', 'swarmy/x'] })
    expect(repo.git('symbolic-ref', 'HEAD')).toBe('refs/heads/main')
    expect(existsSync(join(outside, 'src', 'index.ts'))).toBe(true)
    expect(existsSync(join(outsideWorker, 'src', 'index.ts'))).toBe(true)
    // A directory git does not list is not removed.
    expect(existsSync(join(repo.root, '.swarm', 'wt', 'stray', 'kept.txt'))).toBe(true)
  })

  it('never forces: a dirty or locked .swarm/wt/ worktree stays with its branch, and the plan is given while every worktree still exists', async () => {
    const { repo } = leftovers()
    const dirty = join(repo.root, '.swarm', 'wt', 'w2')
    const locked = join(repo.root, '.swarm', 'wt', 'w3')
    repo.git('worktree', 'add', '-q', dirty, '-b', 'swarm/dirty')
    repo.git('worktree', 'add', '-q', locked, '-b', 'swarm/locked')
    repo.git('worktree', 'lock', locked)
    writeFileSync(join(dirty, 'unsaved.txt'), 'work in progress\n')

    let existedAtPlan: boolean[] = []
    const result = await quarantineStore(repo.root, 'INVALID_BOARD: torn', {
      removeWorktrees: true,
      onCleanupPlan: plan => {
        existedAtPlan = plan.worktrees.map(item => existsSync(join(repo.root, ...item.path.split('/'))))
      },
    })
    expect(result.quarantined).toBe(true)
    const cleanup = (result as { cleanup?: { planned: SwarmLeftovers; removed: { worktrees: string[] }; kept: { item: string }[] } }).cleanup
    expect(cleanup?.planned.worktrees.map(item => item.path)).toEqual(['.swarm/wt/_staging', '.swarm/wt/w1', '.swarm/wt/w2', '.swarm/wt/w3'])
    expect(existedAtPlan).toEqual([true, true, true, true])
    expect(cleanup?.removed.worktrees).toEqual(['.swarm/wt/_staging', '.swarm/wt/w1'])
    expect(cleanup?.kept.map(item => item.item).sort()).toEqual(['.swarm/wt/w2', '.swarm/wt/w3', 'swarm-wt/m1/w9', 'swarm/dirty', 'swarm/locked', 'swarm/outside'])
    expect(existsSync(join(dirty, 'unsaved.txt'))).toBe(true)
    expect(existsSync(locked)).toBe(true)
    expect(existsSync(join(repo.root, '.swarm', 'wt', '_staging'))).toBe(false)
    expect(gitState(repo).branches).toEqual(['feature', 'main', 'swarm-wt/m1/w9', 'swarm/dirty', 'swarm/locked', 'swarm/outside', 'swarmy/x'])
  })

  it('removes nothing while a live supervisor owns the store', async () => {
    // The parent process is alive and is not this one.
    const { repo } = leftovers(JSON.stringify({ supervisor_pid: process.ppid, status: 42 }))
    const before = gitState(repo)
    const run = await cli(['reset', '--repo', repo.root, '--force', '--remove-worktrees', '--json'])
    expect(run.code).toBe(1)
    expect(run.lines).toHaveLength(1)
    expect(run.lines[0]).toMatchObject({ ok: false, error: { code: 'SWARM_ALREADY_RUNNING' } })
    expect(gitState(repo)).toEqual(before)
    expect(existsSync(boardPath(repo.root))).toBe(true)
  })

  it('a readable store is archived, not quarantined: the result says no worktree or branch was removed', async () => {
    const { repo } = leftovers(null)
    await initBoard({ repoRoot: repo.root, mission: missionOf(anchorOf(['OC-1'], [])), status: 'DONE' })
    const run = await cli(['reset', '--repo', repo.root, '--force', '--remove-worktrees', '--json'])
    expect(run.code).toBe(0)
    expect(run.lines).toHaveLength(1)
    expect(run.lines[0]).toMatchObject({ ok: true, cleanup: { skipped: 'store_readable' } })
    expect(Object.keys(run.lines[0] as object)).not.toContain('quarantined')
    expect(typeof (run.lines[0]?.cleanup as { detail?: unknown }).detail).toBe('string')
    // None of the run's leftovers was removed by the flag.
    expect(gitState(repo).branches).toEqual(['feature', 'main', 'swarm-wt/m1/w1', 'swarm-wt/m1/w9', 'swarm/m0-old', 'swarm/m1', 'swarm/outside', 'swarmy/x'])
  })
})

describe('reset --force --remove-worktrees: what it must never remove (#237 review)', () => {
  type Cleanup = { planned?: SwarmLeftovers; removed: { worktrees: string[]; branches: { branch: string }[] }; kept: { item: string; why: string }[]; error?: string }
  const cleanupOf = (result: Awaited<ReturnType<typeof quarantineStore>>): Cleanup => (result as { cleanup: Cleanup }).cleanup
  const keptItems = (cleanup: Cleanup): string[] => cleanup.kept.map(item => item.item)

  it('a swarm/* branch that is a symbolic ref is kept, and the branch it points to is never deleted through it', async () => {
    const { repo } = leftovers()
    const main = repo.git('rev-parse', 'refs/heads/main')
    repo.git('symbolic-ref', 'refs/heads/swarm/alias', 'refs/heads/main')
    const cleanup = cleanupOf(await quarantineStore(repo.root, 'INVALID_BOARD: torn', { removeWorktrees: true }))
    expect(cleanup.planned?.branches.find(item => item.branch === 'swarm/alias')?.symref).toBe('refs/heads/main')
    expect(keptItems(cleanup)).toContain('swarm/alias')
    expect(cleanup.removed.branches.map(item => item.branch)).not.toContain('swarm/alias')
    expect(repo.git('rev-parse', 'refs/heads/main')).toBe(main)
    expect(repo.git('symbolic-ref', 'refs/heads/swarm/alias')).toBe('refs/heads/main')
  })

  it('a merge queue integration branch (swarm-q/<milestone>/<n>, #54) is listed and removed', async () => {
    const { repo } = leftovers()
    repo.git('branch', 'swarm-q/m1/3')
    const tip = repo.git('rev-parse', 'refs/heads/swarm-q/m1/3')
    const cleanup = cleanupOf(await quarantineStore(repo.root, 'INVALID_BOARD: torn', { removeWorktrees: true }))
    expect(cleanup.planned?.branches).toContainEqual({ branch: 'swarm-q/m1/3', sha: tip })
    expect(cleanup.removed.branches.map(item => item.branch)).toContain('swarm-q/m1/3')
    expect(gitState(repo).branches).not.toContain('swarm-q/m1/3')
  })

  it('a .swarm/wt/ worktree stopped mid-rebase (clean, detached) is kept with the branch it is rebasing', async () => {
    const { repo } = leftovers()
    const path = join(repo.root, '.swarm', 'wt', 'rb')
    repo.git('worktree', 'add', '-q', path, '-b', 'swarm/rb')
    writeFileSync(join(path, 'rb.txt'), 'rebased\n')
    repo.git('-C', path, 'add', 'rb.txt')
    repo.git('-C', path, 'commit', '-q', '-m', 'rb')
    const tip = repo.git('rev-parse', 'refs/heads/swarm/rb')
    // An `edit` step stops the rebase with a clean tree and a detached HEAD.
    repo.git('-C', path, '-c', 'sequence.editor=sed -i -e 1s/^pick/edit/', 'rebase', '-q', '-i', 'HEAD~1')
    expect(repo.git('-C', path, 'status', '--porcelain')).toBe('')
    const cleanup = cleanupOf(await quarantineStore(repo.root, 'INVALID_BOARD: torn', { removeWorktrees: true }))
    expect(cleanup.removed.worktrees).not.toContain('.swarm/wt/rb')
    expect(keptItems(cleanup)).toEqual(expect.arrayContaining(['.swarm/wt/rb', 'swarm/rb']))
    expect(existsSync(join(path, 'rb.txt'))).toBe(true)
    expect(repo.git('rev-parse', 'refs/heads/swarm/rb')).toBe(tip)
  })

  it('a branch that moves after the plan is kept at its new commit', async () => {
    const { repo } = leftovers()
    const moved = repo.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'moved')
    const cleanup = cleanupOf(
      await quarantineStore(repo.root, 'INVALID_BOARD: torn', {
        removeWorktrees: true,
        onCleanupPlan: () => {
          repo.git('update-ref', 'refs/heads/swarm/m0-old', moved)
        },
      }),
    )
    expect(keptItems(cleanup)).toContain('swarm/m0-old')
    expect(cleanup.removed.branches.map(item => item.branch)).not.toContain('swarm/m0-old')
    expect(repo.git('rev-parse', 'refs/heads/swarm/m0-old')).toBe(moved)
  })

  it('a git failure part way keeps the quarantine result, what was already removed, and the error', async () => {
    const { repo } = leftovers()
    // A git that refuses `worktree list` once _staging is gone: after the worktree removals, before the branches.
    const fake = join(tempDir(), 'git-fails-late')
    const staging = join(repo.root, '.swarm', 'wt', '_staging')
    writeFileSync(fake, `#!/bin/sh\ncase "$*" in *"worktree list"*) [ -d '${staging}' ] || { echo refused >&2; exit 1; } ;; esac\nexec git "$@"\n`)
    chmodSync(fake, 0o755)
    const result = await quarantineStore(repo.root, 'INVALID_BOARD: torn', { removeWorktrees: true, git: { binary: fake } })
    expect(result).toMatchObject({ quarantined: true, moved: ['board.json'] })
    expect(existsSync(join(repo.root, (result as { quarantine_dir: string }).quarantine_dir, 'board.json'))).toBe(true)
    const cleanup = cleanupOf(result)
    expect(cleanup.removed.worktrees).toEqual(['.swarm/wt/_staging', '.swarm/wt/w1'])
    expect(cleanup.removed.branches).toEqual([])
    expect(cleanup.error?.split(':')[0]).toBe('GIT_FAILED')
    expect(existsSync(staging)).toBe(false)
  })

  it('a git failure before the plan keeps the quarantine result and reports the error, with nothing planned or removed', async () => {
    const { repo } = leftovers()
    const fake = join(tempDir(), 'git-no-refs')
    writeFileSync(fake, `#!/bin/sh\ncase "$*" in *for-each-ref*) echo refused >&2; exit 1 ;; esac\nexec git "$@"\n`)
    chmodSync(fake, 0o755)
    const before = gitState(repo)
    const result = await quarantineStore(repo.root, 'INVALID_BOARD: torn', { removeWorktrees: true, git: { binary: fake } })
    expect(result).toMatchObject({ quarantined: true, moved: ['board.json'] })
    const cleanup = cleanupOf(result)
    expect(Object.keys(cleanup)).not.toContain('planned')
    expect(cleanup.removed).toEqual({ worktrees: [], branches: [] })
    expect(cleanup.error?.split(':')[0]).toBe('GIT_FAILED')
    expect(gitState(repo)).toEqual(before)
  })

  it('a .swarm/wt that is itself a symlink: everything is kept and the reason given', async () => {
    const repo = repoWith()
    mkdirSync(join(repo.root, '.swarm'), { recursive: true })
    writeFileSync(boardPath(repo.root), TORN)
    const target = tempDir()
    symlinkSync(target, join(repo.root, '.swarm', 'wt'))
    repo.git('worktree', 'add', '-q', join(repo.root, '.swarm', 'wt', 'w5'), '-b', 'swarm/w5')
    const cleanup = cleanupOf(await quarantineStore(repo.root, 'INVALID_BOARD: torn', { removeWorktrees: true }))
    expect(cleanup.planned?.worktrees.map(item => item.path)).toEqual(['.swarm/wt/w5'])
    expect(cleanup.removed).toEqual({ worktrees: [], branches: [] })
    expect(keptItems(cleanup)).toEqual(['.swarm/wt/w5', 'swarm/w5'])
    expect(existsSync(join(target, 'w5', 'src', 'index.ts'))).toBe(true)
    expect(repo.git('rev-parse', '--verify', '-q', 'refs/heads/swarm/w5')).not.toBe('')
  })
})

