import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { FLAT_CHECK_MAX, FLAT_GOAL_MAX, flatMissionToPacket, isFlatMissionInput } from '../shared/flat-mission'
import { formatGhReadAnswer, ghArgsOf } from '../shared/gh-format'
import { ENV_VERIFIED_MAX, PREFLIGHT_MAX_FILES, formatPreflightRefusal, preflightPlanOf, preflightText } from '../shared/preflight'
import type { PreflightCode, PreflightFailure } from '../shared/preflight'
import { checkGhReadRequest } from '../shared/gh-policy'
import { WORKER_CAPABILITIES } from '../shared/task-audit'
import { TOOL_TITLES, cswarmToolOf, toolRowSummary } from '../shared/tool-row'
import { MOD_DEBUG_BATCH_LINES_MAX, MOD_DEBUG_KINDS, flatDebugText } from '../shared/mod-debug'
import type { ModDebugBatch, ModDebugKind } from '../shared/mod-debug'
import { parseNdjsonLine } from '../shared/ndjson'
import { thrownText } from '../shared/safe-json'
import { FORCE_RESET_HINT, UNREADABLE_STORE_CODES } from '../shared/errors'
import { validateAgentTokenLedgerEntry, validateBoardState, validateMissionForProposal, validateScoutReport, validateSwarmEvent } from '../shared/schemas'
import type { AgentTokenLedgerEntry, BoardState, SwarmEvent } from '../shared/schemas'
import { heldAbortHint, heldBoardOfPhase, isResumable, isStatus, isStoppedBoard, isStoppedPhase, isTerminal } from '../shared/status'
import {
  ABORT_KILL_AFTER_MS,
  ABORT_LATCH_MS,
  PANE_OPEN_SIZE,
  SCOUTING_STATUS,
  SUPERVISOR_HEARTBEAT_MS,
  SUPERVISOR_STALE_MS,
  ROUTING_POLICY,
  ROUTING_POLICY_BLOCK,
  classifyApprovalReply,
  formatPlanReadyLine,
  formatPlanSummary,
  formatProgressSnapshot,
  formatProposalStaged,
  formatRoutingHint,
  formatScoutAnswer,
  formatStatusLine,
  formatSwarmModeText,
  formatTokenLedgerReport,
  formatWakePrompt,
  hydrateFromBoard,
  initialControl,
  initialUiState,
  canRerun,
  isAbortable,
  isRunActive,
  parseGovernanceMode,
  planPreviewOf,
  reduceUiState,
  wrapLine,
} from '../shared/ui-state'
import type { GovernanceMode, SwarmUiAction, SwarmUiState } from '../shared/ui-state'
import type { SwarmControl, SwarmGovernance, SwarmPhase, SwarmSessionInfo } from '../types'
import { DASHBOARD_PANE_ID, renderDashboard } from './pane-view'
import { renderToolRow } from './tool-row-view'

// Bump a shape when its value's type changes: a value an older version stored reads as initial.
const ui = atom({ plugin: 'cswarm-mod', key: 'ui' } as const, initialUiState(), { shape: 'ui-5' })
const sessionInfo = atom({ plugin: 'cswarm-mod', key: 'session' } as const, { cwd: '', surface: null, isInteractive: false } as SwarmSessionInfo, { shape: 'session-1' })
const control = atom({ plugin: 'cswarm-mod', key: 'control' } as const, initialControl(), { shape: 'control-1' })
/** v0.1.16 /swarm-mode: auto (every session's start), strict or off. */
const governance = atom({ plugin: 'cswarm-mod', key: 'governance' } as const, { mode: 'auto' } as SwarmGovernance, { shape: 'governance-2' })

const TOOL_PREFIX = 'mcp__cswarm-mod__'
const CLI_PATH = 'dist/supervisor-cli.mjs'
const CLI_TIMEOUT_MS = 60_000
const SCOUT_TIMEOUT_MS = 600_000
const GH_READ_TIMEOUT_MS = 90_000
/** How long dispatch_swarm waits for the plan before answering without it. */
const PLAN_WAIT_MS = 15 * 60_000
/** #82: how often a followed run's events are read (`events --since`, 0 model tokens). */
const FOLLOW_POLL_MS = 1_000
/** #83: how often the watchdog looks at the run on screen (the UI atom; the CLI only once a heartbeat is late). */
const WATCHDOG_MS = 1_000
/**
 * #83: how old the last heartbeat read may be before the watchdog asks the CLI. A beat is read up
 * to one poll after it is written and judged up to one tick late, so the threshold is two heartbeats
 * less both: a supervisor killed at any moment is checked within SUPERVISOR_STALE_MS of its death
 * (plus the status call). A live one beats every 5 s and is read within 6 s, under the 8 s threshold.
 */
const HEARTBEAT_LATE_MS = SUPERVISOR_STALE_MS - FOLLOW_POLL_MS - WATCHDOG_MS
/**
 * #83: checks in a row that could not confirm either way (a failed or error-shaped `status`) before
 * the run is ended anyway, one check per heartbeat period: about a minute. A live supervisor can
 * miss heartbeats for long inside a synchronous git or spawn call, so one bad answer never ends it.
 */
const UNCONFIRMED_CHECKS_MAX = 12

/**
 * The tools a strict Main Chat keeps (besides every cswarm-mod tool and every third-party MCP
 * server's tools): it triages, asks and looks things up, and never reads, edits, runs or
 * delegates on the host. The swarm workers' cswarm-tools are never callable from Main Chat.
 */
