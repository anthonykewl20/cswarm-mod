// v0.1.15 enterprise scale: nearest-ancestor import configs in a polyglot monorepo, deterministic
// repository-noise filtering, and the proof ledger's narrowed git-OID covered digest.
import { realpathSync } from 'node:fs'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { BudgetMeasurement } from '../shared/schemas'
import { loadImportConfig, nearestConfigDir, scanLocalImports } from '../supervisor/import-scan'
import { measureTask } from '../supervisor/measure-task'
import { coveredFilesDigest, COVERED_PATHSPEC_MAX } from '../supervisor/proof-ledger'
import { GitObjectReader, WorkingTreeReader } from '../supervisor/repo-reader'
import { NOISE_EXCLUDE_GLOB, isNoisePath, noiseKindOf, partitionNoise } from '../supervisor/repo-noise'
import { ROOT_GREP_EXCLUDE_GLOB } from '../supervisor/scout-runner'
import { sha256Hex } from '../supervisor/support'
import { cleanupTemp, forbidNetwork, tempRepo, textOfBytes } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

function monorepo(): TempRepo {
  const repo = tempRepo()
  repo.write('tsconfig.json', '{ "compilerOptions": { "baseUrl": ".", "paths": { "@root/*": ["shared/*"] } } }\n')
  repo.write('shared/log.ts', textOfBytes(90))
  // apps/web: its own tsconfig (JSONC, local extends) with an @/ alias to apps/web/src.
  repo.write('apps/web/tsconfig.base.json', '{ "compilerOptions": { "baseUrl": "." } }\n')
  repo.write('apps/web/tsconfig.json', '// web\n{ "extends": "./tsconfig.base.json", "compilerOptions": { "paths": { "@/*": ["src/*"], "@core/*": ["../../packages/core/src/*"] }, }, }\n')
  repo.write('apps/web/src/pages/home.tsx', "import { Button } from '@/ui/button'\nimport { money } from '@core/money'\nimport { log } from '@root/log'\nexport const Home = () => Button(money(1))\n")
  repo.write('apps/web/src/ui/button.tsx', textOfBytes(300))
  repo.write('packages/core/src/money.ts', textOfBytes(200))
  // packages/legacy: jsconfig only.
  repo.write('packages/legacy/jsconfig.json', '{ "compilerOptions": { "baseUrl": "lib" } }\n')
  repo.write('packages/legacy/lib/index.js', "import { fmt } from 'fmt/date'\n")
  repo.write('packages/legacy/lib/fmt/date.js', textOfBytes(110))
  // services/billing-go: nested go.mod.
  repo.write('services/billing-go/go.mod', 'module acme.dev/billing\n\ngo 1.24\n')
  repo.write('services/billing-go/cmd/api/main.go', 'package main\n\nimport (\n\t"fmt"\n\t"acme.dev/billing/internal/ledger"\n)\n')
  repo.write('services/billing-go/internal/ledger/ledger.go', textOfBytes(400))
  repo.write('services/billing-go/internal/ledger/ledger_test.go', textOfBytes(9_000))
  // services/api-php: nested composer.json PSR-4.
  repo.write('services/api-php/composer.json', JSON.stringify({ autoload: { 'psr-4': { 'Api\\': 'src/' } } }))
  repo.write('services/api-php/src/Http/Controller.php', '<?php\nnamespace Api\\Http;\nuse Api\\Billing\\Invoice;\n')
  repo.write('services/api-php/src/Billing/Invoice.php', textOfBytes(250))
  // Noise that must never be scanned.
  repo.write('apps/web/package-lock.json', textOfBytes(50_000))
  repo.write('apps/web/dist/app.min.js', textOfBytes(80_000))
  repo.write('packages/core/src/schema.generated.ts', textOfBytes(30_000))
  repo.write('services/api-php/vendor/acme/lib/Thing.php', textOfBytes(500))
  return repo
}

function sonnet(edits: string[]) {
  return { task_id: 'T-02', title: 'Wire the monorepo feature', tier: 'sonnet', read_only_refs: [], edit_targets: edits, contract: 'Wire the monorepo feature end to end', verify_cmd: 'npm test' }
}

