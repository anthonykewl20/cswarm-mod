import { atom, read, update } from 'claude-code'
import type { Child, EngineInterface, Register } from 'claude-code'

import { checkGhReadRequest } from '../shared/gh-policy'
import { NdjsonLineBuffer, parseNdjsonLine } from '../shared/ndjson'
import { validateAgentTokenLedgerEntry, validateBoardState, validateMissionForProposal, validateScoutReport, validateSwarmEvent } from '../shared/schemas'
import type { AgentTokenLedgerEntry, BoardState, SwarmEvent } from '../shared/schemas'
import {
  ABORT_LATCH_MS,
  PANE_OPEN_SIZE,
  SCOUTING_STATUS,
  classifyApprovalReply,
  formatMissionBrief,
  formatPlanReadyLine,
  formatPlanSummary,
  formatProgressSnapshot,
  formatRoutingHint,
  formatStatusLine,
  formatTokenLedgerReport,
  formatWakePrompt,
  hydrateFromBoard,
  initialControl,
  initialUiState,
  isAbortable,
  isRunActive,
  reduceUiState,
} from '../shared/ui-state'
import type { GovernanceMode, SwarmUiAction, SwarmUiState } from '../shared/ui-state'
import type { SwarmControl, SwarmGovernance, SwarmPhase, SwarmSessionInfo } from '../types'
import { DASHBOARD_PANE_ID, renderDashboard } from './pane-view'

// Bump a shape when its value's type changes: a value an older version stored reads as initial.
const ui = atom({ plugin: 'cswarm-mod', key: 'ui' } as const, initialUiState(), { shape: 'ui-4' })
const sessionInfo = atom({ plugin: 'cswarm-mod', key: 'session' } as const, { cwd: '', surface: null, isInteractive: false } as SwarmSessionInfo, { shape: 'session-1' })
const control = atom({ plugin: 'cswarm-mod', key: 'control' } as const, initialControl(), { shape: 'control-1' })
/** v0.1.16 /swarm-mode: whether the person opened Main Chat's host tools. Locked at every session start. */
const governance = atom({ plugin: 'cswarm-mod', key: 'governance' } as const, { mode: 'locked' } as SwarmGovernance, { shape: 'governance-1' })

const TOOL_PREFIX = 'mcp__cswarm-mod__'
const CLI_PATH = 'dist/supervisor-cli.mjs'
const CLI_TIMEOUT_MS = 60_000
const SCOUT_TIMEOUT_MS = 600_000
const GH_READ_TIMEOUT_MS = 90_000
/** How long dispatch_swarm waits for the plan before answering without it. */
const PLAN_WAIT_MS = 15 * 60_000
const STDERR_TAIL_CHARS = 2_000

/**
 * Main Chat triages, asks and looks things up; while locked it never reads, edits, runs or
 * delegates on the host. Allowed besides these: every cswarm-mod tool and every third-party MCP
 * server's tools (ai-memory, playwright, linear, ...), never the swarm workers' cswarm-tools.
 */
const MAIN_CHAT_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'Skill', 'ToolSearch', 'WebFetch', 'WebSearch', 'TodoWrite', 'TodoRead', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])
/** The swarm workers' in-process tools: never callable from Main Chat, locked or not. */
const WORKER_TOOL_PREFIX = 'mcp__cswarm-tools__'
/** Slash commands only the person may run: the model may not reach them through the Skill tool. */
const PERSON_ONLY_COMMANDS: ReadonlySet<string> = new Set(['approve', 'swarm', 'swarm-abort', 'swarm-doctor', 'swarm-mode', 'swarm-reset', 'swarm-status', 'swarm-tokens'])
const PERSON_ORIGINS: ReadonlySet<string> = new Set(['composer', 'bridge', 'sdk'])
/** The host-file tools a locked Main Chat is refused with the host-ops reason. */
const HOST_EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
/** `gh` invoked anywhere in a shell command. */
const GH_COMMAND = /\bgh\s+/

/**
 * The deny reasons Main Chat sees while locked, by what it tried. Each is at most 95 characters,
 * so Claude Code's transcript shows it whole (a longer one is cut mid-tool-name).
 */
export const LOCKDOWN_MESSAGE = 'Blocked by cswarm-mod: use scout_repo for local repo facts, or propose_mission -> /approve.'
export const HOST_LOCKDOWN_MESSAGE = 'Blocked by cswarm-mod: use propose_mission -> /approve, or /swarm-mode unlocked for host ops.'
export const GH_LOCKDOWN_MESSAGE = 'Blocked by cswarm-mod: use mcp__cswarm-mod__gh_read (supports gh_user) for GitHub queries.'
export const UNLOCK_REFUSED_MESSAGE = 'Cannot unlock host tools while a swarm is actively running; wait for completion or /swarm-abort.'

/** The refusal for one tool a locked Main Chat may not use. */
function lockdownReason(tool: string, input: Record<string, unknown>): string {
  if (tool === 'Bash') return GH_COMMAND.test(String(input.command ?? '')) ? GH_LOCKDOWN_MESSAGE : HOST_LOCKDOWN_MESSAGE
  if (HOST_EDIT_TOOLS.has(tool)) return HOST_LOCKDOWN_MESSAGE
  return LOCKDOWN_MESSAGE
}

type Dollar = EngineInterface

/** The supervisor this load started: module state, since a reload ends the child anyway. */
type LiveRun = {
  token: Child
  missionId: string
  buffer: NdjsonLineBuffer
  terminalSeen: boolean
  launchedVia: 'command' | 'tool'
  plan: string | null
  planWaiters: ((plan: string | null) => void)[]
  stderrTail: string
}
let live: LiveRun | null = null

