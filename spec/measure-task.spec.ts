// Phase 2 · Deterministic task budgeter. Temp git repos, zero live model or API calls.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { extractBudgetManifestPayload, receiptSignedPayload, validateBudgetMeasurement } from '../shared/schemas'
import type { BudgetMeasurement, BudgetReceipt } from '../shared/schemas'
import { jsCandidates, jsLocalSpecifiers, stripComments } from '../supervisor/import-scan'
import { ANTHROPIC_VERSION, COUNT_TOKENS_URL, measureTask, sliceLines } from '../supervisor/measure-task'
import type { FetchLike, MeasureOptions } from '../supervisor/measure-task'
import { CswarmError, ensureSwarmDir, hmacSha256Hex } from '../supervisor/support'
import { cleanupTemp, forbidNetwork, PLUGIN_ROOT, runCli, tempDir, tempRepo, textOfBytes } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const MEASURE_CLI = join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'scripts', 'measure-task.mjs')

function haiku(refs: string[], extra: Record<string, unknown> = {}) {
  return { task_id: 'T-01', title: 'Summarize the parser module', tier: 'haiku', read_only_refs: refs, edit_targets: [], contract: 'Explain how the parser tokenizes input', verify_cmd: '', ...extra }
}

function sonnet(edits: string[], refs: string[] = [], extra: Record<string, unknown> = {}) {
  return { task_id: 'T-02', title: 'Add CSV export to the exporter', tier: 'sonnet', read_only_refs: refs, edit_targets: edits, contract: 'Add a CSV writer with RFC 4180 quoting', verify_cmd: 'npm test', ...extra }
}

function offline(repo: TempRepo, manifest: unknown, extra: Partial<MeasureOptions> = {}): Promise<BudgetMeasurement> {
  return measureTask({ manifest, repo: repo.root, offlineFallback: true, ...extra })
}

async function refusal(promise: Promise<unknown>): Promise<CswarmError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CswarmError) return error
    throw error
  }
  throw new Error('expected a CswarmError')
}

