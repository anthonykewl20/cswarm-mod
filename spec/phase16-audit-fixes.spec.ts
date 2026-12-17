// v0.1.16 audit closure (INTEG-3): one describe per audit bug id, P0-1 .. P2-16. Each holds the
// smallest end-to-end repro of the audited defect asserting the fixed behaviour; the deep suites
// stay in spec/phase16-audit-fixes-*.spec.ts. P0-1 and P2-15 replay the exact rejected Opus orch-w1
// drafts (spec/fixtures/phase16-audit-{torture,seam-live}.json) through plan-check. Every describe
// turns red when its fix hunk is reverted (INTEG-3 revert-to-red sweep). Temp git repos, scripted
// agents, offline measurement: zero live model or API calls.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { canonicalJson } from '../shared/canonical'
import { telemetryArtifactDir, telemetryRecordId } from '../shared/schemas'
import type { BudgetReceipt, OutcomeAnchor, SpecCard, TaskPacket, TelemetryOutcome } from '../shared/schemas'
import { PANE_OPEN_SIZE } from '../shared/ui-state'
import { AGENT_LINT_FILE, runAgentLint } from '../supervisor/agent-lint'
import type { ChangedFile } from '../supervisor/agent-lint'
import { measureTask } from '../supervisor/measure-task'
import { mineLintProposals } from '../supervisor/mine-lints'
import { mutantOutcome, mutantsHold, realKills, revertOutcome } from '../supervisor/one-way-proof'
import { planCheck, planCheckTask } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { repoImportsOf } from '../supervisor/plan-prep'
import { planWaves, repoOneWaySignals } from '../supervisor/plan-waves'
import type { PlanIssue } from '../supervisor/plan-waves'
import { CswarmError, formatErrorDetails, loadPolicy } from '../supervisor/support'
import { outcomesPath, readTelemetryOutcomes } from '../supervisor/telemetry'
import { PLANNER_MAX_ATTEMPTS } from '../supervisor/planner/activity'
import type { AgentTransportRequest } from '../supervisor/transport'
import { filesSha256, mutantVerdict, pinnedFiles, readVerifyLedger, serializeVerifyLedger, verifyCover, verifyMain, verifyRun } from '../supervisor/verify-ledger'
import type { VerifyRow } from '../supervisor/verify-ledger'
import { CLI, SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, trimTortureLiterals, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, runCli, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

// =============================================================================================
// Shared fixtures (the replayed Opus drafts and small builders)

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
const tagged = (issues: readonly PlanIssue[]) => issues.map(issue => `${issue.task_id ?? '-'}:${issue.code}`)

// #129 (design §3.13): refusals, warnings and verify lines are asserted by the fields they carry.
// Each reader is anchored and strict: text of another shape reads as null, so the test fails.

/** The PLAN_CHECK_SPRAYED_LITERALS warning: `n literals ("a", "b" (+k)) are each in ... of m or more tasks (T1, T2); keep ...[; <plan_waves tail>]`. */
function sprayOf(message: string | undefined): { count: number; named: string[]; more: number; min: number; tasks: string[]; tail: string | null } | null {
  const m = /^(\d+) literals \((.+?)(?: \(\+(\d+)\))?\) are each in the spec_card\.verbatim_literals of (\d+) or more tasks \(([^)]+)\); keep in each task's verbatim_literals only the literals its own edit_targets must contain \(agent-lint fails a task whose files lack one\)(?:; (the plan is written: .+))?$/.exec(message ?? '')
  if (m === null) return null
  let named: unknown
  try {
    named = JSON.parse(`[${m[2]}]`)
  } catch {
    return null
  }
  return Array.isArray(named) && named.every(item => typeof item === 'string')
    ? { count: Number(m[1]), named: named as string[], more: m[3] === undefined ? 0 : Number(m[3]), min: Number(m[4]), tasks: (m[5] as string).split(', '), tail: m[6] ?? null }
    : null
}
/** One `verify run` line: `<VERDICT> <id>. [<CODE>: ]<rest>`. */
function verifyLineOf(line: string | undefined): { verdict: string; id: string; code: string | null; rest: string } | null {
  const m = /^(pass|FAIL) ([\w.-]+?)\. (?:([A-Z][A-Z_]+): )?(.+)$/.exec(line ?? '')
  return m === null ? null : { verdict: m[1] as string, id: m[2] as string, code: m[3] ?? null, rest: m[4] as string }
}
/** A survivor `path:line <mutation>`. */
function survivorOf(text: string): { file: string; line: number; mutation: string } | null {
  const m = /^(\S+):(\d+) (\S+)$/.exec(text)
  return m === null ? null : { file: m[1] as string, line: Number(m[2]), mutation: m[3] as string }
}
/** PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS's note: `0/t planted mutants made the model fail an assertion (t/s sites[; x not counted without a real kill]); survived: ...; the model never checks what the code returns`. */
function insensitiveNoteOf(rest: string | undefined): { tested: number; sites: number; uncounted: string[]; survived: (ReturnType<typeof survivorOf>)[] } | null {
  const m = /^0\/(\d+) planted mutants made the model fail an assertion \(\1\/(\d+) sites(?:; (.+) without a real kill)?\); survived: (.*); the model never checks what the code returns$/.exec(rest ?? '')
  return m === null ? null : { tested: Number(m[1]), sites: Number(m[2]), uncounted: m[3] === undefined ? [] : m[3].split('; '), survived: (m[4] as string).split(', ').map(survivorOf) }
}
/** SURVIVING_MODEL_MUTANT's note on an exhaustive claim: `k/t mutants killed; survived: ...; strengthen the model or set the row's tier to bounded`. */
function survivingNoteOf(rest: string | undefined): { killed: number; tested: number; survived: (ReturnType<typeof survivorOf>)[] } | null {
  const m = /^(\d+)\/(\d+) mutants killed; survived: (.*); strengthen the model or set the row's tier to bounded$/.exec(rest ?? '')
  return m === null ? null : { killed: Number(m[1]), tested: Number(m[2]), survived: (m[3] as string).split(', ').map(survivorOf) }
}
/** A passing model line's rest: `<kind>, <tier>[ (not a proof)] (<n> states[, ...])`. */
function passDetailOf(rest: string | undefined): { kind: string; tier: string; states: number } | null {
  const m = /^(block|seam|test), (exhaustive|bounded \(not a proof\)|sampled) \((\d+) states(?:, .+)?\)$/.exec(rest ?? '')
  return m === null ? null : { kind: m[1] as string, tier: (m[2] as string).split(' ')[0] as string, states: Number(m[3]) }
}
/** `ONE_WAY_DOOR_UNPROVEN: <task>: one-way door: k killed + t timed out of n sampled changed-line mutant(s)[ (c of the killed crashed: not a real kill)] of <files>; needs >= 1 real kill: ...`. */
function oneWayUnprovenOf(reason: string | undefined): { task: string; killed: number; timedOut: number; tested: number; crashed: number; files: string } | null {
  const m = /^ONE_WAY_DOOR_UNPROVEN: (\S+): one-way door: (\d+) killed \+ (\d+) timed out of (\d+) sampled changed-line mutant\(s\)(?: \((\d+) of the killed crashed: not a real kill\))? of (.+?); needs >= 1 real kill: /.exec(reason ?? '')
  return m === null ? null : { task: m[1] as string, killed: Number(m[2]), timedOut: Number(m[3]), tested: Number(m[4]), crashed: m[5] === undefined ? 0 : Number(m[5]), files: m[6] as string }
}
/** The `BROKEN (missing covered file: <path>) <id>` line of `verify run`. */
function brokenLineOf(line: string): { missing: string; id: string } | null {
  const m = /^BROKEN \(missing covered file: (\S+)\) (\S+)$/.exec(line)
  return m === null ? null : { missing: m[1] as string, id: m[2] as string }
}
/** A message's detail bullets: every line after the head is `- <item>`; an issue item reads `<task>: <CODE>: <message>`. */
function bulletsOf(message: string): { head: string; items: (string | { task: string; code: string; message: string })[] } | null {
  const [head, ...rest] = message.split('\n')
  if (head === undefined || rest.some(line => !line.startsWith('- '))) return null
  return {
    head,
    items: rest.map(line => {
      const m = /^- (\S+): ([A-Z][A-Z_]+): (.+)$/.exec(line)
      return m === null ? line.slice(2) : { task: m[1] as string, code: m[2] as string, message: m[3] as string }
    }),
  }
}
/** PLAN_CHECK_INCOMPLETE_ERROR_PARTITION's message `<task>: error_partition has no "otherwise:" rule for the errors it does not name[; <repair advice>]`. */
function partitionGapOf(message: string | undefined): { task: string; advice: string | null } | null {
  const m = /^(\S+): error_partition has no "otherwise:" rule for the errors it does not name(?:; (fix the spec_card .+))?$/.exec(message ?? '')
  return m === null ? null : { task: m[1] as string, advice: m[2] ?? null }
}
/** PLAN_CHECK_MISSING_SEAM's import lead `<task>: <file> imports <imported>, which its dependency <owner> edits, but ...`. */
function seamGapOf(message: string | undefined): { task: string; file: string; imported: string; owner: string } | null {
  const m = /^(\S+): (\S+) imports (\S+), which its dependency (\S+) edits, but /.exec(message ?? '')
  return m === null ? null : { task: m[1] as string, file: m[2] as string, imported: m[3] as string, owner: m[4] as string }
}
/** `PLAN_NEEDS_USER: <head>; the last: <run> …; last refusal (turn t of m, <run>): <CODE>: <text>` (#232), read as the refusal's parts. */
function lastRefusalOf(reason: string | undefined): { turn: number; max: number; run: string; code: string; text: string } | null {
  const m = /^PLAN_NEEDS_USER: .+?; last refusal \(turn (\d+) of (\d+), (\S+)\): ([A-Z][A-Z_]+): (.+)$/.exec(reason ?? '')
  return m === null ? null : { turn: Number(m[1]), max: Number(m[2]), run: m[3] as string, code: m[4] as string, text: m[5] as string }
}