const MAIN_CHAT_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'Skill', 'ToolSearch', 'WebFetch', 'WebSearch', 'TodoWrite', 'TodoRead', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])
/** The swarm workers' in-process tools: never callable from Main Chat, in any mode. */
const WORKER_TOOL_PREFIX = 'mcp__cswarm-tools__'
/** Slash commands only the person may run: the model may not reach them through the Skill tool. */
const PERSON_ONLY_COMMANDS: ReadonlySet<string> = new Set(['approve', 'swarm', 'swarm-abort', 'swarm-doctor', 'swarm-mode', 'swarm-reset', 'swarm-status', 'swarm-tokens', 'swarm-verify'])
/** The `/swarm-verify` subcommands (the CLI's `verify <sub>`, and `lints` -> `mine-lints`); anything else gets the usage line. */
const VERIFY_SUBCOMMANDS: ReadonlySet<string> = new Set(['status', 'cover', 'run', 'mutate', 'lints'])
const PERSON_ORIGINS: ReadonlySet<string> = new Set(['composer', 'bridge', 'sdk'])
/** The host-file tools a strict Main Chat is refused with the host-ops reason. */
const HOST_EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
/** What waits in Main Chat (every mode) while a swarm launches or runs: edits, shell and subagents. */
// v0.1.18: Monitor runs a shell command, PowerShell is a shell and Workflow spawns subagents, so they wait too.
/** v0.1.18: tools that run a shell command from `command` (Monitor's until-loop is one). */
const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'Monitor'])
const RUNNING_BLOCKED_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Bash', 'PowerShell', 'Monitor', 'Agent', 'Task', 'Workflow'])
/** `gh` invoked anywhere in a shell command. */
const GH_COMMAND = /\bgh\s+/
/** v0.1.16: a shell command that enters a swarm worktree (`cd .swarm/wt/_staging`, `cd ./.swarm`). */
export const SWARM_CD = /\bcd\s+[^\n;|&]*\.swarm(\/|\b)/
/** v0.1.16: a `git commit` aimed at a swarm branch or worktree (`git -C .swarm/...`, `swarm/<id>`). */
export const SWARM_GIT_COMMIT = /\bgit\b[^\n;|&]*\bcommit\b/
const SWARM_REF = /(?:^|[\s'"=:./])(?:\.swarm\/|swarm\/[a-z0-9])/

/**
 * The deny reasons Main Chat sees (v0.1.16), by mode and what it tried. Each is at most 90
 * characters, so Claude Code's transcript shows it whole, and none carries a plugin prefix.
 */
export const RUNNING_MESSAGE = 'Swarm is running in the background. Wait for completion or run /swarm-abort first.'
export const LOCKDOWN_MESSAGE = 'Strict mode: ask scout_repo for repo facts, or run /swarm-mode auto.'
export const HOST_LOCKDOWN_MESSAGE = 'Strict mode: stage the change with propose_mission, or run /swarm-mode auto.'
export const GH_LOCKDOWN_MESSAGE = 'Strict mode: use gh_read for GitHub queries, or run /swarm-mode auto.'
export const WORKER_TOOL_MESSAGE = 'Swarm worker tools run only inside the swarm.'
/** v0.1.16: Main Chat may not work inside `.swarm/` or commit onto `swarm/` after a failed run. */
export const SWARM_DIR_MESSAGE = 'Failed swarm: inspect from repo root (git diff swarm/<id>) or run /swarm-reset.'
/** v0.1.16 audit: Main Chat may not hand-edit (Edit/Write/NotebookEdit) a FAILED / BLOCKED mission's files (auto and strict); Bash is advised only. */
export const BLOCKED_SCOPE_MESSAGE = 'Blocked mission file: run /swarm-reset, then re-dispatch; or /swarm-mode off to edit.'

/** `path` resolved lexically to lowercase absolute segments (case-insensitive file systems): `\` is `/`, `//` and `.` vanish, `..` pops (clamped at the root). */
function absoluteParts(cwd: string, path: string): string[] {
  const flat = path.replace(/\\/g, '/')
  const parts: string[] = []
  for (const part of (flat.startsWith('/') ? flat : `${cwd.replace(/\\/g, '/')}/${flat}`).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part.toLowerCase())
  }
  return parts
}

/**
 * `path` (absolute, or relative to `cwd`) as a canonical repo path under `cwd`, or null when it lies
 * outside. Pure string work (no fs): `..`, `.`, `//` and `\` spellings all reduce to one form.
 */
export function repoPathOf(cwd: string, path: string): string | null {
  const root = absoluteParts('/', cwd)
  const full = absoluteParts(cwd, path)
  if (full.length < root.length || root.some((part, index) => full[index] !== part)) return null
  return full.slice(root.length).join('/')
}

/** True when `file` (a repo path) is a scope entry or lies under one; an entry of `.` covers the repo. */
export function inMissionScope(file: string, scope: readonly string[]): boolean {
  return scope.some(entry => {
    const clean = repoPathOf('/r', entry)
    if (clean === null) return false
    return clean === '' || file === clean || file.startsWith(`${clean}/`)
  })
}

/** True when the repo path `file` is `entry` or lies under it, or is a parent directory of it (not the root itself). */
function touches(file: string, entry: string): boolean {
  return file !== '' && (file === entry || file.startsWith(`${entry}/`) || entry.startsWith(`${file}/`))
}

/** Longest mission id the Bash advisory quotes (the engine writes slug ids of at most 64). */
export const ADVISORY_MISSION_ID_MAX = 64

/**
 * v0.1.16 (W1-C r3 F4): the board's mission id as the advisory may quote it. The board is a file a
 * hand edit can change: line breaks and other control characters go, and the id is cut to 64
 * characters, so the id can never push out the /swarm-reset guidance or add a line of its own.
 */
export function advisoryMissionId(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim().slice(0, ADVISORY_MISSION_ID_MAX)
}

/** Longest advisory a Bash call to a blocked mission's files carries. */
export const BASH_ADVICE_MAX = 300

/**
 * v0.1.16 audit: Bash is advised, not blocked (a lexical deny-list cannot be honest). When the
 * command text names a scope path, a parent directory of one, or the mission's `swarm/<id>`
 * branch, the one-line reminder to add; otherwise undefined. Pure string work, never a deny.
 */
export function bashAdvice(command: string, blocked: BlockedMission): string | undefined {
  const scope = blocked.scope.map(entry => repoPathOf('/r', entry)).filter((entry): entry is string => entry !== null)
  const named = blocked.missionId !== '' && command.includes(`swarm/${blocked.missionId}`)
  const mentions = named || command.split(/[\s"'`;|&<>=,()]+/).some(word => {
    const file = word === '' ? null : repoPathOf(blocked.cwd, word)
    return file !== null && scope.some(entry => entry !== '' && touches(file, entry))
  })
  if (!mentions) return undefined
  const id = advisoryMissionId(blocked.missionId)
  const label = id === '' ? 'The mission' : `Mission ${id}`
  return `cswarm: ${label} is ${blocked.status}; its files take a verified re-dispatch, never hand edits. Run /swarm-reset (or the user: /swarm-mode off) first.`.slice(0, BASH_ADVICE_MAX)
}

/**
 * True for a Main Chat shell command that enters `.swarm/` or commits onto a swarm branch or
 * worktree: after a FAILED / BLOCKED run that would bypass verification on the preserved commits.
 */
export function isSwarmBypassCommand(command: string): boolean {
  if (SWARM_CD.test(command)) return true
  return SWARM_GIT_COMMIT.test(command) && (SWARM_REF.test(command) || /\bgit\s+-C\s+\S*\.swarm/.test(command))
}

/** The refusal for one tool a strict Main Chat may not use. */
function lockdownReason(tool: string, input: Record<string, unknown>): string {
  if (tool === 'Bash') return GH_COMMAND.test(String(input.command ?? '')) ? GH_LOCKDOWN_MESSAGE : HOST_LOCKDOWN_MESSAGE
  if (HOST_EDIT_TOOLS.has(tool)) return HOST_LOCKDOWN_MESSAGE
  return LOCKDOWN_MESSAGE
}

type Dollar = EngineInterface

/**
 * #82 (design §3.10): the detached supervisor this session follows, launched here or found running
 * at session start. Not a child: it outlives the session, and its events are read from the run
 * stream (`supervisor-cli events --since <cursor>`), never from a pipe.
 */
type LiveRun = {
  missionId: string
  /** The last run-stream seq taken in. */
  cursor: number
  terminalSeen: boolean
  launchedVia: 'command' | 'tool' | 'reattach'
  plan: string | null
  planWaiters: ((plan: string | null) => void)[]
  /** #81: events the intake dropped (not a valid event, unreadable in the log, or their handling threw). */
  dropped: number
  /** Consecutive failed reads of the run stream: only the first of a streak is recorded. */
  failedReads: number
  /** #83: the Mod's clock when the run last showed life: its launch, a heartbeat read, or a pid check. */
  aliveAtMs: number
  /** #83: the last run-stream read error (null after a good read), named if the run ends unheard. */
  readError: string | null
}
let live: LiveRun | null = null
/**
 * #84 (audit F4): set synchronously, before the first await of a launch, and held until it settles;
 * a second approve that lands meanwhile is refused instead of starting a second supervisor.
 */
let launching = false

/**
 * v0.1.18: a run whose supervisor outlived the session that started it (a restart; the supervisor
 * survives EPIPE). It is not our child: board.json is polled until the supervisor is gone, then the
 * event it saved (.swarm/terminal-event.json) wakes Main Chat as a watched run would.
 */
type AttachedRun = { missionId: string; runId: string | null; cancel: () => void }
let attached: AttachedRun | null = null
/** How often a reattached session reads the board (`status --json`, 0 model tokens). */
const REATTACH_POLL_MS = 5_000
/** gh_read's account for this session: the last gh_user given, reused when a call omits it. */
let stickyGhUser: string | undefined

type CliOutcome = {
  exitCode: number
  json: Record<string, unknown> | null
  stderr: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const messageOf = thrownText
/** /swarm-reset's reply lines fit 88 columns (as /swarm-doctor's), under the 90-column deny-reason limit. */
export const RESET_TEXT_WIDTH = 88
/** #83: /swarm-reset while an abort is still stopping its supervisor (it ends within ABORT_KILL_AFTER_MS). */
export const RESET_ABORTING_TEXT = `Aborting: the supervisor gets SIGKILL within ${ABORT_KILL_AFTER_MS / 1000} s. Nothing was reset; retry then`
/** #207: the way out of an unreadable store, as its own line that fits the pane (PANE_TEXT_WIDTH). */
export const RESET_FORCE_HINT = '/swarm-reset --force moves it to .swarm/quarantine/'

/**
 * /swarm-reset's refusal. An unreadable store (UNREADABLE_STORE_CODES: a store whose board log
 * cannot be replayed either, #208) names `/swarm-reset --force` in place of the CLI's own
 * `reset --force` wording; any other refusal reads as the CLI gave it.
 */
function resetRefusalText(code: string, message: string, force: boolean): string {
  if (force || !UNREADABLE_STORE_CODES.has(code)) return `Not reset: ${code}: ${message}`
  // The CLI writes `<headline>. FORCE_RESET_HINT`, validator details (if any) after it: cut that exact sentence once.
  const cut = `. ${FORCE_RESET_HINT}`
  const at = message.indexOf(cut)
  const cause = (at < 0 ? message : `${message.slice(0, at)}${message.slice(at + cut.length)}`).trim()
  const lines = wrapLine(`Not reset: ${code}: ${cause}`, RESET_TEXT_WIDTH - 2, 3, true)
  return [lines[0] ?? '', ...lines.slice(1).map(line => `  ${line}`), `  ${RESET_FORCE_HINT}`].join('\n')
}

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
  // Set only while background work runs; cleared the moment it ends or waits for the person.
  $.ui.status(formatStatusLine(next))
  return next
}

/** A swarm is launching or running: Main Chat's edits, shell and subagents wait for it. */
async function isSwarmBusy($: Dollar): Promise<boolean> {
  const state = await read($, ui)
  const busy = launching || live !== null || isRunActive(state) || state.pendingApproval?.status === 'APPROVED'
  // #83 (audit F8): the hold is never the UI atom's word alone: the watchdog checks the supervisor.
  if (busy) armWatchdog($)
  return busy
}

/** v0.1.16: a FAILED / BLOCKED / ABORTED / NEEDS_USER run is on screen or its board is still unarchived. */
async function hasStoppedBoard($: Dollar): Promise<boolean> {
  const state = await read($, ui)
  if (isStoppedPhase(state.phase)) return true
  try {
    const text = await $.fs.read(`${await cwdOf($)}/.swarm/board.json`)
    const board = JSON.parse(text) as { status?: unknown }
    return isStatus('board', board.status) && isStoppedBoard(board.status)
  } catch (error) {
    recordUnlessMissing($, 'the board is unreadable', error)
    return false
  }
}

/** A FAILED / BLOCKED board /swarm-reset has not archived: its mission, status and the files it owns. */
type BlockedMission = { cwd: string; missionId: string; status: string; scope: string[] }

/**
 * v0.1.16 audit: the unarchived FAILED / BLOCKED mission on disk, if any. Its scope is
 * mission.scope plus every task-packet edit target; a board that cannot be read is no mission.
 */
async function blockedMissionOf($: Dollar): Promise<BlockedMission | null> {
  let cwd: string
  let board: { status?: unknown; mission?: { mission_id?: unknown; scope?: unknown } }
  try {
    cwd = await cwdOf($)
    board = JSON.parse(await $.fs.read(`${cwd}/.swarm/board.json`)) as typeof board
  } catch (error) {
    recordUnlessMissing($, 'the board is unreadable', error)
    return null
  }
  if (!isStatus('board', board.status) || !isResumable('board', board.status)) return null
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
  const scope = strings(board.mission?.scope)
  // Unverified read by design: hooks hold no receipt key, and these targets only widen a deny on
  // host edits; they never admit a worker (the P0-2 choke-point spec allows this one line).
  try {
    const packets = (JSON.parse(await $.fs.read(`${cwd}/.swarm/task-packets.json`)) as { packets?: unknown }).packets
    if (Array.isArray(packets)) for (const packet of packets) scope.push(...strings((packet as { edit_targets?: unknown } | null)?.edit_targets))
  } catch (error) {
    // No packets (the run stopped before planning): the mission scope alone.
    recordUnlessMissing($, 'the task packets are unreadable', error)
  }
  // #226: the previous generation's packets, kept until the board write lands. A kill between the
  // two leaves the current file a generation ahead of the board; its targets stay denied too.
  try {
    const kept = (JSON.parse(await $.fs.read(`${cwd}/.swarm/task-packets.prev.json`)) as { packets?: unknown }).packets
    if (Array.isArray(kept)) for (const packet of kept) scope.push(...strings((packet as { edit_targets?: unknown } | null)?.edit_targets))
  } catch (error) {
    // No kept pair (no re-plan yet): the current packets alone.
    recordUnlessMissing($, 'the kept task packets are unreadable', error)
  }
  return { cwd, missionId: String(board.mission?.mission_id ?? ''), status: board.status, scope }
}

/** True when a host edit tool (either path field) targets a file of the unarchived FAILED / BLOCKED mission. */
async function editsBlockedScope($: Dollar, tool: string, input: Record<string, unknown>): Promise<boolean> {
  if (!HOST_EDIT_TOOLS.has(tool)) return false
  const targets = [input.file_path, input.notebook_path].filter((item): item is string => typeof item === 'string' && item !== '')
  if (targets.length === 0) return false
  const blocked = await blockedMissionOf($)
  if (blocked === null) return false
  return targets.some(target => {
    const file = repoPathOf(blocked.cwd, target)
    return file !== null && inMissionScope(file, blocked.scope)
  })
}

/**
 * The session's directory: the one session.start stored, else the host's own answer. `/clear`
 * starts a fresh session store without a new session.start (v0.1.16 live finding), so the tools
 * read `$.session.cwd()` and store it again instead of failing closed.
 */
async function cwdOf($: Dollar): Promise<string> {
  const info = await read($, sessionInfo)
  if (info.cwd !== '') return info.cwd
  const cwd = await $.session.cwd().catch(() => '')
  if (cwd === '') throw new Error('cswarm-mod: the session has not started')
  await update($, sessionInfo, current => ({ ...current, cwd }))
  return cwd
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
// The supervisor: launch, follow (#82), exit, abort

type LaunchOutcome = { ok: true; run: LiveRun } | { ok: false; code: string; message: string }

/** One launch at a time (#84): the latch is taken before any await and released when the launch settles. */
async function launchSupervisor($: Dollar, cwd: string, missionHash: string | null, via: LiveRun['launchedVia']): Promise<LaunchOutcome> {
  // Refused before touching state: the launch under way still holds the approval it is using.
  if (launching) return { ok: false, code: 'ALREADY_RUNNING', message: 'a swarm is already launching in this session' }
  launching = true
  try {
    return await launchLatched($, cwd, missionHash, via)
  } finally {
    launching = false
  }
}

async function launchLatched($: Dollar, cwd: string, missionHash: string | null, via: LiveRun['launchedVia']): Promise<LaunchOutcome> {
  const before = await read($, ui)
  if (live !== null || isRunActive(before))
    return {
      ok: false,
      code: 'ALREADY_RUNNING',
      message: 'a swarm is already running in this session',
    }
  // v0.1.17 re-run (missionHash null): no proposal to check; the engine refuses a run it may not re-run.
  if (missionHash !== null) {
    // A CLI that throws (a timeout) is a refusal like any other: it must not leave the approval standing.
    const check = await cli($, cwd, ['check-approval', '--repo', cwd, '--mission-hash', missionHash]).catch((error: unknown): CliOutcome => ({ exitCode: 1, json: { ok: false, code: 'CLI_ERROR', message: messageOf(error) }, stderr: '' }))
    if (check.exitCode !== 0 || check.json?.ok !== true) {
      const { code, message } = errorOf(check.json)
      // A proposal whose base moved, or that disk no longer holds, cannot be approved again as is.
      if (code === 'BASE_COMMIT_DRIFT' || code === 'MISSION_HASH_MISMATCH' || code === 'NO_PROPOSAL') await dispatch($, { type: 'PROPOSAL_INVALIDATED' })
      // #84 (audit F7): any other refusal (ORPHANED_RUN, BOARD_EXISTS, a timeout) clears the approval too.
      await dispatch($, { type: 'LAUNCH_REFUSED', missionHash })
      return { ok: false, code, message }
    }
  }
  // No mode change: while the run is live the tool.call guard holds edits, shell and subagents in every mode.
  const state = await dispatch($, missionHash === null ? { type: 'RERUN_LAUNCHED' } : { type: 'LAUNCHED', missionHash })
  if (state.phase !== 'STARTING')
    return {
      ok: false,
      code: 'NOT_APPROVED',
      message: 'the proposal is not approved',
    }
  // #82: `run --detach` starts the supervisor in its own session and answers at once; its events are
  // followed through the run stream, so neither a session exit nor an unread pipe can stop it.
  const argv = ['run', '--repo', cwd, ...(missionHash === null ? ['--rerun-failed'] : ['--mission', `${cwd}/.swarm/proposed-mission.json`, '--approved-hash', missionHash]), '--detach']
  const started = await cli($, cwd, argv).catch((error: unknown): CliOutcome => ({ exitCode: 1, json: { ok: false, error: { code: 'SUPERVISOR_START_FAILED', message: messageOf(error) } }, stderr: '' }))
  const since = started.json?.since
  if (started.exitCode !== 0 || started.json?.ok !== true || typeof since !== 'number' || !Number.isSafeInteger(since)) {
    const { code, message } = errorOf(started.json)
    const at = new Date(await $.clock.now()).toISOString()
    await dispatch($, {
      type: 'SUPERVISOR_EXITED',
      code: null,
      signal: null,
      at,
      terminalSeen: false,
      detail: `could not start: ${code}: ${message}`,
    })
    return {
      ok: false,
      code: code === 'CLI_ERROR' ? 'SUPERVISOR_START_FAILED' : code,
      message,
    }
  }
  const run: LiveRun = {
    missionId: state.missionId ?? 'mission',
    cursor: since,
    terminalSeen: false,
    launchedVia: via,
    plan: null,
    planWaiters: [],
    dropped: 0,
    failedReads: 0,
    aliveAtMs: await $.clock.now(),
    readError: null,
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
      title: `Swarm · ${run.missionId}`,
      closeOnEscape: true,
      placement: 'widget',
      // The same 72x22 as every command open (v0.1.16): the divider never shifts to 80 columns.
      ...PANE_OPEN_SIZE,
    })
    .catch(error => (swallow($, 'mod_error', 'the dashboard did not open')(error), { isPlaced: false as const }))
  await dispatch($, { type: 'PANE_OPEN_RESULT', isPlaced: placed.isPlaced })
  scheduleFollow($, run, 0)
  armWatchdog($)
  return { ok: true, run }
}

function settlePlan(run: LiveRun, plan: string | null): void {
  if (plan !== null && run.plan === null) run.plan = plan
  const waiters = run.planWaiters.splice(0)
  for (const resolve of waiters) resolve(run.plan)
}

/** The next read of the run stream, on a fresh timer (work that outlives a hook). */
function scheduleFollow($: Dollar, run: LiveRun, ms: number): void {
  $.clock.after(ms, () => void follow($, run).catch(swallow($, 'mod_error', 'intake: the follow failed')))
}

/** One line to the Mod debug log, never to the transcript; a failure to log is never fatal. */
function debugLog($: Dollar, text: string): void {
  try {
    void Promise.resolve($.ui.log(flatDebugText(text), { to: 'debug' })).catch(() => undefined)
  } catch {
    // Logging is best effort: a failure here is the one error that is neither counted nor logged.
  }
}

/**
 * #103: the swallowed errors not yet sent to `supervisor-cli mod-log`: their counts (always exact)
 * and at most MOD_DEBUG_BATCH_LINES_MAX of their lines. One batch is in flight at a time.
 */
let modDebugPending: ModDebugBatch = { counts: {}, lines: [] }
let modDebugDraining = false

/**
 * #103 (audit F36): every error the Mod swallows comes here. It is logged to the host's debug log at
 * once and counted, then sent (batched, on a fresh timer) to the bounded `.swarm/mod-debug.json`
 * that /swarm-doctor reads. It never throws.
 */
function recordSwallowed($: Dollar, kind: ModDebugKind, text: string): void {
  const line = flatDebugText(text)
  debugLog($, line)
  modDebugPending.counts[kind] = (modDebugPending.counts[kind] ?? 0) + 1
  if (modDebugPending.lines.length < MOD_DEBUG_BATCH_LINES_MAX) modDebugPending.lines.push({ kind, text: line })
  if (modDebugDraining) return
  modDebugDraining = true
  try {
    $.clock.after(0, () => void drainModDebug($))
  } catch (error) {
    modDebugDraining = false
    debugLog($, `cswarm · mod-log could not be scheduled: ${messageOf(error)}`)
  }
}

/** `$.fs.read` rejects ` failed: ENOENT` for a missing file: an absent file is a normal state, not an error to count. */
function recordUnlessMissing($: Dollar, where: string, error: unknown, kind: ModDebugKind = 'mod_error'): void {
  if (!/\bENOENT$/.test(messageOf(error))) recordSwallowed($, kind, `cswarm · ${where}: ${messageOf(error)}`)
}

/** A `.catch` that records what it swallows: `promise.catch(swallow($, 'mod_error', 'where'))`. */
function swallow($: Dollar, kind: ModDebugKind, where: string): (error: unknown) => undefined {
  return error => {
    recordSwallowed($, kind, `cswarm · ${where}: ${messageOf(error)}`)
    return undefined
  }
}

/** A hook's `.catch`: the failure it hands on (`next.error`) is recorded first. */
function recordHookFailure($: Dollar, hook: string, failure: { kind: string; message?: string } | undefined): void {
  recordSwallowed($, 'mod_error', `cswarm · the ${hook} hook failed (${failure?.kind ?? 'throw'}): ${failure?.message ?? 'no message'}`)
}

/** Sends the pending batches, one at a time, until none is left. A failed send is only debug-logged (never re-counted). */
async function drainModDebug($: Dollar): Promise<void> {
  try {
    while (MOD_DEBUG_KINDS.some(kind => (modDebugPending.counts[kind] ?? 0) > 0)) {
      const batch = modDebugPending
      modDebugPending = { counts: {}, lines: [] }
      try {
        const cwd = await cwdOf($)
        const out = await cli($, cwd, ['mod-log', '--repo', cwd, '--entries-json', JSON.stringify(batch)])
        if (out.exitCode !== 0 || out.json?.ok !== true) {
          const { code, message } = errorOf(out.json)
          debugLog($, `cswarm · mod-log refused: ${code}: ${message}`)
        }
      } catch (error) {
        debugLog($, `cswarm · mod-log failed: ${messageOf(error)}`)
      }
    }
  } finally {
    modDebugDraining = false
  }
}

/**
 * #81 (design §3.10): one run-stream item through the intake. An item that is not a valid event,
 * or whose handling throws, is counted and logged as a drop; it never stops the follow.
 */
async function intake($: Dollar, run: LiveRun, item: unknown): Promise<void> {
  const seq = isRecord(item) && typeof item.seq === 'number' && Number.isSafeInteger(item.seq) ? item.seq : null
  let why: string | null
  if (seq === null || !isRecord(item)) why = 'an item with no seq'
  else if (seq <= run.cursor) why = null
  else {
    try {
      why = await onEvent($, run, item.event)
    } catch (error) {
      why = `event ${seq} handling threw: ${messageOf(error)}`
    }
  }
  if (seq !== null && seq > run.cursor) run.cursor = seq
  if (why !== null) recordDrop($, run, why)
}

function recordDrop($: Dollar, run: LiveRun, why: string): void {
  run.dropped += 1
  recordSwallowed($, 'dropped_event', `cswarm · intake dropped event ${run.dropped} (${run.missionId}): ${why}`)
}

/**
 * #82: one read of the run stream (`events --since <cursor>`), then the next on a fresh timer,
 * whatever the events did. A supervisor judged gone before the read has written its last event,
 * so its run ends once that page is taken in. #83: a page holding a heartbeat is the run's sign
 * of life; a read that fails is left to the watchdog, which checks the pid once heartbeats stop.
 */
async function follow($: Dollar, run: LiveRun): Promise<void> {
  if (live !== run) return
  let next = FOLLOW_POLL_MS
  try {
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['events', '--repo', cwd, '--since', String(run.cursor)])
    const page = out.json
    if (out.exitCode !== 0 || page?.ok !== true || !Array.isArray(page.events)) {
      const { code, message } = errorOf(page)
      throw new Error(`events refused: ${code}: ${message}`)
    }
    run.failedReads = 0
    run.readError = null
    if (typeof page.heartbeats === 'number' && page.heartbeats > 0) run.aliveAtMs = await $.clock.now()
    for (const item of page.events) await intake($, run, item)
    const skipped = typeof page.skipped === 'number' && Number.isSafeInteger(page.skipped) ? page.skipped : 0
    for (let i = 0; i < skipped; i++) recordDrop($, run, 'a record the run stream could not read')
    if (typeof page.last_seq === 'number' && Number.isSafeInteger(page.last_seq) && page.last_seq > run.cursor) run.cursor = page.last_seq
    if (page.more === true) next = 0
    else if (page.alive === false) {
      await onExit($, run, { code: null, signal: null }, typeof page.log_tail === 'string' && page.log_tail !== '' ? page.log_tail : undefined)
      return
    }
  } catch (error) {
    // A stream that cannot be read never ends the run by itself: the watchdog ends it only once no
    // heartbeat came for two periods and the supervisor's pid and start ticks name no live process.
    run.failedReads += 1
    run.readError = messageOf(error)
    if (run.failedReads === 1) recordSwallowed($, 'mod_error', `cswarm · follow: the run stream read failed: ${messageOf(error)}`)
  } finally {
    if (live === run) scheduleFollow($, run, next)
  }
}