describe('nearest-ancestor import configs (FEAT-33 monorepo)', () => {
  it('each importer resolves through its own tsconfig/jsconfig, go.mod and composer.json', () => {
    const repo = monorepo()
    const reader = new WorkingTreeReader(realpathSync(repo.root))
    const config = loadImportConfig(reader)
    const scan = (path: string, text: string) => scanLocalImports(reader, path, text, config).sort()
    expect(nearestConfigDir(reader, 'apps/web/src/pages/home.tsx', 'ts')).toBe('apps/web')
    expect(nearestConfigDir(reader, 'shared/log.ts', 'ts')).toBe('')
    expect(nearestConfigDir(reader, 'services/billing-go/cmd/api/main.go', 'go')).toBe('services/billing-go')
    expect(nearestConfigDir(reader, 'shared/log.ts', 'go')).toBeUndefined()
    // apps/web's own tsconfig wins over the root's, so @root/* (declared only at the root) is not resolved there.
    expect(scan('apps/web/src/pages/home.tsx', "import { Button } from '@/ui/button'\nimport { money } from '@core/money'\nimport { log } from '@root/log'\n")).toEqual([
      'apps/web/src/ui/button.tsx',
      'packages/core/src/money.ts',
    ])
    expect(scan('packages/legacy/lib/index.js', "import { fmt } from 'fmt/date'\n")).toEqual(['packages/legacy/lib/fmt/date.js'])
    expect(scan('services/billing-go/cmd/api/main.go', 'package main\nimport "acme.dev/billing/internal/ledger"\n')).toEqual(['services/billing-go/internal/ledger/ledger.go'])
    expect(scan('services/api-php/src/Http/Controller.php', '<?php\nuse Api\\Billing\\Invoice;\n')).toEqual(['services/api-php/src/Billing/Invoice.php'])
    // A root-level importer still uses the root config, exactly as before.
    expect(scan('tools/x.ts', "import { log } from '@root/log'\n")).toEqual(['shared/log.ts'])
  })

  it('measure_task reports nested-config imports identically from the working tree and from a commit', async () => {
    const repo = monorepo()
    const edits = ['apps/web/src/pages/home.tsx', 'services/billing-go/cmd/api/main.go', 'services/api-php/src/Http/Controller.php']
    const expected = [
      ['services/billing-go/internal/ledger/ledger.go', 400],
      ['apps/web/src/ui/button.tsx', 300],
      ['services/api-php/src/Billing/Invoice.php', 250],
      ['packages/core/src/money.ts', 200],
    ]
    const tree = (await measureTask({ manifest: sonnet(edits), repo: repo.root, offlineFallback: true })) as BudgetMeasurement
    expect(tree.unlisted_imports.map(entry => [entry.path, entry.bytes])).toEqual(expected)
    const sha = repo.commit('monorepo')
    const blob = (await measureTask({ manifest: sonnet(edits), repo: repo.root, offlineFallback: true, commit: sha })) as BudgetMeasurement
    expect(blob.unlisted_imports.map(entry => [entry.path, entry.bytes])).toEqual(expected)
    const objects = new GitObjectReader(realpathSync(repo.root), sha)
    expect(nearestConfigDir(objects, 'services/api-php/src/Http/Controller.php', 'php')).toBe('services/api-php')
  })

  it('a nested config never reaches outside the repository', () => {
    const repo = tempRepo()
    repo.write('apps/web/tsconfig.json', '{ "compilerOptions": { "baseUrl": "../../..", "paths": { "x/*": ["../../../etc/*"] } } }\n')
    repo.write('apps/web/a.ts', "import 'x/passwd'\nimport 'etc/passwd'\n")
    const reader = new WorkingTreeReader(realpathSync(repo.root))
    expect(scanLocalImports(reader, 'apps/web/a.ts', "import 'x/passwd'\nimport 'etc/passwd'\n", loadImportConfig(reader))).toEqual([])
  })
})