function receipts(repo: TempRepo): string[] {
  const dir = join(repo.root, '.swarm', 'receipts')
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

/** Size of the framed piece around `content` at `path`, learned from a one-line calibration run. */
async function overheadFor(repo: TempRepo, manifestOf: (path: string) => unknown, path: string): Promise<{ framing: number; header: number }> {
  repo.write(path, 'x\n')
  const m = await offline(repo, manifestOf(path))
  const piece = m.largest_first_breakdown.find(p => p.spec === path)
  const framing = m.injected_bytes - (piece?.bytes ?? 0)
  return { framing, header: (piece?.bytes ?? 0) - 2 }
}

describe('extractBudgetManifestPayload', () => {
  it('normalizes, sorts and validates the five budget fields of a candidate or a packet', () => {
    const extracted = extractBudgetManifestPayload({ ...sonnet(['./src//b.ts', 'src/a.ts'], ['src/z.ts:3-9', './src/y.ts']), worker_id: 'ignored', title: 'ignored' })
    expect(extracted).toEqual({
      ok: true,
      value: { tier: 'sonnet', read_only_refs: ['src/y.ts', 'src/z.ts:3-9'], edit_targets: ['src/a.ts', 'src/b.ts'], contract: 'Add a CSV writer with RFC 4180 quoting', verify_cmd: 'npm test' },
    })
  })

  it('rejects duplicates after normalization, Haiku edits, ranges on edit targets and globs', () => {
    const bad = extractBudgetManifestPayload({ tier: 'haiku', read_only_refs: ['src/a.ts', './src/a.ts', 'src/*.ts'], edit_targets: ['src/b.ts:1-2'], contract: 'TODO', verify_cmd: '' })
    expect(bad.ok).toBe(false)
    expect(bad.ok ? [] : bad.errors).toEqual([
      '$.read_only_refs[1]: duplicate "src/a.ts" after normalization (also at $.read_only_refs[0])',
      '$.read_only_refs[2]: path contains a glob character',
      '$.edit_targets[0]: line range is not allowed here',
      '$.contract: generic placeholder "TODO" is not allowed',
    ])
    const haikuEdits = extractBudgetManifestPayload({ ...haiku(['src/a.ts']), edit_targets: ['src/b.ts'] })
    expect(haikuEdits.ok ? [] : haikuEdits.errors).toEqual(['$.edit_targets: must be empty for tier "haiku" (read-only), got 1'])
  })
})

describe('.swarm hygiene, receipt HMAC and idempotency', () => {
  it('creates .swarm/ (0700), a "*" .gitignore and a 0600 32-byte key, and signs the same receipt every run', async () => {
    const repo = tempRepo()
    repo.write('src/parser.ts', 'export const parse = (s: string) => s.split(",")\n')
    repo.commit()
    const first = (await offline(repo, haiku(['src/parser.ts']))) as BudgetReceipt
    const second = (await offline(repo, haiku(['./src/parser.ts']))) as BudgetReceipt
    expect(first.verdict).toBe('ADMIT')
    expect(second.receipt_hash).toBe(first.receipt_hash)

    const swarm = join(repo.root, '.swarm')
    expect(statSync(swarm).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(swarm, '.gitignore'), 'utf8')).toBe('*\n')
    const key = readFileSync(join(swarm, 'receipt.key'), 'utf8').trim()
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(join(swarm, 'receipt.key')).mode & 0o777).toBe(0o600)
    expect(repo.git('status', '--porcelain')).toBe('')

    expect(first.receipt_hash).toBe(hmacSha256Hex(key, receiptSignedPayload(first)))
    expect(receipts(repo)).toEqual([`${first.receipt_hash}.json`])
    const file = readFileSync(join(swarm, 'receipts', `${first.receipt_hash}.json`), 'utf8')
    expect(JSON.parse(file)).toEqual(first)
    // Byte-identical across runs: no timestamps in a receipt.
    await offline(repo, haiku(['src/parser.ts']))
    expect(readFileSync(join(swarm, 'receipts', `${first.receipt_hash}.json`), 'utf8')).toBe(file)
  })

  it('never replaces an existing key, and refuses a malformed one', () => {
    const repo = tempRepo()
    const a = ensureSwarmDir(repo.root)
    const b = ensureSwarmDir(repo.root)
    expect(a.createdKey).toBe(true)
    expect(b.createdKey).toBe(false)
    expect(b.receiptKeyHex).toBe(a.receiptKeyHex)
    writeFileSync(join(repo.root, '.swarm', 'receipt.key'), 'short\n')
    expect(() => ensureSwarmDir(repo.root)).toThrow(/64 lowercase hex/)
  })

  it('concurrent CLI runs on a fresh repo agree on one key and one receipt', { timeout: 30_000 }, async () => {
    const repo = tempRepo()
    repo.write('src/parser.ts', 'export const parse = 1\n')
    repo.write('candidate.json', JSON.stringify(haiku(['src/parser.ts'])))
    repo.commit()
    const runs = await Promise.all([1, 2, 3, 4].map(() => runCli(MEASURE_CLI, ['--manifest', 'candidate.json', '--repo', '.'], repo.root)))
    expect(runs.map(run => run.code)).toEqual([0, 0, 0, 0])
    expect(new Set(runs.map(run => run.json.receipt_hash)).size).toBe(1)
    expect(readdirSync(join(repo.root, '.swarm')).filter(name => name.includes('receipt.key'))).toEqual(['receipt.key'])
  })
})

describe('exact boundary math (--offline-fallback)', () => {
  it('Haiku: 59,808 admits, 59,809 must split by 1 with a largest-first breakdown', async () => {
    const repo = tempRepo()
    const manifestOf = (path: string) => haiku([path, 'src/small.ts'])
    repo.write('src/small.ts', 'export const small = 1\n')
    const { framing, header } = await overheadFor(repo, manifestOf, 'src/big.ts')
    // 4000 + ceil(B / 2) = 59808  <=>  B = 111616
    repo.write('src/big.ts', textOfBytes(111_616 - framing - header))
    const admit = await offline(repo, manifestOf('src/big.ts'))
    expect(admit).toMatchObject({ verdict: 'ADMIT', injected_bytes: 111_616, measured_initial: 59_808, max_initial_allowed: 59_808, dynamic_reserve: 20_192, worst_case_tokens: 80_000, base_prompt_tokens: 4_000 })

    const before = receipts(repo)
    repo.write('src/big.ts', textOfBytes(111_618 - framing - header))
    const split = await offline(repo, manifestOf('src/big.ts'))
    expect(split).toMatchObject({ verdict: 'MUST_SPLIT', measured_initial: 59_809, over_by: 1, worst_case_tokens: 80_001 })
    expect(split).not.toHaveProperty('receipt_hash')
    expect(receipts(repo)).toEqual(before)
    expect(split.largest_first_breakdown.map(p => p.spec)).toEqual(['src/big.ts', '(framing)', 'src/small.ts'])
    const tokens = split.largest_first_breakdown.map(p => p.tokens)
    expect([...tokens].sort((x, y) => y - x)).toEqual(tokens)
    expect(validateBudgetMeasurement(split).ok).toBe(true)
  })

  it('Sonnet: 46,848 admits, 46,849 must split by 1', async () => {
    const repo = tempRepo()
    const manifestOf = (path: string) => sonnet([], [path])
    const { framing, header } = await overheadFor(repo, manifestOf, 'src/big.ts')
    // 5000 + ceil(B / 2) = 46848  <=>  B = 83696
    repo.write('src/big.ts', textOfBytes(83_696 - framing - header))
    expect(await offline(repo, manifestOf('src/big.ts'))).toMatchObject({ verdict: 'ADMIT', measured_initial: 46_848, max_initial_allowed: 46_848, dynamic_reserve: 73_152 })
    repo.write('src/big.ts', textOfBytes(83_697 - framing - header))
    expect(await offline(repo, manifestOf('src/big.ts'))).toMatchObject({ verdict: 'MUST_SPLIT', measured_initial: 46_849, over_by: 1 })
  })
})

