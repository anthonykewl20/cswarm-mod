// FIX-LIVE-4b: the live seam mission (LIVE-P3-R4) can reach DONE honestly.
//
// Replay of the real mission: its board mission and task packets, the seam-live repo files at 11b4430
// and T1's verbatim diff (spec/fixtures/fix-live-4b-seam-live.json).

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TaskPacket } from '../shared/schemas'
import { unresolvedSeamDeferrals } from '../supervisor/proof-ledger'
import { judgeOneWayDoor } from '../supervisor/one-way-proof'
import type { OneWayFile } from '../supervisor/one-way-proof'
import { checkSeams } from '../supervisor/seam-check'
import type { AgentTransportRequest } from '../supervisor/transport'
import { SLOW, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import { LIVE, MODEL_STRONG, QUOTA_CLEAN, applyT1, applyT2, decisionsOf, ledgerOf, packetDone, repairGood, repairModelOnly, repairNoModel, repairTestOnly, replay, stagingFile } from './seam-live-replay'
import type { TempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())
const deferralsOf = (repo: TempRepo) => ledgerOf(repo.root).seam_deferrals ?? []

describe('FIX-LIVE-4b: the live seam mission replayed', () => {
  let good: Promise<Awaited<ReturnType<typeof replay>>> | undefined
  const goodRun = () => (good ??= replay({ repair: repairGood }))

  it('(a) the verbatim T1 diff passes its gates; the row and the one-way door on src/quota.ts are DEFERRED to T2', { timeout: SLOW * 6 }, async () => {
    const { repo, run, transport } = await goodRun()
    expect(transport.ids()).not.toContain('w1-T1-gatefix')
    const t1 = deferralsOf(repo).filter(item => item.scope_id === 'T1')
    expect(t1).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ wave: 1, check: 'model:quota-block', status: 'DEFERRED', deferred_to: 'T2' }),
        expect.objectContaining({ wave: 1, check: 'one-way:src/quota.ts', status: 'DEFERRED', deferred_to: 'T2', detail: 'one-way door on src/quota.ts deferred with model:quota-block to T2' }),
      ]),
    )
    expect(decisionsOf(run).some(d => d.startsWith('SEAM_DEFERRED T1: one-way door on src/quota.ts deferred with model:quota-block to T2'))).toBe(true)
    expect(decisionsOf(run).some(d => /^ONE_WAY_DOOR T1: proven; .*deferred/.test(d))).toBe(true)
  })

  it('(b) wave 2 sees no seam drift in the live invariant text', { timeout: SLOW * 6 }, async () => {
    const { run, transport } = await goodRun()
    expect(transport.ids().filter(id => id.endsWith('-replan'))).toEqual([])
    expect(decisionsOf(run).filter(d => d.startsWith('SEAM_DRIFT'))).toEqual([])
  })

  it('(c) T2 inherits the row, fails SURVIVING_MODEL_MUTANT, the repair gets the model and upstream file, and the mission reaches DONE', { timeout: SLOW * 6 }, async () => {
    const { repo, run, transport } = await goodRun()
    expect(run.result.status, run.result.reason).toBe('DONE')
    const decisions = decisionsOf(run)
    expect(decisions.some(d => d.startsWith('VERIFY_RUN T2: FAIL quota-block. SURVIVING_MODEL_MUTANT'))).toBe(true)
    const fix = transport.calls.find(call => call.agentRunId.endsWith('T2-gatefix'))
    expect(fix, transport.ids().join(' ')).toBeDefined()
    // The model file is a verify output (writable by every worker); the upstream file joins the edit targets.
    expect((fix?.task as TaskPacket).edit_targets).toEqual(['src/dispatcher.ts', 'test/dispatcher.test.ts', 'verify/ledger.tsv', 'src/quota.ts'])
    expect(fix?.prompt.userMessage).toContain('This repair may also edit verify/models/quota.model.mjs, src/quota.ts: the inherited check model:quota-block (deferred to T2 by T1) failed here')
    expect(decisions.some(d => d.startsWith('GATE_SCOPE_EXTENDED T2: model:quota-block (inherited from T1) failed; the repair may also edit verify/models/quota.model.mjs, src/quota.ts'))).toBe(true)
    // Every gate re-ran on the repair, the door included, and the reviewer saw the full diff.
    expect(decisions.some(d => d.startsWith('VERIFY_RUN T2: pass quota-block. block, exhaustive'))).toBe(true)
    expect(decisions.filter(d => d.startsWith('MICRO_MUTATION w2-T2-gatefix')).length).toBe(1)
    expect(decisions.some(d => d.startsWith('ONE_WAY_DOOR T2: proven'))).toBe(true)
    const review = transport.calls.filter(call => call.role === 'opus_reviewer' && call.wave === 2).pop()
    expect(review?.prompt.userMessage).toContain('src/quota.ts')
    expect(stagingFile(run, repo, 'src/quota.ts')).toBe(QUOTA_CLEAN)
    expect(stagingFile(run, repo, 'verify/models/quota.model.mjs')).toBe(MODEL_STRONG)
    expect(stagingFile(run, repo, 'verify/ledger.tsv')).toMatch(/\nquota-block\tblock\texhaustive\tpass\t/)
    const ledger = ledgerOf(repo.root)
    expect(unresolvedSeamDeferrals(ledger)).toEqual([])
    expect(ledger.seam_deferrals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ wave: 2, scope_id: 'T2', check: 'model:quota-block', status: 'PASS' }),
        expect.objectContaining({ wave: 2, scope_id: 'T2', check: 'one-way:src/quota.ts', status: 'PASS' }),
      ]),
    )
  })

  it('(d) a repair that only adds a test, or leaves the model weak, ends FAILED', { timeout: SLOW * 8 }, async () => {
    for (const repair of [repairTestOnly, repairNoModel]) {
      const { repo, run } = await replay({ repair })
      expect(run.result.status, run.result.reason).toBe('FAILED')
      expect(run.result.reason).toMatch(/PROPERTY_VIOLATED: T2: model quota-block failed .*SURVIVING_MODEL_MUTANT/)
      expect(unresolvedSeamDeferrals(ledgerOf(repo.root)).map(item => item.check).sort()).toEqual(['model:quota-block', 'one-way:src/quota.ts'])
    }
  })

  it('(d) a repair that only strengthens the model is gated (a change, not "changed nothing"), and the equivalent mutant fails it', { timeout: SLOW * 4 }, async () => {
    const { run } = await replay({ repair: repairModelOnly })
    expect(run.result.status, run.result.reason).toBe('FAILED')
    expect(run.result.reason).not.toContain('changed no edit target')
    expect(run.result.reason).toMatch(/PROPERTY_VIOLATED: T2: model quota-block failed .*SURVIVING_MODEL_MUTANT.*src\/quota\.ts:5 <-><=/)
  })

  it('(e) with no seam declared, nothing is deferred and the scope never widens', { timeout: SLOW * 6 }, async () => {
    // This repo cannot plan T2 without its seam (dispatcher.ts imports quota.ts): T1 alone, as before FIX-LIVE-4.
    const t1 = { ...(LIVE.packets[0] as TaskPacket), satisfies_outcomes: ['OC-1', 'OC-2', 'OC-3', 'OC-4'], produces_proofs: ['PR-1', 'PR-2'] }
    const { repo, run, transport } = await replay({ packets: [t1] })
    expect(run.result.status, run.result.reason).toBe('FAILED')
    expect(run.result.reason).toMatch(/^PROPERTY_VIOLATED: T1: model quota-block failed/)
    expect(deferralsOf(repo)).toEqual([])
    expect(decisionsOf(run).filter(d => d.startsWith('GATE_SCOPE_EXTENDED') || d.startsWith('SEAM_DEFERRED'))).toEqual([])
    const fix = transport.calls.find(call => call.agentRunId === 'w1-T1-gatefix')
    expect((fix?.task as TaskPacket).edit_targets).toEqual(t1.edit_targets)
    expect(fix?.prompt.userMessage).not.toContain('This repair may also edit')
  })

  it('(f) finish() runs the seam-deferral final gate: a consumer that drops its inherited row ends BLOCKED', { timeout: SLOW * 6 }, async () => {
    // T1 without the equivalent mutant: its own mutants prove its door; only the row is deferred.
    const t1 = (req: AgentTransportRequest): Partial_ => {
      applyT1(req)
      writeText(join(req.cwd, 'src/quota.ts'), QUOTA_CLEAN)
      return packetDone(req, ['src/quota.ts', 'test/quota.test.ts', 'verify/models/quota.model.mjs'])
    }
    const t2 = (req: AgentTransportRequest): Partial_ => {
      applyT2(req)
      const path = join(req.cwd, 'verify/ledger.tsv')
      writeText(path, `${readFileSync(path, 'utf8').split('\n')[0]}\n`)
      return packetDone(req, ['src/dispatcher.ts', 'test/dispatcher.test.ts', 'verify/ledger.tsv'])
    }
    const { repo, run } = await replay({ t1, t2 })
    expect(deferralsOf(repo).filter(item => item.scope_id === 'T1').map(item => item.check)).toEqual(['model:quota-block'])
    expect(run.result.status, run.result.reason).toBe('BLOCKED')
    expect(run.result.reason).toMatch(/^SEAM_DEFERRED_UNVERIFIED: .*model:quota-block \(deferred by (T1 to T2|wave-1 to wave-2)\) never passed/)
  })
})

