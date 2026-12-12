// The live seam mission (LIVE-P3-R4) replay shared by the FIX-LIVE-4b / 4c specs: its board mission
// and task packets, the seam-live repo files at 11b4430 and T1's verbatim diff
// (spec/fixtures/fix-live-4b-seam-live.json).

import { execFileSync } from 'node:child_process'
import { readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

import type { MissionPacket, TaskPacket } from '../shared/schemas'
import { proofLedgerPath } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import type { AgentTransportRequest } from '../supervisor/transport'
import { ScriptedTransport, planVia, runMission, writeText } from './engine-fixtures'
import type { Handler, Partial_, Run } from './engine-fixtures'
import { PLUGIN_ROOT, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

export type Fixture = { mission: MissionPacket; packets: Record<string, unknown>[]; base_files: Record<string, string>; t1_diff: string }
export const LIVE = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'spec', 'fixtures', 'fix-live-4b-seam-live.json'), 'utf8')) as Fixture

export const ledgerOf = (root: string): ProofLedger => JSON.parse(readFileSync(proofLedgerPath(root), 'utf8')) as ProofLedger
export const decisionsOf = (run: Run): string[] => run.board.decisions.map(item => item.decision)

/** The seam-live repo at 11b4430; node_modules (typescript, @types/node) from the plugin. */
export function liveRepo(): TempRepo {
  const repo = tempRepo({ commit: false })
  for (const [path, text] of Object.entries(LIVE.base_files)) repo.write(path, text)
  symlinkSync(join(PLUGIN_ROOT, 'node_modules'), join(repo.root, 'node_modules'))
  repo.commit('live base')
  return repo
}

