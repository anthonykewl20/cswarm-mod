// Phase 4: circuit breaker, prompts, agent transport and the swarm engine. Every agent here is a
// scripted fake or a fake Agent SDK `query`; no model and no network is ever reached.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { anchorHashPreimage, validateSwarmEvent } from '../shared/schemas'
import type { BoardState, MissionPacket, OutcomeAnchor, ProofContract, ReviewPacket, SwarmEvent, TaskPacket } from '../shared/schemas'
import { readBoard, updateBoard } from '../supervisor/board-store'
import { loadVerifiedPackets } from '../supervisor/packet-store'
import { readPlanReceipts } from '../supervisor/plan-waves'
import { CircuitBreaker, SOFT_CAP_WRAP_UP_MESSAGE, WORKER_SOFT_CAP_WRAP_UP_MESSAGE, capResultPacket, stepContextOf } from '../supervisor/circuit-breaker'
import {
  ORCHESTRATOR_SYSTEM_PROMPT,
  boundReviewDiff,
  buildOpusReviewerPrompt,
  buildSonnetCoderPrompt,
  loadInjectedFiles,
} from '../supervisor/prompts'
import { CswarmError, loadPolicy, sha256Hex } from '../supervisor/support'
import { SwarmEngine, applyMechanicalOverrides, requestAbort } from '../supervisor/swarm-engine'
import type { EngineResult } from '../supervisor/swarm-engine'
import { DISALLOWED_BUILTIN_TOOLS, SdkAgentTransport, buildLedgerEntry, checkAgentToolName } from '../supervisor/transport'
import type { AgentOutcome, AgentTransport, AgentTransportRequest, AgentTransportResult, SdkQueryFn } from '../supervisor/transport'
import { stagingWorktreePath } from '../supervisor/worktree-manager'
import { cleanupTemp, forbidNetwork, PLUGIN_ROOT, runCli, stripClock, tempRepo, textOfBytes } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const CLI = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
const MISSION_ID = 'csv-export'
const { policy } = loadPolicy()
const SLOW = 60_000

// ---------------------------------------------------------------------------------------------
// Fixtures

type ProofSpec = { id: string; type?: ProofContract['type']; cmd: string }

/** A proof contract is never empty: with no proofs given, PR-1 is a trivial `true` (the first task produces it). */
function anchorOf(ocs: string[], given: ProofSpec[]): OutcomeAnchor {
  const proofs = given.length > 0 ? given : [{ id: 'PR-1', cmd: 'true' }]
  const body = {
    final_outcome_summary: 'Users can export any report as a valid CSV file',
    must_be_true: ocs.map(id => ({ id, assertion: `Outcome ${id} holds for every exported report` })),
    must_not_break: [{ id: 'INV-1', invariant: 'Existing JSON export output is unchanged' }],
    proof_contract: proofs.map(proof => ({ id: proof.id, type: proof.type ?? ('automated_test' as const), cmd: proof.cmd, expected: `${proof.id} passes` })),
  }
  return { anchor_hash: sha256Hex(anchorHashPreimage(body)), ...body }
}