describe('FIX-LIVE-4b M3: a member call in a seam invariant is not a signature', () => {
  const INVARIANT = 'checkQuota(used,limit) returns {allowed, remaining}; remaining = max(0, limit-used), 0 on invalid input'
  /** T1's quota.ts verbatim (the fixture diff's + lines). */
  const T1_QUOTA = QUOTA_CLEAN.replace('used < 0)', 'used < 0 || limit < 0)')
  const seamTask = (invariant: string) => ({ task_id: 'T2', spec_card: { ...((LIVE.packets[1] as { spec_card: Record<string, unknown> }).spec_card), seam_contract: { invariant, upstream_files: ['src/quota.ts'] } } })
  const check = (text: string, invariant = INVARIANT) => checkSeams({ readFile: () => text, mergedResults: [], nextWaveTasks: [seamTask(invariant) as never] }).drift.map(item => item.reason)

  it('T1_QUOTA is the fixture diff', () => {
    for (const line of T1_QUOTA.split('\n').slice(1, -2)) expect(LIVE.t1_diff).toContain(`+${line}\n`)
  })
  it('the verbatim live invariant holds against T1 quota.ts (`max(` is Math.max there)', () => {
    expect(check(T1_QUOTA)).toEqual([])
  })
  it('a renamed or removed export is still drift', () => {
    expect(check(T1_QUOTA.replace('function checkQuota', 'function checkLimit')).join(' ')).toMatch(/checkQuota is not exported by src\/quota\.ts/)
    expect(check(T1_QUOTA.replace('checkQuota(used: number, limit: number)', 'checkQuota(count: number, limit: number)')).join(' ')).toMatch(/checkQuota\(count, limit\) in src\/quota\.ts differs/)
  })
  it('a bare name the upstream file never calls as a member is still drift', () => {
    expect(check(T1_QUOTA.replace('Math.max(0, limit - used)', 'limit - used > 0 ? limit - used : 0')).join(' ')).toMatch(/max is not exported by src\/quota\.ts/)
  })
})