function repoOf(files: Record<string, string>): TempRepo {
  const repo = tempRepo({ commit: false })
  for (const [path, content] of Object.entries(files)) repo.write(path, content)
  repo.commit('fixture')
  return repo
}

/** The draft's tasks without their stale receipts (the engine re-measures them). */
const manifestsOf = (tasks: readonly Record<string, unknown>[]) => tasks.map(({ receipt_hash: _old, ...manifest }) => manifest)

type Planned = { issues: PlanIssue[]; error?: CswarmError; warnings?: { code: string; message: string }[] }

/** Re-measures every task offline at HEAD, writes tasks.json + the draft board and runs plan_waves. */
async function planReplay(repo: TempRepo, tasks: readonly Record<string, unknown>[], board: Replay['board']): Promise<Planned> {
  const admitted: Record<string, unknown>[] = []
  for (const manifest of manifestsOf(tasks)) {
    const receipt = (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict).toBe('ADMIT')
    admitted.push({ ...manifest, receipt_hash: receipt.receipt_hash })
  }
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  writeFileSync(tasksPath, JSON.stringify({ tasks: admitted }))
  writeFileSync(boardPath, JSON.stringify(board))
  try {
    const result = await planWaves({ tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3 })
    return { issues: [], ...(result.warnings === undefined ? {} : { warnings: result.warnings }) }
  } catch (error) {
    if (!(error instanceof CswarmError)) throw error
    return { issues: (error.details as PlanIssue[] | undefined) ?? [{ code: error.code, message: error.message }], error }
  }
}

const checkTaskOf = (task: Record<string, unknown>): PlanCheckTask => ({
  task_id: task.task_id as string,
  contract: task.contract as string,
  edit_targets: task.edit_targets as string[],
  read_only_refs: task.read_only_refs as string[],
  depends_on: task.depends_on as string[],
  spec_card: task.spec_card as SpecCard,
})

/** The pure plan-check pass over a draft, with the repo's own import graph and one-way signals. */
function draftCheck(name: 'torture' | 'seam-live'): PlanIssue[] {
  const draft = name === 'torture' ? TORTURE : SEAM_LIVE
  const root = repoOf(draft.files).root
  return planCheck({ tasks: draft.tasks.map(checkTaskOf), missionLiterals: [], importsOf: repoImportsOf(root), oneWaySignals: repoOneWaySignals(root) })
}