export const packetDone = (req: AgentTransportRequest, files: readonly string[]): Partial_ => {
  const task = req.task as TaskPacket
  return { packet: { status: 'DONE', files_changed: [...files], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}
/** T1's verbatim worker diff (its ledger hunk was the gate's own `verify run`, not the worker's). */
export function applyT1(req: AgentTransportRequest): Partial_ {
  execFileSync('git', ['apply', '--exclude=verify/ledger.tsv', '-'], { cwd: req.cwd, input: LIVE.t1_diff })
  return packetDone(req, ['src/quota.ts', 'test/quota.test.ts', 'verify/models/quota.model.mjs'])
}
/** T2 conforming to its contract verbatim. */
export const DISPATCH = `import { checkQuota } from './quota.ts'

export type Dispatch = { status: 'sent' | 'throttled'; used: number; remaining: number }

// Sends one request if the tenant has quota left; never lets \`used\` exceed \`limit\`.
export function dispatch(used: number, limit: number): Dispatch {
  const r = checkQuota(used, limit)
  if (r.allowed) return { status: 'sent', used: used + 1, remaining: r.remaining - 1 }
  return { status: 'throttled', used, remaining: 0 }
}
`
export const DISPATCH_TEST = `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dispatch } from '../src/dispatcher.ts'

test('sends and counts', () => assert.deepEqual(dispatch(0, 2), { status: 'sent', used: 1, remaining: 1 }))
test('sends the last', () => assert.deepEqual(dispatch(1, 2), { status: 'sent', used: 2, remaining: 0 }))
test('throttles at the limit', () => assert.deepEqual(dispatch(2, 2), { status: 'throttled', used: 2, remaining: 0 }))
test('throttles bad input', () => assert.deepEqual(dispatch(-1, 2), { status: 'throttled', used: -1, remaining: 0 }))
`
export function applyT2(req: AgentTransportRequest): Partial_ {
  writeText(join(req.cwd, 'src/dispatcher.ts'), DISPATCH)
  writeText(join(req.cwd, 'test/dispatcher.test.ts'), DISPATCH_TEST)
  return packetDone(req, ['src/dispatcher.ts', 'test/dispatcher.test.ts'])
}

/** T1's quota.ts with the redundant `|| limit < 0` gone (its `<` -> `<=` mutant was equivalent: no test or model can kill it). */
export const QUOTA_CLEAN = `// Per-tenant request quota. Pure: callers pass usage in, get a decision out.
export type QuotaCheck = { allowed: boolean; remaining: number }

export function checkQuota(used: number, limit: number): QuotaCheck {
  if (!Number.isInteger(used) || !Number.isInteger(limit) || used < 0) {
    return { allowed: false, remaining: 0 }
  }
  return { allowed: used < limit, remaining: Math.max(0, limit - used) }
}
`
/** The model strengthened: invalid and boundary initial states, and `remaining` checked by both actions. */
export const MODEL_STRONG = `let q, d
const valid = s => Number.isInteger(s.used) && Number.isInteger(s.limit) && s.used >= 0 && s.limit >= 0
const left = s => (valid(s) ? Math.max(0, s.limit - s.used) : 0)
export const quotaModel = {
  name: 'quota',
  targetExports: [{ modulePath: 'src/quota.ts', symbols: ['checkQuota'] }, { modulePath: 'src/dispatcher.ts', symbols: ['dispatch'] }],
  bind(x) { q = x['src/quota.ts']; d = x['src/dispatcher.ts'] },
  initialStates: [
    { used: 0, limit: 2, last: null, rem: null },
    { used: 0, limit: 0, last: null, rem: null },
    { used: -1, limit: 2, last: null, rem: null },
    { used: 0.5, limit: 2, last: null, rem: null },
    { used: 0, limit: 2.5, last: null, rem: null },
  ],
  actions: {
    send: {
      inputs: [1],
      allowTotalPrecondition: true,
      precondition: s => s.used <= s.limit,
      step: s => { const r = d.dispatch(s.used, s.limit); return { used: r.used, limit: s.limit, last: r.status, rem: r.remaining } },
      postcondition: (before, _i, after) => (valid(before) && before.used < before.limit
        ? after.last === 'sent' && after.used === before.used + 1 && after.rem === left(before) - 1
        : after.last === 'throttled' && after.used === before.used && after.rem === 0),
    },
    probe: {
      inputs: [0],
      allowTotalPrecondition: true,
      precondition: s => s.used <= s.limit,
      step: s => { const r = q.checkQuota(s.used, s.limit); return { ...s, last: r.allowed ? 'open' : 'closed', rem: r.remaining } },
      postcondition: (before, _i, after) => (after.last === 'open') === (valid(before) && before.used < before.limit) && after.rem === left(before),
    },
  },
  invariants: { 'never-over-limit': s => s.used <= s.limit },
  liveness: { 'reaches-throttle': { isGoal: s => s.last === 'throttled' } },
}
`
export type Repair = (req: AgentTransportRequest) => Partial_
/** The simulated gate repair: drop the redundant guard and strengthen the model's initial states. */
export const repairGood: Repair = req => {
  writeText(join(req.cwd, 'src/quota.ts'), QUOTA_CLEAN)
  writeText(join(req.cwd, 'verify/models/quota.model.mjs'), MODEL_STRONG)
  return packetDone(req, ['src/quota.ts', 'verify/models/quota.model.mjs'])
}
/** A repair that only adds a test. */
export const repairTestOnly: Repair = req => {
  const path = join(req.cwd, 'test/dispatcher.test.ts')
  writeText(path, `${readFileSync(path, 'utf8')}test('throttles a fraction', () => assert.deepEqual(dispatch(0.5, 2), { status: 'throttled', used: 0.5, remaining: 0 }))\n`)
  return packetDone(req, ['test/dispatcher.test.ts'])
}
/** A repair that drops the guard but leaves the model weak. */
export const repairNoModel: Repair = req => {
  writeText(join(req.cwd, 'src/quota.ts'), QUOTA_CLEAN)
  return packetDone(req, ['src/quota.ts'])
}
/** A repair that only strengthens the model (a verify output): T1's redundant guard keeps an equivalent mutant alive. */
export const repairModelOnly: Repair = req => {
  writeText(join(req.cwd, 'verify/models/quota.model.mjs'), MODEL_STRONG)
  return packetDone(req, ['verify/models/quota.model.mjs'])
}
export const noChange = (req: AgentTransportRequest): Partial_ => packetDone(req, [])

export type Plan = { packets?: Record<string, unknown>[]; t1?: (req: AgentTransportRequest) => Partial_; t2?: (req: AgentTransportRequest) => Partial_; t3?: (req: AgentTransportRequest) => Partial_; repair?: Repair; repairT3?: Repair; reviewer?: Handler; fix?: (req: AgentTransportRequest) => Partial_ }
export async function replay(plan: Plan = {}): Promise<{ repo: TempRepo; run: Run; transport: ScriptedTransport }> {
  const repo = liveRepo()
  const packets = plan.packets ?? LIVE.packets
  const transport = new ScriptedTransport({
    orchestrator: req => planVia(req, (req.agentRunId.endsWith('-replan') ? packets.filter(c => c.task_id === 'T2') : packets) as never),
    ...(plan.reviewer === undefined ? {} : { reviewer: plan.reviewer }),
    worker: req => {
      if (req.agentRunId.includes('fix-')) return (plan.fix ?? noChange)(req)
      const gatefix = req.agentRunId.endsWith('-gatefix')
      if (req.agentRunId.includes('T1')) return gatefix ? noChange(req) : (plan.t1 ?? applyT1)(req)
      if (req.agentRunId.includes('T3')) return gatefix ? (plan.repairT3 ?? noChange)(req) : (plan.t3 ?? (r => packetDone(r, [])))(req)
      return gatefix ? (plan.repair ?? noChange)(req) : (plan.t2 ?? applyT2)(req)
    },
  })
  const run = await runMission(repo, LIVE.mission, transport)
  return { repo, run, transport }
}
export const stagingFile = (run: Run, repo: TempRepo, path: string): string => execFileSync('git', ['show', `${run.board.staging_branch}:${path}`], { cwd: repo.root }).toString('utf8')
