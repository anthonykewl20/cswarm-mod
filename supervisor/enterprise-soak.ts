// The $0 enterprise soak (`npm run test:soak`): offline, no model, a fetch tripwire armed.
//   (a) an 8-wave, 20-task milestone with 26+ ledger rows rendered through hooks/pane-view.tsx on
//       both tabs at every wave: <= 20 inner rows of the 72x22 pane, <= 64 text columns, the
//       header first and the Abort button last; the ledger report <= 97 columns and the wake-up <= 74 (its table <= 58);
//   (b) a 3,500-line monolith sliced across waves: wave 1 inserts +120 lines and straddles a
//       slice's end; ranged refs are re-anchored through real `git diff -U0` (never fed shifted
//       lines) and a fully deleted slice is dropped. Then the real SwarmEngine, driven by a scripted
//       $0 transport, rolls its orchestrator over at the 120k soft cap twice: orch-w1 -> orch-w1-cont
//       in initial planning, and orch-w2 -> orch-w2-cont in a wave-boundary re-plan of a task that
//       outgrew its budget (CHECKPOINT decisions on the board, RETIRED ledger rows). CircuitBreaker
//       soft-cap/WRAP_UP transitions are also stepped for 6 waves x 3 orchestrator instances;
//   (c) fault injection: stale-lock recovery from a lock held by a genuinely exited child pid,
//       `_redcheck-*` crash sweep, both STALLED review breakers through real engine runs
//       (REVIEW_STALLED_NO_DIFF, REVIEW_STALLED_IDENTICAL_PROOF_FAILURE), red-on-base bugfix
//       rejection, micro-mutator byte restoration, and the BFS property checker;
//   plus the S2 monorepo benchmark: 5,000 polyglot files, nested configs, noise skipped fast.
// `--repeat N` reruns everything from scratch and requires equal scenario digests (pids, commit ids
// and timings never enter a note, so the digest is deterministic).
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { canonicalJson } from '../shared/canonical'
import { anchorHashPreimage, validateSwarmEvent } from '../shared/schemas'
import type { AgentTokenLedgerEntry, MissionPacket, OutcomeAnchor, ReviewPacket, SwarmEvent, TaskPacket, TaskProgressRecord } from '../shared/schemas'
import type { SwarmUiState } from '../shared/ui-state'
import {
  LEDGER_REPORT_MAX_COLUMNS,
  PANE_INNER_ROWS,
  PANE_TEXT_WIDTH,
  formatTokenLedgerReport,
  formatWakePrompt,
  WAKE_PROSE_COLUMNS,
  WAKE_TABLE_MAX_COLUMNS,
  initialUiState,
  reduceUiState,
} from '../shared/ui-state'
import { CircuitBreaker } from './circuit-breaker'
import { BANK_MODEL as E2E_BANK_MODEL, digestMismatch, installFetchTripwire, sanitizeDryRunEnv, scenarioDigest, scenarioDigestInput } from './e2e-smoke'
import { loadImportConfig, scanLocalImports } from './import-scan'
import { measureTask } from './measure-task'
import { runRedOnBaseCheck, withMutant } from './mutation-gate'
import type { MutationSite } from './mutation-gate'
import { coveredFilesDigest } from './proof-ledger'
import { checkPropertyModel } from './property-checker'
import { WorkingTreeReader } from './repo-reader'
import { partitionNoise } from './repo-noise'
import { reanchorRefs } from './slice-drift'
import { CswarmError, PLUGIN_ROOT, ensureSwarmDir, isEntryPoint, loadPolicy, messageOf, removeTree, sha256Hex } from './support'
import { MAX_ORCHESTRATOR_ROLLOVERS, REVIEW_STALLED_CODES, SwarmEngine } from './swarm-engine'
import type { EngineResult } from './swarm-engine'
import { buildLedgerEntry } from './transport'
import type { AgentOutcome, AgentTransport, AgentTransportRequest, AgentTransportResult } from './transport'
import { sweepRedCheckWorktrees, createRedCheckWorktreeAsync, redCheckWorktreePath } from './worktree-manager'
import { CORRUPT_LOCK_STALE_MS, acquireBoardLock, boardLockPath, isPidAlive, readBoard } from './board-store'
import { loadVerifiedPackets } from './packet-store'
import { monolithAuditExpectations, runMonolithAuditScenario } from './monolith-audit-scenario'

export const SOAK_USAGE = 'usage: enterprise-soak [--repeat <1..5>] [--compact]'
const AT = '2026-12-10T00:00:00.000Z'

// ---------------------------------------------------------------------------------------------
// Assertions and stages

class SoakAssertionError extends Error {}
let checks = 0
function expect(condition: unknown, message: string): asserts condition {
  checks++
  if (!condition) throw new SoakAssertionError(message)
}

type StageLog = { title: string; lines: string[]; ms: number; checks: number }
const stages: StageLog[] = []
let verbose: string[] | undefined
const out = (text: string): void => {
  if (verbose === undefined) process.stdout.write(text)
  else verbose.push(text)
}

async function stage(title: string, body: (note: (line: string) => void) => Promise<void> | void): Promise<void> {
  const lines: string[] = []
  const started = Date.now()
  const before = checks
  out(`\n[${stages.length + 1}] ${title}\n`)
  await body(line => {
    lines.push(line)
    out(`    - ${line}\n`)
  })
  stages.push({ title, lines, ms: Date.now() - started, checks: checks - before })
  out(`    ok: ${checks - before} assertions\n`)
}

const temps: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `cswarm-soak-${prefix}-`))
  temps.push(dir)
  return dir
}

const GIT_ENV = { GIT_AUTHOR_NAME: 'soak', GIT_AUTHOR_EMAIL: 'soak@example.invalid', GIT_COMMITTER_NAME: 'soak', GIT_COMMITTER_EMAIL: 'soak@example.invalid', GIT_AUTHOR_DATE: AT, GIT_COMMITTER_DATE: AT }
function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, maxBuffer: 64 * 1024 * 1024 }).trim()
}
function write(root: string, path: string, content: string): void {
  const abs = join(root, ...path.split('/'))
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}
function repo(prefix: string): string {
  const root = tempDir(prefix)
  git(root, 'init', '-q', '-b', 'main')
  write(root, '.gitignore', '.swarm/\nnode_modules/\n')
  return root
}
function commit(root: string, message: string): string {
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '--allow-empty', '-m', message)
  return git(root, 'rev-parse', 'HEAD')
}

// ---------------------------------------------------------------------------------------------
// The real SwarmEngine at $0: a scripted transport whose agents write files and packets
// deterministically and report real ledger rows. No model, no network.

type SoakReply = { outcome?: AgentOutcome; packet?: unknown; peak?: number; planned?: boolean; admitted?: Record<string, unknown>[] }
type SoakHandler = (request: AgentTransportRequest, nth: number) => Promise<SoakReply> | SoakReply
type SoakCandidate = { task_id: string; title: string; tier: 'sonnet'; read_only_refs: string[]; edit_targets: string[]; contract: string; verify_cmd: string; depends_on: string[]; satisfies_outcomes: string[]; produces_proofs: string[] }

class SoakTransport implements AgentTransport {
  readonly calls: AgentTransportRequest[] = []
  private readonly counts = new Map<string, number>()