type CliOutcome = {
  exitCode: number
  json: Record<string, unknown> | null
  stderr: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const errorOf = (json: Record<string, unknown> | null): { code: string; message: string } => {
  const error = json?.error
  if (isRecord(error))
    return {
      code: String(error.code ?? 'CLI_ERROR'),
      message: String(error.message ?? ''),
    }
  if (typeof json?.code === 'string') return { code: json.code, message: String(json.message ?? '') }
  return {
    code: 'CLI_ERROR',
    message: 'the supervisor CLI gave no JSON answer',
  }
}

function newNonce(): string {
  return `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`
}

async function dispatch($: Dollar, action: SwarmUiAction): Promise<SwarmUiState> {
  const next = await update($, ui, current => reduceUiState(current, action))
  $.ui.status(formatStatusLine(next, (await read($, governance)).mode))
  return next
}

/** Sets /swarm-mode and redraws the status line (0 tokens). */
async function setGovernance($: Dollar, mode: GovernanceMode): Promise<void> {
  await update($, governance, () => ({ mode }))
  $.ui.status(formatStatusLine(await read($, ui), mode))
}

async function cwdOf($: Dollar): Promise<string> {
  const info = await read($, sessionInfo)
  if (info.cwd === '') throw new Error('cswarm-mod: the session has not started')
  return info.cwd
}

/** Runs the supervisor CLI once and reads its last JSON line. No model, no network of its own. */
async function cli($: Dollar, cwd: string, args: readonly string[], options: { stdin?: string; timeoutMs?: number } = {}): Promise<CliOutcome> {
  const ran = await $.process.run(['node', `${$.plugin.root}/${CLI_PATH}`, ...args], {
    cwd,
    timeoutMs: options.timeoutMs ?? CLI_TIMEOUT_MS,
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
  })
  const lines = ran.stdout.split('\n').filter(line => line.trim() !== '')
  let json: Record<string, unknown> | null = null
  const last = lines[lines.length - 1]
  if (last !== undefined) {
    const parsed = parseNdjsonLine(last)
    if (parsed.ok && isRecord(parsed.value)) json = parsed.value
  }
  return { exitCode: ran.exitCode, json, stderr: ran.stderr }
}

// ---------------------------------------------------------------------------------------------
// The supervisor: launch, event pump, exit, abort

async function launchSupervisor(
  $: Dollar,
  cwd: string,
  missionHash: string,
  via: LiveRun['launchedVia'],
): Promise<{ ok: true; run: LiveRun } | { ok: false; code: string; message: string }> {
  const before = await read($, ui)
  if (live !== null || isRunActive(before))
    return {
      ok: false,
      code: 'ALREADY_RUNNING',
      message: 'a swarm is already running in this session',
    }
  const check = await cli($, cwd, ['check-approval', '--repo', cwd, '--mission-hash', missionHash])
  if (check.exitCode !== 0 || check.json?.ok !== true) {
    const { code, message } = errorOf(check.json)
    // A proposal whose base moved, or that disk no longer holds, cannot be approved again as is.
    if (code === 'BASE_COMMIT_DRIFT' || code === 'MISSION_HASH_MISMATCH' || code === 'NO_PROPOSAL') await dispatch($, { type: 'PROPOSAL_INVALIDATED' })
    return { ok: false, code, message }
  }
  // A launch always re-locks Main Chat: host tools never run beside a swarm's merges.
  await update($, governance, () => ({ mode: 'locked' as GovernanceMode }))
  const state = await dispatch($, { type: 'LAUNCHED', missionHash })
  if (state.phase !== 'STARTING')
    return {
      ok: false,
      code: 'NOT_APPROVED',
      message: 'the proposal is not approved',
    }
  let opened: { token: Child; pid?: number }
  try {
    opened = await $.process.open({
      argv: ['node', `${$.plugin.root}/${CLI_PATH}`, 'run', '--repo', cwd, '--mission', `${cwd}/.swarm/proposed-mission.json`],
      cwd,
    })
  } catch (error) {
    const at = new Date(await $.clock.now()).toISOString()
    await dispatch($, {
      type: 'SUPERVISOR_EXITED',
      code: null,
      signal: null,
      at,
      terminalSeen: false,
      detail: `could not start: ${messageOf(error)}`,
    })
    return {
      ok: false,
      code: 'SUPERVISOR_START_FAILED',
      message: messageOf(error),
    }
  }
  const run: LiveRun = {
    token: opened.token,
    missionId: state.missionId ?? 'mission',
    buffer: new NdjsonLineBuffer(),
    terminalSeen: false,
    launchedVia: via,
    plan: null,
    planWaiters: [],
    stderrTail: '',
  }
  live = run
  await update($, control, current => ({
    ...current,
    terminalSeen: false,
    runningMissionId: run.missionId,
    fastTrackTurn: null,
  }))
  const placed = await $.ui
    .open({
      id: DASHBOARD_PANE_ID,
      title: `cswarm · ${run.missionId}`,
      closeOnEscape: true,
      placement: 'widget',
      // The same 72x22 as every command open (v0.1.16): the divider never shifts to 80 columns.
      ...PANE_OPEN_SIZE,
    })
    .catch(() => ({ isPlaced: false as const }))
  await dispatch($, { type: 'PANE_OPEN_RESULT', isPlaced: placed.isPlaced })
  $.clock.after(0, () => void pump($, run))
  return { ok: true, run }
}

function settlePlan(run: LiveRun, plan: string | null): void {
  if (plan !== null && run.plan === null) run.plan = plan
  const waiters = run.planWaiters.splice(0)
  for (const resolve of waiters) resolve(run.plan)
}

/** One read of the supervisor's output, then the next on a fresh timer (work that outlives a hook). */
async function pump($: Dollar, run: LiveRun): Promise<void> {
  if (live !== run) return
  let piece: Awaited<ReturnType<Dollar['process']['read']>>
  try {
    piece = await $.process.read({ token: run.token })
  } catch (error) {
    await onExit($, run, { code: null, signal: null }, `lost the supervisor's output: ${messageOf(error)}`)
    return
  }
  if ('exit' in piece) {
    for (const item of run.buffer.flush()) if (item.kind === 'line') await onLine($, run, item.line)
    await onExit($, run, piece.exit)
    return
  }
  if ('text' in piece) {
    if (piece.stream === 'stdout') {
      for (const item of run.buffer.push(piece.text)) if (item.kind === 'line') await onLine($, run, item.line)
    } else {
      run.stderrTail = `${run.stderrTail}${piece.text}`.slice(-STDERR_TAIL_CHARS)
    }
  }
  $.clock.after(0, () => void pump($, run))
}

async function onLine($: Dollar, run: LiveRun, line: string): Promise<void> {
  const parsed = parseNdjsonLine(line)
  if (!parsed.ok) return
  const checked = validateSwarmEvent(parsed.value)
  if (!checked.ok) return
  const event = checked.value
  const state = await dispatch($, { type: 'SWARM_EVENT', event })
  if (event.type === 'PROGRESS' && event.plan !== undefined && run.plan === null) {
    const plan = await readExecutionPlan($, event.plan, state.missionId)
    settlePlan(run, plan)
    // One clean line: $.ui.log draws newlines as U+FFFD and cuts at 2,000 chars. The plan stays on disk.
    if (run.launchedVia === 'command') $.ui.log(formatPlanReadyLine(event.plan, state.missionId))
  }
  if (event.type === 'WAVE_ROLLOVER' && state.paneMode !== 'OPEN') {
    $.ui.toast(`cswarm · wave ${event.from_wave} -> ${event.to_wave} of ${event.total_waves}: fresh orchestrator`, { place: 'bar', key: 'cswarm-wave', priority: 'low' })
  }
  if (event.type === 'DONE' || event.type === 'BLOCKED' || event.type === 'NEEDS_USER') {
    if (run.terminalSeen) return
    run.terminalSeen = true
    settlePlan(run, null)
    // An abort the person asked for is reported by the abort itself, not by a wake-up.
    if (event.type === 'BLOCKED' && (state.phase === 'ABORTING' || state.phase === 'ABORTED')) {
      await update($, control, current => ({
        ...current,
        terminalSeen: true,
      }))
      return
    }
    await wakeMainChat($, event, state)
  }
}

async function readExecutionPlan($: Dollar, plan: NonNullable<Extract<SwarmEvent, { type: 'PROGRESS' }>['plan']>, missionId: string | null): Promise<string> {
  try {
    const cwd = await cwdOf($)
    const text = await $.fs.read(`${cwd}/.swarm/execution-plan.md`)
    if (typeof text === 'string' && text.trim() !== '') return text
  } catch {
    // The plan event carries the waves themselves.
  }
  return formatPlanSummary(plan, missionId)
}

/** The one Main Chat wake-up a run sends: DONE, BLOCKED, NEEDS_USER, or a supervisor that died. */
async function wakeMainChat($: Dollar, event: Parameters<typeof formatWakePrompt>[0], state: SwarmUiState): Promise<void> {
  const nonce = newNonce()
  await update($, control, current => ({
    ...current,
    wakeNonce: nonce,
    terminalSeen: true,
  }))
  void $.prompt.submit({ text: formatWakePrompt(event, state, nonce) }).catch(() => undefined)
}

async function onExit($: Dollar, run: LiveRun, exit: { code: number | null; signal: string | null }, detail?: string): Promise<void> {
  if (live !== run) return
  live = null
  settlePlan(run, null)
  const at = new Date(await $.clock.now()).toISOString()
  const before = await read($, ui)
  const tail = run.stderrTail.trim().split('\n').slice(-3).join(' | ')
  const state = await dispatch($, {
    type: 'SUPERVISOR_EXITED',
    code: exit.code,
    signal: exit.signal,
    at,
    terminalSeen: run.terminalSeen,
    ...(detail !== undefined ? { detail } : tail !== '' ? { detail: tail } : {}),
  })
  await update($, control, current => ({
    ...current,
    runningMissionId: null,
  }))
  if (!run.terminalSeen && before.phase !== 'ABORTING' && state.phase === 'BLOCKED' && state.blocker?.code === 'SUPERVISOR_UNEXPECTED_EXIT') {
    run.terminalSeen = true
    await wakeMainChat($, { type: 'SUPERVISOR_UNEXPECTED_EXIT', reason: state.blocker.reason }, state)
  }
}

/** /swarm-abort and the pane's confirmed Abort: stop the process group, then let the CLI clean up. */
async function abortSwarm($: Dollar, via: 'command' | 'pane'): Promise<string> {
  const state = await read($, ui)
  if (via === 'command') {
    if (!isAbortable(state) && live === null) return 'nothing to abort.'
    await dispatch($, { type: 'ABORT_COMMAND' })
  }
  const run = live
  if (run !== null) {
    await $.process.signal({ token: run.token, signal: 'SIGTERM', to: 'group' }).catch(() => undefined)
  }
  let summary = ''
  try {
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['abort', '--repo', cwd, '--json'])
    if (isRecord(out.json) && out.json.ok !== false) {
      const diffs = Array.isArray(out.json.partial_diffs) ? out.json.partial_diffs.map(String) : []
      summary = `board ${String(out.json.status ?? '?')}${diffs.length > 0 ? ` · partial diffs: ${diffs.join(', ')}` : ''}`
    } else {
      const { code, message } = errorOf(out.json)
      summary = code === 'NO_BOARD' ? 'no board' : `${code}: ${message}`
    }
  } catch (error) {
    summary = `abort CLI failed: ${messageOf(error)}`
  }
  // With a live child, ABORTED follows its exit; with none, nothing else will finish it.
  if (run === null)
    await dispatch($, {
      type: 'ABORT_COMPLETED',
      at: new Date(await $.clock.now()).toISOString(),
    })
  return `abort sent (${summary}). /swarm-tokens shows the final ledger.`
}