function missionOf(anchor: OutcomeAnchor, extra: Partial<MissionPacket> = {}): MissionPacket {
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

type Cand = {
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

function cand(id: string, options: Partial<Omit<Cand, 'task_id'>> = {}): Cand {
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

function repoWith(files: Record<string, string> = {}): TempRepo {
  const repo = tempRepo()
  repo.write('src/index.ts', 'export {}\n')
  for (const [path, content] of Object.entries(files)) repo.write(path, content)
  repo.commit('fixture')
  return repo
}

// ---------------------------------------------------------------------------------------------
// A scripted transport: deterministic agents with real ledger rows

type Partial_ = { outcome?: AgentOutcome; packet?: unknown; finalText?: string; peak?: number; missingFiles?: string[]; planned?: boolean; admitted?: Record<string, unknown>[] }
type Handler = (request: AgentTransportRequest, nth: number) => Promise<Partial_> | Partial_

function capsOf(tier: string): { softCap: number; hardCap: number } {
  const t = policy[tier as 'haiku' | 'sonnet' | 'opus_orchestrator' | 'opus_reviewer']
  return { softCap: t.softCap, hardCap: t.hardCap }
}

function finalize(request: AgentTransportRequest, partial: Partial_): AgentTransportResult {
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
    ...(request.role === 'sonnet_coder' ? { verifyRuns: [] } : {}),
    ...(partial.missingFiles === undefined ? {} : { missingFiles: partial.missingFiles }),
    ...(request.role === 'opus_orchestrator' ? { admitted: partial.admitted ?? [], planned: partial.planned ?? false } : {}),
  }
}

/** Measures every candidate through the engine's own measure_task, then calls plan_waves. */
async function planVia(request: AgentTransportRequest, cands: readonly Cand[]): Promise<Partial_> {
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

function requiredIdsOf(request: AgentTransportRequest): string[] {
  const match = /"required_ids":(\[[^\]]*\])/.exec(request.prompt.userMessage)
  return match === null ? [] : (JSON.parse(match[1] as string) as string[])
}

function reviewPacket(request: AgentTransportRequest, verdict: 'PASS' | 'FAIL', fixes: ReviewPacket['fixes'] = []): ReviewPacket {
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
function doneWorker(request: AgentTransportRequest, marker = 'done'): Partial_ {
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

function writeText(abs: string, text: string): void {
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text)
}

class ScriptedTransport implements AgentTransport {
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

type Run = { result: EngineResult; events: SwarmEvent[]; board: BoardState }

function engineFor(repo: TempRepo, transport: AgentTransport, events: SwarmEvent[], extra: { cacheStaggerMs?: number } = {}): SwarmEngine {
  return new SwarmEngine({
    repoRoot: repo.root,
    transport,
    cacheStaggerMs: extra.cacheStaggerMs ?? 0,
    measure: { offlineFallback: true },
    onEvent: event => {
      const check = validateSwarmEvent(event)
      if (!check.ok) throw new Error(`invalid event: ${check.errors.join('; ')}`)
      events.push(event)
    },
  })
}

async function runMission(repo: TempRepo, mission: MissionPacket, transport: AgentTransport, extra: { cacheStaggerMs?: number } = {}): Promise<Run> {
  const events: SwarmEvent[] = []
  const result = await engineFor(repo, transport, events, extra).runMission(mission)
  return { result, events, board: readBoard(repo.root) }
}

const ofType = <T extends SwarmEvent['type']>(events: readonly SwarmEvent[], type: T) => events.filter((event): event is Extract<SwarmEvent, { type: T }> => event.type === type)

function stagingHead(repo: TempRepo): string {
  return repo.git('rev-parse', `refs/heads/swarm/${MISSION_ID}`)
}

// ---------------------------------------------------------------------------------------------
// #129 (design §3.13): stop reasons, pointers, prompts and reports are asserted by the fields they
// carry. Each reader is anchored and strict: text of another shape reads as null, so the test fails.

/** The log paths of every `[truncated -> full log at <path>]` marker in a tool result, in order. */
const truncationLogsOf = (text: string): string[] => [...text.matchAll(/\[truncated -> full log at (\S+)\]/g)].map(m => m[1] as string)
/** A tool result that is only the pointer `[truncated -> full log at <path>]`. */
const pointerOnlyOf = (text: string): string | null => /^\[truncated -> full log at (\S+)\]$/.exec(text)?.[1] ?? null
/** run_verify's pass receipt `EXIT <code> (<ms>ms) | raw_log: <path>`. */
function verifyReceiptOf(text: string): { exit: number; ms: number; log: string } | null {
  const m = /^EXIT (\d+) \((\d+)ms\) \| raw_log: (\S+)$/.exec(text)
  return m === null ? null : { exit: Number(m[1]), ms: Number(m[2]), log: m[3] as string }
}
/** The ledger report heads `Token usage · <mission> · <PHASE>` among a text's lines. */
const ledgerHeadsOf = (text: string): { mission: string; phase: string }[] =>
  text.split('\n').flatMap(line => {
    const m = /^Token usage · (\S+) · ([A-Z_]+)$/.exec(line)
    return m === null ? [] : [{ mission: m[1] as string, phase: m[2] as string }]
  })
/** The orchestrator prompt's `MODE: WAVE_REPLAN from wave n. ... their tasks are DONE: a, b.` line. */
function waveReplanModeOf(text: string): { from: number; done: string[] } | null {
  const m = /^MODE: WAVE_REPLAN from wave (\d+)\. Waves before it are merged; their tasks are DONE: (.+)\.$/m.exec(text)
  return m === null ? null : { from: Number(m[1]), done: (m[2] as string).split(', ') }
}
/** The orchestrator prompt's `MODE: CONTINUATION of <run>, retired at its context soft cap.` line. */
const continuationOf = (text: string): string | null => /^MODE: CONTINUATION of (\S+), retired at its context soft cap\.$/m.exec(text)?.[1] ?? null
/** One mechanical review reason: the reviewer's verdict, an axis verdict, or a matrix row. */
function reviewReasonOf(reason: string): Record<string, string> | null {
  const verdict = /^reviewer verdict is ([A-Z]+)$/.exec(reason)
  if (verdict !== null) return { reviewer: verdict[1] as string }
  const axis = /^(spec|standards) axis: \1_verdict is ([A-Z]+)(?: \(.+\))?$/.exec(reason)
  if (axis !== null) return { axis: axis[1] as string, verdict: axis[2] as string }
  const row = /^((?:OC|INV|PR)-\d+): ([A-Z]+) in (outcome_matrix|invariant_matrix|proof_matrix)\b/.exec(reason)
  return row === null ? null : { id: row[1] as string, status: row[2] as string, matrix: row[3] as string }
}
/** `REVIEW_FAILED: wave w failed review with no actionable fix (r1; r2; ...)` with each reason read. */
function unfixableReviewOf(reason: string | undefined): { wave: number; reasons: (Record<string, string> | null)[] } | null {
  const m = /^REVIEW_FAILED: wave (\d+) failed review with no actionable fix \((.+)\)$/.exec(reason ?? '')
  return m === null ? null : { wave: Number(m[1]), reasons: (m[2] as string).split('; ').map(reviewReasonOf) }
}
/** `REVIEW_FAILED: wave w failed n review(s); the review cycle limit is k`. */
function reviewLimitOf(reason: string | undefined): { wave: number; failed: number; limit: number } | null {
  const m = /^REVIEW_FAILED: wave (\d+) failed (\d+) review\(s\); the review cycle limit is (\d+)$/.exec(reason ?? '')
  return m === null ? null : { wave: Number(m[1]), failed: Number(m[2]), limit: Number(m[3]) }
}
/** The manual-check question `All n wave(s) merged into <branch>. Manual checks are due ...: PR-1 (<cmd>): expect <x>; .... Confirm ...`. */
function manualChecksOf(question: string | undefined): { waves: number; branch: string; checks: { id: string; cmd: string; expected: string }[] } | null {
  const m = /^All (\d+) waves? merged into (\S+)\. Manual checks are due before it merges: (.+)\. Confirm each passes, then merge the staging branch\.$/.exec(question ?? '')
  if (m === null) return null
  const checks = (m[3] as string).split('; ').map(item => /^(PR-\d+) \((.+)\): expect (.+)$/.exec(item))
  return checks.some(check => check === null) ? null : { waves: Number(m[1]), branch: m[2] as string, checks: checks.map(check => ({ id: check?.[1] as string, cmd: check?.[2] as string, expected: check?.[3] as string })) }
}
/** A fix task contract's finding lines `- [OC-1] line 2: <issue> -> <required fix>`. */
const fixFindingsOf = (contract: string | undefined): { outcome: string; line: number | null; issue: string; fix: string }[] =>
  (contract ?? '').split('\n').flatMap(text => {
    const m = /^- \[((?:OC|INV|PR|STD)-\d+)\](?: line (\d+))?: (.+) -> (.+)$/.exec(text)
    return m === null ? [] : [{ outcome: m[1] as string, line: m[2] === undefined ? null : Number(m[2]), issue: m[3] as string, fix: m[4] as string }]
  })
/** `VERIFY_FAILED: <task>: \`<cmd>\` exited <code> (log <path>)`. */
function verifyFailedOf(reason: string | undefined): { task: string; cmd: string; exit: number; log: string } | null {
  const m = /^VERIFY_FAILED: (\S+): `(.+)` exited (\d+) \(log (\S*)\)$/.exec(reason ?? '')
  return m === null ? null : { task: m[1] as string, cmd: m[2] as string, exit: Number(m[3]), log: m[4] as string }
}
/** `REPEATED_NEED_CONTEXT: <task> still needs a, b after n re-measured retry`. */
function repeatedNeedOf(reason: string | undefined): { task: string; files: string[]; retries: number } | null {
  const m = /^REPEATED_NEED_CONTEXT: (\S+) still needs (.+) after (\d+) re-measured retry$/.exec(reason ?? '')
  return m === null ? null : { task: m[1] as string, files: (m[2] as string).split(', '), retries: Number(m[3]) }
}
/** `OVERSIZED_NEED_CONTEXT: <task> with a, b measures n tokens, over the max limit by d`. */
function oversizedNeedOf(reason: string | undefined): { task: string; files: string[]; measured: number; limit: number; over: number } | null {
  const m = /^OVERSIZED_NEED_CONTEXT: (\S+) with (.+) measures (\d+) tokens, over the (\d+) limit by (\d+)$/.exec(reason ?? '')
  return m === null ? null : { task: m[1] as string, files: (m[2] as string).split(', '), measured: Number(m[3]), limit: Number(m[4]), over: Number(m[5]) }
}
/** The `supervisor-cli run --repo <path> (a | b | c) [--opt]` usage line as its alternatives and options. */
function runUsageOf(stderr: string): { modes: string[]; options: string[] } | null {
  const lines = stderr.split('\n').flatMap(line => {
    const m = /^(?:usage: | +)supervisor-cli run --repo <path> \((.+)\)((?: \[[^\]]+\])*)$/.exec(line)
    return m === null ? [] : [{ modes: (m[1] as string).split(' | '), options: [...(m[2] as string).matchAll(/\[([^\]]+)\]/g)].map(o => o[1] as string) }]
  })
  return lines.length === 1 ? (lines[0] as { modes: string[]; options: string[] }) : null
}

// ---------------------------------------------------------------------------------------------
// Step 1: the circuit breaker

describe('circuit breaker', () => {
  const breakerFor = (tier: 'haiku' | 'sonnet' | 'opus_orchestrator' | 'opus_reviewer', repoRoot: string, abortController?: AbortController) =>
    new CircuitBreaker({ policy, tier, agentRunId: `spec-${tier}`, repoRoot, ...(abortController === undefined ? {} : { abortController }) })

  it('gates on input + cache_read + cache_creation of one step, never on output or cumulative billing', () => {
    expect(stepContextOf({ input_tokens: 10, cache_read_input_tokens: 70_000, cache_creation_input_tokens: 5 })).toBe(70_015)
    const repo = tempRepo()
    const breaker = breakerFor('haiku', repo.root)
    breaker.beginStep('m1')
    // 79,999 of context plus a huge output: still below the 80k soft cap.
    expect(breaker.observeUsage({ input_tokens: 9_999, cache_read_input_tokens: 70_000, cache_creation_input_tokens: 0, output_tokens: 50_000 } as never)).toBe('OK')
    breaker.beginStep('m2')
    expect(breaker.observeUsage({ input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })).toBe('OK')
    expect(breaker.snapshot()).toMatchObject({ step_context_tokens: 1_000, peak_step_context_tokens: 79_999, turns_completed: 2, soft_cap_hit: false })
  })

  it('soft cap (Haiku 80k): locks mutate/verify/plan tools, keeps reads, grants exactly one wrap-up turn', () => {
    const repo = tempRepo()
    const breaker = breakerFor('haiku', repo.root)
    breaker.beginStep('m1')
    expect(breaker.observeUsage({ input_tokens: 80_000 })).toBe('SOFT_CAP')
    for (const kind of ['mutate', 'verify', 'plan'] as const) expect(breaker.checkTool(kind)).toMatchObject({ allow: false, code: 'SOFT_CAP_LOCKOUT', reason: SOFT_CAP_WRAP_UP_MESSAGE })
    expect(breaker.checkTool('read')).toEqual({ allow: true })
    expect(breaker.beginStep('m2')).toBe('WRAP_UP')
    expect(breaker.beginStep('m2')).toBe('WRAP_UP')
    expect(breaker.beginStep('m3')).toBe('TERMINATE')
  })

  it('hard cap (Haiku 95k, Sonnet 150k): aborts with HARD_CAP_BREACH and ends HARD_CAPPED', () => {
    const repo = tempRepo()
    for (const [tier, cap] of [['haiku', 95_000], ['sonnet', 150_000], ['opus_orchestrator', 150_000], ['opus_reviewer', 150_000]] as const) {
      const controller = new AbortController()
      const breaker = breakerFor(tier, repo.root, controller)
      breaker.beginStep('m1')
      expect(breaker.observeUsage({ input_tokens: cap - 1 })).toBe('SOFT_CAP')
      expect(controller.signal.aborted).toBe(false)
      expect(breaker.observeUsage({ input_tokens: cap })).toBe('HARD_CAP')
      expect(controller.signal.reason).toBe('HARD_CAP_BREACH')
      expect(breaker.checkTool('read')).toMatchObject({ allow: false, code: 'HARD_CAP_BREACH' })
      expect(breaker.snapshot()).toMatchObject({ hard_cap_hit: true, terminal_status: 'HARD_CAPPED' })
    }
    expect(breakerFor('sonnet', repo.root).limits).toMatchObject({ softCap: 120_000, hardCap: 150_000, extraReadBudget: 8_000, maxToolResultPerTurnChars: 8_000 })
    expect(breakerFor('opus_reviewer', repo.root).limits).toMatchObject({ softCap: 120_000, maxToolResultPerTurnTokens: 2_000, extraReadBudget: Number.POSITIVE_INFINITY })
  })

  it('multi-tool truncation: every tool result of one turn shares 8,000 chars; the overflow spills to a log', () => {
    const repo = tempRepo()
    const breaker = breakerFor('sonnet', repo.root)
    breaker.beginStep('m1')
    const first = breaker.boundToolOutput('a'.repeat(5_000))
    expect(first).toMatchObject({ truncated: false, chars: 5_000 })
    const big = `HEAD-${'b'.repeat(9_000)}-TAIL`
    const second = breaker.boundToolOutput(big)
    expect(second.truncated).toBe(true)
    expect(second.text.length).toBeLessThanOrEqual(3_000)
    expect(truncationLogsOf(second.text)).toEqual(['.swarm/logs/spec-sonnet-turn-1-tool-2.log'])
    expect(second.text.startsWith('HEAD-')).toBe(true)
    expect(second.text.endsWith('-TAIL')).toBe(true)
    expect(readFileSync(join(repo.root, '.swarm', 'logs', 'spec-sonnet-turn-1-tool-2.log'), 'utf8')).toBe(big)
    // The turn's budget is spent: a third result is only a pointer.
    const third = breaker.boundToolOutput('c'.repeat(100))
    expect(pointerOnlyOf(third.text)).toBe('.swarm/logs/spec-sonnet-turn-1-tool-3.log')
    expect(breaker.turnToolChars).toBeLessThanOrEqual(8_000 + third.text.length)
    // A new turn gets a fresh budget.
    breaker.beginStep('m2')
    expect(breaker.boundToolOutput('d'.repeat(7_999)).truncated).toBe(false)
    expect(breaker.snapshot().truncations_count).toBe(2)
  })

  it('unplanned reads meter ceil(bytes / 2) against extraReadBudget; the overrun is blocked and forces NEED_CONTEXT', () => {
    const repo = tempRepo()
    const haiku = breakerFor('haiku', repo.root)
    expect(haiku.meterUnplannedRead('src/a.ts', 7_999)).toEqual({ allow: true, tokens: 4_000 })
    const blocked = haiku.meterUnplannedRead('./src/b.ts:1-20', 1)
    expect(blocked).toMatchObject({ allow: false, code: 'EXTRA_READ_BUDGET_EXCEEDED', tokens: 1 })
    expect(haiku.checkTool('read')).toMatchObject({ allow: false, code: 'NEED_CONTEXT_FAST_FAIL' })
    expect(haiku.snapshot()).toMatchObject({ used_extra_read_tokens: 4_000, extra_read_budget: 4_000, blocked_reads_count: 1, missing_files: ['src/b.ts:1-20'], forced_status: 'NEED_CONTEXT' })
    const sonnet = breakerFor('sonnet', repo.root)
    expect(sonnet.meterUnplannedRead('src/a.ts', 16_000).allow).toBe(true)
    expect(sonnet.meterUnplannedRead('src/c.ts', 2).allow).toBe(false)
    expect(sonnet.isFastFailed).toBe(true)
  })

  it('caps the ResultPacket at 600 chars / 150 tokens and rejects non-JSON prose', () => {
    const notes = 'word '.repeat(400)
    const capped = capResultPacket(`Here you go: {"status":"DONE","files_changed":["./src/a.ts",".swarm/x"],"verify":{"cmd":"npm test","exit_code":0,"passed":true,"summary":"ok"},"notes":"${notes}","extra":1}`, 'T1', '.swarm/results/w1-T1.json')
    expect(capped.ok).toBe(true)
    if (!capped.ok) return
    const { task_id: _t, log_ref: _l, ...authored } = capped.packet
    expect(JSON.stringify(authored).length).toBeLessThanOrEqual(600)
    expect(capped.packet.notes.length).toBeLessThan(notes.length)
    expect(Math.ceil(capped.packet.notes.length / 4)).toBeLessThanOrEqual(150)
    expect(capped.notesTruncated).toBe(true)
    expect(capped.packet.files_changed).toEqual(['src/a.ts'])
    expect(capResultPacket('I fixed it, everything works now.', 'T1', 'x')).toMatchObject({ ok: false, code: 'NON_JSON_OUTPUT' })
    expect(capResultPacket('{"status":"GREAT"}', 'T1', 'x')).toMatchObject({ ok: false, code: 'INVALID_RESULT_PACKET' })
  })
})

// ---------------------------------------------------------------------------------------------
// Step 2: prompts

describe('prompt builders', () => {
  it('system prompts are byte-identical per tier; the task and its slices close the user message', () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'line1\nline2\nline3\n' })
    const anchor = anchorOf(['OC-1'], [])
    const mission = missionOf(anchor)
    const head = repo.git('rev-parse', 'HEAD')
    const packet = (id: string, refs: string[]): TaskPacket => ({ ...cand(id, { read_only_refs: refs }), worker_id: `w1-${id}`, worktree: `.swarm/wt/w1-${id}`, receipt_hash: 'f'.repeat(64), edit_targets: ['src/a.ts'] })
    const p1 = packet('T1', ['src/b.ts:2-3'])
    const p2 = packet('T2', [])
    const one = buildSonnetCoderPrompt({ mission, task: p1, files: loadInjectedFiles(repo.root, head, p1) })
    const two = buildSonnetCoderPrompt({ mission, task: p2, files: loadInjectedFiles(repo.root, head, p2) })
    expect(one.systemPrompt).toBe(two.systemPrompt)
    expect(one.systemPrompt).not.toContain('T1')
    expect(ORCHESTRATOR_SYSTEM_PROMPT).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(one.userMessage.indexOf('<cswarm-mission')).toBe(0)
    expect(one.userMessage.indexOf('TASK T1')).toBeGreaterThan(one.userMessage.indexOf('GOAL:'))
    expect(one.userMessage).toContain('line2\nline3\n')
    expect(one.userMessage).not.toContain('line1')
    expect(one).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high', tier: 'sonnet' })
  })

  it('the reviewer gets the current wave first, prior files only while they fit, and the rest named', () => {
    const file = (path: string, size: number) => `diff --git a/${path} b/${path}\n${'+'.repeat(size)}\n`
    const bounded = boundReviewDiff(file('src/now.ts', 100), file('src/a.ts', 50) + file('src/big.ts', 1_000), 400)
    expect(bounded.current).toContain('src/now.ts')
    expect(bounded.prior).toContain('src/a.ts')
    expect(bounded.truncatedFiles).toEqual(['src/big.ts'])
    expect(boundReviewDiff(file('src/now.ts', 500), '', 400).currentTooLarge).toBe(true)
    const anchor = anchorOf(['OC-1'], [])
    const prompt = buildOpusReviewerPrompt({
      mission: missionOf(anchor),
      anchor,
      wave: { wave_number: 1, review_cycle: 1, tasks: [], required_ids: ['OC-1'] },
      proofs: [],
      staging_branch: 'swarm/x',
      base_commit: 'a'.repeat(40),
      wave_base_head: 'b'.repeat(40),
      current_wave_diff: file('src/now.ts', 10),
      cumulative_diff: file('src/big.ts', 200_000),
    })
    expect(prompt).toMatchObject({ diff_truncated: true, truncated_files: ['src/big.ts'], current_wave_too_large: false, effort: 'high' })
    expect(prompt.userMessage).toContain('read_staging_slice: src/big.ts')
  })
})

