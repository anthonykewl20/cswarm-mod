// v0.1.16 native UX (failing-first): Main Chat feels like native Claude Code.
//   1. /swarm-mode auto | strict | off (aliases locked, unlocked, direct), auto the default; routing
//      guidance injected once per conversation (no visible Skill(cswarm-mod:intent-triage) call),
//      and a plan the user did not approve is set aside quietly, never re-proposed on its own;
//   2. propose_mission takes a short flat plan (id, goal, files, checks, verify, guards?) and
//      answers two plain lines; scout_repo answers plain text, never JSON braces;
//   3. the status line is set only while background work runs (Claude Code draws it with ⚠);
//      slash commands answer in native one-line copy; the 72x22 pane is restyled: sentence-case
//      header, `[ ▸ Progress ]  [ Usage · 32.2k ]`, a Plan Preview with Approve / Dismiss, a
//      prefix-free stepper, plain footer words, and a one-line model split on Usage.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DEFAULT_GUARD, flatMissionToPacket, isFlatMissionInput, missionInputOf } from '../shared/flat-mission'
import type { AgentUsageEvent, StagingFacts, SwarmEvent, TaskProgressRecord } from '../shared/schemas'
import {
  panePlanLines,
  PANE_INNER_ROWS,
  PANE_TEXT_WIDTH,
  PROPOSAL_REPLY_MAX_COLUMNS,
  ROUTING_POLICY,
  SCOUTING_STATUS,
  formatProposalStaged,
  formatRoutingHint,
  formatScoutAnswer,
  formatStagingLine,
  formatStatusLine,
  formatSwarmModeText,
  formatTokenLedgerReport,
  formatWakePrompt,
  initialUiState,
  paneAsciiFrame,
  paneFrameLines,
  parseGovernanceMode,
  planPreviewOf,
  reduceUiState,
} from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { UNTRACKED_ENV_NOTE } from '../shared/preflight'
import { SKILL_MAX_LINES, scanPromptAudit, scanSkillMd } from '../supervisor/code-review-check'
import { formatDoctorLine } from '../supervisor/doctor'
import type { DoctorReport } from '../supervisor/doctor'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, runCli, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const CLI = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
const read = (path: string) => readFileSync(join(PLUGIN_ROOT, path), 'utf8')
const AT = '2026-12-10T10:00:00Z'
const ID = 'csv-export'
const HASH = 'b'.repeat(64)

const flat = (extra: Record<string, unknown> = {}) => ({
  id: ID,
  goal: 'Add CSV export to every report',
  files: ['src/report.ts', 'src/csv.ts'],
  checks: ['Every report exports as CSV', 'The header row names every column'],
  verify: ['npm test'],
  ...extra,
})

function task(id: string, wave = 1): TaskProgressRecord {
  return {
    task_id: id,
    title: `Build the ${id} part of CSV export`,
    wave,
    worker_id: `W-${id}`,
    tier: 'sonnet',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    measured_initial_tokens: 40_000,
    status: 'QUEUED',
    current_action: '',
    turn: 0,
    max_turns: 4,
    step_context_tokens: 0,
    peak_step_context_tokens: 0,
  }
}

const usage = (agent: string, tier: AgentUsageEvent['tier'], role: AgentUsageEvent['role'], total: number, done = false): SwarmEvent => ({
  type: 'AGENT_USAGE',
  at: AT,
  mission_id: ID,
  agent_run_id: agent,
  role,
  tier,
  primary_model: tier === 'sonnet' ? 'claude-sonnet-5-5' : tier === 'haiku' ? 'claude-haiku-5-5' : 'claude-opus-5-5',
  wave: 1,
  task_id: role === 'worker' ? 'T1' : undefined,
  task_title: 'Build the T1 part of CSV export',
  turn: 1,
  max_turns: 4,
  step_context_tokens: 30_000,
  soft_cap: 120_000,
  hard_cap: 150_000,
  accounting_source: done ? 'RECONCILED_MODEL_USAGE' : 'LIVE_STREAM_ESTIMATE',
  lifecycle_status: done ? 'DONE' : 'ACTIVE',
  ...(done ? { finished_at: AT } : { current_action: 'editing src/csv.ts' }),
  delta: { fresh_input_tokens: Math.round(total * 0.01), cache_read_input_tokens: Math.round(total * 0.7), cache_creation_input_tokens: Math.round(total * 0.28), output_tokens: Math.round(total * 0.01) },
})

