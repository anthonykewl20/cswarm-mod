// v0.2 E11.4 (#37, design §3.11): recalibrate the budget policy from telemetry, and version receipts.
//
// `supervisor-cli calibrate` derives each worker tier's run budgets (maxTokens, maxWallSec) from the
// finished attempts in one or more repos' outcomes.jsonl (p95 x margin, rounded up) and answers a
// proposed budget-policy.json diff: it never writes the policy. Receipts record the policy version.
// Offline: temp repos and fixture rows, no model, no count_tokens, no network.

import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { telemetryArtifactDir, telemetryRecordId, validateBudgetReceipt } from '../shared/schemas'
import type { BudgetReceipt, TelemetryOutcome, WorkerTier } from '../shared/schemas'
import { calibrateBudgets } from '../supervisor/analyze-telemetry'
import { main } from '../supervisor/cli'
import { measureTask } from '../supervisor/measure-task'
import { POLICY_PATH, loadPolicy } from '../supervisor/support'
import { outcomesPath } from '../supervisor/telemetry'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const { policy, policyHash } = loadPolicy()

/** One worker attempt of task T<k> that spent `tokens` over `ms` and ended `status`. */
function attempt(k: number, tier: WorkerTier, tokens: number, ms: number, status: TelemetryOutcome['actual']['status'] = 'DONE'): TelemetryOutcome {
  const mission = 'calib-fixture'
  const task = `T${k}`
  const t = policy[tier]
  return {
    record_id: telemetryRecordId(mission, 1, task, 0),
    mission_id: mission,
    wave: 1,
    task_id: task,
    attempt: 0,
    role: 'worker',
    ts: '2026-12-11T10:00:00.000Z',
    skill_version: policy.skill_version,
    policy_hash: policyHash,
    git_head: 'a'.repeat(40),
    tier,
    model: t.model,
    prediction: { measured_initial: 20_000, dynamic_reserve: t.dynamicReserve, max_initial_allowed: t.maxInitial, splits_before_admit: 0, verdict: 'ADMIT', measurement_mode: 'exact_count_tokens' },
    actual: {
      peak_context: 40_000,
      turns: 5,
      max_turns: t.maxTurns,
      soft_cap_hit: false,
      hard_cap_hit: false,
      truncations: 0,
      blocked_reads: 0,
      status,
      verify_exit: status === 'DONE' ? 0 : 1,
      duration_ms: ms,
      fresh_input_tokens: tokens - 1_000,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 1_000,
      total_billed_tokens: tokens,
      accounting_source: 'RECONCILED_MODEL_USAGE',
    },
    review: { opus_verdict: 'PASS', fix_cycles: 0, failure_category: 'NONE' },
    escalated_for_missing_spec: false,
    user_aborted_after_dispatch: false,
    artifact_dir: telemetryArtifactDir(mission, task),
  }
}

/** Sonnet T1..T20 finished with k x 100k tokens in k x 40 s; three huge FAILED attempts; three Haiku. */
const sonnetDone = Array.from({ length: 20 }, (_, i) => attempt(i + 1, 'sonnet', (i + 1) * 100_000, (i + 1) * 40_000))
const sonnetFailed = [21, 22, 23].map(k => attempt(k, 'sonnet', 9_000_000, 3_000_000, 'FAILED'))
const haikuFew = [31, 32, 33].map(k => attempt(k, 'haiku', 50_000, 60_000))

/** p95 (nearest rank 19 of 20) 1,900,000 x 1.25 = 2,375,000, up to 2,380,000 (10k steps); 760 s x 1.25 = 950 s, up to 960 (30 s steps). */
const SONNET_PATCH = [
  { op: 'replace', path: '/sonnet/maxTokens', from: policy.sonnet.maxTokens, value: 2_380_000 },
  { op: 'replace', path: '/sonnet/maxWallSec', from: policy.sonnet.maxWallSec, value: 960 },
]

function writeJsonl(path: string, rows: readonly unknown[]): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, rows.map(row => `${JSON.stringify(row)}\n`).join(''))
}

/** The diff's added lines, each as [key, value]. */
function addedPairs(diff: string): [string, unknown][] {
  return diff
    .split('\n')
    .filter(line => line.startsWith('+') && !line.startsWith('+++'))
    .map(line => JSON.parse(`{${line.slice(1).trim().replace(/,$/, '')}}`) as Record<string, unknown>)
    .map(entry => Object.entries(entry)[0] as [string, unknown])
}

async function cli(args: string[]): Promise<{ code: number; out: Record<string, unknown> }> {
  let text = ''
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    text += String(chunk)
    return true
  })
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const code = await main(args)
    return { code, out: JSON.parse(text.trim().split('\n').pop() as string) as Record<string, unknown> }
  } finally {
    spy.mockRestore()
    stderr.mockRestore()
  }
}