describe('repository noise filter', () => {
  it('classifies lockfiles, minified bundles, generated code and vendored trees deterministically', () => {
    expect(noiseKindOf('apps/web/package-lock.json')).toBe('lockfile')
    expect(noiseKindOf('yarn.lock')).toBe('lockfile')
    expect(noiseKindOf('services/billing-go/go.sum')).toBe('lockfile')
    expect(noiseKindOf('services/api-php/composer.lock')).toBe('lockfile')
    expect(noiseKindOf('apps/web/dist/app.min.js')).toBe('minified')
    expect(noiseKindOf('apps/web/dist/app.js.map')).toBe('minified')
    expect(noiseKindOf('packages/core/src/schema.generated.ts')).toBe('generated')
    expect(noiseKindOf('services/billing-go/api/v1/api.pb.go')).toBe('generated')
    expect(noiseKindOf('services/api-php/vendor/acme/lib/Thing.php')).toBe('vendor')
    expect(noiseKindOf('apps/web/node_modules/react/index.js')).toBe('vendor')
    for (const path of ['src/lockdown.ts', 'src/minify.ts', 'src/generated.ts', 'src/vendor.ts', 'go.mod', 'composer.json', 'package.json', 'src/admin.js']) expect(isNoisePath(path)).toBe(false)
  })

  it('keeps an explicitly requested noise subtree reachable, and filters 5,000 paths fast', () => {
    expect(partitionNoise(['vendor/a.php', 'vendor/b.php'], 'vendor')).toEqual({ kept: ['vendor/a.php', 'vendor/b.php'], skipped: 0 })
    const paths: string[] = []
    for (let i = 0; i < 5_000; i++) paths.push(i % 5 === 0 ? `apps/web/node_modules/p${i}/index.js` : i % 7 === 0 ? `packages/core/src/m${i}.generated.ts` : `packages/core/src/m${i}.ts`)
    const started = performance.now()
    const once = partitionNoise(paths)
    const elapsed = performance.now() - started
    expect(partitionNoise(paths)).toEqual(once)
    expect(once.kept.length + once.skipped).toBe(5_000)
    expect(once.kept.every(path => !isNoisePath(path))).toBe(true)
    expect(elapsed).toBeLessThan(250)
  })

  it('the scout root Grep glob excludes .swarm/, .git/ and every noise rule in one negated alternation', () => {
    expect(ROOT_GREP_EXCLUDE_GLOB).toBe(NOISE_EXCLUDE_GLOB)
    expect(NOISE_EXCLUDE_GLOB.startsWith('!{.swarm/**,.git/**,')).toBe(true)
    for (const part of ['**/node_modules/**', '**/vendor/**', '**/package-lock.json', '**/*.lock', '**/*.min.*', '**/*.generated.*']) expect(NOISE_EXCLUDE_GLOB).toContain(part)
    expect((NOISE_EXCLUDE_GLOB.match(/\{/g) ?? []).length).toBe(1)
  })
})

describe('proof ledger covered digest from git blob OIDs', () => {
  function fullDigest(repo: TempRepo, base: string, scope: string[]): string {
    const blobs = new Map<string, string>()
    for (const record of repo.git('ls-tree', '-r', '-z', '--full-tree', 'HEAD').split('\0')) {
      const tab = record.indexOf('\t')
      if (tab !== -1) blobs.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[2] ?? '')
    }
    const changed = repo.git('diff', '--name-only', '-z', '--no-renames', base, 'HEAD', '--').split('\0').filter(Boolean)
    const prefixes = scope.map(entry => entry.replace(/:\d+-\d+$/, '').replace(/\/+$/, '').replace(/^\.\//, '')).filter(Boolean)
    const covered = new Set(changed)
    for (const path of blobs.keys()) if (prefixes.some(prefix => prefix === '.' || path === prefix || path.startsWith(`${prefix}/`))) covered.add(path)
    return `files:${sha256Hex([...covered].sort().map(path => `${path}\0${blobs.get(path) ?? 'absent'}\n`).join(''))}`
  }

  it('the narrowed listing hashes exactly what the full-tree listing hashes, deletions included', () => {
    const repo = monorepo()
    const base = repo.commit('base')
    repo.write('apps/web/src/ui/button.tsx', textOfBytes(301))
    repo.git('rm', '-q', 'packages/legacy/lib/fmt/date.js')
    repo.write('services/new/file.ts', 'x\n')
    repo.commit('change')
    for (const scope of [['apps/web/'], ['services/billing-go', 'apps/web/src/pages/home.tsx:1-3'], ['./packages'], ['.'], [], ['packages/legacy/lib/fmt/date.js']]) {
      expect(coveredFilesDigest(repo.root, base, scope)).toBe(fullDigest(repo, base, scope))
    }
    expect(COVERED_PATHSPEC_MAX).toBeGreaterThanOrEqual(1_000)
  })
})
