// The deterministic run report: `<repo>/.swarm/report.html` (0600, < 45 KB), written whenever a run
// ends (DONE, BLOCKED, FAILED, ABORTED, NEEDS_USER) and moved into `.swarm/archive/<run>/` by
// /swarm-reset. 0 tokens, no network: one self-contained file with inline CSS, no script, no
// external asset, and a Content-Security-Policy that forbids loading anything. Every interpolated
// string goes through escapeHtml (`&`, `<`, `>`, `"`, `'`). The only clock it reads is the board's
// own `updated_at`, so the same board renders the same bytes.
import { join } from 'node:path'

import type { AgentTokenLedgerEntry, BoardState, MissionOutcome, TaskPacket, TelemetryOutcome } from '../shared/schemas'
import { taskModeOf, transitiveDependents } from '../shared/schemas'
import { computeRunTokenSummary, formatMutantsPhrase, formatPercent, formatTokensK } from '../shared/ui-state'
import { readBoard } from './board-store'
import { loadVerifiedPackets } from './packet-store'
import { readProofLedgerFile } from './proof-ledger'
import type { MutationSummary, ProofLedger } from './proof-ledger'
import { writeFileAtomic } from './support'
import { outcomesPath, readTelemetryOutcomes, summarizeFpy } from './telemetry'

export const REPORT_FILE = 'report.html'
export const REPORT_MAX_BYTES = 45 * 1024

const ENTITIES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

/** HTML-entity escaping of `&`, `<`, `>`, `"` and `'`: the only way any value reaches the page. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, ch => ENTITIES[ch] as string)
}

export function reportPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', REPORT_FILE)
}

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)
const esc = (value: unknown, max = 200): string => escapeHtml(cut(String(value ?? ''), max))

function table(head: readonly string[], rows: readonly (readonly string[])[], empty: string): string {
  if (rows.length === 0) return `<p class="muted">${esc(empty)}</p>`
  return `<table><thead><tr>${head.map(cell => `<th>${esc(cell)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`
}

/** Distinct downstream tasks of each task, through the reverse depends_on edges. */
export function unlocksOf(packets: readonly Pick<TaskPacket, 'task_id' | 'depends_on'>[]): Map<string, number> {
  return new Map([...transitiveDependents(packets)].map(([id, set]) => [id, set.size]))
}

export type ReportLimits = { tasks: number; decisions: number; agents: number }
const FULL: ReportLimits = { tasks: 60, decisions: 16, agents: 40 }
const TIGHT: ReportLimits = { tasks: 24, decisions: 6, agents: 12 }

/** The banner of a run whose brief said "no verification" (v0.1.14), verbatim. */
export const NOTHING_VERIFIED_BANNER = 'Nothing was verified — verification was disabled in the mission brief.'

type TierCount = { proofs: number; tasks: number }

/** VERIFIED PR-* rows and task checks per assurance tier, and the waiver count. */
export function assuranceTiers(ledger: ProofLedger | null): { exhaustive: TierCount; bounded: TierCount; sampled: TierCount; static_audit: number; waived: number } {
  const rows = (ledger?.entries ?? []).filter(entry => entry.status === 'VERIFIED')
  const checks = ledger?.task_checks ?? []
  const count = (level: 'exhaustive' | 'bounded' | 'sampled'): TierCount => ({ proofs: rows.filter(row => (row.assurance_level ?? 'sampled') === level).length, tasks: checks.filter(check => check.assurance_level === level).length })
  return { exhaustive: count('exhaustive'), bounded: count('bounded'), sampled: count('sampled'), static_audit: checks.filter(check => check.assurance_level === 'static_audit').length, waived: ledger?.waivers.length ?? 0 }
}

/**
 * v0.1.16: the "First-pass yield" section from outcomes rows (FPY %, rework tokens and ratio, counts
 * by fault attribution, and the tasks that missed first pass). Empty when no row carries the fields.
 */