const missionFromBoard = (board: Replay['board']) => ({ ...board.mission, outcome_anchor: board.outcome_anchor }) as unknown as ReturnType<typeof missionOf>

/** An orchestrator that replays the draft byte for byte: measure each task, plan_waves, never fix it; `answers` gets each plan_waves answer. */
const replayOrchestrator = (tasks: readonly Record<string, unknown>[], answers: unknown[] = []) => async (req: AgentTransportRequest): Promise<Partial_> => {
  const tools = req.orchestrator
  if (tools === undefined) throw new Error('no orchestrator tools')
  const admitted: Record<string, unknown>[] = []
  for (const manifest of manifestsOf(tasks)) {
    const measured = (await tools.measureTask({ ...manifest })) as { verdict: string; receipt_hash?: string }
    admitted.push({ ...manifest, receipt_hash: measured.receipt_hash })
  }
  answers.push(await tools.planWaves(admitted).catch(() => undefined))
  return { packet: { status: 'PLANNING', note: 'the draft was refused' } }
}

// =============================================================================================
// P0-1 · plan-check false positives blocked 2 of 2 live missions

// P0-1.
describe('the rejected Opus drafts plan: no false MISSING_SEAM, on_point prefix, or verify/** one-way door', () => {
  // P0-1.
  it('the seam-live draft (on_point prefix rows, T2 editing verify/ledger.tsv) plans with zero issues', { timeout: SLOW }, async () => {
    expect(draftCheck('seam-live')).toEqual([])
    const t2 = checkTaskOf(SEAM_LIVE.tasks[1] as Record<string, unknown>)
    expect(t2.edit_targets).toContain('verify/ledger.tsv')
    expect(planCheckTask(t2, { oneWaySignals: repoOneWaySignals(repoOf(SEAM_LIVE.files).root) })).toEqual([])
    expect((await planReplay(repoOf(SEAM_LIVE.files), SEAM_LIVE.tasks, SEAM_LIVE.board)).issues).toEqual([])
  })

  // P0-1.
  it('the torture draft (T2 shares only test/escrow.test.js with T1) plans, with a literal-spray warning', { timeout: SLOW }, async () => {
    // FIX-FINAL: T4 (YAML-only one_way, no test target) is no finding. FIX-FINAL-3 (F8): the 10
    // literals copied into every card are a non-blocking warning, never a refusal.
    expect(tagged(draftCheck('torture'))).toEqual([])
    const planned = await planReplay(repoOf(TORTURE.files), TORTURE.tasks, TORTURE.board)
    expect(planned.issues).toEqual([])
    expect(planned.warnings?.map(item => item.code)).toEqual(['PLAN_CHECK_SPRAYED_LITERALS'])
    expect(sprayOf(planned.warnings?.[0]?.message)).toEqual({ count: 10, named: ['ESCROW_ALREADY_TERMINAL', 'SENSITIVE_KEYS', '[REDACTED]', 'INVALID_IDEMPOTENCY_KEY', 'INVALID_REFUND'], more: 5, min: 3, tasks: ['T1', 'T2', 'T3', 'T4'], tail: expect.any(String) })
    // Each literal kept only in the task whose own file must contain it: no warning either.
    expect(await planReplay(repoOf(TORTURE.files), trimTortureLiterals(TORTURE.tasks), TORTURE.board)).toEqual({ issues: [] })
  })
})

// =============================================================================================
// P0-2 · the SpecCard is bound into the signed receipt

const FEE_CARD: SpecCard = {
  why: 'Payout responses drop the escrow fee header, so the ledger reconciles to zero.',
  playbook: 'bugfix',
  door_type: 'two_way',
  verbatim_literals: ['X-Escrow-Fee-Cents'],
  boundary_matrix: [
    { case: 'off_point fee', input: 'amount=0', expected: 'header absent' },
    { case: 'on_point fee', input: 'amount=1', expected: 'X-Escrow-Fee-Cents: 1' },
  ],
  error_partition: ['negative amount: 400', 'otherwise: 500'],
}

// P0-2.
describe('a SpecCard edited after measurement never reaches a worker', () => {
  // P0-2.
  it('an equal-byte literal swap right after plan_waves stops the mission with RECEIPT_SPEC_CARD_TAMPERED, no worker, no DONE', { timeout: SLOW }, async () => {
    const EVIL = 'X-Escrow-Bad-Cents'
    const tampered: SpecCard = { ...FEE_CARD, verbatim_literals: [EVIL] }
    expect(canonicalJson(tampered).length).toBe(canonicalJson(FEE_CARD).length)
    const repo = repoWith()
    const packets = join(repo.root, '.swarm', 'task-packets.json')
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        const task = { ...cand('T1', { contract: "Implement the T1 part of the 'X-Escrow-Fee-Cents' header", produces_proofs: ['PR-1'] }), spec_card: FEE_CARD }
        const planned = await planVia(req, [task as never])
        const file = JSON.parse(readFileSync(packets, 'utf8')) as { packets: TaskPacket[] }
        ;(file.packets[0] as TaskPacket).spec_card = tampered
        writeFileSync(packets, JSON.stringify(file))
        return planned
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.status).not.toBe('DONE')
    expect(run.result.reason).toContain('RECEIPT_SPEC_CARD_TAMPERED')
    expect(transport.ids().some(id => id.startsWith('w1-'))).toBe(false)
    expect(transport.calls.some(call => JSON.stringify(call.prompt).includes(EVIL))).toBe(false)
  })
})

// =============================================================================================
// P0-3 · no ONE_WAY_DOOR waiver deadlock; one real-kill rule