// ---------------------------------------------------------------------------------------------
// #83 (design §3.10, audit F6 / F8): liveness, the watchdog and the abort's SIGKILL escalation

/**
 * `status --json` as the watchdog reads it. `alive`: the run stream's or the board's supervisor
 * lives (pid and start ticks). `dead`: a good answer in which both say not alive, the only proof of
 * a death. `unconfirmed`: anything else (the CLI failed, answered an error, or left a field out).
 */
type Liveness = { verdict: 'alive'; json: Record<string, unknown> } | { verdict: 'dead'; json: Record<string, unknown> } | { verdict: 'unconfirmed'; why: string }

async function supervisorLiveness($: Dollar): Promise<Liveness> {
  let why: string
  try {
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['status', '--repo', cwd, '--json'])
    const json = out.json
    const runStream = isRecord(json?.run_stream) ? json.run_stream : null
    if (json !== null && (runStream?.alive === true || json.supervisorAlive === true)) return { verdict: 'alive', json }
    if (json !== null && out.exitCode === 0 && json.ok !== false && runStream?.alive === false && json.supervisorAlive === false) return { verdict: 'dead', json }
    why = json === null ? `status answered no JSON (exit ${out.exitCode})` : json.ok === false ? `status refused: ${errorOf(json).code}` : 'status left out the run stream or the board'
  } catch (error) {
    why = messageOf(error)
  }
  recordSwallowed($, 'mod_error', `cswarm · watchdog: the liveness check could not confirm: ${why}`)
  return { verdict: 'unconfirmed', why }
}

let watchdog: { cancel: () => void } | null = null
let watchdogBusy = false
/** When the watchdog last asked the CLI (one check per heartbeat period at most). */
let watchdogCheckedAtMs: number | null = null
/** Checks in a row that answered `unconfirmed` (reset by any heartbeat or confirmed answer). */
let unconfirmedChecks = 0
let escalation: { cancel: () => void } | null = null
/** Set while finishAbort runs: the escalation timer and the watchdog never run `abort --kill` twice. */
let finishingAbort = false

/**
 * The watchdog runs while a run is on screen. A hot reload stops it with the follow loop and keeps the
 * UI atom, so every hold (isSwarmBusy), launch, reattach and session start arms it again.
 */
function armWatchdog($: Dollar): void {
  if (watchdog !== null) return
  try {
    watchdog = $.clock.every(WATCHDOG_MS, () => void watchdogTick($).catch(swallow($, 'mod_error', 'watchdog: the tick failed')))
  } catch (error) {
    recordSwallowed($, 'mod_error', `cswarm · watchdog could not be armed: ${messageOf(error)}`)
  }
}

