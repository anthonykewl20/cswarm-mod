// v0.1.15 enterprise scale: nearest-ancestor import configs in a polyglot monorepo, deterministic
// repository-noise filtering, and the proof ledger's narrowed git-OID covered digest.
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { EVAL_MACHINE_CHECK_TYPES } from '../shared/schemas'
import type { AgentTokenLedgerEntry, BudgetMeasurement, TaskProgressRecord } from '../shared/schemas'
import { PANE_INNER_ROWS, PANE_TEXT_WIDTH, initialUiState, paneBodyBudget, paneBodyLines, paneFooterLines, paneHeaderLines, paneProgressLines, paneTokenLines } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { loadImportConfig, nearestConfigDir, scanLocalImports } from '../supervisor/import-scan'
import { measureTask } from '../supervisor/measure-task'
import { MAX_TASKS_PER_WAVE, packWaves } from '../supervisor/plan-waves'
import { coveredFilesDigest, COVERED_PATHSPEC_MAX } from '../supervisor/proof-ledger'
import { GitObjectReader, WorkingTreeReader } from '../supervisor/repo-reader'
import { NOISE_EXCLUDE_GLOB, isNoisePath, noiseKindOf, partitionNoise } from '../supervisor/repo-noise'
import { ROOT_GREP_EXCLUDE_GLOB } from '../supervisor/scout-runner'
import { parseHunks, reanchorRange, reanchorRefs } from '../supervisor/slice-drift'
import { sha256Hex } from '../supervisor/support'
import { PLUGIN_ROOT, cleanupTemp, fastestOf, forbidNetwork, tempRepo, textOfBytes } from './helpers'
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
    // v0.1.18: the fastest of 3 calls: the budget is the filter's own cost, not a loaded machine's noise.
    const { value: once, ms: elapsed } = fastestOf(() => partitionNoise(paths))
    expect(partitionNoise(paths)).toEqual(once)
    expect(once.kept.length + once.skipped).toBe(5_000)
    expect(once.kept.every(path => !isNoisePath(path))).toBe(true)
    expect(elapsed).toBeLessThan(250)
  })

  it('the scout root Grep glob excludes .swarm/, .git/ and every noise rule in one negated alternation', () => {
    expect(ROOT_GREP_EXCLUDE_GLOB).toBe(NOISE_EXCLUDE_GLOB)
    expect(NOISE_EXCLUDE_GLOB.startsWith('!{.swarm/**,.git/**,')).toBe(true)
    for (const part of ['**/node_modules/**', '**/vendor/**', '**/package-lock.json', '**/*.lock', '**/*.min.js', '**/*.js.map', '**/*.generated.*']) expect(NOISE_EXCLUDE_GLOB).toContain(part)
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

describe('cross-wave slice drift (FEAT-22 hardening)', () => {
  it('parses -U0 hunk headers, including implicit counts', () => {
    expect(parseHunks('@@ -80,81 +80,201 @@ x\n@@ -5 +5 @@\n@@ -9,0 +10,3 @@\n')).toEqual([
      { oldStart: 80, oldCount: 81, newStart: 80, newCount: 201 },
      { oldStart: 5, oldCount: 1, newStart: 5, newCount: 1 },
      { oldStart: 9, oldCount: 0, newStart: 10, newCount: 3 },
    ])
  })

  it('shifts ranges below an edit, widens ranges an edit touches, flags deleted ranges', () => {
    const plus120 = [{ oldStart: 80, oldCount: 81, newStart: 80, newCount: 201 }]
    expect(reanchorRange(500, 720, plus120)).toEqual({ kind: 'shifted', start: 620, end: 840 })
    expect(reanchorRange(1, 60, plus120)).toEqual({ kind: 'unchanged', start: 1, end: 60 })
    expect(reanchorRange(150, 170, plus120)).toMatchObject({ kind: 'overlap' })
    const widened = reanchorRange(150, 170, plus120)
    expect(widened.start).toBeLessThanOrEqual(150)
    expect(widened.end).toBeGreaterThanOrEqual(170 + 120 - 0)
    // An insertion after line 10 sits above a range starting at 11, inside one spanning it.
    expect(reanchorRange(11, 20, [{ oldStart: 10, oldCount: 0, newStart: 11, newCount: 5 }])).toEqual({ kind: 'shifted', start: 16, end: 25 })
    expect(reanchorRange(5, 20, [{ oldStart: 10, oldCount: 0, newStart: 11, newCount: 5 }])).toEqual({ kind: 'overlap', start: 5, end: 25 })
    expect(reanchorRange(620, 840, [{ oldStart: 620, oldCount: 221, newStart: 619, newCount: 0 }])).toMatchObject({ kind: 'deleted' })
    // Removing lines above pulls the range up.
    expect(reanchorRange(100, 110, [{ oldStart: 3, oldCount: 7, newStart: 2, newCount: 0 }])).toEqual({ kind: 'shifted', start: 93, end: 103 })
  })

  it('reanchorRefs carries real git ranges and leaves unranged refs alone', () => {
    const repo = tempRepo()
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`)
    repo.write('src/Mono.ts', `${lines.join('\n')}\n`)
    const base = repo.commit('base')
    repo.write('src/Mono.ts', `${[...lines.slice(0, 9), ...Array.from({ length: 30 }, (_, i) => `new ${i}`), ...lines.slice(9)].join('\n')}\n`)
    const head = repo.commit('insert')
    const moved = reanchorRefs(repo.root, base, head, ['src/Mono.ts:200-210', 'src/Mono.ts', 'README.md:1-1'])
    expect(moved.refs).toEqual(['src/Mono.ts:230-240', 'src/Mono.ts', 'README.md:1-1'])
    expect(moved.drift).toEqual([{ from: 'src/Mono.ts:200-210', to: 'src/Mono.ts:230-240', kind: 'shifted' }])
    expect(reanchorRefs(repo.root, head, head, ['src/Mono.ts:1-2']).drift).toEqual([])
  })
})

describe('72x22 pane windowing for 20-task, 8-wave milestones', () => {
  function bigState(tab: 'PROGRESS' | 'TOKENS'): SwarmUiState {
    const base = initialUiState(true)
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      task_id: `T${i + 1}`,
      title: `Migrate billing slice ${i + 1}`,
      wave: Math.floor(i / 3) + 1,
      worker_id: `w-T${i + 1}`,
      tier: 'sonnet' as const,
      depends_on: [],
      satisfies_outcomes: [],
      produces_proofs: [],
      measured_initial_tokens: 1,
      status: (i < 6 ? 'DONE' : i < 9 ? 'ACTIVE' : 'QUEUED') as TaskProgressRecord['status'],
      current_action: '',
      turn: 0,
      max_turns: 8,
      step_context_tokens: 0,
      peak_step_context_tokens: 0,
    }))
    const waves = Array.from({ length: 7 }, (_, i) => ({ waveNumber: i + 1, phase: (i < 2 ? 'MERGED' : i === 2 ? 'CODING' : 'QUEUED') as SwarmUiState['waves'][number]['phase'], taskIds: tasks.filter(t => t.wave === i + 1).map(t => t.task_id), reviewCycles: 0, reviewVerdict: null, verifyPassed: null }))
    const row = (i: number): AgentTokenLedgerEntry => ({
      agent_run_id: `w-run-${i}`, role: 'worker', wave: 1, task_title: 'Migrate billing slice', tier: 'sonnet', primary_model: 'claude-sonnet-5-5', turns_completed: 2, peak_step_context_tokens: 10, soft_cap: 100_000, hard_cap: 130_000, cap_status: 'OK',
      fresh_input_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1, output_tokens: 1, total_tokens: 4, accounting_source: 'RECONCILED_MODEL_USAGE', lifecycle_status: i === 25 ? 'ACTIVE' : 'DONE', started_at: '2026-12-10T00:00:00Z',
    })
    return {
      ...base, phase: 'RUNNING', missionId: 'm', activeTab: tab, currentWave: 3, totalWaves: 7, waves, expandedWaves: [1, 2, 3, 4, 5, 6, 7],
      tasksByWave: Object.fromEntries(waves.map(w => [String(w.waveNumber), tasks.filter(t => t.wave === w.waveNumber)])),
      agentLedger: Array.from({ length: 26 }, (_, i) => row(i)),
    }
  }

  it('unwindowed bodies overflow the pane; windowed ones fit with a +N more row and keep live work', () => {
    const progress = bigState('PROGRESS')
    const tokens = bigState('TOKENS')
    expect(paneProgressLines(progress).length).toBeGreaterThan(PANE_INNER_ROWS)
    expect(paneTokenLines(tokens).length).toBeGreaterThan(PANE_INNER_ROWS)
    for (const state of [progress, tokens]) {
      const budget = paneBodyBudget(state)
      const body = paneBodyLines(state)
      expect(body.length).toBe(budget)
      expect(paneHeaderLines(state).length + 1 + body.length + paneFooterLines(state).length + 1).toBeLessThanOrEqual(PANE_INNER_ROWS)
      expect(body[body.length - 1]?.text).toMatch(/^\+\d+ more/)
      for (const line of body) expect(line.text.length).toBeLessThanOrEqual(PANE_TEXT_WIDTH)
    }
    const shown = paneBodyLines(progress).map(line => line.key)
    expect(shown).toContain('wave-toggle-3')
    for (const id of ['T7', 'T8', 'T9']) expect(shown).toContain(`task-${id}`)
    const ledger = paneBodyLines(tokens).map(line => line.key)
    expect(ledger).toContain('ledger-w-run-25')
    expect(ledger).toContain('sum-1')
  })

  it('small runs are untouched by windowing', () => {
    const state = { ...bigState('PROGRESS'), waves: [], tasksByWave: {}, agentLedger: [] }
    // v0.1.16: the Progress body is the slim bar, the stepper and a breathing row, then the run.
    expect(paneBodyLines(state).map(line => line.key)).toEqual(['bar', 'stepper', 'run-gap', ...paneProgressLines(state).map(line => line.key)])
  })
})

describe('enterprise eval cases: every machine_check expectation is what the real code produces', () => {
  type Check = { id: string; type: string; target: string; expected?: unknown }
  type Case = { name: string; machine_checks: Check[] }
  const suite = (skill: string) => (JSON.parse(readFileSync(join(PLUGIN_ROOT, 'skills', skill, 'evals', 'evals.json'), 'utf8')) as { evals: Case[] }).evals
  const find = (skill: string, name: string) => suite(skill).find(item => item.name === name) as Case
  const expected = (c: Case, id: string) => c.machine_checks.find(check => check.id === id)?.expected

  function task(id: string, edits: string[], reads: string[] = [], deps: string[] = []) {
    return {
      task_id: id,
      title: `Task ${id}`,
      raw: {},
      payload: { tier: 'sonnet', read_only_refs: reads, edit_targets: edits, contract: 'c', verify_cmd: 'npm test' },
      depends_on: deps,
      satisfies_outcomes: [],
      produces_proofs: [],
      receipt_hash: 'h',
    } as never
  }

  it('board-orchestration: the 20-task chain milestone packs into exactly the eight waves the eval expects', () => {
    const c = find('board-orchestration', 'twenty-task-milestone-packs-into-eight-risk-first-waves')
    const tasks = [
      ...Array.from({ length: 8 }, (_, i) => task(`T-0${i + 1}`, [`services/billing/src/step${i + 1}.ts`], [], i === 0 ? [] : [`T-0${i}`])),
      ...Array.from({ length: 12 }, (_, i) => task(`T-${String(i + 9).padStart(2, '0')}`, [`apps/web/src/pages/page${i + 9}.tsx`])),
    ]
    const waves = packWaves(tasks, MAX_TASKS_PER_WAVE)
    expect(waves.length).toBe(expected(c, 'eight-waves'))
    expect(waves[0]?.[0]).toBe(expected(c, 'chain-head-first'))
    expect(waves[6]).toEqual(expected(c, 'wave-7'))
    expect(waves[7]).toEqual(expected(c, 'wave-8'))
    expect(Math.max(...waves.map(wave => wave.length))).toBeLessThanOrEqual(expected(c, 'wave-cap') as number)
    expect(waves.slice(0, 6).flat().filter(id => Number(id.slice(2)) >= 9)).toHaveLength(12)
  })

  it('board-orchestration: the monorepo read-after-write case separates T-02 exactly as expected', () => {
    const c = find('board-orchestration', 'monorepo-cross-service-read-after-write-separated')
    const waves = packWaves([task('T-01', ['packages/core/src/money.ts']), task('T-02', ['apps/web/src/cart.tsx'], ['packages/core/src/money.ts:10-40']), task('T-03', ['services/billing-go/internal/ledger/ledger.go'])], MAX_TASKS_PER_WAVE)
    expect(waves.length).toBe(expected(c, 'two-waves'))
    expect(waves[0]).toEqual(expected(c, 'wave-1'))
    expect(waves[1]).toEqual(expected(c, 'wave-2'))
  })

  it('task-budgeting: measure-task lists the nested-alias import the eval expects first in unlisted_imports', async () => {
    const c = find('task-budgeting', 'monorepo-nested-tsconfig-alias-import-accounted')
    const repo = monorepo()
    const m = (await measureTask({ manifest: sonnet(['apps/web/src/pages/home.tsx']), repo: repo.root, offlineFallback: true })) as BudgetMeasurement
    const paths = m.unlisted_imports.map(entry => entry.path)
    expect(paths).toContain(expected(c, 'alias-import-found'))
    // The eval's fixture imports only the alias: the first (largest) unlisted import is money.ts.
    const solo = tempRepo()
    solo.write('apps/web/tsconfig.json', '{ "compilerOptions": { "paths": { "@core/*": ["../../packages/core/src/*"] } } }\n')
    solo.write('apps/web/src/pages/home.tsx', "import { money } from '@core/money'\n")
    solo.write('packages/core/src/money.ts', textOfBytes(500))
    solo.write('apps/web/package-lock.json', textOfBytes(90_000))
    const only = (await measureTask({ manifest: sonnet(['apps/web/src/pages/home.tsx']), repo: solo.root, offlineFallback: true })) as BudgetMeasurement
    expect(only.unlisted_imports[0]?.path).toBe(expected(c, 'alias-import-found'))
  })

  it('every new enterprise case uses only known machine-check types', () => {
    const names = ['ambiguous-enterprise-ticket-scouts-then-asks', 'monorepo-multi-service-change-proposes-scoped-mission']
    for (const name of names) for (const check of find('intent-triage', name).machine_checks) expect(EVAL_MACHINE_CHECK_TYPES).toContain(check.type)
    for (const check of find('engineering-craft', 'monorepo-go-bugfix-red-on-base-at-service-seam').machine_checks) expect(EVAL_MACHINE_CHECK_TYPES).toContain(check.type)
  })
})