export function renderFpySection(rows: readonly TelemetryOutcome[], maxTasks: number, missions: readonly MissionOutcome[] = []): string[] {
  const fpy = summarizeFpy(rows)
  if (fpy.attempts === 0) return missions.length === 0 ? [] : ['<h2>First-pass yield</h2>', ...missionLines(missions)]
  const last = new Map<string, TelemetryOutcome>()
  for (const row of rows) if (typeof row.first_pass_yield === 'boolean') last.set(`${row.mission_id}\u0000${row.task_id}`, row)
  const missed = [...last.values()].filter(row => row.first_pass_yield !== true)
  const missRows = missed.slice(0, maxTasks).map(row => [`<code>${esc(row.task_id, 64)}</code>`, esc(row.fault_attribution ?? '-'), esc(formatTokensK(row.rework_tokens ?? 0)), esc(formatPercent((row.rework_ratio ?? 0) * 100))])
  const faultRows = (['NONE', 'PLAN_OMISSION', 'MODEL_DRIFT', 'LINT_CAUGHT_IN_LOOP'] as const).map(fault => [esc(fault), esc(fpy.by_fault[fault])])
  return [
    '<h2>First-pass yield</h2>',
    `<p>FPY <b>${esc(formatPercent(fpy.fpy * 100))}</b> (${esc(fpy.first_pass)} of ${esc(fpy.attempts)} task(s) done with no gatefix, no fix cycle and a first-cycle review PASS; latest run) · rework <b>${esc(formatTokensK(fpy.rework_tokens))}</b> · rework ratio <b>${esc(formatPercent(fpy.rework_ratio * 100))}</b></p>`,
    table(['Fault attribution', 'Tasks'], faultRows, 'No fault attribution was recorded.'),
    table(['Missed first pass', 'Fault', 'Rework', 'Rework ratio'], missRows, 'Every task passed first time.'),
    missed.length > maxTasks ? `<p class="muted">${esc(missed.length - maxTasks)} more not shown.</p>` : '',
    ...missionLines(missions),
  ]
}

/** v0.1.16: the mission-level outcome rows (terminal status, failure code, plan-check rejections, orchestrator tokens). */
function missionLines(missions: readonly MissionOutcome[]): string[] {
  return missions.map(m =>
    [
      '<p>Mission outcome: <b>',
      esc(m.terminal_status),
      '</b>',
      m.failure_code === null ? '' : ` (<code>${esc(m.failure_code, 64)}</code>)`,
      ' · run ',
      esc(m.run_seq),
      ' · ',
      esc(m.plan_check_rejections),
      ' plan-check rejections · orchestrator ',
      esc(formatTokensK(m.orch_tokens)),
      m.first_pass_yield === null ? ' · no task ran' : ` · mission FPY (this run) ${esc(formatPercent(m.first_pass_yield * 100))}`,
      '</p>',
    ].join(''),
  )
}