function cancelEscalation(): void {
  escalation?.cancel()
  escalation = null
}

/**
 * One look at the run on screen. A followed run whose last heartbeat is under two periods old is
 * running; otherwise (or with nobody following it) the CLI judges the supervisor's pid and start
 * ticks: alive, the run goes on (and is followed again); gone, the stale screen is cleared.
 */
async function watchdogTick($: Dollar): Promise<void> {
  if (watchdogBusy) return
  watchdogBusy = true
  try {
    const state = await read($, ui)
    if (state.phase !== 'ABORTING') cancelEscalation()
    if (!isRunActive(state)) {
      if (live === null && attached === null && !launching) {
        watchdog?.cancel()
        watchdog = null
      }
      return
    }
    // ABORTING always ends: an abort this copy of the Mod did not start (a reload) is escalated too.
    if (state.phase === 'ABORTING') armEscalation($)
    // A launch under way, or a pre-#82 run whose own reattach poll judges its supervisor.
    if (launching || attached !== null) return
    const now = await $.clock.now()
    const run = live
    if (run !== null && now - run.aliveAtMs < HEARTBEAT_LATE_MS) {
      unconfirmedChecks = 0
      return
    }
    if (watchdogCheckedAtMs !== null && now - watchdogCheckedAtMs < SUPERVISOR_HEARTBEAT_MS) return
    watchdogCheckedAtMs = now
    const liveness = await supervisorLiveness($)
    if (live !== run) return
    if (liveness.verdict === 'alive') {
      // A live pid with late heartbeats is a busy event loop, not a death.
      unconfirmedChecks = 0
      if (run !== null) run.aliveAtMs = now
      else await adoptRun($, liveness.json)
      return
    }
    // Only a confirmed death ends the run at once; checks that cannot say end it after about a minute.
    if (liveness.verdict === 'unconfirmed' && ++unconfirmedChecks < UNCONFIRMED_CHECKS_MAX) return
    unconfirmedChecks = 0
    const why = liveness.verdict === 'dead' ? 'its process is gone' : `${UNCONFIRMED_CHECKS_MAX} checks could not confirm it (${liveness.why})`
    if ((await read($, ui)).phase === 'ABORTING') await finishAbort($)
    else if (run !== null) await onExit($, run, { code: null, signal: null }, `no heartbeat for ${Math.round((now - run.aliveAtMs) / 1000)} s and ${why}${run.readError === null ? '' : `; the run stream read failed: ${run.readError}`}`)
    else {
      const board = liveness.verdict === 'dead' ? boardOf(liveness.json) : null
      await update($, control, current => ({ ...current, runningMissionId: null }))
      await endUnfollowedRun($, await cwdOf($), board, board?.run_id ?? null)
    }
  } finally {
    watchdogBusy = false
  }
}

/** The board `status --json` answered, when it validates. */
function boardOf(json: Record<string, unknown>): BoardState | null {
  const checked = json.hasBoard === true ? validateBoardState(json.board) : null
  return checked !== null && checked.ok ? checked.value : null
}

/** #83: a live supervisor nobody follows (this Mod reloaded): follow it again, as a restarted session does. */
async function adoptRun($: Dollar, json: Record<string, unknown>): Promise<void> {
  const board = boardOf(json)
  // No board yet: the run cannot be shown from it; it is still held, and checked again.
  if (board === null || isTerminal('board', board.status)) return
  const runStream = isRecord(json.run_stream) ? json.run_stream : null
  const cursor = runStream?.alive === true && typeof runStream.last_seq === 'number' && Number.isSafeInteger(runStream.last_seq) ? runStream.last_seq : null
  if (cursor !== null) await followReattached($, board, cursor)
  else await reattach($, board)
}

/** ABORTING always ends: SIGKILL once the supervisor had ABORT_KILL_AFTER_MS after its SIGTERM. */
function armEscalation($: Dollar): void {
  if (escalation !== null) return
  try {
    escalation = $.clock.after(ABORT_KILL_AFTER_MS, () => {
      escalation = null
      void read($, ui)
        .then(state => (state.phase === 'ABORTING' ? finishAbort($) : undefined))
        .catch(swallow($, 'mod_error', 'abort: the SIGKILL escalation failed'))
    })
  } catch (error) {
    recordSwallowed($, 'mod_error', `cswarm · abort: the escalation could not be armed: ${messageOf(error)}`)
  }
}

/**
 * #83 (audit F6): ends an abort whose supervisor outlived its SIGTERM, or died without ending it.
 * `abort --kill` SIGKILLs any live supervisor's group, then ends the run as an orphaned one
 * (partial diffs saved, worktrees removed, board ABORTED). The screen leaves ABORTING whatever the
 * CLI answered.
 */
async function finishAbort($: Dollar): Promise<void> {
  cancelEscalation()
  if (finishingAbort) return
  finishingAbort = true
  try {
    await finishAbortLatched($)
  } finally {
    finishingAbort = false
  }
}

async function finishAbortLatched($: Dollar): Promise<void> {
  let note: string | null = null
  let killed = 0
  try {
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['abort', '--repo', cwd, '--kill', '--json'])
    const json = out.json
    killed = Array.isArray(json?.killed) ? json.killed.length : 0
    const survived = Array.isArray(json?.survived) ? json.survived.map(String) : []
    if (survived.length > 0) note = `cswarm · ${survived.slice(0, 4).join(', ')} outlived SIGKILL; check with ps`
    else if (killed > 0) note = `cswarm · the supervisor ignored SIGTERM ${ABORT_KILL_AFTER_MS / 1000} s: SIGKILL sent, run aborted`
    else if (json === null || out.exitCode !== 0) note = `cswarm · abort recovery: ${errorOf(json).code}`
  } catch (error) {
    note = 'cswarm · abort recovery failed; /swarm-doctor checks the store'
    recordSwallowed($, 'mod_error', `cswarm · abort: the SIGKILL escalation failed: ${messageOf(error)}`)
  }
  const at = new Date(await $.clock.now()).toISOString()
  const run = live
  if (run !== null) await onExit($, run, { code: null, signal: killed > 0 ? 'SIGKILL' : null })
  const polled = attached
  if (polled !== null) {
    polled.cancel()
    attached = null
    await update($, control, current => ({ ...current, runningMissionId: null }))
  }
  // ABORTING ends even when `survived` is not empty: the note logged below names what outlived SIGKILL.
  if ((await read($, ui)).phase === 'ABORTING') await dispatch($, { type: 'ABORT_COMPLETED', at })
  if (note !== null) $.ui.log(note)
}

/** Handles one run-stream event; answers why it was dropped, or null when it was used. */
async function onEvent($: Dollar, run: LiveRun, value: unknown): Promise<string | null> {
  const checked = validateSwarmEvent(value)
  if (!checked.ok) return `not a valid event: ${checked.errors.slice(0, 3).join('; ')}`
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
    // A repeated terminal event was used once already: ignored, not a drop.
    if (run.terminalSeen) return null
    run.terminalSeen = true
    settlePlan(run, null)
    // An abort the person asked for is reported by the abort itself, not by a wake-up.
    if (event.type === 'BLOCKED' && (state.phase === 'ABORTING' || state.phase === 'ABORTED')) {
      await update($, control, current => ({
        ...current,
        terminalSeen: true,
      }))
      return null
    }
    await wakeMainChat($, event, state)
  }
  return null
}

