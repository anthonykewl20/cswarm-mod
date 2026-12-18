// Supervisor CLI, JSON on stdout. Node only.
//   --version | --health
//   validate-mission --repo <path> (--mission <json-path | -> | --stdin | --mission-json <json>) [--preflight-json <json>]
//   propose --repo <path> (--stdin | --plan-json <json>)
//   check-approval --repo <path> --mission-hash <sha256>
//   scout --repo <path> --question <text> [--hints <csv> | --hints-json <json>]
//   run --repo <path> (--mission <json-path | -> | --from-board | --rerun-failed) [--approved-hash <sha256>] [--offline-fallback] [--detach]
//   resume --repo <path> [--offline-fallback] [--detach]   (run --from-board and run --rerun-failed are its aliases)
//     (--detach: start the run as a detached supervisor and answer its pid; follow it with `events`)
//   events --repo <path> [--since <seq>]   (the run stream after seq: events, last_seq, more, alive)
//   status --repo <path> [--json] [--milestone <milestone-id> [--failure-scope cone|milestone]]
//   abort --repo <path> [--kill] [--json]   (--kill: SIGKILL a supervisor that outlived its SIGTERM, then end the run)
//   reset --repo <path> [--force [--remove-worktrees]] [--json]   (--remove-worktrees: a clean worktree's git-ignored files go with it)
//   doctor [--repo <path>] [--json]
//   gh-read --repo <path> --args-json <json> [--gh-user <login>] [--gh-repo <owner/repo>]
//   mod-log --repo <path> --entries-json <json>
//   audit-workflows --repo <path> [--files-json <json>] [--json] [--no-linters] [--strict]
//   verify <status | cover [files...] | run [ids...] | mutate [ids...]> [--repo <path>] [--json]
//   mine-lints --repo <path> [--json]
//   stats --repo <path> [--milestone <id>] [--json]
//   calibrate --repo <path>... [--telemetry <jsonl-path>]... [--policy <path>] [--margin 1.25] [--min-samples 5] [--out <diff-path>]
//   plan-prep --repo <path> [--mission <json-path | ->] [--json]
//   lint --repo <path> [--base <ref>] [--literals-json <json-path>] [--allow-large-file] [--json]
//   trace <task-id | #ticket | n> --repo <path> [--json]   (a bare n: task n if one exists, else ticket n)
//   milestone import --repo <path> (--milestone <title|n> | --label <l> | --issues <n,...>) [--gh-repo <owner/name>] [--id <milestone-id>] [--gh-user <login>]
//   milestone tick --repo <path> --id <milestone-id> --dry-run [--max-slots <n>] [--failure-scope cone|milestone]
//   milestone policy --repo <path> --id <milestone-id> [--approval auto|per-batch|per-epic] [--failure-scope cone|milestone]
//     [--tolerated-failure-pct <0-100>] [--max-slots <n>] [--token-budget <n|none>] [--deadline <iso|none>] [--reason <text>]
//     (no policy flag: prints the policy; any: records the change as a MILESTONE_POLICY event;
//     --tolerated-failure-pct is stored but not enforced yet)
//   milestone approve --repo <path> --id <milestone-id> --subject <batch:<id> | epic:<n>>
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { validateBudgetPolicy } from '../shared/schemas'
import { CSWARM_MOD_NAME, CSWARM_MOD_VERSION } from '../shared/version'
import { FORCE_RESET_HINT } from '../shared/errors'
import { archiveIfTerminal, archiveTerminalBoard, isSupervisorAlive, quarantineStore, readBoard, saveTerminalEvent, UNREADABLE_STORE_CODES } from './board-store'
import type { BoardState } from '../shared/schemas'
import { formatDoctorLine, formatDoctorText, runDoctor } from './doctor'
import { writeRunReport } from './html-report'
import { normalizeMissionInput, validateMission } from './mission-validate'
import { preflightAndHydrate, preflightMission } from './preflight'
import { preflightCodes } from '../shared/preflight'
import { runScout } from './scout-runner'
import { runGhRead } from './gh-read'
import type { GhExec } from './gh-read'
import { auditDevopsFiles, formatAuditDigest } from './workflow-audit'
import { verifyMain } from './verify-ledger'
import { mineLintProposals } from './mine-lints'
import { formatAdvisoryStats } from './advisory-stats'
import { parseCalibrateArgs, runCalibrate } from './analyze-telemetry'
import { appendModDebugLog, parseModDebugBatch } from './mod-debug-log'
import { formatRepoStats, repoStats } from './obs/stats'
import { formatTrace, parseTraceTarget, traceRepo } from './obs/trace'
import { importMilestone, importSourceOf } from './milestone/import'
import { milestoneAt } from './milestone/model'
import { approve, policyOf, setPolicy } from './milestone/policy'
import { openEventLog, readEventLog } from './kernel/log'
import { dryRunTick, milestoneRank } from './reconcile/tick'
import { formatPlanScaffoldDigest, preparePlanScaffold } from './plan-prep'
import type { PlanScaffoldMission } from './plan-prep'
import { formatAgentLintFindings, loadAgentLintRules, runAgentLint } from './agent-lint'
import type { ChangedFile } from './agent-lint'
import { CswarmError, errorJson, isEntryPoint, messageOf, resolveRepoRoot } from './support'
import { thrownText } from '../shared/safe-json'
import { approvedMission, checkApproval, modStatus, proposeMission, unwrapProposal } from './mod-bridge'
import { SwarmEngine, requestAbort, statusReport } from './swarm-engine'
import { SdkAgentTransport } from './transport'
import { reapLeftoverVerifyGroups, verifyGroupDir } from './runtime/verify-activity'
import { launchDetached, openRunStream, prepareRunStream, readRunStream, runStreamState, runStreamSupervisor } from './run-stream'
import type { DetachedSpawn } from './run-stream'
import type { AgentTransport } from './transport'

type Check = { ok: boolean; detail: string }

/** Resolved against this file (dist/ or supervisor/), never the cwd, so the CLI runs from anywhere. */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const POLICY_PATH = join(ROOT, 'skills', 'task-budgeting', 'config', 'budget-policy.json')