  constructor(private readonly handlers: { orchestrator: SoakHandler; worker?: SoakHandler; reviewer?: SoakHandler }) {}

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    this.calls.push(request)
    const kind = request.role === 'opus_orchestrator' ? 'orchestrator' : request.role === 'opus_reviewer' ? 'reviewer' : 'worker'
    const nth = (this.counts.get(kind) ?? 0) + 1
    this.counts.set(kind, nth)
    const handler: SoakHandler = this.handlers[kind] ?? (kind === 'reviewer' ? (req: AgentTransportRequest) => ({ packet: soakReview(req, 'PASS') }) : soakDoneWorker)
    const reply = await handler(request, nth)
    const outcome = reply.outcome ?? 'COMPLETED'
    const tier = policyOf()[request.prompt.tier as 'sonnet' | 'opus_orchestrator' | 'opus_reviewer']
    const ledgerEntry = buildLedgerEntry({
      request,
      counts: { fresh_input_tokens: 1_000, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 500, output_tokens: 300 },
      source: 'RECONCILED_MODEL_USAGE',
      lifecycle: outcome === 'COMPLETED' ? 'DONE' : outcome === 'SOFT_CAPPED' ? 'SOFT_CAPPED' : 'FAILED',
      turns: 1,
      peak: reply.peak ?? 5_500,
      softCap: tier.softCap,
      hardCap: tier.hardCap,
      ...(request.maxTurns === undefined ? {} : { maxTurns: request.maxTurns }),
      startedAt: new Date().toISOString(),
    })
    return {
      outcome,
      finalText: reply.packet === undefined ? '' : JSON.stringify(reply.packet),
      ...(reply.packet === undefined ? {} : { packet: reply.packet }),
      ledgerEntry,
      ...(request.role === 'sonnet_coder' ? { verifyRuns: [] } : {}),
      ...(request.role === 'opus_orchestrator' ? { admitted: reply.admitted ?? [], planned: reply.planned ?? false } : {}),
    }
  }

  ids(): string[] {
    return this.calls.map(call => call.agentRunId)
  }
}

let cachedPolicy: ReturnType<typeof loadPolicy>['policy'] | undefined
function policyOf(): ReturnType<typeof loadPolicy>['policy'] {
  cachedPolicy ??= loadPolicy().policy
  return cachedPolicy
}

function soakCandidate(id: string, extra: Partial<SoakCandidate> = {}): SoakCandidate {
  const edits = extra.edit_targets ?? [`src/${id.toLowerCase()}.ts`]
  return {
    task_id: id,
    title: `Migrate the ${id} ledger slice`,
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: edits,
    contract: `Migrate the ${id} slice to the ledger API`,
    verify_cmd: edits.map(path => `test -s ${path}`).join(' && '),
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: [],
    ...extra,
  }
}

/** Measures every candidate through the engine's own measure_task, then calls plan_waves. */
async function soakPlan(request: AgentTransportRequest, cands: readonly SoakCandidate[]): Promise<SoakReply> {
  const tools = request.orchestrator
  if (tools === undefined) throw new CswarmError('INTERNAL_ERROR', 'no orchestrator tools')
  const tasks: Record<string, unknown>[] = []
  for (const c of cands) {
    const measured = (await tools.measureTask({ ...c })) as { verdict: string; receipt_hash?: string }
    if (measured.verdict !== 'ADMIT') throw new CswarmError('INTERNAL_ERROR', `${c.task_id} must split`)
    tasks.push({ ...c, receipt_hash: measured.receipt_hash })
  }
  await tools.planWaves(tasks)
  return { packet: { status: 'PLANNED', total_waves: 1, task_ids: cands.map(c => c.task_id) }, planned: true }
}

function soakReview(request: AgentTransportRequest, verdict: 'PASS' | 'FAIL', fixes: ReviewPacket['fixes'] = []): ReviewPacket {
  const match = /"required_ids":(\[[^\]]*\])/.exec(request.prompt.userMessage)
  const ids = match === null ? [] : (JSON.parse(match[1] as string) as string[])
  const status = verdict === 'PASS' ? ('PASS' as const) : ('FAIL' as const)
  return {
    verdict,
    spec_verdict: verdict,
    standards_verdict: 'PASS',
    standards_findings: [],
    outcome_matrix: ids.filter(id => id.startsWith('OC-')).map(id => ({ id, status, evidence: `${id} checked in the diff` })),
    invariant_matrix: ids.filter(id => id.startsWith('INV-')).map(id => ({ id, status: 'PASS' as const, evidence: 'json export untouched' })),
    proof_matrix: ids.filter(id => id.startsWith('PR-')).map(id => ({ id, status: 'PASS' as const, evidence: 'proof log exit 0' })),
    fixes,
    summary: verdict === 'PASS' ? 'The wave meets its contracts.' : 'The wave misses its header contract.',
  }
}

