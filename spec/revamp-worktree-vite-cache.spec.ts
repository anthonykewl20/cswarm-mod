// #139 (design §3.8, split from #31): Vite's cache dir (`node_modules/.vite`, where Vitest keeps its
// results cache) follows only the config's `cacheDir`, and every cswarm worktree links the primary
// checkout's node_modules. A recognised vitest / vite command run in `.swarm/wt/<name>` gets
// `--config <wrapper>`, a generated config under that worktree's git dir that loads the project's own
// config and sets a per-worktree `cacheDir`.
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

import {
  VITE_CACHE_SUBDIR,
  VITE_CONFIG_SUBDIR,
  findViteConfig,
  recogniseViteCommand,
  runDeterministicCommand,
  withWorktreeViteCache,
  worktreeCacheDir,
} from '../supervisor/deterministic-runner'
import { abortAndCleanupWorker, createWorkerWorktree, initStagingWorktree, worktreeChangedPaths } from '../supervisor/worktree-manager'
import { cleanupTemp, tempDir, tempRepo } from './helpers'

const MISSION_ID = 'worktree-vite-cache'

afterAll(cleanupTemp)

/** A `.swarm/wt/<name>` worktree whose `.git` file points at `<root>/admin/worktrees/<name>`. */
function fakeWorktree(name: string): { worktree: string; cache: string } {
  const root = tempDir()
  const worktree = join(root, '.swarm', 'wt', name)
  const gitdir = join(root, 'admin', 'worktrees', name)
  mkdirSync(worktree, { recursive: true })
  mkdirSync(gitdir, { recursive: true })
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`)
  return { worktree, cache: join(gitdir, 'cswarm-cache') }
}

/** The parent env minus the outer Vitest's worker variables, so the fixture Vitest starts clean. */
function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITEST') && name !== 'TINYPOOL_WORKER_ID'))
}

/** Every `results.json` under `dir`, as paths relative to it. */
function resultFiles(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? resultFiles(join(dir, entry.name), `${prefix}${entry.name}/`) : entry.name === 'results.json' ? [`${prefix}${entry.name}`] : [],
  )
}

describe('per-worktree Vite / Vitest cache dir (#139)', () => {
  it('two parallel Vitest verifies in two worktrees cache in distinct dirs of their own and never write the shared node_modules/.vite', async () => {
    const repo = tempRepo()
    // The primary checkout's node_modules: the shared target both worktrees link to.
    const shared = join(repo.root, 'node_modules')
    const vitestPkg = realpathSync(join(process.cwd(), 'node_modules', 'vitest'))
    mkdirSync(join(shared, '.bin'), { recursive: true })
    symlinkSync(vitestPkg, join(shared, 'vitest'), 'dir')
    symlinkSync(join(vitestPkg, 'vitest.mjs'), join(shared, '.bin', 'vitest'), 'file')
    repo.write('.gitignore', 'node_modules\n')
    repo.write('package.json', '{ "name": "vite-cache-fixture", "private": true, "type": "module" }\n')
    // A config function the wrapper must call: without it Vitest finds no test file and exits 1.
    repo.write('vitest.config.mjs', "export default ({ mode }) => ({ test: { include: ['checks/**/*.check.mjs'], env: { FIXTURE_MODE: mode } } })\n")
    repo.write('checks/a.check.mjs', "import { expect, test } from 'vitest'\ntest('mode', () => expect(process.env.FIXTURE_MODE).toBe('test'))\n")
    const base = repo.commit('fixture')
    initStagingWorktree(repo.root, MISSION_ID, base)
    const one = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-t1')
    const two = await createWorkerWorktree(repo.root, MISSION_ID, 'w1-t2')
    expect(realpathSync(join(one.worktreePath, 'node_modules'))).toBe(realpathSync(shared))

    const verify = (cwd: string) =>
      runDeterministicCommand({ cmd: 'node_modules/.bin/vitest run', cwd, logPath: join(tempDir(), 'verify.log'), env: childEnv(), timeoutMs: 120_000 })
    const runs = await Promise.all([verify(one.worktreePath), verify(two.worktreePath)])
    expect(runs.map(run => run.exitCode)).toEqual([0, 0])

    const caches = [one.worktreePath, two.worktreePath].map(path => join(worktreeCacheDir(path) as string, VITE_CACHE_SUBDIR))
    expect(caches[0]).not.toBe(caches[1])
    for (const cache of caches) expect(resultFiles(join(cache, 'vitest'))).toHaveLength(1)
    // Nothing reached the shared Vite cache through the node_modules link.
    expect(existsSync(join(shared, '.vite'))).toBe(false)
    // The wrapper and the cache sit outside the working tree: no changed path.
    expect(await worktreeChangedPaths(one.worktreePath)).toEqual([])

    // The cache goes with its worktree.
    await abortAndCleanupWorker(repo.root, MISSION_ID, 'T-1', 'w1-t1', one.baseCommit)
    expect([existsSync(caches[0] as string), existsSync(caches[1] as string)]).toEqual([false, true])
  }, 180_000)

  it('recognises only plain vitest / vite build commands it can safely append --config to', () => {
    const recognised: [string, 'vitest' | 'vite'][] = [
      ['vitest', 'vitest'],
      ['vitest run', 'vitest'],
      ['vitest run spec/a.spec.ts --reporter=dot', 'vitest'],
      ['npx vitest run spec/x', 'vitest'],
      ['pnpm vitest', 'vitest'],
      ['pnpm exec vitest run', 'vitest'],
      ['yarn vitest related src/a.ts', 'vitest'],
      ['bunx vitest bench', 'vitest'],
      ['node_modules/.bin/vitest run', 'vitest'],
      ['./node_modules/.bin/vitest list', 'vitest'],
      ['vite build', 'vite'],
      ['npx vite build --mode production --outDir dist', 'vite'],
      ['vite build --minify=false -w', 'vite'],
    ]
    for (const [cmd, tool] of recognised) expect([cmd, recogniseViteCommand(cmd)]).toEqual([cmd, tool])
    const unchanged = [
      'npm test',
      'npm run test:unit',
      'pnpm test',
      'yarn test',
      'npx --yes vitest run',
      'vitest init browser',
      'vitest complete bash',
      'vitest run --config vitest.ci.ts',
      'vitest run --config=vitest.ci.ts',
      'vitest run -c vitest.ci.ts',
      'vitest run --configLoader=native',
      'vitest run --no-config',
      'vitest run --root packages/a',
      'vitest run -r packages/a',
      'vitest run -- spec/a',
      'vitest run -t "adds numbers"',
      'vitest run spec/*.spec.ts',
      'npm run build && vitest run',
      'vitest run; echo done',
      'vitest run | tee out.log',
      'vitest run > out.log',
      'CI=1 vitest run',
      'sh -c vitest',
      'vite',
      'vite dev',
      'vite preview',
      'vite build packages/app',
      'vite build --sourcemap inline',
      'vite build -c vite.prod.ts',
      'vitestx run',
      'tsc && vite build',
    ]
    for (const cmd of unchanged) expect([cmd, recogniseViteCommand(cmd)]).toEqual([cmd, undefined])
  })

  it('appends --config with a wrapper under the worktree git dir only for a recognised command in a cswarm worktree', () => {
    const { worktree, cache } = fakeWorktree('w1-argv')
    writeFileSync(join(worktree, 'vite.config.ts'), 'export default {}\n')
    writeFileSync(join(worktree, 'vitest.config.mts'), 'export default {}\n')
    const wrapper = (tool: string) => join(cache, VITE_CONFIG_SUBDIR, readdirSync(join(cache, VITE_CONFIG_SUBDIR)).find(name => name.startsWith(`${tool}-`)) as string)

    const vitestCmd = withWorktreeViteCache('npx vitest run spec/a ', worktree)
    expect(vitestCmd).toBe(`npx vitest run spec/a --config '${wrapper('vitest')}'`)
    const viteCmd = withWorktreeViteCache('vite build', worktree)
    expect(viteCmd).toBe(`vite build --config '${wrapper('vite')}'`)
    // Each wrapper loads the config that tool itself would have found, and the per-worktree cacheDir.
    expect(findViteConfig(worktree, 'vitest')).toBe(join(worktree, 'vitest.config.mts'))
    expect(findViteConfig(worktree, 'vite')).toBe(join(worktree, 'vite.config.ts'))
    expect(wrapper('vitest').startsWith(join(cache, VITE_CONFIG_SUBDIR))).toBe(true)
    const modes = [join(cache, VITE_CACHE_SUBDIR), join(cache, VITE_CONFIG_SUBDIR), wrapper('vitest')].map(path => statSync(path).mode & 0o777)
    expect(modes).toEqual([0o700, 0o700, 0o600])

    // Unrecognised commands, and any command outside `.swarm/wt/*`, pass through untouched.
    for (const cmd of ['npm test', 'vitest run --config x.ts']) expect(withWorktreeViteCache(cmd, worktree)).toBe(cmd)
    const main = tempDir()
    expect(withWorktreeViteCache('vitest', main)).toBe('vitest')
    expect(readdirSync(main)).toEqual([])
  })

  it('the wrapper returns the project config (object, promise or function of the config env) with the worktree cacheDir', async () => {
    // One worktree per case: Node caches an imported config module by its path.
    const load = async (name: string, config?: string): Promise<{ cacheDir: string; resolve: (env: object) => Promise<Record<string, unknown>> }> => {
      const { worktree, cache } = fakeWorktree(name)
      if (config !== undefined) writeFileSync(join(worktree, 'vitest.config.mjs'), config)
      const path = /--config '(.+)'$/.exec(withWorktreeViteCache('vitest run', worktree))?.[1] as string
      return { cacheDir: join(cache, VITE_CACHE_SUBDIR), resolve: (await import(pathToFileURL(path).href)).default }
    }

    const none = await load('w1-none')
    expect(await none.resolve({ mode: 'test' })).toEqual({ cacheDir: none.cacheDir })
    const fn = await load('w1-fn', "export default async ({ mode }) => ({ cacheDir: 'node_modules/.vite', test: { name: mode } })\n")
    expect(await fn.resolve({ mode: 'ci' })).toEqual({ cacheDir: fn.cacheDir, test: { name: 'ci' } })
    const promised = await load('w1-promise', "export default Promise.resolve({ base: '/app/' })\n")
    expect(await promised.resolve({ mode: 'test' })).toEqual({ cacheDir: promised.cacheDir, base: '/app/' })
  })
})