export const USAGE = [
  'usage: supervisor-cli --version | --health',
  '       supervisor-cli validate-mission --repo <path> (--mission <json-path | -> | --stdin | --mission-json <json>) [--preflight-json <json>]',
  '       supervisor-cli propose --repo <path> (--stdin | --plan-json <json>)',
  '       supervisor-cli check-approval --repo <path> --mission-hash <sha256>',
  '       supervisor-cli scout --repo <path> --question <text> [--hints <csv> | --hints-json <json>]',
  '       supervisor-cli run --repo <path> (--mission <json-path | -> | --from-board | --rerun-failed) [--approved-hash <sha256>] [--offline-fallback] [--detach]',
  '       supervisor-cli resume --repo <path> [--offline-fallback] [--detach]',
  '       supervisor-cli events --repo <path> [--since <seq>]',
  '       supervisor-cli status --repo <path> [--json] [--milestone <milestone-id> [--failure-scope cone|milestone]]',
  '       supervisor-cli abort --repo <path> [--kill] [--json]',
  '       supervisor-cli reset --repo <path> [--force [--remove-worktrees]] [--json]   (--remove-worktrees: a clean worktree\'s git-ignored files go with it)',
  '       supervisor-cli doctor [--repo <path>] [--json]',
  '       supervisor-cli gh-read --repo <path> --args-json <json> [--gh-user <login>] [--gh-repo <owner/repo>]',
  '       supervisor-cli mod-log --repo <path> --entries-json <json>',
  '       supervisor-cli audit-workflows --repo <path> [--files-json <json>] [--json] [--no-linters] [--strict]',
  '       supervisor-cli verify <status | cover [files...] | run [ids...] | mutate [ids...]> [--repo <path>] [--json]',
  '       supervisor-cli mine-lints --repo <path> [--json]',
  '       supervisor-cli stats --repo <path> [--milestone <id>] [--json]',
  '       supervisor-cli calibrate --repo <path>... [--telemetry <jsonl-path>]... [--policy <path>] [--margin 1.25] [--min-samples 5] [--out <diff-path>]   (proposes a budget-policy diff; never writes the policy)',
  '       supervisor-cli plan-prep --repo <path> [--mission <json-path | ->] [--json]',
  '       supervisor-cli lint --repo <path> [--base <ref>] [--literals-json <json-path>] [--allow-large-file] [--json]',
  '       supervisor-cli trace <task-id | #ticket | n> --repo <path> [--json]   (bare n: task n if it exists, else ticket #n)',
  '       supervisor-cli milestone import --repo <path> (--milestone <title|n> | --label <l> | --issues <n,...>) [--gh-repo <owner/name>] [--id <milestone-id>] [--gh-user <login>]',
  '       supervisor-cli milestone tick --repo <path> --id <milestone-id> --dry-run [--max-slots <n>] [--failure-scope cone|milestone]',
  '       supervisor-cli milestone policy --repo <path> --id <milestone-id> [--approval auto|per-batch|per-epic] [--failure-scope cone|milestone] [--tolerated-failure-pct <0-100>] [--max-slots <n>] [--token-budget <n|none>] [--deadline <iso|none>] [--reason <text>]   (--tolerated-failure-pct is stored, not enforced yet)',
  '       supervisor-cli milestone approve --repo <path> --id <milestone-id> --subject <batch:<id> | epic:<n>>',
].join('\n')

function checkNode(): Check {
  const major = Number(process.versions.node.split('.')[0])
  return { ok: major >= 24, detail: `node ${process.versions.node} (need >= 24)` }
}

function checkPolicy(): Check {
  try {
    const parsed: unknown = JSON.parse(readFileSync(POLICY_PATH, 'utf8'))
    const verdict = validateBudgetPolicy(parsed)
    return verdict.ok
      ? { ok: true, detail: `valid: ${POLICY_PATH}` }
      : { ok: false, detail: verdict.errors.join('; ') }
  } catch (error) {
    return { ok: false, detail: `unreadable ${POLICY_PATH}: ${thrownText(error)}` }
  }
}

function checkCanonical(): Check {
  const json = canonicalJson({ b: [1, { d: true, c: null }], a: 'x' })
  const path = normalizeRepoPath('./src//a.ts:3-9')
  const ok = json === '{"a":"x","b":[1,{"c":null,"d":true}]}' && path.ok && path.canonicalSpec === 'src/a.ts:3-9'
  return { ok, detail: ok ? 'canonicalJson and normalizeRepoPath self-test passed' : 'self-test failed' }
}

function checkSdk(): Check {
  try {
    // Resolves relative to this file, so it finds the install next to dist/ (not the cwd's).
    const require = createRequire(import.meta.url)
    const entry = require.resolve('@anthropic-ai/claude-agent-sdk')
    const pkg = JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8')) as { version?: string }
    return { ok: pkg.version === '0.3.339', detail: `@anthropic-ai/claude-agent-sdk ${pkg.version ?? '?'} (pinned 0.3.339), not loaded` }
  } catch (error) {
    return { ok: false, detail: `SDK not resolvable: ${thrownText(error)}` }
  }
}

// ---------------------------------------------------------------------------------------------
// Flags

function parseFlags(argv: readonly string[], allowed: readonly string[], required: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string
    if (!allowed.includes(flag)) throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(flag)}`)
    if (flags[flag] !== undefined) throw new CswarmError('USAGE', `${flag} given twice`)
    const next = argv[i + 1]
    if (next === undefined || (next.startsWith('--') && next !== '-')) throw new CswarmError('USAGE', `${flag} needs a value`)
    flags[flag] = next
    i++
  }
  const missing = required.filter(flag => flags[flag] === undefined)
  if (missing.length > 0) throw new CswarmError('USAGE', `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} required`)
  return flags
}

// ---------------------------------------------------------------------------------------------
// validate-mission

export { checkScope, normalizeMissionInput, validateMission } from './mission-validate'
export type { MissionValidation } from './mission-validate'

const MILESTONE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** `--failure-scope`, checked: cone or milestone, or undefined when not given. */
function failureScopeOf(scope: string | undefined): 'cone' | 'milestone' | undefined {
  if (scope !== undefined && scope !== 'cone' && scope !== 'milestone') throw new CswarmError('USAGE', `--failure-scope must be cone or milestone, got ${JSON.stringify(scope)}`)
  return scope
}

/** An imported milestone's directory (`.swarm/milestones/<id>`); USAGE for a bad id, MILESTONE_NOT_IMPORTED for none there. */
function milestoneDirOf(repo: string, id: string, flag = '--milestone'): string {
  if (!MILESTONE_ID.test(id)) throw new CswarmError('USAGE', `${flag} ${JSON.stringify(id)} is not a milestone id`)
  const dir = join(resolveRepoRoot(repo), '.swarm', 'milestones', id)
  if (milestoneAt(dir) !== 'imported') throw new CswarmError('MILESTONE_NOT_IMPORTED', `no imported milestone log at ${dir}`)
  return dir
}

/** `milestone policy` flags -> a policy patch (checked by milestone/policy.ts); `none` clears a budget or deadline. */
const POLICY_FLAGS: Readonly<Record<string, (value: string) => [string, unknown]>> = {
  '--approval': value => ['approval', value],
  '--failure-scope': value => ['failure_scope', value],
  '--tolerated-failure-pct': value => ['tolerated_failure_pct', value.trim() === '' ? Number.NaN : Number(value)],
  '--max-slots': value => ['max_slots', value.trim() === '' ? Number.NaN : Number(value)],
  '--token-budget': value => ['token_budget', value === 'none' ? null : value.trim() === '' ? Number.NaN : Number(value)],
  '--deadline': value => ['deadline', value === 'none' ? null : value],
}

/** Runs `use` with the milestone's log open for writing (ALREADY_RUNNING while another writer holds it). */
function withMilestoneLog<T>(dir: string, use: (log: ReturnType<typeof openEventLog>) => T): T {
  const log = openEventLog(dir, { runId: 'supervisor-cli' })
  try {
    return use(log)
  } finally {
    log.close()
  }
}

function readMissionInput(source: string): unknown {
  let text: string
  try {
    text = source === '-' ? readFileSync(0, 'utf8') : readFileSync(source, 'utf8')
  } catch (error) {
    throw new CswarmError('INVALID_MISSION', `cannot read the mission from ${source === '-' ? 'stdin' : source}: ${messageOf(error)}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new CswarmError('INVALID_MISSION', `the mission is not valid JSON: ${messageOf(error)}`)
  }
}