const revertOutcomeOf = (exitCode: number) => revertOutcome({ exitCode, timedOut: false })
/** A model that calls dispatch but never checks what it returns: blind to every dispatch mutant. */
const BLIND_MODEL = `let d
export const gateModel = {
  targetExports: [{ modulePath: 'src/dispatcher.mjs', symbols: ['dispatch'] }],
  bind(e) { d = e['src/dispatcher.mjs'] },
  initialStates: [{ used: 0 }],
  actions: { take: { inputs: [1], precondition: s => s.used < 2,
      step: (s, n) => { d.dispatch(s.used, 2); return s.used < 2 ? { used: s.used + n } : { refused: true } },
      postcondition: (b, n, a) => a.used === b.used + n } },
  invariants: { 'never-over': s => s.used <= 2 },
  liveness: { full: { isGoal: s => s.used === 2 } },
}
`

const ONE_WAY_CARD: SpecCard = {
  why: 'Releases must ship the pinned build exactly once.',
  playbook: 'refactor',
  door_type: 'one_way',
  verbatim_literals: [],
  boundary_matrix: [{ case: 'zero rate', input: 'rateBps=0', expected: '0' }],
  error_partition: ['otherwise: 500'],
}

// P0-3.
describe('a one-way door is provable: the Y7 package.json-only task is DONE', () => {
  // P0-3.
  it('Y7 (one_way, package.json only, node:test verify) reaches DONE, never ONE_WAY_DOOR_WAIVER_REFUSED', { timeout: SLOW }, async () => {
    const PKG = '{ "name": "shop", "private": true, "type": "module", "version": "1.0.0" }\n'
    const VERIFY = 'node --test test/*.test.js'
    const repo = repoWith({
      'package.json': PKG,
      'test/pkg.test.js': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\ntest('version', () => {\n  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).version, '1.1.0')\n})\n",
    })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['package.json'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'the release config', spec_card: ONE_WAY_CARD } as never]),
      worker: req => {
        writeText(join(req.cwd, 'package.json'), PKG.replace('1.0.0', '1.1.0'))
        return { packet: { status: 'DONE', files_changed: ['package.json'], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'bumped' } }
      },
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(run.result.reason ?? '').not.toContain('WAIVER_REFUSED')
  })

  // FIX-FINAL F4: both real paths share one classifier (mutantOutcome): a `verify run`/`mutate` model
  // that dies (SIGKILL) and an engine one-way mutant whose runner is killed by a signal are each counted killed, never
  // a real kill, and the pure rules agree.
  // P0-3 x W1-B.
  it('the one-way proof and verify mutate agree on a real kill (a timeout or crash is never one)', { timeout: SLOW * 2 }, async () => {
    const tally = (killed: number, tested: number, timed_out: number, crashed = 0) => ({ killed, tested, timed_out, crashed, total_sites: tested, survivors: [], baseline_ms: 1, cap: 12 })
    const FULL = { ok: true, assurance_level: 'exhaustive', truncated: false, states_visited: 5, liveness_verdict: 'holds' } as never
    const row = { property_id: 'p', kind: 'block', tier: 'unverified', status: 'pass', covered_files: ['src/a.mjs'], files_sha256: '-', model_export: 'm#m', red_proven: true, mutants: '-', updated_commit: '-' } as VerifyRow
    expect(realKills({ detected: 3, timedOut: 3 })).toBe(0)
    expect(realKills({ detected: 3, timedOut: 1, crashed: 2 })).toBe(0)
    expect(mutantsHold({ tested: 3, killed: 0, timedOut: 3 } as never)).toBe(false)
    expect(mutantsHold({ tested: 3, killed: 3, timedOut: 0, crashed: 3 })).toBe(false)
    expect(mutantVerdict(row, FULL, tally(3, 3, 3) as never).ok).toBe(false)
    expect(mutantVerdict(row, FULL, tally(3, 3, 1, 2) as never).ok).toBe(false)
    expect(realKills({ detected: 3, timedOut: 2 })).toBe(1)
    expect(mutantsHold({ tested: 3, killed: 1, timedOut: 2 } as never)).toBe(true)
    expect(mutantVerdict(row, FULL, tally(3, 3, 2) as never).ok).toBe(true)
    expect([mutantOutcome({ failed: true, timedOut: false, crashed: false }), mutantOutcome({ failed: true, timedOut: true, crashed: false }), mutantOutcome({ failed: true, timedOut: false, crashed: true }), mutantOutcome({ failed: false, timedOut: false, crashed: false })]).toEqual(['killed', 'timed_out', 'crashed', 'survived'])
    expect([1, 2, 3, 7, 125, 126, 127, 134, 137].map(revertOutcomeOf)).toEqual(['killed', 'killed', 'killed', 'killed', 'killed', 'crashed', 'crashed', 'crashed', 'crashed'])

    // Real path 1: `verify run` (which re-mutates). The blind model's only "kill" is the mutant that SIGKILLs the runner.
    const verifyRepo = tempRepo()
    verifyRepo.write('src/dispatcher.mjs', "const LIMIT = 2\nif (LIMIT !== 2) process.kill(process.pid, 'SIGKILL')\nexport function dispatch(used, limit) {\n  return used >= 0 && used < limit ? used + 1 : -1\n}\n")
    verifyRepo.write('verify/models/gate.model.mjs', BLIND_MODEL)
    verifyRepo.write('verify/ledger.tsv', serializeVerifyLedger([{ property_id: 'gate', kind: 'block', tier: 'unverified', status: 'never_run', covered_files: ['src/dispatcher.mjs'], files_sha256: '-', model_export: 'verify/models/gate.model.mjs#gateModel', red_proven: false, mutants: '-', updated_commit: '-' }]))
    let out = ''
    const code = await verifyMain(['run'], text => (out += text), verifyRepo.root)
    const blind = verifyLineOf(out.split('\n')[0])
    expect(blind).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS' })
    expect(insensitiveNoteOf(blind?.rest)?.uncounted).toEqual(['1 crashed not counted'])
    expect(code).toBe(1)

    // Real path 2: an engine one-way mission. The runner shares the test process (--test-isolation=none), so the
    // `!==` -> `===` mutant SIGKILLs it: counted killed by the mutation gate, never a real kill for the one-way door.
    const VERIFY = 'node --test --test-isolation=none test/*.test.js'
    const LIM = "const LIMIT = 2\nif (LIMIT !== 2) process.kill(process.pid, 'SIGKILL')\nexport const lim = n => n\n"
    const LIM_TEST = "import { test } from 'node:test'\nimport { lim } from '../src/lim.js'\ntest('loads', () => { lim(1) })\n"
    const PKG = '{ "name": "shop", "private": true, "type": "module", "version": "1.0.0" }\n'
    const engineRepo = repoWith({ 'package.json': PKG })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: ['src/lim.js', 'test/lim.test.js'], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'lim', spec_card: ONE_WAY_CARD } as never]),
      worker: req => {
        writeText(join(req.cwd, 'src/lim.js'), LIM)
        writeText(join(req.cwd, 'test/lim.test.js'), LIM_TEST)
        return { packet: { status: 'DONE', files_changed: ['src/lim.js', 'test/lim.test.js'], verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'added' } }
      },
    })
    const run = await runMission(engineRepo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(run.result.status).toBe('FAILED')
    expect(oneWayUnprovenOf(run.result.reason)).toMatchObject({ task: 'T1', crashed: 1 })
  })
})

