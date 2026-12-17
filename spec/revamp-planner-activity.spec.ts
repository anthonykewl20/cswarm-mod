// v0.2 E7.4 (#64, design §3.6, audit F21, F24): batch planning is a checkpointed activity. Running
// out of turns resumes a fresh attempt from the PLAN_RECEIPT log; a refusal retries with its reasons;
// K attempts that did not plan park the batch NEEDS_USER while the other batches are planned. A
// continuation sees the remaining tasks, completed ids, seam drift and plan scaffold. Every planner
// here is scripted: no model is called.
import { chmodSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import type { BoardDecision, TaskPacket } from '../shared/schemas'
import { readEventLog } from '../supervisor/kernel/log'
import { recordPlanReceipt } from '../supervisor/plan-waves'
import type { PlanReceiptRecord } from '../supervisor/plan-waves'
import {
  PLANNER_MAX_ATTEMPTS,
  foldPlanReceipts,
  planBatches,
  readPlanCheckpoint,
  revokePlanReceipts,
  runPlannerActivity,
} from '../supervisor/planner/activity'
import type { PlannerAttemptContext, PlannerAttemptEnd, PlannerResult } from '../supervisor/planner/activity'
import { buildOrchestratorPrompt, waveReplanContextOf } from '../supervisor/prompts'
import type { ActivityClock } from '../supervisor/runtime/activity'
import { CswarmError } from '../supervisor/support'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, engineFor, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import { cleanupTemp, expectNames, forbidNetwork, tempDir, textOfBytes } from './helpers'

forbidNetwork()
afterAll(cleanupTemp)

const hashOf = (id: string): string => id.charCodeAt(id.length - 1).toString(16).padStart(2, '0').repeat(32)

/** Timeouts never fire; a backoff returns at once. No wall clock is read. */
const clock: ActivityClock = {
  now: () => 0,
  sleep: (ms, signal) =>
    ms >= 60_000
      ? new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true }))
      : Promise.resolve(),
}

function receipt(root: string, taskId: string, agentRunId: string): void {
  recordPlanReceipt(root, MISSION_ID, 'run-1', { task_id: taskId, receipt_hash: hashOf(taskId), agent_run_id: agentRunId, staging_head: 'head', candidate: { task_id: taskId } })
}

/** A planner scripted per attempt: attempt n runs `script[n-1]`; every context it was given is kept. */
function scripted(root: string, script: ((ctx: PlannerAttemptContext) => PlannerAttemptEnd<string> | Promise<PlannerAttemptEnd<string>>)[]) {
  const seen: PlannerAttemptContext[] = []
  const run = (): Promise<PlannerResult<string>> =>
    runPlannerActivity<string>({
      key: 'B1:plan',
      checkpoint: () => readPlanCheckpoint(root, MISSION_ID),
      attempt: async ctx => {
        seen.push(ctx)
        const step = script[ctx.attempt - 1]
        if (step === undefined) throw new Error(`no attempt ${ctx.attempt} scripted`)
        return step(ctx)
      },
      run: { clock },
    })
  return { seen, run }
}

const ids = (records: readonly PlanReceiptRecord[]): string[] => records.map(item => item.task_id)

