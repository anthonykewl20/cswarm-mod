// v0.2 E7.2 (#62): the behaviour counter counts distinct X -> Y changes, the size rules are
// advisories, and measure answers a task-level problem with MUST_SPLIT and its reasons instead of
// throwing. Every block goes red when its fix is reverted, except two pins: the INVALID_MANIFEST case
// guards that malformed input still throws, and the merged-operands case pins the counter's known limit.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { BudgetMeasurement, BudgetReceipt, TaskPacket } from '../shared/schemas'
import { validateBudgetMeasurement } from '../shared/schemas'
import { advisoriesPath, readAdvisories } from '../supervisor/advisory-stats'
import { DOWNGRADED_ONE_WAY_DOOR_RULE, setRuleKind } from '../supervisor/gates/rules'
import { CONTRACT_MAX_OUTCOME_RULES, CONTRACT_WORK_MAX_WORDS, CROWDED_SLICED_RATIO, TASK_TOO_CROWDED, TASK_TOO_MANY_BEHAVIOURS, TASK_TOO_MUCH_WORK, countOutcomeRules, measureTask } from '../supervisor/measure-task'
import type { MeasureResult } from '../supervisor/measure-task'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLICE_WINDOW_TOO_WIDE } from '../supervisor/plan-check'
import { ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { phpServiceMonolith } from './fixtures/php-monolith'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const SLOW = 120_000

/** The same constant change written seven ways, in seven places. */
const SEVEN_PLACES = [
  'src/config.ts: PRICE 300 -> 500;',
  'src/fallback.ts: DEFAULT_PRICE = 300 -> 500;',
  'docker-compose.yml: PRICE=300 -> PRICE=500;',
  '.env.example: `PRICE=300` → `PRICE=500`;',
  'README.md: "300" -> "500";',
  'docs/pricing.md: (300) -> (500).',
  'tests/price.test.ts: expect 300 -> 500,',
].join(' ')

const sonnet = (contract: string, extra: Record<string, unknown> = {}) => ({
  task_id: 'T1', title: 'raise the price', tier: 'sonnet', edit_targets: ['src/a.ts'], read_only_refs: [], depends_on: [], verify_cmd: 'true', contract, ...extra,
})
const codesOf = (result: MeasureResult): string[] => (result.warnings ?? []).map(line => line.split(':')[0] as string)
const refusalCodesOf = (result: MeasureResult): string[] | undefined => (result as BudgetMeasurement).refusals?.map(refusal => refusal.code)

describe('countOutcomeRules counts distinct X -> Y changes', () => {
  it('the same change repeated in seven places counts as 1; distinct changes count once each', () => {
    expect(countOutcomeRules(SEVEN_PLACES)).toBe(1)
    expect(countOutcomeRules(`${SEVEN_PLACES} TIMEOUT 30 -> 60; RETRIES 3 -> 5; RETRIES=3 -> RETRIES=5`)).toBe(3)
    expect(countOutcomeRules('a -> b; c -> d; e -> f; g -> h; i -> j; k -> l; m -> n')).toBe(7)
  })

  it('known limit: an operand is the one word next to its arrow, so rules sharing those words merge', () => {
    expect(countOutcomeRules('missing token -> 401; expired token -> 401')).toBe(1)
  })
})

describe('the size rules are advisories: an over-limit sonnet contract is admitted', () => {
  it('regression: a contract with a 7-place constant change is admitted with no behaviour advisory', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const PRICE = 300\n' })
    const result = await measureTask({ manifest: sonnet(SEVEN_PLACES), repo: repo.root, offlineFallback: true })
    expect([result.verdict, 'receipt_hash' in result, codesOf(result)]).toEqual(['ADMIT', true, []])
  })

  it('a contract over the old rule and word limits is ADMIT with both advisories', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const rules = Array.from({ length: CONTRACT_MAX_OUTCOME_RULES + 1 }, (_, index) => `in${index} -> out${index}`).join('; ')
    const filler = Array.from({ length: CONTRACT_WORK_MAX_WORDS }, (_, index) => `w${index}`).join(' ')
    const result = await measureTask({ manifest: sonnet(`${rules}. ${filler}`), repo: repo.root, offlineFallback: true })
    expect([result.verdict, 'receipt_hash' in result]).toEqual(['ADMIT', true])
    expect(codesOf(result).sort()).toEqual([TASK_TOO_MANY_BEHAVIOURS, TASK_TOO_MUCH_WORK])
  })
})