/** A plan staged by propose_mission, as the reducer holds it. */
function staged(): SwarmUiState {
  const built = flatMissionToPacket(flat({ guards: ['Existing JSON export output is unchanged'] }))
  if (!built.ok) throw new Error(built.errors.join('; '))
  return reduceUiState(initialUiState(), {
    type: 'MISSION_PROPOSED',
    missionId: ID,
    anchorHash: 'a'.repeat(64),
    missionHash: HASH,
    baseCommit: 'c'.repeat(40),
    proposedTurn: 1,
    anchorTotals: { oc: 2, inv: 1, pr: 1 },
    preview: planPreviewOf(built.mission),
  })
}

/** The staged plan approved, launched, and in wave 1 of 2 with a live Sonnet worker. */
function running(): SwarmUiState {
  let state = reduceUiState(staged(), { type: 'APPROVED_BY_COMMAND', missionHash: HASH })
  state = reduceUiState(state, { type: 'LAUNCHED', missionHash: HASH })
  const events: SwarmEvent[] = [
    {
      type: 'PROGRESS',
      at: AT,
      mission_id: ID,
      wave_number: 0,
      message: 'plan ready',
      plan: { staging_branch: `swarm/${ID}`, total_waves: 2, waves: [{ wave_number: 1, task_ids: ['T1', 'T2'] }, { wave_number: 2, task_ids: ['T3'] }], tasks: [task('T1'), task('T2'), task('T3', 2)] },
    },
    { type: 'PROGRESS', at: AT, mission_id: ID, wave_number: 1, message: 'wave 1 coding', wave_phase: 'CODING' },
    usage('scout-1', 'scout', 'scout', 7_700, true),
    usage('orch-w1', 'opus_orchestrator', 'orchestrator', 6_800, true),
    usage('w1-T1', 'sonnet', 'worker', 17_700),
  ]
  for (const event of events) state = reduceUiState(state, { type: 'SWARM_EVENT', event })
  return state
}

/** A doctor report of `total` checks, `bad` among them, as /swarm-doctor formats it. */
function formatDoctorLineFor(total: number, bad: { id: string; status: 'WARN' | 'FAIL'; detail: string }[], ms: number): string {
  const passes = Array.from({ length: total - bad.length }, (_, index) => ({ id: `check-${index}`, status: 'PASS' as const, detail: 'ok' }))
  const status = bad.some(check => check.status === 'FAIL') ? 'FAIL' : bad.length > 0 ? 'WARN' : 'PASS'
  return formatDoctorLine({ ok: status !== 'FAIL', status, elapsed_ms: ms, checks: [...passes, ...bad] } as unknown as DoctorReport)
}

const widthOk = (lines: readonly string[]) => lines.every(line => line.length <= PANE_TEXT_WIDTH && !line.includes('[[') && !line.includes('�'))

// #128 (design §3.13): the slash, status, pane and wake-up lines are asserted by the fields they carry.
// Each reader is strict: a line of another shape reads as null (or throws), so the test still fails.

