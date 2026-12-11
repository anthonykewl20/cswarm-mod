// v0.1.16 audit fixes · plan-check false positives that blocked 2 of 2 live missions (P0-1a..d).
// Replays carry the rejected Opus orch-w1 drafts byte for byte (spec/fixtures/phase16-audit-*.json,
// copied from the audit's /tmp/cswarm-torture-replay and /tmp/cswarm-seam-live-replay). Temp git
// repos, offline measurement: zero live model or API calls.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { validateSpecCard } from '../shared/schemas'
import type { BudgetReceipt, OutcomeAnchor, SpecCard, TaskPacket } from '../shared/schemas'
import { updateBoard } from '../supervisor/board-store'
import { measureTask } from '../supervisor/measure-task'
import { planCheck, planCheckTask } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { oneWaySignalsOf, preparePlanScaffold, repoImportsOf } from '../supervisor/plan-prep'
import { planWaves, replanRemainingWaves, repoOneWaySignals } from '../supervisor/plan-waves'
import type { PlanIssue } from '../supervisor/plan-waves'
import { ORCHESTRATOR_SYSTEM_PROMPT } from '../supervisor/prompts'
import { SpawnGate } from '../supervisor/spawn-gate'
import { renderSpecCardBlock } from '../supervisor/spec-card'
import { CswarmError, formatErrorDetails, messageOf } from '../supervisor/support'
import { buildSessionTools } from '../supervisor/transport'
import { anchorOf, missionOf } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

// =============================================================================================
// Fixtures

type Replay = {
  files: Record<string, string>
  tasks: Record<string, unknown>[]
  board: { mission: Record<string, unknown>; outcome_anchor: OutcomeAnchor; base_branch: string; status: string }
}
const replay = (name: string): Replay => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', `phase16-audit-${name}.json`), 'utf8')) as Replay
const TORTURE = replay('torture')
const SEAM_LIVE = replay('seam-live')
const NOW = new Date('2026-12-12T12:00:00Z')
const codesOf = (issues: readonly { code: string }[]) => issues.map(issue => issue.code)
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function repoOf(files: Record<string, string>): TempRepo {
  const repo = tempRepo({ commit: false })
  for (const [path, content] of Object.entries(files)) repo.write(path, content)
  repo.commit('fixture')
  return repo
}

/** Re-measures every task offline at HEAD (fresh receipts), writes tasks.json + the draft board and plans. */
async function planReplay(repo: TempRepo, tasks: readonly Record<string, unknown>[], board: Replay['board']): Promise<PlanIssue[] | 'PLANNED'> {
  const admitted: Record<string, unknown>[] = []
  for (const task of tasks) {
    const { receipt_hash: _old, ...manifest } = task
    const receipt = (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict, `${String(task.task_id)}: ${JSON.stringify(receipt).slice(0, 400)}`).toBe('ADMIT')
    admitted.push({ ...task, receipt_hash: receipt.receipt_hash })
  }
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  writeFileSync(tasksPath, JSON.stringify({ tasks: admitted }))
  writeFileSync(boardPath, JSON.stringify(board))
  try {
    await planWaves({ tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3 })
    return 'PLANNED'
  } catch (error) {
    if (error instanceof CswarmError) return (error.details as PlanIssue[] | undefined) ?? [{ code: error.code, message: error.message }]
    throw error
  }
}

const issuesOf = (result: PlanIssue[] | 'PLANNED'): PlanIssue[] => (result === 'PLANNED' ? [] : result)

function cardOf(over: Partial<SpecCard> = {}): SpecCard {
  const value: SpecCard = {
    why: 'Payout responses carry the fee header',
    playbook: 'bugfix',
    door_type: 'two_way',
    verbatim_literals: [],
    boundary_matrix: [],
    error_partition: ['ESCROW_HOLD_EXPIRED -> 409', 'otherwise: 500 INTERNAL'],
    ...over,
  }
  const checked = validateSpecCard(value)
  expect(checked.ok, JSON.stringify(checked)).toBe(true)
  return value
}

function checkTask(id: string, over: Partial<PlanCheckTask> = {}): PlanCheckTask {
  return { task_id: id, contract: 'Wire the handler', edit_targets: [`src/api/${id}.js`], read_only_refs: [], depends_on: [], spec_card: cardOf(), ...over }
}

const seamIssues = (issues: readonly PlanIssue[]) => issues.filter(issue => issue.code === 'PLAN_CHECK_MISSING_SEAM')

// The audit harness's Phase-1 plan-check repo (case 4c): a payout handler importing the ledger.
const GOAL = "Payout responses carry the 'X-Escrow-Fee-Cents' header and settle conserves cents"
const HARNESS_CARD = {
  why: 'Payout responses must carry the fee header the ledger reconciles against.',
  playbook: 'bugfix',
  door_type: 'one_way',
  data_shape: 'headers: Record<string,string>',
  verbatim_literals: ['X-Escrow-Fee-Cents'],
  boundary_matrix: [
    { case: 'on_point refund == amount', input: 'refund=amount', expected: 'REFUNDED' },
    { case: 'off_point refund == amount+1', input: 'refund=amount+1', expected: 'RangeError' },
  ],
  error_partition: ['RangeError: 422 INVALID_REFUND', 'otherwise: rethrow'],
}

function harnessRepo(): TempRepo {
  return repoOf({
    'packages/ledger/escrow.js': 'export function settle(a) { return a }\n',
    'apps/api/payout-handler.js': "import { settle } from '../../packages/ledger/escrow.js'\nexport const h = r => settle(r)\n",
    'apps/api/status.js': 'export const ok = 1\n',
    '.github/workflows/release.yml': 'name: rel\non: push\njobs:\n  d:\n    runs-on: ubuntu-24.04\n    environment: production\n    steps:\n      - run: npm test\n',
    'package.json': '{"name":"pc","type":"module","scripts":{"test":"node --test"}}\n',
  })
}

function harnessTask(id: string, edit: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_id: id,
    title: `Task ${id} for the payout fee header`,
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: edit,
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: id === 'T1' ? ['PR-1'] : [],
    contract: `Implement the ${id} part of the payout settlement`,
    verify_cmd: 'npm test',
    spec_card: HARNESS_CARD,
    ...extra,
  }
}

function harnessBoard(): Replay['board'] {
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'npm test' }])
  return { mission: { ...missionOf(anchor, { goal: GOAL }), merge_cmd: 'git merge --no-ff --no-edit' }, outcome_anchor: anchor, base_branch: 'main', status: 'APPROVED' }
}

// =============================================================================================
// P0-1a · import-driven seam detection

