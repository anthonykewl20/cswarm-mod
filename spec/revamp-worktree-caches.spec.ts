// #31 (design §3.8 dependency isolation, audit §2.5): every cswarm worktree links the primary
// checkout's node_modules, so a tool's default cache would be shared by parallel verifies. A command
// run in `.swarm/wt/<name>` gets its own cache dirs, kept in that worktree's git dir (outside the
// working tree) and removed with the worktree.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { WORKTREE_CACHE_ENV, buildRunnerEnv, runDeterministicCommand, worktreeCacheDir } from '../supervisor/deterministic-runner'
import { abortAndCleanupWorker, createRedCheckWorktreeAsync, createWorkerWorktree, initStagingWorktree, removeRedCheckWorktreeAsync, teardownStagingWorktree, worktreeChangedPaths } from '../supervisor/worktree-manager'
import { cleanupTemp, tempDir, tempRepo } from './helpers'

const MISSION_ID = 'worktree-caches'

afterAll(cleanupTemp)

/** A fixture verify: writes a marker into each cache dir it was given and prints those dirs. */
const CACHE_WRITER = [
  ...WORKTREE_CACHE_ENV.map(([name]) => `mkdir -p "$${name}" && printf %s "$PWD" > "$${name}/owner"`),
  `printf '%s\\n' ${WORKTREE_CACHE_ENV.map(([name]) => `"$${name}"`).join(' ')}`,
].join(' && ')

function sharedCacheEnv(shared: string): NodeJS.ProcessEnv {
  return { ...process.env, ...Object.fromEntries(WORKTREE_CACHE_ENV.map(([name]) => [name, join(shared, name)])) }
}

async function runWriter(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const run = await runDeterministicCommand({ cmd: CACHE_WRITER, cwd, logPath: join(tempDir(), 'verify.log'), env })
  expect(run.exitCode).toBe(0)
  return run.excerpt.trim().split('\n')
}

describe('per-worktree dependency caches (#31)', () => {
  it('two parallel verifies write their caches to distinct dirs of their own, none of them a git change, and the main checkout keeps its env', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const base = repo.commit('src')
    initStagingWorktree(repo.root, MISSION_ID, base)
    const one = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-t1')
    const two = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-t2')
    const shared = tempDir()
    const env = sharedCacheEnv(shared)

    const [dirsOne, dirsTwo] = await Promise.all([runWriter(one.worktreePath, env), runWriter(two.worktreePath, env)])

    const cacheOne = worktreeCacheDir(one.worktreePath) as string
    const cacheTwo = worktreeCacheDir(two.worktreePath) as string
    expect(cacheOne).not.toBe(cacheTwo)
    expect(dirsOne).toEqual(WORKTREE_CACHE_ENV.map(([, subdir]) => join(cacheOne, subdir)))
    expect(dirsTwo).toEqual(WORKTREE_CACHE_ENV.map(([, subdir]) => join(cacheTwo, subdir)))
    // Each verify wrote only to its own caches; nothing reached the shared (parent env) ones.
    for (const dir of dirsOne) expect(readFileSync(join(dir, 'owner'), 'utf8')).toBe(realpathSync(one.worktreePath))
    for (const dir of dirsTwo) expect(readFileSync(join(dir, 'owner'), 'utf8')).toBe(realpathSync(two.worktreePath))
    expect(readdirSync(shared)).toEqual([])
    // The caches live outside the working tree: no changed path, no partial diff.
    expect(await worktreeChangedPaths(one.worktreePath)).toEqual([])
    expect(await worktreeChangedPaths(two.worktreePath)).toEqual([])

    // A subdirectory of a worktree maps to that worktree's caches.
    const sub = join(one.worktreePath, 'src')
    expect(buildRunnerEnv(env, sub).XDG_CACHE_HOME).toBe(join(cacheOne, 'xdg'))
    // The main checkout is no cswarm worktree: its env passes through.
    expect(await runWriter(repo.root, env)).toEqual(WORKTREE_CACHE_ENV.map(([name]) => join(shared, name)))

    const cleanup = await abortAndCleanupWorker(repo.root, MISSION_ID, 'T-1', 'w1-t1', one.baseCommit, ['src/a.ts'])
    expect(cleanup.partialDiff?.hasChanges).toBe(false)
  })

  it('removes a worker, red-check or staging worktree\'s cache dir together with the worktree', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const base = repo.commit('src')
    const staging = initStagingWorktree(repo.root, MISSION_ID, base)
    const worker = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-t1')
    const redCheck = await createRedCheckWorktreeAsync(repo.root, 'w1-t1', base)
    const caches = [worker.worktreePath, redCheck, staging.worktreePath].map(path => worktreeCacheDir(path) as string)
    for (const path of [worker.worktreePath, redCheck, staging.worktreePath]) {
      mkdirSync(join(path, 'src', 'deep'), { recursive: true })
      await runWriter(join(path, 'src', 'deep'), sharedCacheEnv(tempDir()))
    }
    expect(caches.map(dir => existsSync(join(dir, 'xdg', 'owner')))).toEqual([true, true, true])

    await abortAndCleanupWorker(repo.root, MISSION_ID, 'T-1', 'w1-t1', worker.baseCommit)
    expect(await removeRedCheckWorktreeAsync(repo.root, 'w1-t1')).toBe(true)
    teardownStagingWorktree(repo.root, MISSION_ID)

    expect(caches.map(dir => existsSync(dir))).toEqual([false, false, false])
  })
})
