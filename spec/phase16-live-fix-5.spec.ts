// FIX-LIVE-5 (v0.1.16): in a live run task T2's tests left 3 of 9 mutants alive, the engine gave it
// its one bounded gate-repair pass (4 turns), and the repair used all 4 turns without writing its
// result packet. The engine returned `WORKER_FAILED: ...-gatefix: Reached maximum number of turns (4)`
// without looking at the worktree, and the mission FAILED; replayed offline, the discarded edits
// passed every test and killed 9 of 9 mutants. Telemetry called it TRANSPORT_ERROR.
//
// Now a gate repair that ends at its turn limit without a packet is judged the way every repair is:
// the full post-turn gate pipeline re-runs on its edits, the task's first-pass packet stands as the
// claims record, and a board decision says so. Every gate passing merges the task; any gate failing
// fails it with that gate's reason (the max-turns text kept in the detail). A pass that changed no
// edit target still fails as before, and a repair that failed for any other reason still fails closed.
// Every scenario runs a real git repo; no model.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import { proofLedgerPath } from '../supervisor/proof-ledger'
import { packetlessRepairEnding } from '../supervisor/swarm-engine'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { outcomesPath, readTelemetryOutcomes } from '../supervisor/telemetry'
import type { AgentTransport, AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

// ---------------------------------------------------------------------------------------------
// Fixtures: the token-bucket limiter of the 100x engine spec (first pass 5 of 7 mutants killed).

const VERIFY = 'node --test test/*.test.js'
const MAX_TURNS_ERROR = 'Claude Code returned an error result: Reached maximum number of turns (4)'
const PKG = { 'package.json': '{ "name": "limiter", "private": true, "type": "module" }\n' }
const LIMITER_BASE = ['export function createBucket(capacity = 10) {', '  return { capacity, tokens: capacity }', '}', ''].join('\n')
const LIMITER_TEST_BASE = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { createBucket } from '../src/rate-limiter.js'",
  '',
  "test('createBucket defaults to a capacity of 10', () => {",
  '  assert.equal(createBucket().capacity, 10)',
  '})',
  '',
].join('\n')
const LIMITER_TAKE = [
  LIMITER_BASE.trimEnd(),
  '',
  'export function take(bucket, cost = 1) {',
  "  if (cost < 0) throw new RangeError('cost must be non-negative')",
  '  if (cost === 0) return true',
  '  if (bucket.tokens >= cost) {',
  '    bucket.tokens = bucket.tokens - cost',
  '    return true',
  '  }',
  '  return false',
  '}',
  '',
].join('\n')
const testFile = (body: string[]): string =>
  ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { createBucket, take } from '../src/rate-limiter.js'", '', ...body, ''].join('\n')
const BOUNDARY = [
  "test('take spends the last token exactly at capacity', () => {",
  '  const bucket = createBucket(3)',
  '  assert.equal(take(bucket, 3), true)',
  '  assert.equal(take(bucket, 1), false)',
  '})',
]
const TAKE_BOUNDARY_ONLY = testFile(BOUNDARY)
/** Different bytes, still weak: a renamed boundary test leaves the same mutants alive. */
const TAKE_STILL_WEAK = testFile(BOUNDARY.map(line => line.replace('exactly at capacity', 'at capacity, exactly')))
const TAKE_ALL_BRANCHES = testFile([
  "test('take spends the last token exactly at capacity', () => {",
  '  const bucket = createBucket(3)',
  '  assert.equal(take(bucket, 3), true)',
  '  assert.equal(bucket.tokens, 0)',
  '  assert.equal(take(bucket, 1), false)',
  '})',
  "test('a zero cost always passes, even on an empty bucket', () => {",
  '  const bucket = createBucket(0)',
  '  assert.equal(take(bucket, 0), true)',
  '})',
  "test('a negative cost is a RangeError', () => {",
  '  assert.throws(() => take(createBucket(), -1), RangeError)',
  '})',
])