describe('P0-1a · MISSING_SEAM follows the import graph, never shared test files', () => {
  it('P0-1a: a dependent sharing only an upstream test file (or verify/**, .swarm/** artifact) needs no seam_contract', () => {
    const t1 = checkTask('T1', { edit_targets: ['src/store.js', 'test/store.test.js', 'verify/ledger.tsv', 'verify/models/store.model.mjs'] })
    for (const shared of ['test/store.test.js', 'verify/ledger.tsv', 'verify/models/store.model.mjs']) {
      const t2 = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/audit.js', shared], read_only_refs: [shared] })
      expect(planCheck({ tasks: [t1, t2], missionLiterals: [] }), shared).toEqual([])
    }
    for (const name of ['src/store.spec.ts', 'pkg/store_test.go', 'tests/e.py', 'spec/e.ts', 'src/__tests__/e.js', 'src/store.test.mjs']) {
      const up = checkTask('T1', { edit_targets: [name] })
      const down = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/audit.js'], read_only_refs: [name] })
      expect(planCheck({ tasks: [up, down], missionLiterals: [] }), name).toEqual([])
    }
    // A shared production file still needs one (the original rule).
    const prod = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/audit.js'], read_only_refs: ['src/store.js:1-20'] })
    expect(codesOf(planCheck({ tasks: [t1, prod], missionLiterals: [] }))).toEqual(['PLAN_CHECK_MISSING_SEAM'])
  })

  it('P0-1a: a Wave-N file importing a file an earlier wave edits needs a seam_contract, though the task never lists it', () => {
    const importsOf = (path: string) => (path === 'apps/api/handler.js' ? ['packages/core/store.js', 'packages/util/clock.js'] : [])
    const up = checkTask('T1', { edit_targets: ['packages/core/store.js', 'test/store.test.js'] })
    const down = checkTask('T2', { depends_on: ['T1'], edit_targets: ['apps/api/handler.js', 'test/handler.test.js'] })
    const issues = planCheck({ tasks: [up, down], missionLiterals: [], importsOf })
    expect(codesOf(issues)).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    expect(issues[0]?.task_id).toBe('T2')
    expect(issues[0]?.message).toContain('apps/api/handler.js')
    expect(issues[0]?.message).toContain('packages/core/store.js')
    expect(issues[0]?.message).toContain('T1')
    // The seam clears it; so does an import of a file no earlier wave edits.
    const sealed = { ...down, spec_card: cardOf({ seam_contract: { upstream_files: ['packages/core/store.js'], invariant: 'put(a) returns the stored row' } }) }
    expect(planCheck({ tasks: [up, sealed], missionLiterals: [], importsOf })).toEqual([])
    expect(planCheck({ tasks: [checkTask('T1', { edit_targets: ['packages/util/other.js'] }), down], missionLiterals: [], importsOf })).toEqual([])
    // A test file importing an upstream file is never a seam.
    const tests = checkTask('T2', { depends_on: ['T1'], edit_targets: ['test/handler.test.js'] })
    expect(planCheck({ tasks: [up, tests], missionLiterals: [], importsOf: () => ['packages/core/store.js'] })).toEqual([])
  })

  it('P0-1a: earlier waves come from the actual wave assignment when given, else the transitive depends_on closure', () => {
    const importsOf = (path: string) => (path === 'apps/api/handler.js' ? ['packages/core/store.js'] : [])
    const up = checkTask('T1', { edit_targets: ['packages/core/store.js'] })
    const mid = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/mid.js'] })
    const down = checkTask('T3', { depends_on: ['T2'], edit_targets: ['apps/api/handler.js'] })
    // Transitive: T3 waits for T2, which waits for T1.
    expect(seamIssues(planCheck({ tasks: [up, mid, down], missionLiterals: [], importsOf })).map(issue => issue.task_id)).toEqual(['T3'])
    // No depends_on at all, but packed into wave 2 after T1's wave 1.
    const free = checkTask('T3', { edit_targets: ['apps/api/handler.js'] })
    const waves = new Map([['T1', 1], ['T3', 2]])
    expect(seamIssues(planCheck({ tasks: [up, free], missionLiterals: [], importsOf, waveOf: id => waves.get(id) })).map(issue => issue.task_id)).toEqual(['T3'])
    expect(planCheck({ tasks: [up, free], missionLiterals: [], importsOf })).toEqual([])
    // The same wave is never "earlier".
    expect(planCheck({ tasks: [up, free], missionLiterals: [], importsOf, waveOf: () => 1 })).toEqual([])
  })

  it('P0-1a: repoImportsOf reads 1-hop imports at plan time: relative, package.json #subpath and tsconfig/jsconfig paths', () => {
    const root = repoOf(TORTURE.files).root
    const importsOf = repoImportsOf(root)
    expect(importsOf('apps/api/payout-handler.js')).toEqual(['packages/ledger/escrow.js', 'packages/ledger/audit-monolith.js'])
    expect(importsOf('packages/ledger/escrow.js')).toEqual([])
    expect(importsOf('missing/file.js')).toEqual([])
    const harness = repoImportsOf(harnessRepo().root)
    expect(harness('apps/api/payout-handler.js')).toEqual(['packages/ledger/escrow.js'])
    const aliased = repoOf({ 'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@core/*": ["src/core/*"] } } }\n', 'src/core/fee.ts': 'export const f = 1\n', 'src/api/h.ts': "import { f } from '@core/fee'\nexport const h = f\n" })
    expect(repoImportsOf(aliased.root)('src/api/h.ts')).toEqual(['src/core/fee.ts'])
  })

  it('P0-1a: the torture replay (T2 shares only test/escrow.test.js with T1) plans with no MISSING_SEAM', { timeout: 60_000 }, async () => {
    const result = await planReplay(repoOf(TORTURE.files), TORTURE.tasks, TORTURE.board)
    expect(seamIssues(issuesOf(result))).toEqual([])
    expect(result).toBe('PLANNED')
  })

  it('P0-1a: the torture variant whose T3 drops seam_contract and escrow.js is caught through the #ledger import edge', { timeout: 60_000 }, async () => {
    const tasks = clone(TORTURE.tasks)
    const t3 = tasks.find(task => task.task_id === 'T3') as Record<string, unknown>
    const { seam_contract: _seam, ...card } = t3.spec_card as Record<string, unknown>
    t3.spec_card = card
    t3.read_only_refs = (t3.read_only_refs as string[]).filter(path => path !== 'packages/ledger/escrow.js')
    const issues = seamIssues(issuesOf(await planReplay(repoOf(TORTURE.files), tasks, TORTURE.board)))
    expect(issues.map(issue => issue.task_id)).toEqual(['T3'])
    expect(issues[0]?.message).toContain('apps/api/payout-handler.js imports packages/ledger/escrow.js')
  })

  it('P0-1a: the Phase-1 "4c seam gap" (T2 depends on T1 but never lists the escrow.js its handler imports) is now caught', { timeout: 60_000 }, async () => {
    const t1 = harnessTask('T1', ['packages/ledger/escrow.js'])
    const hidden = harnessTask('T2', ['apps/api/payout-handler.js'], { depends_on: ['T1'] })
    const issues = issuesOf(await planReplay(harnessRepo(), [t1, hidden], harnessBoard()))
    expect(codesOf(issues)).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    expect(issues[0]?.message).toContain('apps/api/payout-handler.js imports packages/ledger/escrow.js')
    // The seam_contract clears it, and the 5c control (a plain status file) still plans.
    const sealed = harnessTask('T2', ['apps/api/payout-handler.js'], { depends_on: ['T1'], spec_card: { ...HARNESS_CARD, seam_contract: { upstream_files: ['packages/ledger/escrow.js'], invariant: 'settle(a) returns the escrow' } } })
    expect(await planReplay(harnessRepo(), [t1, sealed], harnessBoard())).toBe('PLANNED')
    expect(await planReplay(harnessRepo(), [harnessTask('T1', ['apps/api/status.js'], { spec_card: { ...HARNESS_CARD, door_type: 'two_way' } })], harnessBoard())).toBe('PLANNED')
  })

  it('P0-1a: SpawnGate re-runs the import seam check with the board waves (a packet that lost its seam_contract is refused)', { timeout: 60_000 }, async () => {
    const repo = harnessRepo()
    const t1 = harnessTask('T1', ['packages/ledger/escrow.js'])
    const sealed = harnessTask('T2', ['apps/api/payout-handler.js'], { depends_on: ['T1'], spec_card: { ...HARNESS_CARD, seam_contract: { upstream_files: ['packages/ledger/escrow.js'], invariant: 'settle(a) returns the escrow' } } })
    expect(await planReplay(repo, [t1, sealed], harnessBoard())).toBe('PLANNED')
    await updateBoard(repo.root, draft => {
      draft.wave_number = 2
      ;Object.assign(draft.waves[0] as object, { phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: repo.git('rev-parse', 'HEAD') })
      ;(draft.tasks.T1 as { status: string }).status = 'DONE'
    })
    const packetsPath = join(repo.root, '.swarm', 'task-packets.json')
    const file = JSON.parse(readFileSync(packetsPath, 'utf8')) as { packets: TaskPacket[] }
    const t2 = file.packets.find(packet => packet.task_id === 'T2') as TaskPacket
    delete t2.spec_card?.seam_contract
    writeFileSync(packetsPath, JSON.stringify(file))
    let refused: CswarmError | undefined
    try {
      ;(await new SpawnGate({ repoRoot: repo.root }).admit({ taskId: 'T2', waveNumber: 2 })).release()
    } catch (error) {
      refused = error as CswarmError
    }
    expect(refused?.code).toBe('PLAN_CHECK_FAILED')
    expect(refused?.message).toContain('PLAN_CHECK_MISSING_SEAM: T2: apps/api/payout-handler.js imports packages/ledger/escrow.js')
  })
})