// =============================================================================================
// W1-B fixtures: a two-slot gate, a model that checks it, one that ignores what it returns

const GATE = 'export function open(used, limit) {\n  return used < limit\n}\n'
const LABEL = "export function label(used) {\n  return used > 0 ? 'busy' : 'idle'\n}\n"
const MODEL = 'verify/models/gate.model.mjs'
const BLIND_STEP = '(s, n) => { g.open(s.used, 2); return s.used < 2 ? { used: s.used + n } : { refused: true } }'

function gateModel(step = '(s, n) => (g.open(s.used, 2) ? { used: s.used + n } : { refused: true })', invariant = 's => s.used <= 2'): string {
  return `let g
export const gateModel = {
  targetExports: [{ modulePath: 'src/gate.mjs', symbols: ['open'] }],
  bind(e) { g = e['src/gate.mjs'] },
  initialStates: [{ used: 0 }],
  actions: { take: { inputs: [1], precondition: s => s.used < 2, step: ${step}, postcondition: (b, n, a) => a.used === b.used + n } },
  invariants: { 'never-over': ${invariant} },
  liveness: { full: { isGoal: s => s.used === 2 } },
}
`
}

const gateRow = (p: Partial<VerifyRow> = {}): VerifyRow => ({ property_id: 'gate', kind: 'block', tier: 'unverified', status: 'never_run', covered_files: ['src/gate.mjs'], files_sha256: '-', model_export: `${MODEL}#gateModel`, red_proven: false, mutants: '-', updated_commit: '-', ...p })

function gateRepo(rows: VerifyRow[] = [gateRow()], model = gateModel(), code = GATE): TempRepo {
  const repo = tempRepo()
  repo.write('src/gate.mjs', code)
  repo.write(MODEL, model)
  repo.write('verify/ledger.tsv', serializeVerifyLedger(rows))
  return repo
}

function synced(repo: TempRepo, p: Partial<VerifyRow> = {}): VerifyRow {
  const draft = gateRow({ status: 'pass', tier: 'bounded', red_proven: true, mutants: '1/1/1', ...p })
  return { ...draft, files_sha256: filesSha256(repo.root, pinnedFiles(draft)) }
}

async function verifyCli(repo: TempRepo, ...argv: string[]): Promise<{ code: number; out: string }> {
  let out = ''
  const code = await verifyMain(argv, text => (out += text), repo.root)
  return { code, out }
}

const ledgerRow = (repo: TempRepo) => readVerifyLedger(repo.root)?.rows.find(row => row.property_id === 'gate')

// =============================================================================================
// P1-4 · tier overclaim

// P1-4.
describe('exhaustive only on a full kill', () => {
  // P1-4.
  it('a row claiming exhaustive with a surviving mutant fails SURVIVING_MODEL_MUTANT, exit 1', async () => {
    const repo = tempRepo()
    repo.write('src/gate.mjs', GATE + LABEL)
    repo.write(MODEL, gateModel())
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { tier: 'exhaustive' })]))
    const { code, out } = await verifyCli(repo, 'run')
    const line = verifyLineOf(out.split('\n')[0])
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'SURVIVING_MODEL_MUTANT' })
    expect(survivingNoteOf(line?.rest)?.survived[0]).toMatchObject({ file: 'src/gate.mjs', line: 5 })
    expect(code).toBe(1)
    expect(ledgerRow(repo)?.status).toBe('fail')
  })

  // P1-4.
  it('the same partial kill on an unclaimed row is bounded, never exhaustive', async () => {
    const repo = gateRepo([gateRow()], gateModel(), GATE + LABEL)
    const report = await verifyRun(repo.root)
    const line = verifyLineOf(report.lines[0]?.line)
    expect(line).toMatchObject({ verdict: 'pass', id: 'gate', code: null })
    expect(passDetailOf(line?.rest)).toMatchObject({ kind: 'block', tier: 'bounded' })
    expect(ledgerRow(repo)?.tier).toBe('bounded')
  })
})

// =============================================================================================
// P1-5 · a tautological model passes verify run

// P1-5.
describe('a model blind to its target fails verify run', () => {
  // P1-5.
  it('a model that calls the gate and ignores the answer is PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS, exit 1', async () => {
    const repo = gateRepo([gateRow()], gateModel(BLIND_STEP))
    const { code, out } = await verifyCli(repo, 'run')
    const line = verifyLineOf(out.split('\n')[0])
    expect(line).toMatchObject({ verdict: 'FAIL', id: 'gate', code: 'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS' })
    expect(insensitiveNoteOf(line?.rest)).toMatchObject({ uncounted: [] })
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified', red_proven: false })
  })

  // P1-5.
  it('a constant-true invariant is VACUOUS_CONSTANT_CHECK', async () => {
    const repo = gateRepo([gateRow()], gateModel(undefined, '() => true'))
    const { code, out } = await verifyCli(repo, 'run')
    expect(out).toMatch(/VACUOUS_CONSTANT_CHECK/)
    expect(code).toBe(1)
  })
})

// =============================================================================================
// P1-6 · agent-lint fails open on a malformed rules file