// ---------------------------------------------------------------------------------------------
// Step 3: the SDK transport against a fake `query`

type FakeTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }

function fakeSdk(script: (ctx: { tools: FakeTool[]; options: Record<string, unknown>; next: () => Promise<string | undefined>; call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }> }) => AsyncGenerator<unknown>) {
  let tools: FakeTool[] = []
  const seen: { options: Record<string, unknown>; prompts: string[] }[] = []
  const factory = (_name: string, list: unknown[]) => {
    tools = list as FakeTool[]
    return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
  }
  const query = ((args: { prompt: AsyncIterable<{ message: { content: string } }>; options: Record<string, unknown> }) => {
    const iterator = args.prompt[Symbol.asyncIterator]()
    const record = { options: args.options, prompts: [] as string[] }
    seen.push(record)
    const next = async () => {
      const item = await iterator.next()
      if (item.done === true) return undefined
      record.prompts.push(item.value.message.content)
      return item.value.message.content
    }
    const call = async (name: string, input: Record<string, unknown>) => {
      const tool = tools.find(item => item.name === name)
      if (tool === undefined) throw new Error(`tool ${name} not registered`)
      const out = await tool.handler(input, {})
      return { text: stripClock(out.content.map(part => part.text).join('')), isError: out.isError === true }
    }
    return script({ tools, options: args.options, next, call })
  }) as unknown as SdkQueryFn
  return { query, factory, seen, tools: () => tools }
}

