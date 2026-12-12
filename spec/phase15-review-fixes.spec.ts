// v0.1.15 code-review fixes, failing-first:
//   1. reanchorRange maps start and end independently (end-straddling, start-straddling, enclosing,
//      full-slice deletion, pure insertions at every boundary) and the wave boundary drops a slice
//      whose lines were all deleted instead of collapsing it to a bogus one-line anchor;
//   2. slice drift reads `+++ b/<path>` with core.quotePath=false (non-ASCII and spaced paths);
//   3. an explicit noise-file path_prefix is honored, and only source maps are `.map` noise;
//   5. every field_* eval target parses and grades, including the board `wave-cap` check.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { EVAL_FIELD_CHECK_TYPES, gradeFieldCheck, parseEvalTarget, resolveEvalTarget, validateEvalSuite } from '../shared/schemas'
import type { EvalMachineCheck, EvalSuite, TaskPacket } from '../shared/schemas'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { MAX_TASKS_PER_WAVE, packWaves } from '../supervisor/plan-waves'
import { NOISE_EXCLUDE_GLOB, isNoisePath, noiseKindOf, partitionNoise, prefixIsNoise } from '../supervisor/repo-noise'
import { parseHunks, reanchorRange, reanchorRefs } from '../supervisor/slice-drift'
import { SdkAgentTransport } from '../supervisor/transport'
import type { AgentTransportRequest, SdkQueryFn } from '../supervisor/transport'
import { buildSonnetCoderPrompt, loadInjectedFiles } from '../supervisor/prompts'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, ofType, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, tempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const lines = (n: number, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`)
const file = (rows: string[]) => `${rows.join('\n')}\n`

// ---------------------------------------------------------------------------------------------
// 1. reanchorRange: start and end mapped independently

describe('reanchorRange maps each endpoint through its own hunk', () => {
  it('(a) an end-straddling replacement keeps the slice whole (10-20, not 10-10)', () => {
    expect(reanchorRange(10, 20, [{ oldStart: 18, oldCount: 13, newStart: 18, newCount: 3 }])).toEqual({ kind: 'overlap', start: 10, end: 20 })
  })

  it('(b) an end-straddling pure deletion keeps the surviving lines 10-14, from the real -U0 header too', () => {
    expect(reanchorRange(10, 20, [{ oldStart: 15, oldCount: 16, newStart: 14, newCount: 0 }])).toEqual({ kind: 'overlap', start: 10, end: 14 })
    const repo = tempRepo()
    const original = lines(100)
    repo.write('src/Mono.ts', file(original))
    const base = repo.commit('base')
    repo.write('src/Mono.ts', file([...original.slice(0, 14), ...original.slice(30)]))
    const head = repo.commit('delete 15..30')
    const diff = repo.git('diff', '-U0', base, head, '--', 'src/Mono.ts')
    expect(diff).toContain('@@ -15,16 +14,0 @@')
    expect(parseHunks(diff)).toEqual([{ oldStart: 15, oldCount: 16, newStart: 14, newCount: 0 }])
    const moved = reanchorRefs(repo.root, base, head, ['src/Mono.ts:10-20'])
    expect(moved.refs).toEqual(['src/Mono.ts:10-14'])
    expect(moved.drift).toEqual([{ from: 'src/Mono.ts:10-20', to: 'src/Mono.ts:10-14', kind: 'overlap' }])
  })

  it('(c) a start-straddling replacement maps to 5-11; a start-straddling deletion keeps 16..20 as 5-9', () => {
    expect(reanchorRange(10, 20, [{ oldStart: 5, oldCount: 11, newStart: 5, newCount: 2 }])).toEqual({ kind: 'overlap', start: 5, end: 11 })
    expect(reanchorRange(10, 20, [{ oldStart: 5, oldCount: 11, newStart: 4, newCount: 0 }])).toEqual({ kind: 'overlap', start: 5, end: 9 })
  })

  it('(d) a hunk enclosing both endpoints maps the slice onto its replacement (5-8)', () => {
    expect(reanchorRange(10, 20, [{ oldStart: 5, oldCount: 26, newStart: 5, newCount: 4 }])).toEqual({ kind: 'overlap', start: 5, end: 8 })
  })

  it('(e) a fully deleted slice is reported deleted with start > end, never as a one-line 5-5 slice', () => {
    const gone = reanchorRange(10, 20, [{ oldStart: 5, oldCount: 26, newStart: 4, newCount: 0 }])
    expect(gone.kind).toBe('deleted')
    expect(gone.start).toBeGreaterThan(gone.end)
    expect(gone).toEqual({ kind: 'deleted', start: 5, end: 4 })
    // Deleting exactly the slice, and a deletion from line 1.
    expect(reanchorRange(10, 20, [{ oldStart: 10, oldCount: 11, newStart: 9, newCount: 0 }])).toEqual({ kind: 'deleted', start: 10, end: 9 })
    expect(reanchorRange(1, 3, [{ oldStart: 1, oldCount: 5, newStart: 0, newCount: 0 }])).toEqual({ kind: 'deleted', start: 1, end: 0 })
  })

  it('(e) reanchorRefs drops a deleted slice from the refs and reports it, keeping its siblings', () => {
    const repo = tempRepo()
    const original = lines(100)
    repo.write('src/Mono.ts', file(original))
    const base = repo.commit('base')
    repo.write('src/Mono.ts', file([...original.slice(0, 4), ...original.slice(30)]))
    const head = repo.commit('delete 5..30')
    const moved = reanchorRefs(repo.root, base, head, ['src/Mono.ts:10-20', 'src/Mono.ts:40-50', 'src/Mono.ts'])
    expect(moved.refs).toEqual(['src/Mono.ts:14-24', 'src/Mono.ts'])
    expect(moved.drift).toEqual([
      { from: 'src/Mono.ts:10-20', to: null, kind: 'deleted' },
      { from: 'src/Mono.ts:40-50', to: 'src/Mono.ts:14-24', kind: 'shifted' },
    ])
  })

  it('(f) a pure insertion just before start shifts, strictly inside widens, just after end changes nothing', () => {
    const after = (n: number) => [{ oldStart: n, oldCount: 0, newStart: n + 1, newCount: 3 }]
    expect(reanchorRange(10, 20, after(9))).toEqual({ kind: 'shifted', start: 13, end: 23 })
    expect(reanchorRange(10, 20, after(10))).toEqual({ kind: 'overlap', start: 10, end: 23 })
    expect(reanchorRange(10, 20, after(14))).toEqual({ kind: 'overlap', start: 10, end: 23 })
    expect(reanchorRange(10, 20, after(19))).toEqual({ kind: 'overlap', start: 10, end: 23 })
    expect(reanchorRange(10, 20, after(20))).toEqual({ kind: 'unchanged', start: 10, end: 20 })
    expect(reanchorRange(10, 20, [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 }])).toEqual({ kind: 'shifted', start: 12, end: 22 })
  })

  it('carries the cumulative delta of earlier hunks into a straddling one', () => {
    // +5 lines after line 2, then old 18..30 -> 3 lines: start 10 -> 15, end lands on the replacement's last line.
    expect(reanchorRange(10, 20, [{ oldStart: 2, oldCount: 0, newStart: 3, newCount: 5 }, { oldStart: 18, oldCount: 13, newStart: 23, newCount: 3 }])).toEqual({ kind: 'overlap', start: 15, end: 25 })
    // An edit below the slice never moves it.
    expect(reanchorRange(10, 20, [{ oldStart: 21, oldCount: 4, newStart: 21, newCount: 40 }])).toEqual({ kind: 'unchanged', start: 10, end: 20 })
  })
})

describe('the wave boundary re-anchors straddled slices and drops deleted ones', () => {
  it('wave 1 rewrites old 18..30 and deletes old 40..60: T2 reads 10-20 (now 10-20) and 45-55 (dropped)', { timeout: SLOW }, async () => {
    const original = lines(120, 'mono')
    const repo = repoWith({ 'src/Mono.ts': file(original), 'src/b.ts': 'export const b = 0\n' })
    const cands = [
      cand('T1', { edit_targets: ['src/Mono.ts'], verify_cmd: 'test -s src/Mono.ts', produces_proofs: ['PR-1'] }),
      cand('T2', { edit_targets: ['src/b.ts'], read_only_refs: ['src/Mono.ts:10-20', 'src/Mono.ts:45-55', 'src/Mono.ts:100-110'], depends_on: ['T1'] }),
    ]
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, cands),
      worker: req => {
        const task = req.task as TaskPacket
        if (task.task_id === 'T1') {
          writeText(join(req.cwd, 'src/Mono.ts'), file([...original.slice(0, 17), 'new a', 'new b', 'new c', ...original.slice(30, 39), ...original.slice(60)]))
          return { packet: { status: 'DONE', files_changed: ['src/Mono.ts'], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'rewrote' } }
        }
        writeText(join(req.cwd, 'src/b.ts'), "export const b = 'done T2'\n")
        return { packet: { status: 'DONE', files_changed: ['src/b.ts'], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'ok' } }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status).toBe('DONE')
    const t2 = loadVerifiedPackets(repo.root).packets.find(packet => packet.task_id === 'T2') as TaskPacket
    // 10-20: old 18..30 became 3 lines -> 10-20; 45-55 deleted -> dropped; 100-110: 13->3 and 21 deleted = -31 -> 69-79.
    expect(t2.read_only_refs).toEqual(['src/Mono.ts:10-20', 'src/Mono.ts:69-79'])
    const drift = ofType(run.events, 'PROGRESS').map(event => event.message).find(message => message.startsWith('slice drift before wave 2'))
    expect(drift).toContain('T2 src/Mono.ts:10-20 -> 10-20 (overlap)')
    expect(drift).toContain('T2 src/Mono.ts:45-55 -> dropped (deleted)')
    expect(drift).toContain('T2 src/Mono.ts:100-110 -> 69-79 (shifted)')
    // The wave-2 worker was fed the surviving slices, never a bogus one-line anchor.
    const call = transport.calls.find(item => item.agentRunId === 'w2-T2')
    expect(call?.prompt.userMessage).toContain('mono 100')
    expect(call?.prompt.userMessage).toContain('mono 110')
    expect(call?.prompt.userMessage).not.toContain('mono 45')
  })
})

// ---------------------------------------------------------------------------------------------
// 2. quoted and spaced paths

describe('slice drift on non-ASCII and space-containing paths', () => {
  it('re-anchors café.ts and "my file.ts" across waves, and drops slices of a deleted file', () => {
    const repo = tempRepo()
    repo.git('config', 'core.quotePath', 'true')
    const original = lines(100)
    for (const path of ['src/café.ts', 'src/my file.ts', 'src/gone file.ts']) repo.write(path, file(original))
    const base = repo.commit('base')
    for (const path of ['src/café.ts', 'src/my file.ts']) repo.write(path, file([...lines(10, 'top'), ...original]))
    repo.git('rm', '-q', 'src/gone file.ts')
    const head = repo.commit('wave 1')
    expect(repo.git('diff', '--name-only', base, head)).toContain('"src/caf\\303\\251.ts"')
    const moved = reanchorRefs(repo.root, base, head, ['src/café.ts:50-60', 'src/my file.ts:50-60', 'src/gone file.ts:1-5'])
    expect(moved.refs).toEqual(['src/café.ts:60-70', 'src/my file.ts:60-70'])
    expect(moved.drift).toEqual([
      { from: 'src/café.ts:50-60', to: 'src/café.ts:60-70', kind: 'shifted' },
      { from: 'src/my file.ts:50-60', to: 'src/my file.ts:60-70', kind: 'shifted' },
      { from: 'src/gone file.ts:1-5', to: null, kind: 'deleted' },
    ])
  })
})

describe('slice drift ignores the user\'s diff prefix config', () => {
  it('diff.noprefix=true does not strip a real top-level b/ directory from the key', () => {
    const repo = tempRepo()
    repo.git('config', 'diff.noprefix', 'true')
    const original = lines(100)
    repo.write('b/core/Mono.ts', file(original))
    const base = repo.commit('base')
    repo.write('b/core/Mono.ts', file([...lines(5, 'top'), ...original]))
    const head = repo.commit('insert')
    expect(reanchorRefs(repo.root, base, head, ['b/core/Mono.ts:50-60']).refs).toEqual(['b/core/Mono.ts:55-65'])
  })
})

// ---------------------------------------------------------------------------------------------
// 3. noise: explicit file prefixes and .map alignment

type FakeTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }

function fakeSdk(script: (call: (name: string, args: Record<string, unknown>) => Promise<string>) => Promise<void>) {
  let tools: FakeTool[] = []
  const factory = (_name: string, list: unknown[]) => {
    tools = list as FakeTool[]
    return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
  }
  const query = ((args: { prompt: AsyncIterable<unknown> }) =>
    (async function* () {
      const iterator = args.prompt[Symbol.asyncIterator]()
      await iterator.next()
      const call = async (name: string, input: Record<string, unknown>) => (await (tools.find(item => item.name === name) as FakeTool).handler(input, {})).content.map(part => part.text).join('')
      await script(call)
      await new Promise(resolve => setImmediate(resolve))
      yield { type: 'result', subtype: 'success', is_error: false, result: '{"status":"DONE","files_changed":[],"verify":{"cmd":"true","exit_code":0,"passed":true,"summary":"ok"},"notes":"n"}', modelUsage: {} }
    })()) as unknown as SdkQueryFn
  return { query, factory }
}

function workerRequest(root: string, head: string): AgentTransportRequest {
  const task = { task_id: 'T1', title: 'Read noise on purpose', worker_id: 'w1-T1', worktree: '.swarm/wt/w1-T1', tier: 'sonnet', read_only_refs: [], edit_targets: ['src/a.ts'], contract: 'Inspect the lockfile', verify_cmd: 'true', depends_on: [], satisfies_outcomes: ['OC-1'], produces_proofs: [], receipt_hash: 'r'.repeat(64) } as TaskPacket
  const prompt = buildSonnetCoderPrompt({ mission: missionOf(anchorOf(['OC-1'], [])), task, files: loadInjectedFiles(root, head, { ...task, read_only_refs: [] }) })
  return { role: 'sonnet_coder', agentRunId: 'w1-T1', ledgerRole: 'worker', missionId: 'csv-export', wave: 1, taskId: 'T1', taskTitle: task.title, prompt, repoRoot: root, cwd: root, task, preInjected: task.edit_targets, maxTurns: 8 }
}

function noisyRepo() {
  return repoWith({
    'services/api-php/composer.lock': '{"packages":[{"name":"acme/lib","version":"1.2.3"}]}\n',
    'src/schema.generated.ts': 'export const SCHEMA_VERSION = 7\n',
    'src/routes.map': 'GET /invoices -> InvoiceController#index\n',
    'dist/app.js.map': '{"version":3,"sources":["InvoiceController"]}\n',
    'dist/app.min.js': 'var InvoiceController=1\n',
  })
}

describe('noise filter: explicit file prefixes and source-map alignment', () => {
  it('a prefix naming a noise file itself is explicit; default filtering is unchanged', () => {
    expect(prefixIsNoise('services/api-php/composer.lock')).toBe(true)
    expect(prefixIsNoise('src/schema.generated.ts')).toBe(true)
    expect(prefixIsNoise('dist/app.js.map')).toBe(true)
    expect(prefixIsNoise('services/api-php')).toBe(false)
    expect(prefixIsNoise('src')).toBe(false)
    expect(prefixIsNoise('')).toBe(false)
    expect(partitionNoise(['services/api-php/composer.lock'], 'services/api-php/composer.lock')).toEqual({ kept: ['services/api-php/composer.lock'], skipped: 0 })
    expect(partitionNoise(['services/api-php/composer.json', 'services/api-php/composer.lock'], 'services/api-php')).toEqual({ kept: ['services/api-php/composer.json'], skipped: 1 })
  })

  it('only source maps are .map noise: src/routes.map is source, dist/app.js.map is not', () => {
    expect(noiseKindOf('src/routes.map')).toBeUndefined()
    expect(noiseKindOf('dist/app.js.map')).toBe('minified')
    expect(noiseKindOf('dist/site.css.map')).toBe('minified')
    expect(NOISE_EXCLUDE_GLOB).not.toContain('**/*.map,')
    for (const part of ['**/*.js.map', '**/*.mjs.map', '**/*.cjs.map', '**/*.css.map']) expect(NOISE_EXCLUDE_GLOB).toContain(part)
  })

  it('the scout glob and noiseKindOf agree path for path under real ripgrep', () => {
    let rg = true
    try {
      execFileSync('rg', ['--version'], { stdio: 'ignore' })
    } catch {
      rg = false
    }
    if (!rg) return
    const repo = tempRepo()
    const paths = ['src/routes.map', 'src/app.ts', 'dist/app.js.map', 'dist/app.mjs.map', 'dist/site.css.map', 'dist/app.min.js', 'dist/data.min.json', 'yarn.lock', 'apps/web/package-lock.json', 'src/schema.generated.ts', 'src/types.generated.d.ts', 'api/v1/api.pb.go', 'vendor/x/y.php', 'apps/web/node_modules/r/index.js', 'models/m_pb2.py']
    for (const path of paths) repo.write(path, 'needle\n')
    const listed = execFileSync('rg', ['--files', '--hidden', '--no-ignore', '--glob', NOISE_EXCLUDE_GLOB], { cwd: repo.root, encoding: 'utf8' }).split('\n').filter(Boolean).sort()
    expect(listed).toEqual([...paths.filter(path => !isNoisePath(path)), 'README.md'].sort())
  })

  it('list_files and grep_repo honor an explicit noise-file path_prefix and show first-party .map files', async () => {
    const repo = noisyRepo()
    const head = repo.git('rev-parse', 'HEAD')
    const out: Record<string, string> = {}
    const fake = fakeSdk(async call => {
      out.listLock = await call('list_files', { path_prefix: 'services/api-php/composer.lock' })
      out.grepLock = await call('grep_repo', { pattern: 'acme/lib', path_prefix: 'services/api-php/composer.lock' })
      out.grepGenerated = await call('grep_repo', { pattern: 'SCHEMA_VERSION', path_prefix: 'src/schema.generated.ts' })
      out.listAll = await call('list_files', {})
      out.grepAll = await call('grep_repo', { pattern: 'InvoiceController|SCHEMA_VERSION|acme' })
      out.listSrc = await call('list_files', { path_prefix: 'src' })
    })
    await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(workerRequest(repo.root, head))
    expect(out.listLock).toMatch(/^services\/api-php\/composer\.lock\n/)
    expect(out.grepLock).toMatch(/^services\/api-php\/composer\.lock:1: /)
    expect(out.grepGenerated).toMatch(/^src\/schema\.generated\.ts:1: export const SCHEMA_VERSION = 7/)
    // Unprefixed: noise stays hidden, the first-party .map file does not.
    expect(out.listAll).toContain('src/routes.map')
    expect(out.listAll).not.toContain('dist/app.js.map')
    expect(out.listAll).not.toContain('composer.lock\n')
    expect(out.listAll).toContain('4 lockfile/minified/generated/vendor files hidden')
    expect(out.grepAll).toContain('src/routes.map:1: GET /invoices -> InvoiceController#index')
    expect(out.grepAll).not.toContain('dist/')
    expect(out.grepAll).not.toContain('composer.lock')
    expect(out.listSrc).toContain('src/routes.map')
    expect(out.listSrc).not.toContain('schema.generated')
  })
})

describe('live Suite 3: an installed, gitignored dependency is visible to list_files and read_slice', () => {
  it('lists node_modules/@corp from disk (not "(no files)") and reads its types through the worktree link', async () => {
    const repo = repoWith({ '.gitignore': 'node_modules\n', 'src/a.ts': 'export const a = 1\n', 'package.json': '{"dependencies":{"@corp/vault-sdk":"1.0.0","left-pad":"1.0.0"}}\n' })
    const head = repo.git('rev-parse', 'HEAD')
    repo.write('node_modules/@corp/vault-sdk/package.json', '{"name":"@corp/vault-sdk"}\n')
    repo.write('node_modules/@corp/vault-sdk/index.d.ts', 'export function openVaultSession(ns: string): { leaseId: string; ttlSec: number }\n')
    // A worker worktree: its node_modules is a link into the primary checkout; a vendor link out of both is not.
    const wt = join(repo.root, '.swarm', 'wt', 'w1-T1')
    mkdirSync(wt, { recursive: true })
    repo.git('worktree', 'add', '-q', '--detach', wt, head)
    symlinkSync(join(repo.root, 'node_modules'), join(wt, 'node_modules'))
    const outside = repoWith({})
    writeFileSync(join(outside.root, 'secret.txt'), 'nope\n')
    symlinkSync(outside.root, join(wt, 'vendor'))
    const out: Record<string, string> = {}
    const fake = fakeSdk(async call => {
      out.list = await call('list_files', { path_prefix: 'node_modules/@corp' })
      out.read = await call('read_slice', { path: 'node_modules/@corp/vault-sdk/index.d.ts' })
      out.escape = await call('read_slice', { path: 'vendor/secret.txt' })
      out.missing = await call('list_files', { path_prefix: 'node_modules/@nope' })
      out.all = await call('list_files', {})
    })
    await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent({ ...workerRequest(repo.root, head), cwd: wt })
    expect(out.list).toContain('node_modules/@corp/ is gitignored, so not in git; installed dependency files on disk, read-only')
    expect(out.list).toContain('node_modules/@corp/vault-sdk/index.d.ts')
    expect(out.list).not.toBe('(no files)')
    expect(out.read).toContain('openVaultSession(ns: string)')
    expect(out.escape).toContain('PATH_REFUSED')
    expect(out.missing).toMatch(/^\(no files\)/)
    // Unprefixed: the gitignored tree is named, with the declared packages that are installed (not left-pad).
    expect(out.all).toContain('(node_modules/ is installed but gitignored, so not listed here; declared packages installed: node_modules/@corp/vault-sdk; pass one as path_prefix')
    expect(out.all).not.toContain('left-pad')
    expect(out.all).not.toContain('node_modules/@corp/vault-sdk/index.d.ts')
  })
})

describe('grep_repo on a lockfile over the 1 MiB per-file cap', () => {
  it('an explicit file prefix searches it; an unprefixed search says what it skipped', async () => {
    const big = `${'{"name":"filler","version":"0.0.0"},\n'.repeat(40_000)}{"name":"lodash","version":"4.17.21"}\n`
    expect(Buffer.byteLength(big)).toBeGreaterThan(1024 * 1024)
    const repo = repoWith({ 'apps/web/package-lock.json': big, 'apps/web/big-data.json': big })
    const head = repo.git('rev-parse', 'HEAD')
    const out: Record<string, string> = {}
    const fake = fakeSdk(async call => {
      out.explicit = await call('grep_repo', { pattern: 'lodash', path_prefix: 'apps/web/package-lock.json' })
      out.dir = await call('grep_repo', { pattern: 'lodash', path_prefix: 'apps/web' })
    })
    await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(workerRequest(repo.root, head))
    expect(out.explicit).toMatch(/^apps\/web\/package-lock\.json:40001: \{"name":"lodash"/)
    expect(out.dir).toContain('(no matches)')
    expect(out.dir).toContain('1 file over 1 MiB not searched (apps/web/big-data.json); name it as path_prefix to search it')
  })
})

// ---------------------------------------------------------------------------------------------
// 5. machine-gradable eval targets

describe('eval machine checks: every field_* target parses and the board cases grade', () => {
  const skills = ['task-budgeting', 'board-orchestration', 'intent-triage', 'engineering-craft']
  const suiteOf = (skill: string) => JSON.parse(readFileSync(join(PLUGIN_ROOT, 'skills', skill, 'evals', 'evals.json'), 'utf8')) as EvalSuite

  it('parses dotted fields, [N], [-N], [*] and [key=value]; refuses anything else', () => {
    expect(parseEvalTarget('board.waves[*].task_ids.length')).toEqual({ ok: true, steps: [{ field: 'board' }, { field: 'waves' }, { each: true }, { field: 'task_ids' }, { field: 'length' }] })
    expect(parseEvalTarget('measurements[-1].verdict')).toMatchObject({ ok: true, steps: [{ field: 'measurements' }, { index: -1 }, { field: 'verdict' }] })
    expect(parseEvalTarget('receipts[tier=haiku].worst_case_tokens')).toMatchObject({ ok: true, steps: [{ field: 'receipts' }, { where: ['tier', 'haiku'] }, { field: 'worst_case_tokens' }] })
    for (const bad of ['', 'board..waves', 'board.waves[', 'board.waves[x]', 'board.waves[**]', '.board', 'board.waves[0]x']) expect(parseEvalTarget(bad).ok).toBe(false)
  })

  it('every field_equals / field_at_most / field_at_least target in all four suites parses', () => {
    let count = 0
    for (const skill of skills) {
      for (const item of suiteOf(skill).evals) {
        for (const check of item.machine_checks) {
          if (!EVAL_FIELD_CHECK_TYPES.includes(check.type)) continue
          count++
          expect(parseEvalTarget(check.target), `${skill}/${item.name}/${check.id}`).toMatchObject({ ok: true })
        }
      }
    }
    expect(count).toBeGreaterThan(20)
  })

  it('validateEvalSuite rejects a field_* target the grader cannot evaluate', () => {
    const good = suiteOf('board-orchestration')
    const broken = { ...good, evals: good.evals.map((item, i) => (i === 0 ? { ...item, machine_checks: [...item.machine_checks, { id: 'bad-target', type: 'field_at_most', target: 'board.waves[?].x', expected: 3 }] } : item)) }
    expect((validateEvalSuite(broken) as { errors?: string[] }).errors?.join(' ')).toContain('target')
  })

  it('the 8-wave milestone and read-after-write cases grade PASS on every field check against the real packer', () => {
    const task = (id: string, edits: string[], reads: string[] = [], deps: string[] = []) =>
      ({ task_id: id, title: `Task ${id}`, raw: {}, payload: { tier: 'sonnet', read_only_refs: reads, edit_targets: edits, contract: 'c', verify_cmd: 'npm test' }, depends_on: deps, satisfies_outcomes: [], produces_proofs: [], receipt_hash: 'h' }) as never
    const boardOf = (waves: string[][]) => ({ board: { total_waves: waves.length, waves: waves.map((ids, i) => ({ wave_number: i + 1, task_ids: ids })) } })
    const cases: [string, ReturnType<typeof boardOf>][] = [
      [
        'twenty-task-milestone-packs-into-eight-risk-first-waves',
        boardOf(
          packWaves(
            [
              ...Array.from({ length: 8 }, (_, i) => task(`T-0${i + 1}`, [`services/billing/src/step${i + 1}.ts`], [], i === 0 ? [] : [`T-0${i}`])),
              ...Array.from({ length: 12 }, (_, i) => task(`T-${String(i + 9).padStart(2, '0')}`, [`apps/web/src/pages/page${i + 9}.tsx`])),
            ],
            MAX_TASKS_PER_WAVE,
          ),
        ),
      ],
      ['monorepo-cross-service-read-after-write-separated', boardOf(packWaves([task('T-01', ['packages/core/src/money.ts']), task('T-02', ['apps/web/src/cart.tsx'], ['packages/core/src/money.ts:10-40']), task('T-03', ['services/billing-go/internal/ledger/ledger.go'])], MAX_TASKS_PER_WAVE))],
    ]
    for (const [name, observed] of cases) {
      const c = suiteOf('board-orchestration').evals.find(item => item.name === name)
      const fieldChecks = (c?.machine_checks ?? []).filter(check => EVAL_FIELD_CHECK_TYPES.includes(check.type))
      expect(fieldChecks.length).toBeGreaterThan(1)
      for (const check of fieldChecks) expect(gradeFieldCheck(check, observed), `${name}/${check.id}`).toEqual({ pass: true })
    }
    const cap = suiteOf('board-orchestration').evals.flatMap(item => item.machine_checks).find(check => check.id === 'wave-cap') as EvalMachineCheck
    expect(gradeFieldCheck(cap, boardOf([['A', 'B', 'C'], ['D']]))).toEqual({ pass: true })
    expect(gradeFieldCheck(cap, boardOf([['A', 'B', 'C', 'D'], ['E']]))).toMatchObject({ pass: false })
    expect(gradeFieldCheck(cap, boardOf([]))).toMatchObject({ pass: false })
  })

  it('resolveEvalTarget: [*] projects, [-1] counts from the end, [k=v] filters, a missing field resolves to nothing', () => {
    const observed = { m: [{ v: 1, tier: 'haiku' }, { v: 5, tier: 'sonnet' }, { v: 3, tier: 'haiku' }] }
    expect(resolveEvalTarget(observed, 'm[*].v')).toEqual([1, 5, 3])
    expect(resolveEvalTarget(observed, 'm[-1].v')).toEqual([3])
    expect(resolveEvalTarget(observed, 'm[tier=haiku].v')).toEqual([1, 3])
    expect(resolveEvalTarget(observed, 'm.length')).toEqual([3])
    expect(resolveEvalTarget(observed, 'm[9].v')).toEqual([])
    expect(gradeFieldCheck({ id: 'x', type: 'field_equals', target: 'm[0]', expected: 1 }, observed)).toMatchObject({ pass: false })
    expect(gradeFieldCheck({ id: 'x', type: 'field_at_least', target: 'm[*].v', expected: 1 }, observed)).toEqual({ pass: true })
  })
})