describe('calibrate: fixture outcomes -> proposed thresholds', () => {
  it('derives Sonnet maxTokens and maxWallSec from the p95 of finished attempts with a 1.25 margin', () => {
    const result = calibrateBudgets([...sonnetDone, ...sonnetFailed, ...haikuFew], policy, policyHash)
    expect(result.patch).toEqual(SONNET_PATCH)
    const sonnet = result.derivations.filter(d => d.tier === 'sonnet')
    expect(sonnet.map(d => [d.knob, d.n, d.p95, d.derived])).toEqual([
      ['maxTokens', 20, 1_900_000, 2_380_000],
      ['maxWallSec', 20, 760, 960],
    ])
    // Three Haiku attempts are under --min-samples 5: reported, never proposed.
    expect(result.derivations.filter(d => d.tier === 'haiku').map(d => [d.sample_confidence, d.derived])).toEqual([
      ['INSUFFICIENT_SAMPLES', null],
      ['INSUFFICIENT_SAMPLES', null],
    ])
    expect([result.outcomes, result.finished]).toEqual([26, 23])
    expect(result.candidate_policy_valid).toBe(true)
    // The diff bumps the policy version with the numbers; the reserve and turn backstop stay.
    expect(result.proposed_policy_version).toBe('0.2.1')
    expect(addedPairs(result.unified_diff)).toEqual([
      ['skill_version', '0.2.1'],
      ['maxTokens', 2_380_000],
      ['maxWallSec', 960],
    ])
  })

  it('keeps maxTokens at least the hard cap, and proposes nothing when the derived budgets equal the policy', () => {
    const haiku = [41, 42, 43, 44, 45].map(k => attempt(k, 'haiku', 10_000, 30_000))
    const low = calibrateBudgets(haiku, policy, policyHash)
    expect(low.patch).toEqual([
      { op: 'replace', path: '/haiku/maxTokens', from: policy.haiku.maxTokens, value: policy.haiku.hardCap },
      { op: 'replace', path: '/haiku/maxWallSec', from: policy.haiku.maxWallSec, value: 60 },
    ])
    expect(low.candidate_policy_valid).toBe(true)
    const same = structuredClone(policy)
    same.haiku.maxTokens = same.haiku.hardCap
    same.haiku.maxWallSec = 60
    const none = calibrateBudgets(haiku, same, policyHash)
    expect([none.patch, none.unified_diff, none.proposed_policy_version]).toEqual([[], '', null])
  })
})

describe('supervisor-cli calibrate never writes the policy; it proposes a diff', () => {
  it('reads outcomes.jsonl across repos, writes only the diff, and leaves the policy bytes untouched', async () => {
    const a = tempRepo()
    const b = tempRepo()
    writeJsonl(outcomesPath(a.root), sonnetDone.slice(0, 10))
    writeJsonl(outcomesPath(b.root), [...sonnetDone.slice(10), ...sonnetFailed])
    const dir = tempDir()
    const policyCopy = join(dir, 'policy.json')
    copyFileSync(POLICY_PATH, policyCopy)
    const before = readFileSync(policyCopy)
    const shipped = readFileSync(POLICY_PATH)
    const diffPath = join(dir, 'out', 'proposed.diff')

    const both = await cli(['calibrate', '--repo', a.root, '--repo', b.root, '--policy', policyCopy, '--out', diffPath])
    expect(both.code).toBe(0)
    expect(both.out.patch).toEqual(SONNET_PATCH)
    expect([both.out.sources, both.out.finished, both.out.policy_version]).toEqual([2, 20, policy.skill_version])
    expect(readFileSync(diffPath, 'utf8')).toBe(both.out.unified_diff)
    expect(readFileSync(policyCopy).equals(before)).toBe(true)
    expect(readFileSync(POLICY_PATH).equals(shipped)).toBe(true)

    // One repo alone (T1..T10): p95 1,000,000 x 1.25. The second repo is what moved the proposal.
    const one = await cli(['calibrate', '--repo', a.root, '--policy', policyCopy])
    expect((one.out.patch as { value: number }[])[0]?.value).toBe(1_250_000)
  })

  it('refuses an --out that is the policy file', async () => {
    const a = tempRepo()
    writeJsonl(outcomesPath(a.root), sonnetDone)
    const dir = tempDir()
    const policyCopy = join(dir, 'policy.json')
    copyFileSync(POLICY_PATH, policyCopy)
    const before = readFileSync(policyCopy)
    const named = join(dir, 'budget-policy.json')
    for (const out of [policyCopy, named]) {
      const run = await cli(['calibrate', '--repo', a.root, '--policy', policyCopy, '--out', out])
      expect(run.code).toBe(2)
      const error = run.out.error as { code: string; message: string }
      expect(error.code).toBe('USAGE')
      expect(error.message).toContain('--out')
    }
    expect(readFileSync(policyCopy).equals(before)).toBe(true)
    expect(existsSync(named)).toBe(false)
  })
})