/** The UI phase a board on disk reads as, for a zero-token snapshot of a run this session did not watch. */
function phaseOfBoard(status: BoardState['status']): SwarmPhase {
  switch (status) {
    case 'DONE':
      return 'DONE'
    case 'ABORTED':
    case 'ABORTING':
      return 'ABORTED'
    case 'BLOCKED':
    case 'FAILED':
      return 'BLOCKED'
    case 'NEEDS_USER':
      return 'NEEDS_USER'
    case 'PROPOSED':
    case 'APPROVED':
      return 'STARTING'
    case 'REVIEWING':
      return 'REVIEWING'
    case 'WAVE_ROLLOVER':
      return 'WAVE_ROLLOVER'
    default:
      return 'RUNNING'
  }
}

type DiskRun = { state: SwarmUiState; header: string }

/**
 * While the session is IDLE: the board on disk, or else the newest archived one, as a UI state
 * (`status --json`, 0 model tokens). Null when there is neither, or it does not validate.
 */
async function diskRun($: Dollar, idle: SwarmUiState): Promise<DiskRun | null> {
  const cwd = await cwdOf($)
  const out = await cli($, cwd, ['status', '--repo', cwd, '--json']).catch(() => null)
  const json = out?.json ?? null
  if (json === null) return null
  const archived = isRecord(json.lastArchivedBoard) ? json.lastArchivedBoard : null
  const raw = json.hasBoard === true ? json.board : archived?.board
  const board = raw === undefined ? null : validateBoardState(raw)
  if (board === null || !board.ok) return null
  const hydrated = hydrateFromBoard({ ...initialUiState(idle.isInteractive), paneMode: idle.paneMode }, board.value)
  const state: SwarmUiState = { ...hydrated, phase: phaseOfBoard(board.value.status), attention: board.value.escalation?.reason ?? null }
  const where = json.hasBoard === true ? '.swarm/board.json' : String(archived?.archiveDir ?? '.swarm/archive')
  return { state, header: `last run ${board.value.mission.mission_id} · board ${board.value.status} · from ${where} (read from disk, 0 tokens)` }
}

async function openDashboard($: Dollar, tab: 'PROGRESS' | 'TOKENS'): Promise<SwarmUiState> {
  await dispatch($, { type: 'TAB_SELECTED', tab })
  // The dock is a third of the terminal by default; ask for a readable block and Esc to hide it.
  const placed = await $.ui
    .open({ id: DASHBOARD_PANE_ID, title: 'cswarm', closeOnEscape: true, ...PANE_OPEN_SIZE })
    .catch(() => ({ isPlaced: false as const }))
  return dispatch($, { type: 'PANE_OPEN_RESULT', isPlaced: placed.isPlaced })
}

/**
 * /swarm-status and /swarm-tokens (0 model tokens). Interactive sessions open the dashboard pane
 * even while IDLE, after loading the finished or archived run from disk when there is one; the
 * reply is a one-line confirmation. Without a placed pane the full text is the answer.
 */
async function dashboardCommand(
  $: Dollar,
  tab: 'PROGRESS' | 'TOKENS',
  label: string,
  format: (state: SwarmUiState) => string,
): Promise<{ text: string; isTextDisplayOnly: true }> {
  const before = await read($, ui)
  const isIdle = before.phase === 'IDLE' && before.pendingApproval === null && before.agentLedger.length === 0
  const disk = isIdle && live === null ? await diskRun($, before) : null
  const header = disk === null ? '' : `${disk.header}\n\n`
  const textOf = (state: SwarmUiState) => `${header}${format(state)}`

  if (!before.isInteractive) {
    await dispatch($, { type: 'TAB_SELECTED', tab })
    const after = await dispatch($, { type: 'PANE_OPEN_RESULT', isPlaced: false })
    return { text: textOf(disk?.state ?? after), isTextDisplayOnly: true as const }
  }
  let after = await openDashboard($, tab)
  // Only a placed pane shows the past run; an unplaced one is answered as text and the session stays IDLE.
  if (disk !== null && after.paneMode === 'OPEN') after = await dispatch($, { type: 'DISK_RUN_LOADED', state: disk.state })
  return after.paneMode === 'OPEN'
    ? { text: `dashboard open (${label}).`, isTextDisplayOnly: true as const }
    : { text: textOf(disk === null ? after : { ...disk.state, paneMode: after.paneMode, activeTab: after.activeTab }), isTextDisplayOnly: true as const }
}