// P1-6.
describe('a malformed verify/agent-lint.json fails closed', () => {
  // P1-6.
  it('`supervisor-cli lint` with only a malformed committed rule exits 1 LINT_CONFIG_INVALID (was "clean", exit 0)', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write(AGENT_LINT_FILE, JSON.stringify({ rules: [{ id: 'no-console', message: 'no console.log', forbid_regex: '(((' }] }))
    repo.write('src/a.js', 'export const a = 1\n')
    repo.commit('rules')
    repo.write('src/a.js', 'export const a = 1\nconsole.log(a)\n')
    const run = await runCli(CLI, ['lint', '--repo', repo.root], repo.root)
    expect(run.code).toBe(1)
    expect(run.stdout).toMatch(/^LINT_CONFIG_INVALID verify\/agent-lint\.json /m)
    expect(run.stdout).not.toContain('clean')
  })
})

// =============================================================================================
// P1-7 · verify run passes a row with a missing covered file

// P1-7.
describe('a missing covered file is BROKEN', () => {
  // P1-7.
  it('verify run prints BROKEN, exits 1 and fails the row', async () => {
    const repo = gateRepo([gateRow({ covered_files: ['src/gate.mjs', 'src/gone.mjs'] })])
    const { code, out } = await verifyCli(repo, 'run')
    expect(out.split('\n').map(brokenLineOf)).toEqual([{ missing: 'src/gone.mjs', id: 'gate' }])
    expect(code).toBe(1)
    expect(ledgerRow(repo)).toMatchObject({ status: 'fail', tier: 'unverified' })
  })
})

// =============================================================================================
// P1-8 · verify cover says COVERED for STALE / FAIL rows

// P1-8.
describe('verify cover is COVERED only for a row that passes now', () => {
  // P1-8.
  it('synced pass is COVERED; stale is STALE; failing is BROKEN', async () => {
    const repo = gateRepo()
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    expect(await verifyCli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 0, out: 'COVERED (gate) src/gate.mjs' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo, { status: 'fail', tier: 'unverified' })]))
    expect(await verifyCli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 1, out: 'BROKEN (gate) src/gate.mjs' })
    repo.write('verify/ledger.tsv', serializeVerifyLedger([synced(repo)]))
    repo.write('src/gate.mjs', GATE + LABEL)
    expect(await verifyCli(repo, 'cover', 'src/gate.mjs')).toEqual({ code: 1, out: 'STALE (gate) src/gate.mjs' })
  })
})

// =============================================================================================
// P1-9 · a blocked run writes no outcomes.jsonl; P2-15 · opaque PLAN_NOT_WRITTEN

/** FIX-FINAL-3: the torture draft with T1's "otherwise:" rule dropped, a real plan-check refusal (spray no longer refuses). */
const TORTURE_BROKEN = (): Record<string, unknown>[] =>
  TORTURE.tasks.map(task => {
    if (task.task_id !== 'T1') return task
    const card = task.spec_card as SpecCard
    return { ...task, spec_card: { ...card, error_partition: card.error_partition.filter(item => !/^otherwise:/i.test(item.trim())) } }
  })

const TORTURE_RUN = (() => {
  let run: Promise<{ reason: string | undefined; status: string; ledger: string | undefined; root: string }> | undefined
  return () =>
    (run ??= (async () => {
      const repo = repoOf(TORTURE.files)
      const out = await runMission(repo, missionFromBoard(TORTURE.board), new ScriptedTransport({ orchestrator: replayOrchestrator(TORTURE_BROKEN()) }))
      return { reason: out.result.reason, status: out.result.status, ledger: out.board.agent_ledger.find(item => item.agent_run_id === 'orch-w1')?.lifecycle_status, root: repo.root }
    })())
})()

// P1-9.
describe('a BLOCKED mission writes its outcome row', () => {
  // P1-9.
  // #232: planning that wrote no plan in K = 3 attempts ends NEEDS_USER PLAN_NEEDS_USER; each attempt's refusal counts.
  it('the broken torture replay ends NEEDS_USER and outcomes.jsonl holds exactly 1 mission row naming PLAN_NEEDS_USER', { timeout: SLOW }, async () => {
    const run = await TORTURE_RUN()
    expect(run.status).toBe('NEEDS_USER')
    const missions = readTelemetryOutcomes(outcomesPath(run.root)).missions
    expect(missions).toHaveLength(1)
    expect(missions[0]).toMatchObject({ mission_id: 'escrow-hardening', terminal_status: 'NEEDS_USER', failure_code: 'PLAN_NEEDS_USER', plan_check_rejections: PLANNER_MAX_ATTEMPTS })
  })
})

// =============================================================================================
// P1-10 · Main Chat hand-edits a blocked mission's files

const atoms = new Map<string, unknown>()
vi.mock('claude-code', () => ({
  atom: (id: { key: string }, init: unknown) => ({ key: id.key, init }),
  read: async (_$: unknown, a: { key: string; init: unknown }) => (atoms.has(a.key) ? atoms.get(a.key) : a.init),
  update: async (_$: unknown, a: { key: string; init: unknown }, fn: (value: unknown) => unknown) => void atoms.set(a.key, fn(atoms.has(a.key) ? atoms.get(a.key) : a.init)),
}))
vi.mock('../hooks/pane-view', () => ({ DASHBOARD_PANE_ID: 'cswarm-pane', renderDashboard: () => null }))
vi.mock('../hooks/tool-row-view', () => ({ renderToolRow: () => null }))

type Handler = (...args: unknown[]) => Promise<unknown>
const REGISTER_MODULE: string = '../hooks/register'

async function toolCallHandlers(): Promise<{ handlers: Handler[]; message: string }> {
  // A variable specifier keeps tsconfig.node.json (no jsx, no claude-code types) off the hook module.
  const mod = (await import(/* @vite-ignore */ REGISTER_MODULE)) as unknown as { register: (on: unknown) => void; BLOCKED_SCOPE_MESSAGE: string }
  const handlers: Handler[] = []
  const on = (name: string, ...rest: unknown[]) => {
    const fn = rest.at(-1) as Handler
    if (name === 'tool.call' && rest.length === 1) handlers.push(fn)
    const chain = { catch: () => chain }
    return chain
  }
  mod.register(on)
  return { handlers, message: mod.BLOCKED_SCOPE_MESSAGE }
}