function soakDoneWorker(request: AgentTransportRequest): SoakReply {
  const task = request.task as TaskPacket
  for (const path of task.edit_targets) {
    const abs = join(request.cwd, ...path.split('/'))
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, `${existsSync(abs) ? readFileSync(abs, 'utf8') : ''}export const marker_${task.task_id.replace(/-/g, '_')} = 'done ${task.task_id}'\n`)
  }
  return { packet: { status: 'DONE', files_changed: task.edit_targets, verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
}

function soakMission(proofs: { id: string; cmd: string }[]): MissionPacket {
  const body = {
    final_outcome_summary: 'Every billing slice reads and writes through the new ledger service',
    must_be_true: [{ id: 'OC-1', assertion: 'Outcome OC-1 holds for every migrated billing slice' }],
    must_not_break: [{ id: 'INV-1', invariant: 'Existing JSON export output is unchanged' }],
    proof_contract: (proofs.length > 0 ? proofs : [{ id: 'PR-1', cmd: 'true' }]).map(proof => ({ id: proof.id, type: 'automated_test' as const, cmd: proof.cmd, expected: `${proof.id} passes` })),
  }
  const anchor: OutcomeAnchor = { anchor_hash: sha256Hex(anchorHashPreimage(body)), ...body }
  return { mission_id: 'enterprise-soak', goal: 'Migrate billing slices to the ledger service', scope: ['src'], non_goals: ['PDF export'], constraints: ['No new dependencies'], acceptance: ['Every slice uses the ledger API'], open_questions: [], outcome_anchor: anchor }
}

/** A committed repo plus one real SwarmEngine mission over it. */
async function soakEngineRun(root: string, mission: MissionPacket, transport: SoakTransport): Promise<{ result: EngineResult; events: SwarmEvent[] }> {
  const events: SwarmEvent[] = []
  const engine = new SwarmEngine({
    repoRoot: root,
    transport,
    cacheWarmupTimeoutMs: 0,
    measure: { offlineFallback: true },
    onEvent: event => {
      const check = validateSwarmEvent(event)
      if (!check.ok) throw new Error(`invalid event: ${check.errors.join('; ')}`)
      events.push(event)
    },
  })
  return { result: await engine.runMission(mission), events }
}

// ---------------------------------------------------------------------------------------------
// (a) the 8-wave, 20-task milestone through the real pane view

type Node = { type: unknown; props: Record<string, unknown>; children: Node[] } | string
type RenderDashboard = (elements: Record<string, unknown>, state: SwarmUiState, cols: number, actions: Record<string, () => Promise<unknown>>) => Node

const WAVES = 8
const TASKS = 20

function taskRecord(index: number, wave: number, status: TaskProgressRecord['status']): TaskProgressRecord {
  const id = `T${String(index + 1).padStart(2, '0')}-billing-ledger-migration-step`
  return {
    task_id: id,
    title: `Migrate legacy billing module slice ${index + 1} to the new ledger service API`,
    wave,
    worker_id: `w${wave}-${id}`,
    tier: index % 4 === 0 ? 'haiku' : 'sonnet',
    depends_on: [],
    satisfies_outcomes: [`OC-${(index % 6) + 1}`],
    produces_proofs: [`PR-${(index % 5) + 1}`],
    measured_initial_tokens: 8_000 + index * 311,
    status,
    current_action: '',
    turn: 0,
    max_turns: 8,
    step_context_tokens: 0,
    peak_step_context_tokens: 0,
  }
}

function ledgerRow(index: number, wave: number, active: boolean): AgentTokenLedgerEntry {
  const roles = ['worker', 'worker', 'fix_worker', 'reviewer', 'orchestrator'] as const
  const role = index < 2 ? (index === 0 ? 'scout' : 'orchestrator') : roles[index % roles.length] as AgentTokenLedgerEntry['role']
  const tier: AgentTokenLedgerEntry['tier'] = role === 'scout' ? 'scout' : role === 'orchestrator' ? 'opus_orchestrator' : role === 'reviewer' ? 'opus_reviewer' : 'sonnet'
  const fresh = 1_000 + index * 37
  const read = 40_000 + index * 1_013
  const created = 9_000 + index * 101
  const output = 800 + index * 23
  return {
    agent_run_id: `${role === 'worker' || role === 'fix_worker' ? `w${wave}` : role}-run-${String(index).padStart(2, '0')}`,
    role,
    wave,
    ...(role === 'worker' || role === 'fix_worker' ? { task_id: `T${String((index % TASKS) + 1).padStart(2, '0')}-billing-ledger-migration-step` } : {}),
    task_title: 'Migrate legacy billing module slice to the new ledger service API with idempotent retries',
    tier,
    primary_model: tier === 'scout' ? 'claude-haiku-5-5' : tier === 'sonnet' ? 'claude-sonnet-5-5' : 'claude-opus-5-5',
    turns_completed: 3 + (index % 5),
    max_turns: 8,
    peak_step_context_tokens: 60_000 + index * 1_777,
    soft_cap: tier === 'opus_orchestrator' ? 120_000 : 100_000,
    hard_cap: tier === 'opus_orchestrator' ? 150_000 : 130_000,
    cap_status: index % 9 === 0 ? 'WARN' : 'OK',
    fresh_input_tokens: fresh,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: created,
    output_tokens: output,
    total_tokens: fresh + read + created + output,
    accounting_source: active ? 'LIVE_STREAM_ESTIMATE' : 'RECONCILED_MODEL_USAGE',
    lifecycle_status: active ? 'ACTIVE' : 'DONE',
    started_at: AT,
    ...(active ? {} : { finished_at: AT }),
  }
}

/** The milestone at wave `current` (1..8): earlier waves merged, the current one coding. */
function milestoneState(current: number, tab: 'PROGRESS' | 'TOKENS', attention: string | null): SwarmUiState {
  const hash = 'b'.repeat(64)
  let state = [
    { type: 'MISSION_PROPOSED', missionId: 'enterprise-billing-ledger-migration', anchorHash: 'a'.repeat(64), missionHash: hash, baseCommit: 'c'.repeat(40), proposedTurn: 1, anchorTotals: { oc: 6, inv: 4, pr: 5 } },
    { type: 'APPROVED_BY_COMMAND', missionHash: hash },
    { type: 'LAUNCHED', missionHash: hash },
  ].reduce((s, action) => reduceUiState(s, action as Parameters<typeof reduceUiState>[1]), initialUiState(true))
  const waveOf = (index: number) => Math.min(WAVES, Math.floor((index * WAVES) / TASKS) + 1)
  const tasks = Array.from({ length: TASKS }, (_, index) => {
    const wave = waveOf(index)
    return taskRecord(index, wave, wave < current ? 'DONE' : wave === current ? (index % 2 === 0 ? 'ACTIVE' : 'VERIFYING') : 'QUEUED')
  })
  state = reduceUiState(state, {
    type: 'SWARM_EVENT',
    event: {
      type: 'PROGRESS',
      at: AT,
      mission_id: 'enterprise-billing-ledger-migration',
      wave_number: current,
      message: 'plan',
      wave_phase: 'CODING',
      plan: {
        staging_branch: 'swarm/enterprise-billing-ledger-migration',
        total_waves: WAVES,
        waves: Array.from({ length: WAVES }, (_, i) => ({ wave_number: i + 1, task_ids: tasks.filter(task => task.wave === i + 1).map(task => task.task_id) })),
        tasks,
      },
    } as SwarmEvent,
  })
  const live = tasks.filter(task => task.wave === current)
  for (const task of live) {
    state = reduceUiState(state, {
      type: 'SWARM_EVENT',
      event: {
        type: 'AGENT_USAGE',
        at: AT,
        mission_id: 'enterprise-billing-ledger-migration',
        agent_run_id: task.worker_id,
        role: 'worker',
        tier: 'sonnet',
        primary_model: 'claude-sonnet-5-5',
        wave: current,
        task_id: task.task_id,
        task_title: task.title,
        turn: 2,
        max_turns: 8,
        step_context_tokens: 70_000,
        soft_cap: 100_000,
        hard_cap: 130_000,
        accounting_source: 'LIVE_STREAM_ESTIMATE',
        lifecycle_status: 'ACTIVE',
        delta: { fresh_input_tokens: 1_200, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 8_000, output_tokens: 400 },
        current_action: `editing services/billing/src/ledger/${task.task_id}.ts`,
      } as SwarmEvent,
    })
  }
  const rows = Array.from({ length: 26 }, (_, i) => ledgerRow(i, Math.max(0, Math.min(current, Math.floor(i / 4))), false))
  return {
    ...state,
    activeTab: tab,
    currentWave: current,
    // Worst case: every wave's checklist open at once.
    expandedWaves: Array.from({ length: WAVES }, (_, i) => i + 1),
    waves: state.waves.map(wave => ({ ...wave, phase: wave.waveNumber < current ? 'MERGED' : wave.waveNumber === current ? 'CODING' : 'QUEUED' }) as const),
    agentLedger: [...rows, ...state.agentLedger],
    attention,
  }
}

type Laid = { rows: string[]; texts: string[] }
const NOOP = async () => undefined

/** Lays the element tree out the way the terminal does: column boxes stack, row boxes share one line. */
function layout(node: Node): Laid {
  if (typeof node === 'string') return { rows: [node], texts: [node] }
  const props = node.props
  const kind = node.type
  if (kind === 'Text') {
    const text = node.children.map(child => (typeof child === 'string' ? child : '')).join('')
    return { rows: [text], texts: [text] }
  }
  if (kind === 'Button') {
    const label = String(props.label ?? '')
    return { rows: [`[ ${label} ]`], texts: [label] }
  }
  const children = node.children.map(layout)
  const texts = children.flatMap(child => child.texts)
  if (props.flexDirection === 'row') {
    const gap = ' '.repeat(Number(props.gap ?? 0))
    return { rows: [children.map(child => child.rows.join(' ')).join(gap)], texts }
  }
  return { rows: children.flatMap(child => child.rows), texts }
}

async function loadPaneView(): Promise<RenderDashboard> {
  const path = join(PLUGIN_ROOT, 'dist', 'pane-view.mjs')
  if (!existsSync(path)) throw new CswarmError('BUILD_MISSING', `${path} is missing: run npm run build`)
  const mod = (await import(pathToFileURL(path).href)) as { renderDashboard: RenderDashboard }
  return mod.renderDashboard
}

async function milestoneStage(): Promise<void> {
  await stage('(a) 8-wave, 20-task milestone: pane-view.tsx <= 20 inner rows x <= 64 cols, ledger <= 97 + wake-up <= 74 cols', async note => {
    const render = await loadPaneView()
    const elements = { Box: 'Box', Text: 'Text', Button: 'Button' }
    let renders = 0
    let maxRows = 0
    let maxCols = 0
    let folded = 0
    for (let wave = 1; wave <= WAVES; wave++) {
      for (const tab of ['PROGRESS', 'TOKENS'] as const) {
        for (const attention of [null, 'Wave review flagged OC-3 and PR-2 for the ledger rounding path; a fix worker is retrying with the reviewer findings']) {
          for (const confirming of [false, true]) {
            const state = { ...milestoneState(wave, tab, attention), confirmingAbort: confirming }
            const laid = layout(render(elements, state, 70, { selectTab: NOOP, toggleWave: NOOP, hide: NOOP, pressAbort: NOOP }))
            renders++
            maxRows = Math.max(maxRows, laid.rows.length)
            expect(laid.rows.length <= PANE_INNER_ROWS, `wave ${wave} ${tab}: ${laid.rows.length} rows > ${PANE_INNER_ROWS}`)
            for (const text of laid.texts) {
              maxCols = Math.max(maxCols, [...text].length)
              expect([...text].length <= PANE_TEXT_WIDTH, `wave ${wave} ${tab}: ${[...text].length} cols > ${PANE_TEXT_WIDTH}: ${text}`)
              expect(!text.includes('�') && !text.includes('[['), `wave ${wave} ${tab}: U+FFFD or [[ in ${text}`)
            }
            // v0.1.16: the title is `Swarm · <phase>`; the run's branch (or the mission id) leads the muted sub line under it.
            expect(/^Swarm · \S/.test(laid.rows[0] ?? '') && /^(swarm\/)?enterprise-billing-ledger-migration/.test(laid.rows[1] ?? ''), `wave ${wave} ${tab}: the title row is not first`)
            const last = laid.rows[laid.rows.length - 1] ?? ''
            expect(last.includes('[ Hide (Esc) ]') && (last.includes('[ Abort ]') || last.includes('[ Confirm abort? ]')), `wave ${wave} ${tab}: the Abort control is not on the last row: ${last}`)
            if (laid.rows.some(row => /^\+\d+ more/.test(row))) folded++
          }
        }
      }
    }
    expect(folded > 0, 'no render folded rows into a +N more summary')
    const state = milestoneState(WAVES, 'TOKENS', null)
    expect(state.agentLedger.length >= 26, `ledger has ${state.agentLedger.length} rows (< 26)`)
    const report = formatTokenLedgerReport(state).split('\n')
    for (const line of report) expect(line.length <= LEDGER_REPORT_MAX_COLUMNS, `ledger report line ${line.length} > ${LEDGER_REPORT_MAX_COLUMNS}: ${line}`)
    const done = { type: 'DONE', at: AT, mission_id: 'enterprise-billing-ledger-migration', staging_branch: 'swarm/enterprise-billing-ledger-migration', commits: [], summary: 'migrated 20 billing slices across 8 waves', outcomes_proven: 6, outcomes_total: 6, proof_summary: { verified: 5, total: 5, red: 0, killed: 3, waivers: 0, tags: [] } } as unknown as Extract<SwarmEvent, { type: 'DONE' }>
    const wake = formatWakePrompt(done, state, 'soak-nonce').split('\n')
    for (const line of wake) expect(line.length <= WAKE_PROSE_COLUMNS, `wake-up line ${line.length} > ${WAKE_PROSE_COLUMNS}: ${line}`)
    for (const line of wake.filter(item => item.startsWith('|'))) expect(line.length <= WAKE_TABLE_MAX_COLUMNS, `wake-up table line ${line.length} > ${WAKE_TABLE_MAX_COLUMNS}: ${line}`)
    note(`${renders} renders (8 waves x 2 tabs x attention x abort latch): max ${maxRows}/${PANE_INNER_ROWS} rows, max ${maxCols}/${PANE_TEXT_WIDTH} cols, ${folded} folded`)
    note(`${state.agentLedger.length} ledger rows: report ${report.length} lines, wake-up ${wake.length} lines <= ${WAKE_PROSE_COLUMNS} cols`)
  })
}

// ---------------------------------------------------------------------------------------------
// (b) the monolith: cross-wave slice drift and the 120k orchestrator rollover

const MONOLITH_LINES = 3_500
const monolithLine = (n: number): string => `export const legacy_${String(n).padStart(4, '0')} = (x: number): number => x + ${n} // line ${n}`

async function monolithStage(): Promise<void> {
  await stage('(b) 3,500-line monolith: +120 lines and an end-straddling edit re-anchor wave 2/3 slices; engine 120k rollovers', async note => {
    const root = repo('monolith')
    const original = Array.from({ length: MONOLITH_LINES }, (_, i) => monolithLine(i + 1))
    write(root, 'src/Monolith.ts', `${original.join('\n')}\n`)
    const base = commit(root, 'monolith')
    // Wave 1 rewrites 80-160 into 201 lines (+120), and old 2015..2040 into 5 lines (-21): the
    // second hunk straddles the end of the planned 2000-2020 slice.
    const straddle = Array.from({ length: 5 }, (_, i) => `export const ledger_${i} = 0 // wave 1 straddle`)
    const wave1 = [...original.slice(0, 79), ...Array.from({ length: 201 }, (_, i) => `export const modern_${i} = 0 // wave 1`), ...original.slice(160, 2014), ...straddle, ...original.slice(2040)]
    write(root, 'src/Monolith.ts', `${wave1.join('\n')}\n`)
    const head = commit(root, 'wave 1')
    expect(wave1.length === MONOLITH_LINES + 120 - 21, `wave 1 has ${wave1.length} lines`)
    const refs = ['src/Monolith.ts:500-720', 'src/Monolith.ts:150-170', 'src/Monolith.ts:3400-3500', 'src/Monolith.ts:1-60', 'src/Monolith.ts', 'src/Monolith.ts:2000-2020']
    const moved = reanchorRefs(root, base, head, refs)
    expect(moved.refs[0] === 'src/Monolith.ts:620-840', `wave 2 slice re-anchored to ${moved.refs[0]}`)
    expect(moved.refs[2] === 'src/Monolith.ts:3499-3599', `wave 3 tail slice re-anchored to ${moved.refs[2]}`)
    // End-straddling: start 2000 survives (+120 -> 2120); end 2020 sits in the rewritten 2015..2040,
    // so it lands on the replacement's last line (2135 + 5 - 1 = 2139), never collapsing to 2120-2120.
    expect(moved.refs[5] === 'src/Monolith.ts:2120-2139', `end-straddled slice re-anchored to ${moved.refs[5]}`)
    expect(moved.drift.find(item => item.from === 'src/Monolith.ts:2000-2020')?.kind === 'overlap', 'the end-straddled slice is not flagged overlap')
    expect(moved.refs[3] === 'src/Monolith.ts:1-60' && moved.refs[4] === 'src/Monolith.ts', 'a slice above the edit or an unranged ref moved')
    const overlap = moved.drift.find(item => item.from === 'src/Monolith.ts:150-170')
    expect(overlap?.kind === 'overlap', `a slice inside the rewritten block is ${overlap?.kind ?? 'unflagged'}`)
    expect(moved.drift.filter(item => item.kind === 'shifted').length === 2, 'two shifted slices')
    const at0 = (commitId: string, start: number, end: number) => git(root, 'show', `${commitId}:src/Monolith.ts`).split('\n').slice(start - 1, end).join('\n')
    const survivors = at0(base, 2000, 2014)
    expect(at0(head, 2120, 2139) === `${survivors}\n${straddle.join('\n')}`, 'the end-straddled slice lost its surviving lines or the replacement')
    // The re-anchored slice holds exactly the lines the planner chose at the base commit.
    const measured = await measureTask({ manifest: { tier: 'sonnet', read_only_refs: [moved.refs[0]], edit_targets: [], contract: 'Port the legacy block to the ledger API', verify_cmd: 'npm test' }, repo: root, commit: head, offlineFallback: true })
    expect(measured.verdict === 'ADMIT', `re-anchored slice measured ${measured.verdict}`)
    const at = (commitId: string, start: number, end: number) => git(root, 'show', `${commitId}:src/Monolith.ts`).split('\n').slice(start - 1, end).join('\n')
    expect(at(head, 620, 840) === at(base, 500, 720), 'the re-anchored slice does not hold the planned lines')
    expect(at(head, 500, 720) !== at(base, 500, 720), 'the stale bounds would have fed shifted lines')
    // A third wave deletes the planned region outright: the ref is dropped and flagged, never
    // collapsed to a one-line anchor that names unrelated code.
    write(root, 'src/Monolith.ts', `${[...wave1.slice(0, 619), ...wave1.slice(840)].join('\n')}\n`)
    const head2 = commit(root, 'wave 2 deletes')
    const gone = reanchorRefs(root, head, head2, ['src/Monolith.ts:620-840', 'src/Monolith.ts:1000-1010'])
    expect(gone.drift[0]?.kind === 'deleted' && gone.drift[0].to === null, `a deleted slice is ${gone.drift[0]?.kind ?? 'unflagged'} -> ${String(gone.drift[0]?.to)}`)
    expect(gone.refs.join(',') === 'src/Monolith.ts:779-789', `after the deletion the refs are ${gone.refs.join(',')}`)
    note(`wave 1 +120/-21 lines: 500-720 -> ${moved.refs[0]?.split(':')[1]}, 3400-3500 -> ${moved.refs[2]?.split(':')[1]}, 2000-2020 end-straddled -> ${moved.refs[5]?.split(':')[1]}, 150-170 overlap widened; deleted slice dropped`)

    await engineRolloverScenario(note)

    // CircuitBreaker transitions behind each rollover: six waves x three orchestrator instances, each
    // stepped to its 120k soft cap (SOFT_CAP, then WRAP_UP) without reaching the 150k hard cap.
    ensureSwarmDir(root)
    const policy = loadPolicy().policy
    let rollovers = 0
    let peak = 0
    for (let wave = 2; wave <= 7; wave++) {
      for (let run = 0; run <= MAX_ORCHESTRATOR_ROLLOVERS; run++) {
        const breaker = new CircuitBreaker({ policy, tier: 'opus_orchestrator', agentRunId: `orch-w${wave}-r${run}`, repoRoot: root })
        let signal = 'OK'
        for (let turn = 1; turn <= 8 && signal === 'OK'; turn++) {
          breaker.beginStep(`req-${wave}-${run}-${turn}`)
          const context = 20_000 + turn * 15_000
          peak = Math.max(peak, context)
          signal = breaker.observeUsage({ input_tokens: 2_000, cache_read_input_tokens: context - 2_000, cache_creation_input_tokens: 0 })
        }
        expect(signal === 'SOFT_CAP', `orchestrator w${wave} r${run} ended ${signal}, not SOFT_CAP`)
        expect(!breaker.isHardCapped && breaker.isSoftCapped, `orchestrator w${wave} r${run} breached the hard cap`)
        expect(breaker.beginStep(`wrap-${wave}-${run}`) === 'WRAP_UP', 'a soft-capped orchestrator is not told to wrap up')
        if (run < MAX_ORCHESTRATOR_ROLLOVERS) rollovers++
      }
    }
    expect(rollovers === 6 * MAX_ORCHESTRATOR_ROLLOVERS, `${rollovers} rollovers`)
    expect(peak >= 120_000 && peak < 150_000, `peak ${peak} outside [120k, 150k)`)
    note(`CircuitBreaker: 6 waves x ${MAX_ORCHESTRATOR_ROLLOVERS + 1} orchestrator instances stepped to SOFT_CAP + WRAP_UP (${rollovers} rollover transitions), peak ${peak} < 150k hard cap`)
  })
}

/**
 * The engine's own rollover path at $0: orch-w1 soft-caps at 120,800 tokens in initial planning and
 * orch-w1-cont plans from its checkpoint; wave 1 then grows src/big.ts past T2's 46,848-token
 * budget, so the wave-2 boundary re-plans, orch-w2 soft-caps with the MUST_SPLIT breakdown, and
 * orch-w2-cont splits T2 into ranged slices that run in wave 2.
 */
async function engineRolloverScenario(note: (line: string) => void): Promise<void> {
  const root = repo('rollover')
  write(root, 'src/index.ts', 'export {}\n')
  write(root, 'src/big.ts', `${'export const seed = 0\n'.repeat(100)}`)
  write(root, 'src/a.ts', 'export const a = 0\n')
  commit(root, 'rollover fixture')
  const t1 = soakCandidate('T1', { edit_targets: ['src/big.ts'], produces_proofs: ['PR-1'] })
  const t2 = soakCandidate('T2', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts'], depends_on: ['T1'] })
  const checkpoint = (next: string): SoakReply => ({ outcome: 'SOFT_CAPPED', peak: 120_800, packet: { status: 'CHECKPOINT', decisions: ['measured what fits'], next } })
  const prompts: string[] = []
  const transport = new SoakTransport({
    orchestrator: async (request, nth) => {
      prompts.push(request.prompt.userMessage)
      if (nth === 1) return checkpoint('plan T1 and T2')
      if (nth === 2) return soakPlan(request, [t1, t2])
      if (nth === 3) return checkpoint('split T2 into ranged slices')
      return soakPlan(request, [
        soakCandidate('T2a', { edit_targets: ['src/a.ts'], read_only_refs: ['src/big.ts:1-400'] }),
        soakCandidate('T2b', { edit_targets: ['src/c.ts'], read_only_refs: ['src/big.ts:401-800'] }),
      ])
    },
    worker: request => {
      const task = request.task as TaskPacket
      if (task.task_id !== 'T1') return soakDoneWorker(request)
      // Wave 1 grows the file T2 reads whole (~125 KB): past T2's 46,848-token budget, inside the reviewer's 160 KB diff limit.
      writeFileSync(join(request.cwd, 'src', 'big.ts'), Array.from({ length: 1_700 }, (_, i) => `export const ledger_entry_${i} = { id: ${i}, amount: ${i * 7}, currency: 'EUR' }`).join('\n'))
      return { packet: { status: 'DONE', files_changed: ['src/big.ts'], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'grown' } }
    },
  })
  const run = await soakEngineRun(root, soakMission([]), transport)
  expect(run.result.status === 'DONE', `rollover mission ended ${run.result.status}${run.result.reason === undefined ? '' : `: ${run.result.reason}`}`)
  const orchestrators = transport.ids().filter(id => id.startsWith('orch-'))
  expect(orchestrators.join(',') === 'orch-w1,orch-w1-cont,orch-w2,orch-w2-cont', `orchestrator runs ${orchestrators.join(',')}`)
  expect(prompts[1]?.includes('MODE: CONTINUATION of orch-w1') === true, 'orch-w1-cont did not start from the orch-w1 checkpoint')
  expect(prompts[2]?.includes('MODE: WAVE_REPLAN from wave 2') === true, 'orch-w2 was not a wave-boundary re-plan')
  expect(prompts[3]?.includes('MODE: CONTINUATION of orch-w2') === true, 'orch-w2-cont did not start from the orch-w2 checkpoint')
  const board = readBoard(root)
  for (const id of ['orch-w1', 'orch-w2']) {
    const row = board.agent_ledger.find(entry => entry.agent_run_id === id)
    expect(row?.lifecycle_status === 'RETIRED' && row.cap_status === 'SOFT_CAPPED' && row.peak_step_context_tokens === 120_800, `${id} ledger row is ${row?.lifecycle_status ?? 'missing'}/${row?.cap_status ?? '-'}`)
    expect(row.peak_step_context_tokens < policyOf().opus_orchestrator.hardCap, `${id} breached the hard cap`)
  }
  for (const id of ['orch-w1-cont', 'orch-w2-cont']) expect(board.agent_ledger.find(entry => entry.agent_run_id === id)?.lifecycle_status === 'DONE', `${id} did not finish`)
  const checkpoints = board.decisions.filter(item => item.decision.startsWith('CHECKPOINT ')).map(item => JSON.parse(item.decision.slice('CHECKPOINT '.length)) as { from: string; must_split?: { from_wave: number; oversized: { task_id: string }[] } })
  expect(checkpoints.map(item => item.from).join(',') === 'orch-w1,orch-w2', `checkpoints from ${checkpoints.map(item => item.from).join(',')}`)
  expect(checkpoints[1]?.must_split?.from_wave === 2 && checkpoints[1].must_split.oversized.map(item => item.task_id).join(',') === 'T2', 'the orch-w2 checkpoint lost its MUST_SPLIT breakdown')
  expect(board.tasks.T2 === undefined && board.waves[1]?.task_ids.slice().sort().join(',') === 'T2a,T2b', `wave 2 holds ${board.waves[1]?.task_ids.join(',') ?? 'nothing'}`)
  expect(loadVerifiedPackets(root).packets.find(packet => packet.task_id === 'T2b')?.read_only_refs.join(',') === 'src/big.ts:401-800', 'T2b lost its ranged slice')
  note(`engine: ${orchestrators.join(' -> ')}: 2 soft-cap rollovers at 120,800 (initial plan + wave-2 boundary re-plan), MUST_SPLIT T2 -> T2a,T2b, DONE`)
}

// ---------------------------------------------------------------------------------------------
// (c) fault injection

const BANK = 'export function withdraw(balance, amount) {\n  if (amount < 1 || amount > balance) return { refused: true }\n  return balance - amount\n}\n'
const BANK_BUGGY = 'export function withdraw(balance, amount) {\n  if (amount > balance) return { refused: true }\n  return balance - amount\n}\n'
const BANK_TEST = "import { withdraw } from '../src/bank.mjs'\nconst r = withdraw(5, 0)\nif (!(r && r.refused)) { console.error('zero withdraw accepted'); process.exit(1) }\n"
// The E2E smoke's withdraw model, with liveness made required: exhaustive must prove it, bounded must refuse.
const BANK_LIVE_MODEL = E2E_BANK_MODEL.replace('  invariants:', "  liveness: { canEmpty: { isGoal: b => b === 0, required: true } },\n  invariants:")

async function faultStage(): Promise<void> {
  await stage('(c) fault injection: stale locks, _redcheck sweep, STALLED, red-on-base, mutator restore, BFS liveness', async note => {
    const root = repo('faults')
    write(root, 'src/bank.mjs', BANK_BUGGY)
    const base = commit(root, 'buggy bank')
    ensureSwarmDir(root)

    // Stale lock left by a genuinely exited process, then 6 concurrent acquirers: each gets it
    // exactly once, in turn. The pid differs per run; it never enters a note or the digest.
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    const deadPid = child.pid
    expect(child.status === 0 && typeof deadPid === 'number' && deadPid > 0, 'the short-lived child did not run')
    expect(!isPidAlive(deadPid), 'the exited child pid still looks alive')
    writeFileSync(boardLockPath(root), JSON.stringify({ pid: deadPid, token: 'd'.repeat(32), acquired_at_ms: Date.now() }))
    let inside = 0
    let maxInside = 0
    const contend = () =>
      Promise.all(
      Array.from({ length: 6 }, async () => {
        const lock = await acquireBoardLock(root, { lockTimeoutMs: 5_000 })
        inside++
        maxInside = Math.max(maxInside, inside)
        await new Promise(resolve => setTimeout(resolve, 5))
        inside--
        lock.release()
      }),
    )
    await contend()
    expect(maxInside === 1, `${maxInside} holders at once after breaking the dead-pid lock`)
    expect(!existsSync(boardLockPath(root)), 'the lock file outlived its last holder')
    // A torn (corrupt) lock older than CORRUPT_LOCK_STALE_MS is broken too.
    writeFileSync(boardLockPath(root), '{"pid": 12')
    const old = new Date(Date.now() - CORRUPT_LOCK_STALE_MS - 60_000)
    utimesSync(boardLockPath(root), old, old)
    await contend()
    expect(maxInside === 1 && !existsSync(boardLockPath(root)), 'a torn stale lock was not recovered')

    // A supervisor killed mid red-check leaves _redcheck-* behind: the sweep removes all of them.
    await createRedCheckWorktreeAsync(root, 'w1-T01', base)
    await createRedCheckWorktreeAsync(root, 'w1-T02', base)
    const swept = await sweepRedCheckWorktrees(root)
    expect(swept.join(',') === 'w1-T01,w1-T02', `swept ${swept.join(',')}`)
    expect(!existsSync(redCheckWorktreePath(root, 'w1-T01')) && !git(root, 'worktree', 'list').includes('_redcheck-'), 'a _redcheck worktree survived the sweep')

    // STALLED: two real engine runs, each stopped by $0 triage before a cycle-2 Opus review.
    const stalled = await stalledScenarios()

    // Red-on-base: a bugfix test that already passes on the buggy base proves nothing.
    const worktree = tempDir('fix')
    write(worktree, 'test/bank.test.mjs', "import { withdraw } from '../src/bank.mjs'\nif (withdraw(5, 1) !== 4) process.exit(1)\n")
    const vacuous = await runRedOnBaseCheck({ repoRoot: root, workerId: 'w1-T03', base, worktree, testFiles: ['test/bank.test.mjs'], verifyCmd: 'node test/bank.test.mjs', logPath: join(root, '.swarm', 'redcheck-vacuous.log') })
    expect(vacuous.passedOnBase && vacuous.cleanedUp, 'a test green on the buggy base was not rejected')
    write(worktree, 'test/bank.test.mjs', BANK_TEST)
    const red = await runRedOnBaseCheck({ repoRoot: root, workerId: 'w1-T04', base, worktree, testFiles: ['test/bank.test.mjs'], verifyCmd: 'node test/bank.test.mjs', logPath: join(root, '.swarm', 'redcheck-red.log') })
    expect(!red.passedOnBase && red.cleanedUp, 'a real regression test did not go red on base')

    // Micro-mutator: the mutant is applied, and the original bytes come back even when the run throws.
    write(root, 'src/bank.mjs', BANK)
    const before = readFileSync(join(root, 'src', 'bank.mjs'))
    const site: MutationSite = { file: 'src/bank.mjs', line: 2, col: BANK.split('\n')[1]?.indexOf('<') ?? 0, from: '<', to: '<=', operator: 'boundary', lineText: BANK.split('\n')[1] ?? '' }
    let sawMutant = false
    try {
      await withMutant(root, site, async () => {
        sawMutant = readFileSync(join(root, 'src', 'bank.mjs'), 'utf8').includes('amount <= 1')
        throw new Error('verify crashed mid-mutant')
      })
    } catch {
      // expected
    }
    expect(sawMutant, 'the mutant was never applied')
    expect(Buffer.compare(before, readFileSync(join(root, 'src', 'bank.mjs'))) === 0, 'mutated bytes were not restored after a crash')

    // BFS property checker: exhaustive proves required liveness; a state cap makes it bounded and rejected.
    write(root, 'models/bank.model.mjs', BANK_LIVE_MODEL)
    const exhaustive = await checkPropertyModel({ modelPath: join(root, 'models', 'bank.model.mjs'), repo: root })
    expect(exhaustive.ok && exhaustive.assurance_level === 'exhaustive' && exhaustive.liveness_verdict === 'proved', `exhaustive run: ${exhaustive.code ?? 'ok'} ${exhaustive.assurance_level} ${exhaustive.liveness_verdict}`)
    const bounded = await checkPropertyModel({ modelPath: join(root, 'models', 'bank.model.mjs'), repo: root, maxStates: 2 })
    expect(!bounded.ok && bounded.code === 'BOUNDED_CANNOT_DECIDE_LIVENESS', `bounded run: ${bounded.code ?? 'ok'}`)
    note(`dead-child-pid lock broken, 6 concurrent holders serialized; 2 _redcheck swept; red-on-base rejects green-on-base; mutant restored after crash`)
    note(`STALLED via the engine: ${stalled.join('; ')}`)
    note(`BFS: exhaustive ${exhaustive.states_visited} states liveness proved; bounded at 2 states rejected (BOUNDED_CANNOT_DECIDE_LIVENESS)`)
  })
}

/**
 * Both STALLED breakers through the real engine: reviewer-w1 FAILs OC-1 with a fix, the fix worker
 * then (1) changes nothing and cites nothing -> REVIEW_STALLED_NO_DIFF, or (2) edits without fixing,
 * so PR-1 fails with the same digest -> REVIEW_STALLED_IDENTICAL_PROOF_FAILURE. Either way only one
 * reviewer runs. Returns one line per scenario.
 */
async function stalledScenarios(): Promise<string[]> {
  const lines: string[] = []
  const scenarios: { code: (typeof REVIEW_STALLED_CODES)[number]; proofs: { id: string; cmd: string }[]; edit: boolean }[] = [
    { code: 'REVIEW_STALLED_NO_DIFF', proofs: [], edit: false },
    { code: 'REVIEW_STALLED_IDENTICAL_PROOF_FAILURE', proofs: [{ id: 'PR-1', cmd: 'grep -q header-row src/t1.ts' }], edit: true },
  ]
  for (const scenario of scenarios) {
    const root = repo(`stalled-${scenario.edit ? 'proof' : 'nodiff'}`)
    write(root, 'src/index.ts', 'export {}\n')
    commit(root, 'stalled fixture')
    const transport = new SoakTransport({
      orchestrator: request => soakPlan(request, [soakCandidate('T1', { produces_proofs: ['PR-1'] })]),
      reviewer: (request, nth) => ({ packet: nth === 1 ? soakReview(request, 'FAIL', [{ outcome_id: 'OC-1', file: 'src/t1.ts', issue: 'header row missing', required_fix: 'emit the header row' }]) : soakReview(request, 'PASS') }),
      worker: request => {
        const task = request.task as TaskPacket
        if (!task.task_id.startsWith('fix-')) return soakDoneWorker(request)
        if (scenario.edit) writeFileSync(join(request.cwd, 'src', 't1.ts'), `${readFileSync(join(request.cwd, 'src', 't1.ts'), 'utf8')}// still no header\n`)
        const dispositions = scenario.edit ? [{ finding_id: 'OC-1', action: 'FIXED', ref: 'src/t1.ts:2', summary: 'tried' }] : undefined
        return { packet: { status: 'DONE', files_changed: [], verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'n', ...(dispositions === undefined ? {} : { dispositions }) } }
      },
    })
    const run = await soakEngineRun(root, soakMission(scenario.proofs), transport)
    expect(run.result.status === 'BLOCKED' && run.result.reason?.startsWith(`${scenario.code}:`) === true, `${scenario.code} scenario ended ${run.result.status}: ${run.result.reason ?? ''}`)
    const blocked = run.events.filter((event): event is Extract<SwarmEvent, { type: 'BLOCKED' }> => event.type === 'BLOCKED')
    expect(blocked.length === 1 && blocked[0]?.code === scenario.code, `${scenario.code}: BLOCKED event code ${blocked[0]?.code ?? 'missing'}`)
    const reviewers = transport.ids().filter(id => id.startsWith('reviewer-'))
    expect(reviewers.join(',') === 'reviewer-w1', `${scenario.code}: reviewer runs ${reviewers.join(',')} (a cycle-2 Opus review ran)`)
    expect(transport.ids().some(id => id.includes('fix-w1-c1')), `${scenario.code}: no fix worker ran`)
    lines.push(`${scenario.code} after ${transport.ids().join(' -> ')}`)
  }
  expect(lines.length === REVIEW_STALLED_CODES.length, 'not every STALLED code was exercised')
  return lines
}

// ---------------------------------------------------------------------------------------------
// S2: the 5,000-file polyglot monorepo

export const MONOREPO_FILES = 5_000

async function monorepoStage(): Promise<void> {
  await stage('S2 5,000-file polyglot monorepo: nested configs, noise skipped, narrowed OID digest', async note => {
    const root = repo('monorepo')
    write(root, 'tsconfig.json', '{ "compilerOptions": { "baseUrl": "." } }\n')
    write(root, 'apps/web/tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["src/*"], "@core/*": ["../../packages/core/src/*"] } } }\n')
    write(root, 'services/billing-go/go.mod', 'module acme.dev/billing\n\ngo 1.24\n')
    write(root, 'services/api-php/composer.json', JSON.stringify({ autoload: { 'psr-4': { 'Api\\': 'src/' } } }))
    let files = 4
    const plan: [string, (i: number) => string, (i: number) => string][] = [
      ['apps/web/src/components', i => `c${i}.tsx`, i => `import { m${i % 50} } from '@core/m${i % 50}'\nexport const C${i} = () => m${i % 50}\n`],
      ['packages/core/src', i => `m${i}.ts`, i => `export const m${i} = ${i}\n`],
      ['services/billing-go/internal/ledger', i => `l${i}.go`, i => `package ledger\n\nconst L${i} = ${i}\n`],
      ['services/api-php/src/Billing', i => `Invoice${i}.php`, i => `<?php\nnamespace Api\\Billing;\nclass Invoice${i} {}\n`],
    ]
    const noise: string[] = ['apps/web/package-lock.json', 'services/api-php/composer.lock', 'services/billing-go/go.sum', 'apps/web/dist/app.min.js', 'apps/web/dist/app.js.map']
    for (const path of noise) write(root, path, `${'x'.repeat(200_000)}\n`)
    files += noise.length
    for (let i = 0; i < 300; i++) write(root, `packages/core/src/gen/schema${i}.generated.ts`, `export const S${i} = ${i}\n`)
    for (let i = 0; i < 300; i++) write(root, `services/api-php/vendor/acme/lib/V${i}.php`, '<?php\n')
    files += 600
    for (let i = 0; files < MONOREPO_FILES; i++) {
      const [dir, name, body] = plan[i % plan.length] as (typeof plan)[number]
      const n = Math.floor(i / plan.length)
      write(root, `${dir}/${name(n)}`, body(n))
      files++
    }
    write(root, 'apps/web/src/pages/home.tsx', "import { m1 } from '@core/m1'\nimport { C1 } from '@/components/c1'\n")
    write(root, 'services/billing-go/cmd/api/main.go', 'package main\n\nimport "acme.dev/billing/internal/ledger"\n')
    write(root, 'services/api-php/src/Http/Controller.php', '<?php\nuse Api\\Billing\\Invoice1;\n')
    const base = commit(root, 'monorepo')
    const listed = git(root, 'ls-files').split('\n').filter(Boolean)
    expect(listed.length >= MONOREPO_FILES, `${listed.length} tracked files (< ${MONOREPO_FILES})`)
    let started = performance.now()
    const parts = partitionNoise(listed)
    const filterMs = performance.now() - started
    expect(parts.skipped === noise.length + 600, `${parts.skipped} noise files skipped`)
    expect(filterMs < 100, `noise filter took ${filterMs.toFixed(1)} ms`)
    const reader = new WorkingTreeReader(realpathSync(root))
    const config = loadImportConfig(reader)
    started = performance.now()
    const web = scanLocalImports(reader, 'apps/web/src/pages/home.tsx', readFileSync(join(root, 'apps/web/src/pages/home.tsx'), 'utf8'), config).sort()
    const go = scanLocalImports(reader, 'services/billing-go/cmd/api/main.go', readFileSync(join(root, 'services/billing-go/cmd/api/main.go'), 'utf8'), config)
    const php = scanLocalImports(reader, 'services/api-php/src/Http/Controller.php', readFileSync(join(root, 'services/api-php/src/Http/Controller.php'), 'utf8'), config)
    const scanMs = performance.now() - started
    expect(web.join(',') === 'apps/web/src/components/c1.tsx,packages/core/src/m1.ts', `web imports ${web.join(',')}`)
    expect(go.length > 0 && go.every(path => path.startsWith('services/billing-go/internal/ledger/')), `go imports ${go.length}`)
    expect(php.join(',') === 'services/api-php/src/Billing/Invoice1.php', `php imports ${php.join(',')}`)
    write(root, 'packages/core/src/m1.ts', 'export const m1 = 2\n')
    commit(root, 'change')
    started = performance.now()
    const digest = coveredFilesDigest(root, base, ['packages/core/src/m1.ts', 'services/billing-go/'])
    const digestMs = performance.now() - started
    expect(/^files:[0-9a-f]{64}$/.test(digest), 'covered digest malformed')
    note(`${listed.length} files: ${parts.skipped} lockfile/minified/generated/vendor skipped; web/go/php nested-config imports resolved`)
    note(`timings are not part of the digest: filter ${Math.round(filterMs)}ms · scan ${Math.round(scanMs)}ms · OID digest ${Math.round(digestMs)}ms`.replace(/\d+ms/g, '<t>'))
  })
}

// ---------------------------------------------------------------------------------------------
// Runner

export type SoakOptions = { repeat: number; compact: boolean }

/**
 * (e) v0.1.17 real monolith audit, the same $0 scenario the E2E runs: ~80k-token PHP service +
 * ~70k-token Feature *Test.php admitted by disjoint edit_slices, SLICE_WINDOW_TOO_WIDE on 1-1310,
 * MONOLITH_SLICE_GUARD, LINT_EDIT_OUTSIDE_SLICE, a 0-commit PLAN_NOT_WRITTEN re-run with no
 * STAGING_BRANCH_EXISTS, .swarm/history archival and per-run orch_tokens.
 */
async function monolithAuditSoakStage(): Promise<void> {
  await stage('(e) v0.1.17 audit: 80k PHP + 70k Feature test via edit_slices, SLICE_WINDOW_TOO_WIDE, 0-commit re-run', async note => {
    const facts = await runMonolithAuditScenario(tempDir('monolith-audit'))
    for (const [label, actual, expected] of monolithAuditExpectations(facts)) expect(canonicalJson(actual) === canonicalJson(expected), `${label}: expected ${canonicalJson(expected)}, got ${canonicalJson(actual)}`)
    note(`${facts.index.listed}/${facts.index.total} symbols in the file index; ADMIT ${facts.admit.measured_initial}/${facts.admit.max_initial_allowed} in ${facts.admit.windows} windows (widest ${facts.admit.widest_lines} lines); 1-1310 ${facts.too_wide.code}`)
    note(`guard ${facts.guard.whole_read}, lint ${facts.lint.outside.join(',')}; re-run ${facts.rerun.run1.failure_code} -> ${facts.rerun.run2.status}, ${facts.rerun.staging_branch_exists} STAGING_BRANCH_EXISTS, orch_tokens ${facts.rerun.orch_tokens.join('/')}`)
  })
}

export function parseSoakArgs(argv: readonly string[]): SoakOptions {
  let repeat: number | undefined
  let compact = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--compact') {
      if (compact) throw new CswarmError('USAGE', '--compact given twice')
      compact = true
    } else if (arg === '--repeat') {
      if (repeat !== undefined) throw new CswarmError('USAGE', '--repeat given twice')
      const value = Number(argv[i + 1])
      if (!Number.isSafeInteger(value) || value < 1 || value > 5) throw new CswarmError('USAGE', '--repeat needs an integer 1..5')
      repeat = value
      i++
    } else throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(arg)}`)
  }
  return { repeat: repeat ?? 1, compact }
}

/** Removes every temp repo, retrying; returns what could not be removed (never throws, so a teardown cannot mask the run's verdict). */
function cleanupTemps(): string[] {
  return temps.splice(0).map(removeTree).filter((problem): problem is string => problem !== undefined)
}

export async function main(argv: readonly string[]): Promise<number> {
  let options: SoakOptions
  try {
    options = parseSoakArgs(argv)
  } catch (error) {
    process.stderr.write(`${messageOf(error)}\n${SOAK_USAGE}\n`)
    return 2
  }
  sanitizeDryRunEnv()
  const restore = installFetchTripwire()
  verbose = options.compact ? [] : undefined
  const started = Date.now()
  const digests: string[] = []
  const digestInputs: string[] = []
  const totals: number[] = []
  let failure: string | undefined
  const header = `cswarm-mod enterprise soak ($0: 0 model tokens, no network)${options.repeat > 1 ? ` x${options.repeat}` : ''}`
  out(`${header}\n`)
  try {
    for (let run = 1; run <= options.repeat && failure === undefined; run++) {
      checks = 0
      stages.length = 0
      if (options.repeat > 1) out(`\n=== run ${run}/${options.repeat} ===\n`)
      try {
        await milestoneStage()
        await monolithStage()
        await faultStage()
        await monorepoStage()
        await monolithAuditSoakStage()
      } catch (error) {
        failure = `${error instanceof SoakAssertionError ? 'ASSERTION FAILED' : 'ERROR'}: ${messageOf(error)}`
        out(`\n${failure}\n`)
        if (!(error instanceof SoakAssertionError) && error instanceof Error && error.stack !== undefined) out(`${error.stack}\n`)
      } finally {
        const problems = cleanupTemps()
        if (problems.length > 0 && failure === undefined) failure = `ERROR: ${problems.join('; ')}`
      }
      totals.push(checks)
      if (failure === undefined) {
        digestInputs.push(scenarioDigestInput(stages))
        digests.push(scenarioDigest(stages))
      }
    }
    if (failure === undefined) failure = digestMismatch('soak', digests, digestInputs)
  } finally {
    restore()
    const problems = cleanupTemps()
    if (problems.length > 0 && failure === undefined) failure = `ERROR: ${problems.join('; ')}`
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const total = totals.reduce((sum, n) => sum + n, 0)
  if (failure !== undefined && verbose !== undefined) process.stdout.write(verbose.join(''))
  if (failure === undefined && verbose !== undefined) {
    const lines = [header]
    for (const [i, item] of stages.entries()) lines.push(`[${i + 1}] ok ${String(item.checks).padStart(4)} checks ${(item.ms / 1000).toFixed(1).padStart(5)}s  ${item.title}`.slice(0, 96))
    lines.push(`digest equality: ${digests.length} run(s), ${new Set(digests).size === 1 ? 'all equal' : 'DIFFER'} (${digests[0] ?? '-'})`)
    process.stdout.write(`${lines.join('\n')}\n`)
  }
  verbose = undefined
  process.stdout.write(failure === undefined ? `ENTERPRISE_SOAK: PASS · ${options.repeat} run(s) · ${total} assertions · ${seconds}s\n` : `ENTERPRISE_SOAK: FAIL after ${total} assertions (${seconds}s): ${failure}\n`)
  return failure === undefined ? 0 : 1
}

if (isEntryPoint(import.meta.url, ['enterprise-soak'])) {
  process.exitCode = await main(process.argv.slice(2))
}