function parseJsonFlag(text: string, flag: string, code: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new CswarmError(code, `${flag} is not valid JSON: ${messageOf(error)}`)
  }
}

function hintsFromJson(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new CswarmError('USAGE', '--hints-json must be a JSON array of strings')
  return value.map(hint => hint.trim()).filter(hint => hint !== '')
}

// ---------------------------------------------------------------------------------------------
// plan-prep and lint (v0.1.16 Michelin, $0)

/** The newest of `.swarm/proposed-mission.json` and `.swarm/board.json` that holds a mission; else an empty mission. */
function latestMission(root: string): PlanScaffoldMission {
  const found: { mtimeMs: number; value: Record<string, unknown> }[] = []
  for (const name of ['proposed-mission.json', 'board.json']) {
    const path = join(root, '.swarm', name)
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
      if (typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as { mission?: unknown }).mission === 'object') {
        found.push({ mtimeMs: statSync(path).mtimeMs, value: value as Record<string, unknown> })
      }
    } catch {
      // Absent or unreadable: not a mission.
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return (found[0]?.value ?? {}) as PlanScaffoldMission
}

const LINT_CLI_MAX_FILE_BYTES = 1024 * 1024

// Sync is safe: `supervisor-cli lint` is a one-shot $0 command, off the supervisor's wave path. Its git
// calls (diff --name-only, ls-files, show) are read-only and run with optional locks off, so they take
// no lock and have none to retry.
function gitOut(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } })
}

/** Changed files of the working tree against `base` (tracked diff plus untracked), before = `base`'s blob or ''. */
function workingTreeChanges(root: string, base: string): ChangedFile[] {
  let names: string[]
  try {
    names = [...gitOut(root, ['diff', '--name-only', '-z', base, '--']).split('\0'), ...gitOut(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')]
  } catch (error) {
    throw new CswarmError('GIT_FAILED', `git could not diff against ${JSON.stringify(base)}: ${messageOf(error).split('\n')[0] ?? ''}`)
  }
  const out: ChangedFile[] = []
  for (const path of [...new Set(names.filter(name => name !== ''))].sort()) {
    let after = ''
    try {
      // As the in-loop lint: a symlink or other non-regular file is never followed or read.
      const abs = join(root, ...path.split('/'))
      const stat = lstatSync(abs)
      if (stat.isSymbolicLink()) continue
      if (stat.isFile() && stat.size <= LINT_CLI_MAX_FILE_BYTES) after = readFileSync(abs, 'utf8')
    } catch {
      after = ''
    }
    let before = ''
    try {
      before = gitOut(root, ['show', `${base}:${path}`])
    } catch {
      before = ''
    }
    out.push({ path, before, after })
  }
  return out
}

function literalsFromFile(path: string): string[] {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    throw new CswarmError('USAGE', `--literals-json ${path}: ${messageOf(error)}`)
  }
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new CswarmError('USAGE', '--literals-json must name a JSON file holding an array of strings')
  return value
}

// ---------------------------------------------------------------------------------------------
// main

/** v0.1.18: set once the event pipe's reader is gone (EPIPE); later events are dropped. */
let stdoutGone = false

function write(value: unknown): void {
  if (stdoutGone) return
  process.stdout.write(`${canonicalJson(value)}\n`)
}

/**
 * v0.1.18: a supervisor whose session died hard (no SIGTERM) used to crash on its next event write
 * (an unhandled EPIPE), wherever it was: even between a staging merge and the board write recording
 * it. With this guard it finishes the run headless; the board, report and logs on disk tell the next
 * session what happened. Any other stdout error still throws.
 */
export function guardStdoutPipe(stream: NodeJS.WriteStream = process.stdout): void {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') throw error
    stdoutGone = true
  })
}

/** Boolean switches out of argv (parseFlags only knows valued flags). */
function takeSwitches(argv: readonly string[], switches: readonly string[]): { rest: string[]; on: Set<string> } {
  const on = new Set<string>()
  const rest: string[] = []
  for (const arg of argv) {
    if (switches.includes(arg)) {
      if (on.has(arg)) throw new CswarmError('USAGE', `${arg} given twice`)
      on.add(arg)
    } else {
      rest.push(arg)
    }
  }
  return { rest, on }
}

export type CliDeps = {
  transport?: AgentTransport
  cacheStaggerMs?: number
  handleSignals?: boolean
  ghExec?: GhExec
  spawnDetached?: DetachedSpawn
  /** #82: how `abort` signals a detached run's process group (`-pid`); default process.kill. #83: `abort --kill` sends SIGKILL. */
  killGroup?: (pid: number, signal?: NodeJS.Signals) => void
  /** #83: the wait between two liveness checks after `abort --kill`; default a timer. */
  sleep?: (ms: number) => Promise<void>
}

/** #83: how long `abort --kill` waits for a SIGKILLed supervisor to be gone, and how often it looks. */
const KILL_WAIT_MS = 5_000
const KILL_POLL_MS = 100