describe('a planner that runs out of turns resumes from the PLAN_RECEIPT checkpoint', () => {
  it('exhausting turns twice, then planning, ends PLANNED on attempt 3 with every earlier receipt offered', async () => {
    const root = tempDir()
    const planner = scripted(root, [
      () => {
        receipt(root, 'T1', 'orch-w1')
        return { kind: 'EXHAUSTED', limit: 'TURNS', reasons: ['MUST_SPLIT: T2'] }
      },
      () => {
        receipt(root, 'T2', 'orch-w1-cont')
        return { kind: 'EXHAUSTED', limit: 'TOKENS', reasons: [] }
      },
      () => ({ kind: 'PLANNED' }),
    ])
    const result = await planner.run()
    expect(result).toEqual({ status: 'PLANNED', attempts: 3 })
    expect(planner.seen.map(ctx => [ctx.attempt, ids(ctx.admitted), ctx.resumes])).toEqual([
      [1, [], undefined],
      [2, ['T1'], 'EXHAUSTED'],
      [3, ['T1', 'T2'], 'EXHAUSTED'],
    ])
    // The refusal the first attempt ended on reaches the next one.
    expectNames(planner.seen[1]!.reasons.join('\n'), 'MUST_SPLIT', 'T2')
  })

  it('a plan refusal retries with its reasons', async () => {
    const root = tempDir()
    const planner = scripted(root, [() => ({ kind: 'REFUSED', reasons: ['PLAN_CHECK_DROPPED_LITERAL: T1 X-Fee'] }), () => ({ kind: 'PLANNED' })])
    expect(await planner.run()).toEqual({ status: 'PLANNED', attempts: 2 })
    expect([planner.seen[1]?.resumes, planner.seen[1]?.reasons]).toEqual(['REFUSED', ['PLAN_CHECK_DROPPED_LITERAL: T1 X-Fee']])
  })

  it('a thrown task fault counts as an attempt; an invariant ends FAILED at once; a stop passes through', async () => {
    const root = tempDir()
    const faulted = scripted(root, [
      () => {
        throw new CswarmError('PLAN_CHECK_FAILED', 'T1 refused')
      },
      () => ({ kind: 'PLANNED' }),
    ])
    expect(await faulted.run()).toEqual({ status: 'PLANNED', attempts: 2 })
    expectNames(faulted.seen[1]!.reasons.join('\n'), 'PLAN_CHECK_FAILED')
    const broken = scripted(root, [
      () => {
        throw new CswarmError('INVARIANT', 'tampered')
      },
    ])
    const failed = await broken.run()
    expect([failed.status, failed.attempts, failed.status === 'FAILED' ? failed.failure.code : undefined]).toEqual(['FAILED', 1, 'INVARIANT'])
    const stopped = await scripted(root, [() => ({ kind: 'STOPPED', stop: 'HARD_CAP' })]).run()
    expect(stopped).toEqual({ status: 'STOPPED', attempts: 1, stop: 'HARD_CAP' })
  })

  it('a thrown turn or token budget code resumes the next attempt as EXHAUSTED, not REFUSED', async () => {
    const root = tempDir()
    const planner = scripted(root, [
      () => {
        throw new CswarmError('WORKER_TURN_LIMIT', 'orch-w1 used 40/40 turns')
      },
      () => {
        throw new CswarmError('ACTIVITY_TOKEN_BUDGET', 'orch-w1-cont spent its tokens')
      },
      () => {
        throw new CswarmError('PLAN_CHECK_FAILED', 'T1 refused')
      },
    ])
    const result = await planner.run()
    expect(result.status).toBe('NEEDS_USER')
    expect(planner.seen.map(ctx => ctx.resumes)).toEqual([undefined, 'EXHAUSTED', 'EXHAUSTED'])
  })
})

