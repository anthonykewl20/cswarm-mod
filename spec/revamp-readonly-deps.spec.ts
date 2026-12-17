// #140 (design §3.8, split from #31): a worker worktree borrows the primary checkout's node_modules
// and vendor/ by link, so a verify or a mutant could write through the link into the user's tree.
// The guard never changes the user's dirs: it snapshots the linked trees around every run in a
// cswarm worktree and refuses a run that changed one with DEPENDENCY_DIR_WRITE.
import { chmodSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { DEPENDENCY_DIR_WRITE, DEPENDENCY_GUARD_UNAVAILABLE_TAG, runDeterministicCommand } from '../supervisor/deterministic-runner'
import { findMutationSites, runMicroMutation, runRedOnBaseCheck } from '../supervisor/mutation-gate'
import { runBaseRegressionReplay } from '../supervisor/verification-hardening'
import { createWorkerWorktree, initStagingWorktree } from '../supervisor/worktree-manager'
import { SwarmEngine } from '../supervisor/swarm-engine'
import { ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith } from './engine-fixtures'
import { cleanupTemp, expectFailure, expectNames, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

const MISSION_ID = 'readonly-deps'
const SLOW = 60_000

afterAll(cleanupTemp)

/** A repo whose untracked node_modules (a plain package, a scoped one) and Composer vendor/ the worker worktree borrows. */
async function fixture(worker = 'w1-t1'): Promise<{ repo: TempRepo; worktree: string }> {
  const repo = tempRepo()
  repo.write('.gitignore', 'node_modules\nvendor\n.venv\n')
  repo.write('pyproject.toml', '[project]\nname = "fixture"\n')
  repo.write('package.json', '{"name":"fixture"}\n')
  repo.write('composer.json', '{"name":"acme/fixture"}\n')
  repo.write('src/a.js', 'export const f = (a, b) => a === b && a >= 1\n')
  const base = repo.commit('src')
  repo.write('node_modules/pkg/index.js', 'module.exports = 1\n')
  repo.write('node_modules/@scope/inner/index.js', 'module.exports = 2\n')
  repo.write('vendor/autoload.php', '<?php return require __DIR__ . "/composer/autoload_real.php";\n')
  repo.write('vendor/composer/autoload_real.php', '<?php // real\n')
  repo.write('vendor/acme/lib/src/A.php', '<?php class A {}\n')
  repo.write('.venv/lib/python3.12/site-packages/pkg/__init__.py', '')
  await initStagingWorktree(repo.root, MISSION_ID, base)
  const made = await createWorkerWorktree(repo.root, MISSION_ID, worker)
  return { repo, worktree: made.worktreePath }
}

const listing = (dir: string): string[] => readdirSync(dir).sort()

describe('linked dependency dirs are guarded in worker worktrees (#140)', () => {
  it('a verify that writes node_modules/x through the link is refused with DEPENDENCY_DIR_WRITE; a read-only verify passes', { timeout: SLOW }, async () => {
    const { repo, worktree } = await fixture()
    const realDeps = join(repo.root, 'node_modules')
    const modeBefore = statSync(realDeps).mode

    const clean = await runDeterministicCommand({ cmd: 'ls node_modules node_modules/@scope >/dev/null && cat node_modules/pkg/index.js', cwd: worktree, logPath: join(tempDir(), 'clean.log') })
    expect([clean.exitCode, clean.dependencyWrite]).toEqual([0, undefined])

    const run = await runDeterministicCommand({ cmd: 'mkdir node_modules/x && echo hi > node_modules/x/index.js', cwd: worktree, logPath: join(tempDir(), 'write.log') })
    expect(run.exitCode).not.toBe(0)
    expect(run.dependencyWrite).toEqual({ code: DEPENDENCY_DIR_WRITE, changed: ['node_modules/x'] })
    expectNames(readFileSync(run.logPath, 'utf8'), DEPENDENCY_DIR_WRITE, 'node_modules/x', 'concurrent')
    expectNames(run.excerpt, DEPENDENCY_DIR_WRITE)
    // The guard only looks: the user's dir keeps its mode.
    expect(statSync(realDeps).mode).toBe(modeBefore)
  })

  it('detects a new file inside an existing package, inside a scoped package and inside a materialized vendor/ package; a tool cache is exempt', { timeout: SLOW }, async () => {
    const { worktree } = await fixture()
    const run = await runDeterministicCommand({
      cmd: 'echo 1 > node_modules/pkg/new.js && echo 2 > node_modules/@scope/inner/new.js && echo 3 > vendor/acme/lib/new.php && mkdir -p node_modules/.vite/x node_modules/.tmp node_modules/.vitest && touch node_modules/.tmp/tsconfig.app.tsbuildinfo',
      cwd: worktree,
      logPath: join(tempDir(), 'deep.log'),
    })
    expect(run.exitCode).not.toBe(0)
    expect(run.dependencyWrite?.changed).toEqual(['node_modules/@scope/inner', 'node_modules/pkg', 'vendor/acme/lib'])

    const cacheOnly = await runDeterministicCommand({ cmd: 'mkdir -p node_modules/.cache/tool && echo c > node_modules/.cache/tool/c', cwd: worktree, logPath: join(tempDir(), 'cache.log') })
    expect([cacheOnly.exitCode, cacheOnly.dependencyWrite]).toEqual([0, undefined])
  })

  it('a package installed into a linked venv is refused; bytecode written into an existing package is not', { timeout: SLOW }, async () => {
    const { worktree } = await fixture('w1-t5')
    const site = '.venv/lib/python3.12/site-packages'
    const pyc = await runDeterministicCommand({ cmd: `mkdir ${site}/pkg/__pycache__ ${site}/__pycache__ && touch ${site}/pkg/__pycache__/x.pyc`, cwd: worktree, logPath: join(tempDir(), 'pyc.log') })
    expect([pyc.exitCode, pyc.dependencyWrite]).toEqual([0, undefined])
    const install = await runDeterministicCommand({ cmd: `mkdir ${site}/newpkg && touch ${site}/newpkg/__init__.py`, cwd: worktree, logPath: join(tempDir(), 'install.log') })
    expect(install.dependencyWrite?.changed).toEqual([`${site}/newpkg`])
  })

  it('a mutant run that writes into node_modules and exits 0 is refused, never counted as a killed mutant', { timeout: SLOW }, async () => {
    const { repo, worktree } = await fixture('w1-t2')
    const sites = findMutationSites([{ file: 'src/a.js', line: 1, text: 'export const f = (a, b) => a === b && a >= 1' }])
    expect(sites.length).toBeGreaterThan(0)
    const logs = tempDir()
    await expectFailure(
      runMicroMutation({ repoRoot: repo.root, worktree, sites, verifyCmd: 'touch node_modules/pkg/stamp', baselineMs: 10, logPathOf: n => join(logs, `m${n}.log`), restoreTargets: ['src/a.js'] }),
      DEPENDENCY_DIR_WRITE,
      ErrorClass.TASK_FAULT,
    )
    // The mutated source was put back.
    expect(readFileSync(join(worktree, 'src/a.js'), 'utf8')).toBe('export const f = (a, b) => a === b && a >= 1\n')
  })

  it('a red check whose run writes into node_modules is refused, never read as RED', { timeout: SLOW }, async () => {
    const { repo } = await fixture('w1-t4')
    repo.write('test/a.test.js', 'ok\n')
    const base = repo.git('rev-parse', 'HEAD')
    await expectFailure(
      runRedOnBaseCheck({ repoRoot: repo.root, workerId: 'w1-t4', base, worktree: repo.root, testFiles: ['test/a.test.js'], verifyCmd: 'touch node_modules/pkg/stamp; exit 0', logPath: join(tempDir(), 'red.log') }),
      DEPENDENCY_DIR_WRITE,
      ErrorClass.TASK_FAULT,
    )
  })

  it('a red check whose control run (restoreFromBase) writes into node_modules is refused, though the overlaid run is red', { timeout: SLOW }, async () => {
    const { repo } = await fixture('w1-t7')
    const base = repo.git('rev-parse', 'HEAD')
    // Only the control (no test overlaid) writes, and it passes; the overlaid run is red and writes nothing.
    repo.write('test/a.test.js', 'ok\n')
    await expectFailure(
      runRedOnBaseCheck({
        repoRoot: repo.root,
        workerId: 'w1-t7',
        base,
        worktree: repo.root,
        testFiles: ['test/a.test.js'],
        restoreFromBase: { commit: base, files: ['test/a.test.js'] },
        verifyCmd: 'if test -f test/a.test.js; then exit 1; else touch node_modules/pkg/control-stamp; exit 0; fi',
        logPath: join(tempDir(), 'red-control.log'),
      }),
      DEPENDENCY_DIR_WRITE,
      ErrorClass.TASK_FAULT,
    )
  })

  it('a base-regression replay whose run writes into node_modules is refused, never read as a broken base', { timeout: SLOW }, async () => {
    const { repo } = await fixture('w1-t6')
    const head = repo.git('rev-parse', 'HEAD')
    await expectFailure(
      runBaseRegressionReplay({ repoRoot: repo.root, id: 'w1-t6', commit: head, testBase: head, legacyTests: [], verifyCmd: 'touch node_modules/pkg/stamp; exit 1', logPath: join(tempDir(), 'replay.log'), timeoutMs: 30_000 }),
      DEPENDENCY_DIR_WRITE,
      ErrorClass.TASK_FAULT,
    )
  })

  it('a linked tree the guard cannot read is reported on the run, not skipped silently', { timeout: SLOW }, async () => {
    const { repo, worktree } = await fixture('w1-t3')
    // A fixture dir of this test (never a user's dir) made unreadable.
    const deps = join(repo.root, 'node_modules')
    chmodSync(deps, 0o000)
    try {
      const run = await runDeterministicCommand({ cmd: 'true', cwd: worktree, logPath: join(tempDir(), 'unavailable.log') })
      expect(run.dependencyGuardUnavailable?.map(line => line.split(':')[0])).toEqual(['node_modules'])
      expectNames(readFileSync(run.logPath, 'utf8'), 'node_modules')
      expect(readFileSync(run.logPath, 'utf8').startsWith(DEPENDENCY_GUARD_UNAVAILABLE_TAG)).toBe(true)
    } finally {
      chmodSync(deps, 0o755)
    }
    expect(listing(deps)).toEqual(['@scope', 'pkg'])
  })
})

describe('#140 the engine on a dependency-dir write in a gate run', () => {
  it('ends the run FAILED with DEPENDENCY_DIR_WRITE, not BLOCKED WORKER_ERROR, and --rerun-failed resumes it', { timeout: SLOW }, async () => {
    // A source change and an edit to a pre-existing test: the base regression replay runs the verify
    // in a _redcheck-* checkout, where (while the flag file exists) it writes into the linked node_modules.
    const repo = repoWith({ '.gitignore': 'node_modules\n', 'package.json': '{"name":"fixture"}\n', 'src/a.js': 'export const a = 1\n', 'test/a.test.js': 'export const t = 1\n' })
    repo.write('node_modules/pkg/index.js', 'module.exports = 1\n')
    const flag = join(tempDir(), 'write-deps')
    writeFileSync(flag, '')
    const verify = `case "$PWD" in *_redcheck-*) if test -f '${flag}'; then touch node_modules/pkg/stamp; fi;; esac; grep -q done src/a.js`
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.js', 'test/a.test.js'], verify_cmd: verify, produces_proofs: ['PR-1'] })]),
    })
    const engine = () => new SwarmEngine({ repoRoot: repo.root, transport, cacheWarmupTimeoutMs: 0, measure: { offlineFallback: true } })
    const first = await engine().runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))
    expect(first.status, first.reason).toBe('FAILED')
    expect(first.reason?.split(':')[0]).toBe(DEPENDENCY_DIR_WRITE)
    expect(first.reason).toContain('node_modules/pkg')

    rmSync(flag)
    const second = await engine().rerunFailed()
    expect(second.status, second.reason).toBe('DONE')
  })
})