describe('line-range slicing', () => {
  it('shrinks a >120KB file from MUST_SPLIT to ADMIT with :start-end', async () => {
    const repo = tempRepo()
    repo.write('src/huge.ts', textOfBytes(130_000))
    const whole = await offline(repo, haiku(['src/huge.ts']))
    expect(whole.verdict).toBe('MUST_SPLIT')
    const sliced = await offline(repo, haiku(['src/huge.ts:200-299']))
    expect(sliced.verdict).toBe('ADMIT')
    expect(sliced.largest_first_breakdown.find(p => p.kind === 'read_only_ref')).toMatchObject({ start_line: 200, end_line: 299, total_lines: 1300, clamped: false })
  })

  it('fails closed past EOF and on an empty file, and clamps an end past EOF', async () => {
    const repo = tempRepo()
    repo.write('src/three.ts', 'a\nb\nc\n')
    repo.write('src/empty.ts', '')
    expect((await refusal(offline(repo, haiku(['src/three.ts:4-9'])))).code).toBe('LINE_RANGE_PAST_EOF')
    expect((await refusal(offline(repo, haiku(['src/empty.ts:1-1'])))).code).toBe('EMPTY_FILE_LINE_SLICE')
    const clamped = await offline(repo, haiku(['src/three.ts:2-50']))
    expect(clamped.largest_first_breakdown.find(p => p.kind === 'read_only_ref')).toMatchObject({ start_line: 2, end_line: 3, clamped: true, total_lines: 3 })
    expect(clamped.warnings).toContain('read_only_ref src/three.ts:2-50 ends past the last line (3); clamped to 2-3')
  })

  it('counts \\r\\n and a missing final newline exactly, with no trailing empty line', () => {
    expect(sliceLines('f', 'l1\r\nl2\r\nl3\r\n', 2, 3)).toEqual({ content: 'l2\r\nl3\r\n', totalLines: 3, endLine: 3, clamped: false })
    expect(sliceLines('f', 'l1\nl2', 2, 2)).toEqual({ content: 'l2', totalLines: 2, endLine: 2, clamped: false })
    expect(sliceLines('f', 'l1\n', 1, 5)).toEqual({ content: 'l1\n', totalLines: 1, endLine: 1, clamped: true })
    expect(() => sliceLines('f', 'l1\n', 2, 2)).toThrow(/starts past the last line \(1\)/)
  })
})

