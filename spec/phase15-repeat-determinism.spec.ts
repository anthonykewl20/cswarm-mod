// v0.1.15 release gate: `e2e-smoke --dry-run --repeat N` (and the enterprise soak) must never exit
// non-zero after its last assertion. Failing-first:
//   1. proof-ledger waivers were appended in worker completion order, so two concurrent wave-1
//      workers (T-01, T-02) wrote `T-01,T-02` in one run and `T-02,T-01` in the next: the e2e
//      proof-ledger note, and so the scenario digest, differed between equal runs;
//   2. a digest mismatch (or a cleanup error) was never printed: the log's last line only said
//      "FAILED after 1358 assertions", so it was invisible under a truncated (`tail -2`) log;
//   3. sandbox and temp-tree teardown is retried and reported, never thrown;
//   4. wall-clock values crossing a second boundary between runs never move the digest.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { COMPACT_MAX_LINES, compactRunLines, digestMismatch, firstDivergence, parseE2eArgs, scenarioDigest, scenarioDigestInput } from '../supervisor/e2e-smoke'
import { addWaiver, emptyProofLedger } from '../supervisor/proof-ledger'
import type { ProofWaiver } from '../supervisor/proof-ledger'
import { RM_TREE_OPTIONS, removeTree } from '../supervisor/support'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, tempDir } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)
afterEach(() => {
  vi.useRealTimers()
})

const ANCHOR = 'a'.repeat(64)
const waiver = (scope_id: string, reason = 'insufficient_mutable_operators', excused_files?: string[]): ProofWaiver => ({ scope_id, gate: 'micro_mutation', reason, ...(excused_files === undefined ? {} : { excused_files }) })

/** The e2e smoke's proof-ledger note, built the way e2e-smoke.ts renders it. */
const waiversNote = (waivers: readonly ProofWaiver[]): string => `waivers ${waivers.map(item => `${item.scope_id}:${item.gate}:${item.reason}`).join(', ') || 'none'}`

describe('proof-ledger waivers do not depend on worker completion order', () => {
  it('two concurrent workers recorded in either order give the same ledger and the same e2e digest', () => {
    const first = emptyProofLedger('m', ANCHOR)
    for (const id of ['T-01', 'T-02', 'T-04']) addWaiver(first, waiver(id))
    const second = emptyProofLedger('m', ANCHOR)
    for (const id of ['T-02', 'T-01', 'T-04']) addWaiver(second, waiver(id))
    expect(second.waivers).toEqual(first.waivers)
    expect(first.waivers.map(item => item.scope_id)).toEqual(['T-01', 'T-02', 'T-04'])
    const log = (waivers: readonly ProofWaiver[]) => [{ title: 'Proof ledger', checks: 12, lines: [waiversNote(waivers)] }]
    expect(scenarioDigest(log(second.waivers))).toBe(scenarioDigest(log(first.waivers)))
  })

  it('sorts by scope (stably: one task keeps its gate order), and a repeat still only merges excused_files', () => {
    const ledger = emptyProofLedger('m', ANCHOR)
    addWaiver(ledger, waiver('T-2', 'slow_verify'))
    addWaiver(ledger, { scope_id: 'T-1', gate: 'red_on_base', reason: 'constraint_waiver' })
    addWaiver(ledger, waiver('T-1', 'slow_verify', ['src/b.ts']))
    addWaiver(ledger, waiver('T-1', 'insufficient_mutable_operators'))
    addWaiver(ledger, waiver('T-1', 'slow_verify', ['src/a.ts', 'src/b.ts']))
    expect(ledger.waivers).toEqual([
      { scope_id: 'T-1', gate: 'red_on_base', reason: 'constraint_waiver' },
      { scope_id: 'T-1', gate: 'micro_mutation', reason: 'slow_verify', excused_files: ['src/a.ts', 'src/b.ts'] },
      { scope_id: 'T-1', gate: 'micro_mutation', reason: 'insufficient_mutable_operators' },
      { scope_id: 'T-2', gate: 'micro_mutation', reason: 'slow_verify' },
    ])
  })
})