const limiterRepo = () => repoWith({ ...PKG, 'src/rate-limiter.js': LIMITER_BASE, 'test/rate-limiter.test.js': LIMITER_TEST_BASE })
const limiterMission = () => missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }]))
const limiterPlan = (req: AgentTransportRequest) =>
  planVia(req, [{ ...cand('T1', { edit_targets: ['src/rate-limiter.js', 'test/take.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'take() exported from src/' } as never])

const isGatefix = (req: AgentTransportRequest): boolean => req.agentRunId.endsWith('-gatefix')
const write = (req: AgentTransportRequest, files: Record<string, string>): void => {
  for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
}
const done = (req: AgentTransportRequest, files: Record<string, string>): Partial_ => {
  write(req, files)
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}

type Ending =
  | 'max_turns_error'
  | 'max_turns_subtype'
  | 'clean_no_packet'
  | 'soft_capped_no_packet'
  | 'max_turns_malformed'
  | 'max_turns_reported_failed'
  | 'transport_error'
  | 'packet'
/** FIX-LIVE-5b: the worker had its turn to speak and disowned its edits, in prose. */
const PROSE_REFUSAL = 'BLOCKED: I could not finish this task and I do not believe these edits are correct. Do not merge.'
const GIVING_UP = '{"status":"GIVING_UP","notes":"do not merge"}'

/**
 * The scripted transport, with the gatefix pass ending the way the live run's did: no JSON packet,
 * outcome FAILED and the SDK's turn-limit error (or, `max_turns_subtype`, the bare `error_max_turns`
 * result: no error text, every turn used).
 */
class RepairEnding implements AgentTransport {
  readonly inner: ScriptedTransport
  constructor(
    private readonly ending: Ending,
    repairFiles: Record<string, string>,
  ) {
    this.inner = new ScriptedTransport({
      orchestrator: limiterPlan,
      worker: req => {
        if (!isGatefix(req)) return done(req, { 'src/rate-limiter.js': LIMITER_TAKE, 'test/take.test.js': TAKE_BOUNDARY_ONLY })
        write(req, repairFiles)
        if (this.ending === 'packet') return done(req, repairFiles)
        if (this.ending === 'clean_no_packet') return { finalText: PROSE_REFUSAL }
        if (this.ending === 'soft_capped_no_packet') return { outcome: 'SOFT_CAPPED', finalText: PROSE_REFUSAL }
        if (this.ending === 'max_turns_malformed') return { outcome: 'FAILED', finalText: GIVING_UP }
        if (this.ending === 'max_turns_reported_failed') return { outcome: 'FAILED', packet: { status: 'FAILED', files_changed: Object.keys(repairFiles), verify: { cmd: VERIFY, exit_code: 1, passed: false, summary: 'no' }, notes: 'these edits are wrong' } }
        return { outcome: 'FAILED', finalText: 'Now let me add the remaining tests.' }
      },
    })
  }

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    const result = await this.inner.runAgent(request)
    if (!isGatefix(request) || this.ending === 'packet' || this.ending === 'clean_no_packet' || this.ending === 'soft_capped_no_packet') return result
    const maxTurns = request.maxTurns ?? 4
    const ledgerEntry = { ...result.ledgerEntry, turns_completed: maxTurns, max_turns: maxTurns }
    const breaker = { ...(result.breaker ?? {}), turns_completed: maxTurns } as AgentTransportResult['breaker']
    if (this.ending === 'max_turns_subtype') return { ...result, ledgerEntry, breaker }
    return { ...result, ledgerEntry, breaker, error: this.ending === 'transport_error' ? 'the agent process crashed' : MAX_TURNS_ERROR }
  }

  ids(): string[] {
    return this.inner.ids()
  }
}

const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
const decisionsOf = (run: { board: { decisions: { decision: string }[] } }): string[] => run.board.decisions.map(item => item.decision)
const resultOf = (root: string, runId: string): Record<string, unknown> => JSON.parse(readFileSync(join(root, '.swarm', 'results', `${runId}.json`), 'utf8')) as Record<string, unknown>
const NOTE = /^GATE_REPAIR w1-T1-gatefix ended at max turns without a packet; gates re-run on its edits/
/** FIX-LIVE-5b: no note of any packet-less re-gate. */
const ANY_REGATE = /^GATE_REPAIR w1-T1-gatefix ended .*without a packet/
const reviewerPrompts = (transport: RepairEnding): string[] => transport.inner.calls.filter(call => call.role === 'opus_reviewer').map(call => JSON.stringify(call.prompt))
/** The failed-closed shape: no re-gate, no claims record, the repair's bytes never reach the mission branch. */
const expectNotRegated = (repo: ReturnType<typeof limiterRepo>, run: Awaited<ReturnType<typeof runMission>>): void => {
  expect(run.result.status).toBe('FAILED')
  expect(decisionsOf(run).some(text => ANY_REGATE.test(text))).toBe(false)
  expect(decisionsOf(run).some(text => text.startsWith('MICRO_MUTATION w1-T1-gatefix'))).toBe(false)
  expect(resultOf(repo.root, 'w1-T1-gatefix')).not.toHaveProperty('claims_from')
  expect(() => repo.git('show', `swarm/${MISSION_ID}:test/take.test.js`)).toThrow()
}
const t1Rows = (root: string) => readTelemetryOutcomes(outcomesPath(root)).rows.filter(row => row.task_id === 'T1' && row.mission_id === MISSION_ID)

// ---------------------------------------------------------------------------------------------

describe('FIX-LIVE-5b: packetlessRepairEnding recognises only the SDK max-turns error with no packet', () => {
  const failed = (error: string | undefined, turns = 4) => ({ outcome: 'FAILED' as const, ...(error === undefined ? {} : { error }), ledgerEntry: { turns_completed: turns, max_turns: 4 } as AgentTransportResult['ledgerEntry'] })
  const NO_JSON = { ok: false, code: 'NON_JSON_OUTPUT' }
  it('the live shape, and the bare SDK text, are max turns', () => {
    expect(packetlessRepairEnding(failed(MAX_TURNS_ERROR), NO_JSON)).toEqual({ maxTurns: true, detail: MAX_TURNS_ERROR })
    expect(packetlessRepairEnding(failed('Reached maximum number of turns (12)'), NO_JSON)?.maxTurns).toBe(true)
  })
  it('anything else is not: other error text, no error text, a present or malformed packet, a clean exit, a blocker', () => {
    expect(packetlessRepairEnding(failed('spawn ENOENT while handling error_max_turns'), NO_JSON)).toBeUndefined()
    expect(packetlessRepairEnding(failed(`${MAX_TURNS_ERROR}; then socket hang up`), NO_JSON)).toBeUndefined()
    expect(packetlessRepairEnding(failed(undefined), NO_JSON)).toBeUndefined()
    expect(packetlessRepairEnding(failed(MAX_TURNS_ERROR), { ok: false, code: 'INVALID_RESULT_PACKET' })).toBeUndefined()
    expect(packetlessRepairEnding(failed(MAX_TURNS_ERROR), { ok: true })).toBeUndefined()
    expect(packetlessRepairEnding({ ...failed(undefined), outcome: 'COMPLETED' }, NO_JSON)).toBeUndefined()
    expect(packetlessRepairEnding({ ...failed(undefined), outcome: 'SOFT_CAPPED' }, NO_JSON)).toBeUndefined()
    // the outcome guard alone: the max-turns text on a non-FAILED ending is still not a turn limit
    expect(packetlessRepairEnding({ ...failed(MAX_TURNS_ERROR), outcome: 'COMPLETED' }, NO_JSON)).toBeUndefined()
    expect(packetlessRepairEnding({ ...failed(MAX_TURNS_ERROR), outcome: 'SOFT_CAPPED' }, NO_JSON)).toBeUndefined()
    expect(packetlessRepairEnding({ ...failed(MAX_TURNS_ERROR), blocker: { kind: 'toolchain', summary: 'x' } as never }, NO_JSON)).toBeUndefined()
  })
})

describe('FIX-LIVE-5: a gate repair that ends at max turns without a packet is judged by its gates', () => {
  it('(a) the repair kills every mutant, then hits its turn limit with no packet: the gates re-run on its edits, the task merges, the note is recorded', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('max_turns_error', { 'test/take.test.js': TAKE_ALL_BRANCHES })
    // v0.1.18: the fast-suite cap (12) is fixed: the adaptive cap read the measured verify time, 6 under load.
    const run = await runMission(repo, limiterMission(), transport, { mutantCap: 12 })
    expect(run.result.status, run.result.reason).toBe('DONE')
    // One repair pass, no more: the budget is unchanged.
    expect(transport.ids().filter(id => id.startsWith('w1-T1'))).toEqual(['w1-T1', 'w1-T1-gatefix'])
    const note = decisionsOf(run).find(text => NOTE.test(text))
    expect(note).toBeDefined()
    expect(note).toContain(MAX_TURNS_ERROR)
    // The gates re-ran: a second mutant pass replaced the first, the self-heal counted.
    const ledger = ledgerOf(repo.root)
    expect(ledger.mutant_results).toEqual([{ scope_id: 'T1', killed: 7, tested: 7, total_sites: 7, red_on_base: false, self_healed: true }])
    expect(ledger.gate_repairs_succeeded).toBe(1)
    expect(decisionsOf(run).filter(text => text.startsWith('MICRO_MUTATION w1-T1-gatefix'))).toHaveLength(1)
    // The repaired test bytes reached the mission branch.
    expect(repo.git('show', `swarm/${MISSION_ID}:test/take.test.js`)).toBe(TAKE_ALL_BRANCHES.trimEnd())
    // The repair's own record says it wrote no packet; the claims are the first pass's.
    const record = resultOf(repo.root, 'w1-T1-gatefix')
    expect(record).toMatchObject({ outcome: 'FAILED', packet: null, rejected: 'the final answer holds no JSON packet', claims_from: 'w1-T1' })
    expect(t1Rows(repo.root).at(-1)?.review.failure_category).toBe('NONE')
    // FIX-LIVE-5b: the reviewer is told the claims record predates the repair's edits.
    const prompts = reviewerPrompts(transport)
    expect(prompts.length).toBeGreaterThan(0)
    expect(prompts.every(text => text.includes('- T1: gate repair w1-T1-gatefix ended at max turns; its gates were re-run; these claims are from w1-T1, before its edits'))).toBe(true)
  })

  it('(a2) FIX-LIVE-5b: a crash with every turn used but no max-turns error text is not a turn limit: WORKER_FAILED as before', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('max_turns_subtype', { 'test/take.test.js': TAKE_ALL_BRANCHES })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.reason).toBe('WORKER_FAILED: w1-T1-gatefix: the agent run failed')
    expectNotRegated(repo, run)
  })

  it('(a3) FIX-LIVE-5b: a clean exit with a prose refusal ("... Do not merge.") fails NON_JSON_OUTPUT and never merges', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('clean_no_packet', { 'test/take.test.js': TAKE_ALL_BRANCHES })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.reason).toMatch(/^NON_JSON_OUTPUT: w1-T1-gatefix: /)
    expectNotRegated(repo, run)
    expect(resultOf(repo.root, 'w1-T1-gatefix')).toMatchObject({ outcome: 'COMPLETED', packet: null })
    expect(reviewerPrompts(transport)).toEqual([])
  })

  it('(a4) FIX-LIVE-5b: a soft-capped prose refusal fails NON_JSON_OUTPUT too', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('soft_capped_no_packet', { 'test/take.test.js': TAKE_ALL_BRANCHES })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.reason).toMatch(/^NON_JSON_OUTPUT: w1-T1-gatefix: /)
    expectNotRegated(repo, run)
  })

  it('(f) FIX-LIVE-5b: max turns with a malformed packet ({"status":"GIVING_UP"}) is not packet-less: it fails, never re-gated', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('max_turns_malformed', { 'test/take.test.js': TAKE_ALL_BRANCHES })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.reason).toBe(`WORKER_FAILED: w1-T1-gatefix: ${MAX_TURNS_ERROR}`)
    expectNotRegated(repo, run)
    expect(resultOf(repo.root, 'w1-T1-gatefix')).toMatchObject({ outcome: 'FAILED', packet: null })
  })

  it('(g) FIX-LIVE-5b: max turns with a valid non-DONE packet keeps its own self-report: WORKER_REPORTED_FAILED', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('max_turns_reported_failed', { 'test/take.test.js': TAKE_ALL_BRANCHES })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.reason).toMatch(/^WORKER_REPORTED_FAILED: w1-T1-gatefix: these edits are wrong/)
    expectNotRegated(repo, run)
  })

  it('(b) the same packet-less ending, but a mutant still survives: SURVIVING_MUTANT with the max-turns detail', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('max_turns_error', { 'test/take.test.js': TAKE_STILL_WEAK })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^SURVIVING_MUTANT: T1: /)
    expect(run.result.reason).toContain(`(gate repair w1-T1-gatefix ended at max turns without a packet: ${MAX_TURNS_ERROR})`)
    expect(run.result.reason).not.toContain('WORKER_FAILED')
    expect(decisionsOf(run).some(text => NOTE.test(text))).toBe(true)
    expect(decisionsOf(run).filter(text => text.startsWith('MICRO_MUTATION w1-T1-gatefix'))).toHaveLength(1)
    expect(ledgerOf(repo.root).gate_repairs_succeeded ?? 0).toBe(0)
  })

  it('(c) a packet-less turn-limit ending that changed nothing still fails "changed no edit target"', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('max_turns_error', {})
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^SURVIVING_MUTANT: T1: .*\(gate repair w1-T1-gatefix changed no edit target\)$/)
    expect(decisionsOf(run).some(text => NOTE.test(text))).toBe(false)
  })

  it('(d) a normal repair with its packet is unchanged: DONE, no max-turns note, the repair packet is its own', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('packet', { 'test/take.test.js': TAKE_ALL_BRANCHES })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(decisionsOf(run).some(text => /ended at max turns/.test(text))).toBe(false)
    const record = resultOf(repo.root, 'w1-T1-gatefix')
    expect(record.outcome).toBe('COMPLETED')
    expect(record.packet).toMatchObject({ status: 'DONE', files_changed: ['test/take.test.js'] })
    expect(record).not.toHaveProperty('claims_from')
  })

  it('fail-closed: a repair that failed for another reason (a transport error, no packet) is not gated and still fails WORKER_FAILED', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('transport_error', { 'test/take.test.js': TAKE_ALL_BRANCHES })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/^WORKER_FAILED: w1-T1-gatefix: the agent process crashed/)
    expect(decisionsOf(run).some(text => NOTE.test(text))).toBe(false)
  })

  it('(e) telemetry files a packet-less turn-limit repair by its gate failure, never TRANSPORT_ERROR', { timeout: SLOW }, async () => {
    const repo = limiterRepo()
    const transport = new RepairEnding('max_turns_error', { 'test/take.test.js': TAKE_STILL_WEAK })
    const run = await runMission(repo, limiterMission(), transport)
    expect(run.result.status).toBe('FAILED')
    const rows = t1Rows(repo.root)
    expect(rows.length).toBeGreaterThan(0)
    // SURVIVING_MUTANT is a proof gate (FIX-LIVE-3's mapping): PROOF_FAIL on every T1 row.
    expect(rows.map(row => row.review.failure_category)).toEqual(rows.map(() => 'PROOF_FAIL'))
  })
})