describe('git --commit blob reading', () => {
  it('measures the named commit, not the working tree', async () => {
    const repo = tempRepo()
    repo.write('src/data.ts', 'export const v = 1\n')
    const v1 = repo.commit('v1')
    repo.write('src/data.ts', textOfBytes(40_000))
    const v2 = repo.commit('v2')
    repo.write('src/data.ts', textOfBytes(50_000)) // uncommitted
    const old = await offline(repo, haiku(['src/data.ts']), { commit: v1.slice(0, 10) })
    expect(old).toMatchObject({ git_head: v1, source: 'git_commit' })
    expect(old.largest_first_breakdown.find(p => p.spec === 'src/data.ts')?.bytes).toBeLessThan(100)
    const head = await offline(repo, haiku(['src/data.ts']), { commit: 'HEAD' })
    expect(head.git_head).toBe(v2)
    expect(head.largest_first_breakdown.find(p => p.spec === 'src/data.ts')?.bytes).toBeGreaterThan(40_000)
    const tree = await offline(repo, haiku(['src/data.ts']))
    expect(tree).toMatchObject({ git_head: v2, source: 'working_tree' })
    expect(tree.largest_first_breakdown.find(p => p.spec === 'src/data.ts')?.bytes).toBeGreaterThan(50_000)
  })

  it('fails closed on bad repos, bad commits, unborn HEAD and git symlinks', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'a\n')
    symlinkSync('a.ts', join(repo.root, 'src', 'link.ts'))
    const sha = repo.commit()
    expect((await refusal(offline(repo, haiku(['src/a.ts']), { commit: 'no-such-branch' }))).code).toBe('INVALID_GIT_COMMIT')
    expect((await refusal(offline(repo, haiku(['src/a.ts']), { commit: '--output=x' }))).code).toBe('INVALID_GIT_COMMIT')
    expect((await refusal(offline(repo, haiku(['src/link.ts']), { commit: sha }))).code).toBe('GIT_SYMLINK_UNSUPPORTED')
    expect((await refusal(measureTask({ manifest: haiku(['src/a.ts']), repo: tempDir(), offlineFallback: true }))).code).toBe('INVALID_GIT_REPO')
    expect((await refusal(measureTask({ manifest: haiku(['src/a.ts']), repo: join(repo.root, 'src'), offlineFallback: true }))).code).toBe('INVALID_GIT_REPO')
    const unborn = tempRepo({ commit: false })
    unborn.write('src/a.ts', 'a\n')
    expect((await refusal(offline(unborn, haiku(['src/a.ts'])))).code).toBe('INVALID_GIT_COMMIT')
  })
})

describe('greenfield targets and upstream creations', () => {
  it('admits new Sonnet edit targets with framing bytes only; Haiku may not edit', async () => {
    const repo = tempRepo()
    const m = await offline(repo, sonnet(['src/export/csv.ts']))
    expect(m).toMatchObject({ verdict: 'ADMIT', new_edit_targets: ['src/export/csv.ts'] })
    const piece = m.largest_first_breakdown.find(p => p.spec === 'src/export/csv.ts')
    expect(piece).toMatchObject({ kind: 'new_edit_target', bytes: '<file path="src/export/csv.ts" mode="create">\n</file>\n'.length })
    const error = await refusal(offline(repo, { ...haiku([]), edit_targets: ['src/new.ts'] }))
    expect(error.code).toBe('INVALID_MANIFEST')
    expect(error.details).toEqual(['$.edit_targets: must be empty for tier "haiku" (read-only), got 1'])
  })

  it('fails closed on a missing read-only ref unless an upstream task creates it (8,192-byte reserve)', async () => {
    const repo = tempRepo()
    repo.write('src/exists.ts', 'export const e = 1\n')
    // v0.2 E7.2 (#62): a task-level refusal is a MUST_SPLIT verdict with its reason, not a throw.
    const missing = await offline(repo, haiku(['src/later.ts']))
    expect([missing.verdict, missing.refusals?.map(item => item.code), 'receipt_hash' in missing, missing.over_by]).toEqual(['MUST_SPLIT', ['MISSING_READ_ONLY_REF'], false, undefined])
    const m = await offline(repo, haiku(['src/later.ts:1-40', 'src/exists.ts'], { upstream_creations: ['src/later.ts', './src/exists.ts'] }))
    expect(m.assumed_upstream_creations).toEqual(['src/later.ts'])
    const reserve = m.largest_first_breakdown.find(p => p.kind === 'upstream_reserve')
    expect(reserve?.bytes).toBe('<file path="src/later.ts" mode="read" lines="1-40">\n'.length + 8_192 + '\n</file>\n'.length)
    expect(m.largest_first_breakdown.find(p => p.spec === 'src/exists.ts')).toMatchObject({ kind: 'read_only_ref', bytes: expect.any(Number) })
    expect(m.warnings).toContain(`upstream_creations entry src/exists.ts already exists at ${m.git_head}; its real bytes were measured`)
  })

  it('injects a ref that overlaps an edit target once, with a warning', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', textOfBytes(1_000))
    const m = await offline(repo, sonnet(['src/a.ts'], ['src/a.ts:1-3']))
    expect(m.largest_first_breakdown.find(p => p.kind === 'overlap_skipped')).toMatchObject({ spec: 'src/a.ts:1-3', bytes: 0, tokens: 0 })
    expect(m.warnings[0]).toMatch(/overlaps edit target src\/a.ts/)
  })
})