const start = (id: string, usage: Record<string, number>) => ({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id, usage } } })
const resultOf = (text: string, modelUsage: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: text, modelUsage })

function workerRequest(repo: TempRepo, task: TaskPacket, extra: Partial<AgentTransportRequest> = {}): AgentTransportRequest {
  const head = repo.git('rev-parse', 'HEAD')
  const anchor = anchorOf(['OC-1'], [])
  const prompt = buildSonnetCoderPrompt({ mission: missionOf(anchor), task, files: loadInjectedFiles(repo.root, head, task) })
  return {
    role: 'sonnet_coder',
    agentRunId: 'w1-T1',
    ledgerRole: 'worker',
    missionId: MISSION_ID,
    wave: 1,
    taskId: task.task_id,
    taskTitle: task.title,
    prompt,
    repoRoot: repo.root,
    cwd: repo.root,
    task,
    preInjected: [...task.edit_targets, ...task.read_only_refs],
    maxTurns: 8,
    ...extra,
  }
}

function sonnetPacket(extra: Partial<TaskPacket> = {}): TaskPacket {
  return { ...cand('T1', { edit_targets: ['src/a.ts'], read_only_refs: ['src/b.ts'], verify_cmd: 'grep -q fixed src/a.ts', produces_proofs: ['PR-1'] }), worker_id: 'w1-T1', worktree: '.swarm/wt/w1-T1', receipt_hash: 'f'.repeat(64), ...extra }
}