describe('K failed planning attempts park the batch, never the milestone', () => {
  it(`a batch that never plans is NEEDS_USER after ${PLANNER_MAX_ATTEMPTS} attempts with its reasons, and the batches after it are planned`, async () => {
    const root = tempDir()
    const attempts = new Map<string, number>()
    const planned = await planBatches<string>(['B1', 'B2', 'B3'], batch =>
      runPlannerActivity<string>({
        key: `${batch}:plan`,
        checkpoint: () => readPlanCheckpoint(root, MISSION_ID),
        attempt: async ctx => {
          attempts.set(batch, ctx.attempt)
          if (batch !== 'B2') return { kind: 'PLANNED' }
          return ctx.attempt % 2 === 1 ? { kind: 'REFUSED', reasons: [`PLAN_CHECK_MISSING_SEAM: B2-T${ctx.attempt}`] } : { kind: 'EXHAUSTED', limit: 'TURNS', reasons: [] }
        },
        run: { clock },
      }),
    )
    expect(planned.outcomes.map(item => [item.batch, item.status, item.batch_status, item.attempts])).toEqual([
      ['B1', 'PLANNED', 'AWAITING_APPROVAL', 1],
      ['B2', 'NEEDS_USER', 'NEEDS_USER', PLANNER_MAX_ATTEMPTS],
      ['B3', 'PLANNED', 'AWAITING_APPROVAL', 1],
    ])
    expect(planned.not_started).toEqual([])
    expect(attempts.get('B2')).toBe(PLANNER_MAX_ATTEMPTS)
    const parked = planned.outcomes[1]
    expect(parked?.status === 'NEEDS_USER' ? parked.code : undefined).toBe('PLAN_NEEDS_USER')
    expectNames((parked?.status === 'NEEDS_USER' ? parked.reasons : []).join('\n'), 'B2-T1', 'B2-T3', 'PLAN_CHECK_MISSING_SEAM')
  })

  /** B1..B3 planned in turn; B2's every attempt throws `fault`. */
  async function plannedWithB2Throwing(fault: () => Error) {
    const root = tempDir()
    const attempts = new Map<string, number>()
    const planned = await planBatches<string>(['B1', 'B2', 'B3'], batch =>
      runPlannerActivity<string>({
        key: `${batch}:plan`,
        checkpoint: () => readPlanCheckpoint(root, MISSION_ID),
        attempt: async ctx => {
          attempts.set(batch, ctx.attempt)
          if (batch === 'B2') throw fault()
          return { kind: 'PLANNED' }
        },
        run: { clock },
      }),
    )
    return { planned, attempts, rows: planned.outcomes.map(item => [item.batch, item.status, item.attempts]) }
  }

  it('a TRANSIENT failure whose retries are spent counts as an attempt: B2 is NEEDS_USER after K, B3 still plans', async () => {
    const { planned, rows } = await plannedWithB2Throwing(() => new CswarmError('GH_TIMEOUT', 'gh timed out'))
    expect(rows).toEqual([['B1', 'PLANNED', 1], ['B2', 'NEEDS_USER', PLANNER_MAX_ATTEMPTS], ['B3', 'PLANNED', 1]])
    expect(planned.not_started).toEqual([])
  })

  it('a PREREQUISITE failure parks B2 NEEDS_USER after one attempt with its reason, and B3 plans', async () => {
    const { planned, attempts, rows } = await plannedWithB2Throwing(() => new CswarmError('MISSION_HASH_MISMATCH', 'the plan changed after approval'))
    expect(rows).toEqual([['B1', 'PLANNED', 1], ['B2', 'NEEDS_USER', 1], ['B3', 'PLANNED', 1]])
    expect(attempts.get('B2')).toBe(1)
    const parked = planned.outcomes[1]
    expectNames((parked?.status === 'NEEDS_USER' ? parked.reasons : []).join('\n'), 'MISSION_HASH_MISMATCH')
  })

  it('a usage window pauses planning with its reset time; the batches after it wait, never FAILED', async () => {
    const { planned, rows } = await plannedWithB2Throwing(() => new CswarmError('RATE_LIMITED', 'Claude AI usage limit reached|1760000000'))
    expect(rows).toEqual([['B1', 'PLANNED', 1], ['B2', 'PAUSED', 1]])
    const paused = planned.outcomes[1]
    expect(paused?.status === 'PAUSED' ? [paused.code, paused.reset_at] : undefined).toEqual(['RATE_LIMITED', '2025-10-09T08:53:20.000Z'])
    expect(planned.not_started).toEqual(['B3'])
  })

  it('an INVARIANT failure still stops the batches after it', async () => {
    const { planned, rows } = await plannedWithB2Throwing(() => new CswarmError('INVARIANT', 'tampered'))
    expect(rows).toEqual([['B1', 'PLANNED', 1], ['B2', 'FAILED', 1]])
    expect(planned.not_started).toEqual(['B3'])
  })

  it('a STOPPED batch (an abort, a hard cap) stops the batches after it', async () => {
    const planned = await planBatches<string>(['B1', 'B2', 'B3'], async batch => (batch === 'B2' ? { status: 'STOPPED', attempts: 1, stop: 'ABORTED' } : { status: 'PLANNED', attempts: 1 }))
    expect([planned.outcomes.map(item => item.batch), planned.not_started]).toEqual([['B1', 'B2'], ['B3']])
  })
})