// ---------------------------------------------------------------------------------------------
// Tool and command specs

const REPO_PATH_DESCRIPTION = "Repo-relative POSIX file paths ONLY (e.g. 'todo.mjs' or 'src/index.ts') — do NOT use leading '/' absolute paths or globs."

const SCOUT_TOOL = {
  description:
    'Ask the read-only cswarm scout (Haiku 5.5, <=40k context, up to 8 turns) one focused question about local repository files and git history ONLY (no internet, GitHub API or shell). Returns JSON {answer, relevant_files, existing_patterns, unknowns} as text (<=900 tokens). Main Chat cannot read files itself: use this for local code/architecture facts; use gh_read for GitHub issues, milestones and PRs.',
  inputSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        minLength: 1,
        description: 'One specific question about the repo (e.g. "Which files define the todo CLI and how are todos stored?").',
      },
      hints: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        description: `Optional repo-relative paths or symbol names to start from. ${REPO_PATH_DESCRIPTION}`,
      },
    },
    required: ['question'],
    additionalProperties: false,
  },
  isDeferred: false,
  isReadOnly: true,
} as const

const GH_READ_TOOL = {
  description:
    'Run a strictly read-only GitHub CLI (`gh`) query at $0 token cost: issue list/view/status, pr list/view/status/checks/diff, run list/view (--log-failed, --job), workflow list/view, release list/view, repo view, ruleset list/view/check, project list/view/field-list/item-list, label list, cache list, variable list/get, secret list, search issues/prs/commits/code/repos, status, `api` REST GET endpoints (with --jq), or `api graphql -f query=...` read-only queries (Projects v2, sub-issues, review threads). If CLAUDE.md specifies a GitHub account (e.g. `gh auth token --user <name>`), pass gh_user: "<name>" instead of shell $(). Pass repo "owner/name" for another repository.',
  inputSchema: {
    type: 'object',
    properties: {
      args: {
        type: 'array',
        minItems: 1,
        maxItems: 64,
        items: { type: 'string' },
        description: 'gh arguments without "gh", e.g. ["issue", "list", "--milestone", "Milestone 26", "--json", "number,title,labels"].',
      },
      gh_user: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$', description: 'Optional GitHub login whose gh token to use (multi-account setups).' },
      repo: { type: 'string', description: 'Optional "owner/name"; default: the repo of the upstream/origin git remote (SSH host aliases understood).' },
    },
    required: ['args'],
    additionalProperties: false,
  },
  isDeferred: false,
  isReadOnly: true,
} as const

const NON_EMPTY_STRING = { type: 'string', minLength: 1 } as const

/** The MissionPacket, field by field, as validate-mission's gate checks it. */
const MISSION_SCHEMA = {
  type: 'object',
  description: 'The full MissionPacket. Every outcome question must already be answered (open_questions: []).',
  properties: {
    mission_id: {
      type: 'string',
      pattern: '^[a-z0-9]+(-[a-z0-9]+)*$',
      maxLength: 64,
      description: 'Mission slug: lowercase letters, digits, single hyphens (e.g. "todo-priority-flag").',
    },
    goal: { type: 'string', minLength: 1, description: "The user's goal in one or two specific sentences." },
    scope: {
      type: 'array',
      minItems: 1,
      items: NON_EMPTY_STRING,
      description: REPO_PATH_DESCRIPTION,
    },
    non_goals: {
      type: 'array',
      minItems: 1,
      items: NON_EMPTY_STRING,
      description: 'What this mission will deliberately NOT do (at least one).',
    },
    constraints: {
      type: 'array',
      items: NON_EMPTY_STRING,
      description: 'Hard constraints (e.g. "No new dependencies"); [] when there are none.',
    },
    acceptance: {
      type: 'array',
      items: NON_EMPTY_STRING,
      description: "Optional acceptance criteria; omitted or [] defaults to the must_be_true assertions.",
    },
    open_questions: {
      type: 'array',
      items: { type: 'string' },
      description: 'Must be [] to propose: ask the user with AskUserQuestion first.',
    },
    outcome_anchor: {
      type: 'object',
      description: 'The outcome the swarm is audited against. An object, never an array.',
      properties: {
        final_outcome_summary: {
          type: 'string',
          minLength: 15,
          description: 'What is true for the user when the mission is done, specifically (>= 15 characters).',
        },
        must_be_true: {
          type: 'array',
          minItems: 1,
          description: 'Observable outcomes that must hold, ids OC-1, OC-2, ...',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', pattern: '^OC-[A-Za-z0-9][A-Za-z0-9_-]*$', description: 'e.g. "OC-1"' },
              assertion: { type: 'string', minLength: 1, description: 'A specific, checkable statement.' },
            },
            required: ['id', 'assertion'],
            additionalProperties: false,
          },
        },
        must_not_break: {
          type: 'array',
          minItems: 1,
          description: 'Invariants that must keep holding, ids INV-1, INV-2, ...',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', pattern: '^INV-[A-Za-z0-9][A-Za-z0-9_-]*$', description: 'e.g. "INV-1"' },
              invariant: { type: 'string', minLength: 1, description: 'A specific behavior that must not change.' },
            },
            required: ['id', 'invariant'],
            additionalProperties: false,
          },
        },
        proof_contract: {
          type: 'array',
          minItems: 1,
          description: 'How each outcome is proven, ids PR-1, PR-2, ...',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', pattern: '^PR-[A-Za-z0-9][A-Za-z0-9_-]*$', description: 'e.g. "PR-1"' },
              type: { type: 'string', enum: ['automated_test', 'build', 'live_dev_proof', 'manual_check'] },
              cmd: { type: 'string', description: 'The command that proves it, run at the repo root (may be "" only for manual_check).' },
              expected: { type: 'string', minLength: 1, description: 'What a passing run shows.' },
            },
            required: ['id', 'type', 'cmd', 'expected'],
            additionalProperties: false,
          },
        },
        anchor_hash: {
          type: 'string',
          pattern: '^[0-9a-f]{64}$',
          description: 'Optional: leave it out. The supervisor computes the canonical sha256 itself.',
        },
      },
      required: ['final_outcome_summary', 'must_be_true', 'must_not_break', 'proof_contract'],
      additionalProperties: false,
    },
    merge_cmd: { type: 'string', minLength: 1, description: 'Optional command the user runs to merge the result.' },
    fast_track_slash_swarm: { type: 'boolean', description: 'Optional: true only when the goal came from /swarm in this same turn.' },
    verification_mode: { type: 'string', enum: ['standard', 'disabled'], description: 'Optional, default "standard". "disabled" only when the user wrote "no verification" in the goal or a constraint.' },
  },
  required: ['mission_id', 'goal', 'scope', 'non_goals', 'constraints', 'open_questions', 'outcome_anchor'],
  additionalProperties: false,
} as const