describe('SdkAgentTransport (fake SDK)', () => {
  it('isolates the child, allows only registered cswarm tools, enforces containment and reconciles every model key', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 2\n', 'src/other.ts': `${'x'.repeat(99)}\n`.repeat(10) })
    const fake = fakeSdk(async function* ({ call, next, options }) {
      await next()
      yield start('msg_1', { input_tokens: 3_000, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 200, output_tokens: 1 })
      const free = await call('read_slice', { path: 'src/b.ts' })
      expect(free.isError).toBe(false)
      const metered = await call('read_slice', { path: 'src/other.ts', start_line: 1, end_line: 4 })
      expect(metered.text).toContain('<file path="src/other.ts"')
      expect((await call('surgical_edit', { path: 'src/other.ts', old_text: 'x', new_text: 'y' })).text).toContain('UNAUTHORIZED_EDIT')
      expect((await call('list_files', { path_prefix: '.swarm' })).text).toContain('PATH_REFUSED')
      expect((await call('read_slice', { path: '.git/config' })).text).toContain('PATH_REFUSED')
      expect((await call('read_slice', { path: '../../etc/passwd' })).isError).toBe(true)
      expect((await call('surgical_edit', { path: 'src/a.ts', old_text: 'export const a = 1', new_text: "export const a = 'fixed'" })).text).toContain('ok')
      expect(verifyReceiptOf((await call('run_verify', {})).text)).toMatchObject({ exit: 0, log: '.swarm/logs/verify-w1-T1-1.log' })
      const hook = (options.hooks as { PreToolUse: { hooks: ((input: unknown, id: string, ctx: unknown) => Promise<Record<string, unknown>>)[] }[] }).PreToolUse[0]?.hooks[0]
      const denied = await hook?.({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }, 't1', { signal: new AbortController().signal })
      expect(denied).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
      const plan = await hook?.({ hook_event_name: 'PreToolUse', tool_name: 'mcp__cswarm-tools__submit_plan', tool_input: {} }, 't2', { signal: new AbortController().signal })
      expect(plan).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
      expect(await hook?.({ hook_event_name: 'PreToolUse', tool_name: 'mcp__cswarm-tools__read_slice', tool_input: {} }, 't3', { signal: new AbortController().signal })).toEqual({})
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', usage: { input_tokens: 3_000, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 200, output_tokens: 40 } } }
      yield resultOf('{"status":"DONE","files_changed":["src/a.ts"],"verify":{"cmd":"grep -q fixed src/a.ts","exit_code":0,"passed":true,"summary":"ok"},"notes":"fixed"}', {
        'claude-sonnet-5-5': { inputTokens: 3_000, outputTokens: 400, cacheReadInputTokens: 1_000, cacheCreationInputTokens: 200, costUSD: 0.01 },
        'claude-haiku-5-5': { inputTokens: 50, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      })
      expect(await next()).toBeUndefined()
    })
    const usage: SwarmEvent[] = []
    const transport = new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory })
    const result = await transport.runAgent(workerRequest(repo, sonnetPacket(), { onUsage: event => usage.push(event) }))

    const options = fake.seen[0]?.options as Record<string, unknown>
    expect(options).toMatchObject({ settingSources: [], strictMcpConfig: true, persistSession: false, includePartialMessages: true, tools: [], model: 'claude-sonnet-5-5', effort: 'high', maxTurns: 8 })
    expect(options.disallowedTools).toEqual([...DISALLOWED_BUILTIN_TOOLS])
    expect(options.allowedTools).toEqual(['read_slice', 'grep_repo', 'list_files', 'surgical_edit', 'write_target', 'run_verify', 'diff_worktree', 'report_blocker'].map(name => `mcp__cswarm-tools__${name}`))
    expect(Object.keys(options.mcpServers as object)).toEqual(['cswarm-tools'])
    expect((options.env as Record<string, string>).CLAUDECODE).toBeUndefined()
    expect(checkAgentToolName(['read_slice'], 'mcp__other__read_slice').allow).toBe(false)

    expect(result.outcome).toBe('COMPLETED')
    expect(result.verifyRuns?.[0]).toMatchObject({ exitCode: 0, passed: true })
    expect(result.breaker).toMatchObject({ used_extra_read_tokens: Math.ceil(400 / 2), turns_completed: 1, peak_step_context_tokens: 4_200 })
    expect(result.ledgerEntry).toMatchObject({
      accounting_source: 'RECONCILED_MODEL_USAGE',
      lifecycle_status: 'DONE',
      fresh_input_tokens: 3_050,
      output_tokens: 405,
      total_tokens: 3_050 + 405 + 1_000 + 200,
      auxiliary_by_model: { 'claude-haiku-5-5': { fresh_input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    })
    expect(usage.map(event => (event as { accounting_source: string }).accounting_source)).toEqual(['LIVE_STREAM_ESTIMATE', 'LIVE_STREAM_ESTIMATE', 'RECONCILED_MODEL_USAGE'])
    for (const event of usage) expect(validateSwarmEvent(event).ok).toBe(true)
    expect(readFileSync(join(repo.root, 'src/a.ts'), 'utf8')).toContain('fixed')
  })

  it('soft cap: pushes the one wrap-up message, then closes the prompt stream', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'b\n' })
    const fake = fakeSdk(async function* ({ call, next }) {
      await next()
      yield start('msg_1', { input_tokens: 1_000, cache_read_input_tokens: 119_000 })
      expect((await call('surgical_edit', { path: 'src/a.ts', old_text: 'a = 1', new_text: 'a = 2' })).text).toBe(SOFT_CAP_WRAP_UP_MESSAGE)
      expect((await call('read_slice', { path: 'src/b.ts' })).isError).toBe(false)
      yield resultOf('still thinking about it')
      expect(await next()).toBe(WORKER_SOFT_CAP_WRAP_UP_MESSAGE)
      yield start('msg_2', { input_tokens: 500, cache_read_input_tokens: 120_000 })
      yield resultOf('{"status":"FAILED","files_changed":[],"verify":{"cmd":"","exit_code":null,"passed":false,"summary":""},"notes":"soft capped"}')
      expect(await next()).toBeUndefined()
    })
    const transport = new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory })
    const result = await transport.runAgent(workerRequest(repo, sonnetPacket()))
    expect(fake.seen[0]?.prompts.filter(text => text === WORKER_SOFT_CAP_WRAP_UP_MESSAGE)).toHaveLength(1)
    expect(result.outcome).toBe('SOFT_CAPPED')
    expect(result.ledgerEntry).toMatchObject({ lifecycle_status: 'SOFT_CAPPED', cap_status: 'SOFT_CAPPED', accounting_source: 'RECONCILED_MODEL_USAGE' })
    expect(readFileSync(join(repo.root, 'src/a.ts'), 'utf8')).toBe('export const a = 1\n')
  })

  it('hard cap: aborts the query mid-stream with HARD_CAP_BREACH and keeps the partial usage', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'b\n' })
    let controller: AbortController | undefined
    const fake = fakeSdk(async function* ({ next, options }) {
      controller = options.abortController as AbortController
      await next()
      yield start('msg_1', { input_tokens: 2_000, cache_read_input_tokens: 148_000 })
      controller = options.abortController as AbortController
      yield resultOf('never seen')
    })
    const result = await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(workerRequest(repo, sonnetPacket()))
    expect(controller?.signal.reason).toBe('HARD_CAP_BREACH')
    expect(result.outcome).toBe('HARD_CAPPED')
    expect(result.ledgerEntry).toMatchObject({ accounting_source: 'PARTIAL_ON_ABORT', lifecycle_status: 'HARD_CAPPED', cap_status: 'HARD_CAPPED', cache_read_input_tokens: 148_000 })
  })

  it('a blocked unplanned read fast-fails the run to NEED_CONTEXT with missing_files', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'b\n', 'src/huge.ts': textOfBytes(20_000) })
    const fake = fakeSdk(async function* ({ call, next }) {
      await next()
      yield start('msg_1', { input_tokens: 5_000 })
      expect((await call('read_slice', { path: 'src/huge.ts' })).text).toContain('NEED_CONTEXT')
      await new Promise(resolve => setImmediate(resolve))
      yield start('msg_2', { input_tokens: 5_100 })
      yield resultOf('{"status":"DONE"}')
    })
    const result = await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(workerRequest(repo, sonnetPacket()))
    expect(result.outcome).toBe('NEED_CONTEXT')
    expect(result.missingFiles).toEqual(['src/huge.ts'])
    expect(result.packet).toMatchObject({ status: 'NEED_CONTEXT', missing_files: ['src/huge.ts'] })
    expect(result.breaker).toMatchObject({ blocked_reads_count: 1, forced_status: 'NEED_CONTEXT' })
  })

  it('tool output shares one per-turn budget across tool calls; overflow lands in .swarm/logs', async () => {
    const repo = repoWith({ 'src/a.ts': `${'a'.repeat(99)}\n`.repeat(50), 'src/b.ts': `${'b'.repeat(99)}\n`.repeat(50) })
    let second = ''
    const fake = fakeSdk(async function* ({ call, next }) {
      await next()
      yield start('msg_1', { input_tokens: 5_000 })
      expect((await call('read_slice', { path: 'src/a.ts' })).text).not.toContain('[truncated')
      second = (await call('read_slice', { path: 'src/b.ts' })).text
      yield resultOf('{"status":"FAILED","files_changed":[],"verify":{"cmd":"","exit_code":null,"passed":false,"summary":""},"notes":"x"}')
    })
    await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(workerRequest(repo, sonnetPacket({ read_only_refs: ['src/b.ts'] })))
    expect(truncationLogsOf(second)).toEqual(['.swarm/logs/w1-T1-turn-1-tool-2.log'])
    expect(readFileSync(join(repo.root, '.swarm/logs/w1-T1-turn-1-tool-2.log'), 'utf8')).toContain('bbbb')
  })
})

// ---------------------------------------------------------------------------------------------
// Step 4: the engine

const VERIFY_A = 'grep -q done src/a.ts'