describe('security and corruption sad paths', () => {
  it('refuses symlink escapes, directories, binaries, invalid UTF-8 and .swarm/ paths', async () => {
    const outside = tempDir()
    writeFileSync(join(outside, 'secret.txt'), 'secret\n')
    const repo = tempRepo()
    symlinkSync(join(outside, 'secret.txt'), join(repo.root, 'escape.ts'))
    symlinkSync(outside, join(repo.root, 'outdir'))
    symlinkSync(join(outside, 'nope.txt'), join(repo.root, 'dangling.ts'))
    mkdirSync(join(repo.root, 'src', 'dir'), { recursive: true })
    repo.write('bin.dat', new Uint8Array([0x61, 0x00, 0x62]))
    repo.write('latin1.txt', new Uint8Array([0x63, 0x61, 0x66, 0xe9]))
    repo.write('inner/target.ts', 'export {}\n')
    symlinkSync('inner/target.ts', join(repo.root, 'inside-link.ts'))
    ensureSwarmDir(repo.root)

    expect((await refusal(offline(repo, haiku(['escape.ts'])))).code).toBe('PATH_ESCAPE')
    expect((await refusal(offline(repo, haiku(['outdir/secret.txt'])))).code).toBe('PATH_ESCAPE')
    expect((await refusal(offline(repo, sonnet(['outdir/new.ts'])))).code).toBe('PATH_ESCAPE')
    expect((await refusal(offline(repo, haiku(['dangling.ts'])))).code).toBe('PATH_ESCAPE')
    expect((await refusal(offline(repo, haiku(['src/dir'])))).code).toBe('IS_DIRECTORY')
    expect((await refusal(offline(repo, sonnet(['src/dir'])))).code).toBe('IS_DIRECTORY')
    expect((await refusal(offline(repo, haiku(['bin.dat'])))).code).toBe('BINARY_FILE_UNSUPPORTED')
    expect((await refusal(offline(repo, haiku(['latin1.txt'])))).code).toBe('BINARY_FILE_UNSUPPORTED')
    expect((await refusal(offline(repo, haiku(['.swarm/receipt.key'])))).code).toBe('RESERVED_PATH')
    expect((await refusal(offline(repo, haiku(['README.md/x.ts'])))).code).toBe('PARENT_NOT_DIRECTORY')
    // A symlink that stays inside the repo is followed.
    expect((await offline(repo, haiku(['inside-link.ts']))).verdict).toBe('ADMIT')
  })

  it('rejects unknown manifest fields and packer-assigned ones', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'a\n')
    const error = await refusal(offline(repo, haiku(['src/a.ts'], { worker_id: 'w1-T-01', colour: 'red' })))
    expect(error.code).toBe('INVALID_MANIFEST')
    expect(error.details).toEqual(['$.worker_id: assigned by plan-waves after admission, not part of a candidate', '$.colour: unknown field'])
  })
})