describe('calibrate review fixes (#37)', () => {
  function policyIn(dir: string): string {
    const path = join(dir, 'policy.json')
    copyFileSync(POLICY_PATH, path)
    return path
  }

  it('takes verify time out of the wall clock and labels maxWallSec an upper bound', () => {
    // Same model time as sonnetDone (k x 40 s), plus k x 10 s of verify inside duration_ms.
    const withVerify = sonnetDone.map((row, i) => ({ ...row, verify_duration_ms: (i + 1) * 10_000, actual: { ...row.actual, duration_ms: (i + 1) * 50_000 } }))
    const result = calibrateBudgets(withVerify, policy, policyHash)
    const wall = result.derivations.find(d => d.tier === 'sonnet' && d.knob === 'maxWallSec')
    expect([wall?.p95, wall?.derived, wall?.upper_bound]).toEqual([760, 960, true])
    expect(result.derivations.find(d => d.tier === 'sonnet' && d.knob === 'maxTokens')?.upper_bound).toBeUndefined()
  })

  it('warns per missing source by path, and refuses when every source is missing', async () => {
    const a = tempRepo()
    const ghost = tempRepo()
    writeJsonl(outcomesPath(a.root), sonnetDone)
    const policyCopy = policyIn(tempDir())
    const some = await cli(['calibrate', '--repo', a.root, '--repo', ghost.root, '--policy', policyCopy])
    expect(some.code).toBe(0)
    expect(some.out.missing_sources).toEqual([outcomesPath(realpathSync(ghost.root))])
    expect((some.out.warnings as string[]).filter(w => w.startsWith(outcomesPath(realpathSync(ghost.root))))).toHaveLength(1)
    const none = await cli(['calibrate', '--repo', ghost.root, '--policy', policyCopy])
    expect(none.code).toBe(2)
    expect((none.out.error as { code: string }).code).toBe('USAGE')
  })

  it('prefixes a source warning with its path and reads one file once', async () => {
    const a = tempRepo()
    const file = outcomesPath(a.root)
    writeJsonl(file, sonnetDone)
    writeFileSync(file, `${readFileSync(file, 'utf8')}not json\n`)
    const run = await cli(['calibrate', '--repo', a.root, '--telemetry', file, '--policy', policyIn(tempDir())])
    expect([run.out.sources, run.out.finished, run.out.malformed_lines]).toEqual([1, 20, 1])
    expect((run.out.warnings as string[]).map(w => w.startsWith(`${realpathSync(file)}: `))).toEqual([true])
  })

  it('refuses an --out that is a telemetry input, and writes no --out file without a patch', async () => {
    const a = tempRepo()
    const file = outcomesPath(a.root)
    writeJsonl(file, sonnetDone)
    const before = readFileSync(file)
    const dir = tempDir()
    const policyCopy = policyIn(dir)
    const over = await cli(['calibrate', '--telemetry', file, '--policy', policyCopy, '--out', file])
    expect([over.code, (over.out.error as { code: string }).code]).toEqual([2, 'USAGE'])
    expect(readFileSync(file).equals(before)).toBe(true)
    const out = join(dir, 'none.diff')
    const quiet = await cli(['calibrate', '--telemetry', file, '--policy', policyCopy, '--min-samples', '100', '--out', out])
    expect([quiet.code, quiet.out.patch, quiet.out.written]).toEqual([0, [], undefined])
    expect(existsSync(out)).toBe(false)
  })
})

describe('receipts record the policy version', () => {
  async function receiptUnder(policyPath?: string): Promise<BudgetReceipt> {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    repo.commit('src')
    const manifest = { task_id: 'T1', title: 'Change a', tier: 'sonnet', read_only_refs: [], edit_targets: ['src/a.ts'], contract: 'Set a to 2', verify_cmd: 'npm test' }
    return (await measureTask({ manifest, repo: repo.root, offlineFallback: true, ...(policyPath === undefined ? {} : { policyPath }) })) as BudgetReceipt
  }

  it('writes the measuring policy version into the receipt and checks it against the policy', async () => {
    const receipt = await receiptUnder()
    expect(receipt.policy_version).toBe(policy.skill_version)
    expect(validateBudgetReceipt(receipt, policy).ok).toBe(true)
    const wrong = validateBudgetReceipt({ ...receipt, policy_version: '9.9.9' }, policy)
    expect(wrong.ok).toBe(false)
    expect(wrong.ok ? [] : wrong.errors.map(error => error.split(':')[0])).toEqual(['$.policy_version'])
    // A receipt written before #37 has no version and stays valid (migration).
    const { policy_version: _version, ...legacy } = receipt
    expect(validateBudgetReceipt(legacy, policy).ok).toBe(true)
  })

  it('follows the policy file, not a constant', async () => {
    const dir = tempDir()
    const path = join(dir, 'policy.json')
    writeFileSync(path, JSON.stringify({ ...policy, skill_version: '0.3.0' }, null, 2))
    const receipt = await receiptUnder(path)
    expect(receipt.policy_version).toBe('0.3.0')
  })
})