describe('measure answers a task-level problem with MUST_SPLIT and its reasons, never a throw', () => {
  it('a missing read_only_ref is MUST_SPLIT with a MISSING_READ_ONLY_REF refusal, unsigned, the reason in its warnings', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const result = await measureTask({ manifest: sonnet('c', { read_only_refs: ['src/gone.ts'] }), repo: repo.root, offlineFallback: true })
    expect([result.verdict, refusalCodesOf(result), 'receipt_hash' in result, codesOf(result)[0]]).toEqual(['MUST_SPLIT', ['MISSING_READ_ONLY_REF'], false, 'MISSING_READ_ONLY_REF'])
    expect(result.measured_initial).toBeLessThanOrEqual(result.max_initial_allowed)
    // The within-budget MUST_SPLIT is a valid measurement only with its refusals.
    expect(validateBudgetMeasurement(result).ok).toBe(true)
    const { refusals: _dropped, ...bare } = result as BudgetMeasurement
    expect(validateBudgetMeasurement(bare).ok).toBe(false)
  })

  it('a slice window over the line cap is MUST_SPLIT with a SLICE_WINDOW_TOO_WIDE refusal', async () => {
    const BIG = 'src/big.ts'
    const repo = repoWith({ [BIG]: Array.from({ length: 3_000 }, (_, index) => `export const value_${index} = ${index} // padding\n`).join('') })
    const result = await measureTask({ manifest: sonnet('c', { edit_targets: [BIG], edit_slices: { [BIG]: [{ start_line: 1, end_line: 500, label: 'head' }] } }), repo: repo.root, offlineFallback: true })
    expect([result.verdict, refusalCodesOf(result), 'receipt_hash' in result]).toEqual(['MUST_SPLIT', [SLICE_WINDOW_TOO_WIDE], false])
  })

  it('a two_way relabel of a money file, with the door rule an invariant, is MUST_SPLIT with the door refusal', async () => {
    const repo = repoWith({ 'packages/ledger/escrow.js': 'export function settle(a) { a.balanceCents -= a.feeCents; return a }\n' })
    const card = { why: 'Settle fees.', playbook: 'bugfix', door_type: 'two_way', verbatim_literals: ['X-Fee-Cents'], boundary_matrix: [{ case: 'zero', input: 'fee=0', expected: '0' }], error_partition: ['otherwise: rethrow'] }
    const manifest = sonnet('c', { edit_targets: ['packages/ledger/escrow.js'], spec_card: card })
    const previous = setRuleKind(DOWNGRADED_ONE_WAY_DOOR_RULE.id, 'invariant')
    let result: MeasureResult
    try {
      result = await measureTask({ manifest, repo: repo.root, offlineFallback: true })
    } finally {
      setRuleKind(DOWNGRADED_ONE_WAY_DOOR_RULE.id, previous)
    }
    expect([result.verdict, refusalCodesOf(result), 'receipt_hash' in result]).toEqual(['MUST_SPLIT', [DOWNGRADED_ONE_WAY_DOOR_RULE.id], false])
  })

  it('a planning failure on a missing ref reports MISSING_READ_ONLY_REF as its last refusal, not a budget', { timeout: SLOW }, async () => {
    const orchestrator = async (req: AgentTransportRequest): Promise<Partial_> => {
      await req.orchestrator?.measureTask({ ...cand('T1', { read_only_refs: ['src/gone.ts'] }) })
      return { packet: { status: 'PLANNING' } }
    }
    const run = await runMission(repoWith(), missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator }))
    const last = /last refusal \(turn \d+ of \d+, [\w-]+\): MUST_SPLIT: ([\w-]+): ([A-Z][A-Z0-9_]*): /.exec(run.result.reason ?? '')
    expect([run.result.status, run.result.reason?.split(':')[0], last?.slice(1)]).toEqual(['NEEDS_USER', 'PLAN_NEEDS_USER', ['T1', 'MISSING_READ_ONLY_REF']])
  })

  // A guard, not a regression test: malformed input was never a task-level problem and still throws.
  it('a malformed manifest still throws INVALID_MANIFEST', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    await expect(measureTask({ manifest: { ...sonnet('c'), stray: 1 }, repo: repo.root, offlineFallback: true })).rejects.toMatchObject({ code: 'INVALID_MANIFEST' })
  })
})