describe('exact count_tokens measurement (mocked fetch, cache)', () => {
  type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> }

  function mockFetch(answer: (call: Call) => number | { status: number } | 'hang' | 'throw'): { fetch: FetchLike; calls: Call[] } {
    const calls: Call[] = []
    const fetch: FetchLike = (url, init) => {
      const call = { url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> }
      calls.push(call)
      const result = answer(call)
      if (result === 'hang') return new Promise(() => undefined)
      if (result === 'throw') return Promise.reject(new TypeError('fetch failed'))
      if (typeof result === 'object') return Promise.resolve({ status: result.status, json: async () => ({}) })
      return Promise.resolve({ status: 200, json: async () => ({ input_tokens: result }) })
    }
    return { fetch, calls }
  }

  const tokensFor = (call: Call): number => {
    if (call.body.system !== undefined) return 1_234
    const messages = call.body.messages as { content: string }[]
    return Math.ceil((messages[0]?.content.length ?? 0) / 4)
  }

  function exact(repo: TempRepo, manifest: unknown, fetch: FetchLike, extra: Partial<MeasureOptions> = {}) {
    return measureTask({ manifest, repo: repo.root, apiKey: 'sk-test-not-real', fetchImpl: fetch, ...extra })
  }

  it('counts system+tools, framing and each slice, caches by (model, file sha, range) and reuses the cache', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', textOfBytes(4_000))
    repo.write('src/b.ts', textOfBytes(2_000))
    const manifest = haiku(['src/a.ts', 'src/b.ts:1-10'])
    const first = mockFetch(tokensFor)
    const m1 = await exact(repo, manifest, first.fetch)
    expect(m1).toMatchObject({ verdict: 'ADMIT', measurement_mode: 'exact_count_tokens', base_prompt_tokens: 1_234 })
    expect(m1).not.toHaveProperty('fallback_reason')
    expect(first.calls).toHaveLength(4) // base, a.ts, b.ts:1-10, framing
    for (const call of first.calls) {
      expect(call.url).toBe(COUNT_TOKENS_URL)
      expect(call.headers).toEqual({ 'x-api-key': 'sk-test-not-real', 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json' })
      expect(call.body.model).toBe('claude-haiku-5-5')
    }
    expect(ANTHROPIC_VERSION).toBe('2023-06-01')
    expect((first.calls[0]?.body.tools as { name: string }[]).map(tool => tool.name)).toEqual(['mcp__cswarm-tools__read_slice', 'mcp__cswarm-tools__grep_repo', 'mcp__cswarm-tools__list_files'])
    const sum = m1.largest_first_breakdown.reduce((total, piece) => total + piece.tokens, 0)
    expect(m1.measured_initial).toBe(1_234 + sum)

    const cache = JSON.parse(readFileSync(join(repo.root, '.swarm', 'cache', 'token-counts.json'), 'utf8')) as { version: number; entries: Record<string, number> }
    expect(cache.version).toBe(1)
    expect(Object.keys(cache.entries).filter(key => key.startsWith('file:claude-haiku-5-5:'))).toHaveLength(2)
    expect(Object.keys(cache.entries).some(key => key.endsWith(':1-10'))).toBe(true)

    const second = mockFetch(tokensFor)
    const m2 = (await exact(repo, manifest, second.fetch)) as BudgetReceipt
    expect(second.calls).toHaveLength(0)
    expect(m2.receipt_hash).toBe((m1 as BudgetReceipt).receipt_hash)
  })

  it('self-heals a corrupt cache file', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    mkdirSync(join(repo.root, '.swarm', 'cache'), { recursive: true })
    writeFileSync(join(repo.root, '.swarm', 'cache', 'token-counts.json'), '{"version":1,"entries":{"x":')
    const m = await exact(repo, haiku(['src/a.ts']), mockFetch(tokensFor).fetch)
    expect(m.measurement_mode).toBe('exact_count_tokens')
    expect(m.warnings).toContain('the token-count cache was unreadable and was reset')
    const healed = JSON.parse(readFileSync(join(repo.root, '.swarm', 'cache', 'token-counts.json'), 'utf8')) as { entries: Record<string, number> }
    expect(Object.keys(healed.entries).length).toBeGreaterThan(0)
  })

  it('#36: never degrades to pessimistic_fallback on non-200, timeout or network errors (UNKNOWN_RETRY)', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    // An injected clock: the retries' backoff and the attempt deadline settle at once.
    const clock = { now: () => 0, sleep: (_ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
      const timer = setImmediate(resolve)
      signal?.addEventListener('abort', () => (clearImmediate(timer), reject(signal.reason)), { once: true })
    }) }
    for (const answer of [() => ({ status: 529 }), () => 'hang' as const, () => 'throw' as const]) {
      expect((await refusal(exact(repo, haiku(['src/a.ts']), mockFetch(answer).fetch, { timeoutMs: 25, clock }))).code).toBe('UNKNOWN_RETRY')
    }
    expect(receipts(repo)).toEqual([])
  })

  it('fails closed under --strict-exact, and without an API key', { timeout: 30_000 }, async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    expect((await refusal(exact(repo, haiku(['src/a.ts']), mockFetch(() => ({ status: 500 })).fetch, { strictExact: true }))).code).toBe('EXACT_COUNT_FAILED')
    expect((await refusal(measureTask({ manifest: haiku(['src/a.ts']), repo: repo.root, strictExact: true }))).code).toBe('EXACT_COUNT_UNAVAILABLE')
    expect((await refusal(offline(repo, haiku(['src/a.ts']), { strictExact: true }))).code).toBe('USAGE')
    const noKey = await measureTask({ manifest: haiku(['src/a.ts']), repo: repo.root })
    expect(noKey).toMatchObject({ measurement_mode: 'pessimistic_fallback', fallback_reason: 'ANTHROPIC_API_KEY is not set' })
  })
})