async function readExecutionPlan($: Dollar, plan: NonNullable<Extract<SwarmEvent, { type: 'PROGRESS' }>['plan']>, missionId: string | null): Promise<string> {
  try {
    const cwd = await cwdOf($)
    const text = await $.fs.read(`${cwd}/.swarm/execution-plan.md`)
    if (typeof text === 'string' && text.trim() !== '') return text
  } catch (error) {
    // The plan event carries the waves themselves.
    recordUnlessMissing($, 'execution-plan.md is unreadable', error)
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
  void $.prompt.submit({ text: formatWakePrompt(event, state, nonce) }).catch(swallow($, 'failed_wakeup', `the ${event.type} wake-up was not submitted`))
}

async function onExit($: Dollar, run: LiveRun, exit: { code: number | null; signal: string | null }, detail?: string): Promise<void> {
  if (live !== run) return
  live = null
  settlePlan(run, null)
  const at = new Date(await $.clock.now()).toISOString()
  const before = await read($, ui)
  const state = await dispatch($, {
    type: 'SUPERVISOR_EXITED',
    code: exit.code,
    signal: exit.signal,
    at,
    terminalSeen: run.terminalSeen,
    ...(detail !== undefined ? { detail } : {}),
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

/**
 * /swarm-abort and the pane's confirmed Abort: stop the process group, then let the CLI clean up.
 * `before` is the state before the pane's confirming press put it ABORTING.
 */
async function abortSwarm($: Dollar, via: 'command' | 'pane', before?: SwarmUiState): Promise<string> {
  const state = before ?? (await read($, ui))
  // #4 (audit F17): a run stopped on a blocker or a question keeps it, even while its supervisor
  // still finishes: nothing is signalled and the screen stays as it is. The CLI refuses it too.
  const held = heldBoardOfPhase(state.phase, state.blocker?.boardStatus)
  if (held !== null) {
    if (via === 'pane') await restorePhase($, state.phase)
    return heldAbortHint(held, state.missionId ?? undefined)
  }
  if (via === 'command') {
    if (!isAbortable(state) && live === null) return 'Nothing to abort: no swarm is running'
    await dispatch($, { type: 'ABORT_COMMAND' })
  }
  // #82: the supervisor is detached, not this session's child: the abort CLI signals it by its pid.
  const run = live
  let summary = ''
  try {
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['abort', '--repo', cwd, '--json'])
    if (isRecord(out.json) && out.json.ok !== false) {
      const diffs = Array.isArray(out.json.partial_diffs) ? out.json.partial_diffs.map(String) : []
      summary = `board ${String(out.json.status ?? '?').toLowerCase()}${diffs.length > 0 ? `; partial diffs: ${diffs.join(', ')}` : ''}`
    } else {
      const { code, message } = errorOf(out.json)
      // #4: the board turned BLOCKED / NEEDS_USER before this screen heard of it: nothing was aborted.
      if (code === 'ABORT_REFUSED') {
        await restorePhase($, state.phase)
        return message
      }
      summary = code === 'NO_BOARD' ? 'no board' : `${code}: ${message}`
    }
  } catch (error) {
    summary = `abort CLI failed: ${messageOf(error)}`
  }
  // A followed run's ABORTED follows its end in the run stream; a reattached run's poll sees it end; with neither, nothing else will finish it.
  if (run === null && attached === null)
    await dispatch($, {
      type: 'ABORT_COMPLETED',
      at: new Date(await $.clock.now()).toISOString(),
    })
  else {
    // #83 (audit F6): a supervisor that outlives its SIGTERM gets SIGKILL; ABORTING always ends.
    armEscalation($)
    armWatchdog($)
  }
  return `Swarm aborted (${summary}). /swarm-tokens shows the final usage`
}

/** #4: a refused abort leaves the run as it was, not ABORTING. */
async function restorePhase($: Dollar, phase: SwarmPhase): Promise<void> {
  const next = await update($, ui, current => (current.phase === 'ABORTING' && phase !== 'ABORTING' ? { ...current, phase } : current))
  $.ui.status(formatStatusLine(next))
}

/** The UI phase of a board whose supervisor is still running it. */
function runningPhaseOf(status: BoardState['status']): SwarmPhase {
  return status === 'ABORTING' ? 'ABORTING' : phaseOfBoard(status)
}

/** v0.1.18: shows a live supervisor's run as running (the tool hold follows) and polls it to its end. */
async function reattach($: Dollar, board: BoardState): Promise<SwarmUiState> {
  attached?.cancel()
  const run: AttachedRun = { missionId: board.mission.mission_id, runId: board.run_id ?? null, cancel: () => undefined }
  attached = run
  const timer = $.clock.every(REATTACH_POLL_MS, () => void pollAttached($, run).catch(swallow($, 'reattach_error', 'reattach: the poll failed')))
  run.cancel = () => timer.cancel()
  await update($, control, current => ({ ...current, terminalSeen: false, runningMissionId: run.missionId }))
  return dispatch($, { type: 'RUN_REATTACHED', board, phase: runningPhaseOf(board.status) })
}

/**
 * #82: a session that (re)started while its detached supervisor runs follows the run stream from
 * `cursor` (read before the board), exactly as the session that launched it did: the pane goes on
 * from the board, and later events, the end and its wake-up arrive as they would have.
 */
async function followReattached($: Dollar, board: BoardState, cursor: number): Promise<SwarmUiState> {
  const run: LiveRun = { missionId: board.mission.mission_id, cursor, terminalSeen: false, launchedVia: 'reattach', plan: null, planWaiters: [], dropped: 0, failedReads: 0, aliveAtMs: await $.clock.now(), readError: null }
  live = run
  await update($, control, current => ({ ...current, terminalSeen: false, runningMissionId: run.missionId }))
  const state = await dispatch($, { type: 'RUN_REATTACHED', board, phase: runningPhaseOf(board.status) })
  scheduleFollow($, run, 0)
  armWatchdog($)
  return state
}

/** The terminal event the supervisor of `runId` saved, if it saved one. */
async function savedTerminalEvent($: Dollar, cwd: string, runId: string | null): Promise<Extract<SwarmEvent, { type: 'DONE' | 'BLOCKED' | 'NEEDS_USER' }> | null> {
  try {
    const saved = JSON.parse(await $.fs.read(`${cwd}/.swarm/terminal-event.json`)) as { run_id?: unknown; event?: unknown }
    if ((saved.run_id ?? null) !== runId) return null
    const checked = validateSwarmEvent(saved.event)
    if (!checked.ok) return null
    const event = checked.value
    return event.type === 'DONE' || event.type === 'BLOCKED' || event.type === 'NEEDS_USER' ? event : null
  } catch (error) {
    recordUnlessMissing($, 'terminal-event.json is unreadable', error, 'reattach_error')
    return null
  }
}

/** One poll of a reattached run: refresh the view while its supervisor lives; once it is gone, end it as a watched run ends. */
async function pollAttached($: Dollar, run: AttachedRun): Promise<void> {
  if (attached !== run) return
  const cwd = await cwdOf($)
  const out = await cli($, cwd, ['status', '--repo', cwd, '--json']).catch(error => (swallow($, 'reattach_error', 'reattach: status failed')(error), null))
  const json = out?.json ?? null
  if (json === null || attached !== run) return
  const checked = json.hasBoard === true ? validateBoardState(json.board) : null
  const board = checked !== null && checked.ok ? checked.value : null
  if (json.supervisorAlive === true) {
    // Still running (or writing its report after a terminal status): refresh the view, wait for its exit.
    if (board !== null && !isTerminal('board', board.status)) await dispatch($, { type: 'RUN_REATTACHED', board, phase: runningPhaseOf(board.status) })
    return
  }
  run.cancel()
  attached = null
  await update($, control, current => ({ ...current, runningMissionId: null }))
  await endUnfollowedRun($, cwd, board, run.runId)
}

/**
 * A run whose supervisor is gone and that no follow loop ended: a reattached run's poll (v0.1.18), or
 * #83 the watchdog after a reload. The board says how it ended, as a fresh session would read it.
 */
async function endUnfollowedRun($: Dollar, cwd: string, board: BoardState | null, runId: string | null): Promise<void> {
  const before = await read($, ui)
  if (board === null || !isTerminal('board', board.status)) {
    // It died mid-run: the orphan path (/swarm-abort cleans up), as a fresh session would see it.
    if (board !== null) await dispatch($, { type: 'ORPHAN_DETECTED', missionId: board.mission.mission_id, board, detail: 'the supervisor of this run is gone: /swarm-abort cleans up' })
    else await dispatch($, { type: 'RESET' })
    return
  }
  // An abort the person asked for is reported by the abort itself, not by a wake-up.
  if (before.phase === 'ABORTING' || board.status === 'ABORTED') {
    await dispatch($, { type: 'ABORT_COMPLETED', at: new Date(await $.clock.now()).toISOString() })
    await update($, control, current => ({ ...current, terminalSeen: true }))
    return
  }
  const event = await savedTerminalEvent($, cwd, runId)
  if (event !== null) {
    const state = await dispatch($, { type: 'SWARM_EVENT', event })
    await wakeMainChat($, event, state)
    return
  }
  // No saved event (an older supervisor, or the write failed): the board's own stop, as a fresh session reads it.
  const disk = await diskRun($, initialUiState(before.isInteractive))
  const reset = await dispatch($, { type: 'RESET' })
  const state = disk === null ? reset : await dispatch($, { type: 'DISK_RUN_LOADED', state: disk.state })
  await wakeMainChat($, { type: 'SUPERVISOR_UNEXPECTED_EXIT', reason: `the run ended ${board.status} while this session restarted, and its final event was not saved: ${board.escalation?.reason ?? '/swarm-status shows the board'}` }, state)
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

type DiskRun = { state: SwarmUiState; header: string; current: boolean }

/**
 * While the session is IDLE: the board on disk, or else the newest archived one, as a UI state
 * (`status --json`, 0 model tokens). Null when there is neither, or it does not validate.
 */
async function diskRun($: Dollar, idle: SwarmUiState): Promise<DiskRun | null> {
  const cwd = await cwdOf($)
  const out = await cli($, cwd, ['status', '--repo', cwd, '--json']).catch(error => (swallow($, 'mod_error', 'status of the last run failed')(error), null))
  const json = out?.json ?? null
  if (json === null) return null
  const archived = isRecord(json.lastArchivedBoard) ? json.lastArchivedBoard : null
  const raw = json.hasBoard === true ? json.board : archived?.board
  const board = raw === undefined ? null : validateBoardState(raw)
  if (board === null || !board.ok) return null
  const hydrated = hydrateFromBoard({ ...initialUiState(idle.isInteractive), paneMode: idle.paneMode }, board.value)
  const reason = board.value.escalation?.reason ?? null
  // v0.1.17 re-run: a stopped board carries its stop as the blocker, so a fresh session's /approve sees it.
  const stopped = reason !== null && isResumable('board', board.value.status)
  const blocker = stopped ? { code: /^([A-Z][A-Z0-9_]+):/.exec(reason)?.[1] ?? board.value.status, reason, taskId: null, logPath: null, partialDiffPath: null, boardStatus: board.value.status } : hydrated.blocker
  const state: SwarmUiState = { ...hydrated, phase: phaseOfBoard(board.value.status), attention: reason, blocker }
  const where = json.hasBoard === true ? '.swarm/board.json' : String(archived?.archiveDir ?? '.swarm/archive')
  return { state, header: `Last run ${board.value.mission.mission_id} (${board.value.status.toLowerCase()}), read from ${where}`, current: json.hasBoard === true }
}

async function openDashboard($: Dollar, tab: 'PROGRESS' | 'TOKENS'): Promise<SwarmUiState> {
  await dispatch($, { type: 'TAB_SELECTED', tab })
  // The dock is a third of the terminal by default; ask for a readable block and Esc to hide it.
  const placed = await $.ui
    .open({ id: DASHBOARD_PANE_ID, title: 'Swarm', closeOnEscape: true, ...PANE_OPEN_SIZE })
    .catch(error => (swallow($, 'mod_error', 'the dashboard did not open')(error), { isPlaced: false as const }))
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
    ? { text: `Opened Swarm panel (${label})`, isTextDisplayOnly: true as const }
    : { text: textOf(disk === null ? after : { ...disk.state, paneMode: after.paneMode, activeTab: after.activeTab }), isTextDisplayOnly: true as const }
}

/** /approve and the pane's Approve button (0 tokens): approve the staged plan and launch it. */
async function approveNow($: Dollar): Promise<string> {
  const state = await read($, ui)
  const pending = state.pendingApproval
  if (live !== null || isRunActive(state)) return `A swarm is already running (${phaseLabel(state)}).`
  if (pending === null) {
    // A fresh session starts IDLE: the stopped run on disk (not an archived one) is loaded first.
    if (state.phase === 'IDLE') {
      const disk = await diskRun($, state)
      if (disk !== null && disk.current) await dispatch($, { type: 'DISK_RUN_LOADED', state: disk.state })
    }
    if (!canRerun(await read($, ui))) return 'No plan is waiting for approval.'
    const rerun = await launchSupervisor($, await cwdOf($), null, 'command')
    if (!rerun.ok) return `Not re-run: ${rerun.code}: ${rerun.message}`
    return `Re-running the failed and cancelled tasks of ${rerun.run.missionId} once, from its staging branch; /swarm-status shows progress`
  }
  if (pending.status === 'STALE_ON_EDIT') return `Plan ${pending.missionId} was set aside (stale); ask Claude to stage it again.`
  if (pending.status === 'PENDING_APPROVAL') await dispatch($, { type: 'APPROVED_BY_COMMAND', missionHash: pending.missionHash })
  const launched = await launchSupervisor($, await cwdOf($), pending.missionHash, 'command')
  if (!launched.ok) return `Not started: ${launched.code}: ${launched.message}`
  return `Approved ${launched.run.missionId}; the swarm is starting. /swarm-status shows progress`
}

const phaseLabel = (state: SwarmUiState): string => state.phase.toLowerCase().replace(/_/g, ' ')

// ---------------------------------------------------------------------------------------------
// Tool and command specs

const REPO_PATH_DESCRIPTION = "Repo-relative POSIX file paths ONLY (e.g. 'todo.mjs' or 'src/index.ts') — do NOT use leading '/' absolute paths or globs."

const SCOUT_TOOL = {
  description:
    'Ask the read-only cswarm scout (Haiku 5.5, <=40k context, up to 8 turns) one focused question about local repository files and git history only (no internet, GitHub API or shell). Answers in plain text: a direct answer, then `Files: a, b`. Use it for local code facts when Main Chat cannot read files itself (strict mode) or a broad sweep is cheaper; use gh_read for GitHub.',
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
    'Run a strictly read-only GitHub CLI (`gh`) query at $0 token cost: issue list/view/status, pr list/view/status/checks/diff, run list/view (--log-failed, --job), workflow list/view, release list/view, repo view, ruleset list/view/check, project list/view/field-list/item-list, label list, cache list, variable list/get, secret list, search issues/prs/commits/code/repos, status, `api` REST GET endpoints, or `api graphql -f query=...` read-only queries (Projects v2, sub-issues, review threads). Pass the command as one cmd string without "gh" (no shell: no pipes or $()). JSON answers come back as a count line, then one row per item, so plain --json fields usually beat a --jq template. If CLAUDE.md specifies a GitHub account (e.g. `gh auth token --user <name>`), pass gh_user: "<name>" once; later calls in the session reuse it. Pass repo "owner/name" only for a repository other than this checkout\'s remote.',
  inputSchema: {
    type: 'object',
    properties: {
      cmd: {
        type: 'string',
        minLength: 1,
        maxLength: 8000,
        description: 'The gh command without "gh", quoted like a shell line, e.g. issue list --milestone "Milestone 26" --state all --json number,title,state',
      },
      args: {
        type: 'array',
        minItems: 1,
        maxItems: 64,
        items: { type: 'string' },
        description: 'Legacy alternative to cmd: the gh arguments as an array. Prefer cmd.',
      },
      gh_user: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$', description: 'Optional GitHub login whose gh token to use (multi-account setups); remembered for the session.' },
      repo: { type: 'string', description: 'Optional "owner/name" for another repository; omit for this checkout (upstream/origin remote, SSH host aliases understood).' },
    },
    additionalProperties: false,
  },
  isDeferred: false,
  isReadOnly: true,
} as const

const SHORT_LINES = (description: string, minItems: number, maxItems: number, maxLength: number) =>
  ({ type: 'array', minItems, maxItems, items: { type: 'string', minLength: 1, maxLength }, description }) as const

/**
 * propose_mission's input (v0.1.16): a short flat plan, so the transcript shows a few fields, not
 * a nested MissionPacket. The supervisor builds and locks the full packet (OC-/INV-/PR- ids).
 */
const PROPOSE_TOOL = {
  description:
    'Stage a swarm plan for the user to approve. Use it only for changes across 2+ files, cross-module features or refactors, risky stateful bugfixes, parallel ticket batches, or when the user asks for /swarm. Do not use it for questions, model tests, showing the panel (open_swarm_panel) or a small one-file edit (do that natively). /approve runs it unattended in isolated worktrees (no gh, SSH, VPN or host scripts), so inspect every file and probe verify first; cited tickets are fetched for the workers, an out-of-sandbox, unresolved or oversized plan is refused (PREFLIGHT_*); a hedge is only flagged as an advisory. A quoted or backticked literal is mandatory. Answers two plain lines; then stop: the user runs /approve or replies.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 36, description: 'Short kebab-case slug, e.g. "auth-token-refresh".' },
      goal: { type: 'string', minLength: 1, maxLength: FLAT_GOAL_MAX, description: 'One plain sentence.' },
      files: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: `Target files. ${REPO_PATH_DESCRIPTION}` },
      checks: SHORT_LINES('1-5 outcome checks, each one short checkable sentence.', 1, 5, FLAT_CHECK_MAX),
      verify: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: { type: 'string', minLength: 1 },
        description: 'Commands that prove it, e.g. ["npm test"]; prefer the repo\'s test/build runner over ad-hoc grep | wc -l.',
      },
      guards: SHORT_LINES('Optional 1-3 things that must keep working (default: nothing outside the files changes).', 1, 3, FLAT_CHECK_MAX),
      tickets: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'integer', minimum: 1 }, description: 'GitHub issues in this batch (1-5); bodies are fetched for workers.' },
      spec_file: { type: 'string', minLength: 1, maxLength: 200, description: 'Optional repo Markdown spec you wrote; a "## #1234" heading documents that ticket.' },
      env_verified: { type: 'string', minLength: 1, maxLength: ENV_VERIFIED_MAX, description: 'What you probed when verify needs Docker, Playwright or E2E.' },
      allow_large_scope: { type: 'boolean', description: `Only when the user asked for one batch over ${PREFLIGHT_MAX_FILES} files or 5 tickets.` },
      allow_breaking_test_edits: { type: 'boolean', description: 'Only if the user asked to change what existing tests assert (new return shape, changed default); else the old tests replay and fail BASE_REGRESSION_BROKEN.' },
      accept_runtime_blocker: { type: 'boolean', description: 'User chose to stage a task needing a live env workers lack: it reports the blocker; the rest merges.' },
      fast_track: { type: 'boolean', description: 'Only when the goal came from /swarm in this same turn.' },
      no_verification: { type: 'boolean', description: 'Only when the user wrote "no verification".' },
    },
    required: ['id', 'goal', 'files', 'checks', 'verify'],
  },
  isDeferred: false,
  isReadOnly: true,
} as const

