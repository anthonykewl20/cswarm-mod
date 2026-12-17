// v0.1.16 polyglot worktree + verify fixes (live audit of mightybox, hybrid-replan, partial-merge):
//   P1-1  sub-package dependency trees reach every worktree; a Composer vendor/ is materialized so
//         PHP's __DIR__ (which follows symlinks) loads the worker's edited classes, not the main checkout's.
//   P1-2  static CLI pitfall lints + a $0 baseline dry-run of each verify_cmd on the clean staging tree.
//   P2    fault attribution, planner lessons, wake-up Next: lines, blocker receipts, orchestrator turns.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { discoverDependencyRoots } from '../supervisor/dependency-roots'
import { detectToolchains } from '../supervisor/doctor'
import { MATERIALIZED_VENDOR_MARKER, abortAndCleanupWorker, createWorkerWorktree, initStagingWorktree, materializeComposerVendor, teardownStagingWorktree, unlinkWorktreeDependencies } from '../supervisor/worktree-manager'
import { auditTaskPacket, classifyBaselineProbe, verifyCmdPitfalls } from '../shared/task-audit'
import { WAKE_NEXT_STEP, WAKE_NEXT_STEP_FOLLOW_UP, WAKE_NEXT_STEP_TOOLCHAIN, wakeNextStepFor } from '../shared/ui-state'
import { blockerReceipt } from '../supervisor/circuit-breaker'
import { verifyCmdEnvOf } from '../supervisor/dependency-roots'
import { LESSON_TEMPLATES, renderLessonTemplate, workerBlockerLesson } from '../supervisor/lessons-store'
import { planCheckAdvisories, planCheckTask } from '../supervisor/plan-check'
import { MONEY_MATH_LABEL, formatPlanScaffoldDigest, oneWaySignalsOf, preparePlanScaffold, refactorDoorSignalsOf } from '../supervisor/plan-prep'
import { planWaves } from '../supervisor/plan-waves'
import { ORCHESTRATOR_SYSTEM_PROMPT, ORCHESTRATOR_VERIFY_CMD_TURN_ONE, SCOPE_INLINE_MAX_BYTES, buildOrchestratorPrompt, scopeFilesInline } from '../supervisor/prompts'
import { isOffMissionVerify } from '../supervisor/swarm-engine'
import { attributeFault, taskQualityOf } from '../supervisor/telemetry'
import { PLAN_VERIFY_CMD_BROKEN_ON_BASE, probeVerifyCommands, probedDurationMs } from '../supervisor/verify-probe'
import type { VerifyProbeCache } from '../supervisor/verify-probe'
import { cleanupTemp, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

afterAll(cleanupTemp)

const MISSION = 'polyglot-probe'

function has(bin: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).status === 0
}
const HAS_PHP = has('php')
const HAS_COMPOSER = HAS_PHP && has('composer')

/** Recursive byte size of real files under dir (symlinks count 0, never followed). */
function realBytes(dir: string): number {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) total += realBytes(path)
    else total += statSync(path).size
  }
  return total
}

/**
 * A polyglot monorepo: backend/ (composer.json, app/Probe.php, gitignored vendor/ with a
 * hand-written Composer layout), frontend/ (package.json, gitignored node_modules/), and a
 * python tool under tools/py (pyproject.toml, .venv/).
 */
function polyglotRepo(): TempRepo {
  const repo = tempRepo()
  repo.write('backend/composer.json', JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }, null, 2))
  repo.write('backend/.gitignore', '/vendor\n')
  repo.write('backend/app/Probe.php', "<?php\nnamespace App;\nfinal class Probe { public const VALUE = 'base'; }\n")
  repo.write('frontend/package.json', '{"name":"frontend","private":true}\n')
  repo.write('frontend/.gitignore', '/node_modules\n')
  repo.write('tools/py/pyproject.toml', '[project]\nname = "py"\n')
  repo.write('tools/py/.gitignore', '/.venv\n')
  repo.commit('polyglot')
  const vendor = join(repo.root, 'backend', 'vendor')
  mkdirSync(join(vendor, 'composer'), { recursive: true })
  mkdirSync(join(vendor, 'composer', 'pcre'), { recursive: true })
  mkdirSync(join(vendor, 'acme', 'runner', 'bin'), { recursive: true })
  mkdirSync(join(vendor, 'bin'))
  writeFileSync(join(vendor, 'autoload.php'), "<?php\nreturn require_once __DIR__ . '/composer/autoload_real.php';\n")
  writeFileSync(join(vendor, 'composer', 'autoload_real.php'), "<?php\n// real\n")
  writeFileSync(join(vendor, 'composer', 'autoload_psr4.php'), `<?php\n$baseDir = '${join(repo.root, 'backend')}';\nreturn array('App\\\\' => array($baseDir . '/app'));\n`)
  writeFileSync(join(vendor, 'composer', 'installed.json'), '{"packages":[]}\n')
  writeFileSync(join(vendor, 'composer', 'autoload_classmap.php'), "<?php\n$vendorDir = dirname(__DIR__);\nreturn array();\n")
  writeFileSync(join(vendor, 'composer', 'pcre', 'keep.txt'), 'pcre\n')
  writeFileSync(join(vendor, 'acme', 'runner', 'bin', 'runner'), '#!/usr/bin/env php\n<?php\necho "runner";\n')
  writeFileSync(join(vendor, 'acme', 'runner', 'bin', 'native'), '\x7fELF-not-php')
  writeFileSync(join(vendor, 'bin', 'proxy'), "#!/usr/bin/env php\n<?php\n/** Proxy PHP file generated by Composer */\n$GLOBALS['_composer_autoload_path'] = __DIR__ . '/..'.'/autoload.php';\ninclude __DIR__ . '/..'.'/acme/runner/bin/runner';\n", { mode: 0o755 })
  symlinkSync('../acme/runner/bin/runner', join(vendor, 'bin', 'legacy'))
  symlinkSync('../acme/runner/bin/native', join(vendor, 'bin', 'native'))
  mkdirSync(join(repo.root, 'frontend', 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(repo.root, 'frontend', 'node_modules', 'keep.txt'), 'keep\n')
  mkdirSync(join(repo.root, 'tools', 'py', '.venv', 'bin'), { recursive: true })
  return repo
}