describe('the wave-boundary re-measure of a task that became crowded gives a verdict', () => {
  it('wave 1 grows a ref of T2 past the crowded ratio: T2 is re-admitted with the advisory and runs, no INTERNAL_ERROR', { timeout: SLOW }, async () => {
    const SVC = 'app/Services/SiteHealthService.php'
    const PROBE = 'app/Services/ProbeService.php'
    const NOTES = 'docs/notes.md'
    const repo = repoWith({ [SVC]: phpServiceMonolith(160_000), [PROBE]: phpServiceMonolith(110_000), [NOTES]: '# notes\n' })
    const windows = (lines: number, label: string) => Array.from({ length: Math.ceil(lines / 250) }, (_, index) => ({ start_line: index * 400 + 1, end_line: index * 400 + Math.min(250, lines - index * 250), label: `${label}${index}` }))
    const t2Of = (lines: number) => ({
      ...cand('T2', { edit_targets: [SVC, PROBE], read_only_refs: [NOTES], depends_on: ['T1'] }),
      edit_slices: { [SVC]: windows(lines, 'svc'), [PROBE]: windows(lines, 'probe') },
    })
    // The widest slices that still leave T2 below the crowded ratio at the base commit.
    let lines = 100
    let base = await measureTask({ manifest: t2Of(lines), repo: repo.root, offlineFallback: true })
    for (let next = lines + 40; next <= 4_000; next += 40) {
      const result = await measureTask({ manifest: t2Of(next), repo: repo.root, offlineFallback: true })
      if (result.measured_initial > Math.floor(result.max_initial_allowed * (CROWDED_SLICED_RATIO - 0.08))) break
      lines = next
      base = result
    }
    expect(codesOf(base)).not.toContain(TASK_TOO_CROWDED)
    // Wave 1 grows the notes T2 reads to midway between the crowded ratio and the cap.
    const target = Math.floor(base.max_initial_allowed * (1 + CROWDED_SLICED_RATIO) / 2)
    const grownBytes = 2 * (target - base.measured_initial)
    const t1 = cand('T1', { edit_targets: [NOTES], verify_cmd: `test -s ${NOTES}`, produces_proofs: ['PR-1'] })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [t1, t2Of(lines) as never]),
      worker: req => {
        if (req.taskId === 'T1') {
          writeText(join(req.cwd, NOTES), `# notes\n${'n'.repeat(grownBytes - 9)}\n`)
          return { packet: { status: 'DONE', files_changed: [NOTES], verify: { cmd: `test -s ${NOTES}`, exit_code: 0, passed: true, summary: 'ok' }, notes: 'grown' } }
        }
        // T2 edits inside its first window of each sliced file.
        for (const path of [SVC, PROBE]) {
          const text = readFileSync(join(req.cwd, path), 'utf8').split('\n')
          text.splice(1, 0, `// done ${req.taskId}`)
          writeText(join(req.cwd, path), text.join('\n'))
        }
        return { packet: { status: 'DONE', files_changed: [SVC, PROBE], verify: { cmd: 'true', exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
      },
    })
    const { result, board } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status, board.escalation?.reason).toBe('DONE')
    expect(board.tasks.T2?.status).toBe('DONE')
    const t2 = loadVerifiedPackets(repo.root).packets.find(packet => packet.task_id === 'T2') as TaskPacket
    const receipt = JSON.parse(readFileSync(join(repo.root, '.swarm', 'receipts', `${t2.receipt_hash}.json`), 'utf8')) as BudgetReceipt
    expect([receipt.verdict, receipt.git_head === board.waves[0]?.merged_commit, codesOf(receipt).includes(TASK_TOO_CROWDED)]).toEqual(['ADMIT', true, true])
    // The advisory the boundary re-measure fired is in the advisory telemetry (T2 was not crowded at plan time).
    const rows = readAdvisories(advisoriesPath(repo.root)).rows.filter(row => row.rule_id === TASK_TOO_CROWDED)
    expect(rows.length).toBeGreaterThan(0)
  })
})