describe('a MUST_SPLIT revokes the task\'s earlier receipt in the checkpoint', () => {
  it('foldPlanReceipts drops a revoked receipt until the task is admitted again, and keeps only the owner\'s', () => {
    const root = tempDir()
    receipt(root, 'T1', 'orch-w1')
    receipt(root, 'T2', 'orch-w1')
    receipt(root, 'T9', 'orch-w2')
    revokePlanReceipts(root, MISSION_ID, 'run-1', { task_id: 'T1', agent_run_id: 'orch-w1', reason: 'MUST_SPLIT: T1' })
    expect(ids(readPlanCheckpoint(root, MISSION_ID, run => run.startsWith('orch-w1')))).toEqual(['T2'])
    receipt(root, 'T1', 'orch-w1-cont')
    expect(ids(readPlanCheckpoint(root, MISSION_ID))).toEqual(['T2', 'T9', 'T1'])
    expect(foldPlanReceipts([])).toEqual([])
    expect(readPlanCheckpoint(join(root, 'absent'), MISSION_ID)).toEqual([])
  })

  it('the engine revokes a receipt its planner admitted and then measured MUST_SPLIT', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/big.ts': textOfBytes(100_000), 'src/a.ts': 'export const a = 0\n' })
    const t1 = cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })
    const verdicts: string[] = []
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        const tools = req.orchestrator!
        verdicts.push(((await tools.measureTask({ ...t1 })) as { verdict: string }).verdict)
        verdicts.push(((await tools.measureTask({ ...t1, read_only_refs: ['src/big.ts'] })) as { verdict: string }).verdict)
        return planVia(req, [t1])
      },
    })
    const { result } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('DONE')
    expect(verdicts).toEqual(['ADMIT', 'MUST_SPLIT'])
    // T1 was admitted, revoked by the MUST_SPLIT, then admitted again by planVia.
    const kinds = [...readEventLog(join(repo.root, '.swarm', 'plan-receipts', MISSION_ID))].map(event => event.kind)
    expect(kinds).toEqual(['PLAN_RECEIPT', 'PLAN_RECEIPT_REVOKED', 'PLAN_RECEIPT'])
  })

  // #232 review: an unwritable receipt log is SYSTEMIC, so planning parks NEEDS_USER at once (no third
  // session); the --rerun-failed of that stop is offered the receipt, as the log still has it.
  it('a revoke that cannot be written parks planning NEEDS_USER at once and leaves the receipt offered to the re-run, as the log still has it', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/big.ts': textOfBytes(100_000), 'src/a.ts': 'export const a = 0\n' })
    const t1 = cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })
    const logDir = join(repo.root, '.swarm', 'plan-receipts', MISSION_ID)
    const setMode = (mode: number): void => {
      for (const name of readdirSync(logDir)) chmodSync(join(logDir, name), mode)
    }
    let refusal = ''
    let offered: string[] = []
    const transport = new ScriptedTransport({
      orchestrator: async (req, nth) => {
        const tools = req.orchestrator!
        if (nth === 1) {
          // orch-w1 admits T1 and hands it to its continuation in the checkpoint.
          const measured = (await tools.measureTask({ ...t1 })) as { receipt_hash: string }
          return { outcome: 'SOFT_CAPPED', admitted: [{ ...t1, receipt_hash: measured.receipt_hash }], packet: { status: 'CHECKPOINT', decisions: [], next: 'check T1' } }
        }
        if (nth === 2) {
          setMode(0o400)
          try {
            await tools.measureTask({ ...t1, read_only_refs: ['src/big.ts'] })
          } catch (error) {
            refusal = String((error as { code?: unknown }).code)
          } finally {
            setMode(0o600)
          }
          return { outcome: 'SOFT_CAPPED', packet: { status: 'CHECKPOINT', decisions: [], next: 'submit T1' } }
        }
        offered = (tools.admitted ?? []).map(item => String(item.task_id))
        return planVia(req, [t1])
      },
    })
    const { result } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect([result.status, result.reason?.split(': ')[0]]).toEqual(['NEEDS_USER', 'PLAN_NEEDS_USER'])
    expect(refusal).toBe('PLAN_RECEIPT_WRITE_FAILED')
    expect(transport.ids().filter(id => id.startsWith('orch-'))).toEqual(['orch-w1', 'orch-w1-cont'])
    expect([...readEventLog(logDir)].map(event => event.kind)).toEqual(['PLAN_RECEIPT'])
    const rerun = await engineFor(repo, transport, []).resume()
    expect(rerun.status).toBe('DONE')
    expect(transport.ids().filter(id => id.startsWith('orch-'))).toEqual(['orch-w1', 'orch-w1-cont', 'orch-w1-rerun1'])
    expect(offered).toEqual(['T1'])
    expect([...readEventLog(logDir)].map(event => event.kind)).toEqual(['PLAN_RECEIPT', 'PLAN_RECEIPT'])
  })
})