describe('a repeat digest mismatch names where the runs diverge', () => {
  it('firstDivergence: undefined when equal, else the 1-based line and column with a bounded window', () => {
    expect(firstDivergence('a\nb', 'a\nb')).toBeUndefined()
    expect(firstDivergence('a\nwaivers T-01, T-02', 'a\nwaivers T-02, T-01')).toBe('line 2 col 12: "waivers T-01, T-02" != "waivers T-02, T-01"')
    expect(firstDivergence('a\nb', 'a')).toBe('line 2 col 1: "b" != "<end of input>"')
    const long = (tail: string) => `${'x'.repeat(500)}${tail}${'y'.repeat(500)}`
    const where = firstDivergence(long('A'), long('B'), 30) as string
    expect(where.startsWith('line 1 col 501: "…')).toBe(true)
    expect(where.length).toBeLessThan(110)
  })

  it('digestMismatch reports every digest and run 1 vs the first differing run; equal digests pass', () => {
    const log = (order: string) => [{ title: 'Proof ledger', checks: 12, lines: [`waivers ${order}`] }]
    const inputs = ['T-01, T-02', 'T-01, T-02', 'T-02, T-01'].map(order => scenarioDigestInput(log(order)))
    const digests = ['T-01, T-02', 'T-01, T-02', 'T-02, T-01'].map(order => scenarioDigest(log(order)))
    expect(digests[0]).toBe(digests[1])
    expect(digests[2]).not.toBe(digests[0])
    expect(digestMismatch('scenario', digests.slice(0, 2), inputs.slice(0, 2))).toBeUndefined()
    expect(digestMismatch('scenario', digests, inputs)).toBe(
      `ASSERTION FAILED: scenario digests differ across repeats (${digests.join(' != ')}); run 1 vs run 3 first differ at line 3 col 12: "waivers T-01, T-02" != "waivers T-02, T-01"`,
    )
  })

  it('both runners print the failure reason on their last line, so `tail -1` always shows it', () => {
    const e2e = readFileSync(join(PLUGIN_ROOT, 'supervisor', 'e2e-smoke.ts'), 'utf8')
    expect(e2e).toContain('\\nE2E FAILURE: ${failure}\\n`')
    expect(e2e).toContain("failure = digestMismatch('scenario', digests, digestInputs)")
    const soak = readFileSync(join(PLUGIN_ROOT, 'supervisor', 'enterprise-soak.ts'), 'utf8')
    expect(soak).toContain('ENTERPRISE_SOAK: FAIL after ${total} assertions (${seconds}s): ${failure}')
    expect(soak).toContain("failure = digestMismatch('soak', digests, digestInputs)")
  })
})

describe('wall-clock values never reach the digest', () => {
  it('a 1,050 ms delay across a second (and minute) boundary between two runs keeps the digest', () => {
    vi.useFakeTimers()
    const runAt = (): { title: string; checks: number; lines: string[] }[] => {
      const now = new Date()
      const archive = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
      return [{ title: 'Archive', checks: 2, lines: [`archived ${archive} at ${now.toISOString()} (commit ${Date.now().toString(16)})`] }]
    }
    vi.setSystemTime(new Date('2026-12-10T10:59:59.000Z'))
    const before = runAt()
    vi.advanceTimersByTime(1_050)
    const after = runAt()
    expect(after[0]?.lines[0]).not.toBe(before[0]?.lines[0])
    expect(scenarioDigestInput(after)).toBe(scenarioDigestInput(before))
    expect(scenarioDigest(after)).toBe(scenarioDigest(before))
  })
})

describe('runner teardown is retried and reported, never thrown', () => {
  it('RM_TREE_OPTIONS is forced, recursive and retried', () => {
    expect(RM_TREE_OPTIONS).toEqual({ recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('removeTree removes a nested tree, ignores a missing path, and returns (not throws) a failure', () => {
    const root = tempDir()
    mkdirSync(join(root, 'a', 'b', 'c'), { recursive: true })
    writeFileSync(join(root, 'a', 'b', 'c', 'f.txt'), 'x')
    expect(removeTree(join(root, 'a'))).toBeUndefined()
    expect(existsSync(join(root, 'a'))).toBe(false)
    expect(removeTree(join(root, 'never-existed'))).toBeUndefined()
    if (process.getuid?.() === 0) return // root ignores directory permissions
    const locked = join(root, 'locked')
    mkdirSync(join(locked, 'child'), { recursive: true })
    chmodSync(locked, 0o500)
    try {
      expect(removeTree(join(locked, 'child'))).toMatch(/^could not remove .*locked\/child: .*EACCES/)
    } finally {
      chmodSync(locked, 0o700)
    }
  })

  it('neither runner calls a bare rmSync: every teardown goes through removeTree or RM_TREE_OPTIONS', () => {
    for (const runner of ['e2e-smoke.ts', 'enterprise-soak.ts']) {
      const source = readFileSync(join(PLUGIN_ROOT, 'supervisor', runner), 'utf8')
      const bare = source.split('\n').filter(line => /\brmSync\(/.test(line) && !line.includes('RM_TREE_OPTIONS'))
      expect(bare, runner).toEqual([])
    }
  })

  it('--compact never cuts the verdict: run lines are elided to fit, the last run is kept', () => {
    const runs = Array.from({ length: 20 }, (_, i) => `run ${i + 1}/20`)
    expect(compactRunLines(runs.slice(0, 2), 13)).toEqual(['run 1/20', 'run 2/20'])
    // header + 9 stages + 2 verdict lines leave 13 of the 25 for runs.
    const shown = compactRunLines(runs, COMPACT_MAX_LINES - 10 - 2)
    expect(shown).toHaveLength(13)
    expect(shown.slice(-2)).toEqual(['… 8 more run(s)', 'run 20/20'])
    expect(compactRunLines(runs, 2)).toEqual(['… 20 run(s)'])
  })

  it('--repeat accepts up to 20 for release-gate stress runs', () => {
    expect(parseE2eArgs(['--dry-run', '--repeat', '20', '--compact']).repeat).toBe(20)
    expect(() => parseE2eArgs(['--repeat', '21'])).toThrow(/1\.\.20/)
  })
})