describe('1-hop local import scanner', () => {
  it('TypeScript: .js -> .ts remapping, /index.ts, type/dynamic/require imports, comments ignored', async () => {
    const repo = tempRepo()
    repo.write(
      'src/app.ts',
      [
        "import { a } from './util.js'",
        "import type { T } from '../lib/types'",
        "export * from './widgets'",
        "const lazy = () => import('./lazy.mjs')",
        "const cjs = require('./legacy')",
        "import 'node:fs'",
        "import { z } from 'zod'",
        "// import { ghost } from './ghost'",
        "/* import { ghost2 } from './ghost2' */",
        "const url = 'http://example.com/./not-an-import'",
        "import { listed } from './listed'",
        '',
      ].join('\n'),
    )
    repo.write('src/util.ts', textOfBytes(300))
    repo.write('src/util.js', 'compiled\n') // a TS importer prefers util.ts, as tsc does
    repo.write('lib/types.ts', textOfBytes(200))
    repo.write('src/widgets/index.ts', textOfBytes(500))
    repo.write('src/lazy.mts', textOfBytes(50))
    repo.write('src/legacy.js', textOfBytes(80))
    repo.write('src/ghost.ts', textOfBytes(9_000))
    repo.write('src/ghost2.ts', textOfBytes(9_000))
    repo.write('src/listed.ts', textOfBytes(10))
    const m = await offline(repo, sonnet(['src/app.ts'], ['src/listed.ts:1-1']))
    expect(m.unlisted_imports).toEqual([
      { path: 'src/widgets/index.ts', bytes: 500, imported_by: ['src/app.ts'] },
      { path: 'src/util.ts', bytes: 300, imported_by: ['src/app.ts'] },
      { path: 'lib/types.ts', bytes: 200, imported_by: ['src/app.ts'] },
      { path: 'src/legacy.js', bytes: 80, imported_by: ['src/app.ts'] },
      { path: 'src/lazy.mts', bytes: 50, imported_by: ['src/app.ts'] },
    ])
  })

  it('TypeScript ESM: ./foo.js resolves to foo.ts when no foo.js exists', async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', "import { b } from './b.js'\n")
    repo.write('src/b.ts', textOfBytes(120))
    const m = await offline(repo, sonnet(['src/a.ts']))
    expect(m.unlisted_imports).toEqual([{ path: 'src/b.ts', bytes: 120, imported_by: ['src/a.ts'] }])
    expect(jsCandidates('src/b.js').slice(0, 3)).toEqual(['src/b.ts', 'src/b.tsx', 'src/b.js'])
    expect(jsCandidates('src/b.js', false).slice(0, 3)).toEqual(['src/b.js', 'src/b.ts', 'src/b.tsx'])
    expect(jsLocalSpecifiers(stripComments("import x from './x' // import y from './y'\n", 'js'))).toEqual(['./x'])
  })

  it('Python: from . / from .. relative imports, comments ignored', async () => {
    const repo = tempRepo()
    repo.write(
      'pkg/sub/mod.py',
      ['from .sibling import thing', 'from ..util.helpers import helper', 'from . import other, third as t', 'from .pkgdir import x', '# from .ghost import nope', '"""from .ghost import nope"""', 'import os', ''].join('\n'),
    )
    repo.write('pkg/sub/sibling.py', textOfBytes(400))
    repo.write('pkg/util/helpers.py', textOfBytes(300))
    repo.write('pkg/sub/other.py', textOfBytes(200))
    repo.write('pkg/sub/third/__init__.py', textOfBytes(150))
    repo.write('pkg/sub/pkgdir/__init__.py', textOfBytes(100))
    repo.write('pkg/sub/ghost.py', textOfBytes(9_000))
    const m = await offline(repo, sonnet(['pkg/sub/mod.py']))
    expect(m.unlisted_imports.map(entry => [entry.path, entry.bytes])).toEqual([
      ['pkg/sub/sibling.py', 400],
      ['pkg/util/helpers.py', 300],
      ['pkg/sub/other.py', 200],
      ['pkg/sub/third/__init__.py', 150],
      ['pkg/sub/pkgdir/__init__.py', 100],
    ])
  })

  it('Go: go.mod module subpackages expand to their non-test .go files without reading the directory', async () => {
    const repo = tempRepo()
    repo.write('go.mod', 'module example.com/app\n\ngo 1.24\n')
    repo.write(
      'cmd/app/main.go',
      ['package main', '', 'import (', '\t"fmt"', '\tstore "example.com/app/internal/store"', '\t// "example.com/app/internal/ghost"', ')', '', 'import "example.com/app/pkg/util"', ''].join('\n'),
    )
    repo.write('internal/store/store.go', textOfBytes(500))
    repo.write('internal/store/extra.go', textOfBytes(300))
    repo.write('internal/store/store_test.go', textOfBytes(9_000))
    repo.write('internal/store/README.md', textOfBytes(9_000))
    repo.write('internal/store/nested/deep.go', textOfBytes(9_000))
    repo.write('internal/ghost/ghost.go', textOfBytes(9_000))
    repo.write('pkg/util/util.go', textOfBytes(100))
    const expected = [
      ['internal/store/store.go', 500],
      ['internal/store/extra.go', 300],
      ['pkg/util/util.go', 100],
    ]
    const tree = await offline(repo, sonnet(['cmd/app/main.go']))
    expect(tree.unlisted_imports.map(entry => [entry.path, entry.bytes])).toEqual(expected)
    const sha = repo.commit('go')
    const blob = await offline(repo, sonnet(['cmd/app/main.go']), { commit: sha })
    expect(blob.unlisted_imports.map(entry => [entry.path, entry.bytes])).toEqual(expected)
  })
})

