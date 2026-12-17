// The Phase 4 engine harness, shared by later specs: deterministic agents (ScriptedTransport) with
// real ledger rows, mission and anchor builders, and temp repos. No model and no network.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { anchorHashPreimage, validateSwarmEvent } from '../shared/schemas'
import type { BoardState, MissionPacket, OutcomeAnchor, ProofContract, ReviewPacket, SwarmEvent, TaskPacket } from '../shared/schemas'
import type { EditVerifyLedger } from '../supervisor/anti-slack'
import { readBoard, writeBoardAtomic } from '../supervisor/board-store'
import { loadPolicy, sha256Hex } from '../supervisor/support'
import { SwarmEngine } from '../supervisor/swarm-engine'
import type { EngineResult, SwarmEngineOptions } from '../supervisor/swarm-engine'
import { buildLedgerEntry } from '../supervisor/transport'
import type { AgentOutcome, AgentTransport, AgentTransportRequest, AgentTransportResult } from '../supervisor/transport'
import { PLUGIN_ROOT, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

export const CLI = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
export const MISSION_ID = 'csv-export'
export const { policy } = loadPolicy()
export const SLOW = 60_000

// ---------------------------------------------------------------------------------------------
// Fixtures

export type ProofSpec = { id: string; type?: ProofContract['type']; cmd: string }

/** A proof contract is never empty: with no proofs given, PR-1 is a trivial `true` (the first task produces it). */
export function anchorOf(ocs: string[], given: ProofSpec[]): OutcomeAnchor {
  const proofs = given.length > 0 ? given : [{ id: 'PR-1', cmd: 'true' }]
  const body = {
    final_outcome_summary: 'Users can export any report as a valid CSV file',
    must_be_true: ocs.map(id => ({ id, assertion: `Outcome ${id} holds for every exported report` })),
    must_not_break: [{ id: 'INV-1', invariant: 'Existing JSON export output is unchanged' }],
    proof_contract: proofs.map(proof => ({ id: proof.id, type: proof.type ?? ('automated_test' as const), cmd: proof.cmd, expected: `${proof.id} passes` })),
  }
  return { anchor_hash: sha256Hex(anchorHashPreimage(body)), ...body }
}

export function missionOf(anchor: OutcomeAnchor, extra: Partial<MissionPacket> = {}): MissionPacket {
  return {
    mission_id: MISSION_ID,
    goal: 'Add CSV export to every report',
    scope: ['src'],
    non_goals: ['PDF export'],
    constraints: ['No new dependencies'],
    acceptance: ['CSV opens in a spreadsheet'],
    open_questions: [],
    outcome_anchor: anchor,
    ...extra,
  }
}

export type Cand = {
  task_id: string
  title: string
  tier: 'haiku' | 'sonnet'
  read_only_refs: string[]
  edit_targets: string[]
  contract: string
  verify_cmd: string
  depends_on: string[]
  satisfies_outcomes: string[]
  produces_proofs: string[]
}

export function cand(id: string, options: Partial<Omit<Cand, 'task_id'>> = {}): Cand {
  const tier = options.tier ?? 'sonnet'
  const edits = options.edit_targets ?? (tier === 'haiku' ? [] : [`src/${id.toLowerCase()}.ts`])
  return {
    task_id: id,
    title: options.title ?? `Build the ${id} slice of CSV export`,
    tier,
    read_only_refs: options.read_only_refs ?? [],
    edit_targets: edits,
    contract: options.contract ?? `Implement the ${id} part of the CSV exporter`,
    verify_cmd: options.verify_cmd ?? (tier === 'haiku' ? '' : edits.map(path => `grep -q done ${path}`).join(' && ')),
    depends_on: options.depends_on ?? [],
    satisfies_outcomes: options.satisfies_outcomes ?? ['OC-1'],
    produces_proofs: options.produces_proofs ?? [],
  }
}

export function repoWith(files: Record<string, string> = {}): TempRepo {
  const repo = tempRepo()
  repo.write('src/index.ts', 'export {}\n')
  for (const [path, content] of Object.entries(files)) repo.write(path, content)
  repo.commit('fixture')
  return repo
}

// ---------------------------------------------------------------------------------------------
// A scripted transport: deterministic agents with real ledger rows

export type Partial_ = {
  outcome?: AgentOutcome
  packet?: unknown
  finalText?: string
  peak?: number
  missingFiles?: string[]
  planned?: boolean
  admitted?: Record<string, unknown>[]
  /** Workers: the run's edit / verify order (absent: the worker made no tracked call). */
  editVerify?: EditVerifyLedger
  /** Workers (v0.1.14): what report_blocker named. */
  blocker?: AgentTransportResult['blocker']
}
export type Handler = (request: AgentTransportRequest, nth: number) => Promise<Partial_> | Partial_

export function capsOf(tier: string): { softCap: number; hardCap: number } {
  const t = policy[tier as 'haiku' | 'sonnet' | 'opus_orchestrator' | 'opus_reviewer']
  return { softCap: t.softCap, hardCap: t.hardCap }
}

export function finalize(request: AgentTransportRequest, partial: Partial_): AgentTransportResult {
  const outcome = partial.outcome ?? 'COMPLETED'
  const killed = outcome === 'HARD_CAPPED' || outcome === 'ABORTED' || outcome === 'NEED_CONTEXT'
  const lifecycle = outcome === 'COMPLETED' ? 'DONE' : outcome === 'SOFT_CAPPED' ? 'SOFT_CAPPED' : outcome === 'HARD_CAPPED' ? 'HARD_CAPPED' : outcome === 'FAILED' ? 'FAILED' : 'ABORTED'
  const { softCap, hardCap } = capsOf(request.prompt.tier)
  const ledgerEntry = buildLedgerEntry({
    request,
    counts: { fresh_input_tokens: 1_000, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 500, output_tokens: 300 },
    source: killed ? 'PARTIAL_ON_ABORT' : 'RECONCILED_MODEL_USAGE',
    lifecycle,
    turns: 1,
    peak: partial.peak ?? 5_500,
    softCap,
    hardCap,
    ...(request.maxTurns === undefined ? {} : { maxTurns: request.maxTurns }),
    startedAt: new Date().toISOString(),
  })
  const finalText = partial.finalText ?? (partial.packet === undefined ? '' : JSON.stringify(partial.packet))
  return {
    outcome,
    finalText,
    ...(partial.packet === undefined ? {} : { packet: partial.packet }),
    ledgerEntry,
    ...(request.role === 'sonnet_coder' ? { verifyRuns: [], ...(partial.editVerify === undefined ? {} : { editVerify: partial.editVerify }) } : {}),
    ...(partial.missingFiles === undefined ? {} : { missingFiles: partial.missingFiles }),
    ...(partial.blocker === undefined ? {} : { blocker: partial.blocker }),
    ...(request.role === 'opus_orchestrator' ? { admitted: partial.admitted ?? [], planned: partial.planned ?? false } : {}),
  }
}

/** Measures every candidate through the engine's own measure_task, then calls plan_waves. */
export async function planVia(request: AgentTransportRequest, cands: readonly Cand[]): Promise<Partial_> {
  const tools = request.orchestrator
  if (tools === undefined) throw new Error('no orchestrator tools')
  const tasks: Record<string, unknown>[] = []
  for (const c of cands) {
    const measured = (await tools.measureTask({ ...c })) as { verdict: string; receipt_hash?: string }
    if (measured.verdict !== 'ADMIT') throw new Error(`${c.task_id} must split`)
    tasks.push({ ...c, receipt_hash: measured.receipt_hash })
  }
  await tools.planWaves(tasks)
  return { packet: { status: 'PLANNED', total_waves: 1, task_ids: cands.map(c => c.task_id) }, planned: true }
}

export function requiredIdsOf(request: AgentTransportRequest): string[] {
  const match = /"required_ids":(\[[^\]]*\])/.exec(request.prompt.userMessage)
  return match === null ? [] : (JSON.parse(match[1] as string) as string[])
}