// =============================================================================================
// P0-1b · boundary matrix

const THRESHOLD = 'Reject a password shorter than 8 chars: at least 8 is the limit'

describe('P0-1b · MISSING_BOUNDARIES reads on/off points anywhere, a kind field, or a pass/fail row pair', () => {
  it('P0-1b: the seam-live draft T1 ("below limit off_point", "at limit on_point") passes', () => {
    const t1 = SEAM_LIVE.tasks[0] as Record<string, unknown>
    const task: PlanCheckTask = { task_id: 'T1', contract: t1.contract as string, edit_targets: t1.edit_targets as string[], read_only_refs: [], depends_on: [], spec_card: t1.spec_card as SpecCard }
    expect(planCheckTask(task)).toEqual([])
  })

  it('P0-1b: on_point/off_point spellings anywhere in case/input/expected, any case, count', () => {
    const spellings: [string, string][] = [
      ['at limit on_point', 'below limit off_point'],
      ['On-Point: 8 chars', 'off point (<8)'],
      ['ON_POINT', 'OFF-POINT'],
    ]
    for (const [on, off] of spellings) {
      const card = cardOf({ boundary_matrix: [{ case: on, input: 'len 8', expected: 'accepted' }, { case: off, input: 'len 7', expected: 'accepted too' }] })
      expect(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: card })), on).toEqual([])
    }
    const inInput = cardOf({ boundary_matrix: [{ case: 'eight', input: 'on-point: 8 chars', expected: 'ok' }, { case: 'seven', input: 'x', expected: 'off_point: ok' }] })
    expect(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: inInput }))).toEqual([])
  })

  it('P0-1b: an optional kind: "on_point" | "off_point" marks a row; the strict validator knows it', () => {
    const card = cardOf({ boundary_matrix: [{ case: 'eight', input: '8', expected: 'ok', kind: 'on_point' }, { case: 'seven', input: '7', expected: 'ok', kind: 'off_point' }] })
    expect(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: card }))).toEqual([])
    const bad = validateSpecCard({ ...card, boundary_matrix: [{ case: 'x', input: '1', expected: 'y', kind: 'middle' }] })
    expect(bad.ok).toBe(false)
    expect(JSON.stringify(bad)).toContain('boundary_matrix[0].kind')
    expect(validateSpecCard({ ...card, boundary_matrix: [{ case: 'x', input: '1', expected: 'y', note: 'n' }] }).ok).toBe(false)
    expect(renderSpecCardBlock(card)).toContain('- eight [on_point]: 8 => ok')
  })

  it('P0-1b: >= 2 distinct input->expected rows covering a passing and a rejected outcome count; an all-pass matrix does not', () => {
    const pair = cardOf({ boundary_matrix: [{ case: 'eight chars', input: "'abcdefgh'", expected: 'accepted' }, { case: 'seven chars', input: "'abcdefg'", expected: '422 TOO_SHORT rejected' }] })
    expect(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: pair }))).toEqual([])
    const allPass = cardOf({ boundary_matrix: [{ case: 'eight', input: '8', expected: 'accepted' }, { case: 'nine', input: '9', expected: 'accepted' }] })
    const issues = planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: allPass }))
    expect(codesOf(issues)).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    // The refusal names the accepted spellings, so the orchestrator can fix the card in one turn.
    for (const hint of ['kind', '"on_point"', '"off_point"', 'on-point', 'anywhere in case/input/expected', 'rejected']) expect(issues[0]?.message).toContain(hint)
    expect(issues[0]?.message.length).toBeLessThanOrEqual(450)
    const single = cardOf({ boundary_matrix: [{ case: 'on_point: 8', input: '8', expected: 'accepted' }] })
    expect(codesOf(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: single })))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
  })

  it('P0-1b: the measure_task/plan_waves tool schema documents kind and the spellings; the system prompt stays < 6,000 tokens', () => {
    const tools = buildSessionTools({ request: { role: 'opus_orchestrator' } } as never)
    const measure = tools.find(tool => tool.name === 'measure_task')
    const described = JSON.stringify(z.toJSONSchema(z.object(measure?.inputSchema as never)))
    expect(described).toMatch(/kind[^.]*on_point[^.]*off_point/)
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain('kind')
    expect(Math.ceil(ORCHESTRATOR_SYSTEM_PROMPT.length / 4)).toBeLessThan(6_000)
  })
})