/** `Swarm mode set to <mode> (<summary>)` or `Swarm mode is <mode> (<summary>)`. */
function modeTextOf(line: string): { changed: boolean; mode: string; summary: string } | null {
  const m = /^Swarm mode (set to|is) (auto|strict|off) \((.+)\)$/.exec(line)
  return m === null ? null : { changed: m[1] === 'set to', mode: m[2] as string, summary: m[3] as string }
}
/** A ` · `-separated line (`Swarm · Wave 1/2 · Coding`) as its fields. */
const fieldsOf = (line: string | undefined) => (line ?? '').split(' · ')
/** The run status line `Swarm · Wave w/W · Step · d/t tasks · 12.3k tokens`. */
function statusOf(line: string | undefined): { wave: number; waves: number; step: string; done: number; total: number; tokens: string } | null {
  const m = /^Swarm · Wave (\d+)\/(\d+) · (\w+) · (\d+)\/(\d+) tasks · ([\d.]+k) tokens$/.exec(line ?? '')
  return m === null ? null : { wave: Number(m[1]), waves: Number(m[2]), step: m[3] as string, done: Number(m[4]), total: Number(m[5]), tokens: m[6] as string }
}
/** `Swarm doctor passed (n/n checks, t ms)` or `Swarm doctor found k issue(s) (p/n passed, t ms)`, the noun kept. */
function doctorHeadOf(line: string | undefined): { verdict: string; issues: number; noun: string | null; passed: number; total: number; ms: number } | null {
  const m = /^Swarm doctor (?:passed \((\d+)\/(\d+) checks|found (\d+) (issues?) \((\d+)\/(\d+) passed), (\d+) ms\)$/.exec(line ?? '')
  if (m === null) return null
  if (m[1] !== undefined) return { verdict: 'passed', issues: 0, noun: null, passed: Number(m[1]), total: Number(m[2]), ms: Number(m[7]) }
  return { verdict: 'found', issues: Number(m[3]), noun: m[4] as string, passed: Number(m[5]), total: Number(m[6]), ms: Number(m[7]) }
}
/** A doctor issue item `  ✗ id: detail` as its mark and id. */
function doctorItemOf(line: string | undefined): { mark: string; id: string } | null {
  const m = /^ {2}([✗⚠]) ([a-z_]+): \S/.exec(line ?? '')
  return m === null ? null : { mark: m[1] as string, id: m[2] as string }
}
/** `Branch: <b> (<n> commit(s) ahead of <base>; <base> untouched|moved since launch)`. */
function stagingOf(line: string | undefined): { branch: string; ahead: number; noun: string; base: string; state: string } | null {
  const m = /^Branch: (\S+) \((\d+) (commits?) ahead of (\S+); (\S+) (untouched|moved since launch)\)$/.exec(line ?? '')
  if (m === null || m[4] !== m[5]) return null
  return { branch: m[1] as string, ahead: Number(m[2]), noun: m[3] as string, base: m[4] as string, state: m[6] as string }
}
/** An outcome-matrix line `- OC-1: PASS - evidence`. */
function matrixRowOf(line: string): { id: string; status: string; evidence: string } | null {
  const m = /^- ((?:OC|INV|PR)-\d+): ([A-Z_]+) - (.+)$/.exec(line)
  return m === null ? null : { id: m[1] as string, status: m[2] as string, evidence: m[3] as string }
}
/** The plan size footer `2 files · 2 checks · 1 guard · 1 verify cmd`, counts and nouns. */
function planSizeOf(line: string | undefined): { files: number; checks: number; guards: number; verify: number; nouns: string[] } | null {
  const m = /^(\d+) (files?) · (\d+) (checks?) · (\d+) (guards?) · (\d+) verify (cmds?)$/.exec(line ?? '')
  return m === null ? null : { files: Number(m[1]), checks: Number(m[3]), guards: Number(m[5]), verify: Number(m[7]), nouns: [m[2], m[4], m[6], m[8]] as string[] }
}
/** The anchors tally `a/b checks · c/d guards · e/f verified` of a whole line. */
function tallyOf(line: string | undefined): { checks: string; guards: string; verified: string } | null {
  const m = /^(\d+\/\d+) checks · (\d+\/\d+) guards · (\d+\/\d+) verified$/.exec(line ?? '')
  return m === null ? null : { checks: m[1] as string, guards: m[2] as string, verified: m[3] as string }
}
/** The button row `[ A ]  [ B ]` as its labels (two spaces between buttons). */
function buttonsOf(line: string | undefined): string[] | null {
  const labels = (line ?? '').split('  ').map(part => /^\[ (.+) \]$/.exec(part)?.[1])
  return labels.some(label => label === undefined) ? null : (labels as string[])
}
/** The wave stepper `✓ Plan  ▸ Code  · Verify  · Review  · Merge` as ordered [step, mark] pairs. */
function stepsOf(line: string | undefined): [string, string][] | null {
  const parts = (line ?? '').split('  ')
  const steps = parts.map(part => /^([✓▸·✗]) (Plan|Code|Verify|Review|Merge)$/.exec(part))
  if (parts.length !== 5 || steps.some(step => step === null)) return null
  return steps.map(step => [step?.[2] as string, step?.[1] as string])
}
/** The Usage totals line `32.2k tokens · 98.6% warm cache · 66.0% net`. */
function usageTotalsOf(line: string | undefined): { tokens: string; warm: string; net: string } | null {
  const m = /^([\d.]+k) tokens · ([\d.]+)% warm cache · ([\d.]+)% net$/.exec(line ?? '')
  return m === null ? null : { tokens: m[1] as string, warm: m[2] as string, net: m[3] as string }
}
/** A table header's column names, split on runs of 2+ spaces; null when it has edge spaces. */
function columnsOf(line: string | undefined): string[] | null {
  return line === undefined || line !== line.trim() ? null : line.split(/ {2,}/)
}
/** scout_repo's plain answer: the answer line, then `Files: a, b`, and nothing else. */
function scoutOf(text: string): { answer: string; files: string[] } | null {
  const lines = text.split('\n')
  const files = /^Files: (.+)$/.exec(lines[1] ?? '')
  return lines.length !== 2 || files === null ? null : { answer: lines[0] as string, files: (files[1] as string).split(', ') }
}

// ---------------------------------------------------------------------------------------------
// 1. governance and routing

describe('/swarm-mode: auto (default) | strict | off, with backward-compatible aliases', () => {
  it('parses every mode and alias, and nothing else', () => {
    expect(['auto', 'strict', 'locked', 'lock', 'off', 'unlocked', 'unlock', 'direct', ' AUTO '].map(parseGovernanceMode)).toEqual(['auto', 'strict', 'strict', 'strict', 'off', 'off', 'off', 'off', 'auto'])
    for (const bad of ['', 'status', 'on', 'yolo']) expect(parseGovernanceMode(bad), bad).toBeNull()
  })

  it('answers in native one-line copy: no plugin or command prefix', () => {
    // prose-pin-ok: the auto summary is the native copy the user reads verbatim; its wording is the contract.
    expect(formatSwarmModeText('auto', true)).toBe('Swarm mode set to auto (native tools for quick tasks, swarm for multi-file changes)')
    expect(modeTextOf(formatSwarmModeText('strict', true))).toMatchObject({ changed: true, mode: 'strict' })
    expect(modeTextOf(formatSwarmModeText('off', true))).toMatchObject({ changed: true, mode: 'off' })
    expect(modeTextOf(formatSwarmModeText('auto', false))).toMatchObject({ changed: false, mode: 'auto' })
    for (const mode of ['auto', 'strict', 'off'] as const) expect(formatSwarmModeText(mode, true)).not.toMatch(/cswarm-mod|swarm-mode:/)
  })

  it('the Mod defaults to auto, and every deny reason is a clean native line of at most 90 characters', () => {
    const register = read('hooks/register.ts')
    expect(/\{ mode: '(\w+)' \} as SwarmGovernance/.exec(register)?.[1]).toBe('auto')
    expect(register).not.toMatch(/mode: 'locked'/)
    // prose-pin-ok: the busy deny reason is native copy the user reads verbatim; its wording is the contract.
    expect(register).toContain("export const RUNNING_MESSAGE = 'Swarm is running in the background. Wait for completion or run /swarm-abort first.'")
    for (const name of ['RUNNING_MESSAGE', 'LOCKDOWN_MESSAGE', 'HOST_LOCKDOWN_MESSAGE', 'GH_LOCKDOWN_MESSAGE']) {
      const text = new RegExp(`export const ${name} = '([^']*)'`).exec(register)?.[1] ?? ''
      expect(text.length, name).toBeGreaterThan(20)
      expect(text.length, name).toBeLessThanOrEqual(90)
      expect(text, name).not.toMatch(/cswarm-mod/)
    }
    for (const way of ['scout_repo', 'gh_read', 'propose_mission', '/swarm-mode auto']) expect(register, way).toMatch(new RegExp(`LOCKDOWN_MESSAGE = '[^']*${way.replace('/', '\\/')}`))
  })
})

describe('routing: no visible Skill call, no unsolicited or re-proposed plans', () => {
  it('the per-turn hint never names a skill; auto keeps chat, questions and 1-file tweaks native', () => {
    const idle = initialUiState()
    for (const mode of ['auto', 'strict', 'off'] as const) {
      const hint = formatRoutingHint(idle, mode)
      expect(hint, mode).not.toMatch(/skill/i)
      expect(hint.length, mode).toBeLessThan(270)
    }
    expect(formatRoutingHint(idle, 'auto')).toMatch(/natively/)
    expect(formatRoutingHint(idle, 'auto')).toMatch(/2\+ file/)
    expect(formatRoutingHint(idle, 'off')).toContain('/swarm')
    expect(formatRoutingHint(idle, 'strict')).toContain('scout_repo')
  })

  it('a casual reply sets a staged plan aside quietly: no status line, no request to propose again', () => {
    const plan = staged()
    const aside = reduceUiState(plan, { type: 'USER_MESSAGE', verdict: 'INVALIDATE_ON_EDIT', turn: 2 })
    expect(aside.pendingApproval?.status).toBe('STALE_ON_EDIT')
    expect(formatStatusLine(aside)).toBeUndefined()
    const hint = formatRoutingHint(aside, 'auto')
    expect(hint).toContain('set aside')
    // prose-pin-ok: a ban list of re-proposal wording; it pins no text the hint must keep.
    expect(hint).not.toMatch(/call propose_mission again|re-propose|Apply the edit/)
    expect(paneAsciiFrame(aside)[0]).toBe('Swarm · Ready')
  })

  it('the once-per-conversation policy routes greetings, model tests and "show the TUI" away from propose_mission', () => {
    for (const needle of ['testing sonnet', 'open_swarm_panel', 'Show the TUI', '2+ files', 'one-file edits', 'sets the plan aside', '/approve']) expect(ROUTING_POLICY, needle).toContain(needle)
    expect(ROUTING_POLICY).not.toMatch(/Skill\(|intent-triage/)
  })

  it('intent-triage is injected, not invoked: hidden from the model, under 60 lines, prompt-audit clean', () => {
    const skill = read('skills/intent-triage/SKILL.md')
    expect(skill).toMatch(/^disable-model-invocation: true$/m)
    expect(skill.replace(/\n$/, '').split('\n').length).toBeLessThan(SKILL_MAX_LINES)
    expect(scanSkillMd('skills/intent-triage/SKILL.md', skill)).toEqual([])
    expect(scanPromptAudit('skills/intent-triage/SKILL.md', skill)).toEqual([])
    for (const needle of ['/swarm-mode auto', 'strict', '`locked`', '`unlocked`', 'open_swarm_panel', 'gh_read', 'gh_user', 'scout_repo', 'one batch', 'testing sonnet']) expect(skill, needle).toContain(needle)
    // Any other Main Chat skill still may not hide itself.
    expect(scanSkillMd('skills/x/SKILL.md', '---\nname: x\ndescription: Main Chat helper.\ndisable-model-invocation: true\n---\n')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------
// 2. flat propose_mission and plain tool text

describe('propose_mission: a short flat plan normalized to OC-/INV-/PR- ids', () => {
  it('builds the full MissionPacket: checks -> OC, guards -> INV (default scope guard), verify -> PR', () => {
    const built = flatMissionToPacket(flat())
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const mission = built.mission
    expect(mission.mission_id).toBe(ID)
    expect(mission.scope).toEqual(['src/report.ts', 'src/csv.ts'])
    expect(mission.open_questions).toEqual([])
    expect(mission.outcome_anchor.must_be_true).toEqual([
      { id: 'OC-1', assertion: 'Every report exports as CSV' },
      { id: 'OC-2', assertion: 'The header row names every column' },
    ])
    expect(mission.outcome_anchor.must_not_break).toEqual([{ id: 'INV-1', invariant: DEFAULT_GUARD }])
    expect(mission.outcome_anchor.proof_contract).toEqual([{ id: 'PR-1', type: 'automated_test', cmd: 'npm test', expected: 'npm test exits 0' }])
    const guarded = flatMissionToPacket(flat({ guards: ['JSON export unchanged', 'CLI flags unchanged'], verify: ['npm run build', 'npm test'] }))
    expect(guarded.ok && guarded.mission.outcome_anchor.must_not_break.map(item => item.id)).toEqual(['INV-1', 'INV-2'])
    expect(guarded.ok && guarded.mission.outcome_anchor.proof_contract.map(item => `${item.id}:${item.type}`)).toEqual(['PR-1:build', 'PR-2:automated_test'])
  })

  it('refuses a plan out of bounds with one short line per problem', () => {
    const bad = flatMissionToPacket({ id: 'Not A Slug', goal: 'x'.repeat(451), files: [], checks: [], verify: ['a', 'b', 'c', 'd', 'e'], guards: ['g', 'g', 'g', 'g'] })
    expect(bad.ok).toBe(false)
    if (bad.ok) return
    for (const field of ['id', 'goal', 'files', 'checks', 'verify', 'guards']) expect(bad.errors.some(line => line.startsWith(field)), field).toBe(true)
    expect(flatMissionToPacket(flat({ id: 'a'.repeat(37) })).ok).toBe(false)
    expect(flatMissionToPacket(flat({ checks: ['x'.repeat(451)] })).ok).toBe(false)
    expect(flatMissionToPacket(flat({ guards: ['x'.repeat(451)] })).ok).toBe(false)
  })

  it('tells flat input from the legacy { mission } wrapper, which still passes through unchanged', () => {
    expect(isFlatMissionInput(flat())).toBe(true)
    expect(isFlatMissionInput({ mission: { mission_id: ID } })).toBe(false)
    expect(missionInputOf({ mission: { mission_id: ID } })).toEqual({ ok: true, mission: { mission_id: ID } })
  })

  it('validate-mission accepts the flat plan from the Mod and locks a MissionPacket', async () => {
    const repo = tempRepo()
    repo.write('src/report.ts', 'export {}\n')
    // v0.1.16 preflight: `npm test` needs a test script in the repo's package.json.
    repo.write('package.json', JSON.stringify({ scripts: { test: 'node --test' } }))
    repo.commit('src')
    const out = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify(flat())], repo.root)
    expect(out.code, JSON.stringify(out.json)).toBe(0)
    expect(out.json).toMatchObject({ ok: true, mission: { mission_id: ID, scope: ['src/report.ts', 'src/csv.ts'] } })
    expect(String(out.json.mission_hash)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('answers two plain lines: no Markdown, no braces, no hashes', () => {
    const plan = staged().planPreview
    expect(plan).not.toBeNull()
    if (plan === null) return
    // prose-pin-ok: the two-line reply is the documented native copy, the subject of this test.
    expect(formatProposalStaged(plan)).toBe('Staged plan "csv-export".\nReview in the Swarm panel, then /approve or reply to adjust.')
    expect(formatProposalStaged(plan)).not.toMatch(/[#*{}`]|[0-9a-f]{64}/)
  })

  // v0.1.17.
  it('every reply line fits PROPOSAL_REPLY_MAX_COLUMNS, so an 80-column result preview never cuts a word', () => {
    const plan = staged().planPreview
    expect(plan).not.toBeNull()
    if (plan === null) return
    const many = Array.from({ length: 12 }, (_, i) => `src/file-${i}.ts`)
    const widest = formatProposalStaged({ ...plan, missionId: 'a'.repeat(36), files: many, verify: ['a', 'b', 'c', 'd'], verificationDisabled: true, notes: [UNTRACKED_ENV_NOTE] })
    const lines = widest.split('\n')
    expect(lines).toHaveLength(4)
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(PROPOSAL_REPLY_MAX_COLUMNS)
    expect(PROPOSAL_REPLY_MAX_COLUMNS + '  ⎿  '.length).toBeLessThan(80)
  })

  it('scout_repo answers plain text: the answer, then Files', () => {
    const text = formatScoutAnswer({ answer: 'The todo CLI lives in todo.mjs\nand keeps todos in memory.', relevant_files: ['todo.mjs', 'test/todo.test.mjs'], existing_patterns: [], unknowns: [] })
    expect(scoutOf(text)).toEqual({ answer: 'The todo CLI lives in todo.mjs and keeps todos in memory.', files: ['todo.mjs', 'test/todo.test.mjs'] })
    expect(text).not.toMatch(/[{}"]/)
  })
})

// ---------------------------------------------------------------------------------------------
// 3. status line, slash copy, wake-up, and the 72x22 pane

describe('the status line: only while background work runs', () => {
  it('is cleared while Ready, awaiting /approve, set aside, and after DONE / BLOCKED / NEEDS_USER / ABORTED', () => {
    const plan = staged()
    const states: [string, SwarmUiState][] = [
      ['idle', initialUiState()],
      ['pending', plan],
      ['stale', reduceUiState(plan, { type: 'USER_MESSAGE', verdict: 'INVALIDATE_ON_EDIT', turn: 2 })],
      ['done', { ...running(), phase: 'DONE' }],
      ['blocked', { ...running(), phase: 'BLOCKED', attention: 'VERIFY_FAILED' }],
      ['needs', { ...running(), phase: 'NEEDS_USER', attention: 'Which reports?' }],
      ['aborted', { ...running(), phase: 'ABORTED' }],
      ['orphan', { ...running(), phase: 'ORPHAN_RECOVERY' }],
    ]
    for (const [name, state] of states) expect(formatStatusLine(state), name).toBeUndefined()
  })

  it('reads `Swarm · Wave 1/2 · Coding ...` during a run and `Scout · scanning repo` during a scout', () => {
    expect(statusOf(formatStatusLine(running()))).toMatchObject({ wave: 1, waves: 2, step: 'Coding', done: 0, total: 3 })
    expect(formatStatusLine({ ...running(), phase: 'STARTING' })).toBe('Swarm · Planning')
    expect(fieldsOf(SCOUTING_STATUS)).toEqual(['Scout', 'scanning repo'])
    expect(fieldsOf(formatStatusLine(reduceUiState(initialUiState(), { type: 'SCOUT_STARTED' })))).toEqual(['Scout', 'scanning repo'])
  })
})

describe('/swarm-doctor native copy', () => {
  it('PASS is one line; WARN / FAIL say how many issues, then indented items within 88 columns', () => {
    const pass = formatDoctorLineFor(12, [], 11)
    expect(pass.split('\n')).toHaveLength(1)
    expect(doctorHeadOf(pass)).toEqual({ verdict: 'passed', issues: 0, noun: null, passed: 12, total: 12, ms: 11 })
    const lines = formatDoctorLineFor(12, [{ id: 'lessons', status: 'WARN', detail: 'no repo lessons yet' }, { id: 'node', status: 'FAIL', detail: 'node 20.1.0; cswarm needs >= 24' }], 12).split('\n')
    expect(doctorHeadOf(lines[0])).toEqual({ verdict: 'found', issues: 2, noun: 'issues', passed: 10, total: 12, ms: 12 })
    expect(doctorItemOf(lines[1])).toEqual({ mark: '✗', id: 'node' })
    expect(doctorItemOf(lines[2])).toEqual({ mark: '⚠', id: 'lessons' })
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(88)
  })
})

describe('the calm Main Chat wake-up', () => {
  it('states the staging branch in plain words, with no ## headings, every line within 97 columns', () => {
    const facts: StagingFacts = { branch: `swarm/${ID}`, base_branch: 'main', base_commit: 'c'.repeat(40), head_commit: 'd'.repeat(40), commits_ahead: 1, staged: ['T1'], base_untouched: true }
    expect(stagingOf(formatStagingLine(facts))).toEqual({ branch: `swarm/${ID}`, ahead: 1, noun: 'commit', base: 'main', state: 'untouched' })
    expect(stagingOf(formatStagingLine({ ...facts, commits_ahead: 2, base_untouched: false }))).toEqual({ branch: `swarm/${ID}`, ahead: 2, noun: 'commits', base: 'main', state: 'moved since launch' })
    const state = { ...running(), phase: 'DONE' as const }
    const wake = formatWakePrompt({ type: 'DONE', at: AT, mission_id: ID, staging_branch: `swarm/${ID}`, commits: ['d'.repeat(40)], summary: '## Outcome matrix\n- OC-1: PASS - csv export', outcomes_proven: 1, outcomes_total: 2, staging: facts }, state, 'n0nce')
    const wakeLines = wake.split('\n')
    expect(wakeLines.map(stagingOf).filter(line => line !== null)).toEqual([{ branch: `swarm/${ID}`, ahead: 1, noun: 'commit', base: 'main', state: 'untouched' }])
    expect(wakeLines.map(matrixRowOf).filter(line => line !== null)).toEqual([{ id: 'OC-1', status: 'PASS', evidence: 'csv export' }])
    expect(wake.split('\n').filter(line => /^#{1,6} /.test(line))).toEqual([])
    for (const line of wake.split('\n')) expect(line.length).toBeLessThanOrEqual(97)
    expect(fieldsOf(formatTokenLedgerReport(state).split('\n')[0])).toEqual(['Token usage', 'csv-export', 'DONE'])
  })
})

describe('the restyled 72x22 pane (64x20 inside)', () => {
  it('Ready: sentence-case header, compact tab bar, mode in the muted line', () => {
    const frame = paneAsciiFrame(initialUiState(), PANE_INNER_ROWS, 'auto')
    expect(frame).toHaveLength(PANE_INNER_ROWS)
    expect(frame.slice(0, 4)).toEqual(['Swarm · Ready', 'Nothing running · mode auto', '', '[ ▸ Progress ]  [ Usage ]'])
    expect(frame[frame.length - 1]).toBe('[ Hide (Esc) ]')
    expect(widthOk(frame)).toBe(true)
    expect(frame.join('\n')).not.toMatch(/cswarm|READY|1: Progress|Tokens/)
  })

  it('Plan ready: goal, files, checks, verify, guards, and [ Approve ]  [ Dismiss ]  [ Hide (Esc) ]', () => {
    const lines = paneFrameLines(staged())
    const frame = lines.map(line => line.text)
    expect(frame).toHaveLength(PANE_INNER_ROWS)
    expect(fieldsOf(frame[0])).toEqual(['Swarm', 'Plan ready'])
    expect(fieldsOf(frame[1])).toEqual(['csv-export', 'awaiting /approve'])
    const body = frame.join('\n')
    for (const needle of ['Add CSV export to every report', 'Files    src/report.ts', '         src/csv.ts', 'Checks   1  Every report exports as CSV', 'Verify   npm test', 'Guards   Existing JSON export output is unchanged']) expect(body, needle).toContain(needle)
    expect(planSizeOf(frame[frame.length - 2])).toEqual({ files: 2, checks: 2, guards: 1, verify: 1, nouns: ['files', 'checks', 'guard', 'cmd'] })
    expect(buttonsOf(frame[frame.length - 1])).toEqual(['Approve', 'Dismiss', 'Hide (Esc)'])
    expect(widthOk(frame)).toBe(true)
    const dismissed = reduceUiState(staged(), { type: 'PROPOSAL_DISMISSED' })
    expect(dismissed.phase).toBe('IDLE')
    expect(dismissed.pendingApproval).toBeNull()
    expect(paneAsciiFrame(dismissed)[0]).toBe('Swarm · Ready')
  })

  it('Running: wave header, slim bar, a prefix-free stepper, the Active slot, Waves, plain footer', () => {
    const frame = paneAsciiFrame(running())
    expect(frame).toHaveLength(PANE_INNER_ROWS)
    expect(fieldsOf(frame[0])).toEqual(['Swarm', 'Wave 1/2', 'Coding'])
    expect(frame[1]).toBe('swarm/csv-export · 0/3 tasks')
    expect(frame[3]).toMatch(/^\[ ▸ Progress \] {2}\[ Usage · [\d.]+k \]$/)
    expect(frame[4]).toMatch(/^━*─+ {3}0%$/)
    expect(stepsOf(frame[5])).toEqual([['Plan', '✓'], ['Code', '▸'], ['Verify', '·'], ['Review', '·'], ['Merge', '·']])
    expect(frame).toContain('Active')
    expect(frame).toContain('Waves')
    expect(tallyOf(frame[frame.length - 2])).toEqual({ checks: '0/2', guards: '0/1', verified: '0/1' })
    expect(buttonsOf(frame[frame.length - 1])).toEqual(['Hide (Esc)', 'Abort'])
    for (const legacy of [/W1\/\d/, /OC \d/, /INV \d/, /PR \d/, /review ✓/, /cyc\)/]) expect(frame.join('\n'), String(legacy)).not.toMatch(legacy)
    expect(widthOk(frame)).toBe(true)
  })

  it('Usage: one totals line, an aligned per-agent table, and a one-line model split (no stacked tier bars)', () => {
    const frame = paneAsciiFrame({ ...running(), activeTab: 'TOKENS' })
    expect(frame[3]).toMatch(/^\[ Progress \] {2}\[ ▸ Usage · [\d.]+k \]$/)
    expect(usageTotalsOf(frame[4])).not.toBeNull()
    expect(columnsOf(frame.find(line => line.startsWith('Agent')))).toEqual(['Agent', 'Model', 'Turns', 'Peak / cap', 'Tokens', 'Warm'])
    expect(frame.some(line => /^Opus \d+% · Sonnet \d+% · Haiku \d+%$/.test(line))).toBe(true)
    expect(frame.join('\n')).not.toMatch(/░|Tiers|Per agent/)
    expect(widthOk(frame)).toBe(true)
  })
})

describe('the Plan Preview keeps every group label', () => {
  const preview = (guards: string[], checks = ['a', 'b', 'c', 'd']) => ({
    ...staged(),
    planPreview: { missionId: 'p', goal: 'Goal', files: ['src/a.ts', 'src/b.ts'], checks, guards, verify: ['npm test', 'npm run lint'], verificationDisabled: false },
  })

  it('shows every item when the plan fits, the Guards label included', () => {
    const text = panePlanLines(preview(['g1', 'g2']), 14).map(line => line.text)
    expect(text.filter(line => /^(Files|Checks|Verify|Guards) /.test(line)).map(line => line.split(' ')[0])).toEqual(['Files', 'Checks', 'Verify', 'Guards'])
    expect(text.join('\n')).not.toContain('more')
    expect(text).toHaveLength(2 + 2 + 4 + 2 + 2)
  })

  it('folds to fit the budget without ever dropping a label; a 1-row group appends its count', () => {
    const text = panePlanLines(preview(['g1', 'g2', 'g3'], ['a', 'b', 'c', 'd', 'e']), 9).map(line => line.text)
    expect(text.length).toBeLessThanOrEqual(9)
    for (const label of ['Files', 'Checks', 'Verify', 'Guards']) expect(text.some(line => line.startsWith(`${label} `)), label).toBe(true)
    expect(text.find(line => line.startsWith('Guards '))).toMatch(/^Guards {3}g1 \+2 more$/)
  })
})