const PROPOSE_TOOL = {
  description:
    'Validate a cswarm MissionPacket and show the user its Mission & Outcome Brief (Markdown, with mission_hash and anchor_hash). outcome_anchor is an object with OC-/INV-/PR- items; scope holds repo-relative paths; anchor_hash and acceptance are filled in by the supervisor. Then STOP and wait: the user approves with /approve or an unambiguous reply.',
  inputSchema: {
    type: 'object',
    properties: { mission: MISSION_SCHEMA },
    required: ['mission'],
    additionalProperties: false,
  },
  isDeferred: false,
  isReadOnly: true,
} as const

const DISPATCH_TOOL = {
  description:
    'Launch the approved mission (the mission_hash propose_mission returned). Refused unless the user approved that exact proposal in a later turn (or via /swarm fast track) and nothing else runs. Returns the execution plan as Markdown.',
  inputSchema: {
    type: 'object',
    properties: {
      mission_hash: {
        type: 'string',
        pattern: '^[0-9a-f]{64}$',
        description: 'The full 64-hex sha256 mission_hash from propose_mission.',
      },
    },
    required: ['mission_hash'],
    additionalProperties: false,
  },
  isDeferred: false,
  runsCode: true,
} as const

/**
 * What a cswarm-mod tool answers. Core checks a hook's `result` against the registered tool's
 * output (`string | ContentBlock[]`), so every answer, an error included, is one string.
 */
type ToolAnswer = { result: string; isError?: undefined } | { isError: true; result: string }

const toolOk = (text: string): ToolAnswer => ({ result: text })

/** An error the model can act on: a headline, then one bullet per problem. */
function toolError(headline: string, details: readonly string[] = []): ToolAnswer {
  const bullets = details.map(line => `- ${line.replace(/\s*\n\s*/g, ' ')}`)
  return { isError: true, result: [`cswarm-mod · ${headline}`, ...bullets].join('\n') }
}

/**
 * A custom tool's body, never throwing: whatever it throws becomes a string error here, so the
 * answer is a string even where the engine would hand the failure to another hook's `.catch`.
 */
async function answering(tool: string, nothing: string, body: () => Promise<ToolAnswer>): Promise<ToolAnswer> {
  try {
    return await body()
  } catch (error) {
    return toolError(`${tool} failed: CSWARM_MOD_ERROR`, [messageOf(error), `${nothing} (fail-closed).`])
  }
}