describe('FIX-LIVE-4b M1: judgeOneWayDoor defers a seam-deferred file on every unproven path', () => {
  const base = { waivers: [], models: [], verifyCmd: 'node --test', mode: 'feature', testRunner: true, audit: { warnings: [], waivers: [] }, proofs: async () => ({ runs: [], shared: [] }), lint: () => [] }
  const killed: OneWayFile = { path: 'src/b.js', cls: 'js', sites: 1, mutants: { killed: 1, tested: 1, timedOut: 0 } }
  const missed = { detected: false, by: '' }

  it('a file with sites the mutation gate never ran on', async () => {
    const a: OneWayFile = { path: 'src/a.js', cls: 'js', sites: 2, mutants: { killed: 0, tested: 0, timedOut: 0 } }
    expect(await judgeOneWayDoor({ ...base, testRunner: false, files: [a], revert: async () => missed })).toMatchObject({ ok: false })
    expect(await judgeOneWayDoor({ ...base, testRunner: false, files: [a], revert: async () => missed, deferred: ['src/a.js'] })).toEqual({ ok: true, notes: ['deferred with its seam model row: src/a.js'], deferred: ['src/a.js'] })
  })

  it('a no-site file whose revert mutant survives', async () => {
    const a: OneWayFile = { path: 'src/a.js', cls: 'js', sites: 0, mutants: { killed: 0, tested: 0, timedOut: 0 } }
    expect(await judgeOneWayDoor({ ...base, files: [a, killed], revert: async () => missed })).toMatchObject({ ok: false })
    expect(await judgeOneWayDoor({ ...base, files: [a, killed], revert: async () => missed, deferred: ['src/a.js'] })).toEqual({ ok: true, notes: ['deferred with its seam model row: src/a.js'], deferred: ['src/a.js'] })
  })
})