describe('measure-task CLI wrapper', () => {
  it('prints JSON and exits 0 for ADMIT and MUST_SPLIT, 1 for invalid input, 2 for bad flags', { timeout: 30_000 }, async () => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    repo.write('src/huge.ts', textOfBytes(130_000))
    repo.write('ok.json', JSON.stringify(haiku(['src/a.ts'])))
    repo.write('split.json', JSON.stringify(haiku(['src/huge.ts'])))
    repo.write('bad.json', JSON.stringify({ ...haiku(['src/a.ts']), stray: 1 }))
    repo.write('missing.json', JSON.stringify(haiku(['src/missing.ts'])))
    repo.commit()
    const ok = await runCli(MEASURE_CLI, ['--manifest', 'ok.json', '--repo', '.'], repo.root)
    expect([ok.code, ok.json.ok, ok.json.verdict]).toEqual([0, true, 'ADMIT'])
    const split = await runCli(MEASURE_CLI, ['--manifest', 'split.json', '--repo', '.', '--offline-fallback'], repo.root)
    expect([split.code, split.json.verdict]).toEqual([0, 'MUST_SPLIT'])
    const bad = await runCli(MEASURE_CLI, ['--manifest', 'bad.json', '--repo', '.'], repo.root)
    expect([bad.code, (bad.json.error as { code: string }).code]).toEqual([1, 'INVALID_MANIFEST'])
    // v0.2 E7.2 (#62): a missing read_only_ref is a task-level MUST_SPLIT (exit 0), not invalid input.
    const missing = await runCli(MEASURE_CLI, ['--manifest', 'missing.json', '--repo', '.'], repo.root)
    expect([missing.code, missing.json.verdict, (missing.json.refusals as { code: string }[]).map(item => item.code)]).toEqual([0, 'MUST_SPLIT', ['MISSING_READ_ONLY_REF']])
    const usage = await runCli(MEASURE_CLI, ['--manifest', 'ok.json'], repo.root)
    expect([usage.code, (usage.json.error as { code: string }).code]).toEqual([2, 'USAGE'])
    expect(usage.stderr).toContain('usage: measure-task')
    const both = await runCli(MEASURE_CLI, ['--manifest', 'ok.json', '--repo', '.', '--offline-fallback', '--strict-exact'], repo.root)
    expect(both.code).toBe(2)
  })

  it('says "Run npm run build first" when dist/ is missing', async () => {
    const dir = tempDir()
    const copy = join(dir, 'skills', 'task-budgeting', 'scripts', 'measure-task.mjs')
    mkdirSync(join(dir, 'skills', 'task-budgeting', 'scripts'), { recursive: true })
    writeFileSync(copy, readFileSync(MEASURE_CLI))
    const run = await runCli(copy, ['--manifest', 'x', '--repo', '.'], dir)
    expect(run.code).toBe(1)
    expect(run.json.error).toMatchObject({ code: 'BUILD_MISSING', message: expect.stringContaining('Run npm run build first') })
  })
})