// ---------------------------------------------------------------------------------------------
// register

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const surface = e.surface === 'terminal' || e.surface === 'desktop' || e.surface === 'vscode' || e.surface === 'mobile' ? e.surface : null
    await update($, sessionInfo, () => ({
      cwd: e.cwd,
      surface,
      isInteractive: e.isInteractive,
    }))
    // Every session starts locked: /swarm-mode unlocked is the person's, per session.
    await update($, governance, () => ({ mode: 'locked' as GovernanceMode }))
    await $.tool.register({ name: 'scout_repo', ...SCOUT_TOOL }).catch(() => undefined)
    await $.tool.register({ name: 'gh_read', ...GH_READ_TOOL }).catch(() => undefined)
    await $.tool.register({ name: 'propose_mission', ...PROPOSE_TOOL }).catch(() => undefined)
    await $.tool.register({ name: 'dispatch_swarm', ...DISPATCH_TOOL }).catch(() => undefined)
    await $.command
      .register({
        name: 'approve',
        description: 'Approve the proposed cswarm mission and launch it (0 tokens).',
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'swarm-status',
        description: 'Show the cswarm dashboard (progress).',
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'swarm-tokens',
        description: 'Show the cswarm token ledger.',
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'swarm-abort',
        description: 'Abort the running cswarm swarm now.',
        immediate: true,
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'swarm-reset',
        description: 'Archive a finished or orphaned cswarm run and return to idle (0 tokens).',
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'swarm-doctor',
        description: 'Check the cswarm install and this repo offline (0 tokens).',
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'swarm-mode',
        description: 'Lock or unlock Main Chat host tools: locked | unlocked | status (0 tokens).',
        argumentHint: '[locked | unlocked | status]',
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'swarm',
        description: 'Fast-track a goal through cswarm triage.',
        argumentHint: '<goal>',
      })
      .catch(() => undefined)

    let state = await dispatch($, {
      type: 'SESSION_STARTED',
      isInteractive: e.isInteractive,
    })
    if (live === null && !isRunActive(state)) {
      const out = await cli($, e.cwd, ['status', '--repo', e.cwd, '--json']).catch(() => null)
      const status = out?.json ?? null
      const board = status !== null && status.isOrphaned === true ? validateBoardState(status.board) : null
      if (board !== null && board.ok) {
        state = await dispatch($, {
          type: 'ORPHAN_DETECTED',
          missionId: board.value.mission.mission_id,
          board: board.value,
          detail: 'the supervisor of this run is gone: /swarm-abort cleans up',
        })
      } else if (state.phase === 'ORPHAN_RECOVERY' || state.phase === 'STARTING') {
        state = await dispatch($, { type: 'RESET' })
      }
    }
    if (!isRunActive(state) && state.phase !== 'ORPHAN_RECOVERY' && state.pendingApproval === null) $.ui.status(undefined)
    return result
  }).catch(($, e, next) => next(e))

  // A /clear keeps the swarm running; leaving the session stops it at once.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, ui, current => reduceUiState(current, { type: 'PROPOSAL_INVALIDATED' }))
    } else if ((e.reason === 'prompt_input_exit' || e.reason === 'logout' || e.reason === 'unload') && live !== null) {
      await $.process.signal({ token: live.token, signal: 'SIGTERM', to: 'group' }).catch(() => undefined)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Main Chat lockdown: an allow-list while locked, so a tool this build adds later is denied too.
  // /swarm-mode unlocked opens the host tools; the person-only commands stay person-only either way.
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const input = e as unknown as Record<string, unknown>
    const mode = (await read($, governance)).mode
    if (tool.startsWith(WORKER_TOOL_PREFIX)) return { deny: LOCKDOWN_MESSAGE }
    if (e.agentId !== undefined && mode === 'locked')
      return {
        deny: LOCKDOWN_MESSAGE,
      }
    if (tool.startsWith(TOOL_PREFIX)) return next(e)
    // A third-party MCP server the person installed (ai-memory, playwright, linear, sentry, ...).
    if (tool.startsWith('mcp__')) return next(e)
    if (mode === 'locked' && !MAIN_CHAT_TOOLS.has(tool)) return { deny: lockdownReason(tool, input) }
    if (tool === 'Skill') {
      const name = String(input.skill ?? input.command ?? '')
        .replace(/^\//, '')
        .replace(/^cswarm-mod:/, '')
      if (PERSON_ONLY_COMMANDS.has(name))
        return {
          deny: `cswarm-mod: /${name} is the user's to run; Claude may not run it.`,
        }
    }
    return next(e)
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    // Our own tools answer strings, even here; any other tool is refused.
    if (String(e.tool).startsWith(TOOL_PREFIX)) return toolError(`${String(e.tool).slice(TOOL_PREFIX.length)} failed: CSWARM_MOD_ERROR`, ['the cswarm-mod guard failed (fail-closed); nothing ran.'])
    return { deny: 'cswarm-mod guard error (fail-closed)' }
  })

  on('tool.call', { tool: 'mcp__cswarm-mod__scout_repo' }, ($, e) => answering('scout_repo', 'nothing was scouted', async () => {
    const input = e as unknown as Record<string, unknown>
    const question = typeof input.question === 'string' ? input.question.trim() : ''
    if (question === '') return toolError('scout_repo refused: INVALID_QUESTION', ['`question` must be a non-empty string: one specific question about the repo.'])
    const hints = Array.isArray(input.hints) ? input.hints.filter((hint): hint is string => typeof hint === 'string') : []
    const cwd = await cwdOf($)
    $.ui.notice(e.tool_use_id, 'cswarm · scouting the repo with Haiku 5.5 (read-only, <=40k cap)')
    await update($, ui, current => reduceUiState(current, { type: 'SCOUT_STARTED' }))
    $.ui.status(SCOUTING_STATUS)
    let out: CliOutcome | null = null
    let failure: string | null = null
    try {
      out = await cli($, cwd, ['scout', '--repo', cwd, '--question', question, ...(hints.length > 0 ? ['--hints-json', JSON.stringify(hints)] : [])], {
        timeoutMs: SCOUT_TIMEOUT_MS,
      })
    } catch (error) {
      failure = messageOf(error)
    }
    const entry = out?.json !== null && out?.json !== undefined ? validateAgentTokenLedgerEntry(out.json.ledgerEntry) : null
    await dispatch(
      $,
      entry !== null && entry.ok
        ? {
            type: 'SCOUT_FINISHED',
            entry: entry.value as AgentTokenLedgerEntry,
          }
        : { type: 'SCOUT_FINISHED' },
    )
    if (failure !== null || out === null) return toolError('scout_repo failed: SCOUT_FAILED', [failure ?? 'the supervisor CLI gave no output'])
    const report = validateScoutReport(out.json?.report)
    if (out.json?.ok !== true || !report.ok) {
      const error = out.json?.ok === false && typeof out.json.code === 'string' ? { code: out.json.code, message: String(out.json.message ?? '') } : errorOf(out.json)
      const details = [`${error.code}: ${error.message || 'no message'}`]
      if (out.json?.ok === true && !report.ok) details.push(...report.errors.map(problem => `scout report ${problem}`))
      const tail = out.stderr.trim().split('\n').slice(-2).join(' | ')
      if (tail !== '') details.push(`stderr: ${tail.slice(-400)}`)
      return toolError('scout_repo failed', details)
    }
    return toolOk(JSON.stringify(report.value, null, 2))
  })).catch(() => toolError('scout_repo failed: CSWARM_MOD_ERROR', ['the cswarm-mod hook failed (fail-closed); nothing was scouted.']))

  // $0, read-only GitHub: refused here before any process when the request is not read-only.
  on('tool.call', { tool: 'mcp__cswarm-mod__gh_read' }, ($, e) => answering('gh_read', 'nothing was queried', async () => {
    const input = e as unknown as Record<string, unknown>
    const check = checkGhReadRequest(input.args, input.gh_user, input.repo)
    if (!check.ok) return toolError(`gh_read refused: ${check.code}`, [check.message])
    const cwd = await cwdOf($)
    const out = await cli(
      $,
      cwd,
      [
        'gh-read',
        '--repo',
        cwd,
        '--args-json',
        JSON.stringify(input.args),
        ...(check.ghUser === undefined ? [] : ['--gh-user', check.ghUser]),
        ...(check.repo === undefined ? [] : ['--gh-repo', check.repo]),
      ],
      { timeoutMs: GH_READ_TIMEOUT_MS },
    )
    const json = out.json
    if (json?.ok === true) {
      const output = typeof json.output === 'string' ? json.output : ''
      return toolOk(output === '' ? '(gh printed nothing)' : output)
    }
    const code = typeof json?.code === 'string' ? json.code : errorOf(json).code
    const message = typeof json?.message === 'string' ? json.message : errorOf(json).message
    const extra = [json?.output, json?.hint].filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    return { isError: true, result: [`cswarm-mod · gh_read failed: ${code}`, `- ${message.replace(/\s*\n\s*/g, ' ')}`, ...extra].join('\n') }
  })).catch(() => toolError('gh_read failed: CSWARM_MOD_ERROR', ['the cswarm-mod hook failed (fail-closed); nothing was queried.']))

  on('tool.call', { tool: 'mcp__cswarm-mod__propose_mission' }, ($, e) => answering('propose_mission', 'nothing was proposed', async () => {
    const state = await read($, ui)
    if (live !== null || isRunActive(state)) {
      return toolError('propose_mission refused: ALREADY_RUNNING', [`swarm ${state.missionId ?? ''} is ${state.phase}; propose after it ends or after /swarm-abort.`])
    }
    const mission = (e as unknown as Record<string, unknown>).mission
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['validate-mission', '--repo', cwd, '--stdin'], { stdin: JSON.stringify(mission ?? null) })
    const json = out.json
    if (json === null || json.ok !== true) {
      const errors = Array.isArray(json?.errors) && json.errors.length > 0 ? json.errors.map(String) : [`${errorOf(json).code}: ${errorOf(json).message}`]
      return toolError('propose_mission refused: the MissionPacket is invalid. Fix every item below and call propose_mission again.', errors)
    }
    // The supervisor answers with the mission as it locked it (scope relativized, anchor_hash and
    // acceptance filled in); an older CLI answers without it.
    const packet = validateMissionForProposal(json.mission !== undefined ? json.mission : mission)
    if (!packet.ok) return toolError('propose_mission refused: the MissionPacket is invalid.', packet.errors)
    const facts = {
      mission_hash: String(json.mission_hash),
      anchor_hash: String(json.anchor_hash),
      base_branch: String(json.base_branch),
      base_commit: String(json.base_commit),
    }
    const ctrl = await read($, control)
    const fastTrack = packet.value.fast_track_slash_swarm === true && ctrl.fastTrackTurn !== null && ctrl.fastTrackTurn === ctrl.userTurn
    const anchor = packet.value.outcome_anchor
    await dispatch($, {
      type: 'MISSION_PROPOSED',
      missionId: packet.value.mission_id,
      anchorHash: facts.anchor_hash,
      missionHash: facts.mission_hash,
      baseCommit: facts.base_commit,
      proposedTurn: ctrl.userTurn,
      anchorTotals: {
        oc: anchor.must_be_true.length,
        inv: anchor.must_not_break.length,
        pr: anchor.proof_contract.length,
      },
      fastTrack,
    })
    if (fastTrack)
      await update($, control, current => ({
        ...current,
        fastTrackTurn: null,
      }))
    return toolOk(`${formatMissionBrief(packet.value, facts, fastTrack)}\n\nmission_hash: \`${facts.mission_hash}\`\nanchor_hash: \`${facts.anchor_hash}\``)
  })).catch(() => toolError('propose_mission failed: CSWARM_MOD_ERROR', ['the cswarm-mod hook failed (fail-closed); nothing was proposed.']))

  on('tool.call', { tool: 'mcp__cswarm-mod__dispatch_swarm' }, ($, e) => answering('dispatch_swarm', 'nothing was launched', async () => {
    const hash = (e as unknown as Record<string, unknown>).mission_hash
    const state = await read($, ui)
    const refuse = (code: string, detail: string) => toolError(`dispatch_swarm refused: ${code}`, [detail])
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return refuse('INVALID_MISSION_HASH', 'dispatch_swarm needs the full 64-hex mission_hash propose_mission returned.')
    if (live !== null || isRunActive(state)) return refuse('ALREADY_RUNNING', `a swarm is ${state.phase}; one swarm at a time.`)
    const pending = state.pendingApproval
    if (pending === null) return refuse('NO_PROPOSAL', 'no proposal awaits approval. Call propose_mission first.')
    if (pending.missionHash !== hash) return refuse('MISSION_HASH_MISMATCH', 'that hash is not the proposal awaiting approval.')
    if (pending.status === 'STALE_ON_EDIT') return refuse('STALE_ON_EDIT', 'the user modified the proposal; apply the edit and call propose_mission again.')
    if (pending.status !== 'APPROVED') return refuse('NOT_APPROVED', 'wait for the user to /approve or reply with an unambiguous approval in a later turn.')
    const cwd = await cwdOf($)
    const launched = await launchSupervisor($, cwd, hash, 'tool')
    if (!launched.ok) return refuse(launched.code, launched.message)
    const run = launched.run
    const plan = await new Promise<string | null>(resolve => {
      if (run.plan !== null || live !== run) return resolve(run.plan)
      run.planWaiters.push(resolve)
      $.clock.after(PLAN_WAIT_MS, () => resolve(run.plan))
    })
    const after = await read($, ui)
    return toolOk(
      plan !== null
        ? `cswarm launched mission ${run.missionId}. The user sees progress in the dashboard; you are woken once when it ends.\n\n${plan}`
        : `cswarm launched mission ${run.missionId}; no execution plan yet (phase ${after.phase}${after.attention === null ? '' : `: ${after.attention}`}). You are woken once when it ends.`,
    )
  })).catch(() => toolError('dispatch_swarm failed: CSWARM_MOD_ERROR', ['the cswarm-mod guard failed (fail-closed); nothing was launched.']))

  // Commands: answered here at 0 tokens; the person runs them, the model cannot (see Skill above).
  on('command.run', { command: 'approve' }, async $ => {
    const state = await read($, ui)
    const pending = state.pendingApproval
    if (live !== null || isRunActive(state))
      return {
        text: `a swarm is already ${state.phase}.`,
        isTextDisplayOnly: true as const,
      }
    if (pending === null)
      return {
        text: 'no mission awaits approval.',
        isTextDisplayOnly: true as const,
      }
    if (pending.status === 'STALE_ON_EDIT')
      return {
        text: `proposal ${pending.missionId} is stale after your edit; ask Claude to re-propose it.`,
        isTextDisplayOnly: true as const,
      }
    if (pending.status === 'PENDING_APPROVAL')
      await dispatch($, {
        type: 'APPROVED_BY_COMMAND',
        missionHash: pending.missionHash,
      })
    const launched = await launchSupervisor($, await cwdOf($), pending.missionHash, 'command')
    if (!launched.ok)
      return {
        text: `not launched: ${launched.code}: ${launched.message}`,
        isTextDisplayOnly: true as const,
      }
    return {
      text: `approved and launched ${launched.run.missionId}. The execution plan is logged when ready; /swarm-status shows progress.`,
      isTextDisplayOnly: true as const,
    }
  }).catch(() => ({
    text: '/approve failed (nothing launched).',
    isTextDisplayOnly: true as const,
  }))

  on('command.run', { command: 'swarm-status' }, async $ => dashboardCommand($, 'PROGRESS', 'Progress', formatProgressSnapshot)).catch(() => ({
    text: 'status unavailable.',
    isTextDisplayOnly: true as const,
  }))

  on('command.run', { command: 'swarm-tokens' }, async $ => dashboardCommand($, 'TOKENS', 'Token Ledger', formatTokenLedgerReport)).catch(() => ({
    text: 'token ledger unavailable.',
    isTextDisplayOnly: true as const,
  }))

  on('command.run', { command: 'swarm-abort' }, async $ => ({
    text: await abortSwarm($, 'command'),
    isTextDisplayOnly: true as const,
  })).catch(() => ({
    text: 'abort failed; run `node dist/supervisor-cli.mjs abort --repo .` by hand.',
    isTextDisplayOnly: true as const,
  }))

  // Archives a finished (or orphaned) run so the next mission starts clean; never touches a live one.
  on('command.run', { command: 'swarm-reset' }, async $ => {
    const state = await read($, ui)
    if (live !== null || isRunActive(state))
      return {
        text: `a swarm is ${state.phase}; /swarm-abort it first (nothing was reset).`,
        isTextDisplayOnly: true as const,
      }
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['reset', '--repo', cwd, '--json'])
    const json = out.json
    if (out.exitCode !== 0 || json === null || json.ok !== true) {
      const { code, message } = errorOf(json)
      return { text: `not reset: ${code}: ${message}`, isTextDisplayOnly: true as const }
    }
    await dispatch($, { type: 'RESET' })
    if (json.archived !== true) return { text: 'reset: no board on disk; the dashboard is idle.', isTextDisplayOnly: true as const }
    const diffs = Array.isArray(json.partial_diffs) ? json.partial_diffs.map(String) : []
    return {
      text: `reset: ${String(json.mission_id)} (${String(json.status)}${json.orphaned === true ? ', orphaned run ended' : ''}) archived to ${String(json.archive_dir)}; branch ${String(json.staging_branch)} kept${diffs.length > 0 ? ` · partial diffs: ${diffs.join(', ')}` : ''}. Idle.`,
      isTextDisplayOnly: true as const,
    }
  }).catch(() => ({
    text: '/swarm-reset failed (nothing was reset).',
    isTextDisplayOnly: true as const,
  }))

  // $0, offline: dist freshness, node, git, versions, policy, and this repo's .swarm/ state. PASS is
  // one line; WARN / FAIL list every issue (wrapped at 88 columns by the CLI) and raise a bar toast
  // marked ⚠ / ✗, and a FAIL exits 1 when the command is a headless run's whole prompt.
  on('command.run', { command: 'swarm-doctor' }, async $ => {
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['doctor', '--repo', cwd, '--json'])
    const line = out.json === null ? '' : String(out.json.line ?? '')
    if (line === '') {
      const { code, message } = errorOf(out.json)
      return { text: `doctor failed: ${code}: ${message}`, isTextDisplayOnly: true as const }
    }
    const status = String(out.json?.status ?? '')
    if (status === 'WARN' || status === 'FAIL') {
      const issues = /· (\d+) issues?$/.exec(line.split('\n')[0] ?? '')?.[1] ?? String(Math.max(1, line.split('\n').filter(item => /^ {2}[⚠✗] /.test(item)).length))
      $.ui.toast(`${status === 'FAIL' ? '✗' : '⚠'} Doctor ${status}: ${issues} issue${issues === '1' ? '' : 's'} (see /swarm-doctor output)`, { place: 'bar', key: 'cswarm-doctor', priority: 'medium' })
      return { text: line, isTextDisplayOnly: true as const, ...(status === 'FAIL' ? { exitCode: 1 } : {}) }
    }
    $.ui.toast(undefined, { place: 'bar', key: 'cswarm-doctor' })
    return { text: line, isTextDisplayOnly: true as const }
  }).catch(() => ({
    text: '/swarm-doctor failed; run `node dist/supervisor-cli.mjs doctor` by hand.',
    isTextDisplayOnly: true as const,
  }))

  // /swarm-mode (0 tokens, person-only): locked by default; unlocked opens Main Chat's host tools
  // for delivery steps after a run (live-stack checks, gh pr create, merge scripts), never during one.
  on('command.run', { command: 'swarm-mode' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const mode = (await read($, governance)).mode
    const statusText = (now: GovernanceMode) =>
      now === 'unlocked'
        ? 'swarm-mode: UNLOCKED · Main Chat host tools are on (Bash, Read, Edit, ...). /swarm-mode locked, /approve or /swarm re-locks.'
        : 'swarm-mode: locked · Main Chat triages, scouts and reads GitHub; host tools are off. /swarm-mode unlocked opens them while no swarm runs.'
    if (arg === '' || arg === 'status') return { text: statusText(mode), isTextDisplayOnly: true as const }
    if (arg === 'locked' || arg === 'lock') {
      await setGovernance($, 'locked')
      return { text: statusText('locked'), isTextDisplayOnly: true as const }
    }
    if (arg === 'unlocked' || arg === 'unlock') {
      const state = await read($, ui)
      if (live !== null || isRunActive(state) || state.pendingApproval?.status === 'APPROVED') return { text: UNLOCK_REFUSED_MESSAGE, isTextDisplayOnly: true as const }
      await setGovernance($, 'unlocked')
      return { text: statusText('unlocked'), isTextDisplayOnly: true as const }
    }
    return { text: 'usage: /swarm-mode [locked | unlocked | status]', isTextDisplayOnly: true as const }
  }).catch(() => ({
    text: '/swarm-mode failed (mode unchanged).',
    isTextDisplayOnly: true as const,
  }))

  on('command.run', { command: 'swarm' }, async ($, e) => {
    const goal = e.args.trim()
    if (goal === '') return { text: 'usage: /swarm <goal>', isTextDisplayOnly: true as const }
    const state = await read($, ui)
    if (live !== null || isRunActive(state))
      return {
        text: `a swarm is already ${state.phase}; wait for it or /swarm-abort.`,
        isTextDisplayOnly: true as const,
      }
    await update($, governance, () => ({ mode: 'locked' as GovernanceMode }))
    await dispatch($, { type: 'PROPOSAL_INVALIDATED' })
    // The goal is the person's next turn, counted here (the prompt.submit hook skips the Mod's own
    // prompts); a proposal made in that turn may launch at once. Submitted once this hook has
    // returned: a command hook may not wait on the turn it holds.
    $.clock.after(0, () => {
      void update($, control, current => ({ ...current, userTurn: current.userTurn + 1, fastTrackTurn: current.userTurn + 1 }))
        .then(() => $.prompt.submit({ text: `Fast track (cswarm /swarm): ${goal}`, asUser: true }))
        .catch(error => $.ui.log(`cswarm · /swarm could not submit the goal: ${messageOf(error)}`, { to: 'debug' }))
    })
    return {
      text: 'fast track armed for this goal.',
      isTextDisplayOnly: true as const,
    }
  }).catch(() => ({
    text: '/swarm failed.',
    isTextDisplayOnly: true as const,
  }))

  // Counts the person's turns, answers a pending proposal by its words alone, adds the routing hint.
  on('prompt.submit', async ($, e, next) => {
    const ctrl: SwarmControl = await read($, control)
    if (ctrl.wakeNonce !== null && e.text.includes(`[cswarm wake-up ${ctrl.wakeNonce}]`)) {
      await update($, control, current => ({ ...current, wakeNonce: null }))
      return next(e)
    }
    if (e.command !== undefined || e.isMeta === true) return next(e)
    // Fail closed: a prompt with no origin, or any plugin's (this Mod's own /swarm goal is counted
    // where it is submitted), never counts as the person's.
    const origin = e.origin as typeof e.origin | undefined
    const isPerson = origin !== undefined && PERSON_ORIGINS.has(origin.kind)
    if (!isPerson) return next(e)
    const turn = ctrl.userTurn + 1
    await update($, control, current => ({
      ...current,
      userTurn: turn,
      fastTrackTurn: current.fastTrackTurn !== null && current.fastTrackTurn < turn ? null : current.fastTrackTurn,
    }))
    const before = await read($, ui)
    const verdict = before.pendingApproval?.status === 'PENDING_APPROVAL' ? classifyApprovalReply(e.text) : 'INVALIDATE_ON_EDIT'
    const state = await dispatch($, { type: 'USER_MESSAGE', verdict, turn })
    return next({
      ...e,
      context: [...(e.context ?? []), formatRoutingHint(state, (await read($, governance)).mode)],
    })
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: 'cswarm-dashboard' }, async ($, e) => {
    const state = await read($, ui)
    const mode = (await read($, governance)).mode
    const act = (action: SwarmUiAction) => update($, ui, current => reduceUiState(current, action))

    return renderDashboard(
      $.ui.resolve(e),
      state,
      e.props.bodyColumns,
      {
        selectTab: tab => act({ type: 'TAB_SELECTED', tab }),
        toggleWave: waveNumber => act({ type: 'WAVE_TOGGLED', waveNumber }),
        // The plugin's own close is not heard by its ui.close hook: record the hide here.
        hide: async () => {
          await act({ type: 'PANE_CLOSED', origin: 'plugin' })
          await $.ui.close({ id: DASHBOARD_PANE_ID })
        },
        pressAbort: async () => {
          const atMs = await $.clock.now()
          const next = await act({ type: 'ABORT_PRESSED', atMs })
          $.ui.status(formatStatusLine(next, mode))
          if (next.phase === 'ABORTING') {
            await abortSwarm($, 'pane')
          } else if (next.confirmingAbort) {
            $.clock.after(ABORT_LATCH_MS, () => {
              void update($, ui, current =>
                reduceUiState(current, {
                  type: 'ABORT_EXPIRED',
                  armedAtMs: atMs,
                }),
              ).then(after => $.ui.status(formatStatusLine(after, mode)))
            })
          }
        },
      },
      e.props.placement,
      e.props.scroll?.bodyRows,
      mode,
    )
  })

  // Any close (Esc, the close mark, Hide, an unload) only hides the pane; the run goes on.
  on('ui.close', async ($, e, next) => {
    if (e.id === DASHBOARD_PANE_ID) {
      await update($, ui, current => reduceUiState(current, { type: 'PANE_CLOSED', origin: e.origin.kind }))
    }
    return next(e)
  }).catch(($, e, next) => next(e))
}