describe('a continuation sees the remaining tasks, completed ids, seam drift and scaffold (F24)', () => {
  const packet = (id: string): TaskPacket => ({ task_id: id, title: `task ${id}`, tier: 'sonnet', read_only_refs: [], edit_targets: [`src/${id}.ts`], depends_on: [], satisfies_outcomes: ['OC-1'], produces_proofs: [], contract: `do ${id}`, verify_cmd: 'true', receipt_hash: hashOf(id) }) as unknown as TaskPacket
  const lineOf = (prompt: string, label: string): unknown => JSON.parse(new RegExp(`^${label}: (.*)$`, 'm').exec(prompt)?.[1] ?? 'null')

  it('buildOrchestratorPrompt renders the checkpoint\'s wave re-plan and plan scaffold', () => {
    const prompt = buildOrchestratorPrompt({
      mission: missionOf(anchorOf(['OC-1'], [])) as never,
      anchor: anchorOf(['OC-1'], []),
      base_commit: 'base',
      staging_head: 'head',
      mode: {
        kind: 'CONTINUATION',
        board_decisions: [] as BoardDecision[],
        checkpoint: {
          from_agent_run_id: 'orch-w3',
          admitted: [],
          decisions: [],
          replan: { from_wave: 3, completed_task_ids: ['T1', 'T2'], remaining: [packet('T3'), packet('T4')], oversized: [], seam_drift: ['src/T3.ts exportedName drifted'], seam_reports: ['T2 reports parseFee renamed'] },
          plan_scaffold: 'LITERALS: X-Fee-Cents',
        },
      },
    }).userMessage
    expect(lineOf(prompt, 'COMPLETED_TASK_IDS')).toEqual(['T1', 'T2'])
    expect((lineOf(prompt, 'REMAINING_TASKS') as { task_id: string; receipt_hash: string }[]).map(task => [task.task_id, task.receipt_hash])).toEqual([['T3', hashOf('T3')], ['T4', hashOf('T4')]])
    expectNames(prompt, 'SEAM_DRIFT', 'exportedName', 'SEAM_REPORTS', 'parseFee', '<PLAN_SCAFFOLD>', 'X-Fee-Cents')
  })

  it('waveReplanContextOf keeps the seam drift and seam reports', () => {
    const context = waveReplanContextOf({ kind: 'WAVE_REPLAN', from_wave: 2, completed_task_ids: ['T1'], remaining: [packet('T2')], oversized: [], seam_drift: ['drift-x'], seam_reports: ['report-y'] })
    expect([context.seam_drift, context.seam_reports]).toEqual([['drift-x'], ['report-y']])
  })

  it('an initial planner that rolls over hands its plan scaffold to orch-w1-cont', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    let continuation = ''
    const transport = new ScriptedTransport({
      orchestrator: async (req, nth) => {
        if (nth === 1) {
          expectNames(req.prompt.userMessage, '<PLAN_SCAFFOLD>')
          return { outcome: 'SOFT_CAPPED', packet: { status: 'CHECKPOINT', decisions: [], next: 'measure T1' } }
        }
        continuation = req.prompt.userMessage
        return planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })])
      },
    })
    const { result } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('DONE')
    expect(transport.ids().filter(id => id.startsWith('orch-'))).toEqual(['orch-w1', 'orch-w1-cont'])
    expectNames(continuation, 'CONTINUATION', '<PLAN_SCAFFOLD>')
  })

  /** T1 grows src/big.ts, so the re-plan from wave 2 must split T2; orch-w2 rolls over to orch-w2-cont. */
  async function waveReplanRollover(measureT2: boolean) {
    const repo = repoWith({ 'src/big.ts': textOfBytes(2_000), 'src/a.ts': 'export const a = 0\n' })
    const cands = [
      cand('T1', { edit_targets: ['src/big.ts'], verify_cmd: 'test -s src/big.ts', produces_proofs: ['PR-1'] }),
      cand('T2', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts'], depends_on: ['T1'], satisfies_outcomes: ['OC-2'] }),
    ]
    let continuation = ''
    let offered: string[] = []
    const verdicts: string[] = []
    const transport = new ScriptedTransport({
      orchestrator: async (req, nth) => {
        if (nth === 1) return planVia(req, cands)
        if (nth === 2) {
          if (measureT2) verdicts.push(((await req.orchestrator!.measureTask({ ...cands[1]! })) as { verdict: string }).verdict)
          return { outcome: 'SOFT_CAPPED', packet: { status: 'CHECKPOINT', decisions: [], next: 'split T2' } }
        }
        continuation = req.prompt.userMessage
        offered = (req.orchestrator!.admitted ?? []).map(item => String(item.task_id))
        return planVia(req, [
          cand('T2a', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts:1-500'], satisfies_outcomes: ['OC-2'] }),
          cand('T2b', { edit_targets: ['src/c.ts'], read_only_refs: ['src/big.ts:501-1000'], satisfies_outcomes: ['OC-2'] }),
        ])
      },
      worker: req => {
        if (req.taskId === 'T1') {
          writeText(join(req.cwd, 'src/big.ts'), textOfBytes(100_000))
          return { packet: { status: 'DONE', files_changed: ['src/big.ts'], verify: { cmd: 'test -s src/big.ts', exit_code: 0, passed: true, summary: 'ok' }, notes: 'grown' } }
        }
        return doneWorker(req)
      },
    })
    const { result, board } = await runMission(repo, missionOf(anchorOf(['OC-1', 'OC-2'], [])), transport)
    const kinds = [...readEventLog(join(repo.root, '.swarm', 'plan-receipts', MISSION_ID))].map(event => event.kind)
    return { result, board, transport, continuation, offered, verdicts, kinds }
  }

  it('a wave re-plan that rolls over hands its remaining tasks and completed ids to orch-w2-cont', { timeout: SLOW }, async () => {
    const { result, board, transport, continuation } = await waveReplanRollover(false)
    expect(result.status).toBe('DONE')
    expect(transport.ids().filter(id => id.startsWith('orch-'))).toEqual(['orch-w1', 'orch-w2', 'orch-w2-cont'])
    expect(lineOf(continuation, 'REPLAN_FROM_WAVE')).toBe(2)
    expect(lineOf(continuation, 'COMPLETED_TASK_IDS')).toEqual(['T1'])
    expect((lineOf(continuation, 'REMAINING_TASKS') as { task_id: string }[]).map(task => task.task_id)).toEqual(['T2'])
    expect(board.waves[1]?.task_ids.sort()).toEqual(['T2a', 'T2b'])
  })

  it('a wave re-plan that measures a remaining task MUST_SPLIT writes no revoke and stops offering it by reference', { timeout: SLOW }, async () => {
    const { result, continuation, offered, verdicts, kinds } = await waveReplanRollover(true)
    expect(result.status).toBe('DONE')
    expect(verdicts).toEqual(['MUST_SPLIT'])
    // orch-w2 wrote no receipt for T2, so nothing is revoked; orch-w1's receipts stand in the log.
    expect(kinds.filter(kind => kind === 'PLAN_RECEIPT_REVOKED')).toEqual([])
    expect(offered).toEqual([])
    expect((lineOf(continuation, 'ADMITTED_RECEIPTS') as { task_id: string }[]).map(row => row.task_id)).toEqual([])
    expect((lineOf(continuation, 'REMAINING_TASKS') as { task_id: string }[]).map(task => task.task_id)).toEqual(['T2'])
  })
})
