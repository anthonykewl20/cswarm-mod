// v0.1.16 audit block P1-9: every mission outcome reaches outcomes.jsonl as one mission-level row.

import { readFileSync, writeFileSync } from 'node:fs'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { validateMissionOutcome, validateTelemetryOutcome } from '../shared/schemas'
import type { MissionOutcome } from '../shared/schemas'
import { mineLintProposals } from '../supervisor/mine-lints'
import { failureCodeOf } from '../supervisor/swarm-engine'
import { outcomesPath, readTelemetryOutcomes } from '../supervisor/telemetry'
import { SLOW, ScriptedTransport, anchorOf, cand, engineFor, missionOf, planVia, repoWith, runMission } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const setup = () => {
  const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
  const mission = missionOf(anchorOf(['OC-1'], []))
  const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]
  return { repo, mission, cands }
}
const missionRows = (root: string): MissionOutcome[] => readTelemetryOutcomes(outcomesPath(root)).missions

describe('P1-9: mission-level terminal rows in outcomes.jsonl', () => {
  it('P1-9a: a DONE mission writes exactly 1 mission row with first_pass_yield and orch_tokens', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    const run = await runMission(repo, mission, new ScriptedTransport({ orchestrator: req => planVia(req, cands) }))
    expect(run.result.status, run.result.reason).toBe('DONE')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ record_kind: 'mission', mission_id: mission.mission_id, terminal_status: 'DONE', failure_code: null, plan_check_rejections: 0 })
    expect(typeof rows[0]?.first_pass_yield).toBe('number')
    expect(rows[0]?.orch_tokens).toBeGreaterThan(0)
    const read = readTelemetryOutcomes(outcomesPath(repo.root))
    expect([read.malformed_lines, read.rows.length]).toEqual([0, 1])
  })

  it('P1-9b: an orchestrator that never plans (PLAN_NOT_WRITTEN) writes 1 mission row, plan_check_rejections >= 1 when plan_waves was refused', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        // A refused plan_waves (no measured receipt), then the orchestrator gives up without a plan.
        try {
          await req.orchestrator?.planWaves([{ ...cands[0], receipt_hash: 'not-a-receipt' }])
        } catch {
          // refused, as the engine reports it to the model
        }
        return { packet: { status: 'BLOCKED', reason: 'could not plan' } }
      },
    })
    const run = await runMission(repo, mission, transport)
    expect(run.result.status).toBe('BLOCKED')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'BLOCKED', failure_code: 'PLAN_NOT_WRITTEN', first_pass_yield: null })
    expect(rows[0]?.plan_check_rejections).toBeGreaterThanOrEqual(1)
    expect(readTelemetryOutcomes(outcomesPath(repo.root)).rows).toHaveLength(0)
  })

  it('P1-9c: a mission whose task FAILED writes 1 mission row matching the engine result', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    const run = await runMission(repo, mission, new ScriptedTransport({ orchestrator: req => planVia(req, cands), worker: () => ({ outcome: 'FAILED' }) }))
    expect(['FAILED', 'BLOCKED']).toContain(run.result.status)
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.terminal_status).toBe(run.result.status)
    expect(rows[0]?.failure_code).toBe(failureCodeOf(run.result.reason ?? ''))
    expect(rows[0]?.first_pass_yield).not.toBeNull()
  })

  it('P1-9d: a thrown engine error still writes 1 mission row and never changes the mission result', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands) })
    const events: never[] = []
    const engine = engineFor(repo, transport, events)
    ;(engine as unknown as { runWaves: () => Promise<void> }).runWaves = async () => {
      throw new Error('boom')
    }
    const result = await engine.runMission(mission)
    expect(result.status).toBe('BLOCKED')
    const rows = missionRows(repo.root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ terminal_status: 'BLOCKED', failure_code: 'INTERNAL_ERROR' })
  })

  it('P1-9e: an unwritable telemetry dir does not change the mission result', { timeout: SLOW }, async () => {
    const { repo, mission } = setup()
    repo.write('.swarm/telemetry', 'a file where the telemetry dir should be\n')
    const transport = new ScriptedTransport({ orchestrator: () => ({ packet: { status: 'BLOCKED', reason: 'no plan' } }) })
    const run = await runMission(repo, mission, transport)
    expect(run.result.status).toBe('BLOCKED')
    expect(run.result.reason).toMatch(/^PLAN_NOT_WRITTEN/)
  })

  it('P1-9f: readers treat mission rows as neither malformed nor attempts', { timeout: SLOW }, async () => {
    const { repo, mission, cands } = setup()
    await runMission(repo, mission, new ScriptedTransport({ orchestrator: req => planVia(req, cands) }))
    const path = outcomesPath(repo.root)
    const lines = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(lines.filter(line => line.record_kind === 'mission')).toHaveLength(1)
    for (const line of lines) {
      if (line.record_kind === 'mission') {
        expect(validateMissionOutcome(line).ok).toBe(true)
        expect(validateTelemetryOutcome(line).ok).toBe(false)
      } else expect(validateTelemetryOutcome(line).ok).toBe(true)
    }
    const read = readTelemetryOutcomes(path)
    expect([read.malformed_lines, read.rows.length, read.missions.length]).toEqual([0, 1, 1])
    expect(() => mineLintProposals(repo.root)).not.toThrow()
    // A corrupt mission row is still reported as malformed.
    writeFileSync(path, `${readFileSync(path, 'utf8')}${JSON.stringify({ record_kind: 'mission', mission_id: 'x' })}\n`)
    expect(readTelemetryOutcomes(path).malformed_lines).toBe(1)
  })
})