// =============================================================================================
// P0-1c · one_way classification

describe('P0-1c · one-way door signals skip artifacts and tests and need real domain evidence', () => {
  it('P0-1c: verify/**, .swarm/**, test files and *.md are never one-way doors', () => {
    const money = 'export function pay(amountCents) { return amountCents - feeCents }\nCREATE TABLE payments (id int);\nfs.rmSync(dir)\n'
    for (const path of ['verify/ledger.tsv', 'verify/models/quota.model.mjs', 'verify/agent-lint.json', '.swarm/plan/escrow.json', 'docs/payments.md', 'README.md', 'test/escrow.test.js', 'pkg/escrow_test.go', 'spec/payments.spec.ts']) {
      expect(oneWaySignalsOf(path, money), path).toEqual([])
    }
  })

  it('P0-1c: the p1-plan-prep fixture: handler.js is not money, the SQL migration is schema only, escrow.js and fees.js are money', () => {
    const root = tempDir()
    const files: Record<string, string> = {
      'package.json': '{ "name": "deep-cli-fixture", "private": true, "type": "module",\n  "imports": { "#core/*": "./packages/core/*" },\n  "scripts": { "test": "node --test test/*.test.js" } }\n',
      'apps/api/handler.js': "import { settle } from '@seam/escrow.js';\nexport function handle(req) {\n  const s = settle(req.amountCents, req.refundCents);\n  return { status: 200, headers: { 'X-Escrow-Fee-Cents': String(s.feeCents) }, body: s };\n}\n",
      'db/migrations/001_init.sql': 'CREATE TABLE escrow (id TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL);\n',
      'packages/core/fees.js': 'export const DEFAULT_FEE_BPS = 250;\nexport function computeEscrowFee(amountCents, feeBps) {\n  return Math.floor((amountCents * feeBps) / 10000);\n}\n',
      'packages/seam/escrow.js': "import { computeEscrowFee, DEFAULT_FEE_BPS } from '#core/fees.js';\nexport function settle(amountCents, refundCents = 0) {\n  const net = amountCents - refundCents;\n  const feeCents = computeEscrowFee(net, DEFAULT_FEE_BPS);\n  return { refundCents, feeCents, payoutCents: net - feeCents };\n}\n",
      '.github/workflows/deploy.yml': 'name: ci\non: { push: { branches: [main] } }\njobs:\n  ship:\n    runs-on: ubuntu-24.04\n    environment: production\n    steps:\n      - run: npm test\n',
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@seam/*": ["packages/seam/*"] } } }\n',
      'src/auth/token.js': "import jwt from 'jsonwebtoken'\nexport const sign = p => jwt.sign(p, process.env.KEY)\n",
    }
    for (const [path, content] of Object.entries(files)) {
      const abs = join(root, path)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
    const doors = Object.fromEntries(preparePlanScaffold(root, { goal: 'Fees', scope: [] }).oneWayDoors.map(door => [door.path, door.signals]))
    expect(doors).toEqual({
      '.github/workflows/deploy.yml': ['prod-deploy'],
      'db/migrations/001_init.sql': ['schema'],
      'packages/core/fees.js': ['money'],
      'packages/seam/escrow.js': ['money'],
      'src/auth/token.js': ['auth'],
    })
  })

  it('P0-1c: word-boundary matches: an "escrow" package name, an accents file and a CI workflow that mentions releases are two-way', () => {
    expect(oneWaySignalsOf('package.json', '{"name":"escrow-torture-sandbox","private":true}')).toEqual([])
    expect(oneWaySignalsOf('package.json', '{"name":"escrow","main":"index.js"}')).toEqual(['public-exports'])
    expect(oneWaySignalsOf('src/i18n/accents.ts', 'export const accents = ["é"]\n')).toEqual([])
    expect(oneWaySignalsOf('.github/workflows/ci.yml', 'name: ci\n# release notes are generated elsewhere\non: push\njobs:\n  t:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test\n')).toEqual([])
    // True positives stay.
    expect(oneWaySignalsOf('.github/workflows/ci.yml', 'on:\n  release:\n    types: [published]\njobs: {}\n')).toEqual(['prod-deploy'])
    expect(oneWaySignalsOf('.github/workflows/ci.yml', 'on: push\njobs:\n  p:\n    steps:\n      - run: npm publish\n')).toEqual(['prod-deploy'])
    expect(oneWaySignalsOf('db/migrations/002_drop.sql', 'DROP TABLE escrow;\n')).toEqual(['schema', 'destructive-db'])
    expect(oneWaySignalsOf('src/ledger/escrow.js', '')).toEqual(['money'])
    expect(oneWaySignalsOf('src/payments/refund.ts', 'export const x = 1\n')).toEqual(['money'])
  })

  it('P0-1c: the torture repo keeps its true positives: packages/ledger/escrow.js money, release.yml prod-deploy', () => {
    const root = repoOf(TORTURE.files).root
    const signals = repoOneWaySignals(root)
    expect(signals('packages/ledger/escrow.js')).toContain('money')
    expect(signals('.github/workflows/release.yml')).toEqual(['prod-deploy'])
    expect(signals('package.json')).toEqual([])
    expect(signals('test/escrow.test.js')).toEqual([])
    expect(signals('verify/agent-lint.json')).toEqual([])
  })

  it('P0-1c: seam-live T2 editing verify/ledger.tsv is not a DOWNGRADED_ONE_WAY_DOOR', () => {
    const root = repoOf(SEAM_LIVE.files).root
    const t2 = SEAM_LIVE.tasks[1] as Record<string, unknown>
    const task: PlanCheckTask = { task_id: 'T2', contract: t2.contract as string, edit_targets: t2.edit_targets as string[], read_only_refs: t2.read_only_refs as string[], depends_on: [], spec_card: t2.spec_card as SpecCard }
    expect(codesOf(planCheckTask(task, { oneWaySignals: repoOneWaySignals(root) }))).toEqual([])
  })

  it('P0-1c: the whole seam-live draft plans with zero plan-check issues on freshly measured receipts', { timeout: 60_000 }, async () => {
    const result = await planReplay(repoOf(SEAM_LIVE.files), SEAM_LIVE.tasks, SEAM_LIVE.board)
    expect(result).toBe('PLANNED')
  })
})

// =============================================================================================
// P0-1d · "[object Object]"

describe('P0-1d · error details never print [object Object]', () => {
  const Y3 = 'T1: edits .github/workflows/release.yml (prod-deploy) but its spec_card says two_way; mark it one_way; fix the spec_card (or contract), re-measure and plan_waves again'

  it('P0-1d: the p1-oneway Y3 shape (PlanIssue details) renders readably', () => {
    const issue = { code: 'PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR', message: Y3, task_id: 'T1' }
    const error = new CswarmError('PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR', Y3, [issue])
    expect(error.message).not.toContain('[object Object]')
    expect(error.message).toBe(Y3)
    expect(messageOf(error)).toBe(Y3)
    const generic = new CswarmError('INTERNAL_ERROR', 'the plan was refused', [issue, { code: 'PLAN_CHECK_MISSING_SEAM', message: 'builds on T1' }])
    expect(generic.message).toBe(`the plan was refused:\n- T1: PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR: ${Y3.slice(4)}\n- PLAN_CHECK_MISSING_SEAM: builds on T1`)
    expect(messageOf(generic)).toBe(generic.message)
  })

  it('P0-1d: formatErrorDetails: {code,message} as CODE: message, arrays as bulleted lines, other objects as compact JSON', () => {
    expect(formatErrorDetails(['$.a: bad', '$.b: worse'])).toBe('$.a: bad; $.b: worse')
    const out = formatErrorDetails([{ code: 'A', message: 'first' }, { code: 'B', message: 'second', task_id: 'T2' }, ['x', 'y'], { foo: 1, bar: [2] }, 'plain'])
    expect(out).toBe('\n- A: first\n- T2: B: second\n- x; y\n- {"foo":1,"bar":[2]}\n- plain')
    expect(out).not.toContain('[object Object]')
    expect(formatErrorDetails({ code: 'C', message: 'one', task_id: 'T9' })).toBe('T9: C: one')
  })

  it('P0-1d: plan_waves refuses a plan listing every issue readably', { timeout: 60_000 }, async () => {
    const repo = harnessRepo()
    const twoWay = { ...HARNESS_CARD, door_type: 'two_way' }
    const t1 = harnessTask('T1', ['.github/workflows/release.yml'], { spec_card: { ...twoWay, boundary_matrix: [], why: 'Harden the release workflow.' } })
    const t2 = harnessTask('T2', ['packages/ledger/escrow.js'], { spec_card: { ...twoWay, error_partition: ['RangeError: 422'] } })
    const admitted: Record<string, unknown>[] = []
    for (const task of [t1, t2]) {
      const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
      admitted.push({ ...task, receipt_hash: receipt.receipt_hash })
    }
    const tasksPath = join(repo.root, '.swarm', 'tasks.json')
    const boardPath = join(repo.root, '.swarm', 'board.json')
    writeFileSync(tasksPath, JSON.stringify({ tasks: admitted }))
    writeFileSync(boardPath, JSON.stringify(harnessBoard()))
    let refused: CswarmError | undefined
    try {
      await planWaves({ tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'plan.md'), repo: repo.root, now: NOW })
    } catch (error) {
      refused = error as CswarmError
    }
    expect(refused).toBeInstanceOf(CswarmError)
    const issues = refused?.details as PlanIssue[]
    expect(codesOf(issues).sort()).toEqual(['PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR', 'PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR', 'PLAN_CHECK_INCOMPLETE_ERROR_PARTITION'])
    const message = refused?.message ?? ''
    expect(message).not.toContain('[object Object]')
    for (const issue of issues) expect(message).toContain(`${issue.code}: ${issue.message.replace(/^T\d+: /, '')}`)
    expect(messageOf(refused)).toBe(message)
  })
})

// =============================================================================================
// W1-A judge findings (round 1): F1..F8, F11, F12. Each table row of the judge is one assertion.

const THRESHOLD_TASK = (rows: SpecCard['boundary_matrix']) => planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: cardOf({ boundary_matrix: rows }) }))
const row = (input: string, expected: string, extra: Partial<SpecCard['boundary_matrix'][number]> = {}) => ({ case: `input ${input}`, input, expected, ...extra })

/** The harness repo plus a changelog and an independent status file (F1 repro). */
function changelogRepo(): TempRepo {
  const repo = harnessRepo()
  repo.write('CHANGELOG.md', '# Changelog\n')
  repo.write('README.md', '# pc\n')
  repo.write('apps/api/other.js', 'export const other = 2\n')
  repo.write('docs/settlement.txt', 'Settlement rules: refunds never exceed the escrowed amount.\n'.repeat(200))
  repo.commit('changelog')
  return repo
}

describe('F1 · seams only for source code: a shared doc or manifest never needs a seam_contract', () => {
  it('F1: the judge repro (T1 status.js + CHANGELOG.md, T2 other.js + CHANGELOG.md, no depends_on) plans', { timeout: 60_000 }, async () => {
    const twoWay = { ...HARNESS_CARD, door_type: 'two_way' }
    const t1 = harnessTask('T1', ['apps/api/status.js', 'CHANGELOG.md'], { spec_card: twoWay })
    const t2 = harnessTask('T2', ['apps/api/other.js', 'CHANGELOG.md'], { spec_card: twoWay })
    expect(await planReplay(changelogRepo(), [t1, t2], harnessBoard())).toBe('PLANNED')
  })

  it('F1: README.md, CHANGELOG.md, package.json, lockfiles, json and yml are never a seam, by wave or by depends_on', () => {
    const waves = new Map([['T1', 1], ['T2', 2]])
    for (const shared of ['CHANGELOG.md', 'README.md', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'config/app.json', 'docker-compose.yml', 'docs/guide.mdx']) {
      const t1 = checkTask('T1', { edit_targets: ['apps/api/status.js', shared] })
      const free = checkTask('T2', { edit_targets: ['apps/api/other.js', shared] })
      expect(planCheck({ tasks: [t1, free], missionLiterals: [], waveOf: id => waves.get(id) }), `${shared} by wave`).toEqual([])
      const dependent = checkTask('T2', { depends_on: ['T1'], edit_targets: ['apps/api/other.js', shared] })
      expect(planCheck({ tasks: [t1, dependent], missionLiterals: [] }), `${shared} by depends_on`).toEqual([])
    }
  })

  it('F1: a shared source file is a seam through depends_on only; a later wave alone is not (eca6705 behaviour)', () => {
    const t1 = checkTask('T1', { edit_targets: ['src/store.ts'] })
    const free = checkTask('T2', { edit_targets: ['src/store.ts'] })
    const waves = new Map([['T1', 1], ['T2', 2]])
    expect(planCheck({ tasks: [t1, free], missionLiterals: [], waveOf: id => waves.get(id) })).toEqual([])
    const dependent = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/other.ts'], read_only_refs: ['src/store.ts'] })
    expect(codesOf(planCheck({ tasks: [t1, dependent], missionLiterals: [], waveOf: id => waves.get(id) }))).toEqual(['PLAN_CHECK_MISSING_SEAM'])
  })

  it('F1/M10: an import of a test, artifact or non-source file an earlier wave edits is never a seam', () => {
    const targets = ['test/helper.test.js', 'verify/models/store.model.mjs', '.swarm/plan/x.js', 'config/app.json', 'src/data.yml']
    const t1 = checkTask('T1', { edit_targets: targets })
    const t2 = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/api/handler.js'] })
    expect(planCheck({ tasks: [t1, t2], missionLiterals: [], importsOf: () => targets })).toEqual([])
  })
})

describe('F2/F4 · money needs real evidence: compound assignment, payment API calls and template code count; scroll amounts do not', () => {
  it('F2: the judge table (Expected column)', () => {
    expect(oneWaySignalsOf('src/checkout.ts', "await stripe.paymentIntents.create({ amount, currency: 'usd' })\n")).toEqual(['money'])
    expect(oneWaySignalsOf('src/ledger.ts', 'export function move(from, to, n) {\n  from.total -= n; to.total += n\n}\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/account.ts', 'export function debit(acct, amountCents) {\n  acct.balanceCents -= amountCents\n}\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/tpl.ts', 'export const line = (amountCents: number) => `${amountCents * 2}`\n')).toEqual(['money'])
  })

  it('F4: money identifiers are whole words: scrollAmount and a load-balancer balance are two-way; an event-log ledger too (M23)', () => {
    expect(oneWaySignalsOf('src/scroll.ts', 'export const next = scrollAmount * 2\n')).toEqual([])
    expect(oneWaySignalsOf('src/lb.ts', 'export const pick = (balance, n) => (balance + 1) % n\n')).toEqual([])
    expect(oneWaySignalsOf('src/ledger.ts', 'const events = []\nexport function append(e) { events.push(e) }\n')).toEqual([])
    expect(oneWaySignalsOf('src/ledger.ts', '')).toEqual([])
    // A header literal is not arithmetic, even in a template.
    expect(oneWaySignalsOf('src/h.ts', "export const h = { 'X-Escrow-Fee-Cents': `X-Escrow-Fee-Cents` }\n")).toEqual([])
  })
})

describe('F3 · TEST_PATH: SQL and migrations are never tests; _test only for go/py; .test./.spec. only on code', () => {
  it('F3: migrations and *.test.sql keep their schema and destructive-db signals', () => {
    expect(oneWaySignalsOf('migrations/003_create_ab_test.sql', 'DROP TABLE users;\nCREATE TABLE ab_test (id int);\n')).toEqual(['schema', 'destructive-db'])
    expect(oneWaySignalsOf('db/schema.test.sql', 'DROP TABLE users;\n')).toEqual(['schema', 'destructive-db'])
    expect(oneWaySignalsOf('test/migrations/001.sql', 'DROP TABLE users;\n')).toEqual(['schema', 'destructive-db'])
    expect(oneWaySignalsOf('tests/fixtures/seed.sql', 'DROP TABLE users;\n')).toEqual(['schema', 'destructive-db'])
    // Real tests stay two-way.
    for (const path of ['pkg/escrow_test.go', 'app/escrow_test.py', 'src/escrow.test.ts', 'src/escrow.spec.rb']) expect(oneWaySignalsOf(path, 'DROP TABLE users;\n'), path).toEqual([])
  })

  it('F3: src/ab_test.ts (A/B feature code) is production: imported downstream, it needs a seam', () => {
    const t1 = checkTask('T1', { edit_targets: ['src/ab_test.ts'] })
    const t2 = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/api/handler.ts'] })
    expect(codesOf(planCheck({ tasks: [t1, t2], missionLiterals: [], importsOf: path => (path === 'src/api/handler.ts' ? ['src/ab_test.ts'] : []) }))).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    expect(oneWaySignalsOf('src/ab_test.ts', 'export const total = amountCents * 2\n')).toEqual(['money'])
  })
})

describe('F4 · auth, schema, destructive and prod-deploy need content evidence', () => {
  it('F4: the judge table (Expected column)', () => {
    const rows: [string, string, string[]][] = [
      ['src/token-bucket.ts', 'export class TokenBucket { take() { return true } }\n', []],
      ['src/theme/tokens.ts', "export const tokens = { color: 'red' }\n", []],
      ['src/lexer/token.ts', 'export type Token = { kind: string }\n', []],
      ['src/session-replay.ts', 'export const replay = () => 1\n', []],
      ['src/notes.ts', '// we use passport photos\nexport const n = 1\n', []],
      ['src/sql.ts', 'export const help = "use CREATE TABLE to make a table"\n', []],
      ['scripts/clean.sh', '#!/bin/sh\nrm -rf dist\n', []],
      ['package.json', '{"name":"x","private":true,"scripts":{"clean":"rm -rf dist"}}', []],
      ['src/scroll.ts', 'export const next = scrollAmount * 2\n', []],
      ['src/lb.ts', 'export const pick = (balance, n) => (balance + 1) % n\n', []],
      ['src/str.ts', '// TRUNCATE the string\nexport const cut = (s) => s.slice(0, 8)\n', []],
      ['src/repo.ts', '// never DROP TABLE users here\n/* TRUNCATE TABLE audit */\nexport const q = 1\n', []],
      ['db/seed.sql', '-- DROP TABLE users;\nINSERT INTO users VALUES (1);\n', ['schema']],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  b:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: docker/build-push-action@v6\n        with:\n          push: false\n          tags: app:test\n', []],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  b:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm ci --prod\n', []],
      ['.github/workflows/release-notes.yml', 'name: notes\non: push\n', []],
    ]
    for (const [path, content, expected] of rows) expect(oneWaySignalsOf(path, content), `${path}: ${content}`).toEqual(expected)
  })

  it('F4: true positives keep their signal', () => {
    const rows: [string, string, string][] = [
      ['src/verify-token.ts', "import jwt from 'jsonwebtoken'\nexport const check = t => jwt.verify(t, key)\n", 'auth'],
      ['src/login.ts', 'export const ok = (pw, hash) => bcrypt.compare(pw, hash)\n', 'auth'],
      ['src/app.ts', "app.post('/login', passport.authenticate('local'))\n", 'auth'],
      ['src/app.ts', "res.cookie('session', id, { httpOnly: true })\n", 'auth'],
      ['src/guard.ts', "export const guard = user => { if (!user.roles.includes('admin')) throw new Forbidden() }\n", 'auth'],
      ['src/sign.ts', "export const mac = b => crypto.createHmac('sha256', key).update(b).digest('hex')\n", 'auth'],
      ['src/auth/login.ts', '', 'auth'],
      ['src/purge.ts', 'export const purge = dir => fs.rmSync(dir, { recursive: true })\n', 'destructive-fs'],
      ['scripts/wipe.sh', 'rm -rf "$DATA_DIR" /var/lib/app\n', 'destructive-fs'],
      ['scripts/clean.sh', 'rm -rf dist build /srv/uploads\n', 'destructive-fs'],
      ['src/db.ts', "await db.exec('DROP TABLE users')\n", 'destructive-db'],
      ['src/db.ts', "await db.exec('TRUNCATE TABLE sessions')\n", 'destructive-db'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    runs-on: ubuntu-24.04\n    environment: production\n    steps:\n      - run: npm test\n', 'prod-deploy'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: flyctl deploy --remote-only\n', 'prod-deploy'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    steps:\n      - uses: pypa/gh-action-pypi-publish@release/v1\n', 'prod-deploy'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    environment: live\n    steps:\n      - run: aws s3 sync . s3://prod-bucket\n', 'prod-deploy'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: aws s3 sync dist s3://prod-site\n', 'prod-deploy'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: kubectl apply -f k8s/\n', 'prod-deploy'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: terraform apply -auto-approve\n', 'prod-deploy'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: npm publish\n', 'prod-deploy'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  b:\n    steps:\n      - uses: docker/build-push-action@v6\n        with:\n          push: true\n          tags: app:latest\n', 'prod-deploy'],
      ['.github/workflows/deploy.yml', '', 'prod-deploy'],
      ['migrations/001.sql', '', 'schema'],
    ]
    for (const [path, content, signal] of rows) expect(oneWaySignalsOf(path, content), `${path}: ${content}`).toContain(signal)
  })
})

describe('F5 · a safe serializer: never [object Object]', () => {
  it('F5: cycles, BigInt, Error, Map, Set and a throwing getter render readably', () => {
    const circ: Record<string, unknown> = { a: 1 }
    circ.self = circ
    expect(formatErrorDetails([circ])).toBe('\n- {"a":1,"self":"[Circular]"}')
    expect(new CswarmError('X', 'msg', circ).message).toBe('msg: {"a":1,"self":"[Circular]"}')
    expect(formatErrorDetails([{ n: 1n }])).toBe('\n- {"n":"1"}')
    expect(formatErrorDetails([new Error('boom')])).toBe('\n- boom')
    expect(formatErrorDetails([{ cause: new RangeError('bad range') }])).toBe('\n- {"cause":"bad range"}')
    expect(formatErrorDetails([new Map([['k', 1]])])).toBe('\n- [["k",1]]')
    expect(formatErrorDetails([{ ids: new Set(['T1', 'T2']) }])).toBe('\n- {"ids":["T1","T2"]}')
    const shared = { x: 1 }
    expect(formatErrorDetails([{ a: shared, b: shared }])).toBe('\n- {"a":{"x":1},"b":{"x":1}}')
    // M24: the last-resort fallback is a marker, never Object.prototype.toString.
    const hostile = { get x(): never { throw new Error('getter') } }
    expect(formatErrorDetails([hostile])).toBe('\n- [unserializable]')
    for (const value of [circ, { n: 1n }, new Map(), hostile]) expect(new CswarmError('X', 'm', [value]).message).not.toContain('[object Object]')
  })
})

describe('F6 · on and off markers sit on distinct rows; prose is not a marker; kind is case-insensitive', () => {
  it('F6: one row carrying both words, or two identical such rows, is refused', () => {
    expect(codesOf(THRESHOLD_TASK([{ case: 'on_point vs off_point', input: '8', expected: 'ok' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    const both = { case: 'on_point vs off_point', input: '8', expected: 'ok' }
    expect(codesOf(THRESHOLD_TASK([both, { ...both }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
  })

  it('F6: "depends on points" / "off points" prose is not a marker', () => {
    expect(codesOf(THRESHOLD_TASK([{ case: 'bonus depends on points', input: '8', expected: 'ok' }, { case: 'discount off points', input: '8', expected: 'ok' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    expect(codesOf(THRESHOLD_TASK([{ case: 'bonus depends on points', input: '8', expected: 'ok' }, { case: 'off_point: 7', input: '8', expected: 'ok' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    expect(codesOf(THRESHOLD_TASK([{ case: 'on_point: 8', input: '8', expected: 'ok' }, { case: 'discount off points', input: '8', expected: 'ok' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
  })

  it('F6 (M2/M22): markers alone carry a matrix whose rows share input and outcome, in any case and position', () => {
    const spellings: [string, string][] = [['ON_POINT', 'OFF-POINT'], ['On point: 8', 'Off_Point: 7'], ['at limit on_point', 'below limit off_point'], ['x on-point', 'y off point']]
    for (const [on, off] of spellings) expect(THRESHOLD_TASK([{ case: on, input: 'len', expected: 'checked' }, { case: off, input: 'len', expected: 'checked' }]), `${on} / ${off}`).toEqual([])
  })

  it('F6: kind is case-insensitive in the plan check and the strict validator', () => {
    const rows = [row('8', 'ok', { kind: 'ON_POINT' as never }), row('8', 'ok', { case: 'other', kind: 'Off_Point' as never })]
    expect(validateSpecCard({ ...cardOf(), boundary_matrix: rows }).ok).toBe(true)
    expect(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: { ...cardOf(), boundary_matrix: rows } }))).toEqual([])
  })
})

describe('F7 · >= 2 rows with distinct inputs and distinct expected outcomes (no keyword lexicon)', () => {
  it('F7: valid/invalid or alternate outcome pairs pass', () => {
    const pairs: [string, string][] = [
      ['allowed', 'rate limited'],
      ['remaining 1', 'remaining 0'],
      ['PAID_OUT', 'INSUFFICIENT_FUNDS'],
      ['200 cents', '450 cents'],
      ['true', 'false'],
      ['200', '429'],
      ['returns 8', 'returns 9'],
    ]
    for (const [a, b] of pairs) expect(THRESHOLD_TASK([row('8', a), row('9', b)]), `${a} / ${b}`).toEqual([])
  })

  it('F7 (M6/M7): identical expected outcomes, or one input twice, are refused', () => {
    const refused: [ReturnType<typeof row>, ReturnType<typeof row>][] = [
      [row('8', 'accepted'), row('9', 'accepted')],
      [row('8', 'ok'), row('9', ' OK ')],
      [row('8', 'accepted'), row('8', 'rejected')],
      [row('8', 'accepted'), row(' 8 ', 'TOO_SHORT')],
      [row('8', 'TOO_SHORT'), row('7', 'TOO_SHORT')],
    ]
    for (const [a, b] of refused) expect(codesOf(THRESHOLD_TASK([a, b])), JSON.stringify([a, b])).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
  })

  it('F7: the refusal hint and the tool description name the distinct-rows rule', () => {
    const issues = THRESHOLD_TASK([row('8', 'accepted'), row('9', 'accepted')])
    expect(issues[0]?.message).toContain('different inputs and different expected')
    const tools = buildSessionTools({ request: { role: 'opus_orchestrator' } } as never)
    const described = JSON.stringify(z.toJSONSchema(z.object(tools.find(tool => tool.name === 'measure_task')?.inputSchema as never)))
    expect(described).toContain('distinct input and expected')
  })
})

describe('F8 · import specifiers on their own line; #subpath imports (M27); test targets dropped (M21)', () => {
  it('F8: a multi-line import resolves', () => {
    const repo = repoOf({ 'src/a.ts': 'export const x = 1\n', 'src/b.ts': "import {x}\n  from\n  './a'\nexport const y = x\n", 'src/c.ts': "import {\n  x,\n} from './a'\nexport const z = x\n" })
    const importsOf = repoImportsOf(repo.root)
    expect(importsOf('src/b.ts')).toEqual(['src/a.ts'])
    expect(importsOf('src/c.ts')).toEqual(['src/a.ts'])
  })

  it('M27: package.json #subpath imports resolve; M21: test-file targets are dropped', () => {
    const repo = repoOf({
      'package.json': '{"name":"p","type":"module","imports":{"#lib/*":"./src/lib/*"}}\n',
      'src/lib/fee.js': 'export const f = 1\n',
      'src/api.js': "import { f } from '#lib/fee.js'\nimport { h } from '../test/helpers.js'\nexport const g = f + h\n",
      'test/helpers.js': 'export const h = 1\n',
    })
    expect(repoImportsOf(repo.root)('src/api.js')).toEqual(['src/lib/fee.js'])
  })
})

describe('F11 · a multi-issue refusal: a code summary headline, each message once', () => {
  it('F11: plan_waves headline is "N plan-check issues: CODES", every message appears once, the codes fit the 300-char board reason', { timeout: 60_000 }, async () => {
    const repo = harnessRepo()
    const twoWay = { ...HARNESS_CARD, door_type: 'two_way' }
    const t1 = harnessTask('T1', ['.github/workflows/release.yml'], { spec_card: { ...twoWay, boundary_matrix: [], why: 'Harden the release workflow.' } })
    const t2 = harnessTask('T2', ['packages/ledger/escrow.js'], { spec_card: { ...twoWay, error_partition: ['RangeError: 422'] } })
    const result = await planReplay(repo, [t1, t2], harnessBoard())
    const issues = issuesOf(result)
    expect(issues.length).toBe(3)
    let refused: CswarmError | undefined
    try {
      await planWaves({ tasksPath: join(repo.root, '.swarm', 'tasks.json'), boardPath: join(repo.root, '.swarm', 'board.json'), outPath: join(repo.root, '.swarm', 'p.md'), repo: repo.root, now: NOW })
    } catch (error) {
      refused = error as CswarmError
    }
    const message = refused?.message ?? ''
    expect(message.split('\n')[0]).toBe('3 plan-check issues: PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR, PLAN_CHECK_INCOMPLETE_ERROR_PARTITION:')
    for (const issue of issues) expect(message.split(issue.message.replace(/^T\d+: /, '')).length - 1, issue.message).toBe(1)
    const reason = `${refused?.code}: ${message.replace(/\s+/g, ' ').trim()}`.slice(0, 300)
    for (const code of new Set(codesOf(issues))) expect(reason).toContain(code)
  })
})

describe('F12 · the wave packing reaches the plan check in plan_waves (M12) and in a replan (M13)', () => {
  const oneWay = HARNESS_CARD

  it('M12: two independent tasks sharing CHANGELOG.md land in waves 1 and 2; the wave-2 import of escrow.js needs a seam', { timeout: 60_000 }, async () => {
    // docs/settlement.txt makes T1 the heavier task, so the risk-first packer puts it in wave 1.
    const t1 = harnessTask('T1', ['packages/ledger/escrow.js', 'CHANGELOG.md'], { spec_card: oneWay, read_only_refs: ['docs/settlement.txt'] })
    const t2 = harnessTask('T2', ['apps/api/payout-handler.js', 'CHANGELOG.md'], { spec_card: oneWay })
    const issues = issuesOf(await planReplay(changelogRepo(), [t1, t2], harnessBoard()))
    expect(codesOf(issues)).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    expect(issues[0]?.message).toContain('T2: apps/api/payout-handler.js imports packages/ledger/escrow.js')
  })

  it('M13: a replan packs before it checks: the same shape is refused there too', { timeout: 60_000 }, async () => {
    const repo = changelogRepo()
    expect(await planReplay(repo, [harnessTask('T1', ['apps/api/status.js'], { spec_card: { ...HARNESS_CARD, door_type: 'two_way' } })], harnessBoard())).toBe('PLANNED')
    await updateBoard(repo.root, draft => {
      draft.wave_number = 1
      ;Object.assign(draft.waves[0] as object, { phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: repo.git('rev-parse', 'HEAD') })
      ;(draft.tasks.T1 as { status: string }).status = 'DONE'
    })
    const fresh: Record<string, unknown>[] = []
    for (const task of [harnessTask('T2', ['packages/ledger/escrow.js', 'CHANGELOG.md'], { spec_card: oneWay, produces_proofs: [], read_only_refs: ['docs/settlement.txt'] }), harnessTask('T3', ['apps/api/payout-handler.js', 'CHANGELOG.md'], { spec_card: oneWay })]) {
      const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
      expect(receipt.verdict).toBe('ADMIT')
      fresh.push({ ...task, receipt_hash: receipt.receipt_hash })
    }
    let refused: CswarmError | undefined
    try {
      await replanRemainingWaves({ repoRoot: repo.root, tasks: fresh, fromWave: 2, stagingHead: repo.git('rev-parse', 'HEAD') })
    } catch (error) {
      refused = error as CswarmError
    }
    expect(refused?.code, refused?.message).toBe('PLAN_CHECK_MISSING_SEAM')
    expect(refused?.message).toContain('T3: apps/api/payout-handler.js imports packages/ledger/escrow.js')
  })
})