describe('swarm engine', () => {
  it('Mode A: plans, staggers same-tier starts, gates, merges, reviews and emits exactly one DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const mission = missionOf(anchorOf(['OC-1', 'OC-2'], [{ id: 'PR-1', cmd: VERIFY_A }]))
    const cands = [
      cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }),
      cand('T2', { edit_targets: ['src/b.ts'], satisfies_outcomes: ['OC-2'] }),
      cand('H1', { tier: 'haiku', read_only_refs: ['src/index.ts'] }),
    ]
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, cands) })
    const { result, events, board } = await runMission(repo, mission, transport, { cacheStaggerMs: 40 })
    expect(result.status).toBe('DONE')
    // Same-tier stagger: T2 waits one 40 ms step; H1 (another tier) does not wait for T1.
    const starts = transport.starts
    expect(transport.ids().slice(0, 1)).toEqual(['orch-w1'])
    expect(starts.get('w1-T2') as number).toBeGreaterThan(starts.get('w1-T1') as number)
    expect(starts.get('w1-H1') as number).toBeLessThan(starts.get('w1-T2') as number)
    expect((starts.get('w1-T2') as number) - (starts.get('orch-w1') as number)).toBeGreaterThanOrEqual(40)

    for (const file of ['task-packets.json', 'board.json', 'execution-plan.md']) expect(existsSync(join(repo.root, '.swarm', file))).toBe(true)
    const planReady = ofType(events, 'PROGRESS').find(event => event.plan !== undefined)
    expect(planReady?.plan?.tasks.map(task => task.task_id).sort()).toEqual(['H1', 'T1', 'T2'])
    expect(ofType(events, 'WAVE_ROLLOVER')).toEqual([expect.objectContaining({ from_wave: 0, to_wave: 1, total_waves: 1 })])
    expect(ofType(events, 'DONE')).toHaveLength(1)
    expect(ofType(events, 'BLOCKED')).toHaveLength(0)
    const done = ofType(events, 'DONE')[0]
    expect(done?.summary).toContain('## Outcome matrix')
    expect(done?.summary).toContain('- OC-1: PASS')
    expect(ledgerHeadsOf(done?.summary ?? '').map(head => head.mission)).toEqual(['csv-export'])
    expect(done).toMatchObject({ outcomes_proven: 2, outcomes_total: 2, staging_branch: `swarm/${MISSION_ID}` })

    expect(board.status).toBe('DONE')
    expect(board.waves[0]).toMatchObject({ phase: 'MERGED', review_verdict: 'PASS', verify_passed: true, merged_commit: stagingHead(repo) })
    expect(Object.values(board.tasks).map(task => task.status)).toEqual(['DONE', 'DONE', 'DONE'])
    expect(board.agent_ledger.map(entry => entry.agent_run_id).sort()).toEqual(['orch-w1', 'reviewer-w1', 'w1-H1', 'w1-T1', 'w1-T2'])
    expect(board.completed_commits).toHaveLength(2)
    expect(readFileSync(join(repo.root, '.swarm', 'proofs', MISSION_ID, 'wave-1', 'PR-1.log'), 'utf8')).toBeDefined()
    expect(repo.git('show', `swarm/${MISSION_ID}:src/a.ts`)).toContain('done T1')
    // The main checkout is untouched.
    expect(readFileSync(join(repo.root, 'src/a.ts'), 'utf8')).toBe('export const a = 0\n')
  })

  it('wave boundary: receipts are re-measured at the new staging head before the next wave spawns', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], []))
    const cands = [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.ts'], read_only_refs: ['src/a.ts'], depends_on: ['T1'] })]
    let planned: Record<string, string> = {}
    const transport = new ScriptedTransport({
      orchestrator: async req => {
        const out = await planVia(req, cands)
        planned = Object.fromEntries(loadVerifiedPackets(repo.root).packets.map(packet => [packet.task_id, packet.receipt_hash]))
        return out
      },
    })
    const { result, board } = await runMission(repo, mission, transport)
    expect(result.status).toBe('DONE')
    const t2 = loadVerifiedPackets(repo.root).packets.find(packet => packet.task_id === 'T2') as TaskPacket
    expect(t2.receipt_hash).not.toBe(planned.T2)
    const receipt = JSON.parse(readFileSync(join(repo.root, '.swarm', 'receipts', `${t2.receipt_hash}.json`), 'utf8')) as { git_head: string }
    expect(receipt.git_head).toBe(board.waves[0]?.merged_commit)
    // T2 was injected the wave-1 result.
    const t2Call = transport.calls.find(call => call.agentRunId === 'w2-T2')
    expect(t2Call?.prompt.userMessage).toContain('done T1')
  })

  it('wave boundary: a task that grows past 46,848 tokens is split by a fresh orch-w2', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/big.ts': textOfBytes(2_000), 'src/a.ts': 'export const a = 0\n' })
    const mission = missionOf(anchorOf(['OC-1', 'OC-2'], []))
    const cands = [
      cand('T1', { edit_targets: ['src/big.ts'], verify_cmd: 'test -s src/big.ts', produces_proofs: ['PR-1'] }),
      cand('T2', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts'], depends_on: ['T1'], satisfies_outcomes: ['OC-2'] }),
    ]
    let replanMessage = ''
    const transport = new ScriptedTransport({
      orchestrator: async (req, nth) => {
        if (nth === 1) return planVia(req, cands)
        replanMessage = req.prompt.userMessage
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
    const { result, board, events } = await runMission(repo, mission, transport)
    expect(result.status).toBe('DONE')
    expect(transport.ids()).toContain('orch-w2')
    expect(waveReplanModeOf(replanMessage)).toEqual({ from: 2, done: ['T1'] })
    const oversized = JSON.parse(/OVERSIZED: (\[.*\])/.exec(replanMessage)?.[1] ?? '[]') as { task_id: string; measured_initial: number; max_initial_allowed: number; over_by: number }[]
    expect(oversized).toHaveLength(1)
    expect(oversized[0]).toMatchObject({ task_id: 'T2', max_initial_allowed: 46_848 })
    expect(oversized[0]?.over_by).toBe((oversized[0]?.measured_initial ?? 0) - 46_848)
    expect(board.tasks.T2).toBeUndefined()
    expect(board.waves[1]?.task_ids.sort()).toEqual(['T2a', 'T2b'])
    expect(board.agent_ledger.find(entry => entry.agent_run_id === 'orch-w2')).toMatchObject({ wave: 2, role: 'orchestrator' })
    expect(ofType(events, 'DONE')).toHaveLength(1)
  })

  it('orchestrator rollover: orch-w1 checkpoints at its 120k soft cap and orch-w1-cont finishes the plan', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], []))
    const t1 = cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })
    const t2 = cand('T2', { edit_targets: ['src/b.ts'] })
    let receiptT1 = ''
    let call = 0
    const fake = fakeSdk(async function* ({ call: tool, next }) {
      call += 1
      const first = (await next()) ?? ''
      if (call === 1) {
        expect(first).toContain('MODE: INITIAL_PLANNING')
        const measured = JSON.parse((await tool('measure_task', { candidate: t1 })).text) as { verdict: string; receipt_hash: string }
        receiptT1 = measured.receipt_hash
        yield start('msg_1', { input_tokens: 2_000, cache_read_input_tokens: 118_500 })
        expect((await tool('measure_task', { candidate: t2 })).text).toBe(SOFT_CAP_WRAP_UP_MESSAGE)
        yield resultOf('measuring T2 next')
        expect(await next()).toBe(SOFT_CAP_WRAP_UP_MESSAGE)
        yield start('msg_2', { input_tokens: 300, cache_read_input_tokens: 120_500 })
        yield resultOf('{"status":"CHECKPOINT","decisions":["T1 admitted as measured"],"next":"measure T2, then plan"}', {
          'claude-opus-5-5': { inputTokens: 2_300, outputTokens: 200, cacheReadInputTokens: 239_000, cacheCreationInputTokens: 0 },
        })
        expect(await next()).toBeUndefined()
        return
      }
      expect(continuationOf(first)).toBe('orch-w1')
      expect(first).toContain(receiptT1)
      yield start('msg_3', { input_tokens: 9_000 })
      const measured = JSON.parse((await tool('measure_task', { candidate: t2 })).text) as { receipt_hash: string }
      // v0.2 E7.3 (#63): T1 was measured by the retired orch-w1; the continuation references its receipt only.
      const plan = JSON.parse((await tool('submit_plan', { tasks: [{ task_id: 'T1', receipt_hash: receiptT1 }, { task_id: 'T2', receipt_hash: measured.receipt_hash }] })).text) as { ok: boolean }
      expect(plan.ok).toBe(true)
      yield resultOf('{"status":"PLANNED","total_waves":1,"task_ids":["T1","T2"]}', { 'claude-opus-5-5': { inputTokens: 9_000, outputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } })
    })
    const sdk = new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory })
    const scripted = new ScriptedTransport({})
    const hybrid: AgentTransport = { runAgent: request => (request.role === 'opus_orchestrator' ? sdk.runAgent(request) : scripted.runAgent(request)) }
    const { result, board, events } = await runMission(repo, mission, hybrid)
    expect(result.status).toBe('DONE')
    expect(board.agent_ledger.find(entry => entry.agent_run_id === 'orch-w1')).toMatchObject({ lifecycle_status: 'RETIRED', cap_status: 'SOFT_CAPPED', peak_step_context_tokens: 120_800 })
    expect(board.agent_ledger.find(entry => entry.agent_run_id === 'orch-w1-cont')).toMatchObject({ lifecycle_status: 'DONE' })
    const checkpoint = board.decisions.find(decision => decision.decision.startsWith('CHECKPOINT '))
    expect(checkpoint).toMatchObject({ by: 'orchestrator' })
    expect(JSON.parse(checkpoint?.decision.slice('CHECKPOINT '.length) ?? '{}')).toMatchObject({ from: 'orch-w1', admitted: ['T1'] })
    // v0.2 E7.3 (#63): each ADMIT is a durable PLAN_RECEIPT event, T1's written by the retired orch-w1.
    const receipts = readPlanReceipts(repo.root, MISSION_ID)
    expect(receipts.map(item => [item.task_id, item.agent_run_id])).toEqual([['T1', 'orch-w1'], ['T2', 'orch-w1-cont']])
    expect(receipts[0]?.receipt_hash).toBe(receiptT1)
    expect(receipts[0]?.candidate).toEqual(t1)
    expect(ofType(events, 'DONE')).toHaveLength(1)
  })

  it('a third soft-capped orchestrator session ends the planning NEEDS_USER PLAN_NEEDS_USER (#232), with each attempt as a reason', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({ orchestrator: () => ({ outcome: 'SOFT_CAPPED', packet: { status: 'CHECKPOINT', decisions: [], next: 'more' } }) })
    const { result, events, board } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('NEEDS_USER')
    expect(result.reason?.split(': ').slice(0, 2)).toEqual(['PLAN_NEEDS_USER', 'orch-w1'])
    expect(transport.ids()).toEqual(['orch-w1', 'orch-w1-cont', 'orch-w1-cont2'])
    expect(ofType(events, 'NEEDS_USER')).toHaveLength(1)
    expect(ofType(events, 'BLOCKED')).toHaveLength(0)
    const stops = board.decisions.filter(decision => decision.decision.startsWith('PLAN_NEEDS_USER '))
    expect(stops).toHaveLength(1)
    const stop = JSON.parse(stops[0]?.decision.slice('PLAN_NEEDS_USER '.length) ?? '{}') as { from: string; attempts: number; reasons: string[] }
    expect([stop.from, stop.attempts, stop.reasons.length]).toEqual(['orch-w1', 3, 6])
    expect(stop.reasons.filter((_, index) => index % 2 === 0).map(reason => /^attempt (\d): /.exec(reason)?.[1])).toEqual(['1', '2', '3'])
    expect(stop.reasons.filter((_, index) => index % 2 === 1).map(reason => /^([\w-]+) reached its context soft cap/.exec(reason)?.[1])).toEqual(['orch-w1', 'orch-w1-cont', 'orch-w1-cont2'])
  })

  it('review overrides: a proof that exits non-zero fails the wave over the reviewer PASS', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'exit 3' }]))
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]) })
    const { result, board, events } = await runMission(repo, mission, transport)
    expect(result.status).toBe('BLOCKED')
    const unfixable = unfixableReviewOf(result.reason)
    expect(unfixable?.wave).toBe(1)
    expect(unfixable?.reasons.slice(0, 3)).toEqual([{ reviewer: 'FAIL' }, { axis: 'spec', verdict: 'FAIL' }, { id: 'PR-1', status: 'FAIL', matrix: 'proof_matrix' }])
    expect(board.waves[0]).toMatchObject({ review_verdict: 'FAIL', verify_passed: false, phase: 'BLOCKED' })
    const saved = JSON.parse(readFileSync(join(repo.root, '.swarm/results/reviewer-w1.json'), 'utf8')) as { effective: ReviewPacket }
    expect(saved.effective.proof_matrix).toEqual([{ id: 'PR-1', status: 'FAIL', evidence: `\`exit 3\` exited 3 (.swarm/proofs/${MISSION_ID}/wave-1/PR-1.log)` }])
    expect(ofType(events, 'DONE')).toHaveLength(0)

    const overridden = applyMechanicalOverrides(
      { verdict: 'PASS', outcome_matrix: [], invariant_matrix: [], proof_matrix: [{ id: 'PR-9', status: 'PASS', evidence: 'looked fine' }], fixes: [], summary: 'ok' },
      [{ id: 'PR-9', type: 'manual_check', cmd: 'open the app', exit_code: null, excerpt: '', log: 'x' }],
    )
    expect(overridden.proof_matrix).toEqual([{ id: 'PR-9', status: 'UNPROVEN', evidence: 'manual check: needs a person' }])
  })

  it('manual checks end the final wave in NEEDS_USER, not DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', type: 'manual_check', cmd: 'open the report page', expected: 'x' } as ProofSpec]))
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]) })
    const { result, events, board } = await runMission(repo, mission, transport)
    expect(result.status).toBe('NEEDS_USER')
    expect(manualChecksOf(ofType(events, 'NEEDS_USER')[0]?.question)).toEqual({ waves: 1, branch: `swarm/${MISSION_ID}`, checks: [{ id: 'PR-1', cmd: 'open the report page', expected: board.outcome_anchor.proof_contract[0]?.expected }] })
    expect(ofType(events, 'DONE')).toHaveLength(0)
    expect(board.escalation).toMatchObject({ reason: 'MANUAL_CHECKS' })
  })

  it('silent fix cycle: a failed review spawns per-file fix tasks, the re-review passes, exactly one DONE', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const mission = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'grep -q header src/a.ts || true' }]))
    const findings = [
      { outcome_id: 'OC-1', file: 'src/a.ts', line: 1, issue: 'no header row', required_fix: 'export a header row constant' },
      { outcome_id: 'OC-1', file: 'src/a.ts', line: 2, issue: 'header must be first', required_fix: 'move the header constant above every other export' },
    ]
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      reviewer: (req, nth) => (nth === 1 ? { packet: reviewPacket(req, 'FAIL', findings) } : { packet: reviewPacket(req, 'PASS') }),
      worker: req => doneWorker(req, req.taskId?.startsWith('fix-') === true ? 'done header' : 'done'),
    })
    const { result, events, board } = await runMission(repo, mission, transport)
    expect(result.reason).toBeUndefined()
    expect(result.status).toBe('DONE')
    expect(ofType(events, 'DONE')).toHaveLength(1)
    expect(ofType(events, 'NEEDS_USER')).toHaveLength(0)
    expect(ofType(events, 'BLOCKED')).toHaveLength(0)
    expect(transport.ids()).toEqual(['orch-w1', 'w1-T1', 'reviewer-w1', 'w1-fix-w1-c1-1', 'reviewer-w1-c2'])
    const fix = transport.calls.find(call => call.taskId === 'fix-w1-c1-1')
    expect(fix?.ledgerRole).toBe('fix_worker')
    expect(fix?.task?.edit_targets).toEqual(['src/a.ts'])
    // Both findings reach the one per-file fix task, in order, each with its line and required fix.
    expect(fixFindingsOf(fix?.task?.contract)).toEqual(findings.map(item => ({ outcome: item.outcome_id, line: item.line, issue: item.issue, fix: item.required_fix })))
    expect(board.waves[0]).toMatchObject({ task_ids: ['T1', 'fix-w1-c1-1'], review_cycles: 2, phase: 'MERGED' })
    expect(board.tasks['fix-w1-c1-1']).toMatchObject({ status: 'DONE', wave: 1 })
    expect(board.agent_ledger.find(entry => entry.agent_run_id === 'w1-fix-w1-c1-1')).toMatchObject({ role: 'fix_worker' })
    expect(repo.git('show', `swarm/${MISSION_ID}:src/a.ts`)).toContain('done header')
  })

  it('two failed reviews block the wave', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      reviewer: req => ({ packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-1', file: 'src/a.ts', issue: 'the header row is still missing', required_fix: 'export a HEADER constant listing every column' }]) }),
    })
    const { result, events, board } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('BLOCKED')
    expect(reviewLimitOf(result.reason)).toEqual({ wave: 1, failed: 2, limit: 2 })
    expect(transport.ids().filter(id => id.startsWith('reviewer'))).toEqual(['reviewer-w1', 'reviewer-w1-c2'])
    expect(transport.ids().filter(id => id.includes('fix'))).toEqual(['w1-fix-w1-c1-1'])
    expect(board.review_cycles).toBe(2)
    expect(ofType(events, 'DONE')).toHaveLength(0)
    expect(ofType(events, 'BLOCKED')).toHaveLength(1)
  })

  it('a failing verify FAILS the task and the run, and nothing of the wave merges', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] }), cand('T2', { edit_targets: ['src/b.ts'] })]),
      worker: req => (req.taskId === 'T1' ? doneWorker(req, 'broken') : doneWorker(req)),
    })
    const base = repo.git('rev-parse', 'HEAD')
    const { result, events, board } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('FAILED')
    expect(verifyFailedOf(result.reason)).toMatchObject({ task: 'T1', cmd: VERIFY_A, exit: 1 })
    expect(stagingHead(repo)).toBe(base)
    expect(board.tasks.T1?.status).toBe('FAILED')
    expect(board.tasks.T2?.status).toBe('ABORTED')
    expect(readFileSync(join(repo.root, '.swarm/logs/T1.partial.diff'), 'utf8')).toContain('broken T1')
    expect(readFileSync(join(repo.root, '.swarm/logs/T2.partial.diff'), 'utf8')).toContain('done T2')
    expect(transport.ids().some(id => id.startsWith('reviewer'))).toBe(false)
    expect(ofType(events, 'BLOCKED')[0]).toMatchObject({ task_id: 'T1' })
    expect(existsSync(join(repo.root, '.swarm/wt/w1-T1'))).toBe(false)
  })

  it('repeated NEED_CONTEXT: one re-measured retry, then BLOCKED; abort refuses the stopped board', { timeout: SLOW }, async () => {
    const extra = 'export const extra = 1'
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/extra.ts': `${extra}\n` })
    const needs = { status: 'NEED_CONTEXT', files_changed: [], verify: { cmd: '', exit_code: null, passed: false, summary: '' }, notes: 'need extra', missing_files: ['src/extra.ts'] }
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]), worker: () => ({ packet: needs }) })
    const { result, events, board } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('BLOCKED')
    expect(repeatedNeedOf(result.reason)).toEqual({ task: 'T1', files: ['src/extra.ts'], retries: 1 })
    expect(transport.ids()).toEqual(['orch-w1', 'w1-T1', 'w1-T1-retry1'])
    const retry = transport.calls[2] as AgentTransportRequest
    expect(retry.task?.read_only_refs).toEqual(['src/extra.ts'])
    expect(retry.preInjected).toContain('src/extra.ts')
    expect(retry.prompt.userMessage).toContain(extra)
    expect(board.tasks.T1?.status).toBe('NEED_CONTEXT')
    expect(board.decisions.some(decision => decision.decision.startsWith('NEED_CONTEXT T1: re-measured with src/extra.ts'))).toBe(true)
    expect(ofType(events, 'BLOCKED')[0]).toMatchObject({ task_id: 'T1' })

    // #4 (audit F17): a BLOCKED board is no orphan. Abort is refused with a hint and the board keeps its reason.
    await expect(requestAbort(repo.root)).rejects.toMatchObject({ code: 'ABORT_REFUSED' })
    expect(readBoard(repo.root).status).toBe('BLOCKED')
  })

  it('a NEED_CONTEXT whose files do not fit is BLOCKED as OVERSIZED_NEED_CONTEXT', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n', 'src/huge.ts': textOfBytes(100_000) })
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      worker: () => ({ outcome: 'NEED_CONTEXT', missingFiles: ['src/huge.ts'] }),
    })
    const { result } = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(result.status).toBe('BLOCKED')
    const oversized = oversizedNeedOf(result.reason)
    expect(oversized).toMatchObject({ task: 'T1', files: ['src/huge.ts'], limit: 46_848 })
    expect(oversized?.over).toBe((oversized?.measured ?? 0) - 46_848)
    expect(transport.ids()).toEqual(['orch-w1', 'w1-T1'])
  })

  it('mid-wave abort: the worker is cancelled, its work saved as a partial diff, the board ABORTED', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    let engine: SwarmEngine | undefined
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      worker: async req => {
        writeText(join(req.cwd, 'src/a.ts'), 'export const a = "half done"\n')
        engine?.abort()
        await new Promise(resolve => (req.signal?.aborted === true ? resolve(undefined) : req.signal?.addEventListener('abort', resolve)))
        return { outcome: 'ABORTED' }
      },
    })
    const events: SwarmEvent[] = []
    engine = engineFor(repo, transport, events)
    const result = await engine.runMission(missionOf(anchorOf(['OC-1'], [])))
    expect(result.status).toBe('ABORTED')
    const board = readBoard(repo.root)
    expect(board.tasks.T1?.status).toBe('ABORTED')
    expect(board.agent_ledger.find(entry => entry.agent_run_id === 'w1-T1')).toMatchObject({ accounting_source: 'PARTIAL_ON_ABORT', lifecycle_status: 'ABORTED' })
    expect(readFileSync(join(repo.root, '.swarm/logs/T1.partial.diff'), 'utf8')).toContain('half done')
    expect(existsSync(join(repo.root, '.swarm/wt/w1-T1'))).toBe(false)
    expect(ofType(events, 'BLOCKED')[0]?.reason).toMatch(/^ABORTED/)
    // v0.1.16: every exit path releases the staging worktree; the swarm/<id> branch stays.
    expect(existsSync(stagingWorktreePath(repo.root))).toBe(false)
    expect(spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/swarm/${MISSION_ID}`], { cwd: repo.root }).status).toBe(0)
  })

  it('CLI abort: SIGTERMs the recorded supervisor, writes abort.signal, and the engine winds down to ABORTED', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    // A stand-in supervisor process, so the test runner itself is never signalled.
    const dummy = spawn('sleep', ['30'], { stdio: 'ignore' })
    const exited = new Promise<NodeJS.Signals | null>(resolve => dummy.on('exit', (_code, signal) => resolve(signal)))
    let cli: Awaited<ReturnType<typeof runCli>> | undefined
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]),
      worker: async req => {
        await updateBoard(repo.root, draft => {
          draft.supervisor_pid = dummy.pid as number
          // v0.1.18: the stand-in's start time is not recorded (the engine's own would name another process).
          delete draft.supervisor_start_ticks
        })
        cli = await runCli(CLI, ['abort', '--repo', repo.root], repo.root)
        await new Promise(resolve => (req.signal?.aborted === true ? resolve(undefined) : req.signal?.addEventListener('abort', resolve)))
        return { outcome: 'ABORTED' }
      },
    })
    const events: SwarmEvent[] = []
    const result = await engineFor(repo, transport, events).runMission(missionOf(anchorOf(['OC-1'], [])))
    expect(cli?.code).toBe(0)
    expect(cli?.json).toMatchObject({ status: 'ABORTING', signalled: true, supervisor_pid: dummy.pid })
    expect(await exited).toBe('SIGTERM')
    expect(result.status).toBe('ABORTED')
    expect(readBoard(repo.root).status).toBe('ABORTED')
    expect(readBoard(repo.root).tasks.T1?.status).toBe('ABORTED')

    const status = await runCli(CLI, ['status', '--repo', repo.root], repo.root)
    expect(status.json).toMatchObject({ status: 'ABORTED', mission_id: MISSION_ID, supervisor_alive: false })
    expect(ledgerHeadsOf(String(status.json.ledger_report))).toEqual([{ mission: MISSION_ID, phase: 'IDLE' }])
    // Aborting a finished run changes nothing.
    expect((await runCli(CLI, ['abort', '--repo', repo.root], repo.root)).json).toMatchObject({ status: 'ABORTED', signalled: false })
  })

  it('Mode B refuses a board that is not between waves, and the CLI checks its run arguments', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 0\n' })
    const transport = new ScriptedTransport({ orchestrator: req => planVia(req, [cand('T1', { edit_targets: ['src/a.ts'], produces_proofs: ['PR-1'] })]) })
    await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    await expect(new SwarmEngine({ repoRoot: repo.root, transport }).runFromBoard()).rejects.toMatchObject({ code: 'BOARD_NOT_RESUMABLE' })
    await expect(new SwarmEngine({ repoRoot: repo.root, transport }).runMission(missionOf(anchorOf(['OC-1'], [])))).rejects.toBeInstanceOf(CswarmError)
    const usage = await runCli(CLI, ['run', '--repo', repo.root], repo.root)
    expect(usage.code).toBe(2)
    expect(runUsageOf(usage.stderr)).toMatchObject({ modes: ['--mission <json-path', '->', '--from-board', '--rerun-failed'] })
  })
})