function hookHost(status: string) {
  const files: Record<string, string> = { '/r/.swarm/board.json': JSON.stringify({ status, mission: { mission_id: 'm', scope: ['src/report.ts'] }, tasks: {} }) }
  return {
    fs: { read: async (path: string) => (path in files ? files[path] : Promise.reject(new Error('ENOENT'))) },
    session: { cwd: async () => '/r' },
    plugin: { root: '/p' },
  }
}

// P1-10.
describe('Main Chat cannot hand-edit a BLOCKED mission file', () => {
  // P1-10.
  it('an Edit of a blocked mission file is denied with the re-dispatch message; a DONE board lets it through', async () => {
    const { handlers, message } = await toolCallHandlers()
    expect(message).toMatch(/swarm-reset/)
    const call = async (status: string) => {
      const answers: unknown[] = []
      for (const handler of handlers) answers.push(await handler(hookHost(status), { tool: 'Edit', file_path: '/r/src/report.ts' }, async () => ({ result: 'reached' })).catch(() => undefined))
      return answers
    }
    expect(await call('BLOCKED')).toContainEqual({ deny: message })
    expect(await call('DONE')).not.toContainEqual({ deny: message })
  })
})

// =============================================================================================
// P2-11 · "[object Object]" in error details

// P2-11.
describe('error details never print [object Object]', () => {
  // P2-11.
  it('an issue-carrying CswarmError and the torture plan_waves refusal render CODE: message', { timeout: SLOW }, async () => {
    const issue = { code: 'PLAN_CHECK_MISSING_SEAM', message: 'builds on T1', task_id: 'T2' }
    const headline = 'the plan was refused'
    const error = new CswarmError('INTERNAL_ERROR', headline, [issue])
    expect(bulletsOf(error.message)).toEqual({ head: `${headline}:`, items: [{ task: 'T2', code: 'PLAN_CHECK_MISSING_SEAM', message: issue.message }] })
    expect(bulletsOf(formatErrorDetails([issue, { foo: 1 }]))).toEqual({ head: '', items: [{ task: 'T2', code: 'PLAN_CHECK_MISSING_SEAM', message: issue.message }, JSON.stringify({ foo: 1 })] })
    const planned = await planReplay(repoOf(TORTURE.files), TORTURE_BROKEN(), TORTURE.board)
    expect(planned.error?.code).toBe('PLAN_CHECK_INCOMPLETE_ERROR_PARTITION')
    expect(partitionGapOf(planned.error?.message)).toEqual({ task: 'T1', advice: expect.any(String) })
    expect(planned.error?.message).not.toContain('[object Object]')
  })
})

// =============================================================================================
// P2-12 · case 4c: no seam when the dependent never lists the upstream file it imports

// P2-12.
describe('the 4c seam gap is caught through the import graph', () => {
  // P2-12.
  it('T2 (payout-handler.js, depends on T1) imports the escrow.js T1 edits but never lists it: MISSING_SEAM', () => {
    const repo = repoOf({
      'packages/ledger/escrow.js': 'export function settle(a) { a.balanceCents -= a.feeCents; return a }\n',
      'apps/api/payout-handler.js': "import { settle } from '../../packages/ledger/escrow.js'\nexport const h = r => settle(r)\n",
      'package.json': '{"name":"pc","type":"module","scripts":{"test":"node --test"}}\n',
    })
    const card = { ...FEE_CARD, door_type: 'two_way' } as SpecCard
    const t1: PlanCheckTask = { task_id: 'T1', contract: 'Settle escrow', edit_targets: ['packages/ledger/escrow.js'], read_only_refs: [], depends_on: [], spec_card: card }
    const t2: PlanCheckTask = { task_id: 'T2', contract: 'Wire the handler', edit_targets: ['apps/api/payout-handler.js'], read_only_refs: [], depends_on: ['T1'], spec_card: card }
    const issues = planCheck({ tasks: [t1, t2], missionLiterals: [], importsOf: repoImportsOf(repo.root) })
    expect(codesOf(issues)).toEqual(['PLAN_CHECK_MISSING_SEAM'])
    expect(seamGapOf(issues[0]?.message)).toEqual({ task: 'T2', file: 'apps/api/payout-handler.js', imported: 'packages/ledger/escrow.js', owner: 'T1' })
  })
})

// =============================================================================================
// P2-13 · mine-lints "seen Nx" overcount

const { policy, policyHash } = loadPolicy()

function outcomeRow(task: string, fault: TelemetryOutcome['fault_attribution']): TelemetryOutcome {
  return {
    record_id: telemetryRecordId('mine-probe', 1, task, 0),
    mission_id: 'mine-probe',
    wave: 1,
    task_id: task,
    attempt: 0,
    role: 'worker',
    ts: '2026-12-11T10:00:00.000Z',
    skill_version: policy.skill_version,
    policy_hash: policyHash,
    git_head: 'a'.repeat(40),
    tier: 'sonnet',
    model: 'claude-sonnet-5-5',
    prediction: { measured_initial: 30_000, dynamic_reserve: policy.sonnet.dynamicReserve, max_initial_allowed: policy.sonnet.maxInitial, splits_before_admit: 0, verdict: 'ADMIT', measurement_mode: 'exact_count_tokens' },
    actual: { peak_context: 60_000, turns: 2, max_turns: policy.sonnet.maxTurns, soft_cap_hit: false, hard_cap_hit: false, truncations: 0, blocked_reads: 0, status: 'DONE', verify_exit: 0, duration_ms: 1_000, fresh_input_tokens: 1_000, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 9_000, output_tokens: 2_000, total_billed_tokens: 42_000, accounting_source: 'RECONCILED_MODEL_USAGE' },
    review: { opus_verdict: 'PASS', fix_cycles: 0, failure_category: 'NONE' },
    escalated_for_missing_spec: false,
    user_aborted_after_dispatch: false,
    artifact_dir: telemetryArtifactDir('mine-probe', task),
    first_pass_yield: fault === 'NONE',
    rework_tokens: fault === 'NONE' ? 0 : 4_000,
    rework_ratio: fault === 'NONE' ? 0 : 0.7,
    fault_attribution: fault,
    file_extensions: ['.js'],
  }
}

