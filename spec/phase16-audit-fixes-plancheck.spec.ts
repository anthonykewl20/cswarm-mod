// v0.1.16 audit fixes · plan-check false positives that blocked 2 of 2 live missions (P0-1a..d).
// Replays carry the rejected Opus orch-w1 drafts byte for byte (spec/fixtures/phase16-audit-*.json,
// copied from the audit's /tmp/cswarm-torture-replay and /tmp/cswarm-seam-live-replay). Temp git
// repos, offline measurement: zero live model or API calls.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { validateSpecCard } from '../shared/schemas'
import type { BudgetReceipt, OutcomeAnchor, SpecCard, TaskPacket } from '../shared/schemas'
import { loadAgentLintRules } from '../supervisor/agent-lint'
import { updateBoard } from '../supervisor/board-store'
import { measureTask } from '../supervisor/measure-task'
import { writeBoundPackets } from '../supervisor/packet-store'
import { planCheck, planCheckAdvisories, planCheckTask, planCheckWarnings, THRESHOLD_LOGIC } from '../supervisor/plan-check'
import { runDeterministicCommand } from '../supervisor/deterministic-runner'
import type { PlanCheckInput, PlanCheckTask } from '../supervisor/plan-check'
import { oneWaySignalsOf, preparePlanScaffold, repoImportsOf } from '../supervisor/plan-prep'
import { planWaves, replanRemainingWaves, repoOneWaySignals } from '../supervisor/plan-waves'
import type { PlanIssue } from '../supervisor/plan-waves'
import { ORCHESTRATOR_SYSTEM_PROMPT } from '../supervisor/prompts'
import { SpawnGate } from '../supervisor/spawn-gate'
import { renderSpecCardBlock } from '../supervisor/spec-card'
import { CswarmError, errorJson, formatErrorDetail, formatErrorDetails, messageOf } from '../supervisor/support'
import { buildSessionTools } from '../supervisor/transport'
import { anchorOf, missionOf, trimTortureLiterals } from './engine-fixtures'
import { cleanupTemp, fastestOf, forbidNetwork, tempDir, tempRepo } from './helpers'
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
// Integration (P0-2 x W1-A): an unsigned packet edit now stops at the one packet loader with
// RECEIPT_SPEC_CARD_TAMPERED. These gate tests first pin that, then play the key holder: re-measure
// the edited packet and re-bind it, so SpawnGate's own plan check is what refuses it.
async function admitEdited(root: string, file: { packets: TaskPacket[] }, taskId: string, waveNumber: number, receipts: BudgetReceipt[] = []): Promise<CswarmError | undefined> {
  const attempt = async (): Promise<CswarmError | undefined> => {
    try {
      ;(await new SpawnGate({ repoRoot: root }).admit({ taskId, waveNumber })).release()
      return undefined
    } catch (error) {
      return error as CswarmError
    }
  }
  writeFileSync(join(root, '.swarm', 'task-packets.json'), JSON.stringify(file))
  expect((await attempt())?.code).toBe('RECEIPT_SPEC_CARD_TAMPERED')
  const packet = file.packets.find(candidate => candidate.task_id === taskId) as TaskPacket
  const { receipt_hash: _old, worker_id: _worker, worktree: _worktree, ...manifest } = packet
  // v0.1.17 live gate: a downgraded door is refused by measure_task itself, before any plan or spawn.
  let receipt: BudgetReceipt
  try {
    receipt = (await measureTask({ manifest: manifest as never, repo: root, offlineFallback: true })) as BudgetReceipt
  } catch (error) {
    return error as CswarmError
  }
  receipts.push(receipt)
  packet.receipt_hash = receipt.receipt_hash
  await updateBoard(root, draft => void writeBoundPackets(root, file as never, draft))
  return attempt()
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
/**
 * v0.1.17 live gate: measure_task now refuses a two_way card over a door file. To keep plan_waves'
 * own door check covered (a door that appears after measurement), `blindDoors` measures while each
 * edit target holds neutral text, then restores the door content before plan_waves runs.
 */
async function measureDoorBlind(repo: TempRepo, manifest: Record<string, unknown>): Promise<BudgetReceipt> {
  const saved = (manifest.edit_targets as string[]).map(path => [path, readFileSync(join(repo.root, path), 'utf8')] as const)
  for (const [path] of saved) writeFileSync(join(repo.root, path), 'export const neutral = 1\n')
  try {
    return (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as BudgetReceipt
  } finally {
    for (const [path, text] of saved) writeFileSync(join(repo.root, path), text)
  }
}

async function planReplay(repo: TempRepo, tasks: readonly Record<string, unknown>[], board: Replay['board'], options: { blindDoors?: boolean } = {}): Promise<PlanIssue[] | 'PLANNED'> {
  const admitted: Record<string, unknown>[] = []
  for (const task of tasks) {
    const { receipt_hash: _old, ...manifest } = task
    const receipt = options.blindDoors === true ? await measureDoorBlind(repo, manifest) : ((await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as BudgetReceipt)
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

// #130 (design §3.13): plan-check refusals are asserted by the fields they carry. Each reader is
// anchored and strict: text of another shape reads as nothing, so the test fails.

/** Each import seam gap `[CODE: ]<task>: <file> imports <imported>, which its dependency <owner> edits,` in a text. */
const importSeamsOf = (text: string | undefined): { code: string | null; task: string; file: string; imported: string; owner: string }[] =>
  [...(text ?? '').matchAll(/(?:\b(PLAN_CHECK_[A-Z_]+): )?\b(T\d+): (\S+) imports (\S+), which its dependency (T\d+) edits,/g)].map(m => ({ code: m[1] ?? null, task: m[2] as string, file: m[3] as string, imported: m[4] as string, owner: m[5] as string }))
/** The `<SPEC_CARD>` boundary rows `- <case>[ [<kind>]]: <input> => <expected>`. */
const boundaryRowsOf = (block: string): { case: string; kind: string | null; input: string; expected: string }[] =>
  block.split('\n').flatMap(line => {
    const m = /^- (.+?)(?: \[(\w+)\])?: (.+) => (.+)$/.exec(line)
    return m === null ? [] : [{ case: m[1] as string, kind: m[2] ?? null, input: m[3] as string, expected: m[4] as string }]
  })
/** A message `<head>:` followed by `- <item>` lines (CswarmError with details). */
function bulletListOf(message: string): { head: string; items: string[] } | null {
  const [head, ...rest] = message.split('\n')
  if (head === undefined || !head.endsWith(':') || rest.some(line => !line.startsWith('- '))) return null
  return { head: head.slice(0, -1), items: rest.map(line => line.slice(2)) }
}
/** The multi-issue headline `<n> plan-check issues: CODE1, CODE2:`. */
function issuesHeadlineOf(line: string | undefined): { count: number; codes: string[] } | null {
  const m = /^(\d+) plan-check issues: ([A-Z_]+(?:, [A-Z_]+)*):$/.exec(line ?? '')
  return m === null ? null : { count: Number(m[1]), codes: (m[2] as string).split(', ') }
}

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
    // W1-A r2 (F15): a path never signals alone, so the fixture carries real money code.
    'packages/ledger/escrow.js': 'export function settle(a) { a.balanceCents -= a.feeCents; return a }\n',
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

// P0-1a.
describe('MISSING_SEAM follows the import graph, never shared test files', () => {
  // P0-1a.
  it('a dependent sharing only an upstream test file (or verify/**, .swarm/** artifact) needs no seam_contract', () => {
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

  // P0-1a.
  it('a Wave-N file importing a file an earlier wave edits needs a seam_contract, though the task never lists it', () => {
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

  // P0-1a; #69: wave placement is never read, so a packing cannot add or remove a seam.
  it('the import seam reads the transitive depends_on closure, never the wave placement', () => {
    const importsOf = (path: string) => (path === 'apps/api/handler.js' ? ['packages/core/store.js'] : [])
    const up = checkTask('T1', { edit_targets: ['packages/core/store.js'] })
    const mid = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/mid.js'] })
    const down = checkTask('T3', { depends_on: ['T2'], edit_targets: ['apps/api/handler.js'] })
    // Transitive: T3 waits for T2, which waits for T1.
    expect(seamIssues(planCheck({ tasks: [up, mid, down], missionLiterals: [], importsOf })).map(issue => issue.task_id)).toEqual(['T3'])
    // No depends_on at all: packed into wave 2 after T1's wave 1 (an untyped caller's waveOf) is still no seam.
    const free = checkTask('T3', { edit_targets: ['apps/api/handler.js'] })
    const waves = new Map([['T1', 1], ['T3', 2]])
    expect(planCheck({ tasks: [up, free], missionLiterals: [], importsOf, waveOf: (id: string) => waves.get(id) } as PlanCheckInput)).toEqual([])
    expect(planCheck({ tasks: [up, free], missionLiterals: [], importsOf })).toEqual([])
  })

  // P0-1a.
  it('repoImportsOf reads 1-hop imports at plan time: relative, package.json #subpath and tsconfig/jsconfig paths', () => {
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

  // P0-1a.
  it('the torture replay (T2 shares only test/escrow.test.js with T1) plans with no MISSING_SEAM', { timeout: 60_000 }, async () => {
    const result = await planReplay(repoOf(TORTURE.files), TORTURE.tasks, TORTURE.board)
    expect(seamIssues(issuesOf(result))).toEqual([])
    // FIX-FINAL: the YAML-only one_way T4 needs no test target (owner P0-3 contract). FIX-FINAL-3
    // (F8): its sprayed literals (all 10 in every card) only warn, so the draft plans as is.
    expect(result).toBe('PLANNED')
    expect(await planReplay(repoOf(TORTURE.files), trimTortureLiterals(clone(TORTURE.tasks)), TORTURE.board)).toBe('PLANNED')
  })

  // P0-1a.
  it('the torture variant whose T3 drops seam_contract and escrow.js is caught through the #ledger import edge', { timeout: 60_000 }, async () => {
    const tasks = clone(TORTURE.tasks)
    const t3 = tasks.find(task => task.task_id === 'T3') as Record<string, unknown>
    const { seam_contract: _seam, ...card } = t3.spec_card as Record<string, unknown>
    t3.spec_card = card
    t3.read_only_refs = (t3.read_only_refs as string[]).filter(path => path !== 'packages/ledger/escrow.js')
    const issues = seamIssues(issuesOf(await planReplay(repoOf(TORTURE.files), tasks, TORTURE.board)))
    expect(issues.map(issue => issue.task_id)).toEqual(['T3'])
    expect(importSeamsOf(issues[0]?.message)).toMatchObject([{ task: 'T3', file: 'apps/api/payout-handler.js', imported: 'packages/ledger/escrow.js' }])
  })

  // P0-1a.
  it('the Phase-1 "4c seam gap" (T2 depends on T1 but never lists the escrow.js its handler imports) is now caught', { timeout: 60_000 }, async () => {
    const t1 = harnessTask('T1', ['packages/ledger/escrow.js'])
    const hidden = harnessTask('T2', ['apps/api/payout-handler.js'], { depends_on: ['T1'] })
    const issues = issuesOf(await planReplay(harnessRepo(), [t1, hidden], harnessBoard()))
    expect(codesOf(issues)).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    expect(importSeamsOf(issues[0]?.message)).toMatchObject([{ task: 'T2', file: 'apps/api/payout-handler.js', imported: 'packages/ledger/escrow.js', owner: 'T1' }])
    // The seam_contract clears it, and the 5c control (a plain status file) still plans.
    const sealed = harnessTask('T2', ['apps/api/payout-handler.js'], { depends_on: ['T1'], spec_card: { ...HARNESS_CARD, seam_contract: { upstream_files: ['packages/ledger/escrow.js'], invariant: 'settle(a) returns the escrow' } } })
    expect(await planReplay(harnessRepo(), [t1, sealed], harnessBoard())).toBe('PLANNED')
    expect(await planReplay(harnessRepo(), [harnessTask('T1', ['apps/api/status.js'], { spec_card: { ...HARNESS_CARD, door_type: 'two_way' } })], harnessBoard())).toBe('PLANNED')
  })

  // P0-1a.
  it('SpawnGate re-runs the import seam check on the depends_on graph (a packet that lost its seam_contract is refused)', { timeout: 60_000 }, async () => {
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
    const refused = await admitEdited(repo.root, file, 'T2', 2)
    expect(refused?.code).toBe('PLAN_CHECK_FAILED')
    expect(importSeamsOf(refused?.message)).toEqual([{ code: 'PLAN_CHECK_MISSING_SEAM', task: 'T2', file: 'apps/api/payout-handler.js', imported: 'packages/ledger/escrow.js', owner: 'T1' }])
  })
})

// =============================================================================================
// P0-1b · boundary matrix

const THRESHOLD = 'Reject a password shorter than 8 chars: at least 8 is the limit'

// P0-1b.
describe('MISSING_BOUNDARIES reads on/off points anywhere, a kind field, or a pass/fail row pair', () => {
  // P0-1b.
  it('the seam-live draft T1 ("below limit off_point", "at limit on_point") passes', () => {
    const t1 = SEAM_LIVE.tasks[0] as Record<string, unknown>
    const task: PlanCheckTask = { task_id: 'T1', contract: t1.contract as string, edit_targets: t1.edit_targets as string[], read_only_refs: [], depends_on: [], spec_card: t1.spec_card as SpecCard }
    expect(planCheckTask(task)).toEqual([])
  })

  // P0-1b.
  it('on_point/off_point spellings anywhere in case/input/expected, any case, count', () => {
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

  // P0-1b.
  it('an optional kind: "on_point" | "off_point" marks a row; the strict validator knows it', () => {
    const card = cardOf({ boundary_matrix: [{ case: 'eight', input: '8', expected: 'ok', kind: 'on_point' }, { case: 'seven', input: '7', expected: 'ok', kind: 'off_point' }] })
    expect(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: card }))).toEqual([])
    const bad = validateSpecCard({ ...card, boundary_matrix: [{ case: 'x', input: '1', expected: 'y', kind: 'middle' }] })
    expect(bad.ok).toBe(false)
    expect(JSON.stringify(bad)).toContain('boundary_matrix[0].kind')
    expect(validateSpecCard({ ...card, boundary_matrix: [{ case: 'x', input: '1', expected: 'y', note: 'n' }] }).ok).toBe(false)
    expect(boundaryRowsOf(renderSpecCardBlock(card))).toContainEqual({ case: 'eight', kind: 'on_point', input: '8', expected: 'ok' })
  })

  // P0-1b.
  it('>= 2 distinct input->expected rows covering a passing and a rejected outcome count; an all-pass matrix does not', () => {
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

  // P0-1b.
  it('the measure_task/plan_waves tool schema documents kind and the spellings; the system prompt stays < 6,000 tokens', () => {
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

// P0-1c.
describe('one-way door signals skip artifacts and tests and need real domain evidence', () => {
  // P0-1c.
  it('verify/**, .swarm/**, test files and *.md are never one-way doors', () => {
    const money = 'export function pay(amountCents) { return amountCents - feeCents }\nCREATE TABLE payments (id int);\nfs.rmSync(dir)\n'
    for (const path of ['verify/ledger.tsv', 'verify/models/quota.model.mjs', 'verify/agent-lint.json', '.swarm/plan/escrow.json', 'docs/payments.md', 'README.md', 'test/escrow.test.js', 'pkg/escrow_test.go', 'spec/payments.spec.ts']) {
      expect(oneWaySignalsOf(path, money), path).toEqual([])
    }
  })

  // P0-1c.
  it('the p1-plan-prep fixture: handler.js is not money, the SQL migration is schema only, escrow.js and fees.js are money', () => {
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

  // P0-1c.
  it('word-boundary matches: an "escrow" package name, an accents file and a CI workflow that mentions releases are two-way', () => {
    expect(oneWaySignalsOf('package.json', '{"name":"escrow-torture-sandbox","private":true}')).toEqual([])
    expect(oneWaySignalsOf('package.json', '{"name":"escrow","main":"index.js"}')).toEqual(['public-exports'])
    expect(oneWaySignalsOf('src/i18n/accents.ts', 'export const accents = ["é"]\n')).toEqual([])
    expect(oneWaySignalsOf('.github/workflows/ci.yml', 'name: ci\n# release notes are generated elsewhere\non: push\njobs:\n  t:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test\n')).toEqual([])
    // True positives stay.
    expect(oneWaySignalsOf('.github/workflows/ci.yml', 'on:\n  release:\n    types: [published]\njobs: {}\n')).toEqual(['prod-deploy'])
    expect(oneWaySignalsOf('.github/workflows/ci.yml', 'on: push\njobs:\n  p:\n    steps:\n      - run: npm publish\n')).toEqual(['prod-deploy'])
    expect(oneWaySignalsOf('db/migrations/002_drop.sql', 'DROP TABLE escrow;\n')).toEqual(['schema', 'destructive-db'])
    // FIX-FINAL 5a (owner call): a strong money word (escrow, payments, refund) as a whole path word
    // makes production code a money door alone; a weak one (ledger) still needs money code.
    expect(oneWaySignalsOf('src/ledger/escrow.js', '')).toEqual(['money'])
    expect(oneWaySignalsOf('src/payments/refund.ts', 'export const x = 1\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/ledger/store.js', 'export const x = 1\n')).toEqual([])
    expect(oneWaySignalsOf('src/payments/refund.ts', 'export const refund = acct => { acct.balanceCents += acct.refundCents }\n')).toEqual(['money'])
  })

  // P0-1c.
  it('the torture repo keeps its true positives: packages/ledger/escrow.js money, release.yml prod-deploy', () => {
    const root = repoOf(TORTURE.files).root
    const signals = repoOneWaySignals(root)
    expect(signals('packages/ledger/escrow.js')).toContain('money')
    expect(signals('.github/workflows/release.yml')).toEqual(['prod-deploy'])
    expect(signals('package.json')).toEqual([])
    expect(signals('test/escrow.test.js')).toEqual([])
    expect(signals('verify/agent-lint.json')).toEqual([])
  })

  // P0-1c.
  it('seam-live T2 editing verify/ledger.tsv is not a DOWNGRADED_ONE_WAY_DOOR', () => {
    const root = repoOf(SEAM_LIVE.files).root
    const t2 = SEAM_LIVE.tasks[1] as Record<string, unknown>
    const task: PlanCheckTask = { task_id: 'T2', contract: t2.contract as string, edit_targets: t2.edit_targets as string[], read_only_refs: t2.read_only_refs as string[], depends_on: [], spec_card: t2.spec_card as SpecCard }
    expect(codesOf(planCheckTask(task, { oneWaySignals: repoOneWaySignals(root) }))).toEqual([])
  })

  // P0-1c.
  it('the whole seam-live draft plans with zero plan-check issues on freshly measured receipts', { timeout: 60_000 }, async () => {
    const result = await planReplay(repoOf(SEAM_LIVE.files), SEAM_LIVE.tasks, SEAM_LIVE.board)
    expect(result).toBe('PLANNED')
  })
})

// =============================================================================================
// P0-1d · "[object Object]"

// P0-1d.
describe('error details never print [object Object]', () => {
  const Y3 = 'T1: edits .github/workflows/release.yml (prod-deploy) but its spec_card says two_way; mark it one_way; fix the spec_card (or contract), re-measure and submit the plan again'

  // P0-1d.
  it('the p1-oneway Y3 shape (PlanIssue details) renders readably', () => {
    const issue = { code: 'PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR', message: Y3, task_id: 'T1' }
    const error = new CswarmError('PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR', Y3, [issue])
    expect(error.message).not.toContain('[object Object]')
    expect(error.message).toBe(Y3)
    expect(messageOf(error)).toBe(Y3)
    const head = 'the plan was refused'
    const seam = { code: 'PLAN_CHECK_MISSING_SEAM', message: 'builds on T1' }
    const generic = new CswarmError('INTERNAL_ERROR', head, [issue, seam])
    expect(bulletListOf(generic.message)).toEqual({ head, items: [`T1: ${issue.code}: ${Y3.slice(4)}`, `${seam.code}: ${seam.message}`] })
    expect(messageOf(generic)).toBe(generic.message)
  })

  // P0-1d.
  it('formatErrorDetails: {code,message} as CODE: message, arrays as bulleted lines, other objects as compact JSON', () => {
    expect(formatErrorDetails(['$.a: bad', '$.b: worse'])).toBe('$.a: bad; $.b: worse')
    const out = formatErrorDetails([{ code: 'A', message: 'first' }, { code: 'B', message: 'second', task_id: 'T2' }, ['x', 'y'], { foo: 1, bar: [2] }, 'plain'])
    expect(out.split('\n')).toEqual(['', '- A: first', '- T2: B: second', '- x; y', '- {"foo":1,"bar":[2]}', '- plain'])
    expect(out).not.toContain('[object Object]')
    expect(formatErrorDetails({ code: 'C', message: 'one', task_id: 'T9' })).toBe('T9: C: one')
  })

  // P0-1d.
  it('plan_waves refuses a plan listing every issue readably', { timeout: 60_000 }, async () => {
    const repo = harnessRepo()
    const twoWay = { ...HARNESS_CARD, door_type: 'two_way' }
    // v0.2 E10.7 (#30): T1's two_way card on a prod-deploy door is only an advisory now, so its second
    // refusal is a threshold ("at most 3") with no boundary rows.
    const t1 = harnessTask('T1', ['.github/workflows/release.yml'], { spec_card: { ...twoWay, boundary_matrix: [], why: 'Harden the release workflow: retry at most 3 times.' } })
    // v0.1.17 live gate: escrow.js is a money door by path, so a two_way card on it is refused at measure_task
    // and can never reach plan_waves; T2 keeps its incomplete error_partition under a correct one_way card.
    const t2 = harnessTask('T2', ['packages/ledger/escrow.js'], { spec_card: { ...HARNESS_CARD, error_partition: ['RangeError: 422'] } })
    const admitted: Record<string, unknown>[] = []
    for (const task of [t1, t2]) {
      const receipt = await measureDoorBlind(repo, task)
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
    expect(codesOf(issues).sort()).toEqual(['PLAN_CHECK_INCOMPLETE_ERROR_PARTITION', 'PLAN_CHECK_MISSING_BOUNDARIES'])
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

// F1.
describe('seams only for source code: a shared doc or manifest never needs a seam_contract', () => {
  // F1.
  it('the judge repro (T1 status.js + CHANGELOG.md, T2 other.js + CHANGELOG.md, no depends_on) plans', { timeout: 60_000 }, async () => {
    const twoWay = { ...HARNESS_CARD, door_type: 'two_way' }
    const t1 = harnessTask('T1', ['apps/api/status.js', 'CHANGELOG.md'], { spec_card: twoWay })
    const t2 = harnessTask('T2', ['apps/api/other.js', 'CHANGELOG.md'], { spec_card: twoWay })
    expect(await planReplay(changelogRepo(), [t1, t2], harnessBoard())).toBe('PLANNED')
  })

  // F1.
  it('README.md, CHANGELOG.md, package.json, lockfiles, json and yml are never a seam, by wave or by depends_on', () => {
    // #69: an old-style wave placement, which the check now ignores.
    const waves = new Map([['T1', 1], ['T2', 2]])
    const byWave = { waveOf: (id: string) => waves.get(id) }
    for (const shared of ['CHANGELOG.md', 'README.md', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'config/app.json', 'docker-compose.yml', 'docs/guide.mdx']) {
      const t1 = checkTask('T1', { edit_targets: ['apps/api/status.js', shared] })
      const free = checkTask('T2', { edit_targets: ['apps/api/other.js', shared] })
      expect(planCheck({ tasks: [t1, free], missionLiterals: [], ...byWave }), `${shared} by wave`).toEqual([])
      const dependent = checkTask('T2', { depends_on: ['T1'], edit_targets: ['apps/api/other.js', shared] })
      expect(planCheck({ tasks: [t1, dependent], missionLiterals: [] }), `${shared} by depends_on`).toEqual([])
    }
  })

  // F1.
  it('a shared source file is a seam through depends_on only; a later wave alone is not (eca6705 behaviour)', () => {
    const t1 = checkTask('T1', { edit_targets: ['src/store.ts'] })
    const free = checkTask('T2', { edit_targets: ['src/store.ts'] })
    // #69: an old-style wave placement, which the check now ignores.
    const waves = new Map([['T1', 1], ['T2', 2]])
    const byWave = { waveOf: (id: string) => waves.get(id) }
    expect(planCheck({ tasks: [t1, free], missionLiterals: [], ...byWave })).toEqual([])
    const dependent = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/other.ts'], read_only_refs: ['src/store.ts'] })
    expect(codesOf(planCheck({ tasks: [t1, dependent], missionLiterals: [] }))).toEqual(['PLAN_CHECK_MISSING_SEAM'])
  })

  // F1/M10.
  it('an import of a test, artifact or non-source file an earlier wave edits is never a seam', () => {
    const targets = ['test/helper.test.js', 'verify/models/store.model.mjs', '.swarm/plan/x.js', 'config/app.json', 'src/data.yml']
    const t1 = checkTask('T1', { edit_targets: targets })
    const t2 = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/api/handler.js'] })
    expect(planCheck({ tasks: [t1, t2], missionLiterals: [], importsOf: () => targets })).toEqual([])
  })
})

// F2/F4.
describe('money needs real evidence: compound assignment, payment API calls and template code count; scroll amounts do not', () => {
  // F2.
  it('money: the judge table (Expected column)', () => {
    expect(oneWaySignalsOf('src/checkout.ts', "await stripe.paymentIntents.create({ amount, currency: 'usd' })\n")).toEqual(['money'])
    expect(oneWaySignalsOf('src/ledger.ts', 'export function move(from, to, n) {\n  from.total -= n; to.total += n\n}\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/account.ts', 'export function debit(acct, amountCents) {\n  acct.balanceCents -= amountCents\n}\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/tpl.ts', 'export const line = (amountCents: number) => `${amountCents * 2}`\n')).toEqual(['money'])
  })

  // F4.
  it('money identifiers are whole words: scrollAmount and a load-balancer balance are two-way; an event-log ledger too (M23)', () => {
    expect(oneWaySignalsOf('src/scroll.ts', 'export const next = scrollAmount * 2\n')).toEqual([])
    expect(oneWaySignalsOf('src/lb.ts', 'export const pick = (balance, n) => (balance + 1) % n\n')).toEqual([])
    expect(oneWaySignalsOf('src/ledger.ts', 'const events = []\nexport function append(e) { events.push(e) }\n')).toEqual([])
    expect(oneWaySignalsOf('src/ledger.ts', '')).toEqual([])
    // A header literal is not arithmetic, even in a template.
    expect(oneWaySignalsOf('src/h.ts', "export const h = { 'X-Escrow-Fee-Cents': `X-Escrow-Fee-Cents` }\n")).toEqual([])
  })
})

// F3.
describe('TEST_PATH: SQL and migrations are never tests; _test only for go/py; .test./.spec. only on code', () => {
  // F3.
  it('migrations and *.test.sql keep their schema and destructive-db signals', () => {
    expect(oneWaySignalsOf('migrations/003_create_ab_test.sql', 'DROP TABLE users;\nCREATE TABLE ab_test (id int);\n')).toEqual(['schema', 'destructive-db'])
    expect(oneWaySignalsOf('db/schema.test.sql', 'DROP TABLE users;\n')).toEqual(['schema', 'destructive-db'])
    // W1-A r2 (F14): test dirs are excluded first; the round-1 rows for test/ and tests/ SQL encoded the bug.
    expect(oneWaySignalsOf('test/migrations/001.sql', 'DROP TABLE users;\n')).toEqual([])
    expect(oneWaySignalsOf('tests/fixtures/seed.sql', 'DROP TABLE users;\n')).toEqual([])
    // Real tests stay two-way.
    for (const path of ['pkg/escrow_test.go', 'app/escrow_test.py', 'src/escrow.test.ts', 'src/escrow.spec.rb']) expect(oneWaySignalsOf(path, 'DROP TABLE users;\n'), path).toEqual([])
  })

  // F3.
  it('src/ab_test.ts (A/B feature code) is production: imported downstream, it needs a seam', () => {
    const t1 = checkTask('T1', { edit_targets: ['src/ab_test.ts'] })
    const t2 = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/api/handler.ts'] })
    expect(codesOf(planCheck({ tasks: [t1, t2], missionLiterals: [], importsOf: path => (path === 'src/api/handler.ts' ? ['src/ab_test.ts'] : []) }))).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    expect(oneWaySignalsOf('src/ab_test.ts', 'export const total = amountCents * 2\n')).toEqual(['money'])
  })
})

// F4.
describe('auth, schema, destructive and prod-deploy need content evidence', () => {
  // F4.
  it('auth, schema, destructive and prod-deploy: the judge table (Expected column)', () => {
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

  // F4.
  it('true positives keep their signal', () => {
    const rows: [string, string, string][] = [
      ['src/verify-token.ts', "import jwt from 'jsonwebtoken'\nexport const check = t => jwt.verify(t, key)\n", 'auth'],
      ['src/login.ts', 'export const ok = (pw, hash) => bcrypt.compare(pw, hash)\n', 'auth'],
      ['src/app.ts', "app.post('/login', passport.authenticate('local'))\n", 'auth'],
      ['src/app.ts', "res.cookie('session', id, { httpOnly: true })\n", 'auth'],
      ['src/sign.ts', "export const mac = b => crypto.createHmac('sha256', key).update(b).digest('hex')\n", 'auth'],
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
    ]
    for (const [path, content, signal] of rows) expect(oneWaySignalsOf(path, content), `${path}: ${content}`).toContain(signal)
    // W1-A r2 (F15): the round-1 path-only rows and the roles check encoded the bug; they are two-way now.
    for (const [path, content] of <[string, string][]>[['src/auth/login.ts', ''], ['.github/workflows/deploy.yml', ''], ['migrations/001.sql', ''], ['src/guard.ts', "export const guard = user => { if (!user.roles.includes('admin')) throw new Forbidden() }\n"]]) expect(oneWaySignalsOf(path, content), path).toEqual([])
  })
})

// F5.
describe('a safe serializer: never [object Object]', () => {
  // F5.
  it('cycles, BigInt, Error, Map, Set and a throwing getter render readably', () => {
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
    // W1-A r2 (F13): a throwing getter now loses only its own field, not the whole object.
    expect(formatErrorDetails([hostile])).toBe('\n- {"x":"[unreadable]"}')
    for (const value of [circ, { n: 1n }, new Map(), hostile]) expect(new CswarmError('X', 'm', [value]).message).not.toContain('[object Object]')
  })
})

// F6.
describe('on and off markers sit on distinct rows; prose is not a marker; kind is case-insensitive', () => {
  // F6.
  it('one row carrying both words, or two identical such rows, is refused', () => {
    expect(codesOf(THRESHOLD_TASK([{ case: 'on_point vs off_point', input: '8', expected: 'ok' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    const both = { case: 'on_point vs off_point', input: '8', expected: 'ok' }
    expect(codesOf(THRESHOLD_TASK([both, { ...both }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
  })

  // F6.
  it('"depends on points" / "off points" prose is not a marker', () => {
    expect(codesOf(THRESHOLD_TASK([{ case: 'bonus depends on points', input: '8', expected: 'ok' }, { case: 'discount off points', input: '8', expected: 'ok' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    expect(codesOf(THRESHOLD_TASK([{ case: 'bonus depends on points', input: '8', expected: 'ok' }, { case: 'off_point: 7', input: '8', expected: 'ok' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    expect(codesOf(THRESHOLD_TASK([{ case: 'on_point: 8', input: '8', expected: 'ok' }, { case: 'discount off points', input: '8', expected: 'ok' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
  })

  // F6 (M2/M22).
  it('markers alone carry a matrix whose rows share input and outcome, in any case and position', () => {
    const spellings: [string, string][] = [['ON_POINT', 'OFF-POINT'], ['On point: 8', 'Off_Point: 7'], ['at limit on_point', 'below limit off_point'], ['x on-point', 'off point y']]
    for (const [on, off] of spellings) expect(THRESHOLD_TASK([{ case: on, input: 'len', expected: 'checked' }, { case: off, input: 'len', expected: 'checked' }]), `${on} / ${off}`).toEqual([])
  })

  // F6.
  it('kind is case-insensitive in the plan check and the strict validator', () => {
    const rows = [row('8', 'ok', { kind: 'ON_POINT' as never }), row('8', 'ok', { case: 'other', kind: 'Off_Point' as never })]
    expect(validateSpecCard({ ...cardOf(), boundary_matrix: rows }).ok).toBe(true)
    expect(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: { ...cardOf(), boundary_matrix: rows } }))).toEqual([])
  })
})

// F7.
describe('>= 2 rows with distinct inputs and distinct expected outcomes (no keyword lexicon)', () => {
  // F7.
  it('valid/invalid or alternate outcome pairs pass', () => {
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

  // F7 (M6/M7).
  it('identical expected outcomes, or one input twice, are refused', () => {
    const refused: [ReturnType<typeof row>, ReturnType<typeof row>][] = [
      [row('8', 'accepted'), row('9', 'accepted')],
      [row('8', 'ok'), row('9', ' OK ')],
      [row('8', 'accepted'), row('8', 'rejected')],
      [row('8', 'accepted'), row(' 8 ', 'TOO_SHORT')],
      [row('8', 'TOO_SHORT'), row('7', 'TOO_SHORT')],
    ]
    for (const [a, b] of refused) expect(codesOf(THRESHOLD_TASK([a, b])), JSON.stringify([a, b])).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
  })

  // F7.
  it('the refusal hint and the tool description name the distinct-rows rule', () => {
    const issues = THRESHOLD_TASK([row('8', 'accepted'), row('9', 'accepted')])
    // prose-pin-ok: the distinct-rows rule is wording the planner model reads in the refusal hint; this phrase is the contract.
    expect(issues[0]?.message).toContain('different inputs and different expected')
    const tools = buildSessionTools({ request: { role: 'opus_orchestrator' } } as never)
    const described = JSON.stringify(z.toJSONSchema(z.object(tools.find(tool => tool.name === 'measure_task')?.inputSchema as never)))
    // prose-pin-ok: the distinct-rows rule is wording the planner model reads in the tool schema; this phrase is the contract.
    expect(described).toContain('distinct input and expected')
  })
})

// F8.
describe('import specifiers on their own line; #subpath imports (M27); test targets dropped (M21)', () => {
  // F8.
  it('a multi-line import resolves', () => {
    const repo = repoOf({ 'src/a.ts': 'export const x = 1\n', 'src/b.ts': "import {x}\n  from\n  './a'\nexport const y = x\n", 'src/c.ts': "import {\n  x,\n} from './a'\nexport const z = x\n" })
    const importsOf = repoImportsOf(repo.root)
    expect(importsOf('src/b.ts')).toEqual(['src/a.ts'])
    expect(importsOf('src/c.ts')).toEqual(['src/a.ts'])
  })

  // M27, M21.
  it('package.json #subpath imports resolve; test-file targets are dropped', () => {
    const repo = repoOf({
      'package.json': '{"name":"p","type":"module","imports":{"#lib/*":"./src/lib/*"}}\n',
      'src/lib/fee.js': 'export const f = 1\n',
      'src/api.js': "import { f } from '#lib/fee.js'\nimport { h } from '../test/helpers.js'\nexport const g = f + h\n",
      'test/helpers.js': 'export const h = 1\n',
    })
    expect(repoImportsOf(repo.root)('src/api.js')).toEqual(['src/lib/fee.js'])
  })
})

// F11.
describe('a multi-issue refusal: a code summary headline, each message once', () => {
  // F11.
  it('plan_waves headline is "N plan-check issues: CODES", every message appears once, the codes fit the 300-char board reason', { timeout: 60_000 }, async () => {
    const repo = harnessRepo()
    const twoWay = { ...HARNESS_CARD, door_type: 'two_way' }
    // v0.2 E10.7 (#30): T1's two_way card on a prod-deploy door is only an advisory now, so its second
    // refusal is a threshold ("at most 3") with no boundary rows.
    const t1 = harnessTask('T1', ['.github/workflows/release.yml'], { spec_card: { ...twoWay, boundary_matrix: [], why: 'Harden the release workflow: retry at most 3 times.' } })
    // v0.1.17 live gate: escrow.js is a money door by path, so a two_way card on it is refused at measure_task
    // and can never reach plan_waves; T2 keeps its incomplete error_partition under a correct one_way card.
    const t2 = harnessTask('T2', ['packages/ledger/escrow.js'], { spec_card: { ...HARNESS_CARD, error_partition: ['RangeError: 422'] } })
    const result = await planReplay(repo, [t1, t2], harnessBoard(), { blindDoors: true })
    const issues = issuesOf(result)
    expect(issues.length).toBe(2)
    let refused: CswarmError | undefined
    try {
      await planWaves({ tasksPath: join(repo.root, '.swarm', 'tasks.json'), boardPath: join(repo.root, '.swarm', 'board.json'), outPath: join(repo.root, '.swarm', 'p.md'), repo: repo.root, now: NOW })
    } catch (error) {
      refused = error as CswarmError
    }
    const message = refused?.message ?? ''
    expect(issuesHeadlineOf(message.split('\n')[0])).toEqual({ count: 2, codes: ['PLAN_CHECK_MISSING_BOUNDARIES', 'PLAN_CHECK_INCOMPLETE_ERROR_PARTITION'] })
    for (const issue of issues) expect(message.split(issue.message.replace(/^T\d+: /, '')).length - 1, issue.message).toBe(1)
    const reason = `${refused?.code}: ${message.replace(/\s+/g, ' ').trim()}`.slice(0, 300)
    for (const code of new Set(codesOf(issues))) expect(reason).toContain(code)
  })
})

// F12, reversed by #69 (audit F26): the wave packing never reaches the plan check, so a re-pack cannot add a seam.
describe('the wave packing never reaches the plan check in plan_waves (M12) or in a replan (M13)', () => {
  const oneWay = HARNESS_CARD

  // M12.
  it('two independent tasks sharing CHANGELOG.md land in waves 1 and 2; the wave-2 import of escrow.js is no seam', { timeout: 60_000 }, async () => {
    // docs/settlement.txt makes T1 the heavier task, so the risk-first packer puts it in wave 1.
    const t1 = harnessTask('T1', ['packages/ledger/escrow.js', 'CHANGELOG.md'], { spec_card: oneWay, read_only_refs: ['docs/settlement.txt'] })
    const t2 = harnessTask('T2', ['apps/api/payout-handler.js', 'CHANGELOG.md'], { spec_card: oneWay })
    expect(await planReplay(changelogRepo(), [t1, t2], harnessBoard())).toBe('PLANNED')
  })

  // M13.
  it('a replan of the same shape plans too', { timeout: 60_000 }, async () => {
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
    expect(refused?.code, refused?.message).toBeUndefined()
  })
})

// =============================================================================================
// W1-A judge findings (round 2): F13..F19, the accepted F22 subset, F21 plant survivors.
// Each judge repro is one table row; the Expected column is the assertion.

/** Writes `files` under a fresh plain directory (no git: repoImportsOf reads the disk). */
function dirOf(files: Record<string, string>): string {
  const root = tempDir()
  for (const [path, content] of Object.entries(files)) {
    const abs = join(root, path)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  return root
}

// F13.
describe('one safeStringify: never [object Object], never throws', () => {
  // F13.
  it('the judge repros render readably and do not throw', async () => {
    const { safeStringify } = await import('../shared/safe-json')
    const undef = { toJSON: () => undefined }
    const throwing = { toJSON: () => { throw new Error('nope') } }
    const weird = Object.assign(new Error('x'), { message: { a: 1 } })
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 })
    for (const value of [undef, throwing, weird, nullProto, { s: Symbol('k') }, { f() {} }, /x/g, new Date(0), new Map([[{ k: 1 }, new Set([1n])]])]) {
      const out = safeStringify(value)
      expect(out, String(typeof value)).not.toContain('[object Object]')
      expect(out.length).toBeGreaterThan(0)
    }
    expect(safeStringify(nullProto)).toBe('{"a":1}')
    expect(safeStringify({ s: Symbol('k') })).toBe('{"s":"Symbol(k)"}')
    expect(safeStringify(/x/g)).toBe('"/x/g"')
    expect(safeStringify(new Date(0))).toBe('"1970-01-01T00:00:00.000Z"')
    expect(safeStringify('x'.repeat(50), 10)).toBe('"xxxxxx...')
    expect(safeStringify(undefined)).toBe('undefined')
    expect(() => formatErrorDetails([weird])).not.toThrow()
    for (const details of [[undef], [weird], [throwing]]) {
      expect(formatErrorDetails(details)).not.toContain('[object Object]')
      expect(new CswarmError('X', 'msg', details).message).not.toContain('[object Object]')
    }
    expect(messageOf({ a: 1 })).toBe('{"a":1}')
    expect(messageOf(new Error({ a: 1 } as never))).not.toContain('[object Object]')
    expect(formatErrorDetails(42)).toBe('42')
  })

  // F13.
  it('errorJson never throws and never prints [object Object]', async () => {
    const { errorJson } = await import('../supervisor/support')
    const circ: Record<string, unknown> = { a: 1 }
    circ.self = circ
    class Box { v = 1 }
    expect(JSON.parse(errorJson({ a: 1 })).error.message).toBe('{"a":1}')
    for (const details of [circ, { n: 1n }, new Error('e'), new Map([['k', 1]]), new Set([1]), new Date(0), new Box(), [{ toJSON: () => undefined }]]) {
      let out = ''
      expect(() => { out = errorJson(new CswarmError('X', 'msg', details)) }).not.toThrow()
      expect(JSON.parse(out).error.code).toBe('X')
      expect(out).not.toContain('[object Object]')
    }
  })
})

// F14.
describe('test paths are excluded first, before .sql / migrations', () => {
  // F14.
  it('test fixtures, mocks, e2e, stories and test-utils are never doors; a nested src/spec/ is not a test dir', () => {
    const drop = 'DROP TABLE users;\nCREATE TABLE t (id int);\n'
    const rows: [string, string][] = [
      ['tests/fixtures/seed.sql', drop],
      ['spec/fixtures/schema.sql', drop],
      ['test/migrations/001.sql', drop],
      ['src/migrations/__tests__/up.test.ts', "await db.exec('DROP TABLE users')\n"],
      ['testdata/x.sql', drop],
      ['fixtures/x.sql', drop],
      ['src/__fixtures__/x.sql', drop],
      ['src/test_foo.py', 'ok = bcrypt.hashpw(pw, salt)\n'],
      ['e2e/login.cy.ts', 'const t = jwt.sign(p, key)\n'],
      ['cypress/support/login.ts', 'const t = jwt.sign(p, key)\n'],
      ['src/__mocks__/stripe.ts', 'export const c = () => stripe.charges.create({ amount })\n'],
      ['src/test-utils/auth.ts', 'export const t = jwt.sign(p, key)\n'],
      ['src/Button.stories.tsx', 'export const t = jwt.sign(p, key)\n'],
      ['pkg/ledger_test.go', 'x.balance -= 1\n'],
    ]
    for (const [path, content] of rows) expect(oneWaySignalsOf(path, content), path).toEqual([])
    expect(oneWaySignalsOf('src/spec/openapi.ts', 'export const t = jwt.sign(p, key)\n')).toEqual(['auth'])
  })
})

// F15.
describe('no door from comments, strings, ARIA roles or path words alone', () => {
  // F15.
  it('the judge repros are two-way', () => {
    const rows: [string, string][] = [
      // auth
      ['src/Button.tsx', "export const B = props => props.role === 'button' ? 1 : 0\n"],
      ['src/a11y.ts', 'export const has = (roles, el) => roles.includes(el.role)\n'],
      ['src/hash.ts', '// bcrypt is too slow\nexport const h = 1\n'],
      ['src/help.ts', 'export const help = "install passport-photo-kit"\n'],
      ['src/secrets-of-cooking.ts', 'export const salt = 1\n'],
      ['src/crypto/prices.ts', 'export const p = 1\n'],
      ['src/password-strength-meter.tsx', 'export const Meter = () => null\n'],
      ['src/auth/login.ts', ''],
      // destructive-db
      ['src/sql.ts', 'export const help = "use DROP TABLE to remove a table"\n'],
      ['src/cli.ts', '/**\n * Long lines truncate output\n */\nexport const w = 80\n'],
      ['src/warn.ts', '/*\n * DROP TABLE is dangerous\n */\nexport const x = 1\n'],
      // destructive-fs
      ['src/clean.ts', '// fs.rmSync(dataDir) was removed\nexport const c = 1\n'],
      ['src/rules.ts', "export const rule = 'never call unlinkSync here'\n"],
      ['scripts/clean.mjs', "fs.rmSync('dist', { recursive: true, force: true })\n"],
      ['scripts/clean.mjs', "await rimraf('coverage')\n"],
      ['Makefile', 'clean:\n\trm -rf dist *.tsbuildinfo\n'],
      ['scripts/clean.sh', 'rm -rf "dist"\n'],
      // money
      ['src/test-ids.ts', 'export const moneyFormatTest = a * b\n'],
      ['src/audio.ts', 'export const cents = pitch * 100\n'],
      ['src/tags.ts', 'export const tax = taxonomy.length - 1\n'],
      ['src/geo.ts', 'export const a = square.area(w)\n'],
      ['src/chart.ts', 'export const t = (price - min) / (max - min)\n'],
      ['src/notes.ts', '// stripe.charges.create({ amount })\nexport const n = 1\n'],
      ['src/notes.ts', "export const doc = 'call stripe.refunds.create(x) later'\n"],
      ['assets/invoice-icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>\n'],
      ['src/components/PaymentIcon.tsx', 'export const PaymentIcon = () => null\n'],
      ['src/i18n/currency-names.json', '{"usd":"US dollar"}\n'],
      // FIX-FINAL 5a: `ledger` is a weak path word (needs money code); a strong one (escrow) is a door alone.
      ['src/ledger/store.js', ''],
      // prod-deploy
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  p:\n    steps:\n      - run: npm publish --dry-run\n'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  p:\n    steps:\n      - run: echo "docker push is done elsewhere"\n'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  p:\n    steps:\n      - run: kubectl apply --dry-run=client -f k8s/\n'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  p:\n    environment: production-preview\n    steps:\n      - run: npm test\n'],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  p:\n    steps:\n      # - run: npm publish\n      - run: npm test\n'],
      ['.github/workflows/deploy.yml', ''],
      // docs
      ['docs/notes.txt', 'rm -rf /data\nDROP TABLE users;\n'],
      ['docs/guide.rst', 'rm -rf /data\nDROP TABLE users;\n'],
      ['docs/guide.adoc', 'rm -rf /data\n'],
      ['CHANGELOG', 'rm -rf /data\nDROP TABLE users;\n'],
      ['LICENSE', 'rm -rf /data\n'],
      ['docs/a.MD', 'rm -rf /data\n'],
      ['docs/a.mdx', 'rm -rf /data\n'],
      ['docs/a.markdown', 'rm -rf /data\n'],
    ]
    for (const [path, content] of rows) expect(oneWaySignalsOf(path, content), `${path}: ${content}`).toEqual([])
  })

  // F15.
  it('round-1 true positives still fire on content', () => {
    const rows: [string, string, string[]][] = [
      ['src/verify-token.ts', "import jwt from 'jsonwebtoken'\nexport const check = t => jwt.verify(t, key)\n", ['auth']],
      ['src/login.ts', 'export const ok = (pw, hash) => bcrypt.compare(pw, hash)\n', ['auth']],
      ['src/app.ts', "app.post('/login', passport.authenticate('local'))\n", ['auth']],
      ['src/app.ts', "res.cookie('session', id, { httpOnly: true })\n", ['auth']],
      ['src/sign.ts', "export const mac = b => crypto.createHmac('sha256', key).update(b).digest('hex')\n", ['auth']],
      ['src/guard.ts', "export const guard = user => { if (!hasPermission(user, 'admin')) throw new Forbidden() }\n", ['auth']],
      ['src/checkout.ts', "await stripe.paymentIntents.create({ amount, currency: 'usd' })\n", ['money']],
      ['src/ledger.ts', 'export function move(from, to, n) {\n  from.total -= n; to.total += n\n}\n', ['money']],
      ['src/tpl.ts', 'export const line = (amountCents: number) => `${amountCents * 2}`\n', ['money']],
      ['packages/core/fees.js', 'export function fee(amountCents, feeBps) {\n  return Math.floor((amountCents * feeBps) / 10000);\n}\n', ['money']],
      ['src/purge.ts', 'export const purge = dir => fs.rmSync(dir, { recursive: true })\n', ['destructive-fs']],
      ['scripts/wipe.sh', 'rm -rf "$DATA_DIR" /var/lib/app\n', ['destructive-fs']],
      ['scripts/clean.sh', 'rm -rf dist build /srv/uploads\n', ['destructive-fs']],
      ['src/db.ts', "await db.exec('DROP TABLE users')\n", ['destructive-db']],
      ['db/migrations/002_drop.sql', 'DROP TABLE escrow;\n', ['schema', 'destructive-db']],
      ['migrations/003_create_ab_test.sql', 'DROP TABLE users;\nCREATE TABLE ab_test (id int);\n', ['schema', 'destructive-db']],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    runs-on: ubuntu-24.04\n    environment: production\n    steps:\n      - run: npm test\n', ['prod-deploy']],
      ['.github/workflows/ci.yml', "on: push\njobs:\n  d:\n    environment: 'prod'\n    steps:\n      - run: npm test\n", ['prod-deploy']],
      ['.github/workflows/ci.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: npm publish\n', ['prod-deploy']],
    ]
    for (const [path, content, expected] of rows) expect(oneWaySignalsOf(path, content), `${path}: ${content}`).toEqual(expected)
  })
})

// F22.
describe('the accepted high-precision subset fires', () => {
  // F22.
  it('money, destructive-fs, destructive-db, schema and prod-deploy additions', () => {
    const rows: [string, string, string][] = [
      ['src/user.ts', 'export const pay = (user, x) => { user.balance -= x }\n', 'money'],
      ['src/bank.ts', 'export const w = (account, withdrawal) => { account.balance = account.balance - withdrawal }\n', 'money'],
      ['src/repo.ts', "await db.query('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [n, id])\n", 'money'],
      ['scripts/wipe.sh', 'rm --recursive --force /var/lib/app\n', 'destructive-fs'],
      ['scripts/clean.sh', 'rm -rf dist/../src\n', 'destructive-fs'],
      ['scripts/clean.sh', 'git clean -fdx\n', 'destructive-fs'],
      ['src/purge.ts', 'await fs.promises.rm(dir, { recursive: true })\n', 'destructive-fs'],
      ['src/purge.ts', 'rimraf.sync(dir)\n', 'destructive-fs'],
      ['src/purge.ts', 'await rimraf(dataDir)\n', 'destructive-fs'],
      ['src/repo.ts', "await db.query('DELETE FROM users')\n", 'destructive-db'],
      ['src/repo.ts', "await knex.schema.dropTable('users')\n", 'destructive-db'],
      ['src/repo.ts', 'await prisma.user.deleteMany()\n', 'destructive-db'],
      ['src/repo.ts', "await db.exec('ALTER TABLE users DROP COLUMN email')\n", 'destructive-db'],
      ['prisma/schema.prisma', 'model User {\n  id Int @id\n}\n', 'schema'],
      ['db/migrate/20240101000000_create_users.rb', 'class CreateUsers < ActiveRecord::Migration[7.1]\n  def change\n    create_table :users\n  end\nend\n', 'schema'],
      ['alembic/versions/abc123_add_col.py', "def upgrade():\n    op.add_column('users', sa.Column('x', sa.Integer()))\n", 'schema'],
      ['.github/workflows/cd.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: npx wrangler deploy\n', 'prod-deploy'],
      ['.github/workflows/cd.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: gcloud run deploy api --region us-central1\n', 'prod-deploy'],
      ['.github/workflows/cd.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: serverless deploy --stage prod\n', 'prod-deploy'],
      ['.github/workflows/cd.yml', 'on: push\njobs:\n  d:\n    steps:\n      - run: git push heroku main\n', 'prod-deploy'],
      ['.gitlab-ci.yml', 'deploy:\n  script:\n    - kubectl apply -f k8s/\n', 'prod-deploy'],
      ['scripts/deploy.sh', '#!/bin/sh\nkubectl apply -f k8s/\n', 'prod-deploy'],
      ['scripts/deploy-prod.sh', '#!/bin/sh\nflyctl deploy\n', 'prod-deploy'],
    ]
    for (const [path, content, signal] of rows) expect(oneWaySignalsOf(path, content), `${path}: ${content}`).toContain(signal)
  })
})

// F16.
describe('the import graph is built from the edited file, never from a capped repo walk', () => {
  // F16.
  it('b -> a resolves in a 5,200-file repo, through deep tsconfig extends, Vite references, past 64 KB, dynamic and template imports, quoted aliases and Vue SFCs', () => {
    const big: Record<string, string> = { 'src/a.ts': 'export const x = 1\n', 'zz/b.ts': "import { x } from '../src/a'\nexport const y = x\n" }
    for (let i = 0; i < 5_200; i++) big[`aa/filler-${String(i).padStart(4, '0')}.txt`] = ''
    expect(repoImportsOf(dirOf(big))('zz/b.ts')).toEqual(['src/a.ts'])
    const a = { 'src/a.ts': 'export const x = 1\n' }
    const cases: [string, Record<string, string>, string, string[]][] = [
      ['extends x2', { ...a, 'tsconfig.json': '{ "extends": "./configs/base.json" }', 'configs/base.json': '{ "extends": "./paths.json" }', 'configs/paths.json': '{ "compilerOptions": { "baseUrl": "..", "paths": { "@/*": ["src/*"] } } }', 'src/b.ts': "import { x } from '@/a'\n" }, 'src/b.ts', ['src/a.ts']],
      ['extends x5', { ...a, 'tsconfig.json': '{ "extends": "./c1.json" }', 'c1.json': '{ "extends": "./c2.json" }', 'c2.json': '{ "extends": "./c3.json" }', 'c3.json': '{ "extends": "./c4.json" }', 'c4.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }', 'src/b.ts': "import { x } from '@/a'\n" }, 'src/b.ts', ['src/a.ts']],
      ['references', { ...a, 'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" }] }', 'tsconfig.node.json': '{ "include": ["vite.config.ts"] }', 'tsconfig.app.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }', 'src/b.ts': "import { x } from '@/a'\n" }, 'src/b.ts', ['src/a.ts']],
      ['past 64 KB', { ...a, 'src/b.ts': `${'// filler line\n'.repeat(6_000)}import { x } from './a'\n` }, 'src/b.ts', ['src/a.ts']],
      ['multi-line dynamic', { ...a, 'src/b.ts': "export const load = () => import(\n  './a'\n)\n" }, 'src/b.ts', ['src/a.ts']],
      ['template dynamic', { ...a, 'src/b.ts': 'export const load = () => import(`./a`)\n' }, 'src/b.ts', ['src/a.ts']],
      ['quoted alias', { ...a, 'src/b.ts': "import {\n  x as y,\n  'quoted-name' as z,\n} from './a'\n" }, 'src/b.ts', ['src/a.ts']],
      ['vue sfc', { ...a, 'src/App.vue': '<template><div/></template>\n<script setup lang="ts">\nimport { x } from \'./a\'\n</script>\n' }, 'src/App.vue', ['src/a.ts']],
    ]
    for (const [name, files, importer, expected] of cases) expect(repoImportsOf(dirOf(files))(importer), name).toEqual(expected)
    // A template with ${} is not a static specifier.
    expect(repoImportsOf(dirOf({ ...a, 'src/b.ts': 'export const load = n => import(`./${n}`)\n' }))('src/b.ts')).toEqual([])
  })

  // F16.
  it('a Vue SFC importer in a later wave needs a seam', () => {
    const t1 = checkTask('T1', { edit_targets: ['src/a.ts'] })
    const t2 = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/App.vue'] })
    expect(codesOf(planCheck({ tasks: [t1, t2], missionLiterals: [], importsOf: path => (path === 'src/App.vue' ? ['src/a.ts'] : []) }))).toEqual(['PLAN_CHECK_MISSING_SEAM'])
  })
})

// F17.
describe('bare on/off tokens count as a whole field; prose does not', () => {
  // F17.
  it('case/kind on|off in any case pass planCheck and the validator alike', () => {
    const sets: SpecCard['boundary_matrix'][] = [
      [row('8', 'ok', { case: 'on' }), row('8', 'ok', { case: 'off' })],
      [row('8', 'ok', { case: 'ON' }), row('8', 'ok', { case: 'OFF' })],
      [row('8', 'ok', { kind: 'on' as never }), row('8', 'ok', { case: 'x', kind: 'off' as never })],
      [row('8', 'ok', { kind: ' on_point ' as never }), row('8', 'ok', { case: 'x', kind: 'off_point' as never })],
      [row('8', 'ok', { kind: 'on-point' as never }), row('8', 'ok', { case: 'x', kind: 'Off-Point' as never })],
    ]
    for (const rows of sets) {
      expect(validateSpecCard({ ...cardOf(), boundary_matrix: rows }).ok, JSON.stringify(rows)).toBe(true)
      expect(planCheckTask(checkTask('T1', { contract: THRESHOLD, spec_card: { ...cardOf(), boundary_matrix: rows } })), JSON.stringify(rows)).toEqual([])
    }
    expect(codesOf(THRESHOLD_TASK([row('8', 'ok', { case: 'spot on point' }), row('8', 'ok', { case: 'way off point' })]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    expect(codesOf(THRESHOLD_TASK([row('8', 'ok', { case: 'turn it on' }), row('8', 'ok', { case: 'turn it off' })]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    expect(validateSpecCard({ ...cardOf(), boundary_matrix: [row('8', 'ok', { kind: 'middle' as never })] }).ok).toBe(false)
  })
})

// F18.
describe('the threshold trigger needs a comparison, not a word', () => {
  // F18.
  it('no-threshold prose demands no boundaries; real bounds still do', () => {
    const empty = cardOf({ boundary_matrix: [] })
    for (const contract of ['no limits here', 'Write the time-limited offer copy', 'Fix the typo in the minimum viable README', 'Raise the limit on our ambitions', 'Document the maximum effort we put in']) {
      expect(planCheckTask(checkTask('T1', { contract, spec_card: empty })), contract).toEqual([])
    }
    for (const contract of ['Return up to 10 rows', 'Reject passwords shorter than 8 chars', 'at least 8 chars', 'retries >= 3 fail', 'a limit of 5 requests per minute', 'maximum 3 retries', 'n < 10 is refused', 'exceeds 100 items', 'rate limit: 60/min']) {
      expect(codesOf(planCheckTask(checkTask('T1', { contract, spec_card: empty }))), contract).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    }
  })
})

// F19.
describe('seam residue: .d.ts is not a seam; a seam_contract must name a real upstream file', () => {
  // F19.
  it('shared .d.ts needs no seam; a README-only seam_contract does not silence a real seam', () => {
    const t1 = checkTask('T1', { edit_targets: ['src/gen/types.d.ts', 'src/store.ts'] })
    const t2 = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/gen/types.d.ts', 'src/api.ts'] })
    expect(planCheck({ tasks: [t1, t2], missionLiterals: [] })).toEqual([])
    const shared = checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/api.ts'], read_only_refs: ['src/store.ts'] })
    const readme = { ...shared, spec_card: cardOf({ seam_contract: { upstream_files: ['README.md'], invariant: 'x' } }) }
    expect(codesOf(planCheck({ tasks: [t1, readme], missionLiterals: [] }))).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    const real = { ...shared, spec_card: cardOf({ seam_contract: { upstream_files: ['src/store.ts'], invariant: 'put returns the row' } }) }
    expect(planCheck({ tasks: [t1, real], missionLiterals: [] })).toEqual([])
    const importsOf = (path: string) => (path === 'src/api.ts' ? ['src/store.ts'] : [])
    const viaImport = { ...checkTask('T2', { depends_on: ['T1'], edit_targets: ['src/api.ts'] }), spec_card: cardOf({ seam_contract: { upstream_files: ['README.md'], invariant: 'x' } }) }
    expect(codesOf(planCheck({ tasks: [t1, viaImport], missionLiterals: [], importsOf }))).toEqual(['PLAN_CHECK_MISSING_SEAM'])
  })
})

// F21.
describe('plant survivors of round 2 are now caught', () => {
  // P5/P7.
  it('an empty expected never pairs; whitespace runs collapse before comparing inputs', () => {
    const raw = (rows: unknown[]) => planCheckTask({ ...checkTask('T1', { contract: THRESHOLD }), spec_card: { ...cardOf(), boundary_matrix: rows as never } })
    expect(codesOf(raw([{ case: 'a', input: '8', expected: '' }, { case: 'b', input: '9', expected: 'rejected' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
    expect(codesOf(raw([{ case: 'a', input: 'len  8', expected: 'ok' }, { case: 'b', input: 'len 8', expected: 'rejected' }]))).toEqual(['PLAN_CHECK_MISSING_BOUNDARIES'])
  })

  // P9; #69: only the depends_on closure is upstream.
  it('a task outside the depends_on closure is never upstream', () => {
    const up = checkTask('T1', { edit_targets: ['packages/core/store.js'] })
    const down = checkTask('T3', { edit_targets: ['apps/api/handler.js'] })
    // An old-style wave placement that puts T1 before T3 is ignored.
    const waves = new Map([['T1', 1], ['T3', 2]])
    const byWave = { waveOf: (id: string) => waves.get(id) }
    expect(planCheck({ tasks: [up, down], missionLiterals: [], importsOf: () => ['packages/core/store.js'], ...byWave })).toEqual([])
  })

  // P33; #69: the board's waves are not a dependency, so a wave-only import is no seam at spawn either.
  it('SpawnGate admits a wave-only import (no depends_on) without a seam_contract', { timeout: 60_000 }, async () => {
    const repo = changelogRepo()
    const t1 = harnessTask('T1', ['packages/ledger/escrow.js', 'CHANGELOG.md'], { read_only_refs: ['docs/settlement.txt'] })
    const t2 = harnessTask('T2', ['apps/api/payout-handler.js', 'CHANGELOG.md'], { spec_card: { ...HARNESS_CARD, seam_contract: { upstream_files: ['packages/ledger/escrow.js'], invariant: 'settle(a) returns the escrow' } } })
    expect(await planReplay(repo, [t1, t2], harnessBoard())).toBe('PLANNED')
    await updateBoard(repo.root, draft => {
      draft.wave_number = 2
      ;Object.assign(draft.waves[0] as object, { phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: repo.git('rev-parse', 'HEAD') })
      ;(draft.tasks.T1 as { status: string }).status = 'DONE'
    })
    const packetsPath = join(repo.root, '.swarm', 'task-packets.json')
    const file = JSON.parse(readFileSync(packetsPath, 'utf8')) as { packets: TaskPacket[] }
    delete (file.packets.find(packet => packet.task_id === 'T2') as TaskPacket).spec_card?.seam_contract
    // The plan check passes, so admission reaches the next step, which this fixture leaves unset (no staging worktree).
    const refused = await admitEdited(repo.root, file, 'T2', 2)
    expect(refused?.code, refused?.message).toBe('STAGING_BRANCH_MISSING')
    expect(refused?.message).not.toContain('MISSING_SEAM')
  })

  // P32; #69: a merged task outside the depends_on closure is no seam for a replanned task.
  it('a replan does not count merged tasks as upstream without depends_on', { timeout: 60_000 }, async () => {
    const repo = changelogRepo()
    expect(await planReplay(repo, [harnessTask('T1', ['packages/ledger/escrow.js'])], harnessBoard())).toBe('PLANNED')
    await updateBoard(repo.root, draft => {
      draft.wave_number = 1
      ;Object.assign(draft.waves[0] as object, { phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: repo.git('rev-parse', 'HEAD') })
      ;(draft.tasks.T1 as { status: string }).status = 'DONE'
    })
    const task = harnessTask('T2', ['apps/api/payout-handler.js'], { produces_proofs: [] })
    const receipt = (await measureTask({ manifest: task, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    let refused: CswarmError | undefined
    try {
      await replanRemainingWaves({ repoRoot: repo.root, tasks: [{ ...task, receipt_hash: receipt.receipt_hash }], fromWave: 2, stagingHead: repo.git('rev-parse', 'HEAD') })
    } catch (error) {
      refused = error as CswarmError
    }
    expect(refused?.code, refused?.message).toBeUndefined()
  })
})

// W1-A r2.
describe('evidence replay: the two rejected Opus orch-w1 drafts', () => {
  const replay = (name: string): { root: string; tasks: PlanCheckTask[] } => {
    const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', `phase16-audit-${name}.json`), 'utf8')) as { files: Record<string, string>; tasks: PlanCheckTask[] }
    return { root: dirOf(fixture.files), tasks: fixture.tasks }
  }

  it('both drafts pass plan-check (no false one_way or seam refusal); the real doors are still enforced', () => {
    // FIX-FINAL: no false one_way, seam or NEEDS_CHECK refusal (T4 is a YAML-only one_way door).
    // FIX-FINAL-3 (F8): the torture draft's sprayed literals are a warning, not an issue.
    for (const name of ['torture', 'seam-live']) {
      const { root, tasks } = replay(name)
      const found = planCheck({ tasks, missionLiterals: [], importsOf: repoImportsOf(root), oneWaySignals: repoOneWaySignals(root) }).map(issue => `${issue.task_id}:${issue.code}`)
      expect(found, name).toEqual([])
      expect(planCheckWarnings({ tasks }).map(item => item.code), name).toEqual(name === 'torture' ? ['PLAN_CHECK_SPRAYED_LITERALS'] : [])
      expect(planCheck({ tasks: trimTortureLiterals(tasks), missionLiterals: [], importsOf: repoImportsOf(root), oneWaySignals: repoOneWaySignals(root) }), name).toEqual([])
    }
    const { root, tasks } = replay('torture')
    const signals = repoOneWaySignals(root)
    expect(signals('packages/ledger/escrow.js')).toEqual(['money'])
    expect(signals('.github/workflows/release.yml')).toEqual(['prod-deploy'])
    const downgraded = trimTortureLiterals(tasks).map(task => (task.task_id === 'T4' ? { ...task, spec_card: { ...(task.spec_card as Record<string, unknown>), door_type: 'two_way' } } : task)) as PlanCheckTask[]
    // v0.2 E10.7 (#30): the downgraded door is reported as an advisory, never refused.
    expect(planCheck({ tasks: downgraded, missionLiterals: [], importsOf: repoImportsOf(root), oneWaySignals: signals })).toEqual([])
    expect(codesOf(planCheckAdvisories({ tasks: downgraded, missionLiterals: [], importsOf: repoImportsOf(root), oneWaySignals: signals }))).toEqual(['PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'])
  })
})

// W1-A r2.
describe('plant survivors: author-ish calls and docs under migrations/', () => {
  // P21.
  it('author-ish calls are not auth; authorize() still is', () => {
    expect(oneWaySignalsOf('src/author.ts', 'export const byline = post => authorName(post) + authorship(post)\n')).toEqual([])
    expect(oneWaySignalsOf('src/routes.ts', 'export const guard = req => authorize(req.user, "orders:write")\n')).toEqual(['auth'])
  })

  // P38.
  it('docs (.md, .mdx, .markdown, any case) are two-way even under migrations/', () => {
    for (const path of ['migrations/README.md', 'migrations/notes.mdx', 'migrations/notes.markdown', 'migrations/GUIDE.MD', 'migrations/Guide.Mdx']) expect(oneWaySignalsOf(path, 'DROP TABLE users;\n'), path).toEqual([])
    expect(oneWaySignalsOf('migrations/004_drop.sql', 'DROP TABLE users;\n')).toEqual(['schema', 'destructive-db'])
  })
})

// =============================================================================================
// W1-A judge findings (round 3): F23..F30 and the five plant survivors.

const READ = (path: string): string => readFileSync(join(import.meta.dirname, '..', path), 'utf8')
// v0.1.18: the fastest of 3 calls: a budget is the scan's own cost, not a loaded machine's scheduling noise.
const timed = <T>(run: () => T): { value: T; ms: number } => fastestOf(run)

// F23.
describe('a two_way task that edits a money file (v0.2 #30: an advisory, not a refusal)', () => {
  // F23.
  it('a task relabelled two_way over a.balanceCents -= fee is admitted; the door is only an advisory', { timeout: 60_000 }, async () => {
    const repo = harnessRepo()
    expect(await planReplay(repo, [harnessTask('T1', ['packages/ledger/escrow.js'])], harnessBoard())).toBe('PLANNED')
    await updateBoard(repo.root, draft => {
      draft.wave_number = 1
    })
    const packetsPath = join(repo.root, '.swarm', 'task-packets.json')
    const file = JSON.parse(readFileSync(packetsPath, 'utf8')) as { packets: TaskPacket[] }
    ;((file.packets.find(packet => packet.task_id === 'T1') as TaskPacket).spec_card as { door_type: string }).door_type = 'two_way'
    const receipts: BudgetReceipt[] = []
    const refused = await admitEdited(repo.root, file, 'T1', 1, receipts)
    // v0.2 E10.7 (#30, D4): the door classifier is a heuristic: the re-measure admits the relabelled
    // packet and lists the door as its warning, naming the task, file and signal.
    expect(receipts.map(receipt => receipt.verdict)).toEqual(['ADMIT'])
    const doors = (receipts[0]?.warnings ?? []).filter(warning => warning.startsWith('PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR: '))
    expect(doors.map(warning => /: (T\w+): edits (\S+) \(([^)]*)\)/.exec(warning)?.slice(1))).toEqual([['T1', 'packages/ledger/escrow.js', 'money']])
    // SpawnGate's plan check lets it through too: its next stop is this fixture's missing staging branch.
    expect(refused?.code, refused?.message).toBe('STAGING_BRANCH_MISSING')
  })
})

// F24.
describe('door precision: the product\'s own files and plain counters are not doors', () => {
  // F24.
  it('supervisor/proof-ledger.ts, mission-validate.ts and plan-prep.ts are not doors', () => {
    for (const path of ['supervisor/proof-ledger.ts', 'supervisor/mission-validate.ts', 'supervisor/plan-prep.ts', 'shared/ui-state.ts']) expect(oneWaySignalsOf(path, READ(path)), path).toEqual([])
  })

  // F24.
  it('counter arithmetic, lexers and scope helpers are not doors; real money files still are', () => {
    expect(oneWaySignalsOf('src/accounts/list.ts', 'export const pages = (total, pageSize) => Math.ceil(total / pageSize)\n')).toEqual([])
    expect(oneWaySignalsOf('src/ledger/tally.ts', 'export function count(tally) { tally.total += 1; return total + pick(tally) }\n')).toEqual([])
    expect(oneWaySignalsOf('src/lb/round-robin.ts', 'export function next(node) { node.balance += 1; return node }\n')).toEqual([])
    expect(oneWaySignalsOf('src/ui/gauge.tsx', 'export class Gauge { reset() { this.balance = 0 } }\n')).toEqual([])
    expect(oneWaySignalsOf('src/lexer.ts', 'export const tok = (type, text) => createToken(type, text)\n')).toEqual([])
    expect(oneWaySignalsOf('src/walk.ts', 'export const go = node => ensureScope(node)\n')).toEqual([])
    expect(oneWaySignalsOf('src/rx.ts', 'export const PAY = /\\bstripe\\s*\\.\\s*charges\\b|createHmac\\(|fs\\.rmSync\\(/\nexport const half = (a) => a / 2\n')).toEqual([])
    expect(oneWaySignalsOf('src/ledger/post.ts', 'export function post(a, fee) {\n  a.balanceCents -= fee\n}\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/accounts/debit.ts', 'export function debit(a, n) {\n  a.total -= n\n}\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/pay.ts', 'export const go = (card, n) => stripe.charges.create({ card, amount: n })\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/pay.ts', 'export const go = (card, n) => chargeCard(card, n)\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/auth.ts', 'export const ok = (u, p) => hasPermission(u, p)\n')).toEqual(['auth'])
  })

  // F24/P6.
  it('`balance ===` is not a mutation, even in a money-scoped path', () => {
    // FIX-FINAL 5a: `wallet` is now a strong path word (a door alone), so the weak `ledger` scope holds the row.
    expect(oneWaySignalsOf('src/wallet/check.ts', 'export const empty = a => a.balance === 0\n')).toEqual(['money'])
    expect(oneWaySignalsOf('src/ledger/check.ts', 'export const empty = a => a.balance === 0\nexport const big = a => a.balance !== 5\n')).toEqual([])
    expect(oneWaySignalsOf('src/ledger/check.ts', 'export const reset = a => { a.balance = 0 }\n')).toEqual(['money'])
  })

  // F24/P14.
  it('`area` is not a money word, even in a money-scoped path', () => {
    expect(oneWaySignalsOf('src/accounts/layout.ts', 'export function grow(box, pad) { box.area += pad }\n')).toEqual([])
    expect(oneWaySignalsOf('src/checkout/layout.ts', 'export const half = box => box.area * 2\n')).toEqual([])
  })
})

// F25.
describe('scans are linear on huge generated files', () => {
  // F25.
  it('a 30k-line `export const Ki = i` file scans in under 1 s (imports and door signals)', () => {
    const big = Array.from({ length: 30_000 }, (_, i) => `export const K${i} = ${i}`).join('\n') + '\n'
    const root = dirOf({ 'src/gen.ts': big, 'src/real.ts': "import { a } from './a'\n" })
    const imports = timed(() => repoImportsOf(root)('src/gen.ts'))
    expect(imports.value).toEqual([])
    expect(imports.ms).toBeLessThan(1000)
    const doors = timed(() => oneWaySignalsOf('src/gen.ts', big))
    expect(doors.value).toEqual([])
    expect(doors.ms).toBeLessThan(1000)
  })

  // F25.
  it('30k `export type` lines and an 850 KB single SQL-ish string stay under 1 s', () => {
    const types = Array.from({ length: 30_000 }, (_, i) => `export type T${i} = number`).join('\n') + '\n'
    expect(timed(() => oneWaySignalsOf('src/types.ts', types)).ms).toBeLessThan(1000)
    const sql = `export const s = "${'UPDATE t SET a=1 '.repeat(55_000)}"\n`
    const found = timed(() => oneWaySignalsOf('src/sql.ts', sql))
    expect(found.ms).toBeLessThan(1000)
    expect(found.value).toEqual([])
  })

  // F25.
  it('multi-line named imports still resolve', () => {
    const root = dirOf({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': "import {\n  a,\n  b,\n} from './a'\nexport {\n  a,\n}\n  from './a'\n" })
    expect(repoImportsOf(root)('src/b.ts')).toEqual(['src/a.ts'])
  })
})

// F26.
describe('a path alone never makes a file schema', () => {
  // F26.
  it('migration-ish paths need SQL/DDL or migration-API content', () => {
    expect(oneWaySignalsOf('src/migration/progress-bar.tsx', 'export const Bar = () => <div className="bar" />\n')).toEqual([])
    expect(oneWaySignalsOf('src/migrations/index.ts', 'export const all = [first, second]\n')).toEqual([])
    expect(oneWaySignalsOf('db/migrations/README.sql', '-- notes only\n')).toEqual([])
    expect(oneWaySignalsOf('db/migrations/2024_add_users.ts', "export const up = k => k.schema.createTable('users', t => t.increments())\n")).toEqual(['schema'])
    expect(oneWaySignalsOf('db/migrate/20240101_add_col.rb', 'class A < ActiveRecord::Migration[7.0]\n  def change\n    add_column :users, :age, :integer\n  end\nend\n')).toEqual(['schema'])
    expect(oneWaySignalsOf('alembic/versions/abc_add.py', "def upgrade():\n    op.add_column('users', sa.Column('age', sa.Integer()))\n")).toEqual(['schema'])
    expect(oneWaySignalsOf('db/migrations/001.ts', "export const up = db => db.exec('CREATE TABLE t (id int)')\n")).toEqual(['schema'])
    expect(oneWaySignalsOf('prisma/schema.prisma', 'model User {\n  id Int @id\n}\n')).toEqual(['schema'])
  })

  // F26/P5.
  it('a .sql file is schema only with a real DDL/DML statement', () => {
    expect(oneWaySignalsOf('db/seed/notes.sql', '\\connect app\nBEGIN;\nCOMMIT;\n')).toEqual([])
    expect(oneWaySignalsOf('reports/monthly.sql', 'SELECT id, total FROM orders;\n')).toEqual([])
    expect(oneWaySignalsOf('db/001.sql', 'CREATE TABLE t (id int);\n')).toEqual(['schema'])
  })
})

// F27.
describe('destructive-db wants SQL, not UI text', () => {
  // F27.
  it('UI text in code is not destructive-db; uppercase SQL strings still are', () => {
    expect(oneWaySignalsOf('src/ui/cart.ts', "export const label = 'Delete from cart'\nexport const t2 = 'Truncate table of contents'\n")).toEqual([])
    expect(oneWaySignalsOf('src/db.ts', "export const wipe = db => db.exec('DELETE FROM sessions;')\n")).toEqual(['destructive-db'])
  })

  // F27.
  it('aliased DELETE and multi-table TRUNCATE in .sql are destructive-db', () => {
    expect(oneWaySignalsOf('ops/prune.sql', "DELETE FROM audit_log a WHERE a.at < now() - interval '1 year';\n")).toContain('destructive-db')
    expect(oneWaySignalsOf('ops/wipe.sql', 'TRUNCATE users, orders;\n')).toContain('destructive-db')
    expect(oneWaySignalsOf('ops/wipe.sql', 'truncate table users;\n')).toContain('destructive-db')
  })
})

// F28.
describe('test paths at any depth', () => {
  // F28.
  it('nested e2e, cypress, playwright, __tests__, testing, mocks and the usual test files are tests', () => {
    const rm = "import { rmSync } from 'node:fs'\nrmSync(dir, { recursive: true })\n"
    for (const path of ['packages/api/e2e/a.ts', 'apps/web/cypress/support.ts', 'apps/web/playwright/a.ts', 'src/__tests__/a.ts', 'src/testing/helpers.ts', 'src/mocks/db.ts', 'src/a.e2e.ts', 'pkg/conftest.py', 'src/setupTests.ts', 'jest.setup.ts', 'packages/api/spec/a_spec.rb', 'app/tests.py', 'src/main/FooTest.java', 'e2e/root.ts']) expect(oneWaySignalsOf(path, rm), path).toEqual([])
    expect(oneWaySignalsOf('src/spec/openapi.ts', rm)).toEqual(['destructive-fs'])
    expect(oneWaySignalsOf('src/contest.ts', rm)).toEqual(['destructive-fs'])
  })
})

// F29.
describe('auth and destructive recall restored', () => {
  const auth = (path: string, text: string) => oneWaySignalsOf(path, text)
  // F29.
  it('auth libraries, JWT helpers, verifyToken, subtle.sign and permission lists signal auth', () => {
    expect(auth('src/a.ts', "import { sign, verify } from 'jsonwebtoken'\nexport const t = u => sign(u, k)\n")).toEqual(['auth'])
    expect(auth('src/a.ts', "import { SignJWT } from 'jose'\nexport const t = u => new SignJWT(u)\n")).toEqual(['auth'])
    expect(auth('src/a.ts', "const bcrypt = require('bcrypt')\nexport const h = p => bcrypt.hashSync(p)\n")).toEqual(['auth'])
    expect(auth('src/a.ts', "import { hash } from 'argon2'\nexport const h = hash\n")).toEqual(['auth'])
    expect(auth('src/a.ts', "import passport from 'passport'\nexport default passport\n")).toEqual(['auth'])
    expect(auth('src/a.ts', "import NextAuth from 'next-auth'\nexport default NextAuth\n")).toEqual(['auth'])
    expect(auth('src/a.ts', 'export const ok = async (t, k) => (await jwtVerify(t, k)).payload\n')).toEqual(['auth'])
    expect(auth('src/middleware/auth.ts', 'export const guard = (req, next) => { const u = verifyToken(req.token); return next(u) }\n')).toEqual(['auth'])
    expect(auth('src/a.ts', "export const s = (k, d) => crypto.subtle.sign('HMAC', k, d)\n")).toEqual(['auth'])
    expect(auth('src/a.ts', "export const can = u => u.permissions.includes('orders:write')\n")).toEqual(['auth'])
  })

  // F29.
  it('a type-only import, a plain string and a comment mentioning the libraries are not auth', () => {
    expect(auth('src/a.ts', "import type { JWTPayload } from 'jose'\nexport type P = JWTPayload\n")).toEqual([])
    expect(auth('src/a.ts', "// import { sign } from 'jsonwebtoken'\nexport const note = \"use jsonwebtoken\"\n")).toEqual([])
    expect(auth('src/a.ts', "import { sign } from './jsonwebtoken-shim'\nexport const s = sign\n")).toEqual([])
  })

  // F29.
  it('named fs imports, fs-extra, spawnSync rm -rf and sequelize sync force are destructive', () => {
    expect(auth('src/a.ts', "import { rm } from 'node:fs/promises'\nexport const wipe = d => rm(d, { recursive: true })\n")).toEqual(['destructive-fs'])
    expect(auth('src/a.ts', "import { unlink as del } from 'fs'\nexport const wipe = f => del(f, () => {})\n")).toEqual(['destructive-fs'])
    expect(auth('src/a.ts', "const { rmdir } = require('fs/promises')\nexport const wipe = f => rmdir(f)\n")).toEqual(['destructive-fs'])
    expect(auth('src/a.ts', "import { remove, emptyDirSync } from 'fs-extra'\nexport const wipe = d => { emptyDirSync(d); return remove(d) }\n")).toEqual(['destructive-fs'])
    expect(auth('src/a.ts', "import fse from 'fs-extra'\nexport const wipe = d => fse.remove(d)\n")).toEqual(['destructive-fs'])
    expect(auth('src/a.ts', "import { spawnSync } from 'node:child_process'\nexport const wipe = d => spawnSync('rm', ['-rf', d])\n")).toEqual(['destructive-fs'])
    expect(auth('src/a.ts', "import { sequelize } from './db'\nexport const reset = () => sequelize.sync({ force: true })\n")).toEqual(['destructive-db'])
  })

  // F29.
  it('build-output removals, a local rm, a method rm and a plain sync stay two-way', () => {
    expect(auth('src/a.ts', "import { rm } from 'node:fs/promises'\nexport const clean = () => rm('dist', { recursive: true })\n")).toEqual([])
    expect(auth('src/a.ts', "import { spawnSync } from 'node:child_process'\nexport const clean = () => spawnSync('rm', ['-rf', 'dist'])\n")).toEqual([])
    expect(auth('src/a.ts', 'const rm = (x) => x\nexport const y = rm(1)\nexport const z = db.rm(2)\n')).toEqual([])
    expect(auth('src/a.ts', 'export const s = () => sequelize.sync()\nexport const t = () => sequelize.sync({ force: false })\n')).toEqual([])
    expect(auth('src/a.ts', "import { remove } from './list'\nexport const w = i => remove(i)\n")).toEqual([])
  })
})

// F30.
describe('one safe serializer, a revoked Proxy and a generic then a digit', () => {
  const revoked = (): object => {
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    return proxy
  }

  // F30.
  it('formatErrorDetail(s), CswarmError, messageOf and errorJson never throw on a revoked Proxy', () => {
    expect(() => formatErrorDetail(revoked())).not.toThrow()
    expect(() => formatErrorDetails([revoked()])).not.toThrow()
    expect(() => formatErrorDetails(revoked())).not.toThrow()
    expect(() => new CswarmError('X', 'refused', revoked())).not.toThrow()
    expect(() => new CswarmError('X', 'refused', [revoked(), 'ok'])).not.toThrow()
    expect(() => messageOf(revoked())).not.toThrow()
    expect(() => errorJson(revoked())).not.toThrow()
    expect(JSON.parse(errorJson(revoked())).error.code).toBe('INTERNAL_ERROR')
    expect(errorJson(new CswarmError('X', 'refused', revoked()))).not.toContain('[object Object]')
  })

  // F30.
  it('THRESHOLD_LOGIC does not fire on `Promise<number> 3`, still fires on real thresholds', () => {
    expect(THRESHOLD_LOGIC.test('Return a Promise<number> 3 times')).toBe(false)
    expect(THRESHOLD_LOGIC.test('Map<string, number> 3 entries')).toBe(false)
    expect(THRESHOLD_LOGIC.test('reject when len > 8')).toBe(true)
    expect(THRESHOLD_LOGIC.test('accept x<5')).toBe(true)
    expect(THRESHOLD_LOGIC.test('Promise<number> and then x > 3')).toBe(true)
  })

  // F30.
  it('a thrown plain object through the deterministic runner prints its fields, never [object Object]', async () => {
    const repo = tempRepo()
    const result = await runDeterministicCommand({ cmd: 'node -e 0', cwd: repo.root, logPath: join(repo.root, '.swarm', 'logs', 'x.log'), onZeroTokenStep: () => Promise.reject({ code: 'EPLAIN', hint: 'disk' }) })
    expect(result.zeroTokenStepError).toBe('{"code":"EPLAIN","hint":"disk"}')
  })

  // F30.
  it('the remaining String(error) sites are gone', () => {
    // Tripwire, not a proof (INTEG-1 F1): it now also refuses a bare String(<caught value>) in every
    // supervisor/, shared/ and hooks/ source file, not only the old instanceof ternary.
    // A source-code pattern (the old `x instanceof Error ? x.message : String(x)` ternary), not prose.
    const stringTernary = /instanceof Error \? [\w.]+\.message(?:\.split\([^)]*\)\[0\])? : String\(/
    for (const path of ['supervisor/agent-lint.ts', 'supervisor/workflow-audit.ts', 'supervisor/verify-ledger.ts', 'supervisor/worktree-manager.ts', 'shared/ndjson.ts', 'supervisor/cli.ts', 'supervisor/deterministic-runner.ts', 'shared/gh-format.ts']) {
      expect(READ(path), path).not.toMatch(stringTernary)
    }
    const sources = ['supervisor', 'shared', 'hooks'].flatMap(dir => readdirSync(join(import.meta.dirname, '..', dir)).filter(name => /\.ts$/.test(name)).map(name => `${dir}/${name}`))
    expect(sources.length).toBeGreaterThan(40)
    for (const path of sources) expect(READ(path), path).not.toMatch(/\bString\(\s*(?:error|err|e|cause|caught|thrown)\s*\)/)
  })

  // F30 (INTEG-1 F1).
  it('an unreadable verify/agent-lint.json reports the safe thrown text, never String(error)\'s "Error: " prefix', () => {
    const root = dirOf({ 'src/a.js': 'export const a = 1\n' })
    mkdirSync(join(root, 'verify', 'agent-lint.json'), { recursive: true })
    const { rules, errors } = loadAgentLintRules(root)
    expect(rules).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]?.split(': ').slice(0, 3)).toEqual(['verify/agent-lint.json', 'unreadable', 'EISDIR'])
    expect(errors[0]).not.toContain('Error: ')
  })

  // F30.
  it('shared/ keeps 0 Node/npm imports', () => {
    for (const path of ['shared/ndjson.ts', 'shared/gh-format.ts', 'shared/safe-json.ts']) expect(READ(path), path).not.toMatch(/from ['"](?:node:|[a-z@])/)
  })
})

// W1-A r4 F31/F34 (integration).
describe('linear spawn-rm scan; fs-extra, execFile and restoreStaging survivors', () => {
  // F31.
  it('a 900 KB line of unclosed spawnSync(\'rm\', [ calls scans in linear time (25 s before)', { timeout: 120_000 }, () => {
    const line = "spawnSync('rm', [ ".repeat(50_000)
    expect(line.length).toBeGreaterThan(890_000)
    const started = performance.now()
    expect(oneWaySignalsOf('src/a.ts', `import { spawnSync } from 'node:child_process'\n${line}\n`)).toEqual([])
    // Generous: linear is well under a second unloaded; the quadratic scan took ~25 s.
    expect(performance.now() - started).toBeLessThan(8_000)
  })

  // F31.
  it('the bounded argv read still finds a real rm -rf (newline before the comma, long argv) and still skips build output', () => {
    expect(oneWaySignalsOf('src/a.ts', "import { spawnSync } from 'node:child_process'\nexport const wipe = d => spawnSync('rm'\n  , ['-rf', d])\n")).toEqual(['destructive-fs'])
    expect(oneWaySignalsOf('src/a.ts', `import { spawnSync } from 'node:child_process'\nexport const wipe = d => spawnSync('rm', ['-rf', ${"'-v', ".repeat(100)}d])\n`)).toEqual(['destructive-fs'])
    expect(oneWaySignalsOf('src/a.ts', "import { spawnSync } from 'node:child_process'\nexport const clean = () => spawnSync('rm', ['-rf', 'dist'])\n")).toEqual([])
  })

  // F34 Q2.
  it('a named fs-extra emptyDir import alone is a remover', () => {
    expect(oneWaySignalsOf('src/a.ts', "import { emptyDir } from 'fs-extra'\nexport const wipe = d => emptyDir(d)\n")).toEqual(['destructive-fs'])
  })

  // F34 Q3.
  it('execFileSync and execFile of rm -rf on a variable are doors', () => {
    expect(oneWaySignalsOf('src/a.ts', "import { execFileSync } from 'node:child_process'\nexport const wipe = d => execFileSync('rm', ['-rf', d])\n")).toEqual(['destructive-fs'])
    expect(oneWaySignalsOf('src/a.ts', "import { execFile } from 'node:child_process'\nexport const wipe = d => execFile('rm', ['-rf', d], () => {})\n")).toEqual(['destructive-fs'])
  })

  // F34 Q12 (tripwire, not a proof).
  it('restoreStaging reports a git failure through thrownText, never String(error)', () => {
    const body = /function\* restoreStagingOp\([\s\S]*?\n}\n/.exec(READ('supervisor/worktree-manager.ts'))?.[0] ?? ''
    expect(body).toContain('return thrownText(error).split')
    expect(body).not.toMatch(/String\(error\)/)
  })
})

// W1-A r3 · plant survivor P1.
describe('tsconfig extends depth', () => {
  // P1.
  it('five extends hops resolve a paths alias, six do not', () => {
    const chain = (hops: number): Record<string, string> => {
      const files: Record<string, string> = { 'src/a.ts': 'export const a = 1\n', 'src/b.ts': "import { a } from '@/a'\n", 'tsconfig.json': '{ "extends": "./c1.json" }' }
      for (let k = 1; k < hops; k++) files[`c${k}.json`] = `{ "extends": "./c${k + 1}.json" }`
      files[`c${hops}.json`] = '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }'
      return files
    }
    expect(repoImportsOf(dirOf(chain(5)))('src/b.ts')).toEqual(['src/a.ts'])
    expect(repoImportsOf(dirOf(chain(6)))('src/b.ts')).toEqual([])
  })
})