/** The report's HTML for a board (and, when given, its task packets, proof ledger and outcomes rows). Pure. */
export function renderRunReport(board: BoardState, packets: readonly TaskPacket[], ledger: ProofLedger | null, limits: ReportLimits = FULL, outcomes: readonly TelemetryOutcome[] = [], missions: readonly MissionOutcome[] = []): string {
  const m = board.mission
  const a = board.outcome_anchor
  const packetOf = new Map(packets.map(packet => [packet.task_id, packet]))
  const unlocks = unlocksOf(packets)
  const anchorRows = [
    ...a.must_be_true.map(item => [esc(item.id), esc(item.assertion, 240)]),
    ...a.must_not_break.map(item => [esc(item.id), esc(item.invariant, 240)]),
    ...a.proof_contract.map(item => [esc(item.id), `${esc(item.type)} · <code>${esc(item.cmd, 160)}</code> → ${esc(item.expected, 120)}`]),
  ]
  const taskRows = board.waves
    .flatMap(wave => wave.task_ids.map(id => [wave.wave_number, id] as const))
    .slice(0, limits.tasks)
    .map(([wave, id]) => {
      const task = board.tasks[id]
      const packet = packetOf.get(id)
      return [
        esc(wave),
        `<code>${esc(id, 64)}</code>`,
        esc(task?.title ?? '', 90),
        esc(task?.tier ?? ''),
        esc(packet === undefined ? '-' : taskModeOf(packet)),
        esc(packet?.test_seam ?? '-', 160),
        esc(unlocks.get(id) ?? 0),
        esc(task?.status ?? '?'),
      ]
    })
  const taskTotal = board.waves.reduce((sum, wave) => sum + wave.task_ids.length, 0)
  const waveRows = board.waves.map(wave => [esc(wave.wave_number), esc(wave.phase), esc(wave.review_verdict ?? '-'), esc(wave.review_cycles), esc(wave.verify_passed === undefined ? '-' : wave.verify_passed ? 'pass' : 'fail'), `<code>${esc((wave.merged_commit ?? '-').slice(0, 12))}</code>`])
  const reviews = board.decisions.filter(item => item.by === 'reviewer' || /^(?:RED_ON_BASE|MICRO_MUTATION)\b/.test(item.decision)).slice(-limits.decisions)
  const dispositions = (ledger?.dispositions ?? []).slice(-limits.decisions).map(item => [esc(`w${item.wave} c${item.cycle}`), esc(item.finding_id), esc(item.action), esc(item.verified ? 'verified' : 'unverified'), `<code>${esc(item.ref, 80)}</code>`, esc(item.summary, 100)])
  const proofRows = a.proof_contract.map(proof => {
    const entry = ledger?.entries.find(item => item.proof_id === proof.id)
    return [
      esc(proof.id),
      esc(entry?.status ?? (proof.type === 'manual_check' ? 'MANUAL' : 'NOT RUN')),
      `<code>${esc(entry === undefined ? '-' : entry.command_sha256.slice(0, 16))}</code>`,
      `<code>${esc(entry === undefined ? '-' : entry.covered_tree_or_files_hash.slice(0, 24))}</code>`,
      esc(entry?.last_verified_wave ?? '-'),
      esc(entry === undefined || entry.exit_code === null ? '-' : entry.exit_code),
      esc(entry === undefined ? '-' : `${entry.duration_ms} ms`),
      esc(entry?.assurance_level ?? '-'),
    ]
  })
  // v0.1.16: per-task mutation figures: total mutable sites and gate repairs that self-healed.
  const ms: (MutationSummary & { mutant_sites?: number; self_healed?: number }) | undefined =
    ledger?.mutation_summary === undefined
      ? undefined
      : {
          ...ledger.mutation_summary,
          ...(ledger.mutation_summary.total_mutable_sites === undefined ? {} : { mutant_sites: ledger.mutation_summary.total_mutable_sites }),
          ...(ledger.gate_repairs_succeeded === undefined ? {} : { self_healed: ledger.gate_repairs_succeeded }),
        }
  const integrationRows = (ledger?.integration_checks ?? []).slice(-limits.tasks).map(item => [esc(`w${item.wave} c${item.cycle}`), esc(item.gate), esc(item.status), esc(item.detail, 300)])
  const waiverRows = (ledger?.waivers ?? []).slice(0, limits.tasks).map(item => [esc(item.scope_id, 64), esc(item.gate), esc(item.reason), (item.excused_files ?? []).length === 0 ? '<span class="muted">-</span>' : (item.excused_files ?? []).map(file => `<code>${esc(file, 160)}</code>`).join('<br>')])
  const disabled = ledger?.verification_mode === 'disabled' || m.verification_mode === 'disabled'
  const tiers = assuranceTiers(ledger)
  const unverifiedProofs = a.proof_contract.filter(proof => proof.type !== 'manual_check' && ledger?.entries.find(item => item.proof_id === proof.id)?.status !== 'VERIFIED').length
  const tierRows = [
    [esc('Exhaustive'), esc(tiers.exhaustive.proofs), esc(tiers.exhaustive.tasks), esc('BFS visited every reachable state of a finite model (no bound hit) and a planted mutant made it fail')],
    [esc('Bounded (not a proof)'), esc(tiers.bounded.proofs), esc(tiers.bounded.tasks), esc('BFS hit its state or depth bound before finishing: not a proof; liveness undecided')],
    [esc('Sampled'), esc(tiers.sampled.proofs), esc(tiers.sampled.tasks), esc('tests passed on the cases they ran, with micro-mutation / red-on-base; no BFS; silent outside them')],
    [esc('Static audit'), esc('-'), esc(tiers.static_audit), esc('devops/config-only tasks: the $0 workflow audit passed with 0 blocking findings')],
    [esc('Waived'), esc('-'), esc(tiers.waived), esc('waivers below; their excused_files are named exactly')],
    [esc('Unverified'), esc(unverifiedProofs), esc('-'), esc('no passing check: never run, failed, or stale since the last run')],
  ]
  const coverage = ledger?.coverage
  const summary = computeRunTokenSummary(board.agent_ledger, board.deterministic_zero_token_steps)
  const agentRows = board.agent_ledger.slice(0, limits.agents).map((entry: AgentTokenLedgerEntry) => [
    `<code>${esc(entry.agent_run_id, 48)}</code>`,
    esc(entry.tier),
    esc(entry.lifecycle_status),
    esc(formatTokensK(entry.fresh_input_tokens)),
    esc(formatTokensK(entry.cache_read_input_tokens)),
    esc(formatTokensK(entry.cache_creation_input_tokens)),
    esc(formatTokensK(entry.output_tokens)),
    esc(formatTokensK(entry.total_tokens)),
  ])
  const more = (shown: number, total: number) => (total > shown ? `<p class="muted">${esc(total - shown)} more not shown.</p>` : '')
  const css = [
    'body{font:14px/1.45 system-ui,sans-serif;margin:24px;max-width:1100px;color:#1d1d1f}',
    'h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px;border-bottom:1px solid #ddd;padding-bottom:4px}',
    'table{border-collapse:collapse;width:100%;margin:4px 0}th,td{border:1px solid #ddd;padding:3px 6px;text-align:left;vertical-align:top}',
    'th{background:#f4f4f5}code{font:12px ui-monospace,monospace}.muted{color:#666}dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px}dt{font-weight:600}',
    '.banner{background:#fdecea;border:2px solid #b3261e;color:#b3261e;font-weight:700;padding:8px 12px;margin:0 0 12px}',
  ].join('')
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    `<title>cswarm report · ${esc(m.mission_id, 64)}</title>`,
    `<style>${css}</style></head><body>`,
    ...(disabled ? [`<p class="banner">${esc(NOTHING_VERIFIED_BANNER)}</p>`] : []),
    `<h1>cswarm run report · ${esc(m.mission_id, 64)} · ${esc(board.status)}</h1>`,
    `<p class="muted">Board updated ${esc(board.updated_at)} · ${esc(board.total_waves)} wave(s) · generated by the supervisor at 0 tokens</p>`,
    '<h2>Mission &amp; Outcome Anchor</h2>',
    '<dl>',
    `<dt>Goal</dt><dd>${esc(m.goal, 400)}</dd>`,
    `<dt>Outcome</dt><dd>${esc(a.final_outcome_summary, 400)}</dd>`,
    `<dt>anchor_hash</dt><dd><code>${esc(a.anchor_hash)}</code></dd>`,
    `<dt>base_commit</dt><dd><code>${esc(board.base_commit)}</code> on <code>${esc(board.base_branch)}</code></dd>`,
    `<dt>Staging branch</dt><dd><code>${esc(board.staging_branch)}</code></dd>`,
    ...(board.escalation === undefined ? [] : [`<dt>Escalation</dt><dd>${esc(board.escalation.reason, 600)}</dd>`]),
    '</dl>',
    table(['Id', 'Statement'], anchorRows, 'No anchor items.'),
    '<h2>Waves &amp; Tasks</h2>',
    table(['Wave', 'Phase', 'Review', 'Cycles', 'Proofs', 'Merged'], waveRows, 'No wave was planned.'),
    table(['Wave', 'Task', 'Title', 'Tier', 'task_mode', 'test_seam', 'unlocks', 'Status'], taskRows, 'No task was planned.'),
    more(taskRows.length, taskTotal),
    '<h2>Dual-Axis Review &amp; Dispositions</h2>',
    reviews.length === 0 ? '<p class="muted">No review or proof-gate decision was recorded.</p>' : `<ul>${reviews.map(item => `<li><code>${esc(item.at)}</code> ${esc(item.by)}: ${esc(item.decision, 600)}</li>`).join('')}</ul>`,
    table(['Cycle', 'Finding', 'Action', 'Citation', 'Ref', 'Summary'], dispositions, 'No fix disposition was recorded.'),
    '<h2>Proof Ledger</h2>',
    table(['Proof', 'Status', 'command sha256', 'Covered hash', 'Wave', 'Exit', 'Duration', 'Assurance'], proofRows, 'No PR-* proof.'),
    '<h2>Assurance Tiers</h2>',
    disabled ? `<p class="muted">${esc('Verification was disabled: no tier applies.')}</p>` : table(['Tier', 'PR-* proofs', 'Task checks', 'Means'], tierRows, 'No check ran.'),
    ...(coverage === undefined
      ? []
      : [
          `<p>Per-file coverage: <b>${esc(coverage.checked_files)}</b> changed non-test file(s) checked · uncovered: <b>${esc(coverage.uncovered.length)}</b></p>`,
          table(['Uncovered file (UNCOVERED_CODE_NO_RULE)'], coverage.uncovered.map(file => [`<code>${esc(file, 160)}</code>`]), 'Every changed non-test file is covered by a check or excused by a waiver.'),
        ]),
    `<p>Red-on-base verified: <b>${esc(ms?.red_on_base_verified ?? 0)}</b> · micro-mutation: <b>${esc(formatMutantsPhrase(ms?.mutants_killed ?? 0, ms?.mutants_tested ?? 0, ms?.mutant_sites))}</b> over <b>${esc(ms?.tasks_checked ?? 0)}</b> task(s) · gate repairs passed: <b>${esc(ms?.self_healed ?? 0)}</b> · cached proof reuse: <b>${esc(ledger?.cached_reuse_count ?? 0)}</b></p>`,
    '<h2>Post-Merge Integration Gate</h2>',
    table(['Wave', 'Gate', 'Status', 'Detail'], integrationRows, 'No post-merge integration gate ran.'),
    '<h2>Waivers &amp; Excused Code</h2>',
    table(['Scope', 'Gate', 'Waiver reason', 'Excused files'], waiverRows, 'No waiver: every gate ran.'),
    ...renderFpySection(outcomes, limits.tasks, missions),
    '<h2>Whole-Run Token &amp; Cache Ledger</h2>',
    `<p>Total <b>${esc(formatTokensK(summary.grandTotal))}</b> over ${esc(summary.agents)} agent run(s) · in ${esc(formatTokensK(summary.freshInput))} · hit ${esc(formatTokensK(summary.cacheRead))} · write ${esc(formatTokensK(summary.cacheWrite))} · out ${esc(formatTokensK(summary.output))} · Warm % <b>${esc(formatPercent(summary.warmReuseRatio * 100))}</b> · Net % <b>${esc(formatPercent(summary.netCacheRatio * 100))}</b> · zero-token steps ${esc(summary.deterministicSteps)}</p>`,
    table(['Agent', 'Tier', 'Lifecycle', 'In', 'Hit', 'Write', 'Out', 'Total'], agentRows, 'No agent ran.'),
    more(agentRows.length, board.agent_ledger.length),
    '</body></html>',
    '',
  ].join('\n')
}