/** A process group's signal (`-pid`); a supervisor that leads no group (a run without --detach) gets it alone. */
function signalGroup(pid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
  try {
    process.kill(-pid, signal)
  } catch {
    process.kill(pid, signal)
  }
}

/** #83: every live supervisor of this repo: the board's (pid and start ticks) and the run stream's. Never this process. */
function liveSupervisors(repoRoot: string): number[] {
  let board: BoardState | undefined
  try {
    board = readBoard(repoRoot)
  } catch {
    // No board, or none readable: the run stream may still name one.
  }
  const pids = [board !== undefined && isSupervisorAlive(board) ? board.supervisor_pid : undefined, runStreamSupervisor(repoRoot) ?? undefined]
  return [...new Set(pids.filter((pid): pid is number => pid !== undefined && pid !== process.pid))]
}

/** Whether any process is left in group `pgid` (a signal 0 to the group; EPERM: someone's, so alive). */
function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

/** Polls `left` until it answers none, at most KILL_WAIT_MS; answers what is still left. */
async function waitUntilNone<T>(left: () => T[], sleep: (ms: number) => Promise<void>): Promise<T[]> {
  let still = left()
  for (let waited = 0; still.length > 0 && waited < KILL_WAIT_MS; waited += KILL_POLL_MS) {
    await sleep(KILL_POLL_MS)
    still = left()
  }
  return still
}

/**
 * #83 (audit F6): `abort --kill`, the Mod's escalation once an aborted supervisor outlived its SIGTERM.
 * SIGKILL to each live supervisor's process group and a bounded wait for them to be gone. Then the
 * verify groups the run recorded (#22's journal, `.swarm/verify-groups/`) are reaped by
 * reapLeftoverVerifyGroups, which kills only a group positively identified as the recorded one, with
 * a bounded wait for them too. Only then is the run ended as an orphaned one (requestAbort: partial
 * diffs saved, worktrees removed, board ABORTED). Whatever is still alive after a wait (`pid N`, or
 * `group N` for a verify group, also one whose recorded owner still runs) is named in `survived`,
 * and nothing is cleaned under it.
 */
async function killAndRecover(repoRoot: string, deps: CliDeps): Promise<Record<string, unknown>> {
  const signal = deps.killGroup ?? signalGroup
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const killed = liveSupervisors(repoRoot)
  for (const pid of killed) {
    try {
      signal(pid, 'SIGKILL')
    } catch {
      // It may have exited between the check and the signal.
    }
  }
  const supervisors = await waitUntilNone(() => liveSupervisors(repoRoot), sleep)
  if (supervisors.length > 0) return { status: 'ABORTING', signalled: true, killed, survived: supervisors.map(pid => `pid ${pid}`) }
  // The supervisor is gone, so every record it left names a dead owner: the reaper kills those groups.
  const reap = reapLeftoverVerifyGroups(verifyGroupDir(repoRoot), pgid => signal(pgid, 'SIGKILL'))
  const groups = await waitUntilNone(() => reap.killed.filter(isGroupAlive), sleep)
  const survived = [...groups, ...reap.live].map(pgid => `group ${pgid}`)
  const base = { killed, verify_groups_killed: reap.killed, survived }
  if (survived.length > 0) return { status: 'ABORTING', signalled: true, ...base }
  try {
    return { ...(await requestAbort(repoRoot)), ...base }
  } catch (error) {
    // No board (a launch killed before initBoard) or a held one: nothing more to end.
    if (error instanceof CswarmError) return { status: error.code, signalled: killed.length > 0, ...base }
    throw error
  }
}

/**
 * #82: the detached supervisor a board does not (yet) name: a fresh launch before initBoard (no
 * board), or a re-run whose board still names the previous, dead supervisor. Null when the board's
 * own supervisor is alive (the board's abort handles it) or no run-stream supervisor lives.
 */
function unboardedSupervisor(repoRoot: string): number | null {
  try {
    const board = readBoard(repoRoot)
    if (board.supervisor_pid !== undefined && board.supervisor_pid !== process.pid && isSupervisorAlive(board)) return null
  } catch {
    // No board, or none readable: only the run stream can name the supervisor.
  }
  const pid = runStreamSupervisor(repoRoot)
  return pid === null || pid === process.pid ? null : pid
}

/** This CLI's own entry (dist/supervisor-cli.mjs once built): what a detached run starts. */
const CLI_ENTRY = fileURLToPath(import.meta.url)
/** Internal: the switch `run --detach` starts its child with (the run stream is already prepared for it). */
const DETACHED_CHILD = '--detached'