/** v0.1.16: "show me the TUI" opens the pane (0 tokens), so no plan is ever staged just to show it. */
const OPEN_PANEL_TOOL = {
  description: 'Open the Swarm panel (the cswarm TUI: progress, staged plan, usage) at 0 tokens. Use it when the user asks to see the TUI, the swarm panel or swarm status.',
  inputSchema: {
    type: 'object',
    properties: { tab: { type: 'string', enum: ['progress', 'usage'], description: 'Which tab to show (default progress).' } },
    additionalProperties: false,
  },
  isDeferred: false,
  isReadOnly: true,
} as const

const DISPATCH_TOOL = {
  description:
    'Launch the approved plan by its mission_hash (the routing hint names it once the user approves). Refused unless the user approved that exact plan in a later turn (or via /swarm fast track) and nothing else runs. Returns the execution plan.',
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
  // A pre-wrapped detail keeps its `\n  ` continuations (v0.1.16); any other newline is flattened.
  const bullets = details.map(line => `- ${line.split('\n  ').map(part => part.replace(/\s*\n\s*/g, ' ').trim()).join('\n  ')}`)
  return { isError: true, result: [headline, ...bullets].join('\n') }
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
    // Every session starts in auto: /swarm-mode strict and off are the person's, per session.
    await update($, governance, () => ({ mode: 'auto' as GovernanceMode }))
    stickyGhUser = undefined
    await $.tool.register({ name: 'scout_repo', title: TOOL_TITLES.scout_repo, ...SCOUT_TOOL }).catch(swallow($, 'mod_error', 'register tool scout_repo'))
    await $.tool.register({ name: 'gh_read', title: TOOL_TITLES.gh_read, ...GH_READ_TOOL }).catch(swallow($, 'mod_error', 'register tool gh_read'))
    await $.tool.register({ name: 'propose_mission', title: TOOL_TITLES.propose_mission, ...PROPOSE_TOOL }).catch(swallow($, 'mod_error', 'register tool propose_mission'))
    await $.tool.register({ name: 'dispatch_swarm', title: TOOL_TITLES.dispatch_swarm, ...DISPATCH_TOOL }).catch(swallow($, 'mod_error', 'register tool dispatch_swarm'))
    await $.tool.register({ name: 'open_swarm_panel', title: TOOL_TITLES.open_swarm_panel, ...OPEN_PANEL_TOOL }).catch(swallow($, 'mod_error', 'register tool open_swarm_panel'))
    await $.command
      .register({
        name: 'approve',
        description: 'Approve the staged swarm plan and start it (0 tokens).',
        isTerminalOnly: true,
      })
      .catch(swallow($, 'mod_error', 'register command /approve'))
    await $.command
      .register({
        name: 'swarm-status',
        description: 'Open the Swarm panel on Progress.',
        isTerminalOnly: true,
      })
      .catch(swallow($, 'mod_error', 'register command /swarm-status'))
    await $.command
      .register({
        name: 'swarm-tokens',
        description: 'Open the Swarm panel on Usage.',
        isTerminalOnly: true,
      })
      .catch(swallow($, 'mod_error', 'register command /swarm-tokens'))
    await $.command
      .register({
        name: 'swarm-abort',
        description: 'Abort the running swarm now.',
        immediate: true,
        isTerminalOnly: true,
      })
      .catch(swallow($, 'mod_error', 'register command /swarm-abort'))
    await $.command
      .register({
        name: 'swarm-reset',
        description: 'Archive a finished or orphaned swarm run and reset the panel (0 tokens); --force quarantines an unreadable store.',
        argumentHint: '[--force]',
        isTerminalOnly: true,
      })
      .catch(swallow($, 'mod_error', 'register command /swarm-reset'))
    await $.command
      .register({
        name: 'swarm-doctor',
        description: 'Check the swarm install and this repo offline (0 tokens).',
        isTerminalOnly: true,
      })
      .catch(swallow($, 'mod_error', 'register command /swarm-doctor'))
    await $.command
      .register({
        name: 'swarm-verify',
        description: 'Show or run the git-tracked verify ledger (verify/ledger.tsv).',
        argumentHint: '[status | cover | run | mutate | lints]',
        isTerminalOnly: true,
      })
      .catch(swallow($, 'mod_error', 'register command /swarm-verify'))
    await $.command
      .register({
        name: 'swarm-mode',
        description: 'Set how Main Chat uses the swarm: auto | strict | off (0 tokens).',
        argumentHint: '[auto | strict | off]',
        isTerminalOnly: true,
      })
      .catch(swallow($, 'mod_error', 'register command /swarm-mode'))
    await $.command
      .register({
        name: 'swarm',
        description: 'Stage a goal as a swarm plan, approved as staged.',
        argumentHint: '<goal>',
      })
      .catch(swallow($, 'mod_error', 'register command /swarm'))

    let state = await dispatch($, {
      type: 'SESSION_STARTED',
      isInteractive: e.isInteractive,
    })
    const out = live === null && attached === null ? await cli($, e.cwd, ['status', '--repo', e.cwd, '--json']).catch(error => (swallow($, 'reattach_error', 'session start: status failed')(error), null)) : null
    const status = out?.json ?? null
    const running = status !== null && status.supervisorAlive === true && status.hasBoard === true ? validateBoardState(status.board) : null
    const runStream = isRecord(status?.run_stream) ? status.run_stream : null
    const cursor = runStream?.alive === true && typeof runStream.last_seq === 'number' && Number.isSafeInteger(runStream.last_seq) ? runStream.last_seq : null
    if (running !== null && running.ok && !isTerminal('board', running.value.status) && cursor !== null) {
      // #82: this session restarted while its detached run went on: follow its run stream from here on.
      state = await followReattached($, running.value, cursor)
    } else if (running !== null && running.ok && !isTerminal('board', running.value.status)) {
      // v0.1.18: a supervisor with no run stream (started before #82): show it running and poll its board.
      state = await reattach($, running.value)
    } else if (live === null && attached === null && !isRunActive(state)) {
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
    // #83 (audit F8): a run the UI atom still shows (a reload) is checked by its supervisor's liveness.
    if (isRunActive(state)) armWatchdog($)
    return result
  }).catch(($, e, next) => (recordHookFailure($, 'session.start', next.error), next(e)))

  // A /clear keeps the swarm running, and so does leaving the session (#82): the supervisor is
  // detached, and the next session follows it again. Only /swarm-abort stops it.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, ui, current => reduceUiState(current, { type: 'PROPOSAL_INVALIDATED' }))
    }
    return next(e)
  }).catch(($, e, next) => (recordHookFailure($, 'session.end', next.error), next(e)))

  // The routing policy, once per conversation: Main Chat never needs a visible Skill call to route.
  on('prompt.context', async ($, e, next) => {
    const result = await next(e)
    if (result.blocks.some(block => block.name === ROUTING_POLICY_BLOCK)) return result
    return { ...result, blocks: [...result.blocks, { name: ROUTING_POLICY_BLOCK, text: `${ROUTING_POLICY}\n${WORKER_CAPABILITIES}` }] }
  }).catch(($, e, next) => (recordHookFailure($, 'prompt.context', next.error), next(e)))

  // Main Chat governance (v0.1.16). Every mode: worker tools stay out, the person-only commands
  // stay person-only, and while a swarm launches or runs, edits, shell and subagents wait. strict
  // is an allow-list, so a tool this build adds later is denied too; auto and off allow the rest.
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const input = e as unknown as Record<string, unknown>
    const mode = (await read($, governance)).mode
    if (tool.startsWith(WORKER_TOOL_PREFIX)) return { deny: WORKER_TOOL_MESSAGE }
    // v0.1.16 audit: a FAILED / BLOCKED mission's files take a verified re-dispatch, never a hand edit.
    const blockedEdit = mode !== 'off' && (await editsBlockedScope($, tool, input))
    // Bash is advised, not blocked: a command naming the blocked scope runs with a reminder (v0.1.16 audit).
    const runWithAdvice = async () => {
      const ran = await next(e)
      const blocked = tool === 'Bash' && mode !== 'off' && typeof input.command === 'string' && ran.deny === undefined ? await blockedMissionOf($) : null
      const advice = blocked === null ? undefined : bashAdvice(String(input.command), blocked)
      return advice === undefined || ran.deny !== undefined ? ran : { ...ran, context: [...(ran.context ?? []), advice] }
    }
    if (e.agentId !== undefined) {
      if (blockedEdit) return { deny: BLOCKED_SCOPE_MESSAGE }
      if (mode === 'strict') return { deny: LOCKDOWN_MESSAGE }
      if (RUNNING_BLOCKED_TOOLS.has(tool) && (await isSwarmBusy($))) return { deny: RUNNING_MESSAGE }
      return runWithAdvice()
    }
    if (tool.startsWith(TOOL_PREFIX)) return next(e)
    // A third-party MCP server the person installed (ai-memory, playwright, linear, sentry, ...).
    if (tool.startsWith('mcp__')) return next(e)
    if (tool === 'Skill') {
      const name = String(input.skill ?? input.command ?? '')
        .replace(/^\//, '')
        .replace(/^cswarm-mod:/, '')
      if (PERSON_ONLY_COMMANDS.has(name))
        return {
          deny: `/${name} is the user's to run; Claude may not run it.`,
        }
    }
    if (blockedEdit) return { deny: BLOCKED_SCOPE_MESSAGE }
    if (mode === 'strict' && !MAIN_CHAT_TOOLS.has(tool)) return { deny: lockdownReason(tool, input) }
    if (RUNNING_BLOCKED_TOOLS.has(tool) && (await isSwarmBusy($))) return { deny: RUNNING_MESSAGE }
    if (SHELL_TOOLS.has(tool) && isSwarmBypassCommand(String(input.command ?? '')) && (await hasStoppedBoard($))) return { deny: SWARM_DIR_MESSAGE }
    return runWithAdvice()
  }).catch(($, e, next) => {
    recordHookFailure($, 'tool.call guard', next.error)
    if (next.called) return next(e)
    // Our own tools answer strings, even here; any other tool is refused.
    if (String(e.tool).startsWith(TOOL_PREFIX)) return toolError(`${String(e.tool).slice(TOOL_PREFIX.length)} failed: CSWARM_MOD_ERROR`, ['the cswarm-mod guard failed (fail-closed); nothing ran.'])
    return { deny: 'Swarm guard error (fail-closed)' }
  })

  on('tool.call', { tool: 'mcp__cswarm-mod__scout_repo' }, ($, e) => answering('scout_repo', 'nothing was scouted', async () => {
    const input = e as unknown as Record<string, unknown>
    const question = typeof input.question === 'string' ? input.question.trim() : ''
    if (question === '') return toolError('scout_repo refused: INVALID_QUESTION', ['`question` must be a non-empty string: one specific question about the repo.'])
    const hints = Array.isArray(input.hints) ? input.hints.filter((hint): hint is string => typeof hint === 'string') : []
    const cwd = await cwdOf($)
    $.ui.notice(e.tool_use_id, 'Scout · scanning the repo (Haiku 5.5, read-only)')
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
    return toolOk(formatScoutAnswer(report.value))
  })).catch(($, _e, next) => (recordHookFailure($, 'scout_repo', next.error), toolError('scout_repo failed: CSWARM_MOD_ERROR', ['the cswarm-mod hook failed (fail-closed); nothing was scouted.'])))

  // $0, read-only GitHub: refused here before any process when the request is not read-only.
  on('tool.call', { tool: 'mcp__cswarm-mod__gh_read' }, ($, e) => answering('gh_read', 'nothing was queried', async () => {
    const input = e as unknown as Record<string, unknown>
    const asked = ghArgsOf(input)
    if (!asked.ok) return toolError('gh_read refused: GH_INVALID_ARGS', [asked.message])
    // gh_user once per session: a later call without one reuses the last account given.
    const ghUser = input.gh_user === undefined || input.gh_user === null || input.gh_user === '' ? stickyGhUser : input.gh_user
    const check = checkGhReadRequest(asked.argv, ghUser, input.repo)
    if (!check.ok) return toolError(`gh_read refused: ${check.code}`, [check.message])
    if (check.ghUser !== undefined) stickyGhUser = check.ghUser
    const cwd = await cwdOf($)
    const out = await cli(
      $,
      cwd,
      [
        'gh-read',
        '--repo',
        cwd,
        '--args-json',
        JSON.stringify(asked.argv),
        ...(check.ghUser === undefined ? [] : ['--gh-user', check.ghUser]),
        ...(check.repo === undefined ? [] : ['--gh-repo', check.repo]),
      ],
      { timeoutMs: GH_READ_TIMEOUT_MS },
    )
    const json = out.json
    if (json?.ok === true) {
      const output = typeof json.output === 'string' ? json.output : ''
      const argv = Array.isArray(json.argv) && json.argv.every(arg => typeof arg === 'string') ? (json.argv as string[]) : check.argv
      const repo = typeof json.repo === 'string' ? json.repo : check.repo
      return toolOk(formatGhReadAnswer(output, { argv, truncated: json.truncated === true, ...(repo === undefined ? {} : { repo }) }))
    }
    const code = typeof json?.code === 'string' ? json.code : errorOf(json).code
    const message = typeof json?.message === 'string' ? json.message : errorOf(json).message
    const extra = [json?.output, json?.hint].filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    return { isError: true, result: [`gh_read failed: ${code}`, `- ${message.replace(/\s*\n\s*/g, ' ')}`, ...extra].join('\n') }
  })).catch(($, _e, next) => (recordHookFailure($, 'gh_read', next.error), toolError('gh_read failed: CSWARM_MOD_ERROR', ['the cswarm-mod hook failed (fail-closed); nothing was queried.'])))

  on('tool.call', { tool: 'mcp__cswarm-mod__propose_mission' }, ($, e) => answering('propose_mission', 'nothing was proposed', async () => {
    const state = await read($, ui)
    if (live !== null || isRunActive(state)) {
      return toolError('propose_mission refused: ALREADY_RUNNING', [`swarm ${state.missionId ?? ''} is ${state.phase}; propose after it ends or after /swarm-abort.`])
    }
    const input = e as unknown as Record<string, unknown>
    // The flat plan (v0.1.16) becomes a MissionPacket here; the legacy { mission } is passed as is.
    let mission: unknown = input.mission
    if (input.mission === undefined && isFlatMissionInput(input)) {
      const built = flatMissionToPacket(input)
      if (!built.ok) return toolError('propose_mission refused: fix the plan and call propose_mission again.', built.errors)
      mission = built.mission
    }
    // The Pre-Proposal Readiness Gate's text rules, at $0 before anything spawns; the supervisor
    // runs them again with the disk rules (files, executables, package scripts, the .env note).
    const gate = preflightPlanOf(input)
    const hedged = preflightText(gate)
    if (hedged.length > 0) {
      const refusal = formatPreflightRefusal(hedged)
      return toolError(refusal.headline, refusal.details)
    }
    // v0.1.16 hermetic bridge: tickets and spec_file reach the CLI, which fetches the tickets read-only.
    const extras = {
      ...(gate.envVerified === undefined ? {} : { env_verified: gate.envVerified }),
      ...(gate.allowLargeScope === true ? { allow_large_scope: true } : {}),
      ...(Array.isArray(input.tickets) ? { tickets: input.tickets.filter(n => typeof n === 'number') } : {}),
      ...(typeof input.spec_file === 'string' ? { spec_file: input.spec_file } : {}),
    }
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['validate-mission', '--repo', cwd, '--stdin', ...(Object.keys(extras).length > 0 ? ['--preflight-json', JSON.stringify(extras)] : [])], { stdin: JSON.stringify(mission ?? null) })
    const json = out.json
    if (json === null || json.ok !== true) {
      const errors = Array.isArray(json?.errors) && json.errors.length > 0 ? json.errors.map(String) : [`${errorOf(json).code}: ${errorOf(json).message}`]
      const failures = errors.flatMap((line): PreflightFailure[] => {
        const hit = /^(PREFLIGHT_[A-Z_]+): (.*)$/.exec(line)
        return hit === null ? [] : [{ code: hit[1] as PreflightCode, detail: hit[2] as string }]
      })
      if (failures.length > 0 && failures.length === errors.length) {
        const refusal = formatPreflightRefusal(failures)
        return toolError(refusal.headline, refusal.details)
      }
      return toolError('propose_mission refused: the plan is invalid. Fix every item below and call propose_mission again.', errors)
    }
    const summary = isRecord(json.preflight) ? json.preflight : {}
    const notes = Array.isArray(summary.notes) ? summary.notes.filter((note): note is string => typeof note === 'string' && note.trim() !== '') : []
    const probed = typeof summary.env_verified === 'string' && summary.env_verified.trim() !== '' ? summary.env_verified : gate.envVerified
    const facts = {
      mission_hash: String(json.mission_hash),
      anchor_hash: String(json.anchor_hash),
      base_branch: String(json.base_branch),
      base_commit: String(json.base_commit),
    }
    // The supervisor answers with the mission as it locked it (scope relativized, anchor_hash and
    // acceptance filled in); an older CLI answers without it, and a flat plan then takes the
    // anchor_hash the CLI computed.
    const sent = isRecord(mission) && isRecord(mission.outcome_anchor) && mission.outcome_anchor.anchor_hash === undefined ? { ...mission, outcome_anchor: { ...mission.outcome_anchor, anchor_hash: facts.anchor_hash } } : mission
    const packet = validateMissionForProposal(json.mission !== undefined ? json.mission : sent)
    if (!packet.ok) return toolError('propose_mission refused: the plan is invalid.', packet.errors)
    const ctrl = await read($, control)
    const fastTrack = packet.value.fast_track_slash_swarm === true && ctrl.fastTrackTurn !== null && ctrl.fastTrackTurn === ctrl.userTurn
    const anchor = packet.value.outcome_anchor
    const env = [...(probed === undefined || probed.trim() === '' ? [] : [probed.replace(/\s+/g, ' ').trim()]), ...notes]
    const preview = { ...planPreviewOf(packet.value), ...(env.length > 0 ? { env } : {}) }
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
      preview,
    })
    if (fastTrack)
      await update($, control, current => ({
        ...current,
        fastTrackTurn: null,
      }))
    // The Plan Preview is the brief: the pane opens on it (an unplaced or headless one stays text).
    if ((await read($, ui)).isInteractive) await openDashboard($, 'PROGRESS')
    return toolOk(formatProposalStaged({ ...preview, notes }, fastTrack ? { missionHash: facts.mission_hash } : null))
  })).catch(($, _e, next) => (recordHookFailure($, 'propose_mission', next.error), toolError('propose_mission failed: CSWARM_MOD_ERROR', ['the cswarm-mod hook failed (fail-closed); nothing was proposed.'])))

  // "Show me the TUI": the pane, at 0 tokens, never a fabricated mission.
  on('tool.call', { tool: 'mcp__cswarm-mod__open_swarm_panel' }, ($, e) => answering('open_swarm_panel', 'nothing was opened', async () => {
    const tab = (e as unknown as Record<string, unknown>).tab === 'usage' ? 'TOKENS' : 'PROGRESS'
    const before = await read($, ui)
    if (!before.isInteractive) return toolOk('The Swarm panel needs an interactive terminal; /swarm-status prints it as text.')
    const after = await openDashboard($, tab)
    return toolOk(after.paneMode === 'OPEN' ? 'Opened Swarm panel.' : 'The Swarm panel could not be placed here; /swarm-status prints it as text.')
  })).catch(($, _e, next) => (recordHookFailure($, 'open_swarm_panel', next.error), toolError('open_swarm_panel failed: CSWARM_MOD_ERROR', ['the cswarm-mod hook failed (fail-closed); nothing was opened.'])))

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
  })).catch(($, _e, next) => (recordHookFailure($, 'dispatch_swarm', next.error), toolError('dispatch_swarm failed: CSWARM_MOD_ERROR', ['the cswarm-mod guard failed (fail-closed); nothing was launched.'])))

  // Commands: answered here at 0 tokens; the person runs them, the model cannot (see Skill above).
  on('command.run', { command: 'approve' }, async $ => ({ text: await approveNow($), isTextDisplayOnly: true as const })).catch(($, _e, next) => (
    recordHookFailure($, '/approve', next.error),
    {
      text: 'Could not approve (nothing started).',
      isTextDisplayOnly: true as const,
    }
  ))

  on('command.run', { command: 'swarm-status' }, async $ => dashboardCommand($, 'PROGRESS', 'Progress', formatProgressSnapshot)).catch(($, _e, next) => (
    recordHookFailure($, '/swarm-status', next.error),
    {
      text: 'Swarm status is unavailable.',
      isTextDisplayOnly: true as const,
    }
  ))

  on('command.run', { command: 'swarm-tokens' }, async $ => dashboardCommand($, 'TOKENS', 'Usage', formatTokenLedgerReport)).catch(($, _e, next) => (
    recordHookFailure($, '/swarm-tokens', next.error),
    {
      text: 'Swarm usage is unavailable.',
      isTextDisplayOnly: true as const,
    }
  ))

  on('command.run', { command: 'swarm-abort' }, async $ => ({
    text: await abortSwarm($, 'command'),
    isTextDisplayOnly: true as const,
  })).catch(($, _e, next) => (
    recordHookFailure($, '/swarm-abort', next.error),
    {
      text: 'Could not abort; try `node dist/supervisor-cli.mjs abort --repo .` by hand.',
      isTextDisplayOnly: true as const,
    }
  ))

  // Archives a finished (or orphaned) run so the next mission starts clean; never touches a live one.
  // #207: `--force` also moves a store nobody can read to .swarm/quarantine/<ts>/ (the CLI's `reset --force`).
  on('command.run', { command: 'swarm-reset' }, async ($, e) => {
    // Exact and case-sensitive: a destructive flag is never guessed from `--FORCE` or `--Force`.
    const arg = e.args.trim()
    if (arg !== '' && arg !== '--force') return { text: 'Usage: /swarm-reset [--force]', isTextDisplayOnly: true as const }
    const force = arg === '--force'
    const state = await read($, ui)
    if (state.phase === 'ABORTING') {
      // #83 (audit F6): never refused for good: the abort ends by SIGKILL and recovery at the latest.
      armWatchdog($)
      armEscalation($)
      return { text: RESET_ABORTING_TEXT, isTextDisplayOnly: true as const }
    }
    if (live !== null || isRunActive(state))
      return {
        text: `A swarm is running (${phaseLabel(state)}); /swarm-abort it first. Nothing was reset`,
        isTextDisplayOnly: true as const,
      }
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['reset', '--repo', cwd, ...(force ? ['--force'] : []), '--json'])
    const json = out.json
    if (out.exitCode !== 0 || json === null || json.ok !== true) {
      const { code, message } = errorOf(json)
      return { text: resetRefusalText(code, message, force), isTextDisplayOnly: true as const }
    }
    if (json.quarantined === false) {
      const lines = wrapLine(`Nothing quarantined: ${String(json.reason ?? 'the store reads cleanly now')}. Run /swarm-reset to archive it`, RESET_TEXT_WIDTH - 2, 4, true)
      return { text: [lines[0] ?? '', ...lines.slice(1).map(line => `  ${line}`)].join('\n'), isTextDisplayOnly: true as const }
    }
    await dispatch($, { type: 'RESET' })
    if (json.quarantined === true) {
      const moved = Array.isArray(json.moved) ? json.moved.map(String) : []
      const detail = `${moved.length > 0 ? moved.join(', ') : 'the store'} moved to ${String(json.quarantine_dir)}; worktrees and branches kept`
      return { text: ['Quarantined the unreadable swarm store and reset panel to ready', ...wrapLine(detail, RESET_TEXT_WIDTH - 2, 3, true).map(line => `  ${line}`)].join('\n'), isTextDisplayOnly: true as const }
    }
    if (json.archived !== true) return { text: 'Nothing to archive; reset panel to ready', isTextDisplayOnly: true as const }
    const diffs = Array.isArray(json.partial_diffs) ? json.partial_diffs.map(String) : []
    // v0.1.17 audit: a 0-commit swarm/<id> is deleted; one with commits is kept and says how many.
    const ahead = typeof json.staging_branch_ahead === 'number' ? json.staging_branch_ahead : undefined
    const count = ahead === undefined ? '' : ` (${ahead} commit${ahead === 1 ? '' : 's'} ahead)`
    const branch = json.staging_branch_deleted === true ? `branch ${String(json.staging_branch)} deleted (0 commits ahead)` : typeof json.staging_branch_kept_as === 'string' ? `branch ${String(json.staging_branch)} kept as ${json.staging_branch_kept_as}${count}, so the mission can be staged again` : `branch ${String(json.staging_branch)} kept${count}`
    const detail = `${String(json.mission_id)} (${String(json.status).toLowerCase()}${json.orphaned === true ? ', orphaned run ended' : ''}) is in ${String(json.archive_dir)}; ${branch}${diffs.length > 0 ? `; partial diffs: ${diffs.join(', ')}` : ''}`
    return {
      text: `Archived swarm board and reset panel to ready\n  ${detail}`,
      isTextDisplayOnly: true as const,
    }
  }).catch(($, _e, next) => (
    recordHookFailure($, '/swarm-reset', next.error),
    {
      text: 'Could not reset the swarm (nothing changed).',
      isTextDisplayOnly: true as const,
    }
  ))

  // $0, offline: dist freshness, node, git, versions, policy, and this repo's .swarm/ state. PASS is
  // one line; WARN / FAIL list every issue (wrapped at 88 columns by the CLI) and raise a short bar
  // toast, and a FAIL exits 1 when the command is a headless run's whole prompt.
  on('command.run', { command: 'swarm-doctor' }, async $ => {
    const cwd = await cwdOf($)
    const out = await cli($, cwd, ['doctor', '--repo', cwd, '--json'])
    const line = out.json === null ? '' : String(out.json.line ?? '')
    if (line === '') {
      const { code, message } = errorOf(out.json)
      return { text: `Swarm doctor could not run: ${code}: ${message}`, isTextDisplayOnly: true as const }
    }
    const status = String(out.json?.status ?? '')
    if (status === 'WARN' || status === 'FAIL') {
      const issues = /found (\d+) issues?/.exec(line.split('\n')[0] ?? '')?.[1] ?? String(Math.max(1, line.split('\n').filter(item => /^ {2}[⚠✗] /.test(item)).length))
      $.ui.toast(`Swarm doctor found ${issues} issue${issues === '1' ? '' : 's'} (see /swarm-doctor)`, { place: 'bar', key: 'cswarm-doctor', priority: 'medium' })
      return { text: line, isTextDisplayOnly: true as const, ...(status === 'FAIL' ? { exitCode: 1 } : {}) }
    }
    $.ui.toast(undefined, { place: 'bar', key: 'cswarm-doctor' })
    return { text: line, isTextDisplayOnly: true as const }
  }).catch(($, _e, next) => (
    recordHookFailure($, '/swarm-doctor', next.error),
    {
      text: 'Swarm doctor could not run; try `node dist/supervisor-cli.mjs doctor` by hand.',
      isTextDisplayOnly: true as const,
    }
  ))

  // /swarm-verify (person-only, 0 LLM tokens): the verify ledger's status, coverage, re-check or
  // mutation run, through the CLI's `verify` subcommand, scoped to the session repo. `lints`
  // (v0.1.16) shows the read-only agent-lint rule proposals mined from telemetry and lessons.
  on('command.run', { command: 'swarm-verify' }, async ($, e) => {
    const [first = 'status', ...rest] = e.args.trim().split(/\s+/).filter(word => word !== '')
    const sub = first.toLowerCase()
    if (!VERIFY_SUBCOMMANDS.has(sub)) return { text: 'Usage: /swarm-verify [status | cover | run | mutate | lints]', isTextDisplayOnly: true as const }
    const cwd = await cwdOf($)
    const out = await cli($, cwd, sub === 'lints' ? ['mine-lints', '--repo', cwd, '--json'] : ['verify', sub, ...rest, '--repo', cwd, '--json'])
    const lines = out.json !== null && Array.isArray(out.json.lines) ? out.json.lines.map(String) : []
    if (lines.length === 0) {
      const { code, message } = errorOf(out.json)
      return { text: `Swarm verify ${sub} could not run: ${code}: ${message}`, isTextDisplayOnly: true as const }
    }
    return { text: lines.join('\n'), isTextDisplayOnly: true as const }
  }).catch(($, _e, next) => (
    recordHookFailure($, '/swarm-verify', next.error),
    {
      text: 'Swarm verify could not run; try `node dist/supervisor-cli.mjs verify status` by hand.',
      isTextDisplayOnly: true as const,
    }
  ))

  // /swarm-mode (0 tokens, person-only): auto (default), strict (alias locked), off (aliases unlocked,
  // direct). Changing it never affects a running swarm: the guard holds edits and shell while it runs.
  on('command.run', { command: 'swarm-mode' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const mode = (await read($, governance)).mode
    if (arg === '' || arg === 'status') return { text: formatSwarmModeText(mode, false), isTextDisplayOnly: true as const }
    const next = parseGovernanceMode(arg)
    if (next === null) return { text: 'Usage: /swarm-mode [auto | strict | off]', isTextDisplayOnly: true as const }
    await update($, governance, () => ({ mode: next }))
    return { text: formatSwarmModeText(next, true), isTextDisplayOnly: true as const }
  }).catch(($, _e, next) => (
    recordHookFailure($, '/swarm-mode', next.error),
    {
      text: 'Could not change the swarm mode (unchanged).',
      isTextDisplayOnly: true as const,
    }
  ))

  on('command.run', { command: 'swarm' }, async ($, e) => {
    const goal = e.args.trim()
    if (goal === '') return { text: 'Usage: /swarm <goal>', isTextDisplayOnly: true as const }
    const state = await read($, ui)
    if (live !== null || isRunActive(state))
      return {
        text: `A swarm is already running (${phaseLabel(state)}); wait for it or /swarm-abort`,
        isTextDisplayOnly: true as const,
      }
    await dispatch($, { type: 'PROPOSAL_INVALIDATED' })
    // The goal is the person's next turn, counted here (the prompt.submit hook skips the Mod's own
    // prompts); a proposal made in that turn may launch at once. Submitted once this hook has
    // returned: a command hook may not wait on the turn it holds.
    $.clock.after(0, () => {
      void update($, control, current => ({ ...current, userTurn: current.userTurn + 1, fastTrackTurn: current.userTurn + 1 }))
        .then(() => $.prompt.submit({ text: `Fast track (cswarm /swarm): ${goal}`, asUser: true }))
        .catch(swallow($, 'mod_error', '/swarm could not submit the goal'))
    })
    return {
      text: 'Staging a swarm plan for this goal',
      isTextDisplayOnly: true as const,
    }
  }).catch(($, _e, next) => (
    recordHookFailure($, '/swarm', next.error),
    {
      text: 'Could not start /swarm.',
      isTextDisplayOnly: true as const,
    }
  ))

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
    const mode = (await read($, governance)).mode
    const blocked = mode === 'off' ? null : await blockedMissionOf($).catch(error => (swallow($, 'mod_error', 'routing hint: the blocked mission was unreadable')(error), null))
    return next({
      ...e,
      context: [...(e.context ?? []), formatRoutingHint(state, mode, blocked ?? undefined)],
    })
  }).catch(($, e, next) => (recordHookFailure($, 'prompt.submit', next.error), next(e)))

  // A collapsed cswarm row reads like a native one (v0.1.17): `● Propose mission(id · 4 files ·
  // 5 checks)` on the terminal once the call ends; the host's own row, with that one-line input,
  // while it runs, after an interrupt and on other surfaces. ctrl+o shows the full input.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const tool = cswarmToolOf(e.props.tool)
    if (tool === null || e.props.isExpanded === true) return next(e)
    const summary = toolRowSummary(tool, e.props.input)
    if (summary === null) return next(e)
    if (e.surface !== 'terminal' || e.props.isRunning || e.props.isInterrupted) {
      return next({ ...e, props: { ...e.props, input: { [summary.key]: summary.text } } })
    }
    return renderToolRow($.ui.resolve(e), TOOL_TITLES[tool], summary.text, e.props.isErrored)
  })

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
          const prior = await read($, ui)
          const next = await act({ type: 'ABORT_PRESSED', atMs })
          $.ui.status(formatStatusLine(next))
          if (next.phase === 'ABORTING') {
            await abortSwarm($, 'pane', prior)
          } else if (next.confirmingAbort) {
            $.clock.after(ABORT_LATCH_MS, () => {
              void update($, ui, current =>
                reduceUiState(current, {
                  type: 'ABORT_EXPIRED',
                  armedAtMs: atMs,
                }),
              )
                .then(after => $.ui.status(formatStatusLine(after)))
                .catch(swallow($, 'mod_error', 'the abort latch expiry failed'))
            })
          }
        },
        approve: async () => {
          $.ui.log(await approveNow($))
        },
        dismiss: async () => {
          await dispatch($, { type: 'PROPOSAL_DISMISSED' })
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
  }).catch(($, e, next) => (recordHookFailure($, 'ui.close', next.error), next(e)))
}