export function reviewPacket(request: AgentTransportRequest, verdict: 'PASS' | 'FAIL', fixes: ReviewPacket['fixes'] = []): ReviewPacket {
  const ids = requiredIdsOf(request)
  const entry = (id: string) => ({ id, status: verdict === 'PASS' ? ('PASS' as const) : ('FAIL' as const), evidence: `${id} checked in the diff` })
  return {
    verdict,
    spec_verdict: verdict,
    standards_verdict: 'PASS',
    standards_findings: [],
    outcome_matrix: ids.filter(id => id.startsWith('OC-')).map(entry),
    invariant_matrix: ids.filter(id => id.startsWith('INV-')).map(id => ({ id, status: 'PASS' as const, evidence: 'json export untouched' })),
    proof_matrix: ids.filter(id => id.startsWith('PR-')).map(id => ({ id, status: 'PASS' as const, evidence: 'proof log exit 0' })),
    fixes,
    summary: verdict === 'PASS' ? 'The wave meets its contracts.' : 'The wave misses its header contract.',
  }
}

/** The default Sonnet worker: writes `done <task>` into each edit target and reports DONE. */
export function doneWorker(request: AgentTransportRequest, marker = 'done'): Partial_ {
  const task = request.task as TaskPacket
  for (const path of task.edit_targets) {
    const abs = join(request.cwd, path)
    const before = existsSync(abs) ? readFileSync(abs, 'utf8') : ''
    writeText(abs, `${before}export const marker_${task.task_id.replace(/-/g, '_')} = '${marker} ${task.task_id}'\n`)
  }
  return {
    packet: {
      status: 'DONE',
      files_changed: task.edit_targets,
      verify: { cmd: task.verify_cmd, exit_code: task.verify_cmd === '' ? null : 0, passed: true, summary: 'ok' },
      notes: task.tier === 'haiku' ? 'The CSV writer lives in src/index.ts.' : 'implemented',
    },
  }
}