describe('P1-1: sub-package dependency discovery and the Composer vendor materializer', () => {
  it('discovers manifest + installed tree pairs to depth 3 and skips dependency, build and hidden dirs', () => {
    const repo = polyglotRepo()
    mkdirSync(join(repo.root, 'frontend', 'node_modules', 'nested'), { recursive: true })
    writeFileSync(join(repo.root, 'frontend', 'node_modules', 'nested', 'package.json'), '{}')
    mkdirSync(join(repo.root, 'frontend', 'node_modules', 'nested', 'node_modules'))
    mkdirSync(join(repo.root, 'a', 'b', 'c', 'd', 'node_modules'), { recursive: true })
    writeFileSync(join(repo.root, 'a', 'b', 'c', 'd', 'package.json'), '{}')
    const roots = discoverDependencyRoots(repo.root).map(root => `${root.relDir}/${root.dep}`)
    expect(roots).toEqual(['backend/vendor', 'frontend/node_modules', 'tools/py/.venv'])
    expect(detectToolchains(repo.root).join('\n')).toContain('backend/vendor (backend/composer.json)')
  })

  it('links frontend/node_modules and .venv, materializes backend/vendor, keeps status clean, and cleans up without touching the source', { timeout: 30_000 }, async () => {
    const repo = polyglotRepo()
    const base = repo.git('rev-parse', 'HEAD')
    const staging = await initStagingWorktree(repo.root, MISSION, base)
    const worker = await createWorkerWorktree(repo.root, MISSION, 'w1-T1')
    for (const wt of [staging.worktreePath, worker.worktreePath]) {
      const nodeModules = join(wt, 'frontend', 'node_modules')
      expect(lstatSync(nodeModules).isSymbolicLink()).toBe(true)
      expect(readlinkSync(nodeModules)).toBe(realpathSync(join(repo.root, 'frontend', 'node_modules')))
      expect(lstatSync(join(wt, 'tools', 'py', '.venv')).isSymbolicLink()).toBe(true)
      const vendor = join(wt, 'backend', 'vendor')
      // A real directory, never a whole-vendor symlink.
      expect(lstatSync(vendor).isDirectory()).toBe(true)
      expect(existsSync(join(vendor, MATERIALIZED_VENDOR_MARKER))).toBe(true)
      expect(lstatSync(join(vendor, 'autoload.php')).isFile()).toBe(true)
      expect(lstatSync(join(vendor, 'composer')).isDirectory()).toBe(true)
      expect(lstatSync(join(vendor, 'composer', 'autoload_real.php')).isFile()).toBe(true)
      // Absolute source paths in generated files now name the worktree package.
      const psr4 = readFileSync(join(vendor, 'composer', 'autoload_psr4.php'), 'utf8')
      expect(psr4).toContain(join(wt, 'backend'))
      expect(psr4).not.toContain(`'${join(repo.root, 'backend')}'`)
      // Copies, never hard links: a worktree composer run cannot write into the source vendor.
      expect(statSync(join(vendor, 'composer', 'autoload_real.php')).nlink).toBe(1)
      expect(statSync(join(vendor, 'autoload.php')).nlink).toBe(1)
      expect(statSync(join(repo.root, 'backend', 'vendor', 'composer', 'autoload_real.php')).nlink).toBe(1)
      // A static class map Composer 2's autoload_real.php never loads stays a link (no 1.7 MB copy).
      expect(lstatSync(join(vendor, 'composer', 'autoload_classmap.php')).isSymbolicLink()).toBe(true)
      expect(lstatSync(join(vendor, 'composer', 'pcre')).isSymbolicLink()).toBe(true)
      expect(lstatSync(join(vendor, 'acme')).isSymbolicLink()).toBe(true)
      expect(readlinkSync(join(vendor, 'acme'))).toBe(realpathSync(join(repo.root, 'backend', 'vendor', 'acme')))
      // bin/: proxy copied, legacy PHP symlink wrapped, native binary still a link.
      expect(lstatSync(join(vendor, 'bin')).isDirectory()).toBe(true)
      expect(lstatSync(join(vendor, 'bin', 'proxy')).isFile()).toBe(true)
      expect(statSync(join(vendor, 'bin', 'proxy')).mode & 0o111).not.toBe(0)
      const legacy = readFileSync(join(vendor, 'bin', 'legacy'), 'utf8')
      expect(lstatSync(join(vendor, 'bin', 'legacy')).isFile()).toBe(true)
      expect(legacy).toContain('PHPUNIT_COMPOSER_INSTALL')
      expect(legacy).toContain('_composer_autoload_path')
      expect(lstatSync(join(vendor, 'bin', 'native')).isSymbolicLink()).toBe(true)
      expect(realBytes(vendor)).toBeLessThan(1024 * 1024)
      expect(repo.git('-C', wt, 'status', '--porcelain')).toBe('')
    }
    const exclude = readFileSync(repo.git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'), 'utf8')
    expect(exclude).toContain('/backend/vendor\n')
    expect(exclude).toContain('/frontend/node_modules\n')

    await abortAndCleanupWorker(repo.root, MISSION, 'T1', 'w1-T1', base)
    await teardownStagingWorktree(repo.root, MISSION)
    expect(existsSync(worker.worktreePath)).toBe(false)
    expect(existsSync(staging.worktreePath)).toBe(false)
    // The source trees are untouched.
    const src = join(repo.root, 'backend', 'vendor')
    expect(readFileSync(join(src, 'composer', 'autoload_real.php'), 'utf8')).toBe('<?php\n// real\n')
    expect(readFileSync(join(src, 'composer', 'pcre', 'keep.txt'), 'utf8')).toBe('pcre\n')
    expect(existsSync(join(src, 'acme', 'runner', 'bin', 'runner'))).toBe(true)
    expect(lstatSync(join(src, 'bin', 'legacy')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(repo.root, 'frontend', 'node_modules', 'keep.txt'), 'utf8')).toBe('keep\n')
  })

  it('unlinks a materialized vendor without walking into its package links', async () => {
    const repo = polyglotRepo()
    const target = join(tempDir(), 'wt')
    mkdirSync(join(target, 'backend'), { recursive: true })
    materializeComposerVendor(join(repo.root, 'backend', 'vendor'), join(target, 'vendor'), join(repo.root, 'backend'), join(target, 'backend'))
    expect(unlinkWorktreeDependencies(target)).toEqual(['vendor'])
    expect(existsSync(join(target, 'vendor'))).toBe(false)
    expect(existsSync(join(repo.root, 'backend', 'vendor', 'acme', 'runner', 'bin', 'runner'))).toBe(true)
  })

  // v0.1.18: 528 ms solo, it neared the 5 s default under the parallel suite; 30 s explicit.
  it.skipIf(!HAS_COMPOSER)('real PHP: worktree vendor/autoload.php and a vendor/bin runner both load the worker-edited class from the worktree', { timeout: 30_000 }, async () => {
    const repo = tempRepo()
    repo.write('backend/composer.json', JSON.stringify({ name: 'probe/backend', autoload: { 'psr-4': { 'App\\': 'app/' } } }, null, 2))
    repo.write('backend/.gitignore', '/vendor\n')
    repo.write('backend/app/Probe.php', "<?php\nnamespace App;\nfinal class Probe { public const VALUE = 'base'; }\n")
    repo.write('backend/probe.php', "<?php\nrequire __DIR__ . '/vendor/autoload.php';\n$r = new ReflectionClass(App\\Probe::class);\necho $r->getFileName(), \"\\n\", App\\Probe::VALUE, \"\\n\";\n")
    repo.commit('php')
    const backend = join(repo.root, 'backend')
    const home = tempDir()
    execFileSync('composer', ['dump-autoload', '--no-interaction', '--quiet'], { cwd: backend, env: { ...process.env, COMPOSER_HOME: home, COMPOSER_NO_INTERACTION: '1' } })
    // A runner package with a Composer 2.2 proxy and a legacy direct symlink, as phpunit ships.
    const runner = "#!/usr/bin/env php\n<?php\nif (isset($GLOBALS['_composer_autoload_path'])) { require $GLOBALS['_composer_autoload_path']; } elseif (defined('PHPUNIT_COMPOSER_INSTALL')) { require PHPUNIT_COMPOSER_INSTALL; } else { require __DIR__ . '/../../../autoload.php'; }\n$r = new ReflectionClass(App\\Probe::class);\necho $r->getFileName(), \"\\n\", App\\Probe::VALUE, \"\\n\";\n"
    mkdirSync(join(backend, 'vendor', 'acme', 'runner', 'bin'), { recursive: true })
    writeFileSync(join(backend, 'vendor', 'acme', 'runner', 'bin', 'runner'), runner, { mode: 0o755 })
    mkdirSync(join(backend, 'vendor', 'bin'), { recursive: true })
    writeFileSync(join(backend, 'vendor', 'bin', 'runner'), "#!/usr/bin/env php\n<?php\n\n/**\n * Proxy PHP file generated by Composer\n */\n\nnamespace Composer;\n\n$GLOBALS['_composer_bin_dir'] = __DIR__;\n$GLOBALS['_composer_autoload_path'] = __DIR__ . '/..'.'/autoload.php';\n\nreturn include __DIR__ . '/..'.'/acme/runner/bin/runner';\n", { mode: 0o755 })
    symlinkSync('../acme/runner/bin/runner', join(backend, 'vendor', 'bin', 'legacy-runner'))
    // v0.1.17 live: Composer records the runner's bin in installed.json; `php artisan test` (Collision)
    // and PHPStan launchers run such a package script directly, never through vendor/bin.
    const installedPath = join(backend, 'vendor', 'composer', 'installed.json')
    const installed = (existsSync(installedPath) ? JSON.parse(readFileSync(installedPath, 'utf8')) : { packages: [], dev: true, 'dev-package-names': [] }) as { packages: Record<string, unknown>[] }
    installed.packages.push({ name: 'acme/runner', version: '1.0.0', type: 'library', bin: ['bin/runner'], 'install-path': '../acme/runner' })
    // A PHPStan-shaped tool: a launcher that loads its sibling phar, whose stub finds the project
    // autoloader at dirname(Phar::running(), 3) (Phar resolves symlinks, so the phar must be real).
    const toolDir = join(backend, 'vendor', 'acme', 'tool')
    mkdirSync(toolDir, { recursive: true })
    const stub = "<?php\nPhar::mapPhar('tool.phar');\nrequire 'phar://tool.phar/bin.php';\n__HALT_COMPILER();"
    const inner = "<?php\nrequire dirname(Phar::running(false), 3) . '/autoload.php';\n$r = new ReflectionClass(App\\Probe::class);\necho $r->getFileName(), \"\\n\", App\\Probe::VALUE, \"\\n\";\n"
    const stubFile = join(tempDir(), 'stub.php')
    writeFileSync(stubFile, stub)
    writeFileSync(`${stubFile}.inner`, inner)
    const built = spawnSync('php', ['-d', 'phar.readonly=0', '-r', `$p = new Phar('${join(toolDir, 'tool.phar')}'); $p->addFromString('bin.php', file_get_contents('${stubFile}.inner')); $p->setStub(file_get_contents('${stubFile}'));`], { encoding: 'utf8' })
    expect(built.stderr).toBe('')
    writeFileSync(join(toolDir, 'tool'), "#!/usr/bin/env php\n<?php\nrequire __DIR__ . '/tool.phar';\n", { mode: 0o755 })
    installed.packages.push({ name: 'acme/tool', version: '1.0.0', type: 'library', bin: ['tool', 'tool.phar'], 'install-path': '../acme/tool' })
    writeFileSync(installedPath, JSON.stringify(installed, null, 4))

    const base = repo.git('rev-parse', 'HEAD')
    const started = performance.now()
    await initStagingWorktree(repo.root, MISSION, base)
    const worker = await createWorkerWorktree(repo.root, MISSION, 'w1-T1')
    const elapsed = performance.now() - started
    const wtBackend = join(worker.worktreePath, 'backend')
    writeFileSync(join(wtBackend, 'app', 'Probe.php'), "<?php\nnamespace App;\nfinal class Probe { public const VALUE = 'worktree-edit'; }\n")
    const expected = `${join(realpathSync(worker.worktreePath), 'backend', 'app', 'Probe.php')}\nworktree-edit\n`
    expect(existsSync(join(backend, 'vendor', 'acme', 'tool', 'tool.phar'))).toBe(true)
    for (const bin of ['acme/runner/bin/runner', 'acme/tool/tool', 'acme/tool/tool.phar']) expect(lstatSync(join(wtBackend, 'vendor', bin)).isSymbolicLink(), bin).toBe(false)
    for (const argv of [['probe.php'], ['vendor/bin/runner'], ['vendor/bin/legacy-runner'], ['vendor/acme/runner/bin/runner'], ['vendor/acme/tool/tool']]) {
      const out = spawnSync('php', argv, { cwd: wtBackend, encoding: 'utf8' })
      expect({ argv, stdout: out.stdout, stderr: out.stderr }).toEqual({ argv, stdout: expected, stderr: '' })
    }
    // The main checkout still loads its own class.
    expect(spawnSync('php', ['probe.php'], { cwd: backend, encoding: 'utf8' }).stdout).toBe(`${join(realpathSync(repo.root), 'backend', 'app', 'Probe.php')}\nbase\n`)
    expect(realBytes(join(wtBackend, 'vendor'))).toBeLessThan(1024 * 1024)
    expect(elapsed).toBeLessThan(5_000)
    await abortAndCleanupWorker(repo.root, MISSION, 'T1', 'w1-T1', base)
    await teardownStagingWorktree(repo.root, MISSION)
    expect(spawnSync('php', ['probe.php'], { cwd: backend, encoding: 'utf8' }).stdout).toContain('base')
  })
})

// ---------------------------------------------------------------------------------------------
// P1-2 · verify_cmd lints and the $0 baseline dry run

describe('P1-2 · static verify_cmd pitfalls (tsc file args next to a tsconfig, npx downloads)', () => {
  const env = { tsconfigDirs: ['', 'frontend'], localBins: { '': ['tsc', 'vitest'], frontend: ['vite'] } }

  it('tsc with a .ts file where a tsconfig.json applies is TASK_VERIFY_TSC_FILE_WITH_TSCONFIG; tsc -p and a project-less dir pass', () => {
    expect(verifyCmdPitfalls('T1', 'npx tsc --noEmit src/pricing.ts', env).map(issue => issue.code)).toEqual(['TASK_VERIFY_TSC_FILE_WITH_TSCONFIG'])
    expect(verifyCmdPitfalls('T1', 'cd frontend && tsc --noEmit src/a.tsx', env).map(issue => issue.code)).toEqual(['TASK_VERIFY_TSC_FILE_WITH_TSCONFIG'])
    expect(verifyCmdPitfalls('T1', 'npx tsc --noEmit -p tsconfig.json && npm test', env)).toEqual([])
    expect(verifyCmdPitfalls('T1', 'cd tools && tsc --noEmit gen.ts', env)).toEqual([])
  })

  it('npx of a bin no local node_modules/.bin holds is TASK_VERIFY_NPX_NETWORK_INSTALL; a local bin or --no-install passes', () => {
    expect(verifyCmdPitfalls('T2', 'npx jest --runInBand', env).map(issue => issue.code)).toEqual(['TASK_VERIFY_NPX_NETWORK_INSTALL'])
    expect(verifyCmdPitfalls('T2', 'npx vitest run test/a.test.ts', env)).toEqual([])
    expect(verifyCmdPitfalls('T2', 'cd frontend && npx vite build', env)).toEqual([])
    expect(verifyCmdPitfalls('T2', 'npx --no-install jest', env)).toEqual([])
    expect(auditTaskPacket({ task_id: 'T2', contract: 'x', verify_cmd: 'npx jest' }, env).map(issue => issue.code)).toContain('TASK_VERIFY_NPX_NETWORK_INSTALL')
    expect(auditTaskPacket({ task_id: 'T2', contract: 'x', verify_cmd: 'npx jest' })).toEqual([])
  })

  it('verifyCmdEnvOf reads tsconfig dirs and local bins of every dependency root', () => {
    const repo = tempRepo()
    repo.write('tsconfig.json', '{}')
    repo.write('package.json', '{}')
    repo.write('node_modules/.bin/tsc', '')
    repo.write('frontend/package.json', '{}')
    repo.write('frontend/tsconfig.json', '{}')
    repo.write('frontend/node_modules/.bin/vitest', '')
    const facts = verifyCmdEnvOf(repo.root)
    expect([...facts.tsconfigDirs].sort()).toEqual(['', 'frontend'])
    expect(facts.localBins['']).toContain('tsc')
    expect(facts.localBins.frontend).toContain('vitest')
  })
})

describe('P1-2 · classifyBaselineProbe: broken command vs honest red test', () => {
  const broken = (exitCode: number, output: string) => classifyBaselineProbe({ exitCode, timedOut: false, output }).verdict
  it('classifies each broken signature and lets a genuine failure through', () => {
    expect(broken(1, "error TS5112: tsconfig.json is present but will not be loaded if files are specified on commandline.")).toBe('broken')
    expect(broken(2, 'error TS6053: File \'src/x.ts\' not found.')).toBe('broken')
    expect(broken(1, 'CACError: Unknown option `--bogus`')).toBe('broken')
    expect(broken(127, 'sh: 1: phpunitx: not found')).toBe('broken')
    expect(broken(126, 'permission denied')).toBe('broken')
    expect(broken(255, "PHP Fatal error:  Uncaught Error: Failed opening required '/x/vendor/autoload.php'")).toBe('broken')
    expect(broken(1, 'Could not open input file: vendor/bin/phpunit')).toBe('broken')
    expect(broken(1, "Error: Cannot find module '/r/node_modules/vitest/vitest.mjs'\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []")).toBe('broken')
    expect(broken(1, ' FAIL  test/a.test.ts > adds\nAssertionError: expected 3 to be 4\n Tests  1 failed')).toBe('failing')
    expect(broken(0, '')).toBe('ok')
    expect(classifyBaselineProbe({ exitCode: 1, timedOut: true, output: 'error TS5112' }).verdict).toBe('inconclusive')
    // Live Suite 1 (Node 24): the runner module is missing; its stack runs past 400 chars.
    const NODE24_MISSING_RUNNER = 'node:internal/modules/cjs/loader:1520\n  throw err;\n  ^\n\nError: Cannot find module \'/home/x/frontend/node_modules/vitest/vitest.mjs\'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1517:15)\n    at wrapResolveFilename (node:internal/modules/cjs/loader:1071:27)\n    at defaultResolveImplForCJSLoading (node:internal/modules/cjs/loader:1095:10)\n    at resolveForCJSWithHooks (node:internal/modules/cjs/loader:1122:12)\n    at Module._load (node:internal/modules/cjs/loader:1294:5)\n    at wrapModuleLoad (node:internal/modules/cjs/loader:255:19)\n    at Module.executeUserEntryPoint [as runMain] (node:internal/modules/run_main:154:5)\n    at node:internal/main/run_main_module:33:47 {\n  code: \'MODULE_NOT_FOUND\',\n  requireStack: []\n}\n\nNode.js v24.18.0'
    expect(classifyBaselineProbe({ exitCode: 1, timedOut: false, output: NODE24_MISSING_RUNNER })).toEqual({ verdict: 'broken', evidence: "Error: Cannot find module '/home/x/frontend/node_modules/vitest/vitest.mjs'" })
    expect(classifyBaselineProbe({ exitCode: 1, timedOut: false, output: 'x\nerror TS5112: tsconfig.json is present\ny' }).evidence).toBe('error TS5112: tsconfig.json is present')
  })
})

describe('P1-2 · probeVerifyCommands: a $0 dry run on the clean staging tree', () => {
  function probeRepo(): TempRepo {
    const repo = tempRepo()
    repo.write('package.json', '{}')
    repo.write('tsconfig.json', '{}')
    repo.write('bin/fake-tsc', '#!/bin/sh\necho "error TS5112: tsconfig.json is present but will not be loaded if files are specified on commandline." >&2\nexit 1\n')
    repo.write('bin/red-test', '#!/bin/sh\necho "AssertionError: expected 3 to be 4"\nexit 1\n')
    repo.write('bin/green', '#!/bin/sh\necho ok > probe-artifact.txt\nexit 0\n')
    execFileSync('chmod', ['+x', join(repo.root, 'bin/fake-tsc'), join(repo.root, 'bin/red-test'), join(repo.root, 'bin/green')])
    repo.commit('base')
    return repo
  }
  const task = (task_id: string, verify_cmd: string, edit_targets: string[] = ['src/a.ts']) => ({ task_id, verify_cmd, contract: 'c', edit_targets })

  it('refuses a broken command per task (deduplicated, exact output line), passes an honest red test and a created file (never a missing runner), caches green durations', async () => {
    const repo = probeRepo()
    const cache: VerifyProbeCache = new Map()
    const logDir = tempDir()
    let runs = 0
    const issues = await probeVerifyCommands(
      [task('T1', 'sh bin/fake-tsc src/pricing.ts'), task('T2', 'sh bin/fake-tsc src/pricing.ts'), task('T3', 'sh bin/red-test'), task('T4', 'sh bin/green'), task('T5', 'node src/new.mjs', ['src/new.mjs']), task('T6', 'no-such-runner-zz run'), task('T8', 'node bin/no-runner.mjs run src/new.test.mjs', ['src/new.test.mjs'])],
      { cwd: repo.root, cache, logDir, afterRun: () => { runs++; execFileSync('git', ['-C', repo.root, 'clean', '-fdq']) } },
    )
    expect(issues.map(issue => [issue.code, issue.task_id])).toEqual([
      [PLAN_VERIFY_CMD_BROKEN_ON_BASE, 'T1'],
      [PLAN_VERIFY_CMD_BROKEN_ON_BASE, 'T2'],
      [PLAN_VERIFY_CMD_BROKEN_ON_BASE, 'T6'],
      // Live Suite 1: the runner module itself is missing; the absent test file does not excuse it.
      [PLAN_VERIFY_CMD_BROKEN_ON_BASE, 'T8'],
    ])
    expect(issues[0]?.message).toContain('error TS5112: tsconfig.json is present')
    // 6 commands, and E10.9 (#32): the red one is re-run until it is classified (3 runs in all).
    expect(runs).toBe(8)
    expect(probedDurationMs(cache, repo.root, 'sh bin/green')).toBeGreaterThanOrEqual(0)
    expect(probedDurationMs(cache, repo.root, 'sh bin/red-test')).toBeUndefined()
    expect(existsSync(join(repo.root, 'probe-artifact.txt'))).toBe(false)
    // A second call reuses the cache: nothing runs again.
    await probeVerifyCommands([task('T7', 'sh bin/green')], { cwd: repo.root, cache, logDir, afterRun: () => runs++ })
    expect(runs).toBe(8)
  })

  it('a statically refused command is never executed (no npx download)', async () => {
    const repo = probeRepo()
    let runs = 0
    const issues = await probeVerifyCommands([task('T1', 'npx some-network-pkg')], { cwd: repo.root, cache: new Map(), logDir: tempDir(), env: { tsconfigDirs: [''], localBins: {} }, afterRun: () => runs++ })
    expect(issues).toEqual([])
    expect(runs).toBe(0)
  })

  it('plan_waves refuses the plan with PLAN_VERIFY_CMD_BROKEN_ON_BASE before taking the board lock', async () => {
    const repo = probeRepo()
    const dir = tempDir()
    const tasksPath = join(dir, 'tasks.json')
    writeFileSync(tasksPath, JSON.stringify({ tasks: [{ ...task('T1', 'sh bin/fake-tsc src/pricing.ts'), title: 't', tier: 'sonnet', read_only_refs: [], depends_on: [] }] }))
    await expect(planWaves({ repo: repo.root, tasksPath, boardPath: join(dir, 'board.json'), probe: { cwd: repo.root, cache: new Map(), logDir: dir } } as never)).rejects.toMatchObject({ code: PLAN_VERIFY_CMD_BROKEN_ON_BASE })
    expect(existsSync(join(repo.root, '.swarm', 'board.json'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// P2 · attribution, lessons, wake-up Next:, blocker receipts, orchestrator turns, deflakes

describe('P2-1/2 · fault attribution and the planner lesson', () => {
  it('a clean pass is NONE even when plan_waves was re-sent; an off-mission broken toolchain is PLAN_OMISSION', () => {
    expect(attributeFault({ planCheckCodes: ['PLAN_CHECK_MISSING_SEAM'], cleanPass: true })).toBe('NONE')
    expect(attributeFault({ cleanPass: true, lintCaughtInLoop: true })).toBe('LINT_CAUGHT_IN_LOOP')
    expect(attributeFault({ brokenToolchainOffMission: true, cleanPass: true })).toBe('PLAN_OMISSION')
    expect(attributeFault({ planCheckCodes: ['PLAN_CHECK_MISSING_SEAM'] })).toBe('PLAN_OMISSION')
    const quality = taskQualityOf({ status: 'DONE', gatefix: false, fixCycles: 0, reviewVerdict: 'PASS', planCheckCodes: ['PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'], reworkTokens: 0, totalTokens: 1000 })
    expect(quality.fault_attribution).toBe('NONE')
    expect(taskQualityOf({ status: 'DONE', gatefix: true, fixCycles: 0, reviewVerdict: 'PASS', gateFailed: true, planCheckCodes: ['X'], reworkTokens: 1, totalTokens: 10 }).fault_attribution).toBe('PLAN_OMISSION')
  })

  it('off-mission means the mission names verify commands and the task\'s is not made of them', () => {
    expect(isOffMissionVerify('npx tsc --noEmit src/pricing.ts', ['npm test', 'npm run typecheck'])).toBe(true)
    expect(isOffMissionVerify('npm run typecheck && npm test', ['npm test', 'npm run typecheck'])).toBe(false)
    expect(isOffMissionVerify('npm test', ['npm test'])).toBe(false)
    expect(isOffMissionVerify('npx vitest run', [])).toBe(false)
  })

  it('an off-mission broken verify_cmd teaches the planner, not the worker', () => {
    const planner = workerBlockerLesson({ kind: 'broken_toolchain', edit_targets: ['src/pricing.ts'], mission_id: 'm', offMissionVerify: true })
    expect(planner.template).toBe('planner_verify_cmd')
    expect(renderLessonTemplate('planner_verify_cmd', planner.params as Record<string, string>)).toMatch(/planner-written verify_cmd outside mission\.verify broke \(broken-toolchain\)/)
    expect(LESSON_TEMPLATES.planner_verify_cmd.trigger.test('WORKER_BLOCKER_BROKEN_TOOLCHAIN')).toBe(true)
    expect(workerBlockerLesson({ kind: 'broken_toolchain', edit_targets: ['src/pricing.ts'], mission_id: 'm' }).template).toBe('worker_blocker')
    expect(workerBlockerLesson({ kind: 'missing_env_or_cred', edit_targets: ['a.ts'], mission_id: 'm', offMissionVerify: true }).template).toBe('worker_blocker')
  })
})

describe('P2-3 · category-specific wake-up Next: lines', () => {
  it('toolchain, code gate / review and env / credential stops each name their own next move', () => {
    expect(wakeNextStepFor('WORKER_BLOCKER_BROKEN_TOOLCHAIN')).toBe(WAKE_NEXT_STEP_TOOLCHAIN)
    expect(wakeNextStepFor('PLAN_VERIFY_CMD_BROKEN_ON_BASE')).toBe(WAKE_NEXT_STEP_TOOLCHAIN)
    expect(WAKE_NEXT_STEP_TOOLCHAIN).toMatch(/fix the verify command or its runner/)
    expect(WAKE_NEXT_STEP_TOOLCHAIN).not.toMatch(/gh_read/)
    expect(wakeNextStepFor('SURVIVING_MUTANT')).toBe(WAKE_NEXT_STEP_FOLLOW_UP)
    expect(wakeNextStepFor('REVIEW_REJECTED')).toBe(WAKE_NEXT_STEP_FOLLOW_UP)
    expect(wakeNextStepFor('WORKER_BLOCKER_MISSING_ENV_OR_CRED')).toBe(WAKE_NEXT_STEP)
    expect(WAKE_NEXT_STEP).toMatch(/gh_read the ticket, probe the env, or ask the user/)
  })
})

describe('P2-4 · structured blocker receipt', () => {
  it('carries code, reason, turn and the sorted files touched; no fake packet', () => {
    const receipt = blockerReceipt({ code: 'WORKER_BLOCKER_MISSING_ENV_OR_CRED', kind: 'missing_env_or_cred', reason: 'VAULT socket\n.vault-runtime.sock is absent', turn: 3, files_touched: ['src/vault.js', 'src/a.js'], requested_paths: [] })
    expect(receipt).toEqual({
      outcome: 'FAILED',
      blocker: { code: 'WORKER_BLOCKER_MISSING_ENV_OR_CRED', kind: 'missing_env_or_cred', reason: 'VAULT socket .vault-runtime.sock is absent', turn: 3, files_touched: ['src/a.js', 'src/vault.js'], requested_paths: [] },
      packet: null,
      rejected: null,
    })
    expect(blockerReceipt({ code: 'C', kind: 'k', reason: 'x'.repeat(2000), turn: null, files_touched: [] }).blocker.reason.length).toBeLessThanOrEqual(600)
  })
})

describe('P2-5 · orchestrator turns: refactor door, inlined scope, mission.verify', () => {
  const pricing = 'export function calculateDiscount(items) {\n  let discountCents = 0\n  for (const item of items) discountCents += Math.floor(item.unitCents * item.qty * 0.1)\n  return discountCents\n}\n'
  const escrow = 'export function settle(account, amountCents) {\n  account.balanceCents -= amountCents\n}\n'

  it('arithmetic money is no refactor door; settlement money, auth and migrations still are', () => {
    expect(oneWaySignalsOf('src/pricing.ts', pricing)).toEqual(['money'])
    expect(refactorDoorSignalsOf('src/pricing.ts', pricing)).toEqual([])
    expect(refactorDoorSignalsOf('src/settle.ts', escrow)).toEqual(['money'])
    expect(refactorDoorSignalsOf('src/escrow/release.ts', 'export const x = 1\n')).toEqual(['money'])
    // Escrow fee math names a strong money word: settlement, so a refactor of it stays one-way.
    expect(refactorDoorSignalsOf('packages/core/fees.js', 'export function computeEscrowFee(amountCents, feeBps) {\n  return Math.floor((amountCents * feeBps) / 10000);\n}\n')).toEqual(['money'])
  })

  it('plan-check: a two_way refactor card on pricing.ts passes; a two_way feature card or a refactor on settlement code is downgraded', () => {
    const card = (playbook: string) => ({ why: 'w', playbook, door_type: 'two_way', verbatim_literals: [], boundary_matrix: [], error_partition: ['otherwise: throw'] })
    const files: Record<string, string> = { 'src/pricing.ts': pricing, 'src/settle.ts': escrow }
    const ctx = { oneWaySignals: (path: string) => oneWaySignalsOf(path, files[path] ?? ''), refactorDoorSignals: (path: string) => refactorDoorSignalsOf(path, files[path] ?? '') }
    const task = (target: string, playbook: string) => ({ task_id: 'T1', contract: 'keep behavior', edit_targets: [target], spec_card: card(playbook) })
    // v0.2 #30 (D4): the downgraded door is an advisory; planCheckTask (the refusing subset) never holds it.
    const codes = (target: string, playbook: string) => {
      expect(planCheckTask(task(target, playbook) as never, ctx)).toEqual([])
      return planCheckAdvisories({ tasks: [task(target, playbook) as never], missionLiterals: [], ...ctx }).map(issue => issue.code)
    }
    expect(codes('src/pricing.ts', 'refactor')).not.toContain('PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR')
    expect(codes('src/pricing.ts', 'feature')).toContain('PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR')
    expect(codes('src/settle.ts', 'refactor')).toContain('PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR')
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain('a mission asking for a refactor (same results, new shape across callers) is playbook and task_mode refactor, two_way unless it touches settlement money (charges, escrow, balances; a [money-math] door is not)')
  })

  it('live Suite 2: a JS-only one_way card with no check that can kill its mutants is refused at plan time (the runtime proof always would be)', () => {
    const card = (playbook: string) => ({ why: 'w', playbook, door_type: 'one_way', verbatim_literals: [], boundary_matrix: [], error_partition: ['otherwise: throw'] })
    const files: Record<string, string> = { 'src/pricing.ts': pricing, 'src/settle.ts': escrow }
    const ctx = { oneWaySignals: (path: string) => oneWaySignalsOf(path, files[path] ?? ''), refactorDoorSignals: (path: string) => refactorDoorSignalsOf(path, files[path] ?? '') }
    const nodeE = `node --input-type=module -e "const m=await import('./src/pricing.ts');if(m.calculateDiscount([]).netCents!==0)process.exit(1)"`
    const task = (targets: string[], verify_cmd: string, extra: object = {}) => ({ task_id: 'T1', contract: 'c', edit_targets: targets, verify_cmd, spec_card: card('feature'), ...extra })
    const issues = planCheckTask(task(['src/pricing.ts'], nodeE) as never, ctx)
    expect(issues.map(issue => issue.code)).toEqual(['PLAN_CHECK_ONE_WAY_NEEDS_CHECK'])
    // Price arithmetic alone: the message also names the refactor route (two_way); settlement code never gets it.
    expect(issues[0]?.message).toContain('or, if src/pricing.ts keeps its results (price arithmetic only), playbook refactor two_way')
    expect(planCheckTask(task(['src/settle.ts'], 'node -e "1"') as never, ctx)[0]?.message).not.toContain('playbook refactor')
    // A test-runner verify_cmd, a test target or an owned PR-* is a check that can kill mutants.
    expect(planCheckTask(task(['src/pricing.ts'], 'node --test test/pricing.test.mjs') as never, ctx)).toEqual([])
    expect(planCheckTask(task(['src/pricing.ts', 'test/pricing.test.mjs'], nodeE) as never, ctx)).toEqual([])
    expect(planCheckTask(task(['src/pricing.ts'], nodeE, { produces_proofs: ['PR-1'] }) as never, ctx)).toEqual([])
    // A later task's seam_contract defers nothing at run time; only a ledger block / seam row pinning the file does.
    const seam = { task_id: 'T2', contract: 'c', edit_targets: ['src/checkout.ts'], depends_on: ['T1'], spec_card: { ...card('feature'), seam_contract: { upstream_files: ['src/pricing.ts'], invariant: 'i' } } }
    expect(planCheckTask(task(['src/pricing.ts'], nodeE) as never, { ...ctx, tasks: [seam] as never }).map(issue => issue.code)).toEqual(['PLAN_CHECK_ONE_WAY_NEEDS_CHECK'])
    expect(planCheckTask(task(['src/pricing.ts'], nodeE) as never, { ...ctx, modelPinned: (path: string) => path === 'src/pricing.ts' })).toEqual([])
  })

  it('live Suite 2: the turn-1 scaffold labels price arithmetic money-math and settlement money money', () => {
    const repo = tempRepo()
    repo.write('package.json', '{"type":"module"}')
    repo.write('src/pricing.ts', pricing)
    repo.write('src/settle.ts', escrow)
    repo.commit('base')
    const scaffold = preparePlanScaffold(repo.root, { goal: 'refactor calculateDiscount', scope: ['src'], verify: [] } as never)
    expect(scaffold.oneWayDoors).toEqual([{ path: 'src/pricing.ts', signals: ['money-math'] }, { path: 'src/settle.ts', signals: ['money'] }])
    // Live Suite 2 (6/6 orch turns): money-math listed under "one-way doors" drew a one_way feature plan that
    // plan-check refused; it sits on its own line, which names the two ways it can pass.
    const digest = formatPlanScaffoldDigest(scaffold)
    expect(digest).toContain('\none-way doors: src/settle.ts [money]\n')
    expect(digest).toContain(`\n${MONEY_MATH_LABEL}: src/pricing.ts\n`)
    expect(MONEY_MATH_LABEL).toBe('money-math (playbook refactor two_way; one_way needs a test-runner verify_cmd)')
    // A money-math file with another hard signal stays a one-way door.
    expect(formatPlanScaffoldDigest({ ...scaffold, oneWayDoors: [{ path: 'src/p.ts', signals: ['money-math', 'auth'] }] })).toContain('\none-way doors: src/p.ts [money-math+auth]\n')
  })

  it('a small scope is inlined in turn 1 with the mission.verify rule; a large one is not', () => {
    const small = [{ path: 'src/pricing.ts', text: pricing }, { path: 'src/checkout.ts', text: 'export {}\n' }]
    expect(scopeFilesInline(small)).toContain('--- src/pricing.ts\nexport function calculateDiscount')
    expect(scopeFilesInline([{ path: 'a', text: 'x'.repeat(SCOPE_INLINE_MAX_BYTES + 1) }])).toBe('')
    expect(scopeFilesInline(Array.from({ length: 5 }, (_, i) => ({ path: `f${i}`, text: 'x' })))).toBe('')
    const mission = { mission_id: 'm', goal: 'g', scope: ['src/pricing.ts', 'src/checkout.ts'], verify: ['npm test'], constraints: [] }
    const anchor = { anchor_hash: 'h' }
    const prompt = buildOrchestratorPrompt({ mission, anchor, base_commit: 'b', staging_head: 's', mode: { kind: 'INITIAL' }, scope_files: small } as never)
    expect(prompt.userMessage).toContain('<SCOPE_FILES>')
    expect(prompt.userMessage).toContain(ORCHESTRATOR_VERIFY_CMD_TURN_ONE)
    const replan = buildOrchestratorPrompt({ mission, anchor, base_commit: 'b', staging_head: 's', mode: { kind: 'CONTINUATION', checkpoint: { from_agent_run_id: 'x', decisions: [], admitted: [] }, board_decisions: [] }, scope_files: small } as never)
    expect(replan.userMessage).not.toContain('<SCOPE_FILES>')
  })
})