/** The report under REPORT_MAX_BYTES: full row caps, then tighter ones; the last resort cuts the page and closes it. */
export function fitRunReport(board: BoardState, packets: readonly TaskPacket[], ledger: ProofLedger | null, outcomes: readonly TelemetryOutcome[] = [], missions: readonly MissionOutcome[] = []): string {
  for (const limits of [FULL, TIGHT, { tasks: 8, decisions: 2, agents: 4 }]) {
    const html = renderRunReport(board, packets, ledger, limits, outcomes, missions)
    if (Buffer.byteLength(html, 'utf8') < REPORT_MAX_BYTES) return html
  }
  const html = renderRunReport(board, packets, ledger, { tasks: 0, decisions: 0, agents: 0 }, outcomes, missions)
  const tail = '\n<p class="muted">Report truncated at 45 KB.</p></body></html>\n'
  if (Buffer.byteLength(html, 'utf8') < REPORT_MAX_BYTES) return html
  const body = Buffer.from(html, 'utf8').subarray(0, REPORT_MAX_BYTES - 1024).toString('utf8').replace(/<[^>]*$/, '').replace(/&[a-z#0-9]*$/i, '')
  return `${body}${tail}`
}

/** Renders the board on disk into `.swarm/report.html` (0600), tightening the row caps if needed to stay under 45 KB. */
export function writeRunReport(repoRoot: string): { path: string; bytes: number } {
  const board = readBoard(repoRoot)
  let packets: TaskPacket[] = []
  try {
    // v0.1.16 audit P0-2: a report never shows a packet the plan binding does not vouch for.
    packets = loadVerifiedPackets(repoRoot, board).packets
  } catch {
    packets = []
  }
  // This mission's outcomes rows (FPY fields); unreadable telemetry never blocks the report.
  let outcomes: TelemetryOutcome[] = []
  let missions: MissionOutcome[] = []
  try {
    const read = readTelemetryOutcomes(outcomesPath(repoRoot))
    outcomes = read.rows.filter(row => row.mission_id === board.mission.mission_id)
    missions = read.missions.filter(row => row.mission_id === board.mission.mission_id)
  } catch {
    outcomes = []
    missions = []
  }
  const html = fitRunReport(board, packets, readProofLedgerFile(repoRoot, board.mission.mission_id, board.outcome_anchor.anchor_hash), outcomes, missions)
  const path = reportPath(repoRoot)
  writeFileAtomic(path, html, 0o600)
  return { path, bytes: Buffer.byteLength(html, 'utf8') }
}