/**
 * Test-only: rewrite the board past the transition table (#4), to stage a state a real run cannot
 * reach from where the fixture stopped (a finished board forged back to RUNNING or BLOCKED).
 * Production writes go through updateBoard, which refuses such moves.
 */
export function forgeBoard(repoRoot: string, mutate: (draft: BoardState) => void): void {
  const board = readBoard(repoRoot)
  mutate(board)
  writeBoardAtomic(repoRoot, board)
}

export function writeText(abs: string, text: string): void {
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text)
}

export class ScriptedTransport implements AgentTransport {
  readonly calls: AgentTransportRequest[] = []
  readonly starts = new Map<string, number>()
  private readonly counts = new Map<string, number>()

  constructor(
    private readonly handlers: { orchestrator?: Handler; worker?: Handler; reviewer?: Handler },
    private readonly t0 = Date.now(),
  ) {}

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    this.calls.push(request)
    this.starts.set(request.agentRunId, Date.now() - this.t0)
    const kind = request.role === 'opus_orchestrator' ? 'orchestrator' : request.role === 'opus_reviewer' ? 'reviewer' : 'worker'
    const nth = (this.counts.get(kind) ?? 0) + 1
    this.counts.set(kind, nth)
    const handler = this.handlers[kind] ?? (kind === 'reviewer' ? (req: AgentTransportRequest) => ({ packet: reviewPacket(req, 'PASS') }) : (req: AgentTransportRequest) => doneWorker(req))
    return finalize(request, await handler(request, nth))
  }

  ids(): string[] {
    return this.calls.map(call => call.agentRunId)
  }
}

export type Run = { result: EngineResult; events: SwarmEvent[]; board: BoardState }

export type EngineExtra = { cacheStaggerMs?: number; cacheWarmupTimeoutMs?: number; mutationBudgetMs?: number; revertTimeoutMs?: number; mutantCap?: number; modelRetry?: SwarmEngineOptions['modelRetry']; planningAttemptTimeoutMs?: number }

export function engineFor(repo: TempRepo, transport: AgentTransport, events: SwarmEvent[], extra: EngineExtra = {}): SwarmEngine {
  return new SwarmEngine({
    repoRoot: repo.root,
    transport,
    cacheWarmupTimeoutMs: extra.cacheWarmupTimeoutMs ?? extra.cacheStaggerMs ?? 0,
    measure: { offlineFallback: true },
    ...(extra.mutationBudgetMs === undefined ? {} : { mutationBudgetMs: extra.mutationBudgetMs }),
    ...(extra.revertTimeoutMs === undefined ? {} : { revertTimeoutMs: extra.revertTimeoutMs }),
    ...(extra.mutantCap === undefined ? {} : { mutantCap: extra.mutantCap }),
    ...(extra.planningAttemptTimeoutMs === undefined ? {} : { planningAttemptTimeoutMs: extra.planningAttemptTimeoutMs }),
    ...(extra.modelRetry === undefined ? {} : { modelRetry: extra.modelRetry }),
    onEvent: event => {
      const check = validateSwarmEvent(event)
      if (!check.ok) throw new Error(`invalid event: ${check.errors.join('; ')}`)
      events.push(event)
    },
  })
}

export async function runMission(repo: TempRepo, mission: MissionPacket, transport: AgentTransport, extra: EngineExtra = {}): Promise<Run> {
  const events: SwarmEvent[] = []
  const result = await engineFor(repo, transport, events, extra).runMission(mission)
  return { result, events, board: readBoard(repo.root) }
}

export const ofType = <T extends SwarmEvent['type']>(events: readonly SwarmEvent[], type: T) => events.filter((event): event is Extract<SwarmEvent, { type: T }> => event.type === type)

/**
 * FIX-FINAL (F3): the torture draft copies all 10 mission literals into every task's spec_card,
 * which plan-check now refuses as literal spraying. Its fix keeps each literal only in the task whose
 * own edited file must contain it (T4, the release workflow, needs none).
 */
export const TORTURE_OWN_LITERALS: Readonly<Record<string, readonly string[]>> = {
  T1: ['ESCROW_ALREADY_TERMINAL', 'INVALID_REFUND', 'ALREADY_SETTLED'],
  T2: ['SENSITIVE_KEYS', '[REDACTED]', 'AUDIT_REASON_CATALOG'],
  T3: ['INVALID_IDEMPOTENCY_KEY', 'X-Escrow-Fee-Cents', 'X-Escrow-Payout-Cents', 'Idempotency-Key'],
  T4: [],
}

/** The draft's tasks with each spec_card.verbatim_literals cut to TORTURE_OWN_LITERALS. */
export function trimTortureLiterals<T extends object>(tasks: readonly T[]): T[] {
  return tasks.map(task => {
    const card = (task as { spec_card?: Record<string, unknown> }).spec_card
    const own = TORTURE_OWN_LITERALS[String((task as { task_id?: unknown }).task_id)]
    return card === undefined || own === undefined ? task : { ...task, spec_card: { ...card, verbatim_literals: [...own] } }
  })
}