export async function main(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const [command, ...rest] = argv
  try {
    if (command === '--version' && rest.length === 0) {
      write({ name: CSWARM_MOD_NAME, version: CSWARM_MOD_VERSION })
      return 0
    }
    if (command === '--health' && rest.length === 0) {
      const checks = { node: checkNode(), budgetPolicy: checkPolicy(), canonical: checkCanonical(), sdk: checkSdk() }
      const ok = Object.values(checks).every(check => check.ok)
      write({ name: CSWARM_MOD_NAME, version: CSWARM_MOD_VERSION, ok, checks })
      return ok ? 0 : 1
    }
    if (command === 'validate-mission' || command === 'propose') {
      const { rest: valued, on } = takeSwitches(rest, ['--stdin'])
      const proposing = command === 'propose'
      const flags = proposing ? parseFlags(valued, ['--repo', '--plan-json'], ['--repo']) : parseFlags(valued, ['--repo', '--mission', '--mission-json', '--preflight-json'], ['--repo'])
      const inline = proposing ? flags['--plan-json'] : flags['--mission-json']
      const sources = [on.has('--stdin'), flags['--mission'] !== undefined, inline !== undefined].filter(Boolean).length
      if (sources !== 1) throw new CswarmError('USAGE', proposing ? 'propose needs exactly one of --stdin or --plan-json' : 'validate-mission needs exactly one of --mission, --stdin or --mission-json')
      const repo = flags['--repo'] as string
      const given = flags['--mission'] !== undefined ? readMissionInput(flags['--mission']) : inline !== undefined ? parseJsonFlag(inline, proposing ? '--plan-json' : '--mission-json', 'INVALID_MISSION') : readMissionInput('-')
      // In-repo absolute scope paths made relative, omitted acceptance and anchor_hash filled in;
      // everything else is left for the strict gate below.
      const raw = normalizeMissionInput(repo, given)
      // The Mod's forms (--stdin, --mission-json, propose) stage a plan for /approve, so they pass the
      // Pre-Proposal Readiness Gate first; --mission (a person's file, the engine's Mode A) does not.
      const staging = flags['--mission'] === undefined
      const top = typeof given === 'object' && given !== null && !Array.isArray(given) ? (given as Record<string, unknown>) : {}
      const extra = flags['--preflight-json'] === undefined ? {} : (parseJsonFlag(flags['--preflight-json'], '--preflight-json', 'USAGE') as Record<string, unknown> | null) ?? {}
      const envVerified = typeof extra.env_verified === 'string' ? extra.env_verified : typeof top.env_verified === 'string' ? top.env_verified : undefined
      // v0.1.16 hermetic bridge: tickets and spec_file ride along; a structurally valid plan that
      // passes the $0 rules also has its tickets fetched read-only into .swarm/context/<id>-context.md.
      const ticketsOf = (value: unknown) => (Array.isArray(value) ? value.filter((n): n is number => typeof n === 'number') : undefined)
      const tickets = ticketsOf(extra.tickets) ?? ticketsOf(top.tickets)
      const specFile = typeof extra.spec_file === 'string' ? extra.spec_file : typeof top.spec_file === 'string' ? top.spec_file : undefined
      const extras = {
        ...(envVerified === undefined ? {} : { env_verified: envVerified }),
        allow_large_scope: extra.allow_large_scope === true || top.allow_large_scope === true,
        ...(tickets === undefined ? {} : { tickets }),
        ...(specFile === undefined ? {} : { spec_file: specFile }),
      }
      const checked = validateMission(repo, raw)
      const preflight = !staging ? undefined : checked.ok ? await preflightAndHydrate(repo, raw, extras) : preflightMission(repo, raw, extras)
      if (preflight !== undefined && !preflight.ok) {
        // The structural gate's errors first (as before), then every readiness problem.
        const codes = preflightCodes(preflight.failures)
        const errors = [...(checked.errors ?? []), ...preflight.failures.map(failure => `${failure.code}: ${failure.detail}`)]
        write({ ok: false, code: codes[0], codes, errors, preflight: preflight.summary })
        return 1
      }
      // A valid new mission archives a finished run's board first (never an active or orphaned one).
      const archived = checked.ok ? await archiveIfTerminal(resolveRepoRoot(repo)) : undefined
      const archivedFrom = archived?.archived === true ? { archived_board: archived.archive_dir } : {}
      // The Mod's forms also write .swarm/proposed-mission.json when valid.
      const result = staging ? proposeMission(repo, raw) : checked
      // The mission as validated (and, for the Mod's forms, as stored), so the brief shows what was locked.
      write({ ...result, ...archivedFrom, ...(result.ok ? { mission: raw } : {}), ...(preflight === undefined ? {} : { preflight: preflight.summary }) })
      return result.ok ? 0 : 1
    }
    if (command === 'check-approval') {
      const flags = parseFlags(rest, ['--repo', '--mission-hash'], ['--repo', '--mission-hash'])
      const result = checkApproval(flags['--repo'] as string, flags['--mission-hash'] as string)
      write(result)
      return result.ok ? 0 : 1
    }
    if (command === 'scout') {
      const flags = parseFlags(rest, ['--repo', '--question', '--hints', '--hints-json'], ['--repo', '--question'])
      if (flags['--hints'] !== undefined && flags['--hints-json'] !== undefined) throw new CswarmError('USAGE', 'give --hints or --hints-json, not both')
      const hints =
        flags['--hints-json'] !== undefined
          ? hintsFromJson(parseJsonFlag(flags['--hints-json'], '--hints-json', 'USAGE'))
          : flags['--hints'] === undefined
            ? []
            : flags['--hints'].split(',').map(hint => hint.trim()).filter(hint => hint !== '')
      const result = await runScout({ repoRoot: flags['--repo'] as string, question: flags['--question'] as string, hints })
      write(result)
      return result.ok ? 0 : 1
    }
    if (command === 'run' || command === 'resume') {
      const modes = ['--offline-fallback', '--detach', DETACHED_CHILD]
      const { rest: valued, on } = takeSwitches(rest, command === 'resume' ? modes : ['--from-board', '--rerun-failed', ...modes])
      const flags = parseFlags(valued, command === 'resume' ? ['--repo'] : ['--repo', '--mission', '--approved-hash'], ['--repo'])
      // #13: --from-board and --rerun-failed are aliases of resume, the one replay path (removed in E14).
      const resume = command === 'resume' || on.has('--from-board') || on.has('--rerun-failed')
      if (command === 'run' && [on.has('--from-board'), on.has('--rerun-failed'), flags['--mission'] !== undefined].filter(Boolean).length !== 1) throw new CswarmError('USAGE', 'run needs exactly one of --mission, --from-board or --rerun-failed')
      if (flags['--approved-hash'] !== undefined && flags['--mission'] === undefined) throw new CswarmError('USAGE', '--approved-hash goes with --mission')
      if (on.has('--detach') && on.has(DETACHED_CHILD)) throw new CswarmError('USAGE', `--detach and ${DETACHED_CHILD} cannot go together`)
      if (on.has('--detach') && flags['--mission'] === '-') throw new CswarmError('USAGE', '--detach needs the mission in a file, not on stdin')
      // #84 (audit F5): the approved plan is checked before the engine exists, so a swapped proposal starts nothing.
      const approved = flags['--approved-hash'] === undefined ? undefined : approvedMission(flags['--repo'] as string, readMissionInput(flags['--mission'] as string), flags['--approved-hash'])
      const repoRoot = resolveRepoRoot(flags['--repo'] as string)
      if (on.has('--detach')) {
        // #82 (design §3.10): the run goes on in its own session, its output in a log file; the Mod
        // follows its events with `events --since`. The child re-checks the approval itself.
        const childArgv = [process.execPath, ...process.execArgv, CLI_ENTRY, command, ...argv.slice(1).filter(arg => arg !== '--detach'), DETACHED_CHILD]
        const launched = launchDetached(repoRoot, childArgv, deps.spawnDetached)
        write({ ok: true, detached: true, pid: launched.pid, since: launched.since })
        return 0
      }
      if (on.has(DETACHED_CHILD)) {
        // L4: a hangup is not an abort; only SIGTERM / SIGINT (and /swarm-abort) stop a detached run.
        process.on('SIGHUP', () => undefined)
      } else {
        prepareRunStream(repoRoot)
      }
      const stream = openRunStream(repoRoot)
      try {
        const apiKey = process.env.ANTHROPIC_API_KEY
        const engine = new SwarmEngine({
          repoRoot: flags['--repo'] as string,
          transport: deps.transport ?? new SdkAgentTransport(),
          ...(deps.cacheStaggerMs === undefined ? {} : { cacheStaggerMs: deps.cacheStaggerMs }),
          handleSignals: deps.handleSignals ?? true,
          measure: { offlineFallback: on.has('--offline-fallback'), ...(apiKey === undefined || apiKey === '' ? {} : { apiKey }) },
          onEvent: event => {
            // #82: a detached run's stdout is its log file: events go to the run stream only, so the
            // log's tail stays diagnostics (stderr, the final result line), never event JSON.
            if (!on.has(DETACHED_CHILD)) write(event)
            // #82: the run stream the Mod follows (`events --since`), whatever became of stdout.
            stream.append(event)
            // v0.1.18: a session that restarted while this run went on reads its end from disk.
            saveTerminalEvent(repoRoot, event)
          },
        })
        const result = resume ? await engine.resume() : await engine.runMission(approved ?? unwrapProposal(flags['--repo'] as string, readMissionInput(flags['--mission'] as string)))
        write({ result: { status: result.status, ...(result.reason === undefined ? {} : { reason: result.reason }) } })
        return result.status === 'DONE' || result.status === 'NEEDS_USER' ? 0 : 1
      } finally {
        stream.close()
      }
    }
    if (command === 'events') {
      // #82: the run stream after --since (default 0, the whole run), one page at a time. Read-only.
      const flags = parseFlags(rest, ['--repo', '--since'], ['--repo'])
      const since = flags['--since'] === undefined ? 0 : Number(flags['--since'])
      if (!(Number.isSafeInteger(since) && since >= 0)) throw new CswarmError('USAGE', `--since must be a seq (an integer >= 0), got ${JSON.stringify(flags['--since'])}`)
      write({ ok: true, ...readRunStream(resolveRepoRoot(flags['--repo'] as string), since) })
      return 0
    }
    if (command === 'status') {
      const { rest: valued, on } = takeSwitches(rest, ['--json'])
      const flags = parseFlags(valued, ['--repo', '--milestone', '--failure-scope'], ['--repo'])
      if (flags['--milestone'] === undefined && flags['--failure-scope'] !== undefined) throw new CswarmError('USAGE', 'status --failure-scope needs --milestone')
      if (flags['--milestone'] !== undefined) {
        // v0.2 E5.9 (#179): the milestone's ready set, ranked as the scheduler ranks it (rank, critical path, overdue).
        const dir = milestoneDirOf(flags['--repo'] as string, flags['--milestone'])
        const scope = failureScopeOf(flags['--failure-scope'])
        write({ milestone_id: flags['--milestone'], ...milestoneRank(dir, scope === undefined ? {} : { failureScope: scope }) })
        return 0
      }
      // --json: the Mod's form, which also answers when there is no board (hasBoard: false). #82: the
      // run stream's last seq is read before the board, so a reattach that follows from it misses no event.
      if (on.has('--json')) {
        const runStream = runStreamState(resolveRepoRoot(flags['--repo'] as string))
        write({ ...modStatus(flags['--repo'] as string), run_stream: runStream })
      } else {
        write(statusReport(flags['--repo'] as string))
      }
      return 0
    }
    if (command === 'abort') {
      const { rest: valued, on } = takeSwitches(rest, ['--json', '--kill'])
      const flags = parseFlags(valued, ['--repo'], ['--repo'])
      const repoRoot = resolveRepoRoot(flags['--repo'] as string)
      if (on.has('--kill')) {
        write(await killAndRecover(repoRoot, deps))
        return 0
      }
      // #82: a run the board does not name yet is live, not orphaned: stop its process group (the
      // detached child leads it) and touch nothing else; its end shows in the run stream.
      const unboarded = unboardedSupervisor(repoRoot)
      if (unboarded !== null) {
        try {
          ;(deps.killGroup ?? signalGroup)(unboarded)
        } catch {
          // It may have exited between the check and the signal.
        }
        write({ status: 'ABORTING', signalled: true, supervisor_pid: unboarded, cleaned_workers: [], partial_diffs: [], finalized_ledger_entries: [] })
        return 0
      }
      write(await requestAbort(flags['--repo'] as string))
      return 0
    }
    if (command === 'reset') {
      const { rest: valued, on } = takeSwitches(rest, ['--json', '--force', '--remove-worktrees'])
      const flags = parseFlags(valued, ['--repo'], ['--repo'])
      const repo = flags['--repo'] as string
      // #237: opt-in, and only beside --force: a quarantine also removes the run's .swarm/wt/ worktrees and swarm/*, swarm-wt/* branches.
      // When no quarantine happens (a readable store is archived instead) the result says so: never a silent no-op.
      const skipped = (detail: string) => (removeWorktrees ? { cleanup: { skipped: 'store_readable', detail } } : {})
      const removeWorktrees = on.has('--remove-worktrees')
      if (removeWorktrees && !on.has('--force')) throw new CswarmError('USAGE', 'reset --remove-worktrees needs --force')
      // Ends an orphaned run (partial diffs, PARTIAL_ON_ABORT) or archives a finished one; refuses a live one.
      let result: Awaited<ReturnType<typeof archiveTerminalBoard>>
      try {
        result = await archiveTerminalBoard(repo, { allowOrphaned: true, onOrphanEnded: root => void writeRunReport(root) })
      } catch (error) {
        // #14 (audit F32): a store nobody can read is moved to .swarm/quarantine/<ts>/ with --force, never hand-deleted.
        if (!(error instanceof CswarmError) || !UNREADABLE_STORE_CODES.has(error.code)) throw error
        if (!on.has('--force')) throw new CswarmError(error.code, `${error.headline}. ${FORCE_RESET_HINT}`, error.details)
        const options = removeWorktrees ? { removeWorktrees, onCleanupPlan: (plan: unknown) => write({ cleanup_plan: plan }) } : {}
        const quarantined = await quarantineStore(repo, `${error.code}: ${error.headline}`, options)
        write({ ok: true, ...quarantined, ...(quarantined.quarantined ? {} : skipped('the store read cleanly under the lock, so nothing was quarantined or removed')) })
        return 0
      }
      write({ ok: true, ...result, ...skipped('the store was readable and was archived, not quarantined; no worktree or branch was removed') })
      return 0
    }
    if (command === 'doctor') {
      // $0, offline, < 500 ms: the install (dist freshness, node, git, versions, policy) and, with --repo, the repo's .swarm/.
      const { rest: valued, on } = takeSwitches(rest, ['--json'])
      const flags = parseFlags(valued, ['--repo'], [])
      const report = runDoctor(flags['--repo'] === undefined ? {} : { repo: flags['--repo'] })
      if (on.has('--json')) write({ ...report, line: formatDoctorLine(report) })
      else process.stdout.write(`${formatDoctorText(report)}\n`)
      return report.ok ? 0 : 1
    }
    if (command === 'mod-log') {
      // $0, offline (#103): the Mod (no fs) adds a batch of swallowed errors to .swarm/mod-debug.json (bounded).
      const flags = parseFlags(rest, ['--repo', '--entries-json'], ['--repo', '--entries-json'])
      const log = appendModDebugLog(resolveRepoRoot(flags['--repo'] as string), parseModDebugBatch(parseJsonFlag(flags['--entries-json'] as string, '--entries-json', 'USAGE')))
      write({ ok: true, counters: log.counters, lines: log.lines.length })
      return 0
    }
    if (command === 'gh-read') {
      // $0, read-only: one gh query through execFile (shared/gh-policy.ts decides what may run).
      const flags = parseFlags(rest, ['--repo', '--args-json', '--gh-user', '--gh-repo'], ['--repo', '--args-json'])
      let args: unknown
      try {
        args = JSON.parse(flags['--args-json'] as string) as unknown
      } catch {
        args = undefined
      }
      const result = await runGhRead({ repoRoot: flags['--repo'] as string, args, ghUser: flags['--gh-user'], repo: flags['--gh-repo'] })
      write(result)
      return result.ok ? 0 : 1
    }
    if (command === 'audit-workflows') {
      // $0, offline: DEVOPS-01..08 over .github/ and CODEOWNERS (plus actionlint / zizmor when installed).
      const { rest: valued, on } = takeSwitches(rest, ['--json', '--no-linters', '--strict'])
      const flags = parseFlags(valued, ['--repo', '--files-json'], ['--repo'])
      const files = flags['--files-json'] === undefined ? undefined : parseJsonFlag(flags['--files-json'], '--files-json', 'USAGE')
      if (files !== undefined && (!Array.isArray(files) || !files.every(item => typeof item === 'string'))) throw new CswarmError('USAGE', '--files-json must be a JSON array of repo paths')
      const root = resolveRepoRoot(flags['--repo'] as string)
      // A whole-repo audit reports DEVOPS-03/05 on untouched files as warnings; named files count as
      // touched, and --strict (v0.1.16) makes them blocking for the whole repo too.
      const report = auditDevopsFiles(root, files as string[] | undefined, { touched: files !== undefined || on.has('--strict'), linters: !on.has('--no-linters') })
      if (on.has('--json')) write({ ok: report.blocking === 0, ...report })
      else process.stdout.write(`${formatAuditDigest(report, 60)}\n`)
      return report.blocking === 0 ? 0 : 1
    }
    if (command === 'verify') {
      // $0, offline: the git-tracked verify/ledger.tsv (status < 30 ms, cover, run, mutate).
      return await verifyMain(rest, text => process.stdout.write(`${text}\n`), process.cwd())
    }
    if (command === 'mine-lints') {
      // $0, offline, read-only (v0.1.16): verify/agent-lint.json rule proposals mined from
      // .swarm/telemetry/outcomes.jsonl and .swarm/lessons.jsonl. Never writes a file.
      const { rest: valued, on } = takeSwitches(rest, ['--json'])
      const flags = parseFlags(valued, ['--repo'], ['--repo'])
      const mined = mineLintProposals(resolveRepoRoot(flags['--repo'] as string))
      if (on.has('--json')) write({ ok: true, proposals: mined.proposals, lines: mined.lines })
      else process.stdout.write(`${mined.lines.join('\n')}\n`)
      return 0
    }
    if (command === 'stats') {
      // $0, offline, read-only (v0.2 E10.7b #147, E13.2 #100): each advisory rule's precision, from
      // .swarm/telemetry/advisories.jsonl against outcomes.jsonl, and from the kernel event logs the
      // failure codes by class, ladder rung outcomes, cost by role and per-batch success. Never writes a file.
      const { rest: valued, on } = takeSwitches(rest, ['--json'])
      const flags = parseFlags(valued, ['--repo', '--milestone'], ['--repo'])
      const stats = repoStats(resolveRepoRoot(flags['--repo'] as string), flags['--milestone'] === undefined ? {} : { milestone: flags['--milestone'] })
      const { advisories, ...report } = stats
      if (on.has('--json')) write({ ok: true, advisories: advisories.advisories, malformed_lines: advisories.malformed_lines, rules: advisories.rules, ...report })
      else process.stdout.write(`${formatRepoStats(stats, formatAdvisoryStats(advisories)).join('\n')}\n`)
      return 0
    }
    if (command === 'calibrate') {
      // $0, offline (v0.2 E11.4 #37): tier budgets from outcomes.jsonl across repos (p95 x margin),
      // answered as a proposed budget-policy.json diff. Never writes the policy; --out gets the diff only.
      write({ ok: true, ...runCalibrate(parseCalibrateArgs(rest)) })
      return 0
    }
    if (command === 'plan-prep') {
      // $0, offline, < 100 ms (v0.1.16): literals, import topology, one-way doors and narrowing tools.
      const { rest: valued, on } = takeSwitches(rest, ['--json'])
      const flags = parseFlags(valued, ['--repo', '--mission'], ['--repo'])
      const root = resolveRepoRoot(flags['--repo'] as string)
      const mission = flags['--mission'] === undefined ? latestMission(root) : (readMissionInput(flags['--mission']) as PlanScaffoldMission)
      const scaffold = preparePlanScaffold(root, mission)
      const digest = formatPlanScaffoldDigest(scaffold)
      if (on.has('--json')) write({ ok: true, scaffold, digest })
      else process.stdout.write(`${digest}\n`)
      return 0
    }
    if (command === 'lint') {
      // $0, offline (v0.1.16): the in-loop agent lint over the working tree's changes against --base.
      const { rest: valued, on } = takeSwitches(rest, ['--json', '--allow-large-file'])
      const flags = parseFlags(valued, ['--repo', '--base', '--literals-json'], ['--repo'])
      const root = resolveRepoRoot(flags['--repo'] as string)
      const base = flags['--base'] ?? 'HEAD'
      if (base.startsWith('-') || /[\s\0]/.test(base)) throw new CswarmError('USAGE', `--base ${JSON.stringify(base)} is not a git ref`)
      const specLiterals = flags['--literals-json'] === undefined ? [] : literalsFromFile(flags['--literals-json'])
      const loaded = loadAgentLintRules(root)
      const changed = workingTreeChanges(root, base)
      // v0.1.16 audit: a bad rules file is a blocking LINT_CONFIG_INVALID finding (exit 1), never "clean".
      const findings = runAgentLint({ repoRoot: root, cwd: root, changedFiles: changed, specLiterals, allowLargeFile: on.has('--allow-large-file'), rules: loaded.rules, ruleErrors: loaded.errors })
      const lines = [
        ...(findings.length === 0 ? [`agent-lint: clean (${changed.length} changed file(s), ${loaded.rules.length} rule(s))`] : formatAgentLintFindings(findings, 8_000).split('\n')),
      ]
      if (on.has('--json')) write({ ok: findings.length === 0, findings, rule_errors: loaded.errors, lines })
      else process.stdout.write(`${lines.join('\n')}\n`)
      return findings.length === 0 ? 0 : 1
    }
    if (command === 'trace') {
      // $0, offline, read-only (v0.2 E13.1, #99): every recorded event of one task's or ticket's life,
      // from the kernel logs, the logged board and telemetry, with the file of each. Never writes .swarm/.
      const { rest: valued, on } = takeSwitches(rest, ['--json'])
      const [subject, ...flagArgs] = valued
      if (subject === undefined || subject.startsWith('--')) throw new CswarmError('USAGE', 'trace needs the task id or ticket number (#n) first: trace <task-id | #ticket> --repo <path>')
      const flags = parseFlags(flagArgs, ['--repo'], ['--repo'])
      const trace = traceRepo(resolveRepoRoot(flags['--repo'] as string), parseTraceTarget(subject))
      if (on.has('--json')) write({ ok: trace.entries.length > 0, ...trace })
      else process.stdout.write(`${formatTrace(trace).join('\n')}\n`)
      return trace.entries.length > 0 ? 0 : 1
    }
    if (command === 'milestone') {
      // v0.2 E8.2 (#73), read-only on GitHub: tickets, sub-issues and blocked_by deps into the milestone ledger.
      if (rest[0] === 'tick') {
        // v0.2 E5.7 (#52): one reconciler tick over a copy of the milestone log, with activities that
        // never run: what the tick would start. The live loop waits on the executor, merge queue and planner.
        const { rest: valued, on } = takeSwitches(rest.slice(1), ['--dry-run'])
        const flags = parseFlags(valued, ['--repo', '--id', '--max-slots', '--failure-scope'], ['--repo', '--id'])
        if (!on.has('--dry-run')) throw new CswarmError('USAGE', 'milestone tick runs only with --dry-run until the executor, merge queue and planner activities land')
        const id = flags['--id'] as string
        if (!MILESTONE_ID.test(id)) throw new CswarmError('USAGE', `--id ${JSON.stringify(id)} is not a milestone id`)
        const scope = failureScopeOf(flags['--failure-scope'])
        const maxSlots = flags['--max-slots'] === undefined ? undefined : Number(flags['--max-slots'])
        const dir = milestoneDirOf(flags['--repo'] as string, id, '--id')
        const report = dryRunTick(dir, { ...(maxSlots === undefined ? {} : { maxSlots }), ...(scope === undefined ? {} : { failureScope: scope }) })
        write({ ok: true, dry_run: true, ...report })
        return 0
      }
      if (rest[0] === 'policy') {
        // v0.2 E8.5 (#76): the milestone's policy, read or changed; a change is one MILESTONE_POLICY event the reconciler folds.
        const flags = parseFlags(rest.slice(1), ['--repo', '--id', '--reason', ...Object.keys(POLICY_FLAGS)], ['--repo', '--id'])
        const id = flags['--id'] as string
        const dir = milestoneDirOf(flags['--repo'] as string, id, '--id')
        const patch = Object.fromEntries(Object.keys(POLICY_FLAGS).filter(flag => flags[flag] !== undefined).map(flag => (POLICY_FLAGS[flag] as (value: string) => [string, unknown])(flags[flag] as string)))
        if (Object.keys(patch).length === 0) {
          if (flags['--reason'] !== undefined) throw new CswarmError('USAGE', 'milestone policy --reason needs a policy flag to change')
          write({ ok: true, milestone_id: id, policy: policyOf(readEventLog(dir)) })
          return 0
        }
        const policy = withMilestoneLog(dir, log => setPolicy(log, patch, flags['--reason']))
        write({ ok: true, milestone_id: id, changed: Object.keys(patch).sort(), policy })
        return 0
      }
      if (rest[0] === 'approve') {
        // v0.2 E8.5 (#76): a person's approval of a planned batch (per-batch) or an epic (per-epic), as a BATCH_APPROVED event.
        const flags = parseFlags(rest.slice(1), ['--repo', '--id', '--subject'], ['--repo', '--id', '--subject'])
        const id = flags['--id'] as string
        const dir = milestoneDirOf(flags['--repo'] as string, id, '--id')
        withMilestoneLog(dir, log => approve(log, flags['--subject'] as string))
        write({ ok: true, milestone_id: id, approved: flags['--subject'] })
        return 0
      }
      if (rest[0] !== 'import') throw new CswarmError('USAGE', `unknown milestone subcommand ${JSON.stringify(rest[0] ?? '')} (milestone import | tick | policy | approve)`)
      const flags = parseFlags(rest.slice(1), ['--repo', '--milestone', '--label', '--issues', '--gh-repo', '--id', '--gh-user'], ['--repo'])
      const source = importSourceOf(flags['--milestone'], flags['--label'], flags['--issues'])
      const opt = (flag: string, key: string) => (flags[flag] === undefined ? {} : { [key]: flags[flag] })
      const report = await importMilestone({ repoRoot: resolveRepoRoot(flags['--repo'] as string), source, ...opt('--gh-repo', 'repo'), ...opt('--id', 'id'), ...opt('--gh-user', 'ghUser'), ...(deps.ghExec === undefined ? {} : { exec: deps.ghExec }) })
      write({ ok: true, ...report })
      return 0
    }
    throw new CswarmError('USAGE', command === undefined ? 'a command is required' : `unknown command ${JSON.stringify(command)}`)
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    if (error instanceof CswarmError && error.code === 'USAGE') {
      process.stderr.write(`${USAGE}\n`)
      return 2
    }
    return 1
  }
}

if (isEntryPoint(import.meta.url, ['cli', 'supervisor-cli'])) {
  guardStdoutPipe()
  process.exitCode = await main(process.argv.slice(2))
}