// P2-13.
describe('mine-lints counts distinct sightings', () => {
  // P2-13.
  it('a literal seen once shows "seen 1x" beside 3 unrelated fault tasks (was "seen 4x")', () => {
    const repo = tempRepo()
    const lessons = [{ rule: "found 'X-Fee-Cents'; the spec says 'X-Escrow-Fee-Cents'", trigger_code: 'DROPPED_LITERAL', occurrences: 1, file_extensions: ['.js'] }]
    writeText(join(repo.root, '.swarm', 'lessons.jsonl'), lessons.map(item => canonicalJson(item)).join('\n') + '\n')
    const rows = [outcomeRow('T1', 'MODEL_DRIFT'), outcomeRow('T2', 'MODEL_DRIFT'), outcomeRow('T3', 'PLAN_OMISSION'), outcomeRow('T4', 'NONE')]
    writeText(outcomesPath(repo.root), rows.map(item => canonicalJson(item)).join('\n') + '\n')
    const { lines } = mineLintProposals(repo.root)
    const line = lines.find(item => item.startsWith('  literal-x-fee-cents ')) ?? ''
    expect(/\(seen (\d+)x\)/.exec(line)?.[1]).toBe('1')
  })
})

// =============================================================================================
// P2-14 · agent-lint lints its own config (and the verify scratch files)

// P2-14.
describe('agent-lint never lints its own config, .swarm/** or the verify lock and mutant backup', () => {
  // P2-14.
  it('a TODO rule fires on code only, never on agent-lint.json, .swarm/**, .cswarm-verify.lock or .cswarm-mutant-backup', () => {
    const added = (path: string, after: string): ChangedFile => ({ path, before: '', after })
    const findings = runAgentLint({
      cwd: '/nonexistent',
      specLiterals: [],
      rules: [{ id: 'no-todo', message: 'finish the TODO', forbid_regex: 'TODO' }],
      changedFiles: [
        added(AGENT_LINT_FILE, JSON.stringify({ rules: [{ id: 'no-todo', message: 'finish the TODO', forbid_regex: 'TODO' }] })),
        added('.swarm/lessons.jsonl', '{"rule": "TODO"}\n'),
        added('.cswarm-verify.lock', 'TODO pid 1\n'),
        added('.cswarm-mutant-backup', '// TODO\n'),
        added('.cswarm-mutant-backup.2', '// TODO\n'),
        added('src/a.js', '// TODO\n'),
      ],
    })
    expect(findings).toEqual([{ code: 'LINT_RULE_NO_TODO', file: 'src/a.js', line: 1, message: 'finish the TODO' }])
  })

  // P2-14 (INTEG-3).
  it('verify cover never reports on the verify lock or a mutant backup', () => {
    const repo = gateRepo()
    expect(verifyCover(repo.root, ['.cswarm-verify.lock', '.cswarm-mutant-backup']).verdicts).toEqual([])
  })
})

// =============================================================================================
// P2-15 · transparent PLAN_NOT_WRITTEN

// P2-15.
describe('PLAN_NEEDS_USER names the last refusal and the ledger says FAILED', () => {
  // P2-15, #232.
  it('the replayed broken torture draft ends NEEDS_USER naming its plan-check refusal; orch-w1 is FAILED', { timeout: SLOW }, async () => {
    const run = await TORTURE_RUN()
    expect(run.status).toBe('NEEDS_USER')
    const refusal = lastRefusalOf(run.reason)
    // The last of the K attempts: the second continuation received the same refusal.
    expect(refusal).toMatchObject({ turn: 1, max: 8, run: 'orch-w1-cont2', code: 'PLAN_CHECK_INCOMPLETE_ERROR_PARTITION' })
    // The refusal is quoted without the plan-check repair advice.
    expect(partitionGapOf(refusal?.text)).toEqual({ task: 'T1', advice: null })
    expect(run.reason).not.toContain('[object Object]')
    expect(run.ledger).toBe('FAILED')
  })
})

// FIX-FINAL-3 F8.
describe('the torture draft plans and Opus sees the spray warning', () => {
  // F8.
  it('the replayed torture draft is never refused; the plan_waves answer carries the PLAN_CHECK_SPRAYED_LITERALS warning', { timeout: SLOW }, async () => {
    const answers: unknown[] = []
    const repo = repoOf(TORTURE.files)
    await runMission(repo, missionFromBoard(TORTURE.board), new ScriptedTransport({ orchestrator: replayOrchestrator(TORTURE.tasks, answers) }))
    const answer = answers[0] as { total_waves: number; warnings?: { code: string; message: string }[] } | undefined
    expect(answer?.total_waves).toBeGreaterThanOrEqual(1)
    expect(answer?.warnings?.map(item => item.code)).toEqual(['PLAN_CHECK_SPRAYED_LITERALS'])
    expect(sprayOf(answer?.warnings?.[0]?.message)).toMatchObject({ tasks: ['T1', 'T2', 'T3', 'T4'] })
  })
})

// =============================================================================================
// P2-16 · README vs code

// P2-16.
describe('the README matches the code', () => {
  // P2-16.
  it('every README pane size is PANE_OPEN_SIZE and the wake-up alt text matches the SVG', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
    const svg = readFileSync(new URL('../docs/assets/wakeup-and-proof-report.svg', import.meta.url), 'utf8')
    const sizes = [...readme.matchAll(/\b(72x\d+)\b/g)].map(match => match[1])
    expect(sizes.length).toBeGreaterThan(0)
    for (const size of sizes) expect(size).toBe(`${PANE_OPEN_SIZE.columns}x${PANE_OPEN_SIZE.rows}`)
    // prose-pin-ok: a ban on the retired README wording; it pins no text the README must keep.
    expect(readme).not.toMatch(/4 of 4 outcomes proven/)
    // prose-pin-ok: README user-facing copy (the wake-up image's alt text); the exact words are the contract.
    expect(svg).toContain('4/4 outcomes proven, 1 wave, 1 commit')
    // prose-pin-ok: README user-facing copy, as above; the README and the SVG must say the same words.
    expect(readme).toContain('4/4 outcomes proven, 1 wave, 1 commit')
  })
})
